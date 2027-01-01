"""Declarative Layer-3 cockpit registry loader, validator, and overlay merger.

Reads ~/.config/agents/cockpit-paths.toml with optional host overlay
~/.local/state/agents/cockpit-paths.local.toml (schema_version = 1).
"""

from __future__ import annotations

import copy
import math
import os
import re
import sys
import tomllib
from pathlib import Path
from typing import Any, Mapping, Optional

SCHEMA_VERSION = 1
MANDATORY_SECRET_EXCLUDES: tuple[str, ...] = (
    "~/.local/state/agent-board/secrets",
    "~/.local/share/agent-board/token",
    "~/.config/gh/hosts.yml",
    "~/.local/share/shell/secrets.zsh",
    "~/Library/Application Support/orca/antigravity-accounts/vault",
    "~/Library/Application Support/orca/orca-e2ee-keypair.json",
    "~/Library/Application Support/orca/agent-session-authority.key",
)
CASE_INSENSITIVE = sys.platform == "darwin"
_SQL_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_GLOB_META_RE = re.compile(r"[*?\[]")


class CockpitPathsError(ValueError):
    """Raised when cockpit-paths.toml or its local overlay is invalid or violates safety invariants."""


def default_fallback_registry() -> dict[str, Any]:
    return {
        "schema_version": SCHEMA_VERSION,
        "core": {
            "transcript_globs": [
                "~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript.jsonl",
                "~/.local/share/agent-board/state/transcripts/**/*.jsonl",
            ],
            "worktree_roots": ["~/.local/share/agent-board/worktrees"],
            "noise_path_fragments": [
                ".system_generated",
                "antigravity-cli/brain",
                "antigravity-acp/brain",
                ".gemini/config",
                ".gemini/antigravity-cli",
            ],
            "exclude_paths": list(MANDATORY_SECRET_EXCLUDES),
            "retention": {
                "lsof_guard": True,
                "roots": [
                    {
                        "path": "~/.gemini/antigravity-cli/brain",
                        "kind": "brain",
                        "max_age_days": 30,
                    },
                ],
                "exclude": list(MANDATORY_SECRET_EXCLUDES),
            },
        },
        "project_backups": [
            {
                "id": "investment",
                "root": "~/Developer/investment",
                "allowlist": ["sources", ".research"],
                "legacy": False,
                "exclude": list(MANDATORY_SECRET_EXCLUDES),
            },
            {
                "id": "investment-state",
                "root": "~/.local/state/investment",
                "allowlist": ["portfolio", "reports"],
                "legacy": False,
                "exclude": list(MANDATORY_SECRET_EXCLUDES),
            },
            {
                "id": "chess",
                "root": "~/Developer",
                "allowlist": ["chess"],
                "legacy": False,
                "exclude": list(MANDATORY_SECRET_EXCLUDES),
            },
        ],
        "cockpits": [
            {
                "id": "t3",
                "enabled": False,
                "entrypoint": "t3-code",
                "transcript_globs": [
                    "~/.t3/userdata/providers/antigravity/*/antigravity-acp/brain/*/.system_generated/logs/transcript.jsonl",
                ],
                "worktree_roots": ["~/.t3/worktrees"],
                "noise_path_fragments": [".t3/userdata"],
                "retention": {
                    "lsof_guard": True,
                    "roots": [{"path": "~/.t3/worktrees", "kind": "worktrees", "idle_hours": 48}],
                    "exclude": list(MANDATORY_SECRET_EXCLUDES),
                },
                "profiler": {
                    "sqlite_db": "~/.t3/userdata/statev2.sqlite",
                    "db_warn_mb": 2048.0,
                    "db_red_mb": 4096.0,
                    "wal_warn_mb": 128.0,
                    "wal_red_mb": 512.0,
                    "owner_board": "t3code",
                    "trace_logs_dir": "~/.t3/userdata/logs",
                    "trace_basename": "server.trace.ndjson",
                    "worktree_root": "~/.t3/worktrees",
                    "auth_sessions_table": "auth_sessions",
                    "threads_table": "orchestration_v2_projection_threads",
                },
                "backup": {
                    "settings_allowlist": [
                        "~/.t3/userdata/settings.json",
                        "~/.t3/userdata/client-settings.json",
                        "~/.t3/userdata/desktop-settings.json",
                        "~/.t3/userdata/keybindings.json",
                        "~/.t3/userdata/environment-id",
                        "~/.t3/userdata/anonymous-id",
                        "~/.t3/userdata/themes",
                    ],
                    "attachments_allowlist": [
                        "~/.t3/userdata/attachments",
                    ],
                    "sqlite_db": "~/.t3/userdata/statev2.sqlite",
                    "scrub_tables": [
                        "auth_pairing_links",
                        "auth_sessions",
                        "auth_connect_devices",
                        "workflow_waits",
                        "workflow_hooks",
                        "scheduled_task_webhook_deliveries",
                        "scheduled_task_webhook_pending",
                        "scheduled_task_webhook_relay_deliveries",
                        "scheduled_task_webhook_replay_keys",
                    ],
                    "scrub_columns": [
                        "scheduled_tasks.webhook_token",
                        "scheduled_tasks.webhook_secret",
                        "auth_sessions.token",
                        "auth_sessions.secret",
                        "auth_sessions.refresh_token",
                    ],
                    "exclude": list(MANDATORY_SECRET_EXCLUDES),
                },
            },
            {
                "id": "orca",
                "enabled": True,
                "entrypoint": "orca",
                "transcript_globs": [
                    "~/Library/Application Support/orca/agy-sessions/*/brain/*/.system_generated/logs/transcript.jsonl",
                ],
                "worktree_roots": ["~/orca/workspaces"],
                "noise_path_fragments": ["Library/Application Support/orca"],
                "retention": {
                    "lsof_guard": True,
                    "roots": [
                        {"path": "~/orca/workspaces", "kind": "worktrees", "idle_hours": 48},
                        {
                            "path": "~/Library/Application Support/orca/agent-session-attachments",
                            "kind": "attachments",
                            "max_age_days": 30,
                        },
                        {
                            "path": "~/Library/Application Support/orca/chat-scratch",
                            "kind": "scratch",
                            "max_age_days": 14,
                        },
                    ],
                    "exclude": list(MANDATORY_SECRET_EXCLUDES),
                },
                "profiler": {
                    "sqlite_db": "~/Library/Application Support/orca/profiles/local-default/profile-state.db",
                    "extra_sqlite_dbs": [
                        "~/Library/Application Support/orca/agent-session-domain.db",
                        "~/Library/Application Support/orca/orchestration.db",
                    ],
                    "db_warn_mb": 2048.0,
                    "db_red_mb": 4096.0,
                    "wal_warn_mb": 128.0,
                    "wal_red_mb": 512.0,
                    "owner_board": "dotfiles",
                    "worktree_root": "~/orca/workspaces",
                },
                "backup": {
                    "settings_allowlist": [
                        "~/Library/Application Support/orca/orca-profile-index.json",
                        "~/Library/Application Support/orca/orca-stats.json",
                        "~/Library/Application Support/orca/runtime-network-source-policy.json",
                    ],
                    "sqlite_db": "~/Library/Application Support/orca/profiles/local-default/profile-state.db",
                    "extra_sqlite_dbs": ["~/Library/Application Support/orca/agent-session-domain.db"],
                    "scrub_tables": ["auth_sessions"],
                    "scrub_columns": ["auth_sessions.token", "auth_sessions.secret"],
                    "exclude": list(MANDATORY_SECRET_EXCLUDES),
                },
            },
        ],
    }


