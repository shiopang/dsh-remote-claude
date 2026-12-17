import type {
  ContentBlock,
  ReplayEnvelope,
  RequestMessage,
  ToolResultMessage,
} from "@deepseek-ai/dsh-llm";

/** Default character ceiling for the entire `<conversation_history>` block during text replay. */
export const DEFAULT_MAX_REPLAY_CHARS = 100_000;
/** Default character ceiling per recent historical `role === "tool"` output in `<conversation_history>`. */
export const DEFAULT_MAX_HISTORY_TOOL_CHARS = 1_500;
/** Default character ceiling per immediate trailing tool result (`recoverToolResults`). */
export const DEFAULT_MAX_TRAILING_TOOL_CHARS = 32_000;
/** How many of the most recent historical tool results keep excerpts; older large ones fold to one line. */
export const DEFAULT_RECENT_TOOL_MESSAGES = 4;
/** Small tool outputs below this threshold stay verbatim even when older than the recent window. */
const SMALL_OLD_TOOL_MAX_CHARS = 240;
/** Default ceiling for a single historical user/assistant message (checkpoints get a larger share). */
export const DEFAULT_MAX_SINGLE_HISTORY_MSG_CHARS = 16_000;
/** Log a warning when replayed history reaches or exceeds this size (or when any truncation occurs). */
export const REPLAY_WARN_CHARS = 50_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Adapter-private replay payload stored inside DSH `ReplayEnvelope.response`. */
export interface RemoteClaudeReplayResponse {
  readonly v: 1;
  readonly host: string;
  readonly claudeSessionId: string;
  readonly compactionId?: string;
}

export interface CompactionCheckpointRef {
  readonly index: number;
  readonly compactionId: string;
}

export interface OwnReplayRef {
  readonly index: number;
  readonly claudeSessionId: string;
  readonly compactionId?: string;
}

export interface ReplayStats {
  readonly replayedMessages: number;
  readonly omittedMessages: number;
  readonly omittedChars: number;
  readonly truncatedToolResults: number;
  readonly truncatedMessages: number;
  readonly historyChars: number;
}

export interface BuildTurnPromptOptions {
  /** Include trailing tool results when resuming a newly spawned process whose transcript stopped at the call. */
  recoverToolResults?: boolean;
  /** Hard character budget for `<conversation_history>`. Defaults to `DEFAULT_MAX_REPLAY_CHARS`. */
  maxReplayChars?: number;
  /** Per-message cap for recent historical tool results. Defaults to `DEFAULT_MAX_HISTORY_TOOL_CHARS`. */
  maxHistoryToolChars?: number;
  /** Per-message cap for immediate trailing tool results. Defaults to `DEFAULT_MAX_TRAILING_TOOL_CHARS`. */
  maxTrailingToolChars?: number;
  /** How many most-recent historical tool results keep full/truncated excerpts. */
  recentToolMessages?: number;
  /** Per-message cap for ordinary historical user/assistant messages. */
  maxSingleMessageChars?: number;
}

export interface BuiltTurnPrompt {
  readonly prompt: string;
  readonly stats: ReplayStats;
}

/** Build the DSH `ReplayEnvelope` attached to persistent `finish` chunks (inherited across forks). */
export function makeReplayEnvelope(
  host: string,
  claudeSessionId: string,
  compactionId?: string,
): ReplayEnvelope {
  const response: RemoteClaudeReplayResponse = {
    v: 1,
    host,
    claudeSessionId,
    ...(compactionId ? { compactionId } : {}),
  };
  return { response };
}

/** Extract plain text from DSH message content blocks. */
export function blocksToText(content: ReadonlyArray<ContentBlock>): string {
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

/** True when a DSH message is a `/compact` checkpoint summary. */
export function isCompactionCheckpointMessage(message: RequestMessage | undefined): boolean {
  if (!message || message.role !== "user") {
    return false;
  }
  const src = (message as { source?: { kind?: unknown } }).source;
  return src?.kind === "compact-checkpoint";
}

/**
 * Find the latest DSH compaction checkpoint in `messages`, if any.
 * DSH emits a `user`-role message with `source: { kind: "compact-checkpoint", compactionId }`.
 */
export function findLatestCompactionCheckpoint(
  messages: ReadonlyArray<RequestMessage>,
): CompactionCheckpointRef | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!isCompactionCheckpointMessage(m)) {
      continue;
    }
    const src = (m as { source?: { compactionId?: unknown }; id?: unknown }).source;
    const rawId =
      typeof src?.compactionId === "string" && src.compactionId.trim()
        ? src.compactionId.trim()
        : typeof (m as { id?: unknown }).id === "string" && String((m as { id?: unknown }).id).trim()
          ? String((m as { id?: unknown }).id).trim()
          : undefined;
    if (rawId) {
      return { index: i, compactionId: rawId };
    }
  }
  return undefined;
}

