[中文](./README.md) · **English**

# `dsh-remote-claude`

A lightweight plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) that connects Claude Code running on remote SSH hosts to your local DSH environment. By opening a loopback SSH reverse tunnel and a local MCP tool bridge, remote Claude can work seamlessly on local workspaces as well as same-host or cross-host remote workspaces while keeping tool execution, approvals, sandboxing, and diffs on the DSH side.

---

## Routing Modes (A / B / C / D)

The plugin automatically chooses a route based on workspace ownership and target SSH host, and strictly **fails closed** whenever workspace identity is ambiguous or cross-host bridging is unavailable:

| Route | Scenario | Tool Execution | How It Works |
|---|---|---|---|
| **Route A (Local Bridge)** | **Local workspace** + Remote Claude on host `Y` | Local DSH tools | Opens an `ssh -R` loopback reverse tunnel with remote built-in tools disabled; all file operations and shell commands flow through local DSH approvals, sandboxing, and diff cards |
| **Route B (Same-Host Direct)** | **Remote workspace (host `X`)** + Claude on the same host `X` | Native tools on host `X` | Automatically maps the local mirror path (including subdirectories) to the real remote path with zero tunnel overhead |
| **Route C (Cross-Host Bridge)** | **Remote workspace (host `X`)** + Claude on host `Y` (`Y ≠ X`) | Host `X` via remote workspace tools | Tunnels back to the local MCP bridge and exposes an allowlist: `rw_*` tools executed on host `X`, plus a few tools that touch no local files or commands (questions, todos, goals, web search and fetch). Everything else is hidden; **fails closed** if `rw_*` tools are unavailable |
| **Route D (Remote Fallback)** | Local workspace with bridge disabled (`bridge: false` or `route: "direct"`) | Native tools on host `Y` (`$HOME`) | Conservative fallback without opening a reverse tunnel |

---

## Security & Reliability

