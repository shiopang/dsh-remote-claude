import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { ToolSchema } from "@deepseek-ai/dsh-llm";
import { asSessionId, getOptionalService } from "./dsh.js";
import type { DshAgent, DshToolsRegistry, JsonValue, PluginContext } from "./dsh.js";
import { RouteError } from "./route.js";
import type { BridgeRoute } from "./route.js";
import { KEY_HEADER, MCP_PATH } from "./tunnel.js";

const MCP_PROTOCOL_VERSION = "2025-06-18";
const ALWAYS_LOAD_META = "anthropic/alwaysLoad";
/**
 * Without this annotation Claude Code saves large results to a file on the REMOTE host and returns a
 * 2 KB preview. Bridged routes disable the remote file tools, so the model could never read it.
 */
const MAX_RESULT_SIZE_META = "anthropic/maxResultSizeChars";
const MAX_RESULT_SIZE_CHARS = 500_000;
/** Large enough for whole-file writes; callers already hold a per-process token. */
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const PLAN_REFUSAL =
  "This tool is blocked in plan / read-only mode. Only read-only inspection tools may run until the user switches out of plan mode.";

/**
 * The only non-`rw_*` tools exposed in Route C (cross-host `dsh-remote` Plugin SSH mode). None of them
 * touches local files, runs local commands, or starts local agents. This is an allowlist on purpose:
 * a tool added by DSH or another plugin must stay hidden until it is reviewed here.
 */
export const ROUTE_C_LOCAL_ALLOWED: ReadonlySet<string> = new Set([
  "ask_user_question",
  "todo_read",
  "todo_write",
  "web_search",
  "web_fetch",
  "get_goal",
  "create_goal",
  "update_goal",
]);

/** Local tools hidden in Route A (only `run_code`, which is DSH's code-mode executor transport). */
export const ROUTE_A_HIDDEN: ReadonlySet<string> = new Set(["run_code"]);

/**
 * Explicit allowlist of strictly read-only `dsh-remote` `rw_*` tools (verified against
 * dsh-remote@1.6.8's 28 registered `rw_*` tools). All other 20 `rw_*` tools mutate state
 * or perform side effects and therefore receive `readOnlyHint: false` and are blocked in plan mode.
 */
export const REMOTE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "rw_info",
  "rw_machines",
  "rw_list_dir",
  "rw_stat",
  "rw_read_file",
  "rw_search",
  "rw_memory_search",
  "rw_memory_list",
]);

/** Local tools that mutate workspace files or execute shell commands. */
export const LOCAL_MUTATING_TOOLS: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "multi_edit",
  "str_replace_editor",
  "apply_patch",
  "bash",
  "pwsh",
  "run_code",
]);

/** Local read-only file/search/inspection tools explicitly allowed in Plan / read-only mode. */
export const LOCAL_PLAN_SAFE_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "glob",
  "grep",
  "ls",
  "web_search",
  "web_fetch",
  "todo_read",
  "job_output",
  "job_list",
  "working_directory",
]);

/**
 * Tools that change only conversation or planning state. They stay usable in plan mode (asking,
 * tracking work, and leaving plan mode are part of planning) but are not read-only for concurrency.
 */
export const PLAN_INTERACTION_TOOLS: ReadonlySet<string> = new Set([
  "ask_user_question",
  "exit_plan_mode",
  "todo_write",
  "skill",
  "read_image",
  "list_agents",
  "get_goal",
  "update_goal",
  "schedule_list",
  "schedule_view",
]);

/** True when a bridged tool is strictly read-only and safe to run concurrently (`readOnlyHint: true`). */
export function isToolReadOnly(toolName: string): boolean {
  if (toolName.startsWith("rw_")) {
    return REMOTE_READ_ONLY_TOOLS.has(toolName);
  }
  return LOCAL_PLAN_SAFE_TOOLS.has(toolName);
}

/** True when a bridged tool should be refused in `plan` / `read-only` permission mode. */
export function planRefusesTool(toolName: string, mode: string | undefined): boolean {
  if (mode !== "plan" && mode !== "read-only") {
    return false;
  }

  if (toolName.startsWith("rw_")) {
    return !REMOTE_READ_ONLY_TOOLS.has(toolName);
  }

  if (LOCAL_MUTATING_TOOLS.has(toolName)) {
    return true;
  }

  if (LOCAL_PLAN_SAFE_TOOLS.has(toolName) || PLAN_INTERACTION_TOOLS.has(toolName)) {
    return false;
  }

  // Conservative default for unknown tools in plan mode: deny unless clearly read-only.
  return true;
}

