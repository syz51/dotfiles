#!/usr/bin/env python3
"""Alert through macOS notifications and board/Telegram when free disk space runs low.

A LaunchAgent runs `check` every 10 minutes. It reads the free space on the Data
volume and sorts it into a level: `ok`, `low` (below 30 GB) or `critical` (below
20 GB), where GB means 10^9 bytes. Falling into a worse level alerts at once, and
staying low alerts again every 24 hours. A level only eases once free space is
2 GB above its threshold, so readings that hover near a threshold do not flap.

By default each alert posts a macOS notification and files a zero-token action ask on
the work board (`board ask`, which delivers immediately to Telegram), withdrawing the
open ask automatically when space recovers. When `board` fails outright, every later
check retries until the alert gets through, without repeating the macOS notification;
a timeout or response without an ask id is recorded and not retried so asks are never
duplicated. Pass `--no-board` to skip board/Telegram alerts.

Optional interactive cockpit delivery is off by default (`--no-interactive`); pass
`--interactive-notify` (or deprecated alias `--t3-notify`) to opt in. When enabled, the
first alert of an episode calls `board host launch` to start a read-only disk
investigation chat in whichever Layer-3 interactive host is configured on the device
(T3Host, OrcaHost, HerdrHost, etc.), persisting `host_session_id` and `host_kind` in
`state.json`; later alerts in the same episode reuse that session via `board host send`,
launching a new one only when sending fails outright, and recovery clears the session.

While space is low, each check, after it has alerted, removes the scratch folders of
idle Claude Code sessions, `/private/tmp/claude-<uid>/<project>/<session id>`: those
whose folder, transcript and subagent transcripts have not changed for 24 hours, that
Claude Code's registry of running sessions (`~/.claude/sessions`) does not list, and
that no running process names or works inside. When any of that cannot be read, the
folder stays.

The same checks then empty idle Rust build folders in agent worktrees: the cargo
`target/` folders in board daemon worktrees (`$BOARD_HOME/worktrees/<repo>/<name>`,
excluding `.build-cache`), optional T3 worktrees (`~/.t3/worktrees/<project>/<name>`),
and the Claude Code worktrees (`<repo>/.claude/worktrees/<name>`) of the repositories
those belong to. A folder qualifies when cargo's `CACHEDIR.TAG` marks it, every cargo
build lock in it can be taken at once, nothing in it has changed for 6 hours (1 hour
while space is critical), and no running process names it or works inside it. The locks
are taken first and held to the end. Emptying keeps the tag and the lock files, so a
build that starts meanwhile waits on the same locks and then starts afresh in a folder
still tagged.

Under low or critical disk space, the sweep also prunes board daemon CoW build-cache
slots (`$BOARD_HOME/worktrees/.build-cache/<repo>/<slot>`), skipping `.staging`,
actively staged clones, Cargo-locked targets, and slots with open file handles or
running processes: oldest non-`_baseline` per-task slots under `low`, and `_baseline`
as well under `critical`. After targets, `.build-cache`, or lingering trash are
reclaimed (and under `critical`), the sweep runs `kache gc` when no `cargo`/`rustc`
build is active so newly unpinned APFS extents are freed.

Sweeping moves each folder to remove into `trash/` in the state folder with one
rename, so it leaves its place at once, and then deletes it there. A sweep stops after
`--sweep-minutes` (5 by default), so the run ends and launchd can start the next
check; the next sweep first finishes what the trash still holds. A notification says
what a sweep removed. `sweep --dry-run` lists what would go now, whatever the free
space; a simulated reading (`check --free-gb`) never sweeps.

State lives in `~/.local/state/disk-space-alert/state.json` and every alert adds
one line to `events.jsonl` there. `check` also monitors macOS memory pressure
(`kern.memorystatus_vm_pressure_level`) and swap usage (`vm.swapusage`) using
thresholds from `disk-alert/config.toml` (with optional host-local overrides in
`~/.local/state/disk-space-alert/config.toml` or `--config`), keeping its
rate-limit state in `memory-state.json` and naming the largest processes by
physical memory footprint with their working directories. `check --dry-run`
evaluates without mutating state or sending notifications, `test` sends a test
disk alert through active channels without touching the state, `status` reports the
current readings, and `install` writes and loads the LaunchAgent.

`daily` runs proactive maintenance regardless of free space (scheduled once a day
through `install-daily` / `com.syz51.disk-space-daily`): it finishes trash, sweeps
idle Claude Code session scratch (>=24 hours) and idle Cargo `target/` folders in
agent worktrees (>=24 hours), removes clean merged worktrees across
`$BOARD_HOME/worktrees/` and optional `~/.t3/worktrees/` (>=48 hours idle, no open
files, no active/recent daemon run in `daemon.db` or optional T3 thread when
`statev2.sqlite` is present, tip reachable from a remote base ref), safely prunes
merged local branches across managed repositories (`git branch -d` for
ancestry-merged branches and `git branch -D` only for offline patch-id-verified
squash-merged branches, skipping current/worktree branches, default branches,
and branches committed or updated within 24 hours), drops older duplicate Playwright browser revisions (>=24 hours idle),
prunes stale `fnm_multishells` entries (`~/.local/state/fnm_multishells/<pid>_<ts>`,
>=24 hours idle and neither referenced in any running process environment/command,
matching a live PID, nor created within a live shell's startup window), enforces bounded
retention on timestamped `Sai Storage/backup-*`
directories (keeping the newest 3 and skipping any modified within 24 hours or held
open by running processes), and runs safe tool cache cleanups (`uv cache prune`,
`brew cleanup --prune=14 -s`, and `bun pm cache rm` when the Bun install cache exceeds
its cap and no install is running). A non-blocking `sweep.lock` (recording the holder
PID and recovering stale locks left by dead PIDs) keeps overlapping runs from colliding.
"""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import inspect
import json
import math
import os
import plistlib
import re
import shutil
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import tomllib
from dataclasses import asdict, dataclass, field, replace
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Iterator, Optional

HOME = Path.home()
LABEL = "com.syz51.disk-space-alert"
DAILY_LABEL = "com.syz51.disk-space-daily"
DEFAULT_VOLUME = "/System/Volumes/Data"
DEFAULT_LOW_GB = 30.0
DEFAULT_CRITICAL_GB = 20.0
HYSTERESIS_GB = 2.0
REMIND_AFTER = timedelta(hours=24)
INTERVAL_SECONDS = 600
# A sweep stops after this long, so the run ends and launchd can start the next check.
DEFAULT_SWEEP_MINUTES = 5.0
DEFAULT_DAILY_SWEEP_MINUTES = 10.0
DEFAULT_DAILY_HOUR = 4
DEFAULT_DAILY_MINUTE = 30
DEFAULT_STATE_DIR = HOME / ".local" / "state" / "disk-space-alert"
DEFAULT_T3 = HOME / ".t3" / "bin" / "t3"
DEFAULT_T3_PROJECT = HOME / ".t3" / "scratch"
DEFAULT_T3_DB = HOME / ".t3" / "userdata" / "statev2.sqlite"
DEFAULT_BOARD_HOME = HOME / ".local" / "share" / "agent-board"
DEFAULT_BOARD_WORKTREES = DEFAULT_BOARD_HOME / "worktrees"
DEFAULT_BOARD_DB = DEFAULT_BOARD_HOME / "state" / "daemon.db"
DEFAULT_BOARD = HOME / ".cargo" / "bin" / "board"
DEFAULT_BOARD_SLUG = "dotfiles"
BOARD_AGENT_PREFIX = "disk-alert"
MAX_AGENT_NATIVE_LEN = 40
MAX_ASK_CHARS = 1500
BOARD_BUILD_CACHE_DIR = ".build-cache"
BOARD_BUILD_CACHE_BASELINE_SLOT = "_baseline"
BOARD_BUILD_CACHE_STAGING_DIR = ".staging"
BUILD_CACHE_STAGING_ACTIVE_WINDOW = timedelta(minutes=10)
KACHE_GC_TIMEOUT_SECONDS = 60
ACTIVE_BOARD_RUN_STATES = ("intent", "starting", "running")
UNKNOWN_REGISTER_RE = re.compile(
    r"(?:unexpected|unknown|unrecognized)\s+(?:argument|option|flag)\s+['\"`]?--register\b"
    r"|found argument\s+['\"`]?--register\b.*wasn't expected",
    re.IGNORECASE,
)
UNKNOWN_HOST_SUBCOMMAND_RE = re.compile(
    r"(?:unrecognized|unknown|invalid|unexpected)\s+(?:subcommand|command)\s+"
    r"(?:['\"`]host['\"`]|host(?=$|[\s.,:;!?]))",
    re.IGNORECASE,
)
UNSUPPORTED_BOARD_HOST_REASON = "board CLI does not support `board host`"
UNSUPPORTED_BOARD_HOST_SKIPPED = f"{UNSUPPORTED_BOARD_HOST_REASON}; skipping interactive delivery"
BOARD_ALREADY_CLOSED_RE = re.compile(
    r"\b(?:already|not\s+open|answered|withdrawn|invalid_transition|not\s+found)\b",
    re.IGNORECASE,
)
DEFAULT_BUN_CACHE = HOME / ".bun" / "install" / "cache"
DEFAULT_BUN_CACHE_MAX_GB = 1.0
DEFAULT_PLAYWRIGHT_CACHE = HOME / "Library" / "Caches" / "ms-playwright"
DEFAULT_FNM_MULTISHELLS = HOME / ".local" / "state" / "fnm_multishells"
DEFAULT_FNM_IDLE_HOURS = 24.0
DEFAULT_SAI_STORAGE_DIR = HOME / "Library" / "Application Support" / "Sai Storage"
DEFAULT_SAI_BACKUP_KEEP = 3
DEFAULT_SAI_BACKUP_IDLE_HOURS = 24.0
DEFAULT_ORCA_UPDATER_CACHE = HOME / "Library" / "Caches" / "orca-updater"
DEFAULT_ORCA_APP = Path("/Applications/Orca.app")
DEFAULT_ORCA_UPDATER_IDLE_HOURS = 1.0
DEFAULT_ORCA_UPDATER_ABANDONED_DAYS = 7.0
ORCA_VERSION_RE = re.compile(
    r"(?:^|[^0-9A-Za-z])(\d+)\.(\d+)\.(\d+)(?:-((?:alpha|beta|rc|canary|dev|pre|preview|nightly)(?:[.-][0-9A-Za-z]+)*))?(?=$|[^0-9A-Za-z])",
    re.IGNORECASE,
)
DEFAULT_BREW_PRUNE_DAYS = 14
DEFAULT_WORKTREE_IDLE_HOURS = 48.0
DEFAULT_DAILY_TARGET_IDLE_HOURS = 24.0
DEFAULT_CONFIG_REPO = HOME / ".config"
DEFAULT_REPOS_FILE = HOME / ".local" / "state" / "config-sync" / "repos.txt"
DEFAULT_BOARD_CONFIG = DEFAULT_BOARD_HOME / "config.toml"
DEFAULT_BRANCH_MIN_AGE_HOURS = 24.0
PROTECTED_BRANCHES = frozenset(("main", "master", "fork"))
REFLOG_TIMESTAMP = re.compile(r">\s+(\d+)\s+[+-]\d{4}(?:\t|$)")
REFLOG_GD_TIMESTAMP = re.compile(r"@\{(\d+)\}$")
PATCH_ID_HEX = re.compile(r"^[0-9a-f]{40,64}$")
SQUASH_DIFF_CONFIG_FLAGS = (
    "-c", "diff.noprefix=false",
    "-c", "diff.mnemonicPrefix=false",
    "-c", "diff.algorithm=myers",
    "-c", "diff.submodule=short",
)
SQUASH_DIFF_FLAGS = (
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--binary",
    "--ignore-submodules=none",
)
SQUASH_COMMIT_BATCH_SIZE = 50
SQUASH_MAX_COMMITS_PER_BRANCH = 2000
DEFAULT_OSASCRIPT = "/usr/bin/osascript"
LAUNCH_AGENTS = HOME / "Library" / "LaunchAgents"
COMMAND_TIMEOUT_SECONDS = 90
UV_PRUNE_TIMEOUT_SECONDS = 300
TIMEOUT_EXIT = 124

LEVELS = ("ok", "low", "critical")
DEFAULT_CONFIG_FILE = Path(__file__).resolve().parent / "config.toml"
MEMORY_LEVELS = ("ok", "high", "critical")
MEMORY_PRESSURE_NORMAL = 1
MEMORY_PRESSURE_WARN = 2
MEMORY_PRESSURE_CRITICAL = 4
MEMORY_PRESSURE_NAMES = {
    MEMORY_PRESSURE_NORMAL: "normal",
    MEMORY_PRESSURE_WARN: "warn",
    MEMORY_PRESSURE_CRITICAL: "critical",
}
MEMORY_PROCESS_SNAPSHOT_SECONDS = 15
MEMORY_CONFIG_KEYS = frozenset((
    "swap_used_gb",
    "swap_hysteresis_gb",
    "pressure_critical_level",
    "remind_after_hours",
    "top_processes",
))
SIZE_UNITS = {"B": 1, "K": 1024, "M": 1024 ** 2, "G": 1024 ** 3, "T": 1024 ** 4}
SIZE_TOKEN = re.compile(r"^\s*(\d+(?:\.\d+)?)\s*([BKMGT])?[+-]?\s*$", re.IGNORECASE)
SWAP_FIELD = re.compile(r"\b(total|used|free)\s*=\s*(\d+(?:\.\d+)?\s*[BKMGT]?)", re.IGNORECASE)
TOP_HEADER = re.compile(r"^\s*PID\s+MEM\s+COMMAND\b")
TOP_ROW = re.compile(r"^\s*(\d+)\s+(\d+(?:\.\d+)?[BKMGT]?)[+-]?\s+(.*?)\s*$")
PS_ROW = re.compile(r"^\s*(\d+)\s+(.*\S)\s*$")
DEFAULT_CLAUDE_TMP = Path("/private/tmp") / f"claude-{os.getuid()}"
DEFAULT_CLAUDE_PROJECTS = HOME / ".claude" / "projects"
DEFAULT_CLAUDE_SESSIONS = HOME / ".claude" / "sessions"
PROCESS_SNAPSHOT_SECONDS = 5
SWEEP_IDLE = timedelta(hours=24)
SESSION_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
DEFAULT_WORKTREES = HOME / ".t3" / "worktrees"
DEFAULT_COCKPIT_PATHS = HOME / ".config" / "agents" / "cockpit-paths.toml"
DEFAULT_COCKPIT_PATHS_LOCAL = HOME / ".local" / "state" / "agents" / "cockpit-paths.local.toml"
DEFAULT_SECRETS_DIR = HOME / ".local" / "state" / "agent-board" / "secrets"

_AGENTS_LIB = Path(__file__).resolve().parent.parent / "agents" / "lib"
if _AGENTS_LIB.is_dir() and str(_AGENTS_LIB) not in sys.path:
    sys.path.insert(0, str(_AGENTS_LIB))
try:
    import cockpit_paths as _cockpit_paths  # type: ignore[import-not-found]
except ImportError:
    _cockpit_paths = None
TARGET_IDLE = {"low": timedelta(hours=6), "critical": timedelta(hours=1)}
# The first line of the CACHEDIR.TAG cargo writes into every target folder.
CARGO_TAG = b"Signature: 8a477f597d28d172789f06886806bc55"
# Cargo holds these in each profile folder (target/debug, target/<triple>/release, ...)
# for the whole of a build.
CARGO_LOCKS = frozenset((".cargo-lock", ".cargo-build-lock", ".cargo-artifact-lock"))
TARGET_SEARCH_DEPTH = 6
LOCK_SEARCH_DEPTH = 3
PLAYWRIGHT_DIR = re.compile(r"^(?P<browser>[a-z][a-z0-9_]*)-(?P<rev>\d+)$")
FNM_MULTISHELL_ENTRY = re.compile(r"^(?P<pid>\d+)_(?P<ts>\d+)$")
FNM_SHELL_NAMES = frozenset((
    "sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "nu", "elvish", "pwsh",
))
FNM_SHELL_START_BEFORE_SECONDS = 5.0
FNM_SHELL_START_AFTER_SECONDS = 120.0
PS_ETIME = re.compile(
    r"^(?:(?:(?P<days>\d+)-)?(?P<hours>\d+):)?(?P<minutes>\d+):(?P<seconds>\d+)$"
)
PS_SHELL_ROW = re.compile(r"^\s*(\d+)\s+(\S+)\s+(.*\S)\s*$")
SAI_BACKUP_DIR = re.compile(
    r"^backup-(?P<date>\d{8})(?:T(?P<time>\d{6})Z)?(?:-[A-Za-z0-9._-]+)?$"
)
ACTIVE_T3_RUN_STATUSES = ("queued", "preparing", "starting", "running", "waiting")
BREW_COMMAND = re.compile(r"(?:^|/|\s)brew(?:\.rb)?(?:\s|$)")
CARGO_OR_RUSTC_COMMAND = re.compile(r"(?:^|/|\s)(?:cargo|rustc)(?:\s|$)")
BUN_MUTATING_COMMAND = re.compile(
    r"(?:^|/|\s)(?:bunx(?:\s|$)|bun\s+(?:-\S+(?:\s+[^\s-]+)?\s+)*(?:install|i|add|a|update|up|ci|pm|x)(?:\s|$))"
)
BOARD_SEARCH_PATH = (
    f"{HOME / '.cargo' / 'bin'}:{HOME / '.local' / 'bin'}"
    ":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
)
DAILY_SEARCH_PATH = (
    f"{HOME / '.cargo' / 'bin'}:{HOME / '.local' / 'bin'}:{HOME / '.bun' / 'bin'}"
    ":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
)
KACHE_SEARCH_PATH = DAILY_SEARCH_PATH

Runner = Callable[[list, Optional[str]], subprocess.CompletedProcess]


def default_board_worktrees() -> Path:
    env = os.environ.get("BOARD_HOME", "").strip()
    return Path(env).expanduser() / "worktrees" if env else DEFAULT_BOARD_WORKTREES


def default_board_db() -> Path:
    env = os.environ.get("BOARD_HOME", "").strip()
    return Path(env).expanduser() / "state" / "daemon.db" if env else DEFAULT_BOARD_DB


def default_board_config() -> Path:
    env = os.environ.get("BOARD_HOME", "").strip()
    return Path(env).expanduser() / "config.toml" if env else DEFAULT_BOARD_CONFIG


def resolve_board_cli(explicit: Optional[str], search_path: Optional[str] = None) -> Optional[str]:
    if explicit is not None:
        return explicit
    path = BOARD_SEARCH_PATH if search_path is None else search_path
    found = shutil.which("board", path=path)
    if found:
        return found
    if DEFAULT_BOARD.is_file() and os.access(DEFAULT_BOARD, os.X_OK):
        return str(DEFAULT_BOARD)
    return None


def board_host_name(board_config: Optional[Path] = None) -> str:
    """Resolve the device name from $BOARD_HOME/config.toml `device`, falling back to hostname."""
    cfg_path = board_config if board_config is not None else default_board_config()
    try:
        data = tomllib.loads(cfg_path.read_text(encoding="utf-8"))
        device = data.get("device")
        if isinstance(device, str) and device.strip():
            return device.strip()
    except (OSError, UnicodeDecodeError, tomllib.TOMLDecodeError):
        pass
    return socket.gethostname().split(".")[0] or "unknown"


def board_agent_id(host: str) -> str:
    """Build a host-qualified `script:disk-alert-<host>` identity with a <= 40-char native id
    so `board-server` preserves the readable handle without cross-device collisions."""
    raw = re.sub(r"\.local$", "", (host or "").strip(), flags=re.IGNORECASE).lower()
    host_token = re.sub(r"[^a-z0-9-]+", "-", raw).strip("-") or "unknown"
    native = f"{BOARD_AGENT_PREFIX}-{host_token}"
    if len(native) <= MAX_AGENT_NATIVE_LEN:
        return f"script:{native}"
    digest = hashlib.sha256(host_token.encode("utf-8")).hexdigest()[:8]
    budget = MAX_AGENT_NATIVE_LEN - len(BOARD_AGENT_PREFIX) - 1 - len(digest) - 1
    trimmed = host_token[:budget].rstrip("-")
    if trimmed:
        return f"script:{BOARD_AGENT_PREFIX}-{trimmed}-{digest}"
    return f"script:{BOARD_AGENT_PREFIX}-{digest}"


def run_command(
    args: list,
    input_text: Optional[str] = None,
    timeout: int = COMMAND_TIMEOUT_SECONDS,
) -> subprocess.CompletedProcess:
    """Run a command, turning a missing program or a timeout into a failed result."""
    env = None
    if args and Path(str(args[0])).name == "git":
        env = {**os.environ, "LC_ALL": "C", "LANGUAGE": "C"}
    try:
        return subprocess.run(
            args,
            input=input_text,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=env,
        )
    except FileNotFoundError as error:
        return subprocess.CompletedProcess(args, 127, "", str(error))
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(
            args, TIMEOUT_EXIT, "", f"timed out after {timeout} seconds"
        )


def run_with_timeout(
    run: Runner, args: list, input_text: Optional[str], timeout: int
) -> subprocess.CompletedProcess:
    """Invoke run with a custom timeout when supported, falling back to the 2-arg Runner call."""
    if run is run_command:
        return run_command(args, input_text, timeout=timeout)
    try:
        params = inspect.signature(run).parameters
    except (TypeError, ValueError):
        params = {}
    if "timeout" in params or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
        return run(args, input_text, timeout=timeout)
    return run(args, input_text)


@dataclass(frozen=True)
class Config:
    volume: str = DEFAULT_VOLUME
    low_gb: float = DEFAULT_LOW_GB
    critical_gb: float = DEFAULT_CRITICAL_GB
    state_dir: Path = DEFAULT_STATE_DIR
    # Optional Layer-3-agnostic interactive host delivery via `board host launch`/`send`.
    interactive_notify: bool = False
    interactive_board: Optional[str] = None
    interactive_project: Optional[str] = None
    # Native work-board/Telegram alert CLI (`board ask`); resolved automatically by CLI unless --no-board.
    board: Optional[str] = None
    board_slug: str = DEFAULT_BOARD_SLUG
    board_agent: Optional[str] = None
    board_host: Optional[str] = None
    osascript: Optional[str] = DEFAULT_OSASCRIPT
    # Claude Code's temp folder to sweep while space is low; None turns the sweep off. The
    # other two are read when the config is made, so tests can point them elsewhere.
    claude_tmp: Optional[Path] = None
    claude_projects: Path = field(default_factory=lambda: DEFAULT_CLAUDE_PROJECTS)
    claude_sessions: Path = field(default_factory=lambda: DEFAULT_CLAUDE_SESSIONS)
    # Optional T3 worktree folder (`~/.t3/worktrees`) and board daemon worktree folder
    # (`$BOARD_HOME/worktrees`), plus extra worktree and fail-closed lsof_guard retention roots
    # from cockpit-paths.toml; None turns each root off.
    worktrees: Optional[Path] = None
    board_worktrees: Optional[Path] = None
    extra_worktree_roots: tuple = ()
    retention_roots: tuple = ()
    secret_excludes: tuple = ()
    sweep_minutes: float = DEFAULT_SWEEP_MINUTES
    # Daily proactive cleanup paths; None leaves each step disabled unless enabled by `daily`.
    board_db: Optional[Path] = None
    t3_db: Optional[Path] = None
    prune_worktrees: bool = True
    sweep_targets_enabled: bool = True
    sweep_build_cache_enabled: bool = True
    kache_gc_enabled: bool = True
    kache_search_path: Optional[str] = None
    bun_cache: Optional[Path] = None
    bun_cache_max_gb: float = DEFAULT_BUN_CACHE_MAX_GB
    playwright_cache: Optional[Path] = None
    fnm_multishells: Optional[Path] = None
    fnm_idle_hours: float = DEFAULT_FNM_IDLE_HOURS
    sai_storage_dir: Optional[Path] = None
    sai_backup_keep: int = DEFAULT_SAI_BACKUP_KEEP
    sai_backup_idle_hours: float = DEFAULT_SAI_BACKUP_IDLE_HOURS
    orca_updater_cache: Optional[Path] = None
    orca_app: Path = DEFAULT_ORCA_APP
    orca_updater_idle_hours: float = DEFAULT_ORCA_UPDATER_IDLE_HOURS
    orca_updater_abandoned_days: float = DEFAULT_ORCA_UPDATER_ABANDONED_DAYS
    uv_cache: Optional[Path] = None
    brew_prune_days: int = DEFAULT_BREW_PRUNE_DAYS
    worktree_idle_hours: float = DEFAULT_WORKTREE_IDLE_HOURS
    daily_target_idle_hours: float = DEFAULT_DAILY_TARGET_IDLE_HOURS
    prune_branches: bool = False
    config_repo: Optional[Path] = None
    repos_file: Optional[Path] = None
    board_config: Optional[Path] = None
    branch_repos: tuple = ()
    branch_min_age_hours: float = DEFAULT_BRANCH_MIN_AGE_HOURS
    search_path: str = DAILY_SEARCH_PATH
    memory: Optional[MemoryConfig] = None


class ConfigError(ValueError):
    """Raised when a threshold configuration file is missing or invalid."""


@dataclass(frozen=True)
class MemoryConfig:
    swap_used_gb: float
    swap_hysteresis_gb: float
    pressure_critical_level: int
    remind_after_hours: float
    top_processes: int

    @property
    def remind_after(self) -> timedelta:
        return timedelta(hours=self.remind_after_hours)


@dataclass(frozen=True)
class MemoryState:
    level: str = "ok"
    last_alert_at: Optional[str] = None
    ask_id: Optional[int] = None
    board_pending: bool = False


@dataclass(frozen=True)
class MemoryReading:
    swap_used_gb: float
    pressure_level: int
    swap_total_gb: Optional[float] = None
    swap_free_gb: Optional[float] = None


@dataclass(frozen=True)
class ProcessMemory:
    pid: int
    name: str
    footprint_bytes: int
    cwd: Optional[str] = None


@dataclass(frozen=True)
class State:
    level: str = "ok"
    host_session_id: Optional[str] = None
    host_kind: Optional[str] = None
    last_alert_at: Optional[str] = None
    pending: bool = False
    ask_id: Optional[int] = None
    board_pending: bool = False


def free_gb(volume: str) -> float:
    stats = os.statvfs(volume)
    return stats.f_bavail * stats.f_frsize / 1e9


