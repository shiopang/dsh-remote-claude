import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ToolSchema } from "@deepseek-ai/dsh-llm";
import { asSessionId } from "../src/dsh.js";
import type { DshAgent, PluginContext } from "../src/dsh.js";
import {
  filterToolsForRoute,
  isToolReadOnly,
  LoopbackMcpBridge,
  planRefusesTool,
  REMOTE_READ_ONLY_TOOLS,
  ROUTE_C_LOCAL_ALLOWED,
} from "../src/mcp-bridge.js";
import type { BridgeRoute } from "../src/route.js";
import { RouteError } from "../src/route.js";
import { KEY_HEADER, MCP_PATH } from "../src/tunnel.js";

function makeTool(name: string, deferLoading?: true): ToolSchema {
  return {
    name,
    description: `Tool ${name}`,
    parameters: { type: "object", properties: {} },
    ...(deferLoading ? { deferLoading } : {}),
  };
}

describe("LoopbackMcpBridge security, Route A/C filtering & plan gate", () => {
  const routes = new Map<string, BridgeRoute>();
  const modes = new Map<string, string>();
  const sessionTools = new Map<string, Array<ToolSchema>>();
  const directExecuteSpy: Array<string> = [];
  let relayEnabled = true;

  const fakeCtx = {
    agents: {
      get(id: string): DshAgent | undefined {
        return sessionTools.has(id) ? { id: asSessionId(id) } : undefined;
      },
    },
    tools: {
      getAll(agent: DshAgent) {
        return sessionTools.get(String(agent.id)) ?? [];
      },
      get(name: string) {
        return {
          async execute() {
            directExecuteSpy.push(name);
            return "MUST_NEVER_RUN_DIRECTLY";
          },
        };
      },
    },
  } as unknown as PluginContext;

  const bridge = new LoopbackMcpBridge({
    ctx: fakeCtx,
    routeOf: (sid) => routes.get(sid) ?? "A",
    permissionModeOf: (sid) => modes.get(sid),
    relay: async (_sid, name) => {
      if (!relayEnabled) {
        return undefined as unknown as never;
      }
      if (name === "read") return { text: "local-file-content" };
      return { text: `relayed:${name}` };
    },
  });

  before(async () => {
    await bridge.start();
  });

  after(async () => {
    await bridge.close();
  });

  async function rpc(sessionId: string, token: string | undefined, body: unknown) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token !== undefined) {
      headers[KEY_HEADER] = token;
    }
    const res = await fetch(`${bridge.baseUrl}${MCP_PATH}/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : undefined };
  }

  it("enforces strict per-spawn session-bound ephemeral token auth (blocks cross-session hijack)", async () => {
    sessionTools.set("sess-a", [makeTool("read")]);
    sessionTools.set("sess-b", [makeTool("read")]);
    routes.set("sess-a", "A");
    routes.set("sess-b", "A");

    const tokA = bridge.issueToken("sess-a", "user@remote-a", "A");

    // Missing token -> 403
    assert.equal((await rpc("sess-a", undefined, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 403);
    // Wrong token -> 403
    assert.equal((await rpc("sess-a", "wrong-key", { jsonrpc: "2.0", id: 1, method: "ping" })).status, 403);
    // Valid token for sess-a used against sess-b -> 403!
    assert.equal((await rpc("sess-b", tokA, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 403);
    // Valid token for sess-a used against sess-a -> 200
    assert.equal((await rpc("sess-a", tokA, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 200);
    // Notification (no id) -> 202
    assert.equal((await rpc("sess-a", tokA, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);

    // Revoked token -> 403 immediately
    bridge.revokeToken(tokA);
    assert.equal((await rpc("sess-a", tokA, { jsonrpc: "2.0", id: 2, method: "ping" })).status, 403);
  });

  it("lists Route A tools with alwaysLoad=true (even deferred) and correct readOnlyHint", async () => {
    sessionTools.set("sess-local", [
      makeTool("read"),
      makeTool("write", true),
      makeTool("bash"),
      makeTool("run_code"),
    ]);
    routes.set("sess-local", "A");
    const tok = bridge.issueToken("sess-local", "user@remote-a", "A");

    try {
      const res = await rpc("sess-local", tok, { jsonrpc: "2.0", id: 10, method: "tools/list" });
      assert.equal(res.status, 200);
      const tools = res.json.result.tools as Array<Record<string, unknown>>;
      const names = tools.map((t) => t.name);
      assert.deepEqual(names, ["read", "write", "bash"]);

      const byName = new Map(tools.map((t) => [t.name as string, t]));
      assert.deepEqual(byName.get("read")?.annotations, { readOnlyHint: true });
      assert.deepEqual(byName.get("write")?.annotations, { readOnlyHint: false });
      assert.deepEqual(byName.get("bash")?.annotations, { readOnlyHint: false });
      // Even deferLoading tools get alwaysLoad: true so --tools "" never hides them
      // Large results must stay inline: a file saved on the remote host is unreadable on bridged routes
      assert.deepEqual(byName.get("write")?._meta, {
        "anthropic/alwaysLoad": true,
        "anthropic/maxResultSizeChars": 500_000,
      });
    } finally {
      bridge.revokeToken(tok);
    }
  });

  it("enforces Route C tool hiding, 8-tool read-only allowlist, and fail-closed when rw_* absent", async () => {
    sessionTools.set("sess-route-c", [
      makeTool("read"),
      makeTool("write"),
      makeTool("apply_patch"),
      makeTool("bash"),
      makeTool("pwsh"),
      makeTool("working_directory"),
      makeTool("terminal_read"),
      makeTool("read_image"),
      makeTool("subagent"),
      makeTool("workflow"),
      makeTool("plugin_manager"),
      makeTool("present"),
      makeTool("some_future_tool"),
      makeTool("ask_user_question"),
      makeTool("rw_read_file"),
      makeTool("rw_write_file"),
      makeTool("rw_exec"),
      makeTool("rw_download"),
      makeTool("rw_memory_write"),
      makeTool("rw_environment"),
      makeTool("rw_info"),
    ]);
    routes.set("sess-route-c", "C");
    const tok = bridge.issueToken("sess-route-c", "user@remote-a", "C");

    try {
      const res = await rpc("sess-route-c", tok, { jsonrpc: "2.0", id: 11, method: "tools/list" });
      assert.equal(res.status, 200);
      const tools = res.json.result.tools as Array<Record<string, unknown>>;
      const names = tools.map((t) => t.name as string);

      // Allowlist: anything that is neither rw_* nor explicitly reviewed stays hidden, unknown tools included
      for (const name of names) {
        assert.ok(
          name.startsWith("rw_") || ROUTE_C_LOCAL_ALLOWED.has(name),
          `Route C leaked local tool: ${name}`,
        );
      }
      assert.equal(names.length, 8);
      assert.ok(names.includes("ask_user_question"));
      assert.ok(names.includes("rw_read_file"));
      assert.ok(names.includes("rw_exec"));

      // Verify readOnlyHint follows the 8-tool allowlist (all 20 mutating rw_* get false)
      const byName = new Map(tools.map((t) => [t.name as string, t]));
      assert.deepEqual(byName.get("rw_read_file")?.annotations, { readOnlyHint: true });
      assert.deepEqual(byName.get("rw_info")?.annotations, { readOnlyHint: true });
      assert.deepEqual(byName.get("rw_write_file")?.annotations, { readOnlyHint: false });
      assert.deepEqual(byName.get("rw_exec")?.annotations, { readOnlyHint: false });
      assert.deepEqual(byName.get("rw_download")?.annotations, { readOnlyHint: false });
      assert.deepEqual(byName.get("rw_memory_write")?.annotations, { readOnlyHint: false });
      assert.deepEqual(byName.get("rw_environment")?.annotations, { readOnlyHint: false });

      // Calling hidden local `write` over Route C is refused
      const callHidden = await rpc("sess-route-c", tok, {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "write", arguments: {} },
      });
      assert.equal(callHidden.json.result.isError, true);
      assert.match(callHidden.json.result.content[0].text, /not available under route C/);
    } finally {
      bridge.revokeToken(tok);
    }

    // Fail-closed when dsh-remote rw_read_file/rw_exec are absent (even if rw_environment exists)
    assert.throws(
      () => filterToolsForRoute([makeTool("read"), makeTool("rw_environment")], "C"),
      (err: unknown) => err instanceof RouteError && err.code === "ROUTE_C_TOOLS_UNAVAILABLE",
    );
  });

  it("allows read-only local and rw_* tools in plan mode while blocking mutating tools", async () => {
    // Pure helper checks
    assert.equal(planRefusesTool("read", "plan"), false);
    assert.equal(planRefusesTool("glob", "plan"), false);
    assert.equal(planRefusesTool("grep", "plan"), false);
    assert.equal(planRefusesTool("ls", "plan"), false);
    for (const ro of REMOTE_READ_ONLY_TOOLS) {
      assert.equal(planRefusesTool(ro, "plan"), false, `${ro} should be allowed in plan mode`);
      assert.equal(isToolReadOnly(ro), true);
    }
    assert.equal(planRefusesTool("write", "plan"), true);
    assert.equal(planRefusesTool("bash", "plan"), true);
    assert.equal(planRefusesTool("rw_write_file", "plan"), true);
    assert.equal(planRefusesTool("rw_exec", "plan"), true);
    assert.equal(planRefusesTool("rw_download", "plan"), true);
    assert.equal(planRefusesTool("rw_write_file", "acceptEdits"), false);
    for (const t of ["ask_user_question", "exit_plan_mode", "todo_write", "skill"]) {
      assert.equal(planRefusesTool(t, "plan"), false, `${t} is part of planning`);
    }
    for (const t of ["subagent", "plugin_manager", "some_future_tool"]) {
      assert.equal(planRefusesTool(t, "plan"), true);
    }

    // Live RPC check in plan mode
    sessionTools.set("sess-plan", [makeTool("read"), makeTool("write")]);
    routes.set("sess-plan", "A");
    modes.set("sess-plan", "plan");
    const tok = bridge.issueToken("sess-plan", "user@remote-a", "A");
    try {
      const readRes = await rpc("sess-plan", tok, {
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: { name: "read", arguments: {} },
      });
      assert.equal(readRes.json.result.isError, undefined);
      assert.equal(readRes.json.result.content[0].text, "local-file-content");

      const writeRes = await rpc("sess-plan", tok, {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "write", arguments: {} },
      });
      assert.equal(writeRes.json.result.isError, true);
      assert.match(writeRes.json.result.content[0].text, /plan \/ read-only mode/);
    } finally {
      bridge.revokeToken(tok);
    }
  });

  it("refuses direct tool execution when no active relay claims the call (never bypasses DSH approvals)", async () => {
    sessionTools.set("sess-no-relay", [makeTool("read"), makeTool("bash")]);
    const tok = bridge.issueToken("sess-no-relay", "user@remote-a", "A");
    directExecuteSpy.length = 0;
    relayEnabled = false;
    try {
      const res = await rpc("sess-no-relay", tok, {
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: { name: "bash", arguments: { command: "rm -rf /" } },
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.result.isError, true);
      assert.match(res.json.result.content[0].text, /no active relayed turn/i);
      assert.deepEqual(directExecuteSpy, [], "direct tool.execute() must NEVER be called");
    } finally {
      relayEnabled = true;
      bridge.revokeToken(tok);
    }
  });

  it("trusts token binding.route over routeOf fallback and uses strict allowlist for isToolReadOnly", async () => {
    // Unknown/non-read-only tools must default to readOnlyHint: false
    assert.equal(isToolReadOnly("read"), true);
    assert.equal(isToolReadOnly("grep"), true);
    assert.equal(isToolReadOnly("subagent"), false);
    assert.equal(isToolReadOnly("schedule"), false);
    assert.equal(isToolReadOnly("plugin_manager"), false);
    assert.equal(isToolReadOnly("todo_write"), false);

    // Even when routeOf would return "A" (missing from `routes` map), a Route C token stays Route C!
    sessionTools.set("sess-bound-c", [
      makeTool("read"),
      makeTool("bash"),
      makeTool("rw_read_file"),
      makeTool("rw_exec"),
    ]);
    routes.delete("sess-bound-c");
    const tok = bridge.issueToken("sess-bound-c", "user@remote-a", "C");
    try {
      const listRes = await rpc("sess-bound-c", tok, { jsonrpc: "2.0", id: 31, method: "tools/list" });
      const names = (listRes.json.result.tools as Array<{ name: string }>).map((t) => t.name);
      assert.equal(names.includes("bash"), false, "binding.route=C must not leak local bash");
      assert.equal(names.includes("read"), false, "binding.route=C must not leak local read");
      assert.ok(names.includes("rw_read_file"));
    } finally {
      bridge.revokeToken(tok);
    }
  });

  it("coalesces concurrent bridge.start() calls into a single listening server", async () => {
    const b2 = new LoopbackMcpBridge({ ctx: fakeCtx });
    try {
      const ports = await Promise.all([b2.start(), b2.start(), b2.start()]);
      assert.ok(ports[0] > 0);
      assert.equal(ports[1], ports[0]);
      assert.equal(ports[2], ports[0]);
    } finally {
      await b2.close();
    }
  });
});
