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
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any, Callable, Mapping, Optional, Sequence

LABEL = "com.syz51.orca.serve"
DEFAULT_PORT = 6768
DEFAULT_ORCA_BIN = "/Applications/Orca.app/Contents/Resources/bin/orca"
TEMPLATE_PATH = Path(__file__).resolve().parent / "com.syz51.orca.serve.plist"
MANAGED_PREFS_PATH = Path("/Library/Managed Preferences/com.stablyai.orca.plist")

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
    rendered["ProgramArguments"] = [
        orca_bin.strip(),
        "serve",
        "--port",
        str(int(port)),
        "--bind",
        checked_bind,
        "--pairing-address",
        checked_pairing,
        "--refuse-public",
        "--supervise",
    ]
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
        cmd = [resolved_bin, "agent", "hooks", "off"]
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
    require_macos_tools: bool = False,
    runner: Runner = _default_runner,
    which: Callable[[str], Optional[str]] = shutil.which,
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
    if load and sys.platform == "darwin":
        domain = f"gui/{os.getuid()}"
        runner(["launchctl", "bootout", domain, str(target)])
        boot = runner(["launchctl", "bootstrap", domain, str(target)])
        if boot.returncode != 0:
            raise OrcaHostError(f"launchctl bootstrap failed: {boot.stderr or boot.stdout}")
        loaded = True

    return {"ok": True, "dry_run": False, "path": str(target), "loaded": loaded}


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
                require_macos_tools=(sys.platform == "darwin"),
            )
            if res["dry_run"]:
                sys.stdout.write(res["plist"])
            else:
                state = "loaded" if res.get("loaded") else "written (not loaded)"
                print(f"{LABEL}: {state} at {res['path']}")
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

    except OrcaHostError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
