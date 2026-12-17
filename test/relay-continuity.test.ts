import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { createToolResultMessage } from "@deepseek-ai/dsh-llm";
import type { GenerateOptions, StreamChunk } from "@deepseek-ai/dsh-llm";
import { RemoteClaudeAdapter } from "../src/adapter.js";
import type { PluginConfig } from "../src/config.js";
import { asSessionId, asToolCallId } from "../src/dsh.js";
import type { PluginContext } from "../src/dsh.js";
import { LoopbackMcpBridge } from "../src/mcp-bridge.js";
import type { RelayResult } from "../src/mcp-bridge.js";
import type { SpawnFn } from "../src/process.js";
import { TunnelPool } from "../src/tunnel.js";

const CONFIG: PluginConfig = {
  route: "auto",
  dshRemoteCwdMapping: true,
  simplifyModels: true,
  command: "claude",
  permissionMode: "dsh",
  idleTimeoutMs: 5_000,
  processIdleMs: 10_000,
  maxProcesses: 2,
  debug: false,
  boxes: [],
};

const RESULT = { type: "result", subtype: "success", is_error: false, session_id: "s" };
const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] });
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

interface FakeProc {
  script: string;
  stdin: string;
  killed: boolean;
  emit(frame: unknown): void;
}

async function withHarness(
  run: (h: {
    adapter: RemoteClaudeAdapter;
    procs: Array<FakeProc>;
    agent: { status: "idle" | "running" };
    ctx: Record<string, any>;
    turn(messages: Array<unknown>, signal?: AbortSignal): Promise<Array<StreamChunk>>;
    /** Run one step that ends with a single parked tool call. */
    park(signal?: AbortSignal): Promise<{ callId: string; relayed: Promise<RelayResult> }>;
  }) => Promise<void>,
): Promise<void> {
  const sessionId = asSessionId("session-continuity");
  const agent = { id: sessionId, status: "running" as "idle" | "running" };
  const ctx = {
    sessions: { get: () => ({ id: sessionId, header: { id: sessionId, cwd: process.cwd() } }) },
    agents: { get: () => agent },
    tools: { getAll: () => [] },
    permissionPresets: {
      current: () => "workspace-write",
      resolve: () => ({ sandbox: "workspace-write" }),
    },
  } as unknown as PluginContext;

  const procs: Array<FakeProc> = [];
  const spawnFn: SpawnFn = (_cmd, args) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let settle!: (v: { exitCode: number | null; signal: string | null }) => void;
    const done = new Promise<{ exitCode: number | null; signal: string | null }>((r) => {
      settle = r;
    });
    const proc: FakeProc = {
      script: args.at(-1) ?? "",
      stdin: "",
      killed: false,
      emit: (frame) => stdout.write(`${JSON.stringify(frame)}\n`),
    };
    // Nobody answers model probes in this harness, and a probe holds the per-host startup gate until
    // it ends, so let it fail at once instead of stalling later turns.
    if (proc.script.includes("--no-session-persistence")) {
      setTimeout(() => settle({ exitCode: 255, signal: null }), 5);
    }
    stdin.on("data", (c: Buffer) => {
      proc.stdin += c.toString("utf8");
    });
    procs.push(proc);
    return {
      stdin,
      stdout,
      stderr,
      done,
      kill: () => {
        proc.killed = true;
        stdout.end();
        stderr.end();
        settle({ exitCode: null, signal: "SIGTERM" });
      },
    };
  };

  const bridge = new LoopbackMcpBridge({ ctx });
  const adapter = new RemoteClaudeAdapter({
    ctx,
    config: CONFIG,
    box: { name: "x", host: "user@remote-a", bridge: true, command: "", oauthToken: "", models: ["m"] },
    providerId: "remote-claude-x",
    bridge,
    tunnelPool: new TunnelPool({ minPort: 46700, maxPort: 46799 }),
    spawnFn,
    abortDrainTimeoutMs: 50,
  });

  const turn = async (messages: Array<unknown>, signal?: AbortSignal) => {
    const out: Array<StreamChunk> = [];
    const options = {
      provider: "remote-claude-x",
      model: "claude-sonnet-4-6",
      sessionId,
      messages,
      ...(signal ? { signal } : {}),
    } as unknown as GenerateOptions;
    for await (const chunk of adapter.stream(options)) out.push(chunk);
    return out;
  };

  const park = async (signal?: AbortSignal) => {
    const step = turn([user("do it")], signal);
    await tick();
    procs.at(-1)!.emit({ type: "system", subtype: "init", session_id: "s" });
    await tick();
    const relayed = adapter.relay(String(sessionId), "read", {}, new AbortController().signal);
    assert.ok(relayed);
    relayed.catch(() => {});
    const call = (await step).find((c) => c.type === "tool-call-delta");
    assert.ok(call && call.type === "tool-call-delta");
    return { callId: String(call.id), relayed };
  };

  try {
    await run({ adapter, procs, agent, ctx: ctx as unknown as Record<string, any>, turn, park });
  } finally {
    adapter.dispose();
    await bridge.close();
  }
}

