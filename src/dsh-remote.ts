import { execFile } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isSshHost } from "./config.js";
import type { DshRemoteProject, PluginContext } from "./dsh.js";

export const MIRROR_META_FILE = ".dsh-remote-meta.json";

export interface DshRemoteOwner {
  host: string;
  port: number;
  username: string;
  alias: string;
  remotePath: string;
  localDir: string;
  machineId?: string | null;
}

export interface ResolvedSshTarget {
  raw: string;
  host: string;
  port: number;
  username?: string;
}

export interface MirrorLookupOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
}

export type SshConfigRunner = (target: string) => Promise<string | undefined>;

/** Root directory where dsh-remote stores workspace mirrors (respects $DSH_HOME). */
export function dshRemoteMirrorRoot(opts: MirrorLookupOptions = {}): string {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const base = env.DSH_HOME && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : path.join(home, ".dsh");
  return path.join(base, "remote-workspaces");
}

/** Resolve physical path when possible, normalize separators to `/`, strip trailing slash, lowercase Windows drive. */
export function normalizeLocalPath(
  input: string,
  platform: NodeJS.Platform = process.platform,
): string {
  let resolved = path.resolve(input);
  try {
    resolved = realpathSync.native(resolved);
  } catch {
    // Non-existent path (e.g. unit tests or uncreated subpath): keep lexical resolution.
  }

  let out = resolved.replace(/\\/g, "/");
  if (platform === "win32") {
    out = out.replace(/^([A-Z]):/, (_, d: string) => `${d.toLowerCase()}:`);
  }

  // Keep root `/` or `c:/` intact, strip trailing slashes from everything else.
  if (out.length > 1 && !/^[a-z]:\/$/i.test(out)) {
    out = out.replace(/\/+$/, "");
  }

  return out;
}

/** True when `child` equals `parent` or is strictly inside `parent` on a segment boundary. */
export function isPathWithin(
  child: string,
  parent: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const c = normalizeLocalPath(child, platform);
  const p = normalizeLocalPath(parent, platform);
  const cmpC = platform === "win32" ? c.toLowerCase() : c;
  const cmpP = platform === "win32" ? p.toLowerCase() : p;

  if (cmpC === cmpP) {
    return true;
  }

  const prefix = cmpP.endsWith("/") ? cmpP : `${cmpP}/`;
  return cmpC.startsWith(prefix);
}

/** True when `cwd` sits strictly inside `$DSH_HOME/remote-workspaces`. */
export function isUnderDshRemoteMirrorRoot(cwd: string, opts: MirrorLookupOptions = {}): boolean {
  const platform = opts.platform ?? process.platform;
  const root = normalizeLocalPath(dshRemoteMirrorRoot(opts), platform);
  const norm = normalizeLocalPath(cwd, platform);
  const cmpRoot = platform === "win32" ? root.toLowerCase() : root;
  const cmpNorm = platform === "win32" ? norm.toLowerCase() : norm;

  if (cmpNorm === cmpRoot) {
    return false;
  }

  const prefix = cmpRoot.endsWith("/") ? cmpRoot : `${cmpRoot}/`;
  return cmpNorm.startsWith(prefix);
}

function parseMetaRecord(raw: unknown, localDir: string): DshRemoteOwner | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }

  const rec = raw as Record<string, unknown>;
  const host = typeof rec.host === "string" ? rec.host.trim() : "";
  const remotePath = typeof rec.remotePath === "string" ? rec.remotePath.trim() : "";
  const username = typeof rec.username === "string" ? rec.username.trim() : "";
  const alias = typeof rec.alias === "string" ? rec.alias.trim() : "";
  const portNum =
    typeof rec.port === "number"
      ? rec.port
      : typeof rec.port === "string" && /^\d+$/.test(rec.port)
        ? Number(rec.port)
        : 22;

  if (!host || !remotePath || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return undefined;
  }

  return {
    host,
    port: portNum,
    username,
    alias,
    remotePath: normalizeRemotePosixPath(remotePath),
    localDir,
    machineId:
      typeof rec.machineId === "string" || rec.machineId === null ? rec.machineId : undefined,
  };
}

/** Normalize POSIX remote paths (collapse duplicate slashes, keep leading `/`, drop trailing `/`). */
export function normalizeRemotePosixPath(remotePath: string): string {
  const cleaned = remotePath.trim().replace(/\\/g, "/").replace(/\/+/g, "/");
  if (cleaned === "/" || cleaned === "") {
    return cleaned || "/";
  }
  return cleaned.replace(/\/+$/, "");
}

