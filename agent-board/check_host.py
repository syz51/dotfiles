#!/usr/bin/env python3
"""Preflight check for work-board review-judge and worker hosts.

Verifies the host tooling that headless `board watch` workers and review judges rely on:
  1. `gh` CLI authentication (`gh auth status`), plus file-backed `0600` `~/.config/gh/hosts.yml`
     token storage on macOS so headless SSH/`launchd` sessions do not fail on a locked Keychain.
  2. Global Git author identity (`user.name` and `user.email` in system/global git config) so
     bare `git commit` succeeds in managed worktrees without manual `-c` overrides.
  3. Global GitHub HTTPS Git credential helper (`gh auth git-credential` first for
     `https://github.com`, plus a non-interactive `GIT_TERMINAL_PROMPT=0 git credential fill`
     check) so plain `git push` over HTTPS authenticates without hanging for `Username`.
  4. `cargo-deny` version (`>= 0.19.0` by default) so RustSec CVSS:4.0 advisories parse cleanly.
  5. Local Postgres 17 reachability & version verification (default `127.0.0.1:54329`) for
     DB-backed test suites on macOS and Linux workers, or an explicit opt-out via
     `--skip-postgres` on hosts that do not run Postgres tests.

When invoked with `--doctor`, also runs opt-in unattended-host health probes:
  6. Tailscale node `KeyExpiry` detection (`tailscale status --json`) so unattended hosts
     do not silently drop off the tailnet when 180-day node keys expire.
  7. Linux `/tmp` RAM-backed `tmpfs` detection (`/proc/mounts`) to prevent large builds or
     agent scratch files in `/tmp` from exhausting RAM and triggering OOM kills.
  8. `MacBookPro15,1` Linux Intel RAPL PL1 cap verification (`<= 35 W` by default) to catch
     `thermald` power-limit drift.
  9. Leftover `.git/objects/pack/tmp_pack_*` scan across workspace git repositories without
     walking working trees or tripping on active `git` operations.
  10. Long-running (24h+ by default) orphan dev server detection via `ps`.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import math
import os
import re
import shlex
import shutil
import socket
import stat
import subprocess
import sys
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Callable, Optional, Sequence

DEFAULT_MIN_CARGO_DENY = (0, 19, 0)
DEFAULT_PG_HOST = "127.0.0.1"
DEFAULT_PG_PORT = 54329
DEFAULT_PG_USER = "kbrag"
DEFAULT_PG_DB = "kbrag"
DEFAULT_PG_MAJOR = 17
DEFAULT_RAPL_MAX_PL1_WATTS = 35.0
DEFAULT_RAPL_TARGET_PRODUCT = "MacBookPro15,1"
DEFAULT_TMP_PACK_MIN_AGE_HOURS = 1.0
DEFAULT_ORPHAN_MIN_AGE_HOURS = 24.0
DEFAULT_GIT_SCAN_MAX_DEPTH = 4

DEFAULT_PROC_MOUNTS_PATH = Path("/proc/mounts")
DEFAULT_DMI_PRODUCT_PATH = Path("/sys/class/dmi/id/product_name")
DEFAULT_RAPL_PL1_PATH = Path("/sys/class/powercap/intel-rapl:0/constraint_0_power_limit_uw")

SEMVER_RE = re.compile(r"\b(\d+)\.(\d+)\.(\d+)\b")
PG_VERSION_RE = re.compile(r"\b(\d+)(?:\.(\d+))?")
OAUTH_TOKEN_LINE_RE = re.compile(r"^\s*oauth_token\s*:\s*(\S+)\s*$")
RFC3339_RE = re.compile(
    r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$"
)
PS_ETIME_RE = re.compile(r"^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$")
MOUNT_OCTAL_ESCAPE_RE = re.compile(r"\\([0-7]{3})")
PYTHON_BIN_RE = re.compile(r"^python(?:\d+(?:\.\d+)?)?$")

GIT_SCAN_SKIP_DIRS = frozenset(
    {
        ".git",
        ".hg",
        ".svn",
        ".cargo",
        ".cache",
        ".Trash",
        ".venv",
        "venv",
        "node_modules",
        "target",
        "dist",
        "build",
        "__pycache__",
        "Library",
    }
)

JS_RUNTIMES = frozenset({"node", "nodejs", "bun", "deno", "tsx", "ts-node"})
JS_PKG_MANAGERS = frozenset({"npm", "pnpm", "yarn"})
JS_RUNNERS = frozenset({"npx", "bunx"})
ENV_WRAPPERS = frozenset({"env", "nohup", "caffeinate", "setsid"})
JS_RUNTIME_VALUE_FLAGS = frozenset(
    {"-r", "--require", "--loader", "--import", "--conditions", "-C", "--cwd", "--env-file", "-e", "--eval", "-p", "--print"}
)
JS_PM_VALUE_FLAGS = frozenset({"--prefix", "-C", "--dir", "--filter", "--cwd"})
JS_RUNNER_VALUE_FLAGS = frozenset({"-p", "--package"})
UV_RUN_VALUE_FLAGS = frozenset({"-p", "--python", "--with", "--directory", "--project", "--extra", "--group"})


@dataclass(frozen=True)
class CommandOutput:
    returncode: int
    stdout: str = ""
    stderr: str = ""


@dataclass(frozen=True)
class CheckResult:
    name: str
    ok: bool
    detail: str
    fix: str = ""
    skipped: bool = False


Runner = Callable[[Sequence[str]], CommandOutput]
WhichFn = Callable[[str], Optional[str]]
TcpProbeFn = Callable[[str, int, float], bool]
CredentialFillFn = Callable[[str], CommandOutput]

GITHUB_HTTPS_CREDENTIAL_KEYS = frozenset(
    {
        "credential.helper",
        "credential.https://.helper",
        "credential.github.com.helper",
        "credential.https://github.com.helper",
        "credential.https://github.com/.helper",
    }
)


def default_run(cmd: Sequence[str], timeout: float = 15.0) -> CommandOutput:
    try:
        proc = subprocess.run(
            list(cmd),
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        return CommandOutput(proc.returncode, proc.stdout, proc.stderr)
    except FileNotFoundError:
        return CommandOutput(127, "", f"{cmd[0]}: not found")
    except subprocess.TimeoutExpired:
        return CommandOutput(124, "", f"{cmd[0]}: timed out after {timeout:.0f}s")


def default_tcp_probe(host: str, port: int, timeout: float = 1.5) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def default_credential_fill(git_bin: str, timeout: float = 15.0) -> CommandOutput:
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    try:
        proc = subprocess.run(
            [git_bin, "credential", "fill"],
            input="protocol=https\nhost=github.com\n\n",
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
            env=env,
            cwd="/",
        )
        return CommandOutput(proc.returncode, proc.stdout, proc.stderr)
    except FileNotFoundError:
        return CommandOutput(127, "", f"{git_bin}: not found")
    except subprocess.TimeoutExpired:
        return CommandOutput(124, "", f"{git_bin} credential fill: timed out after {timeout:.0f}s")


def parse_semver(text: str) -> Optional[tuple[int, int, int]]:
    match = SEMVER_RE.search(text)
    if not match:
        return None
    return (int(match.group(1)), int(match.group(2)), int(match.group(3)))


def parse_pg_version(text: str) -> Optional[tuple[int, str]]:
    match = PG_VERSION_RE.search(text)
    if not match:
        return None
    major = int(match.group(1))
    version = f"{major}.{match.group(2)}" if match.group(2) is not None else str(major)
    return (major, version)


def format_semver(ver: tuple[int, int, int]) -> str:
    return f"{ver[0]}.{ver[1]}.{ver[2]}"


def _has_file_oauth_token(hosts_path: Path) -> bool:
    for line in hosts_path.read_text(encoding="utf-8", errors="replace").splitlines():
        if line.lstrip().startswith("#"):
            continue
        match = OAUTH_TOKEN_LINE_RE.match(line)
        if match:
            value = match.group(1).strip("'\"")
            if value and value != "~" and value.lower() != "null":
                return True
    return False


def _first_nonempty_line(*texts: str) -> str:
    for text in texts:
        for line in text.splitlines():
            stripped = line.strip()
            if stripped:
                return stripped
    return ""


def check_gh_auth(
    *,
    run: Runner = default_run,
    which: WhichFn = shutil.which,
    gh_hosts_path: Optional[Path] = None,
    require_file_token: bool = False,
) -> CheckResult:
    gh_bin = which("gh")
    if not gh_bin:
        return CheckResult(
            name="gh-auth",
            ok=False,
            detail="gh CLI not found on PATH",
            fix="Install GitHub CLI (`gh`) and run: gh auth login --hostname github.com --git-protocol ssh --insecure-storage --with-token",
        )

    res = run([gh_bin, "auth", "status"])
    if res.returncode != 0:
        summary = _first_nonempty_line(res.stderr, res.stdout) or f"exit {res.returncode}"
        return CheckResult(
            name="gh-auth",
            ok=False,
            detail=f"gh auth status failed ({summary})",
            fix="Re-authenticate with file-backed storage: gh auth login --hostname github.com --git-protocol ssh --insecure-storage --with-token",
        )

    if require_file_token:
        hosts_file = gh_hosts_path or (Path.home() / ".config" / "gh" / "hosts.yml")
        if not hosts_file.is_file():
            return CheckResult(
                name="gh-auth",
                ok=False,
                detail=f"gh authenticated via keyring only ({hosts_file} missing); headless launchd/SSH runs cannot unlock macOS Keychain",
                fix="Store a file-backed token with: gh auth login --hostname github.com --git-protocol ssh --insecure-storage --with-token",
            )
        if not _has_file_oauth_token(hosts_file):
            return CheckResult(
                name="gh-auth",
                ok=False,
                detail=f"{hosts_file} has no oauth_token (keyring-backed); headless launchd/SSH runs fail when macOS Keychain is locked",
                fix="Store a file-backed token with: gh auth login --hostname github.com --git-protocol ssh --insecure-storage --with-token",
            )
        mode = stat.S_IMODE(hosts_file.stat().st_mode)
        if mode & 0o077:
            return CheckResult(
                name="gh-auth",
                ok=False,
                detail=f"{hosts_file} mode is {mode:04o} (must not be group/world readable)",
                fix=f"chmod 600 {hosts_file}",
            )
        return CheckResult(
            name="gh-auth",
            ok=True,
            detail=f"gh authenticated with file-backed 0600 {hosts_file}",
        )

    return CheckResult(name="gh-auth", ok=True, detail="gh auth status succeeded")


def _parse_global_git_config(output: str) -> dict[str, str]:
    """Extract last-wins system/global keys from `git config --list --show-scope --includes`."""
    values: dict[str, str] = {}
    for raw_line in output.splitlines():
        scope, sep, rest = raw_line.partition("\t")
        if not sep or scope not in ("system", "global"):
            continue
        key, eq, val = rest.partition("=")
        if not eq:
            continue
        values[key.lower()] = val.strip()
    return values


def check_git_identity(
    *,
    run: Runner = default_run,
    which: WhichFn = shutil.which,
) -> CheckResult:
    fix = (
        'Configure global git identity in ~/.gitconfig: '
        'git config --file ~/.gitconfig user.name "<Your Name>" && '
        'git config --file ~/.gitconfig user.email "<your-email>"'
    )
    git_bin = which("git")
    if not git_bin:
        return CheckResult(
            name="git-identity",
            ok=False,
            detail="git not found on PATH",
            fix=f"Install git and {fix[0].lower()}{fix[1:]}",
        )

    res = run([git_bin, "config", "--list", "--show-scope", "--includes"])
    if res.returncode != 0:
        summary = _first_nonempty_line(res.stderr, res.stdout) or f"exit {res.returncode}"
        return CheckResult(
            name="git-identity",
            ok=False,
            detail=f"git config --list --show-scope --includes failed ({summary})",
            fix=fix,
        )

    values = _parse_global_git_config(res.stdout)
    missing = [key for key in ("user.name", "user.email") if not values.get(key)]
    if missing:
        return CheckResult(
            name="git-identity",
            ok=False,
            detail=f"global git {' and '.join(missing)} not configured (bare git commit fails in managed worktrees)",
            fix=fix,
        )

    return CheckResult(
        name="git-identity",
        ok=True,
        detail="global git user.name and user.email configured",
    )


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


def _is_gh_credential_helper(helper: str) -> bool:
    stripped = helper.strip()
    if not stripped.startswith("!"):
        return False
    try:
        tokens = shlex.split(stripped[1:])
    except ValueError:
        return False
    if len(tokens) < 3:
        return False
    return Path(tokens[0]).name == "gh" and tokens[1:3] == ["auth", "git-credential"]


def check_git_credential(
    *,
    run: Runner = default_run,
    which: WhichFn = shutil.which,
    credential_fill: CredentialFillFn = default_credential_fill,
) -> CheckResult:
    fix = (
        "Configure the GitHub HTTPS git credential helper in ~/.gitconfig: "
        'GIT_CONFIG_GLOBAL="$HOME/.gitconfig" gh auth setup-git --hostname github.com'
    )
    git_bin = which("git")
    if not git_bin:
        return CheckResult(
            name="git-credential",
            ok=False,
            detail="git not found on PATH",
            fix=f"Install git and {fix[0].lower()}{fix[1:]}",
        )

    res = run([git_bin, "config", "--list", "--show-scope", "--includes"])
    if res.returncode != 0:
        summary = _first_nonempty_line(res.stderr, res.stdout) or f"exit {res.returncode}"
        return CheckResult(
            name="git-credential",
            ok=False,
            detail=f"git config --list --show-scope --includes failed ({summary})",
            fix=fix,
        )

    helpers = _parse_github_https_credential_helpers(res.stdout)
    gh_helpers = [helper for helper in helpers if _is_gh_credential_helper(helper)]
    if not gh_helpers:
        if helpers:
            detail = (
                f"https://github.com uses global credential helper {helpers[0]!r} instead of "
                "gh auth git-credential (headless HTTPS git push can prompt or fail)"
            )
        else:
            detail = (
                "no global gh auth git-credential helper configured for https://github.com "
                "(plain git push over HTTPS hangs prompting for Username)"
            )
        return CheckResult(name="git-credential", ok=False, detail=detail, fix=fix)

    if not _is_gh_credential_helper(helpers[0]):
        return CheckResult(
            name="git-credential",
            ok=False,
            detail=(
                f"https://github.com inherits credential helper {helpers[0]!r} before "
                "gh auth git-credential (missing empty helper reset)"
            ),
            fix=fix,
        )

    fill_res = credential_fill(git_bin)
    if fill_res.returncode != 0:
        # Never read fill_res.stdout into diagnostics so partial tokens cannot leak.
        safe_stderr = "\n".join(
            line for line in fill_res.stderr.splitlines() if not line.lstrip().lower().startswith("password=")
        )
        summary = _first_nonempty_line(safe_stderr) or f"exit {fill_res.returncode}"
        return CheckResult(
            name="git-credential",
            ok=False,
            detail=f"non-interactive git credential fill for https://github.com failed ({summary})",
            fix=f"{fix} (and verify `gh auth status` succeeds)",
        )

    attrs: dict[str, str] = {}
    for line in fill_res.stdout.splitlines():
        key, eq, val = line.partition("=")
        if eq:
            attrs[key.strip().lower()] = val.strip()
    if not attrs.get("username") or not attrs.get("password"):
        return CheckResult(
            name="git-credential",
            ok=False,
            detail="non-interactive git credential fill for https://github.com returned incomplete credentials",
            fix=f"{fix} (and verify `gh auth status` succeeds)",
        )

    return CheckResult(
        name="git-credential",
        ok=True,
        detail="global GitHub HTTPS credential helper configured and non-interactive git credential fill succeeded",
    )


def check_cargo_deny(
    *,
    run: Runner = default_run,
    which: WhichFn = shutil.which,
    min_version: tuple[int, int, int] = DEFAULT_MIN_CARGO_DENY,
) -> CheckResult:
    bin_path = which("cargo-deny")
    if not bin_path:
        return CheckResult(
            name="cargo-deny",
            ok=False,
            detail="cargo-deny not found on PATH",
            fix=f"Install cargo-deny >= {format_semver(min_version)} (`brew install cargo-deny` or `cargo install --locked --force cargo-deny`)",
        )

    res = run([bin_path, "--version"])
    if res.returncode != 0:
        summary = _first_nonempty_line(res.stderr, res.stdout) or f"exit {res.returncode}"
        return CheckResult(
            name="cargo-deny",
            ok=False,
            detail=f"cargo-deny --version failed ({summary})",
            fix=f"Reinstall cargo-deny >= {format_semver(min_version)} (`cargo install --locked --force cargo-deny`)",
        )

    version = parse_semver(res.stdout or res.stderr)
    if version is None:
        raw = _first_nonempty_line(res.stdout, res.stderr) or "<empty>"
        return CheckResult(
            name="cargo-deny",
            ok=False,
            detail=f"could not parse cargo-deny version from {raw!r}",
            fix=f"Reinstall cargo-deny >= {format_semver(min_version)} (`cargo install --locked --force cargo-deny`)",
        )

    if version < min_version:
        return CheckResult(
            name="cargo-deny",
            ok=False,
            detail=f"cargo-deny {format_semver(version)} < {format_semver(min_version)} (lacks CVSS:4.0 RustSec advisory support)",
            fix=f"Upgrade cargo-deny to >= {format_semver(min_version)} (`brew upgrade cargo-deny` or `cargo install --locked --force cargo-deny`)",
        )

    return CheckResult(
        name="cargo-deny",
        ok=True,
        detail=f"cargo-deny {format_semver(version)} (>= {format_semver(min_version)})",
    )


def _postgres_unreachable_guidance(
    *,
    host: str,
    port: int,
    expected_major: Optional[int],
    platform: str,
    docker_bin: Optional[str],
    docker_denied: bool,
    docker_unavailable: bool,
    has_local_pg_bins: bool,
) -> tuple[str, str]:
    pg_major = expected_major or DEFAULT_PG_MAJOR
    is_linux = platform.startswith("linux")

    detail_suffix = ""
    if is_linux:
        if docker_denied and not has_local_pg_bins:
            detail_suffix = "; docker.sock permission denied and no local postgres/initdb binary on PATH"
        elif docker_denied:
            detail_suffix = "; docker.sock permission denied for current worker user"
        elif not docker_bin and not has_local_pg_bins:
            detail_suffix = "; neither docker nor local postgres/initdb binary found on PATH"

        if docker_denied:
            fix = (
                f"Provision a persistent host-managed PostgreSQL {pg_major} instance on {host}:{port} "
                f"(e.g. `docker run -d --name kb-rag-postgres --restart unless-stopped -p {host}:{port}:5432 postgres:{pg_major}-alpine` "
                f"or a local systemd PostgreSQL {pg_major} service) so unprivileged workers do not need /var/run/docker.sock access, "
                f"or pass --skip-postgres if this host does not run DB tests"
            )
        elif not docker_bin:
            fix = (
                f"Install/start a local PostgreSQL {pg_major} service on {host}:{port} "
                f"(or install Docker and run a persistent `postgres:{pg_major}-alpine` container bound to {host}:{port}), "
                f"or pass --skip-postgres if this host does not run DB tests"
            )
        elif docker_unavailable:
            fix = (
                f"Start the Docker daemon (`sudo systemctl enable --now docker`) and run a persistent "
                f"`postgres:{pg_major}-alpine` container on {host}:{port}, or start a local PostgreSQL {pg_major} service on {host}:{port}"
            )
        else:
            fix = (
                f"Start a persistent PostgreSQL {pg_major} container bound to {host}:{port} "
                f"(`docker compose up -d` or `docker run -d --name kb-rag-postgres --restart unless-stopped -p {host}:{port}:5432 postgres:{pg_major}-alpine`) "
                f"or start a local PostgreSQL {pg_major} service on {host}:{port}"
            )
        return detail_suffix, fix

    if not docker_bin:
        fix = (
            f"Install/start local Postgres {pg_major} on {host}:{port} (e.g. Postgres.app or Homebrew postgresql@{pg_major} LaunchAgent) "
            f"or install Docker/Colima and run `docker compose up -d`, or pass --skip-postgres if this host does not run DB tests"
        )
    elif docker_denied:
        fix = (
            f"Start a persistent local Postgres {pg_major} instance on {host}:{port} "
            f"(e.g. Postgres.app or Homebrew postgresql@{pg_major} LaunchAgent) so workers do not need Docker socket access"
        )
    elif docker_unavailable:
        fix = f"Start Docker/Colima daemon (`colima start`) or start native Postgres {pg_major} on {host}:{port}"
    else:
        fix = f"Start the Postgres {pg_major} service (`docker compose up -d`) or native Postgres {pg_major} on {host}:{port}"
    return detail_suffix, fix


def check_postgres(
    *,
    run: Runner = default_run,
    which: WhichFn = shutil.which,
    tcp_probe: TcpProbeFn = default_tcp_probe,
    host: str = DEFAULT_PG_HOST,
    port: int = DEFAULT_PG_PORT,
    user: str = DEFAULT_PG_USER,
    db: str = DEFAULT_PG_DB,
    expected_major: Optional[int] = DEFAULT_PG_MAJOR,
    platform: str = sys.platform,
    skip: bool = False,
) -> CheckResult:
    if skip:
        return CheckResult(
            name="postgres",
            ok=True,
            skipped=True,
            detail="skipped (--skip-postgres)",
        )

    pg_isready = which("pg_isready")
    via_pg_isready = False
    reachable = False
    if pg_isready:
        res = run([pg_isready, "-h", host, "-p", str(port), "-U", user, "-d", db])
        if res.returncode == 0:
            reachable = True
            via_pg_isready = True
    elif tcp_probe(host, port, 1.5):
        reachable = True

    if reachable:
        psql = which("psql")
        if psql:
            ver_res = run(
                [psql, "-h", host, "-p", str(port), "-U", user, "-d", db, "-w", "-Atc", "SHOW server_version;"]
            )
            if ver_res.returncode == 0:
                parsed = parse_pg_version(ver_res.stdout or ver_res.stderr)
                if parsed is not None:
                    major, ver_str = parsed
                    if expected_major is not None and major != expected_major:
                        return CheckResult(
                            name="postgres",
                            ok=False,
                            detail=f"Postgres {ver_str} at {host}:{port} does not match required PostgreSQL {expected_major}",
                            fix=(
                                f"Provision PostgreSQL {expected_major} on {host}:{port} "
                                f"(e.g. `postgres:{expected_major}-alpine` container or PostgreSQL {expected_major} service) "
                                f"or override with --pg-major"
                            ),
                        )
                    return CheckResult(
                        name="postgres",
                        ok=True,
                        detail=f"Postgres {ver_str} accepting connections at {host}:{port} (db={db}, user={user})",
                    )
            else:
                combined = f"{ver_res.stderr}\n{ver_res.stdout}".lower()
                if "does not exist" in combined or "password authentication failed" in combined:
                    summary = _first_nonempty_line(ver_res.stderr, ver_res.stdout) or f"exit {ver_res.returncode}"
                    return CheckResult(
                        name="postgres",
                        ok=False,
                        detail=f"Postgres at {host}:{port} rejected connection ({summary})",
                        fix=(
                            f"Verify credentials and provision role `{user}` / database `{db}` on PostgreSQL "
                            f"{expected_major or DEFAULT_PG_MAJOR} at {host}:{port}"
                        ),
                    )
                if "no password supplied" in combined or "fe_sendauth" in combined:
                    return CheckResult(
                        name="postgres",
                        ok=True,
                        detail=(
                            f"Postgres accepting connections at {host}:{port} "
                            f"(db={db}, user={user}; version unverified: psql auth required — configure 0600 ~/.pgpass or PGPASSWORD)"
                        ),
                    )

        if via_pg_isready:
            return CheckResult(
                name="postgres",
                ok=True,
                detail=f"Postgres accepting connections at {host}:{port} (db={db}, user={user})",
            )
        return CheckResult(
            name="postgres",
            ok=True,
            detail=f"Postgres TCP port reachable at {host}:{port} (pg_isready not on PATH)",
        )

    docker_bin = which("docker")
    docker_denied = False
    docker_unavailable = False
    if docker_bin:
        docker_info = run([docker_bin, "info"])
        if docker_info.returncode != 0:
            err_lower = f"{docker_info.stderr}\n{docker_info.stdout}".lower()
            if "permission denied" in err_lower:
                docker_denied = True
            else:
                docker_unavailable = True

    has_local_pg_bins = bool(which("postgres") and which("initdb"))
    detail_suffix, fix = _postgres_unreachable_guidance(
        host=host,
        port=port,
        expected_major=expected_major,
        platform=platform,
        docker_bin=docker_bin,
        docker_denied=docker_denied,
        docker_unavailable=docker_unavailable,
        has_local_pg_bins=has_local_pg_bins,
    )

    return CheckResult(
        name="postgres",
        ok=False,
        detail=f"Postgres not reachable at {host}:{port} (db={db}, user={user}){detail_suffix}",
        fix=fix,
    )


def _parse_rfc3339(value: str) -> Optional[datetime]:
    match = RFC3339_RE.fullmatch(value.strip())
    if not match:
        return None
    base, frac, tz = match.groups()
    if frac:
        frac = frac[:6].ljust(6, "0")
        iso = f"{base}.{frac}{'+00:00' if tz == 'Z' else tz}"
    else:
        iso = f"{base}{'+00:00' if tz == 'Z' else tz}"
    try:
        return datetime.fromisoformat(iso).astimezone(timezone.utc)
    except ValueError:
        return None


def _decode_mount_field(value: str) -> str:
    return MOUNT_OCTAL_ESCAPE_RE.sub(lambda m: chr(int(m.group(1), 8)), value)


def _format_bytes(size: int) -> str:
    units = ("B", "KiB", "MiB", "GiB", "TiB")
    val = float(max(0, size))
    for unit in units:
        if val < 1024.0 or unit == units[-1]:
            if unit == "B":
                return f"{int(val)} B"
            return f"{val:.1f} {unit}"
        val /= 1024.0
    return f"{size} B"


def _format_duration(seconds: float) -> str:
    total = max(0, int(seconds))
    days, rem = divmod(total, 86400)
    hours, rem = divmod(rem, 3600)
    minutes = rem // 60
    if days > 0:
        return f"{days}d {hours}h"
    if hours > 0:
        return f"{hours}h {minutes}m"
    return f"{minutes}m"


def parse_ps_etime(value: str) -> Optional[int]:
    match = PS_ETIME_RE.fullmatch(value.strip())
    if not match:
        return None
    days_s, hours_s, mins_s, secs_s = match.groups()
    days = int(days_s) if days_s is not None else 0
    hours = int(hours_s) if hours_s is not None else 0
    mins = int(mins_s)
    secs = int(secs_s)
    return days * 86400 + hours * 3600 + mins * 60 + secs


def check_tailscale_key_expiry(
    *,
    run: Runner = default_run,
    which: WhichFn = shutil.which,
    now: Optional[datetime] = None,
) -> CheckResult:
    fix = (
        "Disable key expiry for this machine in the Tailscale Admin Console "
        "(https://login.tailscale.com/admin/machines -> Disable key expiry)"
    )
    tailscale_bin = which("tailscale")
    if not tailscale_bin:
        return CheckResult(
            name="tailscale-key-expiry",
            ok=True,
            skipped=True,
            detail="skipped (tailscale CLI not found on PATH)",
        )

    res = run([tailscale_bin, "status", "--json"])
    if res.returncode != 0:
        summary = _first_nonempty_line(res.stderr, res.stdout) or f"exit {res.returncode}"
        return CheckResult(
            name="tailscale-key-expiry",
            ok=False,
            detail=f"tailscale status --json failed ({summary})",
            fix="Ensure tailscaled is running and authenticated (`tailscale status` / `sudo tailscale up`)",
        )

    try:
        payload = json.loads(res.stdout)
    except json.JSONDecodeError as exc:
        return CheckResult(
            name="tailscale-key-expiry",
            ok=False,
            detail=f"could not parse tailscale status --json output ({exc.msg})",
            fix="Check `tailscale status --json` output and ensure tailscaled is healthy",
        )

    if not isinstance(payload, dict):
        return CheckResult(
            name="tailscale-key-expiry",
            ok=False,
            detail="unexpected tailscale status --json payload (expected JSON object)",
            fix="Check `tailscale status --json` output and ensure tailscaled is healthy",
        )

    backend_state = payload.get("BackendState")
    if isinstance(backend_state, str) and backend_state and backend_state != "Running":
        return CheckResult(
            name="tailscale-key-expiry",
            ok=False,
            detail=f"Tailscale backend state is {backend_state!r} (expected 'Running')",
            fix="Start and authenticate Tailscale (`sudo tailscale up`)",
        )

    self_info = payload.get("Self")
    if not isinstance(self_info, dict):
        return CheckResult(
            name="tailscale-key-expiry",
            ok=False,
            detail="tailscale status --json missing Self node information",
            fix="Check `tailscale status` and ensure this host is logged into the tailnet",
        )

    raw_expiry = self_info.get("KeyExpiry")
    if raw_expiry is None or raw_expiry == "":
        return CheckResult(
            name="tailscale-key-expiry",
            ok=True,
            detail="Tailscale key expiry disabled (never expires)",
        )

    if not isinstance(raw_expiry, str):
        return CheckResult(
            name="tailscale-key-expiry",
            ok=False,
            detail=f"Tailscale KeyExpiry is set ({raw_expiry!r}); disable key expiry for unattended hosts",
            fix=fix,
        )

    parsed_expiry = _parse_rfc3339(raw_expiry)
    if parsed_expiry is not None:
        if parsed_expiry.year <= 1:
            return CheckResult(
                name="tailscale-key-expiry",
                ok=True,
                detail="Tailscale key expiry disabled (never expires)",
            )
        current_utc = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
        delta_seconds = (parsed_expiry - current_utc).total_seconds()
        if delta_seconds <= 0:
            days_ago = int(abs(delta_seconds) // 86400)
            return CheckResult(
                name="tailscale-key-expiry",
                ok=False,
                detail=(
                    f"Tailscale node key expired on {raw_expiry} ({days_ago}d ago); "
                    "unattended host can lose tailnet access"
                ),
                fix=f"Re-authenticate with `sudo tailscale up` and then {fix[0].lower()}{fix[1:]}",
            )
        days_left = int(delta_seconds // 86400)
        return CheckResult(
            name="tailscale-key-expiry",
            ok=False,
            detail=(
                f"Tailscale node key expires on {raw_expiry} (in {days_left}d); "
                "disable key expiry for unattended hosts"
            ),
            fix=fix,
        )

    return CheckResult(
        name="tailscale-key-expiry",
        ok=False,
        detail=f"Tailscale KeyExpiry is set ({raw_expiry!r}); disable key expiry for unattended hosts",
        fix=fix,
    )


def check_linux_tmp_tmpfs(
    *,
    platform: str = sys.platform,
    mounts_path: Path = DEFAULT_PROC_MOUNTS_PATH,
) -> CheckResult:
    if not platform.startswith("linux"):
        return CheckResult(
            name="tmp-tmpfs",
            ok=True,
            skipped=True,
            detail=f"skipped (Linux-only check; platform={platform})",
        )

    try:
        content = mounts_path.read_text(encoding="utf-8", errors="replace")
    except OSError as exc:
        return CheckResult(
            name="tmp-tmpfs",
            ok=False,
            detail=f"could not read {mounts_path} ({exc})",
            fix="Verify /proc is mounted and inspect `findmnt /tmp`",
        )

    tmp_fstype: Optional[str] = None
    root_fstype: Optional[str] = None
    for line in content.splitlines():
        fields = line.split()
        if len(fields) < 3:
            continue
        target = _decode_mount_field(fields[1])
        fstype = fields[2]
        if target == "/tmp":
            tmp_fstype = fstype
        elif target == "/":
            root_fstype = fstype

    effective_fstype = tmp_fstype if tmp_fstype is not None else root_fstype
    if effective_fstype == "tmpfs":
        return CheckResult(
            name="tmp-tmpfs",
            ok=False,
            detail="/tmp is mounted as RAM-backed tmpfs (large builds/artifacts in /tmp can exhaust RAM and trigger OOM)",
            fix="Mask systemd tmp.mount so /tmp uses root disk storage: sudo systemctl mask tmp.mount && sudo reboot",
        )

    if tmp_fstype is not None:
        return CheckResult(
            name="tmp-tmpfs",
            ok=True,
            detail=f"/tmp is disk-backed ({tmp_fstype})",
        )
    if root_fstype is not None:
        return CheckResult(
            name="tmp-tmpfs",
            ok=True,
            detail=f"/tmp uses root filesystem ({root_fstype}, not tmpfs)",
        )
    return CheckResult(
        name="tmp-tmpfs",
        ok=True,
        detail="/tmp is not mounted as tmpfs",
    )


def check_rapl_pl1_cap(
    *,
    platform: str = sys.platform,
    dmi_product_path: Path = DEFAULT_DMI_PRODUCT_PATH,
    rapl_pl1_path: Path = DEFAULT_RAPL_PL1_PATH,
    max_watts: float = DEFAULT_RAPL_MAX_PL1_WATTS,
    target_product: str = DEFAULT_RAPL_TARGET_PRODUCT,
) -> CheckResult:
    if not platform.startswith("linux"):
        return CheckResult(
            name="rapl-pl1-cap",
            ok=True,
            skipped=True,
            detail=f"skipped (Linux-only check; platform={platform})",
        )

    try:
        product = dmi_product_path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return CheckResult(
            name="rapl-pl1-cap",
            ok=True,
            skipped=True,
            detail=f"skipped ({dmi_product_path} unavailable)",
        )

    if product != target_product:
        return CheckResult(
            name="rapl-pl1-cap",
            ok=True,
            skipped=True,
            detail=f"skipped (host product {product!r} != {target_product!r})",
        )

    try:
        raw_uw = rapl_pl1_path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError as exc:
        return CheckResult(
            name="rapl-pl1-cap",
            ok=False,
            detail=f"{target_product} detected but could not read {rapl_pl1_path} ({exc})",
            fix=f"Ensure intel_rapl_msr is loaded and {rapl_pl1_path} is readable",
        )

    try:
        uw = int(raw_uw)
    except ValueError:
        return CheckResult(
            name="rapl-pl1-cap",
            ok=False,
            detail=f"{target_product} RAPL PL1 value in {rapl_pl1_path} is not an integer ({raw_uw!r})",
            fix=f"Inspect {rapl_pl1_path} and verify the intel-rapl-cap / thermald configuration",
        )

    if uw <= 0:
        return CheckResult(
            name="rapl-pl1-cap",
            ok=False,
            detail=f"{target_product} RAPL PL1 value in {rapl_pl1_path} is non-positive ({uw} uW)",
            fix=f"Inspect {rapl_pl1_path} and verify the intel-rapl-cap / thermald configuration",
        )

    max_uw = int(round(max_watts * 1_000_000))
    watts = uw / 1_000_000.0
    if uw > max_uw:
        return CheckResult(
            name="rapl-pl1-cap",
            ok=False,
            detail=f"{target_product} Intel RAPL PL1 is {watts:.1f} W (> {max_watts:g} W cap; thermald drift risk)",
            fix=(
                f"Cap PL1 to {max_watts:g} W (`echo {max_uw} | sudo tee {rapl_pl1_path}`) "
                "and verify the persistent intel-rapl-cap / thermald configuration"
            ),
        )

    return CheckResult(
        name="rapl-pl1-cap",
        ok=True,
        detail=f"{target_product} Intel RAPL PL1 is {watts:.1f} W (<= {max_watts:g} W cap)",
    )


def default_git_scan_roots(home: Optional[Path] = None) -> list[Path]:
    base = home or Path.home()
    candidates = [
        base / ".local" / "share" / "agent-board" / "worktrees",
        base / ".local" / "share" / "agent-board" / "cache",
        base / "Developer",
        base / "Projects",
        base / "Work",
        base / "repos",
        base / "workspace",
        base / "code",
        base / "src",
    ]
    return [path for path in candidates if path.is_dir()]


def _resolve_worktree_pack_dir(git_file: Path) -> Optional[Path]:
    try:
        first_line = git_file.read_text(encoding="utf-8", errors="replace").splitlines()[0].strip()
    except (OSError, IndexError):
        return None
    prefix = "gitdir:"
    if not first_line.lower().startswith(prefix):
        return None
    raw_gitdir = first_line[len(prefix) :].strip()
    if not raw_gitdir:
        return None
    gitdir = Path(raw_gitdir)
    if not gitdir.is_absolute():
        gitdir = (git_file.parent / gitdir).resolve()
    commondir_file = gitdir / "commondir"
    if commondir_file.is_file():
        try:
            raw_common = commondir_file.read_text(encoding="utf-8", errors="replace").strip()
        except OSError:
            raw_common = ""
        if raw_common:
            common_path = Path(raw_common)
            if not common_path.is_absolute():
                common_path = (gitdir / common_path).resolve()
            pack_dir = common_path / "objects" / "pack"
            if pack_dir.is_dir():
                return pack_dir
    pack_dir = gitdir / "objects" / "pack"
    if pack_dir.is_dir():
        return pack_dir
    return None


def _discover_git_pack_dirs(roots: Sequence[Path], max_depth: int = DEFAULT_GIT_SCAN_MAX_DEPTH) -> list[Path]:
    pack_dirs: list[Path] = []
    seen_pack_realpaths: set[str] = set()
    visited_dirs: set[str] = set()

    def add_pack_dir(candidate: Path) -> None:
        if not candidate.is_dir():
            return
        try:
            real = os.path.realpath(candidate)
        except OSError:
            return
        if real not in seen_pack_realpaths:
            seen_pack_realpaths.add(real)
            pack_dirs.append(Path(real))

    stack: list[tuple[Path, int]] = [(root, 0) for root in roots if root.is_dir()]
    while stack:
        current, depth = stack.pop()
        try:
            real_cur = os.path.realpath(current)
        except OSError:
            continue
        if real_cur in visited_dirs:
            continue
        visited_dirs.add(real_cur)

        git_entry = current / ".git"
        try:
            if git_entry.is_dir():
                add_pack_dir(git_entry / "objects" / "pack")
                # Never walk inside a repository's working tree.
                continue
            if git_entry.is_file():
                worktree_pack = _resolve_worktree_pack_dir(git_entry)
                if worktree_pack is not None:
                    add_pack_dir(worktree_pack)
                # Never walk inside a worktree's working tree.
                continue
            if (current / "HEAD").is_file() and (current / "objects" / "pack").is_dir():
                add_pack_dir(current / "objects" / "pack")
                continue
        except OSError:
            continue

        if depth >= max_depth:
            continue

        try:
            with os.scandir(current) as entries:
                subdirs: list[Path] = []
                for entry in entries:
                    if entry.name in GIT_SCAN_SKIP_DIRS:
                        continue
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            subdirs.append(Path(entry.path))
                    except OSError:
                        continue
        except OSError:
            continue

        for subdir in sorted(subdirs, reverse=True):
            stack.append((subdir, depth + 1))

    return pack_dirs


def check_git_tmp_packs(
    *,
    scan_roots: Optional[Sequence[Path]] = None,
    min_age_seconds: float = DEFAULT_TMP_PACK_MIN_AGE_HOURS * 3600.0,
    now_ts: Optional[float] = None,
    max_depth: int = DEFAULT_GIT_SCAN_MAX_DEPTH,
) -> CheckResult:
    roots = list(scan_roots) if scan_roots is not None else default_git_scan_roots()
    existing_roots = [root for root in roots if root.is_dir()]
    if not existing_roots:
        return CheckResult(
            name="git-tmp-packs",
            ok=True,
            skipped=True,
            detail="skipped (no git workspace roots found to scan)",
        )

    pack_dirs = _discover_git_pack_dirs(existing_roots, max_depth=max_depth)
    current_ts = time.time() if now_ts is None else now_ts
    leaks: list[tuple[Path, int, float]] = []

    for pack_dir in pack_dirs:
        try:
            with os.scandir(pack_dir) as entries:
                for entry in entries:
                    if not entry.name.startswith("tmp_pack_"):
                        continue
                    try:
                        st = entry.stat(follow_symlinks=False)
                    except OSError:
                        # Git may rename or remove a live tmp_pack_* mid-scan.
                        continue
                    if not stat.S_ISREG(st.st_mode):
                        continue
                    age = max(0.0, current_ts - st.st_mtime)
                    if age >= min_age_seconds:
                        leaks.append((Path(entry.path), st.st_size, age))
        except OSError:
            continue

    if leaks:
        leaks.sort(key=lambda item: (-item[1], str(item[0])))
        total_bytes = sum(size for _, size, _ in leaks)
        sample_items = [
            f"{path} ({_format_bytes(size)}, {_format_duration(age)} old)"
            for path, size, age in leaks[:3]
        ]
        if len(leaks) > 3:
            sample_items.append(f"+{len(leaks) - 3} more")
        return CheckResult(
            name="git-tmp-packs",
            ok=False,
            detail=(
                f"found {len(leaks)} leftover git tmp_pack_* file(s) "
                f"({_format_bytes(total_bytes)}) across {len(pack_dirs)} pack dir(s): "
                + "; ".join(sample_items)
            ),
            fix="Verify no git fetch/gc/repack is running, then remove the stale .git/objects/pack/tmp_pack_* files",
        )

    return CheckResult(
        name="git-tmp-packs",
        ok=True,
        detail=f"no leftover git tmp_pack_* files across {len(pack_dirs)} repo pack dir(s)",
    )


def _strip_env_wrappers(tokens: Sequence[str]) -> list[str]:
    idx = 0
    total = len(tokens)
    while idx < total:
        tok = tokens[idx]
        base = Path(tok.lstrip("-")).name.lower()
        if base in ENV_WRAPPERS:
            idx += 1
            while idx < total and tokens[idx].startswith("-"):
                idx += 1
            continue
        if "=" in tok and not tok.startswith(("=", "/", ".", "-")):
            key = tok.split("=", 1)[0]
            if key and (key[0].isalpha() or key[0] == "_") and all(ch.isalnum() or ch == "_" for ch in key):
                idx += 1
                continue
        break
    return list(tokens[idx:])


def _first_positional(args: Sequence[str], value_flags: frozenset[str] = frozenset()) -> Optional[tuple[int, str]]:
    idx = 0
    while idx < len(args):
        tok = args[idx]
        if tok == "--":
            if idx + 1 < len(args):
                return (idx + 1, args[idx + 1])
            return None
        if tok.startswith("-"):
            if tok in value_flags:
                idx += 2
            else:
                idx += 1
            continue
        return (idx, tok)
    return None


def _match_direct_dev_tool(tool: str, rest: Sequence[str]) -> Optional[str]:
    pos = _first_positional(rest)
    subcmd = pos[1].lower() if pos is not None else ""

    if tool == "vite":
        if subcmd in ("build", "optimize"):
            return None
        return "vite"
    if tool == "webpack-dev-server":
        return "webpack-dev-server"
    if tool == "webpack":
        return "webpack serve" if subcmd == "serve" else None
    if tool == "next":
        return "next dev" if subcmd == "dev" else None
    if tool == "nuxt":
        return "nuxt dev" if subcmd == "dev" else None
    if tool == "astro":
        return "astro dev" if subcmd == "dev" else None
    if tool in ("svelte-kit", "sveltekit"):
        return "svelte-kit dev" if subcmd == "dev" else None
    if tool == "start-storybook":
        return "storybook"
    if tool == "storybook":
        return "storybook" if subcmd in ("dev", "start") else None
    if tool == "esbuild":
        if any(arg == "--serve" or arg.startswith("--serve=") for arg in rest):
            return "esbuild --serve"
        return None
    if tool == "parcel":
        return None if subcmd == "build" else "parcel"
    if tool == "wrangler":
        return "wrangler dev" if subcmd == "dev" else None
    if tool == "trunk":
        return "trunk serve" if subcmd == "serve" else None
    if tool == "hugo":
        return "hugo server" if subcmd in ("server", "serve") else None
    if tool == "mkdocs":
        return "mkdocs serve" if subcmd == "serve" else None
    if tool == "jekyll":
        return "jekyll serve" if subcmd in ("serve", "s") else None
    if tool == "uvicorn":
        return "uvicorn --reload" if "--reload" in rest else None
    if tool == "flask":
        flask_pos = _first_positional(rest, frozenset({"-A", "--app", "-e", "--env-file"}))
        return "flask run" if flask_pos is not None and flask_pos[1].lower() == "run" else None
    if tool in ("live-server", "http-server"):
        return tool
    if tool == "react-scripts":
        return "react-scripts start" if subcmd == "start" else None
    if tool == "expo":
        return "expo start" if subcmd == "start" else None
    if tool == "remix":
        return "remix dev" if subcmd in ("dev", "vite:dev") else None
    return None


def _tool_name_from_script(script_token: str) -> str:
    name = Path(script_token).name.lower()
    for suffix in (".mjs", ".cjs", ".js", ".ts", ".py"):
        if name.endswith(suffix):
            return name[: -len(suffix)]
    return name


def _match_dev_server_tokens(raw_tokens: Sequence[str], depth: int = 0) -> Optional[str]:
    if depth > 4:
        return None
    tokens = _strip_env_wrappers(raw_tokens)
    if not tokens:
        return None

    exe = Path(tokens[0].lstrip("-")).name.lower()
    rest = tokens[1:]

    direct = _match_direct_dev_tool(exe, rest)
    if direct is not None:
        return direct

    if exe in JS_RUNNERS:
        pos = _first_positional(rest, JS_RUNNER_VALUE_FLAGS)
        if pos is None:
            return None
        return _match_dev_server_tokens(rest[pos[0] :], depth + 1)

    if exe in JS_PKG_MANAGERS:
        pos = _first_positional(rest, JS_PM_VALUE_FLAGS)
        if pos is None:
            return None
        sub = pos[1].lower()
        tail = rest[pos[0] + 1 :]
        if sub == "dev" and exe in ("pnpm", "yarn"):
            return f"{exe} dev"
        if sub == "run":
            script_pos = _first_positional(tail, JS_PM_VALUE_FLAGS)
            if script_pos is not None and script_pos[1].lower() == "dev":
                return f"{exe} run dev"
        if sub == "exec" and tail:
            return _match_dev_server_tokens(tail, depth + 1)
        return None

    if exe in JS_RUNTIMES:
        if exe == "bun":
            if "--hot" in rest:
                return "bun --hot"
            pos = _first_positional(rest, JS_RUNTIME_VALUE_FLAGS)
            if pos is not None:
                first = pos[1].lower()
                tail = rest[pos[0] + 1 :]
                if first == "dev":
                    return "bun dev"
                if first == "run":
                    script_pos = _first_positional(tail, JS_PM_VALUE_FLAGS)
                    if script_pos is not None and script_pos[1].lower() == "dev":
                        return "bun run dev"
                if first == "x" and tail:
                    return _match_dev_server_tokens(tail, depth + 1)
        pos = _first_positional(rest, JS_RUNTIME_VALUE_FLAGS)
        if pos is None:
            return None
        script_tool = _tool_name_from_script(pos[1])
        return _match_direct_dev_tool(script_tool, rest[pos[0] + 1 :])

    if exe == "uv":
        pos = _first_positional(rest)
        if pos is not None and pos[1].lower() == "run":
            cmd_pos = _first_positional(rest[pos[0] + 1 :], UV_RUN_VALUE_FLAGS)
            if cmd_pos is not None:
                return _match_dev_server_tokens(rest[pos[0] + 1 + cmd_pos[0] :], depth + 1)
        return None

    if PYTHON_BIN_RE.fullmatch(exe):
        idx = 0
        while idx < len(rest):
            tok = rest[idx]
            if tok == "-m" and idx + 1 < len(rest):
                mod = rest[idx + 1].lower()
                mod_rest = rest[idx + 2 :]
                if mod == "http.server":
                    return "python -m http.server"
                return _match_direct_dev_tool(mod, mod_rest)
            if tok in ("-c", "-W", "-X") and idx + 1 < len(rest):
                if tok == "-c":
                    return None
                idx += 2
                continue
            if tok.startswith("-"):
                idx += 1
                continue
            script_name = Path(tok).name.lower()
            script_rest = rest[idx + 1 :]
            if script_name == "manage.py" and any(arg.lower() == "runserver" for arg in script_rest):
                return "django runserver"
            return _match_direct_dev_tool(_tool_name_from_script(tok), script_rest)
        return None

    return None


def match_dev_server_command(args_str: str) -> Optional[str]:
    stripped = args_str.strip()
    if not stripped:
        return None
    try:
        tokens = shlex.split(stripped)
    except ValueError:
        tokens = stripped.split()
    return _match_dev_server_tokens(tokens)


def check_orphan_dev_servers(
    *,
    run: Runner = default_run,
    which: WhichFn = shutil.which,
    min_age_seconds: float = DEFAULT_ORPHAN_MIN_AGE_HOURS * 3600.0,
    self_pid: Optional[int] = None,
) -> CheckResult:
    ps_bin = which("ps")
    if not ps_bin:
        return CheckResult(
            name="orphan-dev-servers",
            ok=True,
            skipped=True,
            detail="skipped (ps not found on PATH)",
        )

    res = run([ps_bin, "-eo", "pid=,ppid=,etime=,args="])
    if res.returncode != 0:
        summary = _first_nonempty_line(res.stderr, res.stdout) or f"exit {res.returncode}"
        return CheckResult(
            name="orphan-dev-servers",
            ok=False,
            detail=f"ps command failed ({summary})",
            fix="Inspect long-running dev servers manually with `ps -eo pid,ppid,etime,args`",
        )

    current_pid = os.getpid() if self_pid is None else self_pid
    orphans: list[tuple[int, int, str, str]] = []

    for line in res.stdout.splitlines():
        parts = line.strip().split(None, 3)
        if len(parts) < 4:
            continue
        pid_s, ppid_s, etime_s, args_s = parts
        try:
            pid = int(pid_s)
            ppid = int(ppid_s)
        except ValueError:
            continue
        if pid == current_pid or ppid == current_pid:
            continue
        age_seconds = parse_ps_etime(etime_s)
        if age_seconds is None or age_seconds < min_age_seconds:
            continue
        label = match_dev_server_command(args_s)
        if label is not None:
            orphans.append((pid, age_seconds, label, args_s))

    min_hours = min_age_seconds / 3600.0
    if orphans:
        orphans.sort(key=lambda item: (-item[1], item[0]))
        summaries = [
            f"pid {pid} ({label}, {_format_duration(age)})"
            for pid, age, label, _ in orphans[:4]
        ]
        if len(orphans) > 4:
            summaries.append(f"+{len(orphans) - 4} more")
        pids_str = " ".join(str(pid) for pid, _, _, _ in orphans)
        return CheckResult(
            name="orphan-dev-servers",
            ok=False,
            detail=(
                f"found {len(orphans)} dev server process(es) running >= {min_hours:g}h: "
                + "; ".join(summaries)
            ),
            fix=f"Verify these dev servers are no longer needed and stop them: kill {pids_str}",
        )

    return CheckResult(
        name="orphan-dev-servers",
        ok=True,
        detail=f"no dev server processes running >= {min_hours:g}h",
    )


def run_checks(
    *,
    run: Runner = default_run,
    which: WhichFn = shutil.which,
    tcp_probe: TcpProbeFn = default_tcp_probe,
    credential_fill: CredentialFillFn = default_credential_fill,
    gh_hosts_path: Optional[Path] = None,
    require_gh_file_token: bool = False,
    min_cargo_deny: tuple[int, int, int] = DEFAULT_MIN_CARGO_DENY,
    pg_host: str = DEFAULT_PG_HOST,
    pg_port: int = DEFAULT_PG_PORT,
    pg_user: str = DEFAULT_PG_USER,
    pg_db: str = DEFAULT_PG_DB,
    pg_major: Optional[int] = DEFAULT_PG_MAJOR,
    platform: str = sys.platform,
    skip_postgres: bool = False,
    doctor: bool = False,
    mounts_path: Path = DEFAULT_PROC_MOUNTS_PATH,
    dmi_product_path: Path = DEFAULT_DMI_PRODUCT_PATH,
    rapl_pl1_path: Path = DEFAULT_RAPL_PL1_PATH,
    rapl_max_watts: float = DEFAULT_RAPL_MAX_PL1_WATTS,
    git_scan_roots: Optional[Sequence[Path]] = None,
    tmp_pack_min_age_seconds: float = DEFAULT_TMP_PACK_MIN_AGE_HOURS * 3600.0,
    orphan_min_age_seconds: float = DEFAULT_ORPHAN_MIN_AGE_HOURS * 3600.0,
    now: Optional[datetime] = None,
    now_ts: Optional[float] = None,
    self_pid: Optional[int] = None,
) -> list[CheckResult]:
    results = [
        check_gh_auth(
            run=run,
            which=which,
            gh_hosts_path=gh_hosts_path,
            require_file_token=require_gh_file_token,
        ),
        check_git_identity(run=run, which=which),
        check_git_credential(run=run, which=which, credential_fill=credential_fill),
        check_cargo_deny(run=run, which=which, min_version=min_cargo_deny),
        check_postgres(
            run=run,
            which=which,
            tcp_probe=tcp_probe,
            host=pg_host,
            port=pg_port,
            user=pg_user,
            db=pg_db,
            expected_major=pg_major,
            platform=platform,
            skip=skip_postgres,
        ),
    ]
    if doctor:
        results.extend(
            [
                check_tailscale_key_expiry(run=run, which=which, now=now),
                check_linux_tmp_tmpfs(platform=platform, mounts_path=mounts_path),
                check_rapl_pl1_cap(
                    platform=platform,
                    dmi_product_path=dmi_product_path,
                    rapl_pl1_path=rapl_pl1_path,
                    max_watts=rapl_max_watts,
                ),
                check_git_tmp_packs(
                    scan_roots=git_scan_roots,
                    min_age_seconds=tmp_pack_min_age_seconds,
                    now_ts=now_ts,
                ),
                check_orphan_dev_servers(
                    run=run,
                    which=which,
                    min_age_seconds=orphan_min_age_seconds,
                    self_pid=self_pid,
                ),
            ]
        )
    return results


def _parse_version_arg(value: str) -> tuple[int, int, int]:
    if not re.fullmatch(r"\d+\.\d+\.\d+", value.strip()):
        raise argparse.ArgumentTypeError(f"expected MAJOR.MINOR.PATCH version, got {value!r}")
    parsed = parse_semver(value)
    assert parsed is not None
    return parsed


def _parse_port_arg(value: str) -> int:
    try:
        port = int(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"invalid port {value!r}") from exc
    if not (1 <= port <= 65535):
        raise argparse.ArgumentTypeError(f"port must be between 1 and 65535, got {port}")
    return port


def _parse_pg_major_arg(value: str) -> int:
    try:
        major = int(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"invalid Postgres major version {value!r}") from exc
    if major < 0:
        raise argparse.ArgumentTypeError(f"Postgres major version must be >= 0, got {major}")
    return major


def _parse_positive_float_arg(value: str) -> float:
    try:
        parsed = float(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"invalid number {value!r}") from exc
    if not math.isfinite(parsed) or parsed <= 0:
        raise argparse.ArgumentTypeError(f"value must be a finite number > 0, got {value!r}")
    return parsed


def _parse_nonnegative_float_arg(value: str) -> float:
    try:
        parsed = float(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(f"invalid number {value!r}") from exc
    if not math.isfinite(parsed) or parsed < 0:
        raise argparse.ArgumentTypeError(f"value must be a finite number >= 0, got {value!r}")
    return parsed


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Verify work-board review-judge / worker host tooling (gh auth, git identity, git credential helper, cargo-deny, Postgres 17) and optional --doctor unattended-host probes."
    )
    parser.add_argument(
        "--min-cargo-deny",
        type=_parse_version_arg,
        default=DEFAULT_MIN_CARGO_DENY,
        help=f"Minimum required cargo-deny version (default: {format_semver(DEFAULT_MIN_CARGO_DENY)})",
    )
    parser.add_argument(
        "--pg-host",
        default=os.environ.get("KB_RAG_PG_HOST", DEFAULT_PG_HOST),
        help=f"Postgres host to probe (default: {DEFAULT_PG_HOST})",
    )
    parser.add_argument(
        "--pg-port",
        type=_parse_port_arg,
        default=int(os.environ.get("KB_RAG_PG_PORT", str(DEFAULT_PG_PORT))),
        help=f"Postgres port to probe (default: {DEFAULT_PG_PORT})",
    )
    parser.add_argument(
        "--pg-user",
        default=os.environ.get("KB_RAG_PG_USER", DEFAULT_PG_USER),
        help=f"Postgres user for pg_isready (default: {DEFAULT_PG_USER})",
    )
    parser.add_argument(
        "--pg-db",
        default=os.environ.get("KB_RAG_PG_DB", DEFAULT_PG_DB),
        help=f"Postgres database for pg_isready (default: {DEFAULT_PG_DB})",
    )
    parser.add_argument(
        "--pg-major",
        type=_parse_pg_major_arg,
        default=os.environ.get("KB_RAG_PG_MAJOR", str(DEFAULT_PG_MAJOR)),
        help=f"Expected PostgreSQL major version when psql is available, 0 to skip version check (default: {DEFAULT_PG_MAJOR})",
    )
    parser.add_argument(
        "--skip-postgres",
        action="store_true",
        help="Skip local Postgres reachability check",
    )
    parser.add_argument(
        "--gh-hosts-path",
        type=Path,
        default=None,
        help="Override path to gh hosts.yml (default: ~/.config/gh/hosts.yml)",
    )
    token_group = parser.add_mutually_exclusive_group()
    token_group.add_argument(
        "--require-gh-file-token",
        dest="require_gh_file_token",
        action="store_true",
        default=sys.platform == "darwin",
        help="Require file-backed 0600 oauth_token in gh hosts.yml (default on macOS)",
    )
    token_group.add_argument(
        "--no-require-gh-file-token",
        dest="require_gh_file_token",
        action="store_false",
        help="Allow keyring-only gh auth without checking hosts.yml",
    )
    parser.add_argument(
        "--doctor",
        action="store_true",
        help="Run additional unattended-host health probes (Tailscale key expiry, Linux /tmp tmpfs, MacBookPro15,1 RAPL PL1 cap, git tmp_pack_* leaks, 24h+ orphan dev servers)",
    )
    parser.add_argument(
        "--rapl-max-watts",
        type=_parse_positive_float_arg,
        default=DEFAULT_RAPL_MAX_PL1_WATTS,
        help=f"Maximum allowed MacBookPro15,1 Intel RAPL PL1 cap in watts for --doctor (default: {DEFAULT_RAPL_MAX_PL1_WATTS:g})",
    )
    parser.add_argument(
        "--git-scan-root",
        dest="git_scan_roots",
        action="append",
        type=Path,
        default=None,
        help="Repeatable workspace root to scan for leftover .git/objects/pack/tmp_pack_* files under --doctor",
    )
    parser.add_argument(
        "--tmp-pack-min-age-hours",
        type=_parse_nonnegative_float_arg,
        default=DEFAULT_TMP_PACK_MIN_AGE_HOURS,
        help=f"Minimum age in hours before a git tmp_pack_* file is flagged as leftover under --doctor (default: {DEFAULT_TMP_PACK_MIN_AGE_HOURS:g})",
    )
    parser.add_argument(
        "--orphan-min-age-hours",
        type=_parse_positive_float_arg,
        default=DEFAULT_ORPHAN_MIN_AGE_HOURS,
        help=f"Minimum runtime in hours before a dev server process is flagged as orphan under --doctor (default: {DEFAULT_ORPHAN_MIN_AGE_HOURS:g})",
    )
    parser.add_argument("--json", action="store_true", help="Emit JSON summary")
    return parser


def main(
    argv: Optional[Sequence[str]] = None,
    *,
    run: Runner = default_run,
    which: WhichFn = shutil.which,
    tcp_probe: TcpProbeFn = default_tcp_probe,
    credential_fill: CredentialFillFn = default_credential_fill,
    platform: str = sys.platform,
    mounts_path: Path = DEFAULT_PROC_MOUNTS_PATH,
    dmi_product_path: Path = DEFAULT_DMI_PRODUCT_PATH,
    rapl_pl1_path: Path = DEFAULT_RAPL_PL1_PATH,
    now: Optional[datetime] = None,
    now_ts: Optional[float] = None,
    self_pid: Optional[int] = None,
) -> int:
    args = build_parser().parse_args(argv)
    results = run_checks(
        run=run,
        which=which,
        tcp_probe=tcp_probe,
        credential_fill=credential_fill,
        gh_hosts_path=args.gh_hosts_path,
        require_gh_file_token=args.require_gh_file_token,
        min_cargo_deny=args.min_cargo_deny,
        pg_host=args.pg_host,
        pg_port=args.pg_port,
        pg_user=args.pg_user,
        pg_db=args.pg_db,
        pg_major=args.pg_major or None,
        platform=platform,
        skip_postgres=args.skip_postgres,
        doctor=args.doctor,
        mounts_path=mounts_path,
        dmi_product_path=dmi_product_path,
        rapl_pl1_path=rapl_pl1_path,
        rapl_max_watts=args.rapl_max_watts,
        git_scan_roots=args.git_scan_roots,
        tmp_pack_min_age_seconds=args.tmp_pack_min_age_hours * 3600.0,
        orphan_min_age_seconds=args.orphan_min_age_hours * 3600.0,
        now=now,
        now_ts=now_ts,
        self_pid=self_pid,
    )
    all_ok = all(item.ok for item in results)

    if args.json:
        payload = {"ok": all_ok, "checks": [asdict(item) for item in results]}
        print(json.dumps(payload, indent=2))
    else:
        for item in results:
            tag = "SKIP" if item.skipped else ("OK" if item.ok else "FAIL")
            print(f"[{tag}] {item.name}: {item.detail}")
            if not item.ok and item.fix:
                print(f"       fix: {item.fix}")

    return 0 if all_ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