def classify(free: float, previous: str, low_gb: float, critical_gb: float) -> str:
    """Return the level for a reading, easing a level only past its threshold plus the margin."""
    if free < critical_gb:
        level = "critical"
    elif free < low_gb:
        level = "low"
    else:
        level = "ok"
    if previous == "critical" and level != "critical" and free < critical_gb + HYSTERESIS_GB:
        level = "critical"
    if previous in ("low", "critical") and level == "ok" and free < low_gb + HYSTERESIS_GB:
        level = "low"
    return level


def plan(state: State, level: str, now: datetime) -> Optional[str]:
    """Return the event a check should act on: escalated, reminder, retry, recovered or None."""
    if level == "ok":
        return "recovered" if state.level != "ok" else None
    if LEVELS.index(level) > LEVELS.index(state.level):
        return "escalated"
    if state.last_alert_at is None or now - parse_time(state.last_alert_at) >= REMIND_AFTER:
        return "reminder"
    if state.pending or state.board_pending:
        return "retry"
    return None


def parse_time(value: str) -> datetime:
    return datetime.fromisoformat(value)


def _validate_optional_ask_id(value: object) -> Optional[int]:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise ValueError(f"invalid ask_id {value!r}")
    return value


def _validate_optional_str(value: object, name: str) -> Optional[str]:
    if value is None:
        return None
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"invalid {name} {value!r}")
    return value


def load_state(path: Path) -> State:
    try:
        data = json.loads(path.read_text())
    except FileNotFoundError:
        return State()
    except (OSError, ValueError) as error:
        print(f"Ignoring unreadable state {path}: {error}", file=sys.stderr)
        return State()
    try:
        raw_session = data.get("host_session_id")
        if raw_session is None and "thread_id" in data:
            raw_session = data.get("thread_id")
        state = State(
            level=data.get("level", "ok"),
            host_session_id=_validate_optional_str(raw_session, "host_session_id"),
            host_kind=_validate_optional_str(data.get("host_kind"), "host_kind"),
            last_alert_at=data.get("last_alert_at"),
            pending=bool(data.get("pending", False)),
            ask_id=_validate_optional_ask_id(data.get("ask_id")),
            board_pending=bool(data.get("board_pending", False)),
        )
        if state.level not in LEVELS:
            raise ValueError(f"unknown level {state.level!r}")
        if state.last_alert_at is not None:
            parse_time(state.last_alert_at)
    except (AttributeError, TypeError, ValueError) as error:
        print(f"Ignoring invalid state {path}: {error}", file=sys.stderr)
        return State()
    return state


def save_state(path: Path, state: State) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps(asdict(state), indent=2) + "\n")
    temporary.replace(path)


def append_event(state_dir: Path, event: dict) -> None:
    state_dir.mkdir(parents=True, exist_ok=True)
    with open(state_dir / "events.jsonl", "a") as log:
        log.write(json.dumps(event, ensure_ascii=False) + "\n")


def _read_toml_file(path: Path) -> dict:
    try:
        with open(path, "rb") as handle:
            data = tomllib.load(handle)
    except FileNotFoundError as error:
        raise ConfigError(f"config file not found: {path}") from error
    except (OSError, tomllib.TOMLDecodeError) as error:
        raise ConfigError(f"unreadable config {path}: {error}") from error
    if not isinstance(data, dict):
        raise ConfigError(f"config {path} must be a TOML table")
    return data


def _require_config_number(table: dict, key: str, source: str, *, integer: bool = False) -> float:
    if key not in table:
        raise ConfigError(f"{source}: missing required key [memory].{key}")
    value = table[key]
    if isinstance(value, bool):
        raise ConfigError(f"{source}: [memory].{key} must not be boolean")
    if integer:
        if not isinstance(value, int):
            raise ConfigError(f"{source}: [memory].{key} must be an integer")
        return value
    if not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ConfigError(f"{source}: [memory].{key} must be a finite number")
    return float(value)


def load_memory_config(
    config_file: Optional[Path] = None,
    state_dir: Optional[Path] = None,
) -> MemoryConfig:
    """Load [memory] thresholds from config_file (or DEFAULT_CONFIG_FILE plus optional
    <state_dir>/config.toml overrides). Thresholds live in config, not code."""
    if config_file is not None:
        base_path = config_file
        override_path = None
    else:
        base_path = DEFAULT_CONFIG_FILE
        override_path = (state_dir / "config.toml") if state_dir is not None else None

    base_data = _read_toml_file(base_path)
    base_memory = base_data.get("memory")
    if not isinstance(base_memory, dict):
        raise ConfigError(f"{base_path}: missing [memory] table")
    merged = dict(base_memory)
    source = str(base_path)

    if override_path is not None and override_path.exists():
        try:
            same_file = override_path.resolve() == base_path.resolve()
        except OSError:
            same_file = False
        if not same_file:
            override_data = _read_toml_file(override_path)
            if "memory" in override_data:
                override_memory = override_data["memory"]
                if not isinstance(override_memory, dict):
                    raise ConfigError(f"{override_path}: [memory] must be a table")
                merged.update(override_memory)
                source = f"{base_path} + {override_path}"

    unknown = sorted(set(merged) - MEMORY_CONFIG_KEYS)
    if unknown:
        raise ConfigError(f"{source}: unknown [memory] keys: {', '.join(unknown)}")

    swap_used_gb = _require_config_number(merged, "swap_used_gb", source)
    swap_hysteresis_gb = _require_config_number(merged, "swap_hysteresis_gb", source)
    pressure_critical_level = int(_require_config_number(merged, "pressure_critical_level", source, integer=True))
    remind_after_hours = _require_config_number(merged, "remind_after_hours", source)
    top_processes = int(_require_config_number(merged, "top_processes", source, integer=True))

    if swap_used_gb <= 0:
        raise ConfigError(f"{source}: [memory].swap_used_gb must be > 0")
    if swap_hysteresis_gb < 0 or swap_hysteresis_gb >= swap_used_gb:
        raise ConfigError(f"{source}: [memory].swap_hysteresis_gb must be >= 0 and < swap_used_gb")
    if pressure_critical_level < 1:
        raise ConfigError(f"{source}: [memory].pressure_critical_level must be >= 1")
    if remind_after_hours <= 0:
        raise ConfigError(f"{source}: [memory].remind_after_hours must be > 0")
    if top_processes < 1:
        raise ConfigError(f"{source}: [memory].top_processes must be >= 1")

    return MemoryConfig(
        swap_used_gb=swap_used_gb,
        swap_hysteresis_gb=swap_hysteresis_gb,
        pressure_critical_level=pressure_critical_level,
        remind_after_hours=remind_after_hours,
        top_processes=top_processes,
    )


def parse_size_bytes(token: str) -> Optional[int]:
    """Parse a macOS memory/swap size token (e.g. '215.81M', '1549M+', '6192K') into bytes."""
    match = SIZE_TOKEN.match(token)
    if not match:
        return None
    value = float(match.group(1))
    unit = (match.group(2) or "B").upper()
    return int(round(value * SIZE_UNITS[unit]))


def parse_sysctl_memory(stdout: str) -> MemoryReading:
    """Parse `sysctl vm.swapusage kern.memorystatus_vm_pressure_level` output."""
    swap_line = None
    pressure_line = None
    for line in stdout.splitlines():
        if line.startswith("vm.swapusage:"):
            swap_line = line.split(":", 1)[1]
        elif line.startswith("kern.memorystatus_vm_pressure_level:"):
            pressure_line = line.split(":", 1)[1].strip()
    if swap_line is None:
        raise ValueError("missing vm.swapusage in sysctl output")
    if pressure_line is None:
        raise ValueError("missing kern.memorystatus_vm_pressure_level in sysctl output")
    fields = {}
    for match in SWAP_FIELD.finditer(swap_line):
        parsed = parse_size_bytes(match.group(2))
        if parsed is not None:
            fields[match.group(1).lower()] = parsed / (1024 ** 3)
    if "used" not in fields:
        raise ValueError(f"missing used swap in vm.swapusage: {swap_line.strip()!r}")
    try:
        pressure_level = int(pressure_line)
    except ValueError as error:
        raise ValueError(f"invalid memory pressure level: {pressure_line!r}") from error
    if pressure_level < 0:
        raise ValueError(f"negative memory pressure level: {pressure_level}")
    return MemoryReading(
        swap_used_gb=fields["used"],
        pressure_level=pressure_level,
        swap_total_gb=fields.get("total"),
        swap_free_gb=fields.get("free"),
    )


def read_memory_reading(run: Runner) -> MemoryReading:
    """Read macOS swap usage and VM pressure level via sysctl."""
    result = run_with_timeout(
        run,
        ["sysctl", "vm.swapusage", "kern.memorystatus_vm_pressure_level"],
        None,
        timeout=10,
    )
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip()
        raise RuntimeError(f"sysctl exit {result.returncode}: {detail}")
    return parse_sysctl_memory(result.stdout)


def parse_top_footprint(stdout: str, limit: int) -> list:
    """Parse `top -l 1 -o mem -stats pid,mem,command` output into top ProcessMemory entries."""
    in_table = False
    by_pid = {}
    for line in stdout.splitlines():
        if not in_table:
            if TOP_HEADER.match(line):
                in_table = True
            continue
        if not line.strip():
            continue
        match = TOP_ROW.match(line)
        if not match:
            continue
        pid = int(match.group(1))
        if pid <= 0:
            continue
        footprint = parse_size_bytes(match.group(2))
        if footprint is None:
            continue
        name = match.group(3).strip() or str(pid)
        existing = by_pid.get(pid)
        if existing is None or footprint > existing.footprint_bytes:
            by_pid[pid] = ProcessMemory(pid=pid, name=name, footprint_bytes=footprint)
    ranked = sorted(by_pid.values(), key=lambda proc: (-proc.footprint_bytes, proc.pid))
    return ranked[:limit]


def parse_ps_comm(stdout: str) -> dict:
    """Parse `ps -ww -p <pids> -o pid=,comm=` into {pid: basename}."""
    names = {}
    for line in stdout.splitlines():
        match = PS_ROW.match(line)
        if not match:
            continue
        pid = int(match.group(1))
        comm = match.group(2).strip()
        names[pid] = os.path.basename(comm) or comm
    return names


def parse_lsof_cwds(stdout: str) -> dict:
    """Parse `lsof -nP -a -p <pids> -d cwd -Fpn` into {pid: cwd}."""
    cwds = {}
    current_pid = None
    is_cwd = True
    for line in stdout.splitlines():
        if line.startswith("p"):
            try:
                current_pid = int(line[1:])
            except ValueError:
                current_pid = None
            is_cwd = True
        elif line.startswith("f"):
            is_cwd = line[1:] == "cwd"
        elif line.startswith("n") and current_pid is not None and is_cwd:
            path = line[1:]
            if path.startswith("/"):
                cwds[current_pid] = path
    return cwds


def top_memory_processes(run: Runner, count: int) -> tuple:
    """Return (top ProcessMemory list by physical footprint with cwds, warnings)."""
    warnings = []
    # Ask top for a few extra rows in case PID 0 (kernel_task) is skipped.
    sample_limit = count + 5
    top = run_with_timeout(
        run,
        ["top", "-l", "1", "-o", "mem", "-n", str(sample_limit), "-stats", "pid,mem,command"],
        None,
        timeout=MEMORY_PROCESS_SNAPSHOT_SECONDS,
    )
    if top.returncode != 0:
        detail = (top.stderr or top.stdout).strip()
        warnings.append(f"top exit {top.returncode}: {detail}")
        return [], warnings
    top_procs = parse_top_footprint(top.stdout, count)
    if not top_procs:
        warnings.append("top returned no user processes")
        return [], warnings

    pid_arg = ",".join(str(proc.pid) for proc in top_procs)
    ps = run_with_timeout(run, ["ps", "-ww", "-p", pid_arg, "-o", "pid=,comm="], None, timeout=10)
    ps_names = parse_ps_comm(ps.stdout) if ps.stdout else {}
    if ps.returncode != 0 and not ps_names:
        detail = (ps.stderr or ps.stdout).strip()
        warnings.append(f"ps exit {ps.returncode}: {detail}")

    # lsof exits 1 whenever any PID is owned by another user or exited; stdout still counts.
    lsof = run_with_timeout(
        run, ["lsof", "-nP", "-a", "-p", pid_arg, "-d", "cwd", "-Fpn"], None, timeout=10
    )
    cwds = parse_lsof_cwds(lsof.stdout) if lsof.stdout else {}
    if lsof.returncode != 0 and not lsof.stdout:
        detail = (lsof.stderr or lsof.stdout).strip()
        warnings.append(f"lsof exit {lsof.returncode}: {detail}")

    enriched = [
        ProcessMemory(
            pid=proc.pid,
            name=ps_names.get(proc.pid, proc.name),
            footprint_bytes=proc.footprint_bytes,
            cwd=cwds.get(proc.pid),
        )
        for proc in top_procs
    ]
    return enriched, warnings


def pressure_name(level: int) -> str:
    return MEMORY_PRESSURE_NAMES.get(level, f"level-{level}")


def classify_memory(reading: MemoryReading, previous: str, mem_config: MemoryConfig) -> str:
    """Return memory/swap alert level ('ok', 'high', 'critical') with hysteresis."""
    if reading.pressure_level >= mem_config.pressure_critical_level:
        level = "critical"
    elif reading.swap_used_gb > mem_config.swap_used_gb:
        level = "high"
    else:
        level = "ok"

    # Keep critical while pressure stays elevated above normal (e.g. WARN=2), so brief
    # critical->warn->critical oscillations do not flap.
    if previous == "critical" and level != "critical" and reading.pressure_level > MEMORY_PRESSURE_NORMAL:
        level = "critical"

    if previous in ("high", "critical") and level == "ok":
        ease_threshold = mem_config.swap_used_gb - mem_config.swap_hysteresis_gb
        if reading.swap_used_gb > ease_threshold:
            level = "high"
    return level


def memory_reasons(reading: MemoryReading, mem_config: MemoryConfig) -> list:
    reasons = []
    if reading.pressure_level >= mem_config.pressure_critical_level:
        reasons.append("pressure_critical")
    if reading.swap_used_gb > mem_config.swap_used_gb:
        reasons.append("swap_used")
    return reasons


def plan_memory(
    state: MemoryState, level: str, now: datetime, mem_config: MemoryConfig
) -> Optional[str]:
    """Return the memory event to act on: escalated, reminder, retry, recovered or None."""
    if level == "ok":
        return "recovered" if state.level != "ok" else None
    if MEMORY_LEVELS.index(level) > MEMORY_LEVELS.index(state.level):
        return "escalated"
    if state.last_alert_at is None or now - parse_time(state.last_alert_at) >= mem_config.remind_after:
        return "reminder"
    if state.board_pending:
        return "retry"
    return None


def load_memory_state(path: Path) -> MemoryState:
    try:
        data = json.loads(path.read_text())
    except FileNotFoundError:
        return MemoryState()
    except (OSError, ValueError) as error:
        print(f"Ignoring unreadable memory state {path}: {error}", file=sys.stderr)
        return MemoryState()
    try:
        state = MemoryState(
            level=data.get("level", "ok"),
            last_alert_at=data.get("last_alert_at"),
            ask_id=_validate_optional_ask_id(data.get("ask_id")),
            board_pending=bool(data.get("board_pending", False)),
        )
        if state.level not in MEMORY_LEVELS:
            raise ValueError(f"unknown level {state.level!r}")
        if state.last_alert_at is not None:
            parse_time(state.last_alert_at)
    except (AttributeError, TypeError, ValueError) as error:
        print(f"Ignoring invalid memory state {path}: {error}", file=sys.stderr)
        return MemoryState()
    return state


def save_memory_state(path: Path, state: MemoryState) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload: dict = {"level": state.level, "last_alert_at": state.last_alert_at}
    if state.ask_id is not None:
        payload["ask_id"] = state.ask_id
    if state.board_pending:
        payload["board_pending"] = True
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps(payload, indent=2) + "\n")
    temporary.replace(path)


def format_memory_size(size_bytes: int) -> str:
    if size_bytes >= 1024 ** 3:
        return f"{size_bytes / (1024 ** 3):.1f} GB"
    if size_bytes >= 1024 ** 2:
        return f"{size_bytes / (1024 ** 2):.0f} MB"
    if size_bytes >= 1024:
        return f"{size_bytes / 1024:.0f} KB"
    return f"{size_bytes} B"


def format_cwd(cwd: Optional[str], home: Optional[Path] = None) -> str:
    if not cwd:
        return "unknown"
    home_str = str(HOME if home is None else home)
    if cwd == home_str:
        return "~"
    if cwd.startswith(home_str + "/"):
        return "~" + cwd[len(home_str):]
    return cwd


def process_memory_dict(proc: ProcessMemory) -> dict:
    return {
        "pid": proc.pid,
        "name": proc.name,
        "footprint_bytes": proc.footprint_bytes,
        "footprint": format_memory_size(proc.footprint_bytes),
        "cwd": proc.cwd,
    }


def memory_alert_message(
    level: str, reading: MemoryReading, mem_config: MemoryConfig, processes: list
) -> tuple:
    """Return (title, body) for a memory/swap alert notification."""
    if level == "critical":
        title = f"Critical memory pressure: {reading.swap_used_gb:.1f} GB swap"
    else:
        title = f"High swap usage: {reading.swap_used_gb:.1f} GB used"

    if reading.swap_total_gb is not None:
        swap_part = f"Swap {reading.swap_used_gb:.1f}/{reading.swap_total_gb:.1f} GB"
    else:
        swap_part = f"Swap {reading.swap_used_gb:.1f} GB used"
    if reading.swap_used_gb > mem_config.swap_used_gb:
        swap_part += f" (threshold {mem_config.swap_used_gb:g} GB)"

    pressure_part = f"pressure {pressure_name(reading.pressure_level)} ({reading.pressure_level})"
    if processes:
        top_text = "; ".join(
            f"{proc.name} ({format_memory_size(proc.footprint_bytes)}, {format_cwd(proc.cwd)})"
            for proc in processes
        )
        body = f"{swap_part}, {pressure_part}. Top: {top_text}."
    else:
        body = f"{swap_part}, {pressure_part}. Top processes unavailable."
    return title, body


def check_memory(
    reading: MemoryReading,
    state: MemoryState,
    now: datetime,
    config: Config,
    run: Runner,
    dry_run: bool = False,
) -> tuple:
    """Evaluate one memory/swap reading. Notifies via macOS notification and optional
    board/Telegram alert (never spawning a T3 thread during a swap/memory emergency).
    Returns (new state, event record or None)."""
    assert config.memory is not None
    mem_config = config.memory
    level = classify_memory(reading, state.level, mem_config)
    event = plan_memory(state, level, now, mem_config)
    if event is None:
        return replace(state, level=level), None

    if event == "recovered":
        title = "Memory pressure recovered"
        body = (
            f"Swap {reading.swap_used_gb:.1f} GB used, "
            f"pressure {pressure_name(reading.pressure_level)} ({reading.pressure_level}); "
            "the memory alert has cleared."
        )
        record = {
            "at": now.isoformat(timespec="seconds"),
            "event": "memory_recovered",
            "level": level,
            "swap_used_gb": round(reading.swap_used_gb, 2),
            "swap_total_gb": round(reading.swap_total_gb, 2) if reading.swap_total_gb is not None else None,
            "pressure_level": reading.pressure_level,
            "pressure_name": pressure_name(reading.pressure_level),
            "title": title,
            "body": body,
        }
        if not dry_run:
            record["notify_error"] = notify(run, config, title, body)
            next_ask_id = state.ask_id
            if config.board and state.ask_id is not None:
                board_err = withdraw_board_ask(run, config, state.ask_id)
                record["board_error"] = board_err
                if board_err is None:
                    next_ask_id = None
            if record["notify_error"]:
                return replace(state, ask_id=next_ask_id), record
        return MemoryState(), record

    if event == "retry" and not config.board:
        return replace(state, level=level, board_pending=False), None

    top_procs, proc_warnings = top_memory_processes(run, mem_config.top_processes)
    title, body = memory_alert_message(level, reading, mem_config, top_procs)
    record = {
        "at": now.isoformat(timespec="seconds"),
        "event": f"memory_{event}",
        "level": level,
        "swap_used_gb": round(reading.swap_used_gb, 2),
        "swap_total_gb": round(reading.swap_total_gb, 2) if reading.swap_total_gb is not None else None,
        "pressure_level": reading.pressure_level,
        "pressure_name": pressure_name(reading.pressure_level),
        "reasons": memory_reasons(reading, mem_config),
        "top_processes": [process_memory_dict(proc) for proc in top_procs],
        "process_warnings": proc_warnings,
        "title": title,
        "body": body,
    }
    if dry_run:
        return MemoryState(level=level, last_alert_at=now.isoformat(timespec="seconds")), record

    if event == "retry":
        board_delivery = deliver_board(run, config, state.ask_id, board_memory_message(title, body, config))
        record["ask_id"] = board_delivery.ask_id
        record["board_error"] = board_delivery.error
        new_state = replace(
            state,
            level=level,
            ask_id=state.ask_id if board_delivery.retry else board_delivery.ask_id,
            board_pending=board_delivery.retry,
        )
        return new_state, record

    record["notify_error"] = notify(run, config, title, body)
    board_delivery = BoardDelivery(ask_id=state.ask_id)
    already_sent_to_board = (
        state.ask_id is not None
        and not state.board_pending
        and state.level == "ok"
        and event == "escalated"
    )
    if config.board and not already_sent_to_board:
        board_delivery = deliver_board(run, config, state.ask_id, board_memory_message(title, body, config))
        record["ask_id"] = board_delivery.ask_id
        record["board_error"] = board_delivery.error
    elif config.board:
        record["ask_id"] = state.ask_id
        record["board_error"] = None

    if record["notify_error"]:
        preserved_ask = state.ask_id if board_delivery.retry else board_delivery.ask_id
        return replace(state, ask_id=preserved_ask, board_pending=board_delivery.retry), record

    new_state = MemoryState(
        level=level,
        last_alert_at=now.isoformat(timespec="seconds"),
        ask_id=state.ask_id if board_delivery.retry else board_delivery.ask_id,
        board_pending=board_delivery.retry,
    )
    return new_state, record


@dataclass(frozen=True)
class Swept:
    path: str
    bytes: int
    error: Optional[str] = None
    kind: str = "session"


@dataclass(frozen=True)
class Processes:
    """What is running: session ids from Claude Code's registry, every command line
    (joined) and every working directory."""

    session_ids: frozenset
    commands: str
    cwds: tuple

    def works_inside(self, folder: Path) -> bool:
        real = str(folder.resolve())
        return any(cwd == real or cwd.startswith(real + "/") for cwd in self.cwds)

    def use(self, session: Path) -> bool:
        return session.name in self.session_ids or session.name in self.commands or self.works_inside(session)

    def inside(self, folder: Path) -> bool:
        """Whether a running command names folder or anything in it, or works inside it."""
        return str(folder.resolve()) in self.commands or self.works_inside(folder)


def registered_sessions(registry: Path) -> Optional[frozenset]:
    """Session ids of running Claude Code processes, from the `<pid>.json` files Claude
    Code keeps in registry. A pid that exists counts even if it was reused, since that
    only keeps a folder; a running process whose entry cannot be read gives None."""
    ids = set()
    for entry in sorted(registry.glob("*.json")):
        try:
            pid = int(entry.stem)
        except ValueError:
            continue
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            continue
        except PermissionError:
            pass
        try:
            session_id = json.loads(entry.read_text()).get("sessionId")
        except (OSError, ValueError, AttributeError):
            return None
        if isinstance(session_id, str):
            ids.add(session_id)
    return frozenset(ids)


def running_processes(run: Runner, registry: Optional[Path]) -> Optional[Processes]:
    """A snapshot of what is running, or None when any part of it cannot be read. With
    no registry, the snapshot has no session ids and does not read one."""
    session_ids = frozenset() if registry is None else registered_sessions(registry)
    ps = run(["ps", "-axww", "-o", "command="], None)
    # lsof exits 1 when it could not inspect some processes; what it printed still counts.
    lsof = run(["lsof", "-nP", "-d", "cwd", "-Fn"], None)
    if session_ids is None or ps.returncode != 0 or not ps.stdout or not lsof.stdout:
        return None
    cwds = tuple(line[1:] for line in lsof.stdout.splitlines() if line.startswith("n/"))
    return Processes(session_ids, ps.stdout, cwds)


def idle_size(path: Path, cutoff: float) -> Optional[int]:
    """The disk space path and everything under it take, each file counted once however
    many links it has, or None when any of it changed after cutoff or could not be read.
    Links are not followed, and a missing path takes 0."""
    seen = set()
    total = 0

    def idle(entry) -> bool:
        nonlocal total
        stats = os.lstat(entry)
        if max(stats.st_mtime, stats.st_ctime) > cutoff:
            return False
        if (stats.st_dev, stats.st_ino) not in seen:
            seen.add((stats.st_dev, stats.st_ino))
            total += stats.st_blocks * 512
        return True

    try:
        if not idle(path):
            return None
    except FileNotFoundError:
        return 0
    except OSError:
        return None
    if not path.is_dir() or path.is_symlink():
        return total
    unreadable = []
    try:
        for folder, dirs, files in os.walk(path, onerror=unreadable.append):
            for name in dirs + files:
                if not idle(os.path.join(folder, name)):
                    return None
    except OSError:
        # Something vanished or became unreadable mid-walk: not idle.
        return None
    return None if unreadable else total


class SweepStopped(Exception):
    """The sweep reached its time limit. in_place says a folder that could not be moved
    to the trash was left half removed."""

    def __init__(self, in_place: bool = False):
        super().__init__("stopped at the sweep time limit")
        self.in_place = in_place


@dataclass
class Limit:
    """The sweep's deadline on clock; reached records that it stopped a sweep."""

    deadline: float = float("inf")
    clock: Callable[[], float] = time.monotonic
    reached: bool = False

    def passed(self) -> bool:
        if self.clock() >= self.deadline:
            self.reached = True
        return self.reached

    def check(self) -> None:
        if self.passed():
            raise SweepStopped()


