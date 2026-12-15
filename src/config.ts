import z from "@deepseek-ai/schemastery";

export type RoutePreference = "auto" | "bridge" | "direct";

export type PermissionModeSetting =
  | "dsh"
  | "acceptEdits"
  | "bypassPermissions"
  | "plan"
  | "dontAsk"
  | "auto";

export interface RemoteBoxConfig {
  name: string;
  host: string;
  bridge: boolean;
  command: string;
  oauthToken: string;
  models: Array<string>;
}

export interface PluginConfig {
  route: RoutePreference;
  dshRemoteCwdMapping: boolean;
  simplifyModels: boolean;
  command: string;
  permissionMode: PermissionModeSetting;
  idleTimeoutMs: number;
  processIdleMs: number;
  maxProcesses: number;
  debug: boolean;
  boxes: Array<RemoteBoxConfig>;
}

/** Numeric limits shared by the Config schema and the Settings API, so one never rejects the other's values. */
export const MIN_IDLE_TIMEOUT_MS = 5_000;
export const MIN_PROCESS_IDLE_MS = 10_000;
/** Largest delay Node timers accept. */
export const MAX_TIMER_MS = 2_147_483_647;

const RemoteBoxSchema = z.object({
  name: z
    .string()
    .required()
    .description("Display name in the DSH model picker (e.g. dev-server)"),
  host: z
    .string()
    .required()
    .description("SSH destination (user@<host> or ~/.ssh/config alias)"),
  bridge: z
    .boolean()
    .default(true)
    .description(
      "Expose local DSH MCP tools to Claude Code on this host over an SSH -R tunnel with per-spawn session-bound ephemeral tokens. Disable for untrusted hosts.",
    ),
  command: z
    .string()
    .default("")
    .description("Optional override for the remote claude CLI command or absolute path"),
  oauthToken: z
    .string()
    .default("")
    .description(
      "Optional CLAUDE_CODE_OAUTH_TOKEN passed over stdin (never argv). Leave empty to use the remote host's own ~/.claude login.",
    ),
  models: z
    .array(z.string())
    .default([])
    .description("Optional custom model IDs to list in the picker (empty = built-in Claude catalog)"),
});

export const Config: z<PluginConfig> = z.object({
  route: z
    .union(["auto", "bridge", "direct"])
    .default("auto")
    .description(
      "Routing preference: 'auto' picks Route A (local bridge), B (same-host dsh-remote direct), C (cross-host dsh-remote bridge), or D (remote fallback); 'bridge' prefers MCP tunnel; 'direct' disables bridge.",
    ),
  dshRemoteCwdMapping: z
    .boolean()
    .default(true)
    .description("Map same-host dsh-remote mirror workspaces to their real remote path (Route B)"),
  simplifyModels: z
    .boolean()
    .default(true)
    .description(
      "Keep only the latest version of each Claude model family (e.g. Opus 5.5, Sonnet 5.5, Fable 5.2, Haiku 5.5) in the conversation model picker. Historical sessions pinned to older models still resolve normally.",
    ),
  command: z
    .string()
    .default("claude")
    .description("Default remote Claude Code binary name or absolute path"),
  permissionMode: z
    .union(["dsh", "acceptEdits", "bypassPermissions", "plan", "dontAsk", "auto"])
    .default("dsh")
    .description(
      "Claude Code --permission-mode. 'dsh' tracks the session access mode (read-only -> plan, workspace-write -> acceptEdits, danger-full-access -> bypassPermissions).",
    ),
  idleTimeoutMs: z
    .number()
    .step(1)
    .min(MIN_IDLE_TIMEOUT_MS)
    .default(1_800_000)
    .description("Kill an unresponsive turn after this many milliseconds without stream output"),
  processIdleMs: z
    .number()
    .step(1)
    .min(MIN_PROCESS_IDLE_MS)
    .default(1_800_000)
    .description("Evict an idle remote Claude Code process after this many milliseconds"),
  maxProcesses: z
    .number()
    .step(1)
    .min(1)
    .default(2)
    .description("Max concurrent live Claude Code processes per box (recommended 1-2)"),
  debug: z
    .boolean()
    .default(false)
    .description("Emit sanitized diagnostic logs (never logs tokens or keys)"),
  boxes: z
    .array(RemoteBoxSchema)
    .default([])
    .description("Remote SSH hosts running Claude Code CLI"),
});

/** Provider ID prefix distinct from dsh-oh-my-claude ('claude-code-*'). */
export const PROVIDER_PREFIX = "remote-claude";

/** Convert a user-chosen box name into a deterministic provider ID (`remote-claude-<slug>`). */
export function boxProviderId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  return slug ? `${PROVIDER_PREFIX}-${slug}` : "";
}

/** Reject SSH host strings that could be parsed as ssh options or carry control/whitespace chars. */
export function isSshHost(host: string): boolean {
  return (
    host.length > 0 &&
    host.length <= 253 &&
    !host.startsWith("-") &&
    !/[\s\0\r\n]/.test(host)
  );
}
