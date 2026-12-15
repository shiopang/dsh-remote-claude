import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { RemoteClaudeAdapter } from "../src/adapter.js";
import type { PluginConfig, RemoteBoxConfig } from "../src/config.js";
import type { PluginContext } from "../src/dsh.js";
import { LoopbackMcpBridge } from "../src/mcp-bridge.js";
import {
  buildModelCatalog,
  BUILTIN_MODELS,
  decodeCliModels,
  inferContextWindow,
  parseModelFamilyVersion,
  probeRemoteCliModels,
  simplifyModelCatalog,
} from "../src/models.js";
import type { SpawnFn } from "../src/process.js";
import { TunnelPool } from "../src/tunnel.js";

const FAKE_PROBE_SCRIPT = `
import readline from "node:readline";

const delayMs = Number(process.env.FAKE_PROBE_DELAY_MS || "0");
const mode = process.env.FAKE_PROBE_MODE || "ok";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg?.type !== "control_request" || msg?.request?.subtype !== "list_models") return;

  setTimeout(() => {
    if (mode === "error") {
      process.stdout.write(JSON.stringify({
        type: "control_response",
        response: { subtype: "error", request_id: msg.request_id, error: "not logged in" },
      }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: msg.request_id,
        response: {
          models: [
            {
              value: "default",
              resolvedModel: "claude-fable-5-1",
              displayName: "Default (Fable 5.1)",
              description: "Recommended · 1M context",
              supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            },
            {
              value: "claude-opus-5",
              resolvedModel: "claude-opus-5",
              displayName: "Opus 5",
              description: "Opus 5 with 1M context",
              supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
            },
            {
              value: "claude-future-6[1m]",
              resolvedModel: "claude-future-6[1m]",
              displayName: "Claude Future 6 (1M)",
              description: "Brand new model from remote CLI",
              supportedEffortLevels: ["medium", "high", "max"],
            },
          ],
        },
      },
    }) + "\\n");
  }, delayMs);
});
`;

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