def remove_tree(path: Path, limit: Limit) -> None:
    """Remove a file or a folder of this user's own scratch, first giving back the
    owner's access to any folder in it that lacks it (Go module caches are read-only, for
    one). The limit is checked before each entry, so a large folder stops part way."""
    if path.is_symlink() or not path.is_dir():
        limit.check()
        path.unlink()
        return
    full = stat.S_IRWXU
    for folder, dirs, _files in os.walk(path):
        limit.check()
        if os.lstat(folder).st_mode & full != full:
            os.chmod(folder, os.lstat(folder).st_mode | full)
        for name in dirs:
            child = os.path.join(folder, name)
            mode = os.lstat(child).st_mode
            if stat.S_ISDIR(mode) and mode & full != full:
                os.chmod(child, mode | full)
    for folder, dirs, files in os.walk(path, topdown=False):
        for name in files + dirs:
            limit.check()
            child = os.path.join(folder, name)
            if name in dirs and not os.path.islink(child):
                os.rmdir(child)
            else:
                os.unlink(child)
    os.rmdir(path)


def to_trash(paths: list, trash: Path) -> tuple:
    """Move each path into a new folder in trash with one rename, so it leaves its place
    at once. Returns that folder (None when it could not be made, as on a full disk) and
    the paths that could not be moved (on another volume, say), to remove in place."""
    try:
        trash.mkdir(parents=True, exist_ok=True)
        bin_ = Path(tempfile.mkdtemp(dir=trash))
    except OSError:
        return None, list(paths)
    left = []
    for index, path in enumerate(paths):
        try:
            os.rename(path, bin_ / str(index))
        except OSError:
            left.append(path)
    return bin_, left


def discard(paths: list, trash: Path, limit: Limit) -> None:
    """Move paths to the trash, then remove them under the limit. Stopping while the
    trash is emptied leaves the rest there for the next sweep."""
    bin_, left = to_trash(paths, trash)
    for path in left:
        try:
            remove_tree(path, limit)
        except SweepStopped:
            raise SweepStopped(in_place=True) from None
    if bin_ is not None:
        remove_tree(bin_, limit)


def empty_trash(trash: Path, limit: Limit) -> None:
    """Finish removing what an earlier sweep moved to the trash and did not finish. An
    entry that fails does not keep the others; the first failure is raised at the end."""
    if not trash.is_dir():
        return
    failure = None
    for entry in sorted(trash.iterdir()):
        try:
            remove_tree(entry, limit)
        except OSError as error:
            failure = failure or error
    if failure:
        raise failure


def session_candidates(tmp_root: Path, projects: Path, cutoff: float) -> list:
    """Idle session folders under tmp_root with their sizes. The transcripts are checked
    first, since they are one file and one small folder while the scratch may be a large
    build tree. A project that cannot be listed is skipped."""
    candidates = []
    for project in sorted(tmp_root.iterdir()):
        if project.is_symlink() or not project.is_dir():
            continue
        transcripts = projects / project.name
        for session in subfolders(project):
            if not SESSION_ID.match(session.name):
                continue
            if (
                idle_size(transcripts / f"{session.name}.jsonl", cutoff) is None
                or idle_size(transcripts / session.name, cutoff) is None
            ):
                continue
            size = idle_size(session, cutoff)
            if size is not None:
                candidates.append((session, size))
    return candidates


def sweep_sessions(
    config: Config, run: Runner, now: datetime, dry_run: bool = False, clock: Callable[[], float] = time.monotonic,
    limit: Optional[Limit] = None,
) -> list:
    """Remove the scratch folders of idle Claude Code sessions (see the module doc).
    The process snapshot is taken once there is something to remove and renewed every
    few seconds, so a session resumed during a long sweep is still seen. Stops at the
    limit, returning what it removed so far."""
    limit = limit or Limit()
    if config.claude_tmp is None or not config.claude_tmp.is_dir():
        return []
    cutoff = (now - SWEEP_IDLE).timestamp()
    candidates = session_candidates(config.claude_tmp, config.claude_projects, cutoff)
    swept = []
    processes, taken = None, 0.0
    for session, size in candidates:
        if limit.passed():
            break
        if processes is None or clock() - taken > PROCESS_SNAPSHOT_SECONDS:
            processes, taken = running_processes(run, config.claude_sessions), clock()
            if processes is None:
                break
        transcripts = config.claude_projects / session.parent.name
        # The transcripts once more, just before removal: a session resumed since the
        # first look writes there first.
        if processes.use(session) or idle_size(transcripts / f"{session.name}.jsonl", cutoff) is None:
            continue
        error = None
        if not dry_run:
            try:
                discard([session], trash_dir(config), limit)
            except SweepStopped as stop:
                swept.append(Swept(str(session), size, str(stop) if stop.in_place else None))
                break
            except OSError as failure:
                error = str(failure)
        swept.append(Swept(str(session), size, error))
    return swept


def trash_dir(config: Config) -> Path:
    """Where swept folders wait to be removed: in the state folder, on the same volume as
    what is swept, so moving them there is one rename."""
    return config.state_dir / "trash"


def subfolders(folder: Path) -> list:
    """The real (not linked) folders directly in folder; none when it cannot be read."""
    try:
        return [entry for entry in sorted(folder.iterdir()) if entry.is_dir() and not entry.is_symlink()]
    except OSError:
        return []


def worktree_gitdir(worktree: Path) -> Optional[Path]:
    """The resolved gitdir from a linked worktree's `.git` file, or None."""
    try:
        line = (worktree / ".git").read_text().strip()
    except (OSError, UnicodeDecodeError):
        return None
    if not line.startswith("gitdir: "):
        return None
    return (worktree / line[len("gitdir: "):]).resolve()


def main_checkout(worktree: Path) -> Optional[Path]:
    """The repository a linked worktree belongs to, read from its `.git` file
    (`gitdir: <repo>/.git/worktrees/<name>`, the path absolute or relative to the
    worktree), or None."""
    gitdir = worktree_gitdir(worktree)
    if gitdir is None or gitdir.parent.name != "worktrees" or gitdir.parent.parent.name != ".git":
        return None
    return gitdir.parents[2]


def mandatory_secret_excludes(config: Optional[Config] = None) -> tuple:
    """Paths that must never be swept or pruned (always includes ~/.local/state/agent-board/secrets)."""
    raw: list[Path] = [DEFAULT_SECRETS_DIR]
    xdg_state = os.environ.get("XDG_STATE_HOME", "").strip()
    if xdg_state:
        raw.append(Path(xdg_state).expanduser() / "agent-board" / "secrets")
    if config is not None:
        raw.extend(Path(p) for p in config.secret_excludes)
    seen: set[str] = set()
    out: list[Path] = []
    for p in raw:
        try:
            key = str(p.resolve())
        except OSError:
            key = str(p)
        if key not in seen:
            seen.add(key)
            out.append(p)
    return tuple(out)


def is_excluded_path(path: Path, excludes: tuple) -> bool:
    """True when path equals, sits inside, or encloses any excluded secret directory."""
    try:
        resolved = str(path.resolve())
    except OSError:
        resolved = str(path)
    raw = str(path)
    for exc in excludes:
        try:
            exc_res = str(exc.resolve())
        except OSError:
            exc_res = str(exc)
        exc_raw = str(exc)
        for cand in (resolved, raw):
            for ex in (exc_res, exc_raw):
                c_norm = cand.rstrip("/") or "/"
                e_norm = ex.rstrip("/") or "/"
                if c_norm == e_norm or c_norm.startswith(e_norm + "/") or e_norm.startswith(c_norm + "/"):
                    return True
    return False


def load_disk_alert_cockpit_paths(
    explicit_path: Optional[Path] = None,
    *,
    local_path: Optional[Path] = None,
) -> Optional[dict]:
    """Load worktree_roots and fail-closed lsof_guard retention roots from cockpit-paths.toml.
    Returns None when the default registry file is absent (safe fallback)."""
    if _cockpit_paths is None:
        if explicit_path is not None:
            raise ConfigError(f"cockpit_paths parser unavailable for {explicit_path}")
        return None
    env_cfg = os.environ.get("COCKPIT_PATHS_CONFIG", "").strip()
    env_local = os.environ.get("COCKPIT_PATHS_LOCAL", "").strip()
    chosen_base = explicit_path if explicit_path is not None else (Path(env_cfg).expanduser() if env_cfg else DEFAULT_COCKPIT_PATHS)
    chosen_local = local_path if local_path is not None else (Path(env_local).expanduser() if env_local else DEFAULT_COCKPIT_PATHS_LOCAL)
    if explicit_path is None and not env_cfg and not chosen_base.exists() and not chosen_local.exists():
        return None
    try:
        registry = _cockpit_paths.load_cockpit_paths(
            config_path=chosen_base if chosen_base.exists() or explicit_path is not None or env_cfg else None,
            local_path=chosen_local if chosen_local.exists() else None,
            disable_local=not chosen_local.exists(),
            fallback=(explicit_path is None and not env_cfg),
        )
        wt_roots = _cockpit_paths.active_worktree_roots(registry)
        ret_roots = _cockpit_paths.active_retention_roots(registry)
        excludes = _cockpit_paths.secret_exclude_paths(registry)
    except Exception as error:
        raise ConfigError(f"invalid cockpit-paths registry: {error}") from error
    enabled = _cockpit_paths.enabled_cockpits(registry)
    t3_entry = next((c for c in enabled if c.get("id") == "t3"), None)
    t3_db: Optional[Path] = None
    if t3_entry is not None:
        raw_db = (t3_entry.get("profiler") or {}).get("sqlite_db") or (t3_entry.get("backup") or {}).get("sqlite_db")
        if raw_db:
            t3_db = _cockpit_paths.expand_cockpit_path(raw_db)
    return {
        "worktree_roots": tuple(wt_roots),
        "retention_roots": tuple(ret_roots),
        "secret_excludes": tuple(excludes),
        "t3_enabled": t3_entry is not None,
        "t3_db": t3_db,
    }


def worktree_roots(config: Config) -> list:
    """Configured existing worktree roots ($BOARD_HOME/worktrees, optional ~/.t3/worktrees,
    and enabled cockpit-paths.toml worktree_roots), deduplicated by resolved path and
    excluding agent-board secrets."""
    excludes = mandatory_secret_excludes(config)
    roots = []
    seen = set()
    candidates = [config.board_worktrees, config.worktrees, *config.extra_worktree_roots]
    for ret in config.retention_roots:
        if isinstance(ret, dict) and ret.get("kind") == "worktrees" and ret.get("lsof_guard") is True:
            ret_path = ret.get("path")
            if isinstance(ret_path, (str, Path)):
                candidates.append(Path(ret_path))
    for candidate in candidates:
        if candidate is None or not candidate.is_dir():
            continue
        if is_excluded_path(candidate, excludes):
            continue
        try:
            key = str(candidate.resolve())
        except OSError:
            key = str(candidate)
        if key not in seen:
            seen.add(key)
            roots.append(candidate)
    return roots


def worktrees_under(root: Path) -> list:
    """Direct worktree directories `<root>/<project>/<name>`, skipping `$BOARD_HOME/worktrees/.build-cache`."""
    found = []
    for project in subfolders(root):
        if project.name == BOARD_BUILD_CACHE_DIR:
            continue
        found.extend(subfolders(project))
    return found


def agent_worktrees(*roots: Path) -> list:
    """Board/T3 worktrees (`<root>/<project>/<name>`, skipping `.build-cache`), then the
    Claude Code worktrees (`<repo>/.claude/worktrees/<name>`) of the repositories they belong to."""
    worktrees = []
    seen = set()
    for root in roots:
        if not root.is_dir():
            continue
        for tree in worktrees_under(root):
            try:
                key = str(tree.resolve())
            except OSError:
                key = str(tree)
            if key not in seen:
                seen.add(key)
                worktrees.append(tree)
    repos = sorted({repo for repo in map(main_checkout, worktrees) if repo is not None})
    for repo in repos:
        for tree in subfolders(repo / ".claude" / "worktrees"):
            try:
                key = str(tree.resolve())
            except OSError:
                key = str(tree)
            if key not in seen:
                seen.add(key)
                worktrees.append(tree)
    return worktrees


def is_cargo_target(folder: Path) -> bool:
    if folder.name != "target" or folder.is_symlink():
        return False
    try:
        with open(folder / "CACHEDIR.TAG", "rb") as tag:
            return tag.read(len(CARGO_TAG)) == CARGO_TAG
    except OSError:
        return False


def cargo_targets(worktree: Path) -> list:
    """Cargo target folders in a worktree, such as `target` or `services/api/target`.
    Hidden folders and node_modules are not searched, nor is anything inside a target."""
    found = []
    for folder, dirs, _files in os.walk(worktree):
        path = Path(folder)
        if is_cargo_target(path):
            found.append(path)
            dirs.clear()
        elif len(path.relative_to(worktree).parts) >= TARGET_SEARCH_DEPTH:
            dirs.clear()
        else:
            dirs[:] = sorted(name for name in dirs if not name.startswith(".") and name != "node_modules")
    return found


def build_lock_files(target: Path) -> list:
    """Cargo's lock files in target's profile folders (target/debug,
    target/<triple>/release, target/llvm-cov-target/<triple>/debug, ...). A folder holding
    any of them is a profile folder and is not searched further."""
    found = []
    for folder, dirs, files in os.walk(target):
        names = sorted(CARGO_LOCKS.intersection(files))
        found += [Path(folder, name) for name in names]
        if names or len(Path(folder).relative_to(target).parts) >= LOCK_SEARCH_DEPTH:
            dirs.clear()
    return found


def take_build_locks(lock_files: list) -> Optional[list]:
    """Take every lock in lock_files without waiting and return their descriptors, or
    None, holding nothing, when a build holds any of them or one cannot be opened."""
    held = []
    try:
        for path in lock_files:
            descriptor = os.open(path, os.O_RDONLY)
            held.append(descriptor)
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        release(held)
        return None
    return held


def release(descriptors: list) -> None:
    for descriptor in descriptors:
        os.close(descriptor)


def removable(target: Path, lock_files: list) -> list:
    """What emptying target removes: everything in it but its CACHEDIR.TAG, the lock
    files and the folders that hold them. Those stay so that a build which starts
    meanwhile waits on the same locks, and finds the folder still tagged afterwards."""
    keep = {target / "CACHEDIR.TAG", *lock_files}
    holders = {folder for lock in lock_files for folder in lock.parents if target in folder.parents}
    entries, pending = [], [target]
    while pending:
        folder = pending.pop()
        for entry in sorted(folder.iterdir()):
            if entry in holders:
                pending.append(entry)
            elif entry not in keep:
                entries.append(entry)
    return sorted(entries)


def sweep_targets(
    config: Config, run: Runner, now: datetime, level: str = "low", dry_run: bool = False,
    clock: Callable[[], float] = time.monotonic, limit: Optional[Limit] = None,
) -> list:
    """Empty idle cargo target folders in agent worktrees (see the module doc). Each one's
    build locks are taken first and held to the end, so its idleness is read while no
    build can start in it. The process snapshot is taken only once an idle folder turns
    up, and renewed every few seconds. The entries move to the trash while the locks are
    held, so the folder is empty at once; they are removed after. Stops at the limit,
    returning what it emptied so far."""
    limit = limit or Limit()
    roots = worktree_roots(config)
    if not roots:
        return []
    idle_window = (
        timedelta(hours=config.daily_target_idle_hours)
        if level == "daily"
        else TARGET_IDLE.get(level, TARGET_IDLE["low"])
    )
    cutoff = (now - idle_window).timestamp()
    swept = []
    processes, taken = None, 0.0
    for worktree in agent_worktrees(*roots):
        for target in cargo_targets(worktree):
            if limit.passed():
                return swept
            lock_files = build_lock_files(target)
            held = take_build_locks(lock_files)
            if held is None:
                continue
            try:
                size = idle_size(target, cutoff)
                if not size:
                    continue
                try:
                    entries = removable(target, lock_files)
                except OSError:
                    continue
                if not entries:
                    continue
                if processes is None or clock() - taken > PROCESS_SNAPSHOT_SECONDS:
                    # Session ids play no part here, so Claude Code's registry is not read.
                    processes, taken = running_processes(run, None), clock()
                    if processes is None:
                        return swept
                if processes.inside(target):
                    continue
                error = None
                if not dry_run:
                    try:
                        discard(entries, trash_dir(config), limit)
                    except SweepStopped as stop:
                        swept.append(Swept(str(target), size, str(stop) if stop.in_place else None, "target"))
                        return swept
                    except OSError as failure:
                        error = str(failure)
                swept.append(Swept(str(target), size, error, "target"))
            finally:
                release(held)
    return swept


def _build_cache_staging_active(staging_dir: Path, now: datetime) -> bool:
    """True when `.build-cache/.staging` holds an entry modified within the active window."""
    if not staging_dir.is_dir() or staging_dir.is_symlink():
        return False
    cutoff = (now - BUILD_CACHE_STAGING_ACTIVE_WINDOW).timestamp()
    try:
        entries = list(staging_dir.iterdir())
    except OSError:
        return True
    for entry in entries:
        try:
            if entry.lstat().st_mtime >= cutoff:
                return True
        except OSError:
            return True
    return False


def _build_cache_slot_timestamp(slot: Path) -> float:
    """Best-effort Unix timestamp for a `.build-cache/<repo>/<slot>` entry (oldest-first sort)."""
    meta_path = slot / "meta.json"
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        if isinstance(meta, dict):
            parsed = parse_iso_utc(meta.get("updated_at"))
            if parsed is not None:
                return parsed.timestamp()
    except (OSError, ValueError, TypeError):
        pass
    try:
        return slot.lstat().st_mtime
    except OSError:
        return 0.0


def _is_valid_build_cache_slot(slot: Path) -> bool:
    if not slot.is_dir() or slot.is_symlink():
        return False
    target = slot / "target"
    if not target.is_dir() or target.is_symlink():
        return False
    return is_cargo_target(target) or (slot / "meta.json").is_file()


def sweep_build_cache(
    config: Config, run: Runner, now: datetime, level: str = "low", dry_run: bool = False,
    clock: Callable[[], float] = time.monotonic, limit: Optional[Limit] = None,
) -> list:
    """Prune agent-board CoW `.build-cache` slots during low or critical disk space.
    Under `low`, prunes non-`_baseline` per-task slots oldest-first and preserves `_baseline`.
    Under `critical`, prunes non-`_baseline` slots oldest-first and then `_baseline` as well.
    Always skips `.staging`, actively staged clones, Cargo-locked targets, and in-use paths."""
    if level not in ("low", "critical") or not config.sweep_build_cache_enabled:
        return []
    if config.board_worktrees is None:
        return []
    cache_root = config.board_worktrees / BOARD_BUILD_CACHE_DIR
    if not cache_root.is_dir() or cache_root.is_symlink():
        return []
    if is_excluded_path(cache_root, mandatory_secret_excludes(config)):
        return []
    limit = limit or Limit()
    if _build_cache_staging_active(cache_root / BOARD_BUILD_CACHE_STAGING_DIR, now):
        return []

    task_slots: list[tuple[float, str, Path]] = []
    baseline_slots: list[tuple[float, str, Path]] = []
    for repo_dir in subfolders(cache_root):
        if repo_dir.name == BOARD_BUILD_CACHE_STAGING_DIR:
            continue
        for slot in subfolders(repo_dir):
            if not _is_valid_build_cache_slot(slot):
                continue
            item = (_build_cache_slot_timestamp(slot), str(slot), slot)
            if slot.name == BOARD_BUILD_CACHE_BASELINE_SLOT:
                baseline_slots.append(item)
            else:
                task_slots.append(item)

    task_slots.sort()
    baseline_slots.sort()
    candidates = [slot for _, _, slot in task_slots]
    if level == "critical":
        candidates.extend(slot for _, _, slot in baseline_slots)
    if not candidates:
        return []

    swept = []
    processes, open_fds, taken = None, None, 0.0
    staging_dir = cache_root / BOARD_BUILD_CACHE_STAGING_DIR
    for slot in candidates:
        if limit.passed():
            return swept
        if _build_cache_staging_active(staging_dir, now):
            return swept
        target = slot / "target"
        lock_files = build_lock_files(target)
        held = take_build_locks(lock_files)
        if held is None:
            continue
        try:
            if processes is None or open_fds is None or clock() - taken > PROCESS_SNAPSHOT_SECONDS:
                processes = running_processes(run, None)
                open_fds = open_paths(run)
                taken = clock()
                if processes is None or open_fds is None:
                    return swept
            if processes.inside(slot) or path_has_open_handles(slot, open_fds):
                continue
            size = tree_size(slot)
            error = None
            if not dry_run:
                try:
                    discard([slot], trash_dir(config), limit)
                except SweepStopped as stop:
                    swept.append(Swept(str(slot), size, str(stop) if stop.in_place else None, "build_cache"))
                    return swept
                except OSError as failure:
                    error = str(failure)
            swept.append(Swept(str(slot), size, error, "build_cache"))
        finally:
            release(held)
    return swept


def run_kache_gc(
    config: Config, run: Runner, dry_run: bool = False, limit: Optional[Limit] = None,
) -> Optional[dict]:
    """Run `kache gc` when `kache` is installed and no `cargo`/`rustc` build is active so
    APFS blocks newly unpinned by target or `.build-cache` pruning are actually freed."""
    if not config.kache_gc_enabled:
        return None
    limit = limit or Limit()
    if limit.passed():
        return None
    search_path = KACHE_SEARCH_PATH if config.kache_search_path is None else config.kache_search_path
    kache = shutil.which("kache", path=search_path)
    if not kache:
        return None
    procs = running_processes(run, None)
    if procs is None:
        return {"tool": "kache", "skipped": "unreadable_processes", "ran": False, "error": None}
    if CARGO_OR_RUSTC_COMMAND.search(procs.commands):
        return {"tool": "kache", "skipped": "cargo_running", "ran": False, "error": None}
    if dry_run:
        return {"tool": "kache", "action": "would run kache gc", "ran": False, "error": None}
    timeout = KACHE_GC_TIMEOUT_SECONDS
    if limit.deadline != float("inf"):
        remaining = int(limit.deadline - limit.clock())
        if remaining <= 0:
            limit.reached = True
            return None
        timeout = min(KACHE_GC_TIMEOUT_SECONDS, remaining)
    res = run_with_timeout(run, [kache, "gc"], None, timeout)
    if res.returncode == TIMEOUT_EXIT:
        warn = (res.stderr or res.stdout).strip() or f"timed out after {timeout} seconds"
        return {"tool": "kache", "action": "kache gc", "ran": True, "error": None, "warning": warn}
    err = None if res.returncode == 0 else ((res.stderr or res.stdout).strip() or f"exit {res.returncode}")
    return {"tool": "kache", "action": "kache gc", "ran": True, "error": err}


def sweep(
    config: Config, run: Runner, now: datetime, level: str = "low", dry_run: bool = False,
    clock: Callable[[], float] = time.monotonic, trash_only: bool = False,
    limit: Optional[Limit] = None,
) -> tuple:
    """What earlier sweeps left in the trash, then (unless trash_only) idle session
    scratch, idle cargo target folders, and (on low/critical) `.build-cache` slots +
    `kache gc`, all within config.sweep_minutes. Returns what they removed, a failure
    record for each step that raised, and a `sweep_stopped` record or None; one step
    failing does not stop the next or lose what it removed."""
    limit = limit or Limit(clock() + config.sweep_minutes * 60, clock)
    swept, failures = [], []
    trash_emptied = False

    def empty() -> list:
        nonlocal trash_emptied
        trash = trash_dir(config)
        had_entries = False
        if trash.is_dir():
            try:
                had_entries = any(trash.iterdir())
            except OSError:
                had_entries = False
        empty_trash(trash, limit)
        if had_entries:
            trash_emptied = True
        return []

    def kache_step() -> list:
        if dry_run or level not in ("low", "critical"):
            return []
        unpinned = trash_emptied or any(
            item.kind in ("target", "build_cache") and item.error is None for item in swept
        )
        if not unpinned and level != "critical":
            return []
        res = run_kache_gc(config, run, dry_run=False, limit=limit)
        if res is not None:
            problem = res.get("error") or res.get("warning")
            if problem:
                failures.append(
                    {"at": now.isoformat(timespec="seconds"), "event": "sweep_failed", "sweep": "kache_gc", "error": problem}
                )
        return []

    steps = (
        ("trash", empty),
        ("sessions", lambda: sweep_sessions(config, run, now, dry_run, limit=limit)),
        ("targets", lambda: sweep_targets(config, run, now, level, dry_run, limit=limit)),
        ("build_cache", lambda: sweep_build_cache(config, run, now, level, dry_run, clock=clock, limit=limit)),
        ("kache_gc", kache_step),
    )
    for name, step in steps:
        if (dry_run and name == "trash") or (trash_only and name != "trash"):
            continue
        if name == "targets" and not config.sweep_targets_enabled:
            continue
        if name == "build_cache" and (not config.sweep_build_cache_enabled or level not in ("low", "critical")):
            continue
        try:
            swept += step()
        except SweepStopped:
            pass
        except OSError as error:
            failures.append(
                {"at": now.isoformat(timespec="seconds"), "event": "sweep_failed", "sweep": name, "error": str(error)}
            )
        if limit.reached:
            break
    stopped = None
    if limit.reached:
        stopped = {"at": now.isoformat(timespec="seconds"), "event": "sweep_stopped", "limit_minutes": config.sweep_minutes}
    return swept, failures, stopped


def pid_is_alive(pid: int) -> bool:
    """True when a process with pid exists on this host."""
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _parse_lock_owner(raw: bytes) -> Optional[dict]:
    text = raw.decode("utf-8", errors="replace").strip()
    if not text:
        return None
    try:
        data = json.loads(text)
    except ValueError:
        return None
    if isinstance(data, int) and not isinstance(data, bool) and data > 0:
        return {"pid": data}
    if isinstance(data, dict):
        pid = data.get("pid")
        if isinstance(pid, int) and not isinstance(pid, bool) and pid > 0:
            return data
    return None


def _read_lock_owner_fd(descriptor: int) -> Optional[dict]:
    try:
        os.lseek(descriptor, 0, os.SEEK_SET)
        return _parse_lock_owner(os.read(descriptor, 4096))
    except OSError:
        return None


def read_sweep_lock_owner(state_dir: Path) -> Optional[dict]:
    """Read the recorded owner metadata from sweep.lock, or None if missing/empty/invalid."""
    try:
        raw = (state_dir / "sweep.lock").read_bytes()[:4096]
    except OSError:
        return None
    return _parse_lock_owner(raw)


def _write_lock_owner_fd(descriptor: int) -> None:
    payload = (
        json.dumps(
            {
                "pid": os.getpid(),
                "started_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "started_epoch": round(time.time(), 3),
            }
        )
        + "\n"
    ).encode("utf-8")
    try:
        os.ftruncate(descriptor, 0)
        os.lseek(descriptor, 0, os.SEEK_SET)
        os.write(descriptor, payload)
    except OSError:
        pass


