import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import type { GenerateOptions, StreamChunk } from "@deepseek-ai/dsh-llm";
import { RemoteClaudeAdapter } from "../src/adapter.js";
import type { PluginConfig } from "../src/config.js";
import type { PluginContext } from "../src/dsh.js";
import { LoopbackMcpBridge } from "../src/mcp-bridge.js";
import { PROBE_LOGIN_GUARD } from "../src/models.js";
import type { SpawnFn } from "../src/process.js";
import { isAuthenticatedFrame } from "../src/startup-gate.js";
import { TunnelPool } from "../src/tunnel.js";

const CONFIG: PluginConfig = {
  route: "direct",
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
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

function harness(oauthToken: string) {
  const procs: Array<{ emit(frame: unknown): void }> = [];
  const spawnFn: SpawnFn = () => {
    const stdout = new PassThrough();
    let settle!: (v: { exitCode: number | null; signal: string | null }) => void;
    const done = new Promise<{ exitCode: number | null; signal: string | null }>((r) => {
      settle = r;
    });
    procs.push({ emit: (frame) => stdout.write(`${JSON.stringify(frame)}\n`) });
    return {
      stdin: new PassThrough(),
      stdout,
      stderr: new PassThrough(),
      done,
      kill: () => settle({ exitCode: null, signal: "SIGTERM" }),
    };
  };
  const ctx = {} as unknown as PluginContext;
  const bridge = new LoopbackMcpBridge({ ctx });
  const adapter = new RemoteClaudeAdapter({
    ctx,
    config: CONFIG,
    box: { name: "x", host: "user@remote-a", bridge: false, command: "", oauthToken, models: ["m"] },
    providerId: "remote-claude-x",
    bridge,
    tunnelPool: new TunnelPool(),
    spawnFn,
    abortDrainTimeoutMs: 50,
  });
  const call = async (extra: Record<string, unknown>) => {
    const out: Array<StreamChunk> = [];
    const options = {
      provider: "remote-claude-x",
      model: "m",
      sessionId: "session-login-refresh",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      ...extra,
    } as unknown as GenerateOptions;
    for await (const chunk of adapter.stream(options)) out.push(chunk);
    return out;
  };
  const close = async () => {
    adapter.dispose();
    await bridge.close();
  };
  return { procs, call, close };
}

describe("remote login refresh safety", () => {
  it("does not treat pre-authentication frames as proof of authentication", () => {
    // Order observed from the real CLI with an expired login: init, status, api_retry, ...
    for (const type of ["system", "control_response", "control_request", "user"]) {
      assert.equal(isAuthenticatedFrame({ type }), false, type);
    }
    for (const type of ["stream_event", "assistant", "rate_limit_event", "result"]) {
      assert.equal(isAuthenticatedFrame({ type }), true, type);
    }
  });

  it("starts the title call only after the main turn got an API answer, not after init", async () => {
    const { procs, call, close } = harness("");
    try {
      const main = call({});
      await tick();
      const title = call({ purpose: "session-title" });
      procs[0]!.emit({ type: "system", subtype: "init", session_id: "s" });
      procs[0]!.emit({ type: "system", subtype: "api_retry", session_id: "s" });
      await tick();
      assert.equal(procs.length, 1, "init and api_retry must not release the gate");
      procs[0]!.emit({ type: "stream_event", event: { type: "message_start", message: { id: "1" } } });
      await tick();
      assert.equal(procs.length, 2);
      procs[0]!.emit(RESULT);
      procs[1]!.emit(RESULT);
      await Promise.all([main, title]);
    } finally {
      await close();
    }
  });

  it("never starts a process for a call cancelled while it was queued", async () => {
    const { procs, call, close } = harness("");
    try {
      const main = call({});
      await tick();
      const abort = new AbortController();
      const title = call({ purpose: "session-title", signal: abort.signal });
      await tick();
      abort.abort();
      procs[0]!.emit(RESULT);
      const chunks = await title;
      await main;
      const last = chunks.at(-1);
      assert.ok(last?.type === "finish" && last.reason.kind === "aborted");
      assert.equal(procs.length, 1);
    } finally {
      await close();
    }
  });

  it("does not queue startups when a long-lived token is configured", async () => {
    const { procs, call, close } = harness("sk-test");
    try {
      const main = call({});
      const title = call({ purpose: "session-title" });
      await tick();
      assert.equal(procs.length, 2);
      procs[0]!.emit(RESULT);
      procs[1]!.emit(RESULT);
      await Promise.all([main, title]);
    } finally {
      await close();
    }
  });

  it("skips the model probe only when the saved Claude login is due for a refresh", (t) => {
    const sh = (
      process.platform === "win32"
        ? ["C:\\Program Files\\Git\\bin\\sh.exe", "C:\\Program Files\\Git\\usr\\bin\\sh.exe"]
        : ["/bin/sh", "/usr/bin/sh"]
    ).find((p) => existsSync(p));
    if (!sh) {
      t.skip("No POSIX sh available on this host");
      return;
    }
    const dir = mkdtempSync(path.join(tmpdir(), "rc-guard-"));
    const run = (credentials: unknown, token = "") => {
      const file = path.join(dir, ".credentials.json");
      rmSync(file, { force: true });
      if (credentials !== undefined) {
        writeFileSync(file, JSON.stringify(credentials, null, 2));
      }
      const res = spawnSync(sh, ["-c", PROBE_LOGIN_GUARD, "sh", "echo", "STARTED"], {
        encoding: "utf8",
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: dir.replaceAll("\\", "/"),
          CLAUDE_CODE_OAUTH_TOKEN: token,
        },
      });
      return { started: res.stdout.trim() === "STARTED", status: res.status, stderr: res.stderr };
    };
    const login = (msFromNow: number) => ({
      claudeAiOauth: {
        accessToken: "a",
        expiresAt: Date.now() + msFromNow,
        refreshTokenExpiresAt: Date.now() + 864e5,
        scopes: ["user:inference"],
      },
    });
    try {
      assert.equal(run(login(3_600_000)).started, true, "valid login");
      const expired = run(login(-1_000));
      assert.equal(expired.started, false);
      assert.equal(expired.status, 75);
      assert.match(expired.stderr, /model probe skipped/);
      assert.equal(run(login(300_000)).started, false, "expires within the margin");
      assert.equal(run(login(-1_000), "sk-test").started, true, "a long-lived token never refreshes");
      assert.equal(run(undefined).started, true, "no credentials file");
      const mcp = { mcpOAuth: { x: { expiresAt: Date.now() - 1_000 } } };
      assert.equal(run({ ...login(3_600_000), ...mcp }).started, true, "expired MCP login is unrelated");
      assert.equal(run({ ...mcp, ...login(3_600_000) }).started, true);
      assert.equal(run({ ...mcp, ...login(-1_000) }).started, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
