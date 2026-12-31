# Skills Catalog

Canonical global skills dir (Air & Pro): **`~/.gemini/config/skills/`** (Antigravity auto-discovers global `<name>/SKILL.md` there and project skills in `<repo>/.agents/skills/<name>/SKILL.md`).

## Global Skills (7 — `~/.gemini/config/skills/`, source `~/.config/agents/skills/<name>`)

| Skill | Canonical Path | Use When | Helper |
| --- | --- | --- | --- |
| `cheat-sheets` | `~/.gemini/config/skills/cheat-sheets` | Overview of an unfamiliar/legacy tool or notation table (ASCII, LaTeX, regex, math). | `bun ~/.config/agents/skills/cheat-sheets/scripts/cheatsheets.ts` |
| `diff-review` | `~/.gemini/config/skills/diff-review` | Read-only git diff review returning typed JSON findings (`origin/main...<SHA>`). | — |
| `full-stop` | `~/.gemini/config/skills/full-stop` | Finish work and hold its PR as a draft for owner merge ("full stop"). | `gh pr create --draft` |
| `headless-browser` | `~/.gemini/config/skills/headless-browser` | Headless Chromium screenshots, scripted clicks/typing, console/network checks. | `bun ~/.config/agents/skills/headless-browser/scripts/browse.ts` |
| `project-bootstrap` | `~/.gemini/config/skills/project-bootstrap` | Bootstrap a new repo, subsystem, or eval/climb loop (Day-0 `$0` oracle, archetypes, SHA-pinned CI, worktree sync, two-tier hygiene). | `bun ~/.config/agents/factory/cli.js init` |
| `ui-climb` | `~/.gemini/config/skills/ui-climb` | UI Hill-Climb v2: Playwright UX physics floor, journey filmstrips, binary job checks, 2-pass swapped A/B (`ui-climb.json`, `ui-brief.md`). | `bun ~/.config/agents/factory/cli.js ui` |
| `work-stages` | `~/.gemini/config/skills/work-stages` | Structure non-trivial work into stages (`explore`..`verify`) with exit evidence and board records. | — |

## Toolchain-Bundled Skills (linked into `~/.gemini/config/skills/` when installed)

| Skill | Canonical Path | Source / Target | Use When |
| --- | --- | --- | --- |
| `blood` | `~/.gemini/config/skills/blood` | `~/.blood/default/share/skill` | `.blood` files, `package.blood`/`workspace.blood`, Blood stores, or Blood compiler using bundled `std.sig`/`pkg.sig`. |
| `research-factory` | `~/.gemini/config/skills/research-factory` | `~/.local/share/research-factory/skill/research-factory` (or `~/Developer/research-factory/skill/research-factory`) | Research archive workflow (`lab brief`, `papers`, `claimcheck`, `lab check --new-only`, `lab evaluate`). |

## Project-Scoped Skills (auto-discovered in workspaces)

| Skill | Workspace Path | Repo | Purpose |
| --- | --- | --- | --- |
| `research-factory` | `.agents/skills/research-factory` | `guwen`, `masters` | Research archive workflow (`lab brief`, `papers`, `claimcheck`, `lab check --new-only`). |
| `solid-2-site` | `.agents/skills/solid-2-site` | `syz51/riemann` | Solid 2.0 site conventions and checks. |
| `contribution-triage` | `.agents/skills/contribution-triage` | `syz51/t3code` | Triaging external issues and PRs. |
| `test-t3-app` | `.agents/skills/test-t3-app` | `syz51/t3code` | Web/desktop testing with `Replay (dev)` provider. |
| `test-t3-mobile` | `.agents/skills/test-t3-mobile` | `syz51/t3code` | Mobile testing with cached dev clients (`vp run mobile:install`). |
| `tuios` | `skills/tuios/SKILL.md` (`tuios --skill`) | `syz51/tuios` | Driving panes, sessions, fleets, and MCP in a TUIOS daemon. |

## Built-in Antigravity Skills

Mounted automatically (not in `~/.gemini/config/skills/`): `agy-customizations` (customization ref), `antigravity-guide` (CLI/IDE/SDK guide), `run-workflow` (Python multi-agent `run_workflow`), `swarm_pane`/`swarm_monitor` (active `/swarm` only).

## Gemini App Skills (uploaded to Gemini Web / Mobile / Desktop)

Not symlinked into `~/.gemini/config/skills/`:

| Skill | Repo Path | Transport | Purpose |
| --- | --- | --- | --- |
| `board-ops` | `gemini/skills/board-ops/SKILL.md` (live copy: `~/.config/local/skills/board-ops/SKILL.md`) | Cloud MCP (`https://<your-board-mcp-host>/mcp`) | 24/7 fleet ops, `board-feedback` triage, non-code research/planning, backlog grooming, digests (Gemini Ultra pool). See `gemini/docs/gemini-board-workflow.md`. |

## Exposure & Sync Health

- `config-sync` (`~/.config/config-sync/config_sync.py check`, every 30m) verifies the 7 dotfiles skill links and `~/.gemini/config/{GEMINI.md,SKILLS_CATALOG.md,hooks.json}`, reconciles `mcp_config.json` (symlink or `0600` regular file keeping host-local entries like `t3-code`), and manages optional `blood` / `research-factory` links when installed.
- Bootstrap/repair symlinks on a Mac (preserving a regular `mcp_config.json`):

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
