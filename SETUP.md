# Setup

These dotfiles target macOS and zsh. The terminal scripts expect their directories
at `~/.config`, even when copied from a checkout elsewhere. Install only the
applications you intend to use.

## Install selected configuration

Back up each existing application directory before replacing it. Keep the backup
outside this checkout and check that your chosen backup destination does not
already exist. Copy or symlink individual directories into `~/.config`; do not
replace an existing `~/.config` wholesale. Review scripts before running them.
There is no repository-wide installer or complete dependency manifest.

| Component | Prerequisites |
| --- | --- |
| Terminal | Rex (`Rex.app`) and zsh. |
| Neovim | Neovim 0.12+, Git, `ripgrep`, `fd`, and `tree-sitter-cli` (via Homebrew). Run `:TSSync` and `:MasonSync` after first launch to install curated parsers and editor-only LSPs/formatters. |
| mpv | mpv; the uosc and thumbfast scripts and their bundled assets are included. |
| Agent tools | Antigravity / Gemini 4 Neon (`gemini/`) and Codex (`codex/`) with harness-neutral shared hooks, skills, binaries, factory, and tests under `agents/`. Review settings, permissions, and hooks before enabling them; the tracked hooks invoke `~/.atuin/bin/atuin`, `~/.bun/bin/bun`, `gemini/hooks/run-hook.js` (wrapping `agents/hooks/*.js`), and, through `agents/hooks/board-hook.sh` and `agents/hooks/open-items.js` when installed, `~/.cargo/bin/board` (see [Work board](#work-board)). |
| Tests | Bun, uv, and Python 3.11 or newer. |

## Keep both Macs in sync

Use `main` from `git@github.com:syz51/dotfiles.git` on both Macs. Before editing,
check for local changes, then update a clean checkout:

```sh
cd ~/.config
git status --short --branch
git pull --ff-only origin main
```

Commit shared changes and push them with `git push origin main` before switching
Macs. If both Macs have new commits, commit any unfinished work, fetch with
`git fetch origin`, then combine the histories with `git merge origin/main`.
Resolve any conflicts and run the verification checks below before pushing.
The other Mac can then update with the fast-forward command above.

The `com.syz51.config-sync` LaunchAgent does that update every 30 minutes on each Mac,
so a merge reaches both within the hour. `config-sync/config_sync.py check` fetches
`origin/main` and fast-forwards the checkout only when it is on `main` with no tracked
changes and no commits of its own; it never stashes, resets or merges. Otherwise it leaves
the checkout as it is and files one Feedback report about `config-sync` per distinct set of
problems: off `main`, tracked changes, diverged, a fast-forward that failed (an untracked
file in the way, say), a failed `headless-browser` setup, a `gemini-mcp` config error, a
fetch failing for over 24 hours, or an instruction/launcher link (`~/.gemini/config`,
Codex's `AGENTS.md`, `~/.local/bin` launchers, or `~/.local/bin/tailscale` when
`Tailscale.app` is installed) that is a copy, wrong link, broken link, or missing. Under
`~/.gemini/config`, `GEMINI.md`, `SKILLS_CATALOG.md`, `hooks.json`, the six dotfiles skill
links (pointing to `~/.config/agents/skills/*`), and `~/.local/bin/{agent-schedule,agy-run,gnotebook,gnotebook-monitor,deck-view,no-session-env,session-search,vp,vpr}`
stay verified as symlinks, while `~/.gemini/config/mcp_config.json` accepts either a symlink
to `~/.config/gemini/mcp_config.json` or a `0600` regular JSON file (for example when T3 Code /
Antigravity replaces the symlink to add a host-local `t3-code` relay entry). When it is a
regular file and `~/.config` is clean on `main`, `config-sync` merges tracked `mcpServers`
additions, updates, and removals (tracking synced server names in `state.json` and
bootstrapping from `gemini/mcp_config.json`'s Git history on first run) while preserving
host-local entries without committing them or reporting link drift. When `~/.config` is
clean on `main` and the fetch succeeded, it also checks whether
`agents/skills/headless-browser`'s installed Playwright package and
`chromium-headless-shell` binary match `package.json` and runs
`agents/skills/headless-browser/scripts/setup.sh` if they drifted or are missing. When
`~/.gemini/config` exists and the local Blood toolchain ships
`~/.blood/default/share/skill/SKILL.md`, `config-sync` also reconciles
`~/.gemini/config/skills/blood` -> `~/.blood/default/share/skill` on both macOS and Linux
(creating it or repairing a broken `~/.blood/...` link when clean on `main`, removing a
dangling link if Blood is uninstalled, and reporting copies or wrong links without
clobbering them). A Mac
without the `codex` command (and no `$CODEX_HOME` / `~/.codex`) needs no Codex `AGENTS.md`
link. It uses plain `board feedback` where the installed CLI lacks `--about`, and a macOS
notification when the board is unreachable.
An active process can pause pulls by holding a PID lock under
`~/.local/state/config-sync/locks/*.lock`. While a lock's process is alive, a check skips
the pull and link checks (re-checking after the fetch) and logs the skip. A lock that cannot
be read, with text that is not a PID, a dead PID, or an age over 3 hours (a reused PID) is
stale, and the check removes it.
State is in `~/.local/state/config-sync/state.json`, each pull, report or skip
adds a line to `events.jsonl` there, and launchd writes to `launchd.log`.

To keep additional main checkouts current on a host (such as the board repositories under
`~/Developer` or `~/.t3/projects`), list their paths in the host-local file
`~/.local/state/config-sync/repos.txt` outside this public repository (one path per line;
`~` expands to `$HOME`; blank lines and `#` comments are ignored; override with
`--repos-file`). A missing file means no extra checkouts. For each listed checkout, `check`
resolves its default branch from `origin/HEAD` (falling back to `git ls-remote --symref
origin HEAD`, then `main`/`master`), fetches it, and runs `git merge --ff-only` only when
the checkout is on its default branch with no tracked changes and no local commits.
Untracked files do not block a fast-forward unless Git refuses to overwrite one. Dirty,
diverged, off-branch, missing, non-repository, or 24-hour fetch-failing checkouts are left
unchanged and reported through the same Feedback channel (once per distinct problem set per
checkout), without the instruction-link checks that apply only to `~/.config`.

Install it on each Mac and check it:

```sh
uv run --no-project --python 3.11 python -B ~/.config/config-sync/config_sync.py install
uv run --no-project --python 3.11 python -B ~/.config/config-sync/config_sync.py status
```

`install --dry-run` prints the plist, and `uninstall` unloads and removes it.

Keep credentials and machine-specific settings in ignored local files, including
`rex/local.lua` and `codex/config.toml`; Git does not synchronize them.
Installed applications also need to be installed or updated on each Mac using
the instructions below.

### No Claude on the Pro

Since 2026-11-12 no Claude model runs on the Pro: no Claude Code, Agent SDK or Claude API
call, in a LaunchAgent, a `storagectl run --on pro` job or a local T3 thread. Both Air and
Pro run **Antigravity / Gemini 4 Neon** (`gemini/`) and **Codex** (`codex/`), backed by
harness-neutral shared assets under `agents/`. The Pro keeps this checkout, `config-sync`,
the storage pool and runner, T3 Code (Antigravity), `board watch`,
`disk-space-alert` / `disk-space-daily` (`--low-gb 80 --critical-gb 40`), and the factory
`friction` LaunchAgent (`com.syz51.factory.friction`, running `gemini-4-neon` via `agy-run`
with zero Claude dependency and no `~/.claude` directory). Both Air and Pro run
`com.syz51.factory.friction` with isolated per-host cursors and host-qualified board agent
identities (`script:factory-friction-<host>`), periodically exporting compact host
summary snapshots (no raw transcripts) to `sai:factory/snapshots/` via `storagectl` (¥0/GB
Tailscale). The Air runs `com.syz51.factory.weekly`, which pulls remote host snapshots from
`sai:factory/snapshots/` and aggregates both Air and Pro metrics and scores. The Pro's
earlier Claude data is in `cloud:archive/pro-claude/`.

## Rex

Rex (`Rex.app`) reads `~/.config/rex/init.lua` on the machine running its server.
The tracked [rex/init.lua](rex/init.lua) starts from Rex's defaults and loads an
optional gitignored `rex/local.lua` beside it for machine-specific overrides or
private `rex.host{ ... }` entries.

Expose the bundled `rex` CLI on `PATH` (including for non-interactive SSH
connections) and keep `REX_BIN_DIR` first inside Rex terminals:

```sh
mkdir -p "$HOME/.local/bin"
ln -sfn "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex" "$HOME/.local/bin/rex"
```

Add this near the end of `~/.zshrc`:

```zsh
if [[ -n "${REX_BIN_DIR:-}" ]]; then
  export PATH="$REX_BIN_DIR:$PATH"
fi
```

Install Rex's `xterm-rex` terminfo entry and SSH `TERM` downgrade guard once per
Mac (its generated `rex/ssh_config` and `rex/terminfo-hosts` files are
gitignored):

```sh
rex terminfo setup
rex terminfo status
```

To use a remote Mac's running Rex server as your home and remote host over SSH:

```sh
rex home set ssh://<host-alias> --label <label>
rex hosts add <label> ssh://<host-alias>
```

To match the Catppuccin Frappe theme in Rex for Mac, import
`~/.config/rex/themes/Catppuccin Frappe` via **Settings > Themes > Import Theme**
(or the **Import Theme File** command palette action). If Rex's agent integration
is not needed for dormant Claude Code / Codex configs, run `rex skill remove`
and leave **Settings > Integrations > Coding Agents** off so tracked settings
files stay clean for `config-sync`.

## Shell startup

JavaScript runs on bun only, so `bun run` and `bunx` must not start Node for a tool
whose shebang names `node`. A global bunfig `[run] bun = true` does not cover that, so
add this to `~/.zshenv` on each Mac:

```sh
export BUN_OPTIONS=--bun
```

One exception: `node` may run in a checkout of a repository that
`agents/hooks/node-repos.json` lists, such as T3 Code, whose server needs Node.js. There,
`BUN_OPTIONS=--bun` still makes `bun run` start bun for a script that calls `node`, so run
its scripts with `node` directly or with `BUN_OPTIONS= bun run <script>`.

`~/.zshenv` on each Mac also puts `$HOME/.local/bin`, `$HOME/.bun/bin`, and
`/opt/homebrew/bin` on `PATH` (`export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:$PATH"`),
so non-interactive shells, such as `ssh` commands, find user launchers, `bun`/`bunx`,
and Homebrew tools such as `gh`. Because non-interactive shells do not source `~/.zshrc`'s
`fnm env`, `~/.zshenv` also appends fnm's default `node` bin directory (`aliases/default/bin`)
to `PATH` when `node` is not already reachable, so `#!/usr/bin/env node` tools such as Vite+
(`vp`/`vpr`) and `tsgolint` work in non-interactive shells while interactive shells still
let `fnm env` prepend the project's version and `guard-runtimes` still governs direct `node`
invocations. `~/.zshenv` also appends `$HOME/.blood/bin` to `PATH` when that directory
exists (without duplicating an existing entry), so default non-interactive shells resolve
`blood` on Macs with the Blood toolchain installed.

Projects such as the T3 Code fork run their tasks with Vite+ (`vp` and `vpr`), but no global
Vite+ is installed: its installer needs pnpm or downloads its own Node.js and pnpm. Instead,
`shell/bin/vp` (and its `shell/bin/vpr` symlink, dispatching by `basename "$0"`) runs the
nearest `node_modules/.bin/vp` or `node_modules/.bin/vpr` above the working directory, so
each project runs its own lockfile version. Before `exec`ing the project CLI, `shell/bin/vp`
also appends fnm's default `node` bin to `PATH` when `node` is not already reachable, so
`vp` and `vpr` still work outside zsh or before `~/.zshenv` is updated. A project's `vp` or
`vpr` can start `vp` or `vpr` outside the project, as T3 Code's desktop build tests do in
temporary fixtures. Then the launcher runs the caller's matching CLI beside the `vp`/`vpr`
binary whose absolute path is in an ancestor process's arguments. Otherwise, outside a
project it exits with status 127 and says to run `bun install`. Link both on each Mac:

```sh
ln -sfn ~/.config/shell/bin/vp ~/.local/bin/vp
ln -sfn ~/.config/shell/bin/vpr ~/.local/bin/vpr
```

Tailscale on macOS installs its CLI inside `/Applications/Tailscale.app/Contents/MacOS/Tailscale`,
which is not on `PATH` in non-interactive agent shells (`zsh -c`) or SSH sessions. A direct
symlink into `~/.local/bin/tailscale` crashes on macOS (`Fatal error: The current
bundleIdentifier is unknown to the registry`) because macOS resolves the app bundle from
`argv[0]` without following symlinks. `shell/bin/tailscale` routes to the active daemon:
when a listening `tailscale-proxy` daemon Unix socket is present (default
`/var/run/tailscaled.socket`, override/disable with `TAILSCALE_PROXY_SOCKET`), it `exec`s a
non-shim CLI binary (`TAILSCALE_PROXY_BIN` if set, otherwise `PATH` or Homebrew standard
paths, skipping `Tailscale.app` wrappers such as `/usr/local/bin/tailscale`) with
`--socket=<proxy_socket>` unless the caller already passed a root `--socket` flag; otherwise
it `exec`s the app bundle's binary at its bundle path (checking `/Applications/Tailscale.app`
and `~/Applications/Tailscale.app`, then falling back to any other `tailscale` binary on
`PATH`), and `config-sync` verifies the link whenever `Tailscale.app` is installed. Link it
on each Mac:

```sh
mkdir -p "$HOME/.local/bin"
ln -sfn ~/.config/shell/bin/tailscale ~/.local/bin/tailscale
```

A process that an agent starts from its shell tool can inherit session
variables (`CLAUDECODE`, `CLAUDE_*`, `AI_AGENT`, the hosting app's `T3CODE_*` and
`T3_ACP_MCP_*`, and headless `agy-run`'s `AGY_RUN_ACTIVE`; other `AGY_RUN_*` variables
such as `AGY_RUN_POLICY_FILE` stay kept so policy enforcement cannot be stripped).
`agents/bin/no-session-env` runs its arguments without those variables and keeps the rest
of the environment. Without arguments, it prints the cleaned environment. Put variables
back as with `env`: `no-session-env CLAUDE_CONFIG_DIR=/cfg command`.
`agents/bin/session-env.js` holds the pattern, which `agents/tests/lib/process.js` also
uses for child processes. Link it on each Mac:

```sh
ln -sfn ~/.config/agents/bin/no-session-env ~/.local/bin/no-session-env
```

Review and apply the targeted startup changes to `~/.zshrc`, `~/.bashrc`, and `~/.zshenv` with:

```sh
uv run --no-project ~/.config/shell/apply-startup-fixes.py
uv run --no-project ~/.config/shell/apply-startup-fixes.py --apply
```

On Linux runner hosts (such as Arch/Omarchy `intel-mbp`, where non-interactive `bash -c`
over SSH uses PAM's `~/.local/bin` `PATH` and `systemd --user` reads
`~/.config/environment.d/`), review and apply the Linux environment alignment with:

```sh
uv run --no-project ~/.config/shell/apply-startup-fixes.py --linux
uv run --no-project ~/.config/shell/apply-startup-fixes.py --linux --apply
```

This writes `~/.config/environment.d/10-fleet-path.conf` (`~/.local/bin`, `~/.bun/bin`,
`~/.cargo/bin`, and `~/.blood/bin`), ensures `~/.bashrc` exports `~/.cargo/bin` and
`~/.blood/bin` before any interactive-only early return, and symlinks installed Rust/Blood
toolchain executables (`cargo`, `rustc`, `rustup`, `board`, `agentprof`, `rustfmt`,
`cargo-fmt`, `cargo-clippy`, `cargo-deny`, `rustdoc`, `blood`) into `~/.local/bin` so non-interactive
`bash -c` resolves them consistently.

The installer checks the expected configuration and shell syntax before writing,
keeps private backups beside `~/.zshrc` and `~/.bashrc`, and leaves an already
updated configuration alone. Restore those backups to undo the changes. Each step
recognizes its own earlier result, so the installer works on both Macs' layouts:

- `eval "$(atuin init zsh)"` becomes `source "$HOME/.config/shell/interactive.zsh"`,
  which drops repeated `PATH` and `fpath` entries (the first one wins, as in command
  lookup) and loads Atuin's init script from a cache in interactive terminal shells.
  Inside automated agent tool subshells (`CLAUDECODE`, `ANTIGRAVITY_AGENT`,
  `CODEX_THREAD_ID`, `CODEX_SANDBOX`, or `T3CODE_THREAD_ID` set), it skips Atuin
  initialization so one-off agent commands do not flood personal shell history. In
  Claude Code's Bash tool (`CLAUDECODE` set) it also turns off `nomatch`, so an
  unmatched glob such as `--include=*.md` reaches the command as written, as in bash,
  instead of failing the whole command line. There it also turns off `equals`, so a
  word such as `====` or `=ls` stays as written, and removes the aliases defined
  before it, such as Oh My Zsh's `g` and `gg`, so agents can name helper functions
  freely. Claude Code records all three in its shell snapshot of `~/.zshrc`;
  terminals keep them.
- The uv, uvx, and rex completions load through `shell/completions.zsh`, right after Oh My
  Zsh runs `compinit`, for whichever are on `PATH` there. Zsh initializes
  completions once, after adding `~/.zsh/functions` where that directory was set up;
  the installer refuses a configuration that runs `compinit` again elsewhere, which
  would drop those completions.
- fnm keeps its directory-change hook, with zsh selected explicitly; bash loads
  Atuin's PATH setup before its initialization.

`shell/cache.zsh` keeps the output of these static init commands in
`${XDG_CACHE_HOME:-$HOME/.cache}/shell-cache`, private to you, and regenerates an
entry when the resolved executable, its arguments, a configuration file it reads
or a setting it bakes in changes: Atuin's `config.toml` (in `$ATUIN_CONFIG_DIR`,
`${ATUIN_HOME:-~/.atuin}` or `~/.config/atuin`) and `ATUIN_*` variables. With Atuin's
`[dotfiles]` enabled, its init also prints synced aliases, so it runs live. The
cached output is sourced at the top level, exactly as `eval` ran it. An unusable
cache falls back to live generation; an empty or truncated entry is regenerated. The uv, uvx, and rex completions are autoloaded
from that cache, so zsh reads their large definitions on the first completion
instead of at every startup. Open a new shell after applying.

## Neovim

The `nvim/` configuration targets Neovim 0.12+ as a fast terminal code reader and
quick editor using standalone `lazy.nvim` (no LazyVim), native `vim.lsp.config` /
`vim.lsp.enable`, minimal `noice.nvim` (floating top command bar + mini messages), and a lightweight native Lua statusline.
`nvim/lua/config/lazy.lua` stores the per-host `lazy-lock.json` under
`vim.fn.stdpath("state")` (`~/.local/state/nvim/lazy-lock.json`), and
`nvim/.gitignore` ignores `/lazy-lock.json` so plugin updates never dirty `~/.config`
or stall `config-sync`.

On first launch, `lazy.nvim` clones the configured plugins. Run `:TSSync` to install
the curated Treesitter parsers, and `:MasonSync` to install any missing editor-only
LSPs/formatters via `mason.nvim` (`PATH = "append"`, so system binaries such as
`rust-analyzer`, `gopls`, and `ruff` always take precedence). Formatting is strictly
on-demand (`<leader>cf` or `:Format` via `conform.nvim`).

## Agent tools and optional configuration

Active sessions run on **Antigravity / Gemini 4 Neon** (`gemini/GEMINI.md`) and **Codex**
(`codex/AGENTS.md`), sharing harness-neutral hooks, skills, binaries, factory tooling, and
tests under `agents/`. Claude-Code-only configuration (`claude/CLAUDE.md`, `claude/settings.json`,
`claude/reference/`, `claude/agents/`, `.claude-plugin/`, and live Claude API suites) is retired.
As a backstop, `guard-runtimes` blocks disallowed runtimes and Claude models via `--model`/`--fallback-model` or `ANTHROPIC_MODEL`/`CLAUDE_MODEL`
assignments. Tools that read past Claude Code or Codex sessions under `~/.claude` and `~/.codex` still read them.

`codex/config.example.toml` is a reference configuration. Review and adapt it
before creating a local `codex/config.toml`, which is intentionally ignored.
Codex expects its configuration under `~/.codex`; review your existing files
before linking that location to `~/.config/codex`.
`codex/hooks.json` runs the shared guards on Codex shell calls, which Codex names `Bash` in
hook input. It runs them directly from the checkout, `~/.config/agents/hooks`, so Codex needs no
extra hook copy. Approve changed hooks as [Work board](#work-board) says.
guard-git-push blocks a push whose subcommand, refspec, remote or option name comes from
a variable, command substitution or brace expansion, and one that sets push
configuration with `git -c` or an earlier `git config`. It checks a push without
refspecs against the push remote's `remote.<name>.push` and `remote.<name>.mirror`. It
blocks a push that `xargs` adds words to, such as `echo --force | xargs git push origin main`,
here and over `ssh`, and every command whose words `xargs` supplies (see below). It
follows an alias that `-c` sets on the git command, as in `git -c alias.p=push p`, and
blocks one it cannot read, such as a `--config-env` or `!` alias. It cannot see aliases in
config files or `GIT_CONFIG_*` variables.
`shell.js` reports a command as opaque when the words `xargs` adds can run a command the
guards cannot see: `xargs ssh` and `xargs watch`, which parse them again as a script,
wrappers with no command such as `xargs sudo`, `xargs env` and `xargs nice`, a second
`xargs`, a shell's `-c` with no script, `eval`, and `xargs find`, whose added words can
hold an `-exec`. With `xargs -I {}`, a word that holds `{}` reads as `${xargs}`, which the
guards treat as filled in by the shell, and a command whose name or script holds it is
opaque. guard-git-push and guard-pr-merge refuse an opaque command; guard-main-checkout
refuses one in a main checkout, unless it runs inside a remote script. Forms such as
`git ls-files | xargs grep foo` and `ls | xargs -n1 basename` are not opaque.
guard-pr-merge (Antigravity) enforces the merge rule in `gemini/GEMINI.md`'s
Autonomy section on both `gh pr merge` shell calls and T3 Code's
`pull_request_merge` MCP tool (`mcp__t3-code__pull_request_merge` / `mcp_t3-code_pull_request_merge`,
including deferred `mcp__t3-code__tool_call` / `mcp_t3-code_tool_call` invocations, direct or nested inside `call_mcp_tool`,
refusing `stack=true`, invalid arguments, drafts, behind/dirty branches, failing/pending/missing
checks, stale/missing `expectedHeadSha`, and remote `environmentId` calls without explicit
`repository` and `number`). Before a `gh pr merge` runs, it reads the pull request with `gh pr view` and refuses
`--admin`, a draft, an active `main-merge` sentinel lease held by another task/owner on the
target repository's work board (queried via `board leases --repo <host>/<owner>/<repo> --json`
and verified with `--mine`; allows the senior lease holder or a same-task holder, and degrades
safely when `board` is absent, disabled with `AGENT_BOARD_HOOKS=off`, unreachable, or has no
board/lease for the repository), a branch that is `BEHIND` or `DIRTY`, and a pending or failed check on the
head commit. A merge that it checks like a direct merge must also pin that head with
`--match-head-commit <SHA>`, the `headRefOid` read in the same query as the checks, so
GitHub refuses the merge if a commit was pushed after the check. The guard refuses a merge
without the pin, and refuses a pin that is not the head for every merge. The refusal names
the SHA and the command to rerun, with the pull request's URL in place of its selector. Its
refusal of a `BEHIND` branch names `gh pr update-branch` with the pull
request's URL. Where the base branch requires checks, it also says to rerun the merge with
`--auto` in a separate command, so GitHub merges once they pass instead of the agent
re-waiting each time the branch falls behind. A check run is finished once it has a
conclusion or its status is `COMPLETED` (otherwise it is pending); once finished, it
fails with any conclusion but `SUCCESS`, `NEUTRAL` or `SKIPPED`. Runs of different workflow runs all count,
also one with the name of a later run; within one Actions workflow run, which a re-run
reuses, only the latest attempt of each job counts. Across different Actions workflow runs on
the same head commit, a `CANCELLED` job counts as passed when a later passing job (`SUCCESS`,
`NEUTRAL`, or `SKIPPED`) from another run started by the same event (such as `pull_request` or
`pull_request_target`) has the same workflow and job name, and a `FAILURE` `pull_request` job
counts as passed when superseded by a later `SUCCESS` `pull_request` run of the same workflow
and job name; one REST call (`repos/<owner>/<repo>/actions/runs?head_sha=<sha>&per_page=100`)
reads the head commit's Actions runs when a qualifying twin exists and can decide the merge,
while cross-event failures/cancellations, earlier-only passes (including untouched jobs from
partially re-run workflows), and non-Actions checks stay refused. GitHub records each Actions job it never
started for billing as a failed check run with no steps and one failure-level annotation on
`.github`. GitHub may add notice-level annotations on `.github`, such as the `ubuntu-latest`
migration notice. Such a job passes when its annotations number at most 10 and are all
these, and either another Actions check on the same head commit with the same workflow and job
name succeeded (such as a self-hosted `workflow_dispatch` fallback), or a non-Actions check named
`<context>: <job name>`, such as `ci/circleci: build`, succeeded. A failed job with steps fails,
even with that annotation, because a job's own output can write it. A non-Actions check cannot
stand for a skipped job whose name a skipped job of another workflow shares. One GraphQL call on
`Commit.checkSuites` reads the steps and annotations along with the head commit's Actions check
runs (including `workflow_dispatch` runs absent from `statusCheckRollup`, such as on Dependabot
PRs), only when every failed check is a failed Actions job. It adds about 0.75 seconds and costs
about 12 GraphQL rate-limit points. It filters by github.com's Actions app, so on another host
such jobs stay failed. When a
merge relies on billing-skipped fallback checks (which test the PR head commit rather than
GitHub's synthetic merge commit with the base branch) and checks otherwise pass, one REST call
(`repos/<owner>/<name>/compare/<head>...<base>?per_page=1`, with `<base>` URL-encoded) verifies
that the head commit contains the current base branch (`ahead_by === 0`). If `ahead_by > 0`, the
guard refuses the merge as behind `<base>` before checking for a missing head pin, without
querying branch protection or rulesets (which return HTTP 403 on private GitHub Free
repositories); if the compare call fails or returns a missing, negative, or non-integer
`ahead_by`, it fails closed. Ordinary pull requests without billing-skipped fallbacks make no
compare call. Once no
check is pending or failed, the guard expects a check from the CI that runs on every pull
request. One GraphQL call reads each file in `.github/workflows` at the head commit and on
the base branch, and `.circleci/config.yml` at the head commit; `Bun.YAML`
parses the workflows. A workflow is expected when its `on:` has `pull_request`, at the head
commit, or `pull_request_target`, on the base branch that GitHub runs it from, in string,
list or map form, with no `paths` or `paths-ignore` filter, with `types` omitted or
including both `opened` and `synchronize`, and with either no branch filter or a valid
`branches` / `branches-ignore` filter matching the pull request's base branch. The guard
refuses, naming each one, until the rollup has a check run with the
workflow's `name:`, or its path where it has none. Workflows that share a name need a
workflow run each. Only when one is missing does a REST call list the repository's
workflows, and one that Actions lists as disabled is not expected. With
`.circleci/config.yml`, it refuses until a `ci/circleci` status context, or a check run
that links to circleci.com, appears, unless every workflow in `workflows:` is statically
gated off under its declared default pipeline parameters (truncated, unparseable, legacy,
ungated, or indeterminate configs fail closed and keep expecting CircleCI); a configured
repository that CircleCI does not build stays refused. So a head
commit without checks passes where no workflow runs on pull requests, such as
dispatch-, push-, schedule- or tag-only workflows, and a fast third-party status no longer
lets a merge pass before the Actions runs appear. A workflow with a path filter, a
non-matching or unparsable branch filter, or a `types` filter missing `opened` or
`synchronize` is not expected, so its check can still arrive after the merge. A workflow file that
does not parse, or a query that fails, refuses the merge. The call adds about 1 second, 0.7 to 1.4 seconds, on
syz51/vps, with 25 workflows. A job queued forever on a runner label with no runner stays
pending, so it still blocks the merge. `--auto` on a non-draft passes when the base branch requires status
checks through protection or a ruleset and gh enables auto-merge, so GitHub waits for the
required checks. When the pull request is `CLEAN`, `HAS_HOOKS` or `UNSTABLE`, gh merges at
once, so the guard checks it as a direct merge. It also refuses `gh api` calls to
`pulls/<n>/merge` and the `mergePullRequest` and `enablePullRequestAutoMerge` mutations. It
refuses any merge argument or subcommand that the shell fills in, any gh command that `xargs`
adds arguments to, such as `echo 'merge 12' | xargs gh pr`, unless its visible subcommand is
read-only, as in `xargs gh pr view`, or it is a strictly read-only `gh api` GET call under a
single replace-only `xargs` (`-I`, standalone `-i`, or `--replace` with a literal non-empty
non-expanding replace string, no `-J`/`-n`/`-L`/`--max-args`/`--max-lines` or unknown/expanding
`xargs` options, and not nested inside another `xargs` or reparsed `ssh`/`watch`) with no options
before `api`, no `pulls/<n>/merge` or merge mutations, no `graphql`, no payload/field flags
(`-f`/`-F`/`--field`/`--raw-field`/`--input`), no non-GET or expanding `-X`/`--method`, no
unknown flags, and any placeholder embedded after a non-`-` literal prefix in the endpoint
argument (as in `echo 12345 | xargs -I{} gh api repos/o/r/check-suites/{}/check-runs`), any opaque command, options other than `-R` before the subcommand, `GH_HOST` set in the command,
`GH_REPO` set without `-R`, `GIT_DIR` and `GIT_WORK_TREE`, and a glob that can name gh or
fill in its subcommand or selector. It runs once before the whole command, so it refuses a
merge in a command that also runs another merge, or a piped or backgrounded form with a
non-read-only git or gh command (bare `git tag` with no arguments and read-only `git tag`
`-l`/`--list`/`-v`/`--verify`/`-h`/`--help` without mutating flags count as read-only, while
`git tag <name>` and mutating tag flags stay movers). A non-read-only git or gh command
(including a non-background pipeline) strictly after a single top-level non-piped,
non-backgrounded merge in a sequential list (`&&`, `;`, `||`, or newline) passes — such as
deleting the remote branch or piping post-merge output — while a backgrounded post-merge
mover, a piped or backgrounded merge, or a merge inside a loop, function body, group,
subshell, or nested script still refuses movers. Before a merge that names its pull request
by number or URL and pins `--match-head-commit`, only an allowlist of commands whose effect
the head pin catches passes (`git add`, `git commit`, `git push`, `gh pr update-branch`, and
`gh pr edit` without `--base`/`-B`); any other non-read-only git or gh command — such as
`gh pr edit --base`, `gh api` writes, `gh repo edit`, `gh pr create`, `gh pr checkout`,
`git switch`, `git remote`, `git config`, or `gh repo set-default` — and any mover before
an unpinned or selector-less merge stay refused.
It fails closed: a gh error, a call past its 8-second limit, an unknown option or a
crash blocks the merge. The queries add about 0.7 seconds to each merge, about 1.5 with the
GraphQL call, and its
`settings.json` timeout of 45 seconds covers the 35 seconds it allows for them. It cannot
see gh aliases, scripts, an endpoint held wholly in a variable, a query read from a file,
or curl.
`agents/hooks/auto-merge.js` (Antigravity, a PostToolUse hook on `run_command`
and T3 Code's `pull_request_create` MCP tool, including deferred `mcp__t3-code__tool_call` / `mcp_t3-code_tool_call`
invocations, direct or nested inside `call_mcp_tool`) turns on
auto-merge after a Bash call that ran `gh pr create` or a non-draft, non-private
`pull_request_create` MCP call succeeds (resolving the PR URL from tool output or `gh pr view --json url -q .url` in `cwd`). For each pull request URL
the call printed on a line of its own, it turns on auto-merge when the
repository's owner is in its `OWNERS` list (`syz51`), the repository allows auto-merge,
the pull request is open, not a draft and has no auto-merge request, and the base branch
requires status checks or approving reviews through branch protection or a ruleset. It
asks for the first merge method the repository allows, in its `METHODS` order: merge
commit, squash, rebase. It never merges at once. It calls the `enablePullRequestAutoMerge`
mutation through `gh api graphql`, which GitHub refuses for a pull request that can merge
now, rather than `gh pr merge --auto`, which merges such a pull request directly. Right
after `gh pr create`, GitHub often still reports the state as `UNKNOWN`, so a check of the
state alone would not stop that. It skips a pull request that is `CLEAN`, `HAS_HOOKS` or
`UNSTABLE`, or that GitHub refuses as such, and leaves it to an agent and guard-pr-merge. It
runs gh with the user's login, so the merge pushes as the user and starts push workflows.
Its gh call is not a tool call, so guard-pr-merge, a PreToolUse hook, never sees it; it
would refuse the mutation from a Bash call. It never blocks: it reports each pull request, and any gh failure, to the session
as additional context and exits 0. Each gh call gets 10 seconds, and all of them 45, within
its 60-second `settings.json` timeout. The user chose this hook over a GitHub workflow
(dotfiles-350), so a pull request opened on the web gets no auto-merge.
guard-main-checkout (Claude Code and Antigravity via `gemini/hooks/run-hook.js`) blocks commands that switch, move, commit to or reset a main
checkout's branch or set its work aside: git `switch`, `checkout` of a branch,
`checkout -f`, `reset` to another commit or with `--hard`, `--keep`, `--merge` or
`--soft`, `commit`, `cherry-pick`, `revert`, `am`, `merge`, `rebase`, `pull`, `stash`, `bisect`, `gh pr checkout`, and `gh pr merge` without an explicit literal `-R`/`--repo` flag before any shell-expanded arguments (with `-R`/`--repo`, `gh` sets `CanDeleteLocalBranch` to false and leaves the local checkout untouched; neither `GH_REPO` nor a full PR URL alone sets the `--repo` flag, so both stay blocked). Safe
non-mutating or ending forms still run: `--abort` and `--quit` (plus `--continue` for
`merge`/`rebase`, `--skip`/`--edit-todo`/`--show-current-patch` for `rebase`, and
`--show-current-patch` for `am`), `commit --dry-run`, `stash`/`bisect` read forms, file
restores (`git checkout -- <path>`, `git reset -- <path>`), fast-forwards, a clean switch
back to the default branch and branch-changing commands in a linked worktree. A fast-forward is a `merge` or `pull` whose
last of `--ff`, `--no-ff` and `--ff-only` is `--ff-only`, with only output options,
`--no-edit`, `--no-autostash`, `--no-rebase` or `--rebase=false` beside it, spelled out,
no refspec that forces (`+a`) or names a destination (`a:b`), and no global `-c`. Any
other option, such as `-s ours` or `--autostash`, makes it an ordinary merge or pull. A
switch back is `git switch <name>` or `git checkout <name>` (with `-q` at most) where
`origin/HEAD` names that branch and no tracked file has changes. Neither loses work, so
agents may update a shared checkout without asking the user again. A main checkout
is one whose git directory is the common git directory. Repositories in the temporary
directory, Claude Code's `/tmp/claude-<uid>` scratch folder, or an Antigravity/T3
per-conversation `scratch/` directory (`~/.gemini/<app>/brain/<id>/scratch/` or
`~/.t3/userdata/.../brain/<id>/scratch/`, also honoring `T3CODE_HOME`) are a session's own and
are not guarded for branch switches. When the user asked for such a change in that checkout, the agent
runs that one git command as `git -c claude.mainCheckout=allow <subcommand> ...`,
which the guard lets through; the block message tells agents so, and never to hand the
command back to the user. Even then the guard refuses what could lose another thread's work:
`reset --hard`, `checkout -f` and `switch -f` or `--discard-changes` while tracked files have
changes, `stash clear`, and `stash drop` unless one named `stash@{<n>}` entry already has a
direct backup ref to its commit at `refs/stash-backup/<sha>` (created first with
`git update-ref refs/stash-backup/<sha> refs/stash@{<n>}`) and runs on its own without chained
stash mutations, loops, or repeating wrappers (`xargs`, `find -exec`, `watch`). For `gh pr checkout` the message gives the same
route through `git fetch` and `git switch`. To allow every such command in one repository, run
`git config claude.mainCheckout allow` yourself; the guard refuses a `git config`
command that sets that key. It is a guardrail against mistakes, not a security
boundary: it follows an alias that `-c` sets on the git command and, in a main checkout,
blocks one it cannot read, but it does not see aliases in config files, scripts or direct
edits of `.git/config`. In a main
checkout it also refuses a git command that `xargs` adds words to when those words could
change the branch, as `echo feature | xargs git checkout` or `echo -m x | xargs git commit` can, but not file restores or `commit --dry-run` after
`--`, safe abort/quit/continue forms, and stash or bisect reads. Anywhere, it refuses a bare `git` that
`xargs` supplies the subcommand to, since the added words can hold `-C <path>`, and
`git config` with added words unless it only reads. It also refuses `gh` when `xargs` supplies its subcommand, and an
opaque command, in a main checkout. Everywhere (main checkouts, linked worktrees, and
temporary directories), it also uses `agents/hooks/worktree-in-use.js` to refuse
`git worktree remove <path>` (including `-f`/`--force`) while another local process has its
cwd at or under `<path>` (checked via `lsof` and `ps`, excluding the caller's own process
tree) or an active T3 Code thread, run, turn, pending runtime request, or subagent is bound
to `<path>` (checked read-only against `~/.t3/userdata/statev2.sqlite` / `$T3CODE_HOME` if
present, excluding `T3CODE_THREAD_ID`); it names the blocking PIDs/commands or thread IDs,
and fails open with a stderr warning if the process or T3 state check fails or the target
cannot be statically resolved (dotfiles-423). It tracks `pushd`/`popd` and `cd -` transitions
and fails closed when a local command's target directory is unknown (such as after an untracked
`cd -`, `popd`, variable or glob `cd`, or dynamic `git -C`), while preserving remote `ssh`
commands and read-only, file-restore, `--ff-only`, and explicit `-R`/`-C` flows; it fails open
when `--git-dir`/`--work-tree` names another repository and for scripts nested too deeply to parse.
guard-file-writes (Antigravity
`write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|sed_file`
via `gemini/hooks.json` and `gemini/hooks/run-hook.js`) enforces three offline PreToolUse
checks using `realpathSync`-backed target resolution (following symlinks and falling back to
the nearest existing ancestor for new files): (A) denies writes/edits to non-git phantom
directories under `~/.t3/worktrees/<repo>/<dir>`, `$BOARD_HOME/worktrees/<repo-slug>/<dir>`
(default `~/.local/share/agent-board/worktrees/<repo-slug>/<dir>`), or
`<repo>/.claude/worktrees/<dir>` or to a
different sibling worktree than the session's `cwd` worktree, naming the corrected path in
the active worktree; (B) denies edits/writes whose resolved target (including through symlinks
such as `~/.config/local/...`) lies inside a shared main checkout (not gitignored, not in a
linked worktree or submodule of one, not temp/scratch, and not `claude.mainCheckout=allow`),
with a narrow single-use 120s override (`bun "$HOME/.config/agents/hooks/guard-file-writes.js" allow-once <path>`)
for explicit user-requested edits without loosening `git config claude.mainCheckout`; and (C)
on write/create tools (`Write`, `write_file`, `write_to_file`), denies creating unignored
secret-like filenames (`token`, `*.pem`, `*.key`, `.env*` excluding `.env.example`) inside
any git checkout (including linked worktrees), pointing to `.gitignore` while exempting
gitignored paths, temp/scratch roots, and explicit test fixture directories.
guard-asks checks each board `ask_user` call against
`agents/hooks/ask-policy.json`, the reasons the Autonomy section of `gemini/GEMINI.md`
lets agents notify the user for: `design`, `cost`, `irreversible`, `outside`,
`only-me`, `security` and `intent`. An ask
must name one as `Reason: <name>`, and an `action` ask, which hands the user a step, must
name `only-me`. Otherwise the hook refuses the ask and lists what the agent should do
instead. Edit the JSON file to change the reasons. Antigravity (`gemini/hooks.json`) checks
both lazy/eager MCP `ask_user` calls (`call_mcp_tool`, `mcp_board_ask_user`) and `board ask` CLI
invocations through `run_command`.
guard-docker (Antigravity `run_command` via `gemini/hooks/run-hook.js` and Codex `Bash`
via `codex/hooks.json`) blocks destructive Docker/Podman commands that risk killing or
wiping protected database containers or volumes: `docker rm`/`stop`/`kill` (and
`docker container rm/remove/stop/kill`) piped from or combined with `docker ps` using
`--filter ancestor=`, unfiltered `docker ps`, or a protected DB `--filter name=`;
`docker rm`/`stop`/`kill`, `docker compose rm`/`stop`/`kill`/`down`, or `docker volume rm`
directly targeting protected database names (such as `supabase-db`, `prod-*`/`production-*`/
`primary-*`/`live-*` database targets, or a `supabase` compose stack); volume-deleting
`docker rm -v`/`--volumes`, `docker compose down -v`/`--volumes`, `docker compose rm -v`/
`--volumes`, `docker volume prune`, `docker system prune --volumes`, and dynamic
`docker volume rm`; and bare `xargs docker`. Prefixing the destructive command with
`ALLOW_UNSAFE_DOCKER=1` overrides the guard for that single command when explicitly
authorized.
guard-launchctl (Antigravity `run_command` via `gemini/hooks/run-hook.js` and Codex `Bash`
via `codex/hooks.json`) blocks domain-level macOS `launchctl bootout` invocations that would
tear down an entire launchd domain (such as `gui/<uid>` killing `WindowServer` and
`loginwindow`): bare domain targets (`system`, `system/`, `gui/<uid>`, `gui/<uid>/`,
`user/<uid>`, `user/<uid>/`, `login/<asid>`, `session/<asid>`, `pid/<pid>`) without a
concrete non-empty service label or `.plist` path argument; unvalidated shell variable or
command expansions in the service-label segment (e.g. `gui/$UID/$LABEL` or
`gui/${UID}/${LABEL}` without `${VAR:?...}`); mismatched nested heredoc delimiters that
close an outer heredoc early and expose a subsequent `launchctl bootout` to the enclosing
shell; and dynamic `xargs launchctl` / `xargs launchctl bootout`. Service-scoped targets
(`gui/501/com.example.foo`, `gui/${UID}/${LABEL:?}`) and `.plist`-scoped targets
(`gui/501 /path/to/foo.plist`) are allowed.
guard-check-runs (Antigravity `run_command` and file write/edit tools via
`gemini/hooks/run-hook.js`, and Codex `Bash` via `codex/hooks.json`) protects stored
research-factory check runs under `.research/lab/checks/` from accidental deletion or
modification across all repos without needing per-repo shims. It refuses file writes/edits
targeting `.research/lab/checks/*`, destructive shell commands (`rm`, `rmdir`, `unlink`,
`shred`, `truncate`, `mv`, `sed -i`, `perl -i`, `find -delete`/`-exec rm`, `cp`/`install`/`ln`
into `.research/lab/checks`, `tee`, `dd of=`, output redirections, and `git rm`/`mv`/`checkout`/
`restore`/`clean` except `git restore --staged` and `git clean -n`) on check runs or
directories holding them. It allows cleanups whose lexical and symlink-resolved targets both
lie inside scratch/`$TMPDIR` (outside `$CLAUDE_PROJECT_DIR` when set, refusing symlinks under
`$TMPDIR` into a real project; `research-factory-680`), and allows `rm`/`unlink` when every
targeted check run is an untracked regular `.jsonl` file whose `git hash-object` blob matches
`origin/HEAD` (falling back to `origin/main` or `origin/master`; `research-factory-773`).
open-items (Antigravity via `gemini/hooks/run-hook.js`) runs at `Stop` and
reads the reply. In a repository with a work board, it checks the reply's `Open items:` label
section (no heading scan or lead-label scan): it blocks the stop once when a tool-using turn
(read from the transcript) has no `Open items:` label or an empty one, when an entry under
`Open items:` names no task or ask and no reason why it needs no work (`none` or
`no action: <reason>`), or when an entry under `Open items:` claims to await user input or
sign-off on a task still in `doing` with no open ask. This enforces the Work board rule of `gemini/GEMINI.md`
across every turn, including after `task_done`, no-task threads and
delegated children (`delegate_task` and `t3_thread_launch`). It passes through when a turn
produced no assistant reply (empty/whitespace message or abnormal Antigravity `Stop`
termination such as `ERROR`/`429`, `USER_CANCELED`, or `TERMINAL_CUSTOM_HOOK`) and in native
Antigravity `invoke_subagent` sessions (which report to their parent instead of filing on the
board). The board's own Stop reminder fires only after `task_done` or a release.
The hook is a reminder: the next stop passes. Edit `agents/hooks/open-items.json` to change
the exempt patterns, or set `enabled` to `false` to turn it off.
deck-view (Antigravity via `gemini/hooks/run-hook.js`) also runs at `Stop`. `agents/bin/deck-view <deck.pptx>`
renders a deck with LibreOffice (`soffice`) and `pdftoppm` into one HTML page that shows
one slide at a time, with Prev and Next buttons and the arrow keys. It prints the page's
path for the T3 `html_render` tool and records the deck's sha256 in
`~/.cache/deck-view/shown.json`. When a recorded deck changed since its render and the
session's transcript names it, the hook blocks the stop once and asks for a new render. A
deck never rendered is not watched. Link the command on each Mac:
`ln -sfn ~/.config/agents/bin/deck-view ~/.local/bin/deck-view`.
`agents/bin/session-search` (`session-search.js`) provides read-only discovery and search
across enabled `t3`, `orca`, `agy-cli`, and `board` transcripts from
`agents/cockpit-paths.toml` (plus `~/.local/state/agents/cockpit-paths.local.toml`) while
strictly enforcing `exclude_paths` and never opening raw SQLite state DBs or vault files.
Link it on each Mac: `ln -sfn ~/.config/agents/bin/session-search ~/.local/bin/session-search`.
guard-wakeup (Antigravity via `gemini/hooks/run-hook.js`) also runs at
`Stop`. When a reply promises a timed check-back (such as "Checking back in 4 minutes") or
an automatic wakeup/continuation after an in-flight event without any active timer, PR
watch, delegate, subagent, or background task in the session transcript, the hook blocks
the stop once so the agent starts the wake mechanism or revises the reply. Set
`GUARD_WAKEUP=off` to disable it in tests.
At session start (`SessionStart`, wired in `gemini/hooks.json`
for Antigravity via `gemini/hooks/run-hook.js`),
`agents/hooks/stale-base.js` acts in a clean linked worktree whose HEAD has no commits of
its own. It fetches origin's default branch with a 4-second limit, never prompts for
credentials, and serializes concurrent fetches across sibling worktrees with a lock in the
repository's common git directory (`stale-base.lock`). It warns the session to fast-forward
when HEAD is behind that branch. It never changes the worktree. It stays quiet in a main
checkout, with tracked changes, on a branch with its own commits or another upstream, and
when HEAD is current. When the fetch fails, it compares with the last fetched branch and
says so. It adds about 1 to 2 seconds to the start of such a session, and about 0.2 seconds
offline.

Do not replace an existing tool home without backing up its local data.

`gemini/GEMINI.md` stays lean (<= 8,500 bytes), pointing on-demand procedures to
`gemini/docs/` (`delegation-and-t3.md`, `storage-remote-desktop.md`, `work-board-reference.md`).
`codex/AGENTS.md` reads no reference files and keeps its rules in place. The factory reads
the instructions too: the judge in `agents/factory/scoring/score.js` appends the `gemini/docs/`
reference files, and the proposer in `agents/factory/scoring/propose.js` and
`agents/factory/board/proposal.js` may edit `gemini/GEMINI.md`, `gemini/docs/`, and `codex/AGENTS.md`.

Six dotfiles-owned skills live under `agents/skills/`: `headless-browser`, `cheat-sheets`,
`ui-climb`, `diff-review`, `full-stop`, and `work-stages`. `cheat-sheets` finds and downloads
sheets from cheat-sheets.org into `~/.cache/cheat-sheets`; that site states no license, so
never commit a downloaded sheet or a copy of its page (its test uses a synthetic page).
Link `work-stages` for Codex too, after checking that nothing is at the target:

```sh
mkdir -p "${CODEX_HOME:-$HOME/.codex}/skills"
ln -sfn ~/.config/agents/skills/work-stages "${CODEX_HOME:-$HOME/.codex}/skills/work-stages"
```

`config-sync` verifies all six skill symlinks under `~/.gemini/config/skills/` (see
`gemini/SKILLS_CATALOG.md`) and reconciles the optional toolchain-bundled `blood` skill
symlink (`~/.gemini/config/skills/blood` -> `~/.blood/default/share/skill`) whenever
`~/.blood/default/share/skill/SKILL.md` is present locally. Keep machine-specific links,
credentials and job state outside
this repository.

Git reads `git/ignore` from `~/.config/git` on its own. Set shared Git defaults
and your author identity directly in `~/.gitconfig` (which keeps identity and credentials
out of this public repository) rather than including a file under `~/.config/`: macOS
read-only sandboxes (such as Antigravity's `research` subagent) allow reading `~/.gitconfig`
while blocking `~/.config/`, so an `[include]` pointing into `~/.config/git/` makes `git`
fail with exit 128 (`Operation not permitted`). Use `--file ~/.gitconfig` so Git writes to
`~/.gitconfig` even on Linux/Omarchy hosts where `~/.config/git/config` already exists
without `user.name`/`user.email`:

```sh
git config --file ~/.gitconfig user.name "<Your Name>"
git config --file ~/.gitconfig user.email "<your-email>"
git config --global core.untrackedCache true
GIT_CONFIG_GLOBAL="$HOME/.gitconfig" gh auth setup-git --hostname github.com
```

Both `agent-board/check_host.py` and `config-sync` verify that global `user.name` and
`user.email` are configured so bare `git commit` succeeds in managed worktrees without
manual `-c` overrides. They also ensure the global GitHub HTTPS Git credential helper
(`credential.https://github.com.helper` reset + `!<gh> auth git-credential` in
`~/.gitconfig`) is configured wherever `gh` is authenticated (`config-sync` reconciles
it via `gh auth setup-git --hostname github.com` when `~/.config` is clean on `main`, and
`agent-board/check_host.py` verifies non-interactive `GIT_TERMINAL_PROMPT=0 git credential fill`)
so plain `git push` over `https://github.com/...` remotes never hangs prompting for `Username`.

If an older setup still includes `~/.config/git/shared.gitconfig`, remove that
include:

```sh
git config --global --fixed-value --unset-all include.path '~/.config/git/shared.gitconfig'
```

`core.untrackedCache = true` leaves `git status` output unchanged and makes it,
and the prompt's dirty check, faster in large repositories. Do not place global
configuration at `git/config`, which Git would read as global configuration and,
without a `~/.gitconfig`, write `git config --global` changes into. To name the
ignore file explicitly anyway:

```sh
git config --global core.excludesFile "$HOME/.config/git/ignore"
```

## Factory

`agents/factory/` measures and improves the agent setup. It reads Antigravity transcripts
(both T3 Code sessions under `~/.t3/userdata/providers/antigravity/*/antigravity-acp/brain`
and headless `AcpRunner` sessions under `~/.gemini/antigravity-cli/brain`, deduplicated by
conversation id and path), Codex rollouts (`${CODEX_HOME:-~/.codex}/sessions`),
and historical Claude Code transcripts (`~/.claude/projects`), keeping its reports, scores,
benchmark results, LaunchAgent logs (`{weekly,friction}-launchd*.log`), and proposal records in
`${XDG_DATA_HOME:-~/.local/share}/agent-factory/` (with automatic read-fallback from legacy
`claude-factory/`), never in this repository. Commands that call a model state a budget and stay within it.

```sh
bun ~/.config/agents/factory/cli.js metrics            # last 7 days vs the week before
bun ~/.config/agents/factory/cli.js audit --with-tests # security posture of this setup
bun ~/.config/agents/factory/cli.js score --dry-run    # sessions the judge would score
bun ~/.config/agents/factory/cli.js propose --list     # repeated failures that qualify
bun ~/.config/agents/factory/cli.js board              # the work board's week: stats, open feedback
bun ~/.config/agents/factory/cli.js evolve             # the feedback loop per setup this week
bun ~/.config/agents/factory/cli.js review --dry-run   # review last week of main, file nothing
bun ~/.config/agents/factory/cli.js bench list         # benchmark cases
bun ~/.config/agents/factory/cli.js bench board report # agent-board text format benchmark
bun ~/.config/agents/factory/cli.js bench review report # diff-review level benchmark
bun ~/.config/agents/factory/cli.js setups --check     # the setup registry agents report about
bun ~/.config/agents/factory/cli.js friction run --dry-run # turns the friction capture would judge
bun ~/.config/agents/factory/cli.js weekly run --no-pr # the whole loop once, no PRs
bun ~/.config/agents/factory/cli.js ui round           # judge a UI design round (ui-climb skill)
```

`ui` runs **UI Hill-Climb v2**: it captures configured single screens and multi-step
`journeys[]` filmstrips with the headless-browser skill (run its `setup.sh` first), enforces
a `$0` Layer 1 Playwright UX physics floor before spending any LLM call, evaluates per-project
binary `jobChecks[]` and 2-pass order-swapped pairwise A/B against the Champion using
Gemini 4 Neon (`--effort high`) anchored to `ui-brief.md`, logs rounds to `decision.tsv`,
auto-reverts regressions, and renders a self-contained HTML filmstrip comparison report.
The `ui-climb` skill describes the configuration and procedure; every judge call is bounded
by the configuration's per-call, per-round and per-run budgets.

The metrics report has a Code reviews section. Each run of the `reviewer` agent that a
session started counts as one review, at the effort the agent ran at. So does each
`/code-review` Skill call, at the first level its arguments name. Neither counts when
refused or interrupted.
Its cost is the agent that ran it plus every agent below it, except agents that ran
reviews of their own. For a review a session's main thread ran, the cost is the forked
review agent that started after the call. The outcomes come from the `ReportFindings`
calls that the Review rule in `gemini/GEMINI.md` asks for. Calls between one review and
the next merge into one record, and a repeated finding counts once. The section shows
findings per recorded review, the fixed, no-change-needed and skipped shares, and the
share of correctness, security and reliability findings. A PR counts as reviewed when a
session that linked it ran a review. The section compares the revert rate of reviewed
and unreviewed merged PRs.

The Review rule asks for a review of every pushed or merged change, in every repository.
[`agents/factory/scoring/review-scope.toml`](agents/factory/scoring/review-scope.toml)
lists the trivial file kinds a change may skip review for: lockfiles, test snapshots and
raster images. The list is by file kind, never by repository, and the loader refuses
repository entries. The `review-skipped` detector fails a session that pushed or merged a
change to a file off the list with no review, a `reviewer` agent run or a
`/code-review`, started since the first edit. It finds each edited file's repository
through the board client's `[projects]` checkouts and their worktrees (including
`~/.t3/worktrees/<checkout>/<name>/` and `$BOARD_HOME/worktrees/<repo-slug>/<run-id>/`),
then through git and the `origin` remote for any other checkout on the device. A removed T3 Code worktree
maps through T3's project list (`projection_projects` in `userdata/statev2.sqlite` under
T3's home, `T3CODE_HOME` or `~/.t3`): its checkout folder name names a project root that
is still on disk, which git then names. It resolves symbolic links
such as `~/.claude` first, and skips files git ignores. A push settles only the edits of the
repository its folder belongs to. List changes apply to sessions scored afterwards; bump
the rubric version to rescore past ones.

### Setup registry and friction capture

[`setups.toml`](setups.toml) lists every setup on both Macs, from the board, instructions,
agents, hooks, settings, skills, storage and T3 Code to each tool configured here, a
project's own setup and `other`. Each entry gives the `id` agents name with
`board feedback --about <id>`, what it covers, its owner (repository, board and optional
parent task), its channel (`board`),
how a change is made and how to verify it. The feedback board's triage routes
reports with it. `setups --check` validates the schema and ids and checks that the
repository paths in `covers` exist; add an entry when you add a component. A setup whose
code is in another repository names that repository's board (or `dotfiles` when it has
none of its own): `t3` is the T3 Code fork, on
the `t3code` board, and `t3-scripts` is the routines in `t3code/` here.

