import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { SettingsStoreOptions } from "./settings-store.js";
import { parseCompactBoundaryFrame } from "./translator.js";
import type { CompactBoundaryInfo } from "./translator.js";

/**
 * Passive Claude subscription quota tracking.
 *
 * Quota data comes ONLY from the `rate_limit_event` frames that the official Claude Code CLI already
 * emits on its own `stream-json` stdout during normal conversation turns. This module never reads
 * OAuth credentials, never calls any Anthropic endpoint itself, and never spawns extra processes:
 * zero additional requests, zero additional token spend.
 *
 * Observed wire shape (Claude Code 2.1.x; `unifiedWindows` is not yet part of the declared SDK type,
 * so every field is parsed defensively):
 *
 * ```json
 * { "type": "rate_limit_event",
 *   "rate_limit_info": {
 *     "status": "allowed" | "allowed_warning" | "rejected",
 *     "resetsAt": 1788465600, "rateLimitType": "five_hour", "utilization": 0.82,
 *     "overageStatus": "allowed", "isUsingOverage": false,
 *     "unifiedWindows": { "five_hour": { "utilization": 0.24, "resetsAt": 1788465600 },
 *                         "seven_day": { "utilization": 0.13, "resetsAt": 1789005600 } } } }
 * ```
 */

/** A snapshot older than this is flagged `stale` in the UI (data only refreshes after turns). */
export const USAGE_STALE_AFTER_MS = 60 * 60_000;
const CACHE_FORMAT_VERSION = 2;

export interface UsageWindow {
  /** Stable window id from the CLI (e.g. `five_hour`, `seven_day`, `seven_day_opus`). */
  id: string;
  label: string;
  kind?: "session" | "weekly" | "model";
  model?: string;
  usedPercent: number;
  resetsAt: number | null;
  severity?: string;
}

export interface UsageCredits {
  enabled: boolean;
  capped: boolean;
  used?: string;
  limit?: string;
  canPurchase?: boolean;
  note?: string;
}

export interface LastCompactInfo extends CompactBoundaryInfo {
  at: number;
}

export interface UsageSnapshot {
  ok: boolean;
  providerId: string;
  boxName: string;
  host: string;
  /** Epoch ms of the last observed `rate_limit_event` (0 = never observed). */
  fetchedAt: number;
  windows: Array<UsageWindow>;
  /** Overall CLI rate-limit status from the last event (`allowed`, `allowed_warning`, `rejected`). */
  status?: string;
  extraUsage?: boolean;
  credits?: UsageCredits;
  stale?: boolean;
  error?: string;
  /** Always `false`: passive tracking never has a request in flight. Kept for UI compatibility. */
  refreshing?: boolean;
  /** Last observed remote Claude Code `compact_boundary` event for this box, if any. */
  lastCompact?: LastCompactInfo;
}

export interface UsageBoxTarget {
  providerId: string;
  boxName: string;
  host: string;
}

/** Parsed content of one `rate_limit_event`. */
export interface RateLimitObservation {
  status?: string;
  /** Complete per-window snapshot (from `unifiedWindows`): replaces all known windows. */
  fullWindows?: Array<UsageWindow>;
  /** Single-window update (top-level `rateLimitType` + `utilization`/`rejected`). */
  partialWindow?: UsageWindow;
  isUsingOverage?: boolean;
  overageStatus?: string;
}

type Rec = Record<string, unknown>;

const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** Accept both fractional (0..1) and percentage (0..100) utilization values. */
function percentOf(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
    return null;
  }
  const pct = v <= 1 ? v * 100 : v;
  return Math.min(100, pct);
}

