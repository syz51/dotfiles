// Declarative Layer-3 cockpit registry loader, validator, overlay merger, and path matchers.
// Reads ~/.config/agents/cockpit-paths.toml with optional host overlay
// ~/.local/state/agents/cockpit-paths.local.toml (schema_version = 1).
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, resolve } from "node:path";

export const SCHEMA_VERSION = 1;
export const MANDATORY_SECRET_EXCLUDES = Object.freeze([
  "~/.local/state/agent-board/secrets",
  "~/.local/share/agent-board/token",
  "~/.config/gh/hosts.yml",
  "~/.local/share/shell/secrets.zsh",
  "~/Library/Application Support/orca/antigravity-accounts/vault",
  "~/Library/Application Support/orca/orca-e2ee-keypair.json",
  "~/Library/Application Support/orca/agent-session-authority.key",
]);

const CASE_INSENSITIVE = process.platform === "darwin";
const SQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const GLOB_META_RE = /[*?[]/;

export class CockpitPathsError extends Error {
  constructor(message) {
    super(message);
    this.name = "CockpitPathsError";
  }
}

export function defaultFallbackRegistry() {
  return {
    schema_version: SCHEMA_VERSION,
    core: {
      transcript_globs: [
        "~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript.jsonl",
        "~/.local/share/agent-board/state/transcripts/**/*.jsonl",
      ],
      worktree_roots: ["~/.local/share/agent-board/worktrees"],
      noise_path_fragments: [
        ".system_generated",
        "antigravity-cli/brain",
        "antigravity-acp/brain",
        ".gemini/config",
        ".gemini/antigravity-cli",
      ],
      exclude_paths: [...MANDATORY_SECRET_EXCLUDES],
      retention: {
        lsof_guard: true,
        roots: [
          { path: "~/.gemini/antigravity-cli/brain", kind: "brain", max_age_days: 30 },
        ],
        exclude: [...MANDATORY_SECRET_EXCLUDES],
      },
    },
    project_backups: [
      {
        id: "investment",
        root: "~/Developer/investment",
        allowlist: ["sources", ".research"],
        legacy: false,
        exclude: [...MANDATORY_SECRET_EXCLUDES],
      },
      {
        id: "investment-state",
        root: "~/.local/state/investment",
        allowlist: ["portfolio", "reports"],
        legacy: false,
        exclude: [...MANDATORY_SECRET_EXCLUDES],
      },
      {
        id: "chess",
        root: "~/Developer",
        allowlist: ["chess"],
        legacy: false,
        exclude: [...MANDATORY_SECRET_EXCLUDES],
      },
    ],
    cockpits: [
      {
        id: "t3",
        enabled: false,
        entrypoint: "t3-code",
        transcript_globs: [
          "~/.t3/userdata/providers/antigravity/*/antigravity-acp/brain/*/.system_generated/logs/transcript.jsonl",
        ],
        worktree_roots: ["~/.t3/worktrees"],
        noise_path_fragments: [".t3/userdata"],
        retention: {
          lsof_guard: true,
          roots: [{ path: "~/.t3/worktrees", kind: "worktrees", idle_hours: 48 }],
          exclude: [...MANDATORY_SECRET_EXCLUDES],
        },
        profiler: {
          sqlite_db: "~/.t3/userdata/statev2.sqlite",
          db_warn_mb: 2048,
          db_red_mb: 4096,
          wal_warn_mb: 128,
          wal_red_mb: 512,
          owner_board: "t3code",
          trace_logs_dir: "~/.t3/userdata/logs",
          trace_basename: "server.trace.ndjson",
          worktree_root: "~/.t3/worktrees",
          auth_sessions_table: "auth_sessions",
          threads_table: "orchestration_v2_projection_threads",
        },
        backup: {
          settings_allowlist: [
            "~/.t3/userdata/settings.json",
            "~/.t3/userdata/client-settings.json",
            "~/.t3/userdata/desktop-settings.json",
            "~/.t3/userdata/keybindings.json",
            "~/.t3/userdata/environment-id",
            "~/.t3/userdata/anonymous-id",
            "~/.t3/userdata/themes",
          ],
          attachments_allowlist: [
            "~/.t3/userdata/attachments",
          ],
          sqlite_db: "~/.t3/userdata/statev2.sqlite",
          scrub_tables: [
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
          scrub_columns: [
            "scheduled_tasks.webhook_token",
            "scheduled_tasks.webhook_secret",
            "auth_sessions.token",
            "auth_sessions.secret",
            "auth_sessions.refresh_token",
          ],
          exclude: [...MANDATORY_SECRET_EXCLUDES],
        },
      },
      {
        id: "orca",
        enabled: true,
        entrypoint: "orca",
        transcript_globs: [
          "~/Library/Application Support/orca/agy-sessions/*/brain/*/.system_generated/logs/transcript.jsonl",
        ],
        worktree_roots: ["~/orca/workspaces"],
        noise_path_fragments: ["Library/Application Support/orca"],
        retention: {
          lsof_guard: true,
          roots: [
            { path: "~/orca/workspaces", kind: "worktrees", idle_hours: 48 },
            { path: "~/Library/Application Support/orca/agent-session-attachments", kind: "attachments", max_age_days: 30 },
            { path: "~/Library/Application Support/orca/chat-scratch", kind: "scratch", max_age_days: 14 },
          ],
          exclude: [...MANDATORY_SECRET_EXCLUDES],
        },
        profiler: {
          sqlite_db: "~/Library/Application Support/orca/profiles/local-default/profile-state.db",
          extra_sqlite_dbs: [
            "~/Library/Application Support/orca/agent-session-domain.db",
            "~/Library/Application Support/orca/orchestration.db",
          ],
          db_warn_mb: 2048,
          db_red_mb: 4096,
          wal_warn_mb: 128,
          wal_red_mb: 512,
          owner_board: "dotfiles",
          worktree_root: "~/orca/workspaces",
        },
        backup: {
          settings_allowlist: [
            "~/Library/Application Support/orca/orca-profile-index.json",
            "~/Library/Application Support/orca/orca-stats.json",
            "~/Library/Application Support/orca/runtime-network-source-policy.json",
          ],
          sqlite_db: "~/Library/Application Support/orca/profiles/local-default/profile-state.db",
          extra_sqlite_dbs: ["~/Library/Application Support/orca/agent-session-domain.db"],
          scrub_tables: ["auth_sessions"],
          scrub_columns: ["auth_sessions.token", "auth_sessions.secret"],
          exclude: [...MANDATORY_SECRET_EXCLUDES],
        },
      },
    ],
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stripTrailingSlashes(p) {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

function normalizeCmp(p) {
  const clean = stripTrailingSlashes(String(p).replace(/\\/g, "/"));
  return CASE_INSENSITIVE ? clean.toLowerCase() : clean;
}

function isAtOrUnder(candidate, root) {
  const nc = normalizeCmp(candidate);
  const nr = normalizeCmp(root);
  if (!nr || nr === "/") return nc.startsWith("/");
  return nc === nr || nc.startsWith(`${nr}/`);
}

function resolveHome(home, env = process.env) {
  if (typeof home === "string" && home.trim()) return stripTrailingSlashes(home.trim());
  if (typeof env?.HOME === "string" && env.HOME.trim()) return stripTrailingSlashes(env.HOME.trim());
  return stripTrailingSlashes(homedir());
}

function expandHomePrefix(raw, resolvedHome) {
  if (raw === "~") return resolvedHome;
  if (raw.startsWith("~/")) return join(resolvedHome, raw.slice(2));
  return raw;
}

/**
 * Expands `~` and honors `T3CODE_HOME` (for `~/.t3/...` paths) and `BOARD_HOME` (for
 * `~/.local/share/agent-board/...` paths) when present in `env`.
 */
export function expandCockpitPath(rawPath, { home, env = process.env } = {}) {
  if (typeof rawPath !== "string") return "";
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  const resolvedHome = resolveHome(home, env);

  const t3Home = typeof env?.T3CODE_HOME === "string" && env.T3CODE_HOME.trim()
    ? stripTrailingSlashes(expandHomePrefix(env.T3CODE_HOME.trim(), resolvedHome))
    : null;
  if (t3Home && (trimmed === "~/.t3" || trimmed.startsWith("~/.t3/"))) {
    const suffix = trimmed.slice("~/.t3".length);
    return stripTrailingSlashes(normalize(`${t3Home}${suffix}`));
  }

  const boardHome = typeof env?.BOARD_HOME === "string" && env.BOARD_HOME.trim()
    ? stripTrailingSlashes(expandHomePrefix(env.BOARD_HOME.trim(), resolvedHome))
    : null;
  if (boardHome && (trimmed === "~/.local/share/agent-board" || trimmed.startsWith("~/.local/share/agent-board/"))) {
    const suffix = trimmed.slice("~/.local/share/agent-board".length);
    return stripTrailingSlashes(normalize(`${boardHome}${suffix}`));
  }

  if (trimmed === "~") return stripTrailingSlashes(normalize(resolvedHome));
  if (trimmed.startsWith("~/")) return stripTrailingSlashes(join(resolvedHome, trimmed.slice(2)));
  return stripTrailingSlashes(normalize(trimmed));
}

/** Returns all expanded mandatory + configured secret exclusion paths (files and directories). */
export function secretExcludePaths(registry = null, { home, env = process.env } = {}) {
  const resolvedHome = resolveHome(home, env);
  const raw = [
    ...MANDATORY_SECRET_EXCLUDES,
    join(resolvedHome, ".local", "share", "agent-board", "token"),
    join(resolvedHome, ".config", "gh", "hosts.yml"),
    join(resolvedHome, ".local", "share", "shell", "secrets.zsh"),
  ];
  if (typeof env?.XDG_STATE_HOME === "string" && env.XDG_STATE_HOME.trim()) {
    const xdgState = expandCockpitPath(env.XDG_STATE_HOME.trim(), { home: resolvedHome, env });
    if (xdgState) raw.push(join(xdgState, "agent-board", "secrets"));
  }
  if (typeof env?.BOARD_HOME === "string" && env.BOARD_HOME.trim()) {
    const boardHome = stripTrailingSlashes(normalize(expandHomePrefix(env.BOARD_HOME.trim(), resolvedHome)));
    if (boardHome) raw.push(join(boardHome, "token"));
  }
  if (typeof env?.GH_CONFIG_DIR === "string" && env.GH_CONFIG_DIR.trim()) {
    const ghConfigDir = expandCockpitPath(env.GH_CONFIG_DIR.trim(), { home: resolvedHome, env });
    if (ghConfigDir) raw.push(join(ghConfigDir, "hosts.yml"));
  }
  if (typeof env?.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim()) {
    const xdgConfigHome = expandCockpitPath(env.XDG_CONFIG_HOME.trim(), { home: resolvedHome, env });
    if (xdgConfigHome) raw.push(join(xdgConfigHome, "gh", "hosts.yml"));
  }
  if (typeof env?.XDG_DATA_HOME === "string" && env.XDG_DATA_HOME.trim()) {
    const xdgDataHome = expandCockpitPath(env.XDG_DATA_HOME.trim(), { home: resolvedHome, env });
    if (xdgDataHome) raw.push(join(xdgDataHome, "shell", "secrets.zsh"));
  }
  if (Array.isArray(registry?.core?.exclude_paths)) {
    raw.push(...registry.core.exclude_paths);
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const expanded = expandCockpitPath(item, { home: resolvedHome, env });
    if (!expanded) continue;
    const key = normalizeCmp(expanded);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(expanded);
  }
  return out;
}

function mandatorySecretDirs({ home, env = process.env } = {}) {
  const resolvedHome = resolveHome(home, env);
  const dirs = [
    stripTrailingSlashes(join(resolvedHome, ".local", "state", "agent-board", "secrets")),
    stripTrailingSlashes(join(resolvedHome, ".local", "share", "agent-board", "token")),
    stripTrailingSlashes(join(resolvedHome, ".config", "gh", "hosts.yml")),
    stripTrailingSlashes(join(resolvedHome, ".local", "share", "shell", "secrets.zsh")),
    stripTrailingSlashes(join(resolvedHome, "Library", "Application Support", "orca", "antigravity-accounts", "vault")),
    stripTrailingSlashes(join(resolvedHome, "Library", "Application Support", "orca", "orca-e2ee-keypair.json")),
    stripTrailingSlashes(join(resolvedHome, "Library", "Application Support", "orca", "agent-session-authority.key")),
  ];
  if (typeof env?.XDG_STATE_HOME === "string" && env.XDG_STATE_HOME.trim()) {
    const xdgState = expandCockpitPath(env.XDG_STATE_HOME.trim(), { home: resolvedHome, env });
    if (xdgState) dirs.push(stripTrailingSlashes(join(xdgState, "agent-board", "secrets")));
  }
  if (typeof env?.BOARD_HOME === "string" && env.BOARD_HOME.trim()) {
    const boardHome = stripTrailingSlashes(normalize(expandHomePrefix(env.BOARD_HOME.trim(), resolvedHome)));
    if (boardHome) dirs.push(stripTrailingSlashes(join(boardHome, "token")));
  }
  if (typeof env?.GH_CONFIG_DIR === "string" && env.GH_CONFIG_DIR.trim()) {
    const ghConfigDir = expandCockpitPath(env.GH_CONFIG_DIR.trim(), { home: resolvedHome, env });
    if (ghConfigDir) dirs.push(stripTrailingSlashes(join(ghConfigDir, "hosts.yml")));
  }
  if (typeof env?.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim()) {
    const xdgConfigHome = expandCockpitPath(env.XDG_CONFIG_HOME.trim(), { home: resolvedHome, env });
    if (xdgConfigHome) dirs.push(stripTrailingSlashes(join(xdgConfigHome, "gh", "hosts.yml")));
  }
  if (typeof env?.XDG_DATA_HOME === "string" && env.XDG_DATA_HOME.trim()) {
    const xdgDataHome = expandCockpitPath(env.XDG_DATA_HOME.trim(), { home: resolvedHome, env });
    if (xdgDataHome) dirs.push(stripTrailingSlashes(join(xdgDataHome, "shell", "secrets.zsh")));
  }
  return dirs;
}

function overlapsSecrets(rawPath, { home, env = process.env } = {}) {
  const expanded = expandCockpitPath(rawPath, { home, env });
  if (!expanded) return false;
  for (const secretDir of mandatorySecretDirs({ home, env })) {
    if (isAtOrUnder(expanded, secretDir) || isAtOrUnder(secretDir, expanded)) {
      return true;
    }
  }
  return false;
}

function assertStringArray(value, label, source) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v.trim())) {
    throw new CockpitPathsError(`${source}: ${label} must be an array of non-empty strings`);
  }
  return value.map((v) => v.trim());
}

function assertPositiveNumber(value, label, source) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new CockpitPathsError(`${source}: ${label} must be a positive finite number`);
  }
  return value;
}