describe("Remote CLI async model discovery & catalog", () => {
  it("decodes CLI list_models payloads and builds modern merged catalogs", () => {
    const decoded = decodeCliModels({
      models: [
        {
          value: "claude-opus-5",
          resolvedModel: "claude-opus-5-20261101",
          displayName: "Opus 5",
          description: "Opus 5 with 1M context",
          supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
        },
        {
          value: "claude-future-6[1m]",
          resolvedModel: "claude-future-6[1m]",
          displayName: "Future 6",
          efforts: ["high", "max"],
        },
        { invalid: true },
      ],
    });

    assert.equal(decoded.length, 2);
    assert.deepEqual(decoded[0]?.efforts, ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(decoded[1]?.efforts, ["high", "max"]);

    const merged = buildModelCatalog(decoded);
    assert.deepEqual(
      merged.map((m) => m.id),
      ["claude-opus-5", "claude-future-6[1m]"],
    );
    assert.equal(merged[0]?.contextWindow, 1_000_000);
    assert.equal(merged[1]?.contextWindow, 1_000_000);

    // Fallback floor includes latest Claude 5 / Fable 5.1 lineup
    const fallback = buildModelCatalog([]);
    assert.ok(fallback.some((m) => m.id === "claude-fable-5-1"));
    assert.ok(fallback.some((m) => m.id === "claude-opus-5"));
    assert.ok(fallback.some((m) => m.id === "claude-sonnet-5"));
    assert.equal(inferContextWindow("custom[1m]", undefined, undefined), 1_000_000);
    assert.equal(inferContextWindow("custom", "Model with 1M context", undefined), 1_000_000);
    assert.equal(inferContextWindow("custom", undefined, undefined), 200_000);
  });

  it("simplifies model catalog to keep only the newest version per Claude family while keeping resolveModel full", async () => {
    assert.deepEqual(parseModelFamilyVersion("claude-opus-5-5"), {
      family: "opus",
      version: [5, 5],
      variant: "",
    });
    assert.deepEqual(parseModelFamilyVersion("claude-haiku-4-5-20251001"), {
      family: "haiku",
      version: [4, 5],
      variant: "",
    });

    const full14 = buildModelCatalog([
      { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default", efforts: ["high"] },
      { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", efforts: ["high"] },
      { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5", efforts: ["high"] },
      { value: "fable", resolvedModel: "claude-fable-5-2", displayName: "Fable 5.2", efforts: ["high"] },
      { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku 5.5", efforts: ["high"] },
      { value: "claude-fable-5-1", resolvedModel: "claude-fable-5-1", displayName: "Fable 5.1", efforts: ["high"] },
      { value: "claude-haiku-4-5-20251001", resolvedModel: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5", efforts: [] },
      { value: "claude-sonnet-5", resolvedModel: "claude-sonnet-5", displayName: "Sonnet 5", efforts: ["high"] },
      { value: "claude-opus-5", resolvedModel: "claude-opus-5", displayName: "Opus 5", efforts: ["high"] },
      { value: "claude-opus-4-8", resolvedModel: "claude-opus-4-8", displayName: "Opus 4.8", efforts: ["high"] },
      { value: "claude-opus-4-6", resolvedModel: "claude-opus-4-6", displayName: "Opus 4.6", efforts: ["high"] },
      { value: "custom-router-model", resolvedModel: "custom-router-model", displayName: "Custom", efforts: [] },
    ]);

    const simplified = simplifyModelCatalog(full14);
    assert.deepEqual(
      simplified.map((m) => m.id),
      [
        "claude-opus-5-5",
        "claude-sonnet-5-5",
        "claude-fable-5-2",
        "claude-haiku-5-5",
        "custom-router-model",
      ],
    );

    // Verify adapter listModels simplifies while resolveModel still resolves older pinned models
    const emitted: Array<string> = [];
    const fakeCtx = {
      emit(event: string) {
        emitted.push(event);
      },
    } as unknown as PluginContext;

      const bridge = new LoopbackMcpBridge({ ctx: fakeCtx, routeOf: () => "A" });
    const adapter = new RemoteClaudeAdapter({
      ctx: fakeCtx,
      config: { ...BASE_CONFIG, simplifyModels: true },
      box: REMOTE_BOX,
      providerId: "remote-claude-remotea",
      bridge,
      tunnelPool: new TunnelPool(),
      // Return empty probe immediately so BUILTIN_MODELS is exercised cleanly
      spawnFn: () => {
        throw new Error("no ssh in unit test");
      },
      modelProbeFirstWaitMs: 0,
    });

    try {
      const listed = await adapter.listModels("remote-claude-remotea");
      assert.deepEqual(
        listed.map((m) => m.id),
        ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-haiku-5-5"],
      );

      // Older model still resolves cleanly for existing sessions!
      const older = await adapter.resolveModel("remote-claude-remotea", "claude-opus-4-6");
      assert.equal(older.id, "claude-opus-4-6");
      assert.equal(older.context?.contextWindow, 200_000);

      // Toggling simplifyModels off live emits llm/models-updated and shows full catalog
      adapter.updateRuntime({ ...BASE_CONFIG, simplifyModels: false }, REMOTE_BOX);
      assert.ok(emitted.includes("llm/models-updated"));
      const expanded = await adapter.listModels("remote-claude-remotea");
      assert.equal(expanded.length, BUILTIN_MODELS.length);
    } finally {
      adapter.dispose();
      await bridge.close();
    }
  });

  it("probes remote CLI via control_request without -R tunnel and cleans up child process", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "rc-probe-"));
    const scriptPath = path.join(tmp, "fake-probe.mjs");
    writeFileSync(scriptPath, FAKE_PROBE_SCRIPT);

    let capturedArgs: ReadonlyArray<string> = [];
    let killed = false;

    const fakeSpawn: SpawnFn = (_cmd, args) => {
      capturedArgs = args;
      const child = spawn(process.execPath, [scriptPath], { stdio: ["pipe", "pipe", "pipe"] });
      const done = new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
        child.once("close", (code, sig) => resolve({ exitCode: code, signal: sig }));
      });
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        done,
        kill: () => {
          killed = true;
          child.kill();
        },
      };
    };

    try {
      const models = await probeRemoteCliModels({
        host: "alice@remote-a",
        command: "claude",
        spawnFn: fakeSpawn,
        timeoutMs: 5_000,
      });

      assert.equal(capturedArgs.includes("-R"), false, "model probe must not open an -R tunnel");
      assert.ok(
        (capturedArgs.at(-1) ?? "").includes("--no-session-persistence"),
        "model probe must pass --no-session-persistence",
      );
      assert.equal(killed, true, "short-lived probe process must be killed once answered");
      assert.equal(models.length, 3);
      assert.equal(models[2]?.value, "claude-future-6[1m]");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reports probe failures, backs off automatic retries, and discards answers from a previous host", async () => {
    const ctx = {} as unknown as PluginContext;
    const bridge = new LoopbackMcpBridge({ ctx });
    const spawns: Array<{ host: string; fail(stderr: string): void; answer(id: string): void }> = [];
    const spawnFn: SpawnFn = (_cmd, args) => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let settle!: (v: { exitCode: number | null; signal: string | null }) => void;
      let input = "";
      stdin.on("data", (c: Buffer) => (input += c.toString("utf8")));
      spawns.push({
        host: args.at(-2) ?? "",
        fail: (text) => {
          stderr.write(text);
          setTimeout(() => settle({ exitCode: 255, signal: null }), 5);
        },
        answer: (id) => {
          const { request_id } = JSON.parse(input) as { request_id: string };
          const response = { models: [{ value: id, resolvedModel: id, displayName: id }] };
          stdout.write(
            `${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id, response } })}\n`,
          );
        },
      });
      return { stdin, stdout, stderr, done: new Promise((r) => (settle = r)), kill: () => {} };
    };
    const adapter = new RemoteClaudeAdapter({
      ctx,
      config: BASE_CONFIG,
      box: REMOTE_BOX,
      providerId: "remote-claude-remotea",
      bridge,
      tunnelPool: new TunnelPool(),
      spawnFn,
      modelProbeFirstWaitMs: 0,
    });
    const tick = () => new Promise((r) => setTimeout(r, 20));
    try {
      const first = adapter.probeModelsAsync(true);
      spawns[0]!.fail("Connection refused");
      await first;
      assert.equal(adapter.statusSnapshot().probeError, "Connection refused");

      await adapter.listModels("remote-claude-remotea");
      assert.equal(spawns.length, 1, "opening the picker must not retry right after a failure");

      const manual = adapter.probeModelsAsync(true);
      assert.equal(spawns.length, 2, "a manual probe always runs");
      await tick();
      adapter.updateRuntime(BASE_CONFIG, { ...REMOTE_BOX, host: "alice@remote-b" });
      assert.equal(spawns[2]?.host, "alice@remote-b");
      spawns[1]!.answer("claude-old-host-1");
      await manual;
      await tick();
      assert.equal(adapter.statusSnapshot().probedCount, 0);
      spawns[2]!.answer("claude-new-host-1");
      await tick();
      const status = adapter.statusSnapshot();
      assert.deepEqual(status.listedModels.map((m) => m.id), ["claude-new-host-1"]);
      assert.equal(status.probeError, undefined);

      // A newer version must not borrow the name of an older one that shares its prefix
      const newer = await adapter.resolveModel("remote-claude-remotea", "claude-opus-5-9");
      assert.equal(newer.name, "claude-opus-5-9");
      const dated = await adapter.resolveModel("remote-claude-remotea", "claude-opus-5-5-20261101");
      assert.equal(dated.name, "Claude Opus 5.5");
    } finally {
      adapter.dispose();
      await bridge.close();
    }
  });

  it("emits llm/models-updated when async probe completes and serves probed metadata in listModels/resolveModel", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "rc-adapter-probe-"));
    const scriptPath = path.join(tmp, "fake-probe.mjs");
    writeFileSync(scriptPath, FAKE_PROBE_SCRIPT);

    const emitted: Array<{ event: string; args: Array<unknown> }> = [];
    const fakeCtx = {
      emit(event: string, ...args: Array<unknown>) {
        emitted.push({ event, args });
      },
    } as unknown as PluginContext;

    const fakeSpawn: SpawnFn = () => {
      const child = spawn(process.execPath, [scriptPath], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, FAKE_PROBE_DELAY_MS: "120" },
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

    const bridge = new LoopbackMcpBridge({ ctx: fakeCtx, routeOf: () => "A" });
    const adapter = new RemoteClaudeAdapter({
      ctx: fakeCtx,
      config: BASE_CONFIG,
      box: REMOTE_BOX,
      providerId: "remote-claude-remotea",
      bridge,
      tunnelPool: new TunnelPool(),
      spawnFn: fakeSpawn,
      // Short first-wait so listModels returns fallback immediately while probe finishes async
      modelProbeFirstWaitMs: 20,
    });

    try {
      // 1. First listModels returns modern BUILTIN_MODELS immediately (non-blocking)
      const initial = await adapter.listModels("remote-claude-remotea");
      assert.equal(initial.length, BUILTIN_MODELS.length);
      assert.ok(initial.some((m) => m.id === "claude-fable-5-1"));

      // 2. Await background probe completion -> emits llm/models-updated
      await adapter.probeModelsAsync(false);
      assert.deepEqual(emitted, [
        { event: "llm/models-updated", args: ["remote-claude-remotea"] },
      ]);

      // 3. Subsequent listModels & resolveModel reflect newly probed remote CLI models
      const updated = await adapter.listModels("remote-claude-remotea");
      assert.ok(updated.some((m) => m.id === "claude-future-6[1m]"));

      const resolved = await adapter.resolveModel("remote-claude-remotea", "claude-future-6[1m]");
      assert.equal(resolved.context?.contextWindow, 1_000_000);
      assert.deepEqual(
        resolved.reasoning?.efforts.map((e) => String(e.id)),
        ["medium", "high", "max"],
      );
    } finally {
      adapter.dispose();
      await bridge.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