/** Accept epoch seconds, epoch ms, or ISO strings. */
function resetOf(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    return v >= 1e11 ? v : v * 1000;
  }
  if (typeof v === "string" && v.trim()) {
    const ms = Date.parse(v);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

function titleCase(s: string): string {
  return s.replace(/^\w/, (c) => c.toUpperCase());
}

/** Map a CLI window id to UI metadata. */
export function describeWindow(id: string): Pick<UsageWindow, "label" | "kind" | "model"> {
  if (id === "five_hour") return { label: "5-hour", kind: "session" };
  if (id === "seven_day") return { label: "Weekly", kind: "weekly" };
  const scoped = /^seven_day_(.+)$/.exec(id);
  if (scoped?.[1]) {
    const model = titleCase(scoped[1].replaceAll("_", " "));
    return { label: `${model} weekly`, kind: "model", model };
  }
  return { label: titleCase(id.replaceAll("_", " ")) };
}

const WINDOW_ORDER = (w: UsageWindow): number =>
  w.kind === "session" ? 0 : w.kind === "weekly" ? 1 : w.kind === "model" ? 2 : 3;

function sortWindows(windows: Array<UsageWindow>): Array<UsageWindow> {
  return [...windows].sort((a, b) => WINDOW_ORDER(a) - WINDOW_ORDER(b) || a.id.localeCompare(b.id));
}

/** Parse a Claude Code `rate_limit_event` wire frame; returns `undefined` for any other frame. */
export function parseRateLimitEvent(frame: unknown): RateLimitObservation | undefined {
  if (!isRec(frame) || frame.type !== "rate_limit_event" || !isRec(frame.rate_limit_info)) {
    return undefined;
  }
  const info = frame.rate_limit_info;
  const status = typeof info.status === "string" ? info.status : undefined;
  const obs: RateLimitObservation = {
    ...(status ? { status } : {}),
    ...(typeof info.isUsingOverage === "boolean" ? { isUsingOverage: info.isUsingOverage } : {}),
    ...(typeof info.overageStatus === "string" ? { overageStatus: info.overageStatus } : {}),
  };

  if (isRec(info.unifiedWindows)) {
    const full: Array<UsageWindow> = [];
    for (const [id, raw] of Object.entries(info.unifiedWindows)) {
      if (!isRec(raw)) continue;
      const usedPercent = percentOf(raw.utilization);
      if (usedPercent === null) continue;
      full.push({ id, ...describeWindow(id), usedPercent, resetsAt: resetOf(raw.resetsAt) });
    }
    if (full.length > 0) {
      obs.fullWindows = sortWindows(full);
    }
  }

  const type = typeof info.rateLimitType === "string" ? info.rateLimitType : undefined;
  if (type) {
    const util = percentOf(info.utilization);
    const usedPercent = util ?? (status === "rejected" ? 100 : null);
    if (usedPercent !== null) {
      obs.partialWindow = {
        id: type,
        ...describeWindow(type),
        usedPercent,
        resetsAt: resetOf(info.resetsAt),
        ...(status && status !== "allowed" ? { severity: status } : {}),
      };
    }
  }

  return obs;
}

interface BoxUsageState {
  observedAt: number;
  windows: Array<UsageWindow>;
  status?: string;
  isUsingOverage?: boolean;
  overageStatus?: string;
  lastCompact?: LastCompactInfo;
}

export function usageCacheFilePath(opts: SettingsStoreOptions = {}): string {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const base = env.DSH_HOME && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : path.join(home, ".dsh");
  return path.join(base, "remote-claude", "usage-cache.json");
}

function loadDiskCache(opts: SettingsStoreOptions): Map<string, BoxUsageState> {
  const map = new Map<string, BoxUsageState>();
  try {
    const raw: unknown = JSON.parse(readFileSync(usageCacheFilePath(opts), "utf8"));
    // Ignore the v1 cache (keyed by host, populated by the removed direct-API probe).
    if (!isRec(raw) || raw.version !== CACHE_FORMAT_VERSION || !isRec(raw.boxes)) {
      return map;
    }
    for (const [providerId, val] of Object.entries(raw.boxes)) {
      if (!isRec(val) || typeof val.observedAt !== "number" || !Array.isArray(val.windows)) {
        continue;
      }
      const windows = val.windows.filter(
        (w): w is UsageWindow =>
          isRec(w) && typeof w.id === "string" && typeof w.usedPercent === "number",
      );
      const lastCompact =
        isRec(val.lastCompact) && typeof val.lastCompact.at === "number"
          ? {
              at: val.lastCompact.at,
              ...(typeof val.lastCompact.trigger === "string" ? { trigger: val.lastCompact.trigger } : {}),
              ...(typeof val.lastCompact.preTokens === "number" ? { preTokens: val.lastCompact.preTokens } : {}),
              ...(typeof val.lastCompact.postTokens === "number" ? { postTokens: val.lastCompact.postTokens } : {}),
            }
          : undefined;
      map.set(providerId, {
        observedAt: val.observedAt,
        windows,
        ...(typeof val.status === "string" ? { status: val.status } : {}),
        ...(typeof val.isUsingOverage === "boolean" ? { isUsingOverage: val.isUsingOverage } : {}),
        ...(typeof val.overageStatus === "string" ? { overageStatus: val.overageStatus } : {}),
        ...(lastCompact ? { lastCompact } : {}),
      });
    }
  } catch {
    // No cache yet or corrupt cache file.
  }
  return map;
}

function saveDiskCache(states: Map<string, BoxUsageState>, opts: SettingsStoreOptions): void {
  try {
    const file = usageCacheFilePath(opts);
    mkdirSync(path.dirname(file), { recursive: true });
    const boxes: Record<string, BoxUsageState> = {};
    for (const [providerId, st] of states) {
      boxes[providerId] = st;
    }
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: CACHE_FORMAT_VERSION, boxes }, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmp, file);
  } catch {
    // Non-fatal: in-memory state still works.
  }
}

