# Orca macOS Host Setup & Policy

Stock signed zero-fork Orca (`Orca.app`) runs as the sole Layer-3 interactive cockpit alongside `agent-board` (`[interactive_host] kind = "orca"`). T3 Code (`com.syz51.t3code.desktop`, `/Applications/T3 Code (Beta).app`, `~/.t3`) was formally retired and archived to `gdrive-c:archive/t3code-retirement-2026-12-31/` on 2026-12-31.

## Verified macOS Paths (`agents/cockpit-paths.toml`)

- **Transcripts:** `~/Library/Application Support/orca/agy-sessions/*/brain/*/.system_generated/logs/transcript.jsonl`
- **Worktrees:** `~/orca/workspaces`
- **State DBs:**
  - `~/Library/Application Support/orca/profiles/local-default/profile-state.db`
  - `~/Library/Application Support/orca/agent-session-domain.db`
- **Strict Backup Allowlist & Secret Exclusions:**
  - Never wildcard raw `~/Library/Application Support/orca`.
  - Explicitly exclude `~/Library/Application Support/orca/antigravity-accounts/vault` (Keychain-encrypted OAuth vault), `orca-e2ee-keypair.json`, and `agent-session-authority.key`.
  - Only allowlist explicit non-secret JSON metadata files plus crash-consistent `sqlite3 .backup` snapshots.

## Headless Air LaunchAgent (`com.syz51.orca.serve.plist`)

The repo-tracked template lives at [`com.syz51.orca.serve.plist`](com.syz51.orca.serve.plist) and runs `orcad` bound strictly to Air's Tailscale IP (`--port 6768 --bind <air-ts-ip> --pairing-address <air-ts-ip> --refuse-public --supervise`, `ORCA_SERVE_RUNTIME=orcad`, and **no** `--grant-desktop-control`).

Render, validate (both `xmllint --noout` and `plutil -lint`), and install without touching `com.syz51.t3code.desktop.plist`:

```sh
# Dry-run preview + strict XML/plist validation
uv run --no-project --python 3.11 python -B orca/orca_host.py render-plist --bind <air-ts-ip> --dry-run

# Atomic install + clean launchctl reload on headless Air
uv run --no-project --python 3.11 python -B orca/orca_host.py install-serve --bind <air-ts-ip>

# Clean restart (reaps any wedged orcad PIDs before bootstrapping, preserves PTY daemon)
uv run --no-project --python 3.11 python -B orca/orca_host.py restart-serve

# Detect / reap orphaned (ppid=1) or Squirrel-staged Orca child processes after auto-updates
uv run --no-project --python 3.11 python -B orca/orca_host.py check-orphans
uv run --no-project --python 3.11 python -B orca/orca_host.py reap-orphans --dry-run

# Audit unhidden local repos for deleted paths and saved remote environments for stale IPs
uv run --no-project --python 3.11 python -B orca/orca_host.py check-repos
uv run --no-project --python 3.11 python -B orca/orca_host.py check-environments

# Install and verify the ~/.local/bin/orca CLI wrapper (avoids macOS AppBundles TCC stalls)
uv run --no-project --python 3.11 python -B orca/orca_host.py install-cli
uv run --no-project --python 3.11 python -B orca/orca_host.py check-cli
```

### Local CLI Wrapper (`orca/bin/orca`) & macOS TCC Stall Mitigation

Do **not** symlink `~/.local/bin/orca` directly to `/Applications/Orca.app/Contents/Resources/bin/orca`. Direct `execve` of a `#!/usr/bin/env bash` script inside an `.app` bundle triggers macOS `kTCCServiceSystemPolicyAppBundles` kernel Sandbox approval upcalls on the launcher and its child processes (`dirname`, `readlink`, `Orca Agents`, and `/bin/sh` inside `orca plugin test`). On a headless Mac, if an unanswered `UserNotificationCenter` modal dialog (such as a Desktop folder TCC prompt) wedges SIP-protected user `tccd` in `CFUserNotificationReceiveResponse`, every approval upcall stalls for the 5.0s kernel Sandbox watchdog — turning `orca --version` into ~32–35s wall time and causing 5000ms `/bin/sh` timeouts in `orca plugin test`.

