#!/usr/bin/env python3
"""Keep this Mac's ~/.config and listed main checkouts current with origin, and report what blocks them.

A LaunchAgent runs `check` every 30 minutes. It fetches origin/main and fast-forwards
~/.config when it is on main with no tracked changes and no commits of its own.
It never stashes, resets or merges: a checkout that is off its default branch, has tracked
changes, has diverged or fails to fast-forward is left as it is and reported. Untracked files
are left alone; one that a fast-forward would overwrite makes the pull fail, which is
reported too. If a git command times out (exit 124), `config-sync` removes `<git_dir>/index.lock`
only when it is a regular file no newer than the timed-out command and no git process is
running in the checkout; otherwise it keeps the lock and reports a `stale-lock` problem
naming the file.

After every check of ~/.config it also verifies the links that install the instructions,
skills, and CLI launchers from this checkout (`~/.gemini/config` when present, Codex's
AGENTS.md on a Mac with Codex, and `~/.local/bin/tailscale` on a Mac with Tailscale.app).
When `~/.config` is clean on main, missing expected links whose target exists in the checkout
are auto-created (creating parent directories as needed); copies, wrong links, and broken
links are never overwritten and are reported because they stop pulls from reaching the agents.
One exception under `~/.gemini/config`: `~/.gemini/config/mcp_config.json` may be either a
symlink to `~/.config/gemini/mcp_config.json` or a `0600` regular JSON file (such as when
T3 Code / Antigravity replaces the symlink to add a host-local `t3-code` relay entry).
When it is a regular file and `~/.config` is clean on main, `config-sync` reconciles tracked
`mcpServers` additions, updates, and removals (tracking synced server names in `state.json`
and bootstrapping from `gemini/mcp_config.json`'s Git history on first run) while preserving
host-local entries without committing them or reporting link drift. When ~/.config is clean on
main and the fetch succeeded, it also checks whether `agents/skills/headless-browser`'s
installed Playwright package and `chromium-headless-shell` binary match `package.json` and
runs `agents/skills/headless-browser/scripts/setup.sh` when they drifted or are missing.
When `~/.gemini/config` exists and the local Blood toolchain ships
`~/.blood/default/share/skill/SKILL.md`, it also reconciles the
`~/.gemini/config/skills/blood` symlink (creating it or repairing a broken `~/.blood/...`
symlink when `~/.config` is clean on main, removing a dangling link to
`~/.blood/default/share/skill` if Blood is uninstalled, and reporting copies or wrong
links without clobbering them).
It also verifies that global Git author identity (`user.name` and `user.email`) is configured
so bare `git commit` succeeds in managed worktrees on every synced host without manual `-c`
overrides, and ensures the global GitHub HTTPS Git credential helper (`gh auth git-credential`)
is configured whenever `gh` is authenticated (reconciling via `gh auth setup-git --hostname github.com`
into `~/.gitconfig` when `~/.config` is clean on main, or reporting drift otherwise).

A host-local list at `~/.local/state/config-sync/repos.txt` (outside this public repository;
one path per line, `#` comments and blank lines ignored; missing means none) names additional
main checkouts to keep current on each host. Each listed checkout is fetched and fast-forwarded
on its own default branch (`origin/HEAD`, falling back to `ls-remote --symref origin HEAD` and
`main`/`master`) with the same safety rules and problem reporting, without the
instruction-link checks. To avoid tripping GitHub SSH port 22 connection-burst resets across
large `repos.txt` lists, extra checkouts are paced between fetches, transient SSH
handshake/connection-reset failures are retried with backoff, and execution order prioritizes
previously failing checkouts while rotating healthy checkouts across check intervals so tail
entries are never starved.

An active run can hold a lock file in `~/.local/state/config-sync/locks/` containing its PID.
While a lock's process is alive, a check skips everything (the pull, link checks, and extra
checkouts) and logs the skip; it looks again after the fetch, which can take minutes. A lock
that cannot be read, whose text is not a PID, whose PID is dead, or older than MAX_HOLD (a
reused PID) is stale and removed, so a killed run does not stop pulls.

A report goes to the board's feedback intake about the `config-sync` setup, once per
distinct set of problems per checkout: `board feedback --about config-sync --activity operate`,
or plain `board feedback` where the installed CLI lacks those options, or a macOS
notification when the board cannot be reached. A fetch that keeps failing (the Mac
offline, say) is reported only after 24 hours.

State lives in `~/.local/state/config-sync/state.json` and each check that pulled,
reported or skipped adds a line to `events.jsonl` there. `status` prints the state,
`install` writes and loads the LaunchAgent.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import plistlib
import re
import shlex
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Optional

HOME = Path.home()
_PROCESS_HOME = HOME
LABEL = "com.syz51.config-sync"
INTERVAL_SECONDS = 1800
FETCH_GRACE = timedelta(hours=24)
FETCH_PACE_SECONDS = 1.5
FETCH_RETRY_BACKOFFS = (5.0, 15.0, 30.0)
COMMAND_TIMEOUT_SECONDS = 120
COMMAND_TIMEOUT_EXIT = 124
_TRANSIENT_SSH_ERROR_RE = re.compile(
    r"kex_exchange_identification:"
    r"|ssh_exchange_identification:"
    r"|connection reset by (?:peer|\S+ port \d+)"
    r"|connection closed by (?:remote host|\S+ port \d+)",
    re.IGNORECASE,
)
DEFAULT_REPO = HOME / ".config"
DEFAULT_STATE_DIR = HOME / ".local" / "state" / "config-sync"
REPOS_FILE = "repos.txt"
LAUNCH_AGENTS = HOME / "Library" / "LaunchAgents"
REMOTE = "origin"
BRANCH = "main"
GEMINI_MCP_CONFIG = "gemini/mcp_config.json"
BLOOD_SKILL_REL = Path(".blood") / "default" / "share" / "skill"
RESEARCH_FACTORY_SKILL_CANDIDATES = (
    Path(".local") / "share" / "research-factory" / "skill" / "research-factory",
    Path(".local") / "share" / "research-factory" / "skill",
    Path("Developer") / "research-factory" / "skill" / "research-factory",
)
RESEARCH_FACTORY_MANAGED_ROOTS = (
    Path(".local") / "share" / "research-factory",
    Path("Developer") / "research-factory",
)
HEADLESS_BROWSER_DIR = "agents/skills/headless-browser"
HEADLESS_BROWSER_SETUP = f"{HEADLESS_BROWSER_DIR}/scripts/setup.sh"
EXACT_SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$")
UNKNOWN_REGISTER_RE = re.compile(
    r"(?:unexpected|unknown|unrecognized)\s+(?:argument|option|flag)\s+['\"`]?--register\b"
    r"|found argument\s+['\"`]?--register\b.*wasn't expected",
    re.IGNORECASE,
)
LOCKS = "locks"
MAX_SIGNATURE_LEN = 120
MAX_TITLE_LEN = 80
# `board-server` keeps `script:<native>` as the readable handle when `<native>` is <= 40 chars.
MAX_AGENT_NATIVE_LEN = 40
_DIRTY_TAIL_RE = re.compile(r"\s+and\s+\d+\s+more$")
_OFF_BRANCH_RE = re.compile(r"^the checkout is on (.+), not .+$")
_LINK_PATH_RE = re.compile(r"^(.+?) is (?:a wrong link|a broken link|a copy|missing)\b")
# A live suite rewrites its lock before each session (at most minutes long), so a lock
# older than this belongs to a killed run whose PID another process now has.
MAX_HOLD = timedelta(hours=3)
# Prefix for the host-qualified non-LLM script identity (`script:config-sync-<host>`):
# launchd's environment names no session, `script:*` registers without creating interactive
# LLM runs on the board server, and each Mac keeps its own identity across device tokens.
AGENT_PREFIX = "config-sync"


def search_path() -> str:
    return (
        f"{HOME / '.cargo' / 'bin'}:{HOME / '.local' / 'bin'}:"
        f"{HOME / '.bun' / 'bin'}:{HOME / '.blood' / 'bin'}:"
        "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
    )


SEARCH_PATH = search_path()
GITHUB_HTTPS_CREDENTIAL_KEYS = frozenset(
    {
        "credential.helper",
        "credential.https://.helper",
        "credential.github.com.helper",
        "credential.https://github.com.helper",
        "credential.https://github.com/.helper",
    }
)

Runner = Callable[[list], subprocess.CompletedProcess]


def run_command(args: list) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    env.setdefault("GIT_TERMINAL_PROMPT", "0")
    if len(args) >= 3 and os.path.basename(str(args[0])) == "gh" and args[1] == "auth" and args[2] == "setup-git":
        env.setdefault("GIT_CONFIG_GLOBAL", str(HOME / ".gitconfig"))
    if HOME != _PROCESS_HOME:
        env["HOME"] = str(HOME)
        env["XDG_CONFIG_HOME"] = str(HOME / ".config")
        env["GIT_CONFIG_NOSYSTEM"] = "1"
    try:
        return subprocess.run(args, capture_output=True, text=True, timeout=COMMAND_TIMEOUT_SECONDS, check=False, env=env)
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(args, COMMAND_TIMEOUT_EXIT, "", f"timed out after {COMMAND_TIMEOUT_SECONDS}s")
    except OSError as error:
        return subprocess.CompletedProcess(args, 127, "", str(error))


def _git_dir(repo: Path) -> Path:
    """Resolve `repo`'s git directory without spawning git (handles linked worktrees too)."""
    dot_git = repo / ".git"
    if dot_git.is_file() and not dot_git.is_symlink():
        try:
            text = dot_git.read_text(encoding="utf-8").strip()
        except (OSError, UnicodeDecodeError):
            return dot_git
        if text.startswith("gitdir:"):
            raw = text[len("gitdir:") :].strip()
            if raw:
                target = Path(raw)
                return target if target.is_absolute() else (repo / target)
    return dot_git


def _git_subcommand(args: list) -> str:
    idx = 1
    while idx < len(args):
        token = str(args[idx])
        if token in ("-C", "-c", "--git-dir", "--work-tree", "--namespace"):
            idx += 2
            continue
        if token.startswith("-"):
            idx += 1
            continue
        return token
    return "command"


def _lsof_binary() -> str:
    return shutil.which("lsof", path=f"{SEARCH_PATH}:/usr/sbin:/sbin") or "/usr/sbin/lsof"


def _normalize_path(raw: str) -> str:
    try:
        resolved = os.path.realpath(raw)
    except OSError:
        resolved = os.path.abspath(raw)
    normalized = resolved.rstrip("/") or "/"
    return normalized.lower() if sys.platform == "darwin" else normalized


def _path_within(candidate: str, roots: set[str]) -> bool:
    if not candidate.startswith("/"):
        return False
    norm = _normalize_path(candidate)
    for root in roots:
        if norm == root or norm.startswith(root + "/"):
            return True
    return False


def _is_git_command(args_str: str) -> bool:
    tokens = args_str.split()
    if not tokens:
        return False
    exe = os.path.basename(tokens[0])
    if exe == "git" or exe.startswith("git-"):
        return True
    if exe == "xcrun" and len(tokens) > 1:
        sub = os.path.basename(tokens[1])
        return sub == "git" or sub.startswith("git-")
    return False


