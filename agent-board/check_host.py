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
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
import re
import shlex
import shutil
import socket
import stat
import subprocess
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Callable, Optional, Sequence

DEFAULT_MIN_CARGO_DENY = (0, 19, 0)
DEFAULT_PG_HOST = "127.0.0.1"
DEFAULT_PG_PORT = 54329
DEFAULT_PG_USER = "kbrag"
DEFAULT_PG_DB = "kbrag"
DEFAULT_PG_MAJOR = 17
DEFAULT_TS_EXPIRY_WARN_DAYS = 30
DEFAULT_RAPL_MAX_PL1_UW = 35_000_000
DEFAULT_GIT_TMP_PACK_WARN_BYTES = 1_000_000_000
DEFAULT_GIT_TMP_PACK_MIN_AGE_SECS = 1800
DEFAULT_ORPHAN_MIN_AGE_SECS = 86400

SEMVER_RE = re.compile(r"\b(\d+)\.(\d+)\.(\d+)\b")
PG_VERSION_RE = re.compile(r"\b(\d+)(?:\.(\d+))?")
OAUTH_TOKEN_LINE_RE = re.compile(r"^\s*oauth_token\s*:\s*(\S+)\s*$")
DEV_SERVER_RE = re.compile(
    r"(?:^|\s)(?:\S*/)?(?:vite|next-server|webpack)(?:\s|$)"
    r"|(?:^|\s)(?:\S*/)?(?:next|astro|wrangler)\s+dev(?:\s|$)"
    r"|(?:^|\s)(?:\S*/)?(?:pnpm|npm|bun|yarn)\s+(?:run\s+)?dev(?:\s|$)"
    r"|\s-m\s+http\.server(?:\s|$)"
)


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


def _parse_ps_etime(text: str) -> Optional[int]:
    """Parse `ps -o etime` ([[dd-]hh:]mm:ss) into seconds."""
    cleaned = text.strip()
    if not cleaned:
        return None
    days_part, sep, rest = cleaned.rpartition("-")
    try:
        days = int(days_part) if sep else 0
        parts = [int(p) for p in rest.split(":")]
    except ValueError:
        return None
    if len(parts) == 2:
        hours, mins, secs = 0, parts[0], parts[1]
    elif len(parts) == 3:
        hours, mins, secs = parts
    else:
        return None
    return days * 86400 + hours * 3600 + mins * 60 + secs


def check_tailscale_key_expiry(
    *,
    run: Runner = default_run,
    which: WhichFn = shutil.which,
    platform: str = sys.platform,
    now: Optional[datetime] = None,
    warn_days: int = DEFAULT_TS_EXPIRY_WARN_DAYS,
    require_disabled: bool = False,
) -> CheckResult:
    cli = which("tailscale")
    if not cli and platform == "darwin":
        app_cli = Path("/Applications/Tailscale.app/Contents/MacOS/Tailscale")
        if app_cli.is_file():
            cli = str(app_cli)
    if not cli:
        return CheckResult(
            name="tailscale-key-expiry",
            ok=True,
            skipped=True,
            detail="tailscale CLI not found",
        )
    res = run([os.path.realpath(cli), "status", "--json"])
    if res.returncode != 0:
        summary = _first_nonempty_line(res.stderr, res.stdout) or f"exit {res.returncode}"
        return CheckResult(
            name="tailscale-key-expiry",
            ok=False,
            detail=f"tailscale status --json failed ({summary})",
            fix="Ensure tailscaled is running and authenticated: tailscale status",
        )
    try:
        payload = json.loads(res.stdout)
    except ValueError:
        return CheckResult(
            name="tailscale-key-expiry",
            ok=False,
            detail="tailscale status --json returned invalid JSON",
            fix="Check tailscale daemon health: tailscale status",
        )
    if not isinstance(payload, dict):
        return CheckResult(
            name="tailscale-key-expiry",
            ok=False,
            detail="tailscale status --json returned non-object JSON",
            fix="Check tailscale daemon health: tailscale status",
        )
    backend_state = payload.get("BackendState")
    if backend_state != "Running":
        return CheckResult(
            name="tailscale-key-expiry",
            ok=False,
            detail=f"tailscale BackendState is {backend_state!r}",
            fix="Reconnect Tailscale: sudo tailscale up",
        )
    self_info = payload.get("Self")
    if self_info is not None and not isinstance(self_info, dict):
        return CheckResult(
            name="tailscale-key-expiry",
            ok=False,
            detail="tailscale status --json Self field is not an object",
            fix="Check tailscale daemon health: tailscale status",
        )
    expiry = (self_info or {}).get("KeyExpiry")
    if not expiry:
        return CheckResult(
            name="tailscale-key-expiry",
            ok=True,
            detail="Tailscale node key expiry disabled",
        )
    if not isinstance(expiry, str):
        return CheckResult(
            name="tailscale-key-expiry",
            ok=False,
            detail=f"unrecognized Tailscale KeyExpiry format: {expiry!r}",
            fix="Inspect `tailscale status --json` and disable key expiry in Tailscale Admin Console",
        )
    try:
        iso = expiry.strip()
        if iso.endswith("Z"):
            iso = iso[:-1] + "+00:00"
        exp_dt = datetime.fromisoformat(iso)
        if exp_dt.tzinfo is None:
            raise ValueError("missing timezone offset")
        exp_dt = exp_dt.astimezone(timezone.utc)
    except ValueError:
        return CheckResult(
            name="tailscale-key-expiry",
            ok=False,
            detail=f"unrecognized Tailscale KeyExpiry format: {expiry!r}",
            fix="Inspect `tailscale status --json` and disable key expiry in Tailscale Admin Console",
        )
    # Go's zero time.Time ("0001-01-01T00:00:00Z") indicates key expiry is disabled.
    if exp_dt.year <= 1:
        return CheckResult(
            name="tailscale-key-expiry",
            ok=True,
            detail="Tailscale node key expiry disabled",
        )
    current = now or datetime.now(timezone.utc)
    days_left = (exp_dt - current).days
    fix = "Disable key expiry for this host in https://login.tailscale.com/admin/machines"
    if require_disabled or days_left < warn_days:
        return CheckResult(
            name="tailscale-key-expiry",
            ok=False,
            detail=f"Tailscale node key expires {exp_dt.strftime('%Y-%m-%d')} ({days_left} days left)",
            fix=fix,
        )
    return CheckResult(
        name="tailscale-key-expiry",
        ok=True,
        detail=f"Tailscale node key expires {exp_dt.strftime('%Y-%m-%d')} ({days_left} days left; consider disabling key expiry for 24/7 hosts)",
    )


