# Dotfiles

Personal configuration for a macOS development environment, stored in `~/.config`.
The repository tracks selected application settings and scripts; local credentials,
runtime data, and machine overrides stay outside the tracked configuration.

See [SETUP.md](SETUP.md) for prerequisites, installation, shell integration,
terminal behavior, and verification commands. Adopt only the components you need;
there is no repository-wide installer.

## Contents

| Path                     | Purpose                                                                          |
| ------------------------ | -------------------------------------------------------------------------------- |
| `shell/`                 | Zsh startup installer, cached init scripts and completions, with tests.          |
| `rex/`                   | Rex Lua configuration starter, Catppuccin Frappe theme, and tests.               |
| `nvim/`                  | Lean Neovim 0.12+ configuration (standalone `lazy.nvim`, native LSP, Snacks, Blink, Conform, minimal Noice) and tests. |
| `mpv/`                   | Playback settings, uosc controls, thumbfast thumbnails, and bundled assets.      |
| `gemini/`                | Antigravity / Gemini 4 Neon instructions, hooks adapter, MCP config, `agy-run` and `gnotebook`. |
| `codex/`                 | Codex defaults (`AGENTS.md`), hooks, keybindings, and example configuration.     |
| `agents/`                | Harness-neutral shared Bash/MCP guards, six dotfiles-owned skills, CLI helpers, docs, and tests. |
| `agents/factory/`        | Metrics, scoring, proposals, benchmarks, audit and friction capture for the setup. |
| `agent-board/`           | Host `[telemetry]` and `[schedules]` example snippet (`telemetry-schedules.example.toml`). |
| `t3code/`                | T3 Code routines that settle idle subagent threads, prune finished branches, and sweep Dependabot PRs. |
| `disk-alert/`            | A LaunchAgent that alerts through macOS notifications and board/Telegram when free disk space or memory runs low. |
| `config-sync/`           | A LaunchAgent that fast-forwards each Mac's checkout to main and reports blockers. |
| `fleet-profiler/`        | A zero-token daily LaunchAgent that profiles board, T3, and host health into compact digests. |
| `cargo/` & `kache/`      | User-wide Cargo and Kache settings that shrink Rust builds and cache artifacts.  |
| `git/`                   | Shared Git ignore patterns (global settings are inlined in `~/.gitconfig`).      |
| `setups.toml`            | Every setup on both Macs, with its owner, for routing agents' friction reports.  |
| `AGENTS.md`              | Repository instructions for coding agents.                                       |

Original contributions are [MIT licensed](LICENSE). Bundled and adapted code
retains its upstream terms; see [third-party notices](THIRD_PARTY_NOTICES.md).
