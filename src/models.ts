import { randomUUID } from "node:crypto";
import { defaultSpawnFn } from "./process.js";
import type { SpawnFn, SpawnedChild } from "./process.js";
import type { HostStartupGate } from "./startup-gate.js";
import { buildSshInvocation } from "./tunnel.js";

export interface CatalogModelEntry {
  id: string;
  name: string;
  contextWindow: number;
  efforts: ReadonlyArray<string>;
  description?: string;
}

export interface ProbedCliModel {
  value: string;
  resolvedModel: string;
  displayName: string;
  description?: string;
  efforts: Array<string>;
}

export const EFFORTS_ALL = ["low", "medium", "high", "xhigh", "max"] as const;
const EFFORTS_46 = ["low", "medium", "high", "max"] as const;

/**
 * Fallback floor catalog used ONLY while the initial async remote CLI probe is in flight
 * or when the remote host is temporarily unreachable. Kept up to date with Claude Code's
 * current model lineup so the picker never starts with stale entries.
 */
export const BUILTIN_MODELS: ReadonlyArray<CatalogModelEntry> = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", contextWindow: 1_000_000, efforts: EFFORTS_ALL },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", contextWindow: 1_000_000, efforts: EFFORTS_ALL },
  { id: "claude-fable-5-2", name: "Claude Fable 5.2", contextWindow: 1_000_000, efforts: EFFORTS_ALL },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", contextWindow: 200_000, efforts: EFFORTS_ALL },
  { id: "claude-fable-5-1", name: "Claude Fable 5.1", contextWindow: 1_000_000, efforts: EFFORTS_ALL },
  { id: "claude-fable-5", name: "Claude Fable 5", contextWindow: 1_000_000, efforts: EFFORTS_ALL },
  { id: "claude-opus-5", name: "Claude Opus 5", contextWindow: 1_000_000, efforts: EFFORTS_ALL },
  { id: "claude-opus-4-8", name: "Claude Opus 4.8", contextWindow: 1_000_000, efforts: EFFORTS_ALL },
  { id: "claude-opus-4-7", name: "Claude Opus 4.7", contextWindow: 1_000_000, efforts: EFFORTS_ALL },
  { id: "claude-opus-4-6", name: "Claude Opus 4.6", contextWindow: 200_000, efforts: EFFORTS_46 },
  { id: "claude-sonnet-5", name: "Claude Sonnet 5", contextWindow: 1_000_000, efforts: EFFORTS_ALL },
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 200_000, efforts: EFFORTS_46 },
  { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", contextWindow: 200_000, efforts: [] },
];

/** Short-lived CLI args for `list_models` control probing (no prompt, no transcript, zero cost). */
export const MODEL_PROBE_ARGS: ReadonlyArray<string> = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--no-session-persistence",
];

export const MODEL_PROBE_TTL_MS = 10 * 60 * 1000;

/**
 * Remote `sh` wrapper that refuses to start the probe when the saved login is expired or expires
 * within 10 minutes.
 *
 * Starting the CLI with an expired login makes it refresh OAuth in the background, and `list_models`
 * is answered before that refresh ends. Ending the probe then (by signal or by closing stdin) drops
 * the rotated tokens before they are saved, which can sign the host out. Refreshing is therefore
 * left to conversation turns, which outlive it. Only the `claudeAiOauth` entry is inspected: the file
 * may also hold MCP logins with their own `expiresAt`. An unreadable or unknown layout runs the probe.
 */
export const PROBE_LOGIN_GUARD =
  'f="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/.credentials.json"; ' +
  'if [ -z "$CLAUDE_CODE_OAUTH_TOKEN" ] && [ -r "$f" ]; then ' +
  "e=$(tr -d '\\r\\n' < \"$f\" | sed -n 's/.*\"claudeAiOauth\"[^}]*\"expiresAt\"[ ]*:[ ]*\\([0-9]\\{10\\}\\)[0-9]\\{3\\}.*/\\1/p'); " +
  'if [ -n "$e" ] && [ "$e" -le "$(($(date +%s) + 600))" ]; then ' +
  'echo "model probe skipped: the Claude login on this host is due for a refresh; send a message first, then probe again" >&2; ' +
  "exit 75; fi; fi; " +
  'exec "$@"';
