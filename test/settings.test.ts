import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";
import { Context } from "@deepseek-ai/cordis";
import * as plugin from "../src/adapter.js";
import type { PluginConfig } from "../src/config.js";
import type { PluginContext } from "../src/dsh.js";
import {
  applySettingsPatch,
  loadEffectiveConfig,
  loadStartedSessions,
  normalizeRoutePreference,
  saveEffectiveConfig,
  saveStartedSessions,
  SETTINGS_API_PREFIX,
  settingsFilePath,
} from "../src/settings-store.js";

const DEFAULT_CFG: PluginConfig = {
  route: "auto",
  dshRemoteCwdMapping: true,
  simplifyModels: true,
  command: "claude",
  permissionMode: "dsh",
  idleTimeoutMs: 1_800_000,
  processIdleMs: 1_800_000,
  maxProcesses: 2,
  debug: false,
  boxes: [
    {
      name: "dev-server",
      host: "user@remote-a",
      bridge: true,
      command: "",
      oauthToken: "kept-secret",
      models: [],
    },
  ],
};

describe("Settings persistence, Cordis v4 webServer API & browser client bundle", () => {
  it("validates patches, normalizes legacy route values, preserves oauthToken, and persists to $DSH_HOME", () => {
    const dshHome = mkdtempSync(path.join(tmpdir(), "rc-settings-"));
    try {
      assert.equal(normalizeRoutePreference("B"), "bridge");
      assert.equal(normalizeRoutePreference("A"), "direct");
      assert.equal(normalizeRoutePreference("auto"), "auto");

      const badHost = applySettingsPatch(DEFAULT_CFG, {
        boxes: [{ name: "Evil", host: "-oProxyCommand=calc", bridge: true }],
      });
      assert.equal(badHost.ok, false);

      const badDup = applySettingsPatch(DEFAULT_CFG, {
        boxes: [
          { name: "dev-server", host: "user@remote-a", bridge: true },
          { name: "Dev-Server", host: "other@remote-a", bridge: true },
        ],
      });
      assert.equal(badDup.ok, false);

      const ok = applySettingsPatch(DEFAULT_CFG, {
        simplifyModels: false,
        route: "bridge",
        maxProcesses: 3,
        boxes: [{ name: "dev-server", host: "user@remote-a", bridge: false }],
      });
      assert.equal(ok.ok, true);
      if (!ok.ok) return;

      assert.equal(ok.config.simplifyModels, false);
      assert.equal(ok.config.route, "bridge");
      assert.equal(ok.config.maxProcesses, 3);
      assert.equal(ok.config.boxes[0]?.bridge, false);
      // Existing oauthToken preserved when omitted in UI patch
      assert.equal(ok.config.boxes[0]?.oauthToken, "kept-secret");

      // Omitting `bridge` in a subsequent PUT must preserve `prev.bridge = false` (fail-closed!)
      const omitBridge = applySettingsPatch(ok.config, {
        idleTimeoutMs: 120_000,
        processIdleMs: 300_000,
        boxes: [{ name: "dev-server", host: "user@remote-a" }],
      });
      assert.equal(omitBridge.ok, true);
      if (!omitBridge.ok) return;
      assert.equal(omitBridge.config.boxes[0]?.bridge, false, "omitted bridge must keep prev=false");
      assert.equal(omitBridge.config.idleTimeoutMs, 120_000);
      assert.equal(omitBridge.config.processIdleMs, 300_000);

      // Persisted started-sessions round-trip
      const started = new Set(["user@remote-a\0session-1", "user@remote-a\0session-2"]);
      saveStartedSessions(started, { env: { DSH_HOME: dshHome } });
      const loadedStarted = loadStartedSessions({ env: { DSH_HOME: dshHome } });
      assert.deepEqual([...loadedStarted], [...started]);

      saveEffectiveConfig(ok.config, { env: { DSH_HOME: dshHome } });
      const reloaded = loadEffectiveConfig(DEFAULT_CFG, { env: { DSH_HOME: dshHome } });
      assert.equal(reloaded.simplifyModels, false);
      assert.equal(reloaded.route, "bridge");
      assert.equal(reloaded.boxes[0]?.bridge, false);
    } finally {
      rmSync(dshHome, { recursive: true, force: true });
    }
  });

  it("keeps valid settings when one field or box is invalid, warns, and backs up the original", () => {
    const dshHome = mkdtempSync(path.join(tmpdir(), "rc-invalid-"));
    const opts = { env: { DSH_HOME: dshHome } };
    const file = settingsFilePath(opts);
    const base: PluginConfig = { ...DEFAULT_CFG, boxes: [] };
    try {
      const warnings: Array<string> = [];
      const warn = (msg: string) => warnings.push(msg);

      // Missing file is normal, not a warning
      assert.deepEqual(loadEffectiveConfig(base, opts, warn), base);
      assert.equal(warnings.length, 0);

      mkdirSync(path.dirname(file), { recursive: true });
      const partlyBad = JSON.stringify({
        simplifyModels: false,
        idleTimeoutMs: 1,
        boxes: [
          { name: "good", host: "user@remote-a", oauthToken: "kept-secret" },
          { name: "bad", host: "-oProxyCommand=calc" },
        ],
      });
      writeFileSync(file, partlyBad);
      const loaded = loadEffectiveConfig(base, opts, warn);
      assert.equal(loaded.simplifyModels, false);
      assert.equal(loaded.idleTimeoutMs, base.idleTimeoutMs);
      assert.deepEqual(loaded.boxes.map((b) => b.name), ["good"]);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0]!, /idleTimeoutMs.*boxes\[1\]/);
      assert.equal(warnings[0]!.includes("kept-secret"), false);
      assert.equal(readFileSync(`${file}.invalid.bak`, "utf8"), partlyBad);

      // Truncated JSON: defaults, a warning, and a recoverable copy
      writeFileSync(file, '{"boxes":[{"oauthToken":"kept-secret"');
      assert.deepEqual(loadEffectiveConfig(base, opts, warn), base);
      assert.equal(warnings.length, 2);
      assert.equal(warnings[1]!.includes("kept-secret"), false);
      assert.ok(existsSync(`${file}.invalid.bak`));

      // Values the Config schema accepts must survive a save and reload
      const legal = { ...DEFAULT_CFG, idleTimeoutMs: 5_000, processIdleMs: 10_800_000, maxProcesses: 20 };
      assert.equal(applySettingsPatch(legal, { ...legal }).ok, true);
      saveEffectiveConfig(legal, opts);
      assert.deepEqual(loadEffectiveConfig(base, opts, warn), legal);
      assert.equal(warnings.length, 2);
      assert.equal(readdirSync(path.dirname(file)).some((f) => f.endsWith(".tmp")), false);
    } finally {
      rmSync(dshHome, { recursive: true, force: true });
    }
  });

  it("still lists a box that could not be mounted, so saving the page does not delete it", async () => {
    const dshHome = mkdtempSync(path.join(tmpdir(), "rc-unmounted-"));
    const prevDshHome = process.env.DSH_HOME;
    process.env.DSH_HOME = dshHome;
    let handler!: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
    const cleanups: Array<() => void> = [];
    const ctx = {
      llm: {
        registerConfigurableProviders: () => () => {},
        registerAdapter: () => {
          throw new Error("provider id already taken");
        },
      },
      webServer: {
        register: (route: { handler: typeof handler }) => {
          handler = route.handler;
          return () => {};
        },
      },
      effect: (fn: () => (() => void) | void) => {
        const dispose = fn();
        if (dispose) cleanups.push(dispose);
      },
    } as unknown as PluginContext;
    const srv = createServer((req, res) => void handler(req, res));
    try {
      plugin.apply(ctx, DEFAULT_CFG);
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
      const { port } = srv.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${port}${SETTINGS_API_PREFIX}/settings`);
      const body = (await res.json()) as { boxes: Array<Record<string, unknown>> };
      assert.equal(body.boxes.length, 1);
      assert.equal(body.boxes[0]?.name, "dev-server");
      assert.equal(body.boxes[0]?.mountError, "provider id already taken");
      assert.equal(JSON.stringify(body).includes("kept-secret"), false);
    } finally {
      cleanups.forEach((fn) => fn());
      if (prevDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevDshHome;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      rmSync(dshHome, { recursive: true, force: true });
    }
  });

  it("mounts cleanly in real Cordis v4 Context without inject errors and serves GET/PUT /settings", async () => {
    const dshHome = mkdtempSync(path.join(tmpdir(), "rc-cordis-"));
    const prevDshHome = process.env.DSH_HOME;
    process.env.DSH_HOME = dshHome;

    let registeredHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined;
    let registeredPath: string | undefined;

    const root = new Context();
    // Provide core DSH services and webServer as real Cordis v4 services
    root.provide("llm", {
      registerConfigurableProviders: () => Object.assign(() => {}, { replace: () => {} }),
      registerAdapter: () => Object.assign(() => {}, { replace: () => {} }),
    });
    root.provide("sessions", { get: () => undefined });
    root.provide("agents", { get: () => undefined });
    root.provide("webServer", {
      register(route: {
        kind: "prefix" | "exact";
        path: string;
        handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
      }) {
        registeredPath = route.path;
        registeredHandler = route.handler;
        return () => {
          registeredHandler = undefined;
        };
      },
    });

    const srv = createServer((req, res) => {
      if (!registeredHandler) {
        res.writeHead(404);
        res.end();
        return;
      }
      void registeredHandler(req, res);
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const addr = srv.address();
    assert.ok(addr && typeof addr !== "string");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // Mount the real plugin inside Cordis v4 (previously threw `cannot get property "webServer" without inject`)
      const fiber = (root as unknown as { plugin(p: unknown, c: unknown): { dispose(): Promise<void> } }).plugin(
        plugin,
        {
          route: "auto",
          dshRemoteCwdMapping: true,
          simplifyModels: true,
          command: "claude",
          permissionMode: "dsh",
          idleTimeoutMs: 30_000,
          processIdleMs: 60_000,
          maxProcesses: 2,
          debug: false,
          boxes: [],
        },
      );

      // Allow Cordis microtask ticks for `ctx.inject(["webServer"], ...)` to run
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(registeredPath, SETTINGS_API_PREFIX);
      assert.ok(registeredHandler, "webServer route must be registered inside Cordis v4");

      const getRes = await fetch(`${baseUrl}${SETTINGS_API_PREFIX}/settings`);
      assert.equal(getRes.status, 200);
      const initial = (await getRes.json()) as { config: PluginConfig; boxes: Array<unknown> };
      assert.equal(initial.config.simplifyModels, true);
      assert.equal(initial.boxes.length, 0);

      const putRes = await fetch(`${baseUrl}${SETTINGS_API_PREFIX}/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          simplifyModels: false,
          route: "bridge",
          boxes: [{ name: "dev-server", host: "user@remote-a", bridge: true }],
        }),
      });
      assert.equal(putRes.status, 200);
      const updated = (await putRes.json()) as {
        config: PluginConfig;
        boxes: Array<{ name: string; host: string; bridge: boolean }>;
      };
      assert.equal(updated.config.simplifyModels, false);
      assert.equal(updated.config.route, "bridge");
      assert.equal(updated.boxes.length, 1);
      assert.equal(updated.boxes[0]?.host, "user@remote-a");

      // Verify GET /usage (all + single provider) returns cached snapshot shape without throwing
      const usageAllRes = await fetch(`${baseUrl}${SETTINGS_API_PREFIX}/usage`);
      assert.equal(usageAllRes.status, 200);
      const usageAll = (await usageAllRes.json()) as { boxes: Array<{ providerId: string }> };
      assert.equal(usageAll.boxes.length, 1);
      assert.equal(usageAll.boxes[0]?.providerId, "remote-claude-dev-server");

      const usageOneRes = await fetch(
        `${baseUrl}${SETTINGS_API_PREFIX}/usage?provider=remote-claude-dev-server`,
      );
      assert.equal(usageOneRes.status, 200);
      const usageOne = (await usageOneRes.json()) as { providerId: string; host: string };
      assert.equal(usageOne.providerId, "remote-claude-dev-server");
      assert.equal(usageOne.host, "user@remote-a");

      await fiber.dispose();
    } finally {
      if (prevDshHome === undefined) {
        delete process.env.DSH_HOME;
      } else {
        process.env.DSH_HOME = prevDshHome;
      }
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      rmSync(dshHome, { recursive: true, force: true });
    }
  });

  it("loads src/client.js through window.__ModuleLoader__, registers settings & composer dock slots, and hides quota pill for non-remote-claude models", () => {
    const code = readFileSync(path.resolve("src/client.js"), "utf8");
    let registeredModule: { id: string; exports: Record<string, unknown> } | undefined;

    const fakeReact = {
      createElement: (type: unknown, props: unknown, ...children: Array<unknown>) => ({
        type,
        props,
        children,
      }),
      useCallback: (fn: unknown) => fn,
      useEffect: () => {},
      useRef: (v: unknown) => ({ current: v }),
      useState: (v: unknown) => [typeof v === "function" ? (v as () => unknown)() : v, () => {}],
      useSyncExternalStore: (_sub: unknown, getSnap: () => unknown) => getSnap(),
    };

    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(entry: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
            const exports = entry.factory((mod) => {
              if (mod === "react") return fakeReact;
              throw new Error(`unexpected require: ${mod}`);
            });
            registeredModule = { id: entry.id, exports };
          },
        },
      },
      document: { documentElement: { lang: "zh-CN" } },
      navigator: { language: "zh-CN" },
    };

    vm.runInNewContext(code, sandbox);
    assert.ok(registeredModule);
    assert.equal(registeredModule.id, "dsh-remote-claude");
    assert.equal(registeredModule.exports.name, "dsh-remote-claude-client");
    assert.deepEqual([...(registeredModule.exports.inject as Array<string>)], [
      "slots",
      "sessions",
      "modelDirectories",
    ]);

    const registeredSlots: Array<string> = [];
    let composerDockRenderer: ((props: { sessionId?: string }) => unknown) | undefined;
    let activeProvider: string | undefined = "deepseek";

    const fakeCtx = {
      slots: {
        inject(_name: string, cb: () => void) {
          cb();
        },
        register(
          spec: { name: string; id?: string; key?: string },
          renderer: (props: { sessionId?: string }) => unknown,
        ) {
          registeredSlots.push(`${spec.name}:${spec.id ?? spec.key ?? ""}`);
          if (spec.name === "conversation.composer.dock") {
            composerDockRenderer = renderer;
          }
          return () => {};
        },
      },
      modelDirectories: {
        directoryFor: () => ({
          store: {
            getSnapshot: () => ({ current: activeProvider ? { provider: activeProvider } : null }),
            subscribe: () => () => {},
          },
        }),
      },
      sessions: {
        list: {
          getSnapshot: () => ({ byId: { s1: { running: false } } }),
          subscribe: () => () => {},
        },
      },
    };

    (registeredModule.exports.apply as (ctx: unknown) => void)(fakeCtx);
    assert.deepEqual(registeredSlots, [
      "settings.section:dsh-remote-claude",
      "plugins.bundle.config:dsh-remote-claude",
      "plugins.row.config:dsh-remote-claude#dsh-remote-claude",
      "conversation.composer.dock:remote-claude-quota",
    ]);

    assert.ok(composerDockRenderer);
    // Invoke the registered QuotaPill component function directly to verify strict visibility gate
    const renderDock = (provider: string) => {
      activeProvider = provider;
      const elem = composerDockRenderer!({ sessionId: "s1" }) as {
        type: (p: unknown) => unknown;
        props: unknown;
      };
      return elem.type(elem.props);
    };

    assert.equal(renderDock("deepseek"), null, "must hide quota pill for deepseek");
    assert.equal(renderDock("claude-code"), null, "must hide quota pill for dsh-oh-my-claude");
    assert.equal(renderDock("antigravity"), null, "must hide quota pill for antigravity");
    assert.notEqual(
      renderDock("remote-claude-dev-server"),
      null,
      "must render quota pill when a remote-claude-* model is selected",
    );
  });
});