def _args_mention_path(args_str: str, targets: set[str]) -> bool:
    flags = re.IGNORECASE if sys.platform == "darwin" else 0
    for target in targets:
        if not target or target == "/":
            continue
        if re.search(rf"(?:^|[\s='\"]){re.escape(target)}(?:$|[\s/'\"])", args_str, flags):
            return True
    return False


def git_process_running(repo: Path, git_dir: Path, run: Runner) -> Optional[bool]:
    """Return True if a git process is running in `repo`/`git_dir`, False if confirmed none,
    or None if process inspection failed (callers must fail closed and keep any lock)."""
    ps_res = run(["ps", "-axww", "-o", "pid=,args="])
    if ps_res.returncode != 0 or not ps_res.stdout.strip():
        return None
    raw_targets = {
        str(repo).rstrip("/"),
        os.path.realpath(str(repo)).rstrip("/"),
        str(git_dir).rstrip("/"),
        os.path.realpath(str(git_dir)).rstrip("/"),
    } - {"", "/"}
    self_pid = os.getpid()
    git_pids: list[int] = []
    for line in ps_res.stdout.splitlines():
        parts = line.strip().split(None, 1)
        if len(parts) < 2:
            continue
        try:
            pid = int(parts[0])
        except ValueError:
            continue
        if pid <= 0 or pid == self_pid:
            continue
        args_str = parts[1]
        if not _is_git_command(args_str):
            continue
        if _args_mention_path(args_str, raw_targets):
            return True
        git_pids.append(pid)
    if not git_pids:
        return False

    lsof_res = run([_lsof_binary(), "-nP", "-a", "-p", ",".join(str(pid) for pid in git_pids), "-Fpfn"])
    if lsof_res.returncode not in (0, 1) or (lsof_res.returncode == 1 and (lsof_res.stderr or "").strip()):
        return None
    repo_roots = {_normalize_path(str(repo)), _normalize_path(str(git_dir))} - {"/"}
    git_dir_roots = {_normalize_path(str(git_dir))} - {"/"}
    seen_pids: set[int] = set()
    current_fd: Optional[str] = None
    for line in lsof_res.stdout.splitlines():
        if not line:
            continue
        tag, value = line[0], line[1:]
        if tag == "p":
            try:
                seen_pids.add(int(value))
            except ValueError:
                pass
            current_fd = None
        elif tag == "f":
            current_fd = value
        elif tag == "n":
            if current_fd in ("cwd", None):
                if _path_within(value, repo_roots):
                    return True
            elif current_fd not in ("txt", "mem", "rtd"):
                if _path_within(value, git_dir_roots):
                    return True
    missing_pids = set(git_pids) - seen_pids
    if any(alive(pid) for pid in missing_pids):
        return None
    return False


def cleanup_timed_out_index_lock(
    repo: Path,
    run: Runner,
    ended_at: float,
    *,
    subcommand: str = "command",
) -> Optional[tuple[str, str]]:
    """After a git command times out, remove <git_dir>/index.lock only when it is a regular
    file no newer than the timed-out command and no git process runs in the checkout.
    Otherwise keep it and return a `stale-lock` problem tuple naming the file."""
    git_dir = _git_dir(repo)
    lock_path = git_dir / "index.lock"
    lock_label = short(lock_path)
    try:
        stat_before = os.lstat(lock_path)
    except FileNotFoundError:
        return None
    except OSError as error:
        detail = error.strerror or str(error)
        return ("stale-lock", f"{lock_label} could not be inspected after git {subcommand} timed out: {detail}")

    if not stat.S_ISREG(stat_before.st_mode):
        return ("stale-lock", f"{lock_label} remains after git {subcommand} timed out (lock path is not a regular file)")
    if stat_before.st_mtime > ended_at:
        return ("stale-lock", f"{lock_label} remains after git {subcommand} timed out (lock is newer than the timed-out command)")

    running = git_process_running(repo, git_dir, run)
    if running is True:
        return ("stale-lock", f"{lock_label} remains after git {subcommand} timed out (a git process is running in the checkout)")
    if running is None:
        return ("stale-lock", f"{lock_label} remains after git {subcommand} timed out (could not check running git processes)")

    # Re-verify before unlinking so a lock replaced after the process check is never removed.
    try:
        stat_after = os.lstat(lock_path)
    except FileNotFoundError:
        return None
    except OSError as error:
        detail = error.strerror or str(error)
        return ("stale-lock", f"{lock_label} could not be inspected after git {subcommand} timed out: {detail}")

    if (
        not stat.S_ISREG(stat_after.st_mode)
        or stat_after.st_dev != stat_before.st_dev
        or stat_after.st_ino != stat_before.st_ino
        or stat_after.st_mtime_ns != stat_before.st_mtime_ns
        or stat_after.st_mtime > ended_at
    ):
        return ("stale-lock", f"{lock_label} remains after git {subcommand} timed out (lock changed before removal)")

    try:
        lock_path.unlink()
    except FileNotFoundError:
        return None
    except OSError as error:
        detail = error.strerror or str(error)
        return ("stale-lock", f"{lock_label} could not be removed after git {subcommand} timed out: {detail}")

    print(f"removed stale {lock_label} after git {subcommand} timed out", file=sys.stderr)
    return None


def _git_runner(
    repo: Path,
    run: Runner,
    problems: list,
    *,
    held: Callable[[], list] = list,
    clock: Callable[[], float] = time.time,
    held_on_timeout: Optional[list] = None,
) -> Runner:
    def wrapped(args: list) -> subprocess.CompletedProcess:
        res = run(args)
        if args and args[0] == "git" and res.returncode == COMMAND_TIMEOUT_EXIT:
            ended_at = clock()
            late = held()
            if late:
                if held_on_timeout is not None and not held_on_timeout:
                    held_on_timeout.extend(late)
            else:
                problem = cleanup_timed_out_index_lock(repo, run, ended_at, subcommand=_git_subcommand(args))
                if problem is not None and problem not in problems:
                    problems.append(problem)
        return res

    return wrapped


def links(repo: Path) -> list:
    """(link, what it must resolve to): the paths that install instructions, skills, and CLI
    launchers from the checkout.

    A Mac with neither $CODEX_HOME (~/.codex) nor the `codex` command needs no Codex AGENTS.md
    link. An existing $CODEX_HOME is checked even when the command is missing, so a moved or
    updating install does not hide a copy. When ~/.gemini/config exists, its GEMINI.md,
    SKILLS_CATALOG.md, hooks.json, dotfiles skill links (under agents/skills/), and active
    ~/.local/bin launchers (agent-schedule, agy-run, gnotebook, gnotebook-monitor, deck-view,
    no-session-env, session-search, vp, vpr) are checked as symlinks (mcp_config.json is
    reconciled separately so host-local entries like t3-code are preserved). When Tailscale.app
    is installed, ~/.local/bin/tailscale is checked against shell/bin/tailscale; when Orca.app
    is installed, ~/.local/bin/orca is checked against orca/bin/orca."""
    gemini_config = HOME / ".gemini" / "config"
    dotfiles_skills = (
        "cheat-sheets",
        "diff-review",
        "full-stop",
        "headless-browser",
        "project-bootstrap",
        "ui-climb",
        "work-stages",
    )
    gemini = (
        [(gemini_config / name, repo / "gemini" / name) for name in ("GEMINI.md", "SKILLS_CATALOG.md", "hooks.json")]
        + [(gemini_config / "skills" / name, repo / "agents" / "skills" / name) for name in dotfiles_skills]
        + [
            (HOME / ".local" / "bin" / name, repo / "gemini" / "bin" / name)
            for name in ("agent-schedule", "agy-run", "gnotebook", "gnotebook-monitor")
        ]
        + [
            (HOME / ".local" / "bin" / name, repo / "agents" / "bin" / name)
            for name in ("check-public-hygiene", "deck-view", "no-session-env", "session-search")
        ]
        + [
            (HOME / ".local" / "bin" / name, repo / "shell" / "bin" / name)
            for name in ("vp", "vpr")
        ]
        if os.path.lexists(gemini_config)
        else []
    )
    codex_home = Path(os.environ.get("CODEX_HOME") or (HOME / ".codex"))
    has_codex = os.path.lexists(codex_home) or shutil.which("codex", path=SEARCH_PATH)
    codex = [(codex_home / "AGENTS.md", repo / "codex" / "AGENTS.md")] if has_codex else []
    tailscale_apps = (
        Path("/Applications/Tailscale.app/Contents/MacOS/Tailscale"),
        HOME / "Applications" / "Tailscale.app" / "Contents" / "MacOS" / "Tailscale",
    )
    has_tailscale_app = any(os.path.lexists(app) for app in tailscale_apps)
    tailscale = [(HOME / ".local" / "bin" / "tailscale", repo / "shell" / "bin" / "tailscale")] if has_tailscale_app else []
    orca_apps = (
        Path("/Applications/Orca.app/Contents/Resources/bin/orca"),
        HOME / "Applications" / "Orca.app" / "Contents" / "Resources" / "bin" / "orca",
    )
    has_orca_app = any(os.path.lexists(app) for app in orca_apps)
    orca = [(HOME / ".local" / "bin" / "orca", repo / "orca" / "bin" / "orca")] if has_orca_app else []
    return gemini + codex + tailscale + orca


@dataclass
class State:
    reported: list = field(default_factory=list)
    fetch_failing_since: Optional[str] = None
    last_check: Optional[str] = None
    head: Optional[str] = None
    repos: dict = field(default_factory=dict)
    gemini_mcp_servers: Optional[list] = None


def load_state(path: Path) -> State:
    try:
        data = json.loads(path.read_text())
    except FileNotFoundError:
        return State()
    return State(**{key: data[key] for key in State.__dataclass_fields__ if key in data})


def save_state(path: Path, state: State) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(asdict(state), indent=2) + "\n")
    temp.replace(path)


def append_event(state_dir: Path, event: dict) -> None:
    state_dir.mkdir(parents=True, exist_ok=True)
    with (state_dir / "events.jsonl").open("a") as log:
        log.write(json.dumps(event) + "\n")


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:  # another user's process
        pass
    return True


def holds(state_dir: Path, now: datetime) -> list:
    """The live locks in state_dir/locks as "name (pid N)". Stale locks are removed, so a
    killed run's lock does not stay; a live run rewrites its lock before each session."""
    held = []
    for lock in sorted((state_dir / LOCKS).glob("*.lock")):
        try:
            pid = int(lock.read_text().strip())
            written = datetime.fromtimestamp(lock.stat().st_mtime, timezone.utc)
        except (OSError, ValueError, OverflowError):  # released since the listing, unreadable, or not a PID
            pid, written = 0, now - MAX_HOLD
        # os.kill(0) or a negative PID signals a process group, so those are not PIDs.
        if 0 < pid < 2**31 and now - written < MAX_HOLD and alive(pid):
            held.append(f"{lock.name} (pid {pid})")
            continue
        try:
            lock.unlink(missing_ok=True)
        except OSError as error:  # still stale, so still ignored
            print(f"could not remove the stale lock {short(lock)}: {error}", file=sys.stderr)
    return held


