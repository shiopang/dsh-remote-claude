import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createToolResultMessage, LlmError } from "@deepseek-ai/dsh-llm";
import type { GenerateOptions, StreamChunk, ToolSchema } from "@deepseek-ai/dsh-llm";
import { RemoteClaudeAdapter, resolvePermissionMode } from "../src/adapter.js";
import type { PluginConfig, RemoteBoxConfig } from "../src/config.js";
import { asSessionId, asToolCallId } from "../src/dsh.js";
import type { DshAgent, PluginContext } from "../src/dsh.js";
import { LoopbackMcpBridge } from "../src/mcp-bridge.js";
import { defaultSpawnFn, toClaudeSessionUuid } from "../src/process.js";
import type { SpawnFn } from "../src/process.js";
import type { BridgeRoute } from "../src/route.js";
import { StreamTranslator } from "../src/translator.js";
import { KEY_HEADER, MCP_PATH, TunnelPool } from "../src/tunnel.js";

/**
 * Node fake-ssh child script written to a temp file.
 * Simulates a remote host executing:
 *   1. Two-line POSIX credential read (`oauthToken\nmcpKey\n`),
 *   2. Connecting back to the forwarded loopback MCP server on 127.0.0.1:<remotePort>,
 *   3. Calling MCP `initialize`, `tools/list`, and `tools/call` on turn 1,
 *   4. Returning final assistant stream-json frames + usage + result on turns 1 & 2.
 */
const FAKE_SSH_SCRIPT = `
import readline from "node:readline";

const mode = process.env.FAKE_SSH_MODE || "relay";
const mcpUrl = process.env.FAKE_MCP_URL || "";

if (mode === "forward_fail") {
  process.stderr.write("Error: remote port forwarding failed for listen port 45000\\n");
  process.exit(255);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let lineNo = 0;
let oauthTok = "";
let mcpKey = "";

async function mcpPost(body) {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-dsh-remote-claude-key": mcpKey,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

rl.on("line", async (line) => {
  lineNo++;
  if (mode !== "no_creds") {
    if (lineNo === 1) { oauthTok = line; return; }
    if (lineNo === 2) { mcpKey = line; return; }
  }

  const msg = JSON.parse(line);
  const text = msg?.message?.content?.[0]?.text || "";

  if (mode === "relay" && text.includes("READ_LOCAL")) {
    // 1. Verify MCP initialize & tools/list over the forwarded tunnel
    const init = await mcpPost({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    if (init.status !== 200) {
      send({ type: "result", is_error: true, result: "MCP init failed: " + init.status });
      return;
    }

    // 2. Emit assistant message start + tool_use block for mcp__dsh__read
    send({ type: "stream_event", event: { type: "message_start", message: { id: "m1", usage: { input_tokens: 100 } } } });
    send({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } });
    send({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Checking file via bridge." } } });
    send({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
    send({ type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_1", name: "mcp__dsh__read" } } });
    send({ type: "stream_event", event: { type: "content_block_stop", index: 1 } });
    send({ type: "stream_event", event: { type: "message_stop" } });

    // 3. Issue blocking MCP tools/call (adapter parks this HTTP call until DSH returns tool result!)
    const callRes = await mcpPost({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "read",
        arguments: { path: "README.md" },
        _meta: { "claudecode/toolUseId": "tu_1" },
      },
    });
    const toolText = callRes.json?.result?.content?.[0]?.text || "";

    // 4. Stream final answer incorporating DSH's relayed tool result
    send({ type: "stream_event", event: { type: "message_start", message: { id: "m2", usage: { input_tokens: 150 } } } });
    send({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
    send({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Saw: " + toolText } } });
    send({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
    send({ type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 25 } } });
    send({ type: "stream_event", event: { type: "message_stop" } });
    send({ type: "result", is_error: false, stop_reason: "end_turn", result: "Saw: " + toolText });
    return;
  }

  // Simple direct echo turn (Turn 2 reuse or Route A' / retry success)
  send({
    type: "assistant",
    message: {
      id: "m_echo_" + lineNo,
      content: [{ type: "text", text: "Echo(" + text + ")" }],
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  });
  send({ type: "result", is_error: false, stop_reason: "end_turn", result: "Echo(" + text + ")" });
});
`;

/** Start a real local TCP forwarder simulating `ssh -R 127.0.0.1:<remotePort>:127.0.0.1:<localPort>`. */
function startTcpForwarder(remotePort: number, localPort: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer((client) => {
      const upstream = net.connect(localPort, "127.0.0.1");
      client.pipe(upstream);
      upstream.pipe(client);
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
    });
    srv.once("error", reject);
    srv.listen(remotePort, "127.0.0.1", () => {
      srv.off("error", reject);
      resolve(srv);
    });
  });
}

async function collect(iter: AsyncIterable<StreamChunk>): Promise<Array<StreamChunk>> {
  const out: Array<StreamChunk> = [];
  for await (const c of iter) {
    out.push(c);
  }
  return out;
}

const BASE_CONFIG: PluginConfig = {
  route: "auto",
  dshRemoteCwdMapping: true,
  simplifyModels: false,
  command: "claude",
  permissionMode: "dsh",
  idleTimeoutMs: 30_000,
  processIdleMs: 60_000,
  maxProcesses: 2,
  debug: false,
  boxes: [],
};

const REMOTE_BOX: RemoteBoxConfig = {
  name: "RemoteA",
  host: "alice@remote-a",
  bridge: true,
  command: "claude",
  oauthToken: "",
  models: [],
};