def _strip_trailing(path_str: str) -> str:
    return path_str.rstrip("/") if len(path_str) > 1 else path_str


def _norm_cmp(path_str: str) -> str:
    clean = _strip_trailing(str(path_str).replace("\\", "/"))
    return clean.lower() if CASE_INSENSITIVE else clean


def is_at_or_under(candidate: str | Path, root: str | Path) -> bool:
    nc = _norm_cmp(str(candidate))
    nr = _norm_cmp(str(root))
    if not nr or nr == "/":
        return nc.startswith("/")
    return nc == nr or nc.startswith(nr + "/")


def _resolve_home(home: Optional[Path | str] = None, env: Optional[Mapping[str, str]] = None) -> Path:
    if home is not None and str(home).strip():
        return Path(str(home).strip())
    effective_env = os.environ if env is None else env
    env_home = (effective_env.get("HOME") or "").strip()
    if env_home:
        return Path(env_home)
    return Path.home()


def _expand_home_prefix(raw: str, resolved_home: Path) -> Path:
    if raw == "~":
        return resolved_home
    if raw.startswith("~/"):
        rel = raw[2:].lstrip("/")
        return resolved_home / rel if rel else resolved_home
    return Path(raw)


def expand_cockpit_path(
    raw_path: str,
    *,
    home: Optional[Path | str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> Path:
    trimmed = raw_path.strip()
    resolved_home = _resolve_home(home, env)
    effective_env = os.environ if env is None else env

    t3_home = (effective_env.get("T3CODE_HOME") or "").strip()
    if t3_home and (trimmed == "~/.t3" or trimmed.startswith("~/.t3/")):
        base = _expand_home_prefix(t3_home, resolved_home)
        suffix = trimmed[len("~/.t3") :].lstrip("/")
        expanded = base / suffix if suffix else base
        return Path(os.path.normpath(str(expanded)))

    board_home = (effective_env.get("BOARD_HOME") or "").strip()
    if board_home and (
        trimmed == "~/.local/share/agent-board" or trimmed.startswith("~/.local/share/agent-board/")
    ):
        base = _expand_home_prefix(board_home, resolved_home)
        suffix = trimmed[len("~/.local/share/agent-board") :].lstrip("/")
        expanded = base / suffix if suffix else base
        return Path(os.path.normpath(str(expanded)))

    expanded = _expand_home_prefix(trimmed, resolved_home)
    return Path(os.path.normpath(str(expanded)))


def _mandatory_secret_dirs(
    *, home: Optional[Path | str] = None, env: Optional[Mapping[str, str]] = None
) -> list[Path]:
    resolved_home = _resolve_home(home, env)
    effective_env = os.environ if env is None else env
    dirs = [
        resolved_home / ".local" / "state" / "agent-board" / "secrets",
        resolved_home / ".local" / "share" / "agent-board" / "token",
        resolved_home / ".config" / "gh" / "hosts.yml",
        resolved_home / ".local" / "share" / "shell" / "secrets.zsh",
        resolved_home / "Library" / "Application Support" / "orca" / "antigravity-accounts" / "vault",
        resolved_home / "Library" / "Application Support" / "orca" / "orca-e2ee-keypair.json",
        resolved_home / "Library" / "Application Support" / "orca" / "agent-session-authority.key",
    ]
    xdg_state = (effective_env.get("XDG_STATE_HOME") or "").strip()
    if xdg_state:
        dirs.append(expand_cockpit_path(xdg_state, home=resolved_home, env=effective_env) / "agent-board" / "secrets")
    board_home = (effective_env.get("BOARD_HOME") or "").strip()
    if board_home:
        board_base = Path(os.path.normpath(str(_expand_home_prefix(board_home, resolved_home))))
        dirs.append(board_base / "token")
    gh_config_dir = (effective_env.get("GH_CONFIG_DIR") or "").strip()
    if gh_config_dir:
        dirs.append(expand_cockpit_path(gh_config_dir, home=resolved_home, env=effective_env) / "hosts.yml")
    xdg_config = (effective_env.get("XDG_CONFIG_HOME") or "").strip()
    if xdg_config:
        dirs.append(expand_cockpit_path(xdg_config, home=resolved_home, env=effective_env) / "gh" / "hosts.yml")
    xdg_data = (effective_env.get("XDG_DATA_HOME") or "").strip()
    if xdg_data:
        dirs.append(expand_cockpit_path(xdg_data, home=resolved_home, env=effective_env) / "shell" / "secrets.zsh")
    return dirs


def secret_exclude_paths(
    registry: Optional[dict[str, Any]] = None,
    *,
    home: Optional[Path | str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> list[Path]:
    resolved_home = _resolve_home(home, env)
    effective_env = os.environ if env is None else env
    raw = [
        *MANDATORY_SECRET_EXCLUDES,
        str(resolved_home / ".local" / "share" / "agent-board" / "token"),
        str(resolved_home / ".config" / "gh" / "hosts.yml"),
        str(resolved_home / ".local" / "share" / "shell" / "secrets.zsh"),
    ]
    xdg_state = (effective_env.get("XDG_STATE_HOME") or "").strip()
    if xdg_state:
        raw.append(str(expand_cockpit_path(xdg_state, home=resolved_home, env=effective_env) / "agent-board" / "secrets"))
    board_home = (effective_env.get("BOARD_HOME") or "").strip()
    if board_home:
        board_base = Path(os.path.normpath(str(_expand_home_prefix(board_home, resolved_home))))
        raw.append(str(board_base / "token"))
    gh_config_dir = (effective_env.get("GH_CONFIG_DIR") or "").strip()
    if gh_config_dir:
        raw.append(str(expand_cockpit_path(gh_config_dir, home=resolved_home, env=effective_env) / "hosts.yml"))
    xdg_config = (effective_env.get("XDG_CONFIG_HOME") or "").strip()
    if xdg_config:
        raw.append(str(expand_cockpit_path(xdg_config, home=resolved_home, env=effective_env) / "gh" / "hosts.yml"))
    xdg_data = (effective_env.get("XDG_DATA_HOME") or "").strip()
    if xdg_data:
        raw.append(str(expand_cockpit_path(xdg_data, home=resolved_home, env=effective_env) / "shell" / "secrets.zsh"))
    if isinstance(registry, dict):
        core = registry.get("core")
        if isinstance(core, dict) and isinstance(core.get("exclude_paths"), list):
            raw.extend(str(p) for p in core["exclude_paths"] if isinstance(p, str) and p.strip())
    out: list[Path] = []
    seen: set[str] = set()
    for item in raw:
        expanded = expand_cockpit_path(item, home=resolved_home, env=effective_env)
        key = _norm_cmp(str(expanded))
        if key not in seen:
            seen.add(key)
            out.append(expanded)
    return out


def _overlaps_secrets(
    raw_path: str,
    *,
    home: Optional[Path | str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> bool:
    expanded = expand_cockpit_path(raw_path, home=home, env=env)
    for sec in _mandatory_secret_dirs(home=home, env=env):
        if is_at_or_under(expanded, sec) or is_at_or_under(sec, expanded):
            return True
    return False


def _union_strings(*lists: Any) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for items in lists:
        if not isinstance(items, (list, tuple)):
            continue
        for item in items:
            if isinstance(item, str) and item.strip():
                val = item.strip()
                if val not in seen:
                    seen.add(val)
                    out.append(val)
    return out


def _assert_string_list(value: Any, label: str, source: str) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list) or any(not isinstance(v, str) or not v.strip() for v in value):
        raise CockpitPathsError(f"{source}: {label} must be a list of non-empty strings")
    return [v.strip() for v in value]


def _assert_positive_number(value: Any, label: str, source: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        raise CockpitPathsError(f"{source}: {label} must be a positive finite number")
    return float(value)


def _validate_retention(
    retention: Any,
    scope: str,
    core_excludes: list[str],
    source: str,
    *,
    home: Optional[Path | str],
    env: Optional[Mapping[str, str]],
) -> Optional[dict[str, Any]]:
    if retention is None:
        return None
    if not isinstance(retention, dict):
        raise CockpitPathsError(f"{source}: {scope}.retention must be a table")
    if retention.get("lsof_guard") is not True:
        raise CockpitPathsError(
            f"{source}: {scope}.retention.lsof_guard must be explicitly true (fail-closed)"
        )
    exclude = _union_strings(
        _assert_string_list(retention.get("exclude"), f"{scope}.retention.exclude", source),
        core_excludes,
        MANDATORY_SECRET_EXCLUDES,
    )
    raw_roots = retention.get("roots")
    if raw_roots is not None and not isinstance(raw_roots, list):
        raise CockpitPathsError(f"{source}: {scope}.retention.roots must be an array")
    roots: list[dict[str, Any]] = []
    for idx, entry in enumerate(raw_roots or []):
        if isinstance(entry, str):
            if not entry.strip():
                raise CockpitPathsError(f"{source}: {scope}.retention.roots[{idx}] must be non-empty")
            norm: dict[str, Any] = {"path": entry.strip(), "kind": "dir"}
        elif isinstance(entry, dict):
            path_val = entry.get("path")
            if not isinstance(path_val, str) or not path_val.strip():
                raise CockpitPathsError(
                    f"{source}: {scope}.retention.roots[{idx}].path must be a non-empty string"
                )
            kind_val = entry.get("kind")
            norm = {
                "path": path_val.strip(),
                "kind": kind_val.strip() if isinstance(kind_val, str) and kind_val.strip() else "dir",
            }
            if "idle_hours" in entry:
                norm["idle_hours"] = _assert_positive_number(
                    entry["idle_hours"], f"{scope}.retention.roots[{idx}].idle_hours", source
                )
            if "max_age_days" in entry:
                norm["max_age_days"] = _assert_positive_number(
                    entry["max_age_days"], f"{scope}.retention.roots[{idx}].max_age_days", source
                )
        else:
            raise CockpitPathsError(
                f"{source}: {scope}.retention.roots[{idx}] must be a string or table"
            )
        if _overlaps_secrets(norm["path"], home=home, env=env):
            raise CockpitPathsError(
                f"{source}: {scope}.retention.roots[{idx}] ({norm['path']}) "
                "must not target or enclose agent-board secrets or Orca vault/keys"
            )
        roots.append(norm)
    return {"lsof_guard": True, "roots": roots, "exclude": exclude}


def _validate_profiler(profiler: Any, cockpit_id: str, source: str) -> Optional[dict[str, Any]]:
    if profiler is None:
        return None
    if not isinstance(profiler, dict):
        raise CockpitPathsError(f"{source}: cockpits[{cockpit_id}].profiler must be a table")
    out: dict[str, Any] = {}
    for key in (
        "sqlite_db",
        "sqlite_wal",
        "owner_board",
        "trace_logs_dir",
        "trace_basename",
        "worktree_root",
        "auth_sessions_table",
        "threads_table",
    ):
        if key in profiler:
            val = profiler[key]
            if not isinstance(val, str) or not val.strip():
                raise CockpitPathsError(f"{source}: cockpits[{cockpit_id}].profiler.{key} must be a non-empty string")
            out[key] = val.strip()
    if "extra_sqlite_dbs" in profiler:
        out["extra_sqlite_dbs"] = _assert_string_list(
            profiler["extra_sqlite_dbs"], f"cockpits[{cockpit_id}].profiler.extra_sqlite_dbs", source
        )
    for key in ("db_warn_mb", "db_red_mb", "wal_warn_mb", "wal_red_mb"):
        if key in profiler:
            out[key] = _assert_positive_number(profiler[key], f"cockpits[{cockpit_id}].profiler.{key}", source)
    if "db_warn_mb" in out and "db_red_mb" in out and out["db_warn_mb"] > out["db_red_mb"]:
        raise CockpitPathsError(f"{source}: cockpits[{cockpit_id}].profiler.db_warn_mb must be <= db_red_mb")
    if "wal_warn_mb" in out and "wal_red_mb" in out and out["wal_warn_mb"] > out["wal_red_mb"]:
        raise CockpitPathsError(f"{source}: cockpits[{cockpit_id}].profiler.wal_warn_mb must be <= wal_red_mb")
    return out


def _validate_backup(
    backup: Any,
    cockpit_id: str,
    core_excludes: list[str],
    source: str,
    *,
    home: Optional[Path | str],
    env: Optional[Mapping[str, str]],
) -> Optional[dict[str, Any]]:
    if backup is None:
        return None
    if not isinstance(backup, dict):
        raise CockpitPathsError(f"{source}: cockpits[{cockpit_id}].backup must be a table")
    allowlist = _assert_string_list(
        backup.get("settings_allowlist"), f"cockpits[{cockpit_id}].backup.settings_allowlist", source
    )
    for item in allowlist:
        if _GLOB_META_RE.search(item):
            raise CockpitPathsError(
                f"{source}: cockpits[{cockpit_id}].backup.settings_allowlist ({item}) "
                "must not contain wildcard characters"
            )
        if _overlaps_secrets(item, home=home, env=env):
            raise CockpitPathsError(
                f"{source}: cockpits[{cockpit_id}].backup.settings_allowlist ({item}) "
                "must not target or enclose agent-board secrets or Orca vault/keys"
            )
    attachments_allowlist = _assert_string_list(
        backup.get("attachments_allowlist"), f"cockpits[{cockpit_id}].backup.attachments_allowlist", source
    )
    for item in attachments_allowlist:
        if _GLOB_META_RE.search(item):
            raise CockpitPathsError(
                f"{source}: cockpits[{cockpit_id}].backup.attachments_allowlist ({item}) "
                "must not contain wildcard characters"
            )
        if _overlaps_secrets(item, home=home, env=env):
            raise CockpitPathsError(
                f"{source}: cockpits[{cockpit_id}].backup.attachments_allowlist ({item}) "
                "must not target or enclose agent-board secrets or Orca vault/keys"
            )
    scrub_tables = _assert_string_list(
        backup.get("scrub_tables"), f"cockpits[{cockpit_id}].backup.scrub_tables", source
    )
    for table in scrub_tables:
        if not _SQL_IDENT_RE.fullmatch(table):
            raise CockpitPathsError(
                f"{source}: cockpits[{cockpit_id}].backup.scrub_tables contains invalid SQL identifier {table!r}"
            )
    scrub_columns = _assert_string_list(
        backup.get("scrub_columns"), f"cockpits[{cockpit_id}].backup.scrub_columns", source
    )
    for spec in scrub_columns:
        parts = spec.split(".")
        if len(parts) != 2 or not _SQL_IDENT_RE.fullmatch(parts[0]) or not _SQL_IDENT_RE.fullmatch(parts[1]):
            raise CockpitPathsError(
                f"{source}: cockpits[{cockpit_id}].backup.scrub_columns entry {spec!r} must be valid table.column"
            )
    out: dict[str, Any] = {
        "settings_allowlist": allowlist,
        "attachments_allowlist": attachments_allowlist,
        "scrub_tables": scrub_tables,
        "scrub_columns": scrub_columns,
        "exclude": _union_strings(
            _assert_string_list(backup.get("exclude"), f"cockpits[{cockpit_id}].backup.exclude", source),
            core_excludes,
            MANDATORY_SECRET_EXCLUDES,
        ),
    }
    if "sqlite_db" in backup:
        val = backup["sqlite_db"]
        if not isinstance(val, str) or not val.strip():
            raise CockpitPathsError(f"{source}: cockpits[{cockpit_id}].backup.sqlite_db must be a non-empty string")
        if _GLOB_META_RE.search(val.strip()):
            raise CockpitPathsError(
                f"{source}: cockpits[{cockpit_id}].backup.sqlite_db ({val.strip()}) "
                "must not contain wildcard characters"
            )
        if _overlaps_secrets(val.strip(), home=home, env=env):
            raise CockpitPathsError(
                f"{source}: cockpits[{cockpit_id}].backup.sqlite_db ({val.strip()}) "
                "must not target or enclose agent-board secrets or Orca vault/keys"
            )
        out["sqlite_db"] = val.strip()
    extra_sqlite_dbs = _assert_string_list(
        backup.get("extra_sqlite_dbs"), f"cockpits[{cockpit_id}].backup.extra_sqlite_dbs", source
    )
    for item in extra_sqlite_dbs:
        if _GLOB_META_RE.search(item):
            raise CockpitPathsError(
                f"{source}: cockpits[{cockpit_id}].backup.extra_sqlite_dbs ({item}) "
                "must not contain wildcard characters"
            )
        if _overlaps_secrets(item, home=home, env=env):
            raise CockpitPathsError(
                f"{source}: cockpits[{cockpit_id}].backup.extra_sqlite_dbs ({item}) "
                "must not target or enclose agent-board secrets or Orca vault/keys"
            )
    if extra_sqlite_dbs:
        out["extra_sqlite_dbs"] = extra_sqlite_dbs
    return out


def validate_cockpit_registry(
    raw: Any,
    *,
    source: str = "cockpit-paths.toml",
    home: Optional[Path | str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise CockpitPathsError(f"{source}: root must be a TOML table")
    if isinstance(raw.get("schema_version"), bool) or raw.get("schema_version") != SCHEMA_VERSION:
        raise CockpitPathsError(
            f"{source}: unsupported schema_version {raw.get('schema_version')!r} (expected {SCHEMA_VERSION})"
        )
    raw_core = raw.get("core")
    if not isinstance(raw_core, dict):
        raise CockpitPathsError(f"{source}: missing required [core] table")
    core_excludes = _union_strings(
        _assert_string_list(raw_core.get("exclude_paths"), "core.exclude_paths", source),
        MANDATORY_SECRET_EXCLUDES,
    )
    core: dict[str, Any] = {
        "transcript_globs": _assert_string_list(raw_core.get("transcript_globs"), "core.transcript_globs", source),
        "worktree_roots": _assert_string_list(raw_core.get("worktree_roots"), "core.worktree_roots", source),
        "noise_path_fragments": _assert_string_list(
            raw_core.get("noise_path_fragments"), "core.noise_path_fragments", source
        ),
        "exclude_paths": core_excludes,
    }
    core_retention = _validate_retention(
        raw_core.get("retention"), "core", core_excludes, source, home=home, env=env
    )
    if core_retention is not None:
        core["retention"] = core_retention

    raw_backups = raw.get("project_backups")
    if raw_backups is not None and not isinstance(raw_backups, list):
        raise CockpitPathsError(f"{source}: project_backups must be an array of tables")
    project_backups: list[dict[str, Any]] = []
    seen_backup_ids: set[str] = set()
    for idx, entry in enumerate(raw_backups or []):
        if not isinstance(entry, dict):
            raise CockpitPathsError(f"{source}: project_backups[{idx}] must be a table")
        bid = entry.get("id")
        if not isinstance(bid, str) or not bid.strip():
            raise CockpitPathsError(f"{source}: project_backups[{idx}].id must be a non-empty string")
        bid = bid.strip()
        if bid in seen_backup_ids:
            raise CockpitPathsError(f"{source}: duplicate project_backups id {bid!r}")
        seen_backup_ids.add(bid)
        root_val = entry.get("root")
        if not isinstance(root_val, str) or not root_val.strip():
            raise CockpitPathsError(f"{source}: project_backups[{bid}].root must be a non-empty string")
        root_str = root_val.strip()
        allowlist = _assert_string_list(entry.get("allowlist"), f"project_backups[{bid}].allowlist", source)
        if not allowlist:
            raise CockpitPathsError(f"{source}: project_backups[{bid}].allowlist must not be empty")
        for rel in allowlist:
            target = rel if (rel.startswith("/") or rel.startswith("~/")) else f"{_strip_trailing(root_str)}/{rel}"
            if _overlaps_secrets(target, home=home, env=env):
                raise CockpitPathsError(
                    f"{source}: project_backups[{bid}] allowlist entry {rel!r} "
                    "must not target or enclose agent-board secrets or Orca vault/keys"
                )
        legacy = entry.get("legacy", False)
        if not isinstance(legacy, bool):
            raise CockpitPathsError(f"{source}: project_backups[{bid}].legacy must be a boolean")
        project_backups.append(
            {
                "id": bid,
                "root": root_str,
                "allowlist": allowlist,
                "legacy": legacy,
                "exclude": _union_strings(
                    _assert_string_list(entry.get("exclude"), f"project_backups[{bid}].exclude", source),
                    core_excludes,
                    MANDATORY_SECRET_EXCLUDES,
                ),
            }
        )

    raw_cockpits = raw.get("cockpits")
    if not isinstance(raw_cockpits, list):
        raise CockpitPathsError(f"{source}: cockpits must be an array of tables")
    cockpits: list[dict[str, Any]] = []
    seen_cockpit_ids: set[str] = set()
    for idx, entry in enumerate(raw_cockpits):
        if not isinstance(entry, dict):
            raise CockpitPathsError(f"{source}: cockpits[{idx}] must be a table")
        cid = entry.get("id")
        if not isinstance(cid, str) or not cid.strip():
            raise CockpitPathsError(f"{source}: cockpits[{idx}].id must be a non-empty string")
        cid = cid.strip()
        if cid in seen_cockpit_ids:
            raise CockpitPathsError(f"{source}: duplicate cockpit id {cid!r}")
        seen_cockpit_ids.add(cid)
        enabled = entry.get("enabled")
        if not isinstance(enabled, bool):
            raise CockpitPathsError(f"{source}: cockpits[{cid}].enabled must be a boolean")
        entrypoint = entry.get("entrypoint", cid)
        if not isinstance(entrypoint, str) or not entrypoint.strip():
            raise CockpitPathsError(f"{source}: cockpits[{cid}].entrypoint must be a non-empty string")
        cockpit: dict[str, Any] = {
            "id": cid,
            "enabled": enabled,
            "entrypoint": entrypoint.strip(),
            "transcript_globs": _assert_string_list(
                entry.get("transcript_globs"), f"cockpits[{cid}].transcript_globs", source
            ),
            "worktree_roots": _assert_string_list(
                entry.get("worktree_roots"), f"cockpits[{cid}].worktree_roots", source
            ),
            "noise_path_fragments": _assert_string_list(
                entry.get("noise_path_fragments"), f"cockpits[{cid}].noise_path_fragments", source
            ),
        }
        retention = _validate_retention(
            entry.get("retention"), f"cockpits[{cid}]", core_excludes, source, home=home, env=env
        )
        if retention is not None:
            cockpit["retention"] = retention
        profiler = _validate_profiler(entry.get("profiler"), cid, source)
        if profiler is not None:
            cockpit["profiler"] = profiler
        backup = _validate_backup(entry.get("backup"), cid, core_excludes, source, home=home, env=env)
        if backup is not None:
            cockpit["backup"] = backup
        cockpits.append(cockpit)

    return {
        "schema_version": SCHEMA_VERSION,
        "core": core,
        "project_backups": project_backups,
        "cockpits": cockpits,
    }


def _merge_by_id(
    base_list: list[Any], overlay_list: list[Any], deep_keys: tuple[str, ...] = ()
) -> list[Any]:
    merged = [copy.deepcopy(item) for item in (base_list or [])]
    index_by_id = {
        item["id"]: idx for idx, item in enumerate(merged) if isinstance(item, dict) and isinstance(item.get("id"), str)
    }
    for ov in overlay_list or []:
        if not isinstance(ov, dict) or not isinstance(ov.get("id"), str) or not ov["id"].strip():
            merged.append(copy.deepcopy(ov))
            continue
        oid = ov["id"].strip()
        if oid not in index_by_id:
            index_by_id[oid] = len(merged)
            merged.append(copy.deepcopy(ov))
            continue
        target = merged[index_by_id[oid]]
        for key, val in ov.items():
            if key in deep_keys and isinstance(target.get(key), dict) and isinstance(val, dict):
                target[key] = {**target[key], **copy.deepcopy(val)}
            else:
                target[key] = copy.deepcopy(val)
    return merged


def merge_cockpit_overlay(
    base_raw: dict[str, Any],
    overlay_raw: Any,
    *,
    overlay_source: str = "cockpit-paths.local.toml",
) -> dict[str, Any]:
    if not isinstance(overlay_raw, dict):
        raise CockpitPathsError(f"{overlay_source}: overlay root must be a TOML table")
    if "schema_version" in overlay_raw:
        sv = overlay_raw["schema_version"]
        if isinstance(sv, bool) or sv != SCHEMA_VERSION:
            raise CockpitPathsError(
                f"{overlay_source}: unsupported schema_version {sv!r} (expected {SCHEMA_VERSION})"
            )
    merged = copy.deepcopy(base_raw)
    if "core" in overlay_raw:
        if not isinstance(overlay_raw["core"], dict):
            raise CockpitPathsError(f"{overlay_source}: [core] must be a table")
        base_core = merged.get("core") if isinstance(merged.get("core"), dict) else {}
        merged_core = {
            **base_core,
            **copy.deepcopy(overlay_raw["core"]),
            "exclude_paths": _union_strings(
                base_core.get("exclude_paths"),
                overlay_raw["core"].get("exclude_paths"),
                MANDATORY_SECRET_EXCLUDES,
            ),
        }
        if isinstance(base_core.get("retention"), dict) and isinstance(overlay_raw["core"].get("retention"), dict):
            merged_core["retention"] = {
                **base_core["retention"],
                **copy.deepcopy(overlay_raw["core"]["retention"]),
            }
        merged["core"] = merged_core
    if "project_backups" in overlay_raw:
        if not isinstance(overlay_raw["project_backups"], list):
            raise CockpitPathsError(f"{overlay_source}: project_backups must be an array of tables")
        merged["project_backups"] = _merge_by_id(merged.get("project_backups") or [], overlay_raw["project_backups"])
    if "cockpits" in overlay_raw:
        if not isinstance(overlay_raw["cockpits"], list):
            raise CockpitPathsError(f"{overlay_source}: cockpits must be an array of tables")
        merged["cockpits"] = _merge_by_id(
            merged.get("cockpits") or [],
            overlay_raw["cockpits"],
            deep_keys=("retention", "profiler", "backup"),
        )
    return merged


def default_cockpit_paths_files(
    *, home: Optional[Path | str] = None, env: Optional[Mapping[str, str]] = None
) -> tuple[Path, Path]:
    resolved_home = _resolve_home(home, env)
    return (
        resolved_home / ".config" / "agents" / "cockpit-paths.toml",
        resolved_home / ".local" / "state" / "agents" / "cockpit-paths.local.toml",
    )


def _read_toml(path: Path) -> dict[str, Any]:
    try:
        return tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError) as exc:
        raise CockpitPathsError(f"{path}: invalid TOML ({exc})") from exc


def load_cockpit_paths(
    *,
    config_path: Optional[Path | str] = None,
    local_path: Optional[Path | str] = None,
    disable_local: bool = False,
    home: Optional[Path | str] = None,
    env: Optional[Mapping[str, str]] = None,
    fallback: bool = True,
) -> dict[str, Any]:
    resolved_home = _resolve_home(home, env)
    effective_env = os.environ if env is None else env
    default_base, default_local = default_cockpit_paths_files(home=resolved_home, env=effective_env)

    env_config = (effective_env.get("COCKPIT_PATHS_CONFIG") or "").strip() or None
    env_local = (effective_env.get("COCKPIT_PATHS_LOCAL") or "").strip() or None

    explicit_base = str(config_path) if config_path is not None else env_config
    chosen_base = (
        expand_cockpit_path(explicit_base, home=resolved_home, env=effective_env)
        if explicit_base is not None
        else default_base
    )

    if disable_local:
        explicit_local = None
        chosen_local: Optional[Path] = None
    else:
        explicit_local = str(local_path) if local_path is not None else env_local
        chosen_local = (
            expand_cockpit_path(explicit_local, home=resolved_home, env=effective_env)
            if explicit_local is not None
            else default_local
        )

    if chosen_base.exists():
        raw = _read_toml(chosen_base)
        source = "file"
    elif explicit_base is None and fallback:
        raw = default_fallback_registry()
        source = "fallback"
    else:
        raise CockpitPathsError(f"cockpit-paths config not found: {chosen_base}")

    applied_overlay: Optional[str] = None
    if chosen_local is not None and chosen_local.exists():
        overlay_raw = _read_toml(chosen_local)
        raw = merge_cockpit_overlay(raw, overlay_raw, overlay_source=str(chosen_local))
        applied_overlay = str(chosen_local)
    elif explicit_local is not None and chosen_local is not None and not chosen_local.exists():
        raise CockpitPathsError(f"cockpit-paths overlay not found: {chosen_local}")

    validated = validate_cockpit_registry(
        raw,
        source=f"{chosen_base} + {applied_overlay}" if applied_overlay else str(chosen_base),
        home=resolved_home,
        env=effective_env,
    )
    validated["source"] = source
    validated["base_path"] = str(chosen_base)
    validated["overlay_path"] = applied_overlay
    return validated


def enabled_cockpits(registry: dict[str, Any]) -> list[dict[str, Any]]:
    return [c for c in registry.get("cockpits", []) if c.get("enabled") is True]


def active_worktree_roots(
    registry: dict[str, Any],
    *,
    home: Optional[Path | str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> list[Path]:
    raw = _union_strings(
        (registry.get("core") or {}).get("worktree_roots"),
        *[c.get("worktree_roots") for c in enabled_cockpits(registry)],
    )
    out: list[Path] = []
    seen: set[str] = set()
    for item in raw:
        expanded = expand_cockpit_path(item, home=home, env=env)
        key = _norm_cmp(str(expanded))
        if key not in seen:
            seen.add(key)
            out.append(expanded)
    return out


def active_retention_roots(
    registry: dict[str, Any],
    *,
    home: Optional[Path | str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> list[dict[str, Any]]:
    """Return retention root specs for [core] and all enabled cockpits, verifying lsof_guard is True."""
    out: list[dict[str, Any]] = []
    core = registry.get("core") if isinstance(registry.get("core"), dict) else {}
    core_excludes = core.get("exclude_paths")
    sources: list[tuple[str, Any]] = []
    if core.get("retention") is not None:
        sources.append(("core", core.get("retention")))
    for cockpit in enabled_cockpits(registry):
        if cockpit.get("retention") is not None:
            sources.append((cockpit["id"], cockpit.get("retention")))

    for source_id, ret in sources:
        if not isinstance(ret, dict) or ret.get("lsof_guard") is not True:
            label = "core" if source_id == "core" else f"cockpit {source_id!r}"
            raise CockpitPathsError(f"{label} retention missing mandatory lsof_guard = true")
        excludes = [
            expand_cockpit_path(p, home=home, env=env)
            for p in _union_strings(ret.get("exclude"), core_excludes, MANDATORY_SECRET_EXCLUDES)
        ]
        for root in ret.get("roots") or []:
            if isinstance(root, str):
                raw_path = root.strip()
                kind = "dir"
                idle_hours = None
                max_age_days = None
            elif isinstance(root, dict):
                raw_val = root.get("path")
                raw_path = raw_val.strip() if isinstance(raw_val, str) else ""
                kind = root.get("kind", "dir")
                idle_hours = root.get("idle_hours")
                max_age_days = root.get("max_age_days")
            else:
                continue
            if not raw_path:
                continue
            expanded = expand_cockpit_path(raw_path, home=home, env=env)
            out.append(
                {
                    "cockpit_id": source_id,
                    "path": expanded,
                    "raw_path": raw_path,
                    "kind": kind,
                    "idle_hours": idle_hours,
                    "max_age_days": max_age_days,
                    "lsof_guard": True,
                    "exclude": excludes,
                }
            )
    return out


def active_profiler_specs(
    registry: dict[str, Any],
    *,
    home: Optional[Path | str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> list[dict[str, Any]]:
    """Return profiler specs for all enabled cockpits that define [cockpits.profiler]."""
    specs: list[dict[str, Any]] = []
    for cockpit in enabled_cockpits(registry):
        prof = cockpit.get("profiler")
        if not isinstance(prof, dict):
            continue
        spec: dict[str, Any] = {
            "id": cockpit["id"],
            "owner_board": prof.get("owner_board", "dotfiles"),
            "db_warn_mb": prof.get("db_warn_mb", 2048.0),
            "db_red_mb": prof.get("db_red_mb", 4096.0),
            "wal_warn_mb": prof.get("wal_warn_mb", 128.0),
            "wal_red_mb": prof.get("wal_red_mb", 512.0),
            "sqlite_db_raw": prof.get("sqlite_db"),
            "sqlite_wal_raw": prof.get("sqlite_wal"),
            "extra_sqlite_dbs_raw": list(prof.get("extra_sqlite_dbs") or []),
            "trace_logs_dir_raw": prof.get("trace_logs_dir"),
            "trace_basename": prof.get("trace_basename", "server.trace.ndjson"),
            "worktree_root_raw": prof.get("worktree_root"),
            "auth_sessions_table": prof.get("auth_sessions_table"),
            "threads_table": prof.get("threads_table"),
        }
        if prof.get("sqlite_db"):
            db_path = expand_cockpit_path(prof["sqlite_db"], home=home, env=env)
            spec["sqlite_db"] = db_path
            spec["sqlite_wal"] = (
                expand_cockpit_path(prof["sqlite_wal"], home=home, env=env)
                if prof.get("sqlite_wal")
                else Path(f"{db_path}-wal")
            )
        if prof.get("extra_sqlite_dbs"):
            spec["extra_sqlite_dbs"] = [
                expand_cockpit_path(p, home=home, env=env) for p in prof["extra_sqlite_dbs"]
            ]
        if prof.get("trace_logs_dir"):
            spec["trace_logs_dir"] = expand_cockpit_path(prof["trace_logs_dir"], home=home, env=env)
        if prof.get("worktree_root"):
            spec["worktree_root"] = expand_cockpit_path(prof["worktree_root"], home=home, env=env)
        specs.append(spec)
    return specs