/** Do not probe an unreachable host again on every picker open; a manual probe ignores this. */
export const MODEL_PROBE_RETRY_MS = 60_000;
export const MODEL_PROBE_TIMEOUT_MS = 15_000;
export const MODEL_PROBE_FIRST_WAIT_MS = 2_000;

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/** Decode a Claude Code `list_models` control_response payload into structured rows. */
export function decodeCliModels(response: unknown): Array<ProbedCliModel> {
  if (!isRecord(response) || !Array.isArray(response.models)) {
    return [];
  }

  const out: Array<ProbedCliModel> = [];
  for (const item of response.models) {
    if (!isRecord(item) || typeof item.value !== "string" || !item.value.trim()) {
      continue;
    }

    const value = item.value.trim();
    const resolvedModel =
      typeof item.resolvedModel === "string" && item.resolvedModel.trim()
        ? item.resolvedModel.trim()
        : value;
    const displayName =
      typeof item.displayName === "string" && item.displayName.trim()
        ? item.displayName.trim()
        : value;

    const rawEfforts = Array.isArray(item.supportedEffortLevels)
      ? item.supportedEffortLevels
      : Array.isArray(item.efforts)
        ? item.efforts
        : [];
    const efforts = rawEfforts.filter((e): e is string => typeof e === "string" && e.length > 0);

    const row: ProbedCliModel = {
      value,
      resolvedModel,
      displayName,
      efforts,
    };

    if (typeof item.description === "string" && item.description.trim()) {
      row.description = item.description.trim();
    }

    out.push(row);
  }

  return out;
}

function stripVariant(id: string): string {
  return id.replace(/\[[^\]]+\]$/, "").replace(/-\d{8}$/, "");
}

export function matchKnownModel(
  modelId: string,
  fallback: ReadonlyArray<CatalogModelEntry>,
): CatalogModelEntry | undefined {
  const bare = stripVariant(modelId);
  return (
    fallback.find((m) => m.id === modelId) ??
    fallback.find((m) => m.id === bare) ??
    fallback.find((m) => m.id === `claude-${bare}`)
  );
}

/** Infer context window size from `[1m]` suffix, description text, known table, or modern Claude 4.7+/5+ family. */
export function inferContextWindow(
  modelId: string,
  description: string | undefined,
  known: CatalogModelEntry | undefined,
): number {
  if (/\[1m\]$/i.test(modelId)) {
    return 1_000_000;
  }
  if (description && /\b1m\b/i.test(description)) {
    return 1_000_000;
  }
  if (known) {
    return known.contextWindow;
  }
  // Native 1M window for Claude Opus / Sonnet / Fable 4.7+ and 5.x+ generations.
  if (/^claude-(?:opus|sonnet|fable)-(?:4-[7-9]|[5-9])(?:-|$)/i.test(stripVariant(modelId))) {
    return 1_000_000;
  }
  return 200_000;
}

export interface ParsedModelFamily {
  family: string;
  version: Array<number>;
  variant: string;
}

/**
 * Parse a Claude model ID into `(family, numericVersionTuple, variant)`.
 * Examples:
 * - `claude-opus-5-5` -> `{ family: "opus", version: [5, 5], variant: "" }`
 * - `claude-opus-5` -> `{ family: "opus", version: [5], variant: "" }`
 * - `claude-fable-5-1[1m]` -> `{ family: "fable", version: [5, 1], variant: "[1m]" }`
 * - `claude-haiku-4-5-20251001` -> `{ family: "haiku", version: [4, 5], variant: "" }`
 */
export function parseModelFamilyVersion(modelId: string): ParsedModelFamily | undefined {
  const variantMatch = /(\[[^\]]+\])$/i.exec(modelId.trim());
  const variant = variantMatch?.[1]?.toLowerCase() ?? "";
  const bare = modelId
    .trim()
    .replace(/\[[^\]]+\]$/, "")
    .replace(/-\d{8}$/, "");

  const m = /^claude-([a-z]+)-(\d+(?:-\d+)*)$/i.exec(bare);
  if (!m) {
    return undefined;
  }

  const family = (m[1] ?? "").toLowerCase();
  const version = (m[2] ?? "").split("-").map((n) => Number(n));
  if (!family || version.some((n) => !Number.isFinite(n))) {
    return undefined;
  }

  return { family, version, variant };
}

function compareVersions(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    if (va !== vb) {
      return va - vb;
    }
  }
  return 0;
}

/**
 * Simplify a model catalog so each Claude model family (opus, sonnet, fable, haiku, ...) keeps
 * ONLY its newest version in the conversation picker (e.g. Opus 5.5, Sonnet 5.5, Fable 5.2, Haiku 5.5).
 *
 * - Drops the redundant `default` alias when at least one concrete Claude family model is present.
 * - Preserves non-Claude / unrecognized custom model IDs untouched.
 * - Keeps the natural display order of families as first encountered.
 */