function unionStrings(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item !== "string" || !item.trim()) continue;
      const trimmed = item.trim();
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

function validateRetention(retention, scope, coreExcludes, source, pathOpts) {
  if (retention === undefined) return null;
  if (!isPlainObject(retention)) {
    throw new CockpitPathsError(`${source}: ${scope}.retention must be a table`);
  }
  if (retention.lsof_guard !== true) {
    throw new CockpitPathsError(
      `${source}: ${scope}.retention.lsof_guard must be explicitly true (fail-closed)`,
    );
  }
  const exclude = unionStrings(
    assertStringArray(retention.exclude, `${scope}.retention.exclude`, source),
    coreExcludes,
    MANDATORY_SECRET_EXCLUDES,
  );
  const rawRoots = retention.roots;
  if (rawRoots !== undefined && !Array.isArray(rawRoots)) {
    throw new CockpitPathsError(`${source}: ${scope}.retention.roots must be an array`);
  }
  const roots = [];
  for (let i = 0; i < (rawRoots ?? []).length; i += 1) {
    const entry = rawRoots[i];
    let normalized;
    if (typeof entry === "string") {
      if (!entry.trim()) {
        throw new CockpitPathsError(`${source}: ${scope}.retention.roots[${i}] must be non-empty`);
      }
      normalized = { path: entry.trim(), kind: "dir" };
    } else if (isPlainObject(entry)) {
      if (typeof entry.path !== "string" || !entry.path.trim()) {
        throw new CockpitPathsError(
          `${source}: ${scope}.retention.roots[${i}].path must be a non-empty string`,
        );
      }
      normalized = {
        path: entry.path.trim(),
        kind: typeof entry.kind === "string" && entry.kind.trim() ? entry.kind.trim() : "dir",
      };
      if (entry.idle_hours !== undefined) {
        normalized.idle_hours = assertPositiveNumber(
          entry.idle_hours,
          `${scope}.retention.roots[${i}].idle_hours`,
          source,
        );
      }
      if (entry.max_age_days !== undefined) {
        normalized.max_age_days = assertPositiveNumber(
          entry.max_age_days,
          `${scope}.retention.roots[${i}].max_age_days`,
          source,
        );
      }
    } else {
      throw new CockpitPathsError(
        `${source}: ${scope}.retention.roots[${i}] must be a string or table`,
      );
    }
    if (overlapsSecrets(normalized.path, pathOpts)) {
      throw new CockpitPathsError(
        `${source}: ${scope}.retention.roots[${i}] (${normalized.path}) must not target or enclose agent-board secrets or Orca vault/keys`,
      );
    }
    roots.push(normalized);
  }
  return { lsof_guard: true, roots, exclude };
}