def _try_recover_stale_lock(state_dir: Path, lock_path: Path, orig_ino: int) -> Optional[int]:
    """Safely replace a sweep.lock whose recorded PID is dead while flock is still blocked.
    Takes an exclusive lock on sweep.lock.recover (which normal acquirers hold shared across
    open+flock+write) and re-verifies inode + dead PID before unlinking.
    Returns a newly locked descriptor populated with our PID on success, or None if an active run holds it."""
    recover_path = state_dir / "sweep.lock.recover"
    recover_fd = None
    try:
        recover_fd = os.open(recover_path, os.O_CREAT | os.O_RDWR, 0o600)
        fcntl.flock(recover_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        if recover_fd is not None:
            os.close(recover_fd)
        return None
    try:
        check_fd = None
        try:
            check_fd = os.open(lock_path, os.O_RDWR)
        except FileNotFoundError:
            check_fd = None
        if check_fd is not None:
            try:
                current_ino = os.fstat(check_fd).st_ino
                try:
                    fcntl.flock(check_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    fd = check_fd
                    check_fd = None
                    _write_lock_owner_fd(fd)
                    return fd
                except BlockingIOError:
                    if current_ino != orig_ino:
                        return None
                owner = _read_lock_owner_fd(check_fd)
                if owner is None or pid_is_alive(owner["pid"]):
                    return None
            finally:
                if check_fd is not None:
                    os.close(check_fd)
            try:
                os.unlink(lock_path)
            except FileNotFoundError:
                pass
        new_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(new_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            os.close(new_fd)
            return None
        _write_lock_owner_fd(new_fd)
        return new_fd
    except OSError:
        return None
    finally:
        try:
            fcntl.flock(recover_fd, fcntl.LOCK_UN)
        except OSError:
            pass
        os.close(recover_fd)


@contextlib.contextmanager
def sweep_lock(state_dir: Path) -> Iterator[bool]:
    """Acquire a non-blocking exclusive lock so overlapping check and daily runs do not race.
    Writes the holder PID to sweep.lock and recovers stale locks whose recorded PID is dead.
    Yields True when the lock is held, False when another live run already holds it."""
    lock_path = state_dir / "sweep.lock"
    recover_path = state_dir / "sweep.lock.recover"
    descriptor = None
    recover_fd = None
    recover_locked = False
    try:
        state_dir.mkdir(parents=True, exist_ok=True)
        # Hold a shared gate across open + flock + write-PID so stale recovery (which takes
        # LOCK_EX on the same gate) can never unlink sweep.lock under a live acquirer.
        recover_fd = os.open(recover_path, os.O_CREAT | os.O_RDWR, 0o600)
        fcntl.flock(recover_fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        recover_locked = True
        try:
            descriptor = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            _write_lock_owner_fd(descriptor)
        except BlockingIOError:
            owner = _read_lock_owner_fd(descriptor) if descriptor is not None else None
            try:
                orig_ino = os.fstat(descriptor).st_ino if descriptor is not None else None
            except OSError:
                orig_ino = None
            if descriptor is not None:
                os.close(descriptor)
                descriptor = None
            try:
                fcntl.flock(recover_fd, fcntl.LOCK_UN)
            except OSError:
                pass
            recover_locked = False
            os.close(recover_fd)
            recover_fd = None
            if owner is not None and not pid_is_alive(owner["pid"]) and orig_ino is not None:
                descriptor = _try_recover_stale_lock(state_dir, lock_path, orig_ino)
            if descriptor is None:
                yield False
                return
    except BlockingIOError:
        if descriptor is not None:
            os.close(descriptor)
            descriptor = None
        yield False
        return
    except OSError:
        if descriptor is not None:
            os.close(descriptor)
            descriptor = None
        # If state_dir cannot hold a lock file (e.g. a full disk or unwritable parent),
        # fall through rather than silently blocking emergency cleanup.
        yield True
        return
    finally:
        if recover_fd is not None:
            if recover_locked:
                try:
                    fcntl.flock(recover_fd, fcntl.LOCK_UN)
                except OSError:
                    pass
            os.close(recover_fd)
    try:
        yield True
    finally:
        try:
            os.ftruncate(descriptor, 0)
        except OSError:
            pass
        try:
            fcntl.flock(descriptor, fcntl.LOCK_UN)
        finally:
            os.close(descriptor)


def tree_size(path: Path) -> int:
    """Disk bytes allocated under path, counting each hard-linked inode once."""
    seen = set()
    total = 0

    def add(entry) -> None:
        nonlocal total
        try:
            stats = os.lstat(entry)
        except OSError:
            return
        if (stats.st_dev, stats.st_ino) not in seen:
            seen.add((stats.st_dev, stats.st_ino))
            total += stats.st_blocks * 512

    add(path)
    if path.is_symlink() or not path.is_dir():
        return total
    for folder, dirs, files in os.walk(path):
        for name in dirs + files:
            add(os.path.join(folder, name))
    return total


def parse_iso_utc(value: Optional[str]) -> Optional[datetime]:
    if not isinstance(value, str) or not value:
        return None
    text = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def held_board_worktrees(db_path: Path, cutoff: datetime) -> Optional[frozenset]:
    """Resolved worktree paths held by agent-board's local daemon (`$BOARD_HOME/state/daemon.db`):
    any row in `local_runs` with an active state (`intent`, `starting`, `running`) or
    `updated_at > cutoff`, and any row in `worktrees` with `status = 'active'` or
    `last_used_at > cutoff`. Returns None if db_path cannot be read."""
    if not db_path.is_file():
        return None
    connection = None
    try:
        connection = sqlite3.connect(f"{db_path.resolve().as_uri()}?mode=ro", uri=True, timeout=5.0)
        tables = {
            row[0]
            for row in connection.execute("select name from sqlite_master where type = 'table'").fetchall()
        }
        if "local_runs" not in tables and "worktrees" not in tables:
            return None
        held = set()
        cutoff_ms = int(cutoff.astimezone(timezone.utc).timestamp() * 1000)

        def add_path(wt: str) -> None:
            try:
                held.add(str(Path(wt).resolve()))
            except OSError:
                held.add(wt)

        if "local_runs" in tables:
            rows = connection.execute(
                "select worktree_path, state, updated_at from local_runs "
                "where worktree_path is not null and worktree_path != ''"
            ).fetchall()
            for wt, state, updated_at in rows:
                if not isinstance(wt, str) or not wt:
                    continue
                if (
                    state in ACTIVE_BOARD_RUN_STATES
                    or not isinstance(updated_at, (int, float))
                    or updated_at > cutoff_ms
                ):
                    add_path(wt)

        if "worktrees" in tables:
            rows = connection.execute(
                "select path, status, last_used_at from worktrees "
                "where path is not null and path != ''"
            ).fetchall()
            for wt, status, last_used_at in rows:
                if not isinstance(wt, str) or not wt:
                    continue
                if (
                    status == "active"
                    or not isinstance(last_used_at, (int, float))
                    or last_used_at > cutoff_ms
                ):
                    add_path(wt)
    except (sqlite3.Error, OSError):
        return None
    finally:
        if connection is not None:
            connection.close()
    return frozenset(held)


def held_t3_worktrees(db_path: Path, cutoff: datetime) -> Optional[frozenset]:
    """Resolved worktree paths held by T3 Code: any thread with an active run, a pending
    runtime request, or an updated_at newer than cutoff. Returns None if db_path cannot be read."""
    if not db_path.is_file():
        return None
    statuses = ", ".join(f"'{status}'" for status in ACTIVE_T3_RUN_STATUSES)
    query = f"""
    select
      json_extract(t.payload_json, '$.worktreePath') as wt,
      max(
        exists (
          select 1 from orchestration_v2_projection_runs r
          where r.thread_id = t.thread_id and r.status in ({statuses})
        )
        or exists (
          select 1 from orchestration_v2_projection_runtime_requests req
          where req.thread_id = t.thread_id and req.status = 'pending'
        )
      ) as active,
      max(t.updated_at) as updated_at
    from orchestration_v2_projection_threads t
    where json_extract(t.payload_json, '$.worktreePath') is not null
    group by wt
    """
    connection = None
    try:
        connection = sqlite3.connect(f"{db_path.resolve().as_uri()}?mode=ro", uri=True, timeout=5.0)
        rows = connection.execute(query).fetchall()
    except (sqlite3.Error, OSError):
        return None
    finally:
        if connection is not None:
            connection.close()
    held = set()
    cutoff_utc = cutoff.astimezone(timezone.utc)
    for wt, active, updated_at in rows:
        if not isinstance(wt, str) or not wt:
            continue
        updated = parse_iso_utc(updated_at)
        if active or updated is None or updated > cutoff_utc:
            try:
                held.add(str(Path(wt).resolve()))
            except OSError:
                held.add(wt)
    return frozenset(held)


def worktree_base_refs(repo: Path, run: Runner) -> list:
    """Remote base refs whose ancestors are safe to drop (origin/HEAD and main checkout's upstream)."""
    refs = []
    for cmd in (
        ["git", "-C", str(repo), "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
        ["git", "-C", str(repo), "rev-parse", "--symbolic-full-name", "@{u}"],
    ):
        result = run(cmd, None)
        if result.returncode == 0:
            ref = result.stdout.strip()
            if ref and ref not in refs:
                refs.append(ref)
    return refs


def worktree_has_secret_env(worktree: Path) -> bool:
    """True when the worktree (at root or any non-vendor subdirectory) has any .env* file
    other than .env.example (unless .env is byte-for-byte identical to a sibling .env.example).
    Protects gitignored local secrets; unreadable directories fail closed."""
    unreadable = []
    skip_dirs = {".git", "node_modules", "target", ".venv"}
    for folder, dirs, files in os.walk(worktree, onerror=unreadable.append):
        dirs[:] = [name for name in dirs if name not in skip_dirs]
        folder_path = Path(folder)
        example = folder_path / ".env.example"
        for name in files:
            if name == ".env.example" or not (name == ".env" or name.startswith(".env.")):
                continue
            entry = folder_path / name
            if entry.is_symlink() or not entry.is_file():
                return True
            if name == ".env" and example.is_file():
                try:
                    if entry.read_bytes() == example.read_bytes():
                        continue
                except OSError:
                    return True
            return True
    return bool(unreadable)


def open_paths(run: Runner) -> Optional[tuple]:
    """Open file paths held by any process of this user, or None when unreadable."""
    lsof = run(["lsof", "-nP", "-u", str(os.getuid()), "-Fn"], None)
    if not lsof.stdout:
        return None
    return tuple(line[1:] for line in lsof.stdout.splitlines() if line.startswith("n/"))


def path_has_open_handles(folder: Path, paths: tuple) -> bool:
    real = str(folder.resolve())
    return any(path == real or path.startswith(real + "/") for path in paths)


def worktree_is_idle(worktree: Path, cutoff: float, run: Runner) -> bool:
    """Cheap idle check for a git worktree: root, .git, gitdir HEAD/index, top-level entries
    (excluding node_modules/target), and last commit timestamp must all be <= cutoff."""
    check_paths = [worktree, worktree / ".git"]
    gitdir = worktree_gitdir(worktree)
    if gitdir is not None:
        for name in ("HEAD", "index", "ORIG_HEAD"):
            candidate = gitdir / name
            if candidate.exists():
                check_paths.append(candidate)
    try:
        for entry in worktree.iterdir():
            if entry.name in ("node_modules", "target", ".git"):
                continue
            check_paths.append(entry)
    except OSError:
        return False
    for path in check_paths:
        try:
            stats = os.lstat(path)
        except OSError:
            return False
        if max(stats.st_mtime, stats.st_ctime) > cutoff:
            return False
    commit_time = run(["git", "-C", str(worktree), "log", "-1", "--format=%ct"], None)
    if commit_time.returncode != 0:
        return False
    try:
        if float(commit_time.stdout.strip()) > cutoff:
            return False
    except ValueError:
        return False
    return True


def sweep_merged_worktrees(
    config: Config, run: Runner, now: datetime, dry_run: bool = False,
    clock: Callable[[], float] = time.monotonic, limit: Optional[Limit] = None,
) -> list:
    """Remove clean worktrees across `$BOARD_HOME/worktrees/` and optional `~/.t3/worktrees/`
    that have been idle for >= worktree_idle_hours, are not git-locked, hold no uncommitted
    changes or secret .env files, have no active/recent daemon run (`daemon.db`) or optional
    T3 thread (`statev2.sqlite` when present), no open file handles or running process, and
    whose HEAD is already an ancestor of a remote base ref."""
    limit = limit or Limit()
    roots = worktree_roots(config)
    if not config.prune_worktrees or not roots:
        return []
    idle_delta = timedelta(hours=config.worktree_idle_hours)
    cutoff_dt = now - idle_delta
    cutoff = cutoff_dt.timestamp()
    held: set = set()
    if config.board_db is not None:
        loaded = held_board_worktrees(config.board_db, cutoff_dt)
        if loaded is None:
            raise OSError(f"Board daemon database unreadable: {config.board_db}")
        held.update(loaded)
    if config.t3_db is not None:
        loaded = held_t3_worktrees(config.t3_db, cutoff_dt)
        if loaded is None:
            raise OSError(f"T3 state database unreadable: {config.t3_db}")
        held.update(loaded)
    swept = []
    seen_trees: set = set()
    base_refs_cache: dict = {}
    processes, held_open, taken = None, None, 0.0
    for root in roots:
        for tree in worktrees_under(root):
            if limit.passed():
                return swept
            resolved = str(tree.resolve())
            if resolved in seen_trees:
                continue
            seen_trees.add(resolved)
            if resolved in held:
                continue
            gitdir = worktree_gitdir(tree)
            if gitdir is None or (gitdir / "locked").exists():
                continue
            repo = main_checkout(tree)
            if repo is None:
                continue
            if not worktree_is_idle(tree, cutoff, run):
                continue
            if worktree_has_secret_env(tree):
                continue
            status = run(["git", "-C", str(tree), "status", "--porcelain", "--untracked-files=normal"], None)
            if status.returncode != 0 or status.stdout.strip():
                continue
            head_res = run(["git", "-C", str(tree), "rev-parse", "HEAD"], None)
            if head_res.returncode != 0:
                continue
            head = head_res.stdout.strip()
            if not head:
                continue
            if repo not in base_refs_cache:
                base_refs_cache[repo] = worktree_base_refs(repo, run)
            refs = base_refs_cache[repo]
            if not refs:
                continue
            merged = any(
                run(["git", "-C", str(repo), "merge-base", "--is-ancestor", head, ref], None).returncode == 0
                for ref in refs
            )
            if not merged:
                continue
            if processes is None or held_open is None or clock() - taken > PROCESS_SNAPSHOT_SECONDS:
                processes = running_processes(run, None)
                held_open = open_paths(run) if processes is not None else None
                taken = clock()
                if processes is None or held_open is None:
                    return swept
            if processes.inside(tree) or path_has_open_handles(tree, held_open):
                continue
            size = tree_size(tree)
            error = None
            if not dry_run:
                removed = run(["git", "-C", str(repo), "worktree", "remove", str(tree)], None)
                if removed.returncode != 0:
                    error = (removed.stderr or removed.stdout).strip() or f"git worktree remove exit {removed.returncode}"
            swept.append(Swept(str(tree), size, error, "worktree"))
    return swept


def sweep_retention_roots(
    config: Config, run: Runner, now: datetime, dry_run: bool = False,
    clock: Callable[[], float] = time.monotonic, limit: Optional[Limit] = None,
) -> list:
    """Sweep non-worktree retention roots declared in cockpit-paths.toml under fail-closed
    lsof_guard. Refuses any root without `lsof_guard is True`, fails closed (removes nothing)
    when `lsof` or `ps` is unreadable, and never touches excluded secret directories."""
    limit = limit or Limit()
    non_wt = [r for r in config.retention_roots if isinstance(r, dict) and r.get("kind") != "worktrees"]
    if not non_wt:
        return []
    global_excludes = mandatory_secret_excludes(config)
    swept = []
    processes, held_open, taken = None, None, 0.0
    for spec in non_wt:
        if spec.get("lsof_guard") is not True:
            raise OSError(
                f"Retention root {spec.get('path')} for cockpit {spec.get('cockpit_id')} "
                "refused: mandatory lsof_guard is not true"
            )
        root_path = Path(spec["path"])
        spec_excludes = tuple([*global_excludes, *(Path(p) for p in (spec.get("exclude") or ()))])
        if is_excluded_path(root_path, spec_excludes) or not root_path.is_dir():
            continue
        idle_hours = spec.get("idle_hours")
        if idle_hours is None and spec.get("max_age_days") is not None:
            idle_hours = float(spec["max_age_days"]) * 24.0
        if idle_hours is None:
            idle_hours = config.worktree_idle_hours
        cutoff = (now - timedelta(hours=float(idle_hours))).timestamp()
        try:
            children = sorted(root_path.iterdir())
        except OSError:
            continue
        for entry in children:
            if limit.passed():
                return swept
            if entry.is_symlink() or is_excluded_path(entry, spec_excludes):
                continue
            size = idle_size(entry, cutoff)
            if size is None:
                continue
            if processes is None or held_open is None or clock() - taken > PROCESS_SNAPSHOT_SECONDS:
                processes = running_processes(run, None)
                held_open = open_paths(run) if processes is not None else None
                taken = clock()
                if processes is None or held_open is None:
                    # Fail closed when lsof or ps cannot be read.
                    return swept
            if processes.inside(entry) or path_has_open_handles(entry, held_open):
                continue
            error = None
            if not dry_run:
                try:
                    discard([entry], trash_dir(config), limit)
                except SweepStopped as stop:
                    swept.append(Swept(str(entry), size, str(stop) if stop.in_place else None, "retention"))
                    return swept
                except OSError as failure:
                    error = str(failure)
            swept.append(Swept(str(entry), size, error, "retention"))
    return swept


def _read_repos_file(path: Path) -> tuple[list[Path], Optional[str]]:
    """Read newline-delimited repo paths (ignoring blanks and `#` comments)."""
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return [], None
    except (OSError, UnicodeDecodeError) as error:
        return [], f"could not read {path}: {error}"
    repos = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        repos.append(Path(line).expanduser())
    return repos, None


def _read_board_config_repos(path: Path) -> tuple[list[Path], Optional[str]]:
    """Read repo checkout paths from agent-board's config.toml `[projects]` and `[board_projects]`."""
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        return [], None
    except OSError as error:
        return [], f"could not read {path}: {error}"
    try:
        data = tomllib.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, tomllib.TOMLDecodeError) as error:
        return [], f"could not parse {path}: {error}"
    repos = []
    for section in ("projects", "board_projects"):
        table = data.get(section)
        if not isinstance(table, dict):
            continue
        for value in table.values():
            if isinstance(value, str) and value.strip():
                repos.append(Path(value.strip()).expanduser())
    return repos, None


def discover_managed_repos(config: Config, run: Runner) -> tuple[list[tuple[Path, Path]], list[str]]:
    """Collect deduplicated `(repo_path, git_common_dir)` pairs across configured managed repos."""
    candidates: list[Path] = []
    errors: list[str] = []
    if config.config_repo is not None:
        candidates.append(config.config_repo.expanduser())
    if config.repos_file is not None:
        listed, err = _read_repos_file(config.repos_file.expanduser())
        candidates.extend(listed)
        if err:
            errors.append(err)
    if config.board_config is not None:
        listed, err = _read_board_config_repos(config.board_config.expanduser())
        candidates.extend(listed)
        if err:
            errors.append(err)
    for extra in config.branch_repos:
        candidates.append(Path(extra).expanduser())

    discovered: list[tuple[Path, Path]] = []
    seen_common: set[str] = set()
    seen_paths: set[str] = set()
    for path in candidates:
        if not path.is_dir():
            continue
        try:
            resolved = str(path.resolve())
        except OSError:
            continue
        if resolved in seen_paths:
            continue
        seen_paths.add(resolved)
        found = run(["git", "-C", resolved, "rev-parse", "--path-format=absolute", "--git-common-dir"], None)
        if found.returncode != 0:
            continue
        common_text = found.stdout.strip()
        if not common_text:
            continue
        try:
            common_path = Path(common_text).resolve()
        except OSError:
            continue
        common_key = str(common_path)
        if common_key in seen_common:
            continue
        seen_common.add(common_key)
        discovered.append((Path(resolved), common_path))
    return discovered, errors


def resolve_origin_default_ref(repo: Path, run: Runner) -> tuple[Optional[str], Optional[str], Optional[str]]:
    """Resolve `origin/<default>` locally without network calls.

    Returns `(default_ref, default_branch, skip_reason)`.
    """
    prefix = "refs/remotes/origin/"

    def verify(ref: str) -> bool:
        return run(["git", "-C", str(repo), "rev-parse", "--quiet", "--verify", f"{ref}^{{commit}}"], None).returncode == 0

    symref = run(["git", "-C", str(repo), "symbolic-ref", "--quiet", f"{prefix}HEAD"], None)
    if symref.returncode == 0:
        ref = symref.stdout.strip()
        if ref.startswith(prefix):
            if verify(ref):
                return ref, ref[len(prefix):], None
            return None, None, "invalid_origin_default"

    upstream = run(["git", "-C", str(repo), "rev-parse", "--symbolic-full-name", "@{u}"], None)
    if upstream.returncode == 0:
        ref = upstream.stdout.strip()
        if ref.startswith(prefix):
            name = ref[len(prefix):]
            if name in PROTECTED_BRANCHES and verify(ref):
                return ref, name, None

    matches = [name for name in ("main", "master", "fork") if verify(f"{prefix}{name}")]
    if len(matches) == 1:
        name = matches[0]
        return f"{prefix}{name}", name, None
    if len(matches) > 1:
        return None, None, "ambiguous_default_branch"
    return None, None, "no_origin_default"


def _checked_out_worktree_branches(repo: Path, common_dir: Path, run: Runner) -> Optional[set[str]]:
    """All local branches checked out or mid-rebase/bisect by the main checkout or any linked worktree."""
    listed = run(["git", "-C", str(repo), "worktree", "list", "--porcelain"], None)
    if listed.returncode != 0:
        return None
    branches: set[str] = set()
    for line in listed.stdout.splitlines():
        if line.startswith("branch refs/heads/"):
            branches.add(line.removeprefix("branch refs/heads/"))
    head = run(["git", "-C", str(repo), "symbolic-ref", "--quiet", "HEAD"], None)
    if head.returncode == 0:
        ref = head.stdout.strip()
        if ref.startswith("refs/heads/"):
            branches.add(ref.removeprefix("refs/heads/"))
    for gitdir in (common_dir, *subfolders(common_dir / "worktrees")):
        for rel in ("rebase-merge/head-name", "rebase-apply/head-name"):
            try:
                ref = (gitdir / rel).read_text(encoding="utf-8", errors="replace").strip()
            except OSError:
                continue
            if ref.startswith("refs/heads/"):
                branches.add(ref.removeprefix("refs/heads/"))
        try:
            bisect_branch = (gitdir / "BISECT_START").read_text(encoding="utf-8", errors="replace").strip()
        except OSError:
            continue
        if bisect_branch:
            branches.add(bisect_branch)
    return branches


def _read_last_nonempty_line(path: Path) -> Optional[str]:
    """Read the last non-empty line of a reflog file without loading large logs into memory."""
    with open(path, "rb") as handle:
        handle.seek(0, os.SEEK_END)
        size = handle.tell()
        if size == 0:
            return ""
        read_size = min(size, 8192)
        handle.seek(size - read_size)
        chunk = handle.read(read_size).decode("utf-8", errors="replace")
    lines = [line for line in chunk.splitlines() if line.strip()]
    return lines[-1] if lines else ""


def _branch_last_touched_epoch(
    repo: Path, common_dir: Path, branch: str, commit_epoch: int, run: Runner,
) -> Optional[float]:
    """Most recent epoch among the branch tip commit, its reflog update, and its loose ref file.

    Returns None when ref metadata cannot be read cleanly (fail closed).
    """
    parts = Path(branch).parts
    if not parts or ".." in parts or branch.startswith("/"):
        return None
    latest = float(commit_epoch)

    loose_ref = common_dir / "refs" / "heads" / branch
    try:
        latest = max(latest, loose_ref.stat().st_mtime)
    except (FileNotFoundError, NotADirectoryError):
        pass
    except OSError:
        return None

    reflog_file = common_dir / "logs" / "refs" / "heads" / branch
    try:
        reflog_stat = reflog_file.stat()
    except (FileNotFoundError, NotADirectoryError):
        reflog_stat = None
    except OSError:
        return None

    if reflog_stat is not None:
        try:
            last_line = _read_last_nonempty_line(reflog_file)
        except OSError:
            return None
        if last_line:
            match = REFLOG_TIMESTAMP.search(last_line)
            if match:
                latest = max(latest, float(int(match.group(1))))
            else:
                latest = max(latest, reflog_stat.st_mtime)
    elif (common_dir / "reftable").is_dir():
        reflog_res = run(
            ["git", "-C", str(repo), "log", "-g", "-1", "--date=unix", "--format=%gd", f"refs/heads/{branch}"],
            None,
        )
        if reflog_res.returncode == 0:
            line = reflog_res.stdout.strip()
            match = REFLOG_GD_TIMESTAMP.search(line)
            if match:
                latest = max(latest, float(int(match.group(1))))
    return latest


def _is_valid_patch_id(value: str) -> bool:
    return bool(PATCH_ID_HEX.fullmatch(value)) and any(ch != "0" for ch in value)


def _run_git_safe(
    run: Runner, args: list, input_text: Optional[str] = None,
) -> Optional[subprocess.CompletedProcess]:
    """Run a git command, returning None on UnicodeError so callers fail closed."""
    try:
        return run(args, input_text)
    except UnicodeError:
        return None


def _squash_upstream_guard(
    repo: Path, sha: str, up_ref: str, default_ref: str, run: Runner,
) -> Optional[str]:
    """Verify an existing upstream ref is neither ahead of `sha` nor diverged from `default_ref`.

    Returns None when safe to proceed, or a protection reason string (fail closed).
    """
    if not up_ref:
        return None
    up_res = _run_git_safe(
        run,
        ["git", "-C", str(repo), "rev-parse", "--quiet", "--verify", f"{up_ref}^{{commit}}"],
    )
    if up_res is None:
        return "squash_check_failed"
    if up_res.returncode != 0:
        # Exit 1 with empty stderr indicates a pruned (`: gone`) upstream ref.
        if up_res.returncode == 1 and not (up_res.stderr or "").strip():
            return None
        return "squash_check_failed"
    up_sha = up_res.stdout.strip()
    if not PATCH_ID_HEX.fullmatch(up_sha):
        return "squash_check_failed"
    if up_sha == sha:
        return None
    anc_default = _run_git_safe(
        run,
        ["git", "-C", str(repo), "merge-base", "--is-ancestor", up_sha, default_ref],
    )
    if anc_default is None or anc_default.returncode not in (0, 1):
        return "squash_check_failed"
    if anc_default.returncode == 0:
        return None
    anc_tip = _run_git_safe(
        run,
        ["git", "-C", str(repo), "merge-base", "--is-ancestor", sha, up_sha],
    )
    if anc_tip is None or anc_tip.returncode not in (0, 1):
        return "squash_check_failed"
    return "upstream_ahead" if anc_tip.returncode == 0 else "upstream_diverged"


def _find_squash_merge_commit(
    repo: Path,
    default_ref: str,
    sha: str,
    run: Runner,
    limit: Limit,
    rev_list_cache: dict[str, list[str]],
    commit_patch_ids: dict[str, str],
) -> tuple[Optional[str], Optional[str]]:
    """Return `(matched_commit, reason)` if `sha` is provably squash-merged into `default_ref`.

    Uses only read-only git commands (no `commit-tree` / no dangling objects) and fails closed
    on empty diffs, errors, timeouts, or non-UTF-8 output.
    """
    mb_res = _run_git_safe(run, ["git", "-C", str(repo), "merge-base", default_ref, sha])
    if mb_res is None:
        return None, "squash_check_failed"
    if mb_res.returncode != 0:
        # Exit 1 with empty stderr indicates unrelated histories (no common ancestor).
        if mb_res.returncode == 1 and not (mb_res.stderr or "").strip():
            return None, None
        return None, "squash_check_failed"
    merge_base = mb_res.stdout.strip()
    if not PATCH_ID_HEX.fullmatch(merge_base):
        return None, "squash_check_failed"
    if merge_base == sha:
        return None, "empty_diff"

    diff_res = _run_git_safe(
        run,
        [
            "git", "-C", str(repo), *SQUASH_DIFF_CONFIG_FLAGS,
            "diff", *SQUASH_DIFF_FLAGS, merge_base, sha, "--",
        ],
    )
    if diff_res is None or diff_res.returncode != 0:
        return None, "squash_check_failed"
    if not diff_res.stdout.strip():
        return None, "empty_diff"

    pid_res = _run_git_safe(
        run,
        ["git", "-C", str(repo), "patch-id", "--stable"],
        diff_res.stdout,
    )
    if pid_res is None or pid_res.returncode != 0:
        return None, "squash_check_failed"
    pid_lines = [line.strip() for line in pid_res.stdout.splitlines() if line.strip()]
    if len(pid_lines) != 1:
        return None, "squash_check_failed"
    branch_pid = pid_lines[0].split()[0]
    if not _is_valid_patch_id(branch_pid):
        return None, "squash_check_failed"

    if merge_base not in rev_list_cache:
        rev_res = _run_git_safe(
            run,
            ["git", "-C", str(repo), "rev-list", "--no-merges", f"{merge_base}..{default_ref}"],
        )
        if rev_res is None or rev_res.returncode != 0:
            return None, "squash_check_failed"
        revs = [line.strip() for line in rev_res.stdout.splitlines() if line.strip()]
        if any(not PATCH_ID_HEX.fullmatch(rev) for rev in revs):
            return None, "squash_check_failed"
        rev_list_cache[merge_base] = revs
    commits = rev_list_cache[merge_base]
    if not commits:
        return None, None
    if len(commits) > SQUASH_MAX_COMMITS_PER_BRANCH:
        return None, "squash_history_too_large"

    for commit_sha in commits:
        if commit_patch_ids.get(commit_sha) == branch_pid:
            return commit_sha, None

    uncached = [commit_sha for commit_sha in commits if commit_sha not in commit_patch_ids]
    for start in range(0, len(uncached), SQUASH_COMMIT_BATCH_SIZE):
        if limit.passed():
            return None, None
        chunk = uncached[start:start + SQUASH_COMMIT_BATCH_SIZE]
        chunk_set = set(chunk)
        log_res = _run_git_safe(
            run,
            [
                "git", "-C", str(repo), *SQUASH_DIFF_CONFIG_FLAGS,
                "log", "--stdin", "--no-walk=unsorted", "--no-merges", "--no-show-signature",
                "--format=commit %H", "-p", *SQUASH_DIFF_FLAGS,
            ],
            "\n".join(chunk) + "\n",
        )
        if log_res is None or log_res.returncode != 0:
            return None, "squash_check_failed"
        chunk_pids_res = _run_git_safe(
            run,
            ["git", "-C", str(repo), "patch-id", "--stable"],
            log_res.stdout,
        )
        if chunk_pids_res is None or chunk_pids_res.returncode != 0:
            return None, "squash_check_failed"
        parsed_chunk: dict[str, str] = {}
        for line in chunk_pids_res.stdout.splitlines():
            parts = line.split()
            if len(parts) >= 2 and _is_valid_patch_id(parts[0]) and parts[1] in chunk_set:
                parsed_chunk[parts[1]] = parts[0]
        for commit_sha in chunk:
            commit_patch_ids[commit_sha] = parsed_chunk.get(commit_sha, "")
        for commit_sha in chunk:
            if commit_patch_ids[commit_sha] == branch_pid:
                return commit_sha, None

    return None, None


def _prune_repo_merged_branches(
    repo: Path, common_dir: Path, cutoff: float, run: Runner,
    dry_run: bool, limit: Limit,
) -> dict:
    """Safely prune ancestry-merged (`git branch -d`) and patch-id-verified squash-merged (`git branch -D`) local branches."""
    entry: dict = {
        "repo": str(repo),
        "default_ref": None,
        "deleted": [],
        "protected": [],
        "skipped": None,
        "error": None,
    }
    default_ref, default_branch, skip_reason = resolve_origin_default_ref(repo, run)
    if default_ref is None or default_branch is None:
        entry["skipped"] = skip_reason
        return entry
    entry["default_ref"] = default_ref

    checked_out = _checked_out_worktree_branches(repo, common_dir, run)
    if checked_out is None:
        entry["error"] = "git worktree list failed"
        return entry

    merged_res = run(
        [
            "git", "-C", str(repo), "branch", "--no-color", "--no-column",
            "--merged", default_ref,
            "--format=%(HEAD)\t%(worktreepath)\t%(committerdate:unix)\t%(objectname)\t%(refname)\t%(upstream)",
        ],
        None,
    )
    if merged_res.returncode != 0:
        entry["error"] = (merged_res.stderr or merged_res.stdout).strip() or f"git branch --merged exit {merged_res.returncode}"
        return entry

    head_merged_res = run(
        ["git", "-C", str(repo), "branch", "--no-color", "--no-column", "--merged", "HEAD", "--format=%(refname)"],
        None,
    )
    merged_into_head = (
        {line.strip() for line in head_merged_res.stdout.splitlines() if line.strip()}
        if head_merged_res.returncode == 0
        else set()
    )

    delete_errors: list[str] = []
    for raw_line in merged_res.stdout.splitlines():
        if not raw_line:
            continue
        fields = raw_line.split("\t")
        if len(fields) < 6:
            continue
        head_marker, worktree_path, committer_unix, sha, refname, upstream = fields[:6]
        if not refname.startswith("refs/heads/"):
            continue
        branch = refname.removeprefix("refs/heads/")

        if head_marker.strip() in ("*", "+") or worktree_path.strip() or branch in checked_out:
            entry["protected"].append({"branch": branch, "sha": sha, "reason": "checked_out"})
            continue
        if branch in PROTECTED_BRANCHES or branch == default_branch:
            entry["protected"].append({"branch": branch, "sha": sha, "reason": "default_branch"})
            continue
        try:
            commit_epoch = int(committer_unix)
        except ValueError:
            entry["protected"].append({"branch": branch, "sha": sha, "reason": "unreadable_timestamp"})
            continue
        touched = _branch_last_touched_epoch(repo, common_dir, branch, commit_epoch, run)
        if touched is None:
            entry["protected"].append({"branch": branch, "sha": sha, "reason": "unreadable_timestamp"})
            continue
        if touched > cutoff:
            entry["protected"].append({"branch": branch, "sha": sha, "reason": "recent"})
            continue

        # Match lowercase `git branch -d`: when a configured upstream resolves to a commit,
        # git checks ONLY that upstream ref (refusing even if merged into HEAD). It falls
        # back to HEAD only when no upstream is set or the upstream ref no longer exists.
        up_ref = upstream.strip()
        upstream_exists = bool(up_ref) and (
            run(["git", "-C", str(repo), "rev-parse", "--quiet", "--verify", f"{up_ref}^{{commit}}"], None).returncode == 0
        )
        if upstream_exists:
            safe_for_d = (
                run(["git", "-C", str(repo), "merge-base", "--is-ancestor", sha, up_ref], None).returncode == 0
            )
            not_safe_reason = "not_merged_into_upstream"
        else:
            safe_for_d = refname in merged_into_head
            not_safe_reason = "not_merged_into_head"
        if not safe_for_d:
            entry["protected"].append({"branch": branch, "sha": sha, "reason": not_safe_reason})
            continue

        if limit.passed():
            break

        if dry_run:
            entry["deleted"].append({"branch": branch, "sha": sha})
            continue

        # Re-verify tip before deleting so a concurrent commit cannot be dropped unexpectedly.
        current_tip = run(["git", "-C", str(repo), "rev-parse", "--quiet", "--verify", f"refs/heads/{branch}^{{commit}}"], None)
        if current_tip.returncode != 0 or current_tip.stdout.strip() != sha:
            entry["protected"].append({"branch": branch, "sha": sha, "reason": "moved_since_check"})
            continue

        deleted = run(["git", "-C", str(repo), "branch", "-d", "--", branch], None)
        if deleted.returncode == 0:
            entry["deleted"].append({"branch": branch, "sha": sha})
            continue
        detail = (deleted.stderr or deleted.stdout).strip()
        lowered = detail.lower()
        if "used by worktree" in lowered or "checked out at" in lowered:
            entry["protected"].append({"branch": branch, "sha": sha, "reason": "in_use_by_worktree"})
        elif "not fully merged" in lowered:
            entry["protected"].append({"branch": branch, "sha": sha, "reason": "not_fully_merged"})
        elif "not found" in lowered:
            entry["protected"].append({"branch": branch, "sha": sha, "reason": "already_deleted"})
        else:
            delete_errors.append(f"{branch}: {detail or f'git branch -d exit {deleted.returncode}'}")

    if not limit.passed():
        no_merged_res = _run_git_safe(
            run,
            [
                "git", "-C", str(repo), "branch", "--no-color", "--no-column",
                "--no-merged", default_ref,
                "--format=%(HEAD)\t%(worktreepath)\t%(committerdate:unix)\t%(objectname)\t%(refname)\t%(upstream)",
            ],
        )
        if no_merged_res is None or no_merged_res.returncode != 0:
            detail = (
                ((no_merged_res.stderr or no_merged_res.stdout).strip() or f"git branch --no-merged exit {no_merged_res.returncode}")
                if no_merged_res is not None
                else "git branch --no-merged decode error"
            )
            delete_errors.append(detail)
        else:
            rev_list_cache: dict[str, list[str]] = {}
            commit_patch_ids: dict[str, str] = {}
            for raw_line in no_merged_res.stdout.splitlines():
                if not raw_line:
                    continue
                fields = raw_line.split("\t")
                if len(fields) < 6:
                    continue
                head_marker, worktree_path, committer_unix, sha, refname, upstream = fields[:6]
                if not refname.startswith("refs/heads/"):
                    continue
                branch = refname.removeprefix("refs/heads/")

                if head_marker.strip() in ("*", "+") or worktree_path.strip() or branch in checked_out:
                    entry["protected"].append({"branch": branch, "sha": sha, "reason": "checked_out"})
                    continue
                if branch in PROTECTED_BRANCHES or branch == default_branch:
                    entry["protected"].append({"branch": branch, "sha": sha, "reason": "default_branch"})
                    continue
                try:
                    commit_epoch = int(committer_unix)
                except ValueError:
                    entry["protected"].append({"branch": branch, "sha": sha, "reason": "unreadable_timestamp"})
                    continue
                touched = _branch_last_touched_epoch(repo, common_dir, branch, commit_epoch, run)
                if touched is None:
                    entry["protected"].append({"branch": branch, "sha": sha, "reason": "unreadable_timestamp"})
                    continue
                if touched > cutoff:
                    entry["protected"].append({"branch": branch, "sha": sha, "reason": "recent"})
                    continue

                if limit.passed():
                    break

                up_reason = _squash_upstream_guard(repo, sha, upstream.strip(), default_ref, run)
                if up_reason is not None:
                    entry["protected"].append({"branch": branch, "sha": sha, "reason": up_reason})
                    continue

                matched_commit, squash_reason = _find_squash_merge_commit(
                    repo, default_ref, sha, run, limit, rev_list_cache, commit_patch_ids,
                )
                if squash_reason is not None:
                    entry["protected"].append({"branch": branch, "sha": sha, "reason": squash_reason})
                    continue
                if matched_commit is None:
                    continue

                if limit.passed():
                    break

                if dry_run:
                    entry["deleted"].append({
                        "branch": branch,
                        "sha": sha,
                        "squash_merged": True,
                        "matched_commit": matched_commit,
                    })
                    continue

                # Re-verify tip before deleting so a concurrent commit cannot be dropped unexpectedly.
                current_tip = _run_git_safe(
                    run,
                    ["git", "-C", str(repo), "rev-parse", "--quiet", "--verify", f"refs/heads/{branch}^{{commit}}"],
                )
                if current_tip is None or current_tip.returncode != 0 or current_tip.stdout.strip() != sha:
                    entry["protected"].append({"branch": branch, "sha": sha, "reason": "moved_since_check"})
                    continue

                deleted = _run_git_safe(run, ["git", "-C", str(repo), "branch", "-D", "--", branch])
                if deleted is None:
                    delete_errors.append(f"{branch}: git branch -D decode error")
                    continue
                if deleted.returncode == 0:
                    entry["deleted"].append({
                        "branch": branch,
                        "sha": sha,
                        "squash_merged": True,
                        "matched_commit": matched_commit,
                    })
                    continue
                detail = (deleted.stderr or deleted.stdout).strip()
                lowered = detail.lower()
                if "used by worktree" in lowered or "checked out at" in lowered:
                    entry["protected"].append({"branch": branch, "sha": sha, "reason": "in_use_by_worktree"})
                elif "not found" in lowered:
                    entry["protected"].append({"branch": branch, "sha": sha, "reason": "already_deleted"})
                else:
                    delete_errors.append(f"{branch}: {detail or f'git branch -D exit {deleted.returncode}'}")

    if delete_errors:
        entry["error"] = "; ".join(delete_errors)
    return entry


def sweep_merged_branches(
    config: Config, run: Runner, now: datetime, dry_run: bool = False,
    limit: Optional[Limit] = None,
) -> tuple[list[dict], list[str]]:
    """Safely prune ancestry-merged (`git branch -d`) and verified squash-merged (`git branch -D`) local branches."""
    limit = limit or Limit()
    if not config.prune_branches or limit.passed():
        return [], []
    repos, config_errors = discover_managed_repos(config, run)
    cutoff = (now - timedelta(hours=config.branch_min_age_hours)).timestamp()
    results: list[dict] = []
    for repo, common_dir in repos:
        if limit.passed():
            break
        results.append(_prune_repo_merged_branches(repo, common_dir, cutoff, run, dry_run, limit))
    return results, config_errors


def playwright_running(processes: Processes) -> bool:
    for line in processes.commands.splitlines():
        lowered = line.lower()
        if "disk_space_alert.py" in lowered:
            continue
        if "playwright" in lowered or "chrome-headless-shell" in lowered:
            return True
    return False


def sweep_playwright_cache(
    config: Config, run: Runner, now: datetime, dry_run: bool = False,
    clock: Callable[[], float] = time.monotonic, limit: Optional[Limit] = None,
) -> list:
    """Remove older duplicate browser revisions in ms-playwright (>=24h idle), keeping the
    newest numeric revision of each browser. Skips if Playwright or a headless shell runs."""
    limit = limit or Limit()
    root = config.playwright_cache
    if root is None or not root.is_dir() or limit.passed():
        return []
    groups: dict = {}
    for entry in subfolders(root):
        match = PLAYWRIGHT_DIR.match(entry.name)
        if match:
            groups.setdefault(match.group("browser"), []).append((int(match.group("rev")), entry))
    older = []
    for revisions in groups.values():
        if len(revisions) < 2:
            continue
        revisions.sort(key=lambda pair: pair[0])
        older.extend(folder for _rev, folder in revisions[:-1])
    if not older:
        return []
    cutoff = (now - SWEEP_IDLE).timestamp()
    candidates = []
    for folder in older:
        if limit.passed():
            return []
        size = idle_size(folder, cutoff)
        if size is not None:
            candidates.append((folder, size))
    if not candidates:
        return []
    swept = []
    processes, taken = None, 0.0
    for folder, size in candidates:
        if limit.passed():
            break
        if processes is None or clock() - taken > PROCESS_SNAPSHOT_SECONDS:
            processes, taken = running_processes(run, None), clock()
            if processes is None or playwright_running(processes):
                break
        if processes.inside(folder):
            continue
        error = None
        if not dry_run:
            try:
                discard([folder], trash_dir(config), limit)
            except SweepStopped as stop:
                swept.append(Swept(str(folder), size, str(stop) if stop.in_place else None, "playwright"))
                break
            except OSError as failure:
                error = str(failure)
        swept.append(Swept(str(folder), size, error, "playwright"))
    return swept


def running_process_env(run: Runner) -> Optional[str]:
    """Return command lines and environments of running processes (`ps -axEww -o command=`),
    or None when unreadable (fail-closed)."""
    ps = run(["ps", "-axEww", "-o", "command="], None)
    if ps.returncode != 0 or not ps.stdout:
        return None
    return ps.stdout


def _referenced_fnm_multishells(env_text: str, root: Path) -> frozenset[str]:
    """Extract `<pid>_<ts>` fnm_multishells entry names referenced in process env/command output."""
    prefixes = {root.name, str(root)}
    try:
        resolved = root.resolve()
        prefixes.add(str(resolved))
        prefixes.add(resolved.name)
    except OSError:
        pass
    pattern = re.compile(
        r"(?:"
        + "|".join(re.escape(prefix) for prefix in sorted(prefixes, key=len, reverse=True))
        + r")/(\d+_\d+)(?![0-9_])"
    )
    return frozenset(pattern.findall(env_text))


def parse_ps_etime(token: str) -> Optional[int]:
    """Parse a POSIX `ps` `etime` value (`[[dd-]hh:]mm:ss`) into elapsed seconds."""
    match = PS_ETIME.match(token.strip())
    if not match:
        return None
    days = int(match.group("days") or 0)
    hours = int(match.group("hours") or 0)
    minutes = int(match.group("minutes"))
    seconds = int(match.group("seconds"))
    return ((days * 24 + hours) * 60 + minutes) * 60 + seconds


def running_shell_start_times(run: Runner, now_epoch: float) -> Optional[tuple[float, ...]]:
    """Return estimated Unix epoch start times of running shell processes from
    `ps -axww -o pid=,etime=,comm=`, or None when unreadable or malformed (fail-closed).
    Protects SIP-restricted macOS shells (e.g. `/bin/zsh`, `/bin/bash`, `/bin/sh`) whose
    environment variables `ps -axEww` omits."""
    ps = run(["ps", "-axww", "-o", "pid=,etime=,comm="], None)
    if ps.returncode != 0 or not ps.stdout:
        return None
    starts = []
    valid_rows = 0
    for line in ps.stdout.splitlines():
        if not line.strip():
            continue
        match = PS_SHELL_ROW.match(line)
        if not match:
            continue
        etime_token, comm = match.group(2), match.group(3)
        elapsed = parse_ps_etime(etime_token)
        base = os.path.basename(comm.strip()).lstrip("-").lower()
        if base in FNM_SHELL_NAMES:
            if elapsed is None:
                return None
            valid_rows += 1
            starts.append(now_epoch - elapsed)
        elif elapsed is not None:
            valid_rows += 1
    if valid_rows == 0:
        return None
    return tuple(starts)


def _fnm_entry_timestamp_seconds(ts_raw: int) -> Optional[float]:
    """Convert an fnm_multishells `<pid>_<ts>` timestamp token to Unix epoch seconds."""
    if ts_raw >= 10**18:
        return ts_raw / 1_000_000_000.0
    if ts_raw >= 10**15:
        return ts_raw / 1_000_000.0
    if ts_raw >= 10**11:
        return ts_raw / 1_000.0
    if ts_raw >= 10**8:
        return float(ts_raw)
    return None


def _within_shell_startup_window(
    entry_ts: Optional[float], shell_starts: tuple[float, ...]
) -> bool:
    """True when `entry_ts` falls within `[start - 5s, start + 120s]` of any live shell."""
    if entry_ts is None or not shell_starts:
        return False
    for start in shell_starts:
        if start - FNM_SHELL_START_BEFORE_SECONDS <= entry_ts <= start + FNM_SHELL_START_AFTER_SECONDS:
            return True
    return False


def sweep_fnm_multishells(
    config: Config, run: Runner, now: datetime, dry_run: bool = False,
    clock: Callable[[], float] = time.monotonic, limit: Optional[Limit] = None,
) -> list:
    """Prune stale `<pid>_<ts>` entries under `fnm_multishells` (>= `fnm_idle_hours` idle)
    that are not referenced in any running process environment/command (e.g.
    `FNM_MULTISHELL_PATH`/`PATH` of non-SIP apps/children), do not match a live PID, and
    whose `<ts>` does not fall within a live shell's startup window (protecting macOS
    SIP-restricted `/bin/zsh`, `/bin/bash`, `/bin/sh` whose env `ps -axEww` omits). Fails
    closed if `ps -axEww`, `ps -axww -o pid=,etime=,comm=`, or `lsof` (for directories)
    cannot be read."""
    limit = limit or Limit()
    root = config.fnm_multishells
    if root is None or root.is_symlink() or not root.is_dir() or limit.passed():
        return []
    excludes = mandatory_secret_excludes(config)
    if is_excluded_path(root, excludes):
        return []
    cutoff = (now - timedelta(hours=config.fnm_idle_hours)).timestamp()
    try:
        entries = sorted(root.iterdir())
    except OSError:
        return []
    candidates = []
    has_dir_candidate = False
    for entry in entries:
        if limit.passed():
            return []
        if is_excluded_path(entry, excludes):
            continue
        match = FNM_MULTISHELL_ENTRY.match(entry.name)
        if not match:
            continue
        is_link = entry.is_symlink()
        if not is_link and not entry.is_dir():
            continue
        size = idle_size(entry, cutoff)
        if size is None:
            continue
        pid = int(match.group("pid"))
        entry_ts = _fnm_entry_timestamp_seconds(int(match.group("ts")))
        if not is_link:
            has_dir_candidate = True
        candidates.append((entry, pid, entry_ts, is_link, size))
    if not candidates:
        return []
    swept = []
    sweep_start: Optional[float] = None
    env_text, active_names, shell_starts, held_open, taken = None, None, None, None, 0.0
    for entry, pid, entry_ts, is_link, size in candidates:
        if limit.passed():
            break
        if env_text is None or clock() - taken > PROCESS_SNAPSHOT_SECONDS:
            taken = clock()
            if sweep_start is None:
                sweep_start = taken
            snapshot_now = now.timestamp() + max(0.0, taken - sweep_start)
            env_text = running_process_env(run)
            if env_text is None:
                break
            shell_starts = running_shell_start_times(run, snapshot_now)
            if shell_starts is None:
                break
            active_names = _referenced_fnm_multishells(env_text, root)
            if has_dir_candidate:
                held_open = open_paths(run)
                if held_open is None:
                    break
        if (
            entry.name in active_names
            or pid_is_alive(pid)
            or _within_shell_startup_window(entry_ts, shell_starts)
        ):
            continue
        if not is_link:
            try:
                resolved = str(entry.resolve())
            except OSError:
                continue
            if resolved in env_text or (held_open is not None and path_has_open_handles(entry, held_open)):
                continue
        error = None
        if not dry_run:
            try:
                if is_link:
                    limit.check()
                    entry.unlink()
                else:
                    discard([entry], trash_dir(config), limit)
            except FileNotFoundError:
                continue
            except SweepStopped as stop:
                swept.append(
                    Swept(str(entry), size, str(stop) if stop.in_place else None, "fnm_multishell")
                )
                break
            except OSError as failure:
                error = str(failure)
        swept.append(Swept(str(entry), size, error, "fnm_multishell"))
    return swept


def sweep_sai_storage_backups(
    config: Config, run: Runner, now: datetime, dry_run: bool = False,
    clock: Callable[[], float] = time.monotonic, limit: Optional[Limit] = None,
) -> list:
    """Enforce bounded retention on timestamped `backup-*` directories under
    `sai_storage_dir`: always keep the newest `sai_backup_keep` directories, never touch
    regular files (e.g. `backup-password`, `backup-excludes.txt`, `backup-paths.txt`) or
    symlinks, skip directories modified within `sai_backup_idle_hours`, and fail closed if
    `ps`/`lsof` cannot be read or any process references or holds open files inside."""
    limit = limit or Limit()
    root = config.sai_storage_dir
    if root is None or root.is_symlink() or not root.is_dir() or limit.passed():
        return []
    excludes = mandatory_secret_excludes(config)
    if is_excluded_path(root, excludes):
        return []
    try:
        entries = sorted(root.iterdir())
    except OSError:
        return []
    matched = []
    for entry in entries:
        if limit.passed():
            return []
        if entry.is_symlink() or not entry.is_dir() or is_excluded_path(entry, excludes):
            continue
        match = SAI_BACKUP_DIR.match(entry.name)
        if not match:
            continue
        try:
            stats = os.lstat(entry)
        except OSError:
            continue
        sort_key = (
            match.group("date"),
            stats.st_mtime,
            match.group("time") or "",
            entry.name,
        )
        matched.append((sort_key, entry))
    keep = config.sai_backup_keep
    if len(matched) <= keep:
        return []
    matched.sort(key=lambda pair: pair[0])
    older = [entry for _key, entry in (matched[:-keep] if keep > 0 else matched)]
    cutoff = (now - timedelta(hours=config.sai_backup_idle_hours)).timestamp()
    candidates = []
    for folder in older:
        if limit.passed():
            return []
        size = idle_size(folder, cutoff)
        if size is not None:
            candidates.append((folder, size))
    if not candidates:
        return []
    swept = []
    processes, held_open, taken = None, None, 0.0
    for folder, size in candidates:
        if limit.passed():
            break
        if processes is None or held_open is None or clock() - taken > PROCESS_SNAPSHOT_SECONDS:
            processes = running_processes(run, None)
            held_open = open_paths(run) if processes is not None else None
            taken = clock()
            if processes is None or held_open is None:
                break
        if processes.inside(folder) or path_has_open_handles(folder, held_open):
            continue
        error = None
        if not dry_run:
            try:
                discard([folder], trash_dir(config), limit)
            except SweepStopped as stop:
                swept.append(
                    Swept(str(folder), size, str(stop) if stop.in_place else None, "sai_storage_backup")
                )
                break
            except OSError as failure:
                error = str(failure)
        swept.append(Swept(str(folder), size, error, "sai_storage_backup"))
    return swept


def _parse_orca_version(text: str) -> Optional[tuple[int, int, int, int, tuple[tuple[int, object], ...]]]:
    """Parse semver (e.g. `1.4.329` or `1.4.329-beta.1`) with prerelease ordering:
    `1.4.329-beta.1 < 1.4.329`.
    """
    match = ORCA_VERSION_RE.search(text)
    if not match:
        return None
    major, minor, patch = int(match.group(1)), int(match.group(2)), int(match.group(3))
    prerelease_raw = match.group(4)
    if not prerelease_raw:
        return (major, minor, patch, 1, ())
    parts: list[tuple[int, object]] = []
    for token in re.split(r"[.-]", prerelease_raw.lower()):
        if token.isdigit():
            parts.append((0, int(token)))
        else:
            parts.append((1, token))
    return (major, minor, patch, 0, tuple(parts))


def _installed_orca_version(app_path: Path) -> Optional[tuple]:
    info_plist = app_path / "Contents" / "Info.plist"
    try:
        raw = info_plist.read_bytes()
        data = plistlib.loads(raw)
    except (OSError, plistlib.InvalidFileException, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    for key in ("CFBundleShortVersionString", "CFBundleVersion"):
        value = data.get(key)
        if isinstance(value, str):
            parsed = _parse_orca_version(value)
            if parsed is not None:
                return parsed
    return None


def _orca_updater_cached_version(cache_dir: Path) -> Optional[tuple]:
    versions: list[tuple] = []
    info_path = cache_dir / "pending" / "update-info.json"
    try:
        raw = json.loads(info_path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            for key in ("version", "fileName"):
                val = raw.get(key)
                if isinstance(val, str):
                    parsed = _parse_orca_version(val)
                    if parsed is not None:
                        versions.append(parsed)
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        pass
    for directory in (cache_dir, cache_dir / "pending"):
        if not directory.is_dir() or directory.is_symlink():
            continue
        try:
            items = sorted(directory.iterdir())
        except OSError:
            continue
        for item in items:
            if item.is_symlink() or item.is_dir():
                continue
            parsed = _parse_orca_version(item.name)
            if parsed is not None:
                versions.append(parsed)
    return max(versions) if versions else None


def sweep_orca_updater_cache(
    config: Config, run: Runner, now: datetime, dry_run: bool = False,
    clock: Callable[[], float] = time.monotonic, limit: Optional[Limit] = None,
) -> list:
    """Remove stale Squirrel updater archives from `~/Library/Caches/orca-updater/`.

    Safe and fail-closed:
    - Skips when any file in the cache was modified within `orca_updater_idle_hours`
      (an update download or install may be in progress).
    - Preserves genuinely newer pending updates (`cached_version > installed_version`,
      including prerelease vs. stable ordering and `.blockmap`/partial files in `pending/`)
      unless the entire cache has been idle for >= `orca_updater_abandoned_days`.
    - Refreshes `ps`/`lsof` across entries (using `clock`) and fails closed if `ps`/`lsof`
      cannot be read or any running process holds open handles inside the cache.
    """
    limit = limit or Limit()
    root = config.orca_updater_cache
    if root is None or root.is_symlink() or not root.is_dir() or limit.passed():
        return []
    excludes = mandatory_secret_excludes(config)
    if is_excluded_path(root, excludes):
        return []
    try:
        entries = [
            entry for entry in sorted(root.iterdir())
            if not entry.is_symlink() and not is_excluded_path(entry, excludes)
        ]
    except OSError:
        return []
    if not entries:
        return []
    recent_cutoff = (now - timedelta(hours=config.orca_updater_idle_hours)).timestamp()
    if idle_size(root, recent_cutoff) is None:
        return []
    installed_ver = _installed_orca_version(config.orca_app)
    cached_ver = _orca_updater_cached_version(root)
    already_installed = (
        installed_ver is not None
        and cached_ver is not None
        and cached_ver <= installed_ver
    )
    abandoned_cutoff = (now - timedelta(days=config.orca_updater_abandoned_days)).timestamp()
    abandoned = idle_size(root, abandoned_cutoff) is not None
    if not already_installed and not abandoned:
        return []
    swept = []
    processes, held_open, taken = None, None, 0.0
    for entry in entries:
        if limit.passed():
            break
        if processes is None or held_open is None or clock() - taken > PROCESS_SNAPSHOT_SECONDS:
            processes = running_processes(run, None)
            held_open = open_paths(run) if processes is not None else None
            taken = clock()
            if processes is None or held_open is None:
                break
        if (
            processes.inside(root)
            or path_has_open_handles(root, held_open)
            or processes.inside(entry)
            or path_has_open_handles(entry, held_open)
        ):
            break
        if idle_size(entry, recent_cutoff) is None:
            continue
        size = tree_size(entry)
        error = None
        if not dry_run:
            try:
                discard([entry], trash_dir(config), limit)
            except SweepStopped as stop:
                swept.append(
                    Swept(str(entry), size, str(stop) if stop.in_place else None, "orca_updater")
                )
                break
            except OSError as failure:
                error = str(failure)
        swept.append(Swept(str(entry), size, error, "orca_updater"))
    return swept


def uv_cache_in_use(config: Config, uv: str, run: Runner) -> bool:
    """True when a uv process (including an outer `uv run` without `--no-cache`) holds
    an advisory lock on uv's cache `.lock` file."""
    cache_dir = config.uv_cache
    if cache_dir is None:
        res = run([uv, "cache", "dir"], None)
        text = res.stdout.strip() if res.returncode == 0 else ""
        if text:
            cache_dir = Path(text)
    if cache_dir is None:
        return False
    lock_path = cache_dir / ".lock"
    if not lock_path.is_file():
        return False
    descriptor = None
    acquired = False
    try:
        descriptor = os.open(lock_path, os.O_RDONLY)
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        acquired = True
    except BlockingIOError:
        return True
    except OSError:
        return False
    finally:
        if descriptor is not None:
            if acquired:
                try:
                    fcntl.flock(descriptor, fcntl.LOCK_UN)
                except OSError:
                    pass
            os.close(descriptor)
    return False


def sweep_tool_caches(
    config: Config, run: Runner, dry_run: bool = False, limit: Optional[Limit] = None,
) -> list:
    """Run official, lock/process-safe cache cleanups: uv cache prune, brew cleanup, and
    bun pm cache rm (only when ~/.bun/install/cache exceeds bun_cache_max_gb)."""
    limit = limit or Limit()
    results = []

    uv = shutil.which("uv", path=config.search_path)
    if uv and not limit.passed():
        if uv_cache_in_use(config, uv, run):
            results.append({"tool": "uv", "skipped": "uv_cache_in_use", "ran": False, "error": None})
        elif dry_run:
            results.append({"tool": "uv", "action": "would run uv cache prune", "ran": False, "error": None})
        else:
            timeout = UV_PRUNE_TIMEOUT_SECONDS
            if limit.deadline != float("inf"):
                remaining = int(limit.deadline - limit.clock())
                if remaining <= 0:
                    limit.reached = True
                    timeout = 0
                else:
                    timeout = min(UV_PRUNE_TIMEOUT_SECONDS, remaining)
            if timeout > 0:
                res = run_with_timeout(run, [uv, "cache", "prune"], None, timeout)
                if res.returncode == TIMEOUT_EXIT:
                    warn = (res.stderr or res.stdout).strip() or f"timed out after {timeout} seconds"
                    results.append({
                        "tool": "uv",
                        "action": "uv cache prune",
                        "ran": True,
                        "error": None,
                        "warning": warn,
                    })
                else:
                    err = None if res.returncode == 0 else ((res.stderr or res.stdout).strip() or f"exit {res.returncode}")
                    results.append({"tool": "uv", "action": "uv cache prune", "ran": True, "error": err})

    brew = shutil.which("brew", path=config.search_path)
    if brew and not limit.passed():
        procs = running_processes(run, None)
        if procs is None:
            results.append({"tool": "brew", "skipped": "unreadable_processes", "ran": False, "error": None})
        elif BREW_COMMAND.search(procs.commands):
            results.append({"tool": "brew", "skipped": "brew_running", "ran": False, "error": None})
        else:
            args = [brew, "cleanup"] + (["-n"] if dry_run else []) + [f"--prune={config.brew_prune_days}", "-s"]
            res = run(args, None)
            err = None if res.returncode == 0 else ((res.stderr or res.stdout).strip() or f"exit {res.returncode}")
            results.append({"tool": "brew", "action": " ".join(args[1:]), "ran": not dry_run, "error": err})

    bun_cache = config.bun_cache
    bun = shutil.which("bun", path=config.search_path)
    if bun and bun_cache is not None and bun_cache.is_dir() and not limit.passed():
        size = tree_size(bun_cache)
        cap_bytes = config.bun_cache_max_gb * 1e9
        if size <= cap_bytes:
            results.append({"tool": "bun", "skipped": "below_cap", "bytes": size, "ran": False, "error": None})
        else:
            procs = running_processes(run, None)
            if procs is None:
                results.append({"tool": "bun", "skipped": "unreadable_processes", "bytes": size, "ran": False, "error": None})
            elif BUN_MUTATING_COMMAND.search(procs.commands):
                results.append({"tool": "bun", "skipped": "bun_install_running", "bytes": size, "ran": False, "error": None})
            elif dry_run:
                results.append({"tool": "bun", "action": "would run bun pm cache rm", "bytes": size, "ran": False, "error": None})
            else:
                res = run([bun, "pm", "cache", "rm"], None)
                err = None if res.returncode == 0 else ((res.stderr or res.stdout).strip() or f"exit {res.returncode}")
                results.append({"tool": "bun", "action": "bun pm cache rm", "bytes": size, "ran": True, "error": err})

    return results


def format_size(size: int) -> str:
    return f"{size / 1e9:.1f} GB" if size >= 1e9 else f"{size / 1e6:.0f} MB"


def sweep_note(swept: list) -> str:
    removed = [item for item in swept if item.error is None]
    if not removed:
        return ""
    sessions = sum(1 for item in removed if item.kind == "session")
    targets = sum(1 for item in removed if item.kind == "target")
    build_caches = sum(1 for item in removed if item.kind == "build_cache")
    parts = []
    if sessions:
        parts.append(f"{sessions} idle Claude Code session scratch folder{'s' if sessions != 1 else ''}")
    if targets:
        parts.append(f"{targets} idle Rust target folder{'s' if targets != 1 else ''} in agent worktrees")
    if build_caches:
        parts.append(f"{build_caches} agent-board build-cache slot{'s' if build_caches != 1 else ''}")
    return (
        f"The monitor removed {' and '.join(parts)} "
        f"(about {format_size(sum(item.bytes for item in removed))})."
    )


def describe(level: str, config: Config) -> str:
    if level == "critical":
        return f"below the {config.critical_gb:g} GB critical threshold"
    return f"below the {config.low_gb:g} GB low-space threshold"


def thread_title(level: str, free: float) -> str:
    prefix = "Critical disk space" if level == "critical" else "Low disk space"
    return f"{prefix}: {free:.1f} GB free"


def start_message(level: str, free: float, config: Config) -> str:
    return (
        "This session was started by the disk space monitor "
        f"(`~/.config/disk-alert/disk_space_alert.py`, LaunchAgent `{LABEL}`).\n\n"
        f"Free space on {config.volume} is {free:.1f} GB, {describe(level, config)}. "
        f"The monitor alerts below {config.low_gb:g} GB and again below "
        f"{config.critical_gb:g} GB.\n\n"
        "Make a read-only check of where the space is going: the largest folders in the "
        "home directory, Docker and Colima disks, caches, build output such as Rust "
        "`target/` folders, and anything that grew recently. Reply with a short summary "
        "and a list of cleanup candidates with their sizes and how safe each is to remove.\n\n"
        "Do not delete, move or change anything, and do not start subagents. Wait for me "
        "to choose what to clean."
    )


def update_message(level: str, free: float, config: Config) -> str:
    return (
        f"Update from the disk space monitor: free space on {config.volume} is now "
        f"{free:.1f} GB, {describe(level, config)}. Refresh your read-only summary in a "
        "few lines. Still do not delete, move or change anything."
    )


TEST_MESSAGE = (
    "This is a test of the disk space monitor "
    f"(`~/.config/disk-alert/disk_space_alert.py`, LaunchAgent `{LABEL}`). "
    "Reply with one line confirming you received it, and do nothing else."
)


def notify(run: Runner, config: Config, title: str, message: str) -> Optional[str]:
    """Post a macOS notification; return an error description when it fails."""
    if not config.osascript:
        return None
    result = run(
        [
            config.osascript,
            "-e",
            "on run argv",
            "-e",
            'display notification (item 2 of argv) with title (item 1 of argv) sound name "Basso"',
            "-e",
            "end run",
            title,
            message,
        ],
        None,
    )
    if result.returncode != 0:
        return f"osascript exit {result.returncode}: {result.stderr.strip()}"
    return None


@dataclass(frozen=True)
class BoardDelivery:
    ask_id: Optional[int] = None
    error: Optional[str] = None
    retry: bool = False
    delivered: bool = False


def _config_host(config: Config) -> str:
    if config.board_host:
        return config.board_host
    return board_host_name(config.board_config)


def _config_board_agent(config: Config) -> str:
    if config.board_agent:
        return config.board_agent
    return board_agent_id(_config_host(config))


def _unknown_register_flag(result: subprocess.CompletedProcess) -> bool:
    if result.returncode == 0:
        return False
    output = f"{result.stderr or ''}\n{result.stdout or ''}"
    return bool(UNKNOWN_REGISTER_RE.search(output))


def _run_board_command(run: Runner, board: str, agent: str, subcmd_args: list) -> subprocess.CompletedProcess:
    res = run([board, "--agent", agent, "--register", *subcmd_args], None)
    if _unknown_register_flag(res):
        return run([board, "--agent", agent, *subcmd_args], None)
    return res


def _extract_ask_id(data: object) -> Optional[int]:
    if isinstance(data, dict):
        ask_id = data.get("id")
        if isinstance(ask_id, int) and not isinstance(ask_id, bool) and ask_id > 0:
            return ask_id
    return None


def created_ask_id(stdout: str) -> Optional[int]:
    """Return the positive integer `id` from `board ask --json` stdout (pretty-printed or single-line)."""
    stripped = stdout.strip()
    if not stripped:
        return None
    try:
        return _extract_ask_id(json.loads(stripped))
    except ValueError:
        pass

    decoder = json.JSONDecoder()
    last_id: Optional[int] = None
    pos = 0
    while True:
        idx = stdout.find("{", pos)
        if idx == -1:
            break
        try:
            data, end = decoder.raw_decode(stdout, idx)
        except ValueError:
            pos = idx + 1
            continue
        ask_id = _extract_ask_id(data)
        if ask_id is not None:
            last_id = ask_id
        pos = end
    return last_id


def _truncate_ask(text: str) -> str:
    if len(text) <= MAX_ASK_CHARS:
        return text
    return text[: MAX_ASK_CHARS - 1].rstrip() + "…"


def board_disk_message(level: str, free: float, config: Config) -> str:
    host = _config_host(config)
    prefix = "Critical disk space" if level == "critical" else "Low disk space"
    return _truncate_ask(
        f"{prefix} on {host}: {free:.1f} GB free on {config.volume}, "
        f"{describe(level, config)} (low < {config.low_gb:g} GB, critical < {config.critical_gb:g} GB).\n\n"
        "Idle Claude session scratch and idle Cargo target/ folders in agent worktrees will be swept next. "
        "Run `disk_space_alert.py status` or inspect large folders on this host to free more space."
    )


def board_memory_message(title: str, body: str, config: Config) -> str:
    host = _config_host(config)
    return _truncate_ask(f"{title} on {host}\n\n{body}")


def board_daily_error_message(
    config: Config, failures: list, item_errors: dict, branch_errors: dict, cache_errors: dict
) -> str:
    host = _config_host(config)
    parts = []
    for failure in failures:
        step = failure.get("step") or failure.get("sweep") or "step"
        parts.append(f"- {step}: {failure.get('error', 'failed')}")
    for path, err in list(item_errors.items())[:5]:
        parts.append(f"- {path}: {err}")
    for repo, err in list(branch_errors.items())[:5]:
        parts.append(f"- branch prune {repo}: {err}")
    for tool, err in list(cache_errors.items())[:5]:
        parts.append(f"- cache {tool}: {err}")
    detail = "\n".join(parts) if parts else "See ~/.local/state/disk-space-alert/events.jsonl."
    return _truncate_ask(
        f"Disk space daily cleanup had errors on {host}.\n\n{detail}\n\n"
        "See ~/.local/state/disk-space-alert/events.jsonl for full details."
    )


def board_test_message(free: float, config: Config) -> str:
    host = _config_host(config)
    return _truncate_ask(
        f"Test alert from disk-alert on {host}: {free:.1f} GB free on {config.volume}. "
        "Tap Acknowledge to close this test alert."
    )


def withdraw_board_ask(run: Runner, config: Config, ask_id: int) -> Optional[str]:
    """Withdraw a previously opened disk-alert ask on recovery or replacement."""
    if not config.board:
        return None
    agent = _config_board_agent(config)
    res = _run_board_command(run, config.board, agent, ["withdraw", "--json", str(ask_id)])
    if res.returncode == 0:
        return None
    output = (res.stderr or res.stdout).strip()
    if BOARD_ALREADY_CLOSED_RE.search(output):
        return None
    if res.returncode == TIMEOUT_EXIT:
        return f"board withdraw {ask_id} timed out: {output or 'timed out'}"
    return f"board withdraw {ask_id} exit {res.returncode}: {output}"


def deliver_board(
    run: Runner, config: Config, previous_ask_id: Optional[int], message: str
) -> BoardDelivery:
    """Deliver a zero-token alert via `board ask` (which pushes immediately to Telegram).

    Best-effort withdraws any prior open ask from the same episode before opening a fresh
    one so escalations and 24-hour reminders do not leave duplicate open asks. A timeout or
    missing ask id is not retried in case the ask was created; outright failures set retry=True.
    """
    if not config.board:
        return BoardDelivery(ask_id=previous_ask_id)
    agent = _config_board_agent(config)
    if previous_ask_id is not None:
        withdraw_board_ask(run, config, previous_ask_id)
    res = _run_board_command(
        run,
        config.board,
        agent,
        [
            "ask",
            "--board",
            config.board_slug,
            "--kind",
            "action",
            "--option",
            "Acknowledge",
            "--json",
            "--",
            _truncate_ask(message),
        ],
    )
    output = (res.stderr or res.stdout).strip()
    if res.returncode == 0:
        ask_id = created_ask_id(res.stdout)
        if ask_id is not None:
            return BoardDelivery(ask_id=ask_id, delivered=True)
        return BoardDelivery(
            error=f"board ask printed no ask id, not retrying: {res.stdout.strip()[:200]}"
        )
    if res.returncode == TIMEOUT_EXIT:
        detail = output or "timed out"
        return BoardDelivery(error=f"board ask {detail}, not retrying in case it went through")
    return BoardDelivery(error=f"board ask exit {res.returncode}: {output}", retry=True)


@dataclass(frozen=True)
class InteractiveDelivery:
    session_id: Optional[str] = None
    host_kind: Optional[str] = None
    error: Optional[str] = None
    retry: bool = False
    delivered: bool = False
    skipped: Optional[str] = None


def parse_json_object(stdout: str) -> Optional[dict]:
    """Return the last JSON object parsed from stdout (handles pretty-printed and NDJSON)."""
    stripped = (stdout or "").strip()
    if not stripped:
        return None
    try:
        parsed = json.loads(stripped)
        if isinstance(parsed, dict):
            return parsed
    except ValueError:
        pass
    decoder = json.JSONDecoder()
    last_obj: Optional[dict] = None
    pos = 0
    while True:
        idx = stdout.find("{", pos)
        if idx == -1:
            break
        try:
            data, end = decoder.raw_decode(stdout, idx)
        except ValueError:
            pos = idx + 1
            continue
        if isinstance(data, dict):
            last_obj = data
        pos = end
    return last_obj


def _extract_host_session(data: Optional[dict]) -> tuple[Optional[str], Optional[str]]:
    if not isinstance(data, dict):
        return None, None
    raw_id = data.get("session_id")
    if not isinstance(raw_id, str) or not raw_id.strip() or raw_id.strip() == "?":
        raw_id = data.get("thread_id")
    session_id = (
        raw_id.strip()
        if isinstance(raw_id, str) and raw_id.strip() and raw_id.strip() != "?"
        else None
    )
    raw_kind = data.get("host_kind")
    if not isinstance(raw_kind, str) or not raw_kind.strip():
        raw_kind = data.get("kind")
    host_kind = raw_kind.strip() if isinstance(raw_kind, str) and raw_kind.strip() else None
    return session_id, host_kind


def _extract_host_error(result: subprocess.CompletedProcess) -> tuple[Optional[str], str]:
    parsed = parse_json_object(result.stdout)
    if isinstance(parsed, dict) and isinstance(parsed.get("error"), dict):
        err = parsed["error"]
        code = err.get("code") if isinstance(err.get("code"), str) else None
        msg = err.get("message") if isinstance(err.get("message"), str) else ""
        nxt = err.get("next") if isinstance(err.get("next"), str) else ""
        parts = [part for part in (code, msg) if part]
        detail = ": ".join(parts) if parts else (result.stderr or result.stdout).strip()
        if nxt:
            detail = f"{detail} (next: {nxt})"
        return code, detail
    detail = (result.stderr or result.stdout).strip()
    return None, detail


def _unknown_host_subcommand(result: subprocess.CompletedProcess) -> bool:
    """Return True when an older `board` CLI rejected the `host` subcommand itself."""
    if result.returncode in (0, TIMEOUT_EXIT):
        return False
    parsed = parse_json_object(result.stdout)
    if isinstance(parsed, dict) and isinstance(parsed.get("error"), dict):
        return False
    output = f"{result.stderr or ''}\n{result.stdout or ''}"
    return bool(UNKNOWN_HOST_SUBCOMMAND_RE.search(output))


def _interactive_board_cli(config: Config) -> Optional[str]:
    return config.interactive_board or config.board


def _interactive_project(config: Config) -> str:
    return config.interactive_project or config.board_slug


def query_interactive_host_info(run: Runner, config: Config) -> dict:
    """Read-only probe of the configured Layer-3 interactive host via `board host info --json`."""
    project = _interactive_project(config)
    board_cli = _interactive_board_cli(config)
    if not board_cli:
        return {
            "available": False,
            "project": project,
            "error": "board CLI not found for --interactive-notify",
        }
    res = run([board_cli, "host", "info", "--json"], None)
    if res.returncode == 0:
        parsed = parse_json_object(res.stdout)
        if isinstance(parsed, dict):
            return {**parsed, "project": project}
        return {
            "available": False,
            "project": project,
            "error": f"board host info returned non-JSON output: {res.stdout.strip()[:200]}",
        }
    if _unknown_host_subcommand(res):
        return {
            "available": False,
            "unsupported": True,
            "project": project,
            "reason": UNSUPPORTED_BOARD_HOST_REASON,
        }
    code, detail = _extract_host_error(res)
    info: dict = {
        "available": False,
        "project": project,
        "error": f"board host info exit {res.returncode}: {detail}",
    }
    if code:
        info["error_code"] = code
    return info


def deliver_interactive(
    run: Runner,
    config: Config,
    session_id: Optional[str],
    host_kind: Optional[str],
    title: str,
    first: str,
    update: str,
) -> InteractiveDelivery:
    """Open or reuse one read-only interactive disk-investigation chat via `board host`.

    Calls `board host send` when an episode session is already persisted, and falls back to
    `board host launch` (with `--worktree none`) when starting an episode or when sending
    fails outright. Timeouts and responses lacking a `session_id` are recorded without
    retrying so interactive sessions are never duplicated; `no_interactive_host` is also
    recorded without retrying. If the installed `board` CLI does not yet implement the
    `host` subcommand, interactive delivery is skipped cleanly without error or retry so
    native macOS and `board ask` alerts still succeed.
    """
    if not config.interactive_notify:
        return InteractiveDelivery(session_id=session_id, host_kind=host_kind)
    board_cli = _interactive_board_cli(config)
    if not board_cli:
        return InteractiveDelivery(
            session_id=session_id,
            host_kind=host_kind,
            error="board CLI not found for --interactive-notify",
            retry=True,
        )
    project = _interactive_project(config)
    errors = []
    if session_id:
        sent = run(
            [board_cli, "host", "send", "--json", session_id, f"--message={update}"],
            None,
        )
        if sent.returncode == 0:
            parsed = parse_json_object(sent.stdout)
            if isinstance(parsed, dict) and parsed.get("delivered") is False:
                errors.append("send returned delivered=false")
            else:
                new_id, new_kind = _extract_host_session(parsed)
                return InteractiveDelivery(
                    session_id=new_id or session_id,
                    host_kind=new_kind or host_kind,
                    delivered=True,
                )
        elif sent.returncode == TIMEOUT_EXIT:
            send_output = (sent.stderr or sent.stdout).strip() or "timed out"
            errors.append(
                f"send {send_output}, not launching a new session or retrying in case it went through"
            )
            return InteractiveDelivery(
                session_id=session_id,
                host_kind=host_kind,
                error="; ".join(errors),
            )
        elif _unknown_host_subcommand(sent):
            return InteractiveDelivery(
                session_id=session_id,
                host_kind=host_kind,
                retry=False,
                delivered=False,
                skipped=UNSUPPORTED_BOARD_HOST_SKIPPED,
            )
        else:
            code, detail = _extract_host_error(sent)
            errors.append(f"send exit {sent.returncode}: {detail}")
            if code == "no_interactive_host":
                return InteractiveDelivery(
                    session_id=session_id,
                    host_kind=host_kind,
                    error="; ".join(errors),
                    retry=False,
                )

    launched = run(
        [
            board_cli,
            "host",
            "launch",
            "--json",
            "--project",
            project,
            "--worktree",
            "none",
            f"--title={title}",
            f"--prompt={first}",
        ],
        None,
    )
    if launched.returncode == 0:
        parsed = parse_json_object(launched.stdout)
        new_id, new_kind = _extract_host_session(parsed)
        if new_id:
            return InteractiveDelivery(
                session_id=new_id,
                host_kind=new_kind or host_kind,
                error="; ".join(errors) or None,
                delivered=True,
            )
        errors.append(
            f"launch printed no session id, not retrying: {launched.stdout.strip()[:200]}"
        )
        return InteractiveDelivery(error="; ".join(errors))
    if launched.returncode == TIMEOUT_EXIT:
        detail = (launched.stderr or launched.stdout).strip() or "timed out"
        errors.append(f"launch {detail}, not retrying in case it went through")
        return InteractiveDelivery(error="; ".join(errors))
    if _unknown_host_subcommand(launched):
        return InteractiveDelivery(
            session_id=session_id,
            host_kind=host_kind,
            retry=False,
            delivered=False,
            skipped=UNSUPPORTED_BOARD_HOST_SKIPPED,
        )
    code, detail = _extract_host_error(launched)
    errors.append(f"launch exit {launched.returncode}: {detail}")
    return InteractiveDelivery(
        error="; ".join(errors),
        retry=(code != "no_interactive_host"),
    )


def check(
    free: float, state: State, now: datetime, config: Config, run: Runner
) -> tuple:
    """Act on one reading. Returns (new state, event record or None)."""
    level = classify(free, state.level, config.low_gb, config.critical_gb)
    event = plan(state, level, now)
    record = {
        "at": now.isoformat(timespec="seconds"),
        "event": event,
        "level": level,
        "free_gb": round(free, 2),
    }
    if event is None:
        return replace(state, level=level), None
    if event == "recovered":
        record["notify_error"] = notify(
            run,
            config,
            "Disk space recovered",
            f"{free:.1f} GB free on {config.volume}; the low-space alert has cleared.",
        )
        if config.board and state.ask_id is not None:
            record["board_error"] = withdraw_board_ask(run, config, state.ask_id)
        return State(), record

    title = thread_title(level, free)
    if event == "retry":
        delivery = (
            deliver_interactive(
                run,
                config,
                state.host_session_id,
                state.host_kind,
                title,
                start_message(level, free, config),
                update_message(level, free, config),
            )
            if state.pending
            else InteractiveDelivery(session_id=state.host_session_id, host_kind=state.host_kind)
        )
        board_delivery = (
            deliver_board(run, config, state.ask_id, board_disk_message(level, free, config))
            if state.board_pending
            else BoardDelivery(ask_id=state.ask_id)
        )
    else:
        delivery = deliver_interactive(
            run,
            config,
            state.host_session_id,
            state.host_kind,
            title,
            start_message(level, free, config),
            update_message(level, free, config),
        )
        board_delivery = deliver_board(
            run, config, state.ask_id, board_disk_message(level, free, config)
        )

    record["host_session_id"] = delivery.session_id
    record["host_kind"] = delivery.host_kind
    record["host_error"] = delivery.error
    if delivery.skipped is not None:
        record["host_skipped"] = delivery.skipped
    if config.board or state.ask_id is not None or board_delivery.error is not None:
        record["ask_id"] = board_delivery.ask_id
        record["board_error"] = board_delivery.error
    new_state = State(
        level=level,
        host_session_id=state.host_session_id if delivery.retry else delivery.session_id,
        host_kind=state.host_kind if delivery.retry else delivery.host_kind,
        last_alert_at=state.last_alert_at,
        pending=delivery.retry,
        ask_id=state.ask_id if board_delivery.retry else board_delivery.ask_id,
        board_pending=board_delivery.retry,
    )
    if event != "retry":
        body = f"{free:.1f} GB free on {config.volume}, {describe(level, config)}."
        if board_delivery.retry:
            body += " Board/Telegram alert could not be reached; retrying."
        elif board_delivery.error and not board_delivery.delivered:
            body += " Board/Telegram alert may not have been delivered; see events.jsonl."
        elif config.board:
            body += " Sent to board/Telegram."
        if delivery.retry:
            body += " Interactive host could not be reached; retrying."
        elif delivery.error and not delivery.delivered:
            body += " Interactive host may not have received it; see events.jsonl."
        elif delivery.skipped:
            body += " Interactive host skipped (board CLI lacks `board host`)."
        elif config.interactive_notify:
            host_label = (
                f"interactive host ({delivery.host_kind})"
                if delivery.host_kind
                else "interactive host"
            )
            body += f" Details in {host_label}."
        record["notify_error"] = notify(run, config, title, body)
        new_state = replace(new_state, last_alert_at=now.isoformat(timespec="seconds"))
    return new_state, record


def sweep_record(swept: list, now: datetime) -> dict:
    return {
        "at": now.isoformat(timespec="seconds"),
        "event": "swept",
        "freed_gb": round(sum(item.bytes for item in swept if item.error is None) / 1e9, 2),
        "removed": [item.path for item in swept if item.error is None],
        "errors": {item.path: item.error for item in swept if item.error},
    }


def log(config: Config, record: dict) -> None:
    append_event(config.state_dir, record)
    print(json.dumps(record, ensure_ascii=False))


def run_check(
    config: Config, run: Runner, measure: Optional[Callable[[], float]], now: datetime,
    clock: Callable[[], float] = time.monotonic,
    memory_measure: Optional[Callable[[], MemoryReading]] = None,
    memory_config_error: Optional[str] = None,
    dry_run: bool = False,
) -> int:
    """Alert on disk and memory readings first, so a slow sweep never delays them, then
    sweep within the time limit and say what went."""
    failed = False
    disk_level = "ok"

    if dry_run:
        summary: dict = {
            "dry_run": True,
            "channels": {
                "notify": bool(config.osascript),
                "board": bool(config.board),
                "interactive": bool(config.interactive_notify),
            },
        }
        prev_disk = load_state(config.state_dir / "state.json") if measure is not None else State()
        if measure is not None:
            free = measure()
            disk_level = classify(free, prev_disk.level, config.low_gb, config.critical_gb)
            disk_event = plan(prev_disk, disk_level, now)
            summary["disk"] = {
                "would_alert": disk_event is not None,
                "event": disk_event,
                "level": disk_level,
                "free_gb": round(free, 2),
                "thresholds_gb": {"low": config.low_gb, "critical": config.critical_gb},
            }
            if disk_event in ("escalated", "reminder"):
                summary["disk"]["title"] = thread_title(disk_level, free)
                summary["disk"]["body"] = f"{free:.1f} GB free on {config.volume}, {describe(disk_level, config)}."
            elif disk_event == "recovered":
                summary["disk"]["title"] = "Disk space recovered"
                summary["disk"]["body"] = f"{free:.1f} GB free on {config.volume}; the low-space alert has cleared."
        if config.interactive_notify:
            host_info = query_interactive_host_info(run, config)
            host_info["action"] = (
                "skip"
                if host_info.get("unsupported")
                else ("send" if prev_disk.host_session_id else "launch")
            )
            host_info["existing_session_id"] = prev_disk.host_session_id
            host_info["existing_host_kind"] = prev_disk.host_kind
            summary["interactive_host"] = host_info
            if host_info.get("error"):
                failed = True

        if memory_config_error is not None:
            failed = True
            summary["memory"] = {"error": memory_config_error}
        elif config.memory is not None:
            try:
                reading = (memory_measure or (lambda: read_memory_reading(run)))()
            except Exception as error:
                failed = True
                summary["memory"] = {"error": str(error)}
            else:
                prev_mem = load_memory_state(config.state_dir / "memory-state.json")
                new_mem, mem_record = check_memory(reading, prev_mem, now, config, run, dry_run=True)
                mem_summary = {
                    "would_alert": mem_record is not None,
                    "event": mem_record["event"] if mem_record is not None else None,
                    "level": new_mem.level,
                    "swap_used_gb": round(reading.swap_used_gb, 2),
                    "swap_total_gb": round(reading.swap_total_gb, 2) if reading.swap_total_gb is not None else None,
                    "pressure_level": reading.pressure_level,
                    "pressure_name": pressure_name(reading.pressure_level),
                    "reasons": memory_reasons(reading, config.memory),
                    "thresholds": asdict(config.memory),
                    "top_processes": mem_record.get("top_processes", []) if mem_record is not None else [],
                }
                if mem_record is not None:
                    mem_summary["title"] = mem_record["title"]
                    mem_summary["body"] = mem_record["body"]
                    if "process_warnings" in mem_record:
                        mem_summary["process_warnings"] = mem_record["process_warnings"]
                summary["memory"] = mem_summary

        print(json.dumps(summary, indent=2, ensure_ascii=False))
        return 1 if failed else 0

    if measure is not None:
        free = measure()
        state_path = config.state_dir / "state.json"
        state, record = check(free, load_state(state_path), now, config, run)
        save_state(state_path, state)
        disk_level = state.level
        if record is not None:
            log(config, record)
            failed = bool(record.get("host_error") or record.get("board_error") or record.get("notify_error"))

    if memory_config_error is not None:
        failed = True
        log(config, {
            "at": now.isoformat(timespec="seconds"),
            "event": "memory_error",
            "error": memory_config_error,
        })
    elif config.memory is not None:
        try:
            reading = (memory_measure or (lambda: read_memory_reading(run)))()
        except Exception as error:
            failed = True
            log(config, {
                "at": now.isoformat(timespec="seconds"),
                "event": "memory_error",
                "error": str(error),
            })
        else:
            mem_state_path = config.state_dir / "memory-state.json"
            mem_state, mem_record = check_memory(
                reading, load_memory_state(mem_state_path), now, config, run
            )
            save_memory_state(mem_state_path, mem_state)
            if mem_record is not None:
                log(config, mem_record)
                failed = failed or bool(mem_record.get("notify_error") or mem_record.get("board_error"))

    if config.claude_tmp or config.worktrees or config.board_worktrees or config.extra_worktree_roots or config.retention_roots:
        # A sweep that fails must not stop the rest of the run. While space is ok it only
        # finishes what an earlier sweep left in the trash.
        with sweep_lock(config.state_dir) as acquired:
            if not acquired:
                skipped = {"at": now.isoformat(timespec="seconds"), "event": "sweep_skipped", "reason": "lock_held"}
                owner = read_sweep_lock_owner(config.state_dir)
                if owner is not None:
                    skipped["holder_pid"] = owner["pid"]
                log(config, skipped)
                return 1 if failed else 0
            swept, failures, stopped = sweep(config, run, now, disk_level, clock=clock, trash_only=disk_level == "ok")
        for failure in failures:
            failed = True
            log(config, failure)
        if swept:
            removed = sweep_record(swept, now)
            log(config, removed)
            failed = failed or bool(removed["errors"])
            note = sweep_note(swept)
            if note and stopped:
                note += " It reached its time limit; the next sweep finishes the deletion."
            if note:
                failed = bool(notify(run, config, "Disk space: idle build output removed", note)) or failed
        if stopped:
            log(config, stopped)
    return 1 if failed else 0


def run_sweep(config: Config, run: Runner, now: datetime, dry_run: bool) -> int:
    lock_ctx = contextlib.nullcontext(True) if dry_run else sweep_lock(config.state_dir)
    with lock_ctx as acquired:
        if not acquired:
            record = {"at": now.isoformat(timespec="seconds"), "event": "sweep_skipped", "reason": "lock_held"}
            owner = read_sweep_lock_owner(config.state_dir)
            if owner is not None:
                record["holder_pid"] = owner["pid"]
            append_event(config.state_dir, record)
            print(json.dumps(record, indent=2, ensure_ascii=False))
            return 0
        swept, failures, stopped = sweep(config, run, now, "low", dry_run)
    if not dry_run:
        for failure in failures:
            append_event(config.state_dir, failure)
        if swept:
            append_event(config.state_dir, sweep_record(swept, now))
        if stopped:
            append_event(config.state_dir, stopped)
    print(json.dumps(
        {
            "dry_run": dry_run,
            "freed_gb": round(sum(item.bytes for item in swept if item.error is None) / 1e9, 2),
            "sessions": [asdict(item) for item in swept if item.kind == "session"],
            "targets": [asdict(item) for item in swept if item.kind == "target"],
            "build_cache": [asdict(item) for item in swept if item.kind == "build_cache"],
            "failures": failures,
            "stopped": stopped is not None,
        },
        indent=2,
        ensure_ascii=False,
    ))
    return 1 if failures or any(item.error for item in swept) else 0


def run_daily(
    config: Config, run: Runner, now: datetime, dry_run: bool = False,
    clock: Callable[[], float] = time.monotonic,
) -> int:
    """Proactive daily maintenance: finishes trash, sweeps idle Claude sessions (>=24h),
    idle Cargo targets (>=daily_target_idle_hours), clean merged T3 worktrees (>=worktree_idle_hours),
    older duplicate Playwright browsers, and safe tool caches. Quiet on success; notifies on failure."""
    lock_ctx = contextlib.nullcontext(True) if dry_run else sweep_lock(config.state_dir)
    with lock_ctx as acquired:
        if not acquired:
            record = {"at": now.isoformat(timespec="seconds"), "event": "daily_skipped", "reason": "lock_held"}
            owner = read_sweep_lock_owner(config.state_dir)
            if owner is not None:
                record["holder_pid"] = owner["pid"]
            append_event(config.state_dir, record)
            print(json.dumps(record, indent=2, ensure_ascii=False))
            return 0
        daily_start = clock()
        limit = Limit(daily_start + config.sweep_minutes * 60, clock)
        swept, failures, stopped = sweep(config, run, now, "daily", dry_run, clock=clock, limit=limit)
        for name, step in (
            ("worktrees", lambda: sweep_merged_worktrees(config, run, now, dry_run, clock=clock, limit=limit)),
            ("retention", lambda: sweep_retention_roots(config, run, now, dry_run, clock=clock, limit=limit)),
            ("playwright", lambda: sweep_playwright_cache(config, run, now, dry_run, clock=clock, limit=limit)),
            (
                "fnm_multishells",
                lambda: sweep_fnm_multishells(
                    config,
                    run,
                    now + timedelta(seconds=max(0.0, clock() - daily_start)),
                    dry_run,
                    clock=clock,
                    limit=limit,
                ),
            ),
            ("sai_storage_backups", lambda: sweep_sai_storage_backups(config, run, now, dry_run, clock=clock, limit=limit)),
            ("orca_updater", lambda: sweep_orca_updater_cache(config, run, now, dry_run, clock=clock, limit=limit)),
        ):
            if limit.passed():
                break
            try:
                swept += step()
            except SweepStopped:
                pass
            except OSError as error:
                failures.append(
                    {"at": now.isoformat(timespec="seconds"), "event": "daily_failed", "step": name, "error": str(error)}
                )
        caches = []
        branches: list[dict] = []
        if not limit.passed():
            try:
                branches, branch_config_errors = sweep_merged_branches(config, run, now, dry_run=dry_run, limit=limit)
                for err in branch_config_errors:
                    failures.append(
                        {"at": now.isoformat(timespec="seconds"), "event": "daily_failed", "step": "branches", "error": err}
                    )
            except OSError as error:
                failures.append(
                    {"at": now.isoformat(timespec="seconds"), "event": "daily_failed", "step": "branches", "error": str(error)}
                )
        if not limit.passed():
            try:
                caches = sweep_tool_caches(config, run, dry_run=dry_run, limit=limit)
            except OSError as error:
                failures.append(
                    {"at": now.isoformat(timespec="seconds"), "event": "daily_failed", "step": "caches", "error": str(error)}
                )
        if limit.reached and stopped is None:
            stopped = {"at": now.isoformat(timespec="seconds"), "event": "sweep_stopped", "limit_minutes": config.sweep_minutes}

    freed_bytes = sum(item.bytes for item in swept if item.error is None)
    freed_bytes += sum(entry.get("bytes", 0) for entry in caches if entry.get("ran") and entry.get("error") is None)
    item_errors = {item.path: item.error for item in swept if item.error}
    branch_errors = {entry["repo"]: entry["error"] for entry in branches if entry.get("error")}
    cache_errors = {entry["tool"]: entry["error"] for entry in caches if entry.get("error")}
    cache_warnings = {entry["tool"]: entry["warning"] for entry in caches if entry.get("warning")}
    had_error = bool(failures or item_errors or branch_errors or cache_errors)
    summary = {
        "at": now.isoformat(timespec="seconds"),
        "event": "daily",
        "dry_run": dry_run,
        "freed_gb": round(freed_bytes / 1e9, 2),
        "sessions": [asdict(item) for item in swept if item.kind == "session"],
        "targets": [asdict(item) for item in swept if item.kind == "target"],
        "worktrees": [asdict(item) for item in swept if item.kind == "worktree"],
        "retention": [asdict(item) for item in swept if item.kind == "retention"],
        "playwright": [asdict(item) for item in swept if item.kind == "playwright"],
        "fnm_multishells": [asdict(item) for item in swept if item.kind == "fnm_multishell"],
        "sai_storage_backups": [asdict(item) for item in swept if item.kind == "sai_storage_backup"],
        "orca_updater": [asdict(item) for item in swept if item.kind == "orca_updater"],
        "branches": branches,
        "caches": caches,
        "warnings": cache_warnings,
        "failures": failures,
        "stopped": stopped is not None,
    }
    if not dry_run:
        log_record = {
            "at": summary["at"],
            "event": "daily",
            "freed_gb": summary["freed_gb"],
            "removed": [item.path for item in swept if item.error is None],
            "branches_deleted": sum(len(entry["deleted"]) for entry in branches),
            "branches": [
                {
                    "repo": entry["repo"],
                    "default_ref": entry.get("default_ref"),
                    "deleted": [item["branch"] for item in entry["deleted"]],
                    **({"error": entry["error"]} if entry.get("error") else {}),
                }
                for entry in branches
                if entry["deleted"] or entry.get("error")
            ],
            "caches": caches,
            "errors": {**item_errors, **branch_errors, **cache_errors},
            "warnings": cache_warnings,
            "failures": failures,
            "stopped": summary["stopped"],
        }
        append_event(config.state_dir, log_record)
        if had_error:
            notify(
                run,
                config,
                "Disk space: daily cleanup had errors",
                "Some daily cleanup steps failed; see ~/.local/state/disk-space-alert/events.jsonl.",
            )
            if config.board:
                deliver_board(
                    run,
                    config,
                    None,
                    board_daily_error_message(
                        config, failures, item_errors, branch_errors, cache_errors
                    ),
                )
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    return 1 if had_error else 0


def run_prune_branches(config: Config, run: Runner, now: datetime, dry_run: bool = False) -> int:
    """Run only the safe merged-branch sweep across managed repositories."""
    branches, config_errors = sweep_merged_branches(config, run, now, dry_run=dry_run)
    repo_errors = {entry["repo"]: entry["error"] for entry in branches if entry.get("error")}
    had_error = bool(config_errors or repo_errors)
    summary = {
        "at": now.isoformat(timespec="seconds"),
        "event": "prune_branches",
        "dry_run": dry_run,
        "deleted_count": sum(len(entry["deleted"]) for entry in branches),
        "repos": branches,
        "config_errors": config_errors,
    }
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    return 1 if had_error else 0

def run_test(config: Config, run: Runner, now: datetime) -> int:
    free = free_gb(config.volume)
    board_delivery = deliver_board(run, config, None, board_test_message(free, config))
    delivery = deliver_interactive(
        run, config, None, None, "Disk space alert test", TEST_MESSAGE, TEST_MESSAGE
    )
    body = f"Test alert: {free:.1f} GB free on {config.volume}."
    if board_delivery.error:
        body += " Board/Telegram alert failed."
    elif config.board:
        body += " Board/Telegram alert sent."
    if delivery.error:
        body += " Interactive host did not confirm a session."
    elif delivery.skipped:
        body += " Interactive host skipped (board CLI lacks `board host`)."
    elif config.interactive_notify:
        host_label = (
            f"interactive host ({delivery.host_kind})"
            if delivery.host_kind
            else "interactive host"
        )
        body += f" An {host_label} session was started."
    notify_error = notify(run, config, "Disk space alert test", body)
    record = {
        "at": now.isoformat(timespec="seconds"),
        "event": "test",
        "free_gb": round(free, 2),
        "ask_id": board_delivery.ask_id,
        "board_error": board_delivery.error,
        "host_session_id": delivery.session_id,
        "host_kind": delivery.host_kind,
        "host_error": delivery.error,
        **({"host_skipped": delivery.skipped} if delivery.skipped is not None else {}),
        "notify_error": notify_error,
    }
    append_event(config.state_dir, record)
    print(json.dumps(record, ensure_ascii=False))
    return 1 if board_delivery.error or delivery.error or notify_error else 0


def plist_path() -> Path:
    return LAUNCH_AGENTS / f"{LABEL}.plist"


def daily_plist_path() -> Path:
    return LAUNCH_AGENTS / f"{DAILY_LABEL}.plist"


def launch_agent(
    uv: str, script: Path, state_dir: Path, low_gb: float, critical_gb: float,
    sweep_minutes: float = DEFAULT_SWEEP_MINUTES,
    config_file: Optional[Path] = None,
    interactive_notify: bool = False,
    interactive_project: Optional[str] = None,
    t3_notify: bool = False,
) -> dict:
    program_args = [
        uv,
        "run",
        "--no-cache",
        "--no-project",
        "--python",
        "3.11",
        "python",
        "-B",
        str(script),
        "check",
        "--low-gb",
        f"{low_gb:g}",
        "--critical-gb",
        f"{critical_gb:g}",
        "--sweep-minutes",
        f"{sweep_minutes:g}",
    ]
    if config_file is not None:
        program_args.extend(["--config", str(config_file)])
    if interactive_notify or t3_notify:
        program_args.append("--interactive-notify")
        if interactive_project:
            program_args.extend(["--interactive-project", interactive_project])
    return {
        "Label": LABEL,
        "ProgramArguments": program_args,
        "StartInterval": INTERVAL_SECONDS,
        "RunAtLoad": True,
        # Not Background: macOS throttles a background job's disk I/O and CPU while other
        # work runs, and under parallel builds that made one sweep take 20 minutes.
        "ProcessType": "Standard",
        "EnvironmentVariables": {
            "PATH": f"{HOME / '.cargo' / 'bin'}:{HOME / '.local' / 'bin'}:/usr/bin:/bin:/usr/sbin:/sbin"
        },
        "StandardOutPath": str(state_dir / "launchd.log"),
        "StandardErrorPath": str(state_dir / "launchd.log"),
    }


def daily_launch_agent(
    uv: str, script: Path, state_dir: Path,
    hour: int = DEFAULT_DAILY_HOUR, minute: int = DEFAULT_DAILY_MINUTE,
    sweep_minutes: float = DEFAULT_DAILY_SWEEP_MINUTES,
    bun_cache_max_gb: float = DEFAULT_BUN_CACHE_MAX_GB,
    brew_prune_days: int = DEFAULT_BREW_PRUNE_DAYS,
) -> dict:
    return {
        "Label": DAILY_LABEL,
        "ProgramArguments": [
            uv,
            "run",
            "--no-cache",
            "--no-project",
            "--python",
            "3.11",
            "python",
            "-B",
            str(script),
            "daily",
            "--sweep-minutes",
            f"{sweep_minutes:g}",
            "--bun-cache-max-gb",
            f"{bun_cache_max_gb:g}",
            "--brew-prune-days",
            str(brew_prune_days),
        ],
        "StartCalendarInterval": {"Hour": hour, "Minute": minute},
        "RunAtLoad": False,
        "ProcessType": "Standard",
        "EnvironmentVariables": {"PATH": DAILY_SEARCH_PATH},
        "StandardOutPath": str(state_dir / "daily-launchd.log"),
        "StandardErrorPath": str(state_dir / "daily-launchd.log"),
    }


def install_plist(run: Runner, label: str, target: Path, agent: dict, dry_run: bool) -> int:
    if dry_run:
        sys.stdout.write(plistlib.dumps(agent).decode())
        return 0
    DEFAULT_STATE_DIR.mkdir(parents=True, exist_ok=True)
    LAUNCH_AGENTS.mkdir(parents=True, exist_ok=True)
    target.write_bytes(plistlib.dumps(agent))
    domain = f"gui/{os.getuid()}"
    run(["launchctl", "bootout", f"{domain}/{label}"], None)
    loaded = run(["launchctl", "bootstrap", domain, str(target)], None)
    if loaded.returncode != 0:
        target.unlink(missing_ok=True)
        print(f"launchctl bootstrap failed: {loaded.stderr.strip()}", file=sys.stderr)
        return 1
    print(f"Loaded {label} from {target}")
    return 0


def run_install(
    run: Runner, dry_run: bool, low_gb: float, critical_gb: float, sweep_minutes: float,
    config_file: Optional[Path] = None,
    interactive_notify: bool = False,
    interactive_project: Optional[str] = None,
    t3_notify: bool = False,
) -> int:
    uv = shutil.which("uv", path=DAILY_SEARCH_PATH) or shutil.which("uv")
    if uv is None:
        print("uv is not on PATH; install it first.", file=sys.stderr)
        return 1
    agent = launch_agent(
        str(Path(uv).resolve()), Path(__file__).resolve(), DEFAULT_STATE_DIR,
        low_gb, critical_gb, sweep_minutes, config_file=config_file,
        interactive_notify=interactive_notify or t3_notify,
        interactive_project=interactive_project,
    )
    return install_plist(run, LABEL, plist_path(), agent, dry_run)


def run_install_daily(
    run: Runner, dry_run: bool, hour: int, minute: int,
    sweep_minutes: float, bun_cache_max_gb: float, brew_prune_days: int,
) -> int:
    uv = shutil.which("uv", path=DAILY_SEARCH_PATH) or shutil.which("uv")
    if uv is None:
        print("uv is not on PATH; install it first.", file=sys.stderr)
        return 1
    agent = daily_launch_agent(
        str(Path(uv).resolve()), Path(__file__).resolve(), DEFAULT_STATE_DIR,
        hour=hour, minute=minute, sweep_minutes=sweep_minutes,
        bun_cache_max_gb=bun_cache_max_gb, brew_prune_days=brew_prune_days,
    )
    return install_plist(run, DAILY_LABEL, daily_plist_path(), agent, dry_run)


def run_uninstall(run: Runner) -> int:
    run(["launchctl", "bootout", f"gui/{os.getuid()}/{LABEL}"], None)
    plist_path().unlink(missing_ok=True)
    print(f"Removed {LABEL}; state in {DEFAULT_STATE_DIR} is kept.")
    return 0


def run_uninstall_daily(run: Runner) -> int:
    run(["launchctl", "bootout", f"gui/{os.getuid()}/{DAILY_LABEL}"], None)
    daily_plist_path().unlink(missing_ok=True)
    print(f"Removed {DAILY_LABEL}; state in {DEFAULT_STATE_DIR} is kept.")
    return 0


def run_status(
    config: Config, run: Runner, memory_config_error: Optional[str] = None
) -> int:
    free = free_gb(config.volume)
    state = load_state(config.state_dir / "state.json")
    loaded = run(["launchctl", "print", f"gui/{os.getuid()}/{LABEL}"], None).returncode == 0
    daily_loaded = run(["launchctl", "print", f"gui/{os.getuid()}/{DAILY_LABEL}"], None).returncode == 0
    report: dict = {
        "volume": config.volume,
        "free_gb": round(free, 2),
        "level_now": classify(free, state.level, config.low_gb, config.critical_gb),
        "thresholds_gb": {"low": config.low_gb, "critical": config.critical_gb},
        "channels": {
            "notify": bool(config.osascript),
            "board": bool(config.board),
            "interactive": bool(config.interactive_notify),
        },
        "state": asdict(state),
        "launch_agent_loaded": loaded,
        "daily_agent_loaded": daily_loaded,
    }
    if config.interactive_notify:
        report["interactive_host"] = query_interactive_host_info(run, config)
    if memory_config_error is not None:
        report["memory_error"] = memory_config_error
    elif config.memory is not None:
        mem_state = load_memory_state(config.state_dir / "memory-state.json")
        try:
            reading = read_memory_reading(run)
        except Exception as error:
            report["memory_error"] = str(error)
        else:
            top_procs, proc_warnings = top_memory_processes(run, config.memory.top_processes)
            report["memory"] = {
                "swap_used_gb": round(reading.swap_used_gb, 2),
                "swap_total_gb": round(reading.swap_total_gb, 2) if reading.swap_total_gb is not None else None,
                "pressure_level": reading.pressure_level,
                "pressure_name": pressure_name(reading.pressure_level),
                "level_now": classify_memory(reading, mem_state.level, config.memory),
                "thresholds": asdict(config.memory),
                "state": asdict(mem_state),
                "top_processes": [process_memory_dict(proc) for proc in top_procs],
                "process_warnings": proc_warnings,
            }
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0


def positive(value: str) -> float:
    number = float(value)
    if not (math.isfinite(number) and number > 0):
        raise argparse.ArgumentTypeError(f"must be above 0: {value}")
    return number


def non_negative(value: str) -> float:
    number = float(value)
    if not (math.isfinite(number) and number >= 0):
        raise argparse.ArgumentTypeError(f"must be 0 or above: {value}")
    return number


def parse_memory_pressure_arg(value: str) -> int:
    lowered = value.strip().lower()
    named = {"normal": MEMORY_PRESSURE_NORMAL, "warn": MEMORY_PRESSURE_WARN, "warning": MEMORY_PRESSURE_WARN, "critical": MEMORY_PRESSURE_CRITICAL}
    if lowered in named:
        return named[lowered]
    try:
        number = int(lowered)
    except ValueError as error:
        raise argparse.ArgumentTypeError(
            f"must be normal, warn, critical, or a positive integer: {value}"
        ) from error
    if number < 1:
        raise argparse.ArgumentTypeError(f"must be >= 1: {value}")
    return number


def non_negative_int(value: str) -> int:
    number = int(value)
    if number < 0:
        raise argparse.ArgumentTypeError(f"must be 0 or above: {value}")
    return number


def int_range(low: int, high: int) -> Callable[[str], int]:
    def check_value(value: str) -> int:
        number = int(value)
        if not low <= number <= high:
            raise argparse.ArgumentTypeError(f"must be between {low} and {high}: {value}")
        return number
    return check_value


def parse_args(argv: list) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)

    def add_common(command: argparse.ArgumentParser) -> None:
        command.add_argument("--volume", default=DEFAULT_VOLUME)
        command.add_argument("--low-gb", type=float, default=DEFAULT_LOW_GB)
        command.add_argument("--critical-gb", type=float, default=DEFAULT_CRITICAL_GB)
        command.add_argument("--state-dir", type=Path, default=DEFAULT_STATE_DIR)
        command.add_argument(
            "--interactive-notify", action="store_true",
            help="opt in to opening/reusing a read-only interactive investigation chat via `board host` (off by default)",
        )
        command.add_argument(
            "--interactive-project", default=None,
            help="project name, slug, or path passed to `board host launch --project` (defaults to --board-slug)",
        )
        command.add_argument(
            "--no-interactive", action="store_true",
            help="skip interactive host chat delivery (default; overrides --interactive-notify / --t3-notify)",
        )
        command.add_argument(
            "--t3-notify", action="store_true",
            help="deprecated alias for --interactive-notify (routes through `board host`)",
        )
        command.add_argument(
            "--t3", default=None,
            help="deprecated and ignored; interactive delivery uses `board host`",
        )
        command.add_argument(
            "--t3-project", default=None,
            help="deprecated alias for --interactive-project",
        )
        command.add_argument(
            "--no-t3", action="store_true",
            help="deprecated alias for --no-interactive (overrides --interactive-notify / --t3-notify)",
        )
        command.add_argument(
            "--board", default=None,
            help="board CLI path for board/Telegram alerts (defaults to board on PATH or ~/.cargo/bin/board)",
        )
        command.add_argument("--board-slug", default=DEFAULT_BOARD_SLUG, help="board slug for alerts")
        command.add_argument("--no-board", action="store_true", help="skip board/Telegram alerts")
        command.add_argument("--board-config", type=Path, default=None)
        command.add_argument("--osascript", default=DEFAULT_OSASCRIPT)
        command.add_argument("--no-notify", action="store_true", help="skip macOS notifications")
        command.add_argument(
            "--config", dest="config_file", type=Path, default=None,
            help="TOML threshold config file (defaults to disk-alert/config.toml plus optional <state-dir>/config.toml)",
        )
        command.add_argument("--no-memory", action="store_true", help="skip memory and swap monitoring")
        add_sweep(command)

    def add_sweep(command: argparse.ArgumentParser, default_minutes: float = DEFAULT_SWEEP_MINUTES) -> None:
        command.add_argument("--claude-tmp", type=Path, default=DEFAULT_CLAUDE_TMP)
        command.add_argument("--claude-projects", type=Path, default=DEFAULT_CLAUDE_PROJECTS)
        command.add_argument("--claude-sessions", type=Path, default=DEFAULT_CLAUDE_SESSIONS)
        command.add_argument(
            "--board-worktrees", type=Path, default=None,
            help="board daemon worktree folder (defaults to $BOARD_HOME/worktrees)",
        )
        command.add_argument(
            "--worktrees", type=Path, default=None,
            help="optional cockpit worktree folder whose idle cargo target folders are swept (defaults to cockpit-paths.toml or ~/.t3/worktrees)",
        )
        command.add_argument(
            "--cockpit-paths", type=Path, default=None,
            help="path to cockpit-paths.toml registry (defaults to ~/.config/agents/cockpit-paths.toml when present)",
        )
        command.add_argument(
            "--no-sweep", action="store_true", help="never remove session or target folders"
        )
        add_sweep_minutes(command, default_minutes)

    def add_sweep_minutes(command: argparse.ArgumentParser, default: float = DEFAULT_SWEEP_MINUTES) -> None:
        command.add_argument(
            "--sweep-minutes", type=positive, default=default,
            help="stop a sweep after this many minutes; the next one goes on",
        )

    check_command = commands.add_parser("check", help="measure once and alert if needed")
    add_common(check_command)
    check_command.add_argument(
        "--free-gb", type=float,
        help="use this reading instead of measuring (for testing); never sweeps",
    )
    check_command.add_argument(
        "--swap-used-gb", type=non_negative, default=None,
        help="use this swap-used GB reading instead of reading sysctl (for testing); never sweeps",
    )
    check_command.add_argument(
        "--swap-total-gb", type=non_negative, default=None,
        help="optional swap-total GB reading for simulated memory checks",
    )
    check_command.add_argument(
        "--memory-pressure", type=parse_memory_pressure_arg, default=None,
        help="use this VM pressure level (normal/warn/critical or integer) instead of sysctl; never sweeps",
    )
    check_command.add_argument(
        "--dry-run", action="store_true",
        help="evaluate alerts and print JSON without writing state, notifying, messaging board/T3, or sweeping",
    )
    add_common(commands.add_parser("test", help="send a test alert through active channels"))
    add_common(commands.add_parser("status", help="show the reading, state and agent"))
    install = commands.add_parser("install", help="write and load the LaunchAgent")
    install.add_argument("--dry-run", action="store_true", help="print the plist only")
    install.add_argument("--low-gb", type=float, default=DEFAULT_LOW_GB)
    install.add_argument("--critical-gb", type=float, default=DEFAULT_CRITICAL_GB)
    install.add_argument("--config", dest="config_file", type=Path, default=None)
    install.add_argument(
        "--interactive-notify", action="store_true",
        help="opt in to `board host` interactive investigation alerts in the installed LaunchAgent",
    )
    install.add_argument(
        "--interactive-project", default=None,
        help="optional project name, slug, or path for `--interactive-notify` in the installed LaunchAgent",
    )
    install.add_argument(
        "--t3-notify", action="store_true",
        help="deprecated alias for --interactive-notify in the installed LaunchAgent",
    )
    add_sweep_minutes(install)
    commands.add_parser("uninstall", help="unload and remove the LaunchAgent")

    install_daily = commands.add_parser("install-daily", help="write and load the daily cleanup LaunchAgent")
    install_daily.add_argument("--dry-run", action="store_true", help="print the plist only")
    install_daily.add_argument("--hour", type=int_range(0, 23), default=DEFAULT_DAILY_HOUR)
    install_daily.add_argument("--minute", type=int_range(0, 59), default=DEFAULT_DAILY_MINUTE)
    add_sweep_minutes(install_daily, DEFAULT_DAILY_SWEEP_MINUTES)
    install_daily.add_argument("--bun-cache-max-gb", type=non_negative, default=DEFAULT_BUN_CACHE_MAX_GB)
    install_daily.add_argument("--brew-prune-days", type=non_negative_int, default=DEFAULT_BREW_PRUNE_DAYS)
    commands.add_parser("uninstall-daily", help="unload and remove the daily cleanup LaunchAgent")

    sweep_command = commands.add_parser(
        "sweep", help="remove idle session scratch and worktree target folders now"
    )
    sweep_command.add_argument("--dry-run", action="store_true", help="list them without removing")
    sweep_command.add_argument("--state-dir", type=Path, default=DEFAULT_STATE_DIR)
    add_sweep(sweep_command)

    daily_command = commands.add_parser(
        "daily", help="run proactive daily cleanup of idle targets, sessions, merged worktrees, merged branches and safe caches"
    )
    daily_command.add_argument("--dry-run", action="store_true", help="preview without removing")
    daily_command.add_argument("--state-dir", type=Path, default=DEFAULT_STATE_DIR)
    daily_command.add_argument(
        "--board-db", type=Path, default=None,
        help="board daemon SQLite DB (defaults to $BOARD_HOME/state/daemon.db when present)",
    )
    daily_command.add_argument(
        "--t3-db", type=Path, default=None,
        help="optional T3 state SQLite DB (auto-used only if ~/.t3/userdata/statev2.sqlite exists and --no-t3 is not set)",
    )
    daily_command.add_argument("--no-t3", action="store_true", help="skip optional T3 statev2.sqlite lookup")
    daily_command.add_argument("--no-worktree-prune", action="store_true", help="skip removing merged worktrees")
    daily_command.add_argument("--no-branch-prune", action="store_true", help="skip pruning merged local branches")
    daily_command.add_argument("--config-repo", type=Path, default=DEFAULT_CONFIG_REPO)
    daily_command.add_argument("--no-default-repos", action="store_true", help="skip default ~/.config, repos.txt and board config repo discovery")
    daily_command.add_argument("--repos-file", type=Path, default=DEFAULT_REPOS_FILE)
    daily_command.add_argument("--board-config", type=Path, default=None)
    daily_command.add_argument("--repo", dest="branch_repos", action="append", type=Path, default=[], help="extra repository to prune merged branches in (repeatable)")
    daily_command.add_argument("--branch-min-age-hours", type=positive, default=DEFAULT_BRANCH_MIN_AGE_HOURS)
    daily_command.add_argument("--bun-cache", type=Path, default=DEFAULT_BUN_CACHE)
    daily_command.add_argument("--bun-cache-max-gb", type=non_negative, default=DEFAULT_BUN_CACHE_MAX_GB)
    daily_command.add_argument("--playwright-cache", type=Path, default=DEFAULT_PLAYWRIGHT_CACHE)
    daily_command.add_argument("--fnm-multishells", type=Path, default=DEFAULT_FNM_MULTISHELLS)
    daily_command.add_argument("--fnm-idle-hours", type=positive, default=DEFAULT_FNM_IDLE_HOURS)
    daily_command.add_argument("--no-fnm-prune", action="store_true", help="skip pruning stale fnm_multishells entries")
    daily_command.add_argument("--sai-storage-dir", type=Path, default=DEFAULT_SAI_STORAGE_DIR)
    daily_command.add_argument("--sai-backup-keep", type=non_negative_int, default=DEFAULT_SAI_BACKUP_KEEP)
    daily_command.add_argument("--sai-backup-idle-hours", type=positive, default=DEFAULT_SAI_BACKUP_IDLE_HOURS)
    daily_command.add_argument(
        "--no-sai-backup-prune", action="store_true", help="skip pruning old Sai Storage backup-* directories"
    )
    daily_command.add_argument("--orca-updater-cache", type=Path, default=DEFAULT_ORCA_UPDATER_CACHE)
    daily_command.add_argument("--orca-app", type=Path, default=DEFAULT_ORCA_APP)
    daily_command.add_argument(
        "--orca-updater-idle-hours", type=positive, default=DEFAULT_ORCA_UPDATER_IDLE_HOURS
    )
    daily_command.add_argument(
        "--orca-updater-abandoned-days", type=positive, default=DEFAULT_ORCA_UPDATER_ABANDONED_DAYS
    )
    daily_command.add_argument(
        "--no-orca-updater-prune", action="store_true", help="skip pruning stale Orca updater cache archives"
    )
    daily_command.add_argument("--brew-prune-days", type=non_negative_int, default=DEFAULT_BREW_PRUNE_DAYS)
    daily_command.add_argument("--worktree-idle-hours", type=positive, default=DEFAULT_WORKTREE_IDLE_HOURS)
    daily_command.add_argument("--target-idle-hours", type=positive, default=DEFAULT_DAILY_TARGET_IDLE_HOURS)
    daily_command.add_argument("--board", default=None, help="board CLI path for failure alerts")
    daily_command.add_argument("--board-slug", default=DEFAULT_BOARD_SLUG, help="board slug for alerts")
    daily_command.add_argument("--no-board", action="store_true", help="skip board/Telegram alerts")
    daily_command.add_argument("--osascript", default=DEFAULT_OSASCRIPT)
    daily_command.add_argument("--no-notify", action="store_true", help="skip macOS notifications")
    add_sweep(daily_command, DEFAULT_DAILY_SWEEP_MINUTES)

    prune_branches_command = commands.add_parser(
        "prune-branches",
        help="safely prune ancestry-merged (-d) and patch-id-verified squash-merged (-D) local branches across managed repositories",
    )
    prune_branches_command.add_argument("--dry-run", action="store_true", help="preview without deleting branches")
    prune_branches_command.add_argument("--config-repo", type=Path, default=DEFAULT_CONFIG_REPO)
    prune_branches_command.add_argument("--no-default-repos", action="store_true", help="skip default ~/.config, repos.txt and board config repo discovery")
    prune_branches_command.add_argument("--repos-file", type=Path, default=DEFAULT_REPOS_FILE)
    prune_branches_command.add_argument("--board-config", type=Path, default=None)
    prune_branches_command.add_argument("--repo", dest="branch_repos", action="append", type=Path, default=[], help="repository to prune merged branches in (repeatable)")
    prune_branches_command.add_argument("--branch-min-age-hours", type=positive, default=DEFAULT_BRANCH_MIN_AGE_HOURS)

    args = parser.parse_args(argv)
    if args.command in ("check", "test", "status", "install") and args.critical_gb >= args.low_gb:
        parser.error("--critical-gb must be below --low-gb")
    return args


def main(argv: Optional[list] = None, run: Runner = run_command, now: Optional[datetime] = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    now = now or datetime.now(timezone.utc)
    if args.command == "install":
        if args.t3_notify and not args.interactive_notify:
            print(
                "disk-space-alert: --t3-notify is deprecated; use --interactive-notify instead.",
                file=sys.stderr,
            )
        return run_install(
            run, args.dry_run, args.low_gb, args.critical_gb, args.sweep_minutes,
            config_file=args.config_file,
            interactive_notify=args.interactive_notify or args.t3_notify,
            interactive_project=args.interactive_project,
        )
    if args.command == "uninstall":
        return run_uninstall(run)
    if args.command == "install-daily":
        return run_install_daily(
            run, args.dry_run, args.hour, args.minute,
            args.sweep_minutes, args.bun_cache_max_gb, args.brew_prune_days,
        )
    if args.command == "uninstall-daily":
        return run_uninstall_daily(run)
    if args.command == "prune-branches":
        board_config = args.board_config if args.board_config is not None else default_board_config()
        config = Config(
            prune_branches=True,
            config_repo=None if args.no_default_repos else args.config_repo,
            repos_file=None if args.no_default_repos else args.repos_file,
            board_config=None if args.no_default_repos else board_config,
            branch_repos=tuple(args.branch_repos),
            branch_min_age_hours=args.branch_min_age_hours,
        )
        return run_prune_branches(config, run, now, args.dry_run)
    # A simulated reading or check --dry-run never sweeps: it must not touch real folders.
    disk_simulated = getattr(args, "free_gb", None) is not None
    memory_simulated = any(
        getattr(args, name, None) is not None
        for name in ("swap_used_gb", "swap_total_gb", "memory_pressure")
    )
    dry_run = args.command == "check" and bool(args.dry_run)
    simulated = disk_simulated or memory_simulated
    resolved_board_worktrees = (
        args.board_worktrees if args.board_worktrees is not None else default_board_worktrees()
    )
    cockpit_registry = None
    explicit_cockpit_paths = getattr(args, "cockpit_paths", None)
    try:
        cockpit_registry = load_disk_alert_cockpit_paths(explicit_cockpit_paths)
    except ConfigError as error:
        print(f"disk-space-alert: {error}", file=sys.stderr)
        return 1

    raw_retention_roots = cockpit_registry["retention_roots"] if cockpit_registry is not None else ()
    if args.worktrees is not None:
        resolved_worktrees = args.worktrees
        extra_worktree_roots: tuple = ()
        retention_roots = tuple(
            r for r in raw_retention_roots
            if not (isinstance(r, dict) and r.get("kind") == "worktrees")
        )
    elif cockpit_registry is not None:
        resolved_worktrees = None
        extra_worktree_roots = cockpit_registry["worktree_roots"]
        retention_roots = raw_retention_roots
    else:
        resolved_worktrees = DEFAULT_WORKTREES
        extra_worktree_roots = ()
        retention_roots = ()
    secret_excludes = cockpit_registry["secret_excludes"] if cockpit_registry is not None else ()

    claude_tmp = None if args.no_sweep or simulated or dry_run else args.claude_tmp
    worktrees = None if args.no_sweep or simulated or dry_run else resolved_worktrees
    board_worktrees = None if args.no_sweep or simulated or dry_run else resolved_board_worktrees
    sweep_extra_worktree_roots = () if args.no_sweep or simulated or dry_run else extra_worktree_roots
    sweep_ret_roots = () if args.no_sweep or simulated or dry_run else retention_roots
    if args.command == "sweep":
        if args.no_sweep:
            return 0
        config = Config(
            state_dir=args.state_dir,
            claude_tmp=claude_tmp,
            claude_projects=args.claude_projects,
            claude_sessions=args.claude_sessions,
            worktrees=worktrees,
            board_worktrees=board_worktrees,
            extra_worktree_roots=sweep_extra_worktree_roots,
            retention_roots=sweep_ret_roots,
            secret_excludes=secret_excludes,
            sweep_minutes=args.sweep_minutes,
        )
        return run_sweep(config, run, now, args.dry_run)
    if args.command == "daily":
        board_config = args.board_config if args.board_config is not None else default_board_config()
        if args.no_worktree_prune:
            board_db = None
            t3_db = None
        else:
            if args.board_db is not None:
                board_db = args.board_db
            else:
                candidate_board_db = default_board_db()
                board_db = candidate_board_db if candidate_board_db.exists() else None
            if args.no_t3:
                t3_db = None
            elif args.t3_db is not None:
                t3_db = args.t3_db
            elif cockpit_registry is not None:
                cand_t3 = cockpit_registry["t3_db"]
                t3_db = cand_t3 if (cockpit_registry["t3_enabled"] and cand_t3 is not None and cand_t3.exists()) else None
            else:
                t3_db = DEFAULT_T3_DB if DEFAULT_T3_DB.exists() else None
        board_cli = None if args.no_board else resolve_board_cli(args.board)
        config = Config(
            state_dir=args.state_dir,
            board=board_cli,
            board_slug=args.board_slug,
            osascript=None if args.no_notify else args.osascript,
            claude_tmp=None if args.no_sweep else args.claude_tmp,
            claude_projects=args.claude_projects,
            claude_sessions=args.claude_sessions,
            worktrees=resolved_worktrees,
            board_worktrees=resolved_board_worktrees,
            extra_worktree_roots=extra_worktree_roots,
            retention_roots=retention_roots,
            secret_excludes=secret_excludes,
            sweep_targets_enabled=not args.no_sweep,
            sweep_minutes=args.sweep_minutes,
            board_db=board_db,
            t3_db=t3_db,
            prune_worktrees=not args.no_worktree_prune,
            prune_branches=not args.no_branch_prune,
            config_repo=None if args.no_default_repos else args.config_repo,
            repos_file=None if args.no_default_repos else args.repos_file,
            board_config=None if args.no_default_repos else board_config,
            branch_repos=tuple(args.branch_repos),
            branch_min_age_hours=args.branch_min_age_hours,
            bun_cache=args.bun_cache,
            bun_cache_max_gb=args.bun_cache_max_gb,
            playwright_cache=args.playwright_cache,
            fnm_multishells=None if args.no_fnm_prune else args.fnm_multishells,
            fnm_idle_hours=args.fnm_idle_hours,
            sai_storage_dir=None if args.no_sai_backup_prune else args.sai_storage_dir,
            sai_backup_keep=args.sai_backup_keep,
            sai_backup_idle_hours=args.sai_backup_idle_hours,
            orca_updater_cache=None if args.no_orca_updater_prune else args.orca_updater_cache,
            orca_app=args.orca_app,
            orca_updater_idle_hours=args.orca_updater_idle_hours,
            orca_updater_abandoned_days=args.orca_updater_abandoned_days,
            brew_prune_days=args.brew_prune_days,
            worktree_idle_hours=args.worktree_idle_hours,
            daily_target_idle_hours=args.target_idle_hours,
        )
        return run_daily(config, run, now, args.dry_run)
    memory_config = None
    memory_config_error = None
    run_memory = (not args.no_memory) and (
        args.command == "status"
        or (args.command == "check" and ((not disk_simulated) or memory_simulated))
    )
    if run_memory:
        try:
            memory_config = load_memory_config(args.config_file, args.state_dir)
        except ConfigError as error:
            memory_config_error = str(error)

    board_config = args.board_config if args.board_config is not None else default_board_config()
    resolved_board = resolve_board_cli(args.board)
    board_cli = None if args.no_board else resolved_board
    if args.t3_notify and not args.interactive_notify:
        print(
            "disk-space-alert: --t3-notify is deprecated; use --interactive-notify instead.",
            file=sys.stderr,
        )
    interactive_enabled = bool(
        (args.interactive_notify or args.t3_notify) and not (args.no_interactive or args.no_t3)
    )
    interactive_project = args.interactive_project or args.t3_project or args.board_slug
    config = Config(
        volume=args.volume,
        low_gb=args.low_gb,
        critical_gb=args.critical_gb,
        state_dir=args.state_dir,
        interactive_notify=interactive_enabled,
        interactive_board=resolved_board if interactive_enabled else None,
        interactive_project=interactive_project,
        board=board_cli,
        board_slug=args.board_slug,
        board_config=board_config,
        osascript=None if args.no_notify else args.osascript,
        claude_tmp=claude_tmp,
        claude_projects=args.claude_projects,
        claude_sessions=args.claude_sessions,
        worktrees=worktrees,
        board_worktrees=board_worktrees,
        extra_worktree_roots=sweep_extra_worktree_roots,
        retention_roots=sweep_ret_roots,
        secret_excludes=secret_excludes,
        sweep_minutes=args.sweep_minutes,
        memory=memory_config,
    )
    if args.command == "check":
        run_disk = (not memory_simulated) or disk_simulated
        measure = (
            ((lambda: args.free_gb) if disk_simulated else (lambda: free_gb(config.volume)))
            if run_disk
            else None
        )
        memory_measure = None
        if run_memory and memory_config is not None:
            if memory_simulated:
                simulated_reading = MemoryReading(
                    swap_used_gb=args.swap_used_gb if args.swap_used_gb is not None else 0.0,
                    pressure_level=(
                        args.memory_pressure
                        if args.memory_pressure is not None
                        else MEMORY_PRESSURE_NORMAL
                    ),
                    swap_total_gb=args.swap_total_gb,
                )
                memory_measure = lambda: simulated_reading
            else:
                memory_measure = lambda: read_memory_reading(run)
        return run_check(
            config, run, measure, now,
            memory_measure=memory_measure,
            memory_config_error=memory_config_error,
            dry_run=dry_run,
        )
    if args.command == "test":
        return run_test(config, run, now)
    return run_status(config, run, memory_config_error=memory_config_error)


if __name__ == "__main__":
    sys.exit(main())
