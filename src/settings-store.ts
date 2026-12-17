import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import {
  boxProviderId,
  isSshHost,
  MAX_MAX_REPLAY_CHARS,
  MAX_TIMER_MS,
  MIN_AUTOCOMPACT_TOKENS,
  MIN_IDLE_TIMEOUT_MS,
  MIN_MAX_REPLAY_CHARS,
  MIN_PROCESS_IDLE_MS,
  normalizeAutocompact,
} from "./config.js";
import type { PermissionModeSetting, PluginConfig, RemoteBoxConfig, RoutePreference } from "./config.js";
import { getOptionalService } from "./dsh.js";
import type { DshWebServer, PluginContext } from "./dsh.js";
import { toClaudeSessionUuid } from "./process.js";
import type { UsageSnapshot } from "./usage.js";

export const SETTINGS_API_PREFIX = "/dsh-remote-claude/api";
const MAX_API_BODY_BYTES = 256 * 1024;

export interface SettingsStoreOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
}

export function settingsFilePath(opts: SettingsStoreOptions = {}): string {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const base = env.DSH_HOME && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : path.join(home, ".dsh");
  return path.join(base, "remote-claude", "settings.json");
}

const MAX_PERSISTED_STARTED_SESSIONS = 2_000;

/** Replace `file` in one step so a crash mid-write can never leave truncated JSON behind. */
function writeFileAtomic(file: string, data: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, data, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function startedSessionsFilePath(opts: SettingsStoreOptions = {}): string {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const base = env.DSH_HOME && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : path.join(home, ".dsh");
  return path.join(base, "remote-claude", "started-sessions.json");
}

/** Load persisted started remote session keys (`host\0sessionId`) across DSH restarts. */
export function loadStartedSessions(opts: SettingsStoreOptions = {}): Set<string> {
  const file = startedSessionsFilePath(opts);
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(raw)) {
      return new Set();
    }
    return new Set(raw.filter((x): x is string => typeof x === "string" && x.length > 0));
  } catch {
    return new Set();
  }
}

const SESSION_BINDINGS_VERSION = 1;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Dynamic binding from one `(host, dshSessionId)` pair to its active remote Claude Code session
 * UUID and the last DSH `/compact` checkpoint already reflected in that remote session.
 */
export interface SessionBinding {
  claudeUuid: string;
  compactionId?: string;
}

export function sessionBindingsFilePath(opts: SettingsStoreOptions = {}): string {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const base = env.DSH_HOME && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : path.join(home, ".dsh");
  return path.join(base, "remote-claude", "session-bindings.json");
}

/**
 * Load persisted dynamic session bindings across DSH restarts.
 * Automatically migrates legacy `started-sessions.json` keys (`host\0sessionId`) that are not yet
 * present in `session-bindings.json` using deterministic `toClaudeSessionUuid(sessionId)`.
 */
export function loadSessionBindings(opts: SettingsStoreOptions = {}): Map<string, SessionBinding> {
  const map = new Map<string, SessionBinding>();

  // Seed from legacy `started-sessions.json` first so newer bindings in `session-bindings.json` win.
  for (const key of loadStartedSessions(opts)) {
    const sep = key.indexOf("\0");
    if (sep <= 0 || sep >= key.length - 1) continue;
    const dshSessionId = key.slice(sep + 1);
    map.set(key, { claudeUuid: toClaudeSessionUuid(dshSessionId) });
  }

  const file = sessionBindingsFilePath(opts);
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (isObject(raw) && raw.version === SESSION_BINDINGS_VERSION && isObject(raw.bindings)) {
      for (const [key, val] of Object.entries(raw.bindings)) {
        if (!key || !isObject(val)) continue;
        if (typeof val.claudeUuid !== "string" || !UUID_RE.test(val.claudeUuid.trim())) continue;
        const compactionId =
          typeof val.compactionId === "string" && val.compactionId.trim()
            ? val.compactionId.trim()
            : undefined;
        map.delete(key);
        map.set(key, {
          claudeUuid: val.claudeUuid.trim().toLowerCase(),
          ...(compactionId ? { compactionId } : {}),
        });
      }
    }
  } catch {
    // Missing or unreadable file: legacy seed or empty map is fine.
  }

  return map;
}

