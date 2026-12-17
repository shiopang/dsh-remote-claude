import type { ContentBlockType, FinishReason, StreamChunk, TokenUsage } from "@deepseek-ai/dsh-llm";
import { asToolCallId } from "./dsh.js";
import type { JsonValue } from "./dsh.js";

export interface ClaudeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface ClaudeResultFrame {
  type: "result";
  subtype?: string;
  is_error?: boolean;
  stop_reason?: string;
  result?: unknown;
  errors?: Array<unknown>;
  usage?: ClaudeUsage;
  session_id?: string;
}

export interface ClaudeContentBlock {
  type?: string;
  id?: string;
  name?: string;
  text?: string;
  thinking?: string;
  input?: unknown;
}

export interface ClaudeAssistantFrame {
  type: "assistant";
  message?: {
    id?: string;
    content?: Array<ClaudeContentBlock>;
    usage?: ClaudeUsage;
  };
}

export interface ClaudeStreamEventFrame {
  type: "stream_event";
  event?: {
    type?: string;
    index?: number;
    message?: { id?: string; usage?: ClaudeUsage };
    content_block?: ClaudeContentBlock;
    delta?: {
      type?: string;
      text?: string;
      thinking?: string;
      partial_json?: string;
    };
    usage?: ClaudeUsage;
  };
}

export type ClaudeWireFrame =
  | ClaudeResultFrame
  | ClaudeAssistantFrame
  | ClaudeStreamEventFrame
  | { type: string; [key: string]: unknown };

export interface RelayCallInfo {
  id: string;
  name: string;
  args: Record<string, JsonValue>;
  toolUseId?: string;
}

interface OpenBlock {
  outIndex: number;
  kind: "text" | "reasoning";
  text: string;
}

/** Match stderr/error text indicating `--resume` named a missing conversation. */
export function isStaleResumeText(text: string): boolean {
  return /no conversation found/i.test(text);
}

/** True when a CLI `result` frame failed because `--resume` named a missing conversation. */
export function isStaleResumeResult(frame: ClaudeWireFrame): boolean {
  if (frame.type !== "result") {
    return false;
  }
  const r = frame as ClaudeResultFrame;
  if (!r.is_error) {
    return false;
  }
  return isStaleResumeText(JSON.stringify(r.errors ?? r.result ?? ""));
}

/** Match stderr/error text indicating `--session-id` already exists on the remote host. */
export function isSessionAlreadyInUseText(text: string): boolean {
  return /already in use|session id.*exists/i.test(text);
}

/** Match stderr/error text indicating the remote Claude CLI rejected `--fork-session` flags. */
export function isForkUnsupportedText(text: string): boolean {
  return /unknown option.*fork-session|unrecognized.*fork-session|fork-session.*cannot be used|cannot be used.*fork-session/i.test(
    text,
  );
}

/** True when a CLI `result` frame failed because `--fork-session` is unsupported by this CLI build. */
export function isForkUnsupportedResult(frame: ClaudeWireFrame): boolean {
  if (frame.type !== "result") {
    return false;
  }
  const r = frame as ClaudeResultFrame;
  if (!r.is_error) {
    return false;
  }
  return isForkUnsupportedText(JSON.stringify(r.errors ?? r.result ?? ""));
}

/** Parsed metadata from a remote Claude Code `compact_boundary` wire frame. */
export interface CompactBoundaryInfo {
  readonly trigger?: string;
  readonly preTokens?: number;
  readonly postTokens?: number;
}

function asPositiveNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/**
 * Parse a remote Claude Code compaction boundary frame emitted on `stream-json` stdout.
 * Returns `undefined` for any other frame.
 */
export function parseCompactBoundaryFrame(frame: unknown): CompactBoundaryInfo | undefined {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
    return undefined;
  }
  const rec = frame as Record<string, unknown>;
  const isCompact =
    (rec.type === "system" && rec.subtype === "compact_boundary") ||
    rec.type === "compact_boundary";
  if (!isCompact) {
    return undefined;
  }
  const metaRaw =
    (rec.compact_metadata && typeof rec.compact_metadata === "object"
      ? rec.compact_metadata
      : undefined) ??
    (rec.compactMetadata && typeof rec.compactMetadata === "object"
      ? rec.compactMetadata
      : undefined) ??
    rec;
  const meta = metaRaw as Record<string, unknown>;
  const trigger = typeof meta.trigger === "string" && meta.trigger.trim() ? meta.trigger.trim() : undefined;
  const preTokens = asPositiveNum(meta.pre_tokens ?? meta.preTokens);
  const postTokens = asPositiveNum(meta.post_tokens ?? meta.postTokens);
  return {
    ...(trigger ? { trigger } : {}),
    ...(preTokens !== undefined ? { preTokens } : {}),
    ...(postTokens !== undefined ? { postTokens } : {}),
  };
}