export interface UsageTrackerOptions {
  /** Persist to `$DSH_HOME/remote-claude/usage-cache.json` when provided. */
  storeOpts?: SettingsStoreOptions;
  now?: () => number;
  staleAfterMs?: number;
  log?: (level: "info" | "warn" | "error" | "debug", msg: string) => void;
  /** Called after a box's snapshot changed (e.g. to notify the UI). */
  onChange?: (providerId: string) => void;
}

/**
 * Per-box (keyed by `providerId`, since each box carries its own host + login) passive quota
 * tracker fed by `rate_limit_event` frames, with disk persistence across DSH restarts.
 */
export class UsageTracker {
  private readonly storeOpts?: SettingsStoreOptions;
  private readonly now: () => number;
  private readonly staleAfterMs: number;
  private readonly log: (level: "info" | "warn" | "error" | "debug", msg: string) => void;
  private readonly onChange?: (providerId: string) => void;
  private readonly states: Map<string, BoxUsageState>;

  constructor(opts: UsageTrackerOptions = {}) {
    this.storeOpts = opts.storeOpts;
    this.now = opts.now ?? Date.now;
    this.staleAfterMs = opts.staleAfterMs ?? USAGE_STALE_AFTER_MS;
    this.log = opts.log ?? (() => {});
    this.onChange = opts.onChange;
    this.states = this.storeOpts ? loadDiskCache(this.storeOpts) : new Map();
  }

  /** Feed one wire frame; tracks `rate_limit_event` and `compact_boundary`. Returns true when recorded. */
  observeFrame(providerId: string, frame: unknown): boolean {
    const obs = parseRateLimitEvent(frame);
    if (obs) {
      this.record(providerId, obs);
      return true;
    }
    const compact = parseCompactBoundaryFrame(frame);
    if (compact) {
      this.recordCompact(providerId, compact);
      return true;
    }
    return false;
  }

  /** Record a remote Claude Code `compact_boundary` event without fabricating quota data. */
  recordCompact(providerId: string, info: CompactBoundaryInfo): void {
    const prev = this.states.get(providerId);
    const lastCompact: LastCompactInfo = {
      at: this.now(),
      ...info,
    };
    this.states.set(providerId, {
      observedAt: prev?.observedAt ?? 0,
      windows: prev?.windows ?? [],
      ...(prev?.status ? { status: prev.status } : {}),
      ...(prev?.isUsingOverage !== undefined ? { isUsingOverage: prev.isUsingOverage } : {}),
      ...(prev?.overageStatus ? { overageStatus: prev.overageStatus } : {}),
      lastCompact,
    });
    if (this.storeOpts) {
      saveDiskCache(this.states, this.storeOpts);
    }
    this.onChange?.(providerId);
  }

