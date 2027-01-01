#!/usr/bin/env python3
"""Orca host setup, plist rendering/validation, sidecar hook guard, and parity checker.

Run with:
  uv run --no-project --python 3.11 python -B orca/orca_host.py <subcommand> [options]
"""

from __future__ import annotations

import argparse
import ipaddress
import json
import os
import plistlib
import re
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.parse
import xml.etree.ElementTree as ET
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Mapping, Optional, Sequence

LABEL = "com.syz51.orca.serve"
DEFAULT_PORT = 6768
DEFAULT_ORCA_BIN = "/Applications/Orca.app/Contents/Resources/bin/orca"
DEFAULT_CLI_WRAPPER_PATH = Path(__file__).resolve().parent / "bin" / "orca"
DEFAULT_CLI_MAX_VERSION_SECONDS = 2.0
DEFAULT_TCCD_THREAD_WARN_THRESHOLD = 10
TEMPLATE_PATH = Path(__file__).resolve().parent / "com.syz51.orca.serve.plist"
MANAGED_PREFS_PATH = Path("/Library/Managed Preferences/com.stablyai.orca.plist")
# Orca's --supervise wrapper waits SERVE_CHILD_FORCE_KILL_GRACE_MS = 35s
# (10s renderer ack + 20s will-quit teardown + 5s scheduling margin) before
# escalating to SIGKILL on orcad-server.js. Launchd's default ExitTimeOut (5s)
# kills the supervisor before that SIGKILL can fire, stranding orcad.lock.
MIN_EXIT_TIMEOUT_SECONDS = 45
DEFAULT_EXIT_TIMEOUT_SECONDS = 90
DEFAULT_STOP_GRACE_SECONDS = 18.0
DEFAULT_READY_TIMEOUT_SECONDS = 30.0

REQUIRED_DISABLED_TUI_AGENTS: tuple[str, ...] = (
    "claude",
    "claude-agent-teams",
    "openclaude",
    "codex",
    "cursor",
    "muse",
    "dsh",
)

DELETE_WITH_WORKSPACE_KEYS: tuple[str, ...] = (
    "deleteAgentTranscriptsWithWorkspace",
    "deleteChatHistoryWithWorkspace",
    "deleteOrcaChatsWithWorkspace",
)

# RFC 6598 Shared Address Space (Tailscale IPv4 CGNAT /10); Python ipaddress
# reports is_private=False for this range.
_TAILSCALE_CGNAT_NET = ipaddress.IPv4Network((0x64400000, 10))

Runner = Callable[..., subprocess.CompletedProcess[str]]


class OrcaHostError(ValueError):
    """Raised when Orca plist rendering, validation, or host config fails closed."""