def check_linux_tmp_mount(
    *,
    run: Runner = default_run,
    platform: str = sys.platform,
) -> CheckResult:
    if not platform.startswith("linux"):
        return CheckResult(
            name="linux-tmp-mount",
            ok=True,
            skipped=True,
            detail="skipped on non-Linux host",
        )
    res = run(["findmnt", "-no", "FSTYPE", "--target", "/tmp"])
    if res.returncode != 0 or not res.stdout.strip():
        summary = _first_nonempty_line(res.stderr, res.stdout) or f"exit {res.returncode}"
        return CheckResult(
            name="linux-tmp-mount",
            ok=False,
            detail=f"could not determine /tmp filesystem ({summary})",
            fix="Verify /tmp mount via `findmnt /tmp`",
        )
    fstype = res.stdout.strip().splitlines()[-1].strip()
    if fstype == "tmpfs":
        return CheckResult(
            name="linux-tmp-mount",
            ok=False,
            detail="/tmp is RAM-backed tmpfs (parallel agents can exhaust RAM)",
            fix="Move /tmp to disk: sudo systemctl mask tmp.mount && sudo reboot",
        )
    return CheckResult(
        name="linux-tmp-mount",
        ok=True,
        detail=f"/tmp is disk-backed ({fstype})",
    )