Most friction never gets reported, so `friction run` looks for it. It reads the main
sessions of Antigravity (`~/.t3/userdata/providers/antigravity` and
`~/.gemini/antigravity-cli/brain`), Claude Code and Codex turns that ended since its last run (at most 48 hours
back), skipping automation, the factory's own runs, turns that ran the `feedback` tool
or `board feedback`, and triage turns that succeeded in calling `feedback_resolve` or
`board resolve` (skipping the whole triage turn, including any failed calls of its own, so
quoted feedback reports read during triage are never re-filed as new friction; turns where
every resolve call failed are still judged). A turn has ended at the next prompt, when Claude Code's Stop hooks let
it end, when Antigravity writes a non-empty `PLANNER_RESPONSE`, or when Codex marks it complete; one with no such mark counts as ended after 6 hours
without activity, and until then holds the cursor. Turns with board or other failed calls
(a search that found nothing does not count), hook blocks, retries of the same program, or
phrases such as "workaround", "not relevant" or "不得不" in the agent's own text score
points. A turn whose only friction is board errors the server counts itself scores
nothing: answers with a server error code (`invalid: …`) and text the CLI refused before
sending (`(not sent)`), which the board turns into `signal` items. Refusals no server saw,
such as a runtime's schema check, still count. Up to 8 of those scoring at least 4 go to a restricted judge (`gemini-4-neon` at `low` effort by default,
$0.05 per call, $0.30 per run). Each finding is filed once as the host-qualified
`script:factory-friction-<host>` agent (using `--register` on first use)
with `board feedback --source capture --about <id> --activity <stage>`, in a few
factual lines quoting at most one error line and naming the session, turn, host and project
folder. The board merges reports with the same signature, by default the setup and title,
so the same friction seen in many turns is one item. Titles differ between turns, so the
judge also sees the items already filed: `# Known items` lists the board's live
`board-feedback` items (`board ls --live`, falling back to `--open` on an older server,
where capture's recent items only fill remaining slots so closed history never evicts live
items), newest 200 first, by setup. Capture's recently closed items from the last 7 days
(excluding those already superseded by a live recurrence) are listed separately under
`# Recently closed items` (up to 50), so the judge prefers any live match and uses closed
items only when no live item reports the problem. It names the
item a finding repeats. Capture follows duplicate links to the canonical item's signature
and files the report with `--signature`, so the board adds it to the item while it is live
(unresolved, declined, or routed to open work), redirects to an existing live recurrence
when one already exists for a closed item, or files a new item that recurs it. A finding
whose item was fixed, or whose work was done, after its turn ended is skipped as a
`skipped` record: the fix, such as a raised limit, came later. Records stay in `friction.jsonl` and the cursor in
`friction-state.json` in the state folder; a filing that fails is retried next run without
judging again, up to three times. `friction install` loads a LaunchAgent (`com.syz51.factory.friction`) that runs it every
hour using `agents/factory/cli.js` (resolved without `~/.claude`); `friction status` shows
it, the host/agent identity, and the last run. It needs `agy-run` (`gemini-4-neon`, zero
Claude dependency) and the `board` CLI with `feedback --source` (agent-board-23). It runs on
both Macs (Air and Pro), each reading its own local transcripts with an isolated per-host
cursor and host-qualified identity reporting into shared `board-feedback`. When `storagectl`
is available, `friction run` also refreshes the host's compact summary snapshot at most once
every 6 hours (running `$0` local detectors and uploading to
`sai:factory/snapshots/<host>.json` over free Tailscale storage, never copying raw
transcripts over billed COS egress).