/** Best-effort atomic persist of dynamic session bindings across DSH restarts. */
export function saveSessionBindings(
  bindings: ReadonlyMap<string, SessionBinding>,
  opts: SettingsStoreOptions = {},
): void {
  try {
    const file = sessionBindingsFilePath(opts);
    const entries = [...bindings.entries()];
    const trimmed =
      entries.length > MAX_PERSISTED_STARTED_SESSIONS
        ? entries.slice(entries.length - MAX_PERSISTED_STARTED_SESSIONS)
        : entries;
    const out: Record<string, SessionBinding> = {};
    for (const [k, v] of trimmed) {
      out[k] = v;
    }
    writeFileAtomic(file, JSON.stringify({ version: SESSION_BINDINGS_VERSION, bindings: out }));
  } catch {
    // Non-fatal: in-memory tracking still works for the live process.
  }
}

/** Best-effort persist started remote session keys so DSH restarts use `--resume` cleanly. */
export function saveStartedSessions(
  keys: ReadonlySet<string>,
  opts: SettingsStoreOptions = {},
): void {
  try {
    const file = startedSessionsFilePath(opts);
    const list = [...keys];
    const trimmed =
      list.length > MAX_PERSISTED_STARTED_SESSIONS
        ? list.slice(list.length - MAX_PERSISTED_STARTED_SESSIONS)
        : list;
    writeFileAtomic(file, JSON.stringify(trimmed));
  } catch {
    // Non-fatal: in-memory tracking still works for the live process.
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

const VALID_ROUTES = new Set<RoutePreference>(["auto", "bridge", "direct"]);

/** Normalize current and legacy route preference values (`B` -> `bridge`, `A` -> `direct`). */
export function normalizeRoutePreference(value: unknown): RoutePreference | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  if (value === "B") return "bridge";
  if (value === "A") return "direct";
  return VALID_ROUTES.has(value as RoutePreference) ? (value as RoutePreference) : undefined;
}
const VALID_PERMISSIONS = new Set<PermissionModeSetting>([
  "dsh",
  "acceptEdits",
  "bypassPermissions",
  "plan",
  "dontAsk",
  "auto",
]);

function sanitizeBox(raw: unknown, existingByName: Map<string, RemoteBoxConfig>): RemoteBoxConfig | undefined {
  if (!isObject(raw)) {
    return undefined;
  }
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const host = typeof raw.host === "string" ? raw.host.trim() : "";
  if (!name || name.length > 40 || !boxProviderId(name) || !isSshHost(host)) {
    return undefined;
  }

  const prev = existingByName.get(boxProviderId(name));
  const oauthToken =
    typeof raw.oauthToken === "string"
      ? raw.oauthToken
      : raw.clearOauthToken === true
        ? ""
        : (prev?.oauthToken ?? "");

  const models = Array.isArray(raw.models)
    ? raw.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0).map((m) => m.trim())
    : (prev?.models ?? []);

  return {
    name,
    host,
    bridge: typeof raw.bridge === "boolean" ? raw.bridge : (prev?.bridge ?? true),
    command: typeof raw.command === "string" ? raw.command.trim() : (prev?.command ?? ""),
    oauthToken,
    models,
  };
}

/**
 * Merge persisted settings.json over cordis.patch.yml config defaults.
 *
 * Every field and every box is validated on its own, so one bad value never discards the rest. When
 * anything is rejected the original file is kept as `settings.json.invalid.bak`, because the next save
 * from the Settings page overwrites it.
 */