def check_macbook_rapl_cap(
    *,
    platform: str = sys.platform,
    dmi_product_path: Path = Path("/sys/class/dmi/id/product_name"),
    rapl_pl1_path: Path = Path("/sys/class/powercap/intel-rapl:0/constraint_0_power_limit_uw"),
    rapl_enabled_path: Optional[Path] = None,
    max_pl1_uw: int = DEFAULT_RAPL_MAX_PL1_UW,
) -> CheckResult:
    if not platform.startswith("linux"):
        return CheckResult(
            name="macbook-rapl-cap",
            ok=True,
            skipped=True,
            detail="skipped on non-Linux host",
        )
    try:
        product = dmi_product_path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        product = ""
    if product != "MacBookPro15,1":
        return CheckResult(
            name="macbook-rapl-cap",
            ok=True,
            skipped=True,
            detail=f"not MacBookPro15,1 ({product or 'unknown'})",
        )
    enabled_path = rapl_enabled_path if rapl_enabled_path is not None else (rapl_pl1_path.parent / "enabled")
    if enabled_path.is_file():
        try:
            enabled_val = enabled_path.read_text(encoding="utf-8", errors="replace").strip()
        except OSError:
            enabled_val = ""
        if enabled_val == "0":
            return CheckResult(
                name="macbook-rapl-cap",
                ok=False,
                detail=f"MacBookPro15,1 RAPL domain is disabled ({enabled_path} == 0)",
                fix="Run sudo ~/Developer/vps/infra/linux-omarchy/apply-omarchy-hardening-root.sh to enable RAPL and enforce 22 W PL1",
            )
    try:
        pl1_uw = int(rapl_pl1_path.read_text(encoding="utf-8", errors="replace").strip())
    except (OSError, ValueError) as exc:
        return CheckResult(
            name="macbook-rapl-cap",
            ok=False,
            detail=f"cannot read MacBookPro15,1 RAPL PL1 at {rapl_pl1_path} ({exc})",
            fix="Ensure intel_rapl_msr is loaded and run apply-omarchy-hardening-root.sh",
        )
    pl1_w = pl1_uw / 1_000_000.0
    max_w = max_pl1_uw / 1_000_000.0
    if pl1_uw <= 0:
        return CheckResult(
            name="macbook-rapl-cap",
            ok=False,
            detail=f"MacBookPro15,1 RAPL PL1 is unset ({pl1_w:.1f} W)",
            fix="Run sudo ~/Developer/vps/infra/linux-omarchy/apply-omarchy-hardening-root.sh to mask thermald and enforce 22 W PL1",
        )
    if pl1_uw > max_pl1_uw:
        return CheckResult(
            name="macbook-rapl-cap",
            ok=False,
            detail=f"MacBookPro15,1 RAPL PL1 is {pl1_w:.1f} W (> {max_w:.1f} W ceiling; thermald may have reset PL1)",
            fix="Run sudo ~/Developer/vps/infra/linux-omarchy/apply-omarchy-hardening-root.sh to mask thermald and enforce 22 W PL1",
        )
    return CheckResult(
        name="macbook-rapl-cap",
        ok=True,
        detail=f"MacBookPro15,1 RAPL PL1 capped at {pl1_w:.1f} W (<= {max_w:.1f} W)",
    )


def check_git_tmp_packs(
    *,
    roots: Optional[Sequence[Path]] = None,
    warn_bytes: int = DEFAULT_GIT_TMP_PACK_WARN_BYTES,
    min_age_secs: int = DEFAULT_GIT_TMP_PACK_MIN_AGE_SECS,
    now_ts: Optional[float] = None,
) -> CheckResult:
    home = Path.home()
    scan_roots = list(roots) if roots is not None else [
        home / "Developer",
        home / "Code",
        home / ".local" / "share" / "agent-board" / "worktrees",
    ]
    current_ts = now_ts if now_ts is not None else datetime.now(timezone.utc).timestamp()
    count = 0
    total_bytes = 0
    seen_inodes: set[tuple[int, int]] = set()
    for base in scan_roots:
        if not base.is_dir():
            continue
        for dirpath, dirs, files in os.walk(base):
            rel_parts = Path(dirpath).relative_to(base).parts
            depth = len(rel_parts)
            pack_dir: Optional[Path] = None
            if ".git" in dirs:
                pack_dir = Path(dirpath) / ".git" / "objects" / "pack"
                dirs[:] = []
            elif ".git" in files:
                # Linked git worktree: its pack dir lives in the parent repo's .git.
                dirs[:] = []
                continue
            elif "HEAD" in files and "objects" in dirs:
                # Bare repository (*.git).
                pack_dir = Path(dirpath) / "objects" / "pack"
                dirs[:] = []

            if pack_dir is not None:
                if pack_dir.is_dir():
                    for pack in pack_dir.glob("tmp_pack_*"):
                        try:
                            st = pack.stat()
                        except OSError:
                            continue
                        if min_age_secs > 0 and (current_ts - st.st_mtime) < min_age_secs:
                            continue
                        key = (st.st_dev, st.st_ino)
                        if key not in seen_inodes:
                            seen_inodes.add(key)
                            count += 1
                            total_bytes += st.st_size
                continue

            if depth >= 3:
                dirs[:] = []
            else:
                dirs[:] = [d for d in dirs if d != "node_modules" and not d.startswith(".")]

    if total_bytes >= warn_bytes:
        gb = total_bytes / 1e9
        return CheckResult(
            name="git-tmp-packs",
            ok=False,
            detail=f"{count} leftover git tmp_pack_* files totaling {gb:.2f} GB",
            fix="Remove stale .git/objects/pack/tmp_pack_* files from aborted fetches once no git fetch is running",
        )
    detail = (
        f"{count} leftover git tmp_pack_* files ({total_bytes / 1e6:.1f} MB)"
        if count
        else "no leftover git tmp_pack_* files"
    )
    return CheckResult(name="git-tmp-packs", ok=True, detail=detail)