/** Read verified adapter-private replay metadata from an assistant message for `expectedHost`. */
export function readReplayMeta(
  message: RequestMessage | undefined,
  expectedHost: string,
): RemoteClaudeReplayResponse | undefined {
  if (!message || message.role !== "assistant") {
    return undefined;
  }
  const src = message.source as { replayState?: unknown } | undefined;
  const envelope = src?.replayState;
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    return undefined;
  }
  const resp = (envelope as { response?: unknown }).response;
  if (!resp || typeof resp !== "object" || Array.isArray(resp)) {
    return undefined;
  }
  const rec = resp as Record<string, unknown>;
  if (rec.v !== 1 || rec.host !== expectedHost) {
    return undefined;
  }
  if (typeof rec.claudeSessionId !== "string" || !UUID_RE.test(rec.claudeSessionId.trim())) {
    return undefined;
  }
  const compactionId =
    typeof rec.compactionId === "string" && rec.compactionId.trim()
      ? rec.compactionId.trim()
      : undefined;
  return {
    v: 1,
    host: expectedHost,
    claudeSessionId: rec.claudeSessionId.trim().toLowerCase(),
    ...(compactionId ? { compactionId } : {}),
  };
}

/**
 * Find the most recent assistant message at or after `minIndex` that carries replay metadata for
 * `providerId` on `host`. Used to detect forked DSH sessions so we can call Claude CLI's native
 * `--resume <parentUuid> --fork-session` instead of replaying raw history.
 */
export function findLastOwnReplay(
  messages: ReadonlyArray<RequestMessage>,
  providerId: string,
  host: string,
  minIndex = 0,
): OwnReplayRef | undefined {
  const start = Math.max(0, minIndex);
  for (let i = messages.length - 1; i >= start; i--) {
    const m = messages[i];
    if (!m || m.role !== "assistant") {
      continue;
    }
    const provider = (m.source as { provider?: unknown } | undefined)?.provider;
    if (typeof provider === "string" && provider !== providerId) {
      continue;
    }
    const meta = readReplayMeta(m, host);
    if (meta) {
      return {
        index: i,
        claudeSessionId: meta.claudeSessionId,
        ...(meta.compactionId ? { compactionId: meta.compactionId } : {}),
      };
    }
  }
  return undefined;
}

/**
 * Find where turns produced by OTHER providers begin, or `undefined` when this provider answered last.
 * The remote transcript contains only this provider's turns, so everything after its last answer must
 * be sent along. Assistant messages without a recorded provider count as this provider's own.
 */
export function foreignHistoryStart(
  messages: ReadonlyArray<RequestMessage>,
  providerId: string,
  minIndex = 0,
): number | undefined {
  const floor = Math.max(0, minIndex);
  let sawForeign = false;
  for (let i = messages.length - 1; i >= floor; i--) {
    const m = messages[i];
    if (m?.role !== "assistant") continue;
    const provider = (m.source as { provider?: unknown } | undefined)?.provider;
    if (typeof provider !== "string" || provider === providerId) {
      return sawForeign ? i + 1 : undefined;
    }
    sawForeign = true;
  }
  return sawForeign ? floor : undefined;
}

/** Extract the latest user turn prompt text from DSH `GenerateOptions.messages`. */
export function extractLatestUserPrompt(messages: ReadonlyArray<RequestMessage>): string {
  const collected: Array<string> = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === "assistant" || m.role === "tool") {
      break;
    }
    if (isCompactionCheckpointMessage(m)) {
      if (collected.length === 0) {
        const text = blocksToText(m.content);
        if (text) {
          collected.unshift(text);
        }
      }
      // Never walk backwards past a compaction checkpoint into shadowed pre-compact messages.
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
 * Index the tool results recorded since the last assistant message by `toolCallId`. DSH appends
 * steering, agent messages, and runtime reminders as user-role messages AFTER the results of a step,
 * so the results are not necessarily the last messages. Call ids are unique per relay.
 */
export function extractTrailingToolResults(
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

/** Keep head + tail excerpts when `text` exceeds `maxChars`. */
export function truncateMiddle(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  const markerReserve = 64;
  const usable = Math.max(80, maxChars - markerReserve);
  const headLen = Math.ceil(usable * 0.65);
  const tailLen = Math.max(20, usable - headLen);
  const omitted = Math.max(1, text.length - headLen - tailLen);
  return {
    text: `${text.slice(0, headLen)}\n...[truncated ${omitted} chars of ${text.length} total]...\n${text.slice(text.length - tailLen)}`,
    truncated: true,
  };
}

/**
 * Format the tool results recorded since the last assistant message as plain text, for recovery after
 * process exit or DSH restart. DSH may place user-role messages after them, so those are skipped.
 */
export function formatTrailingToolResults(
  messages: ReadonlyArray<RequestMessage>,
  maxCharsPerTool = DEFAULT_MAX_TRAILING_TOOL_CHARS,
): { text: string; truncatedCount: number } {
  const collected: Array<string> = [];
  let truncatedCount = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === "assistant") {
      break;
    }
    if (m.role !== "tool") {
      continue;
    }
    const raw = blocksToText(m.content) || "(empty tool output)";
    const { text, truncated } = truncateMiddle(raw, maxCharsPerTool);
    if (truncated) {
      truncatedCount++;
    }
    const status = m.isError ? " (error)" : "";
    collected.unshift(`[Tool result ${String(m.toolCallId)}${status}]\n${text}`);
  }
  return { text: collected.join("\n\n"), truncatedCount };
}