export function loadEffectiveConfig(
  baseConfig: PluginConfig,
  opts: SettingsStoreOptions = {},
  warn: (msg: string) => void = () => {},
): PluginConfig {
  const file = settingsFilePath(opts);
  const problems: Array<string> = [];
  let config = baseConfig;

  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      warn(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return baseConfig;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    // Do not log the parser message: it can quote file content, which may include a token.
  }

  if (!isObject(raw)) {
    problems.push("not a valid JSON object");
  } else {
    const { boxes, ...fields } = raw;
    for (const [key, value] of Object.entries(fields)) {
      const result = applySettingsPatch(config, { [key]: value });
      if (result.ok) {
        config = result.config;
      } else {
        problems.push(result.error);
      }
    }

    if (boxes !== undefined && !Array.isArray(boxes)) {
      problems.push("boxes must be an array");
    } else if (Array.isArray(boxes)) {
      const accepted: Array<unknown> = [];
      boxes.forEach((box: unknown, idx) => {
        const result = applySettingsPatch(config, { boxes: [...accepted, box] });
        if (result.ok) {
          accepted.push(box);
        } else {
          problems.push(`boxes[${idx}]: ${result.error}`);
        }
      });
      const result = applySettingsPatch(config, { boxes: accepted });
      if (result.ok) {
        config = result.config;
      }
    }
  }

  if (problems.length > 0) {
    let backupNote = "";
    try {
      const backup = `${file}.invalid.bak`;
      copyFileSync(file, backup);
      backupNote = `; original kept at ${backup}`;
    } catch {
      backupNote = "; could not back up the original";
    }
    warn(`ignored invalid settings in ${file}: ${problems.join("; ")}${backupNote}`);
  }
  return config;
}

/** Persist settings to `$DSH_HOME/remote-claude/settings.json`. */
export function saveEffectiveConfig(config: PluginConfig, opts: SettingsStoreOptions = {}): void {
  const file = settingsFilePath(opts);
  writeFileAtomic(file, JSON.stringify(config, null, 2));
}

export type PatchResult =
  | { ok: true; config: PluginConfig }
  | { ok: false; error: string };

