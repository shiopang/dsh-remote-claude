import { isSshHost } from "./config.js";

export const KEY_ENV = "DSH_RC_MCP_KEY";
export const KEY_HEADER = "x-dsh-remote-claude-key";
export const MCP_PATH = "/dsh-remote-claude/mcp";
/**
 * How long the remote CLI waits for one bridged tool call. The wait includes the user's approval, so
 * it must comfortably outlast an unattended prompt (and stay below the 2^31-1 ms timer limit).
 */
export const MCP_TOOL_TIMEOUT_MS = 24 * 60 * 60_000;

export interface TunnelForward {
  localPort: number;
  remotePort: number;
}

export interface StdinCredentials {
  oauthToken?: string;
  mcpKey?: string;
}

export interface SshInvocationInput {
  host: string;
  command: string;
  args: ReadonlyArray<string>;
  /** Remote POSIX working directory to `cd` into; omit on bridged routes (A / C) to stay in `$HOME`. */
  remoteCwd?: string;
  forward?: TunnelForward;
  credentials?: StdinCredentials;
  mcpToolTimeoutMs?: number;
}

export interface SshInvocation {
  command: "ssh";
  args: Array<string>;
  stdinFirst: string;
}

/** POSIX single-quote shell escaping. */
export function shq(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Two-line POSIX stdin credential reader.
 *
 * Why two lines instead of `IFS='\t' read -r _tok _key`:
 * In POSIX sh (`dash`/`ash`/`bash`), `\t` is IFS-whitespace, so leading `\t` is stripped when
 * `_tok` is empty—which would assign `_key` to `CLAUDE_CODE_OAUTH_TOKEN` and leave `DSH_RC_MCP_KEY`
 * empty! Using two explicit `IFS= read -r` calls and `if [ -n ... ]; then ...; fi` avoids both
 * IFS-whitespace collapsing and `&& exec "$@"` short-circuit failures when either value is empty.
 */
export const FAR_CREDENTIALS_READ =
  'IFS= read -r _tok && IFS= read -r _key || exit 1; ' +
  'if [ -n "$_tok" ]; then export CLAUDE_CODE_OAUTH_TOKEN="$_tok"; fi; ' +
  'if [ -n "$_key" ]; then export DSH_RC_MCP_KEY="$_key"; fi; ' +
  'exec "$@"';

/** Validate and encode stdin credentials for `FAR_CREDENTIALS_READ`. */
export function buildStdinCredentials(creds: StdinCredentials = {}): {
  stdinFirst: string;
  needsReader: boolean;
} {
  const tok = creds.oauthToken ?? "";
  const key = creds.mcpKey ?? "";

  if (!tok && !key) {
    return { stdinFirst: "", needsReader: false };
  }

  if (/[\r\n\0]/.test(tok)) {
    throw new Error("OAuth token contains an illegal line break or NUL byte");
  }

  if (/[\r\n\0]/.test(key)) {
    throw new Error("MCP bridge key contains an illegal line break or NUL byte");
  }

  return {
    stdinFirst: `${tok}\n${key}\n`,
    needsReader: true,
  };
}

/**
 * Build OpenSSH arguments for executing `remoteScript` on `host`.
 *
 * Critical OpenSSH invariant: `-o` is first-match-wins. Tunnel options (`ControlMaster=no`,
 * `ControlPath=none`, `ControlPersist=no`, `ExitOnForwardFailure=yes`, `-R`) MUST appear first
 * (and strictly before `--`) so they override any user `~/.ssh/config` multiplexing settings and
 * close the remote listener the instant the child `ssh` exits.
 */
export function buildSshArgs(
  host: string,
  remoteScript: string,
  forward?: TunnelForward,
): Array<string> {
  if (!isSshHost(host)) {
    throw new Error(`Invalid SSH host: ${JSON.stringify(host.slice(0, 80))}`);
  }

  const opts: Array<string> = [
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "ControlPersist=no",
  ];

  if (forward) {
    if (
      !Number.isInteger(forward.localPort) ||
      forward.localPort < 1 ||
      forward.localPort > 65535 ||
      !Number.isInteger(forward.remotePort) ||
      forward.remotePort < 1 ||
      forward.remotePort > 65535
    ) {
      throw new Error(
        `Invalid tunnel ports: local=${forward.localPort}, remote=${forward.remotePort}`,
      );
    }

    opts.push(
      "-o",
      "ExitOnForwardFailure=yes",
      "-R",
      `127.0.0.1:${forward.remotePort}:127.0.0.1:${forward.localPort}`,
    );
  }

  opts.push(
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "LogLevel=ERROR",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=4",
    "--",
    host,
    remoteScript,
  );

  return opts;
}

/** Build the complete `ssh` invocation including safe `cd`, env, `-R` tunnel, and stdin credentials. */
export function buildSshInvocation(input: SshInvocationInput): SshInvocation {
  const { stdinFirst, needsReader } = buildStdinCredentials(input.credentials);
  const cli = [input.command, ...input.args].map(shq).join(" ");
  const remoteCmd = needsReader ? `sh -c ${shq(FAR_CREDENTIALS_READ)} sh ${cli}` : cli;

  const envPairs: Array<[string, string]> = [
    ["MCP_TOOL_TIMEOUT", String(input.mcpToolTimeoutMs ?? MCP_TOOL_TIMEOUT_MS)],
  ];
  const envStr = envPairs.map(([k, v]) => `${k}=${shq(v)}`).join(" ");

  // Fail closed when an explicit remoteCwd (Route B) is requested: never silently fall back
  // to `$HOME` if the mapped remote project directory is missing or inaccessible.
  const cdPart = input.remoteCwd ? `cd ${shq(input.remoteCwd)}` : 'cd "$HOME"';

  const remoteScript = `${cdPart} && exec env ${envStr} ${remoteCmd}`;

  return {
    command: "ssh",
    args: buildSshArgs(input.host, remoteScript, input.forward),
    stdinFirst,
  };
}

/** Build the remote loopback MCP URL Claude Code connects to via the `-R` tunnel. */
export function tunnelBridgeUrl(remotePort: number, sessionId: string): string {
  return `http://127.0.0.1:${remotePort}${MCP_PATH}/${encodeURIComponent(sessionId)}`;
}

/** Recognize OpenSSH stderr messages indicating `-R` remote port binding failed. */
export function isForwardFailureStderr(stderr: string): boolean {
  return /remote port forwarding failed|mux_client_forward|cannot listen to port|port forwarding failed/i.test(
    stderr,
  );
}

const DEFAULT_MIN_PORT = 45_000;
const DEFAULT_MAX_PORT = 59_999;
const DEFAULT_COOLDOWN_MS = 30_000;

export interface TunnelPoolOptions {
  minPort?: number;
  maxPort?: number;
  cooldownMs?: number;
  random?: () => number;
  now?: () => number;
}

/**
 * Per-host ephemeral remote port allocator with conflict cooldown and idempotent release.
 * Ephemeral ports are allocated ONLY at spawn time (never in `prepare()` / `specKey`) to avoid
 * per-turn respawn thrashing and port leaks.
 */
export class TunnelPool {
  private readonly minPort: number;
  private readonly maxPort: number;
  private readonly cooldownMs: number;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly inUse = new Map<string, Set<number>>();
  private readonly cooldowns = new Map<string, Map<number, number>>();

  constructor(opts: TunnelPoolOptions = {}) {
    this.minPort = opts.minPort ?? DEFAULT_MIN_PORT;
    this.maxPort = opts.maxPort ?? DEFAULT_MAX_PORT;
    this.cooldownMs = opts.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.random = opts.random ?? Math.random;
    this.now = opts.now ?? Date.now;
  }

  private pruneCooldowns(host: string): Map<number, number> {
    let map = this.cooldowns.get(host);
    if (!map) {
      map = new Map<number, number>();
      this.cooldowns.set(host, map);
      return map;
    }

    const t = this.now();
    for (const [port, until] of map) {
      if (until <= t) {
        map.delete(port);
      }
    }
    return map;
  }

  /** Allocate a free remote port for `host` in `[minPort, maxPort]`. */
  allocate(host: string): number {
    let active = this.inUse.get(host);
    if (!active) {
      active = new Set<number>();
      this.inUse.set(host, active);
    }

    const cooled = this.pruneCooldowns(host);
    const span = this.maxPort - this.minPort + 1;

    // Try random probes first to reduce collisions across hosts/processes.
    for (let i = 0; i < Math.min(32, span); i++) {
      const candidate = this.minPort + Math.floor(this.random() * span);
      if (!active.has(candidate) && !cooled.has(candidate)) {
        active.add(candidate);
        return candidate;
      }
    }

    // Deterministic scan fallback.
    for (let port = this.minPort; port <= this.maxPort; port++) {
      if (!active.has(port) && !cooled.has(port)) {
        active.add(port);
        return port;
      }
    }

    throw new Error(
      `No available remote tunnel ports on ${host} in range ${this.minPort}..${this.maxPort}`,
    );
  }

  /** Idempotently release a port back to the pool. */
  release(host: string, port: number): void {
    const active = this.inUse.get(host);
    if (!active) {
      return;
    }
    active.delete(port);
    if (active.size === 0) {
      this.inUse.delete(host);
    }
  }

  /** Mark `port` as occupied by an external process on `host` and cool it down temporarily. */
  markConflict(host: string, port: number): void {
    this.release(host, port);
    const map = this.pruneCooldowns(host);
    map.set(port, this.now() + this.cooldownMs);
  }

  /** Number of currently allocated ports for `host` (for diagnostics & tests). */
  activeCount(host: string): number {
    return this.inUse.get(host)?.size ?? 0;
  }
}
