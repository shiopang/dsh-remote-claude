import type { RoutePreference } from "./config.js";
import type { DshRemoteOwner } from "./dsh-remote.js";

/**
 * Unified 4-route taxonomy:
 * - `A`: Local workspace + remote Claude via SSH `-R` loopback MCP bridge (local DSH tools)
 * - `B`: Same-host `dsh-remote` workspace + remote Claude via cwd mapping (remote native tools, no tunnel)
 * - `C`: Cross-host `dsh-remote` workspace (Host X) + remote Claude (Host Y) via SSH `-R` bridge (`rw_*` tools)
 * - `D`: Local workspace with bridge disabled (conservative fallback on remote `$HOME`)
 */
export type BridgeRoute = "A" | "B" | "C" | "D";

export type WorkspaceLocation =
  | { kind: "local" }
  | { kind: "dshRemote"; owner: DshRemoteOwner; mappedRemotePath: string }
  | { kind: "unknownRemote"; cwd: string };

export type RouteErrorCode =
  | "UNKNOWN_REMOTE_WORKSPACE"
  | "CROSS_HOST_BRIDGE_DISABLED"
  | "ROUTE_C_TOOLS_UNAVAILABLE";

export class RouteError extends Error {
  readonly code: RouteErrorCode;

  constructor(code: RouteErrorCode, message: string) {
    super(message);
    this.name = "RouteError";
    this.code = code;
  }
}

export interface ResolveRouteInput {
  workspace: WorkspaceLocation;
  boxName: string;
  boxHost: string;
  bridgeEnabled: boolean;
  routePreference: RoutePreference;
  dshRemoteCwdMapping: boolean;
  isSameHost: boolean;
}

export interface RouteDecision {
  route: BridgeRoute;
  useBridge: boolean;
  /** Remote working directory to `cd` into (only meaningful on Route B). */
  remoteCwd?: string;
  /** `dsh-remote` workspace owner when workspace is a dsh-remote mirror. */
  owner?: DshRemoteOwner;
  /** Short human-readable summary for logs. */
  summary: string;
}

/**
 * Pure, fail-closed router deciding where Claude's tools execute for one turn.
 *
 * Invariants:
 * - Unknown mirror under `remote-workspaces` ALWAYS throws `UNKNOWN_REMOTE_WORKSPACE`.
 * - Cross-host (`dshRemote(X)` + Claude on `Y != X`) with bridge disabled ALWAYS throws `CROSS_HOST_BRIDGE_DISABLED`.
 * - Local workspace with bridge disabled conservatively falls back to Route `D` (remote `$HOME`).
 */
export function resolveBridgeRoute(input: ResolveRouteInput): RouteDecision {
  const { workspace, boxName, boxHost, bridgeEnabled, routePreference, dshRemoteCwdMapping, isSameHost } =
    input;

  if (workspace.kind === "unknownRemote") {
    throw new RouteError(
      "UNKNOWN_REMOTE_WORKSPACE",
      `Workspace "${workspace.cwd}" is inside dsh-remote's mirror root, but its remote owner metadata (.dsh-remote-meta.json) could not be resolved. Refusing to guess target host (fail-closed).`,
    );
  }

  if (workspace.kind === "dshRemote") {
    const { owner, mappedRemotePath } = workspace;
    const ownerLabel = `${owner.username ? `${owner.username}@` : ""}${owner.host}:${mappedRemotePath}`;

    if (isSameHost && dshRemoteCwdMapping && routePreference !== "bridge") {
      return {
        route: "B",
        useBridge: false,
        remoteCwd: mappedRemotePath,
        owner,
        summary: `route: B (same-host direct) · ${boxHost} -> ${mappedRemotePath}`,
      };
    }

    if (!bridgeEnabled || routePreference === "direct") {
      throw new RouteError(
        "CROSS_HOST_BRIDGE_DISABLED",
        `Workspace belongs to ${ownerLabel}, while Claude box "${boxName}" runs on ${boxHost}, and the MCP bridge tunnel is disabled (bridge=${String(bridgeEnabled)}, route=${routePreference}). Enable bridge on this box or switch to a Claude box on ${owner.host}.`,
      );
    }

    return {
      route: "C",
      useBridge: true,
      owner,
      summary: `route: C (cross-host bridge) · claude@${boxHost} -> workspace@${ownerLabel}`,
    };
  }

  // Local workspace
  if (bridgeEnabled && routePreference !== "direct") {
    return {
      route: "A",
      useBridge: true,
      summary: `route: A (local bridge) · claude@${boxHost} -> local DSH bridge`,
    };
  }

  return {
    route: "D",
    useBridge: false,
    summary: `route: D (remote fallback) · ${boxHost} (bridge disabled; remote native tools only)`,
  };
}
