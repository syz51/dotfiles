import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  parseCliArgs,
  parseSince,
  searchSessions,
} from "../bin/session-search.js";

const REPO = join(import.meta.dir, "..", "..");
const BIN = join(REPO, "agents", "bin", "session-search");
const BASE_CONFIG = join(REPO, "agents", "cockpit-paths.toml");

const tempRoots = [];

function makeTempHome() {
  const dir = mkdtempSync(join(tmpdir(), "session-search-test-"));
  tempRoots.push(dir);
  return dir;
}

function makeIsolatedCliEnv(home, baseEnv = process.env) {
  const env = { ...baseEnv, HOME: home };
  delete env.BOARD_HOME;
  delete env.T3CODE_HOME;
  delete env.XDG_STATE_HOME;
  delete env.COCKPIT_PATHS_CONFIG;
  delete env.COCKPIT_PATHS_LOCAL;
  return env;
}

function writeJsonl(filePath, records) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(
    filePath,
    `${records.map((r) => JSON.stringify(r)).join("\n")}\n`,
    "utf8",
  );
}

function writeT3EnabledOverlay(home) {
  const p = join(home, "t3-enabled-overlay.toml");
  writeFileSync(p, '[[cockpits]]\nid = "t3"\nenabled = true\n', "utf8");
  return p;
}