`weekly install` loads a LaunchAgent on the Air that runs the loop on Mondays at 13:30:
first pulling remote host snapshots from `sai:factory/snapshots/` (`storagectl`, merging
remote score records into `scores.jsonl` and combining remote session summaries into
`metrics` deduplicated by session id), then running metrics, audit, scoring (judge budget
$3), the work board, the feedback loop, the review of main, and proposals ($3 per proposer
session; no session starts once the next one could take the run past $10, though a session
can end slightly over its own budget). Run `bun ~/.config/agents/factory/cli.js weekly snapshot`
on any Mac to export and upload its compact summary snapshot on demand. Proposals open draft
PRs on this repository only for the deterministic detector dimensions, and their bodies hold
session ids, not transcript text, because the repository is public.

The board step runs `~/.cargo/bin/board stats --days 7 --json` and `board ls --board
board-feedback --json` (the tasks agents file with `board feedback`) and writes them to
`board-snapshot.json` in the state folder; the report shows the stats and the open
feedback, and a failing `board` call fails the step.

Triage resolves feedback within minutes and closes it, so the `evolve` step reports the
loop itself, per setup with its title from `setups.toml`. It reads every item's `feedback`
record from `board ls --board board-feedback --json`, and each routed item's owner task
with `board show <id> --json`. For items active in the last 7 days it counts items,
reports, sources (agent, capture, signal), recurrences, declined items reported again, and
fixes: items whose owner task was done in the window, and items triage resolved as `fixed`
(it fixed the cause directly) in the window. It also lists items still waiting at any
age: untriaged ones older than an hour, and routed ones whose owner task is still open,
with their age. Tasks filed before the server kept feedback records are only counted. A
failed `board` call fails the step and leaves out only what it would have read.