1. **Per-spawn session-bound ephemeral tokens**: Every tunneled spawn mints a fresh random UUID strictly bound to `(sessionId, host, route)` and revokes it immediately on exit; cross-session requests are rejected with `403`.
2. **No credentials in `argv` or remote disk**: Optional OAuth tokens and MCP bridge keys travel strictly over stdin via a two-line POSIX `IFS= read -r` reader before `exec "$@"`.
3. **Clean `-R` tunnel lifecycle**: Forces `-o ControlMaster=no -o ControlPath=none -o ControlPersist=no -o ExitOnForwardFailure=yes` ahead of `--` so remote listeners close immediately on exit, and cools down/retries port conflicts up to 5 times while preserving `--resume`.
4. **Write serialization & Plan-mode safety**: Uses an explicit 8-tool read-only allowlist for remote `rw_*` tools to govern `readOnlyHint` and plan/read-only mode gating, preventing concurrent write races. In plan mode, local tools are limited to read-only ones plus those that leave the workspace untouched (questions, todos, skills, leaving plan mode).
5. **Startup async model discovery & simplified picker**: Asynchronously queries each remote CLI via read-only `list_models` on startup and refreshes the picker live; `simplifyModels` (enabled by default) keeps only the latest version per model family in the chat picker while still resolving older pinned models for existing sessions.
6. **Remote login refreshes are not interrupted**: Model probes are skipped when the remote login has expired or expires within 10 minutes, and remote Claude processes on one host start one at a time, each waiting (up to 20 seconds) until the previous one got an API response. Hosts with an `oauthToken` never refresh and do not queue. See [Troubleshooting](#troubleshooting).

---

## Relationship with Other Plugins

- **With `dsh-oh-my-claude`**:
  - Fully independent and **100% co-installable with zero conflicts** (distinct plugin ID `dsh-remote-claude`, provider prefix `remote-claude-<slug>`, HTTP prefix `/dsh-remote-claude/*`, and settings file `~/.dsh/remote-claude/settings.json`).
  - `dsh-oh-my-claude` focuses on full-featured local/multi-account Claude Code integration and panels, whereas `dsh-remote-claude` focuses on lightweight remote SSH Claude execution with loopback MCP tunnel bridging across local and remote workspaces.
- **With `dsh-remote`**:
  - Reads `dsh-remote` workspace metadata (`.dsh-remote-meta.json` and host service API) to determine remote ownership.
  - Automatically uses **Route B** for same-host workspaces (direct remote cwd mapping) and **Route C** for cross-host workspaces (delegating to `dsh-remote`'s `rw_*` tools without touching local mirror files).

---

## Configuration

After installing and restarting DSH Desktop, configure everything live in **Settings → Remote Claude** (or **Settings → Plugins → dsh-remote-claude**):

- Toggle **Simplify model list (latest version per family)** or trigger **Probe latest models now**;
- Add/remove SSH boxes and toggle per-box MCP bridge access;
- Configure routing preference (`auto` / `bridge` / `direct`), same-host cwd mapping, permission mode, and concurrency limits.

You can also declare initial settings in `~/.dsh/profiles/desktop/cordis.patch.yml`:

```yaml
- id: dsh-remote-claude
  name: dsh-remote-claude
  config:
    route: auto                # auto | bridge | direct (default: auto)
    dshRemoteCwdMapping: true  # Route B same-host cwd mapping (default: true)
    simplifyModels: true       # Keep only latest version per model family (default: true)
    command: claude            # Remote Claude Code command or absolute path
    permissionMode: dsh        # dsh | acceptEdits | bypassPermissions | plan | dontAsk | auto
    maxProcesses: 2            # Max concurrent processes per box (recommended: 1-2)
    debug: false               # Redacted debug logging
    boxes:
      - name: dev-server       # Picker display name -> remote-claude-dev-server
        host: user@<host>      # SSH target or ~/.ssh/config alias
        bridge: true           # Default true; set false on untrusted hosts
        # command: ''          # Optional: override the claude path on this host
        # oauthToken: ''       # Optional: leave empty to use the host's own ~/.claude login
        # models: []           # Optional: custom model IDs (empty = probe automatically)
```

---

## Troubleshooting

### A new session fails with "invalid API key" / `AUTH`

**Claude Code on the remote host has no valid login**; this is unrelated to DSH API keys. On the remote host:

```bash
claude auth status
claude auth login     # sign in again
```

**Cause**: The access token from `claude auth login` lasts about 8 hours and Claude Code refreshes it automatically. When a refresh is rejected, Claude Code clears the tokens in `~/.claude/.credentials.json`, and every turn fails with AUTH until you sign in again.

**Changed in 0.3.5**: Testing with Claude Code 2.1.346 showed that a model probe also triggers the refresh, and that the CLI returns the model list before the refresh finishes. Versions up to 0.3.4 ended the probe as soon as the list arrived, which could interrupt the refresh and lose the new tokens. Probes are now skipped when the login is about to expire, leaving the refresh to a normal turn. If **Probe latest models now** reports `model probe skipped`, send a message first and probe again.

**What the plugin cannot prevent**: the remote network or proxy dropping during a refresh, an exit IP in a region Claude does not support, cancelling a turn or quitting DSH mid-refresh, and a separately started `claude` on the remote host refreshing at the same time.

### Is `oauthToken` required?

No. Use either option:

| | Empty (default) | Long-lived token |
|---|---|---|
| Login used | The remote host's `~/.claude` | A token from `claude setup-token` |
| Automatic refresh | Required; can hit the problem above | Not needed |
| Trade-off | Sign in again if the login is lost | Stored in plain text on this machine; replace it when it expires |

A long-lived token is recommended if the login keeps getting lost:

1. Run `ssh -t user@<host> claude setup-token` in a local terminal, authorize, and copy the token.
2. Set it as `oauthToken` for that box in `~/.dsh/profiles/desktop/cordis.patch.yml`, aligned with `bridge`. The token must be one unbroken line.
3. Fully quit and restart DSH Desktop.

Notes:

- Once you save from the Settings page, `~/.dsh/remote-claude/settings.json` contains the token and **takes precedence over** `cordis.patch.yml`; change the token there.
- Never commit or share a file containing the token. If it leaks, revoke it in your Claude account.
- To return to the remote login, delete `oauthToken` (from both files) and restart DSH.

---

## Development, Testing & Local Installation

Requires **Node.js >= 24** (pure TypeScript ESM, no external bundler required).

```powershell
npm install
npm run typecheck
npm run build
npm test
```

Pack and install into your DSH Desktop profile:

```powershell
npm run build
npm pack

$pnpm = "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.cjs"
node $pnpm --dir "$env:USERPROFILE\.dsh\profiles\desktop" add "file:<repo-path>/dsh-remote-claude-<version>.tgz"
```

Ensure `"dsh-remote-claude"` is listed in `dsh.profile.bundles` in `~/.dsh/profiles/desktop/package.json` and **fully restart DSH Desktop**. To uninstall, run `node $pnpm --dir "$env:USERPROFILE\.dsh\profiles\desktop" remove dsh-remote-claude` and remove the bundle/config entries.
