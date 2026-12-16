import { randomUUID } from "node:crypto";
import { brandString } from "@deepseek-ai/dsh-brand";
import { LlmAdapter, LlmError } from "@deepseek-ai/dsh-llm";
import type {
  ContentBlock,
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  ReasoningEffortId,
  RequestMessage,
  StreamChunk,
  ToolResultMessage,
} from "@deepseek-ai/dsh-llm";
import { boxProviderId, Config, isSshHost } from "./config.js";
import type { PluginConfig, RemoteBoxConfig } from "./config.js";
import {
  isUnderDshRemoteMirrorRoot,
  mapRemoteCwd,
  ownerOf,
  resolveSshHost,
  sameHost,
} from "./dsh-remote.js";
import type { MirrorLookupOptions, SshConfigRunner } from "./dsh-remote.js";
import { asSessionId, getOptionalService } from "./dsh.js";
import type { JsonValue, PluginContext } from "./dsh.js";
import { LoopbackMcpBridge } from "./mcp-bridge.js";
import type { RelayResult } from "./mcp-bridge.js";
import {
  buildModelCatalog,
  BUILTIN_MODELS,
  EFFORTS_ALL,
  inferContextWindow,
  matchKnownModel,
  MODEL_PROBE_FIRST_WAIT_MS,
  MODEL_PROBE_RETRY_MS,
  MODEL_PROBE_TTL_MS,
  probeRemoteCliModels,
} from "./models.js";
import type { CatalogModelEntry, ProbedCliModel } from "./models.js";
import {
  buildClaudeCliArgs,
  buildTunnelMcpUrl,
  buildUserTurnLine,
  formatInterjection,
  hashEndpoint,
  hashSystemPrompt,
  RemoteClaudeProcess,
  specKey,
} from "./process.js";
import type { ProcessSpec, RelayEvent, SpawnFn } from "./process.js";
import { resolveBridgeRoute, RouteError } from "./route.js";
import type { BridgeRoute, RouteDecision, WorkspaceLocation } from "./route.js";
import {
  applySettingsPatch,
  loadEffectiveConfig,
  loadStartedSessions,
  normalizeRoutePreference,
  registerSettingsRoutes,
  saveEffectiveConfig,
  saveStartedSessions,
} from "./settings-store.js";
import type { BoxStatusSnapshot, SettingsStoreOptions } from "./settings-store.js";
import {
  emitRelayToolCall,
  explainAuthFailure,
  isSessionAlreadyInUseResult,
  isSessionAlreadyInUseText,
  isStaleResumeResult,
  isStaleResumeText,
  StreamTranslator,
} from "./translator.js";
import { HostStartupGate, isAuthenticatedFrame } from "./startup-gate.js";
import { isForwardFailureStderr, TunnelPool } from "./tunnel.js";
import { UsageTracker } from "./usage.js";
import type { UsageBoxTarget } from "./usage.js";

export const name = "dsh-remote-claude";
export const inject = ["llm", "sessions", "agents"];
export { Config, BUILTIN_MODELS };

const MAX_TUNNEL_RETRIES = 5;
const RELAY_BATCH_WAIT_MS = 150;
const ABORT_DRAIN_TIMEOUT_MS = 2_500;
/**
 * How long a remote Claude startup may hold the per-host gate without proving it is authenticated.
 * Long enough for SSH connect + OAuth refresh, short enough that a wedged startup never blocks
 * every other session on the same host.
 */
const STARTUP_GATE_TIMEOUT_MS = 20_000;

/** Extract plain text from DSH message content blocks. */
function blocksToText(content: ReadonlyArray<ContentBlock>): string {
  const parts: Array<string> = [];
  for (const block of content) {
    if (block.type === "text") {
      parts.push(block.text);
    } else if (block.type === "file") {
      parts.push(`[File: ${block.attachment.name}]`);
    } else if (block.type === "image") {
      parts.push(`[Image: ${block.attachment.attachmentId}]`);
    }
  }
  return parts.join("\n").trim();
}

/** Extract the latest user turn prompt text from DSH `GenerateOptions.messages`. */
function extractLatestUserPrompt(messages: ReadonlyArray<RequestMessage>): string {
  // Collect contiguous trailing user messages (since the last assistant/tool message).
  const collected: Array<string> = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === "assistant" || m.role === "tool") {
      break;
    }
    if (m.role === "user") {
      const text = blocksToText(m.content);
      if (text) {
        collected.unshift(text);
      }
    }
  }
  return collected.join("\n\n");
}

/**
 * Format the tool results recorded since the last assistant message as plain text, for recovery after
 * process exit or DSH restart. DSH may place user-role messages after them, so those are skipped.
 */
function formatTrailingToolResults(messages: ReadonlyArray<RequestMessage>): string {
  const collected: Array<string> = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === "assistant") {
      break;
    }
    if (m.role !== "tool") {
      continue;
    }
    const text = blocksToText(m.content) || "(empty tool output)";
    const status = m.isError ? " (error)" : "";
    collected.unshift(`[Tool result ${String(m.toolCallId)}${status}]\n${text}`);
  }
  return collected.join("\n\n");
}

/**
 * Find where turns produced by OTHER providers begin, or `undefined` when this provider answered last.
 * The remote transcript contains only this provider's turns, so everything after its last answer must
 * be sent along. Assistant messages without a recorded provider count as this provider's own.
 */
function foreignHistoryStart(
  messages: ReadonlyArray<RequestMessage>,
  providerId: string,
): number | undefined {
  let sawForeign = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "assistant") continue;
    const provider = (m.source as { provider?: unknown } | undefined)?.provider;
    if (typeof provider !== "string" || provider === providerId) {
      return sawForeign ? i + 1 : undefined;
    }
    sawForeign = true;
  }
  return sawForeign ? 0 : undefined;
}

/**
 * Build the prompt for one Claude turn.
 *
 * `historyStart` is the first message the remote transcript does not contain: `0` for a fresh or
 * one-shot process, the start of another provider's turns after switching models, or `undefined` when
 * the transcript is complete. Earlier turns and trailing tool results are then sent as text.
 *
 * `recoverToolResults` is for a newly spawned `--resume` process: its transcript stops at the tool call,
 * so results DSH already recorded are sent together with the newer user message.
 */
function buildTurnPrompt(
  messages: ReadonlyArray<RequestMessage>,
  historyStart: number | undefined,
  recoverToolResults = false,
): string {
  const includeHistory = historyStart !== undefined;
  const latestUser = extractLatestUserPrompt(messages);
  const trailingTools =
    latestUser && (includeHistory || !recoverToolResults) ? "" : formatTrailingToolResults(messages);
  const latest = [trailingTools, latestUser].filter(Boolean).join("\n\n");

  if (historyStart === undefined) {
    return latest;
  }

  let tailStart = messages.length;
  if (latestUser) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m) continue;
      if (m.role === "assistant" || m.role === "tool") {
        break;
      }
      tailStart = i;
    }
  } else if (trailingTools) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m) continue;
      if (m.role === "assistant") {
        break;
      }
      if (m.role === "tool") {
        tailStart = i;
      }
    }
  }

  if (tailStart <= historyStart) {
    return latest;
  }

  const historyLines: Array<string> = [];
  for (let i = historyStart; i < tailStart; i++) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === "user") {
      const text = blocksToText(m.content);
      if (text) {
        historyLines.push(`[Previous user message]\n${text}`);
      }
    } else if (m.role === "assistant") {
      const text = blocksToText(m.content);
      if (text) {
        historyLines.push(`[Previous assistant reply]\n${text}`);
      }
    } else if (m.role === "tool") {
      const text = blocksToText(m.content);
      if (text) {
        const status = m.isError ? " (error)" : "";
        historyLines.push(`[Previous tool result ${String(m.toolCallId)}${status}]\n${text}`);
      }
    }
  }

  if (historyLines.length === 0) {
    return latest;
  }

  return [
    "<conversation_history>",
    historyLines.join("\n\n"),
    "</conversation_history>",
    latest,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Index the tool results recorded since the last assistant message by `toolCallId`. DSH appends
 * steering, agent messages, and runtime reminders as user-role messages AFTER the results of a step,
 * so the results are not necessarily the last messages. Call ids are unique per relay.
 */
function extractTrailingToolResults(
  messages: ReadonlyArray<RequestMessage>,
): Map<string, ToolResultMessage> {
  const out = new Map<string, ToolResultMessage>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === "tool") {
      out.set(String(m.toolCallId), m);
    } else if (m.role === "assistant") {
      break;
    }
  }
  return out;
}