/**
 * Actionable wording for an `AUTH` failure reported by the remote Claude CLI. The raw CLI text
 * ("Failed to authenticate: OAuth session expired and could not be refreshed") names neither the
 * host nor the fix, so an expired remote login was shown as a plain invalid API key.
 */
export function explainAuthFailure(detail: string, host: string): string {
  const cleaned = detail.trim() || "authentication failed";
  return (
    `Remote Claude Code on ${host} is not signed in (${cleaned}). ` +
    `Run \`claude auth login\` on ${host} to sign in again, or run \`claude setup-token\` there and ` +
    `put the printed token in the box's \`oauthToken\` config value, then retry.`
  );
}

/** True when a CLI `result` frame failed because `--session-id` already exists on the remote host. */
export function isSessionAlreadyInUseResult(frame: ClaudeWireFrame): boolean {
  if (frame.type !== "result") {
    return false;
  }
  const r = frame as ClaudeResultFrame;
  if (!r.is_error) {
    return false;
  }
  return isSessionAlreadyInUseText(JSON.stringify(r.errors ?? r.result ?? ""));
}

/** Format an arbitrary error entry from Claude CLI `result.errors` without producing `[object Object]`. */
export function formatCliErrorItem(item: unknown): string {
  if (typeof item === "string") {
    return item;
  }
  if (item && typeof item === "object") {
    const rec = item as Record<string, unknown>;
    if (typeof rec.message === "string" && rec.message.trim()) {
      return rec.message.trim();
    }
    if (typeof rec.error === "string" && rec.error.trim()) {
      return rec.error.trim();
    }
    try {
      return JSON.stringify(item);
    } catch {
      return String(item);
    }
  }
  return String(item);
}

/** Yield the exact DSH `StreamChunk` sequence for one relayed MCP tool call. */
export function* emitRelayToolCall(index: number, call: RelayCallInfo): IterableIterator<StreamChunk> {
  const argsJson = JSON.stringify(call.args ?? {});
  const id = asToolCallId(call.id);
  yield { type: "block-start", index, blockType: "tool-call" as ContentBlockType };
  yield { type: "tool-call-delta", index, id, name: call.name, argumentsDelta: argsJson };
  yield {
    type: "block-end",
    index,
    block: {
      type: "tool-call",
      id,
      name: call.name,
      arguments: argsJson,
    },
  };
}

/**
 * Lightweight translator from Claude Code `stream-json` frames to DSH `StreamChunk`s.
 *
 * Designed for `dsh-remote-claude`: handles streaming text/reasoning deltas, whole assistant
 * fallbacks, usage deduplication (DSH enforces at most one `usage` chunk per step), and tracks
 * `mcp__dsh__*` tool_use blocks so parallel relayed calls are batched cleanly.
 */
export class StreamTranslator {
  nextBlockIndex = 0;
  messageOpen = false;
  sawOutput = false;
  finished = false;
  finishReason?: FinishReason;
  lastSessionId?: string;

