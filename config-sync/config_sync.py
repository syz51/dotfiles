#!/usr/bin/env python3
"""Keep this Mac's ~/.config and listed main checkouts current with origin, and report what blocks them.

A LaunchAgent runs `check` every 30 minutes. It fetches origin/main and fast-forwards
~/.config when it is on main with no tracked changes and no commits of its own.
It never stashes, resets or merges: a checkout that is off its default branch, has tracked
changes, has diverged or fails to fast-forward is left as it is and reported. Untracked files
are left alone; one that a fast-forward would overwrite makes the pull fail, which is
reported too. One change it undoes in ~/.config: a Claude Code plugin install, update or
enable rewrites claude/settings.json in its own key order and layout. When that file is the
only tracked change, unstaged, on main, and parses to the same JSON as HEAD, it gets its
committed text back, so the reformat does not block the pull.

After every check of ~/.config it also verifies the links that install the instructions and
CLI launchers from this checkout (`~/.claude`, on a Mac with Claude Code, `~/.gemini/config`
when present, Codex's AGENTS.md, on a Mac with Codex, and `~/.local/bin/tailscale`, on a Mac
with Tailscale.app); a copy or wrong target instead of a link stops pulls from reaching the
agents. One exception under `~/.gemini/config`: `~/.gemini/config/mcp_config.json` may be
either a symlink to `~/.config/gemini/mcp_config.json` or a `0600` regular JSON file (such as
when T3 Code / Antigravity replaces the symlink to add a host-local `t3-code` relay entry).
When it is a regular file and `~/.config` is clean on main, `config-sync` reconciles tracked
`mcpServers` additions, updates, and removals (tracking synced server names in `state.json`
and bootstrapping from `gemini/mcp_config.json`'s Git history on first run) while preserving
host-local entries without committing them or reporting link drift. When ~/.config is clean on
main and the fetch succeeded, it also checks whether `claude/skills/headless-browser`'s
installed Playwright package and `chromium-headless-shell` binary match `package.json` and
runs `claude/skills/headless-browser/scripts/setup.sh` when they drifted or are missing.

A host-local list at `~/.local/state/config-sync/repos.txt` (outside this public repository;
one path per line, `#` comments and blank lines ignored; missing means none) names additional
main checkouts to keep current on each host. Each listed checkout is fetched and fast-forwarded
on its own default branch (`origin/HEAD`, falling back to `ls-remote --symref origin HEAD` and
`main`/`master`) with the same safety rules and problem reporting, without the
`claude/settings.json` restore or instruction-link checks.

A live suite run (`RUN_CLAUDE_LIVE=1 bun test claude/tests`) fails when ~/.claude changes
under it, so each suite holds a lock: a file in `~/.local/state/config-sync/locks/` holding
its PID. While a lock's process is alive, a check skips everything (the pull, the
settings.json restore, which rewrites a file the run guards, the link checks, and extra
checkouts) and logs the skip; it looks again after the fetch, which can take minutes. A lock
that cannot be read, whose text is not a PID, whose PID is dead, or older than MAX_HOLD (a
reused PID) is stale and removed, so a killed run does not stop pulls.

A report goes to the board's feedback intake about the `config-sync` setup, once per
distinct set of problems per checkout: `board feedback --about config-sync --activity operate`,
or plain `board feedback` where the installed CLI lacks those options, or a macOS
notification when the board cannot be reached. A fetch that keeps failing (the Mac
offline, say) is reported only after 24 hours.

State lives in `~/.local/state/config-sync/state.json` and each check that pulled,
restored, reported or skipped adds a line to `events.jsonl` there. `status` prints the state,
`install` writes and loads the LaunchAgent.
"""

from __future__ import annotations

import argparse
import json
import os
import plistlib
import re
import shutil
import socket
import subprocess
import sys
import tempfile
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Optional

HOME = Path.home()
LABEL = "com.syz51.config-sync"
INTERVAL_SECONDS = 1800
FETCH_GRACE = timedelta(hours=24)
COMMAND_TIMEOUT_SECONDS = 120
DEFAULT_REPO = HOME / ".config"
DEFAULT_STATE_DIR = HOME / ".local" / "state" / "config-sync"
REPOS_FILE = "repos.txt"
LAUNCH_AGENTS = HOME / "Library" / "LaunchAgents"
REMOTE = "origin"
BRANCH = "main"
SETTINGS = "claude/settings.json"
GEMINI_MCP_CONFIG = "gemini/mcp_config.json"
HEADLESS_BROWSER_DIR = "claude/skills/headless-browser"
HEADLESS_BROWSER_SETUP = f"{HEADLESS_BROWSER_DIR}/scripts/setup.sh"
EXACT_SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$")
LOCKS = "locks"
# A live suite rewrites its lock before each session (at most minutes long), so a lock
# older than this belongs to a killed run whose PID another process now has.
MAX_HOLD = timedelta(hours=3)
# The board agent reports file as: launchd's environment names no session, and the board
# takes only t3, claude or codex agent ids (as the factory's friction capture does).
AGENT = "claude:config-sync"
SEARCH_PATH = f"{HOME / '.cargo' / 'bin'}:{HOME / '.local' / 'bin'}:{HOME / '.bun' / 'bin'}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"