function validateProfiler(profiler, cockpitId, source) {
  if (profiler === undefined) return null;
  if (!isPlainObject(profiler)) {
    throw new CockpitPathsError(`${source}: cockpits[${cockpitId}].profiler must be a table`);
  }
  const out = {};
  if (profiler.sqlite_db !== undefined) {
    if (typeof profiler.sqlite_db !== "string" || !profiler.sqlite_db.trim()) {
      throw new CockpitPathsError(`${source}: cockpits[${cockpitId}].profiler.sqlite_db must be a non-empty string`);
    }
    out.sqlite_db = profiler.sqlite_db.trim();
  }
  if (profiler.extra_sqlite_dbs !== undefined) {
    out.extra_sqlite_dbs = assertStringArray(
      profiler.extra_sqlite_dbs,
      `cockpits[${cockpitId}].profiler.extra_sqlite_dbs`,
      source,
    );
  }
  if (profiler.sqlite_wal !== undefined) {
    if (typeof profiler.sqlite_wal !== "string" || !profiler.sqlite_wal.trim()) {
      throw new CockpitPathsError(`${source}: cockpits[${cockpitId}].profiler.sqlite_wal must be a non-empty string`);
    }
    out.sqlite_wal = profiler.sqlite_wal.trim();
  }
  for (const key of ["db_warn_mb", "db_red_mb", "wal_warn_mb", "wal_red_mb"]) {
    if (profiler[key] !== undefined) {
      out[key] = assertPositiveNumber(profiler[key], `cockpits[${cockpitId}].profiler.${key}`, source);
    }
  }
  if (out.db_warn_mb !== undefined && out.db_red_mb !== undefined && out.db_warn_mb > out.db_red_mb) {
    throw new CockpitPathsError(`${source}: cockpits[${cockpitId}].profiler.db_warn_mb must be <= db_red_mb`);
  }
  if (out.wal_warn_mb !== undefined && out.wal_red_mb !== undefined && out.wal_warn_mb > out.wal_red_mb) {
    throw new CockpitPathsError(`${source}: cockpits[${cockpitId}].profiler.wal_warn_mb must be <= wal_red_mb`);
  }
  for (const key of ["owner_board", "trace_logs_dir", "trace_basename", "worktree_root", "auth_sessions_table", "threads_table"]) {
    if (profiler[key] !== undefined) {
      if (typeof profiler[key] !== "string" || !profiler[key].trim()) {
        throw new CockpitPathsError(`${source}: cockpits[${cockpitId}].profiler.${key} must be a non-empty string`);
      }
      out[key] = profiler[key].trim();
    }
  }
  return out;
}