/** Map DSH session sandbox mode to Claude Code `--permission-mode` (fail-closed to `plan`). */
export function resolvePermissionMode(
  configured: PluginConfig["permissionMode"],
  sandboxMode: string | undefined,
): string {
  if (configured !== "dsh") {
    return configured;
  }
  switch (sandboxMode) {
    case "workspace-write":
      return "acceptEdits";
    case "danger-full-access":
      return "bypassPermissions";
    case "read-only":
    default:
      return "plan";
  }
}

export interface RemoteClaudeAdapterDeps {
  ctx: PluginContext;
  config: PluginConfig;
  box: RemoteBoxConfig;
  providerId: string;
  bridge: LoopbackMcpBridge;
  tunnelPool: TunnelPool;
  spawnFn?: SpawnFn;
  sshConfigRunner?: SshConfigRunner;
  mirrorOpts?: MirrorLookupOptions;
  modelProbeTimeoutMs?: number;
  modelProbeFirstWaitMs?: number;
  abortDrainTimeoutMs?: number;
  /**
   * Shared started-session registry. Pass ONE Set to every box adapter so they do not each load a
   * private copy and then overwrite each other's entries in the same persisted file.
   */
  startedSessions?: Set<string>;
  startedSessionsOpts?: SettingsStoreOptions;
  onSessionRoute?: (sessionId: string, route: BridgeRoute, mode: string) => void;
  onSessionEnd?: (sessionId: string) => void;
  /** Observe every stdout wire frame of every process spawned by this adapter (passive quota tracking). */
  onWireFrame?: (frame: unknown) => void;
}

/**
 * Standalone DSH `LlmAdapter` driving Claude Code over SSH for one configured remote box.
 *
 * Supports unified routes:
 * - Route A (local workspace over SSH `-R` tunnel + loopback MCP bridge + `dsh_relay`)
 * - Route B (same-host `dsh-remote` cwd mapping, native remote tools, no tunnel)
 * - Route C (cross-host `dsh-remote` workspace over SSH `-R` tunnel + `rw_*` filtering)
 * - Route D (conservative fallback when bridge is explicitly disabled on a local workspace)
 */
export class RemoteClaudeAdapter extends LlmAdapter {
  readonly providerId: string;
  readonly displayName: string;

  private readonly ctx: PluginContext;
  private config: PluginConfig;
  private box: RemoteBoxConfig;
  private readonly bridge: LoopbackMcpBridge;
  private readonly tunnelPool: TunnelPool;
  private readonly spawnFn?: SpawnFn;
  private readonly sshConfigRunner?: SshConfigRunner;
  private readonly mirrorOpts?: MirrorLookupOptions;
  private readonly modelProbeTimeoutMs?: number;
  private readonly modelProbeFirstWaitMs: number;
  private readonly abortDrainTimeoutMs: number;
  private readonly startedSessionsOpts?: SettingsStoreOptions;
  private readonly onSessionRoute?: (sessionId: string, route: BridgeRoute, mode: string) => void;
  private readonly onSessionEnd?: (sessionId: string) => void;
  private readonly onWireFrame?: (frame: unknown) => void;

  private readonly processes = new Map<string, RemoteClaudeProcess>();
  /**
   * Serializes remote `claude` startups per host so concurrent processes (main turn, title,
   * compaction, model probe) do not attempt the same OAuth refresh. Unused with an `oauthToken`.
   */
  private readonly startupGate = new HostStartupGate();
  private readonly startedSessions: Set<string>;
  private readonly sessionModes = new Map<string, string>();
  private readonly sessionRoutes = new Map<string, BridgeRoute>();
  private probeAbort = new AbortController();
  private probedModels: Array<ProbedCliModel> = [];
  private probedAt = 0;
  private probeFailedAt = 0;
  private probeError?: string;
  private probeInFlight?: Promise<Array<ProbedCliModel>>;

  constructor(deps: RemoteClaudeAdapterDeps) {
    super();
    this.ctx = deps.ctx;
    this.config = deps.config;
    this.box = deps.box;
    this.providerId = deps.providerId;
    this.displayName = `Remote Claude (${deps.box.name})`;
    this.bridge = deps.bridge;
    this.tunnelPool = deps.tunnelPool;
    this.spawnFn = deps.spawnFn;
    this.sshConfigRunner = deps.sshConfigRunner;
    this.mirrorOpts = deps.mirrorOpts;
    this.modelProbeTimeoutMs = deps.modelProbeTimeoutMs;
    this.modelProbeFirstWaitMs = deps.modelProbeFirstWaitMs ?? MODEL_PROBE_FIRST_WAIT_MS;
    this.abortDrainTimeoutMs = deps.abortDrainTimeoutMs ?? ABORT_DRAIN_TIMEOUT_MS;
    this.startedSessionsOpts = deps.startedSessionsOpts;
    this.startedSessions =
      deps.startedSessions ??
      (deps.startedSessionsOpts ? loadStartedSessions(deps.startedSessionsOpts) : new Set<string>());
    this.onSessionRoute = deps.onSessionRoute;
    this.onSessionEnd = deps.onSessionEnd;
    this.onWireFrame = deps.onWireFrame;
  }

  /** Target descriptor for the passive Claude subscription usage snapshot of this box. */
  usageTarget(): UsageBoxTarget {
    return {
      providerId: this.providerId,
      boxName: this.box.name,
      host: this.box.host,
    };
  }

  private startedKey(dshSessionId: string): string {
    return `${this.box.host}\0${dshSessionId}`;
  }

  /** Take the per-host startup gate and arm its safety timeout; returns an idempotent release. */
  private async holdStartupGate(host: string): Promise<() => void> {
    if (this.box.oauthToken) {
      return () => {};
    }
    const releaseGate = this.startupGate.tryAcquire(host) ?? (await this.startupGate.acquire(host));
    let released = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const release = (): void => {
      if (released) {
        return;
      }
      released = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      releaseGate();
    };
    timer = setTimeout(release, STARTUP_GATE_TIMEOUT_MS);
    timer.unref?.();
    return release;
  }

  private hasSessionStarted(dshSessionId: string): boolean {
    return this.startedSessions.has(this.startedKey(dshSessionId));
  }