/** True when `dsh-remote` Plugin SSH tools (`rw_read_file` and `rw_exec`) are available on `agent`. */
export function hasRemoteWorkspaceTools(schemas: ReadonlyArray<ToolSchema>): boolean {
  let hasRead = false;
  let hasExec = false;
  for (const s of schemas) {
    if (s.name === "rw_read_file") hasRead = true;
    if (s.name === "rw_exec") hasExec = true;
  }
  return hasRead && hasExec;
}

/** Compute the bridged tool schemas for a session under `route`, enforcing Route C fail-closed. */
export function filterToolsForRoute(
  allTools: ReadonlyArray<ToolSchema>,
  route: BridgeRoute,
): Array<ToolSchema> {
  if (route === "C") {
    if (!hasRemoteWorkspaceTools(allTools)) {
      throw new RouteError(
        "ROUTE_C_TOOLS_UNAVAILABLE",
        "Route C (cross-host bridge) requires dsh-remote Plugin SSH tools (rw_read_file, rw_exec) on this session, but they are not available. Ensure dsh-remote is enabled and in Plugin SSH mode; refusing to fall back to local mirror tools (fail-closed).",
      );
    }
    return allTools.filter((t) => t.name.startsWith("rw_") || ROUTE_C_LOCAL_ALLOWED.has(t.name));
  }

  return allTools.filter((t) => !ROUTE_A_HIDDEN.has(t.name));
}

export interface RelayResult {
  text: string;
  isError?: boolean;
}

export type RelayHandler = (
  sessionId: string,
  toolName: string,
  args: Record<string, JsonValue>,
  signal: AbortSignal,
  toolUseId?: string,
) => Promise<RelayResult> | undefined;

export interface TokenBinding {
  sessionId: string;
  host: string;
  route: BridgeRoute;
}

export interface McpBridgeOptions {
  ctx: PluginContext;
  relay?: RelayHandler;
  /** Optional fallback for callers outside authenticated token RPCs; authenticated RPCs always trust `binding.route`. */
  routeOf?: (sessionId: string) => BridgeRoute | undefined;
  permissionModeOf?: (sessionId: string) => string | undefined;
  log?: (level: "info" | "warn" | "error" | "debug", msg: string) => void;
  version?: string;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

async function readJsonBody(req: IncomingMessage): Promise<JsonRpcRequest> {
  const chunks: Array<Buffer> = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("MCP request body exceeded 16 MiB limit");
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return {};
  }

  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("MCP request body must be a JSON object");
  }
  return parsed as JsonRpcRequest;
}