function validateBackup(backup, cockpitId, coreExcludes, source, pathOpts) {
  if (backup === undefined) return null;
  if (!isPlainObject(backup)) {
    throw new CockpitPathsError(`${source}: cockpits[${cockpitId}].backup must be a table`);
  }
  const settings_allowlist = assertStringArray(
    backup.settings_allowlist,
    `cockpits[${cockpitId}].backup.settings_allowlist`,
    source,
  );
  for (const item of settings_allowlist) {
    if (GLOB_META_RE.test(item)) {
      throw new CockpitPathsError(
        `${source}: cockpits[${cockpitId}].backup.settings_allowlist (${item}) must not contain wildcard characters`,
      );
    }
    if (overlapsSecrets(item, pathOpts)) {
      throw new CockpitPathsError(
        `${source}: cockpits[${cockpitId}].backup.settings_allowlist (${item}) must not target or enclose agent-board secrets or Orca vault/keys`,
      );
    }
  }
  const attachments_allowlist = assertStringArray(
    backup.attachments_allowlist,
    `cockpits[${cockpitId}].backup.attachments_allowlist`,
    source,
  );
  for (const item of attachments_allowlist) {
    if (GLOB_META_RE.test(item)) {
      throw new CockpitPathsError(
        `${source}: cockpits[${cockpitId}].backup.attachments_allowlist (${item}) must not contain wildcard characters`,
      );
    }
    if (overlapsSecrets(item, pathOpts)) {
      throw new CockpitPathsError(
        `${source}: cockpits[${cockpitId}].backup.attachments_allowlist (${item}) must not target or enclose agent-board secrets or Orca vault/keys`,
      );
    }
  }
  let sqlite_db = null;
  if (backup.sqlite_db !== undefined) {
    if (typeof backup.sqlite_db !== "string" || !backup.sqlite_db.trim()) {
      throw new CockpitPathsError(`${source}: cockpits[${cockpitId}].backup.sqlite_db must be a non-empty string`);
    }
    sqlite_db = backup.sqlite_db.trim();
    if (GLOB_META_RE.test(sqlite_db)) {
      throw new CockpitPathsError(
        `${source}: cockpits[${cockpitId}].backup.sqlite_db (${sqlite_db}) must not contain wildcard characters`,
      );
    }
    if (overlapsSecrets(sqlite_db, pathOpts)) {
      throw new CockpitPathsError(
        `${source}: cockpits[${cockpitId}].backup.sqlite_db (${sqlite_db}) must not target or enclose agent-board secrets or Orca vault/keys`,
      );
    }
  }
  const extra_sqlite_dbs = assertStringArray(
    backup.extra_sqlite_dbs,
    `cockpits[${cockpitId}].backup.extra_sqlite_dbs`,
    source,
  );
  for (const item of extra_sqlite_dbs) {
    if (GLOB_META_RE.test(item)) {
      throw new CockpitPathsError(
        `${source}: cockpits[${cockpitId}].backup.extra_sqlite_dbs (${item}) must not contain wildcard characters`,
      );
    }
    if (overlapsSecrets(item, pathOpts)) {
      throw new CockpitPathsError(
        `${source}: cockpits[${cockpitId}].backup.extra_sqlite_dbs (${item}) must not target or enclose agent-board secrets or Orca vault/keys`,
      );
    }
  }
  const scrub_tables = assertStringArray(backup.scrub_tables, `cockpits[${cockpitId}].backup.scrub_tables`, source);
  for (const table of scrub_tables) {
    if (!SQL_IDENT_RE.test(table)) {
      throw new CockpitPathsError(
        `${source}: cockpits[${cockpitId}].backup.scrub_tables contains invalid SQL identifier "${table}"`,
      );
    }
  }
  const scrub_columns = assertStringArray(backup.scrub_columns, `cockpits[${cockpitId}].backup.scrub_columns`, source);
  for (const spec of scrub_columns) {
    const parts = spec.split(".");
    if (parts.length !== 2 || !SQL_IDENT_RE.test(parts[0]) || !SQL_IDENT_RE.test(parts[1])) {
      throw new CockpitPathsError(
        `${source}: cockpits[${cockpitId}].backup.scrub_columns entry "${spec}" must be valid table.column`,
      );
    }
  }
  const exclude = unionStrings(
    assertStringArray(backup.exclude, `cockpits[${cockpitId}].backup.exclude`, source),
    coreExcludes,
    MANDATORY_SECRET_EXCLUDES,
  );
  return {
    settings_allowlist,
    attachments_allowlist,
    ...(sqlite_db ? { sqlite_db } : {}),
    ...(extra_sqlite_dbs.length > 0 ? { extra_sqlite_dbs } : {}),
    scrub_tables,
    scrub_columns,
    exclude,
  };
}