  private markSessionStarted(dshSessionId: string): void {
    const key = this.startedKey(dshSessionId);
    if (this.startedSessions.has(key)) {
      return;
    }
    this.startedSessions.add(key);
    if (this.startedSessionsOpts) {
      saveStartedSessions(this.startedSessions, this.startedSessionsOpts);
    }
  }

  private unmarkSessionStarted(dshSessionId: string): void {
    const key = this.startedKey(dshSessionId);
    if (!this.startedSessions.delete(key)) {
      return;
    }
    if (this.startedSessionsOpts) {
      saveStartedSessions(this.startedSessions, this.startedSessionsOpts);
    }
  }

  private log(level: "info" | "warn" | "error" | "debug", msg: string): void {
    if (level === "debug" && !this.config.debug) {
      return;
    }
    this.ctx.logger?.[level]?.(`[${this.providerId}] ${msg}`);
  }

  /** Identity of the connection settings; a live process started with another one is not reused. */
  private get endpoint(): string {
    return hashEndpoint(this.box.host, this.remoteCommand, this.box.oauthToken);
  }

  private get remoteCommand(): string {
    return this.box.command.trim() || this.config.command.trim() || "claude";
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.displayName };
  }

  private fullCatalogEntries(): Array<CatalogModelEntry> {
    return buildModelCatalog(this.probedModels, this.box.models, BUILTIN_MODELS, false);
  }

  private listedCatalogEntries(): Array<CatalogModelEntry> {
    return buildModelCatalog(
      this.probedModels,
      this.box.models,
      BUILTIN_MODELS,
      this.config.simplifyModels,
    );
  }

  /** Apply live config/box updates from Settings UI without restarting DSH. */
  updateRuntime(nextConfig: PluginConfig, nextBox: RemoteBoxConfig): void {
    const prevSimplify = this.config.simplifyModels;
    const prevHost = this.box.host;
    const prevEndpoint = this.endpoint;
    const prevModels = JSON.stringify(this.box.models);

    this.config = nextConfig;
    this.box = nextBox;

    if (prevHost !== nextBox.host) {
      this.probedModels = [];
      this.probedAt = 0;
    }
    if (prevEndpoint !== this.endpoint) {
      // Drop a probe still running against the old settings: its answer must not be attributed here.
      this.probeAbort.abort();
      this.probeAbort = new AbortController();
      this.probeInFlight = undefined;
      void this.probeModelsAsync(true);
    }

    if (
      prevSimplify !== nextConfig.simplifyModels ||
      prevModels !== JSON.stringify(nextBox.models) ||
      prevHost !== nextBox.host
    ) {
      this.ctx.emit?.("llm/models-updated", this.providerId);
    }
  }

  /** Current diagnostic/UI status snapshot for the Settings page (secrets redacted). */
  statusSnapshot(): BoxStatusSnapshot {
    const listed = this.listedCatalogEntries();
    const all = this.fullCatalogEntries();
    return {
      providerId: this.providerId,
      name: this.box.name,
      host: this.box.host,
      bridge: this.box.bridge,
      command: this.box.command,
      hasOauthToken: Boolean(this.box.oauthToken),
      models: [...this.box.models],
      probedCount: this.probedModels.length,
      lastProbedAt: this.probedAt,
      probing: Boolean(this.probeInFlight),
      listedModels: listed.map((m) => ({
        id: m.id,
        name: m.name,
        contextWindow: m.contextWindow,
      })),
      allModelsCount: all.length,
      ...(this.probeError ? { probeError: this.probeError } : {}),
    };
  }

  /**
   * Kick off (or share) an asynchronous remote CLI `list_models` probe.
   * When the remote lineup changes, emits `llm/models-updated` so DSH refreshes its picker live.
   */
  probeModelsAsync(force = false): Promise<Array<ProbedCliModel>> {
    if (this.probeInFlight) {
      return this.probeInFlight;
    }

    if (!force && this.probedAt > 0 && Date.now() - this.probedAt < MODEL_PROBE_TTL_MS) {
      return Promise.resolve(this.probedModels);
    }
    if (
      !force &&
      this.probeFailedAt > this.probedAt &&
      Date.now() - this.probeFailedAt < MODEL_PROBE_RETRY_MS
    ) {
      return Promise.resolve(this.probedModels);
    }

    const signal = this.probeAbort.signal;
    const recordFailure = (reason: string) => {
      if (signal.aborted) return;
      this.probeFailedAt = Date.now();
      this.probeError = reason;
      this.log("warn", `model probe on ${this.box.host} failed, keeping the current list: ${reason}`);
    };
    const prevSig = JSON.stringify(this.probedModels);
    const run = probeRemoteCliModels({
      host: this.box.host,
      command: this.remoteCommand,
      oauthToken: this.box.oauthToken || undefined,
      spawnFn: this.spawnFn,
      startupGate: this.box.oauthToken ? undefined : this.startupGate,
      timeoutMs: this.modelProbeTimeoutMs,
      signal,
      onFailure: recordFailure,
    })
      .then((models) => {
        if (models.length > 0 && !signal.aborted) {
          this.probedModels = models;
          this.probedAt = Date.now();
          this.probeError = undefined;
          this.log("info", `probed ${models.length} live model(s) from ${this.box.host}`);
          if (JSON.stringify(models) !== prevSig) {
            this.ctx.emit?.("llm/models-updated", this.providerId);
          }
        }
        return this.probedModels;
      })
      .catch((err: unknown) => {
        recordFailure(err instanceof Error ? err.message : String(err));
        return this.probedModels;
      })
      .finally(() => {
        if (this.probeInFlight === run) {
          this.probeInFlight = undefined;
        }
      });

    this.probeInFlight = run;
    return run;
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    // Ensure a background probe is running on first listing or after TTL expiry.
    const probe = this.probeModelsAsync(false);

    // If no probe has succeeded yet, wait briefly so a fast SSH host returns fresh models on
    // the very first picker open; slower hosts still answer immediately and push an update via
    // `llm/models-updated` once the probe settles.
    if (this.probedModels.length === 0 && this.modelProbeFirstWaitMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        probe,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.modelProbeFirstWaitMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }

    return this.listedCatalogEntries().map((m) => ({
      provider,
      id: m.id,
      name: m.name,
      ...(m.description ? { description: m.description } : {}),
      inputModalities: ["text"] as const,
    }));
  }

  override async resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    // Always resolve against the FULL unsimplified catalog so historical sessions pinned to
    // older versions (e.g. claude-opus-4-6) still work when simplifyModels is enabled.
    const entries = this.fullCatalogEntries();
    const found =
      entries.find((m) => m.id === model) ??
      // Same model with a date or `[1m]` suffix; never a different version that merely shares a prefix.
      matchKnownModel(model, BUILTIN_MODELS);

    const info: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: found?.name ?? model,
      ...(found?.description ? { description: found.description } : {}),
      inputModalities: ["text"] as const,
      context: { contextWindow: inferContextWindow(model, undefined, found) },
    };

    const efforts = found ? found.efforts : EFFORTS_ALL;
    if (efforts.length > 0) {
      info.reasoning = {
        efforts: efforts.map((e) => ({ id: brandString<ReasoningEffortId>(e), name: e })),
      };
    }

    return info;
  }

  override async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options: GenerateOptions) => this.stream(options),
    };
  }

  /** Offer an incoming MCP `tools/call` to the session's live turn so DSH executes it natively. */
  relay(
    sessionId: string,
    toolName: string,
    args: Record<string, JsonValue>,
    signal: AbortSignal,
    toolUseId?: string,
  ): Promise<RelayResult> | undefined {
    const proc = this.processes.get(sessionId);
    // Allow queueing sibling parallel calls even while `proc.relays.size > 0` (e.g. a call arriving
    // past the 150ms batch window over a high-latency SSH tunnel): it stays queued on `proc` and
    // is relayed to DSH on the very next step instead of bypassing DSH's approval pipeline.
    if (!proc?.alive || !proc.busy) {
      return undefined;
    }

    return new Promise<RelayResult>((resolve, reject) => {
      const ev: RelayEvent = {
        type: "dsh_relay",
        id: randomUUID(),
        name: toolName,
        args,
        toolUseId,
        resolve: (res: RelayResult) => {
          signal.removeEventListener("abort", onAbort);
          resolve(res);
        },
        reject: (err: Error) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      };

      const onAbort = () => {
        ev.cancelled = true;
        reject(new Error("MCP tool relay aborted"));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });

      proc.inject(ev);
    });
  }

  /** Query the last resolved route for `sessionId` (used by `LoopbackMcpBridge`). */
  routeForSession(sessionId: string): BridgeRoute | undefined {
    return this.sessionRoutes.get(sessionId);
  }

  /** Query the last resolved permission mode for `sessionId` (used by `LoopbackMcpBridge`). */
  permissionModeForSession(sessionId: string): string | undefined {
    return this.sessionModes.get(sessionId);
  }

  /** Resolve workspace location (`local`, `dshRemote`, or `unknownRemote`) and routing decision. */
  async resolveRouteForCwd(cwd: string): Promise<RouteDecision> {
    const owner = await ownerOf(this.ctx, cwd, this.mirrorOpts);
    let workspace: WorkspaceLocation;
    let same = false;

    if (owner) {
      const mappedRemotePath = mapRemoteCwd(owner, cwd, this.mirrorOpts?.platform);
      workspace = { kind: "dshRemote", owner, mappedRemotePath };
      const [resolvedBox, resolvedOwner] = await Promise.all([
        resolveSshHost(this.box.host, this.sshConfigRunner),
        owner.alias ? resolveSshHost(owner.alias, this.sshConfigRunner) : Promise.resolve(undefined),
      ]);
      same = sameHost(owner, this.box.host, resolvedBox, resolvedOwner);
    } else if (isUnderDshRemoteMirrorRoot(cwd, this.mirrorOpts)) {
      workspace = { kind: "unknownRemote", cwd };
    } else {
      workspace = { kind: "local" };
    }

    return resolveBridgeRoute({
      workspace,
      boxName: this.box.name,
      boxHost: this.box.host,
      bridgeEnabled: this.box.bridge,
      routePreference: this.config.route,
      dshRemoteCwdMapping: this.config.dshRemoteCwdMapping,
      isSameHost: same,
    });
  }

  private sessionCwd(sessionId: string | undefined): string {
    if (sessionId) {
      const session = getOptionalService(this.ctx, "sessions")?.get(asSessionId(sessionId));
      if (session?.header?.cwd) {
        return session.header.cwd;
      }
    }
    return process.cwd();
  }

  /**
   * Resolve the session's sandbox mode. A custom combination of sandbox and approval settings matches
   * no named preset: on bridged routes DSH itself enforces both, so its actual sandbox mode is used.
   * Elsewhere remote native tools bypass DSH approvals, so a custom combination stays fail-closed.
   */
  private sessionSandboxMode(
    sessionId: string | undefined,
    bridged: boolean,
  ): string | undefined {
    if (!sessionId) {
      return undefined;
    }
    const session = getOptionalService(this.ctx, "sessions")?.get(asSessionId(sessionId));
    if (!session) {
      return undefined;
    }
    const svc = getOptionalService(this.ctx, "permissionPresets");
    if (!svc) {
      return undefined;
    }
    const presetName = svc.current(session);
    if (presetName === "custom") {
      if (!bridged) {
        return undefined;
      }
      try {
        return getOptionalService(this.ctx, "sandboxPolicy")?.resolve({ session }).mode;
      } catch {
        return undefined;
      }
    }
    if (typeof svc.resolve === "function") {
      try {
        const resolved = svc.resolve(presetName);
        if (typeof resolved?.sandbox === "string" && resolved.sandbox) {
          return resolved.sandbox;
        }
      } catch {
        // Unknown preset names throw: fail closed.
        return undefined;
      }
    }
    if (
      presetName === "read-only" ||
      presetName === "workspace-write" ||
      presetName === "danger-full-access"
    ) {
      return presetName;
    }
    return undefined;
  }

  private evictIfNeeded(keepSessionId: string): void {
    while (this.processes.size >= this.config.maxProcesses) {
      let oldestKey: string | undefined;
      let oldestTime = Infinity;
      for (const [sid, proc] of this.processes) {
        if (sid === keepSessionId || proc.busy || proc.relays.size > 0) {
          continue;
        }
        if (proc.lastUsed < oldestTime) {
          oldestTime = proc.lastUsed;
          oldestKey = sid;
        }
      }
      if (!oldestKey) {
        break;
      }
      const victim = this.processes.get(oldestKey);
      this.processes.delete(oldestKey);
      victim?.kill();
    }
  }

  /** True while DSH is still executing this session's turn (a tool may be waiting for approval). */
  private isTurnRunning(sessionId: string): boolean {
    const agent = getOptionalService(this.ctx, "agents")?.get(asSessionId(sessionId));
    return agent !== undefined && agent.status !== "idle";
  }

  /** Reap idle (and abandoned parked-relay) processes and prune dead session metadata. */
  reapIdle(now = Date.now()): void {
    const parkedMaxIdle = Math.max(this.config.processIdleMs, this.config.idleTimeoutMs);
    for (const [sid, proc] of this.processes) {
      if (proc.relays.size > 0) {
        // A long command or an unanswered approval is not abandonment: only reap once DSH's turn is over.
        if (now - proc.lastUsed >= parkedMaxIdle && !this.isTurnRunning(sid)) {
          this.processes.delete(sid);
          proc.kill();
        }
        continue;
      }
      if (proc.busy) {
        continue;
      }
      if (now - proc.lastUsed >= this.config.processIdleMs) {
        this.processes.delete(sid);
        proc.kill();
      }
    }

    // Prune metadata maps for sessions that are neither live in DSH nor backed by a live process.
    const sessionsSvc = getOptionalService(this.ctx, "sessions");
    for (const sid of this.sessionRoutes.keys()) {
      if (this.processes.has(sid)) {
        continue;
      }
      if (sessionsSvc && sessionsSvc.get(asSessionId(sid))) {
        continue;
      }
      this.sessionRoutes.delete(sid);
      this.sessionModes.delete(sid);
      this.onSessionEnd?.(sid);
    }
  }

  /** Kill all live processes and abort any in-flight startup model probes owned by this adapter. */
  dispose(): void {
    this.probeAbort.abort();
    for (const proc of this.processes.values()) {
      proc.kill();
    }
    this.processes.clear();
    this.sessionRoutes.clear();
    this.sessionModes.clear();
  }

  override async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const rawSessionId = options.sessionId ? String(options.sessionId) : undefined;
    const purpose = options.purpose ? String(options.purpose) : undefined;
    const isPersistent = Boolean(rawSessionId) && !purpose;
    // CRITICAL: Auxiliary calls (`purpose: "session-title"`, `"compaction"`, etc.) carry the SAME
    // `options.sessionId` as the concurrent conversation turn! They MUST get an isolated ephemeral
    // `procKey` so they never collide with, kill, or overwrite the live conversation process in
    // `this.processes` or corrupt `sessionRoutes` / `sessionModes`.
    const procKey = isPersistent ? rawSessionId! : `aux-${randomUUID()}`;
    const dshSessionId = rawSessionId ?? procKey;
    const cwd = purpose ? process.cwd() : this.sessionCwd(rawSessionId);

    let decision: RouteDecision;
    let permissionMode: string;

    if (purpose) {
      decision = {
        route: "D",
        useBridge: false,
        summary: `aux:${purpose} -> ${this.box.host}`,
      };
      permissionMode = "plan";
    } else {
      try {
        decision = await this.resolveRouteForCwd(cwd);
      } catch (err) {
        if (err instanceof RouteError) {
          throw new LlmError(err.message, "INVALID_CONFIG");
        }
        throw err;
      }

      const sandboxMode = this.sessionSandboxMode(rawSessionId, decision.useBridge);
      permissionMode = resolvePermissionMode(this.config.permissionMode, sandboxMode);

      if (isPersistent) {
        this.sessionRoutes.set(dshSessionId, decision.route);
        this.sessionModes.set(dshSessionId, permissionMode);
        this.onSessionRoute?.(dshSessionId, decision.route, permissionMode);
      } else {
        // Ephemeral non-purpose call with bridge enabled still needs route lookup during its turn.
        this.sessionRoutes.set(dshSessionId, decision.route);
        this.sessionModes.set(dshSessionId, permissionMode);
        this.onSessionRoute?.(dshSessionId, decision.route, permissionMode);
      }

      // Pre-spawn Route C fail-closed check (when DSH tools & live agent are present).
      if (
        decision.route === "C" &&
        getOptionalService(this.ctx, "tools") &&
        getOptionalService(this.ctx, "agents")?.get(asSessionId(dshSessionId))
      ) {
        try {
          this.bridge.toolsFor(dshSessionId, "C");
        } catch (err) {
          if (err instanceof RouteError) {
            throw new LlmError(err.message, "INVALID_CONFIG");
          }
          throw err;
        }
      }

      if (decision.useBridge) {
        await this.bridge.start();
      }
    }

    const spec: ProcessSpec = {
      cwd,
      model: options.model,
      effort: options.reasoningEffort ? String(options.reasoningEffort) : undefined,
      mode: permissionMode,
      bridgeRoute: decision.route,
      remoteCwd: decision.remoteCwd,
      endpoint: this.endpoint,
      sessionId: isPersistent ? dshSessionId : null,
      ...(purpose ? {} : { systemHash: hashSystemPrompt(options.system) }),
    };

    yield* this.runTurn({
      options,
      procKey,
      dshSessionId,
      purpose,
      isPersistent,
      decision,
      spec,
      forceFresh: false,
      forceResume: false,
      tunnelAttempt: 0,
    });
  }

  private async *runTurn(params: {
    options: GenerateOptions;
    procKey: string;
    dshSessionId: string;
    purpose: string | undefined;
    isPersistent: boolean;
    decision: RouteDecision;
    spec: ProcessSpec;
    forceFresh: boolean;
    forceResume: boolean;
    tunnelAttempt: number;
  }): AsyncGenerator<StreamChunk> {
    const {
      options,
      procKey,
      dshSessionId,
      purpose,
      isPersistent,
      decision,
      spec,
      forceFresh,
      forceResume,
      tunnelAttempt,
    } = params;
    const key = specKey(spec);
    let proc = this.processes.get(procKey);
    let spawnedFreshProcess = false;
    let spawnedResumedProcess = false;

    const lastIsTool = options.messages.at(-1)?.role === "tool";
    // Resume a parked MCP relay when DSH is returning its tool results, even if user-role messages
    // (steering, agent messages, runtime reminders) follow them. Without any matching result the turn
    // was abandoned: reject the stale relays and kill the wedged process so the prompt is not swallowed.
    let resumingRelay = false;
    if (proc?.alive && proc.relays.size > 0) {
      proc.disarmParked?.();
      const parked = [...proc.relays.values()];
      const results = extractTrailingToolResults(options.messages);
      const matched = lastIsTool || parked.some((c) => results.has(c.id));
      // An interjection needs a call whose HTTP response is still open to carry it.
      const deliverable =
        parked.some((c) => !c.cancelled) || !extractLatestUserPrompt(options.messages);
      if (matched && deliverable) {
        resumingRelay = true;
      } else {
        this.processes.delete(procKey);
        proc.kill();
        proc = undefined;
      }
    }

    if (!resumingRelay) {
      if (proc && (!proc.alive || proc.key !== key)) {
        this.processes.delete(procKey);
        proc.kill();
        proc = undefined;
      }

      if (!proc) {
        if (isPersistent) {
          this.evictIfNeeded(procKey);
        }
        const resuming =
          isPersistent && !forceFresh && (forceResume || this.hasSessionStarted(dshSessionId));

        const host = this.box.host;
        // Serialize remote CLI startup per host so that only one process refreshes the saved login.
        const releaseStartup = await this.holdStartupGate(host);
        if (options.signal?.aborted) {
          // Cancelled while queued: starting (and then killing) a process could interrupt a refresh.
          releaseStartup();
          yield {
            type: "finish",
            reason: {
              kind: "aborted",
              failure: { message: "Turn aborted by user", code: "ABORTED" },
            },
          };
          return;
        }

        let forward: { localPort: number; remotePort: number } | undefined;
        let mcpToken: string | undefined;
        let mcpUrl: string | undefined;
        let spawned: RemoteClaudeProcess;

        try {
          if (decision.useBridge) {
            const remotePort = this.tunnelPool.allocate(host);
            forward = { localPort: this.bridge.port, remotePort };
            mcpToken = this.bridge.issueToken(dshSessionId, host, decision.route);
            mcpUrl = buildTunnelMcpUrl(remotePort, dshSessionId);
          }

          const interjectionId = randomUUID();
          const cliArgs = buildClaudeCliArgs({
            interjectionId,
            model: spec.model,
            effort: spec.effort,
            permissionMode: spec.mode,
            session: isPersistent ? { id: dshSessionId, resuming } : undefined,
            route: decision.route,
            mcpUrl,
            owner: decision.owner,
            extraSystemPrompt: options.system,
            purpose,
            onSystemPromptTruncated: (from, to) =>
              this.log(
                "warn",
                `system prompt shortened from ${from} to ${to} characters to fit the Windows command line; later instructions were dropped`,
              ),
          });

          const allocatedPort = forward?.remotePort;
          const issuedToken = mcpToken;

          spawned = new RemoteClaudeProcess({
            host,
            command: this.remoteCommand,
            spec,
            cliArgs,
            oauthToken: this.box.oauthToken || undefined,
            mcpKey: issuedToken,
            forward,
            interjectionId,
            spawnFn: this.spawnFn,
            onCleanup: () => {
              if (allocatedPort !== undefined) {
                this.tunnelPool.release(host, allocatedPort);
              }
              if (issuedToken !== undefined) {
                this.bridge.revokeToken(issuedToken);
              }
            },
            onExit: (p) => {
              releaseStartup();
              if (this.processes.get(procKey) === p) {
                this.processes.delete(procKey);
              }
            },
            onFrame: (frame) => {
              if (isAuthenticatedFrame(frame)) {
                releaseStartup();
              }
              this.onWireFrame?.(frame);
            },
            log: (lvl, msg) => this.log(lvl, msg),
          });
        } catch (err) {
          releaseStartup();
          throw err;
        }

        const allocatedPort = forward?.remotePort;
        spawned.resuming = resuming;
        spawnedFreshProcess = !resuming;
        spawnedResumedProcess = resuming;
        proc = spawned;
        this.processes.set(procKey, proc);

        this.log(
          "info",
          `${decision.summary}${allocatedPort ? ` · tunnel:127.0.0.1:${allocatedPort}` : ""}`,
        );
      }
    }

    const activeProc = proc!;
    activeProc.busy = true;
    activeProc.lastUsed = Date.now();

    const onAbort = () => {
      if (!isPersistent) {
        activeProc.kill();
      } else {
        activeProc.interrupt();
      }
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const translator = new StreamTranslator({ relayEnabled: decision.useBridge });
    let outcome:
      | "finished"
      | "relayed"
      | "retry_stale"
      | "retry_resume"
      | "retry_tunnel"
      | "aborted"
      | "ended" = "ended";

    try {
      if (resumingRelay) {
        // Resolve every parked MCP relay promise with the matching DSH ToolResultMessage.
        const parked = [...activeProc.relays.values()];
        activeProc.relays.clear();
        const resultsByCallId = extractTrailingToolResults(options.messages);
        const interjection = extractLatestUserPrompt(options.messages);
        const carrier = interjection ? parked.findLast((c) => !c.cancelled) : undefined;

        for (const call of parked) {
          const msg = resultsByCallId.get(call.id);
          let text = msg ? blocksToText(msg.content) : "(no tool output returned by DSH)";
          if (call === carrier) {
            text += formatInterjection(activeProc.interjectionId, interjection);
          }
          call.resolve({ text, isError: Boolean(msg?.isError) });
        }
      } else {
        const prompt = buildTurnPrompt(
          options.messages,
          spawnedFreshProcess ? 0 : foreignHistoryStart(options.messages, this.providerId),
          spawnedResumedProcess,
        );
        activeProc.writeLine(buildUserTurnLine(prompt));
        if (!isPersistent) {
          activeProc.endStdin();
        }
      }

      for (;;) {
        if (options.signal?.aborted) {
          outcome = "aborted";
          break;
        }

        const ev = await activeProc.nextEvent(this.config.idleTimeoutMs, options.signal);
        if (ev === null) {
          break;
        }

        if (ev.type === "aborted") {
          outcome = "aborted";
          break;
        }

        if (ev.type === "timeout") {
          activeProc.kill();
          throw new LlmError(
            `Remote Claude Code on ${this.box.host} produced no output for ${this.config.idleTimeoutMs}ms`,
            "TIMEOUT",
          );
        }

        if (ev.type === "dsh_relay") {
          if (ev.cancelled) {
            continue;
          }
          const calls: Array<RelayEvent> = [ev];
          let batchAborted: "ended" | "finished" | "aborted" | undefined;
          const batchDeadline = Date.now() + this.config.idleTimeoutMs;
          // Gather sibling parallel MCP tool calls belonging to the same assistant message.
          while (translator.messageOpen || calls.length < translator.relayableCount) {
            if (options.signal?.aborted) {
              for (const c of calls) {
                c.reject(new Error("Turn aborted while gathering tool calls"));
              }
              batchAborted = "aborted";
              break;
            }
            const more = await activeProc.nextEvent(RELAY_BATCH_WAIT_MS, options.signal);
            if (more === null) {
              for (const c of calls) {
                c.reject(new Error("Remote Claude exited while gathering tool calls"));
              }
              batchAborted = "ended";
              break;
            }
            if (more.type === "aborted") {
              for (const c of calls) {
                c.reject(new Error("Turn aborted while gathering tool calls"));
              }
              batchAborted = "aborted";
              break;
            }
            if (more.type === "timeout") {
              if (translator.messageOpen && Date.now() < batchDeadline) {
                continue;
              }
              break;
            }
            if (more.type === "dsh_relay") {
              if (!more.cancelled) {
                calls.push(more);
              }
              continue;
            }
            if (more.type === "wire") {
              if (
                isPersistent &&
                typeof (more.frame as Record<string, unknown>).session_id === "string"
              ) {
                this.markSessionStarted(dshSessionId);
              }
              yield* translator.push(more.frame);
              if (translator.finished) {
                for (const c of calls) {
                  c.reject(new Error("Remote Claude finished turn before tool calls could be relayed"));
                }
                batchAborted = "finished";
                break;
              }
            }
          }

          if (batchAborted) {
            outcome = batchAborted;
            break;
          }

          yield* translator.flushOpenBlocks();
          translator.clearRelayable();
          for (const call of calls) {
            const idx = translator.nextBlockIndex++;
            yield* emitRelayToolCall(idx, call);
            activeProc.relays.set(call.id, call);
          }

          outcome = "relayed";
          break;
        }

        if (ev.frame.type === "control_request") {
          const reqId = (ev.frame as Record<string, unknown>).request_id;
          if (typeof reqId === "string") {
            activeProc.writeLine(
              JSON.stringify({
                type: "control_response",
                response: {
                  subtype: "error",
                  request_id: reqId,
                  error: "Interactive stdio control_request is not supported in remote mode",
                },
              }),
            );
          }
          continue;
        }

        // Wire frame from Claude CLI
        if (isStaleResumeResult(ev.frame) && activeProc.resuming && !forceFresh) {
          outcome = "retry_stale";
          break;
        }

        if (isSessionAlreadyInUseResult(ev.frame) && !activeProc.resuming && !forceResume) {
          outcome = "retry_resume";
          break;
        }

        if (
          isPersistent &&
          typeof (ev.frame as Record<string, unknown>).session_id === "string" &&
          (ev.frame as Record<string, unknown>).session_id
        ) {
          this.markSessionStarted(dshSessionId);
        }

        yield* translator.push(ev.frame);

        if (translator.finished) {
          outcome = "finished";
          break;
        }
      }

      // Claude Code CLI often reports `--session-id` already-in-use or stale `--resume` on stderr
      // and exits immediately with code 1 before emitting any JSON `result` frame on stdout.
      if (outcome === "ended" && !translator.sawOutput && activeProc.stderr) {
        if (
          !activeProc.resuming &&
          !forceResume &&
          isSessionAlreadyInUseText(activeProc.stderr)
        ) {
          outcome = "retry_resume";
        } else if (
          activeProc.resuming &&
          !forceFresh &&
          isStaleResumeText(activeProc.stderr)
        ) {
          outcome = "retry_stale";
        }
      }

      // Check for pre-output SSH `-R` port forwarding failure and trigger cooldown retry preserving `--resume`.
      if (
        outcome === "ended" &&
        !translator.sawOutput &&
        decision.useBridge &&
        activeProc.remotePort !== undefined &&
        isForwardFailureStderr(activeProc.stderr)
      ) {
        this.tunnelPool.markConflict(activeProc.host, activeProc.remotePort);
        if (tunnelAttempt + 1 < MAX_TUNNEL_RETRIES) {
          this.log(
            "warn",
            `SSH -R port ${activeProc.remotePort} conflict on ${this.box.host}; retrying (${tunnelAttempt + 1}/${MAX_TUNNEL_RETRIES})`,
          );
          outcome = "retry_tunnel";
        } else {
          throw new LlmError(
            `SSH reverse tunnel port forwarding failed on ${this.box.host} after ${MAX_TUNNEL_RETRIES} attempts: ${activeProc.stderr.trim()}`,
            "TRANSPORT",
          );
        }
      }

      if (outcome === "retry_stale") {
        this.unmarkSessionStarted(dshSessionId);
        this.processes.delete(procKey);
        activeProc.kill();
        yield* this.runTurn({
          ...params,
          forceFresh: true,
          forceResume: false,
        });
        return;
      }

      if (outcome === "retry_resume") {
        this.markSessionStarted(dshSessionId);
        this.processes.delete(procKey);
        activeProc.kill();
        yield* this.runTurn({
          ...params,
          forceFresh: false,
          forceResume: true,
        });
        return;
      }

      if (outcome === "retry_tunnel") {
        this.processes.delete(procKey);
        activeProc.kill();
        yield* this.runTurn({
          ...params,
          tunnelAttempt: tunnelAttempt + 1,
        });
        return;
      }

      // On mid-stream abort of a persistent process, drain trailing frames up to the terminal
      // `result` frame so the next turn never reads stale frames out of `activeProc.queue`.
      // If the CLI does not finish within `abortDrainTimeoutMs`, kill it so the next turn resumes cleanly.
      if ((outcome === "aborted" || options.signal?.aborted) && isPersistent && activeProc.alive) {
        const drained = await this.drainUntilResult(activeProc, dshSessionId);
        if (!drained) {
          if (this.processes.get(procKey) === activeProc) {
            this.processes.delete(procKey);
          }
          activeProc.kill();
        }
      }

      yield* translator.flushOpenBlocks();
      yield* translator.takeUsage();

      if (outcome === "relayed") {
        yield { type: "finish", reason: { kind: "tool-calls" } };
      } else if (outcome === "finished") {
        if (isPersistent) {
          this.markSessionStarted(dshSessionId);
        }
        const reason = translator.finishReason ?? { kind: "stop" };
        yield {
          type: "finish",
          reason:
            reason.kind === "error" && reason.failure.code === "AUTH"
              ? {
                  kind: "error",
                  failure: {
                    ...reason.failure,
                    message: explainAuthFailure(reason.failure.message, this.box.host),
                  },
                }
              : reason,
        };
      } else if (outcome === "aborted" || options.signal?.aborted) {
        yield {
          type: "finish",
          reason: {
            kind: "aborted",
            failure: { message: "Turn aborted by user", code: "ABORTED" },
          },
        };
      } else {
        const stderrNote = activeProc.stderr.trim();
        const detail = activeProc.spawnError
          ? `Could not start ssh for ${activeProc.host}: ${activeProc.spawnError}`
          : stderrNote
            ? `Remote Claude on ${activeProc.host} exited (${activeProc.exitCode ?? "signal"}): ${stderrNote}`
            : `Remote Claude on ${activeProc.host} exited unexpectedly (code ${String(activeProc.exitCode)})`;
        yield {
          type: "finish",
          reason: {
            kind: "error",
            failure: { message: detail, code: "TRANSPORT" },
          },
        };
      }
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      activeProc.lastUsed = Date.now();
      if (outcome !== "relayed") {
        activeProc.busy = false;
      } else {
        this.armParkedAbort(activeProc, procKey, options.signal);
      }
      if (!isPersistent && outcome !== "relayed") {
        this.processes.delete(procKey);
        activeProc.kill();
        if (!purpose) {
          this.sessionRoutes.delete(dshSessionId);
          this.sessionModes.delete(dshSessionId);
          this.onSessionEnd?.(dshSessionId);
        }
      }
    }
  }

  /**
   * While DSH executes relayed tools no `stream()` call is active, so watch the turn signal here: a
   * cancelled turn never returns results for a process that would otherwise stay parked. The signal is
   * the turn's own and is aborted only by cancellation. The next turn continues with `--resume`.
   */
  private armParkedAbort(
    proc: RemoteClaudeProcess,
    procKey: string,
    signal: AbortSignal | undefined,
  ): void {
    if (!signal) {
      return;
    }
    const onParkedAbort = () => {
      proc.disarmParked = undefined;
      if (this.processes.get(procKey) === proc) {
        this.processes.delete(procKey);
      }
      proc.kill();
    };
    if (signal.aborted) {
      onParkedAbort();
      return;
    }
    signal.addEventListener("abort", onParkedAbort, { once: true });
    proc.disarmParked = () => {
      signal.removeEventListener("abort", onParkedAbort);
      proc.disarmParked = undefined;
    };
  }

  /** Drain remaining frames of an interrupted turn until `result`, returning `true` when cleanly aligned. */
  private async drainUntilResult(proc: RemoteClaudeProcess, dshSessionId: string): Promise<boolean> {
    const deadline = Date.now() + this.abortDrainTimeoutMs;
    while (proc.alive) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return false;
      }
      const ev = await proc.nextEvent(remaining);
      if (ev === null || ev.type === "timeout" || ev.type === "aborted") {
        return false;
      }
      if (ev.type === "dsh_relay") {
        ev.reject(new Error("Turn aborted by user"));
        continue;
      }
      if (ev.type === "wire") {
        if (
          typeof (ev.frame as Record<string, unknown>).session_id === "string" &&
          (ev.frame as Record<string, unknown>).session_id
        ) {
          this.markSessionStarted(dshSessionId);
        }
        if (ev.frame.type === "result") {
          return true;
        }
      }
    }
    return false;
  }
}