interface FormattedHistoryEntry {
  text: string;
  pinned: boolean;
}

/**
 * Build the prompt for one Claude turn with tiered tool-output trimming and a hard character budget.
 *
 * `historyStart` is the first message the remote transcript does not contain: `0` (or the latest
 * `compact-checkpoint` index) for a fresh or one-shot process, the start of another provider's turns
 * after switching models, `lastOwnReplay.index + 1` after `--fork-session`, or `undefined` when the
 * transcript is already complete.
 */
export function buildTurnPrompt(
  messages: ReadonlyArray<RequestMessage>,
  historyStart: number | undefined,
  opts: BuildTurnPromptOptions = {},
): BuiltTurnPrompt {
  const recoverToolResults = opts.recoverToolResults ?? false;
  const maxReplayChars = Math.max(4_000, opts.maxReplayChars ?? DEFAULT_MAX_REPLAY_CHARS);
  const maxHistoryToolChars = Math.max(200, opts.maxHistoryToolChars ?? DEFAULT_MAX_HISTORY_TOOL_CHARS);
  const maxTrailingToolChars = Math.max(1_000, opts.maxTrailingToolChars ?? DEFAULT_MAX_TRAILING_TOOL_CHARS);
  const recentToolMessages = Math.max(0, opts.recentToolMessages ?? DEFAULT_RECENT_TOOL_MESSAGES);
  const maxSingleMessageChars = Math.max(
    1_000,
    opts.maxSingleMessageChars ?? DEFAULT_MAX_SINGLE_HISTORY_MSG_CHARS,
  );
  const maxCheckpointChars = Math.min(48_000, Math.floor(maxReplayChars * 0.6));

  const includeHistory = historyStart !== undefined;
  const latestUser = extractLatestUserPrompt(messages);
  const trailingToolsRes =
    latestUser && (includeHistory || !recoverToolResults)
      ? { text: "", truncatedCount: 0 }
      : formatTrailingToolResults(messages, maxTrailingToolChars);
  const latest = [trailingToolsRes.text, latestUser].filter(Boolean).join("\n\n");

  const emptyStats: ReplayStats = {
    replayedMessages: 0,
    omittedMessages: 0,
    omittedChars: 0,
    truncatedToolResults: trailingToolsRes.truncatedCount,
    truncatedMessages: 0,
    historyChars: 0,
  };

  if (historyStart === undefined) {
    return { prompt: latest, stats: emptyStats };
  }

  let tailStart = messages.length;
  if (latestUser) {
    let sawNonCheckpointUser = false;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m) continue;
      if (m.role === "assistant" || m.role === "tool") {
        break;
      }
      if (isCompactionCheckpointMessage(m)) {
        if (!sawNonCheckpointUser) {
          tailStart = i;
        }
        break;
      }
      if (m.role === "user") {
        sawNonCheckpointUser = true;
      }
      tailStart = i;
    }
  } else if (trailingToolsRes.text) {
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

  // If the only trailing user message IS a compaction checkpoint (e.g. compaction occurred with no
  // new user prompt after it yet), keep it in `latest` rather than duplicating it.
  const floor = Math.max(0, historyStart);
  if (tailStart <= floor) {
    return { prompt: latest, stats: emptyStats };
  }

  // Identify the N most recent historical tool messages so only they keep excerpts; older large
  // tool results fold into a single placeholder line because subsequent assistant replies already
  // synthesized their conclusions.
  const recentToolIndices = new Set<number>();
  if (recentToolMessages > 0) {
    for (let i = tailStart - 1; i >= floor && recentToolIndices.size < recentToolMessages; i--) {
      if (messages[i]?.role === "tool") {
        recentToolIndices.add(i);
      }
    }
  }

  const entries: Array<FormattedHistoryEntry> = [];
  let truncatedToolResults = trailingToolsRes.truncatedCount;
  let truncatedMessages = 0;

  for (let i = floor; i < tailStart; i++) {
    const m = messages[i];
    if (!m) continue;

    if (m.role === "user") {
      const raw = blocksToText(m.content);
      if (!raw) continue;
      if (isCompactionCheckpointMessage(m)) {
        const { text, truncated } = truncateMiddle(raw, maxCheckpointChars);
        if (truncated) truncatedMessages++;
        entries.push({ text: `[Conversation checkpoint summary]\n${text}`, pinned: true });
      } else {
        const { text, truncated } = truncateMiddle(raw, maxSingleMessageChars);
        if (truncated) truncatedMessages++;
        entries.push({ text: `[Previous user message]\n${text}`, pinned: false });
      }
    } else if (m.role === "assistant") {
      const raw = blocksToText(m.content);
      if (!raw) continue;
      const { text, truncated } = truncateMiddle(raw, maxSingleMessageChars);
      if (truncated) truncatedMessages++;
      entries.push({ text: `[Previous assistant reply]\n${text}`, pinned: false });
    } else if (m.role === "tool") {
      const raw = blocksToText(m.content);
      if (!raw) continue;
      const status = m.isError ? " (error)" : "";
      if (recentToolIndices.has(i)) {
        const { text, truncated } = truncateMiddle(raw, maxHistoryToolChars);
        if (truncated) truncatedToolResults++;
        entries.push({
          text: `[Previous tool result ${String(m.toolCallId)}${status}]\n${text}`,
          pinned: false,
        });
      } else if (raw.length <= SMALL_OLD_TOOL_MAX_CHARS) {
        entries.push({
          text: `[Previous tool result ${String(m.toolCallId)}${status}]\n${raw}`,
          pinned: false,
        });
      } else {
        truncatedToolResults++;
        entries.push({
          text: `[Previous tool result ${String(m.toolCallId)}${status}: omitted ${raw.length} chars of earlier output; re-run tool if needed]`,
          pinned: false,
        });
      }
    }
  }

  if (entries.length === 0) {
    return { prompt: latest, stats: emptyStats };
  }

  // Budget selection: pin the latest compaction checkpoint (if present in entries) so it is never
  // evicted by verbose newer turns, then fill remaining budget from newest to oldest.
  const selected = new Array<boolean>(entries.length).fill(false);
  let usedChars = 0;

  let pinnedIndex = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.pinned) {
      pinnedIndex = i;
      break;
    }
  }
  if (pinnedIndex >= 0) {
    const entry = entries[pinnedIndex]!;
    selected[pinnedIndex] = true;
    usedChars += entry.text.length + 2;
  }

  for (let i = entries.length - 1; i >= 0; i--) {
    if (selected[i]) continue;
    // Never include messages older than a pinned compaction checkpoint.
    if (pinnedIndex >= 0 && i < pinnedIndex) {
      break;
    }
    const cost = entries[i]!.text.length + 2;
    if (usedChars + cost <= maxReplayChars) {
      selected[i] = true;
      usedChars += cost;
    } else {
      // Stop walking backward to keep chronological continuity of the kept suffix.
      break;
    }
  }

  // Guarantee at least the newest message is kept if nothing fit (except a checkpoint).
  if (!selected[entries.length - 1] && pinnedIndex !== entries.length - 1) {
    const remaining = Math.max(512, maxReplayChars - usedChars);
    const { text } = truncateMiddle(entries[entries.length - 1]!.text, remaining);
    entries[entries.length - 1] = { text, pinned: false };
    selected[entries.length - 1] = true;
    truncatedMessages++;
  }

  const keptLines: Array<string> = [];
  let omittedMessages = 0;
  let omittedChars = 0;
  let replayedMessages = 0;

  for (let i = 0; i < entries.length; i++) {
    if (selected[i]) {
      keptLines.push(entries[i]!.text);
      replayedMessages++;
    } else {
      omittedMessages++;
      omittedChars += entries[i]!.text.length;
    }
  }

  if (omittedMessages > 0) {
    keptLines.unshift(
      `[Earlier conversation history truncated: ${omittedMessages} older message(s) (~${omittedChars} chars) omitted to stay within replay budget]`,
    );
  }

  const historyBody = keptLines.join("\n\n");
  const prompt = [
    "<conversation_history>",
    historyBody,
    "</conversation_history>",
    latest,
  ]
    .filter(Boolean)
    .join("\n\n");

  return {
    prompt,
    stats: {
      replayedMessages,
      omittedMessages,
      omittedChars,
      truncatedToolResults,
      truncatedMessages,
      historyChars: historyBody.length,
    },
  };
}