const toolResult = (callId: string, text: string) =>
  createToolResultMessage({
    callId: asToolCallId(callId),
    content: [{ type: "text", text }],
    isError: false,
  });

const assistant = (text: string, provider: string) => ({
  role: "assistant" as const,
  content: [{ type: "text" as const, text }],
  source: { kind: "model", provider, model: "m" },
});

const BOX = { name: "x", host: "user@remote-a", bridge: true, command: "", oauthToken: "", models: ["m"] };

describe("session continuity across models and settings", () => {
  it("sends turns answered by another provider, once, and never its own", () =>
    withHarness(async ({ procs, turn }) => {
      const own = [user("Q1"), assistant("OWN_A1", "remote-claude-x")];
      const send = async (messages: Array<unknown>) => {
        const before = procs[0]?.stdin.length ?? 0;
        const t = turn(messages);
        await tick();
        procs[0]!.emit(RESULT);
        await t;
        return procs[0]!.stdin.slice(before);
      };
      await send([user("Q1")]);

      const plain = await send([...own, user("Q2")]);
      assert.equal(plain.includes("conversation_history"), false);

      const mixed = [...own, user("OTHER_Q"), assistant("OTHER_A", "deepseek"), user("Q3")];
      const back = await send(mixed);
      assert.ok(back.includes("OTHER_Q") && back.includes("OTHER_A") && back.includes("Q3"));
      assert.equal(back.includes("OWN_A1"), false, "own turns are already in the remote transcript");

      const later = await send([...mixed, assistant("OWN_A3", "remote-claude-x"), user("Q4")]);
      assert.equal(later.includes("OTHER_A"), false);
      assert.equal(procs.length, 1);
    }));

  it("starts a new process after the host, command, or token changes", () =>
    withHarness(async ({ adapter, procs, turn }) => {
      const go = async () => {
        const t = turn([user("hi")]);
        await tick();
        // Model probes also spawn; a conversation process is the one that received the prompt.
        const talk = procs.filter((p) => p.stdin.includes('"hi"'));
        talk.at(-1)!.emit(RESULT);
        await t;
        return talk.length;
      };
      assert.equal(await go(), 1);
      assert.equal(await go(), 1);
      adapter.updateRuntime({ ...CONFIG, command: "/opt/claude" }, BOX);
      assert.equal(await go(), 2);
      adapter.updateRuntime({ ...CONFIG, command: "/opt/claude" }, { ...BOX, oauthToken: "t" });
      assert.equal(await go(), 3);
      adapter.updateRuntime({ ...CONFIG, command: "/opt/claude" }, { ...BOX, oauthToken: "t", host: "u@b" });
      assert.equal(await go(), 4);
      assert.equal(await go(), 4);
    }));

  it("uses the real sandbox mode for custom permissions on bridged routes only", () =>
    withHarness(async ({ adapter, procs, ctx, turn }) => {
      ctx.permissionPresets.current = () => "custom";
      ctx.sandboxPolicy = { resolve: () => ({ mode: "workspace-write" }) };
      const modeOf = async () => {
        const t = turn([user("hi")]);
        await tick();
        const proc = procs.filter((p) => p.stdin.includes('"hi"')).at(-1)!;
        proc.emit(RESULT);
        await t;
        return adapter.permissionModeForSession("session-continuity");
      };
      assert.equal(await modeOf(), "acceptEdits");
      ctx.sandboxPolicy = { resolve: () => ({ mode: "read-only" }) };
      assert.equal(await modeOf(), "plan");
      ctx.sandboxPolicy = { resolve: () => ({ mode: "danger-full-access" }) };
      adapter.updateRuntime(CONFIG, { ...BOX, bridge: false });
      assert.equal(await modeOf(), "plan", "remote native tools bypass DSH approvals");
    }));
});

