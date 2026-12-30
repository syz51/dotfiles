# Skills Catalog

Single canonical directory for global skills on every Mac (Air and Pro): **`~/.gemini/config/skills/`**.

Antigravity discovers global skills from `~/.gemini/config/skills/<name>/SKILL.md` and project-scoped skills automatically from `<repo>/.agents/skills/<name>/SKILL.md`.

## Global Skills (7 total — `~/.gemini/config/skills/`)

| Skill | Canonical Path | Source / Owner | Use When | Helper Script / Command |
| --- | --- | --- | --- | --- |
| `cheat-sheets` | `~/.gemini/config/skills/cheat-sheets` | `syz51/dotfiles` (`~/.config/agents/skills/cheat-sheets`) | Quick overview of an unfamiliar/legacy tool or notation table (ASCII, LaTeX, regex, math). | `bun ~/.config/agents/skills/cheat-sheets/scripts/cheatsheets.ts` |
| `diff-review` | `~/.gemini/config/skills/diff-review` | `syz51/dotfiles` (`~/.config/agents/skills/diff-review`) | Structured read-only git diff review returning typed JSON findings (`origin/main...<SHA>`). | — |
| `full-stop` | `~/.gemini/config/skills/full-stop` | `syz51/dotfiles` (`~/.config/agents/skills/full-stop`) | Finishing work and holding its PR as a draft for the owner's merge ("full stop"). | `gh pr create --draft` |
| `headless-browser` | `~/.gemini/config/skills/headless-browser` | `syz51/dotfiles` (`~/.config/agents/skills/headless-browser`) | Headless Chromium screenshots, scripted clicks/typing, and console/network error checks. | `bun ~/.config/agents/skills/headless-browser/scripts/browse.ts` |
| `project-bootstrap` | `~/.gemini/config/skills/project-bootstrap` | `syz51/dotfiles` (`~/.config/agents/skills/project-bootstrap`) | Bootstrapping a new repo, subsystem, or eval/climb loop (Day-0 `$0` oracle, 7 archetypes / 10 profiles, SHA-pinned CI, worktree sync, two-tier public hygiene). | `bun ~/.config/agents/factory/cli.js init` |
| `ui-climb` | `~/.gemini/config/skills/ui-climb` | `syz51/dotfiles` (`~/.config/agents/skills/ui-climb`) | UI Hill-Climb v2: Playwright UX physics floor, multi-step journey filmstrips, binary screen-job checks, and 2-pass swapped pairwise A/B (`ui-climb.json`, `ui-brief.md`). | `bun ~/.config/agents/factory/cli.js ui` |
| `work-stages` | `~/.gemini/config/skills/work-stages` | `syz51/dotfiles` (`~/.config/agents/skills/work-stages`) | Structuring non-trivial work into stages (`explore`, `research`, `design`, `plan`, `build`, `verify`) with clear exit evidence and board records. | — |

## Toolchain-Bundled Skills (linked into `~/.gemini/config/skills/` when installed)

| Skill | Canonical Path | Source / Target | Use When |
| --- | --- | --- | --- |
| `blood` | `~/.gemini/config/skills/blood` | Local Blood toolchain (`~/.blood/default/share/skill`) | Working on `.blood` files, `package.blood` / `workspace.blood`, Blood stores, or the Blood compiler using the offline bundled skill and `std.sig` / `pkg.sig` index without fetching docs from GitHub. |
| `research-factory` | `~/.gemini/config/skills/research-factory` | Local `research-factory` share/checkout (`~/.local/share/research-factory/skill/research-factory`, `~/.local/share/research-factory/skill`, or `~/Developer/research-factory/skill/research-factory`) | Research archive session workflow (`lab brief`, `papers`, `claimcheck`, `lab check --new-only`, `lab evaluate`). |

## Project-Scoped Skills (auto-discovered inside their workspaces)