export function validateCockpitRegistry(raw, { source = "cockpit-paths.toml", home, env = process.env } = {}) {
  if (!isPlainObject(raw)) {
    throw new CockpitPathsError(`${source}: root must be a TOML table`);
  }
  if (raw.schema_version !== SCHEMA_VERSION) {
    throw new CockpitPathsError(
      `${source}: unsupported schema_version ${JSON.stringify(raw.schema_version)} (expected ${SCHEMA_VERSION})`,
    );
  }
  if (!isPlainObject(raw.core)) {
    throw new CockpitPathsError(`${source}: missing required [core] table`);
  }
  const pathOpts = { home, env };
  const coreExcludes = unionStrings(
    assertStringArray(raw.core.exclude_paths, "core.exclude_paths", source),
    MANDATORY_SECRET_EXCLUDES,
  );
  const core = {
    transcript_globs: assertStringArray(raw.core.transcript_globs, "core.transcript_globs", source),
    worktree_roots: assertStringArray(raw.core.worktree_roots, "core.worktree_roots", source),
    noise_path_fragments: assertStringArray(raw.core.noise_path_fragments, "core.noise_path_fragments", source),
    exclude_paths: coreExcludes,
  };
  const coreRetention = validateRetention(raw.core.retention, "core", coreExcludes, source, pathOpts);
  if (coreRetention) core.retention = coreRetention;

  if (raw.project_backups !== undefined && !Array.isArray(raw.project_backups)) {
    throw new CockpitPathsError(`${source}: project_backups must be an array of tables`);
  }
  const projectBackups = [];
  const seenBackupIds = new Set();
  for (let i = 0; i < (raw.project_backups ?? []).length; i += 1) {
    const entry = raw.project_backups[i];
    if (!isPlainObject(entry)) {
      throw new CockpitPathsError(`${source}: project_backups[${i}] must be a table`);
    }
    if (typeof entry.id !== "string" || !entry.id.trim()) {
      throw new CockpitPathsError(`${source}: project_backups[${i}].id must be a non-empty string`);
    }
    const id = entry.id.trim();
    if (seenBackupIds.has(id)) {
      throw new CockpitPathsError(`${source}: duplicate project_backups id "${id}"`);
    }
    seenBackupIds.add(id);
    if (typeof entry.root !== "string" || !entry.root.trim()) {
      throw new CockpitPathsError(`${source}: project_backups[${id}].root must be a non-empty string`);
    }
    const root = entry.root.trim();
    const allowlist = assertStringArray(entry.allowlist, `project_backups[${id}].allowlist`, source);
    if (allowlist.length === 0) {
      throw new CockpitPathsError(`${source}: project_backups[${id}].allowlist must not be empty`);
    }
    for (const rel of allowlist) {
      const target = isAbsolute(rel) || rel.startsWith("~/") ? rel : `${stripTrailingSlashes(root)}/${rel}`;
      if (overlapsSecrets(target, pathOpts)) {
        throw new CockpitPathsError(
          `${source}: project_backups[${id}] allowlist entry "${rel}" must not target or enclose agent-board secrets or Orca vault/keys`,
        );
      }
    }
    if (entry.legacy !== undefined && typeof entry.legacy !== "boolean") {
      throw new CockpitPathsError(`${source}: project_backups[${id}].legacy must be a boolean`);
    }
    const exclude = unionStrings(
      assertStringArray(entry.exclude, `project_backups[${id}].exclude`, source),
      coreExcludes,
      MANDATORY_SECRET_EXCLUDES,
    );
    projectBackups.push({
      id,
      root,
      allowlist,
      legacy: Boolean(entry.legacy),
      exclude,
    });
  }

  if (!Array.isArray(raw.cockpits)) {
    throw new CockpitPathsError(`${source}: cockpits must be an array of tables`);
  }
  const cockpits = [];
  const seenCockpitIds = new Set();
  for (let i = 0; i < raw.cockpits.length; i += 1) {
    const entry = raw.cockpits[i];
    if (!isPlainObject(entry)) {
      throw new CockpitPathsError(`${source}: cockpits[${i}] must be a table`);
    }
    if (typeof entry.id !== "string" || !entry.id.trim()) {
      throw new CockpitPathsError(`${source}: cockpits[${i}].id must be a non-empty string`);
    }
    const id = entry.id.trim();
    if (seenCockpitIds.has(id)) {
      throw new CockpitPathsError(`${source}: duplicate cockpit id "${id}"`);
    }
    seenCockpitIds.add(id);
    if (typeof entry.enabled !== "boolean") {
      throw new CockpitPathsError(`${source}: cockpits[${id}].enabled must be a boolean`);
    }
    const entrypoint = entry.entrypoint !== undefined
      ? (typeof entry.entrypoint === "string" && entry.entrypoint.trim()
        ? entry.entrypoint.trim()
        : (() => {
            throw new CockpitPathsError(`${source}: cockpits[${id}].entrypoint must be a non-empty string`);
          })())
      : id;

    const cockpit = {
      id,
      enabled: entry.enabled,
      entrypoint,
      transcript_globs: assertStringArray(entry.transcript_globs, `cockpits[${id}].transcript_globs`, source),
      worktree_roots: assertStringArray(entry.worktree_roots, `cockpits[${id}].worktree_roots`, source),
      noise_path_fragments: assertStringArray(
        entry.noise_path_fragments,
        `cockpits[${id}].noise_path_fragments`,
        source,
      ),
    };
    const retention = validateRetention(entry.retention, `cockpits[${id}]`, coreExcludes, source, pathOpts);
    if (retention) cockpit.retention = retention;
    const profiler = validateProfiler(entry.profiler, id, source);
    if (profiler) cockpit.profiler = profiler;
    const backup = validateBackup(entry.backup, id, coreExcludes, source, pathOpts);
    if (backup) cockpit.backup = backup;
    cockpits.push(cockpit);
  }

  return {
    schema_version: SCHEMA_VERSION,
    core,
    project_backups: projectBackups,
    cockpits,
  };
}

function mergeArrayById(baseList, overlayList, deepKeys = []) {
  const merged = (baseList ?? []).map((item) => structuredClone(item));
  const indexById = new Map(merged.map((item, idx) => [item.id, idx]));
  for (const ov of overlayList ?? []) {
    if (!isPlainObject(ov) || typeof ov.id !== "string" || !ov.id.trim()) {
      merged.push(structuredClone(ov));
      continue;
    }
    const id = ov.id.trim();
    if (!indexById.has(id)) {
      indexById.set(id, merged.length);
      merged.push(structuredClone(ov));
      continue;
    }
    const target = merged[indexById.get(id)];
    for (const [k, v] of Object.entries(ov)) {
      if (deepKeys.includes(k) && isPlainObject(target[k]) && isPlainObject(v)) {
        target[k] = { ...target[k], ...structuredClone(v) };
      } else {
        target[k] = structuredClone(v);
      }
    }
  }
  return merged;
}

