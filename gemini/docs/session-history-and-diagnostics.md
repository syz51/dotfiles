# Session History & Fleet Diagnostics Reference

These rules are part of the global instructions (`~/.gemini/config/GEMINI.md`, Workflow section) and have the same force. Read this file whenever you need to inspect past sessions or fleet runs—especially inside Orca or any non-T3 cockpit where `t3_thread_*` MCP tools are absent.

## Canonical Transcript Registry (`cockpit-paths.toml`)

`~/.config/agents/cockpit-paths.toml` (merged with optional host-local overlay `~/.local/state/agents/cockpit-paths.local.toml`) is the single source of truth for all four local transcript sources:

| Source | Registry entry | Transcript glob |
| --- | --- | --- |
| `t3` (historical T3 Code) | `[[cockpits]] id = "t3"` | `~/.t3/userdata/providers/antigravity/*/antigravity-acp/brain/*/.system_generated/logs/transcript.jsonl` |
| `orca` (Orca cockpit) | `[[cockpits]] id = "orca"` | `~/Library/Application Support/orca/agy-sessions/*/brain/*/.system_generated/logs/transcript.jsonl` |
| `agy-cli` (standalone & scheduled `agy`) | `[core]` | `~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript.jsonl` |
| `board` (autopilot ACP workers) | `[core]` | `~/.local/share/agent-board/state/transcripts/**/*.jsonl` |

- Antigravity brain sessions (`t3`, `orca`, `agy-cli`) write compact `transcript.jsonl` plus a lossless sibling `transcript_full.jsonl` when present. Start with `transcript.jsonl`, and inspect only the specific lines you need from `transcript_full.jsonl` when `truncated_fields` omits details.
- Host-local toggles (for example setting `enabled = false` on `t3` or `orca` on a host) belong in `~/.local/state/agents/cockpit-paths.local.toml` rather than editing tracked dotfiles.

## Unified Diagnostic Toolset

Use the read-only CLI tools below instead of ad-hoc filesystem greps or opening raw cockpit databases:

- **`session-search`** (`~/.config/agents/bin/session-search`, symlinked at `~/.local/bin/session-search`):
  - Read-only discovery and search across enabled `t3`, `orca`, `agy-cli`, and `board` transcripts from `cockpit-paths.toml` + `cockpit-paths.local.toml`.
  - Common invocations:
    - `session-search --limit 15` (list recent sessions across all enabled sources)
    - `session-search "<keyword>" --source t3,orca --since 7d` (keyword search with source & recency filter)
    - `session-search --project dotfiles --source board --json` (machine-readable output with `session_id`, `source`, `timestamp`, `cwd`, `project`, `snippet`, `transcript_path`, and `transcript_full_path`)
    - Add `--full` to also scan `transcript_full.jsonl` when compact transcripts have no match.
- **`orca search`**:
  - Full-text indexed search across Orca sessions on the selected host: `orca search "<query>" [--path <dir>] [--since <iso>] [--limit <n>] [--sort relevance|newest] [--json]` (check index health with `orca search --index-status`).
- **`agentprof`**:
  - Session profiling for time, tokens, cost, and wasteful patterns across Antigravity/T3/Orca/Codex sessions:
    `COCKPIT_PATHS_CONFIG=~/.config/agents/cockpit-paths.toml agentprof scan --project <dir> --out <out-dir>` (or `--cockpit-paths ~/.config/agents/cockpit-paths.toml`), followed by `agentprof report <out-dir>`.
- **`agent-schedule inspect`**:
  - Audit scheduled `agy-run` job runs with lossless transcripts and metadata:
    `agent-schedule inspect <job-id> [--run <run-id>] [--compact] [--no-thinking] [--json]`.
- **`board runs` / `board logs` / `board stats`**:
  - `board runs [--board <name>] [--task <id>] [--kind <kind>] [--state <state>] [--active] [--json]`: list unified managed and interactive runs across devices.
  - `board logs <run-id> [--transcript] [--limit <n>] [-f] [--json]`: inspect structured run events or coalesced ACP transcripts (automatically fetches archived `transcript_uri` via `storagectl get` when absent locally).
  - `board stats [--days <n>] [--scheduler [--board <name>]]`: inspect feedback-loop counts and scheduler telemetry.

## Off-Limits Paths (Read-Only & Secret Guardrails)

- **Never open, copy, or read raw cockpit state DBs** into LLM context: `~/.t3/userdata/statev2.sqlite`, Orca's `~/Library/Application Support/orca/profiles/local-default/profile-state.db`, `~/Library/Application Support/orca/agent-session-domain.db`, `~/Library/Application Support/orca/orchestration.db`, or their `-wal`/`-shm` files. Use `session-search`, `orca search`, `agentprof`, and `board` instead.
- **Never read `[core] exclude_paths` from `cockpit-paths.toml`** (`~/.local/state/agent-board/secrets`, `~/Library/Application Support/orca/antigravity-accounts/vault`, `~/Library/Application Support/orca/orca-e2ee-keypair.json`, `~/Library/Application Support/orca/agent-session-authority.key`). Both `agents/hooks/guard-file-reads.js` and `session-search` enforce these exclusions (including across symlinks).