/** Read `.dsh-remote-meta.json` directly inside `dir` (no symlink traversal). */
export function readMirrorMetaSync(dir: string): DshRemoteOwner | undefined {
  try {
    const file = path.join(dir, MIRROR_META_FILE);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) {
      return undefined;
    }
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return parseMetaRecord(parsed, dir);
  } catch {
    return undefined;
  }
}

/**
 * Synchronously locate the owning `dsh-remote` mirror for `cwd` by walking upward for
 * `.dsh-remote-meta.json` strictly inside the `dsh-remote` mirror root.
 *
 * Security invariant: never walks outside `$DSH_HOME/remote-workspaces`, so a forged
 * `.dsh-remote-meta.json` placed inside a cloned local repository cannot hijack routing
 * into Route B or Route C.
 */
export function ownerOfSync(
  cwd: string,
  opts: MirrorLookupOptions = {},
): DshRemoteOwner | undefined {
  const platform = opts.platform ?? process.platform;
  if (!isUnderDshRemoteMirrorRoot(cwd, opts)) {
    return undefined;
  }
  const mirrorRoot = dshRemoteMirrorRoot(opts);

  let current = path.resolve(cwd);
  try {
    current = realpathSync.native(current);
  } catch {
    // Keep lexical path if directory does not exist yet.
  }

  for (let depth = 0; depth < 64; depth++) {
    const found = readMirrorMetaSync(current);
    if (found) {
      return found;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }

    if (!isUnderDshRemoteMirrorRoot(parent, opts)) {
      break;
    }

    if (
      normalizeLocalPath(parent, platform).toLowerCase() ===
      normalizeLocalPath(mirrorRoot, platform).toLowerCase()
    ) {
      break;
    }

    current = parent;
  }

  return undefined;
}

function projectToOwner(project: DshRemoteProject): DshRemoteOwner | undefined {
  if (!project.dir) {
    return undefined;
  }
  return parseMetaRecord(project, project.dir);
}

/**
 * Resolve `dsh-remote` mirror owner for `cwd`: prefers live `ctx.get("dshRemote").listRemoteProjects()`
 * with longest segment-boundary prefix match, falling back to synchronous `.dsh-remote-meta.json` walk.
 */
export async function ownerOf(
  ctx: PluginContext | undefined,
  cwd: string,
  opts: MirrorLookupOptions = {},
): Promise<DshRemoteOwner | undefined> {
  const platform = opts.platform ?? process.platform;
  const service = ctx?.get?.("dshRemote");

  if (service && (service.apiVersion === undefined || service.apiVersion === 1)) {
    try {
      const projects = await service.listRemoteProjects();
      let best: { owner: DshRemoteOwner; len: number } | undefined;

      for (const proj of projects) {
        const owner = projectToOwner(proj);
        if (!owner) {
          continue;
        }
        if (isPathWithin(cwd, owner.localDir, platform)) {
          const len = normalizeLocalPath(owner.localDir, platform).length;
          if (!best || len > best.len) {
            best = { owner, len };
          }
        }
      }

      if (best) {
        return best.owner;
      }
    } catch {
      // Fall through to filesystem metadata lookup.
    }
  }

  return ownerOfSync(cwd, opts);
}

/** Map a local mirror path (root or nested subdirectory) to its corresponding remote POSIX path. */
export function mapRemoteCwd(
  owner: DshRemoteOwner,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const base = normalizeLocalPath(owner.localDir, platform);
  const target = normalizeLocalPath(cwd, platform);
  const cmpBase = platform === "win32" ? base.toLowerCase() : base;
  const cmpTarget = platform === "win32" ? target.toLowerCase() : target;

  if (cmpTarget === cmpBase) {
    return owner.remotePath;
  }

  const prefix = cmpBase.endsWith("/") ? cmpBase : `${cmpBase}/`;
  if (!cmpTarget.startsWith(prefix)) {
    return owner.remotePath;
  }

  const rel = target.slice(prefix.length).replace(/^\/+/, "");
  if (!rel) {
    return owner.remotePath;
  }

  return owner.remotePath === "/" ? `/${rel}` : `${owner.remotePath}/${rel}`;
}