/** Validate and apply a partial settings update onto `current`. */
export function applySettingsPatch(
  current: PluginConfig,
  patch: Record<string, unknown>,
): PatchResult {
  const next: PluginConfig = {
    ...current,
    boxes: current.boxes.map((b) => ({ ...b, models: [...b.models] })),
  };

  if (patch.route !== undefined) {
    const normalized = normalizeRoutePreference(patch.route);
    if (!normalized) {
      return { ok: false, error: `Invalid route: ${String(patch.route)}` };
    }
    next.route = normalized;
  }

  if (patch.dshRemoteCwdMapping !== undefined) {
    if (typeof patch.dshRemoteCwdMapping !== "boolean") {
      return { ok: false, error: "dshRemoteCwdMapping must be a boolean" };
    }
    next.dshRemoteCwdMapping = patch.dshRemoteCwdMapping;
  }

  if (patch.simplifyModels !== undefined) {
    if (typeof patch.simplifyModels !== "boolean") {
      return { ok: false, error: "simplifyModels must be a boolean" };
    }
    next.simplifyModels = patch.simplifyModels;
  }

  if (patch.command !== undefined) {
    if (typeof patch.command !== "string" || !patch.command.trim()) {
      return { ok: false, error: "command must be a non-empty string" };
    }
    next.command = patch.command.trim();
  }

  if (patch.permissionMode !== undefined) {
    if (
      typeof patch.permissionMode !== "string" ||
      !VALID_PERMISSIONS.has(patch.permissionMode as PermissionModeSetting)
    ) {
      return { ok: false, error: `Invalid permissionMode: ${String(patch.permissionMode)}` };
    }
    next.permissionMode = patch.permissionMode as PermissionModeSetting;
  }

  if (patch.maxProcesses !== undefined) {
    const n = Number(patch.maxProcesses);
    if (!Number.isSafeInteger(n) || n < 1) {
      return { ok: false, error: "maxProcesses must be a positive integer" };
    }
    next.maxProcesses = n;
  }

  if (patch.idleTimeoutMs !== undefined) {
    const n = Number(patch.idleTimeoutMs);
    if (!Number.isInteger(n) || n < MIN_IDLE_TIMEOUT_MS || n > MAX_TIMER_MS) {
      return {
        ok: false,
        error: `idleTimeoutMs must be an integer between ${MIN_IDLE_TIMEOUT_MS} and ${MAX_TIMER_MS}`,
      };
    }
    next.idleTimeoutMs = n;
  }

  if (patch.processIdleMs !== undefined) {
    const n = Number(patch.processIdleMs);
    if (!Number.isInteger(n) || n < MIN_PROCESS_IDLE_MS || n > MAX_TIMER_MS) {
      return {
        ok: false,
        error: `processIdleMs must be an integer between ${MIN_PROCESS_IDLE_MS} and ${MAX_TIMER_MS}`,
      };
    }
    next.processIdleMs = n;
  }

  if (patch.debug !== undefined) {
    if (typeof patch.debug !== "boolean") {
      return { ok: false, error: "debug must be a boolean" };
    }
    next.debug = patch.debug;
  }

  if (patch.autocompact !== undefined) {
    const normalized = normalizeAutocompact(patch.autocompact);
    if (normalized === undefined) {
      return {
        ok: false,
        error: `autocompact must be empty, 'auto', or an integer >= ${MIN_AUTOCOMPACT_TOKENS}`,
      };
    }
    next.autocompact = normalized;
  }

  if (patch.maxReplayChars !== undefined) {
    const n = Number(patch.maxReplayChars);
    if (!Number.isInteger(n) || n < MIN_MAX_REPLAY_CHARS || n > MAX_MAX_REPLAY_CHARS) {
      return {
        ok: false,
        error: `maxReplayChars must be an integer between ${MIN_MAX_REPLAY_CHARS} and ${MAX_MAX_REPLAY_CHARS}`,
      };
    }
    next.maxReplayChars = n;
  }

  if (patch.boxes !== undefined) {
    if (!Array.isArray(patch.boxes)) {
      return { ok: false, error: "boxes must be an array" };
    }
    const existingById = new Map(current.boxes.map((b) => [boxProviderId(b.name), b]));
    const boxes: Array<RemoteBoxConfig> = [];
    const seenIds = new Set<string>();

    for (const raw of patch.boxes) {
      const box = sanitizeBox(raw, existingById);
      if (!box) {
        return {
          ok: false,
          error: `Each box requires a valid name (1-40 chars) and safe SSH host (no spaces or leading '-')${
            isObject(raw) && typeof raw.name === "string" ? `: "${raw.name.slice(0, 60)}"` : ""
          }`,
        };
      }
      const pid = boxProviderId(box.name);
      if (seenIds.has(pid)) {
        return { ok: false, error: `Duplicate box name: "${box.name}"` };
      }
      seenIds.add(pid);
      boxes.push(box);
    }

    next.boxes = boxes;
  }

  return { ok: true, config: next };
}

export interface BoxStatusSnapshot {
  providerId: string;
  name: string;
  host: string;
  bridge: boolean;
  command: string;
  hasOauthToken: boolean;
  models: Array<string>;
  probedCount: number;
  lastProbedAt: number;
  probing: boolean;
  listedModels: Array<{ id: string; name: string; contextWindow: number }>;
  allModelsCount: number;
  /** Why the last model probe failed; absent after a success. */
  probeError?: string;
  /** Why a configured box is not available as a provider. */
  mountError?: string;
}