Proposals read the board snapshot: feedback
no proposal used in the last 30 days, or stats past a threshold (once in 30 days), start
one proposer session with clones of this repository and agent-board, which sees only that
feedback. It may change only the "Work board" section of
`gemini/GEMINI.md` and `codex/AGENTS.md`, `gemini/docs/work-board-reference.md`,
agent-board's coordinator prompt and docs, and the values of the server defaults in
`impl Default for Settings`. The tool
tests each changed repository (`cargo test --workspace --locked` for agent-board, its
build folder kept under `cargo-target/` in the state folder) and opens a draft PR on each,
against `main`. A change
that breaks a test pinning a default stays a local patch for a person to finish, as with
rule text. If the second PR fails after the first opened, the record says
`partly-proposed` and is not retried. Feedback
is agent-written and private: the proposer gets it as quoted data, and PR bodies list
feedback task ids and counts, never its text. Reinstall the job after installing `cargo`
so its folder is on the job's `PATH`. `weekly status` shows the
last run; `weekly uninstall` removes the job (`com.syz51.factory.weekly`; friction capture
is `com.syz51.factory.friction`). Open factory tasks are on the `dotfiles`
work board (`board ls --board dotfiles`);
[`agents/factory/PLAN.md`](agents/factory/PLAN.md) keeps the goal, evidence and log.