def _default_runner(
    cmd: Sequence[str],
    *,
    env: Optional[Mapping[str, str]] = None,
    timeout: float = 30.0,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        list(cmd),
        env=dict(env) if env is not None else None,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def orca_data_dir(home: Optional[Path] = None) -> Path:
    base = home if home is not None else Path.home()
    return base / "Library" / "Application Support" / "orca"


def default_profile_db(home: Optional[Path] = None) -> Path:
    return orca_data_dir(home) / "profiles" / "local-default" / "profile-state.db"


def sidecar_data_dir(home: Optional[Path] = None) -> Path:
    return orca_data_dir(home) / "browser-sidecar-profile"


def sidecar_profile_db(home: Optional[Path] = None) -> Path:
    return sidecar_data_dir(home) / "profiles" / "local-default" / "profile-state.db"


def default_hooks_json(home: Optional[Path] = None) -> Path:
    base = home if home is not None else Path.home()
    return base / ".config" / "gemini" / "hooks.json"


def launch_agent_path(home: Optional[Path] = None) -> Path:
    base = home if home is not None else Path.home()
    return base / "Library" / "LaunchAgents" / f"{LABEL}.plist"


def local_cli_path(home: Optional[Path] = None) -> Path:
    base = home if home is not None else Path.home()
    return base / ".local" / "bin" / "orca"


def _is_app_bundle_path(path: str) -> bool:
    """Return True when `path` points inside a macOS `.app` bundle."""
    cleaned = path.strip()
    if not cleaned:
        return False
    parts = PurePosixPath(cleaned).parts
    return any(len(part) > 4 and part.lower().endswith(".app") for part in parts[:-1])


def _is_app_bundle_bash_script(orca_bin: str) -> Optional[Path]:
    """Return resolved path when `orca_bin` is a bash shebang script inside a `.app` bundle."""
    try:
        candidate = Path(orca_bin)
        if not candidate.exists() or not candidate.is_file():
            return None
        resolved = candidate.resolve()
        if not _is_app_bundle_path(resolved.as_posix()):
            return None
        with resolved.open("rb") as fh:
            lines = fh.read(64).splitlines()
        first_line = lines[0] if lines else b""
    except OSError:
        return None
    if first_line.startswith(b"#!") and b"bash" in first_line:
        return resolved
    return None


def _serve_program_arguments(orca_bin: str, *args: str) -> list[str]:
    """Build LaunchAgent ProgramArguments without direct `.app` shebang `execve`.

    Portable across Linux CI and macOS: any `*.app/...` path is invoked through
    `/bin/bash` without requiring `/Applications/Orca.app` to exist locally.
    Local symlinks that resolve to a `.app` bash script are also unwrapped
    through `/bin/bash`, while non-`.app` wrapper paths stay direct.
    """
    cleaned = orca_bin.strip()
    if not cleaned:
        raise OrcaHostError("orca_bin must be non-empty")
    if _is_app_bundle_path(cleaned):
        return ["/bin/bash", cleaned, *args]
    resolved_script = _is_app_bundle_bash_script(cleaned)
    if resolved_script is not None:
        return ["/bin/bash", str(resolved_script), *args]
    return [cleaned, *args]


def orca_cli_argv(
    orca_bin: str,
    *args: str,
    bash_bin: Optional[str] = None,
) -> list[str]:
    """Build argv for invoking Orca CLI without direct `.app` shebang `execve`.

    Direct `execve` of `/Applications/Orca.app/Contents/Resources/bin/orca` (a
    `#!/usr/bin/env bash` script inside an `.app` bundle) triggers macOS
    `kTCCServiceSystemPolicyAppBundles` kernel Sandbox approval checks on the
    launcher and its children. Invoking the script via `/bin/bash` avoids that
    path while leaving native binaries and test mocks untouched.
    """
    resolved_script = _is_app_bundle_bash_script(orca_bin)
    if resolved_script is not None:
        resolved_bash = bash_bin or ("/bin/bash" if os.access("/bin/bash", os.X_OK) else shutil.which("bash"))
        if resolved_bash:
            return [resolved_bash, str(resolved_script), *args]
    return [orca_bin, *args]


def orcad_lock_path(home: Optional[Path] = None) -> Path:
    return orca_data_dir(home) / "orcad.lock"


def orca_runtime_path(home: Optional[Path] = None) -> Path:
    return orca_data_dir(home) / "orca-runtime.json"


def serve_supervisor_brake_path(home: Optional[Path] = None) -> Path:
    return orca_data_dir(home) / "serve-supervisor-brake.json"


def validate_bind_address(bind: str) -> str:
    raw = bind.strip()
    if not raw or raw.startswith("__"):
        raise OrcaHostError(f"bind address must be a concrete non-public IP address, got {bind!r}")
    try:
        ip = ipaddress.ip_address(raw)
    except ValueError as exc:
        raise OrcaHostError(f"invalid bind IP address {bind!r}: {exc}") from exc
    if ip.is_unspecified or ip.is_multicast:
        raise OrcaHostError(f"refusing public/unspecified/multicast bind address {raw!r}")
    is_cgnat = isinstance(ip, ipaddress.IPv4Address) and ip in _TAILSCALE_CGNAT_NET
    if not (is_cgnat or ip.is_loopback or ip.is_link_local or (ip.is_private and not ip.is_reserved)):
        raise OrcaHostError(
            f"refusing non-private bind address {raw!r}; bind to Tailscale/private or loopback IP only"
        )
    return str(ip)


def validate_plist_bytes(
    xml_bytes: bytes,
    *,
    require_macos_tools: bool = False,
    runner: Runner = _default_runner,
    which: Callable[[str], Optional[str]] = shutil.which,
) -> dict[str, Any]:
    """Validate XML plist strictly via ElementTree, plistlib, xmllint, and plutil."""
    try:
        text = xml_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise OrcaHostError(f"plist is not valid UTF-8: {exc}") from exc

    stripped = text.rstrip()
    if not stripped.endswith("</plist>"):
        raise OrcaHostError("plist must end cleanly at </plist> with no trailing content")

    try:
        ET.fromstring(text)
    except ET.ParseError as exc:
        raise OrcaHostError(f"XML parse error in plist: {exc}") from exc

    try:
        parsed = plistlib.loads(xml_bytes)
    except Exception as exc:
        raise OrcaHostError(f"plistlib failed to parse plist: {exc}") from exc
    if not isinstance(parsed, dict):
        raise OrcaHostError("plist root object must be a <dict>")

    with tempfile.NamedTemporaryFile(suffix=".plist", delete=False) as tf:
        tf.write(xml_bytes)
        tmp_path = Path(tf.name)
    try:
        xmllint = which("xmllint")
        if xmllint:
            res = runner([xmllint, "--noout", str(tmp_path)])
            if res.returncode != 0:
                detail = (res.stderr or res.stdout or f"exit {res.returncode}").strip()
                raise OrcaHostError(f"xmllint --noout failed: {detail}")
        elif require_macos_tools:
            raise OrcaHostError("xmllint not found on PATH (required for plist validation)")

        plutil = which("plutil")
        if plutil:
            res = runner([plutil, "-lint", str(tmp_path)])
            if res.returncode != 0:
                detail = (res.stderr or res.stdout or f"exit {res.returncode}").strip()
                raise OrcaHostError(f"plutil -lint failed: {detail}")
        elif require_macos_tools and sys.platform == "darwin":
            raise OrcaHostError("plutil not found on PATH (required on macOS)")
    finally:
        tmp_path.unlink(missing_ok=True)

    return parsed


def check_serve_plist_invariants(plist_obj: Mapping[str, Any], *, allow_placeholders: bool = False) -> list[str]:
    """Check security and runtime invariants for com.syz51.orca.serve.plist."""
    errors: list[str] = []
    if plist_obj.get("Label") != LABEL:
        errors.append(f"Label must be {LABEL!r}, got {plist_obj.get('Label')!r}")

    args = plist_obj.get("ProgramArguments")
    if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
        errors.append("ProgramArguments must be a list of strings")
        args = []
    else:
        if not args or not args[0].strip():
            errors.append("ProgramArguments must start with a non-empty executable path")
        elif _is_app_bundle_path(args[0]):
            errors.append(
                f"ProgramArguments[0] must not execute an .app bundle path directly ({args[0]!r}); "
                "invoke .app scripts via '/bin/bash' or use a non-.app wrapper path "
                "(avoids macOS kTCCServiceSystemPolicyAppBundles stalls)"
            )
        elif PurePosixPath(args[0]).name == "bash" and (
            len(args) < 2 or not args[1].strip() or args[1] == "serve" or args[1].startswith("-")
        ):
            errors.append("ProgramArguments starting with bash must specify the orca script path before 'serve'")
        if "serve" not in args:
            errors.append("ProgramArguments must include 'serve'")
        if "--refuse-public" not in args:
            errors.append("ProgramArguments must include '--refuse-public'")
        if "--supervise" not in args:
            errors.append("ProgramArguments must include '--supervise'")
        if "--grant-desktop-control" in args:
            errors.append("ProgramArguments must NOT include '--grant-desktop-control'")

        def flag_value(flag: str) -> Optional[str]:
            for idx, item in enumerate(args):
                if item == flag and idx + 1 < len(args):
                    return args[idx + 1]
                if item.startswith(f"{flag}="):
                    return item.split("=", 1)[1]
            return None

        port_val = flag_value("--port")
        if port_val is None or not port_val.isdigit() or not (1 <= int(port_val) <= 65535):
            errors.append(f"--port must be a valid TCP port, got {port_val!r}")

        for flag in ("--bind", "--pairing-address"):
            val = flag_value(flag)
            if not val:
                errors.append(f"{flag} is required")
            elif allow_placeholders and val == "__TAILSCALE_IP__":
                continue
            else:
                try:
                    validate_bind_address(val)
                except OrcaHostError as exc:
                    errors.append(f"{flag}: {exc}")

    env_vars = plist_obj.get("EnvironmentVariables")
    if not isinstance(env_vars, dict):
        errors.append("EnvironmentVariables must be a dict")
    else:
        if env_vars.get("ORCA_SERVE_RUNTIME") != "orcad":
            errors.append(
                f"EnvironmentVariables.ORCA_SERVE_RUNTIME must be 'orcad', got {env_vars.get('ORCA_SERVE_RUNTIME')!r}"
            )
        home_val = env_vars.get("HOME")
        if not isinstance(home_val, str) or not home_val.strip():
            errors.append("EnvironmentVariables.HOME must be non-empty")
        elif not allow_placeholders and "__HOME__" in home_val:
            errors.append("EnvironmentVariables.HOME still contains unresolved __HOME__ placeholder")

    if not allow_placeholders:
        for key in ("StandardOutPath", "StandardErrorPath"):
            val = plist_obj.get(key)
            if isinstance(val, str) and ("__HOME__" in val or "__TAILSCALE_IP__" in val):
                errors.append(f"{key} contains unresolved placeholder: {val}")

    exit_timeout = plist_obj.get("ExitTimeOut")
    if isinstance(exit_timeout, bool) or not isinstance(exit_timeout, int) or exit_timeout < MIN_EXIT_TIMEOUT_SECONDS:
        errors.append(
            f"ExitTimeOut must be an integer >= {MIN_EXIT_TIMEOUT_SECONDS} "
            f"(so launchd waits past supervisor's 35s SIGKILL grace), got {exit_timeout!r}"
        )

    if plist_obj.get("AbandonProcessGroup") is not False:
        errors.append(
            f"AbandonProcessGroup must be false (so launchd reaps the serve process group), "
            f"got {plist_obj.get('AbandonProcessGroup')!r}"
        )

    return errors


def render_serve_plist(
    *,
    bind: str,
    port: int = DEFAULT_PORT,
    home: Optional[Path] = None,
    orca_bin: str = DEFAULT_ORCA_BIN,
    pairing_address: Optional[str] = None,
    template_path: Path = TEMPLATE_PATH,
) -> bytes:
    """Render com.syz51.orca.serve.plist with concrete bind IP, port, and HOME."""
    checked_bind = validate_bind_address(bind)
    checked_pairing = validate_bind_address(pairing_address) if pairing_address else checked_bind
    if not (1 <= int(port) <= 65535):
        raise OrcaHostError(f"port must be 1..65535, got {port!r}")
    if not orca_bin.strip():
        raise OrcaHostError("orca_bin must be non-empty")
    resolved_home = str((home if home is not None else Path.home()).expanduser())
    if "__HOME__" in resolved_home or "__TAILSCALE_IP__" in resolved_home:
        raise OrcaHostError(f"invalid home path: {resolved_home!r}")

    template_bytes = template_path.read_bytes()
    template_obj = validate_plist_bytes(template_bytes, require_macos_tools=False)
    template_errors = check_serve_plist_invariants(template_obj, allow_placeholders=True)
    if template_errors:
        raise OrcaHostError(f"template {template_path} failed invariant checks: {'; '.join(template_errors)}")

    rendered: dict[str, Any] = dict(template_obj)
    rendered["ProgramArguments"] = _serve_program_arguments(
        orca_bin,
        "serve",
        "--port",
        str(int(port)),
        "--bind",
        checked_bind,
        "--pairing-address",
        checked_pairing,
        "--refuse-public",
        "--supervise",
    )
    env_vars = dict(template_obj.get("EnvironmentVariables") or {})
    for key, val in list(env_vars.items()):
        if isinstance(val, str):
            env_vars[key] = val.replace("__HOME__", resolved_home).replace("__TAILSCALE_IP__", checked_bind)
    env_vars["HOME"] = resolved_home
    env_vars["ORCA_SERVE_RUNTIME"] = "orcad"
    rendered["EnvironmentVariables"] = env_vars

    for key in ("StandardOutPath", "StandardErrorPath"):
        if isinstance(rendered.get(key), str):
            rendered[key] = rendered[key].replace("__HOME__", resolved_home)

    errors = check_serve_plist_invariants(rendered, allow_placeholders=False)
    if errors:
        raise OrcaHostError(f"rendered plist failed invariant checks: {'; '.join(errors)}")

    return plistlib.dumps(rendered, fmt=plistlib.FMT_XML, sort_keys=False)


def _read_profile_settings(db_path: Path) -> Optional[dict[str, Any]]:
    if not db_path.exists():
        return None
    uri = f"file:{db_path}?mode=ro"
    con = sqlite3.connect(uri, uri=True, timeout=5.0)
    try:
        con.execute("PRAGMA busy_timeout = 5000")
        row = con.execute(
            "SELECT payload FROM profile_state_documents WHERE domain = ?",
            ("settings",),
        ).fetchone()
    finally:
        con.close()
    if not row or not isinstance(row[0], str):
        raise OrcaHostError(f"profile_state_documents missing 'settings' domain in {db_path}")
    data = json.loads(row[0])
    if not isinstance(data, dict):
        raise OrcaHostError(f"settings payload in {db_path} is not a JSON object")
    return data


def _read_managed_prefs(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    raw = plistlib.loads(path.read_bytes())
    return raw if isinstance(raw, dict) else {}


def inspect_hooks_json(hooks_path: Path) -> list[str]:
    """Verify tracked gemini/hooks.json is free of Orca hook injection and .bak clutter."""
    issues: list[str] = []
    bak_path = hooks_path.with_name(f"{hooks_path.name}.bak")
    if bak_path.exists():
        issues.append(f"unexpected Orca backup file exists: {bak_path}")
    if not hooks_path.exists():
        return issues
    try:
        raw = json.loads(hooks_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        issues.append(f"failed to parse {hooks_path}: {exc}")
        return issues
    if not isinstance(raw, dict):
        return issues
    hooks_table = raw.get("hooks") if isinstance(raw.get("hooks"), dict) else raw
    if "orca-status" in hooks_table:
        issues.append(f"{hooks_path} contains injected 'orca-status' hook entry")
    serialized = json.dumps(raw)
    if ".orca/agent-hooks/" in serialized:
        issues.append(f"{hooks_path} references '.orca/agent-hooks/'")
    return issues


def check_hooks_state(
    *,
    home: Optional[Path] = None,
    hooks_json_path: Optional[Path] = None,
) -> dict[str, Any]:
    resolved_home = home if home is not None else Path.home()
    default_db = default_profile_db(resolved_home)
    sidecar_db = sidecar_profile_db(resolved_home)
    hooks_path = hooks_json_path if hooks_json_path is not None else default_hooks_json(resolved_home)

    violations: list[str] = []
    profiles: dict[str, dict[str, Any]] = {}

    for name, db_path, required in (
        ("default", default_db, True),
        ("browser-sidecar-profile", sidecar_db, False),
    ):
        if not db_path.exists():
            profiles[name] = {"present": False, "path": str(db_path), "agentStatusHooksEnabled": None}
            if required:
                violations.append(f"{name} profile-state.db not found at {db_path}")
            continue
        settings = _read_profile_settings(db_path)
        assert settings is not None
        enabled = settings.get("agentStatusHooksEnabled")
        profiles[name] = {"present": True, "path": str(db_path), "agentStatusHooksEnabled": enabled}
        if enabled is not False:
            violations.append(
                f"{name}: agentStatusHooksEnabled is {enabled!r} (expected false); run orca agent hooks off"
            )

    hooks_issues = inspect_hooks_json(hooks_path)
    violations.extend(hooks_issues)

    return {
        "ok": len(violations) == 0,
        "profiles": profiles,
        "hooks_json": str(hooks_path),
        "violations": violations,
    }


def check_settings_parity(
    *,
    home: Optional[Path] = None,
    managed_prefs_path: Path = MANAGED_PREFS_PATH,
    hooks_json_path: Optional[Path] = None,
) -> dict[str, Any]:
    """Audit local Orca SQLite settings + sidecar + Managed Preferences against Pro/Air policy."""
    resolved_home = home if home is not None else Path.home()
    hooks_report = check_hooks_state(home=resolved_home, hooks_json_path=hooks_json_path)
    violations = list(hooks_report["violations"])

    default_db = default_profile_db(resolved_home)
    settings = _read_profile_settings(default_db)
    managed = _read_managed_prefs(managed_prefs_path)

    checked: dict[str, Any] = {}
    if settings is not None:
        default_tui = settings.get("defaultTuiAgent")
        checked["defaultTuiAgent"] = default_tui
        if default_tui != "antigravity":
            violations.append(f"defaultTuiAgent is {default_tui!r} (expected 'antigravity')")

        disabled_raw = settings.get("disabledTuiAgents")
        disabled_set = set(disabled_raw) if isinstance(disabled_raw, list) else set()
        missing_disabled = [a for a in REQUIRED_DISABLED_TUI_AGENTS if a not in disabled_set]
        checked["disabledTuiAgents"] = sorted(disabled_set)
        if missing_disabled:
            violations.append(f"disabledTuiAgents missing required entries: {', '.join(missing_disabled)}")

        bots_enabled = settings.get("botsEnabled")
        checked["botsEnabled"] = bots_enabled
        if bots_enabled is not False:
            violations.append(f"botsEnabled is {bots_enabled!r} (expected false)")

        auto_update = settings.get("antigravityServerAutoUpdateEnabled")
        checked["antigravityServerAutoUpdateEnabled"] = auto_update
        if auto_update is not False:
            violations.append(f"antigravityServerAutoUpdateEnabled is {auto_update!r} (expected false)")

        refresh_base = settings.get("refreshLocalBaseRefOnWorktreeCreate")
        checked["refreshLocalBaseRefOnWorktreeCreate"] = refresh_base
        if refresh_base is not True:
            violations.append(f"refreshLocalBaseRefOnWorktreeCreate is {refresh_base!r} (expected true)")

        keep_awake = settings.get("keepComputerAwakeWhileAgentsRun")
        checked["keepComputerAwakeWhileAgentsRun"] = keep_awake
        if keep_awake is not True:
            violations.append(f"keepComputerAwakeWhileAgentsRun is {keep_awake!r} (expected true)")

        for key in DELETE_WITH_WORKSPACE_KEYS:
            val = settings.get(key)
            checked[key] = val
            if val is not False:
                violations.append(f"{key} is {val!r} (expected false)")

        telemetry = settings.get("telemetry")
        opted_in = telemetry.get("optedIn") if isinstance(telemetry, dict) else None
        managed_disable_telemetry = managed.get("disableTelemetry") is True
        checked["telemetry.optedIn"] = opted_in
        checked["managed.disableTelemetry"] = managed_disable_telemetry
        if opted_in is not False and not managed_disable_telemetry:
            violations.append(
                f"telemetry.optedIn is {opted_in!r} and Managed Preferences disableTelemetry is not true"
            )

        auto_switch = settings.get("automaticAccountSwitching", False)
        checked["automaticAccountSwitching"] = auto_switch
        if auto_switch is not False:
            violations.append(f"automaticAccountSwitching is {auto_switch!r} (expected false)")

    return {
        "ok": len(violations) == 0,
        "profiles": hooks_report["profiles"],
        "managed_prefs": str(managed_prefs_path) if managed else None,
        "settings": checked,
        "violations": violations,
    }


def disable_hooks(
    *,
    home: Optional[Path] = None,
    orca_bin: Optional[str] = None,
    dry_run: bool = False,
    env: Optional[Mapping[str, str]] = None,
    runner: Runner = _default_runner,
    which: Callable[[str], Optional[str]] = shutil.which,
) -> list[dict[str, Any]]:
    """Disable Orca managed status hooks on default profile and browser-sidecar-profile."""
    resolved_home = home if home is not None else Path.home()
    resolved_bin = orca_bin or which("orca") or DEFAULT_ORCA_BIN
    base_env = dict(os.environ if env is None else env)
    base_env["HOME"] = str(resolved_home)

    targets: list[tuple[str, Optional[Path]]] = [("default", None)]
    sidecar_dir = sidecar_data_dir(resolved_home)
    if sidecar_dir.exists():
        targets.append(("browser-sidecar-profile", sidecar_dir))

    results: list[dict[str, Any]] = []
    for name, user_data in targets:
        cmd = orca_cli_argv(resolved_bin, "agent", "hooks", "off")
        run_env = dict(base_env)
        if user_data is not None:
            run_env["ORCA_USER_DATA_PATH"] = str(user_data)
        else:
            run_env.pop("ORCA_USER_DATA_PATH", None)

        if dry_run:
            results.append(
                {
                    "profile": name,
                    "cmd": cmd,
                    "ORCA_USER_DATA_PATH": str(user_data) if user_data else None,
                    "dry_run": True,
                    "returncode": 0,
                }
            )
            continue

        proc = runner(cmd, env=run_env)
        results.append(
            {
                "profile": name,
                "cmd": cmd,
                "ORCA_USER_DATA_PATH": str(user_data) if user_data else None,
                "dry_run": False,
                "returncode": proc.returncode,
                "stdout": proc.stdout.strip(),
                "stderr": proc.stderr.strip(),
            }
        )
        if proc.returncode != 0:
            raise OrcaHostError(
                f"orca agent hooks off failed for {name} (exit {proc.returncode}): {proc.stderr or proc.stdout}"
            )
    return results


_ROLE_ORDER: dict[str, int] = {"supervisor": 0, "orcad": 1, "sidecar": 2}


def _parse_ps_table(stdout: str) -> dict[int, tuple[int, str]]:
    table: dict[int, tuple[int, str]] = {}
    for line in stdout.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        parts = stripped.split(None, 2)
        if len(parts) < 3:
            continue
        try:
            pid = int(parts[0])
            ppid = int(parts[1])
        except ValueError:
            continue
        if pid > 1:
            table[pid] = (ppid, parts[2])
    return table


def _ancestor_pids(pid: int, table: Mapping[int, tuple[int, str]]) -> set[int]:
    ancestors: set[int] = set()
    cur = pid
    while cur > 1 and cur not in ancestors:
        ancestors.add(cur)
        row = table.get(cur)
        if row is None:
            break
        cur = row[0]
    return ancestors


def _read_pid_from_json(path: Path) -> Optional[int]:
    if not path.exists():
        return None
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(raw, dict):
        return None
    pid = raw.get("pid")
    if isinstance(pid, int) and not isinstance(pid, bool) and pid > 1:
        return pid
    return None


def _classify_serve_command(
    command: str,
    *,
    data_dir: Path,
    sidecar_dir: Path,
    from_lock: bool = False,
) -> Optional[str]:
    # Never kill the persistent terminal PTY daemon (daemon-entry.js), which runs
    # in its own session so live terminals survive orcad restarts, nor ourselves.
    if "daemon-entry.js" in command or "orca_host.py" in command or "chrome_crashpad_handler" in command:
        return None
    data_dir_str = str(data_dir)
    sidecar_dir_str = str(sidecar_dir)
    if data_dir_str in command:
        if "serve-supervisor" in command and " serve " in command and "--supervise" in command:
            return "supervisor"
        if "orcad-server.js" in command:
            return "orcad"
        if f"--user-data-dir={sidecar_dir_str}" in command:
            return "sidecar"
    if from_lock:
        lower = command.lower()
        if "orcad-server.js" in command or "orcad" in lower or ("orca" in lower and "serve" in lower):
            return "orcad"
    return None


def find_lingering_serve_pids(
    *,
    home: Optional[Path] = None,
    runner: Runner = _default_runner,
    self_pid: Optional[int] = None,
) -> list[dict[str, Any]]:
    """Find live com.syz51.orca.serve supervisor, orcad-server, and sidecar processes.

    Explicitly excludes the persistent terminal daemon (daemon-entry.js) and the
    current process/ancestors. Lock/runtime JSON PIDs are cross-checked against `ps`
    to guard against PID reuse.
    """
    resolved_home = (home if home is not None else Path.home()).expanduser()
    data_dir = orca_data_dir(resolved_home)
    sidecar_dir = sidecar_data_dir(resolved_home)

    proc = runner(["ps", "-axo", "pid=,ppid=,command="])
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
        raise OrcaHostError(f"ps failed while inspecting Orca serve processes: {detail}")

    table = _parse_ps_table(proc.stdout)
    excluded = _ancestor_pids(os.getpid() if self_pid is None else self_pid, table)

    lock_pids: set[int] = set()
    for path in (orcad_lock_path(resolved_home), orca_runtime_path(resolved_home)):
        pid = _read_pid_from_json(path)
        if pid is not None:
            lock_pids.add(pid)

    found: dict[int, dict[str, Any]] = {}
    for pid, (ppid, command) in table.items():
        if pid in excluded:
            continue
        role = _classify_serve_command(
            command,
            data_dir=data_dir,
            sidecar_dir=sidecar_dir,
            from_lock=(pid in lock_pids),
        )
        if role is not None:
            found[pid] = {"pid": pid, "ppid": ppid, "role": role, "command": command}

    return sorted(found.values(), key=lambda row: (_ROLE_ORDER.get(row["role"], 99), row["pid"]))


def reap_lingering_serve_processes(
    *,
    home: Optional[Path] = None,
    grace_seconds: float = DEFAULT_STOP_GRACE_SECONDS,
    kill_wait_seconds: float = 5.0,
    poll_interval: float = 0.25,
    runner: Runner = _default_runner,
    kill_fn: Callable[[int, int], None] = os.kill,
    sleep_fn: Callable[[float], None] = time.sleep,
    monotonic_fn: Callable[[], float] = time.monotonic,
    self_pid: Optional[int] = None,
) -> dict[str, Any]:
    """Terminate lingering serve/orcad processes with SIGTERM, escalating to SIGKILL."""
    if grace_seconds < 0:
        raise OrcaHostError(f"grace_seconds must be >= 0, got {grace_seconds!r}")

    termed: set[int] = set()
    killed: set[int] = set()

    def _send(rows: Sequence[Mapping[str, Any]], sig: int, bucket: set[int]) -> None:
        for row in rows:
            pid = int(row["pid"])
            if pid in bucket:
                continue
            try:
                kill_fn(pid, sig)
            except ProcessLookupError:
                continue
            except PermissionError as exc:
                raise OrcaHostError(f"permission denied signaling pid {pid} ({row['role']}): {exc}") from exc
            bucket.add(pid)

    def _sigterm_targets(current_rows: Sequence[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
        primary = [r for r in current_rows if r["role"] in ("supervisor", "orcad")]
        return primary if primary else list(current_rows)

    rows = find_lingering_serve_pids(home=home, runner=runner, self_pid=self_pid)
    if not rows:
        return {"termed": [], "killed": [], "remaining": []}

    _send(_sigterm_targets(rows), signal.SIGTERM, termed)
    deadline = monotonic_fn() + grace_seconds
    while rows and monotonic_fn() < deadline:
        sleep_fn(poll_interval)
        rows = find_lingering_serve_pids(home=home, runner=runner, self_pid=self_pid)
        if rows:
            _send(_sigterm_targets(rows), signal.SIGTERM, termed)

    if rows:
        _send(rows, signal.SIGKILL, killed)
        kill_deadline = monotonic_fn() + kill_wait_seconds
        while rows and monotonic_fn() < kill_deadline:
            sleep_fn(poll_interval)
            rows = find_lingering_serve_pids(home=home, runner=runner, self_pid=self_pid)
            if rows:
                _send(rows, signal.SIGKILL, killed)

    if rows:
        summary = ", ".join(f"{r['pid']}({r['role']})" for r in rows)
        raise OrcaHostError(f"lingering Orca serve processes survived SIGKILL: {summary}")

    return {"termed": sorted(termed), "killed": sorted(killed), "remaining": []}


def clear_serve_supervisor_brake(home: Optional[Path] = None) -> bool:
    """Clear serve-supervisor-brake.json so an explicit reload/restart starts clean."""
    brake_path = serve_supervisor_brake_path(home)
    if not brake_path.exists():
        return False
    brake_path.unlink(missing_ok=True)
    return True


def wait_for_serve_ready(
    *,
    home: Optional[Path] = None,
    orca_bin: str = DEFAULT_ORCA_BIN,
    timeout_seconds: float = DEFAULT_READY_TIMEOUT_SECONDS,
    poll_interval: float = 0.5,
    runner: Runner = _default_runner,
    sleep_fn: Callable[[float], None] = time.sleep,
    monotonic_fn: Callable[[], float] = time.monotonic,
    self_pid: Optional[int] = None,
) -> dict[str, Any]:
    """Wait until local orcad reports ready/reachable with a single live orcad PID."""
    resolved_home = (home if home is not None else Path.home()).expanduser()
    cmd = orca_cli_argv(orca_bin, "status", "--environment", "local", "--json")
    run_env = dict(os.environ)
    run_env["HOME"] = str(resolved_home)
    run_env.pop("ORCA_ENVIRONMENT", None)
    run_env.pop("ORCA_PAIRING_CODE", None)

    deadline = monotonic_fn() + max(0.0, timeout_seconds)
    last_detail = "no status response yet"

    while True:
        try:
            proc = runner(cmd, env=run_env, timeout=15.0)
        except subprocess.TimeoutExpired as exc:
            last_detail = f"orca status timed out after {exc.timeout}s"
        else:
            if proc.returncode == 0 and proc.stdout.strip():
                try:
                    payload = json.loads(proc.stdout)
                except json.JSONDecodeError as exc:
                    last_detail = f"invalid JSON from orca status: {exc}"
                else:
                    result = payload.get("result") if isinstance(payload, dict) else None
                    runtime = result.get("runtime") if isinstance(result, dict) else None
                    app = result.get("app") if isinstance(result, dict) else None
                    state = runtime.get("state") if isinstance(runtime, dict) else None
                    reachable = runtime.get("reachable") if isinstance(runtime, dict) else None
                    pid = app.get("pid") if isinstance(app, dict) else None
                    if (
                        isinstance(payload, dict)
                        and payload.get("ok") is True
                        and state == "ready"
                        and reachable is True
                        and isinstance(pid, int)
                        and not isinstance(pid, bool)
                        and pid > 1
                    ):
                        live_rows = find_lingering_serve_pids(home=resolved_home, runner=runner, self_pid=self_pid)
                        orcad_pids = [int(r["pid"]) for r in live_rows if r["role"] == "orcad"]
                        if not orcad_pids or orcad_pids == [pid]:
                            return {
                                "ready": True,
                                "pid": pid,
                                "runtimeId": runtime.get("runtimeId") if isinstance(runtime, dict) else None,
                                "orcad_pids": orcad_pids or [pid],
                            }
                        last_detail = f"multiple/mismatched orcad PIDs active: status={pid}, ps={orcad_pids}"
                    else:
                        last_detail = f"runtime state={state!r}, reachable={reachable!r}, pid={pid!r}"
            else:
                last_detail = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()

        if monotonic_fn() >= deadline:
            live_rows = find_lingering_serve_pids(home=resolved_home, runner=runner, self_pid=self_pid)
            active = ", ".join(f"{r['pid']}({r['role']})" for r in live_rows) or "none"
            raise OrcaHostError(
                f"{LABEL} did not become ready within {timeout_seconds:.1f}s "
                f"(last status: {last_detail}; active serve PIDs: {active})"
            )
        sleep_fn(poll_interval)


def restart_serve(
    *,
    home: Optional[Path] = None,
    plist_path: Optional[Path] = None,
    orca_bin: str = DEFAULT_ORCA_BIN,
    grace_seconds: float = DEFAULT_STOP_GRACE_SECONDS,
    ready_timeout_seconds: float = DEFAULT_READY_TIMEOUT_SECONDS,
    wait_ready: bool = True,
    dry_run: bool = False,
    uid: Optional[int] = None,
    platform: Optional[str] = None,
    runner: Runner = _default_runner,
    kill_fn: Callable[[int, int], None] = os.kill,
    sleep_fn: Callable[[float], None] = time.sleep,
    monotonic_fn: Callable[[], float] = time.monotonic,
    self_pid: Optional[int] = None,
) -> dict[str, Any]:
    """Cleanly restart com.syz51.orca.serve via bootout, stale-PID reaping, and bootstrap."""
    active_platform = sys.platform if platform is None else platform
    if active_platform != "darwin":
        raise OrcaHostError(f"restart-serve is only supported on macOS (darwin), got {active_platform!r}")

    resolved_home = (home if home is not None else Path.home()).expanduser()
    target = plist_path if plist_path is not None else launch_agent_path(resolved_home)
    if not target.exists():
        raise OrcaHostError(f"LaunchAgent plist not found at {target}; run install-serve first")

    resolved_uid = os.getuid() if uid is None else uid
    domain = f"gui/{resolved_uid}"
    service = f"{domain}/{LABEL}"

    if dry_run:
        lingering = find_lingering_serve_pids(home=resolved_home, runner=runner, self_pid=self_pid)
        return {
            "ok": True,
            "dry_run": True,
            "label": LABEL,
            "service": service,
            "plist": str(target),
            "lingering": lingering,
        }

    bootout_timed_out = False
    try:
        runner(["launchctl", "bootout", service], timeout=max(30.0, grace_seconds + 15.0))
    except subprocess.TimeoutExpired:
        bootout_timed_out = True

    reap_report = reap_lingering_serve_processes(
        home=resolved_home,
        grace_seconds=grace_seconds,
        runner=runner,
        kill_fn=kill_fn,
        sleep_fn=sleep_fn,
        monotonic_fn=monotonic_fn,
        self_pid=self_pid,
    )

    # Wait briefly for launchd to finish unregistering the service so bootstrap
    # does not race with teardown (macOS error 5: Input/output error).
    unload_deadline = monotonic_fn() + 5.0
    while monotonic_fn() < unload_deadline:
        chk = runner(["launchctl", "print", service])
        if chk.returncode != 0:
            break
        sleep_fn(0.25)

    brake_cleared = clear_serve_supervisor_brake(resolved_home)

    boot: Optional[subprocess.CompletedProcess[str]] = None
    for attempt in range(3):
        boot = runner(["launchctl", "bootstrap", domain, str(target)])
        if boot.returncode == 0:
            break
        if boot.returncode != 5 or attempt == 2:
            detail = (boot.stderr or boot.stdout or f"exit {boot.returncode}").strip()
            raise OrcaHostError(f"launchctl bootstrap failed: {detail}")
        sleep_fn(1.0)

    readiness: Optional[dict[str, Any]] = None
    if wait_ready:
        readiness = wait_for_serve_ready(
            home=resolved_home,
            orca_bin=orca_bin,
            timeout_seconds=ready_timeout_seconds,
            runner=runner,
            sleep_fn=sleep_fn,
            monotonic_fn=monotonic_fn,
            self_pid=self_pid,
        )

    return {
        "ok": True,
        "dry_run": False,
        "label": LABEL,
        "service": service,
        "plist": str(target),
        "bootout_timed_out": bootout_timed_out,
        "reaped": reap_report,
        "brake_cleared": brake_cleared,
        "readiness": readiness,
    }


def install_serve_plist(
    *,
    bind: str,
    port: int = DEFAULT_PORT,
    home: Optional[Path] = None,
    orca_bin: str = DEFAULT_ORCA_BIN,
    pairing_address: Optional[str] = None,
    output_path: Optional[Path] = None,
    dry_run: bool = False,
    load: bool = True,
    wait_ready: bool = True,
    grace_seconds: float = DEFAULT_STOP_GRACE_SECONDS,
    ready_timeout_seconds: float = DEFAULT_READY_TIMEOUT_SECONDS,
    require_macos_tools: bool = False,
    runner: Runner = _default_runner,
    which: Callable[[str], Optional[str]] = shutil.which,
    kill_fn: Callable[[int, int], None] = os.kill,
    sleep_fn: Callable[[float], None] = time.sleep,
    monotonic_fn: Callable[[], float] = time.monotonic,
) -> dict[str, Any]:
    """Render, validate (xmllint + plutil), atomically write, and optionally reload LaunchAgent."""
    resolved_home = home if home is not None else Path.home()
    target = output_path if output_path is not None else launch_agent_path(resolved_home)
    xml_bytes = render_serve_plist(
        bind=bind,
        port=port,
        home=resolved_home,
        orca_bin=orca_bin,
        pairing_address=pairing_address,
    )
    validate_plist_bytes(
        xml_bytes,
        require_macos_tools=require_macos_tools,
        runner=runner,
        which=which,
    )
    if dry_run:
        return {"ok": True, "dry_run": True, "path": str(target), "plist": xml_bytes.decode("utf-8")}

    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{LABEL}.", suffix=".tmp", dir=str(target.parent))
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(xml_bytes)
        os.chmod(tmp_name, 0o644)
        os.replace(tmp_name, target)
    except BaseException:
        Path(tmp_name).unlink(missing_ok=True)
        raise

    loaded = False
    restart_report: Optional[dict[str, Any]] = None
    if load and sys.platform == "darwin":
        restart_report = restart_serve(
            home=resolved_home,
            plist_path=target,
            orca_bin=orca_bin,
            grace_seconds=grace_seconds,
            ready_timeout_seconds=ready_timeout_seconds,
            wait_ready=wait_ready,
            runner=runner,
            kill_fn=kill_fn,
            sleep_fn=sleep_fn,
            monotonic_fn=monotonic_fn,
        )
        loaded = True

    return {
        "ok": True,
        "dry_run": False,
        "path": str(target),
        "loaded": loaded,
        "restart": restart_report,
    }


PLUGIN_SERVICE_UNAVAILABLE_SNIPPET = "Plugin service is not available on this runtime"
OFFLINE_PLUGIN_CLI_COMMANDS: tuple[str, ...] = (
    "orca plugin types .",
    "orca plugin validate . --json",
    "orca plugin check . --json",
    "orca plugin inspect . --json",
    "orca plugin test . --json",
)
HEADLESS_PLUGIN_FALLBACK_STEPS: tuple[str, ...] = (
    "Run offline plugin CLI checks locally (orca plugin types/validate/check/inspect/test, or bun run verify).",
    "Use headless-browser (Playwright/headless Chromium) for local dark/light visual UI verification.",
    "For host-RPC plugin commands (orca plugin list/shot/open/dev load), target a reachable interactive desktop Orca host via --environment <desktop-host>.",
)


def _extract_orca_error(proc: subprocess.CompletedProcess[str]) -> tuple[Optional[str], str]:
    """Parse an Orca CLI JSON error envelope when present, falling back to stderr/stdout."""
    raw = (proc.stdout or "").strip()
    if raw:
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            payload = None
        if isinstance(payload, dict):
            err = payload.get("error")
            if isinstance(err, dict):
                code = err.get("code") if isinstance(err.get("code"), str) else None
                msg = err.get("message") if isinstance(err.get("message"), str) else ""
                if msg:
                    return code, msg
    detail = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
    return None, detail


def check_plugin_runtime(
    *,
    home: Optional[Path] = None,
    orca_bin: Optional[str] = None,
    environment: str = "local",
    probe_plugin_list: bool = True,
    env: Optional[Mapping[str, str]] = None,
    runner: Runner = _default_runner,
    which: Callable[[str], Optional[str]] = shutil.which,
) -> dict[str, Any]:
    """Inspect whether an Orca runtime exposes PluginService and panel screenshot support.

    Headless Air hosts run `com.syz51.orca.serve` with `ORCA_SERVE_RUNTIME=orcad`, where
    `orcad-server.js` does not initialize `PluginService` and reports
    `desktopWindowStatus = "blocked"` / `installMode = "unsupported-headless-serve"`.
    Offline plugin CLI commands (`types`, `validate`, `check`, `inspect`, `test`) still
    work locally, while host-RPC plugin commands (`list`, `shot`, `open`, `dev load`)
    require an interactive desktop Orca runtime.
    """
    resolved_home = (home if home is not None else Path.home()).expanduser()
    resolved_bin = orca_bin or which("orca") or DEFAULT_ORCA_BIN
    target_env = environment.strip() or "local"

    run_env = dict(os.environ if env is None else env)
    run_env["HOME"] = str(resolved_home)
    if target_env == "local":
        run_env.pop("ORCA_ENVIRONMENT", None)
        run_env.pop("ORCA_PAIRING_CODE", None)

    status_cmd = orca_cli_argv(resolved_bin, "status", "--environment", target_env, "--json")
    try:
        status_proc = runner(status_cmd, env=run_env, timeout=15.0)
    except subprocess.TimeoutExpired as exc:
        return {
            "ok": False,
            "target": target_env,
            "reachable": False,
            "runtime_kind": "unreachable",
            "desktop_window_status": None,
            "install_mode": None,
            "app_version": None,
            "runtime_id": None,
            "plugin_service_available": False,
            "plugin_panel_shot_available": False,
            "plugin_count": None,
            "offline_cli_available": True,
            "offline_cli_commands": list(OFFLINE_PLUGIN_CLI_COMMANDS),
            "reason": f"orca status timed out after {exc.timeout}s",
            "fallback": list(HEADLESS_PLUGIN_FALLBACK_STEPS),
        }

    if status_proc.returncode != 0 or not status_proc.stdout.strip():
        err_code, err_msg = _extract_orca_error(status_proc)
        return {
            "ok": False,
            "target": target_env,
            "reachable": False,
            "runtime_kind": "unreachable",
            "desktop_window_status": None,
            "install_mode": None,
            "app_version": None,
            "runtime_id": None,
            "plugin_service_available": False,
            "plugin_panel_shot_available": False,
            "plugin_count": None,
            "offline_cli_available": True,
            "offline_cli_commands": list(OFFLINE_PLUGIN_CLI_COMMANDS),
            "error_code": err_code,
            "reason": f"orca status failed: {err_msg}",
            "fallback": list(HEADLESS_PLUGIN_FALLBACK_STEPS),
        }

    try:
        status_payload = json.loads(status_proc.stdout)
    except json.JSONDecodeError as exc:
        return {
            "ok": False,
            "target": target_env,
            "reachable": False,
            "runtime_kind": "unreachable",
            "desktop_window_status": None,
            "install_mode": None,
            "app_version": None,
            "runtime_id": None,
            "plugin_service_available": False,
            "plugin_panel_shot_available": False,
            "plugin_count": None,
            "offline_cli_available": True,
            "offline_cli_commands": list(OFFLINE_PLUGIN_CLI_COMMANDS),
            "reason": f"invalid JSON from orca status: {exc}",
            "fallback": list(HEADLESS_PLUGIN_FALLBACK_STEPS),
        }

    result = status_payload.get("result") if isinstance(status_payload, dict) else None
    app = result.get("app") if isinstance(result, dict) and isinstance(result.get("app"), dict) else {}
    runtime = result.get("runtime") if isinstance(result, dict) and isinstance(result.get("runtime"), dict) else {}
    remote_update = (
        runtime.get("remoteUpdateSupport")
        if isinstance(runtime.get("remoteUpdateSupport"), dict)
        else {}
    )
    state = runtime.get("state")
    reachable = runtime.get("reachable") is True
    desktop_window_status = app.get("desktopWindowStatus")
    install_mode = remote_update.get("installMode")
    app_version = runtime.get("appVersion")
    runtime_id = runtime.get("runtimeId")

    if not (isinstance(status_payload, dict) and status_payload.get("ok") is True and state == "ready" and reachable):
        return {
            "ok": False,
            "target": target_env,
            "reachable": reachable,
            "runtime_kind": "unready",
            "desktop_window_status": desktop_window_status,
            "install_mode": install_mode,
            "app_version": app_version,
            "runtime_id": runtime_id,
            "plugin_service_available": False,
            "plugin_panel_shot_available": False,
            "plugin_count": None,
            "offline_cli_available": True,
            "offline_cli_commands": list(OFFLINE_PLUGIN_CLI_COMMANDS),
            "reason": f"Orca runtime is not ready (state={state!r}, reachable={reachable!r})",
            "fallback": list(HEADLESS_PLUGIN_FALLBACK_STEPS),
        }

    is_headless_orcad = (
        install_mode == "unsupported-headless-serve" or desktop_window_status == "blocked"
    )
    runtime_kind = "headless-orcad" if is_headless_orcad else "desktop"
    has_desktop_window = desktop_window_status in ("available", "openable")

    plugin_service_available = not is_headless_orcad
    plugin_count: Optional[int] = None
    plugin_error_code: Optional[str] = None
    plugin_error_message: Optional[str] = None
    ok = True

    if probe_plugin_list:
        list_cmd = orca_cli_argv(resolved_bin, "plugin", "list", "--environment", target_env, "--json")
        try:
            list_proc = runner(list_cmd, env=run_env, timeout=15.0)
        except subprocess.TimeoutExpired as exc:
            plugin_service_available = False
            plugin_error_code = "timeout"
            plugin_error_message = f"orca plugin list timed out after {exc.timeout}s"
            ok = is_headless_orcad
        else:
            if list_proc.returncode == 0 and list_proc.stdout.strip():
                try:
                    list_payload = json.loads(list_proc.stdout)
                except json.JSONDecodeError as exc:
                    plugin_service_available = False
                    plugin_error_code = "invalid_json"
                    plugin_error_message = f"invalid JSON from orca plugin list: {exc}"
                    ok = False
                else:
                    if isinstance(list_payload, dict) and list_payload.get("ok") is True:
                        list_result = list_payload.get("result")
                        plugins = list_result.get("plugins") if isinstance(list_result, dict) else None
                        plugin_service_available = True
                        plugin_count = len(plugins) if isinstance(plugins, list) else None
                    else:
                        plugin_service_available = False
                        plugin_error_code, plugin_error_message = _extract_orca_error(list_proc)
                        expected_unavailable = (
                            is_headless_orcad
                            and PLUGIN_SERVICE_UNAVAILABLE_SNIPPET in plugin_error_message
                        )
                        ok = expected_unavailable
            else:
                plugin_service_available = False
                plugin_error_code, plugin_error_message = _extract_orca_error(list_proc)
                expected_unavailable = (
                    is_headless_orcad
                    and PLUGIN_SERVICE_UNAVAILABLE_SNIPPET in plugin_error_message
                )
                ok = expected_unavailable

    plugin_panel_shot_available = plugin_service_available and has_desktop_window

    if plugin_service_available and plugin_panel_shot_available:
        reason = (
            f"Interactive desktop Orca runtime ({desktop_window_status}) supports "
            "PluginService and panel screenshots."
        )
    elif plugin_service_available:
        reason = (
            f"PluginService responded on {runtime_kind} runtime, but desktopWindowStatus="
            f"{desktop_window_status!r} blocks panel screenshots (`orca plugin shot`)."
        )
    elif is_headless_orcad:
        reason = (
            "Headless orcad runtime (ORCA_SERVE_RUNTIME=orcad, "
            f"desktopWindowStatus={desktop_window_status!r}, installMode={install_mode!r}) "
            "does not initialize PluginService; host-RPC plugin commands (list/shot/open/dev load) "
            "return runtime_error by upstream design."
        )
    else:
        reason = (
            f"Orca plugin list failed on {runtime_kind} runtime: "
            f"{plugin_error_message or 'unknown error'}"
        )

    report: dict[str, Any] = {
        "ok": ok,
        "target": target_env,
        "reachable": True,
        "runtime_kind": runtime_kind,
        "desktop_window_status": desktop_window_status,
        "install_mode": install_mode,
        "app_version": app_version,
        "runtime_id": runtime_id,
        "plugin_service_available": plugin_service_available,
        "plugin_panel_shot_available": plugin_panel_shot_available,
        "plugin_count": plugin_count,
        "offline_cli_available": True,
        "offline_cli_commands": list(OFFLINE_PLUGIN_CLI_COMMANDS),
        "reason": reason,
        "fallback": [] if plugin_panel_shot_available else list(HEADLESS_PLUGIN_FALLBACK_STEPS),
    }
    if plugin_error_code is not None:
        report["plugin_error_code"] = plugin_error_code
    if plugin_error_message is not None:
        report["plugin_error_message"] = plugin_error_message
    return report


_ORCA_ORPHAN_HELPER_MARKERS: tuple[tuple[str, str], ...] = (
    ("Orca Helper (Renderer)", "renderer"),
    ("Orca Helper (GPU)", "gpu"),
    ("Orca Helper (Plugin)", "plugin"),
    ("Orca Helper", "helper"),
    ("orca-runtime", "runtime"),
    ("orca-sidecar", "sidecar"),
    ("orca-menu-bar", "menu-bar"),
    ("Orca Menu Bar.app", "menu-bar"),
    ("orca-provider-exec", "provider-exec"),
)

_ORCA_STAGED_PATH_PREFIXES: tuple[str, ...] = (
    "/private/var/folders/",
    "/var/folders/",
    "/AppTranslocation/",
)

# Match the executable path at the start of a macOS `ps` command line (handling spaces
# inside `.app` bundle paths like `Orca Helper (Renderer).app/Contents/MacOS/Orca Helper (Renderer)`).
_ORCA_BUNDLE_EXEC_RE = re.compile(
    r"^(?P<exec>/(?:[^\n]*?/)?(?:Orca(?:\s+Helper(?:\s+\([^)]+\))?|\s+Menu\s+Bar)?\.app/Contents/"
    r"(?:MacOS/Orca(?:\s+Helper(?:\s+\([^)]+\))?)?|MacOS/orca-[A-Za-z0-9_-]+"
    r"|Frameworks/Orca\s+Helper(?:\s+\([^)]+\))?\.app/Contents/MacOS/Orca\s+Helper(?:\s+\([^)]+\))?"
    r"|Resources/Orca\s+Menu\s+Bar\.app/Contents/MacOS/orca-menu-bar"
    r"|Resources/(?:bin|runtime/bun-aot)/orca-[A-Za-z0-9_-]+)))(?=\s|$)"
)


def _extract_orca_exec_path(command: str) -> Optional[str]:
    """Return the Orca executable path only when `command` is launched from an Orca binary."""
    stripped = command.strip()
    if not stripped or "orca_host.py" in stripped:
        return None
    m = _ORCA_BUNDLE_EXEC_RE.match(stripped)
    if m:
        return m.group("exec")
    first = stripped.split(None, 1)[0]
    base = os.path.basename(first)
    if base in ("orca-runtime", "orca-sidecar", "orca-menu-bar", "orca-provider-exec"):
        return first
    return None


def _classify_orphan_orca_command(ppid: int, command: str) -> Optional[tuple[str, str]]:
    """Return `(role, reason)` if `command` is an orphaned or translocated Orca process.

    Matches strictly on the process executable path (never positional arguments) and
    never flags:
    - `orca_host.py` itself or `chrome_crashpad_handler`
    - Persistent terminal PTY daemon (`daemon-entry.js` / `daemon-host/macos/`)
    - Main desktop `/Applications/Orca.app/Contents/MacOS/Orca`
    - Headless `com.syz51.orca.serve` supervisor or `orcad-server.js`
    """
    exec_path = _extract_orca_exec_path(command)
    if exec_path is None:
        return None
    if "chrome_crashpad_handler" in exec_path:
        return None
    if "daemon-entry.js" in command or "daemon-host/macos/" in exec_path:
        return None
    if "serve-supervisor" in command or "orcad-server.js" in command:
        return None

    # Any Orca executable running out of an evictable Squirrel staging / AppTranslocation
    # temp folder is vulnerable to SIGBUS once macOS purges /var/folders/.
    if any(exec_path.startswith(prefix) or prefix in exec_path for prefix in _ORCA_STAGED_PATH_PREFIXES):
        role = "app"
        for marker, candidate_role in _ORCA_ORPHAN_HELPER_MARKERS:
            if marker in exec_path:
                role = candidate_role
                break
        return (role, "staged_bundle_path")

    if ppid != 1:
        return None

    # Helper/runtime/sidecar/menu-bar/provider-exec processes should always be parented
    # by the main Orca app, orcad, or the persistent PTY daemon — never reparented to init (ppid=1).
    for marker, role in _ORCA_ORPHAN_HELPER_MARKERS:
        if marker in exec_path:
            return (role, "orphaned_ppid_1")
    return None


def find_orphan_orca_processes(
    *,
    runner: Runner = _default_runner,
    self_pid: Optional[int] = None,
) -> list[dict[str, Any]]:
    """Detect orphaned (ppid=1) or Squirrel-staged Orca child processes."""
    proc = runner(["ps", "-axo", "pid=,ppid=,command="])
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
        raise OrcaHostError(f"ps failed while inspecting Orca processes: {detail}")

    table = _parse_ps_table(proc.stdout)
    excluded = _ancestor_pids(os.getpid() if self_pid is None else self_pid, table)

    orphans: list[dict[str, Any]] = []
    for pid, (ppid, command) in table.items():
        if pid in excluded:
            continue
        classified = _classify_orphan_orca_command(ppid, command)
        if classified is None:
            continue
        role, reason = classified
        orphans.append(
            {
                "pid": pid,
                "ppid": ppid,
                "role": role,
                "reason": reason,
                "command": command,
            }
        )
    return sorted(orphans, key=lambda row: (row["reason"], row["role"], row["pid"]))


def check_orphans(
    *,
    runner: Runner = _default_runner,
    self_pid: Optional[int] = None,
) -> dict[str, Any]:
    orphans = find_orphan_orca_processes(runner=runner, self_pid=self_pid)
    return {
        "ok": len(orphans) == 0,
        "orphan_count": len(orphans),
        "orphans": orphans,
    }


def reap_orphans(
    *,
    grace_seconds: float = 10.0,
    kill_wait_seconds: float = 5.0,
    poll_interval: float = 0.25,
    dry_run: bool = False,
    runner: Runner = _default_runner,
    kill_fn: Callable[[int, int], None] = os.kill,
    sleep_fn: Callable[[float], None] = time.sleep,
    monotonic_fn: Callable[[], float] = time.monotonic,
    self_pid: Optional[int] = None,
) -> dict[str, Any]:
    if grace_seconds < 0:
        raise OrcaHostError(f"grace_seconds must be >= 0, got {grace_seconds!r}")
    found = find_orphan_orca_processes(runner=runner, self_pid=self_pid)
    if dry_run or not found:
        return {
            "dry_run": dry_run,
            "found": found,
            "termed": [],
            "killed": [],
            "remaining": found if dry_run else [],
        }

    termed_at: dict[int, float] = {}
    killed: set[int] = set()

    def _send(rows: Sequence[Mapping[str, Any]], sig: int, on_sent: Callable[[int], None]) -> None:
        for row in rows:
            pid = int(row["pid"])
            try:
                kill_fn(pid, sig)
                on_sent(pid)
            except ProcessLookupError:
                continue
            except PermissionError as exc:
                raise OrcaHostError(f"permission denied signaling orphan Orca PID {pid} ({row['role']}): {exc}") from exc

    now_t = monotonic_fn()
    _send(found, signal.SIGTERM, lambda pid: termed_at.setdefault(pid, now_t))
    deadline = now_t + grace_seconds
    remaining = find_orphan_orca_processes(runner=runner, self_pid=self_pid)
    while remaining and monotonic_fn() < deadline:
        # Any newly reparented orphan gets SIGTERM first rather than an immediate SIGKILL.
        newly_seen = [row for row in remaining if int(row["pid"]) not in termed_at]
        if newly_seen:
            t_new = monotonic_fn()
            _send(newly_seen, signal.SIGTERM, lambda pid: termed_at.setdefault(pid, t_new))
        sleep_fn(min(poll_interval, max(0.0, deadline - monotonic_fn())))
        remaining = find_orphan_orca_processes(runner=runner, self_pid=self_pid)

    if remaining:
        # Only escalate PIDs that already received SIGTERM and survived past grace_seconds.
        now_after = monotonic_fn()
        un_termed = [row for row in remaining if int(row["pid"]) not in termed_at]
        if un_termed:
            _send(un_termed, signal.SIGTERM, lambda pid: termed_at.setdefault(pid, now_after))
        eligible_kill = [
            row
            for row in remaining
            if int(row["pid"]) in termed_at and (now_after - termed_at[int(row["pid"])]) >= grace_seconds
        ]
        if eligible_kill:
            _send(eligible_kill, signal.SIGKILL, killed.add)
            kill_deadline = monotonic_fn() + kill_wait_seconds
            remaining = find_orphan_orca_processes(runner=runner, self_pid=self_pid)
            while remaining and monotonic_fn() < kill_deadline:
                sleep_fn(min(poll_interval, max(0.0, kill_deadline - monotonic_fn())))
                remaining = find_orphan_orca_processes(runner=runner, self_pid=self_pid)

    return {
        "dry_run": False,
        "found": found,
        "termed": sorted(termed_at),
        "killed": sorted(killed),
        "remaining": remaining,
    }


def check_repos(
    *,
    orca_bin: Optional[str] = None,
    runner: Runner = _default_runner,
    path_exists: Callable[[str], bool] = os.path.exists,
) -> dict[str, Any]:
    """Audit registered unhidden local Orca repos for missing paths or non-git folders."""
    resolved_bin = orca_bin or shutil.which("orca") or DEFAULT_ORCA_BIN
    clean_env = {k: v for k, v in os.environ.items() if k not in ("ORCA_ENVIRONMENT", "ORCA_PAIRING_CODE")}
    proc = runner(orca_cli_argv(resolved_bin, "repo", "list", "--environment", "local", "--json"), env=clean_env)
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
        raise OrcaHostError(f"orca repo list --json failed: {detail}")
    try:
        payload = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise OrcaHostError(f"invalid JSON from orca repo list: {exc}") from exc
    if not isinstance(payload, dict):
        raise OrcaHostError("unexpected orca repo list payload shape")
    if payload.get("ok") is not True:
        err = payload.get("error")
        detail = err.get("message") if isinstance(err, dict) else str(err or "ok=false")
        raise OrcaHostError(f"orca repo list returned error: {detail}")
    result_obj = payload.get("result")
    if not isinstance(result_obj, dict) or not isinstance(result_obj.get("repos"), list):
        raise OrcaHostError("unexpected orca repo list result shape")
    repos = result_obj["repos"]

    issues: list[dict[str, Any]] = []
    active_local = 0
    for repo in repos:
        if not isinstance(repo, dict):
            continue
        if repo.get("hiddenAt"):
            continue
        host = repo.get("executionHostId") or "local"
        if host != "local":
            continue
        active_local += 1
        repo_path = str(repo.get("path") or "")
        repo_id = str(repo.get("id") or "")
        display_name = str(repo.get("displayName") or "")
        kind = str(repo.get("kind") or "")
        if not repo_path or not path_exists(repo_path):
            issues.append(
                {
                    "id": repo_id,
                    "displayName": display_name,
                    "path": repo_path,
                    "kind": kind,
                    "reason": "missing_path",
                }
            )
        elif kind == "git" and not path_exists(os.path.join(repo_path, ".git")):
            issues.append(
                {
                    "id": repo_id,
                    "displayName": display_name,
                    "path": repo_path,
                    "kind": kind,
                    "reason": "not_a_git_repo",
                }
            )
    return {
        "ok": len(issues) == 0,
        "total_repos": len(repos),
        "active_local_repos": active_local,
        "issues": issues,
    }


def _default_tcp_probe(host: str, port: int, timeout: float) -> tuple[bool, Optional[str]]:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return (True, None)
    except OSError as exc:
        return (False, str(exc))


def check_environments(
    *,
    home: Optional[Path] = None,
    timeout: float = 3.0,
    tcp_probe: Callable[[str, int, float], tuple[bool, Optional[str]]] = _default_tcp_probe,
) -> dict[str, Any]:
    """Audit saved remote Orca runtime endpoints in orca-environments.json (secrets redacted)."""
    env_file = orca_data_dir(home) / "orca-environments.json"
    if not env_file.exists():
        return {"ok": True, "environments": [], "unreachable": []}
    try:
        raw = json.loads(env_file.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise OrcaHostError(f"failed to read {env_file}: {exc}") from exc
    envs = raw.get("environments") if isinstance(raw, dict) else []
    if not isinstance(envs, list):
        envs = []

    results: list[dict[str, Any]] = []
    unreachable: list[dict[str, Any]] = []
    for env in envs:
        if not isinstance(env, dict):
            continue
        env_id = str(env.get("id") or "")
        name = str(env.get("name") or "")
        ep_results: list[dict[str, Any]] = []
        any_reachable = False
        raw_eps = env.get("endpoints")
        for ep in raw_eps if isinstance(raw_eps, list) else []:
            if not isinstance(ep, dict):
                continue
            endpoint_url = str(ep.get("endpoint") or "")
            try:
                parsed = urllib.parse.urlparse(endpoint_url)
                host = parsed.hostname
                port = parsed.port or (443 if parsed.scheme == "wss" else 80 if parsed.scheme == "ws" else None)
            except ValueError:
                host = None
                port = None
                parsed = None
            if not host or port is None or parsed is None or parsed.scheme not in ("ws", "wss"):
                # Never echo raw URLs that may contain userinfo or query tokens.
                safe_ep = f"{parsed.scheme}://<invalid>" if parsed is not None and parsed.scheme else "<invalid>"
                entry = {
                    "id": str(ep.get("id") or ""),
                    "endpoint": safe_ep,
                    "reachable": False,
                    "error": "invalid_endpoint_url",
                }
            else:
                safe_host = f"[{host}]" if ":" in host else host
                safe_ep = f"{parsed.scheme}://{safe_host}:{port}"
                ok, err = tcp_probe(host, port, timeout)
                entry = {
                    "id": str(ep.get("id") or ""),
                    "endpoint": safe_ep,
                    "reachable": ok,
                    "error": err,
                }
                if ok:
                    any_reachable = True
            ep_results.append(entry)
        env_row = {
            "id": env_id,
            "name": name,
            "reachable": any_reachable,
            "endpoints": ep_results,
        }
        results.append(env_row)
        if not any_reachable:
            unreachable.append(env_row)
    return {
        "ok": len(unreachable) == 0,
        "environments": results,
        "unreachable": unreachable,
    }


def install_cli_wrapper(
    *,
    home: Optional[Path] = None,
    wrapper_path: Path = DEFAULT_CLI_WRAPPER_PATH,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Install `~/.local/bin/orca` as a symlink to the dotfiles `orca/bin/orca` wrapper."""
    resolved_home = (home if home is not None else Path.home()).expanduser()
    resolved_wrapper = wrapper_path.expanduser().resolve()
    if not resolved_wrapper.is_file():
        raise OrcaHostError(f"Orca CLI wrapper not found at {resolved_wrapper}")
    if not os.access(resolved_wrapper, os.X_OK):
        raise OrcaHostError(f"Orca CLI wrapper is not executable: {resolved_wrapper}")

    link = local_cli_path(resolved_home)
    previous_target: Optional[str] = None
    if os.path.lexists(link):
        if link.is_symlink():
            previous_target = os.readlink(link)
        elif link.is_dir():
            raise OrcaHostError(f"refusing to replace directory at {link}")
        else:
            previous_target = "<regular file>"

    if dry_run:
        return {
            "ok": True,
            "dry_run": True,
            "link": str(link),
            "target": str(resolved_wrapper),
            "previous": previous_target,
        }

    link.parent.mkdir(parents=True, exist_ok=True)
    tmp_link = link.parent / f".orca.link.{os.getpid()}.tmp"
    tmp_link.unlink(missing_ok=True)
    try:
        tmp_link.symlink_to(resolved_wrapper)
        os.replace(tmp_link, link)
    except BaseException:
        tmp_link.unlink(missing_ok=True)
        raise

    return {
        "ok": True,
        "dry_run": False,
        "link": str(link),
        "target": str(resolved_wrapper),
        "previous": previous_target,
    }


def _inspect_tccd_health(
    *,
    uid: Optional[int] = None,
    thread_warn_threshold: int = DEFAULT_TCCD_THREAD_WARN_THRESHOLD,
    runner: Runner = _default_runner,
) -> dict[str, Any]:
    """Check whether per-user macOS `tccd` shows signs of a wedged TCC prompt."""
    resolved_uid = os.getuid() if uid is None else uid
    ps_proc = runner(["ps", "-axo", "pid=,uid=,command="], timeout=5.0)
    if ps_proc.returncode != 0:
        detail = (ps_proc.stderr or ps_proc.stdout or f"exit {ps_proc.returncode}").strip()
        return {"checked": False, "wedged_suspected": False, "error": f"ps failed: {detail}"}

    tccd_pid: Optional[int] = None
    unc_pids: list[int] = []
    for line in ps_proc.stdout.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) < 3:
            continue
        try:
            pid = int(parts[0])
            proc_uid = int(parts[1])
        except ValueError:
            continue
        cmd = parts[2]
        if proc_uid != resolved_uid:
            continue
        if cmd == "/System/Library/PrivateFrameworks/TCC.framework/Support/tccd":
            tccd_pid = pid
        elif "UserNotificationCenter.app/Contents/MacOS/UserNotificationCenter" in cmd:
            unc_pids.append(pid)

    thread_count: Optional[int] = None
    if tccd_pid is not None:
        th_proc = runner(["ps", "-M", "-p", str(tccd_pid)], timeout=5.0)
        if th_proc.returncode == 0:
            lines = [ln for ln in th_proc.stdout.splitlines() if ln.strip()]
            # Subtract header row from `ps -M`.
            thread_count = max(0, len(lines) - 1)

    wedged = bool(
        thread_count is not None
        and thread_count >= thread_warn_threshold
        and len(unc_pids) > 0
    )
    return {
        "checked": True,
        "tccd_pid": tccd_pid,
        "tccd_threads": thread_count,
        "user_notification_center_pids": sorted(unc_pids),
        "thread_warn_threshold": thread_warn_threshold,
        "wedged_suspected": wedged,
    }


def check_cli_health(
    *,
    home: Optional[Path] = None,
    orca_bin: Optional[str] = None,
    expected_wrapper: Path = DEFAULT_CLI_WRAPPER_PATH,
    max_version_seconds: float = DEFAULT_CLI_MAX_VERSION_SECONDS,
    tccd_thread_warn: int = DEFAULT_TCCD_THREAD_WARN_THRESHOLD,
    check_tccd: Optional[bool] = None,
    strict_tcc: bool = False,
    uid: Optional[int] = None,
    env: Optional[Mapping[str, str]] = None,
    runner: Runner = _default_runner,
    which: Callable[[str], Optional[str]] = shutil.which,
    monotonic_fn: Callable[[], float] = time.monotonic,
) -> dict[str, Any]:
    """Audit `~/.local/bin/orca` wrapper safety, `orca --version` latency, and macOS `tccd` state."""
    resolved_home = (home if home is not None else Path.home()).expanduser()
    link = local_cli_path(resolved_home)
    expected_resolved = expected_wrapper.expanduser().resolve() if expected_wrapper.exists() else None

    violations: list[str] = []
    warnings: list[str] = []
    launcher_kind = "missing"
    link_target: Optional[str] = None
    link_resolved: Optional[str] = None

    if os.path.lexists(link):
        if link.is_symlink():
            link_target = os.readlink(link)
            try:
                resolved = link.resolve(strict=True)
            except OSError:
                launcher_kind = "broken_symlink"
                violations.append(f"{link} is a broken symlink -> {link_target}")
            else:
                link_resolved = str(resolved)
                if expected_resolved is not None and resolved == expected_resolved:
                    launcher_kind = "wrapper_symlink"
                elif ".app/" in resolved.as_posix():
                    launcher_kind = "direct_app_symlink"
                    violations.append(
                        f"{link} points directly into an .app bundle ({resolved}); "
                        "direct .app shebang execve triggers kTCCServiceSystemPolicyAppBundles stalls. "
                        "Install the dotfiles wrapper via `orca_host.py install-cli`."
                    )
                else:
                    launcher_kind = "other_symlink"
        elif link.is_file() and os.access(link, os.X_OK):
            launcher_kind = "standalone_wrapper"
            link_resolved = str(link.resolve())
        else:
            launcher_kind = "not_executable"
            violations.append(f"{link} exists but is not an executable launcher")
    elif orca_bin is None:
        violations.append(
            f"{link} is missing; install the dotfiles wrapper via `orca_host.py install-cli`"
        )

    resolved_bin = orca_bin or (str(link) if os.path.lexists(link) else None) or which("orca") or DEFAULT_ORCA_BIN
    if orca_bin is not None and _is_app_bundle_bash_script(orca_bin) is not None:
        violations.append(
            f"orca_bin ({orca_bin}) invokes an .app bundle bash script directly; use {link} wrapper instead"
        )

    run_env = dict(os.environ if env is None else env)
    run_env["HOME"] = str(resolved_home)
    version: Optional[str] = None
    elapsed_seconds: Optional[float] = None
    version_ok = False
    probe_timeout = max(5.0, max_version_seconds + 3.0)

    t0 = monotonic_fn()
    try:
        proc = runner([resolved_bin, "--version"], env=run_env, timeout=probe_timeout)
    except subprocess.TimeoutExpired:
        elapsed_seconds = round(monotonic_fn() - t0, 3)
        violations.append(
            f"`{resolved_bin} --version` timed out after {probe_timeout:.1f}s "
            f"(limit {max_version_seconds:.1f}s)"
        )
    except OSError as exc:
        elapsed_seconds = round(monotonic_fn() - t0, 3)
        violations.append(f"failed to execute `{resolved_bin} --version`: {exc}")
    else:
        elapsed_seconds = round(monotonic_fn() - t0, 3)
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
            violations.append(f"`{resolved_bin} --version` failed (exit {proc.returncode}): {detail}")
        else:
            version = proc.stdout.strip()
            if elapsed_seconds > max_version_seconds:
                violations.append(
                    f"`{resolved_bin} --version` took {elapsed_seconds:.3f}s "
                    f"(exceeds {max_version_seconds:.1f}s limit)"
                )
            else:
                version_ok = True

    should_check_tccd = (sys.platform == "darwin") if check_tccd is None else check_tccd
    tccd_info: Optional[dict[str, Any]] = None
    if should_check_tccd:
        tccd_info = _inspect_tccd_health(
            uid=uid,
            thread_warn_threshold=tccd_thread_warn,
            runner=runner,
        )
        if tccd_info.get("wedged_suspected"):
            msg = (
                f"macOS user tccd (pid {tccd_info['tccd_pid']}) has {tccd_info['tccd_threads']} threads "
                f"while UserNotificationCenter (pids {tccd_info['user_notification_center_pids']}) is open; "
                "an unanswered TCC permission dialog is likely blocking kernel Sandbox approval upcalls "
                "(5s watchdog timeouts). Dismiss the UserNotificationCenter prompt on the host screen."
            )
            warnings.append(msg)
            if strict_tcc:
                violations.append(msg)

    return {
        "ok": len(violations) == 0,
        "local_cli": str(link),
        "launcher_kind": launcher_kind,
        "link_target": link_target,
        "link_resolved": link_resolved,
        "orca_bin": resolved_bin,
        "version": version,
        "version_ok": version_ok,
        "elapsed_seconds": elapsed_seconds,
        "max_version_seconds": max_version_seconds,
        "tccd": tccd_info,
        "warnings": warnings,
        "violations": violations,
    }


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Orca macOS host setup, plist validation, and parity guardrails.")
    sub = p.add_subparsers(dest="cmd", required=True)

    p_render = sub.add_parser("render-plist", help="Render and validate com.syz51.orca.serve.plist")
    p_render.add_argument("--bind", required=True, help="Private/Tailscale bind IP (e.g. Air Tailscale IP)")
    p_render.add_argument("--pairing-address", default=None, help="Pairing IP (defaults to --bind)")
    p_render.add_argument("--port", type=int, default=DEFAULT_PORT, help="Listen port (default 6768)")
    p_render.add_argument("--home", type=Path, default=None, help="Override HOME directory")
    p_render.add_argument("--orca-bin", default=DEFAULT_ORCA_BIN, help="Path to orca binary")
    p_render.add_argument("--output", type=Path, default=None, help="Optional file path to write")
    p_render.add_argument("--dry-run", action="store_true", help="Print rendered plist to stdout")

    p_install = sub.add_parser("install-serve", help="Render, validate, write, and load Air LaunchAgent")
    p_install.add_argument("--bind", required=True, help="Private/Tailscale bind IP")
    p_install.add_argument("--pairing-address", default=None, help="Pairing IP (defaults to --bind)")
    p_install.add_argument("--port", type=int, default=DEFAULT_PORT, help="Listen port (default 6768)")
    p_install.add_argument("--home", type=Path, default=None, help="Override HOME directory")
    p_install.add_argument("--orca-bin", default=DEFAULT_ORCA_BIN, help="Path to orca binary")
    p_install.add_argument("--output", type=Path, default=None, help="Override target LaunchAgent path")
    p_install.add_argument("--dry-run", action="store_true", help="Validate and print plist without writing")
    p_install.add_argument("--no-load", action="store_true", help="Write plist without calling launchctl")
    p_install.add_argument("--no-wait", action="store_true", help="Do not wait for local orcad readiness after load")
    p_install.add_argument(
        "--grace-seconds",
        type=float,
        default=DEFAULT_STOP_GRACE_SECONDS,
        help=f"Seconds to wait after SIGTERM before SIGKILL on lingering orcad PIDs (default {DEFAULT_STOP_GRACE_SECONDS})",
    )
    p_install.add_argument(
        "--ready-timeout",
        type=float,
        default=DEFAULT_READY_TIMEOUT_SECONDS,
        help=f"Seconds to wait for local orcad readiness (default {DEFAULT_READY_TIMEOUT_SECONDS})",
    )

    p_restart = sub.add_parser(
        "restart-serve",
        help="Cleanly restart com.syz51.orca.serve, reaping lingering orcad PIDs before bootstrap",
    )
    p_restart.add_argument("--home", type=Path, default=None, help="Override HOME directory")
    p_restart.add_argument("--plist", type=Path, default=None, help="Override LaunchAgent plist path")
    p_restart.add_argument("--orca-bin", default=DEFAULT_ORCA_BIN, help="Path to orca binary")
    p_restart.add_argument(
        "--grace-seconds",
        type=float,
        default=DEFAULT_STOP_GRACE_SECONDS,
        help=f"Seconds to wait after SIGTERM before SIGKILL on lingering orcad PIDs (default {DEFAULT_STOP_GRACE_SECONDS})",
    )
    p_restart.add_argument(
        "--ready-timeout",
        type=float,
        default=DEFAULT_READY_TIMEOUT_SECONDS,
        help=f"Seconds to wait for local orcad readiness (default {DEFAULT_READY_TIMEOUT_SECONDS})",
    )
    p_restart.add_argument("--no-wait", action="store_true", help="Do not wait for local orcad readiness")
    p_restart.add_argument("--dry-run", action="store_true", help="List lingering PIDs without restarting")
    p_restart.add_argument("--json", action="store_true", help="Emit JSON output")

    p_disable = sub.add_parser("disable-hooks", help="Disable Orca status hooks on default + sidecar profiles")
    p_disable.add_argument("--home", type=Path, default=None, help="Override HOME directory")
    p_disable.add_argument("--orca-bin", default=None, help="Path to orca binary")
    p_disable.add_argument("--dry-run", action="store_true", help="Print planned commands without executing")

    p_ch = sub.add_parser("check-hooks", help="Verify default + sidecar hooks are off and hooks.json is clean")
    p_ch.add_argument("--home", type=Path, default=None, help="Override HOME directory")
    p_ch.add_argument("--hooks-json", type=Path, default=None, help="Override gemini/hooks.json path")
    p_ch.add_argument("--json", action="store_true", help="Emit JSON output")

    p_cs = sub.add_parser("check-settings", help="Audit Pro/Air Orca settings parity (read-only)")
    p_cs.add_argument("--home", type=Path, default=None, help="Override HOME directory")
    p_cs.add_argument("--managed-prefs", type=Path, default=MANAGED_PREFS_PATH, help="Override Managed Preferences plist")
    p_cs.add_argument("--hooks-json", type=Path, default=None, help="Override gemini/hooks.json path")
    p_cs.add_argument("--json", action="store_true", help="Emit JSON output")

    p_cpr = sub.add_parser(
        "check-plugin-runtime",
        help="Check whether the Orca runtime exposes PluginService / panel shots and print headless fallback guidance",
    )
    p_cpr.add_argument("--home", type=Path, default=None, help="Override HOME directory")
    p_cpr.add_argument("--orca-bin", default=None, help="Path to orca binary")
    p_cpr.add_argument(
        "--environment",
        default="local",
        help="Orca environment selector to inspect (default: local)",
    )
    p_cpr.add_argument(
        "--no-probe-plugin-list",
        action="store_true",
        help="Skip probing `orca plugin list --json` and classify from `orca status` only",
    )
    p_cpr.add_argument(
        "--require-plugin-service",
        action="store_true",
        help="Exit 1 if PluginService is unavailable on the target runtime",
    )
    p_cpr.add_argument(
        "--require-panel-shot",
        action="store_true",
        help="Exit 1 if `orca plugin shot` is unavailable on the target runtime",
    )
    p_cpr.add_argument("--json", action="store_true", help="Emit JSON output")

    p_co = sub.add_parser(
        "check-orphans",
        help="Detect orphaned (ppid=1) or Squirrel-staged Orca child processes",
    )
    p_co.add_argument("--json", action="store_true", help="Emit JSON output")

    p_ro = sub.add_parser(
        "reap-orphans",
        help="Terminate orphaned (ppid=1) or Squirrel-staged Orca child processes (preserves main app, orcad, and PTY daemon)",
    )
    p_ro.add_argument("--grace-seconds", type=float, default=10.0, help="Seconds to wait after SIGTERM before SIGKILL")
    p_ro.add_argument("--dry-run", action="store_true", help="List detected orphans without sending signals")
    p_ro.add_argument("--json", action="store_true", help="Emit JSON output")

    p_cr = sub.add_parser(
        "check-repos",
        help="Audit unhidden local Orca repos for missing filesystem paths or non-git directories",
    )
    p_cr.add_argument("--orca-bin", default=None, help="Path to orca binary")
    p_cr.add_argument("--json", action="store_true", help="Emit JSON output")

    p_ce = sub.add_parser(
        "check-environments",
        help="Check TCP reachability of saved remote Orca environments in orca-environments.json",
    )
    p_ce.add_argument("--home", type=Path, default=None, help="Override HOME directory")
    p_ce.add_argument("--timeout", type=float, default=3.0, help="TCP probe timeout in seconds (default 3.0)")
    p_ce.add_argument("--json", action="store_true", help="Emit JSON output")

    p_icli = sub.add_parser(
        "install-cli",
        help="Install ~/.local/bin/orca symlink to the dotfiles orca/bin/orca bash-invoking wrapper",
    )
    p_icli.add_argument("--home", type=Path, default=None, help="Override HOME directory")
    p_icli.add_argument(
        "--wrapper",
        type=Path,
        default=DEFAULT_CLI_WRAPPER_PATH,
        help="Override path to orca/bin/orca wrapper script",
    )
    p_icli.add_argument("--dry-run", action="store_true", help="Print planned symlink without writing")
    p_icli.add_argument("--json", action="store_true", help="Emit JSON output")

    p_ccli = sub.add_parser(
        "check-cli",
        help="Verify ~/.local/bin/orca avoids direct .app shebang execve, completes --version <2s, and check user tccd health",
    )
    p_ccli.add_argument("--home", type=Path, default=None, help="Override HOME directory")
    p_ccli.add_argument("--orca-bin", default=None, help="Override orca executable to benchmark")
    p_ccli.add_argument(
        "--wrapper",
        type=Path,
        default=DEFAULT_CLI_WRAPPER_PATH,
        help="Expected path to dotfiles orca/bin/orca wrapper",
    )
    p_ccli.add_argument(
        "--max-seconds",
        type=float,
        default=DEFAULT_CLI_MAX_VERSION_SECONDS,
        help=f"Maximum allowed wall time for `orca --version` (default {DEFAULT_CLI_MAX_VERSION_SECONDS})",
    )
    p_ccli.add_argument(
        "--strict-tcc",
        action="store_true",
        help="Fail (exit 1) when user tccd appears wedged on an unanswered UserNotificationCenter prompt",
    )
    p_ccli.add_argument("--json", action="store_true", help="Emit JSON output")

    return p


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.cmd == "render-plist":
            res = install_serve_plist(
                bind=args.bind,
                port=args.port,
                home=args.home,
                orca_bin=args.orca_bin,
                pairing_address=args.pairing_address,
                output_path=args.output,
                dry_run=(args.dry_run or args.output is None),
                load=False,
                require_macos_tools=(sys.platform == "darwin"),
            )
            if res["dry_run"]:
                sys.stdout.write(res["plist"])
            else:
                print(f"Wrote validated plist to {res['path']}")
            return 0

        if args.cmd == "install-serve":
            res = install_serve_plist(
                bind=args.bind,
                port=args.port,
                home=args.home,
                orca_bin=args.orca_bin,
                pairing_address=args.pairing_address,
                output_path=args.output,
                dry_run=args.dry_run,
                load=not args.no_load,
                wait_ready=not args.no_wait,
                grace_seconds=args.grace_seconds,
                ready_timeout_seconds=args.ready_timeout,
                require_macos_tools=(sys.platform == "darwin"),
            )
            if res["dry_run"]:
                sys.stdout.write(res["plist"])
            else:
                state = "loaded" if res.get("loaded") else "written (not loaded)"
                restart_info = res.get("restart") or {}
                ready = restart_info.get("readiness") or {}
                pid_note = f" (orcad pid {ready['pid']})" if ready.get("pid") else ""
                print(f"{LABEL}: {state} at {res['path']}{pid_note}")
            return 0

        if args.cmd == "restart-serve":
            res = restart_serve(
                home=args.home,
                plist_path=args.plist,
                orca_bin=args.orca_bin,
                grace_seconds=args.grace_seconds,
                ready_timeout_seconds=args.ready_timeout,
                wait_ready=not args.no_wait,
                dry_run=args.dry_run,
            )
            if args.json:
                print(json.dumps(res, indent=2))
            elif res["dry_run"]:
                pids = ", ".join(f"{r['pid']}({r['role']})" for r in res["lingering"]) or "none"
                print(f"[dry-run] {LABEL}: plist={res['plist']} lingering={pids}")
            else:
                reaped = res["reaped"]
                ready = res.get("readiness") or {}
                pid_note = f"ready pid={ready['pid']}" if ready.get("pid") else "bootstrapped"
                bootout_note = " bootout_timed_out=True" if res.get("bootout_timed_out") else ""
                print(
                    f"{LABEL}: restarted ({pid_note}; "
                    f"termed={reaped['termed']} killed={reaped['killed']} "
                    f"brake_cleared={res['brake_cleared']}{bootout_note})"
                )
            return 0

        if args.cmd == "disable-hooks":
            rows = disable_hooks(home=args.home, orca_bin=args.orca_bin, dry_run=args.dry_run)
            for row in rows:
                prefix = "[dry-run] " if row["dry_run"] else ""
                env_note = f"ORCA_USER_DATA_PATH={row['ORCA_USER_DATA_PATH']!r} " if row["ORCA_USER_DATA_PATH"] else ""
                print(f"{prefix}{row['profile']}: {env_note}{' '.join(row['cmd'])}")
            return 0

        if args.cmd == "check-hooks":
            report = check_hooks_state(home=args.home, hooks_json_path=args.hooks_json)
            if args.json:
                print(json.dumps(report, indent=2))
            else:
                status = "OK" if report["ok"] else "FAIL"
                print(f"orca check-hooks: {status}")
                for pname, info in report["profiles"].items():
                    print(f"  {pname}: present={info['present']} agentStatusHooksEnabled={info['agentStatusHooksEnabled']}")
                for v in report["violations"]:
                    print(f"  VIOLATION: {v}")
            return 0 if report["ok"] else 1

        if args.cmd == "check-settings":
            report = check_settings_parity(
                home=args.home,
                managed_prefs_path=args.managed_prefs,
                hooks_json_path=args.hooks_json,
            )
            if args.json:
                print(json.dumps(report, indent=2))
            else:
                status = "OK" if report["ok"] else "FAIL"
                print(f"orca check-settings: {status}")
                for pname, info in report["profiles"].items():
                    print(f"  profile[{pname}]: present={info['present']} agentStatusHooksEnabled={info['agentStatusHooksEnabled']}")
                for k, v in sorted(report["settings"].items()):
                    print(f"  {k}: {json.dumps(v)}")
                for v in report["violations"]:
                    print(f"  VIOLATION: {v}")
            return 0 if report["ok"] else 1

        if args.cmd == "check-plugin-runtime":
            report = check_plugin_runtime(
                home=args.home,
                orca_bin=args.orca_bin,
                environment=args.environment,
                probe_plugin_list=not args.no_probe_plugin_list,
            )
            if args.json:
                print(json.dumps(report, indent=2))
            else:
                status = "OK" if report["ok"] else "FAIL"
                print(f"orca check-plugin-runtime ({report['target']}): {status} [{report['runtime_kind']}]")
                print(
                    f"  plugin_service_available={report['plugin_service_available']} "
                    f"plugin_panel_shot_available={report['plugin_panel_shot_available']} "
                    f"desktop_window_status={report['desktop_window_status']} "
                    f"install_mode={report['install_mode']}"
                )
                if report.get("plugin_count") is not None:
                    print(f"  plugin_count={report['plugin_count']}")
                print(f"  reason: {report['reason']}")
                if report.get("fallback"):
                    print("  fallback:")
                    for step in report["fallback"]:
                        print(f"    - {step}")
            passed = bool(report["ok"])
            if args.require_plugin_service and not report["plugin_service_available"]:
                passed = False
            if args.require_panel_shot and not report["plugin_panel_shot_available"]:
                passed = False
            return 0 if passed else 1

        if args.cmd == "check-orphans":
            report = check_orphans()
            if args.json:
                print(json.dumps(report, indent=2))
            else:
                status = "OK" if report["ok"] else "FAIL"
                print(f"orca check-orphans: {status} ({report['orphan_count']} orphaned process(es))")
                for row in report["orphans"]:
                    print(
                        f"  ORPHAN pid={row['pid']} ppid={row['ppid']} "
                        f"role={row['role']} reason={row['reason']} cmd={row['command'][:120]}"
                    )
            return 0 if report["ok"] else 1

        if args.cmd == "reap-orphans":
            report = reap_orphans(grace_seconds=args.grace_seconds, dry_run=args.dry_run)
            if args.json:
                print(json.dumps(report, indent=2))
            elif report["dry_run"]:
                pids = ", ".join(f"{r['pid']}({r['role']}:{r['reason']})" for r in report["found"]) or "none"
                print(f"[dry-run] orca reap-orphans: found={pids}")
            else:
                print(
                    f"orca reap-orphans: found={len(report['found'])} "
                    f"termed={report['termed']} killed={report['killed']} "
                    f"remaining={len(report['remaining'])}"
                )
            return 0 if (report["dry_run"] or not report["remaining"]) else 1

        if args.cmd == "check-repos":
            report = check_repos(orca_bin=args.orca_bin)
            if args.json:
                print(json.dumps(report, indent=2))
            else:
                status = "OK" if report["ok"] else "FAIL"
                print(
                    f"orca check-repos: {status} "
                    f"(active_local={report['active_local_repos']}, issues={len(report['issues'])})"
                )
                for issue in report["issues"]:
                    print(
                        f"  ISSUE {issue['reason']}: {issue['displayName']} ({issue['path']}) "
                        f"-> orca repo hide --repo id:{issue['id']}"
                    )
            return 0 if report["ok"] else 1

        if args.cmd == "check-environments":
            report = check_environments(home=args.home, timeout=args.timeout)
            if args.json:
                print(json.dumps(report, indent=2))
            else:
                status = "OK" if report["ok"] else "FAIL"
                print(
                    f"orca check-environments: {status} "
                    f"(total={len(report['environments'])}, unreachable={len(report['unreachable'])})"
                )
                for env in report["environments"]:
                    eps = ", ".join(
                        f"{ep['endpoint']}({'ok' if ep['reachable'] else ep['error']})"
                        for ep in env["endpoints"]
                    )
                    print(f"  {env['name']} ({env['id'][:8]}): reachable={env['reachable']} [{eps}]")
            return 0 if report["ok"] else 1

        if args.cmd == "install-cli":
            res = install_cli_wrapper(
                home=args.home,
                wrapper_path=args.wrapper,
                dry_run=args.dry_run,
            )
            if args.json:
                print(json.dumps(res, indent=2))
            else:
                prefix = "[dry-run] " if res["dry_run"] else ""
                prev = f" (was {res['previous']})" if res.get("previous") else ""
                print(f"{prefix}orca install-cli: {res['link']} -> {res['target']}{prev}")
            return 0

        if args.cmd == "check-cli":
            report = check_cli_health(
                home=args.home,
                orca_bin=args.orca_bin,
                expected_wrapper=args.wrapper,
                max_version_seconds=args.max_seconds,
                strict_tcc=args.strict_tcc,
            )
            if args.json:
                print(json.dumps(report, indent=2))
            else:
                status = "OK" if report["ok"] else "FAIL"
                elapsed = (
                    f"{report['elapsed_seconds']:.3f}s"
                    if report.get("elapsed_seconds") is not None
                    else "n/a"
                )
                print(
                    f"orca check-cli: {status} "
                    f"(launcher={report['launcher_kind']}, version={report['version']!r}, elapsed={elapsed})"
                )
                tccd = report.get("tccd")
                if isinstance(tccd, dict) and tccd.get("checked"):
                    print(
                        f"  tccd: pid={tccd.get('tccd_pid')} threads={tccd.get('tccd_threads')} "
                        f"unc_pids={tccd.get('user_notification_center_pids')} "
                        f"wedged_suspected={tccd.get('wedged_suspected')}"
                    )
                for w in report["warnings"]:
                    print(f"  WARNING: {w}")
                for v in report["violations"]:
                    print(f"  VIOLATION: {v}")
            return 0 if report["ok"] else 1

    except OrcaHostError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