  /** Merge one observation into the box state. */
  record(providerId: string, obs: RateLimitObservation): void {
    const prev = this.states.get(providerId);
    let windows: Array<UsageWindow>;
    if (obs.fullWindows) {
      windows = obs.fullWindows;
      // Preserve the warning severity carried by the top-level fields.
      if (obs.partialWindow?.severity) {
        windows = windows.map((w) =>
          w.id === obs.partialWindow!.id ? { ...w, severity: obs.partialWindow!.severity } : w,
        );
      }
    } else if (obs.partialWindow) {
      const others = (prev?.windows ?? []).filter((w) => w.id !== obs.partialWindow!.id);
      windows = sortWindows([...others, obs.partialWindow]);
    } else {
      // Status-only event (older CLIs at `allowed`): keep known windows, refresh status/timestamp.
      windows = prev?.windows ?? [];
    }

    this.states.set(providerId, {
      observedAt: this.now(),
      windows,
      ...(obs.status ? { status: obs.status } : prev?.status ? { status: prev.status } : {}),
      ...(obs.isUsingOverage !== undefined
        ? { isUsingOverage: obs.isUsingOverage }
        : prev?.isUsingOverage !== undefined
          ? { isUsingOverage: prev.isUsingOverage }
          : {}),
      ...(obs.overageStatus
        ? { overageStatus: obs.overageStatus }
        : prev?.overageStatus
          ? { overageStatus: prev.overageStatus }
          : {}),
      ...(prev?.lastCompact ? { lastCompact: prev.lastCompact } : {}),
    });

    if (this.storeOpts) {
      saveDiskCache(this.states, this.storeOpts);
    }
    this.log(
      "debug",
      `usage observed for ${providerId}: ${windows.map((w) => `${w.id}=${Math.round(w.usedPercent)}%`).join(", ") || `status=${obs.status ?? "?"}`}`,
    );
    this.onChange?.(providerId);
  }

  /** Drop state for a withdrawn box. */
  forget(providerId: string): void {
    if (this.states.delete(providerId) && this.storeOpts) {
      saveDiskCache(this.states, this.storeOpts);
    }
  }

  /** Pure read of the last observation; never performs any I/O beyond memory. */
  getCached(target: UsageBoxTarget): UsageSnapshot {
    const st = this.states.get(target.providerId);
    const base = {
      providerId: target.providerId,
      boxName: target.boxName,
      host: target.host,
      refreshing: false,
    };
    if (!st || st.observedAt <= 0) {
      return {
        ...base,
        ok: false,
        fetchedAt: 0,
        windows: [],
        ...(st?.lastCompact ? { lastCompact: st.lastCompact } : {}),
      };
    }

    const now = this.now();
    // A window whose reset time has passed since the observation has been refilled.
    const windows = st.windows.map((w) =>
      w.resetsAt !== null && w.resetsAt <= now ? { ...w, usedPercent: 0, resetsAt: null } : w,
    );

    const overage = st.isUsingOverage !== undefined || st.overageStatus !== undefined;
    // `overageStatus: "rejected"` alone may just mean extra usage is not enabled; only treat it as
    // "limit reached" while the account was actually drawing on overage.
    const capped = st.overageStatus === "rejected" && st.isUsingOverage === true;
    return {
      ...base,
      ok: true,
      fetchedAt: st.observedAt,
      windows,
      ...(st.status ? { status: st.status } : {}),
      ...(overage
        ? {
            extraUsage: st.isUsingOverage === true,
            credits: {
              enabled: st.isUsingOverage === true || st.overageStatus === "allowed" || st.overageStatus === "allowed_warning",
              capped,
            },
          }
        : {}),
      stale: now - st.observedAt > this.staleAfterMs,
      ...(st.lastCompact ? { lastCompact: st.lastCompact } : {}),
    };
  }
}