export function simplifyModelCatalog(
  entries: ReadonlyArray<CatalogModelEntry>,
): Array<CatalogModelEntry> {
  const bestByFamily = new Map<
    string,
    { entry: CatalogModelEntry; parsed: ParsedModelFamily; firstIdx: number }
  >();
  const otherEntries: Array<{ entry: CatalogModelEntry; idx: number }> = [];

  entries.forEach((entry, idx) => {
    const parsed = parseModelFamilyVersion(entry.id);
    if (!parsed) {
      otherEntries.push({ entry, idx });
      return;
    }

    const existing = bestByFamily.get(parsed.family);
    if (!existing) {
      bestByFamily.set(parsed.family, { entry, parsed, firstIdx: idx });
      return;
    }

    const cmp = compareVersions(parsed.version, existing.parsed.version);
    // Prefer higher version; on equal version prefer plain (non-[1m] suffix) entry.
    if (cmp > 0 || (cmp === 0 && existing.parsed.variant !== "" && parsed.variant === "")) {
      bestByFamily.set(parsed.family, { entry, parsed, firstIdx: existing.firstIdx });
    }
  });

  const hasFamilies = bestByFamily.size > 0;
  const kept: Array<{ entry: CatalogModelEntry; order: number }> = [];

  for (const item of bestByFamily.values()) {
    kept.push({ entry: item.entry, order: item.firstIdx });
  }

  for (const item of otherEntries) {
    if (hasFamilies && item.entry.id === "default") {
      continue;
    }
    kept.push({ entry: item.entry, order: item.idx });
  }

  kept.sort((a, b) => a.order - b.order);
  return kept.map((k) => k.entry);
}

/**
 * Merge probed remote CLI models with optional user-configured `customModels` and fallback table.
 *
 * - When `customModels` is non-empty, it controls the exact advertised list (enriched with
 *   probed/known metadata when available).
 * - Otherwise, when the remote CLI probe returned live models, those become the authoritative
 *   lineup (preserving `[1m]` variants, `default`, and newly released models).
 * - Before the first probe finishes (or if probing fails), falls back to `BUILTIN_MODELS`.
 */
export function buildModelCatalog(
  probed: ReadonlyArray<ProbedCliModel>,
  customModelIds: ReadonlyArray<string> = [],
  fallback: ReadonlyArray<CatalogModelEntry> = BUILTIN_MODELS,
  simplify = false,
): Array<CatalogModelEntry> {
  const probedEntries: Array<CatalogModelEntry> = [];
  const seenIds = new Set<string>();

  for (const c of probed) {
    const known = matchKnownModel(c.resolvedModel, fallback);
    const has1mSuffix = /\[1m\]$/i.test(c.resolvedModel) || /\[1m\]$/i.test(c.value);
    const id =
      c.value === "default" || has1mSuffix
        ? c.value
        : known?.id ?? (c.resolvedModel.startsWith("claude-") ? stripVariant(c.resolvedModel) : c.value);

    if (seenIds.has(id)) {
      continue;
    }
    seenIds.add(id);

    const name =
      c.value === "default"
        ? c.displayName
        : known
          ? `${known.name}${has1mSuffix ? " (1M context)" : ""}`
          : c.displayName;

    const entry: CatalogModelEntry = {
      id,
      name,
      contextWindow: inferContextWindow(c.resolvedModel, c.description, known),
      efforts: c.efforts.length > 0 ? c.efforts : (known?.efforts ?? []),
      ...(c.description ? { description: c.description } : {}),
    };

    probedEntries.push(entry);
  }

  if (customModelIds.length > 0) {
    const pool = [...probedEntries, ...fallback];
    return customModelIds.map((rawId) => {
      const id = rawId.trim();
      const found =
        pool.find((m) => m.id === id) ?? matchKnownModel(id, pool);
      return (
        found
          ? { ...found, id }
          : {
              id,
              name: id,
              contextWindow: inferContextWindow(id, undefined, undefined),
              efforts: EFFORTS_ALL,
            }
      );
    });
  }

  if (probedEntries.length > 0) {
    return simplify ? simplifyModelCatalog(probedEntries) : probedEntries;
  }

  return simplify ? simplifyModelCatalog(fallback) : [...fallback];
}

export interface ProbeRemoteModelsOptions {
  host: string;
  command: string;
  oauthToken?: string;
  spawnFn?: SpawnFn;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Shared per-host startup gate, held until the probe ends. Omit it when no refresh can happen. */
  startupGate?: HostStartupGate;
  /** Receives a short reason when the probe fails for any cause other than `signal`. */
  onFailure?: (reason: string) => void;
}