export interface SettingsRouteHost {
  getSnapshot(): {
    config: Omit<PluginConfig, "boxes">;
    boxes: Array<BoxStatusSnapshot>;
  };
  updateSettings(patch: Record<string, unknown>): Promise<PatchResult>;
  probeModels(providerId?: string): Promise<void>;
  getUsage(providerId?: string): UsageSnapshot | { boxes: Array<UsageSnapshot> } | undefined;
  refreshUsage(providerId?: string): Promise<UsageSnapshot | { boxes: Array<UsageSnapshot> } | undefined>;
  log(level: "info" | "warn" | "error" | "debug", msg: string): void;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Array<Buffer> = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_API_BODY_BYTES) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    return {};
  }
  const parsed: unknown = JSON.parse(text);
  if (!isObject(parsed)) {
    throw new Error("Request body must be a JSON object");
  }
  return parsed;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** Register `/dsh-remote-claude/api/*` routes on DSH's webServer for the Settings UI. */
export function registerSettingsRoutes(ctx: PluginContext, host: SettingsRouteHost): void {
  const createHandler = () => async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://dsh");
    const sub = url.pathname.startsWith(SETTINGS_API_PREFIX)
      ? url.pathname.slice(SETTINGS_API_PREFIX.length)
      : url.pathname;

    try {
      if (sub === "/settings" && req.method === "GET") {
        sendJson(res, 200, host.getSnapshot());
        return;
      }

      if (sub === "/settings" && req.method === "PUT") {
        const body = await readJsonBody(req);
        const result = await host.updateSettings(body);
        if (!result.ok) {
          sendJson(res, 400, { error: result.error });
          return;
        }
        sendJson(res, 200, host.getSnapshot());
        return;
      }

      if (sub === "/probe" && req.method === "POST") {
        const body = await readJsonBody(req);
        const providerId = typeof body.providerId === "string" ? body.providerId : undefined;
        await host.probeModels(providerId);
        sendJson(res, 200, host.getSnapshot());
        return;
      }

      if (sub === "/usage" && req.method === "GET") {
        const providerId = url.searchParams.get("provider") || undefined;
        const usage = host.getUsage(providerId);
        if (!usage) {
          sendJson(res, 404, { error: `Unknown provider: ${providerId ?? ""}` });
          return;
        }
        sendJson(res, 200, usage);
        return;
      }

      if (sub === "/usage/refresh" && req.method === "POST") {
        const body = await readJsonBody(req);
        const providerId = typeof body.providerId === "string" ? body.providerId : undefined;
        const usage = await host.refreshUsage(providerId);
        if (!usage) {
          sendJson(res, 404, { error: `Unknown provider: ${providerId ?? ""}` });
          return;
        }
        sendJson(res, 200, usage);
        return;
      }

      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      host.log("warn", `settings api error: ${msg}`);
      sendJson(res, 500, { error: msg });
    }
  };

  const mountOn = (targetCtx: PluginContext, ws: DshWebServer) => {
    const handler = createHandler();
    try {
      if (typeof targetCtx.effect === "function") {
        targetCtx.effect(
          () =>
            ws.register({
              kind: "prefix",
              path: SETTINGS_API_PREFIX,
              auth: "required",
              handler,
            }),
          "dsh-remote-claude-settings-routes",
        );
      } else {
        ws.register({
          kind: "prefix",
          path: SETTINGS_API_PREFIX,
          auth: "required",
          handler,
        });
      }
      host.log("info", `settings API registered at ${SETTINGS_API_PREFIX}`);
    } catch (err) {
      host.log(
        "warn",
        `failed to register settings API: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  // Never access `ctx.webServer` directly on an uninjected Cordis v4 context (throws without inject).
  // Prefer `ctx.inject(["webServer"], ...)` so registration lives in the webServer-scoped fiber.
  if (typeof ctx.inject === "function") {
    ctx.inject(["webServer"], (sctx) => {
      const ws = getOptionalService(sctx, "webServer");
      if (ws) {
        mountOn(sctx, ws);
      }
    });
    return;
  }

  const ws = getOptionalService(ctx, "webServer");
  if (ws) {
    mountOn(ctx, ws);
  }
}