def short(path: Path) -> str:
    text = str(path)
    return "~" + text[len(str(HOME)) :] if text.startswith(str(HOME) + os.sep) else text


@dataclass
class Outcome:
    problems: list  # [(kind, detail)]
    pulled: Optional[tuple] = None  # (old head, new head)
    fetch_failed: bool = False
    head: Optional[str] = None
    held: list = field(default_factory=list)  # live locks found after the fetch; nothing else ran
    branch: str = BRANCH
    headless_browser_synced: Optional[str] = None  # reason setup.sh ran and succeeded
    gemini_mcp_synced: Optional[str] = None  # summary when ~/.gemini/config/mcp_config.json was updated
    gemini_mcp_servers: Optional[list] = None  # tracked mcpServers keys synced (None keeps prior state)
    blood_skill_synced: Optional[str] = None  # summary when ~/.gemini/config/skills/blood was linked or pruned
    research_factory_skill_synced: Optional[str] = None  # summary when ~/.gemini/config/skills/research-factory was linked or pruned
    links_synced: list = field(default_factory=list)  # summaries when missing expected links were created
    launch_agent_plist_synced: Optional[str] = None  # summary when LaunchAgent plist PATH was updated
    git_credential_synced: Optional[str] = None  # summary when GitHub HTTPS git credential helper was configured
    dirty_paths: list = field(default_factory=list)  # all tracked changed paths when dirty


@dataclass
class LinksResult:
    problems: list = field(default_factory=list)
    synced: list = field(default_factory=list)


@dataclass
class GeminiMcpResult:
    problems: list = field(default_factory=list)
    synced: Optional[str] = None
    managed_servers: Optional[list] = None


@dataclass
class BloodSkillResult:
    problems: list = field(default_factory=list)
    synced: Optional[str] = None


@dataclass
class ResearchFactorySkillResult:
    problems: list = field(default_factory=list)
    synced: Optional[str] = None


@dataclass
class LaunchAgentPlistResult:
    problems: list = field(default_factory=list)
    synced: Optional[str] = None


@dataclass
class GitCredentialResult:
    problems: list = field(default_factory=list)
    synced: Optional[str] = None


def _read_json(path: Path) -> Optional[dict]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def playwright_cache_dir(skill_dir: Path) -> Path:
    override = os.environ.get("PLAYWRIGHT_BROWSERS_PATH", "").strip()
    if override == "0":
        return skill_dir / "node_modules" / "playwright-core" / ".local-browsers"
    if override:
        return Path(override).expanduser()
    if sys.platform == "darwin":
        return HOME / "Library" / "Caches" / "ms-playwright"
    xdg = os.environ.get("XDG_CACHE_HOME", "").strip()
    return (Path(xdg).expanduser() if xdg else HOME / ".cache") / "ms-playwright"


def headless_browser_needs_setup(repo: Path, cache_dir: Optional[Path] = None) -> Optional[str]:
    """Return why `agents/skills/headless-browser` needs `setup.sh`, or None when synced or absent."""
    skill_dir = repo / HEADLESS_BROWSER_DIR
    setup_script = repo / HEADLESS_BROWSER_SETUP
    pkg_path = skill_dir / "package.json"
    if not (setup_script.exists() and pkg_path.exists()):
        return None
    pkg = _read_json(pkg_path)
    deps = pkg.get("dependencies") if pkg else None
    declared = deps.get("playwright") if isinstance(deps, dict) else None
    if not isinstance(declared, str) or not EXACT_SEMVER_RE.match(declared.strip()):
        return None
    declared = declared.strip()
    installed_pkg = _read_json(skill_dir / "node_modules" / "playwright" / "package.json")
    installed = installed_pkg.get("version") if installed_pkg else None
    if not isinstance(installed, str) or installed.strip() != declared:
        return f"playwright {installed or 'missing'} != {declared}"
    browsers_data = _read_json(skill_dir / "node_modules" / "playwright-core" / "browsers.json")
    browsers = browsers_data.get("browsers") if browsers_data else None
    if not isinstance(browsers, list):
        return "missing playwright-core/browsers.json"
    shell_entry = next(
        (item for item in browsers if isinstance(item, dict) and item.get("name") == "chromium-headless-shell"),
        None,
    )
    revision = shell_entry.get("revision") if shell_entry else None
    if not isinstance(revision, str) or not revision.strip():
        return None
    browsers_dir = cache_dir if cache_dir is not None else playwright_cache_dir(skill_dir)
    marker = browsers_dir / f"chromium_headless_shell-{revision.strip()}" / "INSTALLATION_COMPLETE"
    if not marker.exists():
        return f"missing chromium_headless_shell-{revision.strip()}"
    return None


def load_repos(path: Path, primary: Path) -> tuple[list[Path], Optional[str]]:
    """Read host-local extra checkout paths (one per line, `#` comments and blanks ignored).

    A missing file means no extra checkouts. Duplicates and entries resolving to `primary`
    are skipped while preserving order.
    """
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return [], None
    except (OSError, UnicodeDecodeError) as error:
        return [], f"could not read {short(path)}: {error}"
    seen = {os.path.realpath(str(primary))}
    repos = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        candidate = Path(line).expanduser()
        real = os.path.realpath(str(candidate))
        if real in seen:
            continue
        seen.add(real)
        repos.append(candidate)
    return repos, None


def _is_transient_ssh_error(result: subprocess.CompletedProcess) -> bool:
    if result.returncode in (0, COMMAND_TIMEOUT_EXIT):
        return False
    output = f"{result.stderr or ''}\n{result.stdout or ''}"
    return bool(_TRANSIENT_SSH_ERROR_RE.search(output))


def _run_git_remote(
    repo: Path,
    run: Runner,
    args: list,
    *,
    sleep: Callable[[float], None] = time.sleep,
    held: Callable[[], list] = list,
    retry_backoffs: tuple[float, ...] = FETCH_RETRY_BACKOFFS,
) -> subprocess.CompletedProcess:
    result = run(args)
    subcommand = _git_subcommand(args)
    for delay in retry_backoffs:
        if not _is_transient_ssh_error(result) or held():
            break
        print(
            f"retrying git {subcommand} for {short(repo)} after transient SSH error in {delay:g}s",
            file=sys.stderr,
        )
        if delay > 0:
            sleep(delay)
        if held():
            break
        result = run(args)
    return result


def _parse_failure_timestamp(value: object) -> Optional[datetime]:
    if not isinstance(value, str) or not value:
        return None
    normalized = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        parsed = datetime.fromisoformat(normalized)
    except ValueError:
        return datetime.max.replace(tzinfo=timezone.utc)
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=timezone.utc)