  private readonly relayEnabled: boolean;
  private readonly openBlocks = new Map<number, OpenBlock>();
  private readonly relayedToolUseIds = new Set<string>();
  private streamedMessageId?: string;
  private usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    seen: boolean;
  } = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    seen: false,
  };
  private usageEmitted = false;

  constructor(opts: { relayEnabled: boolean }) {
    this.relayEnabled = opts.relayEnabled;
  }

  /** Number of `mcp__dsh__*` tool_use blocks observed in the current assistant message. */
  get relayableCount(): number {
    return this.relayedToolUseIds.size;
  }

  /** Clear tracked relayable IDs once a relay batch has been emitted. */
  clearRelayable(): void {
    this.relayedToolUseIds.clear();
  }

  /** Emit the accumulated step `usage` chunk at most once right before `finish`. */
  *takeUsage(): IterableIterator<StreamChunk> {
    if (this.usageEmitted || !this.usage.seen) {
      return;
    }
    this.usageEmitted = true;
    const u: TokenUsage = {
      inputTokens: this.usage.inputTokens,
      outputTokens: this.usage.outputTokens,
      ...(this.usage.cacheReadTokens > 0 ? { cacheReadTokens: this.usage.cacheReadTokens } : {}),
      ...(this.usage.cacheWriteTokens > 0 ? { cacheWriteTokens: this.usage.cacheWriteTokens } : {}),
    };
    yield { type: "usage", usage: u };
  }

  private recordUsage(raw: ClaudeUsage | undefined): void {
    if (!raw) {
      return;
    }
    if (typeof raw.input_tokens === "number") {
      this.usage.inputTokens = raw.input_tokens;
      this.usage.seen = true;
    }
    if (typeof raw.output_tokens === "number") {
      this.usage.outputTokens += raw.output_tokens;
      this.usage.seen = true;
    }
    if (typeof raw.cache_read_input_tokens === "number") {
      this.usage.cacheReadTokens = raw.cache_read_input_tokens;
      this.usage.seen = true;
    }
    if (typeof raw.cache_creation_input_tokens === "number") {
      this.usage.cacheWriteTokens = raw.cache_creation_input_tokens;
      this.usage.seen = true;
    }
  }

  /** Close any open `text` / `reasoning` blocks before a relay boundary or unexpected stream end. */
  *flushOpenBlocks(): IterableIterator<StreamChunk> {
    for (const [apiIdx, blk] of this.openBlocks) {
      this.openBlocks.delete(apiIdx);
      if (blk.kind === "text") {
        yield { type: "block-end", index: blk.outIndex, block: { type: "text", text: blk.text } };
      } else {
        yield {
          type: "block-end",
          index: blk.outIndex,
          block: { type: "reasoning", text: blk.text },
        };
      }
    }
  }

  /** Translate one wire frame into zero or more DSH `StreamChunk`s. */
  *push(frame: ClaudeWireFrame): IterableIterator<StreamChunk> {
    if (frame.type === "stream_event") {
      yield* this.handleStreamEvent(frame as ClaudeStreamEventFrame);
      return;
    }

    if (frame.type === "assistant") {
      yield* this.handleAssistant(frame as ClaudeAssistantFrame);
      return;
    }

    if (frame.type === "result") {
      yield* this.handleResult(frame as ClaudeResultFrame);
      return;
    }
  }

  private *handleStreamEvent(frame: ClaudeStreamEventFrame): IterableIterator<StreamChunk> {
    const ev = frame.event;
    if (!ev?.type) {
      return;
    }

    switch (ev.type) {
      case "message_start": {
        this.messageOpen = true;
        this.streamedMessageId = ev.message?.id;
        this.recordUsage(ev.message?.usage);
        break;
      }

      case "content_block_start": {
        const apiIdx = ev.index ?? 0;
        const cb = ev.content_block;
        if (!cb?.type) {
          break;
        }
        if (cb.type === "text") {
          const outIndex = this.nextBlockIndex++;
          this.openBlocks.set(apiIdx, { outIndex, kind: "text", text: cb.text ?? "" });
          this.sawOutput = true;
          yield { type: "block-start", index: outIndex, blockType: "text" };
          if (cb.text) {
            yield { type: "text-delta", index: outIndex, text: cb.text };
          }
        } else if (cb.type === "thinking") {
          const outIndex = this.nextBlockIndex++;
          this.openBlocks.set(apiIdx, { outIndex, kind: "reasoning", text: cb.thinking ?? "" });
          this.sawOutput = true;
          yield { type: "block-start", index: outIndex, blockType: "reasoning" };
          if (cb.thinking) {
            yield { type: "reasoning-delta", index: outIndex, text: cb.thinking };
          }
        } else if (
          cb.type === "tool_use" &&
          this.relayEnabled &&
          typeof cb.name === "string" &&
          cb.name.startsWith("mcp__dsh__") &&
          typeof cb.id === "string"
        ) {
          this.relayedToolUseIds.add(cb.id);
        }
        break;
      }

      case "content_block_delta": {
        const apiIdx = ev.index ?? 0;
        const blk = this.openBlocks.get(apiIdx);
        if (!blk || !ev.delta) {
          break;
        }
        if (blk.kind === "text" && typeof ev.delta.text === "string" && ev.delta.text.length > 0) {
          blk.text += ev.delta.text;
          this.sawOutput = true;
          yield { type: "text-delta", index: blk.outIndex, text: ev.delta.text };
        } else if (
          blk.kind === "reasoning" &&
          typeof ev.delta.thinking === "string" &&
          ev.delta.thinking.length > 0
        ) {
          blk.text += ev.delta.thinking;
          this.sawOutput = true;
          yield { type: "reasoning-delta", index: blk.outIndex, text: ev.delta.thinking };
        }
        break;
      }

      case "content_block_stop": {
        const apiIdx = ev.index ?? 0;
        const blk = this.openBlocks.get(apiIdx);
        if (!blk) {
          break;
        }
        this.openBlocks.delete(apiIdx);
        if (blk.kind === "text") {
          yield { type: "block-end", index: blk.outIndex, block: { type: "text", text: blk.text } };
        } else {
          yield {
            type: "block-end",
            index: blk.outIndex,
            block: { type: "reasoning", text: blk.text },
          };
        }
        break;
      }

      case "message_delta": {
        this.recordUsage(ev.usage);
        break;
      }

      case "message_stop": {
        yield* this.flushOpenBlocks();
        this.messageOpen = false;
        break;
      }
    }
  }

  private *handleAssistant(frame: ClaudeAssistantFrame): IterableIterator<StreamChunk> {
    const msg = frame.message;
    if (!msg?.content) {
      return;
    }

    // Track relayable tool_use IDs even if message was partially streamed.
    for (const cb of msg.content) {
      if (
        cb.type === "tool_use" &&
        this.relayEnabled &&
        typeof cb.name === "string" &&
        cb.name.startsWith("mcp__dsh__") &&
        typeof cb.id === "string"
      ) {
        this.relayedToolUseIds.add(cb.id);
      }
    }

    // Skip echoing text/thinking already streamed via `stream_event`.
    if (msg.id && msg.id === this.streamedMessageId) {
      return;
    }

    this.recordUsage(msg.usage);

    for (const cb of msg.content) {
      if (cb.type === "text" && typeof cb.text === "string" && cb.text.length > 0) {
        const idx = this.nextBlockIndex++;
        this.sawOutput = true;
        yield { type: "block-start", index: idx, blockType: "text" };
        yield { type: "text-delta", index: idx, text: cb.text };
        yield { type: "block-end", index: idx, block: { type: "text", text: cb.text } };
      } else if (
        cb.type === "thinking" &&
        typeof cb.thinking === "string" &&
        cb.thinking.length > 0
      ) {
        const idx = this.nextBlockIndex++;
        this.sawOutput = true;
        yield { type: "block-start", index: idx, blockType: "reasoning" };
        yield { type: "reasoning-delta", index: idx, text: cb.thinking };
        yield { type: "block-end", index: idx, block: { type: "reasoning", text: cb.thinking } };
      }
    }
  }

  private *handleResult(frame: ClaudeResultFrame): IterableIterator<StreamChunk> {
    yield* this.flushOpenBlocks();
    this.messageOpen = false;
    this.finished = true;
    if (typeof frame.session_id === "string" && frame.session_id) {
      this.lastSessionId = frame.session_id;
    }
    if (!this.usage.seen) {
      this.recordUsage(frame.usage);
    }

    if (frame.is_error) {
      const detail =
        Array.isArray(frame.errors) && frame.errors.length > 0
          ? frame.errors.map(formatCliErrorItem).join("; ")
          : typeof frame.result === "string" && frame.result
            ? frame.result
            : frame.subtype ?? "Remote Claude Code returned an error";
      this.finishReason = {
        kind: "error",
        failure: {
          message: detail,
          code: /not logged in|authentication|oauth/i.test(detail) ? "AUTH" : "SERVER",
        },
      };
      return;
    }

    if (frame.stop_reason === "max_tokens") {
      this.finishReason = { kind: "max-tokens" };
      return;
    }

    this.finishReason = { kind: "stop" };
  }
}