def _is_dedicated_systemd_service(pid: str, *, proc_root: Path = Path("/proc")) -> bool:
    """Return True when pid runs inside its own systemd .service unit (e.g. `systemd-run --user`)."""
    try:
        cgroup = (proc_root / pid / "cgroup").read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return False
    if not cgroup:
        return False
    unit = cgroup.splitlines()[-1].rsplit("/", 1)[-1]
    return unit.endswith(".service") and unit not in ("agent-board-watch.service", "t3code.service")


def check_orphan_dev_servers(
    *,
    run: Runner = default_run,
    min_age_secs: int = DEFAULT_ORPHAN_MIN_AGE_SECS,
    is_dedicated_service: Callable[[str], bool] = _is_dedicated_systemd_service,
) -> CheckResult:
    res = run(["ps", "-eww", "-o", "pid=,ppid=,etime=,args="])
    if res.returncode != 0:
        summary = _first_nonempty_line(res.stderr, res.stdout) or f"exit {res.returncode}"
        return CheckResult(
            name="orphan-dev-servers",
            ok=False,
            detail=f"could not inspect process list ({summary})",
            fix="Verify `ps -eww -o pid=,ppid=,etime=,args=` works on this host",
        )
    procs: dict[str, tuple[str, str, str, str]] = {}
    for line in res.stdout.splitlines():
        parts = line.split(None, 3)
        if len(parts) == 4 and parts[0].isdigit():
            procs[parts[0]] = (parts[0], parts[1], parts[2], parts[3])
    daemon_pids = {
        pid
        for pid, (_, _, _, args) in procs.items()
        if re.search(r"(^|/)(systemd|launchd)( |$)", args)
    }
    orphans: list[tuple[int, str]] = []
    for pid, ppid, etime, args in procs.values():
        if not DEV_SERVER_RE.search(args):
            continue
        if re.match(r"(\S*/)?(tmux|SCREEN) ", args):
            continue
        if ppid != "1" and ppid not in daemon_pids:
            continue
        if is_dedicated_service(pid):
            continue
        age = _parse_ps_etime(etime)
        if age is not None and age > min_age_secs:
            orphans.append((age, pid))
    if orphans:
        oldest_days = max(age for age, _ in orphans) // 86400
        return CheckResult(
            name="orphan-dev-servers",
            ok=False,
            detail=f"{len(orphans)} orphan dev server(s) older than {min_age_secs // 3600}h (oldest {oldest_days}d)",
            fix="Inspect and stop leaked background dev servers; launch long-running jobs with `systemd-run --user`",
        )
    return CheckResult(
        name="orphan-dev-servers",
        ok=True,
        detail="no orphan dev servers older than 24h",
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
    ts_expiry_warn_days: int = DEFAULT_TS_EXPIRY_WARN_DAYS,
    require_no_ts_expiry: bool = False,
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
                check_tailscale_key_expiry(
                    run=run,
                    which=which,
                    platform=platform,
                    warn_days=ts_expiry_warn_days,
                    require_disabled=require_no_ts_expiry,
                ),
                check_linux_tmp_mount(run=run, platform=platform),
                check_macbook_rapl_cap(platform=platform),
                check_git_tmp_packs(),
                check_orphan_dev_servers(run=run),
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


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Verify work-board review-judge / worker host tooling (gh auth, git identity, git credential helper, cargo-deny, Postgres 17)."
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
        help="Also run extended unattended-host health probes (Tailscale key expiry, Linux /tmp mount, MacBookPro15,1 RAPL cap, git tmp_pack leaks, orphan dev servers)",
    )
    parser.add_argument(
        "--tailscale-expiry-warn-days",
        type=int,
        default=DEFAULT_TS_EXPIRY_WARN_DAYS,
        help=f"Fail --doctor if Tailscale node key expires within N days (default: {DEFAULT_TS_EXPIRY_WARN_DAYS})",
    )
    parser.add_argument(
        "--require-no-tailscale-expiry",
        action="store_true",
        help="Fail --doctor whenever Tailscale node key expiry is not disabled (recommended for 24/7 hosts)",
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
        ts_expiry_warn_days=args.tailscale_expiry_warn_days,
        require_no_ts_expiry=args.require_no_tailscale_expiry,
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
