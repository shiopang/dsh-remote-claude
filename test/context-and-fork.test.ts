import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
} from "@deepseek-ai/dsh-llm";
import type { RequestMessage, StreamChunk } from "@deepseek-ai/dsh-llm";
import { RemoteClaudeAdapter } from "../src/adapter.js";
import { normalizeAutocompact } from "../src/config.js";
import type { PluginConfig, RemoteBoxConfig } from "../src/config.js";
import { asSessionId, asToolCallId } from "../src/dsh.js";
import type { PluginContext } from "../src/dsh.js";
import {
  buildTurnPrompt,
  findLastOwnReplay,
  findLatestCompactionCheckpoint,
  makeReplayEnvelope,
} from "../src/history.js";
import { LoopbackMcpBridge } from "../src/mcp-bridge.js";
import { buildClaudeCliArgs, toClaudeSessionUuid } from "../src/process.js";
import type { SpawnFn } from "../src/process.js";
import {
  applySettingsPatch,
  loadSessionBindings,
  saveSessionBindings,
  saveStartedSessions,
} from "../src/settings-store.js";
import { parseCompactBoundaryFrame } from "../src/translator.js";
import { TunnelPool } from "../src/tunnel.js";
import { UsageTracker } from "../src/usage.js";

const BASE_CONFIG: PluginConfig = {
  route: "direct",
  dshRemoteCwdMapping: false,
  simplifyModels: true,
  command: "claude",
  permissionMode: "acceptEdits",
  idleTimeoutMs: 10_000,
  processIdleMs: 60_000,
  maxProcesses: 2,
  debug: false,
  boxes: [],
};

const BOX: RemoteBoxConfig = {
  name: "remotea",
  host: "alice@remote-a",
  bridge: false,
  command: "",
  oauthToken: "tok-test",
  models: [],
};

function userMsg(text: string): RequestMessage {
  return { role: "user", content: [{ type: "text", text }] };
}

function compactCheckpointMsg(compactionId: string, summary: string): RequestMessage {
  return createUserMessage({
    content: [{ type: "text", text: summary }],
    source: {
      kind: "compact-checkpoint",
      compactionId,
    } as unknown as Parameters<typeof createUserMessage>[0]["source"],
  });
}

function assistantMsg(
  text: string,
  provider: string,
  replayState?: unknown,
): RequestMessage {
  return createAssistantMessage({
    content: [{ type: "text", text }],
    source: {
      provider,
      model: "claude-opus-5-5",
      ...(replayState !== undefined ? { replayState } : {}),
    },
  });
}

async function collect(gen: AsyncGenerator<StreamChunk>): Promise<Array<StreamChunk>> {
  const out: Array<StreamChunk> = [];
  for await (const c of gen) {
    out.push(c);
  }
  return out;
}

interface MockProc {
  script: string;
  prompts: Array<string>;
  killed: boolean;
}

function createScriptedHarness(
  onPrompt: (procIndex: number, promptText: string, script: string, emit: (f: unknown) => void, failStderr: (msg: string) => void) => void,
) {
  const procs: Array<MockProc> = [];
  const spawnFn: SpawnFn = (_cmd, args) => {
    const idx = procs.length;
    const script = args.at(-1) ?? "";
    const rec: MockProc = { script, prompts: [], killed: false };
    procs.push(rec);

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let resolveDone!: (v: { exitCode: number | null; signal: string | null }) => void;
    const done = new Promise<{ exitCode: number | null; signal: string | null }>((r) => {
      resolveDone = r;
    });

    const emit = (frame: unknown) => {
      if (!stdout.writableEnded) {
        stdout.write(`${JSON.stringify(frame)}\n`);
      }
    };
    const failStderr = (msg: string) => {
      stderr.end(msg);
      stdout.end();
      resolveDone({ exitCode: 1, signal: null });
    };

    stdin.setEncoding("utf8");
    let buf = "";
    stdin.on("data", (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.startsWith("{")) {
          const parsed = JSON.parse(line) as {
            type?: string;
            message?: { content?: Array<{ text?: string }> };
          };
          if (parsed.type === "user") {
            const text = parsed.message?.content?.[0]?.text ?? "";
            rec.prompts.push(text);
            onPrompt(idx, text, script, emit, failStderr);
          }
        }
        nl = buf.indexOf("\n");
      }
    });

    return {
      stdin,
      stdout,
      stderr,
      done,
      kill: () => {
        rec.killed = true;
        stdout.end();
        stderr.end();
        resolveDone({ exitCode: 0, signal: null });
      },
    };
  };

  return { procs, spawnFn };
}