`orca/bin/orca` (managed by `config-sync` at `~/.local/bin/orca` whenever `Orca.app` is installed, and installed directly with `orca_host.py install-cli`) invokes `Orca.app/Contents/Resources/bin/orca` through `/bin/bash` instead of direct `.app` shebang `execve`, preserving `Orca.app` auto-updates and `ORCA_CLI_COMMAND` handoffs while keeping `orca --version` <100ms and `orca plugin test` fast even if `tccd` is blocked. Run `orca_host.py check-cli` (or `--strict-tcc`) to verify wrapper wiring, CLI latency, and whether user `tccd` has a thread pile-up behind an open `UserNotificationCenter` prompt.

### Retention & Stale Updater Cleanup (`disk-alert` Daily Maintenance)

`agents/cockpit-paths.toml` declares `lsof_guard = true` retention roots for Orca (`~/orca/workspaces` idle >= 48h, `~/Library/Application Support/orca/agent-session-attachments` >= 30d, `~/Library/Application Support/orca/chat-scratch` >= 14d), while keeping `agy-sessions/` transcripts preserved (`deleteAgentTranscriptsWithWorkspace = false`). `disk-alert/disk_space_alert.py daily` also runs `sweep_orca_updater_cache` to remove stale Squirrel `.zip`/`.blockmap` archives from `~/Library/Caches/orca-updater/` once the cached version is already installed (or abandoned >= 7d) and no updater handles are open.

### Retired T3 Code (`com.syz51.t3code.desktop`)

T3 Code was formally retired on 2026-12-31:

- `com.syz51.t3code.desktop` has been unloaded and removed on Air, and `t3` is set to `enabled = false` in `agents/cockpit-paths.toml`.
- Historical threads, scrubbed `statev2.sqlite`, Antigravity transcripts, attachments, settings/logs, and stranded worktree diffs from both Macs are permanently archived at `gdrive-c:archive/t3code-retirement-2026-12-31/`.

### Clean Restarts (`ExitTimeOut`, `AbandonProcessGroup`, and `restart-serve`)

`com.syz51.orca.serve.plist` sets `ExitTimeOut = 90` and `AbandonProcessGroup = false`:

- `orcad-server.js` allows up to 15s for graceful `SIGTERM` teardown, and `orca serve --supervise` waits 35s (`SERVE_CHILD_FORCE_KILL_GRACE_MS`) before escalating to `SIGKILL`. Without `ExitTimeOut`, macOS `launchd` defaults to a 5s exit timeout and `SIGKILL`s the supervisor before it can reap a wedged `orcad-server.js`, leaving the old PID holding `orcad.lock` so subsequent `orca repo add` calls fail with `remote_runtime_unavailable`.
- `AbandonProcessGroup = false` lets `launchd` clean up any remaining processes in the supervisor's process group (`orcad-server.js` and `browser-sidecar-profile`) on exit while leaving the persistent terminal PTY daemon (`daemon-entry.js`, which runs in its own session) untouched so active terminals survive restarts.
- Prefer `orca_host.py restart-serve` over raw `launchctl kickstart -k`: it runs `launchctl bootout`, escalates `SIGTERM` -> `SIGKILL` on any lingering supervisor/`orcad-server.js`/sidecar PIDs (never touching `daemon-entry.js`), clears stale `serve-supervisor-brake.json`, runs `launchctl bootstrap`, and verifies `orca status --environment local --json` reports `ready` with a single live `orcad` PID.

### Headless `orcad` Plugin Service Limitation & Verification Fallback

Air's `com.syz51.orca.serve` intentionally runs `ORCA_SERVE_RUNTIME=orcad` for unattended headless serving with a persistent PTY daemon. Upstream `orcad-server.js` does **not** initialize `PluginService` (never calls `setPluginServiceForRpc`) and reports `desktopWindowStatus = "blocked"` with `remoteUpdateSupport.installMode = "unsupported-headless-serve"`. Consequently:

- Host-RPC plugin commands against local `orcad` (`orca plugin list`, `orca plugin shot`, `orca plugin open`, `orca plugin dev load`, `orca plugin system on/off`) fail with `runtime_error: "Plugin service is not available on this runtime"`. Even in Electron, `plugins.open` and `plugins.shot` require an interactive desktop Orca window (`Showing plugin panels is only available in the Orca desktop app`).
- **Do not** restart `com.syz51.orca.serve` or switch Air off `ORCA_SERVE_RUNTIME=orcad` to work around this error.
- **Check capability before calling host-RPC plugin commands:**

```sh
uv run --no-project --python 3.11 python -B orca/orca_host.py check-plugin-runtime --json
# Gate scripts that require live PluginService or panel shots:
uv run --no-project --python 3.11 python -B orca/orca_host.py check-plugin-runtime --require-panel-shot
```