/**
 * Cordis plugin entry point called by DSH.
 * Mounts one independent `remote-claude-<slug>` provider per configured SSH box, sharing a
 * single dedicated loopback MCP bridge (`127.0.0.1:0`) and per-host `TunnelPool`.
 */
export function apply(ctx: PluginContext, rawConfig: PluginConfig): void {
  const baseConfig: PluginConfig = {
    route: normalizeRoutePreference(rawConfig?.route) ?? "auto",
    dshRemoteCwdMapping: rawConfig?.dshRemoteCwdMapping ?? true,
    simplifyModels: rawConfig?.simplifyModels ?? true,
    command: rawConfig?.command ?? "claude",
    permissionMode: rawConfig?.permissionMode ?? "dsh",
    idleTimeoutMs: rawConfig?.idleTimeoutMs ?? 1_800_000,
    processIdleMs: rawConfig?.processIdleMs ?? 1_800_000,
    maxProcesses: rawConfig?.maxProcesses ?? 2,
    debug: rawConfig?.debug ?? false,
    boxes: Array.isArray(rawConfig?.boxes) ? rawConfig.boxes : [],
  };

  let currentConfig = loadEffectiveConfig(baseConfig, {}, (msg) =>
    ctx.logger?.warn?.(`[dsh-remote-claude] ${msg}`),
  );

  const tunnelPool = new TunnelPool();
  const mounts = new Map<
    string,
    { adapter: RemoteClaudeAdapter; disposeAdapter: () => void; disposeDir: () => void }
  >();
  const sessionOwner = new Map<string, RemoteClaudeAdapter>();
  /** Why a configured box could not be mounted, keyed by its entry in `currentConfig.boxes`. */
  const mountErrors = new Map<RemoteBoxConfig, string>();
  const sessionRouteMap = new Map<string, BridgeRoute>();
  const sessionModeMap = new Map<string, string>();

  const log = (level: "info" | "warn" | "error" | "debug", msg: string) => {
    if (level === "debug" && !currentConfig.debug) return;
    ctx.logger?.[level]?.(`[dsh-remote-claude] ${msg}`);
  };

  // Passive quota tracking: fed only by `rate_limit_event` frames Claude Code already emits during
  // normal turns. No credential reads, no extra Anthropic requests, no extra processes.
  const usageTracker = new UsageTracker({ storeOpts: {}, log });
  // One started-session registry shared by all boxes (keys are `${host}\0${sessionId}`).
  const startedSessions = loadStartedSessions({});

  const bridge = new LoopbackMcpBridge({
    ctx,
    routeOf: (sid) => sessionRouteMap.get(sid),
    permissionModeOf: (sid) => sessionModeMap.get(sid),
    relay: (sid, toolName, args, signal, toolUseId) =>
      sessionOwner.get(sid)?.relay(sid, toolName, args, signal, toolUseId),
    log,
  });

  const reconcileBoxes = (nextConfig: PluginConfig) => {
    currentConfig = nextConfig;
    mountErrors.clear();
    const desired = new Map<string, RemoteBoxConfig>();

    for (const box of nextConfig.boxes) {
      const providerId = boxProviderId(box.name);
      if (!providerId) {
        mountErrors.set(box, "invalid name");
        log("warn", `skipping box with invalid name: "${box.name}"`);
        continue;
      }
      if (!isSshHost(box.host)) {
        mountErrors.set(box, "invalid SSH host");
        log("warn", `skipping box "${box.name}" with invalid SSH host: "${box.host}"`);
        continue;
      }
      if (desired.has(providerId)) {
        mountErrors.set(box, "duplicate name");
        log("warn", `duplicate provider id "${providerId}" for box "${box.name}"; skipped`);
        continue;
      }
      desired.set(providerId, box);
    }

    // Withdraw boxes no longer present
    for (const [providerId, mount] of mounts) {
      if (desired.has(providerId)) {
        continue;
      }
      try {
        mount.disposeAdapter();
      } catch {
        // Ignore teardown error
      }
      try {
        mount.disposeDir();
      } catch {
        // Ignore teardown error
      }
      mount.adapter.dispose();
      mounts.delete(providerId);
      usageTracker.forget(providerId);
      log("info", `withdrew ${providerId}`);
    }

    // Mount new boxes or live-update existing ones
    for (const [providerId, box] of desired) {
      const existing = mounts.get(providerId);
      if (existing) {
        const prevHost = existing.adapter.usageTarget().host;
        existing.adapter.updateRuntime(nextConfig, box);
        if (prevHost !== box.host) {
          // Different machine / login: the previous observation no longer applies.
          usageTracker.forget(providerId);
        }
        continue;
      }

      const adapter = new RemoteClaudeAdapter({
        ctx,
        config: nextConfig,
        box,
        providerId,
        bridge,
        tunnelPool,
        startedSessions,
        startedSessionsOpts: {},
        onSessionRoute: (sid, route, mode) => {
          sessionOwner.set(sid, adapter);
          sessionRouteMap.set(sid, route);
          sessionModeMap.set(sid, mode);
        },
        onSessionEnd: (sid) => {
          if (sessionOwner.get(sid) === adapter) {
            sessionOwner.delete(sid);
            sessionRouteMap.delete(sid);
            sessionModeMap.delete(sid);
          }
        },
        onWireFrame: (frame) => {
          usageTracker.observeFrame(providerId, frame);
        },
      });

      const disposeDir = ctx.llm.registerConfigurableProviders([
        {
          provider: providerId,
          displayName: adapter.displayName,
          settingsNs: name,
          settingsPath: [],
        },
      ]);

      try {
        const disposeAdapter = ctx.llm.registerAdapter([providerId], adapter);
        mounts.set(providerId, { adapter, disposeAdapter, disposeDir });
        log("info", `mounted ${providerId} -> ${box.host} (bridge=${String(box.bridge)})`);
        // Kick off an asynchronous remote CLI model probe on every startup so the picker
        // updates live via `llm/models-updated` without blocking DSH boot.
        void adapter.probeModelsAsync(true);
      } catch (err) {
        disposeDir();
        const msg = err instanceof Error ? err.message : String(err);
        mountErrors.set(box, msg);
        log("warn", `failed to register ${providerId}: ${msg}`);
      }
    }
  };

  reconcileBoxes(currentConfig);

  registerSettingsRoutes(ctx, {
    getSnapshot: () => {
      const { boxes: _boxes, ...rest } = currentConfig;
      return {
        config: rest,
        // Include boxes that failed to mount: the page saves this list back, so omitting one deletes it.
        boxes: currentConfig.boxes.map((box): BoxStatusSnapshot => {
          const mountError = mountErrors.get(box);
          const mount = mounts.get(boxProviderId(box.name));
          if (mount && mountError === undefined) {
            return mount.adapter.statusSnapshot();
          }
          return {
            providerId: "",
            name: box.name,
            host: box.host,
            bridge: box.bridge,
            command: box.command,
            hasOauthToken: Boolean(box.oauthToken),
            models: [...box.models],
            probedCount: 0,
            lastProbedAt: 0,
            probing: false,
            listedModels: [],
            allModelsCount: 0,
            mountError: mountError ?? "not mounted",
          };
        }),
      };
    },
    updateSettings: async (patch) => {
      const result = applySettingsPatch(currentConfig, patch);
      if (!result.ok) {
        return result;
      }
      saveEffectiveConfig(result.config);
      reconcileBoxes(result.config);
      return result;
    },
    probeModels: async (providerId) => {
      if (providerId) {
        const m = mounts.get(providerId);
        if (m) {
          await m.adapter.probeModelsAsync(true);
        }
        return;
      }
      await Promise.all([...mounts.values()].map((m) => m.adapter.probeModelsAsync(true)));
    },
    getUsage: (providerId) => {
      if (providerId) {
        const m = mounts.get(providerId);
        return m ? usageTracker.getCached(m.adapter.usageTarget()) : undefined;
      }
      return {
        boxes: [...mounts.values()].map((m) => usageTracker.getCached(m.adapter.usageTarget())),
      };
    },
    // Kept for API compatibility with older clients: passive tracking has nothing to fetch, so a
    // "refresh" simply re-reads the latest observed snapshot.
    refreshUsage: async (providerId) => {
      if (providerId) {
        const m = mounts.get(providerId);
        return m ? usageTracker.getCached(m.adapter.usageTarget()) : undefined;
      }
      return { boxes: [...mounts.values()].map((m) => usageTracker.getCached(m.adapter.usageTarget())) };
    },
    log,
  });

  const idleTimer = setInterval(() => {
    for (const mount of mounts.values()) {
      mount.adapter.reapIdle();
    }
  }, 60_000);
  idleTimer.unref?.();

  ctx.effect?.(() => {
    return () => {
      clearInterval(idleTimer);
      for (const mount of mounts.values()) {
        mount.adapter.dispose();
        try {
          mount.disposeAdapter();
        } catch {
          // Ignore teardown errors.
        }
        try {
          mount.disposeDir();
        } catch {
          // Ignore teardown errors.
        }
      }
      mounts.clear();
      sessionOwner.clear();
      sessionRouteMap.clear();
      sessionModeMap.clear();
      void bridge.close();
    };
  }, "dsh-remote-claude-cleanup");
}