export function mergeCockpitOverlay(baseRaw, overlayRaw, { overlaySource = "cockpit-paths.local.toml" } = {}) {
  if (!isPlainObject(overlayRaw)) {
    throw new CockpitPathsError(`${overlaySource}: overlay root must be a TOML table`);
  }
  if (overlayRaw.schema_version !== undefined && overlayRaw.schema_version !== SCHEMA_VERSION) {
    throw new CockpitPathsError(
      `${overlaySource}: unsupported schema_version ${JSON.stringify(overlayRaw.schema_version)} (expected ${SCHEMA_VERSION})`,
    );
  }
  const merged = structuredClone(baseRaw);
  if (overlayRaw.core !== undefined) {
    if (!isPlainObject(overlayRaw.core)) {
      throw new CockpitPathsError(`${overlaySource}: [core] must be a table`);
    }
    const baseCore = isPlainObject(merged.core) ? merged.core : {};
    const mergedCore = {
      ...baseCore,
      ...structuredClone(overlayRaw.core),
      exclude_paths: unionStrings(baseCore.exclude_paths, overlayRaw.core.exclude_paths, MANDATORY_SECRET_EXCLUDES),
    };
    if (isPlainObject(baseCore.retention) && isPlainObject(overlayRaw.core.retention)) {
      mergedCore.retention = {
        ...baseCore.retention,
        ...structuredClone(overlayRaw.core.retention),
      };
    }
    merged.core = mergedCore;
  }
  if (overlayRaw.project_backups !== undefined) {
    if (!Array.isArray(overlayRaw.project_backups)) {
      throw new CockpitPathsError(`${overlaySource}: project_backups must be an array of tables`);
    }
    merged.project_backups = mergeArrayById(merged.project_backups, overlayRaw.project_backups);
  }
  if (overlayRaw.cockpits !== undefined) {
    if (!Array.isArray(overlayRaw.cockpits)) {
      throw new CockpitPathsError(`${overlaySource}: cockpits must be an array of tables`);
    }
    merged.cockpits = mergeArrayById(merged.cockpits, overlayRaw.cockpits, ["retention", "profiler", "backup"]);
  }
  return merged;
}

function parseTomlFile(filePath) {
  const rawText = readFileSync(filePath, "utf8");
  try {
    return Bun.TOML.parse(rawText);
  } catch (err) {
    throw new CockpitPathsError(`${filePath}: invalid TOML (${err.message})`);
  }
}

export function defaultCockpitPathsFiles({ home, env = process.env } = {}) {
  const resolvedHome = resolveHome(home, env);
  return {
    basePath: join(resolvedHome, ".config", "agents", "cockpit-paths.toml"),
    localPath: join(resolvedHome, ".local", "state", "agents", "cockpit-paths.local.toml"),
  };
}

/**
 * Loads and validates cockpit-paths.toml + optional host overlay cockpit-paths.local.toml.
 * Falls back safely to built-in defaults when the default base file is absent (unless
 * `fallback: false` or an explicit `configPath` / `COCKPIT_PATHS_CONFIG` was given).
 */
export function loadCockpitPaths({
  configPath,
  localPath,
  home,
  env = process.env,
  fallback = true,
} = {}) {
  const resolvedHome = resolveHome(home, env);
  const defaults = defaultCockpitPathsFiles({ home: resolvedHome, env });
  const envConfig = typeof env?.COCKPIT_PATHS_CONFIG === "string" && env.COCKPIT_PATHS_CONFIG.trim()
    ? env.COCKPIT_PATHS_CONFIG.trim()
    : null;
  const envLocal = typeof env?.COCKPIT_PATHS_LOCAL === "string" && env.COCKPIT_PATHS_LOCAL.trim()
    ? env.COCKPIT_PATHS_LOCAL.trim()
    : null;

  const explicitBase = configPath !== undefined ? configPath : envConfig;
  const chosenBase = explicitBase ? expandCockpitPath(explicitBase, { home: resolvedHome, env }) : defaults.basePath;
  const explicitLocal = localPath !== undefined ? localPath : envLocal;
  const chosenLocal = localPath === null
    ? null
    : (explicitLocal ? expandCockpitPath(explicitLocal, { home: resolvedHome, env }) : defaults.localPath);

  let raw;
  let source;
  if (existsSync(chosenBase)) {
    raw = parseTomlFile(chosenBase);
    source = "file";
  } else if (!explicitBase && fallback) {
    raw = defaultFallbackRegistry();
    source = "fallback";
  } else {
    throw new CockpitPathsError(`cockpit-paths config not found: ${chosenBase}`);
  }

  let appliedOverlay = null;
  if (chosenLocal && existsSync(chosenLocal)) {
    const overlayRaw = parseTomlFile(chosenLocal);
    raw = mergeCockpitOverlay(raw, overlayRaw, { overlaySource: chosenLocal });
    appliedOverlay = chosenLocal;
  } else if (explicitLocal && chosenLocal && !existsSync(chosenLocal)) {
    throw new CockpitPathsError(`cockpit-paths overlay not found: ${chosenLocal}`);
  }

  const validated = validateCockpitRegistry(raw, {
    source: appliedOverlay ? `${chosenBase} + ${appliedOverlay}` : chosenBase,
    home: resolvedHome,
    env,
  });

  return {
    ...validated,
    source,
    basePath: chosenBase,
    overlayPath: appliedOverlay,
  };
}

export function enabledCockpits(registry) {
  return (registry?.cockpits ?? []).filter((c) => c.enabled === true);
}

export function activeNoiseFragments(registry) {
  return unionStrings(
    registry?.core?.noise_path_fragments,
    ...enabledCockpits(registry).map((c) => c.noise_path_fragments),
  );
}

export function activeWorktreeRoots(registry, { home, env = process.env } = {}) {
  const raw = unionStrings(
    registry?.core?.worktree_roots,
    ...enabledCockpits(registry).map((c) => c.worktree_roots),
  );
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const expanded = expandCockpitPath(item, { home, env });
    if (!expanded) continue;
    const key = normalizeCmp(expanded);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ raw: item, path: expanded });
  }
  return out;
}

export function activeRetentionRoots(registry, { home, env = process.env } = {}) {
  const out = [];
  const coreExcludes = registry?.core?.exclude_paths ?? [];
  const sources = [];
  if (registry?.core?.retention !== undefined && registry?.core?.retention !== null) {
    sources.push({ id: "core", retention: registry.core.retention });
  }
  for (const cockpit of enabledCockpits(registry)) {
    if (cockpit?.retention !== undefined && cockpit?.retention !== null) {
      sources.push({ id: cockpit.id, retention: cockpit.retention });
    }
  }
  for (const { id, retention } of sources) {
    if (!isPlainObject(retention) || retention.lsof_guard !== true) {
      const label = id === "core" ? "core" : `cockpit ${JSON.stringify(id)}`;
      throw new CockpitPathsError(`${label} retention missing mandatory lsof_guard = true`);
    }
    const excludes = unionStrings(retention.exclude, coreExcludes, MANDATORY_SECRET_EXCLUDES)
      .map((p) => expandCockpitPath(p, { home, env }))
      .filter(Boolean);
    for (const root of retention.roots ?? []) {
      const rawPath = typeof root === "string" ? root : root?.path;
      const expanded = expandCockpitPath(rawPath, { home, env });
      if (!expanded) continue;
      out.push({
        cockpit_id: id,
        path: expanded,
        raw_path: rawPath,
        kind: (isPlainObject(root) && root.kind) || "dir",
        idle_hours: isPlainObject(root) && root.idle_hours !== undefined ? root.idle_hours : null,
        max_age_days: isPlainObject(root) && root.max_age_days !== undefined ? root.max_age_days : null,
        lsof_guard: true,
        exclude: excludes,
      });
    }
  }
  return out;
}

