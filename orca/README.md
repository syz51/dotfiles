# Orca macOS Host Setup & Policy

Stock signed zero-fork Orca (`Orca.app`) runs as the Layer-3 interactive cockpit alongside `agent-board` (`[interactive_host] kind = "orca"`), keeping `com.syz51.t3code.desktop` untouched until T3 Code is explicitly retired.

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

# Atomic install + launchctl reload on headless Air
uv run --no-project --python 3.11 python -B orca/orca_host.py install-serve --bind <air-ts-ip>
```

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