/**
 * Asynchronously probe the remote SSH host's Claude Code CLI for its live supported model lineup
 * via `control_request { subtype: "list_models" }`.
 *
 * Uses no `-R` tunnel, sends no user prompt (zero API spend), kills the probe process immediately
 * once answered or timed out, and never throws (returns `[]` on failure). `PROBE_LOGIN_GUARD` keeps
 * that kill from interrupting an OAuth refresh.
 */
export async function probeRemoteCliModels(
  opts: ProbeRemoteModelsOptions,
): Promise<Array<ProbedCliModel>> {
  if (opts.signal?.aborted) {
    return [];
  }

  const inv = buildSshInvocation({
    host: opts.host,
    command: "sh",
    args: ["-c", PROBE_LOGIN_GUARD, "sh", opts.command, ...MODEL_PROBE_ARGS],
    credentials: opts.oauthToken ? { oauthToken: opts.oauthToken } : undefined,
  });

  const spawnImpl = opts.spawnFn ?? defaultSpawnFn;
  let child: SpawnedChild | undefined;
  let releaseStartup: (() => void) | undefined;

  try {
    if (opts.startupGate) {
      releaseStartup =
        opts.startupGate.tryAcquire(opts.host) ?? (await opts.startupGate.acquire(opts.host));
      if (opts.signal?.aborted) {
        releaseStartup();
        return [];
      }
    }
    child = spawnImpl(inv.command, inv.args, { cwd: process.cwd() });
  } catch (err) {
    releaseStartup?.();
    opts.onFailure?.(err instanceof Error ? err.message : String(err));
    return [];
  }

  // Prevent unhandled `write EPIPE` if `ssh` exits before consuming stdin or during teardown.
  child.stdin.on?.("error", () => {});
  child.stdout.on?.("error", () => {});
  child.stderr.on?.("error", () => {});

  const requestId = randomUUID();
  const timeoutMs = opts.timeoutMs ?? MODEL_PROBE_TIMEOUT_MS;

  return new Promise<Array<ProbedCliModel>>((resolve) => {
    let settled = false;
    let remainder = "";
    let stderrTail = "";

    const finish = (models: Array<ProbedCliModel>, failure?: string) => {
      if (settled) return;
      settled = true;
      releaseStartup?.();
      releaseStartup = undefined;
      if (models.length === 0 && failure) {
        opts.onFailure?.(failure);
      }
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      try {
        child?.kill();
      } catch {
        // Already exited.
      }
      resolve(models);
    };

    const onAbort = () => finish([]);
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(
      () => finish([], stderrTail.trim() || `no answer within ${timeoutMs} ms`),
      timeoutMs,
    );
    timer.unref?.();

    const inspectLine = (line: string) => {
      if (!line.includes("control_response")) {
        return;
      }
      try {
        const parsed: unknown = JSON.parse(line);
        if (!isRecord(parsed) || parsed.type !== "control_response") {
          return;
        }
        const resp = parsed.response;
        if (!isRecord(resp) || resp.request_id !== requestId) {
          return;
        }
        if (resp.subtype === "success") {
          finish(decodeCliModels(resp.response), "the remote Claude Code returned no models");
        } else {
          finish(
            [],
            typeof resp.error === "string" && resp.error
              ? resp.error
              : "the remote Claude Code rejected the model query",
          );
        }
      } catch {
        // Ignore non-JSON lines (MOTD, banners, etc.).
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      remainder += chunk;
      let nl = remainder.indexOf("\n");
      while (nl !== -1) {
        const line = remainder.slice(0, nl).trim();
        remainder = remainder.slice(nl + 1);
        if (line) {
          inspectLine(line);
        }
        nl = remainder.indexOf("\n");
      }
    });

    // Drain stderr so the child never blocks on a full pipe; keep the end for the failure reason.
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-300);
    });

    void child.done.then(({ exitCode, spawnError }) => {
      if (remainder.trim()) {
        inspectLine(remainder.trim());
      }
      finish(
        [],
        spawnError
          ? `could not start ssh: ${spawnError}`
          : stderrTail.trim() || `the connection closed before answering (code ${String(exitCode)})`,
      );
    });

    try {
      if (inv.stdinFirst) {
        child.stdin.write(inv.stdinFirst);
      }
      child.stdin.write(
        `${JSON.stringify({
          type: "control_request",
          request_id: requestId,
          request: { subtype: "list_models" },
        })}\n`,
      );
    } catch (err) {
      finish([], err instanceof Error ? err.message : String(err));
    }
  });
}