/** Parse `[user@]host[:port]` or `[user@][ipv6]:port` without spawning external processes. */
export function parseSshTarget(raw: string): ResolvedSshTarget {
  const trimmed = raw.trim();
  let username: string | undefined;
  let rest = trimmed;

  const at = rest.lastIndexOf("@");
  if (at > 0) {
    username = rest.slice(0, at);
    rest = rest.slice(at + 1);
  }

  let host = rest;
  let port = 22;

  const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(rest);
  if (bracket) {
    host = bracket[1] ?? rest;
    if (bracket[2]) {
      port = Number(bracket[2]);
    }
  } else {
    const colon = rest.lastIndexOf(":");
    if (colon > 0 && rest.indexOf(":") === colon && /^\d+$/.test(rest.slice(colon + 1))) {
      host = rest.slice(0, colon);
      port = Number(rest.slice(colon + 1));
    }
  }

  return { raw: trimmed, host, port, username };
}

/** Parse `ssh -G` stdout into a resolved host/user/port tuple. */
export function parseSshGOutput(rawTarget: string, output: string): ResolvedSshTarget | undefined {
  let host: string | undefined;
  let username: string | undefined;
  let port = 22;

  for (const line of output.split(/\r?\n/)) {
    const idx = line.indexOf(" ");
    if (idx <= 0) {
      continue;
    }
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (!val) {
      continue;
    }

    if (key === "hostname") {
      host = val;
    } else if (key === "user") {
      username = val;
    } else if (key === "port" && /^\d+$/.test(val)) {
      port = Number(val);
    }
  }

  if (!host) {
    return undefined;
  }

  return { raw: rawTarget, host, port, username };
}

const defaultSshGRunner: SshConfigRunner = (target) =>
  new Promise((resolve) => {
    if (!isSshHost(target)) {
      resolve(undefined);
      return;
    }

    execFile(
      "ssh",
      ["-G", "--", target],
      { timeout: 4_000, windowsHide: true },
      (err, stdout) => {
        resolve(err ? undefined : stdout);
      },
    );
  });

const SSH_G_CACHE_TTL_MS = 60_000;
const sshGCache = new Map<string, { value: ResolvedSshTarget; expiresAt: number }>();

/** Clear the in-memory `ssh -G` cache (primarily for tests). */
export function clearSshHostCache(): void {
  sshGCache.clear();
}

/** Resolve an SSH destination via TTL-cached `ssh -G` (falling back to syntactic parsing). */
export async function resolveSshHost(
  target: string,
  runner: SshConfigRunner = defaultSshGRunner,
  now: () => number = Date.now,
): Promise<ResolvedSshTarget> {
  const key = target.trim();
  const cached = sshGCache.get(key);
  if (cached && runner === defaultSshGRunner && cached.expiresAt > now()) {
    return cached.value;
  }

  const parsed = parseSshTarget(key);
  const out = await runner(key).catch(() => undefined);
  const resolved = out ? parseSshGOutput(key, out) ?? parsed : parsed;

  if (runner === defaultSshGRunner) {
    sshGCache.set(key, { value: resolved, expiresAt: now() + SSH_G_CACHE_TTL_MS });
  }

  return resolved;
}

/**
 * Determine whether a `dsh-remote` workspace owner and an SSH box target refer to the same machine.
 * Fails closed (`false`) when uncertain, preventing blind `cd` on the wrong machine.
 */
export function sameHost(
  owner: DshRemoteOwner,
  sshHost: string,
  resolvedBox?: ResolvedSshTarget,
  resolvedOwner?: ResolvedSshTarget,
): boolean {
  const parsedBox = parseSshTarget(sshHost);
  const ownerPort = owner.port || 22;

  // 1. Direct alias match (e.g. owner.alias === "dev-box" and sshHost is "dev-box" or "user@dev-box")
  if (owner.alias) {
    const aliasLower = owner.alias.toLowerCase();
    if (parsedBox.host.toLowerCase() === aliasLower && parsedBox.port === ownerPort) {
      if (!parsedBox.username || !owner.username || parsedBox.username === owner.username) {
        return true;
      }
    }
  }

  // 2. Compare resolved endpoints (using ssh -G results when available)
  const boxEndpoint = resolvedBox ?? parsedBox;
  const ownerHost = (resolvedOwner?.host ?? owner.host).toLowerCase();
  const ownerEffPort = resolvedOwner?.port ?? ownerPort;
  const ownerUser = owner.username || resolvedOwner?.username;

  if (boxEndpoint.host.toLowerCase() !== ownerHost) {
    return false;
  }

  if ((boxEndpoint.port || 22) !== ownerEffPort) {
    return false;
  }

  // If the SSH box target explicitly specifies a user (or ssh -G resolved one) AND the owner has one,
  // both must match so different accounts on the same machine aren't conflated.
  const boxUser = parsedBox.username ?? boxEndpoint.username;
  if (boxUser && ownerUser && boxUser !== ownerUser) {
    return false;
  }

  return true;
}