def order_extra_repos(extra_repos: list[Path], repo_states: dict, now: datetime) -> list[Path]:
    """Order extra checkouts so repos with an active fetch failure run first (oldest
    failure first) and healthy repos rotate their starting offset across check intervals."""
    if len(extra_repos) <= 1:
        return list(extra_repos)
    failing: list[tuple[datetime, int, Path]] = []
    healthy: list[Path] = []
    for index, path in enumerate(extra_repos):
        entry = repo_states.get(short(path))
        since = _parse_failure_timestamp(entry.get("fetch_failing_since")) if isinstance(entry, dict) else None
        if since is not None:
            failing.append((since, index, path))
        else:
            healthy.append(path)
    failing.sort(key=lambda item: (item[0], item[1]))
    if len(healthy) > 1:
        offset = int(now.timestamp() // INTERVAL_SECONDS) % len(healthy)
        healthy = healthy[offset:] + healthy[:offset]
    return [path for _, _, path in failing] + healthy


def default_branch(
    repo: Path,
    run: Runner,
    *,
    sleep: Callable[[float], None] = time.sleep,
    held: Callable[[], list] = list,
    retry_backoffs: tuple[float, ...] = FETCH_RETRY_BACKOFFS,
) -> str:
    """Resolve `repo`'s default branch from origin/HEAD, falling back to ls-remote and main/master."""
    git = lambda *args: run(["git", "-C", str(repo), *args])  # noqa: E731
    prefix = f"refs/remotes/{REMOTE}/"
    symref = git("symbolic-ref", "--quiet", f"{prefix}HEAD")
    if symref.returncode == 0:
        ref = symref.stdout.strip()
        if ref.startswith(prefix):
            return ref[len(prefix) :]
    remote_head = _run_git_remote(
        repo,
        run,
        ["git", "-C", str(repo), "ls-remote", "--symref", REMOTE, "HEAD"],
        sleep=sleep,
        held=held,
        retry_backoffs=retry_backoffs,
    )
    if held():
        return BRANCH
    if remote_head.returncode == 0:
        for line in remote_head.stdout.splitlines():
            if line.startswith("ref: refs/heads/") and line.endswith("\tHEAD"):
                return line[len("ref: refs/heads/") : -len("\tHEAD")]
    for candidate in (BRANCH, "master"):
        if git("rev-parse", "--verify", "--quiet", f"{prefix}{candidate}").returncode == 0:
            return candidate
    return BRANCH


def canonical(value):
    """JSON value comparable with ==: dicts ignore key order and numbers compare by value
    (1000 == 1e3), but Python's True == 1 must not hold, so booleans are tagged."""
    if isinstance(value, dict):
        return {key: canonical(item) for key, item in value.items()}
    if isinstance(value, list):
        return [canonical(item) for item in value]
    if isinstance(value, bool):
        return ("bool", value)
    return value


def _parse_mcp_config(text: str, path: Path, *, require_servers: bool) -> tuple[Optional[dict], Optional[str]]:
    try:
        data = json.loads(text)
    except ValueError as error:
        return None, f"{short(path)} is not valid JSON: {error}"
    if not isinstance(data, dict):
        return None, f"{short(path)} must be a JSON object"
    if "mcpServers" in data:
        if not isinstance(data["mcpServers"], dict):
            return None, f"{short(path)} has a non-object mcpServers field"
    elif require_servers:
        return None, f"{short(path)} is missing an mcpServers object"
    return data, None


def _load_mcp_config(path: Path, *, require_servers: bool) -> tuple[Optional[dict], Optional[str]]:
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as error:
        return None, f"could not read {short(path)}: {error}"
    return _parse_mcp_config(text, path, require_servers=require_servers)


def historical_gemini_mcp_servers(repo: Path, run: Runner) -> Optional[set[str]]:
    """Return mcpServers keys previously committed in gemini/mcp_config.json at HEAD, or None on git error."""
    log = run(["git", "-C", str(repo), "log", "--format=%H", "-n", "50", "HEAD", "--", GEMINI_MCP_CONFIG])
    if log.returncode != 0:
        return None
    keys: set[str] = set()
    for line in log.stdout.splitlines():
        sha = line.strip()
        if not sha:
            continue
        blob = run(["git", "-C", str(repo), "show", f"{sha}:{GEMINI_MCP_CONFIG}"])
        if blob.returncode != 0:
            return None
        try:
            data = json.loads(blob.stdout)
        except ValueError:
            continue
        servers = data.get("mcpServers") if isinstance(data, dict) else None
        if isinstance(servers, dict):
            keys.update(key for key in servers if isinstance(key, str))
    return keys


def _atomic_replace_if_unchanged(path: Path, original_text: str, new_text: str) -> bool:
    """Atomically write new_text to path with mode 0600 if path still matches original_text."""
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.config-sync.", dir=path.parent)
    temp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(new_text)
        # Keep a concurrent rewrite (e.g. Antigravity / T3 Code) or relink.
        try:
            if path.is_symlink() or path.read_text(encoding="utf-8") != original_text:
                return False
        except (FileNotFoundError, UnicodeDecodeError):
            return False
        temp.replace(path)
        return True
    finally:
        temp.unlink(missing_ok=True)


def _format_gemini_mcp_sync_summary(
    added: list[str],
    updated: list[str],
    removed: list[str],
    preserved: list[str],
) -> str:
    changes = []
    if added:
        changes.append(f"added {', '.join(added)}")
    if updated:
        changes.append(f"updated {', '.join(updated)}")
    if removed:
        changes.append(f"removed {', '.join(removed)}")
    if not changes:
        changes.append("reconciled config")
    summary = ", ".join(changes)
    if preserved:
        summary += f"; preserved {', '.join(preserved)}"
    return summary


def reconcile_gemini_mcp(
    repo: Path,
    run: Runner,
    prev_managed: Optional[list],
    *,
    allow_write: bool,
) -> GeminiMcpResult:
    """Keep ~/.gemini/config/mcp_config.json aligned with tracked gemini/mcp_config.json.

    Accepts either a direct symlink (including a symlinked ~/.gemini/config directory) or a
    regular JSON file holding host-local entries such as `t3-code`. When `allow_write` is
    True, tracked server additions, updates, and removals are merged into a regular file
    without touching host-local entries or committing per-host state.
    """
    gemini_config = HOME / ".gemini" / "config"
    tracked = repo / GEMINI_MCP_CONFIG
    if not os.path.lexists(gemini_config) or not tracked.exists():
        return GeminiMcpResult()
    live = gemini_config / "mcp_config.json"
    if not os.path.lexists(live):
        return GeminiMcpResult(
            problems=[("gemini-mcp", f"{short(live)} is missing (link to {short(tracked)} or create a JSON config)")]
        )
    try:
        resolved = live.resolve()
    except (OSError, RuntimeError):
        resolved = None
    if resolved == tracked.resolve():
        if not allow_write:
            return GeminiMcpResult()
        tracked_data, tracked_err = _load_mcp_config(tracked, require_servers=True)
        if tracked_err:
            return GeminiMcpResult(problems=[("gemini-mcp", tracked_err)])
        return GeminiMcpResult(managed_servers=sorted(tracked_data["mcpServers"]))
    if live.is_symlink():
        kind = "a wrong link" if resolved is not None and live.exists() else "a broken link"
        return GeminiMcpResult(problems=[("gemini-mcp", f"{short(live)} is {kind}, not a link to {short(tracked)}")])
    if not live.is_file():
        return GeminiMcpResult(problems=[("gemini-mcp", f"{short(live)} is not a file or link to {short(tracked)}")])
    try:
        original_text = live.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as error:
        return GeminiMcpResult(problems=[("gemini-mcp", f"could not read {short(live)}: {error}")])
    live_data, live_err = _parse_mcp_config(original_text, live, require_servers=False)
    if live_err:
        return GeminiMcpResult(problems=[("gemini-mcp", live_err)])
    if not allow_write:
        return GeminiMcpResult()
    tracked_data, tracked_err = _load_mcp_config(tracked, require_servers=True)
    if tracked_err:
        return GeminiMcpResult(problems=[("gemini-mcp", tracked_err)])
    tracked_servers = tracked_data["mcpServers"]
    live_servers = live_data.get("mcpServers", {})
    if isinstance(prev_managed, list) and all(isinstance(key, str) for key in prev_managed):
        known_managed: Optional[set[str]] = set(prev_managed)
    elif any(key not in tracked_servers for key in live_servers):
        known_managed = historical_gemini_mcp_servers(repo, run)
        if known_managed is None:
            return GeminiMcpResult()
    else:
        known_managed = set()
    removed_keys = known_managed - set(tracked_servers)
    merged_servers = {
        key: value
        for key, value in live_servers.items()
        if key not in removed_keys and key not in tracked_servers
    }
    merged_servers.update(tracked_servers)
    merged_servers = {key: merged_servers[key] for key in sorted(merged_servers)}
    merged_data = dict(live_data)
    for key, value in tracked_data.items():
        if key != "mcpServers":
            merged_data[key] = value
    merged_data["mcpServers"] = merged_servers
    next_managed = sorted(tracked_servers)
    if canonical(merged_data) == canonical(live_data):
        try:
            if (live.stat().st_mode & 0o777) != 0o600:
                os.chmod(live, 0o600)
        except OSError as error:
            detail = error.strerror or str(error)
            return GeminiMcpResult(problems=[("gemini-mcp", f"could not tighten permissions on {short(live)}: {detail}")])
        return GeminiMcpResult(managed_servers=next_managed)
    added = sorted(key for key in tracked_servers if key not in live_servers)
    updated = sorted(
        key
        for key in tracked_servers
        if key in live_servers and canonical(live_servers[key]) != canonical(tracked_servers[key])
    )
    removed = sorted(key for key in live_servers if key in removed_keys)
    preserved = sorted(key for key in merged_servers if key not in tracked_servers)
    formatted = json.dumps(merged_data, indent=2) + "\n"
    try:
        wrote = _atomic_replace_if_unchanged(live, original_text, formatted)
    except OSError as error:
        detail = error.strerror or str(error)
        return GeminiMcpResult(problems=[("gemini-mcp", f"could not update {short(live)}: {detail}")])
    if not wrote:
        return GeminiMcpResult()
    summary = _format_gemini_mcp_sync_summary(added, updated, removed, preserved)
    return GeminiMcpResult(synced=summary, managed_servers=next_managed)


def _is_file_safe(path: Path) -> bool:
    try:
        return path.is_file()
    except OSError:
        return False


def _is_within_path(path: Path, root: Path) -> bool:
    try:
        resolved_path = path.resolve()
        resolved_root = root.resolve()
    except (OSError, RuntimeError):
        return False
    return resolved_path == resolved_root or resolved_root in resolved_path.parents


def reconcile_links(repo: Path, *, allow_write: bool) -> LinksResult:
    """Verify dotfiles-managed symlinks and auto-create missing ones when allow_write is True.

    For each `(link, target_path)` in `links(repo)` whose `target_path` exists:
      - accepts an existing link (or symlinked parent directory) resolving to `target_path`
      - when `link` is missing (`not os.path.lexists(link)`), `allow_write` is True, and
        `link.parent` does not resolve inside `repo`, creates `link.parent` if needed and
        symlinks `link -> target_path`
      - never overwrites copies, wrong links, or broken links; reports them (and any missing
        link when `allow_write` is False or link creation fails) as `("link", ...)` problems
    """
    problems: list[tuple[str, str]] = []
    synced: list[str] = []
    for link, target_path in links(repo):
        if not target_path.exists():
            continue
        # The link may be the path itself or a folder above it (~/.codex linked whole).
        try:
            resolved = link.resolve()
        except (OSError, RuntimeError):
            resolved = None
        try:
            target_resolved = target_path.resolve()
        except (OSError, RuntimeError):
            target_resolved = None
        if resolved is not None and target_resolved is not None and resolved == target_resolved:
            continue
        if not os.path.lexists(link):
            if allow_write and not _is_within_path(link.parent, repo):
                try:
                    link.parent.mkdir(parents=True, exist_ok=True)
                    link.symlink_to(target_path)
                except OSError as error:
                    detail = error.strerror or str(error)
                    problems.append(("link", f"could not link {short(link)} to {short(target_path)}: {detail}"))
                else:
                    synced.append(f"linked {short(link)} -> {short(target_path)}")
                continue
            problems.append(("link", f"{short(link)} is missing, not a link to {short(target_path)}"))
            continue
        if link.is_symlink():
            kind = "a wrong link" if resolved is not None and link.exists() else "a broken link"
        else:
            kind = "a copy" if link.exists() else "missing"
        problems.append(("link", f"{short(link)} is {kind}, not a link to {short(target_path)}"))
    return LinksResult(problems=problems, synced=synced)


def _is_broken_blood_managed_link(link: Path) -> bool:
    if not (link.is_symlink() and not link.exists()):
        return False
    try:
        raw_target = os.readlink(link)
    except OSError:
        return False
    raw_path = Path(raw_target)
    normalized_target = (
        os.path.normpath(str(raw_path))
        if raw_path.is_absolute()
        else os.path.normpath(os.path.join(str(link.parent), raw_target))
    )
    blood_roots = {
        os.path.normpath(str(HOME / ".blood")),
        os.path.normpath(os.path.join(os.path.realpath(str(HOME)), ".blood")),
    }
    return any(normalized_target == root or normalized_target.startswith(root + os.sep) for root in blood_roots)


def reconcile_blood_skill(*, allow_write: bool) -> BloodSkillResult:
    """Keep ~/.gemini/config/skills/blood linked to ~/.blood/default/share/skill when Blood is installed.

    When ~/.blood/default/share/skill/SKILL.md exists:
      - creates ~/.gemini/config/skills/blood -> ~/.blood/default/share/skill if missing (when allow_write)
      - repairs a broken symlink pointing inside ~/.blood/ (when allow_write)
      - accepts an existing link resolving to ~/.blood/default/share/skill
      - reports a copy, wrong link, or unrelated broken link without overwriting it
    When Blood is absent, removes a dangling symlink pointing to ~/.blood/default/share/skill
    (when allow_write) and leaves unrelated files or links untouched.
    """
    gemini_config = HOME / ".gemini" / "config"
    if not os.path.lexists(gemini_config):
        return BloodSkillResult()
    blood_skill = HOME / BLOOD_SKILL_REL
    blood_skill_md = blood_skill / "SKILL.md"
    link = gemini_config / "skills" / "blood"
    if _is_file_safe(blood_skill_md):
        if os.path.lexists(link):
            try:
                resolved = link.resolve()
            except (OSError, RuntimeError):
                resolved = None
            try:
                target_resolved = blood_skill.resolve()
            except (OSError, RuntimeError):
                target_resolved = None
            if resolved is not None and target_resolved is not None and resolved == target_resolved:
                return BloodSkillResult()
            if _is_broken_blood_managed_link(link) and allow_write and gemini_config.is_dir():
                staged = link.parent / f".{link.name}.config-sync.{os.getpid()}"
                try:
                    if os.path.lexists(staged):
                        staged.unlink()
                    os.symlink(str(blood_skill), staged)
                    os.replace(staged, link)
                except OSError as error:
                    detail = error.strerror or str(error)
                    return BloodSkillResult(
                        problems=[("link", f"could not repair {short(link)} to {short(blood_skill)}: {detail}")]
                    )
                finally:
                    if os.path.lexists(staged):
                        staged.unlink(missing_ok=True)
                return BloodSkillResult(synced=f"repaired {short(link)} -> {short(blood_skill)}")
            if link.is_symlink():
                kind = "a wrong link" if resolved is not None and link.exists() else "a broken link"
            else:
                kind = "a copy" if link.exists() else "missing"
            return BloodSkillResult(
                problems=[("link", f"{short(link)} is {kind}, not a link to {short(blood_skill)}")]
            )
        if not allow_write or not gemini_config.is_dir():
            return BloodSkillResult()
        try:
            link.parent.mkdir(parents=True, exist_ok=True)
            link.symlink_to(blood_skill)
        except OSError as error:
            detail = error.strerror or str(error)
            return BloodSkillResult(
                problems=[("link", f"could not link {short(link)} to {short(blood_skill)}: {detail}")]
            )
        return BloodSkillResult(synced=f"linked {short(link)} -> {short(blood_skill)}")

    if link.is_symlink() and not link.exists():
        try:
            raw_target = os.readlink(link)
        except OSError:
            return BloodSkillResult()
        raw_path = Path(raw_target)
        normalized_target = (
            os.path.normpath(str(raw_path))
            if raw_path.is_absolute()
            else os.path.normpath(os.path.join(str(link.parent), raw_target))
        )
        expected_targets = {
            os.path.normpath(str(blood_skill)),
            os.path.normpath(os.path.join(os.path.realpath(str(HOME)), str(BLOOD_SKILL_REL))),
        }
        if normalized_target in expected_targets and allow_write:
            try:
                link.unlink(missing_ok=True)
            except OSError as error:
                detail = error.strerror or str(error)
                return BloodSkillResult(
                    problems=[("link", f"could not remove stale {short(link)}: {detail}")]
                )
            return BloodSkillResult(synced=f"removed stale {short(link)}")
    return BloodSkillResult()


def _resolve_research_factory_skill_target() -> Optional[Path]:
    for rel in RESEARCH_FACTORY_SKILL_CANDIDATES:
        candidate = HOME / rel
        if _is_file_safe(candidate / "SKILL.md"):
            return candidate
    return None


def _is_broken_research_factory_managed_link(link: Path) -> bool:
    if not (link.is_symlink() and not link.exists()):
        return False
    try:
        raw_target = os.readlink(link)
    except OSError:
        return False
    raw_path = Path(raw_target)
    normalized_target = (
        os.path.normpath(str(raw_path))
        if raw_path.is_absolute()
        else os.path.normpath(os.path.join(str(link.parent), raw_target))
    )
    managed_roots = set()
    real_home = os.path.realpath(str(HOME))
    for rel in RESEARCH_FACTORY_MANAGED_ROOTS:
        managed_roots.add(os.path.normpath(str(HOME / rel)))
        managed_roots.add(os.path.normpath(os.path.join(real_home, str(rel))))
    return any(normalized_target == root or normalized_target.startswith(root + os.sep) for root in managed_roots)


def reconcile_research_factory_skill(*, allow_write: bool) -> ResearchFactorySkillResult:
    """Keep ~/.gemini/config/skills/research-factory linked to the installed research-factory skill.

    Checks RESEARCH_FACTORY_SKILL_CANDIDATES in priority order (installed share path first,
    then ~/Developer/research-factory/skill/research-factory). Mirrors reconcile_blood_skill:
      - creates ~/.gemini/config/skills/research-factory -> <target> if missing (when allow_write)
      - repairs a broken symlink pointing inside a managed research-factory root (when allow_write)
      - accepts an existing link resolving to the chosen target
      - reports a copy, wrong link, or unrelated broken link without overwriting it
      - removes a dangling managed link if research-factory is absent (when allow_write)
    """
    gemini_config = HOME / ".gemini" / "config"
    if not os.path.lexists(gemini_config):
        return ResearchFactorySkillResult()
    target = _resolve_research_factory_skill_target()
    link = gemini_config / "skills" / "research-factory"
    if target is not None:
        if os.path.lexists(link):
            try:
                resolved = link.resolve()
            except (OSError, RuntimeError):
                resolved = None
            try:
                target_resolved = target.resolve()
            except (OSError, RuntimeError):
                target_resolved = None
            if resolved is not None and target_resolved is not None and resolved == target_resolved:
                return ResearchFactorySkillResult()
            if _is_broken_research_factory_managed_link(link) and allow_write and gemini_config.is_dir():
                staged = link.parent / f".{link.name}.config-sync.{os.getpid()}"
                try:
                    if os.path.lexists(staged):
                        staged.unlink()
                    os.symlink(str(target), staged)
                    os.replace(staged, link)
                except OSError as error:
                    detail = error.strerror or str(error)
                    return ResearchFactorySkillResult(
                        problems=[("link", f"could not repair {short(link)} to {short(target)}: {detail}")]
                    )
                finally:
                    if os.path.lexists(staged):
                        staged.unlink(missing_ok=True)
                return ResearchFactorySkillResult(synced=f"repaired {short(link)} -> {short(target)}")
            if link.is_symlink():
                kind = "a wrong link" if resolved is not None and link.exists() else "a broken link"
            else:
                kind = "a copy" if link.exists() else "missing"
            return ResearchFactorySkillResult(
                problems=[("link", f"{short(link)} is {kind}, not a link to {short(target)}")]
            )
        if not allow_write or not gemini_config.is_dir():
            return ResearchFactorySkillResult()
        try:
            link.parent.mkdir(parents=True, exist_ok=True)
            link.symlink_to(target)
        except OSError as error:
            detail = error.strerror or str(error)
            return ResearchFactorySkillResult(
                problems=[("link", f"could not link {short(link)} to {short(target)}: {detail}")]
            )
        return ResearchFactorySkillResult(synced=f"linked {short(link)} -> {short(target)}")

    if link.is_symlink() and not link.exists():
        try:
            raw_target = os.readlink(link)
        except OSError:
            return ResearchFactorySkillResult()
        raw_path = Path(raw_target)
        normalized_target = (
            os.path.normpath(str(raw_path))
            if raw_path.is_absolute()
            else os.path.normpath(os.path.join(str(link.parent), raw_target))
        )
        expected_targets = set()
        real_home = os.path.realpath(str(HOME))
        for rel in RESEARCH_FACTORY_SKILL_CANDIDATES:
            expected_targets.add(os.path.normpath(str(HOME / rel)))
            expected_targets.add(os.path.normpath(os.path.join(real_home, str(rel))))
        if normalized_target in expected_targets and allow_write:
            try:
                link.unlink(missing_ok=True)
            except OSError as error:
                detail = error.strerror or str(error)
                return ResearchFactorySkillResult(
                    problems=[("link", f"could not remove stale {short(link)}: {detail}")]
                )
            return ResearchFactorySkillResult(synced=f"removed stale {short(link)}")
    return ResearchFactorySkillResult()


def reconcile_launch_agent_plist(*, allow_write: bool) -> LaunchAgentPlistResult:
    """Keep an installed com.syz51.config-sync LaunchAgent plist PATH aligned with search_path()."""
    plist = plist_path()
    if not _is_file_safe(plist):
        return LaunchAgentPlistResult()
    try:
        data = plistlib.loads(plist.read_bytes())
    except (OSError, ValueError, plistlib.InvalidFileException) as error:
        return LaunchAgentPlistResult(problems=[("plist", f"could not parse {short(plist)}: {error}")])
    if not isinstance(data, dict):
        return LaunchAgentPlistResult()
    expected = search_path()
    env = data.get("EnvironmentVariables")
    current_path = env.get("PATH") if isinstance(env, dict) and isinstance(env.get("PATH"), str) else ""
    current_entries = set(p for p in current_path.split(":") if p)
    required_entries = [p for p in expected.split(":") if p]
    missing = [p for p in required_entries if p not in current_entries]
    if not missing:
        return LaunchAgentPlistResult()
    if not allow_write:
        return LaunchAgentPlistResult(
            problems=[("plist", f"{short(plist)} PATH is missing {', '.join(short(Path(p)) for p in missing)}")]
        )
    if not isinstance(env, dict):
        env = {}
        data["EnvironmentVariables"] = env
    env["PATH"] = expected
    staged = plist.parent / f".{plist.name}.config-sync.{os.getpid()}"
    try:
        staged.write_bytes(plistlib.dumps(data))
        os.replace(staged, plist)
    except OSError as error:
        detail = error.strerror or str(error)
        return LaunchAgentPlistResult(problems=[("plist", f"could not update {short(plist)} PATH: {detail}")])
    finally:
        if os.path.lexists(staged):
            staged.unlink(missing_ok=True)
    return LaunchAgentPlistResult(synced=f"updated {short(plist)} PATH")


def _check_git_identity(run: Runner) -> list[tuple[str, str]]:
    """Verify global/system git user.name and user.email without reading repo-local config."""
    res = run(["git", "config", "--list", "--show-scope", "--includes"])
    if res.returncode != 0:
        detail = (res.stderr or res.stdout or f"exit {res.returncode}").strip().splitlines()[0][:200]
        return [("git-identity", f"git config --list --show-scope --includes failed ({detail})")]
    values: dict[str, str] = {}
    for raw_line in res.stdout.splitlines():
        scope, sep, rest = raw_line.partition("\t")
        if not sep or scope not in ("system", "global"):
            continue
        key, eq, val = rest.partition("=")
        if eq:
            values[key.lower()] = val.strip()
    missing = [key for key in ("user.name", "user.email") if not values.get(key)]
    if missing:
        return [
            (
                "git-identity",
                f"global git {' and '.join(missing)} not configured; set them in ~/.gitconfig with git config --file ~/.gitconfig",
            )
        ]
    return []


def _parse_github_https_credential_helpers(output: str) -> list[str]:
    """Return effective built-in/system/global credential helpers for https://github.com in Git evaluation order."""
    helpers: list[str] = []
    for raw_line in output.splitlines():
        scope, sep, rest = raw_line.partition("\t")
        if not sep or scope not in ("unknown", "system", "global"):
            continue
        key, eq, val = rest.partition("=")
        if not eq or key.lower() not in GITHUB_HTTPS_CREDENTIAL_KEYS:
            continue
        cleaned = val.strip()
        if not cleaned:
            helpers.clear()
        else:
            helpers.append(cleaned)
    return helpers


def _gh_credential_helper_exe(helper: str) -> Optional[str]:
    stripped = helper.strip()
    if not stripped.startswith("!"):
        return None
    try:
        tokens = shlex.split(stripped[1:])
    except ValueError:
        return None
    if len(tokens) < 3:
        return None
    if Path(tokens[0]).name != "gh" or tokens[1:3] != ["auth", "git-credential"]:
        return None
    return tokens[0]


def _git_credential_issue(run: Runner) -> Optional[tuple[str, str]]:
    res = run(["git", "config", "--list", "--show-scope", "--includes"])
    if res.returncode != 0:
        detail = (res.stderr or res.stdout or f"exit {res.returncode}").strip().splitlines()[0][:200]
        return ("error", f"git config --list --show-scope --includes failed ({detail})")
    helpers = _parse_github_https_credential_helpers(res.stdout)
    fix_hint = 'GIT_CONFIG_GLOBAL="$HOME/.gitconfig" gh auth setup-git --hostname github.com'
    gh_helpers = [helper for helper in helpers if _gh_credential_helper_exe(helper) is not None]
    if not gh_helpers:
        return (
            "missing",
            f"global GitHub HTTPS credential helper (gh auth git-credential) not configured; run {fix_hint}",
        )
    first_exe = _gh_credential_helper_exe(helpers[0])
    if first_exe is None:
        return (
            "shadowed",
            f"https://github.com inherits credential helper {helpers[0]!r} before gh auth git-credential; run {fix_hint}",
        )
    first_path = Path(first_exe)
    if first_path.is_absolute() and not (first_path.is_file() and os.access(first_path, os.X_OK)):
        return (
            "broken",
            f"configured GitHub HTTPS credential helper binary {first_exe} is missing or not executable; run {fix_hint}",
        )
    return None


def reconcile_git_credential(run: Runner, *, allow_write: bool = True) -> GitCredentialResult:
    """Ensure global GitHub HTTPS credential helper uses gh auth git-credential wherever gh is authenticated."""
    issue = _git_credential_issue(run)
    if issue is None:
        return GitCredentialResult()
    reason, detail = issue
    if reason == "error":
        return GitCredentialResult(problems=[("git-credential", detail)])
    auth_status = run(["gh", "auth", "status", "--hostname", "github.com"])
    if auth_status.returncode != 0:
        return GitCredentialResult()
    if not allow_write:
        return GitCredentialResult(problems=[("git-credential", detail)])
    setup = run(["gh", "auth", "setup-git", "--hostname", "github.com"])
    if setup.returncode != 0:
        err = (setup.stderr or setup.stdout or f"exit {setup.returncode}").strip().splitlines()[0][:200]
        return GitCredentialResult(
            problems=[("git-credential", f"gh auth setup-git --hostname github.com failed ({err})")]
        )
    remaining = _git_credential_issue(run)
    if remaining is None:
        return GitCredentialResult(synced="configured GitHub HTTPS credential helper via gh auth setup-git")
    return GitCredentialResult(
        problems=[("git-credential", f"gh auth setup-git --hostname github.com exited 0 but {remaining[1]}")]
    )


def sync(
    repo: Path,
    run: Runner,
    held: Callable[[], list] = list,
    *,
    branch: Optional[str] = BRANCH,
    check_links: bool = True,
    check_git_identity: bool = True,
    sync_git_credential: bool = True,
    sync_headless_browser: bool = True,
    sync_gemini_mcp: bool = True,
    gemini_mcp_servers: Optional[list] = None,
    clock: Callable[[], float] = time.time,
    sleep: Callable[[float], None] = time.sleep,
    pace_seconds: float = 0.0,
    retry_backoffs: tuple[float, ...] = FETCH_RETRY_BACKOFFS,
) -> Outcome:
    """Fetch and fast-forward when safe; return the problems found. A fetch can take
    minutes, so a live run may take a lock meanwhile: held() is asked again after it."""
    problems = []
    held_on_timeout: list = []
    repo_run = _git_runner(repo, run, problems, held=held, clock=clock, held_on_timeout=held_on_timeout)
    git = lambda *args: repo_run(["git", "-C", str(repo), *args])  # noqa: E731
    if pace_seconds > 0:
        sleep(pace_seconds)
        late = held()
        if late:
            return Outcome([], fetch_failed=False, held=late, branch=branch or BRANCH)
    target_branch = (
        default_branch(repo, repo_run, sleep=sleep, held=held, retry_backoffs=retry_backoffs)
        if branch is None
        else branch
    )
    if branch is None:
        late = held()
        if late:
            return Outcome([], fetch_failed=False, held=late, branch=target_branch)
    fetched = _run_git_remote(
        repo,
        repo_run,
        ["git", "-C", str(repo), "fetch", "--quiet", REMOTE, target_branch],
        sleep=sleep,
        held=held,
        retry_backoffs=retry_backoffs,
    )
    fetch_failed = fetched.returncode != 0
    late = held()
    if late:
        return Outcome([], fetch_failed=fetch_failed, held=late, branch=target_branch)
    current = git("symbolic-ref", "--quiet", "--short", "HEAD").stdout.strip()
    head = git("rev-parse", "HEAD").stdout.strip()
    target = git("rev-parse", f"{REMOTE}/{target_branch}").stdout.strip()
    changed = sorted(
        line[3:] for line in git("status", "--porcelain", "--untracked-files=no").stdout.splitlines() if line.strip()
    )
    if held_on_timeout:
        return Outcome([], fetch_failed=fetch_failed, held=held_on_timeout, branch=target_branch)
    if current != target_branch:
        off_kind = "off-main" if target_branch == BRANCH else "off-branch"
        problems.append((off_kind, f"the checkout is on {current or 'a detached HEAD'}, not {target_branch}"))
    if changed:
        listed = ", ".join(changed[:5]) + (f" and {len(changed) - 5} more" if len(changed) > 5 else "")
        problems.append(("dirty", f"{len(changed)} tracked file(s) changed: {listed}"))
    pulled = None
    if not problems and head and target and head != target:
        if git("merge-base", "--is-ancestor", "HEAD", f"{REMOTE}/{target_branch}").returncode == 0:
            merged = git("merge", "--ff-only", "--quiet", f"{REMOTE}/{target_branch}")
            if merged.returncode == 0:
                pulled = (head, target)
                head = target
            else:
                problems.append(("pull-failed", f"git merge --ff-only failed: {(merged.stderr or merged.stdout).strip()[:300]}"))
        else:
            ahead = git("rev-list", "--count", f"{REMOTE}/{target_branch}..HEAD").stdout.strip()
            problems.append(("diverged", f"{ahead} local commit(s) are not on {REMOTE}/{target_branch}"))
    if pulled is None and held_on_timeout:
        return Outcome([], fetch_failed=fetch_failed, held=held_on_timeout, branch=target_branch)
    repo_clean = not problems
    headless_browser_synced = None
    if sync_headless_browser and repo_clean and not fetch_failed:
        reason = headless_browser_needs_setup(repo)
        if reason:
            setup_res = run(["sh", str(repo / HEADLESS_BROWSER_SETUP)])
            if setup_res.returncode == 0:
                remaining = headless_browser_needs_setup(repo)
                if remaining is None:
                    headless_browser_synced = reason
                else:
                    problems.append(
                        (
                            "headless-browser-setup",
                            f"{HEADLESS_BROWSER_SETUP} exited 0 but still needs setup ({remaining})",
                        )
                    )
            else:
                output = (setup_res.stderr or "").strip() or (setup_res.stdout or "").strip()
                if output:
                    print(f"headless-browser-setup output: {output[-300:]}", file=sys.stderr)
                problems.append(
                    (
                        "headless-browser-setup",
                        f"{HEADLESS_BROWSER_SETUP} failed ({reason}, exit {setup_res.returncode})",
                    )
                )
    mcp_result = GeminiMcpResult()
    if sync_gemini_mcp:
        mcp_result = reconcile_gemini_mcp(repo, repo_run, gemini_mcp_servers, allow_write=repo_clean)
        problems.extend(mcp_result.problems)
    links_result = LinksResult()
    blood_skill_result = BloodSkillResult()
    research_factory_skill_result = ResearchFactorySkillResult()
    plist_result = LaunchAgentPlistResult()
    if check_links:
        links_result = reconcile_links(repo, allow_write=repo_clean)
        problems.extend(links_result.problems)
        blood_skill_result = reconcile_blood_skill(allow_write=repo_clean)
        problems.extend(blood_skill_result.problems)
        research_factory_skill_result = reconcile_research_factory_skill(allow_write=repo_clean)
        problems.extend(research_factory_skill_result.problems)
        plist_result = reconcile_launch_agent_plist(allow_write=repo_clean)
        problems.extend(plist_result.problems)
    if check_git_identity:
        problems.extend(_check_git_identity(run))
    git_credential_result = GitCredentialResult()
    if sync_git_credential:
        git_credential_result = reconcile_git_credential(run, allow_write=repo_clean)
        problems.extend(git_credential_result.problems)
    return Outcome(
        problems,
        pulled,
        fetch_failed,
        head,
        branch=target_branch,
        headless_browser_synced=headless_browser_synced,
        gemini_mcp_synced=mcp_result.synced,
        gemini_mcp_servers=mcp_result.managed_servers,
        blood_skill_synced=blood_skill_result.synced,
        research_factory_skill_synced=research_factory_skill_result.synced,
        links_synced=links_result.synced,
        launch_agent_plist_synced=plist_result.synced,
        git_credential_synced=git_credential_result.synced,
        dirty_paths=changed,
    )


def sync_extra(
    repo: Path,
    run: Runner,
    held: Callable[[], list] = list,
    *,
    clock: Callable[[], float] = time.time,
    sleep: Callable[[float], None] = time.sleep,
    pace_seconds: float = 0.0,
    retry_backoffs: tuple[float, ...] = FETCH_RETRY_BACKOFFS,
) -> Outcome:
    """Validate and sync one listed extra checkout on its default branch."""
    late = held()
    if late:
        return Outcome([], held=late)
    if not repo.exists():
        return Outcome([("missing", f"{short(repo)} does not exist")])
    if not repo.is_dir():
        return Outcome([("not-a-repo", f"{short(repo)} is not a directory")])
    inside = run(["git", "-C", str(repo), "rev-parse", "--is-inside-work-tree"])
    late = held()
    if late:
        return Outcome([], held=late)
    if inside.returncode != 0 or inside.stdout.strip() != "true":
        extra_problems = [("not-a-repo", f"{short(repo)} is not a git repository")]
        if inside.returncode == COMMAND_TIMEOUT_EXIT:
            problem = cleanup_timed_out_index_lock(repo, run, clock(), subcommand="rev-parse")
            if problem is not None:
                extra_problems.append(problem)
        return Outcome(extra_problems)
    return sync(
        repo,
        run,
        held,
        branch=None,
        check_links=False,
        check_git_identity=False,
        sync_git_credential=False,
        sync_headless_browser=False,
        sync_gemini_mcp=False,
        clock=clock,
        sleep=sleep,
        pace_seconds=pace_seconds,
        retry_backoffs=retry_backoffs,
    )


def _normalize_sig_token(value: str, *, lower: bool = False) -> str:
    cleaned = "".join(ch for ch in value.strip() if ord(ch) >= 0x20 and ord(ch) != 0x7F)
    if lower:
        cleaned = cleaned.lower()
    cleaned = re.sub(r"\s+", "_", cleaned)
    cleaned = re.sub(r"[:,+]+", "_", cleaned)
    return cleaned.strip("_")


def _extract_problem_keys(problems: list, dirty_paths: Optional[list] = None) -> dict[str, list[str]]:
    grouped: dict[str, list[str]] = {}
    for kind, detail in problems:
        bucket = grouped.setdefault(kind, [])
        if kind == "dirty":
            if dirty_paths:
                bucket.extend(str(path).strip() for path in dirty_paths if str(path).strip())
            elif ": " in detail:
                tail = _DIRTY_TAIL_RE.sub("", detail.split(": ", 1)[1])
                bucket.extend(part.strip() for part in tail.split(", ") if part.strip())
        elif kind in ("off-main", "off-branch"):
            match = _OFF_BRANCH_RE.match(detail)
            if match:
                branch = match.group(1).strip()
                bucket.append("detached" if branch == "a detached HEAD" else branch)
        elif kind == "link":
            match = _LINK_PATH_RE.match(detail)
            if match:
                bucket.append(match.group(1).strip())
    return grouped


def feedback_signature(
    host: str,
    repo: Path,
    problems: list,
    *,
    primary: bool = True,
    dirty_paths: Optional[list] = None,
) -> str:
    """Build a deterministic <= 120-char dedup signature scoped by host, repo, kind, and paths/keys."""
    host_token = _normalize_sig_token(host, lower=True) or "unknown"
    grouped = _extract_problem_keys(problems, dirty_paths)
    parts = []
    for kind in sorted(grouped):
        kind_token = _normalize_sig_token(kind, lower=True) or "problem"
        keys = sorted({token for raw in grouped[kind] if (token := _normalize_sig_token(raw))})
        parts.append(f"{kind_token}:{','.join(keys)}" if keys else kind_token)
    problem_part = "+".join(parts) or "unknown"
    prefix = ["config-sync", host_token]
    if not primary:
        prefix.append(_normalize_sig_token(repo.name) or "repo")
    full = ":".join([*prefix, problem_part])
    if len(full) <= MAX_SIGNATURE_LEN:
        return full
    digest = hashlib.sha256(full.encode("utf-8")).hexdigest()[:12]
    display_prefix = ["config-sync", host_token[:32]]
    if not primary:
        display_prefix.append((_normalize_sig_token(repo.name) or "repo")[:24])
    display = ":".join([*display_prefix, problem_part])
    budget = MAX_SIGNATURE_LEN - len(digest) - 1
    trimmed = display[:budget].rstrip(":,+-/")
    return f"{trimmed}:{digest}"


def _shorten_path_for_title(path: str, max_len: int) -> str:
    if len(path) <= max_len:
        return path
    if max_len <= 3:
        return path[:max_len]
    base = path.rsplit("/", 1)[-1]
    if "/" in path and len(base) + 4 <= max_len:
        return f".../{base}"
    return path[: max_len - 3] + "..."


def _format_problem_summary(
    grouped: dict[str, list[str]],
    *,
    compact: bool = False,
    max_key_len: Optional[int] = None,
) -> str:
    items = []
    for kind, raw_keys in grouped.items():
        keys = sorted({key for key in raw_keys if key})
        if not keys:
            items.append(kind)
            continue
        if compact or len(keys) > 2:
            head = _shorten_path_for_title(keys[0], max_key_len) if max_key_len is not None else keys[0]
            label = f"{head} +{len(keys) - 1}" if len(keys) > 1 else head
        else:
            shown = [_shorten_path_for_title(k, max_key_len) if max_key_len is not None else k for k in keys]
            label = ", ".join(shown)
        items.append(f"{kind} ({label})")
    return ", ".join(items)


def _format_title(
    host: str,
    repo: Path,
    problems: list,
    dirty_paths: Optional[list] = None,
) -> str:
    grouped = _extract_problem_keys(problems, dirty_paths)
    if not grouped:
        return f"config-sync on {host}: {short(repo)} is not kept current"
    repo_candidates = [short(repo)]
    if repo.name and repo.name != repo_candidates[0]:
        repo_candidates.append(repo.name)

    for repo_label in repo_candidates:
        for compact in (False, True):
            summary = _format_problem_summary(grouped, compact=compact)
            candidate = f"config-sync on {host}: {repo_label} {summary}"
            if len(candidate) <= MAX_TITLE_LEN:
                return candidate

    for repo_label in repo_candidates:
        prefix = f"config-sync on {host}: {repo_label} "
        bare_summary = _format_problem_summary({k: [] for k in grouped})
        unique_counts = {k: len({item for item in v if item}) for k, v in grouped.items()}
        overhead = len(prefix) + len(bare_summary) + sum(
            3 + (len(f" +{count - 1}") if count > 1 else 0)
            for count in unique_counts.values()
            if count > 0
        )
        keyed_count = sum(1 for count in unique_counts.values() if count > 0)
        if keyed_count:
            per_key = (MAX_TITLE_LEN - overhead) // keyed_count
            if per_key >= 8:
                summary = _format_problem_summary(grouped, compact=True, max_key_len=per_key)
                candidate = f"{prefix}{summary}"
                if len(candidate) <= MAX_TITLE_LEN:
                    return candidate

    fallback = f"config-sync on {host}: {repo_candidates[-1]} {_format_problem_summary(grouped, compact=True)}"
    if len(fallback) <= MAX_TITLE_LEN:
        return fallback
    return fallback[: MAX_TITLE_LEN - 3].rstrip() + "..."


def report_text(
    host: str,
    repo: Path,
    problems: list,
    headless_browser_synced: Optional[str] = None,
    gemini_mcp_synced: Optional[str] = None,
    blood_skill_synced: Optional[str] = None,
    git_credential_synced: Optional[str] = None,
    research_factory_skill_synced: Optional[str] = None,
    launch_agent_plist_synced: Optional[str] = None,
    links_synced: Optional[list] = None,
    *,
    dirty_paths: Optional[list] = None,
) -> str:
    lines = [_format_title(host, repo, problems, dirty_paths=dirty_paths)]
    lines += [f"- {kind}: {detail}" for kind, detail in problems]
    done_parts = []
    if headless_browser_synced:
        done_parts.append("headless-browser was synced")
    if gemini_mcp_synced:
        done_parts.append(f"{short(HOME / '.gemini' / 'config' / 'mcp_config.json')} was synced")
    if links_synced:
        count = len(links_synced)
        done_parts.append(f"{count} missing {'link was' if count == 1 else 'links were'} created")
    if blood_skill_synced:
        done_parts.append(f"{short(HOME / '.gemini' / 'config' / 'skills' / 'blood')} was synced")
    if research_factory_skill_synced:
        done_parts.append(f"{short(HOME / '.gemini' / 'config' / 'skills' / 'research-factory')} was synced")
    if launch_agent_plist_synced:
        done_parts.append(f"{short(plist_path())} PATH was synced")
    if git_credential_synced:
        done_parts.append("GitHub HTTPS git credential helper was synced")
    if not done_parts:
        done = "Nothing was changed"
    elif len(done_parts) == 1:
        done = f"Only {done_parts[0]}"
    else:
        done = f"Only {', '.join(done_parts[:-1])} and {done_parts[-1]}"
    lines.append(f"{done}; fix the checkout by hand, then the next check pulls.")
    return "\n".join(lines)


def agent_id(host: str) -> str:
    """Build a host-qualified `script:config-sync-<host>` identity with a <= 40-char native id
    so `board-server` preserves the readable handle without cross-device collisions."""
    raw = re.sub(r"\.local$", "", (host or "").strip(), flags=re.IGNORECASE).lower()
    host_token = re.sub(r"[^a-z0-9-]+", "-", raw).strip("-") or "unknown"
    native = f"{AGENT_PREFIX}-{host_token}"
    if len(native) <= MAX_AGENT_NATIVE_LEN:
        return f"script:{native}"
    digest = hashlib.sha256(host_token.encode("utf-8")).hexdigest()[:8]
    budget = MAX_AGENT_NATIVE_LEN - len(AGENT_PREFIX) - 1 - len(digest) - 1
    trimmed = host_token[:budget].rstrip("-")
    if trimmed:
        return f"script:{AGENT_PREFIX}-{trimmed}-{digest}"
    return f"script:{AGENT_PREFIX}-{digest}"


def _unknown_register_flag(result: subprocess.CompletedProcess) -> bool:
    if result.returncode == 0:
        return False
    output = f"{result.stderr or ''}\n{result.stdout or ''}"
    return bool(UNKNOWN_REGISTER_RE.search(output))


def report(run: Runner, board: Optional[str], text: str, signature: str, agent: str) -> Optional[str]:
    """File feedback, falling back to the plain command, then to a notification. Returns the channel, or None if all failed."""
    if board:
        agent_args = ["--agent", agent, "--register"]
        full = [board, *agent_args, "feedback", "--about", "config-sync", "--activity", "operate", "--signature", signature, "--", text]
        res = run(full)
        if res.returncode == 0:
            return "feedback"
        if _unknown_register_flag(res):
            agent_args = ["--agent", agent]
            full = [board, *agent_args, "feedback", "--about", "config-sync", "--activity", "operate", "--signature", signature, "--", text]
            if run(full).returncode == 0:
                return "feedback"
        plain = [board, *agent_args, "feedback", "--", f"[config-sync] {text}"]
        plain_res = run(plain)
        if plain_res.returncode == 0:
            return "feedback-plain"
        if "--register" in agent_args and _unknown_register_flag(plain_res):
            if run([board, "--agent", agent, "feedback", "--", f"[config-sync] {text}"]).returncode == 0:
                return "feedback-plain"
    title = text.splitlines()[0]
    script = f"display notification {json.dumps(text)} with title {json.dumps(title)}"
    if run(["/usr/bin/osascript", "-e", script]).returncode == 0:
        return "notification"
    return None


def record_outcome(
    repo: Path,
    outcome: Outcome,
    entry: dict,
    state_dir: Path,
    run: Runner,
    board: Optional[str],
    now: datetime,
    host: str,
    *,
    primary: bool,
    extra_problems: list = (),
) -> None:
    problems = list(outcome.problems) + list(extra_problems)
    if outcome.fetch_failed:
        since_str = entry.get("fetch_failing_since")
        since = datetime.fromisoformat(since_str) if since_str else now
        entry["fetch_failing_since"] = since.isoformat()
        if now - since >= FETCH_GRACE:
            problems.append(("fetch-failed", f"git fetch {REMOTE} {outcome.branch} has failed since {since:%Y-%m-%d %H:%M} UTC"))
    else:
        entry["fetch_failing_since"] = None
    event = {"at": now.isoformat(), "head": outcome.head}
    if not primary:
        event["repo"] = short(repo)
    if outcome.pulled:
        event["pulled"] = list(outcome.pulled)
    if outcome.headless_browser_synced:
        event["headless_browser_synced"] = outcome.headless_browser_synced
    if outcome.gemini_mcp_synced:
        event["gemini_mcp_synced"] = outcome.gemini_mcp_synced
    if outcome.blood_skill_synced:
        event["blood_skill_synced"] = outcome.blood_skill_synced
    if outcome.research_factory_skill_synced:
        event["research_factory_skill_synced"] = outcome.research_factory_skill_synced
    if outcome.links_synced:
        event["links_synced"] = list(outcome.links_synced)
    if outcome.launch_agent_plist_synced:
        event["launch_agent_plist_synced"] = outcome.launch_agent_plist_synced
    if outcome.git_credential_synced:
        event["git_credential_synced"] = outcome.git_credential_synced
    signature = sorted({f"{kind}: {detail}" for kind, detail in problems})
    delivery_failed = False
    if not signature:
        entry["reported"] = []
    elif signature != entry.get("reported", []):
        feedback_sig = feedback_signature(
            host,
            repo,
            problems,
            primary=primary,
            dirty_paths=outcome.dirty_paths,
        )
        channel = report(
            run,
            board,
            report_text(
                host,
                repo,
                problems,
                outcome.headless_browser_synced,
                outcome.gemini_mcp_synced,
                outcome.blood_skill_synced,
                outcome.git_credential_synced,
                outcome.research_factory_skill_synced,
                outcome.launch_agent_plist_synced,
                outcome.links_synced,
                dirty_paths=outcome.dirty_paths,
            ),
            feedback_sig,
            agent_id(host),
        )
        event["reported"] = channel
        event["problems"] = signature
        if channel is not None:
            entry["reported"] = signature
        else:
            delivery_failed = True
    entry["head"] = outcome.head
    if (
        outcome.pulled
        or outcome.headless_browser_synced
        or outcome.gemini_mcp_synced
        or outcome.blood_skill_synced
        or outcome.research_factory_skill_synced
        or outcome.links_synced
        or outcome.launch_agent_plist_synced
        or outcome.git_credential_synced
        or "reported" in event
    ):
        append_event(state_dir, event)
    prefix = "" if primary else f"{short(repo)}: "
    for kind, detail in problems:
        print(f"{prefix}{kind}: {detail}", file=sys.stderr)
    if delivery_failed:
        print(f"{prefix}could not deliver report; will retry on next check", file=sys.stderr)
    if outcome.headless_browser_synced:
        print(f"{prefix}synced headless-browser ({outcome.headless_browser_synced})")
    if outcome.gemini_mcp_synced:
        print(f"{prefix}synced {short(HOME / '.gemini' / 'config' / 'mcp_config.json')} ({outcome.gemini_mcp_synced})")
    for summary in outcome.links_synced:
        print(f"{prefix}synced link ({summary})")
    if outcome.blood_skill_synced:
        print(f"{prefix}synced {short(HOME / '.gemini' / 'config' / 'skills' / 'blood')} ({outcome.blood_skill_synced})")
    if outcome.research_factory_skill_synced:
        print(f"{prefix}synced {short(HOME / '.gemini' / 'config' / 'skills' / 'research-factory')} ({outcome.research_factory_skill_synced})")
    if outcome.launch_agent_plist_synced:
        print(f"{prefix}synced {short(plist_path())} ({outcome.launch_agent_plist_synced})")
    if outcome.git_credential_synced:
        print(f"{prefix}synced git credential helper ({outcome.git_credential_synced})")
    if outcome.pulled:
        print(f"{prefix}pulled {outcome.pulled[0][:12]}..{outcome.pulled[1][:12]}")


def check(
    repo: Path,
    state_dir: Path,
    run: Runner,
    board: Optional[str],
    now: datetime,
    host: str,
    repos_file: Optional[Path] = None,
    *,
    sleep: Callable[[float], None] = time.sleep,
    pace_seconds: float = FETCH_PACE_SECONDS,
    retry_backoffs: tuple[float, ...] = FETCH_RETRY_BACKOFFS,
) -> int:
    state_path = state_dir / "state.json"
    state = load_state(state_path)

    def held_cb() -> list:
        return holds(state_dir, now)

    held = held_cb()
    outcome = (
        None
        if held
        else sync(
            repo,
            run,
            held_cb,
            gemini_mcp_servers=state.gemini_mcp_servers,
            sleep=sleep,
            retry_backoffs=retry_backoffs,
        )
    )
    if held or outcome.held:
        held = held or outcome.held
        # The rest of the state stays as the last full check left it, so the problems it
        # reported are not reported again when the lock goes.
        state.last_check = now.isoformat()
        save_state(state_path, state)
        append_event(state_dir, {"at": now.isoformat(), "skipped": "a live suite run holds a lock", "locks": held})
        print(f"skipped: a live suite run holds {', '.join(held)}")
        return 0
    repos_path = repos_file if repos_file is not None else state_dir / REPOS_FILE
    extra_repos, repos_error = load_repos(repos_path, repo)
    extra_problems = [("repos-file", repos_error)] if repos_error else []
    primary_entry = {
        "reported": state.reported,
        "fetch_failing_since": state.fetch_failing_since,
        "head": state.head,
    }
    record_outcome(repo, outcome, primary_entry, state_dir, run, board, now, host, primary=True, extra_problems=extra_problems)
    state.reported = primary_entry["reported"]
    state.fetch_failing_since = primary_entry["fetch_failing_since"]
    state.head = primary_entry["head"]
    if outcome.gemini_mcp_servers is not None:
        state.gemini_mcp_servers = outcome.gemini_mcp_servers
    skipped_held = None
    if repos_error is None:
        ordered_extra = order_extra_repos(extra_repos, state.repos, now)
        results_by_key = {}
        for extra in ordered_extra:
            extra_held = held_cb()
            if extra_held:
                skipped_held = extra_held
                break
            key = short(extra)
            existing = state.repos.get(key)
            entry = dict(existing) if isinstance(existing, dict) else {"reported": [], "fetch_failing_since": None, "head": None}
            extra_outcome = sync_extra(
                extra,
                run,
                held_cb,
                sleep=sleep,
                pace_seconds=pace_seconds,
                retry_backoffs=retry_backoffs,
            )
            if extra_outcome.held:
                skipped_held = extra_outcome.held
                break
            record_outcome(extra, extra_outcome, entry, state_dir, run, board, now, host, primary=False)
            results_by_key[key] = entry
        next_repos = {}
        for extra in extra_repos:
            key = short(extra)
            if key in results_by_key:
                next_repos[key] = results_by_key[key]
            elif isinstance(state.repos.get(key), dict):
                next_repos[key] = state.repos[key]
        state.repos = next_repos
    state.last_check = now.isoformat()
    save_state(state_path, state)
    if skipped_held:
        append_event(state_dir, {"at": now.isoformat(), "skipped": "a live suite run holds a lock", "locks": skipped_held})
        print(f"skipped: a live suite run holds {', '.join(skipped_held)}")
    return 0


def plist_path() -> Path:
    base = LAUNCH_AGENTS if HOME == _PROCESS_HOME else HOME / "Library" / "LaunchAgents"
    return base / f"{LABEL}.plist"


def launch_agent(uv: str, script: Path, state_dir: Path) -> dict:
    return {
        "Label": LABEL,
        "ProgramArguments": [uv, "run", "--no-project", "--python", "3.11", "python", "-B", str(script), "check"],
        "StartInterval": INTERVAL_SECONDS,
        "RunAtLoad": True,
        "ProcessType": "Background",
        "EnvironmentVariables": {"PATH": search_path()},
        "StandardOutPath": str(state_dir / "launchd.log"),
        "StandardErrorPath": str(state_dir / "launchd.log"),
    }


def run_install(run: Runner, dry_run: bool) -> int:
    uv = shutil.which("uv")
    if uv is None:
        print("uv is not on PATH; install it first.", file=sys.stderr)
        return 1
    agent = launch_agent(str(Path(uv).resolve()), Path(__file__).resolve(), DEFAULT_STATE_DIR)
    if dry_run:
        sys.stdout.write(plistlib.dumps(agent).decode())
        return 0
    DEFAULT_STATE_DIR.mkdir(parents=True, exist_ok=True)
    LAUNCH_AGENTS.mkdir(parents=True, exist_ok=True)
    plist_path().write_bytes(plistlib.dumps(agent))
    domain = f"gui/{os.getuid()}"
    run(["launchctl", "bootout", f"{domain}/{LABEL}"])
    loaded = run(["launchctl", "bootstrap", domain, str(plist_path())])
    if loaded.returncode != 0:
        print(f"launchctl bootstrap failed: {loaded.stderr.strip()}", file=sys.stderr)
        return 1
    print(f"Loaded {LABEL} from {plist_path()}")
    return 0


def run_uninstall(run: Runner) -> int:
    run(["launchctl", "bootout", f"gui/{os.getuid()}/{LABEL}"])
    plist_path().unlink(missing_ok=True)
    print(f"Removed {LABEL}; state in {DEFAULT_STATE_DIR} is kept.")
    return 0


def run_status(state_dir: Path, run: Runner, repos_file: Optional[Path] = None) -> int:
    loaded = run(["launchctl", "print", f"gui/{os.getuid()}/{LABEL}"]).returncode == 0
    repos_path = repos_file if repos_file is not None else state_dir / REPOS_FILE
    extra_repos, repos_error = load_repos(repos_path, DEFAULT_REPO)
    payload = {
        "state": asdict(load_state(state_dir / "state.json")),
        "repos_file": short(repos_path),
        "extra_repos": [short(path) for path in extra_repos],
        "launch_agent_loaded": loaded,
    }
    if repos_error:
        payload["repos_error"] = repos_error
    print(json.dumps(payload, indent=2))
    return 0


def parse_args(argv: list) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    check_parser = commands.add_parser("check", help="fetch, fast-forward when safe, and report problems")
    check_parser.add_argument("--repo", type=Path, default=DEFAULT_REPO)
    check_parser.add_argument("--state-dir", type=Path, default=DEFAULT_STATE_DIR)
    check_parser.add_argument("--repos-file", type=Path, default=None, help=f"host-local extra checkouts list (default: <state-dir>/{REPOS_FILE})")
    install = commands.add_parser("install", help="write and load the LaunchAgent")
    install.add_argument("--dry-run", action="store_true", help="print the plist instead")
    commands.add_parser("uninstall", help="unload and remove the LaunchAgent")
    status = commands.add_parser("status", help="print the state and whether the agent is loaded")
    status.add_argument("--state-dir", type=Path, default=DEFAULT_STATE_DIR)
    status.add_argument("--repos-file", type=Path, default=None, help=f"host-local extra checkouts list (default: <state-dir>/{REPOS_FILE})")
    return parser.parse_args(argv)


def main(argv: Optional[list] = None, run: Runner = run_command, now: Optional[datetime] = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    if args.command == "check":
        board = shutil.which("board", path=SEARCH_PATH)
        moment = now or datetime.now(timezone.utc)
        repos_file = args.repos_file.expanduser() if args.repos_file is not None else None
        return check(args.repo.expanduser(), args.state_dir.expanduser(), run, board, moment, socket.gethostname().split(".")[0], repos_file=repos_file)
    if args.command == "install":
        return run_install(run, args.dry_run)
    if args.command == "uninstall":
        return run_uninstall(run)
    repos_file = args.repos_file.expanduser() if args.repos_file is not None else None
    return run_status(args.state_dir.expanduser(), run, repos_file=repos_file)


if __name__ == "__main__":
    sys.exit(main())
