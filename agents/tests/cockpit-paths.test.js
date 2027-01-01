import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activeNoiseFragments,
  activeRetentionRoots,
  activeWorktreeRoots,
  cockpitReadDenyPaths,
  CockpitPathsError,
  enabledCockpits,
  loadCockpitPaths,
  MANDATORY_SECRET_EXCLUDES,
  matchTranscriptEntrypoint,
  matchWorktreeRootFromRegistry,
  resolveBrainRootsFromRegistry,
  SCHEMA_VERSION,
  secretExcludePaths,
} from "../lib/cockpit-paths.js";

const REPO_REGISTRY = join(import.meta.dir, "..", "cockpit-paths.toml");
const root = mkdtempSync(join(tmpdir(), "cockpit-paths-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("agents/cockpit-paths.toml schema and parser", () => {
  test("tracked agents/cockpit-paths.toml validates cleanly with t3 retired, orca enabled, real macOS Orca paths, project backups, and secret excludes", () => {
    const fakeHome = join(root, "home-tracked");
    const reg = loadCockpitPaths({
      configPath: REPO_REGISTRY,
      localPath: null,
      home: fakeHome,
      env: { HOME: fakeHome },
    });
    expect(reg.schema_version).toBe(SCHEMA_VERSION);
    expect(reg.source).toBe("file");
    expect(reg.core.transcript_globs).toEqual([
      "~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript.jsonl",
      "~/.local/share/agent-board/state/transcripts/**/*.jsonl",
    ]);
    expect(reg.core.worktree_roots).toContain("~/.local/share/agent-board/worktrees");
    expect(reg.core.exclude_paths).toContain("~/.local/state/agent-board/secrets");
    expect(reg.core.exclude_paths).toContain("~/.local/share/agent-board/token");
    expect(reg.core.exclude_paths).toContain("~/.config/gh/hosts.yml");
    expect(reg.core.exclude_paths).toContain("~/.local/share/shell/secrets.zsh");
    expect(reg.core.exclude_paths).toContain("~/Library/Application Support/orca/antigravity-accounts/vault");
    expect(reg.core.exclude_paths).toContain("~/Library/Application Support/orca/orca-e2ee-keypair.json");
    expect(reg.core.exclude_paths).toContain("~/Library/Application Support/orca/agent-session-authority.key");
    expect(reg.core.retention).toBeDefined();
    expect(reg.core.retention.lsof_guard).toBe(true);
    expect(reg.core.retention.roots).toEqual([
      { path: "~/.gemini/antigravity-cli/brain", kind: "brain", max_age_days: 30 },
    ]);
    for (const secretPath of MANDATORY_SECRET_EXCLUDES) {
      expect(reg.core.retention.exclude).toContain(secretPath);
    }

    const retRoots = activeRetentionRoots(reg, { home: fakeHome, env: { HOME: fakeHome } });
    expect(retRoots.map((r) => ({ cockpit_id: r.cockpit_id, path: r.path, kind: r.kind, max_age_days: r.max_age_days, idle_hours: r.idle_hours, lsof_guard: r.lsof_guard }))).toEqual([
      {
        cockpit_id: "core",
        path: join(fakeHome, ".gemini", "antigravity-cli", "brain"),
        kind: "brain",
        max_age_days: 30,
        idle_hours: null,
        lsof_guard: true,
      },
      {
        cockpit_id: "orca",
        path: join(fakeHome, "orca", "workspaces"),
        kind: "worktrees",
        max_age_days: null,
        idle_hours: 48,
        lsof_guard: true,
      },
      {
        cockpit_id: "orca",
        path: join(fakeHome, "Library", "Application Support", "orca", "agent-session-attachments"),
        kind: "attachments",
        max_age_days: 30,
        idle_hours: null,
        lsof_guard: true,
      },
      {
        cockpit_id: "orca",
        path: join(fakeHome, "Library", "Application Support", "orca", "chat-scratch"),
        kind: "scratch",
        max_age_days: 14,
        idle_hours: null,
        lsof_guard: true,
      },
    ]);

    const backupById = Object.fromEntries(reg.project_backups.map((b) => [b.id, b]));
    expect(backupById.investment).toMatchObject({
      root: "~/Developer/investment",
      allowlist: ["sources", ".research"],
      legacy: false,
    });
    expect(backupById["investment-legacy-t3"]).toBeUndefined();
    expect(backupById["investment-state"]).toMatchObject({
      root: "~/.local/state/investment",
      allowlist: ["portfolio", "reports"],
      legacy: false,
    });
    expect(backupById.chess).toMatchObject({
      root: "~/Developer",
      allowlist: ["chess"],
      legacy: false,
    });

    const cockpitById = Object.fromEntries(reg.cockpits.map((c) => [c.id, c]));
    expect(cockpitById.t3.enabled).toBe(false);
    expect(cockpitById.t3.retention.lsof_guard).toBe(true);
    expect(cockpitById.t3.retention.exclude).toContain("~/.local/state/agent-board/secrets");
    expect(cockpitById.t3.retention.exclude).toContain("~/.local/share/agent-board/token");
    expect(cockpitById.t3.retention.exclude).toContain("~/.config/gh/hosts.yml");
    expect(cockpitById.t3.retention.exclude).toContain("~/.local/share/shell/secrets.zsh");
    expect(cockpitById.t3.backup.exclude).toContain("~/.local/state/agent-board/secrets");
    expect(cockpitById.t3.backup.exclude).toContain("~/.local/share/agent-board/token");
    expect(cockpitById.t3.backup.exclude).toContain("~/.config/gh/hosts.yml");
    expect(cockpitById.t3.backup.exclude).toContain("~/.local/share/shell/secrets.zsh");
    expect(cockpitById.t3.backup.settings_allowlist.length).toBeGreaterThan(0);
    expect(cockpitById.t3.backup.settings_allowlist).toEqual([
      "~/.t3/userdata/settings.json",
      "~/.t3/userdata/client-settings.json",
      "~/.t3/userdata/desktop-settings.json",
      "~/.t3/userdata/keybindings.json",
      "~/.t3/userdata/environment-id",
      "~/.t3/userdata/anonymous-id",
      "~/.t3/userdata/themes",
    ]);
    expect(cockpitById.t3.backup.attachments_allowlist).toEqual([
      "~/.t3/userdata/attachments",
    ]);
    expect(cockpitById.t3.backup.scrub_tables).toEqual([
      "auth_pairing_links",
      "auth_sessions",
      "auth_connect_devices",
      "workflow_waits",
      "workflow_hooks",
      "scheduled_task_webhook_deliveries",
      "scheduled_task_webhook_pending",
      "scheduled_task_webhook_relay_deliveries",
      "scheduled_task_webhook_replay_keys",
    ]);
    expect(cockpitById.t3.backup.scrub_columns).toEqual([
      "scheduled_tasks.webhook_token",
      "scheduled_tasks.webhook_secret",
      "auth_sessions.token",
      "auth_sessions.secret",
      "auth_sessions.refresh_token",
    ]);
    expect(cockpitById.t3.profiler.sqlite_db).toBe("~/.t3/userdata/statev2.sqlite");

    expect(cockpitById.orca.enabled).toBe(true);
    expect(cockpitById.orca.transcript_globs).toEqual([
      "~/Library/Application Support/orca/agy-sessions/*/brain/*/.system_generated/logs/transcript.jsonl",
    ]);
    expect(cockpitById.orca.worktree_roots).toEqual(["~/orca/workspaces"]);
    expect(cockpitById.orca.profiler.sqlite_db).toBe(
      "~/Library/Application Support/orca/profiles/local-default/profile-state.db",
    );
    expect(cockpitById.orca.profiler.extra_sqlite_dbs).toEqual([
      "~/Library/Application Support/orca/agent-session-domain.db",
      "~/Library/Application Support/orca/orchestration.db",
    ]);
    expect(cockpitById.orca.backup.sqlite_db).toBe(
      "~/Library/Application Support/orca/profiles/local-default/profile-state.db",
    );
    expect(cockpitById.orca.backup.extra_sqlite_dbs).toEqual([
      "~/Library/Application Support/orca/agent-session-domain.db",
    ]);
    expect(cockpitById.orca.backup.extra_sqlite_dbs).not.toContain(
      "~/Library/Application Support/orca/orchestration.db",
    );
    expect(cockpitById.orca.retention.lsof_guard).toBe(true);
    expect(cockpitById.orca.retention.roots).toEqual([
      { path: "~/orca/workspaces", kind: "worktrees", idle_hours: 48 },
      { path: "~/Library/Application Support/orca/agent-session-attachments", kind: "attachments", max_age_days: 30 },
      { path: "~/Library/Application Support/orca/chat-scratch", kind: "scratch", max_age_days: 14 },
    ]);
    expect(cockpitById.orca.retention.exclude).toContain("~/.local/state/agent-board/secrets");
    expect(cockpitById.orca.retention.exclude).toContain(
      "~/Library/Application Support/orca/antigravity-accounts/vault",
    );
    expect(cockpitById.orca.retention.exclude).toContain(
      "~/Library/Application Support/orca/orca-e2ee-keypair.json",
    );
    expect(cockpitById.orca.retention.exclude).toContain(
      "~/Library/Application Support/orca/agent-session-authority.key",
    );
    expect(cockpitById.orca.backup.exclude).toContain("~/.local/state/agent-board/secrets");
    expect(cockpitById.orca.backup.exclude).toContain(
      "~/Library/Application Support/orca/antigravity-accounts/vault",
    );
    expect(cockpitById.orca.backup.exclude).toContain(
      "~/Library/Application Support/orca/orca-e2ee-keypair.json",
    );
    expect(cockpitById.orca.backup.exclude).toContain(
      "~/Library/Application Support/orca/agent-session-authority.key",
    );
    expect(enabledCockpits(reg).map((c) => c.id)).toEqual(["orca"]);
  });

  test("falls back safely when default cockpit-paths.toml is absent", () => {
    const emptyHome = join(root, "home-empty");
    const reg = loadCockpitPaths({ home: emptyHome, env: { HOME: emptyHome } });
    expect(reg.source).toBe("fallback");
    expect(reg.schema_version).toBe(1);
    expect(reg.core.retention).toBeDefined();
    expect(reg.core.retention.lsof_guard).toBe(true);
    expect(reg.core.retention.roots).toEqual([
      { path: "~/.gemini/antigravity-cli/brain", kind: "brain", max_age_days: 30 },
    ]);
    expect(activeRetentionRoots(reg, { home: emptyHome, env: { HOME: emptyHome } })[0]).toMatchObject({
      cockpit_id: "core",
      path: join(emptyHome, ".gemini", "antigravity-cli", "brain"),
      raw_path: "~/.gemini/antigravity-cli/brain",
      kind: "brain",
      max_age_days: 30,
      idle_hours: null,
      lsof_guard: true,
    });
    expect(enabledCockpits(reg).map((c) => c.id)).toEqual(["orca"]);
    const fallbackOrca = reg.cockpits.find((c) => c.id === "orca");
    expect(fallbackOrca?.retention.lsof_guard).toBe(true);
    expect(fallbackOrca?.retention.roots).toEqual([
      { path: "~/orca/workspaces", kind: "worktrees", idle_hours: 48 },
      { path: "~/Library/Application Support/orca/agent-session-attachments", kind: "attachments", max_age_days: 30 },
      { path: "~/Library/Application Support/orca/chat-scratch", kind: "scratch", max_age_days: 14 },
    ]);
    expect(secretExcludePaths(reg, { home: emptyHome, env: { HOME: emptyHome } })).toContain(
      join(emptyHome, ".local", "state", "agent-board", "secrets"),
    );
    expect(secretExcludePaths(reg, { home: emptyHome, env: { HOME: emptyHome } })).toContain(
      join(emptyHome, ".local", "share", "agent-board", "token"),
    );
    expect(secretExcludePaths(reg, { home: emptyHome, env: { HOME: emptyHome } })).toContain(
      join(emptyHome, ".config", "gh", "hosts.yml"),
    );
    expect(secretExcludePaths(reg, { home: emptyHome, env: { HOME: emptyHome } })).toContain(
      join(emptyHome, "Library", "Application Support", "orca", "antigravity-accounts", "vault"),
    );
    expect(secretExcludePaths(reg, { home: emptyHome, env: { HOME: emptyHome } })).toContain(
      join(emptyHome, "Library", "Application Support", "orca", "orca-e2ee-keypair.json"),
    );
    expect(secretExcludePaths(reg, { home: emptyHome, env: { HOME: emptyHome } })).toContain(
      join(emptyHome, "Library", "Application Support", "orca", "agent-session-authority.key"),
    );
    const backupIds = reg.project_backups.map((b) => b.id);
    expect(backupIds).toEqual(["investment", "investment-state", "chess"]);
    expect(reg.project_backups.find((b) => b.id === "chess").root).toBe("~/Developer");
    const t3 = reg.cockpits.find((c) => c.id === "t3");
    expect(t3.backup.settings_allowlist).toHaveLength(7);
    expect(t3.backup.attachments_allowlist).toEqual(["~/.t3/userdata/attachments"]);
    expect(t3.backup.scrub_tables).toHaveLength(9);
    expect(t3.backup.scrub_columns).toContain("scheduled_tasks.webhook_token");
    expect(t3.backup.scrub_columns).toContain("scheduled_tasks.webhook_secret");
    const orca = reg.cockpits.find((c) => c.id === "orca");
    expect(orca.enabled).toBe(true);
    expect(orca.worktree_roots).toEqual(["~/orca/workspaces"]);
    expect(orca.transcript_globs).toEqual([
      "~/Library/Application Support/orca/agy-sessions/*/brain/*/.system_generated/logs/transcript.jsonl",
    ]);
    expect(orca.profiler.extra_sqlite_dbs).toEqual([
      "~/Library/Application Support/orca/agent-session-domain.db",
      "~/Library/Application Support/orca/orchestration.db",
    ]);
    expect(orca.backup.extra_sqlite_dbs).toEqual([
      "~/Library/Application Support/orca/agent-session-domain.db",
    ]);
    expect(orca.backup.extra_sqlite_dbs).not.toContain(
      "~/Library/Application Support/orca/orchestration.db",
    );
  });

  test("merges host overlay cockpit-paths.local.toml by id to toggle T3 off and Orca/Herdr on", () => {
    const fakeHome = join(root, "home-overlay");
    const overlay = join(root, "cockpit-paths.local.toml");
    writeFileSync(
      overlay,
      [
        "schema_version = 1",
        "[[cockpits]]",
        'id = "t3"',
        "enabled = false",
        "[[cockpits]]",
        'id = "orca"',
        "enabled = true",
        "[[cockpits]]",
        'id = "herdr"',
        "enabled = true",
        'entrypoint = "herdr"',
        'transcript_globs = ["~/.herdr/userdata/providers/antigravity/*/antigravity-acp/brain/*/.system_generated/logs/transcript.jsonl"]',
        'worktree_roots = ["~/.herdr/worktrees"]',
        'noise_path_fragments = [".herdr/userdata"]',
        "[cockpits.retention]",
        "lsof_guard = true",
        'roots = [{ path = "~/.herdr/worktrees", kind = "worktrees", idle_hours = 24 }]',
      ].join("\n"),
    );

    const reg = loadCockpitPaths({
      configPath: REPO_REGISTRY,
      localPath: overlay,
      home: fakeHome,
      env: { HOME: fakeHome },
    });
    expect(enabledCockpits(reg).map((c) => c.id)).toEqual(["orca", "herdr"]);
    expect(activeWorktreeRoots(reg, { home: fakeHome, env: { HOME: fakeHome } }).map((r) => r.path)).toEqual([
      join(fakeHome, ".local", "share", "agent-board", "worktrees"),
      join(fakeHome, "orca", "workspaces"),
      join(fakeHome, ".herdr", "worktrees"),
    ]);
    expect(activeNoiseFragments(reg)).toContain("Library/Application Support/orca");
    expect(activeNoiseFragments(reg)).toContain(".herdr/userdata");
    expect(activeNoiseFragments(reg)).not.toContain(".t3/userdata");

    // Flip existing cockpit enabled states in both directions (t3: false->true, orca: true->false)
    const flippedOverlay = join(root, "cockpit-paths.flipped.toml");
    writeFileSync(
      flippedOverlay,
      [
        "schema_version = 1",
        "[[cockpits]]",
        'id = "t3"',
        "enabled = true",
        "[[cockpits]]",
        'id = "orca"',
        "enabled = false",
      ].join("\n"),
    );
    const flippedReg = loadCockpitPaths({
      configPath: REPO_REGISTRY,
      localPath: flippedOverlay,
      home: fakeHome,
      env: { HOME: fakeHome },
    });
    expect(enabledCockpits(flippedReg).map((c) => c.id)).toEqual(["t3"]);
    expect(activeNoiseFragments(flippedReg)).toContain(".t3/userdata");
    expect(activeNoiseFragments(flippedReg)).not.toContain("Library/Application Support/orca");

    const orcaAgyBrain = join(fakeHome, "Library", "Application Support", "orca", "agy-sessions", "sess-1", "brain");
    mkdirSync(orcaAgyBrain, { recursive: true });
    expect(resolveBrainRootsFromRegistry(reg, { home: fakeHome, env: { HOME: fakeHome } })).toEqual([
      orcaAgyBrain,
    ]);

    expect(
      matchTranscriptEntrypoint(
        join(orcaAgyBrain, "conv-orca-agy", ".system_generated", "logs", "transcript.jsonl"),
        reg,
        { home: fakeHome, env: { HOME: fakeHome } },
      ),
    ).toBe("orca");
    expect(
      matchTranscriptEntrypoint(
        "/Users/other/Library/Application Support/orca/agy-sessions/sess-2/brain/conv-3/.system_generated/logs/transcript.jsonl",
        reg,
        { home: fakeHome, env: { HOME: fakeHome } },
      ),
    ).toBe("orca");
    expect(
      matchTranscriptEntrypoint(
        join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-2", ".system_generated", "logs", "transcript.jsonl"),
        reg,
        { home: fakeHome, env: { HOME: fakeHome } },
      ),
    ).toBe("antigravity-cli");
    expect(
      matchWorktreeRootFromRegistry(
        join(fakeHome, "orca", "workspaces", "dotfiles", "task-1", "agents", "x.js"),
        reg,
        { home: fakeHome, env: { HOME: fakeHome } },
      ),
    ).toBe(join(fakeHome, "orca", "workspaces", "dotfiles", "task-1"));
  });

  test("rejects unsupported schema_version, missing/false lsof_guard, and secret-path overlap", () => {
    const fakeHome = join(root, "home-bad");
    const badVersion = join(root, "bad-version.toml");
    writeFileSync(badVersion, "schema_version = 2\n[core]\ncockpits = []\n");
    expect(() => loadCockpitPaths({ configPath: badVersion, localPath: null, home: fakeHome })).toThrow(
      CockpitPathsError,
    );

    const noLsof = join(root, "no-lsof.toml");
    writeFileSync(
      noLsof,
      [
        "schema_version = 1",
        "[core]",
        "[[cockpits]]",
        'id = "orca"',
        "enabled = true",
        "[cockpits.retention]",
        "lsof_guard = false",
        'roots = [{ path = "~/.orca/worktrees", kind = "worktrees" }]',
      ].join("\n"),
    );
    expect(() => loadCockpitPaths({ configPath: noLsof, localPath: null, home: fakeHome })).toThrow(
      /lsof_guard must be explicitly true/,
    );

    const secretRetention = join(root, "secret-retention.toml");
    writeFileSync(
      secretRetention,
      [
        "schema_version = 1",
        "[core]",
        "[[cockpits]]",
        'id = "orca"',
        "enabled = true",
        "[cockpits.retention]",
        "lsof_guard = true",
        `roots = [{ path = "${MANDATORY_SECRET_EXCLUDES[0]}", kind = "dir" }]`,
      ].join("\n"),
    );
    expect(() => loadCockpitPaths({ configPath: secretRetention, localPath: null, home: fakeHome })).toThrow(
      /agent-board secrets/,
    );

    const secretBackup = join(root, "secret-backup.toml");
    writeFileSync(
      secretBackup,
      [
        "schema_version = 1",
        "[core]",
        "[[project_backups]]",
        'id = "oops"',
        'root = "~/.local/state/agent-board"',
        'allowlist = ["secrets"]',
        "cockpits = []",
      ].join("\n"),
    );
    expect(() => loadCockpitPaths({ configPath: secretBackup, localPath: null, home: fakeHome })).toThrow(
      /agent-board secrets/,
    );

    const secretTraversalTilde = join(root, "secret-traversal-tilde.toml");
    writeFileSync(
      secretTraversalTilde,
      [
        "schema_version = 1",
        "[core]",
        "[[cockpits]]",
        'id = "orca"',
        "enabled = true",
        "[cockpits.retention]",
        "lsof_guard = true",
        'roots = [{ path = "~/.local/state/agent-board/foo/../secrets", kind = "dir" }]',
      ].join("\n"),
    );
    expect(() => loadCockpitPaths({ configPath: secretTraversalTilde, localPath: null, home: fakeHome })).toThrow(
      /agent-board secrets/,
    );

    const secretTraversalAbs = join(root, "secret-traversal-abs.toml");
    writeFileSync(
      secretTraversalAbs,
      [
        "schema_version = 1",
        "[core]",
        "[[cockpits]]",
        'id = "orca"',
        "enabled = true",
        "[cockpits.retention]",
        "lsof_guard = true",
        `roots = [{ path = "${fakeHome}/.local/state/agent-board/foo/../secrets", kind = "dir" }]`,
      ].join("\n"),
    );
    expect(() => loadCockpitPaths({ configPath: secretTraversalAbs, localPath: null, home: fakeHome })).toThrow(
      /agent-board secrets/,
    );

    const secretAttachments = join(root, "secret-attachments.toml");
    writeFileSync(
      secretAttachments,
      [
        "schema_version = 1",
        "[core]",
        "[[cockpits]]",
        'id = "t3"',
        "enabled = true",
        "[cockpits.backup]",
        'attachments_allowlist = ["~/.local/state/agent-board/foo/../secrets"]',
      ].join("\n"),
    );
    expect(() => loadCockpitPaths({ configPath: secretAttachments, localPath: null, home: fakeHome })).toThrow(
      /agent-board secrets/,
    );

    const badScrubTable = join(root, "bad-scrub-table.toml");
    writeFileSync(
      badScrubTable,
      [
        "schema_version = 1",
        "[core]",
        "[[cockpits]]",
        'id = "t3"',
        "enabled = true",
        "[cockpits.backup]",
        'scrub_tables = ["auth_sessions; DROP TABLE x"]',
      ].join("\n"),
    );
    expect(() => loadCockpitPaths({ configPath: badScrubTable, localPath: null, home: fakeHome })).toThrow(
      /invalid SQL identifier/,
    );

    const badScrubColumn = join(root, "bad-scrub-column.toml");
    writeFileSync(
      badScrubColumn,
      [
        "schema_version = 1",
        "[core]",
        "[[cockpits]]",
        'id = "t3"',
        "enabled = true",
        "[cockpits.backup]",
        'scrub_columns = ["webhook_token"]',
      ].join("\n"),
    );
    expect(() => loadCockpitPaths({ configPath: badScrubColumn, localPath: null, home: fakeHome })).toThrow(
      /must be valid table\.column/,
    );

    const orcaRawBackup = join(root, "orca-raw-backup.toml");
    writeFileSync(
      orcaRawBackup,
      [
        "schema_version = 1",
        "[core]",
        "[[cockpits]]",
        'id = "orca"',
        "enabled = true",
        "[cockpits.backup]",
        'settings_allowlist = ["~/Library/Application Support/orca"]',
      ].join("\n"),
    );
    expect(() => loadCockpitPaths({ configPath: orcaRawBackup, localPath: null, home: fakeHome })).toThrow(
      /Orca vault/,
    );

    const orcaWildcardBackup = join(root, "orca-wildcard-backup.toml");
    writeFileSync(
      orcaWildcardBackup,
      [
        "schema_version = 1",
        "[core]",
        "[[cockpits]]",
        'id = "orca"',
        "enabled = true",
        "[cockpits.backup]",
        'settings_allowlist = ["~/Library/Application Support/orca/*.json"]',
      ].join("\n"),
    );
    expect(() => loadCockpitPaths({ configPath: orcaWildcardBackup, localPath: null, home: fakeHome })).toThrow(
      /wildcard/,
    );

    // Reject targeting or enclosing Orca private key files via backup.settings_allowlist,
    // retention.roots, and local overlay (including .. traversal)
    for (const [slug, keyPath] of [
      ["e2ee", "~/Library/Application Support/orca/orca-e2ee-keypair.json"],
      ["e2ee-dotdot", "~/Library/Application Support/orca/sub/../orca-e2ee-keypair.json"],
      ["authority", "~/Library/Application Support/orca/agent-session-authority.key"],
      ["authority-dotdot", "~/Library/Application Support/orca/sub/../agent-session-authority.key"],
    ]) {
      const badBackupOverlay = join(root, `orca-key-backup-${slug}.toml`);
      writeFileSync(
        badBackupOverlay,
        [
          "schema_version = 1",
          "[[cockpits]]",
          'id = "orca"',
          "[cockpits.backup]",
          `settings_allowlist = ["${keyPath}"]`,
        ].join("\n"),
      );
      expect(() =>
        loadCockpitPaths({ configPath: REPO_REGISTRY, localPath: badBackupOverlay, home: fakeHome, env: { HOME: fakeHome } }),
      ).toThrow(/Orca vault\/keys/);

      const badRetentionOverlay = join(root, `orca-key-retention-${slug}.toml`);
      writeFileSync(
        badRetentionOverlay,
        [
          "schema_version = 1",
          "[[cockpits]]",
          'id = "orca"',
          "[cockpits.retention]",
          "lsof_guard = true",
          `roots = [{ path = "${keyPath}", kind = "dir" }]`,
        ].join("\n"),
      );
      expect(() =>
        loadCockpitPaths({ configPath: REPO_REGISTRY, localPath: badRetentionOverlay, home: fakeHome, env: { HOME: fakeHome } }),
      ).toThrow(/Orca vault\/keys/);
    }

    const enclosingRetentionOverlay = join(root, "orca-enclosing-retention.toml");
    writeFileSync(
      enclosingRetentionOverlay,
      [
        "schema_version = 1",
        "[[cockpits]]",
        'id = "orca"',
        "[cockpits.retention]",
        "lsof_guard = true",
        'roots = [{ path = "~/Library/Application Support/orca", kind = "dir" }]',
      ].join("\n"),
    );
    expect(() =>
      loadCockpitPaths({ configPath: REPO_REGISTRY, localPath: enclosingRetentionOverlay, home: fakeHome, env: { HOME: fakeHome } }),
    ).toThrow(/Orca vault\/keys/);
  });

  test("cockpitReadDenyPaths collects enabled and disabled cockpit transcript roots, sqlite_db (+ -wal/-shm), Orca macOS/XDG dirs, and T3CODE_HOME", () => {
    const fakeHome = join(root, "home-deny");
    const customT3 = join(root, "custom-t3-home");
    const overlay = join(root, "deny-overlay.toml");
    writeFileSync(
      overlay,
      [
        "schema_version = 1",
        "[[cockpits]]",
        'id = "herdr"',
        "enabled = false",
        'transcript_globs = ["~/.herdr/sessions/*/transcript.jsonl", "~/*.jsonl", "/*.jsonl"]',
        "[cockpits.profiler]",
        'sqlite_db = "~/.herdr/userdata/herdr.sqlite"',
        'sqlite_wal = "~/.herdr/userdata/custom.wal"',
      ].join("\n"),
    );

    const reg = loadCockpitPaths({
      configPath: REPO_REGISTRY,
      localPath: overlay,
      home: fakeHome,
      env: { HOME: fakeHome, T3CODE_HOME: customT3 },
    });
    const denies = cockpitReadDenyPaths(reg, {
      home: fakeHome,
      env: { HOME: fakeHome, T3CODE_HOME: customT3 },
    });

    expect(denies.dirs).toEqual(
      expect.arrayContaining([
        join(fakeHome, "Library", "Application Support", "orca"),
        join(fakeHome, ".orca"),
        join(fakeHome, ".t3", "userdata", "providers", "antigravity"),
        join(customT3, "userdata", "providers", "antigravity"),
        join(fakeHome, "Library", "Application Support", "orca", "agy-sessions"),
        join(fakeHome, ".herdr", "sessions"),
      ]),
    );
    expect(denies.dirs).not.toContain(fakeHome);
    expect(denies.dirs).not.toContain("/");

    expect(denies.files).toEqual(
      expect.arrayContaining([
        join(fakeHome, ".t3", "userdata", "statev2.sqlite"),
        join(fakeHome, ".t3", "userdata", "statev2.sqlite-wal"),
        join(fakeHome, ".t3", "userdata", "statev2.sqlite-shm"),
        join(customT3, "userdata", "statev2.sqlite"),
        join(customT3, "userdata", "statev2.sqlite-wal"),
        join(customT3, "userdata", "statev2.sqlite-shm"),
        join(fakeHome, "Library", "Application Support", "orca", "profiles", "local-default", "profile-state.db"),
        join(fakeHome, "Library", "Application Support", "orca", "profiles", "local-default", "profile-state.db-wal"),
        join(fakeHome, "Library", "Application Support", "orca", "profiles", "local-default", "profile-state.db-shm"),
        join(fakeHome, "Library", "Application Support", "orca", "agent-session-domain.db"),
        join(fakeHome, "Library", "Application Support", "orca", "agent-session-domain.db-wal"),
        join(fakeHome, "Library", "Application Support", "orca", "agent-session-domain.db-shm"),
        join(fakeHome, "Library", "Application Support", "orca", "orchestration.db"),
        join(fakeHome, "Library", "Application Support", "orca", "orchestration.db-wal"),
        join(fakeHome, "Library", "Application Support", "orca", "orchestration.db-shm"),
        join(fakeHome, ".herdr", "userdata", "herdr.sqlite"),
        join(fakeHome, ".herdr", "userdata", "herdr.sqlite-wal"),
        join(fakeHome, ".herdr", "userdata", "herdr.sqlite-shm"),
        join(fakeHome, ".herdr", "userdata", "custom.wal"),
      ]),
    );

    // Also loads directly from env (honoring tilde-prefixed T3CODE_HOME and local overlay) and falls back safely on bad overlay
    const tildeHome = join(root, "home-deny-tilde");
    mkdirSync(join(tildeHome, ".local", "state", "agents"), { recursive: true });
    writeFileSync(join(tildeHome, ".local", "state", "agents", "cockpit-paths.local.toml"), "not valid = [toml");
    const fallbackDenies = cockpitReadDenyPaths(null, {
      home: tildeHome,
      env: { HOME: tildeHome, T3CODE_HOME: "~/alt-t3" },
    });
    expect(fallbackDenies.dirs).toEqual(
      expect.arrayContaining([
        join(tildeHome, "Library", "Application Support", "orca"),
        join(tildeHome, ".orca"),
        join(tildeHome, "alt-t3", "userdata", "providers", "antigravity"),
        join(tildeHome, ".t3", "userdata", "providers", "antigravity"),
      ]),
    );
    expect(fallbackDenies.files).toEqual(
      expect.arrayContaining([
        join(tildeHome, "alt-t3", "userdata", "statev2.sqlite"),
        join(tildeHome, "alt-t3", "userdata", "statev2.sqlite-wal"),
        join(tildeHome, "alt-t3", "userdata", "statev2.sqlite-shm"),
        join(tildeHome, ".t3", "userdata", "statev2.sqlite"),
      ]),
    );
  });

  test("cockpitReadDenyPaths includes [core].exclude_paths file, directory, and missing entries (including via cockpit-paths.local.toml overlay)", () => {
    const fakeHome = join(root, "home-secret-deny");
    const customVaultDir = join(fakeHome, ".config", "custom-vault");
    const customSecretFile = join(fakeHome, ".config", "custom-api.key");
    const customMissingPath = join(fakeHome, ".config", "future-secret");
    const xdgState = join(root, "xdg-state-secret-deny");
    const xdgBoardSecrets = join(xdgState, "agent-board", "secrets");
    const localStateAgents = join(fakeHome, ".local", "state", "agents");

    mkdirSync(customVaultDir, { recursive: true });
    mkdirSync(xdgBoardSecrets, { recursive: true });
    mkdirSync(localStateAgents, { recursive: true });
    writeFileSync(customSecretFile, "secret-token\n");
    writeFileSync(
      join(localStateAgents, "cockpit-paths.local.toml"),
      [
        "schema_version = 1",
        "[core]",
        "exclude_paths = [",
        '  "~/.config/custom-vault",',
        '  "~/.config/custom-api.key",',
        '  "~/.config/future-secret",',
        '  "/",',
        '  "~",',
        "]",
      ].join("\n"),
    );

    const denies = cockpitReadDenyPaths(null, {
      home: fakeHome,
      env: {
        HOME: fakeHome,
        COCKPIT_PATHS_CONFIG: REPO_REGISTRY,
        XDG_STATE_HOME: xdgState,
      },
    });

    expect(denies.dirs).toEqual(
      expect.arrayContaining([
        customVaultDir,
        customMissingPath,
        xdgBoardSecrets,
        join(fakeHome, ".local", "state", "agent-board", "secrets"),
        join(fakeHome, "Library", "Application Support", "orca", "antigravity-accounts", "vault"),
      ]),
    );
    expect(denies.dirs).not.toContain(customSecretFile);
    expect(denies.dirs).not.toContain(fakeHome);
    expect(denies.dirs).not.toContain("/");

    expect(denies.files).toEqual(
      expect.arrayContaining([
        customSecretFile,
        customMissingPath,
        join(fakeHome, "Library", "Application Support", "orca", "orca-e2ee-keypair.json"),
        join(fakeHome, "Library", "Application Support", "orca", "agent-session-authority.key"),
      ]),
    );
    expect(denies.files).not.toContain(customVaultDir);
    expect(denies.files).not.toContain(xdgBoardSecrets);
    expect(denies.files).not.toContain(fakeHome);
    expect(denies.files).not.toContain("/");
  });

  test("protects default ~/.local/share/agent-board/token and custom BOARD_HOME/token without blocking worktrees or transcripts", () => {
    const fakeHome = join(root, "home-board-token");
    const defaultBoardDir = join(fakeHome, ".local", "share", "agent-board");
    const defaultToken = join(defaultBoardDir, "token");
    const customBoardAbs = join(root, "custom-board-abs");
    const customTokenAbs = join(customBoardAbs, "token");
    const customBoardTildeDir = join(fakeHome, "alt-board");
    const customTokenTilde = join(customBoardTildeDir, "token");

    mkdirSync(join(defaultBoardDir, "worktrees"), { recursive: true });
    mkdirSync(join(customBoardAbs, "worktrees"), { recursive: true });
    mkdirSync(join(customBoardTildeDir, "worktrees"), { recursive: true });
    writeFileSync(defaultToken, "default-device-token\n", { mode: 0o600 });
    writeFileSync(customTokenAbs, "custom-abs-token\n", { mode: 0o600 });
    writeFileSync(customTokenTilde, "custom-tilde-token\n", { mode: 0o600 });

    // secretExcludePaths includes both default token and custom BOARD_HOME/token (absolute and tilde)
    const absEnv = { HOME: fakeHome, BOARD_HOME: customBoardAbs };
    const absSecrets = secretExcludePaths(null, { home: fakeHome, env: absEnv });
    expect(absSecrets).toContain(defaultToken);
    expect(absSecrets).toContain(customTokenAbs);
    expect(absSecrets).not.toContain(customBoardAbs);
    expect(absSecrets).not.toContain(join(customBoardAbs, "worktrees"));

    const tildeEnv = { HOME: fakeHome, BOARD_HOME: "~/alt-board" };
    const tildeSecrets = secretExcludePaths(null, { home: fakeHome, env: tildeEnv });
    expect(tildeSecrets).toContain(defaultToken);
    expect(tildeSecrets).toContain(customTokenTilde);
    expect(tildeSecrets).not.toContain(customBoardTildeDir);

    // cockpitReadDenyPaths denies both default and custom BOARD_HOME/token as files, not their parent/worktrees
    const denies = cockpitReadDenyPaths(null, {
      home: fakeHome,
      env: { ...absEnv, COCKPIT_PATHS_CONFIG: REPO_REGISTRY },
    });
    expect(denies.files).toEqual(expect.arrayContaining([defaultToken, customTokenAbs]));
    expect(denies.dirs).not.toContain(defaultBoardDir);
    expect(denies.dirs).not.toContain(customBoardAbs);
    expect(denies.dirs).not.toContain(join(customBoardAbs, "worktrees"));
    expect(denies.dirs).not.toContain(join(customBoardAbs, "state", "transcripts"));

    // Validation fails closed when retention or backup targets/encloses default or custom BOARD_HOME/token
    for (const [slug, badPath, env] of [
      ["default-token", "~/.local/share/agent-board/token", { HOME: fakeHome }],
      ["default-token-dotdot", "~/.local/share/agent-board/sub/../token", { HOME: fakeHome }],
      ["default-board-dir", "~/.local/share/agent-board", { HOME: fakeHome }],
      ["custom-board-token", `${customBoardAbs}/token`, absEnv],
      ["custom-board-dir", customBoardAbs, absEnv],
      ["tilde-board-token", "~/alt-board/token", tildeEnv],
      ["tilde-board-dir", "~/alt-board", tildeEnv],
    ]) {
      const badRetention = join(root, `board-token-ret-${slug}.toml`);
      writeFileSync(
        badRetention,
        [
          "schema_version = 1",
          "[[cockpits]]",
          'id = "orca"',
          "[cockpits.retention]",
          "lsof_guard = true",
          `roots = [{ path = "${badPath}", kind = "dir" }]`,
        ].join("\n"),
      );
      expect(
        () => loadCockpitPaths({ configPath: REPO_REGISTRY, localPath: badRetention, home: fakeHome, env }),
        `retention ${slug}`,
      ).toThrow(/agent-board secrets/);
    }

    // Sibling worktrees, transcripts, and token.bak remain allowed in project_backups / retention
    const safeBoardOverlay = join(root, "board-safe-siblings.toml");
    writeFileSync(
      safeBoardOverlay,
      [
        "schema_version = 1",
        "[[project_backups]]",
        'id = "board-siblings"',
        `root = "${customBoardAbs}"`,
        'allowlist = ["worktrees", "state/transcripts", "token.bak"]',
      ].join("\n"),
    );
    const loadedSafe = loadCockpitPaths({
      configPath: REPO_REGISTRY,
      localPath: safeBoardOverlay,
      home: fakeHome,
      env: absEnv,
    });
    expect(loadedSafe.project_backups.find((b) => b.id === "board-siblings")?.exclude).toContain(
      "~/.local/share/agent-board/token",
    );
  });

  test("protects default ~/.config/gh/hosts.yml, $GH_CONFIG_DIR/hosts.yml, and $XDG_CONFIG_HOME/gh/hosts.yml without blocking sibling ~/.config files", () => {
    const fakeHome = join(root, "home-gh-hosts");
    const defaultConfigDir = join(fakeHome, ".config");
    const defaultGhDir = join(defaultConfigDir, "gh");
    const defaultHosts = join(defaultGhDir, "hosts.yml");
    const customGhAbs = join(root, "custom-gh-abs");
    const customGhAbsHosts = join(customGhAbs, "hosts.yml");
    const customGhTildeDir = join(fakeHome, "alt-gh");
    const customGhTildeHosts = join(customGhTildeDir, "hosts.yml");
    const customXdgAbs = join(root, "custom-xdg-abs");
    const customXdgAbsHosts = join(customXdgAbs, "gh", "hosts.yml");
    const customXdgTildeDir = join(fakeHome, "alt-xdg");
    const customXdgTildeHosts = join(customXdgTildeDir, "gh", "hosts.yml");

    mkdirSync(defaultGhDir, { recursive: true });
    mkdirSync(join(defaultConfigDir, "nvim"), { recursive: true });
    mkdirSync(customGhAbs, { recursive: true });
    mkdirSync(customGhTildeDir, { recursive: true });
    mkdirSync(join(customXdgAbs, "gh"), { recursive: true });
    mkdirSync(join(customXdgTildeDir, "gh"), { recursive: true });
    writeFileSync(defaultHosts, "github.com:\n  oauth_token: gho_default\n", { mode: 0o600 });
    writeFileSync(customGhAbsHosts, "github.com:\n  oauth_token: gho_abs\n", { mode: 0o600 });
    writeFileSync(customGhTildeHosts, "github.com:\n  oauth_token: gho_tilde\n", { mode: 0o600 });
    writeFileSync(customXdgAbsHosts, "github.com:\n  oauth_token: gho_xdg_abs\n", { mode: 0o600 });
    writeFileSync(customXdgTildeHosts, "github.com:\n  oauth_token: gho_xdg_tilde\n", { mode: 0o600 });

    const absEnv = { HOME: fakeHome, GH_CONFIG_DIR: customGhAbs, XDG_CONFIG_HOME: customXdgAbs };
    const absSecrets = secretExcludePaths(null, { home: fakeHome, env: absEnv });
    expect(absSecrets).toContain(defaultHosts);
    expect(absSecrets).toContain(customGhAbsHosts);
    expect(absSecrets).toContain(customXdgAbsHosts);
    expect(absSecrets).not.toContain(defaultConfigDir);
    expect(absSecrets).not.toContain(defaultGhDir);
    expect(absSecrets).not.toContain(customGhAbs);
    expect(absSecrets).not.toContain(customXdgAbs);
    expect(absSecrets).not.toContain(join(customXdgAbs, "gh"));

    const tildeEnv = { HOME: fakeHome, GH_CONFIG_DIR: "~/alt-gh", XDG_CONFIG_HOME: "~/alt-xdg" };
    const tildeSecrets = secretExcludePaths(null, { home: fakeHome, env: tildeEnv });
    expect(tildeSecrets).toContain(defaultHosts);
    expect(tildeSecrets).toContain(customGhTildeHosts);
    expect(tildeSecrets).toContain(customXdgTildeHosts);
    expect(tildeSecrets).not.toContain(customGhTildeDir);
    expect(tildeSecrets).not.toContain(customXdgTildeDir);

    const denies = cockpitReadDenyPaths(null, {
      home: fakeHome,
      env: { ...absEnv, COCKPIT_PATHS_CONFIG: REPO_REGISTRY },
    });
    expect(denies.files).toEqual(expect.arrayContaining([defaultHosts, customGhAbsHosts, customXdgAbsHosts]));
    expect(denies.dirs).not.toContain(defaultConfigDir);
    expect(denies.dirs).not.toContain(defaultGhDir);
    expect(denies.dirs).not.toContain(customGhAbs);
    expect(denies.dirs).not.toContain(customXdgAbs);
    expect(denies.dirs).not.toContain(join(customXdgAbs, "gh"));

    // Validation fails closed when retention targets/encloses default or custom gh hosts.yml
    for (const [slug, badPath, env] of [
      ["default-hosts", "~/.config/gh/hosts.yml", { HOME: fakeHome }],
      ["default-hosts-dotdot", "~/.config/gh/sub/../hosts.yml", { HOME: fakeHome }],
      ["default-gh-dir", "~/.config/gh", { HOME: fakeHome }],
      ["default-config-dir", "~/.config", { HOME: fakeHome }],
      ["custom-gh-hosts", `${customGhAbs}/hosts.yml`, absEnv],
      ["custom-gh-dir", customGhAbs, absEnv],
      ["custom-xdg-hosts", `${customXdgAbs}/gh/hosts.yml`, absEnv],
      ["custom-xdg-gh-dir", `${customXdgAbs}/gh`, absEnv],
      ["custom-xdg-dir", customXdgAbs, absEnv],
      ["tilde-gh-hosts", "~/alt-gh/hosts.yml", tildeEnv],
      ["tilde-xdg-hosts", "~/alt-xdg/gh/hosts.yml", tildeEnv],
    ]) {
      const badRetention = join(root, `gh-hosts-ret-${slug}.toml`);
      writeFileSync(
        badRetention,
        [
          "schema_version = 1",
          "[[cockpits]]",
          'id = "orca"',
          "[cockpits.retention]",
          "lsof_guard = true",
          `roots = [{ path = "${badPath}", kind = "dir" }]`,
        ].join("\n"),
      );
      expect(
        () => loadCockpitPaths({ configPath: REPO_REGISTRY, localPath: badRetention, home: fakeHome, env }),
        `retention ${slug}`,
      ).toThrow(/agent-board secrets/);
    }

    // Sibling ~/.config entries and non-secret gh config remain allowed in project_backups
    const safeGhOverlay = join(root, "gh-safe-siblings.toml");
    writeFileSync(
      safeGhOverlay,
      [
        "schema_version = 1",
        "[[project_backups]]",
        'id = "config-siblings"',
        `root = "${defaultConfigDir}"`,
        'allowlist = ["nvim", "gh/config.yml", "gh/hosts.yml.bak"]',
        "[[project_backups]]",
        'id = "custom-gh-siblings"',
        `root = "${customGhAbs}"`,
        'allowlist = ["config.yml", "hosts.yml.bak"]',
        "[[project_backups]]",
        'id = "custom-xdg-siblings"',
        `root = "${customXdgAbs}"`,
        'allowlist = ["nvim", "gh/config.yml"]',
      ].join("\n"),
    );
    const loadedSafe = loadCockpitPaths({
      configPath: REPO_REGISTRY,
      localPath: safeGhOverlay,
      home: fakeHome,
      env: absEnv,
    });
    expect(loadedSafe.project_backups.find((b) => b.id === "config-siblings")?.exclude).toContain(
      "~/.config/gh/hosts.yml",
    );
  });

  test("protects default ~/.local/share/shell/secrets.zsh and $XDG_DATA_HOME/shell/secrets.zsh without blocking sibling ~/.local/share files", () => {
    const fakeHome = join(root, "home-shell-secrets");
    const defaultDataDir = join(fakeHome, ".local", "share");
    const defaultShellDir = join(defaultDataDir, "shell");
    const defaultSecrets = join(defaultShellDir, "secrets.zsh");
    const customXdgAbs = join(root, "custom-xdg-data-abs");
    const customXdgAbsSecrets = join(customXdgAbs, "shell", "secrets.zsh");
    const customXdgTildeDir = join(fakeHome, "alt-xdg-data");
    const customXdgTildeSecrets = join(customXdgTildeDir, "shell", "secrets.zsh");

    mkdirSync(defaultShellDir, { recursive: true });
    mkdirSync(join(defaultDataDir, "other"), { recursive: true });
    mkdirSync(join(customXdgAbs, "shell"), { recursive: true });
    mkdirSync(join(customXdgTildeDir, "shell"), { recursive: true });
    writeFileSync(defaultSecrets, "export RIOT_KEY='default-secret'\n", { mode: 0o600 });
    writeFileSync(customXdgAbsSecrets, "export RIOT_KEY='abs-secret'\n", { mode: 0o600 });
    writeFileSync(customXdgTildeSecrets, "export RIOT_KEY='tilde-secret'\n", { mode: 0o600 });

    expect(MANDATORY_SECRET_EXCLUDES).toContain("~/.local/share/shell/secrets.zsh");

    const absEnv = { HOME: fakeHome, XDG_DATA_HOME: customXdgAbs };
    const absSecrets = secretExcludePaths(null, { home: fakeHome, env: absEnv });
    expect(absSecrets).toContain(defaultSecrets);
    expect(absSecrets).toContain(customXdgAbsSecrets);
    expect(absSecrets).not.toContain(defaultDataDir);
    expect(absSecrets).not.toContain(defaultShellDir);
    expect(absSecrets).not.toContain(customXdgAbs);
    expect(absSecrets).not.toContain(join(customXdgAbs, "shell"));

    const tildeEnv = { HOME: fakeHome, XDG_DATA_HOME: "~/alt-xdg-data" };
    const tildeSecrets = secretExcludePaths(null, { home: fakeHome, env: tildeEnv });
    expect(tildeSecrets).toContain(defaultSecrets);
    expect(tildeSecrets).toContain(customXdgTildeSecrets);
    expect(tildeSecrets).not.toContain(customXdgTildeDir);
    expect(tildeSecrets).not.toContain(join(customXdgTildeDir, "shell"));

    const denies = cockpitReadDenyPaths(null, {
      home: fakeHome,
      env: { ...absEnv, COCKPIT_PATHS_CONFIG: REPO_REGISTRY },
    });
    expect(denies.files).toEqual(expect.arrayContaining([defaultSecrets, customXdgAbsSecrets]));
    expect(denies.dirs).not.toContain(defaultDataDir);
    expect(denies.dirs).not.toContain(defaultShellDir);
    expect(denies.dirs).not.toContain(customXdgAbs);
    expect(denies.dirs).not.toContain(join(customXdgAbs, "shell"));

    // Validation fails closed when retention targets/encloses default or custom shell/secrets.zsh
    for (const [slug, badPath, env] of [
      ["default-secrets", "~/.local/share/shell/secrets.zsh", { HOME: fakeHome }],
      ["default-secrets-dotdot", "~/.local/share/shell/sub/../secrets.zsh", { HOME: fakeHome }],
      ["default-shell-dir", "~/.local/share/shell", { HOME: fakeHome }],
      ["default-share-dir", "~/.local/share", { HOME: fakeHome }],
      ["custom-xdg-secrets", `${customXdgAbs}/shell/secrets.zsh`, absEnv],
      ["custom-xdg-shell-dir", `${customXdgAbs}/shell`, absEnv],
      ["custom-xdg-dir", customXdgAbs, absEnv],
      ["tilde-xdg-secrets", "~/alt-xdg-data/shell/secrets.zsh", tildeEnv],
    ]) {
      const badRetention = join(root, `shell-secrets-ret-${slug}.toml`);
      writeFileSync(
        badRetention,
        [
          "schema_version = 1",
          "[[cockpits]]",
          'id = "orca"',
          "[cockpits.retention]",
          "lsof_guard = true",
          `roots = [{ path = "${badPath}", kind = "dir" }]`,
        ].join("\n"),
      );
      expect(
        () => loadCockpitPaths({ configPath: REPO_REGISTRY, localPath: badRetention, home: fakeHome, env }),
        `retention ${slug}`,
      ).toThrow(/agent-board secrets/);
    }

    // Sibling ~/.local/share entries and non-secret shell files remain allowed in project_backups
    const safeShellOverlay = join(root, "shell-safe-siblings.toml");
    writeFileSync(
      safeShellOverlay,
      [
        "schema_version = 1",
        "[[project_backups]]",
        'id = "share-siblings"',
        `root = "${defaultDataDir}"`,
        'allowlist = ["other", "shell/profile.zsh", "shell/secrets.zsh.bak"]',
        "[[project_backups]]",
        'id = "custom-xdg-data-siblings"',
        `root = "${customXdgAbs}"`,
        'allowlist = ["other", "shell/profile.zsh", "shell/secrets.zsh.bak"]',
      ].join("\n"),
    );
    const loadedSafe = loadCockpitPaths({
      configPath: REPO_REGISTRY,
      localPath: safeShellOverlay,
      home: fakeHome,
      env: absEnv,
    });
    expect(loadedSafe.project_backups.find((b) => b.id === "share-siblings")?.exclude).toContain(
      "~/.local/share/shell/secrets.zsh",
    );
  });

  test("validates [core.retention] fail-closed, merges local overlays, and matches Python loader parity", () => {
    const fakeHome = join(root, "home-core-retention");
    const env = { HOME: fakeHome };

    // 1. Fail closed when [core.retention] sets lsof_guard = false, omits it, is non-table, or overlaps secrets
    const badCases = [
      [
        "false-lsof",
        [
          "schema_version = 1",
          "[core]",
          "[core.retention]",
          "lsof_guard = false",
          'roots = [{ path = "~/.gemini/antigravity-cli/brain", kind = "brain", max_age_days = 30 }]',
          "cockpits = []",
        ].join("\n"),
        /core\.retention\.lsof_guard must be explicitly true/,
      ],
      [
        "missing-lsof",
        [
          "schema_version = 1",
          "[core]",
          "[core.retention]",
          'roots = [{ path = "~/.gemini/antigravity-cli/brain", kind = "brain", max_age_days = 30 }]',
          "cockpits = []",
        ].join("\n"),
        /core\.retention\.lsof_guard must be explicitly true/,
      ],
      [
        "non-table",
        [
          "schema_version = 1",
          "[core]",
          'retention = "invalid"',
          "cockpits = []",
        ].join("\n"),
        /core\.retention must be a table/,
      ],
      [
        "secret-overlap",
        [
          "schema_version = 1",
          "[core]",
          "[core.retention]",
          "lsof_guard = true",
          'roots = [{ path = "~/.local/state/agent-board/foo/../secrets", kind = "brain", max_age_days = 30 }]',
          "cockpits = []",
        ].join("\n"),
        /core\.retention\.roots\[0\].*agent-board secrets/,
      ],
      [
        "orca-vault-overlap",
        [
          "schema_version = 1",
          "[core]",
          "[core.retention]",
          "lsof_guard = true",
          'roots = [{ path = "~/Library/Application Support/orca/antigravity-accounts/vault", kind = "brain", max_age_days = 30 }]',
          "cockpits = []",
        ].join("\n"),
        /core\.retention\.roots\[0\].*Orca vault\/keys/,
      ],
    ];

    const badFiles = [];
    for (const [slug, content, pattern] of badCases) {
      const file = join(root, `core-ret-bad-${slug}.toml`);
      writeFileSync(file, `${content}\n`);
      badFiles.push({ slug, file });
      expect(() => loadCockpitPaths({ configPath: file, localPath: null, home: fakeHome, env }), slug).toThrow(
        pattern,
      );
    }

    // Overlay flipping [core.retention].lsof_guard = false fails closed
    const badOverlayLsof = join(root, "core-ret-overlay-false.toml");
    writeFileSync(
      badOverlayLsof,
      ["schema_version = 1", "[core.retention]", "lsof_guard = false"].join("\n") + "\n",
    );
    expect(() =>
      loadCockpitPaths({ configPath: REPO_REGISTRY, localPath: badOverlayLsof, home: fakeHome, env }),
    ).toThrow(/core\.retention\.lsof_guard must be explicitly true/);

    // Direct activeRetentionRoots call on unvalidated core.retention without lsof_guard = true fails closed
    expect(() =>
      activeRetentionRoots(
        {
          core: {
            retention: {
              lsof_guard: false,
              roots: [{ path: "~/.gemini/antigravity-cli/brain", kind: "brain", max_age_days: 30 }],
            },
          },
          cockpits: [],
        },
        { home: fakeHome, env },
      ),
    ).toThrow(/core retention missing mandatory lsof_guard = true/);

    // 2. Host overlay overriding [core.retention].roots preserves lsof_guard = true and inherits core excludes
    const goodOverlay = join(root, "core-ret-overlay-good.toml");
    writeFileSync(
      goodOverlay,
      [
        "schema_version = 1",
        "[core]",
        'exclude_paths = ["~/.config/custom-core-secret"]',
        "[core.retention]",
        'roots = [{ path = "~/.gemini/antigravity-cli/brain", kind = "brain", max_age_days = 14 }]',
      ].join("\n") + "\n",
    );
    const mergedReg = loadCockpitPaths({ configPath: REPO_REGISTRY, localPath: goodOverlay, home: fakeHome, env });
    expect(mergedReg.core.retention.lsof_guard).toBe(true);
    expect(mergedReg.core.retention.roots).toEqual([
      { path: "~/.gemini/antigravity-cli/brain", kind: "brain", max_age_days: 14 },
    ]);
    expect(mergedReg.core.retention.exclude).toContain("~/.config/custom-core-secret");
    for (const secretPath of MANDATORY_SECRET_EXCLUDES) {
      expect(mergedReg.core.retention.exclude).toContain(secretPath);
    }

    // 3. JS / Python loader parity on tracked config, fallback, overlay, and fail-closed validation
    const jsTracked = loadCockpitPaths({ configPath: REPO_REGISTRY, localPath: null, home: fakeHome, env });
    const emptyHome = join(root, "home-core-ret-empty");
    const jsFallback = loadCockpitPaths({ home: emptyHome, env: { HOME: emptyHome } });
    const pyLibDir = join(import.meta.dir, "..", "lib");
    const pyScript = [
      "import json, sys",
      `sys.path.insert(0, ${JSON.stringify(pyLibDir)})`,
      "import cockpit_paths as cp",
      "def norm_roots(items):",
      "    out = []",
      "    for it in items:",
      "        out.append({",
      "            'cockpit_id': it['cockpit_id'],",
      "            'path': str(it['path']),",
      "            'raw_path': it['raw_path'],",
      "            'kind': it['kind'],",
      "            'idle_hours': it['idle_hours'],",
      "            'max_age_days': it['max_age_days'],",
      "            'lsof_guard': it['lsof_guard'],",
      "            'exclude': [str(p) for p in it['exclude']],",
      "        })",
      "    return out",
      `fake_home = ${JSON.stringify(fakeHome)}`,
      `empty_home = ${JSON.stringify(emptyHome)}`,
      `repo_reg = ${JSON.stringify(REPO_REGISTRY)}`,
      `good_ov = ${JSON.stringify(goodOverlay)}`,
      `bad_ov = ${JSON.stringify(badOverlayLsof)}`,
      `bad_files = ${JSON.stringify(badFiles)}`,
      "tracked = cp.load_cockpit_paths(config_path=repo_reg, disable_local=True, home=fake_home, env={'HOME': fake_home})",
      "fallback = cp.load_cockpit_paths(disable_local=True, home=empty_home, env={'HOME': empty_home})",
      "overlaid = cp.load_cockpit_paths(config_path=repo_reg, local_path=good_ov, home=fake_home, env={'HOME': fake_home})",
      "rejected = []",
      "for item in bad_files:",
      "    try:",
      "        cp.load_cockpit_paths(config_path=item['file'], disable_local=True, home=fake_home, env={'HOME': fake_home})",
      "    except cp.CockpitPathsError:",
      "        rejected.append(item['slug'])",
      "bad_ov_rejected = False",
      "try:",
      "    cp.load_cockpit_paths(config_path=repo_reg, local_path=bad_ov, home=fake_home, env={'HOME': fake_home})",
      "except cp.CockpitPathsError:",
      "    bad_ov_rejected = True",
      "unvalidated_rejected = False",
      "try:",
      "    cp.active_retention_roots({'core': {'retention': {'lsof_guard': False, 'roots': [{'path': '~/.gemini/antigravity-cli/brain'}]}}, 'cockpits': []}, home=fake_home, env={'HOME': fake_home})",
      "except cp.CockpitPathsError:",
      "    unvalidated_rejected = True",
      "print(json.dumps({",
      "    'tracked_core_retention': tracked['core']['retention'],",
      "    'tracked_active_roots': norm_roots(cp.active_retention_roots(tracked, home=fake_home, env={'HOME': fake_home})),",
      "    'fallback_core_retention': fallback['core']['retention'],",
      "    'fallback_active_roots': norm_roots(cp.active_retention_roots(fallback, home=empty_home, env={'HOME': empty_home})),",
      "    'overlaid_core_retention': overlaid['core']['retention'],",
      "    'overlaid_active_roots': norm_roots(cp.active_retention_roots(overlaid, home=fake_home, env={'HOME': fake_home})),",
      "    'rejected': rejected,",
      "    'bad_ov_rejected': bad_ov_rejected,",
      "    'unvalidated_rejected': unvalidated_rejected,",
      "}))",
    ].join("\n");

    const pyRun = spawnSync("uv", ["run", "--offline", "--no-project", "--python", ">=3.11", "python", "-B", "-c", pyScript], {
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(pyRun.status, pyRun.stderr).toBe(0);
    const pyResult = JSON.parse(pyRun.stdout);

    expect(pyResult.tracked_core_retention).toEqual(jsTracked.core.retention);
    expect(pyResult.tracked_active_roots).toEqual(activeRetentionRoots(jsTracked, { home: fakeHome, env }));
    expect(pyResult.fallback_core_retention).toEqual(jsFallback.core.retention);
    expect(pyResult.fallback_active_roots).toEqual(
      activeRetentionRoots(jsFallback, { home: emptyHome, env: { HOME: emptyHome } }),
    );
    expect(pyResult.overlaid_core_retention).toEqual(mergedReg.core.retention);
    expect(pyResult.overlaid_active_roots).toEqual(activeRetentionRoots(mergedReg, { home: fakeHome, env }));
    expect(pyResult.rejected).toEqual(badFiles.map((b) => b.slug));
    expect(pyResult.bad_ov_rejected).toBe(true);
    expect(pyResult.unvalidated_rejected).toBe(true);
  });
});
