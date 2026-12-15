import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { describe, it } from "node:test";
import {
  buildClaudeCliArgs,
  MAX_WIN32_APPEND_SYSTEM_CHARS,
  truncateForWin32CommandLine,
} from "../src/process.js";
import {
  buildSshArgs,
  buildSshInvocation,
  buildStdinCredentials,
  FAR_CREDENTIALS_READ,
  isForwardFailureStderr,
  shq,
  TunnelPool,
} from "../src/tunnel.js";

function findPosixShell(): string | undefined {
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Git\\bin\\sh.exe",
          "C:\\Program Files\\Git\\usr\\bin\\sh.exe",
        ]
      : ["/bin/sh", "/usr/bin/sh"];

  return candidates.find((p) => existsSync(p));
}

describe("SSH tunnel args, stdin credential protocol & TunnelPool", () => {
  it("places ControlMaster=no and -R strictly before -- and rejects unsafe hosts", () => {
    const args = buildSshArgs("user@remote-a", "echo hi", {
      localPort: 51234,
      remotePort: 48001,
    });

    const dashDash = args.indexOf("--");
    assert.ok(dashDash > 0, "must contain -- separator");

    // ControlMaster=no must be first (OpenSSH first-match-wins)
    assert.equal(args[0], "-o");
    assert.equal(args[1], "ControlMaster=no");
    assert.equal(args[2], "-o");
    assert.equal(args[3], "ControlPath=none");
    assert.equal(args[4], "-o");
    assert.equal(args[5], "ControlPersist=no");

    const rIdx = args.indexOf("-R");
    assert.ok(rIdx > 0 && rIdx < dashDash);
    assert.equal(args[rIdx + 1], "127.0.0.1:48001:127.0.0.1:51234");

    const eofIdx = args.indexOf("ExitOnForwardFailure=yes");
    assert.ok(eofIdx > 0 && eofIdx < dashDash);

    assert.equal(args[dashDash + 1], "user@remote-a");
    assert.equal(args[dashDash + 2], "echo hi");

    // Host injection rejection
    assert.throws(() => buildSshArgs("-oProxyCommand=calc", "echo hi"), /Invalid SSH host/);
    assert.throws(() => buildSshArgs("host with spaces", "echo hi"), /Invalid SSH host/);
    assert.throws(
      () => buildSshArgs("remote-a", "echo hi", { localPort: 0, remotePort: 45000 }),
      /Invalid tunnel ports/,
    );
  });

  it("encodes all 4 credential combinations and rejects line breaks or NUL bytes", () => {
    assert.deepEqual(buildStdinCredentials({}), { stdinFirst: "", needsReader: false });
    assert.deepEqual(buildStdinCredentials({ mcpKey: "uuid-123" }), {
      stdinFirst: "\nuuid-123\n",
      needsReader: true,
    });
    assert.deepEqual(buildStdinCredentials({ oauthToken: "tok-abc" }), {
      stdinFirst: "tok-abc\n\n",
      needsReader: true,
    });
    assert.deepEqual(buildStdinCredentials({ oauthToken: "tok-abc", mcpKey: "uuid-123" }), {
      stdinFirst: "tok-abc\nuuid-123\n",
      needsReader: true,
    });

    assert.throws(() => buildStdinCredentials({ mcpKey: "bad\nkey" }), /line break/);
    assert.throws(() => buildStdinCredentials({ oauthToken: "bad\rtok" }), /line break/);
    assert.throws(() => buildStdinCredentials({ mcpKey: "bad\0key" }), /NUL/);

    // Verify credentials never appear in argv
    const inv = buildSshInvocation({
      host: "user@remote-a",
      command: "claude",
      args: ["-p"],
      forward: { localPort: 50000, remotePort: 46000 },
      credentials: { oauthToken: "SUPER_SECRET_OAUTH", mcpKey: "SUPER_SECRET_MCP" },
    });
    assert.equal(inv.args.join(" ").includes("SUPER_SECRET"), false);
    assert.equal(inv.stdinFirst, "SUPER_SECRET_OAUTH\nSUPER_SECRET_MCP\n");
  });

  it("executes real POSIX sh FAR_CREDENTIALS_READ cleanly with empty token + mcpKey + trailing stream-json", (t) => {
    const sh = findPosixShell();
    if (!sh) {
      t.skip("No POSIX sh available on this host");
      return;
    }

    const runCase = (oauthToken: string | undefined, mcpKey: string | undefined) => {
      const { stdinFirst } = buildStdinCredentials({ oauthToken, mcpKey });
      const payload = '{"type":"user","text":"hello"}\n';
      const probe =
        'printf "TOK=%s|KEY=%s|" "${CLAUDE_CODE_OAUTH_TOKEN:-}" "${DSH_RC_MCP_KEY:-}"; cat';

      const res = spawnSync(sh, ["-c", FAR_CREDENTIALS_READ, "sh", sh, "-c", probe], {
        input: stdinFirst + payload,
        encoding: "utf8",
      });
      assert.equal(res.status, 0, `sh failed: ${res.stderr}`);
      assert.equal(
        res.stdout,
        `TOK=${oauthToken ?? ""}|KEY=${mcpKey ?? ""}|${payload}`,
      );
    };

    // Critical EGM P0-2 regression: empty oauthToken + non-empty mcpKey!
    runCase(undefined, "mcp-uuid-only-1234");
    runCase("oauth-tok-only-5678", undefined);
    runCase("oauth-both-1", "mcp-both-2");
  });

  it("allocates non-colliding ports, cools down conflicts, and releases idempotently", () => {
    let clock = 1000;
    const pool = new TunnelPool({
      minPort: 45000,
      maxPort: 45002,
      cooldownMs: 5000,
      random: () => 0, // force deterministic first-slot probe
      now: () => clock,
    });

    const p1 = pool.allocate("remote-a");
    const p2 = pool.allocate("remote-a");
    const p3 = pool.allocate("remote-a");
    assert.equal(new Set([p1, p2, p3]).size, 3);
    assert.equal(pool.activeCount("remote-a"), 3);

    // Exhausted
    assert.throws(() => pool.allocate("remote-a"), /No available remote tunnel ports/);

    // Mark p1 conflicted -> cooled down for 5s, cannot be immediately reallocated
    pool.markConflict("remote-a", p1);
    assert.equal(pool.activeCount("remote-a"), 2);
    assert.throws(() => pool.allocate("remote-a"), /No available remote tunnel ports/);

    // After cooldown expires, p1 becomes available again
    clock += 6000;
    const p4 = pool.allocate("remote-a");
    assert.equal(p4, p1);

    // Idempotent release
    pool.release("remote-a", p2);
    pool.release("remote-a", p2);
    assert.equal(pool.activeCount("remote-a"), 2);
  });

  it("detects OpenSSH forward failure stderr patterns", () => {
    assert.equal(
      isForwardFailureStderr("Warning: remote port forwarding failed for listen port 45123"),
      true,
    );
    assert.equal(
      isForwardFailureStderr("Error: remote port forwarding failed for listen port 45123"),
      true,
    );
    assert.equal(isForwardFailureStderr("mux_client_forward: forwarding request failed"), true);
    assert.equal(isForwardFailureStderr("Connection refused"), false);
  });

  it("fails closed on Route B cd (no silent fallback to $HOME), enforces --strict-mcp-config, and bounds Win32 escaped prompts", () => {
    const invB = buildSshInvocation({
      host: "user@remote-a",
      command: "claude",
      args: ["-p"],
      remoteCwd: "/srv/nonexistent-project",
    });
    const script = invB.args.at(-1) ?? "";
    assert.ok(script.startsWith("cd '/srv/nonexistent-project' && exec env "));
    assert.equal(script.includes('|| cd "$HOME"'), false, "Route B must not silently fall back to $HOME");

    const cliA = buildClaudeCliArgs({
      model: "claude-sonnet-4-6",
      permissionMode: "acceptEdits",
      route: "A",
      mcpUrl: "http://127.0.0.1:45001/dsh-remote-claude/mcp/s1",
    });
    assert.ok(cliA.includes("--strict-mcp-config"), "Route A must pass --strict-mcp-config");
    assert.ok(cliA.includes("--mcp-config"));

    // Worst-case single quotes expand 4x under shq(); truncation must keep escaped size bounded
    const quoteHeavy = "'".repeat(15_000);
    const truncated = truncateForWin32CommandLine(quoteHeavy, MAX_WIN32_APPEND_SYSTEM_CHARS);
    assert.ok(
      shq(truncated).length <= MAX_WIN32_APPEND_SYSTEM_CHARS + 200,
      `shq(truncated) length ${shq(truncated).length} exceeded Win32 budget`,
    );
  });
});