function escapeRegex(text) {
  return text.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function globToRegex(globPattern) {
  const clean = globPattern.replace(/\\/g, "/");
  let re = "^";
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === "*") {
      if (clean[i + 1] === "*") {
        if (clean[i + 2] === "/") {
          re += "(?:.+/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]+";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += escapeRegex(ch);
    }
  }
  re += "$";
  return new RegExp(re, CASE_INSENSITIVE ? "i" : "");
}

function expandDirWildcards(pattern) {
  const normalized = stripTrailingSlashes(pattern.replace(/\\/g, "/"));
  const segments = normalized.split("/");
  const isAbs = normalized.startsWith("/");
  let current = [isAbs ? "/" : "."];

  for (const seg of segments) {
    if (!seg) continue;
    const next = [];
    for (const dir of current) {
      if (seg === "*") {
        if (!existsSync(dir)) continue;
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          next.push(dir === "/" ? `/${entry.name}` : join(dir, entry.name));
        }
      } else {
        next.push(dir === "/" ? `/${seg}` : join(dir, seg));
      }
    }
    current = next;
    if (current.length === 0) break;
  }
  return current;
}

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

// Resolves existing Antigravity brain root directories from [core] and enabled [[cockpits]]
// transcript_globs (matching .../brain/<conv>/.system_generated/logs/transcript.jsonl).
export function resolveBrainRootsFromRegistry(registry, { home, env = process.env } = {}) {
  const globs = [
    ...enabledCockpits(registry).flatMap((c) => c.transcript_globs),
    ...(registry?.core?.transcript_globs ?? []),
  ];
  const roots = [];
  const seen = new Set();
  const suffix = "/*/.system_generated/logs/transcript.jsonl";

  for (const rawGlob of globs) {
    const expanded = expandCockpitPath(rawGlob, { home, env }).replace(/\\/g, "/");
    if (!expanded.endsWith(suffix)) continue;
    const brainPattern = expanded.slice(0, -suffix.length);
    for (const dir of expandDirWildcards(brainPattern)) {
      if (!existsSync(dir)) continue;
      const canonical = safeRealpath(dir);
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      roots.push(dir);
    }
  }
  return roots;
}

/**
 * Matches a transcript file path against enabled `[[cockpits]]` and `[core]` `transcript_globs`
 * to derive a normalized entrypoint (e.g. `"t3-code"`, `"orca"`, `"antigravity-cli"`, `"agent-board"`).
 * Matches both expanded host paths and home-relative suffixes (for cross-host/synthetic transcripts).
 */
export function matchTranscriptEntrypoint(filePath, registry, { home, env = process.env } = {}) {
  if (typeof filePath !== "string" || !filePath.trim()) return null;
  const normalizedFile = filePath.replace(/\\/g, "/");

  const matchesGlob = (rawGlob) => {
    const expanded = expandCockpitPath(rawGlob, { home, env }).replace(/\\/g, "/");
    if (globToRegex(expanded).test(normalizedFile)) return true;
    if (rawGlob.startsWith("~/")) {
      const suffixGlob = `**/${rawGlob.slice(2)}`;
      if (globToRegex(suffixGlob).test(normalizedFile)) return true;
    }
    return false;
  };

  for (const cockpit of enabledCockpits(registry)) {
    for (const rawGlob of cockpit.transcript_globs) {
      if (matchesGlob(rawGlob)) return cockpit.entrypoint || cockpit.id;
    }
  }
  for (const rawGlob of registry?.core?.transcript_globs ?? []) {
    if (matchesGlob(rawGlob)) {
      if (rawGlob.includes("antigravity-cli")) return "antigravity-cli";
      if (rawGlob.includes("agent-board")) return "agent-board";
      return "core";
    }
  }
  return null;
}

/**
 * Infers a worktree root path (`<worktree_root>/<repo>/<name>`) from `filePath` using configured
 * `[core]` + enabled `[[cockpits]]` `worktree_roots` (plus `<repo>/.claude/worktrees/<name>`).
 */
export function matchWorktreeRootFromRegistry(filePath, registry, { home, env = process.env } = {}) {
  if (typeof filePath !== "string" || !filePath.trim()) return null;
  const normalizedFile = filePath.replace(/\\/g, "/");
  const roots = activeWorktreeRoots(registry, { home, env });

  for (const { raw, path: expanded } of roots) {
    const cleanRoot = stripTrailingSlashes(expanded.replace(/\\/g, "/"));
    const directRe = new RegExp(`^(${escapeRegex(cleanRoot)}/[^/]+/[^/]+)(?:/|$)`, CASE_INSENSITIVE ? "i" : "");
    const direct = directRe.exec(normalizedFile);
    if (direct) return direct[1];

    if (raw.startsWith("~/")) {
      const rel = stripTrailingSlashes(raw.slice(2).replace(/\\/g, "/"));
      const relRe = new RegExp(`^(.+?/${escapeRegex(rel)}/[^/]+/[^/]+)(?:/|$)`, CASE_INSENSITIVE ? "i" : "");
      const relMatch = relRe.exec(normalizedFile);
      if (relMatch) return relMatch[1];
    }
  }

  const claudeRe = /^(.+?\/\.claude\/worktrees\/[^/]+)(?:\/|$)/;
  const claudeMatch = claudeRe.exec(normalizedFile);
  return claudeMatch ? claudeMatch[1] : null;
}