| Skill | Workspace Path | Repository | Purpose |
| --- | --- | --- | --- |
| `research-factory` | `.agents/skills/research-factory` | `guwen`, `masters` (source: `syz51/research-factory`) | Research archive session workflow (`lab brief`, `papers`, `claimcheck`, `lab check --new-only`). |
| `solid-2-site` | `.agents/skills/solid-2-site` | `syz51/riemann` | Solid 2.0 site conventions and checks for the Riemann repo. |
| `contribution-triage` | `.agents/skills/contribution-triage` | `syz51/t3code` | Triaging external issues and PRs in T3 Code. |
| `test-t3-app` | `.agents/skills/test-t3-app` | `syz51/t3code` | Integrated web/desktop testing in T3 Code using the `Replay (dev)` provider. |
| `test-t3-mobile` | `.agents/skills/test-t3-mobile` | `syz51/t3code` | Integrated mobile testing in T3 Code using cached native dev clients (`vp run mobile:install`). |
| `tuios` | `skills/tuios/SKILL.md` (embedded via `tuios --skill`) | `syz51/tuios` | Driving panes, sessions, fleets, and MCP inside a running TUIOS daemon. |

## Built-in Antigravity Skills

Bundled by Antigravity itself (mounted automatically, not stored in `~/.gemini/config/skills/`):

- `agy-customizations`: Antigravity rules, skills, plugins, hooks, and MCP customization reference.
- `antigravity-guide`: Antigravity CLI (`agy`), IDE, SDK, and configuration guide.
- `run-workflow`: Dynamic Python multi-agent workflow orchestration via `run_workflow`.
- `swarm_pane` / `swarm_monitor`: Swarm coordinator/monitor skills (only for active `/swarm` sessions).

## Gemini App Skills (uploaded to Gemini Web / Mobile / Desktop)

Packaged in `gemini/skills/` for upload to the Gemini App `技能` tab (not symlinked into `~/.gemini/config/skills/`):

| Skill | Repo Path | Transport | Purpose |
| --- | --- | --- | --- |
| `board-ops` | `gemini/skills/board-ops/SKILL.md` (template; live host copy in `~/.config/local/skills/board-ops/SKILL.md` when present) | Cloud MCP (`https://<your-board-mcp-host>/mcp`) | 24/7 mobile/web fleet ops, `board-feedback` triage, non-code research/planning, backlog grooming, and scheduled digests on the separate Gemini Ultra pool. See `gemini/docs/gemini-board-workflow.md`. |

## Exposure & Sync Health

- **Dotfiles skills (7)** and `~/.gemini/config/{GEMINI.md,SKILLS_CATALOG.md,hooks.json}` are verified as symlinks every 30 minutes by `config-sync` (`~/.config/config-sync/config_sync.py check`); `~/.gemini/config/mcp_config.json` is reconciled as either a symlink or a `0600` regular JSON file so tracked `mcpServers` additions, updates, and removals propagate while host-local entries such as `t3-code` stay intact. When the local Blood toolchain or `research-factory` ships its bundled `SKILL.md`, `config-sync` also reconciles `~/.gemini/config/skills/blood` and `~/.gemini/config/skills/research-factory` (creating or repairing managed links when `~/.config` is clean on `main`, pruning stale links when uninstalled, and reporting copies or wrong links without overwriting them).
- To repair or bootstrap all 7 dotfiles global symlinks (plus optional local `blood` / `research-factory` skills when installed) on a Mac (preserving an existing regular `mcp_config.json` with host-local entries):

```sh
mkdir -p ~/.gemini/config/skills
for s in GEMINI.md SKILLS_CATALOG.md hooks.json; do
  ln -sfn ~/.config/gemini/$s ~/.gemini/config/$s
done
[ -f ~/.gemini/config/mcp_config.json ] && [ ! -L ~/.gemini/config/mcp_config.json ] || \
  ln -sfn ~/.config/gemini/mcp_config.json ~/.gemini/config/mcp_config.json
for s in cheat-sheets diff-review full-stop headless-browser project-bootstrap ui-climb work-stages; do
  ln -sfn ~/.config/agents/skills/$s ~/.gemini/config/skills/$s
done
[ -f ~/.blood/default/share/skill/SKILL.md ] && \
  ln -sfn ~/.blood/default/share/skill ~/.gemini/config/skills/blood
```
