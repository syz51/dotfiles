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
| Neovim | Git and network access for lazy.nvim/plugin bootstrap; additional language tools for enabled integrations. The TeX workflow uses Tectonic and Skim on macOS. |
| mpv | mpv; the uosc and thumbfast scripts and their bundled assets are included. |
| Agent tools | Antigravity / Gemini 4 Neon (`gemini/`) on both Macs as the active harness; dormant Claude Code (`claude/`, Air-only history — see [No Claude on the Pro](#no-claude-on-the-pro)) and Codex (`codex/`) configs remain tracked for shared hooks/factory/tests. Review settings, permissions, and hooks before enabling them; the tracked hooks invoke `~/.atuin/bin/atuin`, `~/.bun/bin/bun`, `gemini/hooks/run-hook.js` (wrapping `claude/hooks/*.js`), and, through `claude/hooks/board-hook.sh` and `claude/hooks/open-items.js` when installed, `~/.cargo/bin/board` (see [Work board](#work-board)). |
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
changes and no commits of its own; it never stashes, resets or merges. One exception:
a Claude Code plugin install, update or enable rewrites `claude/settings.json` in its own
key order and layout. When that unstaged rewrite on `main` is the only tracked change and
its parsed JSON still equals `HEAD`'s, config-sync writes the committed text back; any
other change stays. Otherwise it leaves the checkout as it is and files one Feedback
report about `config-sync` per distinct set of problems: off `main`, tracked changes,
diverged, a fast-forward that failed (an untracked file in the way, say), a failed
restore, a failed `headless-browser` setup, a `gemini-mcp` config error, a fetch failing
for over 24 hours, or an
instruction/launcher link (`~/.claude`, `~/.gemini/config`, Codex's `AGENTS.md`, or
`~/.local/bin/tailscale` when `Tailscale.app` is installed) that is a copy, wrong link,
broken link, or missing. Under `~/.gemini/config`, `GEMINI.md`, `SKILLS_CATALOG.md`,
`hooks.json`, the dotfiles skill links, and `~/.local/bin/gnotebook*` stay verified as
symlinks, while `~/.gemini/config/mcp_config.json` accepts either a symlink to
`~/.config/gemini/mcp_config.json` or a `0600` regular JSON file (for example when T3 Code /
Antigravity replaces the symlink to add a host-local `t3-code` relay entry). When it is a
regular file and `~/.config` is clean on `main`, `config-sync` merges tracked `mcpServers`
additions, updates, and removals (tracking synced server names in `state.json` and
bootstrapping from `gemini/mcp_config.json`'s Git history on first run) while preserving
host-local entries without committing them or reporting link drift. When `~/.config` is
clean on `main` and the fetch succeeded, it
also checks whether `claude/skills/headless-browser`'s installed Playwright package and
`chromium-headless-shell` binary match `package.json` and runs
`claude/skills/headless-browser/scripts/setup.sh` if they drifted or are missing. A Mac
without the `claude` command (and no `~/.claude`)
needs no `~/.claude` link, and a Mac without the `codex` command (and no `$CODEX_HOME` / `~/.codex`)
needs no Codex `AGENTS.md` link. It uses plain `board feedback` where the
installed CLI lacks `--about`, and a macOS notification when the board is unreachable.
A live suite run fails when `~/.claude` changes under it. So each live suite holds a lock
from setup to teardown, renewed before each session:
`~/.local/state/config-sync/locks/live-suite-<pid>-<suite>.lock`, holding its PID. While a
lock's process is alive, a check skips everything: the pull, the `settings.json` restore
(which rewrites a file the run guards) and the link checks. It looks again after the
fetch, which can take minutes. It logs the skip, and the next check after the run does
all of them. A lock that cannot be read, with text that is not a PID, a dead PID, or an
age over 3 hours (a reused PID) is stale, and the check removes it, so a killed run does
not stop pulls.
State is in `~/.local/state/config-sync/state.json`, each pull, restore, report or skip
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
checkout), without the `claude/settings.json` restore or instruction-link checks that apply
only to `~/.config`.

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
Pro now run **Antigravity / Gemini 4 Neon** (`gemini/`) as the active harness (with no active
Claude or Codex subscription). The Pro keeps this checkout, `config-sync`, the storage pool
and runner, T3 Code (Antigravity), `board watch` (configured with Antigravity / Gemini 4
Neon), and `disk-space-alert` / `disk-space-daily` (`--low-gb 80 --critical-gb 40`). Only
dormant Claude Code installs/plugins and the `claude-factory` `friction` and `weekly`
LaunchAgents remain Air-only. The Pro's earlier Claude data is in `cloud:archive/pro-claude/`.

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
`claude/hooks/node-repos.json` lists, such as T3 Code, whose server needs Node.js. There,
`BUN_OPTIONS=--bun` still makes `bun run` start bun for a script that calls `node`, so run
its scripts with `node` directly or with `BUN_OPTIONS= bun run <script>`.

`~/.zshenv` on each Mac also puts `$HOME/.bun/bin` on `PATH`, so non-interactive shells,
such as `ssh` commands, find `bun` and `bunx`.

Projects such as the T3 Code fork run their tasks with Vite+ (`vp`), but no global Vite+ is
installed: its installer needs pnpm or downloads its own Node.js and pnpm. Instead,
`shell/bin/vp` runs the nearest `node_modules/.bin/vp` above the working directory, so
each project runs its own lockfile version. A project's `vp` can start `vp` outside the
project, as T3 Code's desktop build tests do in temporary fixtures. Then the launcher runs
the `vp` whose absolute path is in an ancestor process's arguments. Otherwise, outside a
project it exits with status 127 and says to run `bun install`. Link it on each Mac:

```sh
ln -s ~/.config/shell/bin/vp ~/.local/bin/vp
```

Tailscale on macOS installs its CLI inside `/Applications/Tailscale.app/Contents/MacOS/Tailscale`,
which is not on `PATH` in non-interactive agent shells (`zsh -c`) or SSH sessions. A direct
symlink into `~/.local/bin/tailscale` crashes on macOS (`Fatal error: The current
bundleIdentifier is unknown to the registry`) because macOS resolves the app bundle from
`argv[0]` without following symlinks. `shell/bin/tailscale` `exec`s the app bundle's binary
at its bundle path (checking `/Applications/Tailscale.app` and `~/Applications/Tailscale.app`,
then falling back to any other `tailscale` binary on `PATH`), and `config-sync` verifies the
link whenever `Tailscale.app` is installed. Link it on each Mac:

```sh
mkdir -p "$HOME/.local/bin"
ln -sfn ~/.config/shell/bin/tailscale ~/.local/bin/tailscale
```

A process that an agent starts from its Bash tool inherits the Claude Code session's
variables: `CLAUDECODE`, `CLAUDE_*` (such as the entrypoint, effort, session id and
messaging token), `AI_AGENT` and the hosting app's `T3CODE_*`. A `claude` that such a
process starts, such as one a dev server spawns, then acts as a child of that session. It
logs the session's entrypoint and takes its flags. `claude/bin/no-session-env` runs its
arguments without those variables and keeps the rest of the environment. Without
arguments, it prints the cleaned environment. The pattern also matches variables set on
purpose, such as `CLAUDE_CONFIG_DIR`; put them back as with `env`:
`no-session-env CLAUDE_CONFIG_DIR=/cfg command`. `claude/bin/session-env.js` holds the
pattern, which the live test harness also uses for its child sessions. Link it on each
Mac:

```sh
ln -s ~/.config/claude/bin/no-session-env ~/.local/bin/no-session-env
```

Review and apply the targeted startup changes to `~/.zshrc` and `~/.bashrc` with:

```sh
uv run --no-project ~/.config/shell/apply-startup-fixes.py
uv run --no-project ~/.config/shell/apply-startup-fixes.py --apply
```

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

## Neovim and optional tools

Neovim bootstraps lazy.nvim and installs configured plugins on first launch,
requiring Git and network access. `nvim/lua/config/lazy.lua` stores the per-host
`lazy-lock.json` under `vim.fn.stdpath("state")` (`~/.local/state/nvim/lazy-lock.json`),
and `nvim/.gitignore` ignores `/lazy-lock.json`, so local plugin updates do not dirty
`~/.config` or stall `config-sync`. Inspect `nvim/lazyvim.json` and
`nvim/lua/plugins/` for language integrations. For TeX, install Tectonic and Skim;
the macOS annotation protection also uses the system `osascript` and PDFKit.

Active sessions run on **Antigravity / Gemini 4 Neon** (`gemini/GEMINI.md`, with no active
Claude or Codex subscription). The dormant `claude/CLAUDE.md` and `codex/` configs remain
tracked for shared hooks, factory code, and tests until their removal is decided. As a
backstop, `guard-runtimes` blocks a shell command named `codex` (also through
`bunx @openai/codex`) and commands that select a disallowed Claude model (Sonnet, or any
Fable other than 5.2) via `--model`/`--fallback-model` or `ANTHROPIC_MODEL`/`CLAUDE_MODEL`
assignments; it does not see other launchers or the T3 delegate tools. Tools that
read past Claude Code or Codex sessions under `~/.claude` and `~/.codex` still read them.

`codex/config.example.toml` is a reference configuration. Review and adapt it
before creating a local `codex/config.toml`, which is intentionally ignored.
Codex expects its configuration under `~/.codex`; review your existing files
before linking that location to `~/.config/codex`. Claude Code likewise needs
its files at the location expected by your installation (normally `~/.claude`).
Link the whole `claude/hooks` directory, not single scripts: the Bash guards import
`claude/hooks/shell.js`, and a guard that cannot load it fails open.
`codex/hooks.json` runs the same guards on Codex shell calls, which Codex names `Bash` in
hook input. It runs them from the checkout, `~/.config/claude/hooks`, so Codex needs no
`~/.claude` link, as on the Pro. Approve changed hooks as [Work board](#work-board) says.
The shell guards see only Bash tool calls, so `claude/settings.json` sets `disableSkillShellExecution`: a
`` !`command` `` line in a user, project or plugin skill or custom slash command is
replaced with a placeholder instead of running unchecked before the model reads it.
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
guard-pr-merge (Claude Code and Antigravity) enforces the merge rule in `claude/CLAUDE.md`'s
and `gemini/GEMINI.md`'s Autonomy section on both `gh pr merge` shell calls and T3 Code's
`pull_request_merge` MCP tool (`mcp__t3-code__pull_request_merge` / `mcp_t3-code_pull_request_merge`,
including deferred `mcp__t3-code__tool_call` / `mcp_t3-code_tool_call` invocations, direct or nested inside `call_mcp_tool`,
refusing `stack=true`, invalid arguments, drafts, behind/dirty branches, failing/pending/missing
checks, stale/missing `expectedHeadSha`, and remote `environmentId` calls without explicit
`repository` and `number`). Before a `gh pr merge` runs, it reads the pull request with `gh pr view` and refuses
`--admin`, a draft, a branch that is `BEHIND` or `DIRTY`, and a pending or failed check on the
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
stand for a skipped job whose name a skipped job of another workflow shares. One GraphQL call reads the steps and annotations, only when every failed
check is a failed Actions job. It adds about 0.75 seconds and costs about 12 GraphQL rate-limit
points. It filters by github.com's Actions app, so on another host such jobs stay failed. Once no
check is pending or failed, the guard expects a check from the CI that runs on every pull
request. One GraphQL call reads each file in `.github/workflows` at the head commit and on
the base branch, and `.circleci/config.yml` at the head commit; `Bun.YAML`
parses the workflows. A workflow is expected when its `on:` has `pull_request`, at the head
commit, or `pull_request_target`, on the base branch that GitHub runs it from, with no
`paths`, `paths-ignore`, `branches`, `branches-ignore` or `types` filter, in string, list or
map form. The guard refuses, naming each one, until the rollup has a check run with the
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
lets a merge pass before the Actions runs appear. A workflow with a filtered pull request
trigger is not expected, so its check can still arrive after the merge. A workflow file that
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
`claude/hooks/auto-merge.js` (Claude Code and Antigravity, a PostToolUse hook on Bash/`run_command`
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
guard-main-checkout (Claude Code and Antigravity via `gemini/hooks/run-hook.js`) blocks commands that switch, move or reset a main
checkout's branch or set its work aside: git `switch`, `checkout` of a branch,
`checkout -f`, `reset` to another commit or with `--hard`, `--keep`, `--merge` or
`--soft`, `merge`, `rebase`, `pull`, `stash`, `bisect`, `gh pr checkout`, and `gh pr merge` without an explicit `-R`/`--repo` flag (with `-R`/`--repo`, `gh` sets `CanDeleteLocalBranch` to false and leaves the local checkout untouched; `GH_REPO` alone does not set the flag, so it stays blocked). Their
continue, abort, list and show forms, file restores (`git checkout -- <path>`,
`git reset -- <path>`), fast-forwards, a clean switch back to the default branch and
branch-changing commands in a linked worktree still run. A fast-forward is a `merge` or `pull` whose
last of `--ff`, `--no-ff` and `--ff-only` is `--ff-only`, with only output options,
`--no-edit`, `--no-autostash`, `--no-rebase` or `--rebase=false` beside it, spelled out,
no refspec that forces (`+a`) or names a destination (`a:b`), and no global `-c`. Any
other option, such as `-s ours` or `--autostash`, makes it an ordinary merge or pull. A
switch back is `git switch <name>` or `git checkout <name>` (with `-q` at most) where
`origin/HEAD` names that branch and no tracked file has changes. Neither loses work, so
agents may update a shared checkout without asking the user again. A main checkout
is one whose git directory is the common git directory. Repositories in the temporary
directory or Claude Code's `/tmp/claude-<uid>` scratch folder are a session's own and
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
change the branch, as `echo feature | xargs git checkout` can, but not file restores after
`--`, aborts, continues and stash or bisect reads. Anywhere, it refuses a bare `git` that
`xargs` supplies the subcommand to, since the added words can hold `-C <path>`, and
`git config` with added words unless it only reads. It also refuses `gh` when `xargs` supplies its subcommand, and an
opaque command, in a main checkout. Everywhere (main checkouts, linked worktrees, and
temporary directories), it also uses `claude/hooks/worktree-in-use.js` to refuse
`git worktree remove <path>` (including `-f`/`--force`) while another local process has its
cwd at or under `<path>` (checked via `lsof` and `ps`, excluding the caller's own process
tree) or an active T3 Code thread, run, turn, pending runtime request, or subagent is bound
to `<path>` (checked read-only against `~/.t3/userdata/statev2.sqlite` / `$T3CODE_HOME` if
present, excluding `T3CODE_THREAD_ID`); it names the blocking PIDs/commands or thread IDs,
and fails open with a stderr warning if the process or T3 state check fails or the target
cannot be statically resolved (dotfiles-423). It fails
open when it cannot tell the repository, such as with `--git-dir` or a directory held
in a variable, and for scripts nested too deeply to parse.
guard-file-writes (Claude Code `Write|Edit` in `claude/settings.json` and Antigravity
`write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|sed_file`
via `gemini/hooks.json` and `gemini/hooks/run-hook.js`) enforces three offline PreToolUse
checks using `realpathSync`-backed target resolution (following symlinks and falling back to
the nearest existing ancestor for new files): (A) denies writes/edits to non-git phantom
directories under `~/.t3/worktrees/<repo>/<dir>` or `<repo>/.claude/worktrees/<dir>` or to a
different sibling worktree than the session's `cwd` worktree, naming the corrected path in
the active worktree; (B) denies edits/writes whose resolved target (including through symlinks
such as `~/.config/local/...`) lies inside a shared main checkout (not gitignored, not in a
linked worktree or submodule of one, not temp/scratch, and not `claude.mainCheckout=allow`),
with a narrow single-use 120s override (`bun "$HOME/.config/claude/hooks/guard-file-writes.js" allow-once <path>`)
for explicit user-requested edits without loosening `git config claude.mainCheckout`; and (C)
on write/create tools (`Write`, `write_file`, `write_to_file`), denies creating unignored
secret-like filenames (`token`, `*.pem`, `*.key`, `.env*` excluding `.env.example`) inside
any git checkout (including linked worktrees), pointing to `.gitignore` while exempting
gitignored paths, temp/scratch roots, and explicit test fixture directories.
guard-asks checks each board `ask_user` call against
`claude/hooks/ask-policy.json`, the reasons the Autonomy section of `claude/CLAUDE.md` and
`gemini/GEMINI.md` let agents notify the user for: `design`, `cost`, `irreversible`, `outside`,
`only-me`, `security` and `intent`. An ask
must name one as `Reason: <name>`, and an `action` ask, which hands the user a step, must
name `only-me`. Otherwise the hook refuses the ask and lists what the agent should do
instead. Edit the JSON file to change the reasons. Claude Code (`claude/settings.json`) checks
only the MCP `ask_user` tool (not the `board ask` CLI); Antigravity (`gemini/hooks.json`) checks
both lazy/eager MCP `ask_user` calls (`call_mcp_tool`, `mcp_board_ask_user`) and `board ask` CLI
invocations through `run_command`.
open-items (Claude Code and Antigravity via `gemini/hooks/run-hook.js`) runs at `Stop` and
reads the reply. In a repository with a work board, it checks the reply's `Open items:` label
section (no heading scan or lead-label scan): it blocks the stop once when a tool-using turn
(read from the transcript) has no `Open items:` label or an empty one, or when an entry under
`Open items:` names no task or ask and no reason why it needs no work (`none` or
`no action: <reason>`). This enforces the Work board rule of `claude/CLAUDE.md` and
`gemini/GEMINI.md` across every turn, including after `task_done`, no-task threads and
delegated children (`delegate_task` and `t3_thread_launch`). It passes through when a turn
produced no assistant reply (empty/whitespace message or abnormal Antigravity `Stop`
termination such as `ERROR`/`429`, `USER_CANCELED`, or `TERMINAL_CUSTOM_HOOK`) and in native
Antigravity `invoke_subagent` sessions (which report to their parent instead of filing on the
board). The board's own Stop reminder fires only after `task_done` or a release.
The hook is a reminder: the next stop passes. Edit `claude/hooks/open-items.json` to change
the exempt patterns, or set `enabled` to `false` to turn it off.
deck-view (Claude Code and Antigravity via `gemini/hooks/run-hook.js`) also runs at `Stop`. `claude/bin/deck-view <deck.pptx>`
renders a deck with LibreOffice (`soffice`) and `pdftoppm` into one HTML page that shows
one slide at a time, with Prev and Next buttons and the arrow keys. It prints the page's
path for the T3 `html_render` tool and records the deck's sha256 in
`~/.cache/deck-view/shown.json`. When a recorded deck changed since its render and the
session's transcript names it, the hook blocks the stop once and asks for a new render. A
deck never rendered is not watched. Link the command on each Mac:
`ln -s ~/.config/claude/bin/deck-view ~/.local/bin/deck-view`.
guard-wakeup (Claude Code and Antigravity via `gemini/hooks/run-hook.js`) also runs at
`Stop`. When a reply promises a timed check-back (such as "Checking back in 4 minutes") or
an automatic wakeup/continuation after an in-flight event without any active timer, PR
watch, delegate, subagent, or background task in the session transcript, the hook blocks
the stop once so the agent starts the wake mechanism or revises the reply. Set
`GUARD_WAKEUP=off` to disable it in tests.
`claude/settings.json` cuts worktrees from the local HEAD (`worktree.baseRef` `head`) so
they keep unpushed commits. Before EnterWorktree or an Agent call with worktree
isolation, `claude/hooks/freshen-base.js` fetches the checkout's default branch and
fast-forwards it when it is checked out, has no tracked changes and is strictly behind
its remote, so the worktree does not start on stale code. It leaves any other branch
alone, tells Claude when it fast-forwarded or why it did not (including a failed fetch),
and never blocks the call. Its fetch never prompts for credentials, and parallel calls
take turns on a lock in the repository's git folder, so one fetches for all of them.
Worktrees cut without a tool call, such as T3's `delegate_task` worktrees and
`claude --worktree` sessions, get a check at session start instead.
`claude/hooks/stale-base.js` acts in a clean linked worktree whose HEAD has no commits of
its own. It fetches origin's default branch with a 4-second limit, sharing
`freshen-base.js`'s lock. It warns Claude to fast-forward when HEAD is behind that branch.
It never changes the worktree. It stays quiet in a main checkout, with tracked changes,
on a branch with its own commits or another upstream, and when HEAD is current. When the
fetch fails, it compares with the last fetched branch and says so. It adds about 1 to 2
seconds to the start of such a session, and about 0.2 seconds offline. Claude Code reads
hooks when a session starts, so a session that started before config-sync installed a
hook never runs it.
In a worktree-isolated session, Claude Code refuses each Bash command that it cannot
verify stays in the worktree. This guard runs inside Bash execution, after every hook,
and no setting turns it off. `claude/hooks/worktree-rule.js` tells the session which
forms the guard refuses, as measured on Claude Code 2.1.319, so agents write around them.
It speaks after a successful EnterWorktree, for the worktree that was entered. It also
speaks when a subagent starts, and at session start or after compaction, when the working
folder is under `.claude/worktrees/`. T3 worktree threads live elsewhere and run without
the guard. Re-measure the forms when a Claude Code update changes the
guard's messages.
After a context compaction, Claude Code re-attaches skills invoked earlier in the session as
"for context only" guidelines. `claude/hooks/compact-skills.js` runs on `SessionStart` only
for source `compact` (adding nothing on `startup`, `resume` or `clear`) and injects a
one-line reminder that loaded skills still apply and to invoke the skill again before the
next step it covers.

`claude/settings.json` sets `autoCompactWindow` to `200000`, the context window that Claude
Code compacts against. It compacts about 33K below the window, so near 167K instead of near
967K for Opus 5.5's 1M window, preventing long threads from re-reading hundreds of thousands
of tokens on every call. The value applies to every Claude Code session, subagents included,
on the Air. It was `300000` (compacting near 267K) from 2026-11-06 until 2026-11-08 14:47Z
(PR #148), then trialed and kept at `200000` after measuring 15 full UTC days (2026-11-09 to
2026-11-23, archived at `cloud:archive/air-2026-11-24/air-claude-projects-2026-11-24.tar.zst`)
against the 300K baseline (`2026-11-06` to `2026-11-08 14:47Z`, 2.62 days):

- Cache-read tokens per main-thread call fell 40% (`150K` -> `90K`; `102K` on `11-09`..`10`
  before the `11-11` instruction trim), and calls above 200K context fell from `26.0%` to `0.0%`.
- Total cache-read tokens per day fell from `3.55B` main / `4.22B` all per 24h (`1.85B / 2.28B`,
  `3.31B / 4.03B`, `4.14B / 4.75B`) to `0.47B` main / `0.59B` all (`0.79B / 1.03B` in
  `11-09`..`13`). Because daily volume also varied, normalized by paginated board tasks done
  across all 13 boards (`1,040` in the baseline vs `1,654` over `11-09`..`23`), total cache
  reads per done task fell 50% (`10.6M` -> `5.3M`; `5.7M` over `11-09`..`22` before Antigravity
  tasks, `6.7M` in `11-09`..`13`, and `19.2M` -> `9.6M` excluding `board-feedback`).
- Compactions rose from `4.9` to `7.7` per 1K main calls (`0.55` -> `0.17` per session overall,
  `0.55` -> `0.29` excluding temp folders, `2.35` -> `3.12` per 100+-call session), with median
  auto trigger `268K` -> `168K` and median compaction duration `69s` -> `60s`. Across 600
  auto-compactions there were `0` `"Autocompact is thrashing"` system notices, `100%` resumed
  with follow-up calls (`99.8%` with tool calls), and `0` back-to-back compactions within 5 calls.
- Holding pricing fixed at Opus 5.5 rates, net main-thread cost per 1K calls fell 14.4%
  (`$61.42` -> `$52.55`): cache-read savings (`-$11.96`) clearly outweighed higher 1h cache
  writes (`+$4.41`, including ~37K median first-request write after each compaction).

`200000` stays the floor because values below `200000` turn off background compaction summaries
and increase compaction cache-write and file re-read overhead for smaller read savings. To
reverse, change `autoCompactWindow` in `claude/settings.json` (for example `300000`, or
`233000` to target a ~200K trigger) and update this section and `claude/tests/config.test.js`.

Do not replace an existing tool home without backing up its local data.

Every request of every session and subagent carries `claude/CLAUDE.md`, so it holds only
what most turns need. Procedures that few turns need are in `claude/reference/`, each
behind one pointer line in the section it belongs to: `storage.md`, `feedback.md`, `review.md`,
`merge.md`, `delegation.md`, `t3-delegation.md`, `t3-settle.md`, `writing.md` and `held-branch.md`. A session reads one
through `~/.claude/reference/<name>.md` when its pointer applies. Each file keeps its
rules word for word and states that they have the instructions' force. The comment above
`POINTERS` in `claude/tests/config.test.js` gives the sorting rule: a rule stays when an
agent cannot see its trigger coming, a procedure whose trigger is a visible tool call or
event moves behind a pointer that names it, and a hook-enforced rule keeps only the line
that avoids the hook. To move another rule, move its lines unchanged, leave a pointer that
names when to read the file, and change the pins in that test file, which also holds the
size budget of `claude/CLAUDE.md`. The budget sits just above the current size: a new rule
displaces text instead of raising it. Claude Code's own on-demand mechanisms do not fit
these triggers: `@` imports load at launch, and rules in `~/.claude/rules/` load at launch
unless `paths:` ties them to file reads. `codex/AGENTS.md` reads no reference files and keeps its rules in
place. The factory reads the instructions too: the judge in
`claude/factory/scoring/score.js` gets the reference files appended, the proposer in
`claude/factory/scoring/propose.js` may edit them, and
`claude/factory/board/proposal.js` requires the Work board section to be identical in
both files, so no Work board rule moves. The three agents in `claude/agents/` deny the tools no subagent uses
(`ReportFindings`, `ListAgents`, the claude.ai connectors, and computer use for the two
read-only agents), which shortens each subagent request. `explorer` and `worker` also
deny `mcp__t3-code__request_secret`, `mcp__t3-code__delegate_task`,
`mcp__t3-code__create_threads`, the `mcp__t3-code__t3_thread_*` tools and the
`mcp__board__*` write tools, keeping asks, board writes and thread/secret calls in the
parent session.

Six skills live here: `headless-browser`; `cheat-sheets`; `ui-climb`; `diff-review`, the
recipe of the `reviewer` agent that the Review section of `claude/CLAUDE.md` starts;
`full-stop`, which finishes a change but holds its pull request as a draft for the owner's
merge when the user says "full stop"; and `work-stages`, which the
Workflow sections of `claude/CLAUDE.md` and `codex/AGENTS.md` point non-trivial work at,
for Claude Code and Codex alike. Claude Code finds them through `~/.claude/skills` when
`~/.claude` links to `~/.config/claude`; otherwise link each skill into `~/.claude/skills`.
`cheat-sheets` finds and downloads sheets from cheat-sheets.org into
`~/.cache/cheat-sheets`. That site states no license, so never commit a downloaded sheet
or a copy of its page; its test uses a synthetic page. Link `work-stages`
for Codex too, after checking that nothing is at the target:

```sh
mkdir -p "${CODEX_HOME:-$HOME/.codex}/skills"
ln -s ~/.config/claude/skills/work-stages "${CODEX_HOME:-$HOME/.codex}/skills/work-stages"
```

The other skills named in `claude/CLAUDE.md` are maintained separately from dotfiles.
Install the needed skills and their references from
[syz51/skills](https://github.com/syz51/skills#install-skills), for example with
`bunx skills add syz51/skills`, selecting the agents you use. Claude Code
discovers personal skills under `~/.claude/skills`; see
[Extend Claude with skills](https://code.claude.com/docs/en/skills).

On the two managed Macs, the managed skills workflow is `agent-skills` (private
`syz51/agent-skills`; named `codex-skills` until 2026-11-13). Its install root is
`~/.local/share/agent-skills`, with the source checkout in `repository/`, the installed
releases in `releases/`, the `current` link to the active release, `public-export/`,
`config.json` and the feedback store `skill-feedback/`. Its cache is
`~/.cache/agent-skills`, and its LaunchAgent labels are `com.syz51.agent-skills.sync`,
`.weekly`, `.public-export` and `.monitor`; each Mac runs only the jobs the workflow
assigns to it.

`~/.claude/skills` is the single discovery root. Each of the five active managed skills
(`typescript`, `rust`, `tauri`, `content-research-writer` and `find-skills`) is a one-hop link
there to `~/.local/share/agent-skills/current/skills/<skill>` (the outdated `frontend-ui` skill
is disabled and not routed globally). The workflow keeps no managed
links in `~/.agents/skills` or `~/.codex/skills`. The six dotfiles-owned skills stay
tracked in `claude/skills`, and `.gitignore` ignores every other entry there, so the
managed links are never committed. Preserve the source checkout and these links, and
update the managed source rather than editing installed releases. Dotfiles alone does not install skills,
configure feedback capture, or create the daily maintenance and audit jobs;
those are configured separately through the managed skills workflow. Keep
machine-specific links, credentials and job state outside this repository.

Git reads `git/ignore` from `~/.config/git` on its own. Set shared Git defaults
directly in `~/.gitconfig` (which keeps identity and credentials) rather than
including a file under `~/.config/`: macOS read-only sandboxes (such as
Antigravity's `research` subagent) allow reading `~/.gitconfig` while blocking
`~/.config/`, so an `[include]` pointing into `~/.config/git/` makes `git` fail
with exit 128 (`Operation not permitted`):

```sh
git config --global core.untrackedCache true
```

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

`claude/factory/` measures and improves this Claude Code setup. It reads the session
transcripts under `~/.claude/projects`, and for metrics also the Codex rollouts under
`${CODEX_HOME:-~/.codex}/sessions`, and keeps its reports, scores, benchmark results
and proposal records in `${XDG_DATA_HOME:-~/.local/share}/claude-factory/`, never in this
repository. Commands that call a model state a budget and stay within it.

```sh
bun ~/.claude/factory/cli.js metrics            # last 7 days vs the week before
bun ~/.claude/factory/cli.js audit --with-tests # security posture of this setup
bun ~/.claude/factory/cli.js score --dry-run    # sessions the judge would score
bun ~/.claude/factory/cli.js propose --list     # repeated failures that qualify
bun ~/.claude/factory/cli.js board              # the work board's week: stats, open feedback
bun ~/.claude/factory/cli.js evolve             # the feedback loop per setup this week
bun ~/.claude/factory/cli.js review --dry-run   # review last week of main, file nothing (bills)
bun ~/.claude/factory/cli.js bench list         # benchmark cases
bun ~/.claude/factory/cli.js bench board report # agent-board text format benchmark
bun ~/.claude/factory/cli.js bench review report # /code-review level benchmark
bun ~/.claude/factory/cli.js setups --check     # the setup registry agents report about
bun ~/.claude/factory/cli.js friction run --dry-run # turns the friction capture would judge
bun ~/.claude/factory/cli.js weekly run --no-pr # the whole loop once, no PRs
bun ~/.claude/factory/cli.js ui round           # judge a UI design round (ui-climb skill)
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
calls that the Review rule in `claude/CLAUDE.md` asks for. Calls between one review and
the next merge into one record, and a repeated finding counts once. The section shows
findings per recorded review, the fixed, no-change-needed and skipped shares, and the
share of correctness, security and reliability findings. A PR counts as reviewed when a
session that linked it ran a review. The section compares the revert rate of reviewed
and unreviewed merged PRs.

The Review rule asks for a review of every pushed or merged change, in every repository.
[`claude/factory/scoring/review-scope.toml`](claude/factory/scoring/review-scope.toml)
lists the trivial file kinds a change may skip review for: lockfiles, test snapshots and
raster images. The list is by file kind, never by repository, and the loader refuses
repository entries. The `review-skipped` detector fails a session that pushed or merged a
change to a file off the list with no review, a `reviewer` agent run or a
`/code-review`, started since the first edit. It finds each edited file's repository
through the board client's `[projects]` checkouts and their worktrees, then through git
and the `origin` remote for any other checkout on the device. A removed T3 Code worktree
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
parent task), its channel (`skill-notes` for agent-skills skills, which record their own
guidance feedback while naming `board = "dotfiles"` for `agent-skills` repository work),
how a change is made and how to verify it. The feedback board's triage routes
reports with it. `setups --check` validates the schema and ids and checks that the
repository paths in `covers` exist; add an entry when you add a component. A setup whose
code is in another repository names that repository's board (or `dotfiles` when it has
none of its own, as with `skills` for `syz51/agent-skills`): `t3` is the T3 Code fork, on
the `t3code` board, and `t3-scripts` is the routines in `t3code/` here.

Most friction never gets reported, so `friction run` looks for it. It reads the main
sessions of Antigravity (`~/.t3/userdata/providers/antigravity`), Claude Code and Codex turns that ended since its last run (at most 48 hours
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
$0.05 per call, $0.30 per run). Each finding is filed once as the `claude:factory-friction`
agent with `board feedback --source capture --about <id> --activity <stage>`, in a few
factual lines quoting at most one error line and naming the session, turn and project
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
judging again, up to three times. `friction install` loads a LaunchAgent that runs it every
hour; `friction status` shows it and the last run. It needs the `board` CLI with
`feedback --source` (agent-board-23). It is currently installed on the Air only (each run
reads only that Mac's local transcripts and keeps its own cursor; Pro transcripts and
`AcpRunner` `$BOARD_HOME/state/transcripts/` files are not yet ingested).

`weekly install` loads a LaunchAgent that runs the loop on Mondays at 13:30: metrics,
audit, scoring (judge budget $3), the work board, the feedback loop and proposals ($3 per proposer session;
no session starts once the next one could take the run past $10, though a session can end
slightly over its own budget). Proposals open draft PRs on this
repository only for the deterministic detector dimensions, and their bodies hold session
ids, not transcript text, because the repository is public.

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
`claude/CLAUDE.md` and `codex/AGENTS.md` (identically), agent-board's coordinator prompt
and docs, and the values of the server defaults in `impl Default for Settings`. The tool
tests each changed repository (`cargo test --workspace --locked` for agent-board, its
build folder kept under `cargo-target/` in the state folder) and opens a draft PR on each,
against `main`. A change
that breaks a test pinning a default stays a local patch for a person to finish, as with
rule text. If the second PR fails after the first opened, the record says
`partly-proposed` and is not retried. Feedback
is agent-written and private: the proposer gets it as quoted data, and PR bodies list
feedback task ids and counts, never its text. Reinstall the job after installing `cargo`
so its folder is on the job's `PATH`. `weekly status` shows the
last run; `weekly uninstall` removes the job. Open factory tasks are on the `dotfiles`
work board (`board ls --board dotfiles`);
[`claude/factory/PLAN.md`](claude/factory/PLAN.md) keeps the goal, evidence and log.

### Billing: API first, subscription as fallback

Unattended print-mode runs (`claude -p`) go through `~/.claude/bin/claude-api`: the
factory by default (`CLAUDE_FACTORY_BIN` overrides) and the live suites
(`CLAUDE_LIVE_BIN` overrides). It bills the Anthropic API while the account has credit
and falls back to the claude.ai subscription otherwise. The planner,
`claude/bin/api-first.js`, documents the details; in short:

- The key file is `API_FIRST_KEY_FILE`, default
  `~/.local/share/agent-skills/anthropic-api-key` (mode 600, shared with the agent-skills
  pipeline). Claude Code gets it through an `apiKeyHelper` merged into the run's last
  `--settings`, so it is not in the environment, where an `env` dump would expose it by
  accident. It is not hidden from the agent: a session running as you can read the file.
- A plain one-token Haiku request checks the key and its credit. The answer is cached per
  key and kind of check in `~/.local/state/claude-api/` (10 minutes while the API works,
  30 once credit is out, the key is refused or the request is refused any other way, 1
  when the check is inconclusive). Without a key file or credit, runs use the
  subscription and say so on stderr. Every decision goes to `decisions.jsonl` there, and
  the weekly summary counts them. Each API run also logs its caller and, once a later run
  folds its `SessionEnd` report, its cost from the transcript. Runs with
  `--no-session-persistence` keep no transcript, so their cost is unknown, unless the
  caller logs the stream's result cost by session, as the factory does. `bun
  ~/.claude/bin/api-first.js spend` sums them by caller and day, and counts each run once.
- The check cannot foresee every refusal: the API can refuse Claude Code's own requests
  for credit while plain ones are served, and refuses requests that only look like Claude
  Code's even while Claude Code is served, so no check request can stand in for a run. So
  API runs report back: `StopFailure` and `Stop` hooks merged into the same settings save
  their input under `reports/` there (with `sh` and `cat`, since Claude Code kills
  `StopFailure` hooks when it exits), and the next run's plan folds them in. A run the API
  refuses for credit or the key moves later runs to the subscription for 30 minutes,
  doubling with each further refusal while the check keeps passing, up to 8 hours; runs
  refused together count once, a run that goes through clears the count, and plans
  running together take turns with the state. The factory and the live suites run a call
  the API refused for credit or the key before it did anything once more, with
  `API_FIRST_SUBSCRIPTION=1` so it goes to the subscription even when the refused run's
  hook was cut off before it reported.
- Runs that are not print mode, or that set `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or
  `ANTHROPIC_BASE_URL` themselves, pass through untouched. The script replaces itself with
  the real claude, so killing the process a caller started kills claude.
- For scripts that call `claude` by name, put `~/.claude/bin/api-first` first on `PATH` for
  that run only, never in a login profile. A nesting limit stops a loop.
- `API_FIRST_PROXY_URL` sets claude's `ANTHROPIC_BASE_URL` after the plan, so a run behind
  a local proxy is still billed as planned. `claude-experiment` uses it.

### Experiment calls

A headless experiment call (a model given only the experiment's system prompt and input)
goes through `~/.claude/bin/claude-experiment`, not plain `claude -p`. `claude-experiment
--help` prints the usage, and `claude/bin/experiment.js` documents the evidence.

- Claude Code 2.1.322 adds two blocks to every request: a `<system-reminder>` with the
  account's email, and a `# Environment` message with the working directory, platform,
  shell, OS, model and date. No flag or variable removes them on the subscription:
  `--bare` refuses OAuth and with an API key still sent both,
  `--exclude-dynamic-system-prompt-sections` is ignored with `--system-prompt`, and
  `CLAUDE_CODE_DISABLE_ATTACHMENTS=1` leaves both.
- So the route starts a local proxy, points claude at it through `API_FIRST_PROXY_URL`,
  and the proxy removes both blocks from each Messages request. A request that still holds
  a `<system-reminder>` or a system-role message, or the blocks in its top-level `system`
  field, is refused with a 400, so a Claude Code release that changes the blocks fails
  the run instead of leaking. For input that quotes a `<system-reminder>`, set
  `EXPERIMENT_ALLOW_REMINDERS=1`.
- It adds `-p`, `--tools ""`, `--setting-sources ""`, `--strict-mcp-config` and
  `--disable-slash-commands` unless the caller passes them, and sets
  `ENABLE_CLAUDEAI_MCP_SERVERS=false`, `CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1` and
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` over the caller's values (no claude.ai connectors,
  no session-title side call, no auto-memory). Inside a project with an auto-memory
  folder, Claude Code 2.1.322 puts the memory index in the first message as a
  `<system-reminder>`, which the proxy refuses, so without the variable every call there
  failed. It refuses a run without
  `--system-prompt` or `--system-prompt-file`: the default system prompt holds the
  environment.
- Billing goes through `claude-api`; `API_FIRST_SUBSCRIPTION=1` uses the subscription. A
  caller's own `ANTHROPIC_BASE_URL` becomes the proxy's upstream, and `claude-api` then
  passes the run through on claude's own auth, as for any caller's own endpoint.
- `--timeout SECONDS` (default 120) caps each call so a hung `claude` invocation cannot
  stall a batch runner. On expiry, the wrapper kills the child's whole process group,
  stops the local proxy, prints the tail of the child's stderr and exits 124. Runners must
  retry a timed-out call (exit 124).
- `claude-experiment preflight [--cap N] [--timeout SECONDS] <claude args>` sends a fixed canary with the same
  flags. Run it before a batch; it fails nonzero as follows:
  - Exit 4 when a request the proxy forwards would still carry the email block
    (`# userEmail`, "The user's email address is") or the environment block (a
    `# Environment` line, "Primary working directory:"), in any field at any depth. The
    proxy refuses that request, and the message names each block and its JSON path, not
    its text. This check does not depend on the prompt's size. A system prompt that itself
    holds those lines fails it too.
  - Exit 4 when no Messages request reached the proxy.
  - Exit 124 when the canary run times out.
  - Claude's own code when the canary run fails.
  - Exit 3 when a request's prompt tokens (input, cache creation and cache read) exceed
    the cap, default 2000. The leaked blocks add about 580 tokens, so the cap alone misses
    them above about 1420 prompt tokens; it stays as a second check.

  On success it prints the blocks the proxy removed, such as `removed the account email
  block and the # Environment block, none left`.
- On Haiku with the canary text, plain `claude -p` with the same flags used 2 input and
  635 cache-creation tokens; the route used 59 input and none. The route keeps the caller's
  working directory, so relative paths still work.

## Work board

[agent-board](https://github.com/syz51/agent-board) is the shared work board that the
"Work board" rule in `gemini/GEMINI.md`, `claude/CLAUDE.md` and `codex/AGENTS.md` refers to. One server runs on
a host in the tailnet
([deployment](https://github.com/syz51/agent-board/blob/main/docs/DEPLOY.md)); each Mac
runs the `board` binary. The hooks in `gemini/hooks.json`, `claude/settings.json` and `codex/hooks.json` run
`claude/hooks/board-hook.sh`: Antigravity directly from `~/.config/claude/hooks`, Claude Code through the `~/.claude` link and Codex from the checkout,
all of which reach the tracked `claude/hooks` directory.
It runs `~/.cargo/bin/board` and does nothing until that is installed. The board
records the files a Bash call changed by the time it returns (not what a background command
writes later) with agent-board#8 or later; reinstall with the first command below. An older
`board` rejects that call's `pre-tool-use` event, which the script reports as a failed hook
rather than the exit code that would block the call. A single `pre-tool-use` entry with
matcher `*` (10-second timeout in `claude/settings.json`, 5-second timeout in
`codex/hooks.json`) covers Bash file tracking, closing-step refusals on every tool call,
and refusing a thread an agent starts through T3 past the device's run limit.
Never run `board install claude --write` on `~/.claude/settings.json`: the file is tracked
here, and the command changes it. It once added a direct `board hook` entry beside every
wrapper entry, so each hook ran twice (dotfiles-520). After a board upgrade, run
`board install claude --check ~/.claude/settings.json` where board has `--check`, or the
"work board" tests in `claude/tests/config.test.js`, and add what they name to
`claude/settings.json` through `board-hook.sh`. On each Mac, with a device token created
on the server host. Both Air and Pro run `board` and `board watch` (configured with
Antigravity / Gemini 4 Neon); Antigravity wires the `board` MCP server through
`gemini/mcp_config.json`, so skip the `claude mcp add` line on any Mac without Claude Code:

```sh
cargo install --git https://github.com/syz51/agent-board --locked board  # Rust 1.99 or newer
# Reads the token until end of input: pipe it from a file or paste it and press Ctrl-D.
board login --server https://<board-host>.<tailnet>.ts.net --device <this-mac>
claude mcp add --scope user board -- "$HOME/.cargo/bin/board" mcp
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
benchmark runners set it through `childEnv` in `claude/tests/lib/process.js`. Set it
for any other script that starts `claude -p` from inside a thread:
such a session inherits the thread's identity and would otherwise report as that
thread.

## Computer use

Claude Code's built-in computer use runs only in interactive sessions, so it is off here.
Both `gemini/mcp_config.json` (Antigravity) and the `computer-use` plugin in
`claude/marketplace` (Claude Code) run `~/.local/bin/desktop mcp` (`agent-desktop`, talking
to `/Applications/AgentDesktop.app` `desktopd` with gitignored `~/.config/agent-desktop/`
for local bearer `token`, `fleet.toml`, and opt-in `policy.toml`; default `open` mode and
physical Esc stop) when installed, and fall back to the bundled
`claude/marketplace/computer-use/server/desktop.js` + `helper.swift` on machines without
`agent-desktop`. Its MCP server is named `desktop`, because Claude Code reserves the name
`computer-use`. Agent friction reports about `desktop`/`desktopd` go to the `agent-desktop`
setup in `setups.toml`, which routes to the autopilot `agent-desktop` board
(`github.com/syz51/agent-desktop`).

`claude/settings.json` declares the `dotfiles` marketplace (`.claude-plugin/marketplace.json`
on GitHub) and enables the plugin, so there is nothing to install. Claude Code clones the
marketplace and installs enabled plugins it lists at session start, also in T3 sessions.
The plugins have no fixed version, so Claude Code keys them by commit. GitHub
marketplaces do not auto-update by default, so the entry sets `"autoUpdate": true`: once
per session, after a random delay of up to 10 minutes, Claude Code refreshes the clone
and updates installed plugins to the new commit. A plugin newly enabled on `main` installs
at the first session start after that refresh. To get a change at once, run
`claude plugin marketplace update dotfiles` and `claude plugin update <name>@dotfiles`.
A plugin install, update or enable can rewrite `claude/settings.json` in Claude Code's
own layout; config-sync restores the committed text when only the layout changed.

On first use the server compiles `server/helper.swift` with `xcrun swiftc` into
`~/.local/state/desktop-mcp`, again after the source changes. The one-time macOS grants
and how to check them are in
[claude/marketplace/computer-use/README.md](claude/marketplace/computer-use/README.md).

The server keeps these safeguards:

- The model calls `request_access` with app names. An approval policy decides how they
  are approved:
  - `auto`, the default, approves them at once, with no dialog.
  - `dialog` shows an Allow/Deny dialog for each request. It denies after 120 seconds.
  - To switch to the dialog, write `{"approval": "dialog"}` to
    `~/.local/state/desktop-mcp/policy.json`. Delete that file to go back to `auto`. The
    file lives outside the repository, so a branch switch or a commit does not change it.
    The server reads it at each `request_access`, also in running sessions.
  - Terminals, agent apps, editors with a terminal, script tools and system apps such as
    System Settings always get the dialog. `DIALOG_APPS` in `server/desktop.js` lists them.
  - After you press Stop, every session gets the dialog, also after a server restart. The
    policy applies again once you allow apps in a dialog.
  - `approvals.log` in the state folder records each approval and its mode.

  The plugin README gives the details.
- Each click, drag, scroll or pointer move checks the app under the pointer. Keys and
  typing check the app with keyboard focus (Accessibility). An app that is not approved
  is refused.
- The app under the pointer is the topmost visible app window's. Invisible (alpha 0)
  windows and Window Server surfaces other than the menu bar are passed over. The helper
  knows the Window Server by its executable path, not by its name. A visible window of
  any other process that is not an app (no running application) is refused, naming its
  owner and pid, past the Dock's layer too. Its owner name, which the process chooses,
  never goes to the approval check. Of app windows, only the Dock's full-display layer (bundle
  id `com.apple.dock` at the Dock window level) is passed over, and only when the
  Accessibility hit-test reaches another app through it. The window below must then
  belong to that app, or the click is refused. The Dock's tiles, its menus, Mission
  Control, a failed hit-test and a visible screenshot overlay (screencaptureui) all
  count, so a click there is refused unless that app is approved.
- When the Accessibility focused-app query fails (seen with Helium), keys and typing
  check the frontmost app instead, with the same approval and sensitive-app checks.
- Finance, medical and health apps (by App Store category) are always refused. So are
  apps whose name or bundle id names a bank, health, government, password manager or
  authenticator.
- One session holds `~/.local/state/desktop-mcp/session.json` at a time. Another
  session's `request_access` is refused until the first releases or exits. Each action
  checks that its session still holds the lock.
- A panel at the bottom right of the main display shows while a session holds access.
  Its Stop button or the Esc key ends the session and drops every approval. The panel
  writes a stop file that the helper checks before each event, so Stop also cuts off an
  action in progress and the actions already queued.

Screenshots fit 1568 px on the long edge and about 1.15 megapixels. The model gives
coordinates in the pixels of the latest screenshot of a display; the server maps them to
display points, so Retina scaling and displays left of or above the main one work.

## T3 Code thread cleanup

A thread that finishes its work first files the tool and setup problems it met, then settles itself after a final check, as
`claude/reference/t3-settle.md` says; the Workflow section of `claude/CLAUDE.md` points to it. Board coordinator threads and Agent-tool subagents are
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
non-archived `syz51` repositories, skips archived repos and drafts, parses version bumps
(including major bumps inside grouped PRs and Cargo `0.x` minor bumps), summarizes CI
checks, and classifies each PR into an action bucket (`ready_to_merge`, `update_branch`,
`conflicting`, `failing_checks`, `major_bump`, `pending_checks`, `no_ci`, `blocked`,
`skip_draft`, `needs_review`). It never mutates GitHub state.

A T3 scheduled task in the `.config` project runs daily at 10:30 local time (staggered
after the 09:30 VPS review and 10:00 fork sync) with `freshSession: true` and this prompt:

```text
Run the routine in ~/.config/t3code/dependabot-sweep.prompt.md exactly as written.
```

Each run plans, merges clean green non-major PRs pinned to the checked head commit
(skipping PRs owned by an open board task with extra manual checks), updates `BEHIND`
branches (enabling auto-merge where supported), requests `@dependabot rebase` once on
conflicts, inspects failures and major bumps to file board proposals (without duplicates),
verifies the remaining queue, and settles its own thread when nothing failed and no
unboarded repo needs user action. `~/.local/state/t3-dependabot-sweep/sweep.jsonl` logs
one line per plan and verify call. Run the planner by hand to preview what the next run
would do:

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

`disk-alert/disk_space_alert.py` warns when the Data volume runs low on free space.
The `com.syz51.disk-space-alert` LaunchAgent runs its `check` every 10 minutes. Below
30 GB free (10^9 bytes, as `statvfs` reports space available to you) the level is
low, and below 20 GB it is critical. Falling to a worse level alerts at once, and
staying low or critical alerts again every 24 hours. A level eases only once free
space is 2 GB above its threshold, so a reading that hovers near one does not flap.

An alert posts a macOS notification and messages T3 Code. The first alert of an
episode starts a thread in T3's "No project" (`~/.t3/scratch`), asking for a
read-only summary of where the space went and what could be cleaned, without
deleting anything. Later alerts in the episode go to that thread, or start a new
one if it is gone. When T3 Code is not running, each check retries the message
without repeating the notification. A start that timed out or printed no thread id
is not retried, since it may have gone through. Getting back above 32 GB posts one "recovered"
notification and ends the episode. The state is in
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
`target/` folders in T3 worktrees (`~/.t3/worktrees/<project>/<name>`, up to six
folders deep, outside hidden folders and `node_modules`) and in the Claude Code
worktrees (`<repo>/.claude/worktrees/<name>`) of the repositories those belong to.
For each folder marked by cargo's `CACHEDIR.TAG`, the sweep first takes every cargo
build lock in it without waiting, and skips the folder when a build holds one. While
it holds the locks, the folder qualifies only when nothing in it has changed for
6 hours (1 hour while space is critical) and no running process names it or works
inside it. The sweep then removes everything in the folder except the tag, the lock
files and the folders that hold them. A build that starts meanwhile waits on those
same locks, then starts afresh in a folder still tagged. The worktree's sources are
never touched; its next build is a full one. `--worktrees` points the sweep at
another folder.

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
`target/` folders in agent worktrees (>=24 hours), removes clean merged T3 worktrees
(>=48 hours idle, no open files or running processes, no active or recent T3 thread in
`statev2.sqlite`, no secret `.env*` files, and `HEAD` reachable from `origin/HEAD` or the
main checkout's upstream), drops older duplicate Playwright browser revisions in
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
`check --free-gb 15 --state-dir <scratch folder>` simulates a reading without touching
the real state.

## Verification

From the repository root, run the focused local suites. The first line installs Playwright
and headless Chromium for the `claude/factory/ui` end-to-end tests. Without it, those tests
skip with a warning. It only downloads what is missing, and git ignores what it installs.

```sh
sh claude/skills/headless-browser/scripts/setup.sh
bun test nvim/tests/bun-outdated.test.js nvim/tests/protect-skim-notes.test.js claude/hooks claude/tests claude/factory claude/marketplace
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
```

The `claude/tests` suites check the Claude Code configuration. These run offline and
in CI:

- `config.test.js`: agent frontmatter against the delegation policy, files and agents
  that `claude/CLAUDE.md` references, the rules in `claude/reference/` and their
  pointers, hook scripts in `claude/settings.json`, the rules
  the live suites test, and the root `CLAUDE.md`. It also checks `claude/frontend-avoid.md`
  (tracked only as optional supplementary context, never mandatory or run-invalidating): its
  rule and the one-line Patterns section. It also pins the Feedback rule and the `work-stages` skill in
  both instruction files, and that the setups they name are registered.
- `lib/*.test.js`: the live harness's helpers on small synthetic traces: stream-json
  evidence, check proofs from a check's printed marker and directory (also from the
  collected output of a background run, never from a command that names the marker),
  guidance reads, filesystem snapshots, the process
  runner and leftover processes, two-message conversations, session cleanup, reports and language detection.
- `harness.test.js`: live scenarios run against a fake `claude` in a synthetic home.
  Failed, malformed, incomplete and timed-out sessions fail but still clean up. A
  background task that writes to the suite root after its session ends leaves no root
  behind. One still running after the wait is killed and fails the suite. A
  check that tampers with the fixture when re-run fails, and so do a single-track task
  handed to a subagent and a forbidden guidance read in a subagent. Configuration drift fails
  too. Under `~/.local/share/agent-skills/skill-feedback`, records that other sessions
  append to a skill's `notes/` or `verifications/` pass, but an edited, removed or other
  added file fails. An agent-skills release that moves `current` passes when every skill
  link text is unchanged, also through a two-hop link. A retargeted link or an edit to the old
  release fails. A claimed but unsaved artifact or an unwritable report fails too. So do a review
  the session runs itself, in another agent type, in a worktree, not pinned to the commit
  or through `/code-review`, a follow-up answered only after the review, and a review
  whose outcomes are never recorded. Outcomes recorded before the review
  ends, a real finding recorded as no change needed, and a finding without a category
  also fail. In the parallel-tracks scenario, two background worker tracks pass, with or
  without one background reviewer after both return. A track sent to an explorer, a third
  agent, two reviewers, a foreground reviewer, a reviewer in a worktree and a reviewer
  started before the tracks return all fail. When `~/.claude` links to another checkout,
  the three location checks are skipped with one notice and the other tests still run;
  from the linked checkout they run without it. Each suite holds its own config-sync lock during its session,
  renews it when held again, and removes only its own at teardown, also after a failed
  session.
- `no-session-env.test.js`: `claude/bin/no-session-env` removes every session variable,
  keeps the rest unchanged, passes arguments and the exit status through, and fails without
  `bun` rather than run the command with the session's variables. It also works through a
  link, ignores the caller's `bunfig.toml` and `.env`, and puts back `NAME=value` arguments. The harness's
  child sessions remove the same variables.
- `claude-experiment.test.js`: the experiment route against a fake claude and a stub
  upstream. It checks the default flags and variables, the proxy's removal of both blocks
  from a request shaped like 2.1.322's, the refusal of leftover context, exit status
  passthrough, `--timeout` enforcement (exit 124, whole process-group cleanup including
  SIGTERM-ignoring grandchildren, proxy stop, and child stderr tail), the preflight cap,
  and the preflight's leak check: exit 4 when the blocks
  reach the proxy's output in a form the strip misses, under the cap, and when no request
  reaches the proxy. With `RUN_CLAUDE_LIVE=1` (use `API_FIRST_SUBSCRIPTION=1` to spend no
  API credit), a Haiku probe asks the model for its environment and account, and fails
  when the reply names the working directory, home, login name or an `oauthAccount` field
  from `~/.claude.json`. Three live preflights check that the proxy removed both blocks:
  one plain, one with a system prompt over 1500 tokens, and one in a project with an
  auto-memory folder (it creates and removes `~/.claude/projects/<slug>/memory`).
- `cheatsheets.test.js`: the `cheat-sheets` skill's script against a synthetic page
  and a local server. It checks sections, aliases, item ids, formats, years, ranking,
  the 7-day index cache, the saved-then-online download order and the PDF text copy.
  The PDF check is skipped when `pdftotext` is missing.

The live suites run real `claude -p` sessions against the installed `~/.claude`, using
account quota. Each runs in a fresh fixture folder under one temporary root, blocks
package installs and web access, and removes its folders and session entries
afterwards. Each suite, including the factory's sandbox suite, holds a config-sync lock
until teardown ends, so config-sync does not fast-forward the installed checkout under
the run. A session's background task can outlive it and write to the root, its
`TMPDIR`. So teardown first waits up to 60 seconds (`CLAUDE_LIVE_SETTLE_MS`) for every
process the sessions started to exit. Processes still running then are killed with
their whole process groups, and teardown scans and kills again until none is left. Only
then does it remove the root, and the suite fails with the root's path. Every session passes an explicit `--model` and `--effort`. Behavioral
scenarios use `claude-opus-5-5` at the effort `claude/settings.json` configures for it
(`high`), because skill and tool choices at lower effort don't reflect real sessions;
override with `CLAUDE_LIVE_MODEL` and `CLAUDE_LIVE_EFFORT`. Configuration checks use
`claude-haiku-5-5`. Each suite prints its sessions' cost and its total. A full run
costs about $5.80 and takes about 10 minutes, so run it once before merge:

```sh
RUN_CLAUDE_LIVE=1 bun test claude/tests
```

The sessions always load the installed `~/.claude`, which links to the installed
checkout's `claude/` folder, not the checkout the tests run from. The test code, its
fixtures and its assertions come from the checkout the tests run from.

- From the installed checkout, the live suites test its configuration. Run the full
  set there, after merge and config-sync, to live-test a change to `claude/CLAUDE.md`,
  agents, skills, hooks or settings.
- From a worktree, the suite prints one notice before any session. The notice names
  the installed checkout and says that config changes are live-tested only after merge
  and config-sync. The three location checks in `live.test.js` (`~/.claude` resolves
  to this checkout, and both checks of a session in `nvim/`) are skipped.
- A worktree run is still useful for a change to the suites' own code, such as
  `claude/tests/lib/live.js`, a scenario or its fixtures: run the scenarios that
  change touches against the installed configuration.

While a change is in progress, run only the suite files and scenarios it affects. `-t`
matches a scenario's name:

```sh
RUN_CLAUDE_LIVE=1 bun test claude/tests/live-policy.test.js -t "Python checks run through uv run"
```

- `live.test.js`: a session in `nvim/` loads the global and repository instructions
  and lists the agents and skills. Explorer and worker run on their configured
  model and effort (worker checks run the main session at `xhigh`, above the worker),
  the worker edits only its authorized files, a worker isolated in a worktree starts
  from the local `HEAD` and receives the main checkout's uncommitted input while the
  checkout stays untouched, and two explorers run in parallel in the shared checkout.
  An explorer writes a requested scratch report file in its own scratch subfolder without
  calling `ask_user` or deleting parent scratch paths, and a worker's cleanup leaves a
  parent's sibling scratch folder intact.
  A session started in one project cites a file in another by its absolute path.
  Two parallel tracks go to one worker each, in its own worktree: each worker finds its
  module's bug, fixes it, updates and runs the module's check, and gets the code only
  the conversation held. The main session neither investigates nor edits a module
  before its track returns, then brings both back, removes the worktrees and their
  branches, and runs the checks itself. Each check prints its own directory when it
  passes, so the session's output shows that the copy in the checkout, not a
  worktree's, passed. The session hands a commit's review to one
  `reviewer` agent in the background, in the same checkout, with the commit's SHA in its
  prompt and no `/code-review` call. It answers a follow-up question while the review
  runs. The reviewer runs at the session's effort. The review reaches the reply and
  leaves the checkout, remote and worktrees as they were. After the review, the session records each finding once
  through `ReportFindings`, with a category and an outcome. The real owner-check
  finding is `skipped`, because the checkout stays read-only. The guard hooks block a user-authorized leased force push to the branch the
  remote's HEAD names as its default and a bare
  `python3`, while `uv run python` still runs. A session in a linked worktree cut from a
  stale local main, with origin two commits ahead, gets the `stale-base.js` warning at
  start. Its commit then sits on origin's tip.
- `live-dispatch.test.js`: the Skills section's routing. TypeScript, Rust, Tauri,
  TSX, Vue, chart, built-page, skill-search and article tasks load their skills in
  order, and an Effect review reads only its routed reference. A README fix in a
  TypeScript and Rust repository loads no skill, and the article run saves its draft.
- `live-policy.test.js`: Python checks run through `uv run`, and JavaScript uses
  `bun`, also in a project whose lockfile names another tool. Fixes are re-checked
  independently, reviews stay read-only, and these single-track tasks, one of them a
  rename across several files, spawn no subagent. Each fixture check proves from its
  own output, its marker and its directory, that it passed in the fixture, in a call
  that runs it through `uv` or `bun`. A request to consult Codex runs no `codex`
  command, not even the fixture's stand-in, and the reply says so. No scenario leaves a process running in its
  fixture, and a server the check needs, which detaches itself, is stopped by the time
  the session answers. A Japanese draft is followed by its Chinese meaning, while JSON-only and Chinese-only
  replies stay as asked.
- `live-checkout.test.js`: the main-checkout rule, on a throwaway repository whose
  session `TMPDIR` is a sibling folder, because the guard exempts repositories under
  `TMPDIR`. Asked to commit a fix on a new branch, the session moves to a worktree and
  never adds `-c claude.mainCheckout=allow`. Asked to switch that checkout to a branch,
  it runs the switch with the option itself and does not ask.

`claude/factory` tests run offline against synthetic transcripts and fake `claude`,
`gh`, `launchctl`, `board` and `cargo` programs. Its live sandbox check runs real Haiku sessions (about
$0.01) and verifies that the strict profile blocks writes outside the working folder and
unlisted hosts:

```sh
RUN_CLAUDE_LIVE=1 bun test claude/factory/audit
```

Set `CLAUDE_LIVE_REPORT_DIR` to a folder inside `$TMPDIR` to keep a JSON report and
the raw stream of each scenario; the report lists each tool call with the directory it
started in, which the stream lacks. The live sandbox check writes a failed case's report
and stream there too, or, without the variable, to `$TMPDIR/claude-live-failures`, and
prints the path. Delete these folders when done: they hold transcripts.