describe("End-to-end integration: SSH tunnel + MCP relay + reuse + retry + fail-closed", () => {
  it("completes Route A multi-step dsh_relay over TCP tunnel, reuses process on Turn 2, and cleans up on dispose", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "rc-e2e-"));
    const scriptPath = path.join(tmp, "fake-ssh.mjs");
    writeFileSync(scriptPath, FAKE_SSH_SCRIPT);

    const sessionId = asSessionId("sess-e2e-b");
    const routes = new Map<string, BridgeRoute>();
    const schemas: Array<ToolSchema> = [
      { name: "read", description: "Read local file", parameters: { type: "object" } },
      { name: "write", description: "Write local file", parameters: { type: "object" } },
    ];

    const fakeCtx = {
      sessions: {
        get(id: string) {
          return id === String(sessionId) ? { id: sessionId, header: { id: sessionId, cwd: tmp } } : undefined;
        },
      },
      agents: {
        get(id: string): DshAgent | undefined {
          return id === String(sessionId) ? { id: sessionId } : undefined;
        },
      },
      tools: {
        getAll: () => schemas,
        get: (name: string) =>
          name === "read" ? { execute: async () => "fallback" } : undefined,
      },
    } as unknown as PluginContext;

    const tunnelPool = new TunnelPool({ minPort: 46100, maxPort: 46199 });
    let adapterRef: RemoteClaudeAdapter | undefined;

    const bridge = new LoopbackMcpBridge({
      ctx: fakeCtx,
      routeOf: (sid) => routes.get(sid) ?? "A",
      relay: (sid, toolName, args, signal, toolUseId) =>
        adapterRef?.relay(sid, toolName, args, signal, toolUseId),
    });

    const forwarders: Array<net.Server> = [];
    const spawnCalls: Array<ReadonlyArray<string>> = [];

    const fakeSpawn: SpawnFn = (_cmd, args) => {
      spawnCalls.push(args);
      const rIdx = args.indexOf("-R");
      assert.ok(rIdx >= 0, "Route B must pass -R tunnel flag");
      const spec = args[rIdx + 1] ?? "";
      const m = /^127\.0\.0\.1:(\d+):127\.0\.0\.1:(\d+)$/.exec(spec);
      assert.ok(m, `unexpected -R spec: ${spec}`);
      const remotePort = Number(m[1]);
      const localPort = Number(m[2]);

      const stdinPass = new PassThrough();
      const stdoutPass = new PassThrough();
      const stderrPass = new PassThrough();
      let realChild: ReturnType<typeof spawn> | undefined;
      let fwd: net.Server | undefined;
      let killed = false;

      const done = new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
        void startTcpForwarder(remotePort, localPort).then(
          (s) => {
            if (killed) {
              s.close();
              resolve({ exitCode: null, signal: "SIGTERM" });
              return;
            }
            fwd = s;
            forwarders.push(s);
            realChild = spawn(process.execPath, [scriptPath], {
              stdio: ["pipe", "pipe", "pipe"],
              env: {
                ...process.env,
                FAKE_SSH_MODE: "relay",
                FAKE_MCP_URL: `http://127.0.0.1:${remotePort}${MCP_PATH}/${encodeURIComponent(String(sessionId))}`,
              },
            });
            if (realChild.stdin) stdinPass.pipe(realChild.stdin);
            realChild.stdout?.pipe(stdoutPass);
            realChild.stderr?.pipe(stderrPass);
            realChild.once("close", (code, sig) => {
              fwd?.close();
              resolve({ exitCode: code, signal: sig });
            });
          },
          (err) => {
            stderrPass.end(String(err));
            resolve({ exitCode: 1, signal: null });
          },
        );
      });

      return {
        stdin: stdinPass,
        stdout: stdoutPass,
        stderr: stderrPass,
        done,
        kill: () => {
          killed = true;
          fwd?.close();
          realChild?.kill();
        },
      };
    };

    const adapter = new RemoteClaudeAdapter({
      ctx: fakeCtx,
      config: BASE_CONFIG,
      box: REMOTE_BOX,
      providerId: "remote-claude-remotea",
      bridge,
      tunnelPool,
      spawnFn: fakeSpawn,
      onSessionRoute: (sid, r) => routes.set(sid, r),
    });
    adapterRef = adapter;

    try {
      const step1Opts: GenerateOptions = {
        provider: "remote-claude-remotea",
        model: "claude-sonnet-4-6",
        sessionId,
        messages: [{ role: "user", content: [{ type: "text", text: "Please READ_LOCAL" }] }],
      };

      const step1 = await collect(adapter.stream(step1Opts));
      const toolEnd = step1.find((c) => c.type === "block-end" && c.block.type === "tool-call");
      assert.ok(
        toolEnd && toolEnd.type === "block-end" && toolEnd.block.type === "tool-call",
        `expected tool-call block-end, got: ${JSON.stringify(step1)}`,
      );
      assert.equal(toolEnd.block.name, "read");
      assert.deepEqual(JSON.parse(toolEnd.block.arguments), { path: "README.md" });

      const step1Finish = step1.at(-1);
      assert.equal(step1Finish?.type, "finish");
      assert.deepEqual(step1Finish.reason, { kind: "tool-calls" });
      assert.ok(step1Finish.replayState, "persistent relay step must emit replayState");

      // Step 2: DSH executes `read` locally and feeds ToolResultMessage back into stream()
      const toolResult = createToolResultMessage({
        callId: asToolCallId(String(toolEnd.block.id)),
        content: [{ type: "text", text: "HELLO_FROM_LOCAL_WINDOWS_DSH" }],
        isError: false,
      });

      const step2 = await collect(
        adapter.stream({
          ...step1Opts,
          messages: [...step1Opts.messages, toolResult],
        }),
      );
      const textBlock = step2.find((c) => c.type === "block-end" && c.block.type === "text");
      assert.ok(textBlock && textBlock.type === "block-end" && textBlock.block.type === "text");
      assert.equal(textBlock.block.text, "Saw: HELLO_FROM_LOCAL_WINDOWS_DSH");
      assert.equal(step2.filter((c) => c.type === "usage").length, 1);
      const step2Finish = step2.at(-1);
      assert.equal(step2Finish?.type, "finish");
      assert.deepEqual(step2Finish.reason, { kind: "stop" });
      assert.ok(step2Finish.replayState, "persistent finish must emit replayState");

      // Turn 2 on the SAME session: must reuse the live process (NO respawn!)
      const turn2 = await collect(
        adapter.stream({
          ...step1Opts,
          messages: [
            ...step1Opts.messages,
            toolResult,
            { role: "user", content: [{ type: "text", text: "Follow up question" }] },
          ],
        }),
      );
      const t2Text = turn2.find((c) => c.type === "block-end" && c.block.type === "text");
      assert.ok(t2Text && t2Text.type === "block-end" && t2Text.block.type === "text");
      assert.equal(t2Text.block.text, "Echo(Follow up question)");
      assert.equal(spawnCalls.length, 1, "Turn 2 MUST reuse the live process without respawning!");
      assert.equal(tunnelPool.activeCount("alice@remote-a"), 1);

      // Dispose releases port and revokes ephemeral token
      adapter.dispose();
      assert.equal(tunnelPool.activeCount("alice@remote-a"), 0);
      const probe = await fetch(
        `${bridge.baseUrl}${MCP_PATH}/${encodeURIComponent(String(sessionId))}`,
        {
          method: "POST",
          headers: { "content-type": "application/json", [KEY_HEADER]: "any" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
        },
      );
      assert.equal(probe.status, 403);
    } finally {
      adapter.dispose();
      for (const s of forwarders) s.close();
      await bridge.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("retries SSH -R port conflicts with cooldown while preserving --resume", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "rc-retry-"));
    const scriptPath = path.join(tmp, "fake-ssh.mjs");
    writeFileSync(scriptPath, FAKE_SSH_SCRIPT);

    const sessionId = asSessionId("sess-retry");
    const fakeCtx = {
      sessions: {
        get: () => ({ id: sessionId, header: { id: sessionId, cwd: tmp } }),
      },
    } as unknown as PluginContext;

    const tunnelPool = new TunnelPool({ minPort: 46200, maxPort: 46210, random: () => 0 });
    const bridge = new LoopbackMcpBridge({ ctx: fakeCtx, routeOf: () => "A" });

    let attempts = 0;
    const triedPorts: Array<number> = [];
    const seenScripts: Array<string> = [];

    const fakeSpawn: SpawnFn = (_cmd, args) => {
      attempts++;
      const rIdx = args.indexOf("-R");
      const port = Number(/^127\.0\.0\.1:(\d+):/.exec(args[rIdx + 1] ?? "")?.[1]);
      triedPorts.push(port);
      seenScripts.push(args.at(-1) ?? "");

      const child = spawn(process.execPath, [scriptPath], {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          FAKE_SSH_MODE: attempts === 1 ? "forward_fail" : "echo",
        },
      });
      const done = new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
        child.once("close", (code, sig) => resolve({ exitCode: code, signal: sig }));
      });
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        done,
        kill: () => child.kill(),
      };
    };

    const adapter = new RemoteClaudeAdapter({
      ctx: fakeCtx,
      config: BASE_CONFIG,
      box: REMOTE_BOX,
      providerId: "remote-claude-remotea",
      bridge,
      tunnelPool,
      spawnFn: fakeSpawn,
    });

    try {
      const chunks = await collect(
        adapter.stream({
          provider: "remote-claude-remotea",
          model: "claude-sonnet-4-6",
          sessionId,
          messages: [{ role: "user", content: [{ type: "text", text: "Hello retry" }] }],
        }),
      );
      assert.equal(attempts, 2);
      assert.notEqual(triedPorts[0], triedPorts[1], "retry must pick a different remote port");
      assert.ok(seenScripts[1]?.includes(`127.0.0.1:${triedPorts[1]}`), "retry must rebuild --mcp-config URL");
      assert.equal(chunks.at(-1)?.type, "finish");
      assert.deepEqual((chunks.at(-1) as Extract<StreamChunk, { type: "finish" }>).reason, { kind: "stop" });
    } finally {
      adapter.dispose();
      await bridge.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("maps Route B same-host dsh-remote cwd without opening a tunnel, and fails closed on Route C without rw_*", async () => {
    const dshHome = mkdtempSync(path.join(tmpdir(), "rc-route-b-"));
    const scriptPath = path.join(dshHome, "fake-ssh.mjs");
    writeFileSync(scriptPath, FAKE_SSH_SCRIPT);

    const sameMirror = path.join(dshHome, "remote-workspaces", "remote-a-alice-22", "proj");
    const sameSub = path.join(sameMirror, "src");
    mkdirSync(sameSub, { recursive: true });
    writeFileSync(
      path.join(sameMirror, ".dsh-remote-meta.json"),
      JSON.stringify({
        host: "10.0.0.10",
        port: 22,
        username: "alice",
        alias: "remote-a",
        remotePath: "/home/alice/proj",
      }),
    );

    const crossMirror = path.join(dshHome, "remote-workspaces", "other-host-22", "repo");
    mkdirSync(crossMirror, { recursive: true });
    writeFileSync(
      path.join(crossMirror, ".dsh-remote-meta.json"),
      JSON.stringify({
        host: "10.0.0.20",
        port: 22,
        username: "bob",
        alias: "remote-b",
        remotePath: "/home/bob/repo",
      }),
    );

    let currentCwd = sameSub;
    const sessionId = asSessionId("sess-route-b");
    const fakeCtx = {
      sessions: {
        get: () => ({ id: sessionId, header: { id: sessionId, cwd: currentCwd } }),
      },
      agents: {
        get: () => ({ id: sessionId }),
      },
      tools: {
        // Deliberately NO rw_read_file / rw_exec
        getAll: () => [{ name: "read", description: "local read", parameters: {} }],
        get: () => undefined,
      },
    } as unknown as PluginContext;

    const tunnelPool = new TunnelPool();
    const bridge = new LoopbackMcpBridge({ ctx: fakeCtx, routeOf: () => "C" });
    const capturedArgs: Array<ReadonlyArray<string>> = [];

    const fakeSpawn: SpawnFn = (_cmd, args) => {
      capturedArgs.push(args);
      const child = spawn(process.execPath, [scriptPath], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, FAKE_SSH_MODE: "no_creds" },
      });
      const done = new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
        child.once("close", (code, sig) => resolve({ exitCode: code, signal: sig }));
      });
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        done,
        kill: () => child.kill(),
      };
    };

    const adapter = new RemoteClaudeAdapter({
      ctx: fakeCtx,
      config: BASE_CONFIG,
      box: REMOTE_BOX,
      providerId: "remote-claude-remotea",
      bridge,
      tunnelPool,
      spawnFn: fakeSpawn,
      sshConfigRunner: async (h) =>
        h.includes("remote-a") ? "user alice\nhostname 10.0.0.10\nport 22\n" : undefined,
      mirrorOpts: { env: { DSH_HOME: dshHome } },
    });

    try {
      // 1. Route B -> cd /home/alice/proj/src, NO -R tunnel, --tools default
      const routeB = await collect(
        adapter.stream({
          provider: "remote-claude-remotea",
          model: "claude-sonnet-4-6",
          sessionId,
          messages: [{ role: "user", content: [{ type: "text", text: "pwd" }] }],
        }),
      );
      assert.equal(routeB.at(-1)?.type, "finish");
      assert.deepEqual((routeB.at(-1) as Extract<StreamChunk, { type: "finish" }>).reason, { kind: "stop" });
      assert.equal(capturedArgs.length, 1);
      assert.equal(capturedArgs[0]?.includes("-R"), false, "Route B must NOT open -R tunnel");
      const remoteScript = capturedArgs[0]?.at(-1) ?? "";
      assert.ok(remoteScript.includes("/home/alice/proj/src"), "Route B must map remote cwd");
      assert.ok(remoteScript.includes("'--tools' 'default'"), "Route B must keep native tools");

      // 2. Switch cwd to cross-host mirror without rw_* tools -> MUST fail closed BEFORE spawning!
      currentCwd = crossMirror;
      await assert.rejects(
        () =>
          collect(
            adapter.stream({
              provider: "remote-claude-remotea",
              model: "claude-sonnet-4-6",
              sessionId: asSessionId("sess-route-c-fail"),
              messages: [{ role: "user", content: [{ type: "text", text: "ls" }] }],
            }),
          ),
        (err: unknown) => err instanceof LlmError && err.code === "INVALID_CONFIG",
      );
      assert.equal(capturedArgs.length, 1, "Fail-closed Route C must never spawn SSH");
    } finally {
      adapter.dispose();
      await bridge.close();
      rmSync(dshHome, { recursive: true, force: true });
    }
  });

  it("converts non-UUID DSH sessionId (session-*) to RFC 4122 UUID v4 and isolates concurrent session-title purpose calls", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "rc-uuid-title-"));
    const scriptPath = path.join(tmp, "fake-ssh.mjs");
    writeFileSync(scriptPath, FAKE_SSH_SCRIPT);

    const dshSessionId = asSessionId("session-a3dc0cb7-2aa6-4a40-a253-613dbaa701e8");
    const expectedClaudeUuid = toClaudeSessionUuid(String(dshSessionId));
    assert.match(
      expectedClaudeUuid,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    assert.equal(toClaudeSessionUuid(expectedClaudeUuid), expectedClaudeUuid);

    const fakeCtx = {
      sessions: {
        get: () => ({ id: dshSessionId, header: { id: dshSessionId, cwd: tmp } }),
      },
      agents: {
        get: () => ({ id: dshSessionId }),
      },
      tools: {
        getAll: (): Array<ToolSchema> => [
          { name: "read", description: "Read local file", parameters: { type: "object" } },
        ],
        get: () => ({
          execute: async () => "local-content",
        }),
      },
    } as unknown as PluginContext;

    // Fixed range: this test listens locally, and Windows reserves blocks of the default range.
    const tunnelPool = new TunnelPool({ minPort: 46300, maxPort: 46399 });
    let adapterRef: RemoteClaudeAdapter | undefined;
    const bridge = new LoopbackMcpBridge({
      ctx: fakeCtx,
      routeOf: (sid) => adapterRef?.routeForSession(sid) ?? "A",
      permissionModeOf: (sid) => adapterRef?.permissionModeForSession(sid),
      relay: (sid, name, args, sig, tuId) => adapterRef?.relay(sid, name, args, sig, tuId),
    });

    const forwarders: Array<net.Server> = [];
    const seenScripts: Array<string> = [];

    const fakeSpawn: SpawnFn = (_cmd, args) => {
      const scriptArg = args.at(-1) ?? "";
      seenScripts.push(scriptArg);
      const rIdx = args.indexOf("-R");
      const forwardSpec = rIdx >= 0 ? args[rIdx + 1] : undefined;
      const isAuxNoTunnel = forwardSpec === undefined;

      const stdinProxy = new PassThrough();
      const stdoutProxy = new PassThrough();
      const stderrProxy = new PassThrough();
      let realChild: ReturnType<typeof spawn> | undefined;
      let killed = false;

      const done = (async () => {
        let fwd: net.Server | undefined;
        if (forwardSpec) {
          const parts = forwardSpec.split(":");
          const remotePort = Number(parts[1]);
          const localPort = Number(parts[3]);
          fwd = await startTcpForwarder(remotePort, localPort);
          if (killed) {
            fwd.close();
            return { exitCode: null, signal: "SIGTERM" };
          }
          forwarders.push(fwd);
        }

        const mcpUrlMatch = /http:\/\/127\.0\.0\.1:\d+\/dsh-remote-claude\/mcp\/[^"\\']+/.exec(
          scriptArg,
        );
        const child = spawn(process.execPath, [scriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
          env: {
            ...process.env,
            FAKE_SSH_MODE: isAuxNoTunnel ? "no_creds" : "relay",
            FAKE_MCP_URL: mcpUrlMatch?.[0] ?? "",
          },
        });
        realChild = child;
        if (killed) {
          child.kill();
          fwd?.close();
          return { exitCode: null, signal: "SIGTERM" };
        }

        stdinProxy.pipe(child.stdin!);
        child.stdout!.pipe(stdoutProxy);
        child.stderr!.pipe(stderrProxy);

        return await new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
          child.once("close", (code, sig) => {
            fwd?.close();
            resolve({ exitCode: code, signal: sig });
          });
        });
      })();

      return {
        stdin: stdinProxy,
        stdout: stdoutProxy,
        stderr: stderrProxy,
        done,
        kill: () => {
          killed = true;
          stdinProxy.destroy();
          realChild?.kill();
        },
      };
    };

    const adapter = new RemoteClaudeAdapter({
      ctx: fakeCtx,
      config: BASE_CONFIG,
      box: REMOTE_BOX,
      providerId: "remote-claude-remotea",
      bridge,
      tunnelPool,
      spawnFn: fakeSpawn,
    });
    adapterRef = adapter;

    try {
      // Fire main Turn 1 (with MCP relay) AND concurrent `purpose: "session-title"` sharing the SAME sessionId!
      const mainStep1Promise = collect(
        adapter.stream({
          provider: "remote-claude-remotea",
          model: "claude-opus-5-5",
          sessionId: dshSessionId,
          messages: [{ role: "user", content: [{ type: "text", text: "READ_LOCAL project" }] }],
        }),
      );

      const titlePromise = collect(
        adapter.stream({
          provider: "remote-claude-remotea",
          model: "claude-opus-5-5",
          sessionId: dshSessionId,
          purpose: "session-title" as never,
          system: "Create a concise title",
          messages: [{ role: "user", content: [{ type: "text", text: "Title this session" }] }],
        }),
      );

      const [step1Chunks, titleChunks] = await Promise.all([mainStep1Promise, titlePromise]);

      // 1. Auxiliary title call completed cleanly without killing the main turn!
      assert.deepEqual(titleChunks.at(-1), { type: "finish", reason: { kind: "stop" } });

      // 2. Main turn reached `tool-calls` relay pause cleanly!
      assert.equal(step1Chunks.at(-1)?.type, "finish");
      assert.deepEqual((step1Chunks.at(-1) as Extract<StreamChunk, { type: "finish" }>).reason, { kind: "tool-calls" });
      assert.equal(adapter.routeForSession(String(dshSessionId)), "A");

      const toolEnd = step1Chunks.find(
        (c): c is Extract<StreamChunk, { type: "block-end" }> =>
          c.type === "block-end" && c.block.type === "tool-call",
      );
      assert.ok(toolEnd && toolEnd.block.type === "tool-call");

      // 3. Verify CLI flags: main turn got UUID `--session-id` + DSH sessionId in MCP URL; title got `--no-session-persistence` and NO `-R` / `--session-id`
      const mainScript = seenScripts.find((s) => s.includes("--mcp-config")) ?? "";
      const auxScript = seenScripts.find((s) => s.includes("--no-session-persistence")) ?? "";
      assert.ok(
        mainScript.includes(`'--session-id' '${expectedClaudeUuid}'`),
        "main turn must convert non-UUID DSH sessionId to valid UUID v4",
      );
      assert.ok(
        mainScript.includes("'--allowedTools' 'mcp__dsh__*'"),
        "bridged routes must allow mcp__dsh__* so non-interactive -p mode reaches the DSH bridge",
      );
      assert.ok(
        mainScript.includes(`/dsh-remote-claude/mcp/${encodeURIComponent(String(dshSessionId))}`),
        "MCP URL must keep DSH sessionId for agent/tool lookup",
      );
      assert.ok(!auxScript.includes("--session-id"), "aux purpose call must omit --session-id");
      assert.ok(!auxScript.includes("--mcp-config"), "aux purpose call must omit --mcp-config");
      assert.ok(
        auxScript.includes("'--system-prompt' 'Create a concise title'"),
        "aux purpose call must replace coding system prompt with DSH auxiliary instruction",
      );

      // 4. Resume main turn with tool result -> completes without respawn!
      const toolResult = createToolResultMessage({
        callId: asToolCallId(String(toolEnd.block.id)),
        content: [{ type: "text", text: "WORKSPACE_OK" }],
        isError: false,
      });
      const step2Chunks = await collect(
        adapter.stream({
          provider: "remote-claude-remotea",
          model: "claude-opus-5-5",
          sessionId: dshSessionId,
          messages: [
            { role: "user", content: [{ type: "text", text: "READ_LOCAL project" }] },
            toolResult,
          ],
        }),
      );
      assert.equal(step2Chunks.at(-1)?.type, "finish");
      assert.deepEqual((step2Chunks.at(-1) as Extract<StreamChunk, { type: "finish" }>).reason, { kind: "stop" });
      assert.equal(seenScripts.length, 2, "only 1 persistent main process + 1 ephemeral title process");
    } finally {
      adapter.dispose();
      await bridge.close();
      for (const f of forwarders) {
        f.close();
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("never emits uncaught write EPIPE when the child SSH/CLI process exits immediately before reading stdin", async () => {
    const dshSessionId = asSessionId("session-epipe-regression");
    const fakeCtx = {} as unknown as PluginContext;
    const tunnelPool = new TunnelPool();
    const bridge = new LoopbackMcpBridge({ ctx: fakeCtx, routeOf: () => "A" });

    let uncaught: unknown;
    const onUncaught = (err: unknown) => {
      uncaught = err;
    };
    process.on("uncaughtException", onUncaught);

    // Use the real `defaultSpawnFn` with a child that exits immediately without reading stdin,
    // while `RemoteClaudeProcess` writes credentials + a large prompt payload into the pipe.
    const realImmediateExitSpawn: SpawnFn = (_cmd, _args, opts) =>
      defaultSpawnFn(
        process.execPath,
        ["-e", "process.stderr.write('simulated immediate exit\\n'); process.exit(1);"],
        opts,
      );

    const adapter = new RemoteClaudeAdapter({
      ctx: fakeCtx,
      config: BASE_CONFIG,
      box: { ...REMOTE_BOX, oauthToken: "tok_ephemeral_test" },
      providerId: "remote-claude-remotea",
      bridge,
      tunnelPool,
      spawnFn: realImmediateExitSpawn,
    });

    try {
      const largePrompt = "Hello ".repeat(16_000);
      const chunks = await collect(
        adapter.stream({
          provider: "remote-claude-remotea",
          model: "claude-opus-5-5",
          sessionId: dshSessionId,
          messages: [{ role: "user", content: [{ type: "text", text: largePrompt }] }],
        }),
      );

      // Give libuv I/O callbacks a tick to settle any async WriteWrap EPIPE notifications.
      await new Promise((r) => setTimeout(r, 60));

      assert.equal(uncaught, undefined, "must NOT emit uncaught write EPIPE");
      const last = chunks.at(-1);
      assert.ok(last && last.type === "finish" && last.reason.kind === "error");
      assert.match(last.reason.failure.message, /simulated immediate exit/);
      assert.equal(tunnelPool.activeCount(REMOTE_BOX.host), 0);
    } finally {
      process.off("uncaughtException", onUncaught);
      adapter.dispose();
      await bridge.close();
    }
  });

  it("handles abort mid-tool (next user message not swallowed), abort mid-stream (immediate wakeup & turn alignment), and late parallel relay queuing", async () => {
    const sessionId = asSessionId("session-abort-and-late-relay");
    const fakeCtx = {
      sessions: {
        get(id: string) {
          return id === String(sessionId) ? { id: sessionId, header: { id: sessionId, cwd: process.cwd() } } : undefined;
        },
      },
      agents: {
        get(id: string): DshAgent | undefined {
          return id === String(sessionId) ? { id: sessionId } : undefined;
        },
      },
      tools: {
        getAll: () => [{ name: "read", description: "Read", parameters: { type: "object" } }],
      },
      permissionPresets: {
        current: () => "workspace-write",
        resolve: () => ({ sandbox: "workspace-write", approval: "ask" }),
      },
    } as unknown as PluginContext;

    const tunnelPool = new TunnelPool({ minPort: 46500, maxPort: 46599 });
    let adapterRef: RemoteClaudeAdapter | undefined;
    const bridge = new LoopbackMcpBridge({
      ctx: fakeCtx,
      relay: (sid, name, args, sig, tuid) => adapterRef?.relay(sid, name, args, sig, tuid),
    });

    // Controlled in-process fake child stream so we can test exact abort & relay timing deterministically
    interface FakeProcHandle {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      writtenLines: Array<string>;
      killed: boolean;
      finish: () => void;
    }
    const procs: Array<FakeProcHandle> = [];

    const fakeSpawn: SpawnFn = () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const writtenLines: Array<string> = [];
      let resolveDone!: (v: { exitCode: number | null; signal: string | null }) => void;
      const done = new Promise<{ exitCode: number | null; signal: string | null }>((r) => {
        resolveDone = r;
      });
      let buf = "";
      stdin.setEncoding("utf8");
      stdin.on("data", (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf("\n");
        while (idx !== -1) {
          writtenLines.push(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
          idx = buf.indexOf("\n");
        }
      });

      const handle: FakeProcHandle = {
        stdin,
        stdout,
        stderr,
        writtenLines,
        killed: false,
        finish: () => {
          stdout.end();
          stderr.end();
          resolveDone({ exitCode: 0, signal: null });
        },
      };
      procs.push(handle);
      return {
        stdin,
        stdout,
        stderr,
        done,
        kill: () => {
          handle.killed = true;
          stdout.end();
          stderr.end();
          resolveDone({ exitCode: null, signal: "SIGTERM" });
        },
      };
    };

    const adapter = new RemoteClaudeAdapter({
      ctx: fakeCtx,
      config: { ...BASE_CONFIG, idleTimeoutMs: 5_000 },
      box: REMOTE_BOX,
      providerId: "remote-claude-remotea",
      bridge,
      tunnelPool,
      spawnFn: fakeSpawn,
      abortDrainTimeoutMs: 200,
    });
    adapterRef = adapter;

    try {
      // --- Scenario A: Abort during tool execution -> next user message MUST NOT be swallowed ---
      const step1Promise = collect(
        adapter.stream({
          provider: "remote-claude-remotea",
          model: "claude-sonnet-4-6",
          sessionId,
          messages: [{ role: "user", content: [{ type: "text", text: "First prompt" }] }],
        }),
      );

      // Wait for process 0 to spawn and receive Turn 1
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(procs.length, 1);

      // Inject an MCP tool relay (like Claude calling mcp__dsh__read)
      const ac1 = new AbortController();
      const relay1Promise = adapter.relay(String(sessionId), "read", { path: "a.txt" }, ac1.signal);
      assert.ok(relay1Promise, "relay1 must be accepted");

      // Also test late parallel call arriving while relay1 is parked (High-1):
      const step1Chunks = await step1Promise;
      assert.equal(step1Chunks.at(-1)?.type, "finish");
      assert.deepEqual((step1Chunks.at(-1) as Extract<StreamChunk, { type: "finish" }>).reason, { kind: "tool-calls" });

      // Simulate a late parallel MCP call arriving AFTER Step 1 returned (proc.relays.size > 0)
      const acLate = new AbortController();
      const lateRelayPromise = adapter.relay(String(sessionId), "read", { path: "late.txt" }, acLate.signal);
      assert.ok(lateRelayPromise, "late parallel relay must be queued, not dropped to direct fallback");

      // User aborts during tool execution and sends a brand new user message instead of tool results!
      const staleErr1 = relay1Promise.then(
        () => "resolved",
        (e: Error) => e.message,
      );
      const staleErrLate = lateRelayPromise.then(
        () => "resolved",
        (e: Error) => e.message,
      );

      const nextUserPromise = collect(
        adapter.stream({
          provider: "remote-claude-remotea",
          model: "claude-sonnet-4-6",
          sessionId,
          messages: [
            { role: "user", content: [{ type: "text", text: "First prompt" }] },
            { role: "user", content: [{ type: "text", text: "BRAND_NEW_PROMPT" }] },
          ],
        }),
      );

      await new Promise((r) => setTimeout(r, 30));
      assert.equal(procs[0]?.killed, true, "wedged process with stale relays must be killed");
      assert.match(await staleErr1, /killed/i);
      assert.match(await staleErrLate, /killed/i);
      assert.equal(procs.length, 2, "must spawn fresh/resumed process for new user message");
      assert.ok(
        procs[1]!.writtenLines.some((l) => l.includes("BRAND_NEW_PROMPT")),
        "new user prompt must be written instead of swallowed",
      );

      // Emit a streaming text chunk then abort mid-stream (Scenario B: High-3)
      procs[1]!.stdout.write(
        `${JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { id: "m1" } } })}\n`,
      );
      procs[1]!.stdout.write(
        `${JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } })}\n`,
      );
      procs[1]!.stdout.write(
        `${JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } } })}\n`,
      );
      procs[1]!.stdout.write(
        `${JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: toClaudeSessionUuid(String(sessionId)) })}\n`,
      );

      const turn2Chunks = await nextUserPromise;
      assert.equal(turn2Chunks.at(-1)?.type, "finish");
      assert.deepEqual((turn2Chunks.at(-1) as Extract<StreamChunk, { type: "finish" }>).reason, { kind: "stop" });

      // --- Scenario B: Abort mid-stream while CLI is silent -> must wake up immediately & align next turn ---
      const abortCtrl = new AbortController();
      const t0 = Date.now();
      const abortedTurnPromise = collect(
        adapter.stream({
          provider: "remote-claude-remotea",
          model: "claude-sonnet-4-6",
          sessionId,
          signal: abortCtrl.signal,
          messages: [{ role: "user", content: [{ type: "text", text: "LONG_STREAM" }] }],
        }),
      );
      await new Promise((r) => setTimeout(r, 20));
      // Emit partial frame, then abort while CLI still sends trailing frames + result
      procs[1]!.stdout.write(
        `${JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { id: "m_abort" } } })}\n`,
      );
      abortCtrl.abort();
      // CLI emits leftover frame + terminal result in response to interrupt
      await new Promise((r) => setTimeout(r, 20));
      procs[1]!.stdout.write(
        `${JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "STALE_TAIL" } } })}\n`,
      );
      procs[1]!.stdout.write(
        `${JSON.stringify({ type: "result", subtype: "interrupted", is_error: false, session_id: toClaudeSessionUuid(String(sessionId)) })}\n`,
      );

      const abortedChunks = await abortedTurnPromise;
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 1_000, `abort must wake immediately without waiting idleTimeoutMs (took ${elapsed}ms)`);
      assert.equal(abortedChunks.at(-1)?.type, "finish");
      assert.equal((abortedChunks.at(-1) as { reason: { kind: string } }).reason.kind, "aborted");

      // Next turn on the SAME reused process MUST receive its own answer (not STALE_TAIL or old result!)
      const turnAfterAbortPromise = collect(
        adapter.stream({
          provider: "remote-claude-remotea",
          model: "claude-sonnet-4-6",
          sessionId,
          messages: [{ role: "user", content: [{ type: "text", text: "AFTER_ABORT" }] }],
        }),
      );
      await new Promise((r) => setTimeout(r, 20));
      procs[1]!.stdout.write(
        `${JSON.stringify({ type: "assistant", message: { id: "m_clean", content: [{ type: "text", text: "CLEAN_NEXT_ANSWER" }] } })}\n`,
      );
      procs[1]!.stdout.write(
        `${JSON.stringify({ type: "result", subtype: "success", is_error: false })}\n`,
      );
      const cleanChunks = await turnAfterAbortPromise;
      const textBlocks = cleanChunks
        .filter((c) => c.type === "text-delta")
        .map((c) => (c as { text: string }).text)
        .join("");
      assert.equal(textBlocks, "CLEAN_NEXT_ANSWER", "next turn must not receive stale frames from aborted turn");
      assert.equal(cleanChunks.at(-1)?.type, "finish");
      assert.deepEqual((cleanChunks.at(-1) as Extract<StreamChunk, { type: "finish" }>).reason, { kind: "stop" });
    } finally {
      adapter.dispose();
      await bridge.close();
    }
  });

  it("enforces fail-closed permission resolution, preserves trailing tool results after crash, persists startedSessions, retries already-in-use with --resume, and formats object errors", async () => {
    // High-4: resolvePermissionMode fail-closed
    assert.equal(resolvePermissionMode("dsh", "workspace-write"), "acceptEdits");
    assert.equal(resolvePermissionMode("dsh", "danger-full-access"), "bypassPermissions");
    assert.equal(resolvePermissionMode("dsh", "read-only"), "plan");
    assert.equal(resolvePermissionMode("dsh", "custom"), "plan");
    assert.equal(resolvePermissionMode("dsh", "auto"), "plan");
    assert.equal(resolvePermissionMode("dsh", undefined), "plan");
    assert.equal(resolvePermissionMode("acceptEdits", "read-only"), "acceptEdits");

    // Low-15: formatCliErrorItem never yields [object Object]
    const tr = new StreamTranslator({ relayEnabled: false });
    [...tr.push({ type: "result", is_error: true, errors: [{ message: "quota exceeded" }, { code: 429 }] })];
    assert.ok(tr.finishReason && tr.finishReason.kind === "error");
    assert.equal(tr.finishReason.failure.message.includes("[object Object]"), false);
    assert.match(tr.finishReason.failure.message, /quota exceeded/);

    // Med-5 + Med-6: trailing tool results after process exit + already-in-use auto-retry + disk persistence
    const dshHome = mkdtempSync(path.join(tmpdir(), "rc-persist-"));
    const sessionId = asSessionId("session-persist-retry");
    const fakeCtx = {
      sessions: {
        get(id: string) {
          return id === String(sessionId) ? { id: sessionId, header: { id: sessionId, cwd: dshHome } } : undefined;
        },
      },
      permissionPresets: {
        current: () => "custom",
        resolve: () => {
          throw new Error('permission: unknown preset "custom"');
        },
      },
    } as unknown as PluginContext;

    const tunnelPool = new TunnelPool({ minPort: 46600, maxPort: 46699 });
    const bridge = new LoopbackMcpBridge({ ctx: fakeCtx });
    const spawnedScripts: Array<string> = [];
    const writtenPrompts: Array<string> = [];

    let callNum = 0;
    const fakeSpawn: SpawnFn = (_cmd, args) => {
      callNum++;
      const script = args.at(-1) ?? "";
      spawnedScripts.push(script);
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let resolveDone!: (v: { exitCode: number | null; signal: string | null }) => void;
      const done = new Promise<{ exitCode: number | null; signal: string | null }>((r) => {
        resolveDone = r;
      });
      const attempt = callNum;
      stdin.setEncoding("utf8");
      stdin.on("data", (chunk: string) => {
        for (const line of chunk.split("\n")) {
          if (line.startsWith("{")) {
            writtenPrompts.push(line);
            if (attempt === 1) {
              // Simulate real Claude Code CLI exiting 1 with stderr `Error: Session ID ... is already in use.`
              // (before emitting any JSON frame on stdout).
              stderr.end("Error: Session ID b8508b7b-0535-47db-b310-9d53c23b45c7 is already in use.\n");
              stdout.end();
              resolveDone({ exitCode: 1, signal: null });
            } else {
              stdout.write(
                `${JSON.stringify({ type: "assistant", message: { id: `m_${attempt}`, content: [{ type: "text", text: "RESUMED_OK" }] } })}\n`,
              );
              stdout.write(`${JSON.stringify({ type: "result", subtype: "success", is_error: false })}\n`);
            }
          }
        }
      });
      return {
        stdin,
        stdout,
        stderr,
        done,
        kill: () => {
          stdout.end();
          stderr.end();
          resolveDone({ exitCode: 0, signal: null });
        },
      };
    };

    const adapter1 = new RemoteClaudeAdapter({
      ctx: fakeCtx,
      config: BASE_CONFIG,
      box: { ...REMOTE_BOX, bridge: false },
      providerId: "remote-claude-remotea",
      bridge,
      tunnelPool,
      spawnFn: fakeSpawn,
      startedSessionsOpts: { env: { DSH_HOME: dshHome } },
    });

    try {
      const toolMsg = createToolResultMessage({
        callId: asToolCallId("call-lost-relay"),
        content: [{ type: "text", text: "RECOVERED_TOOL_OUTPUT_42" }],
        isError: false,
      });

      const chunks = await collect(
        adapter1.stream({
          provider: "remote-claude-remotea",
          model: "claude-sonnet-4-6",
          sessionId,
          messages: [
            { role: "user", content: [{ type: "text", text: "Run tool" }] },
            toolMsg,
          ],
        }),
      );

      assert.equal(chunks.at(-1)?.type, "finish");
      assert.deepEqual((chunks.at(-1) as Extract<StreamChunk, { type: "finish" }>).reason, { kind: "stop" });
      assert.equal(spawnedScripts.length, 2, "must auto-retry with --resume on already-in-use error");
      assert.ok(spawnedScripts[0]?.includes("--session-id"));
      assert.ok(spawnedScripts[1]?.includes("--resume"));
      // Because permissionPresets.resolve("custom") threw, Route D must fail closed to `--permission-mode plan`!
      assert.ok(spawnedScripts[0]?.includes("'--permission-mode' 'plan'"), "custom preset must fail closed to plan");
      // Trailing tool result must be preserved in the prompt instead of sending empty text
      assert.ok(
        writtenPrompts.some((p) => p.includes("RECOVERED_TOOL_OUTPUT_42")),
        "trailing tool result must be forwarded when process died/restarted mid-relay",
      );

      // A brand new adapter instance simulating DSH restart must load startedSessions from disk and immediately use --resume
      const adapter2 = new RemoteClaudeAdapter({
        ctx: fakeCtx,
        config: BASE_CONFIG,
        box: { ...REMOTE_BOX, bridge: false },
        providerId: "remote-claude-remotea",
        bridge,
        tunnelPool,
        spawnFn: fakeSpawn,
        startedSessionsOpts: { env: { DSH_HOME: dshHome } },
      });
      try {
        const restartedChunks = await collect(
          adapter2.stream({
            provider: "remote-claude-remotea",
            model: "claude-sonnet-4-6",
            sessionId,
            messages: [{ role: "user", content: [{ type: "text", text: "After restart" }] }],
          }),
        );
        assert.equal(restartedChunks.at(-1)?.type, "finish");
        assert.deepEqual((restartedChunks.at(-1) as Extract<StreamChunk, { type: "finish" }>).reason, { kind: "stop" });
        assert.ok(
          spawnedScripts[2]?.includes("--resume"),
          "new adapter after restart must use --resume from persisted started-sessions.json",
        );
      } finally {
        adapter2.dispose();
      }
    } finally {
      adapter1.dispose();
      await bridge.close();
      rmSync(dshHome, { recursive: true, force: true });
    }
  });
});