describe("tool relay continuity", () => {
  it("delivers the tool result AND a user message inserted after it without restarting Claude", () =>
    withHarness(async ({ procs, turn, park }) => {
      const { callId, relayed } = await park();
      const next = turn([user("do it"), toolResult(callId, "TOOL_OUT"), user("STEER")]);
      const res = await relayed;

      const id = /<dsh-message id="([^"]+)">\nSTEER\n/.exec(res.text)?.[1];
      assert.ok(res.text.startsWith("TOOL_OUT"));
      assert.ok(id, "inserted user message must travel with the tool result");
      assert.ok(procs[0]!.script.includes(id), "system prompt must announce the same marker id");
      assert.equal(procs.length, 1);
      assert.equal(procs[0]!.killed, false);
      assert.equal(procs[0]!.stdin.includes("STEER"), false, "must not create a second stdin turn");

      procs[0]!.emit(RESULT);
      const fin = (await next).at(-1);
      assert.equal(fin?.type, "finish");
      assert.deepEqual(fin.reason, { kind: "stop" });
    }));

  it("leaves a plain tool result untouched", () =>
    withHarness(async ({ procs, turn, park }) => {
      const { callId, relayed } = await park();
      const next = turn([user("do it"), toolResult(callId, "TOOL_OUT")]);
      assert.equal((await relayed).text, "TOOL_OUT");
      procs[0]!.emit(RESULT);
      await next;
    }));

  it("resends recorded tool results with the new prompt when the process died mid-tool", () =>
    withHarness(async ({ adapter, procs, agent, turn, park }) => {
      const { callId } = await park();
      agent.status = "idle";
      adapter.reapIdle(Date.now() + 60_000);
      assert.equal(procs[0]!.killed, true);

      const next = turn([user("do it"), toolResult(callId, "TOOL_OUT"), user("STEER")]);
      await tick();
      assert.equal(procs.length, 2);
      assert.ok(procs[1]!.script.includes("--resume"));
      assert.ok(procs[1]!.stdin.includes("TOOL_OUT"));
      assert.ok(procs[1]!.stdin.includes("STEER"));
      procs[1]!.emit(RESULT);
      await next;
    }));

  it("never reaps a process whose tool is still running or awaiting approval", () =>
    withHarness(async ({ adapter, procs, agent, park }) => {
      await park();
      adapter.reapIdle(Date.now() + 10 * 3_600_000);
      assert.equal(procs[0]!.killed, false);
      agent.status = "idle";
      adapter.reapIdle(Date.now() + 10 * 3_600_000);
      assert.equal(procs[0]!.killed, true);
    }));

  it("stops the parked process when the turn is cancelled, but ignores a signal from a finished step", () =>
    withHarness(async ({ procs, turn, park }) => {
      const first = new AbortController();
      const { callId } = await park(first.signal);
      const next = turn([user("do it"), toolResult(callId, "ok")]);
      procs[0]!.emit(RESULT);
      await next;
      first.abort();
      assert.equal(procs[0]!.killed, false, "listener must be detached once the results arrived");

      const second = new AbortController();
      const { relayed } = await park(second.signal);
      second.abort();
      assert.equal(procs[0]!.killed, true);
      await assert.rejects(relayed, /killed/);
    }));
});