function seedAllFourSources(home) {
  // 1. Historical T3 Code (with truncated turn-0 t3_code_instructions + sibling transcript_full.jsonl)
  const t3Compact = join(
    home,
    ".t3/userdata/providers/antigravity/acct-1/antigravity-acp/brain/t3-session-1111/.system_generated/logs/transcript.jsonl",
  );
  const t3Full = join(
    home,
    ".t3/userdata/providers/antigravity/acct-1/antigravity-acp/brain/t3-session-1111/.system_generated/logs/transcript_full.jsonl",
  );
  writeJsonl(t3Compact, [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-26T10:00:00Z",
      content: `<USER_REQUEST>\n<t3_code_instructions>\n${"boilerplate ".repeat(200)}`,
      truncated_fields: ["content"],
    },
    {
      step_index: 1,
      source: "SYSTEM_SDK",
      type: "SYSTEM_MESSAGE",
      created_at: "2026-12-26T10:00:01Z",
      content: '<board agent="t3:abcd" board="dotfiles">\nyou: t3:abcd antigravity · github.com/syz51/dotfiles · t3/feat-alpha · doing none',
    },
    {
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-26T10:05:00Z",
      content: "Investigated alpha-token-t3 and updated the config.",
      tool_calls: [
        {
          name: "read_file",
          args: { Path: `${home}/.t3/worktrees/.config/t3-wt1/agents/cockpit-paths.toml` },
        },
      ],
    },
  ]);
  writeJsonl(t3Full, [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-26T10:00:00Z",
      content:
        "<USER_REQUEST>\n<t3_code_instructions>rules</t3_code_instructions>\n<user_request>\nFix t3-truncated-prompt-needle in cockpit-paths.toml\n</user_request>\n</USER_REQUEST>",
    },
    {
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      created_at: "2026-12-26T10:05:00Z",
      content: "Full-only diagnostic output containing deep-full-only-marker.",
    },
  ]);

  // 2. Orca session
  const orcaCompact = join(
    home,
    "Library/Application Support/orca/agy-sessions/profile-1/brain/orca-session-2222/.system_generated/logs/transcript.jsonl",
  );
  writeJsonl(orcaCompact, [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-26T11:00:00Z",
      content: "<USER_REQUEST>\nAudit Orca voice latency in agent-desktop\n</USER_REQUEST>",
    },
    {
      step_index: 1,
      source: "SYSTEM_SDK",
      type: "SYSTEM_MESSAGE",
      created_at: "2026-12-26T11:00:02Z",
      content: '<board agent="orca:070d" board="agent-desktop">\nyou: orca:070d antigravity · github.com/syz51/agent-desktop · main · doing none',
    },
    {
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-26T11:15:00Z",
      content: "Found orca-voice-needle bottleneck in audio pipeline.",
    },
  ]);

  // 3. Standalone / scheduled agy-cli session
  const agyCompact = join(
    home,
    ".gemini/antigravity-cli/brain/agy-session-3333/.system_generated/logs/transcript.jsonl",
  );
  writeJsonl(agyCompact, [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-20T08:00:00Z",
      content: "<USER_REQUEST>\nScheduled nightly backup check\nCommand Working Directory: /Users/example/Developer/vps\n</USER_REQUEST>",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-20T08:04:00Z",
      content: "Completed scheduled agy-cli-needle sweep cleanly.",
    },
  ]);

  // 4. agent-board ACP worker session (nested directory under transcripts/**)
  const boardFile = join(
    home,
    ".local/share/agent-board/state/transcripts/2026/run-4444abcd.jsonl",
  );
  writeJsonl(boardFile, [
    {
      at: "2026-12-26T12:00:00Z",
      dir: "client",
      run_id: "run-4444abcd",
      session_id: null,
      payload: {
        id: 1,
        jsonrpc: "2.0",
        method: "session/new",
        params: { cwd: `${home}/Developer/dotfiles` },
      },
    },
    {
      at: "2026-12-26T12:00:05Z",
      dir: "client",
      run_id: "run-4444abcd",
      session_id: "acp-uuid-4444",
      payload: {
        id: 2,
        jsonrpc: "2.0",
        method: "session/prompt",
        params: {
          prompt: [{ text: "Implement board-worker-needle task in dotfiles" }],
        },
      },
    },
    {
      at: "2026-12-26T12:10:00Z",
      dir: "agent",
      run_id: "run-4444abcd",
      session_id: "acp-uuid-4444",
      payload: {
        jsonrpc: "2.0",
        method: "session/update",
        params: { text: "All tests passed." },
      },
    },
  ]);

  return { t3Compact, t3Full, orcaCompact, agyCompact, boardFile };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("agents/bin/session-search", () => {
  test("discovers and extracts metadata across all 4 transcript sources (t3 opt-in, orca, agy-cli, board)", () => {
    const home = makeTempHome();
    const paths = seedAllFourSources(home);
    const t3On = writeT3EnabledOverlay(home);

    const defaultOut = searchSessions({
      configPath: BASE_CONFIG,
      localPath: null,
      home,
      env: { HOME: home },
      limit: 20,
    });
    expect(defaultOut.sources).toEqual(["orca", "agy-cli", "board"]);
    expect(defaultOut.count).toBe(3);

    const out = searchSessions({
      configPath: BASE_CONFIG,
      localPath: t3On,
      home,
      env: { HOME: home },
      limit: 20,
    });

    expect(out.count).toBe(4);
    expect(out.total_matched).toBe(4);
    expect(out.sources).toEqual(["t3", "orca", "agy-cli", "board"]);

    // Sorted newest first by latest JSONL timestamp: board (12:10) > orca (11:15) > t3 (10:05) > agy-cli (Dec 20)
    expect(out.results.map((r) => r.source)).toEqual(["board", "orca", "t3", "agy-cli"]);

    const [board, orca, t3, agy] = out.results;
    expect(board.session_id).toBe("run-4444abcd");
    expect(board.acp_session_id).toBe("acp-uuid-4444");
    expect(board.cwd).toBe(`${home}/Developer/dotfiles`);
    expect(board.project).toBe("dotfiles");
    expect(board.timestamp).toBe("2026-12-26T12:10:00.000Z");
    expect(board.snippet).toContain("Implement board-worker-needle task");
    expect(board.transcript_path).toBe(paths.boardFile);
    expect(board.transcript_full_path).toBeNull();

    expect(orca.session_id).toBe("orca-session-2222");
    expect(orca.project).toBe("github.com/syz51/agent-desktop");
    expect(orca.snippet).toContain("Audit Orca voice latency");
    expect(orca.transcript_path).toBe(paths.orcaCompact);
    expect(orca.transcript_full_path).toBeNull();

    expect(t3.session_id).toBe("t3-session-1111");
    expect(t3.cwd).toBe(`${home}/.t3/worktrees/.config/t3-wt1`);
    expect(t3.project).toBe("github.com/syz51/dotfiles");
    // Pulls inner lowercase <user_request> from transcript_full.jsonl without leaking <t3_code_instructions>
    expect(t3.snippet).toBe("Fix t3-truncated-prompt-needle in cockpit-paths.toml");
    expect(t3.snippet).not.toContain("<t3_code_instructions>");
    expect(t3.transcript_path).toBe(paths.t3Compact);
    expect(t3.transcript_full_path).toBe(paths.t3Full);

    expect(agy.session_id).toBe("agy-session-3333");
    expect(agy.cwd).toBe("/Users/example/Developer/vps");
    expect(agy.project).toBe("vps");
    expect(agy.timestamp).toBe("2026-12-20T08:04:00.000Z");
    expect(agy.transcript_path).toBe(paths.agyCompact);
  });

  test("honors cockpit-paths.local.toml overrides (disable cockpit, add custom cockpit, extend exclude_paths)", () => {
    const home = makeTempHome();
    seedAllFourSources(home);

    // Custom cockpit transcript + extra excluded transcript
    const customFile = join(
      home,
      ".custom-cockpit/brain/custom-9999/.system_generated/logs/transcript.jsonl",
    );
    writeJsonl(customFile, [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-26T13:00:00Z",
        content: "Custom cockpit session hello",
      },
    ]);
    const extraExcludedFile = join(
      home,
      ".local/share/agent-board/state/transcripts/private-dir/secret-run.jsonl",
    );
    writeJsonl(extraExcludedFile, [
      {
        at: "2026-12-26T14:00:00Z",
        dir: "client",
        run_id: "run-secret",
        payload: { method: "session/prompt", params: { prompt: [{ text: "MUST-NOT-LEAK" }] } },
      },
    ]);

    const localOverlay = join(home, ".local/state/agents/cockpit-paths.local.toml");
    mkdirSync(dirname(localOverlay), { recursive: true });
    writeFileSync(
      localOverlay,
      `
[core]
exclude_paths = [
  "~/.local/share/agent-board/state/transcripts/private-dir",
]

[[cockpits]]
id = "t3"
enabled = false

[[cockpits]]
id = "herdr"
enabled = true
entrypoint = "herdr"
transcript_globs = [
  "~/.custom-cockpit/brain/*/.system_generated/logs/transcript.jsonl",
]
`,
      "utf8",
    );

    const out = searchSessions({
      configPath: BASE_CONFIG,
      home,
      env: { HOME: home },
    });

    expect(out.sources).toContain("herdr");
    expect(out.sources).not.toContain("t3");
    expect(out.results.map((r) => r.source)).toEqual(["herdr", "board", "orca", "agy-cli"]);
    expect(out.results.some((r) => r.session_id === "run-secret")).toBe(false);
  });

  test("strictly enforces exclude_paths, symlink escapes, and never reads raw SQLite DBs or vault/key files", () => {
    const home = makeTempHome();
    seedAllFourSources(home);

    // Seed secret files in mandatory excluded locations
    const secretDir = join(home, ".local/state/agent-board/secrets");
    mkdirSync(secretDir, { recursive: true });
    const secretFile = join(secretDir, "api-token.jsonl");
    writeFileSync(secretFile, '{"content":"SUPER_SECRET_TOKEN_XYZ"}\n', "utf8");

    const vaultDir = join(home, "Library/Application Support/orca/antigravity-accounts/vault");
    mkdirSync(vaultDir, { recursive: true });
    const vaultFile = join(vaultDir, "oauth.jsonl");
    writeFileSync(vaultFile, '{"content":"ORCA_VAULT_SECRET_XYZ"}\n', "utf8");

    const keyFile = join(home, "Library/Application Support/orca/orca-e2ee-keypair.json");
    writeFileSync(keyFile, '{"privateKey":"ORCA_KEYPAIR_SECRET_XYZ"}\n', "utf8");

    const stateDb = join(home, ".t3/userdata/statev2.sqlite");
    mkdirSync(dirname(stateDb), { recursive: true });
    writeFileSync(stateDb, "SQLite format 3\0STATE_DB_SECRET_XYZ", "utf8");

    // Plant symlinks inside a valid transcript glob pointing to excluded secrets & SQLite DB
    const boardDir = join(home, ".local/share/agent-board/state/transcripts");
    symlinkSync(secretFile, join(boardDir, "symlink-to-secret.jsonl"));
    symlinkSync(vaultFile, join(boardDir, "symlink-to-vault.jsonl"));
    symlinkSync(keyFile, join(boardDir, "symlink-to-key.jsonl"));
    symlinkSync(stateDb, join(boardDir, "symlink-to-db.jsonl"));
    // Plant a non-jsonl SQLite DB directly inside the transcript dir
    writeFileSync(join(boardDir, "rogue.sqlite"), "STATE_DB_SECRET_XYZ", "utf8");

    // Plant a symlinked transcript_full.jsonl pointing at an excluded secret
    const orcaLogs = join(
      home,
      "Library/Application Support/orca/agy-sessions/profile-1/brain/orca-session-2222/.system_generated/logs",
    );
    symlinkSync(secretFile, join(orcaLogs, "transcript_full.jsonl"));

    // Even if a custom config explicitly points a glob into secrets/vault, exclude_paths blocks it
    const evilConfig = join(home, "evil-cockpit-paths.toml");
    writeFileSync(
      evilConfig,
      `
schema_version = 1

[core]
transcript_globs = [
  "~/.local/state/agent-board/secrets/*.jsonl",
  "~/Library/Application Support/orca/antigravity-accounts/vault/*.jsonl",
  "~/.local/share/agent-board/state/transcripts/**/*.jsonl",
]

[[cockpits]]
id = "orca"
enabled = true
transcript_globs = [
  "~/Library/Application Support/orca/agy-sessions/*/brain/*/.system_generated/logs/transcript.jsonl",
]
`,
      "utf8",
    );

    const all = searchSessions({
      configPath: evilConfig,
      localPath: null,
      home,
      env: { HOME: home },
      includeFull: true,
    });
    expect(all.results.map((r) => r.session_id).sort()).toEqual(["orca-session-2222", "run-4444abcd"]);
    const orca = all.results.find((r) => r.session_id === "orca-session-2222");
    expect(orca.transcript_full_path).toBeNull();

    for (const needle of [
      "SUPER_SECRET_TOKEN_XYZ",
      "ORCA_VAULT_SECRET_XYZ",
      "ORCA_KEYPAIR_SECRET_XYZ",
      "STATE_DB_SECRET_XYZ",
    ]) {
      const hit = searchSessions({
        query: needle,
        configPath: evilConfig,
        localPath: null,
        home,
        env: { HOME: home },
        includeFull: true,
      });
      expect(hit.count, `must never match excluded secret ${needle}`).toBe(0);
    }
  });

  test("filters by keyword, --full, --case-sensitive, --source, --cwd/--project, --since, and --limit", () => {
    const home = makeTempHome();
    seedAllFourSources(home);
    const t3On = writeT3EnabledOverlay(home);

    // Keyword in truncated T3 turn-0 prompt matches when t3 overlay enabled
    const t3PromptHit = searchSessions({
      query: "t3-truncated-prompt-needle",
      configPath: BASE_CONFIG,
      localPath: t3On,
      home,
      env: { HOME: home },
    });
    expect(t3PromptHit.count).toBe(1);
    expect(t3PromptHit.results[0].source).toBe("t3");

    // Full-only body content requires includeFull
    const compactMiss = searchSessions({
      query: "deep-full-only-marker",
      configPath: BASE_CONFIG,
      localPath: t3On,
      home,
      env: { HOME: home },
      includeFull: false,
    });
    expect(compactMiss.count).toBe(0);

    const fullHit = searchSessions({
      query: "deep-full-only-marker",
      configPath: BASE_CONFIG,
      localPath: t3On,
      home,
      env: { HOME: home },
      includeFull: true,
    });
    expect(fullHit.count).toBe(1);
    expect(fullHit.results[0].session_id).toBe("t3-session-1111");
    expect(fullHit.results[0].snippet).toContain("deep-full-only-marker");

    // Case-sensitive flag
    const caseMiss = searchSessions({
      query: "ORCA-VOICE-NEEDLE",
      caseSensitive: true,
      configPath: BASE_CONFIG,
      localPath: t3On,
      home,
      env: { HOME: home },
    });
    expect(caseMiss.count).toBe(0);

    const caseHit = searchSessions({
      query: "ORCA-VOICE-NEEDLE",
      caseSensitive: false,
      configPath: BASE_CONFIG,
      localPath: t3On,
      home,
      env: { HOME: home },
    });
    expect(caseHit.count).toBe(1);
    expect(caseHit.results[0].source).toBe("orca");

    // --source filter with aliases
    const sourceFiltered = searchSessions({
      sources: ["t3-code", "agent-board"],
      configPath: BASE_CONFIG,
      localPath: t3On,
      home,
      env: { HOME: home },
    });
    expect(sourceFiltered.results.map((r) => r.source)).toEqual(["board", "t3"]);

    // --cwd / --project filter (including ~ expansion)
    const dotfilesOnly = searchSessions({
      cwdFilters: ["dotfiles"],
      configPath: BASE_CONFIG,
      localPath: t3On,
      home,
      env: { HOME: home },
    });
    expect(dotfilesOnly.results.map((r) => r.source)).toEqual(["board", "t3"]);

    const tildeCwd = searchSessions({
      cwdFilters: ["~/Developer/dotfiles"],
      configPath: BASE_CONFIG,
      localPath: t3On,
      home,
      env: { HOME: home },
    });
    expect(tildeCwd.results.map((r) => r.session_id)).toEqual(["run-4444abcd"]);

    // --since filter (relative and ISO)
    const nowMs = Date.parse("2026-12-26T13:00:00Z");
    const since2h = searchSessions({
      sinceMs: parseSince("2h", nowMs),
      configPath: BASE_CONFIG,
      localPath: t3On,
      home,
      env: { HOME: home },
    });
    expect(since2h.results.map((r) => r.source)).toEqual(["board", "orca"]);

    const sinceIso = searchSessions({
      sinceMs: parseSince("2026-12-25T00:00:00Z", nowMs),
      configPath: BASE_CONFIG,
      localPath: t3On,
      home,
      env: { HOME: home },
    });
    expect(sinceIso.results.map((r) => r.source)).toEqual(["board", "orca", "t3"]);

    // --limit preserves total_matched
    const limited = searchSessions({
      limit: 2,
      configPath: BASE_CONFIG,
      localPath: t3On,
      home,
      env: { HOME: home },
    });
    expect(limited.count).toBe(2);
    expect(limited.total_matched).toBe(4);
  });

  test("handles completely missing transcript directories cleanly without errors", () => {
    const emptyHome = makeTempHome();
    const out = searchSessions({
      configPath: BASE_CONFIG,
      localPath: null,
      home: emptyHome,
      env: { HOME: emptyHome },
    });
    expect(out.count).toBe(0);
    expect(out.total_matched).toBe(0);
    expect(out.results).toEqual([]);
  });

  test("CLI launcher works directly and via ~/.local/bin symlink, supports --json and validates args", () => {
    const home = makeTempHome();
    seedAllFourSources(home);

    const binDir = join(home, "bin");
    mkdirSync(binDir, { recursive: true });
    const linked = join(binDir, "session-search");
    symlinkSync(BIN, linked);

    const cliEnv = makeIsolatedCliEnv(home);

    const jsonRun = spawnSync(
      linked,
      [
        "orca-voice-needle",
        "--source",
        "orca,t3",
        "--config",
        BASE_CONFIG,
        "--no-local-config",
        "--json",
      ],
      {
        env: cliEnv,
        encoding: "utf8",
      },
    );
    expect(jsonRun.status, jsonRun.stderr).toBe(0);
    const parsed = JSON.parse(jsonRun.stdout);
    expect(parsed.query).toBe("orca-voice-needle");
    expect(parsed.count).toBe(1);
    expect(parsed.results[0].session_id).toBe("orca-session-2222");
    expect(parsed.results[0].source).toBe("orca");

    const textRun = spawnSync(
      linked,
      ["--limit", "2", "--config", BASE_CONFIG, "--no-local-config"],
      {
        env: cliEnv,
        encoding: "utf8",
      },
    );
    expect(textRun.status, textRun.stderr).toBe(0);
    expect(textRun.stdout).toContain("[board]");
    expect(textRun.stdout).toContain("[orca]");
    expect(textRun.stdout).toContain("Showing 2 of 3 sessions");

    const badSince = spawnSync(linked, ["--since", "not-a-date"], {
      env: cliEnv,
      encoding: "utf8",
    });
    expect(badSince.status).toBe(2);
    expect(badSince.stderr).toContain("Invalid --since");

    const badLimit = spawnSync(linked, ["--limit", "0"], {
      env: cliEnv,
      encoding: "utf8",
    });
    expect(badLimit.status).toBe(2);
    expect(badLimit.stderr).toContain("Invalid --limit");

    expect(() => parseCliArgs(["--unknown-flag"])).toThrow("Unknown option");
    expect(parseCliArgs(["--query=needle"]).query).toBe("needle");
    expect(() => parseCliArgs(["--query="])).toThrow("--query requires a non-empty value");
    expect(() => parseCliArgs(["--config="])).toThrow("--config requires a non-empty path");
    expect(() => parseCliArgs(["--local-config="])).toThrow("--local-config requires a non-empty path");
  });

  test("isolated CLI env strips inherited BOARD_HOME/T3CODE_HOME/XDG_STATE_HOME so host transcripts cannot leak", () => {
    const home = makeTempHome();
    seedAllFourSources(home);

    const hostRoot = makeTempHome();
    const hostBoardHome = join(hostRoot, "host-board");
    const hostT3Home = join(hostRoot, "host-t3");
    const hostXdgState = join(hostRoot, "host-xdg-state");

    writeJsonl(join(hostBoardHome, "state/transcripts/run-host-leak.jsonl"), [
      {
        at: "2026-12-27T01:00:00Z",
        dir: "client",
        run_id: "run-host-leak",
        payload: {
          method: "session/prompt",
          params: { prompt: [{ text: "HOST_BOARD_LEAK_TOKEN" }] },
        },
      },
    ]);
    writeJsonl(
      join(
        hostT3Home,
        "userdata/providers/antigravity/acct-host/antigravity-acp/brain/host-t3-leak/.system_generated/logs/transcript.jsonl",
      ),
      [
        {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: "2026-12-27T02:00:00Z",
          content: "<USER_REQUEST>\nHOST_T3_LEAK_TOKEN\n</USER_REQUEST>",
        },
      ],
    );

    const pollutedParentEnv = {
      ...process.env,
      BOARD_HOME: hostBoardHome,
      T3CODE_HOME: hostT3Home,
      XDG_STATE_HOME: hostXdgState,
      COCKPIT_PATHS_CONFIG: join(hostRoot, "nonexistent-config.toml"),
      COCKPIT_PATHS_LOCAL: join(hostRoot, "nonexistent-local.toml"),
    };

    // Sanity check: un-isolated BOARD_HOME/T3CODE_HOME would redirect discovery to host transcripts when t3 is enabled.
    const t3On = writeT3EnabledOverlay(home);
    const unisolatedRun = spawnSync(
      BIN,
      ["--limit", "10", "--config", BASE_CONFIG, "--local-config", t3On, "--json"],
      {
        env: { ...makeIsolatedCliEnv(home), BOARD_HOME: hostBoardHome, T3CODE_HOME: hostT3Home },
        encoding: "utf8",
      },
    );
    expect(unisolatedRun.status, unisolatedRun.stderr).toBe(0);
    const unisolatedIds = JSON.parse(unisolatedRun.stdout).results.map((r) => r.session_id);
    expect(unisolatedIds).toContain("run-host-leak");
    expect(unisolatedIds).toContain("host-t3-leak");

    const isolatedEnv = makeIsolatedCliEnv(home, pollutedParentEnv);
    expect("BOARD_HOME" in isolatedEnv).toBe(false);
    expect("T3CODE_HOME" in isolatedEnv).toBe(false);
    expect("XDG_STATE_HOME" in isolatedEnv).toBe(false);
    expect("COCKPIT_PATHS_CONFIG" in isolatedEnv).toBe(false);
    expect("COCKPIT_PATHS_LOCAL" in isolatedEnv).toBe(false);

    const isolatedRun = spawnSync(
      BIN,
      ["--limit", "10", "--config", BASE_CONFIG, "--local-config", t3On, "--json"],
      {
        env: isolatedEnv,
        encoding: "utf8",
      },
    );
    expect(isolatedRun.status, isolatedRun.stderr).toBe(0);
    const isolated = JSON.parse(isolatedRun.stdout);
    expect(isolated.count).toBe(4);
    expect(isolated.total_matched).toBe(4);
    expect(isolated.results.map((r) => r.session_id)).toEqual([
      "run-4444abcd",
      "orca-session-2222",
      "t3-session-1111",
      "agy-session-3333",
    ]);

    // Default config resolution also stays isolated from inherited COCKPIT_PATHS_* overrides (t3 is disabled by default).
    const fallbackRun = spawnSync(BIN, ["--limit", "10", "--json"], {
      env: isolatedEnv,
      encoding: "utf8",
    });
    expect(fallbackRun.status, fallbackRun.stderr).toBe(0);
    const fallback = JSON.parse(fallbackRun.stdout);
    expect(fallback.count).toBe(3);
    expect(fallback.results.map((r) => r.session_id)).toEqual([
      "run-4444abcd",
      "orca-session-2222",
      "agy-session-3333",
    ]);
  });

  test("handles 32 KiB boundary straddling, noise-path cwd filtering, worktree subdirs, and chunked keyword scan", () => {
    const home = makeTempHome();

    // 1. Transcript slightly over 32 KiB whose final line straddles byte 32,768
    const straddleFile = join(
      home,
      ".gemini/antigravity-cli/brain/straddle-session/.system_generated/logs/transcript.jsonl",
    );
    writeJsonl(straddleFile, [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-20T01:00:00Z",
        content: `Padding ${"x".repeat(32_400)}`,
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-26T15:00:00Z",
        content: `Final straddling line ${"y".repeat(800)}`,
      },
    ]);

    // 2. Session that reads ~/.config/gemini/docs first, then uses explicit Cwd outside ~/Developer
    const noiseCwdFile = join(
      home,
      "Library/Application Support/orca/agy-sessions/p1/brain/noise-cwd-session/.system_generated/logs/transcript.jsonl",
    );
    writeJsonl(noiseCwdFile, [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-26T14:00:00Z",
        content: "Work on custom app",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-26T14:01:00Z",
        tool_calls: [
          { name: "read_file", args: { Path: `${home}/.config/gemini/docs/delegation-and-t3.md` } },
          { name: "run_command", args: { Cwd: "/opt/custom-app" } },
        ],
      },
    ]);

    // 3. Worktree subdir & .config worktree project derivation + >256 KiB chunked keyword scan across boundary
    // Use fixed synthetic cwd paths (not ${home}) so a CI TMPDIR containing "dotfiles" cannot pollute cwd matches.
    const boardSubdirFile = join(
      home,
      ".local/share/agent-board/state/transcripts/run-subdir.jsonl",
    );
    writeJsonl(boardSubdirFile, [
      {
        at: "2026-12-26T14:30:00Z",
        dir: "client",
        run_id: "run-subdir",
        payload: { method: "session/new", params: { cwd: "/opt/example/orca/workspaces/myrepo/wt1/apps/web" } },
      },
      {
        at: "2026-12-26T14:31:00Z",
        dir: "client",
        run_id: "run-subdir",
        payload: {
          method: "session/prompt",
          params: { prompt: [{ text: `${"a".repeat(262_130)}CHUNK_BOUNDARY_NEEDLE_999${"b".repeat(500)}` }] },
        },
      },
    ]);

    const boardDotfilesWt = join(
      home,
      ".local/share/agent-board/state/transcripts/run-dotfiles-wt.jsonl",
    );
    writeJsonl(boardDotfilesWt, [
      {
        at: "2026-12-26T14:20:00Z",
        dir: "client",
        run_id: "run-dotfiles-wt",
        payload: { method: "session/new", params: { cwd: "/opt/example/.t3/worktrees/.config/t3-wt9" } },
      },
    ]);

    // Straddling tail timestamp (15:00) must be preserved and pass --since 2026-12-26T14:45:00Z
    const recent = searchSessions({
      sinceMs: Date.parse("2026-12-26T14:45:00Z"),
      configPath: BASE_CONFIG,
      localPath: null,
      home,
      env: { HOME: home },
    });
    expect(recent.results.map((r) => r.session_id)).toEqual(["straddle-session"]);
    expect(recent.results[0].timestamp).toBe("2026-12-26T15:00:00.000Z");

    // Global doc read under ~/.config/gemini/docs must not hijack cwd away from /opt/custom-app
    const customApp = searchSessions({
      cwdFilters: ["custom-app"],
      configPath: BASE_CONFIG,
      localPath: null,
      home,
      env: { HOME: home },
    });
    expect(customApp.results.map((r) => r.session_id)).toEqual(["noise-cwd-session"]);
    expect(customApp.results[0].cwd).toBe("/opt/custom-app");

    // Worktree subdir derives repo name ("myrepo"), .config worktree derives "dotfiles"
    const myrepo = searchSessions({
      cwdFilters: ["myrepo"],
      query: "CHUNK_BOUNDARY_NEEDLE_999",
      configPath: BASE_CONFIG,
      localPath: null,
      home,
      env: { HOME: home },
    });
    expect(myrepo.count).toBe(1);
    expect(myrepo.results[0].project).toBe("myrepo");
    expect(myrepo.results[0].snippet).toContain("CHUNK_BOUNDARY_NEEDLE_999");

    const dotfilesWt = searchSessions({
      cwdFilters: ["dotfiles"],
      configPath: BASE_CONFIG,
      localPath: null,
      home,
      env: { HOME: home },
    });
    expect(dotfilesWt.results.map((r) => r.session_id)).toEqual(["run-dotfiles-wt"]);
    expect(dotfilesWt.results[0].project).toBe("dotfiles");
  });
});