describe("bounded history replay, DSH /compact sync, and --fork-session", () => {
  it("folds old large tool outputs, truncates recent tool outputs, and enforces total replay budget while pinning checkpoints", () => {
    const messages: Array<RequestMessage> = [];
    // Simulate a 10-turn history with huge rw_exec outputs (~250k chars total)
    for (let i = 0; i < 10; i++) {
      messages.push(userMsg(`User turn ${i}`));
      messages.push(assistantMsg(`Assistant turn ${i}`, "remote-claude-remotea"));
      messages.push(
        createToolResultMessage({
          callId: asToolCallId(`call-${i}`),
          content: [{ type: "text", text: `TOOL_${i}_HEAD ` + "x".repeat(25_000) + ` TOOL_${i}_TAIL` }],
          isError: false,
        }),
      );
    }
    messages.push(userMsg("Final question"));

    const built = buildTurnPrompt(messages, 0, {
      maxReplayChars: 12_000,
      maxHistoryToolChars: 800,
      recentToolMessages: 2,
    });

    assert.ok(built.stats.historyChars <= 12_500, `historyChars ${built.stats.historyChars} must stay near budget`);
    assert.ok(built.stats.truncatedToolResults > 0, "large tool outputs must be trimmed/folded");
    assert.ok(built.prompt.includes("Final question"), "latest user prompt must be preserved");
    assert.ok(built.prompt.includes("TOOL_9_HEAD") && built.prompt.includes("TOOL_9_TAIL"), "most recent tool result keeps head+tail");
    assert.ok(!built.prompt.includes("x".repeat(2_000)), "raw 25k tool output must never be replayed verbatim");

    // Compact checkpoint is pinned and messages older than it are never replayed
    const withCheckpoint: Array<RequestMessage> = [
      userMsg("ANCIENT_BEFORE_COMPACT"),
      compactCheckpointMsg("cmp-1", "CHECKPOINT_SUMMARY_KEEP_ME"),
      userMsg("Post compact question 1"),
      assistantMsg("Post compact answer 1 " + "y".repeat(4_000), "remote-claude-remotea"),
      userMsg("Post compact question 2"),
      assistantMsg("Post compact answer 2 " + "z".repeat(4_000), "remote-claude-remotea"),
      userMsg("Latest after compact"),
    ];
    const cp = findLatestCompactionCheckpoint(withCheckpoint);
    assert.deepEqual(cp, { index: 1, compactionId: "cmp-1" });

    const builtCp = buildTurnPrompt(withCheckpoint, cp!.index, { maxReplayChars: 5_000 });
    assert.ok(builtCp.prompt.includes("CHECKPOINT_SUMMARY_KEEP_ME"), "checkpoint must stay pinned under tight budget");
    assert.equal(builtCp.prompt.includes("ANCIENT_BEFORE_COMPACT"), false, "pre-checkpoint history must be excluded");
    assert.ok(builtCp.prompt.includes("Latest after compact"));
  });

  it("migrates legacy started-sessions.json into session-bindings.json and persists compactionId updates", () => {
    const dshHome = mkdtempSync(path.join(tmpdir(), "rc-bindings-"));
    try {
      const opts = { env: { DSH_HOME: dshHome } };
      saveStartedSessions(new Set(["alice@remote-a\0session-legacy-1"]), opts);

      const migrated = loadSessionBindings(opts);
      assert.deepEqual(migrated.get("alice@remote-a\0session-legacy-1"), {
        claudeUuid: toClaudeSessionUuid("session-legacy-1"),
      });

      const customUuid = "11111111-2222-4333-8444-555555555555";
      migrated.set("alice@remote-a\0session-legacy-1", {
        claudeUuid: customUuid,
        compactionId: "cmp-99",
      });
      saveSessionBindings(migrated, opts);

      const reloaded = loadSessionBindings(opts);
      assert.deepEqual(reloaded.get("alice@remote-a\0session-legacy-1"), {
        claudeUuid: customUuid,
        compactionId: "cmp-99",
      });
    } finally {
      rmSync(dshHome, { recursive: true, force: true });
    }
  });

  it("resets to a fresh remote Claude session on DSH /compact and avoids re-resetting on subsequent turns", async () => {
    const dshHome = mkdtempSync(path.join(tmpdir(), "rc-compact-sync-"));
    const sessionId = asSessionId("session-compact-test");
    const fakeCtx = {
      sessions: {
        get: (id: string) =>
          id === String(sessionId) ? { id: sessionId, header: { id: sessionId, cwd: dshHome } } : undefined,
      },
    } as unknown as PluginContext;
    const bridge = new LoopbackMcpBridge({ ctx: fakeCtx });
    const tunnelPool = new TunnelPool({ minPort: 46700, maxPort: 46799 });

    const { procs, spawnFn } = createScriptedHarness((idx, _prompt, script, emit) => {
      const m = /'--session-id' '([0-9a-f-]+)'|'--resume' '([0-9a-f-]+)'/.exec(script);
      const sid = m?.[1] ?? m?.[2] ?? toClaudeSessionUuid(String(sessionId));
      emit({
        type: "assistant",
        message: { id: `m_${idx}_${Date.now()}`, content: [{ type: "text", text: `REPLY_${idx}` }] },
      });
      emit({ type: "result", subtype: "success", is_error: false, session_id: sid });
    });

    const adapter = new RemoteClaudeAdapter({
      ctx: fakeCtx,
      config: BASE_CONFIG,
      box: BOX,
      providerId: "remote-claude-remotea",
      bridge,
      tunnelPool,
      spawnFn,
      startedSessionsOpts: { env: { DSH_HOME: dshHome } },
    });

    try {
      // Turn 1: initial session with default deterministic UUID
      const t1 = await collect(
        adapter.stream({
          provider: "remote-claude-remotea",
          model: "claude-opus-5-5",
          sessionId,
          messages: [userMsg("Turn 1 prompt")],
        }),
      );
      const t1Finish = t1.at(-1) as Extract<StreamChunk, { type: "finish" }>;
      assert.equal(t1Finish.type, "finish");
      const defaultUuid = toClaudeSessionUuid(String(sessionId));
      assert.ok(procs[0]!.script.includes(`'--session-id' '${defaultUuid}'`));

      // Turn 2: DSH ran /compact -> compact-checkpoint appears!
      const t2 = await collect(
        adapter.stream({
          provider: "remote-claude-remotea",
          model: "claude-opus-5-5",
          sessionId,
          messages: [
            userMsg("OLD_PRE_COMPACT_RAW_HISTORY"),
            compactCheckpointMsg("cmp-alpha", "COMPACT_SUMMARY_ALPHA"),
            userMsg("Continue after compact"),
          ],
        }),
      );
      const t2Finish = t2.at(-1) as Extract<StreamChunk, { type: "finish" }>;
      assert.equal(t2Finish.type, "finish");
      assert.equal(procs.length, 2, "DSH /compact must spawn a fresh remote Claude process");
      assert.equal(procs[0]!.killed, true, "old bloated process must be killed");
      assert.ok(procs[1]!.script.includes("--session-id"), "post-compact session must be fresh --session-id");
      assert.equal(
        procs[1]!.script.includes(defaultUuid),
        false,
        "post-compact session must allocate a brand-new remote UUID",
      );
      assert.ok(procs[1]!.prompts[0]!.includes("COMPACT_SUMMARY_ALPHA"), "must seed with compact checkpoint");
      assert.equal(
        procs[1]!.prompts[0]!.includes("OLD_PRE_COMPACT_RAW_HISTORY"),
        false,
        "must NOT replay pre-compact messages",
      );

      // Extract the new UUID from replayState
      const newUuid = (t2Finish.replayState?.response as { claudeSessionId?: string })?.claudeSessionId;
      assert.ok(newUuid && newUuid !== defaultUuid, "replayState must report the new post-compact UUID");

      // Turn 3: same compactionId -> must reuse live process (NO reset!)
      await collect(
        adapter.stream({
          provider: "remote-claude-remotea",
          model: "claude-opus-5-5",
          sessionId,
          messages: [
            compactCheckpointMsg("cmp-alpha", "COMPACT_SUMMARY_ALPHA"),
            userMsg("Continue after compact"),
            assistantMsg("REPLY_1", "remote-claude-remotea", t2Finish.replayState),
            userMsg("Follow up"),
          ],
        }),
      );
      assert.equal(procs.length, 2, "subsequent turn with same compactionId must reuse live process");
      assert.equal(procs[1]!.prompts.length, 2);
      assert.equal(procs[1]!.prompts[1], "Follow up");

      // Simulate DSH restart: new adapter must --resume `newUuid` (NOT `defaultUuid` and NOT reset again)
      adapter.dispose();
      const adapterAfterRestart = new RemoteClaudeAdapter({
        ctx: fakeCtx,
        config: BASE_CONFIG,
        box: BOX,
        providerId: "remote-claude-remotea",
        bridge,
        tunnelPool,
        spawnFn,
        startedSessionsOpts: { env: { DSH_HOME: dshHome } },
      });
      try {
        await collect(
          adapterAfterRestart.stream({
            provider: "remote-claude-remotea",
            model: "claude-opus-5-5",
            sessionId,
            messages: [
              compactCheckpointMsg("cmp-alpha", "COMPACT_SUMMARY_ALPHA"),
              userMsg("Continue after compact"),
              assistantMsg("REPLY_1", "remote-claude-remotea", t2Finish.replayState),
              userMsg("After restart"),
            ],
          }),
        );
        assert.equal(procs.length, 3);
        assert.ok(
          procs[2]!.script.includes(`'--resume' '${newUuid}'`),
          "adapter after restart must resume the post-compact remote UUID",
        );
        assert.equal(procs[2]!.prompts[0], "After restart");
      } finally {
        adapterAfterRestart.dispose();
      }
    } finally {
      adapter.dispose();
      await bridge.close();
      rmSync(dshHome, { recursive: true, force: true });
    }
  });

  it("forks inherited sessions via --resume <parent> --fork-session with zero history replay, and falls back to bounded replay if parent is missing", async () => {
    const dshHome = mkdtempSync(path.join(tmpdir(), "rc-fork-"));
    const parentId = asSessionId("session-parent-001");
    const childId = asSessionId("session-child-002");
    const childFallbackId = asSessionId("session-child-fallback-003");
    const fakeCtx = {
      sessions: {
        get: (id: string) => ({ id: asSessionId(id), header: { id: asSessionId(id), cwd: dshHome } }),
      },
    } as unknown as PluginContext;
    const bridge = new LoopbackMcpBridge({ ctx: fakeCtx });
    const tunnelPool = new TunnelPool({ minPort: 46800, maxPort: 46899 });

    let failFork = false;
    const { procs, spawnFn } = createScriptedHarness((idx, _prompt, script, emit, failStderr) => {
      if (failFork && script.includes("--fork-session")) {
        failStderr("No conversation found with session ID: missing-parent\n");
        return;
      }
      const sidMatch = /'--session-id' '([0-9a-f-]+)'/.exec(script);
      const resMatch = /'--resume' '([0-9a-f-]+)'/.exec(script);
      const sid = sidMatch?.[1] ?? resMatch?.[1];
      emit({
        type: "assistant",
        message: { id: `mf_${idx}`, content: [{ type: "text", text: `OK_${idx}` }] },
      });
      emit({ type: "result", subtype: "success", is_error: false, session_id: sid });
    });

    const adapter = new RemoteClaudeAdapter({
      ctx: fakeCtx,
      config: { ...BASE_CONFIG, maxReplayChars: 6_000 },
      box: BOX,
      providerId: "remote-claude-remotea",
      bridge,
      tunnelPool,
      spawnFn,
      startedSessionsOpts: { env: { DSH_HOME: dshHome } },
    });

    try {
      // 1. Parent runs one turn -> gets replayState with parentUuid
      const parentUuid = toClaudeSessionUuid(String(parentId));
      const p1 = await collect(
        adapter.stream({
          provider: "remote-claude-remotea",
          model: "claude-opus-5-5",
          sessionId: parentId,
          messages: [userMsg("Parent initial task")],
        }),
      );
      const p1Finish = p1.at(-1) as Extract<StreamChunk, { type: "finish" }>;
      assert.deepEqual(p1Finish.replayState, makeReplayEnvelope(BOX.host, parentUuid));

      // 2. Child session forks parent's history (including huge old tool output) + adds 1 new question
      const inheritedHistory: Array<RequestMessage> = [
        userMsg("Parent initial task"),
        createToolResultMessage({
          callId: asToolCallId("huge-tool"),
          content: [{ type: "text", text: "HUGE_OUTPUT_" + "q".repeat(50_000) }],
          isError: false,
        }),
        assistantMsg("Parent conclusion", "remote-claude-remotea", p1Finish.replayState),
        userMsg("Child follow-up question"),
      ];

      assert.equal(
        findLastOwnReplay(inheritedHistory, "remote-claude-remotea", BOX.host)?.claudeSessionId,
        parentUuid,
      );

      const childUuid = toClaudeSessionUuid(String(childId));
      const c1 = await collect(
        adapter.stream({
          provider: "remote-claude-remotea",
          model: "claude-opus-5-5",
          sessionId: childId,
          messages: inheritedHistory,
        }),
      );
      const c1Finish = c1.at(-1) as Extract<StreamChunk, { type: "finish" }>;
      assert.equal(c1Finish.type, "finish");
      assert.deepEqual(c1Finish.reason, { kind: "stop" });
      assert.ok(
        procs[1]!.script.includes(`'--resume' '${parentUuid}' '--fork-session' '--session-id' '${childUuid}'`),
        `expected --fork-session args, got: ${procs[1]!.script}`,
      );
      // ZERO history replay! Only the child's new prompt is sent!
      assert.equal(procs[1]!.prompts[0], "Child follow-up question");
      assert.equal(procs[1]!.prompts[0]!.includes("HUGE_OUTPUT_"), false);
      assert.deepEqual(c1Finish.replayState, makeReplayEnvelope(BOX.host, childUuid));

      // 3. Fork fallback when remote parent transcript was pruned: falls back to bounded replay
      failFork = true;
      const cf = await collect(
        adapter.stream({
          provider: "remote-claude-remotea",
          model: "claude-opus-5-5",
          sessionId: childFallbackId,
          messages: inheritedHistory,
        }),
      );
      const cfFinish = cf.at(-1) as Extract<StreamChunk, { type: "finish" }>;
      assert.equal(cfFinish.type, "finish");
      assert.deepEqual(cfFinish.reason, { kind: "stop" });
      // Attempt 0 (procs[2]) tried --fork-session and failed; attempt 1 (procs[3]) fell back cleanly
      assert.ok(procs[2]!.script.includes("--fork-session"));
      assert.equal(procs[3]!.script.includes("--fork-session"), false);
      assert.ok(procs[3]!.script.includes(`'--session-id' '${toClaudeSessionUuid(String(childFallbackId))}'`));
      assert.ok(procs[3]!.prompts[0]!.includes("Child follow-up question"));
      assert.ok(
        procs[3]!.prompts[0]!.length < 8_000,
        `fallback replay must stay bounded (got ${procs[3]!.prompts[0]!.length} chars)`,
      );
    } finally {
      adapter.dispose();
      await bridge.close();
      rmSync(dshHome, { recursive: true, force: true });
    }
  });

  it("parses compact_boundary frames, tracks lastCompact in UsageTracker, and validates/passes --autocompact", () => {
    // 1. Compact boundary parsing (snake_case + camelCase)
    assert.deepEqual(
      parseCompactBoundaryFrame({
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: { trigger: "auto", pre_tokens: 386198, post_tokens: 22976 },
      }),
      { trigger: "auto", preTokens: 386198, postTokens: 22976 },
    );
    assert.deepEqual(
      parseCompactBoundaryFrame({
        type: "compact_boundary",
        compactMetadata: { trigger: "manual", preTokens: 200000, postTokens: 15000 },
      }),
      { trigger: "manual", preTokens: 200000, postTokens: 15000 },
    );
    assert.equal(parseCompactBoundaryFrame({ type: "assistant" }), undefined);

    // 2. UsageTracker records lastCompact without faking quota ok=true, and persists it
    const dshHome = mkdtempSync(path.join(tmpdir(), "rc-compact-usage-"));
    try {
      const storeOpts = { env: { DSH_HOME: dshHome } };
      const target = { providerId: "remote-claude-remotea", boxName: "remotea", host: "alice@remote-a" };
      const t1 = new UsageTracker({ storeOpts, now: () => 1_700_000_000_000 });
      assert.equal(
        t1.observeFrame(target.providerId, {
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "auto", pre_tokens: 360000, post_tokens: 18000 },
        }),
        true,
      );
      const snap1 = t1.getCached(target);
      assert.equal(snap1.ok, false, "compact_boundary alone must not fabricate quota ok=true");
      assert.equal(snap1.lastCompact?.preTokens, 360000);
      assert.equal(snap1.lastCompact?.postTokens, 18000);

      const t2 = new UsageTracker({ storeOpts, now: () => 1_700_000_005_000 });
      assert.equal(t2.getCached(target).lastCompact?.preTokens, 360000);
    } finally {
      rmSync(dshHome, { recursive: true, force: true });
    }

    // 3. --autocompact validation & CLI args
    assert.equal(normalizeAutocompact(""), "");
    assert.equal(normalizeAutocompact("auto"), "auto");
    assert.equal(normalizeAutocompact("150000"), "150000");
    assert.equal(normalizeAutocompact("200k"), "200000");
    assert.equal(normalizeAutocompact("50000"), undefined);
    assert.equal(normalizeAutocompact("--bad"), undefined);

    const patchedOk = applySettingsPatch(BASE_CONFIG, { autocompact: "180k", maxReplayChars: 60_000 });
    assert.equal(patchedOk.ok, true);
    if (patchedOk.ok) {
      assert.equal(patchedOk.config.autocompact, "180000");
      assert.equal(patchedOk.config.maxReplayChars, 60_000);
    }
    assert.equal(applySettingsPatch(BASE_CONFIG, { autocompact: "50k" }).ok, false);
    assert.equal(applySettingsPatch(BASE_CONFIG, { maxReplayChars: 500 }).ok, false);

    const cliNormal = buildClaudeCliArgs({
      model: "claude-opus-5-5",
      permissionMode: "acceptEdits",
      route: "D",
      autocompact: "180000",
      session: { id: "s1", resuming: false, forkFrom: "p1" },
    });
    assert.ok(cliNormal.includes("--fork-session"));
    assert.ok(cliNormal.includes("--autocompact"));
    assert.equal(cliNormal[cliNormal.indexOf("--autocompact") + 1], "180000");

    const cliAux = buildClaudeCliArgs({
      model: "claude-opus-5-5",
      permissionMode: "plan",
      route: "D",
      autocompact: "180000",
      purpose: "session-title",
    });
    assert.equal(cliAux.includes("--autocompact"), false, "auxiliary calls must not pass --autocompact");
  });
});