Runner = Callable[[list], subprocess.CompletedProcess]


def run_command(args: list) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    env.setdefault("GIT_TERMINAL_PROMPT", "0")
    try:
        return subprocess.run(args, capture_output=True, text=True, timeout=COMMAND_TIMEOUT_SECONDS, check=False, env=env)
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(args, 124, "", f"timed out after {COMMAND_TIMEOUT_SECONDS}s")
    except OSError as error:
        return subprocess.CompletedProcess(args, 127, "", str(error))


def links(repo: Path) -> list:
    """(link, what it must resolve to): the paths that install instructions and CLI launchers
    from the checkout.

    A Mac with neither ~/.claude nor the `claude` command, such as the Pro, where no Claude
    model runs, needs no ~/.claude link; likewise a Mac with neither $CODEX_HOME (~/.codex) nor
    the `codex` command needs no AGENTS.md link. An existing ~/.claude or $CODEX_HOME is checked
    even when the command is missing, so a moved or updating install does not hide a copy. When
    ~/.gemini/config exists, its GEMINI.md, SKILLS_CATALOG.md, hooks.json, dotfiles skill links,
    and ~/.local/bin/gnotebook* launchers are checked as symlinks (mcp_config.json is reconciled
    separately so host-local entries like t3-code are preserved). When Tailscale.app is installed,
    ~/.local/bin/tailscale is checked against shell/bin/tailscale."""
    claude_home = HOME / ".claude"
    has_claude = os.path.lexists(claude_home) or shutil.which("claude", path=SEARCH_PATH)
    claude = [(claude_home, repo / "claude")] if has_claude else []
    gemini_config = HOME / ".gemini" / "config"
    dotfiles_skills = ("cheat-sheets", "diff-review", "full-stop", "headless-browser", "ui-climb", "work-stages")
    gemini = (
        [(gemini_config / name, repo / "gemini" / name) for name in ("GEMINI.md", "SKILLS_CATALOG.md", "hooks.json")]
        + [(gemini_config / "skills" / name, repo / "claude" / "skills" / name) for name in dotfiles_skills]
        + [(HOME / ".local" / "bin" / name, repo / "gemini" / "bin" / name) for name in ("gnotebook", "gnotebook-monitor")]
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
    return claude + gemini + codex + tailscale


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
    restored: list = field(default_factory=list)  # tracked paths put back to their committed text
    held: list = field(default_factory=list)  # live locks found after the fetch; nothing else ran
    branch: str = BRANCH
    headless_browser_synced: Optional[str] = None  # reason setup.sh ran and succeeded
    gemini_mcp_synced: Optional[str] = None  # summary when ~/.gemini/config/mcp_config.json was updated
    gemini_mcp_servers: Optional[list] = None  # tracked mcpServers keys synced (None keeps prior state)


@dataclass
class GeminiMcpResult:
    problems: list = field(default_factory=list)
    synced: Optional[str] = None
    managed_servers: Optional[list] = None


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
    """Return why `claude/skills/headless-browser` needs `setup.sh`, or None when synced or absent."""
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


def default_branch(repo: Path, run: Runner) -> str:
    """Resolve `repo`'s default branch from origin/HEAD, falling back to ls-remote and main/master."""
    git = lambda *args: run(["git", "-C", str(repo), *args])  # noqa: E731
    prefix = f"refs/remotes/{REMOTE}/"
    symref = git("symbolic-ref", "--quiet", f"{prefix}HEAD")
    if symref.returncode == 0:
        ref = symref.stdout.strip()
        if ref.startswith(prefix):
            return ref[len(prefix) :]
    remote_head = git("ls-remote", "--symref", REMOTE, "HEAD")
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


def restore_reformat(path: Path, committed: str) -> bool:
    """Write the committed text back when the file parses to the same JSON; False when it does not."""
    text = path.read_text()
    try:
        if canonical(json.loads(text)) != canonical(json.loads(committed)):
            return False
    except ValueError:  # unparsable JSON is a real change
        return False
    temp = path.with_name(f".{path.name}.config-sync")
    try:
        temp.write_text(committed)
        shutil.copymode(path, temp)
        # A session may have written the file since it was read: keep that write.
        if path.read_text() != text:
            return False
        temp.replace(path)
        return True
    finally:
        temp.unlink(missing_ok=True)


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


def sync(
    repo: Path,
    run: Runner,
    held: Callable[[], list] = list,
    *,
    branch: Optional[str] = BRANCH,
    restore_settings: bool = True,
    check_links: bool = True,
    sync_headless_browser: bool = True,
    sync_gemini_mcp: bool = True,
    gemini_mcp_servers: Optional[list] = None,
) -> Outcome:
    """Fetch and fast-forward when safe; return the problems found. A fetch can take
    minutes, so a live run may take a lock meanwhile: held() is asked again after it."""
    git = lambda *args: run(["git", "-C", str(repo), *args])  # noqa: E731
    target_branch = default_branch(repo, run) if branch is None else branch
    problems = []
    fetched = git("fetch", "--quiet", REMOTE, target_branch)
    fetch_failed = fetched.returncode != 0
    late = held()
    if late:
        return Outcome([], fetch_failed=fetch_failed, held=late, branch=target_branch)
    current = git("symbolic-ref", "--quiet", "--short", "HEAD").stdout.strip()
    head = git("rev-parse", "HEAD").stdout.strip()
    target = git("rev-parse", f"{REMOTE}/{target_branch}").stdout.strip()
    changed = [line for line in git("status", "--porcelain", "--untracked-files=no").stdout.splitlines() if line.strip()]
    restored = []
    # Claude Code rewrites claude/settings.json in its own key order and layout on a plugin
    # install, update or enable. When that unstaged rewrite is the only change and the parsed
    # JSON matches HEAD, put the committed text back so it does not stop pulls. Any other
    # change stays and is reported. Only this file: key order matters in others (package.json).
    if restore_settings and current == target_branch and changed == [f" M {SETTINGS}"]:
        committed = git("show", f"HEAD:{SETTINGS}")
        if committed.returncode != 0:
            problems.append(("restore-failed", f"git show HEAD:{SETTINGS} failed: {committed.stderr.strip()[:300]}"))
        else:
            try:
                if restore_reformat(repo / SETTINGS, committed.stdout):
                    restored.append(SETTINGS)
                    changed = []
            except OSError as error:
                problems.append(("restore-failed", f"could not restore the committed text of {SETTINGS}: {error}"))
    changed = [line[3:] for line in changed]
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
        mcp_result = reconcile_gemini_mcp(repo, run, gemini_mcp_servers, allow_write=repo_clean)
        problems.extend(mcp_result.problems)
    if check_links:
        for link, target_path in links(repo):
            if not target_path.exists():
                continue
            # The link may be the path itself or a folder above it (~/.codex linked whole).
            try:
                resolved = link.resolve()
            except (OSError, RuntimeError):
                resolved = None
            if resolved != target_path.resolve():
                if link.is_symlink():
                    kind = "a wrong link" if resolved is not None and link.exists() else "a broken link"
                else:
                    kind = "a copy" if link.exists() else "missing"
                problems.append(("link", f"{short(link)} is {kind}, not a link to {short(target_path)}"))
    return Outcome(
        problems,
        pulled,
        fetch_failed,
        head,
        restored,
        branch=target_branch,
        headless_browser_synced=headless_browser_synced,
        gemini_mcp_synced=mcp_result.synced,
        gemini_mcp_servers=mcp_result.managed_servers,
    )


def sync_extra(repo: Path, run: Runner) -> Outcome:
    """Validate and sync one listed extra checkout on its default branch."""
    if not repo.exists():
        return Outcome([("missing", f"{short(repo)} does not exist")])
    if not repo.is_dir():
        return Outcome([("not-a-repo", f"{short(repo)} is not a directory")])
    inside = run(["git", "-C", str(repo), "rev-parse", "--is-inside-work-tree"])
    if inside.returncode != 0 or inside.stdout.strip() != "true":
        return Outcome([("not-a-repo", f"{short(repo)} is not a git repository")])
    return sync(
        repo,
        run,
        branch=None,
        restore_settings=False,
        check_links=False,
        sync_headless_browser=False,
        sync_gemini_mcp=False,
    )


def report_text(
    host: str,
    repo: Path,
    problems: list,
    restored: list,
    headless_browser_synced: Optional[str] = None,
    gemini_mcp_synced: Optional[str] = None,
) -> str:
    lines = [f"config-sync on {host}: {short(repo)} is not kept current"]
    lines += [f"- {kind}: {detail}" for kind, detail in problems]
    done_parts = []
    if restored:
        done_parts.append(f"the committed text of {', '.join(restored)} (same JSON) was restored")
    if headless_browser_synced:
        done_parts.append("headless-browser was synced")
    if gemini_mcp_synced:
        done_parts.append(f"{short(HOME / '.gemini' / 'config' / 'mcp_config.json')} was synced")
    if not done_parts:
        done = "Nothing was changed"
    elif len(done_parts) == 1:
        done = f"Only {done_parts[0]}"
    else:
        done = f"Only {', '.join(done_parts[:-1])} and {done_parts[-1]}"
    lines.append(f"{done}; fix the checkout by hand, then the next check pulls.")
    return "\n".join(lines)


def report(run: Runner, board: Optional[str], text: str, signature: str) -> str:
    """File feedback, falling back to the plain command, then to a notification. Returns the channel."""
    if board:
        full = [board, "--agent", AGENT, "feedback", "--about", "config-sync", "--activity", "operate", "--signature", signature, "--", text]
        if run(full).returncode == 0:
            return "feedback"
        if run([board, "--agent", AGENT, "feedback", "--", f"[config-sync] {text}"]).returncode == 0:
            return "feedback-plain"
    title = text.splitlines()[0]
    script = f"display notification {json.dumps(text)} with title {json.dumps(title)}"
    run(["/usr/bin/osascript", "-e", script])
    return "notification"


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
    if outcome.restored:
        event["restored"] = outcome.restored
    if outcome.headless_browser_synced:
        event["headless_browser_synced"] = outcome.headless_browser_synced
    if outcome.gemini_mcp_synced:
        event["gemini_mcp_synced"] = outcome.gemini_mcp_synced
    signature = sorted({f"{kind}: {detail}" for kind, detail in problems})
    if signature and signature != entry.get("reported", []):
        kinds = "+".join(sorted({kind for kind, _ in problems}))
        feedback_sig = f"config-sync:{kinds}" if primary else f"config-sync:{repo.name}:{kinds}"[:120]
        event["reported"] = report(
            run,
            board,
            report_text(
                host,
                repo,
                problems,
                outcome.restored,
                outcome.headless_browser_synced,
                outcome.gemini_mcp_synced,
            ),
            feedback_sig,
        )
        event["problems"] = signature
    entry["reported"] = signature
    entry["head"] = outcome.head
    if outcome.pulled or outcome.restored or outcome.headless_browser_synced or outcome.gemini_mcp_synced or "reported" in event:
        append_event(state_dir, event)
    prefix = "" if primary else f"{short(repo)}: "
    for kind, detail in problems:
        print(f"{prefix}{kind}: {detail}", file=sys.stderr)
    for path in outcome.restored:
        print(f"{prefix}restored the committed text of {path} (same JSON)")
    if outcome.headless_browser_synced:
        print(f"{prefix}synced headless-browser ({outcome.headless_browser_synced})")
    if outcome.gemini_mcp_synced:
        print(f"{prefix}synced {short(HOME / '.gemini' / 'config' / 'mcp_config.json')} ({outcome.gemini_mcp_synced})")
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
) -> int:
    state_path = state_dir / "state.json"
    state = load_state(state_path)
    held = holds(state_dir, now)
    outcome = (
        None
        if held
        else sync(
            repo,
            run,
            lambda: holds(state_dir, now),
            gemini_mcp_servers=state.gemini_mcp_servers,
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
    if repos_error is None:
        new_repos_state = {}
        for extra in extra_repos:
            key = short(extra)
            existing = state.repos.get(key)
            entry = dict(existing) if isinstance(existing, dict) else {"reported": [], "fetch_failing_since": None, "head": None}
            extra_outcome = sync_extra(extra, run)
            record_outcome(extra, extra_outcome, entry, state_dir, run, board, now, host, primary=False)
            new_repos_state[key] = entry
        state.repos = new_repos_state
    state.last_check = now.isoformat()
    save_state(state_path, state)
    return 0


def plist_path() -> Path:
    return LAUNCH_AGENTS / f"{LABEL}.plist"


def launch_agent(uv: str, script: Path, state_dir: Path) -> dict:
    return {
        "Label": LABEL,
        "ProgramArguments": [uv, "run", "--no-project", "--python", "3.11", "python", "-B", str(script), "check"],
        "StartInterval": INTERVAL_SECONDS,
        "RunAtLoad": True,
        "ProcessType": "Background",
        "EnvironmentVariables": {"PATH": SEARCH_PATH},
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