- **Fallback workflow on headless Air (`plugin_service_available: false`):**
  1. Run offline plugin CLI checks locally (these do not require `PluginService`): `orca plugin types .`, `orca plugin validate . --json`, `orca plugin check . --json`, `orca plugin inspect . --json`, `orca plugin test . --json` (or `bun run verify` in plugin repos).
  2. Use `headless-browser` (Playwright / headless Chromium) for local dark/light visual UI verification.
  3. When live desktop `PluginService` or `orca plugin shot` is specifically needed, target a reachable interactive desktop Orca host (for example Pro via `--environment <desktop-host>` when paired and online).

## Sidecar-Safe Settings & Hook Guardrails

Orca on macOS stores settings in SQLite `profile-state.db` (plus optional `/Library/Managed Preferences/com.stablyai.orca.plist`), not `~/.orca/settings.json`. On headless `orcad` hosts, Orca also spawns a hidden Electron sidecar under `~/Library/Application Support/orca/browser-sidecar-profile` with its own `profile-state.db` that defaults `agentStatusHooksEnabled = true`.

Because Orca only removes injected hook blocks on a `true -> false` transition, always disable hooks through the CLI on **both** profiles:

```sh
uv run --no-project --python 3.11 python -B orca/orca_host.py disable-hooks
uv run --no-project --python 3.11 python -B orca/orca_host.py check-hooks
```

### Pro & Air Parity Policy

Verify all required settings on both Pro and Air (read-only):

```sh
uv run --no-project --python 3.11 python -B orca/orca_host.py check-settings
```

Required parity values:

| Setting | Required Value | Purpose |
| --- | --- | --- |
| `agentStatusHooksEnabled` (default + sidecar) | `false` | Prevents mutating tracked `~/.config/gemini/hooks.json` with per-user paths |
| `defaultTuiAgent` | `"antigravity"` | Gemini 4 Neon via Antigravity only |
| `disabledTuiAgents` | includes `claude`, `claude-agent-teams`, `openclaude`, `codex`, `cursor`, `muse`, `dsh` | Blocks non-Antigravity CLIs |
| `botsEnabled` | `false` | Prevents unsolicited bot overlap with `agent-desktop` Copilot |
| `antigravityServerAutoUpdateEnabled` | `false` | Keeps `agy` runtime pinned across Pro & Air |
| `refreshLocalBaseRefOnWorktreeCreate` | `true` | Keeps new worktrees current with base ref |
| `keepComputerAwakeWhileAgentsRun` | `true` | Prevents sleep mid-turn |
| `deleteAgentTranscriptsWithWorkspace` / `deleteChatHistoryWithWorkspace` / `deleteOrcaChatsWithWorkspace` | `false` | Preserves transcripts and chat history on workspace cleanup |
| `telemetry.optedIn` (or Managed Prefs `disableTelemetry`) | `false` (or `true`) | Telemetry opt-out |
| `automaticAccountSwitching` | `false` (or unset) | Protects shared `agy` Keychain login used by headless `acp_runner` workers |

## Worktree Shims (`orca.yaml`) & `agent-board` Switchover

Add a minimal 3-line `orca.yaml` shim **only** to repositories that already have `scripts/init_worktree.sh` (`investment`, `hilbert-polya`):

```yaml
# hilbert-polya/orca.yaml
scripts:
  setup: bash scripts/init_worktree.sh --fast
```

```yaml
# investment/orca.yaml
scripts:
  setup: bash scripts/init_worktree.sh
```

Switch `agent-board` on each Mac when ready by adding to `~/.local/share/agent-board/config.toml`:

```toml
[interactive_host]
kind = "orca"
```

## Bots `SOUL.md` Anti-Collision Policy

Orca Bots stay disabled (`botsEnabled = false`) by default on Pro and Air. If a Bot is ever enabled explicitly on a host:

1. **Complementary local DM / Workspace scope only:** use Bots only for lightweight local workspace notes, status reads, or private owner DMs inside Orca.
2. **Never duplicate `agent-desktop` Copilot or board automation:** do not mirror `agent-desktop` Spotlight HUD, Telegram/Slack ask notifications, `board watch` dispatch, or scheduled fleet jobs into Orca Bots.
3. **Owner-only access:** set **`Who can ask`** to **owner-only**; never open a Bot to shared channels, external users, or unattended webhooks.
4. **No board-state mutation:** a Bot's `SOUL.md` must never claim/close board tasks, modify leases, answer `ask_user` prompts, or run destructive/deploy commands outside normal `agent-board` workflows.