function sendJson(res: ServerResponse, status: number, body?: unknown): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  if (body === undefined) {
    res.writeHead(status);
    res.end();
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * Dedicated loopback-only (`127.0.0.1:0`) Streamable HTTP MCP bridge.
 *
 * Security invariants:
 * - Always binds `127.0.0.1` only (never `0.0.0.0`).
 * - Every spawn receives a unique ephemeral UUID token bound strictly to `(sessionId, host, route)`.
 * - Requests carrying a valid token for session A cannot access `/mcp/<sessionB>` (returns 403).
 * - Revoked immediately when the spawned process exits.
 */
export class LoopbackMcpBridge {
  private readonly ctx: PluginContext;
  private readonly relay?: RelayHandler;
  private readonly routeOf?: (sessionId: string) => BridgeRoute | undefined;
  private readonly permissionModeOf?: (sessionId: string) => string | undefined;
  private readonly log: (level: "info" | "warn" | "error" | "debug", msg: string) => void;
  private readonly version: string;
  private readonly tokens = new Map<string, TokenBinding>();
  private server?: Server;
  private boundPort = 0;
  private starting?: Promise<number>;
  private startGen = 0;

  constructor(opts: McpBridgeOptions) {
    this.ctx = opts.ctx;
    this.relay = opts.relay;
    this.routeOf = opts.routeOf;
    this.permissionModeOf = opts.permissionModeOf;
    this.log = opts.log ?? (() => {});
    this.version = opts.version ?? "0.1.0";
  }

  get port(): number {
    return this.boundPort;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.boundPort}`;
  }

  /** Start listening on an OS-assigned loopback port (`127.0.0.1:0`), coalescing concurrent calls. */
  async start(): Promise<number> {
    if (this.server && this.boundPort > 0) {
      return this.boundPort;
    }
    if (this.starting) {
      return this.starting;
    }

    const gen = ++this.startGen;
    const promise = (async () => {
      const srv = createServer((req, res) => {
        void this.handleHttp(req, res).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.log("warn", `mcp bridge error: ${msg}`);
          sendJson(res, 500, { error: msg });
        });
      });

      await new Promise<void>((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(0, "127.0.0.1", () => {
          srv.off("error", reject);
          resolve();
        });
      });

      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        throw new Error("Failed to resolve bound loopback address for MCP bridge");
      }

      // If `close()` ran while `listen()` was in flight, tear down the newly bound server instead of leaking it.
      if (this.startGen !== gen) {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
        throw new Error("MCP bridge was closed while starting");
      }

      this.server = srv;
      this.boundPort = addr.port;
      this.log("info", `loopback MCP bridge listening on 127.0.0.1:${this.boundPort}`);
      return this.boundPort;
    })();

    this.starting = promise;
    try {
      return await promise;
    } finally {
      if (this.starting === promise) {
        this.starting = undefined;
      }
    }
  }

  /** Stop the loopback server and clear all active ephemeral tokens. */
  async close(): Promise<void> {
    this.startGen++;
    this.starting = undefined;
    this.tokens.clear();
    const srv = this.server;
    this.server = undefined;
    this.boundPort = 0;
    if (!srv) {
      return;
    }
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  /** Mint a fresh per-spawn ephemeral token strictly bound to `(sessionId, host, route)`. */
  issueToken(sessionId: string, host: string, route: BridgeRoute): string {
    const token = randomUUID();
    this.tokens.set(token, { sessionId, host, route });
    return token;
  }

  /** Idempotently revoke an ephemeral token (called on child process exit). */
  revokeToken(token: string): void {
    this.tokens.delete(token);
  }

  /** Validate `provided` token against the requested URL `sessionId` using constant-time compare. */
  validateToken(provided: string | undefined, sessionId: string): TokenBinding | undefined {
    if (!provided) {
      return undefined;
    }

    let matched: TokenBinding | undefined;
    for (const [candidate, binding] of this.tokens) {
      if (safeEqual(candidate, provided)) {
        matched = binding;
      }
    }

    if (!matched || matched.sessionId !== sessionId) {
      return undefined;
    }

    return matched;
  }

  /** Inspect tools visible to `sessionId` under `route` (used for pre-spawn Route C fail-closed check & guidance). */
  toolsFor(sessionId: string, route: BridgeRoute): Array<ToolSchema> | undefined {
    const tools = getOptionalService(this.ctx, "tools");
    const agent = getOptionalService(this.ctx, "agents")?.get(asSessionId(sessionId));
    if (!tools || !agent) {
      return undefined;
    }
    return filterToolsForRoute(tools.getAll(agent), route);
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const urlPath = (req.url ?? "").split("?")[0] ?? "";
    const prefix = `${MCP_PATH}/`;
    if (!urlPath.startsWith(prefix)) {
      sendJson(res, 404, { error: "not found" });
      return;
    }

    const rawSessionId = urlPath.slice(prefix.length);
    if (!rawSessionId || rawSessionId.includes("/")) {
      sendJson(res, 404, { error: "invalid session path" });
      return;
    }

    const sessionId = decodeURIComponent(rawSessionId);
    const headerVal = req.headers[KEY_HEADER];
    const providedKey = Array.isArray(headerVal) ? headerVal[0] : headerVal;
    const binding = this.validateToken(providedKey, sessionId);

    if (!binding) {
      sendJson(res, 403, { error: "forbidden" });
      return;
    }

    if (req.method === "DELETE") {
      sendJson(res, 200, {});
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method not allowed" });
      return;
    }

    const msg = await readJsonBody(req);
    const controller = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    });

    const out = await this.handleRpc(msg, sessionId, binding, controller.signal);
    if (out === null) {
      sendJson(res, 202);
    } else {
      sendJson(res, 200, out);
    }
  }

  private async handleRpc(
    msg: JsonRpcRequest,
    sessionId: string,
    binding: TokenBinding,
    signal: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    // Notifications have no id and expect HTTP 202 with no body.
    if (msg.id === undefined) {
      return null;
    }

    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
    const toolError = (message: string) =>
      reply({ content: [{ type: "text", text: message }], isError: true });

    switch (msg.method) {
      case "initialize": {
        const reqVer =
          typeof msg.params?.protocolVersion === "string"
            ? msg.params.protocolVersion
            : MCP_PROTOCOL_VERSION;
        return reply({
          protocolVersion: reqVer,
          capabilities: { tools: {} },
          serverInfo: { name: "dsh", version: this.version },
        });
      }

      case "ping":
        return reply({});

      case "tools/list": {
        const tools = getOptionalService(this.ctx, "tools");
        const agent = getOptionalService(this.ctx, "agents")?.get(asSessionId(sessionId));
        if (!tools || !agent) {
          return reply({ tools: [] });
        }

        // Always trust the token's immutable spawn-time route binding (never silently default to Route A).
        const route = binding.route;
        let filtered: Array<ToolSchema>;
        try {
          filtered = filterToolsForRoute(tools.getAll(agent), route);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.log("warn", `tools/list refused (${route}): ${message}`);
          return {
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message },
          };
        }

        const listed = filtered.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.parameters,
          annotations: { readOnlyHint: isToolReadOnly(t.name) },
          // Always load every bridged tool up front so `--tools ""` never hides deferred tools
          // behind a disabled ToolSearch.
          _meta: { [ALWAYS_LOAD_META]: true, [MAX_RESULT_SIZE_META]: MAX_RESULT_SIZE_CHARS },
        }));

        return reply({ tools: listed });
      }

      case "tools/call": {
        const name = typeof msg.params?.name === "string" ? msg.params.name : "";
        const rawArgs = msg.params?.arguments;
        const args: Record<string, JsonValue> =
          rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, JsonValue>)
            : {};

        const meta =
          msg.params?._meta && typeof msg.params._meta === "object"
            ? (msg.params._meta as Record<string, unknown>)
            : undefined;
        const toolUseId =
          typeof meta?.["claudecode/toolUseId"] === "string"
            ? meta["claudecode/toolUseId"]
            : undefined;

        const mode = this.permissionModeOf?.(sessionId);
        if (planRefusesTool(name, mode)) {
          this.log(
            "info",
            `audit host=${binding.host} route=${binding.route} session=${sessionId} tool=${name} result=plan_refused`,
          );
          return toolError(PLAN_REFUSAL);
        }

        const tools: DshToolsRegistry | undefined = getOptionalService(this.ctx, "tools");
        const agent: DshAgent | undefined = getOptionalService(this.ctx, "agents")?.get(
          asSessionId(sessionId),
        );
        if (!tools || !agent) {
          return toolError(`No live DSH agent for session ${sessionId}`);
        }

        // Always trust the token's immutable spawn-time route binding (never silently default to Route A).
        const route = binding.route;
        let allowedNames: Set<string>;
        try {
          allowedNames = new Set(filterToolsForRoute(tools.getAll(agent), route).map((t) => t.name));
        } catch (err) {
          return toolError(err instanceof Error ? err.message : String(err));
        }

        if (!allowedNames.has(name)) {
          this.log(
            "warn",
            `audit host=${binding.host} route=${route} session=${sessionId} tool=${name} result=hidden_denied`,
          );
          return toolError(`Tool "${name}" is not available under route ${route}`);
        }

        try {
          const relayed = this.relay
            ? await this.relay(sessionId, name, args, signal, toolUseId)
            : undefined;

          if (relayed !== undefined) {
            this.log(
              "info",
              `audit host=${binding.host} route=${route} session=${sessionId} tool=${name} result=${relayed.isError ? "err" : "ok"}`,
            );
            return reply({
              content: [{ type: "text", text: relayed.text }],
              ...(relayed.isError ? { isError: true } : {}),
            });
          }

          // Fail-closed: NEVER bypass DSH's ToolExecutionPipeline (approvals, pre-execute policy,
          // checkGuards) by calling `tool.execute(...)` directly.
          this.log(
            "warn",
            `audit host=${binding.host} route=${route} session=${sessionId} tool=${name} result=no_active_relay`,
          );
          return toolError(
            `Cannot execute DSH tool "${name}": no active relayed turn is accepting tool calls for session ${sessionId}.`,
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.log(
            "warn",
            `audit host=${binding.host} route=${route} session=${sessionId} tool=${name} result=err (${message})`,
          );
          return toolError(message);
        }
      }

      default:
        return {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${String(msg.method)}` },
        };
    }
  }
}