function staticRootFromGlob(expandedPath, resolvedHome) {
  if (typeof expandedPath !== "string" || !expandedPath.trim()) return null;
  const normalized = stripTrailingSlashes(expandedPath.replace(/\\/g, "/"));
  if (!normalized) return null;
  const wildIdx = normalized.search(/[*?[{]/);
  let candidate;
  if (wildIdx === -1) {
    candidate = normalized;
  } else {
    const slashBefore = normalized.lastIndexOf("/", wildIdx);
    if (slashBefore <= 0) return null;
    candidate = stripTrailingSlashes(normalized.slice(0, slashBefore));
  }
  if (!candidate || candidate === "/") return null;
  if (normalizeCmp(candidate) === normalizeCmp(resolvedHome)) return null;
  return candidate;
}

/**
 * Collects sensitive cockpit read-deny paths across all declared `[[cockpits]]`
 * (both `enabled = true` and `enabled = false`, honoring `T3CODE_HOME` and
 * `cockpit-paths.local.toml`): wildcard-stripped transcript roots, `sqlite_db`
 * (+ `-wal`/`-shm` and optional `sqlite_wal`), baseline Orca macOS/XDG state
 * directories (`~/Library/Application Support/orca` and `~/.orca`), and all
 * `secretExcludePaths()` entries (mandatory secret excludes, `$XDG_STATE_HOME/agent-board/secrets`,
 * `$BOARD_HOME/token`, `$GH_CONFIG_DIR/hosts.yml`, `$XDG_CONFIG_HOME/gh/hosts.yml`,
 * `$XDG_DATA_HOME/shell/secrets.zsh`, and merged `[core].exclude_paths`).
 *
 * Returns `{ dirs, files }` with deduplicated absolute paths so callers can emit
 * directory globs (`/**`) for `dirs` and exact file rules for `files`.
 */
export function cockpitReadDenyPaths(registry = null, { home, env = process.env } = {}) {
  const resolvedHome = resolveHome(home, env);
  let reg = registry;
  if (!reg) {
    try {
      reg = loadCockpitPaths({ home: resolvedHome, env, fallback: true });
    } catch {
      try {
        reg = loadCockpitPaths({ home: resolvedHome, env, localPath: null, fallback: true });
      } catch {
        reg = defaultFallbackRegistry();
      }
    }
  }

  const dirs = [];
  const files = [];
  const seenDirs = new Set();
  const seenFiles = new Set();

  const addDir = (p) => {
    if (typeof p !== "string" || !p.trim()) return;
    const abs = stripTrailingSlashes(resolve(p));
    if (!abs || abs === "/" || normalizeCmp(abs) === normalizeCmp(resolvedHome)) return;
    const key = normalizeCmp(abs);
    if (seenDirs.has(key)) return;
    seenDirs.add(key);
    dirs.push(abs);
  };

  const addFile = (p) => {
    if (typeof p !== "string" || !p.trim()) return;
    const abs = stripTrailingSlashes(resolve(p));
    if (!abs || abs === "/" || normalizeCmp(abs) === normalizeCmp(resolvedHome)) return;
    const key = normalizeCmp(abs);
    if (seenFiles.has(key)) return;
    seenFiles.add(key);
    files.push(abs);
  };

  const addSqliteDb = (dbPath) => {
    if (typeof dbPath !== "string" || !dbPath.trim()) return;
    const abs = stripTrailingSlashes(resolve(dbPath));
    if (!abs || abs === "/" || normalizeCmp(abs) === normalizeCmp(resolvedHome)) return;
    addFile(abs);
    addFile(`${abs}-wal`);
    addFile(`${abs}-shm`);
  };

  // Always deny live Orca macOS and XDG state roots regardless of cockpit enabled state.
  addDir(join(resolvedHome, "Library", "Application Support", "orca"));
  addDir(join(resolvedHome, ".orca"));

  const hasT3Home = typeof env?.T3CODE_HOME === "string" && Boolean(env.T3CODE_HOME.trim());
  const defaultEnv = { HOME: resolvedHome };
  const expandVariants = (rawPath) => {
    const out = [];
    const withEnv = expandCockpitPath(rawPath, { home: resolvedHome, env });
    if (withEnv) out.push(withEnv);
    if (hasT3Home && (rawPath === "~/.t3" || rawPath.startsWith("~/.t3/"))) {
      const withHome = expandCockpitPath(rawPath, { home: resolvedHome, env: defaultEnv });
      if (withHome && normalizeCmp(withHome) !== normalizeCmp(withEnv)) out.push(withHome);
    }
    return out;
  };

  for (const cockpit of reg?.cockpits ?? []) {
    for (const rawGlob of cockpit?.transcript_globs ?? []) {
      for (const expanded of expandVariants(rawGlob)) {
        const hasWild = /[*?[{]/.test(expanded);
        const root = staticRootFromGlob(expanded, resolvedHome);
        if (!root) continue;
        if (!hasWild && /\.(?:jsonl|json|ndjson|log)$/i.test(root)) {
          addFile(root);
        } else {
          addDir(root);
        }
      }
    }
    for (const rawDb of [
      cockpit?.profiler?.sqlite_db,
      ...(cockpit?.profiler?.extra_sqlite_dbs ?? []),
      cockpit?.backup?.sqlite_db,
      ...(cockpit?.backup?.extra_sqlite_dbs ?? []),
    ]) {
      if (typeof rawDb !== "string" || !rawDb.trim()) continue;
      for (const expanded of expandVariants(rawDb)) {
        addSqliteDb(expanded);
      }
    }
    if (typeof cockpit?.profiler?.sqlite_wal === "string" && cockpit.profiler.sqlite_wal.trim()) {
      for (const expanded of expandVariants(cockpit.profiler.sqlite_wal)) {
        addFile(expanded);
      }
    }
  }

  // Always cover T3CODE_HOME provider & state DB even if a custom registry omits the t3 entry.
  if (hasT3Home) {
    const t3Base = stripTrailingSlashes(resolve(expandHomePrefix(env.T3CODE_HOME.trim(), resolvedHome)));
    addDir(join(t3Base, "userdata", "providers", "antigravity"));
    addSqliteDb(join(t3Base, "userdata", "statev2.sqlite"));
  }

  for (const secretPath of secretExcludePaths(reg, { home: resolvedHome, env })) {
    const abs = stripTrailingSlashes(resolve(secretPath));
    if (!abs || abs === "/" || normalizeCmp(abs) === normalizeCmp(resolvedHome)) continue;
    let st = null;
    try {
      st = statSync(abs);
    } catch {
      // Missing or unreadable path: cover both exact file and subtree reads.
    }
    if (st?.isDirectory()) {
      addDir(abs);
    } else if (st) {
      addFile(abs);
    } else {
      addDir(abs);
      addFile(abs);
    }
  }

  return { dirs, files };
}