## Work board

[agent-board](https://github.com/syz51/agent-board) is the shared work board that the
"Work board" rule in `gemini/GEMINI.md` and `codex/AGENTS.md` refers to. One server runs on
a host in the tailnet
([deployment](https://github.com/syz51/agent-board/blob/main/docs/DEPLOY.md)); each Mac
runs the `board` binary. The hooks in `gemini/hooks.json` and `codex/hooks.json` run
`agents/hooks/board-hook.sh` directly from `~/.config/agents/hooks`.
It runs `~/.cargo/bin/board` and does nothing until that is installed. The board
records the files a shell call changed by the time it returns (not what a background command
writes later) with agent-board#8 or later; reinstall with the first command below. An older
`board` rejects that call's `pre-tool-use` event, which the script reports as a failed hook
rather than the exit code that would block the call. A single `pre-tool-use` entry with
matcher `*` (5-second timeout in `codex/hooks.json`) covers file tracking, closing-step
refusals on every tool call, and refusing a thread an agent starts through T3 past the
device's run limit. After a board upgrade, run `board install codex --check codex/hooks.json`
or the "work board" tests in `agents/tests/config.test.js`, and update `codex/hooks.json`
through `board-hook.sh`. Both Air and Pro run `board` and `board watch` (configured with
Antigravity / Gemini 4 Neon); Antigravity wires the `board` MCP server through
`gemini/mcp_config.json`:

```sh
cargo install --git https://github.com/syz51/agent-board --locked board  # Rust 1.99 or newer
# Reads the token until end of input: pipe it from a file or paste it and press Ctrl-D.
board login --server https://<board-host>.<tailnet>.ts.net --device <this-mac>
board install launchd --write
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/dev.agent-board.watch.plist
```

For Codex, add the `[mcp_servers.board]` block that `board install codex` prints to
`~/.codex/config.toml`, and link `codex/AGENTS.md` to `~/.codex/AGENTS.md` so Codex gets the
rule. Codex runs a new or changed hook only after it is approved: run
`bun ~/.config/codex/trust-hooks.js --trust` to approve the hooks this repository tracks
(it lists them first without `--trust`). It approves hooks from `$CODEX_HOME/hooks.json`
only while that file matches `codex/hooks.json` on `origin/main`, so pull first, and exits
1 when hooks stay unapproved or Codex reports problems loading them. Run it again after
`codex/hooks.json` changes. Only a person runs it: it starts `codex app-server`, and
agents may not start the Codex CLI.

Over SSH or from launchd the login Keychain is locked, so `board login` there stores the
token in `~/.local/share/agent-board/token` (mode 0600) instead.

Review-judge and worker hosts need five additional prerequisites alongside `board watch`:

- **`gh` CLI with file-backed `0600` credentials:** headless `launchd` and SSH runs cannot
  unlock macOS `login.keychain-db`, so authenticate `gh` with
  `gh auth login --hostname github.com --git-protocol ssh --insecure-storage --with-token`
  and verify `gh auth status` succeeds without Keychain prompts.
- **Global Git author identity (`user.name` and `user.email` in `~/.gitconfig`):** set via
  `git config --file ~/.gitconfig user.name "<Your Name>"` and
  `git config --file ~/.gitconfig user.email "<your-email>"` so bare `git commit` succeeds
  in managed worktrees on macOS and Linux/Omarchy hosts without manual `-c` overrides
  (verified by both `agent-board/check_host.py` and `config-sync`).
- **Global GitHub HTTPS Git credential helper (`~/.gitconfig`):** run
  `GIT_CONFIG_GLOBAL="$HOME/.gitconfig" gh auth setup-git --hostname github.com` so plain
  `git push` to `https://github.com/...` remotes authenticates via `gh` without hanging
  for `Username` or falling back to a locked macOS Keychain (`osxkeychain`). Verify
  non-interactively with
  `printf 'protocol=https\nhost=github.com\n\n' | GIT_TERMINAL_PROMPT=0 git credential fill`
  (verified by `agent-board/check_host.py` and reconciled automatically by `config-sync`
  wherever `gh` is authenticated).
- **`cargo-deny >= 0.19`:** required to parse RustSec CVSS:4.0 advisories (e.g.,
  `RUSTSEC-2026-0073`); on Intel Macs where Homebrew/GitHub releases lack x86_64 bottles,
  build with `cargo install --locked --force cargo-deny`.
- **Local Postgres 17 for DB-backed test suites (e.g. `kb-rag`):** listen on
  `127.0.0.1:54329` (database `kbrag`, superuser `kbrag`), either via Docker/Colima
  (`docker compose up -d`), a native Postgres 17 `LaunchAgent` on macOS (e.g., Postgres.app
  universal binaries), or a persistent host-managed `postgres:17-alpine` container bound to
  `127.0.0.1:54329:5432` (`--restart unless-stopped`) / local PostgreSQL 17 service on
  Linux workers (so unprivileged `board watch` workers do not need `/var/run/docker.sock`
  access), plus a host-local `0600` `.env` in the primary checkout and optional `0600`
  `~/.pgpass` so `check_host.py` verifies `SHOW server_version` (`17.x`) via `psql -w`.

Verify a host's readiness with:

```sh
uv run --no-project --python 3.11 python -B agent-board/check_host.py
```

Pass `--skip-postgres` on hosts that do not run Postgres-backed test suites.

Agents' asks reach you on Telegram, and you can answer them from a shell with a user token
kept in its own `BOARD_HOME`, so it does not replace the device's token. Create it on the
server (`board admin device <mac>-user --user`, which prints the token once) and pipe it
straight into the login, then answer with the same `BOARD_HOME`:

```sh
mkdir -m 700 -p ~/.local/share/agent-board-user
BOARD_HOME=~/.local/share/agent-board-user board login --server <url> --device <mac>-user
BOARD_HOME=~/.local/share/agent-board-user board answer <ask id> <option>
```

To host autopilot coordinators on a Mac, map each board repository to its local T3 Code
project folder in `~/.local/share/agent-board/config.toml` and list the Mac among the
board's home devices (`board board update <slug> --home-device <first> --home-device <second>`
replaces the list, in order of preference):

```toml
[projects]
"github.com/<owner>/<repo>" = "/path/to/the/t3/project"
```

The server URL and device name stay in `~/.local/share/agent-board/config.toml` and the
token in the macOS Keychain or, where `board login` fell back to it, the token file beside
it, outside this repository. To report host health, LaunchAgents, and read-only T3
scheduled tasks into the `/health` and `/schedules` web dashboards, copy and customize the
`[telemetry]` and `[schedules]` blocks from `agent-board/telemetry-schedules.example.toml`
(or a private host copy in `~/.config/local/telemetry-schedules.<host>.toml`, replacing
`<HOME>` with the local `$HOME`) into
`~/.local/share/agent-board/config.toml`. On a Mac running `board watch` (including Pro when
configured with Antigravity / Gemini 4 Neon), restarting `dev.agent-board.watch` streams
reports automatically every 60s; without `board watch`, run `board report-host` on a timer.
When a hook finds the server
unreachable it waits at most about 1.5 seconds, and the Mac's hooks then use their cache
without trying the server for a minute.

Sessions started with `AGENT_BOARD_HOOKS=off` stay off the board. The test and
benchmark runners set it through `childEnv` in `agents/tests/lib/process.js`.

## Computer use

`gemini/mcp_config.json` (Antigravity) runs `~/.local/bin/desktop mcp` (`agent-desktop`,
talking to `/Applications/AgentDesktop.app` `desktopd` with gitignored
`~/.config/agent-desktop/` for local bearer `token`, `fleet.toml`, and opt-in
`policy.toml`; default `open` mode and physical Esc stop). The legacy JS `desktop.js` +
`helper.swift` fallback and Claude Code `computer-use` plugin are retired. Agent friction
reports about `desktop`/`desktopd` go to the `agent-desktop` setup in `setups.toml`, which
routes to the autopilot `agent-desktop` board (`github.com/syz51/agent-desktop`).

## T3 Code thread cleanup

A thread that finishes its work first files the tool and setup problems it met, then settles itself after a final check, as
`gemini/docs/delegation-and-t3.md` says; the Workflow section of `gemini/GEMINI.md` points to it. Board coordinator threads and `invoke_subagent` children are
exempt, and T3 unsettles a thread when new activity arrives. A self-settle starts the
child cascade below and the 7-day settled-worktree cleanup.

T3 Code settles only the thread you settle, not its subagent children, so they stay
unsettled until something settles each one. `t3code/settle_children.py` lists the subagent
threads that a cascade would settle: idle children whose parent or root is settled or
archived, with no active run on themselves, their parent or their root, no unfinished
spawning run, no pending request and no explicit unsettle. It opens the T3 state
database read-only; settling goes through T3's own `t3_thread_organize` tool.

A T3 scheduled task in the `.config` project on the Air runs every 6 hours with this prompt:

```text
Run the routine in ~/.config/t3code/settle-children.prompt.md exactly as written.
```

T3 Code's own storage cleanup removes worktrees, with `"storageCleanup":
{"worktreeOnMerge": true, "worktreeSettledAfterDays": 7}` in
`~/.t3/userdata/settings.json` (Settings > Storage > Delete merged worktrees and
Delete settled worktrees). Its hourly sweep removes a linked worktree under
`~/.t3/worktrees` once its thread's pull request is merged, or once the thread, or
the parent a subagent thread belongs to, has been settled for 7 days. It keeps
worktrees with uncommitted or untracked changes, an open terminal or a running
thread, and keeps the branch. Ignored files, such as build output, go with the
worktree. A resumed thread gets its worktree back from its local branch, or, once
that is pruned, from `origin/<branch>` or a fresh branch off the default branch.
`t3code/prune_branches.py` deletes those branches once their commits are kept
elsewhere: local branches of T3 worktree threads that no worktree has checked out,
rebases or bisects, whose threads are idle, and whose worktree folders are gone or
now hold another branch. It deletes such a branch when:

- it is merged: `origin/HEAD` contains its tip as of the last fetch, which T3's sweep
  refreshes, or, for a github.com origin, GitHub has a merged pull request from it
  into the default branch whose head is its tip or a commit known to descend from
  it, which covers squash and rebase merges;
- it is pushed: `origin/<branch>`, both as last fetched and as read live, is its
  tip or a known descendant, so a resumed thread gets the work back;
- it is abandoned: every thread on it, with a worktree or not, is archived or
  deleted.

Before deleting a pushed or abandoned branch it saves the tip as
`refs/t3-archive/<branch>@<12 hex digits>`, which `git branch` does not list and which
keeps the work after origin's branch is gone. List those refs with
`git for-each-ref refs/t3-archive/`, restore one with
`git branch <branch> refs/t3-archive/<branch>@<digits>`, and drop one with
`git update-ref -d <ref>`. Other branches stay, such as an unpushed branch of a
thread that can still be resumed. An origin counts as github.com after `insteadOf`
rewriting and, for SSH URLs, when `ssh -G` through the SSH command git uses resolves
a host alias such as `github-work` to github.com or ssh.github.com. The T3 and local
conditions are checked again just before deleting. It never deletes the default
branch or a branch no T3 worktree thread uses, and skips repositories without
`origin/HEAD`. Remote lookups are batched per repository. On github.com, one
GraphQL query through `gh` per 50 branches the default branch lacks has aliased
fields for each branch's newest 100 merged pull requests and its live branch; a
failed query stops that repository's later ones but keeps what earlier ones found.
Elsewhere, one `git ls-remote --heads`, which asks the server for branches only,
checks the branches the last fetch saw on origin. A repository whose branches are all
merged by ancestry makes no call, nor does one off GitHub whose other branches were
never fetched from origin. Lookups never prompt and time out after 60 seconds. It
exits 1 when a repository or a remote lookup fails, still pruning the rest.

Each run plans, settles, verifies, prunes and then settles its own thread when nothing
failed. `~/.local/state/t3-settle-children/settle.jsonl` gets one line per plan and
verify, with the thread ids, and `prune.jsonl` one line per prune, with the deleted
and kept branches, the skipped projects, and the failed repositories and lookups. A settle failure still
lets the prune run. Edit the prompt file to change the routine. Change the interval,
pause or delete the task in T3's scheduled tasks, or ask an agent to call
`schedule_task` with `enabled: false` or `delete_scheduled_task`. Run the scripts by
hand to see what the next run would settle and prune:

```sh
uv run --no-project --python 3.11 python -B ~/.config/t3code/settle_children.py
uv run --no-project --python 3.11 python -B ~/.config/t3code/prune_branches.py --dry-run
```

### Daily Dependabot PR sweep

`t3code/dependabot_sweep.py` inspects open `app/dependabot` pull requests across all
non-archived `syz51` repositories in parallel via read-only `gh` calls, skips archived
repos and drafts, parses version bumps (including major bumps inside grouped PRs and
Cargo `0.x` minor bumps), deduplicates same-run Actions check attempts by workflow run ID
and start time, diffs against the prior `sweep.jsonl` snapshot (`changedSinceLastRun` and
`disappearedPrs`), emits compact JSON, and classifies each PR into an action bucket
(`ready_to_merge`, `update_branch`, `conflicting`, `failing_checks`, `major_bump`,
`pending_checks`, `no_ci`, `blocked`, `skip_draft`, `needs_review`). It never mutates
GitHub state.

A T3 scheduled task in the `.config` project runs daily at 10:30 local time (staggered
after the 09:30 VPS review and 10:00 fork sync) with `freshSession: true` and this prompt:

```text
Run the routine in ~/.config/t3code/dependabot-sweep.prompt.md exactly as written.
```

Each run plans, merges clean green non-major PRs pinned to the checked head commit
(skipping PRs owned by an open board task with extra manual checks), updates `BEHIND`
branches (enabling auto-merge where supported), requests `@dependabot rebase` once on
conflicts, inspects changed or untracked failures and major bumps to file board proposals
(without duplicates), verifies the remaining queue when PR mutations were performed, and
settles its own thread when nothing failed and no unboarded repo needs user action.
`~/.local/state/t3-dependabot-sweep/sweep.jsonl` logs one line per plan and verify call.
Run the planner by hand to preview what the next run would do:

```sh
uv run --no-project --python 3.13 python -B ~/.config/t3code/dependabot_sweep.py
```

## Rust build size

Every agent worktree of a Rust repository builds its own `target/` folder. A test build
of agent-board takes about 3 GB with Cargo's defaults and grows with each edit.
`cargo/config.toml` holds user-wide Cargo settings that shrink dev and test builds.
Link it on each Mac:

```sh
mkdir -p ~/.cargo
ln -s ~/.config/cargo/config.toml ~/.cargo/config.toml
```

If `~/.cargo/config.toml` already exists, move its settings into `cargo/config.toml`
first. The settings are:

- `profile.dev.debug = false`: skips DWARF debug info on dev and test builds so Cargo
  emits `-C strip=debuginfo` instead of macOS's default `-C split-debuginfo=unpacked`,
  avoiding unpacked `.rcgu.o` files in `target/debug/deps/` and Kache's `dsymutil`
  `.dSYM` bundles on every linked binary (which otherwise add >100 MiB per integration
  test binary and pin zero-hit checkout-scoped blobs in Kache's store). Panic messages
  still report `file:line` and `RUST_BACKTRACE=1` still prints demangled Rust function
  names. `split-debuginfo` is left unset so re-enabling debug info automatically restores
  Cargo's default unpacked DWARF. For a debugging session with full debug information,
  dependencies included, run
  `cargo build --config profile.dev.debug=true --config 'profile.dev.package."*".debug=true'`.
  `CARGO_PROFILE_DEV_DEBUG=true` alone covers only the workspace's own crates, since no
  variable can name the `"*"` package.
- `profile.dev.package."*".debug = false`: dependencies keep no debug information even
  when `CARGO_PROFILE_DEV_DEBUG=true` is set for workspace crates.

They override the same settings in a project's `Cargo.toml`. A project's own
`.cargo/config.toml` and `CARGO_PROFILE_*` variables override them again. Release
builds keep each project's settings.

Measured earlier on agent-board's `cargo test --workspace --no-run` (CPU seconds, on a busy
machine):

| Settings | Size, then after two edits | Full build | Rebuild after an edit |
| --- | --- | --- | --- |
| Cargo defaults | 2.8 GB, 3.2 GB | 316 s | 13.5 s |
| `debug = "line-tables-only"`, deps off | 2.0 GB, 2.3 GB | 266 s | 14 s |
| Same, without incremental compilation | 1.3 GB, 1.3 GB | 241 s | 54 s |

Incremental compilation stays on. Turning it off saves another 1 GB a worktree but
makes each edit-and-test loop about four times slower. The disk space alert's sweep
instead empties `target/` folders that agents have left idle (see
[Disk space alert](#disk-space-alert)).

One shared `CARGO_TARGET_DIR` for all worktrees would not help. Cargo locks the
whole build folder for each build, so parallel agents would wait on each other. The
worktrees of a repository would also overwrite each other's builds. Cargo's
fine-grained build locking and shared build cache were still unstable in Cargo 1.99.

To share compiled Rust and C/C++ artifacts across worktrees without sharing a
`CARGO_TARGET_DIR`, install [Kache](https://github.com/kunobi-ninja/kache) on each Mac.
Kache keeps one content-addressed store under `~/Library/Caches/kache` (auto-budgeted to
5% of the volume) and restores matching artifacts into each worktree's own `target/` via
APFS copy-on-write clones, so parallel worktrees share physical blocks without lock
contention. `kache/config.toml` is tracked directly in `~/.config/kache/config.toml` and
keeps `explain_miss = true`, `blaze = false`, and `seed_new_targets` /
`auto_share_target_files = false` (avoiding a `kache-engine` v2.3.1 daemon `.cargo-lock`
FD leak).

```sh
brew install kunobi-ninja/kunobi/kache
kache init --shims
rm -f ~/.local/lib/kache/shims/cargo
kache daemon install
```

Enable Kache machine-wide via `~/.zshenv` (leaving `cargo/config.toml` portable for CI
and machines without Kache) and keep its C/C++ shims ahead of `/usr/bin` in `~/.zprofile`
after macOS `path_helper` runs:

```zsh
# ~/.zshenv (opt out per command with RUSTC_WRAPPER="" or KACHE_DISABLED=1)
if [[ -z "${RUSTC_WRAPPER+x}" ]]; then
  _kache_bin="$(command -v kache 2>/dev/null || true)"
  if [[ -z "$_kache_bin" && -x /opt/homebrew/bin/kache ]]; then
    _kache_bin="/opt/homebrew/bin/kache"
  fi
  if [[ -n "$_kache_bin" ]]; then
    export RUSTC_WRAPPER="$_kache_bin"
    if [[ -d "$HOME/.local/lib/kache/shims" ]]; then
      export PATH="$HOME/.local/lib/kache/shims:$PATH"
    fi
  fi
  unset _kache_bin
fi

# ~/.zprofile (after `brew shellenv` and `~/.local/bin`)
if [[ -d "$HOME/.local/lib/kache/shims" ]] && [[ "${RUSTC_WRAPPER##*/}" == "kache" ]]; then
  export PATH="$HOME/.local/lib/kache/shims:$PATH"
fi
```

## Disk space alert

`disk-alert/disk_space_alert.py` warns when the Data volume runs low on free space
or when macOS approaches swap/memory exhaustion.
The `com.syz51.disk-space-alert` LaunchAgent runs its `check` every 10 minutes. Below
30 GB free (10^9 bytes, as `statvfs` reports space available to you) the level is
low, and below 20 GB it is critical. Falling to a worse level alerts at once, and
staying low or critical alerts again every 24 hours. A level eases only once free
space is 2 GB above its threshold, so a reading that hovers near one does not flap.

Each `check` also reads `sysctl vm.swapusage` and `kern.memorystatus_vm_pressure_level`
against the thresholds configured in `disk-alert/config.toml` (with optional host-local
overrides in `~/.local/state/disk-space-alert/config.toml` or `--config <path>`). It
alerts via macOS notification and board/Telegram (without spawning a T3 Code thread during
memory pressure) when used swap exceeds `swap_used_gb` (default 6 GB, with 1 GB hysteresis)
or when VM pressure reaches `pressure_critical_level` (4, critical), naming the three
largest processes by physical memory footprint (`top -l 1 -o mem`) together with each
one's working directory (`lsof`). Repeat memory notices are rate-limited
(`remind_after_hours`, default 24 hours) via
`~/.local/state/disk-space-alert/memory-state.json`, and `events.jsonl` logs
`memory_escalated`, `memory_reminder`, `memory_retry`, `memory_recovered`, and
`memory_error` records. Pass `--no-memory` to skip memory checks on a run.

By default, each alert posts a macOS notification and files a zero-token action ask on
the work board (`board ask`, which delivers immediately to Telegram), withdrawing the
open ask automatically when disk space or memory recovers (`--no-board` skips board/Telegram
alerts). When `board` fails outright, each check retries without repeating the macOS
notification; a timeout or response without an ask id is recorded and not retried so asks
are never duplicated. Optional interactive cockpit delivery is off by default
(`--no-interactive`); pass `--interactive-notify` (or deprecated alias `--t3-notify`) to
opt in. When enabled, the first alert of an episode calls `board host launch` (with
`--worktree none`) to open a read-only disk-investigation chat in whichever Layer-3
interactive host is configured on the device, persisting `host_session_id` and
`host_kind` in `state.json`; later alerts in the same episode reuse that session via
`board host send`. Getting back above 32 GB posts one "recovered" notification, withdraws
any open board ask, clears the episode session, and ends the episode. The state is in
`~/.local/state/disk-space-alert/state.json`, each alert adds a line to
`events.jsonl` there, and launchd writes errors to `launchd.log`.

A check logs and sends its alert, critical included, before any sweep starts, so a
slow sweep never delays it. While space is low, the check then removes the scratch
folders of idle Claude Code sessions, `/private/tmp/claude-<uid>/<project>/<session id>`, where Rust `target/`
folders and other build output pile up. A folder qualifies only when nothing in it, in
its transcript or in its subagent transcripts has changed for 24 hours, Claude Code's
registry of running sessions (`~/.claude/sessions`) does not list it, and no running
process names the session or works inside the folder. Anything that cannot be read
keeps the folder, and a sweep that fails does not stop the rest of the run.

The same sweep then empties idle Rust build output in agent worktrees: the cargo
`target/` folders in board daemon worktrees (`$BOARD_HOME/worktrees/<repo>/<name>`,
excluding `.build-cache`), optional T3 worktrees (`~/.t3/worktrees/<project>/<name>`, up
to six folders deep, outside hidden folders and `node_modules`), and in the Claude Code
worktrees (`<repo>/.claude/worktrees/<name>`) of the repositories those belong to.
For each folder marked by cargo's `CACHEDIR.TAG`, the sweep first takes every cargo
build lock in it without waiting, and skips the folder when a build holds one. While
it holds the locks, the folder qualifies only when nothing in it has changed for
6 hours (1 hour while space is critical) and no running process names it or works
inside it. The sweep then removes everything in the folder except the tag, the lock
files and the folders that hold them. A build that starts meanwhile waits on those
same locks, then starts afresh in a folder still tagged. The worktree's sources are
never touched; its next build is a full one. `--board-worktrees` and `--worktrees` point
the sweep at alternate folders.

Under low or critical disk space, the sweep also prunes board daemon CoW build-cache
slots (`$BOARD_HOME/worktrees/.build-cache/<repo>/<slot>`), skipping `.staging`,
recently active staging, Cargo-locked targets, and slots with open file handles or
running processes: oldest non-`_baseline` per-task slots under `low`, and `_baseline`
too under `critical`. After unpinning targets, `.build-cache` slots, or lingering trash
(and on `critical` space), the sweep runs `kache gc` when no `cargo`/`rustc` build is
active so newly unpinned APFS extents in `kache` are reclaimed.

The sweep renames each folder it removes into `~/.local/state/disk-space-alert/trash/`,
so it leaves its place at once, and then deletes it there. If the trash folder cannot
be made or a rename fails, the folder is deleted in place. A sweep stops after
`--sweep-minutes` (5 by default), so the run ends and launchd can start the next
check. Every later check first finishes what the trash still holds, even while space
is ok.

After the sweep, a separate notification says what was removed, and `events.jsonl`
gets a `swept` line listing the folders, plus a `sweep_stopped` line when the time
limit cut it short. `sweep --dry-run` lists what would go now, whatever the free space, `sweep` removes
it and logs it (exiting 1 when either part of the sweep failed), and `--no-sweep` turns the sweep off for a run. A simulated reading
(`check --free-gb`) never sweeps.

Install the alert and the proactive daily cleanup from the main checkout, which the
plists point to, and verify status. Both Air (30/20 GB) and Pro (80/40 GB, 1 TB disk)
run T3 Code with Antigravity:

```sh
# Air (30 GB low / 20 GB critical):
uv run --no-project --python 3.11 python -B ~/.config/disk-alert/disk_space_alert.py install
uv run --no-project --python 3.11 python -B ~/.config/disk-alert/disk_space_alert.py install-daily

# Pro (80 GB low / 40 GB critical):
uv run --no-project --python 3.11 python -B ~/.config/disk-alert/disk_space_alert.py install --low-gb 80 --critical-gb 40
uv run --no-project --python 3.11 python -B ~/.config/disk-alert/disk_space_alert.py install-daily

uv run --no-project --python 3.11 python -B ~/.config/disk-alert/disk_space_alert.py test
uv run --no-project --python 3.11 python -B ~/.config/disk-alert/disk_space_alert.py status
```

`install-daily` writes and loads `com.syz51.disk-space-daily` (daily at 04:30 local time;
`launchd` runs missed calendar jobs on wake). Regardless of free space, `daily` empties
leftover trash, sweeps idle Claude Code session scratch (>=24 hours) and idle Cargo
`target/` folders in agent worktrees (>=24 hours), removes clean merged worktrees across
`$BOARD_HOME/worktrees/` (excluding `.build-cache`) and optional `~/.t3/worktrees/`
(>=48 hours idle, no open files or running processes, no active or recent daemon run in
`$BOARD_HOME/state/daemon.db`, no active or recent T3 thread when optional
`statev2.sqlite` is present, no secret `.env*` files, and `HEAD` reachable from
`origin/HEAD` or the main checkout's upstream), safely prunes merged local branches across
managed repositories
(`~/.config`, `~/.local/state/config-sync/repos.txt`, and `~/.local/share/agent-board/config.toml`
`[projects]` / `[board_projects]`) using lowercase `git branch -d` only (skipping current `*`
and linked worktree `+` branches, default/protected branches `main`/`master`/`fork`/resolved
`origin/HEAD`, and any branch committed or created/updated within 24 hours; run
`disk-alert/disk_space_alert.py prune-branches --dry-run` to preview on demand), drops older duplicate Playwright browser revisions in
`~/Library/Caches/ms-playwright` (>=24 hours idle when Playwright is not running), and
runs safe tool cache cleanups (`uv cache prune` with a 300s timeout and lock pre-check,
with both `com.syz51.disk-space-alert` and `com.syz51.disk-space-daily` launched via
`uv run --no-cache` so neither runner holds `uv`'s cache lock against `uv cache prune`,
and timeouts recorded as warnings rather than job failures; `brew cleanup --prune=14 -s` when `brew` is idle; and `bun pm cache rm` when
`~/.bun/install/cache` exceeds 1 GB and no Bun install is running). It never touches live
browser caches, `~/.cargo/registry`, Colima disks, T3 databases, downloads, or user
documents. Normal daily runs log a `daily` record to `events.jsonl` quietly and notify
only on failure; `daily --dry-run` previews without modifying anything. A non-blocking
`sweep.lock` (recording the holder PID and recovering stale locks left by dead PIDs)
prevents overlapping `check` and `daily` runs from colliding.

`install --dry-run` and `install-daily --dry-run` print their plists without loading
them, and `uninstall` / `uninstall-daily` unload and remove them. To change a threshold
or schedule, run `install` or `install-daily` again with the new options. Both
LaunchAgents run with `ProcessType` Standard rather than Background, so macOS does not
throttle sweeps. A one-off run with
`check --free-gb 15 --state-dir <scratch folder>` simulates a disk reading without
touching the real state, and `check --dry-run --swap-used-gb 8 --memory-pressure normal`
or `check --dry-run --memory-pressure critical` previews a memory/swap alert without
writing state, notifying, or sweeping.

## Verification

From the repository root, run the focused local suites. The first line installs Playwright
and headless Chromium for the `agents/factory/ui` end-to-end tests. Without it, those tests
skip with a warning. It only downloads what is missing, and git ignores what it installs.

```sh
sh agents/skills/headless-browser/scripts/setup.sh
nvim --headless -u NONE -l nvim/tests/config.lua
bun test gemini agents/hooks agents/tests agents/factory
bun agents/factory/cli.js setups --check
uv run --no-project --python 3.11 python -B -m unittest discover -s rex/tests -v
uv run --no-project python -B shell/test-startup-fixes.py -v
uv run --no-project python -B shell/test-vp-launcher.py -v
uv run --no-project python -B shell/test-tailscale-launcher.py -v
uv run --no-project --python 3.11 python -B -m unittest discover -s t3code/tests -v
uv run --no-project --python 3.11 python -B -m unittest discover -s disk-alert/tests -v
uv run --no-project --python 3.11 python -B -m unittest discover -s cargo/tests -v
uv run --no-project --python 3.11 python -B -m unittest discover -s kache/tests -v
uv run --no-project --python 3.11 python -B -m unittest discover -s config-sync/tests -v
uv run --no-project --python 3.11 python -B -m unittest discover -s fleet-profiler/tests -v
uv run --no-project --python 3.11 python -B -m unittest discover -s orca/tests -v
uv run --no-project --python 3.11 python -B -m unittest discover -s agent-board/tests -v
```

The `agents/tests` and `gemini` suites run offline and in CI:

- `agents/tests/config.test.js`: shared layout invariants (retired `claude/`/`.claude-plugin/`/`CLAUDE.md`,
  root `AGENTS.md`), self-authorizing limit comment check, `Loosens:` numeric limit gate,
  `gemini/hooks.json` and `codex/hooks.json` hook wiring and timeouts, `board-hook.sh` and
  `board install codex --check`, the six dotfiles skills, `desktop` MCP launcher, `git/ignore`
  and `.gitignore`, local-login hygiene, CI release downloads, model allowlist, and
  `agent-board/telemetry-schedules.example.toml`.
- `gemini/gemini-md.test.js` & `gemini/skills-catalog.test.js`: `gemini/GEMINI.md` lean core
  budget, `gemini/docs/*` reference pointers, hook/MCP alignment, and the six dotfiles skill
  frontmatter/hygiene pins.
- `agents/tests/lib/*.test.js`: shared helpers on synthetic traces (`stream.js`, `process.js`,
  `cleanup.js`, `command.js`, `conversation.js`, `hooks/block-installs.js`).
- `agents/tests/no-session-env.test.js`: `agents/bin/no-session-env` removes every session
  variable, keeps the rest unchanged, passes arguments and exit status through, works through
  a symlink, ignores caller `bunfig.toml`/`.env`, and restores `NAME=value` arguments.
- `agents/tests/cheatsheets.test.js`: `cheat-sheets` skill script against a synthetic page
  and local server.
- `agents/tests/headless-browser.test.js`, `codex-trust-hooks.test.js`,
  `diff-review-loosens.test.js`, `public-hygiene.test.js`: headless browser wrapper, Codex
  hook trust automation, `diff-review` weakened-guarantee fixture (`RUN_AGY_LIVE=1` optional
  live check), and public-repo secret/hostname hygiene.
- `agents/factory`: offline suites against synthetic transcripts and fake `agy-run`, `claude`,
  `gh`, `launchctl`, `board`, and `cargo` programs.
