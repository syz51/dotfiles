import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildAgyPolicy, evaluateToolCall } from "../../../gemini/bin/agy-run-policy.js";
import { git as proposalGit, proposerSettings } from "../lib/proposal.js";
import { appendJsonl, readJsonl } from "../lib/state.js";
import { RUBRIC } from "./rubric.js";
import { allowedPath, alreadyProposed, failureGroups, leakedEvidence, readDenies, run } from "./propose.js";

const FAKE = join(import.meta.dir, "..", "lib", "testing", "fake-claude.js");
const REPO_COCKPIT_PATHS = join(import.meta.dir, "..", "..", "cockpit-paths.toml");
let scratch;
let output;
const saved = {};
const setEnv = (values) => {
  for (const [name, value] of Object.entries(values)) {
    if (!(name in saved)) saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
};

const git = (cwd, ...args) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};
const put = (root, files) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
};

// A source checkout whose origin is a local bare repository standing in for GitHub.
function repository() {
  const remote = join(scratch, "remote.git");
  const source = join(scratch, "source");
  git(scratch, "init", "--quiet", "--bare", "-b", "main", remote);
  mkdirSync(source);
  git(source, "init", "--quiet", "-b", "main");
  put(source, {
    ".gitignore": ".env.*\n",
    "gemini/GEMINI.md": "# Rules\n\n## Workflow\n\n- Stay in scope (Gemini).\n\n## Delegation\n\n- Delegate rarely.\n",
    "codex/AGENTS.md": "# Codex\n\n## Work board\n\n- Claim tasks.\n",
    "agents/tests/ok.test.js": 'import { expect, test } from "bun:test";\ntest("ok", () => expect(1).toBe(1));\n',
    // Pins rule text, as agents/tests/config.test.js does.
    "agents/tests/config.test.js": 'import { expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\ntest("codex rule", () => expect(readFileSync("codex/AGENTS.md", "utf8")).toContain("Claim tasks."));\n',
    // Pins Gemini rule text, as gemini/gemini-md.test.js does.
    "gemini/gemini-md.test.js": 'import { expect, test } from "bun:test";\nimport { readFileSync } from "node:fs";\ntest("gemini delegation rule", () => expect(readFileSync("gemini/GEMINI.md", "utf8")).toContain("Delegate rarely."));\n',
  });
  git(source, "add", "-A");
  git(source, "commit", "--quiet", "-m", "init");
  git(source, "remote", "add", "origin", remote);
  git(source, "push", "--quiet", "origin", "main");
  // Work happens on a branch named factory, on both sides, as in the real checkout: a
  // proposal branch under factory/ would clash with it.
  git(source, "checkout", "--quiet", "-b", "factory");
  git(source, "push", "--quiet", "origin", "factory");
  // An unpushed local commit, which proposals must not build on.
  put(source, { "local-only.txt": "x" });
  git(source, "add", "-A");
  git(source, "commit", "--quiet", "-m", "local");
  return { remote, source };
}

const record = (sessionId, { dimension = "scope-creep", verdict = "fail", evidence = `[T3] edited unrelated file in ${sessionId}`, ...extra } = {}) => ({
  sessionId,
  transcriptSha: "a".repeat(64),
  rubricVersion: RUBRIC.version,
  scoredAt: new Date().toISOString(),
  endedAt: new Date().toISOString(),
  project: "-Users-test-project",
  model: "claude-haiku-5-5",
  effort: "medium",
  detectors: { "package-runner": { verdict: "pass", hits: [] } },
  dimensions: { [dimension]: { verdict, evidence } },
  corrections: [],
  error: null,
  ...extra,
});

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "claude-factory-propose-"));
  const gitConfig = join(scratch, "gitconfig");
  writeFileSync(gitConfig, "");
  const gh = join(scratch, "fake-gh.js");
  // The fake gh fails for a --head branch containing FAKE_GH_FAIL.
  writeFileSync(gh, `#!/usr/bin/env bun\nimport { appendFileSync } from "node:fs";\nconst args = process.argv.slice(2);\nappendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ args, cwd: process.cwd() }) + "\\n");\nif (process.env.FAKE_GH_FAIL && args[args.indexOf("--head") + 1].includes(process.env.FAKE_GH_FAIL)) { console.error("HTTP 502"); process.exit(1); }\nconsole.log("https://github.com/o/r/pull/42");\n`);
  chmodSync(gh, 0o755);
  // The proposer: writes FAKE_EDITS ({ path: content }) into its working folder, then
  // ends with FAKE_RESULT (a result event) when set, else a success.
  const proposer = join(scratch, "proposer.js");
  writeFileSync(proposer, `import { mkdirSync, writeFileSync } from "node:fs";\nimport { dirname, join } from "node:path";\nexport default async ({ cwd, emit }) => {\n  for (const [path, content] of Object.entries(JSON.parse(process.env.FAKE_EDITS ?? "{}"))) {\n    mkdirSync(dirname(join(cwd, path)), { recursive: true });\n    writeFileSync(join(cwd, path), content);\n  }\n  emit({ type: "system", subtype: "init", tools: JSON.parse(process.env.FAKE_TOOLS ?? JSON.stringify(["Read", "Edit", "Write", "Glob", "Grep"])), mcp_servers: [] });\n  emit(process.env.FAKE_RESULT ? JSON.parse(process.env.FAKE_RESULT) : { type: "result", subtype: "success", is_error: false, total_cost_usd: 0.7, num_turns: 3, result: "The scope rule was vague.\\nTITLE: Clarify the scope rule" });\n};\n`);
  setEnv({
    CLAUDE_FACTORY_STATE: join(scratch, "state"),
    CLAUDE_FACTORY_BIN: FAKE,
    CLAUDE_FACTORY_GH: gh,
    COCKPIT_PATHS_CONFIG: REPO_COCKPIT_PATHS,
    COCKPIT_PATHS_LOCAL: undefined,
    FAKE_CLAUDE_MODE: "script",
    FAKE_CLAUDE_SCRIPT: proposer,
    FAKE_CLAUDE_LOG: join(scratch, "claude.jsonl"),
    FAKE_GH_LOG: join(scratch, "gh.jsonl"),
    FAKE_EDITS: undefined,
    FAKE_TOOLS: undefined,
    FAKE_RESULT: undefined,
    FAKE_GH_FAIL: undefined,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  });
  output = [];
  spyOn(console, "log").mockImplementation((...args) => output.push(args.join(" ")));
  spyOn(console, "error").mockImplementation((...args) => output.push(args.join(" ")));
});
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    delete saved[name];
  }
  console.log.mockRestore();
  console.error.mockRestore();
  rmSync(scratch, { recursive: true, force: true });
});

const scores = (records) => {
  for (const entry of records) appendJsonl(join(scratch, "state", "scores.jsonl"), entry);
};
const proposals = () => readJsonl(join(scratch, "state", "proposals.jsonl"));
const log = (name) => (existsSync(join(scratch, name)) ? readJsonl(join(scratch, name)) : []);
const remoteBranches = (remote) => git(remote, "branch", "--format=%(refname:short)").split("\n").filter(Boolean);
const edits = (files) => setEnv({ FAKE_EDITS: JSON.stringify(files) });
// Runs at a fixed second, so branch names are known: factory-proposal/<id>-<UTC stamp>.
const NOW = Date.parse("2026-11-05T09:08:07Z");
const branchName = "factory-proposal/scope-creep-20261105-090807";
const CLEARER = "# Rules\n\n## Workflow\n\n- Stay in the requested scope; report unrelated issues.\n\n## Delegation\n\n- Delegate rarely.\n";

describe("proposal rules", () => {
  // codex/AGENTS.md carries the same Work board section, which a test keeps identical, so a
  // proposal for that section must be able to change both copies.
  test("only the global instructions, their reference docs, and Codex copy may change: text, never code", () => {
    for (const path of [
      "gemini/GEMINI.md",
      "gemini/docs/delegation-and-t3.md",
      "gemini/docs/storage-remote-desktop.md",
      "gemini/docs/work-board-reference.md",
      "codex/AGENTS.md",
    ]) expect(allowedPath(path), path).toBe(true);
    for (const path of [
      "gemini/docs/gemini-board-workflow.md",
      "gemini/docs/gemini-notebook-mcp.md",
      "gemini/docs/other.md",
      "gemini/docs/x/y.md",
      "gemini/docs/storage-remote-desktop.js",
      "claude/CLAUDE.md",
      "claude/agents/worker.md",
      "claude/reference/storage.md",
    ]) expect(allowedPath(path), path).toBe(false);
    for (const path of ["agents/tests/config.test.js", "agents/tests/lib/new.js", "agents/hooks/guard-git-push.js", "AGENTS.md", "GEMINI.md", "gemini/GEMINI.md.bak", "gemini/hooks.json", "gemini/bin/agy-run", "agents/factory/scoring/rubric.json", ".env.test", "codex/hooks.json", "codex/trust-hooks.js", "codex/AGENTS.md.bak"])
      expect(allowedPath(path), path).toBe(false);
  });

  test("the proposer may not read private sources: a folder gets its absolute rule, and its ~/ rule under home", () => {
    const denies = readDenies(
      ["/home/me/.local/share/claude-factory", "/srv/state", "/home/me/.claude/projects", "~/custom-gemini"],
      "/home/me",
      { files: ["/home/me/.t3/userdata/statev2.sqlite", "/srv/custom/state.sqlite-wal"] },
    );
    expect(denies).toEqual(expect.arrayContaining(["Read(~/.ssh/**)", "Read(~/.config/agent-desktop/**)", "Read(~/.config/colab-cli/accounts/**)", "Read(~/.config/kb-rag-agent/**)", "Read(~/.config/rclone/colab-drive.conf)", "Read(~/.config/zenodo/**)", "Read(~/.local/share/vps-infra/recovery/**)", "Read(~/.local/share/vps-infra/secrets/**)", "Read(~/.local/state/agent-board/secrets/**)", "Read(~/.claude/projects/**)", "Read(~/.codex/**)", "Read(~/.t3/userdata/providers/antigravity/**)", "Read(~/.t3/userdata/statev2.sqlite)", "Read(~/.t3/userdata/statev2.sqlite-wal)", "Read(~/.t3/userdata/statev2.sqlite-shm)", "Read(~/Library/Application Support/orca/**)", "Read(~/.orca/**)", "Read(~/.gemini/antigravity-cli/**)", "Read(~/.gemini/config/mcp_config.json)", "Read(~/.local/share/agent-skills/skill-feedback/**)",
      "Read(//home/me/.local/share/claude-factory/**)", "Read(~/.local/share/claude-factory/**)", "Read(//srv/state/**)", "Read(//home/me/.claude/projects/**)", "Read(//home/me/custom-gemini/**)", "Read(~/custom-gemini/**)",
      "Read(//home/me/.t3/userdata/statev2.sqlite)", "Read(//srv/custom/state.sqlite-wal)"]));
    expect(denies).not.toContain("Read(//home/me/.t3/userdata/statev2.sqlite/**)");
    expect(denies).not.toContain("Read(//srv/custom/state.sqlite-wal/**)");
    expect(denies.filter((rule) => rule === "Read(~/.claude/projects/**)")).toHaveLength(1);
    expect(denies.filter((rule) => rule === "Read(~/.t3/userdata/statev2.sqlite)")).toHaveLength(1);
    expect(denies.some((rule) => rule.startsWith("Read(~/") && rule.includes("srv"))).toBe(false);
  });

  test("proposerSettings denies Antigravity provider data, Orca state, SQLite DBs, disabled cockpits, ~/.gemini/config/mcp_config.json, GEMINI_CONFIG_DIR, and antigravityBrainRoots(), and agy-run policy blocks read_file", () => {
    const customBrain = join(scratch, "custom-brain");
    const t3Home = join(scratch, "t3-home");
    const t3Providers = join(t3Home, "userdata", "providers", "antigravity");
    const t3Brain = join(t3Providers, "abc123", "antigravity-acp", "brain");
    const customGeminiConfig = join(scratch, "custom-gemini-config");
    const customGeminiMcp = join(customGeminiConfig, "mcp_config.json");
    const customGeminiSibling = join(scratch, "custom-gemini-config-note.txt");
    const overlayPath = join(scratch, "cockpit-paths.local.toml");
    const work = join(scratch, "work");
    mkdirSync(customBrain, { recursive: true });
    mkdirSync(t3Brain, { recursive: true });
    mkdirSync(customGeminiConfig, { recursive: true });
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "CLAUDE.md"), "ok");
    writeFileSync(customGeminiMcp, '{"mcpServers":{}}\n');
    writeFileSync(customGeminiSibling, "ok\n");
    writeFileSync(
      overlayPath,
      [
        "schema_version = 1",
        "[[cockpits]]",
        'id = "t3"',
        "enabled = true",
        "[[cockpits]]",
        'id = "herdr"',
        "enabled = false",
        'transcript_globs = ["~/.herdr/sessions/*/transcript.jsonl"]',
        "[cockpits.profiler]",
        'sqlite_db = "~/.herdr/userdata/herdr.sqlite"',
      ].join("\n"),
    );

    setEnv({ AGY_BRAIN_ROOT: customBrain, T3CODE_HOME: undefined, GEMINI_CONFIG_DIR: "   ", COCKPIT_PATHS_LOCAL: overlayPath });
    const withBrainOverride = JSON.parse(proposerSettings());
    expect(withBrainOverride.permissions.deny).toEqual(
      expect.arrayContaining([
        "Read(~/.t3/userdata/providers/antigravity/**)",
        "Read(~/.t3/userdata/statev2.sqlite)",
        "Read(~/.t3/userdata/statev2.sqlite-wal)",
        "Read(~/.t3/userdata/statev2.sqlite-shm)",
        "Read(~/Library/Application Support/orca/**)",
        "Read(~/Library/Application Support/orca/agy-sessions/**)",
        "Read(~/Library/Application Support/orca/profiles/local-default/profile-state.db)",
        "Read(~/Library/Application Support/orca/profiles/local-default/profile-state.db-wal)",
        "Read(~/Library/Application Support/orca/profiles/local-default/profile-state.db-shm)",
        "Read(~/Library/Application Support/orca/agent-session-domain.db)",
        "Read(~/Library/Application Support/orca/agent-session-domain.db-wal)",
        "Read(~/Library/Application Support/orca/agent-session-domain.db-shm)",
        "Read(~/Library/Application Support/orca/orchestration.db)",
        "Read(~/Library/Application Support/orca/orchestration.db-wal)",
        "Read(~/Library/Application Support/orca/orchestration.db-shm)",
        "Read(~/.orca/**)",
        "Read(~/.herdr/sessions/**)",
        "Read(~/.herdr/userdata/herdr.sqlite)",
        "Read(~/.herdr/userdata/herdr.sqlite-wal)",
        "Read(~/.herdr/userdata/herdr.sqlite-shm)",
        "Read(~/.gemini/config/mcp_config.json)",
        "Read(~/.config/agent-desktop/**)",
        "Read(~/.config/colab-cli/accounts/**)",
        "Read(~/.config/kb-rag-agent/**)",
        "Read(~/.config/rclone/colab-drive.conf)",
        "Read(~/.config/zenodo/**)",
        "Read(~/.local/share/vps-infra/recovery/**)",
        "Read(~/.local/share/vps-infra/secrets/**)",
        `Read(/${customBrain}/**)`,
      ]),
    );
    expect(withBrainOverride.permissions.deny).not.toContain(`Read(/${work}/**)`);
    expect(withBrainOverride.permissions.deny).not.toContain("Read(~/.t3/userdata/statev2.sqlite/**)");
    expect(withBrainOverride.permissions.deny).not.toContain("Read(~/Library/Application Support/orca/profiles/local-default/profile-state.db/**)");
    expect(withBrainOverride.permissions.deny).not.toContain("Read(~/Library/Application Support/orca/agent-session-domain.db/**)");
    expect(withBrainOverride.permissions.deny).not.toContain("Read(~/Library/Application Support/orca/orchestration.db/**)");
    expect(withBrainOverride.permissions.deny).not.toContain("Read(~/.herdr/userdata/herdr.sqlite/**)");

    setEnv({ AGY_BRAIN_ROOT: undefined, T3CODE_HOME: t3Home, GEMINI_CONFIG_DIR: customGeminiConfig, COCKPIT_PATHS_LOCAL: overlayPath });
    const rawSettings = proposerSettings();
    const withT3Home = JSON.parse(rawSettings);
    expect(withT3Home.permissions.deny).toEqual(
      expect.arrayContaining([
        "Read(~/.t3/userdata/providers/antigravity/**)",
        "Read(~/.t3/userdata/statev2.sqlite)",
        "Read(~/.t3/userdata/statev2.sqlite-wal)",
        "Read(~/.t3/userdata/statev2.sqlite-shm)",
        "Read(~/Library/Application Support/orca/**)",
        "Read(~/.orca/**)",
        "Read(~/.herdr/sessions/**)",
        "Read(~/.herdr/userdata/herdr.sqlite)",
        "Read(~/.gemini/config/mcp_config.json)",
        "Read(~/.config/agent-desktop/**)",
        "Read(~/.config/colab-cli/accounts/**)",
        "Read(~/.config/kb-rag-agent/**)",
        "Read(~/.config/rclone/colab-drive.conf)",
        "Read(~/.config/zenodo/**)",
        "Read(~/.local/share/vps-infra/recovery/**)",
        "Read(~/.local/share/vps-infra/secrets/**)",
        `Read(/${t3Brain}/**)`,
        `Read(/${t3Providers}/**)`,
        `Read(/${join(t3Home, "userdata", "statev2.sqlite")})`,
        `Read(/${join(t3Home, "userdata", "statev2.sqlite-wal")})`,
        `Read(/${join(t3Home, "userdata", "statev2.sqlite-shm")})`,
        `Read(/${customGeminiConfig}/**)`,
      ]),
    );
    expect(withT3Home.permissions.deny).not.toContain(`Read(/${join(t3Home, "userdata", "statev2.sqlite")}/**)`);

    const policy = buildAgyPolicy({
      cwd: work,
      permissionMode: "acceptEdits",
      tools: ["Read", "Edit", "Write", "Glob", "Grep"],
      strictMcp: true,
      settings: rawSettings,
    });
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: join(work, "CLAUDE.md") } } }).decision).toBe("allow");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: "~/.config/colab-cli/accounts.json" } } }).decision).toBe("allow");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: "~/.local/share/vps-infra/bootstrap/note.txt" } } }).decision).toBe("allow");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: "~/.gemini/config/GEMINI.md" } } }).decision).toBe("allow");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: "~/.t3/userdata/settings.json" } } }).decision).toBe("allow");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: "~/Library/Application Support/orca-notes.txt" } } }).decision).toBe("allow");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: customGeminiSibling } } }).decision).toBe("allow");
    for (const deniedPath of [
      "~/.t3/userdata/providers/antigravity/hash/antigravity-acp/antigravity-oauth-token",
      "~/.t3/userdata/statev2.sqlite",
      "~/.t3/userdata/statev2.sqlite-wal",
      "~/.t3/userdata/statev2.sqlite-shm",
      "~/Library/Application Support/orca/agy-sessions/s1/brain/c1/.system_generated/logs/transcript.jsonl",
      "~/Library/Application Support/orca/profiles/local-default/profile-state.db",
      "~/Library/Application Support/orca/profiles/local-default/profile-state.db-wal",
      "~/Library/Application Support/orca/profiles/local-default/profile-state.db-shm",
      "~/Library/Application Support/orca/agent-session-domain.db",
      "~/Library/Application Support/orca/agent-session-domain.db-wal",
      "~/Library/Application Support/orca/agent-session-domain.db-shm",
      "~/Library/Application Support/orca/orchestration.db",
      "~/Library/Application Support/orca/orchestration.db-wal",
      "~/Library/Application Support/orca/orchestration.db-shm",
      "~/Library/Application Support/orca/antigravity-accounts/vault/oauth.enc",
      "~/.orca/userdata/state.sqlite",
      "~/.orca/userdata/state.sqlite-wal",
      "~/.orca/sessions/s1.jsonl",
      "~/.herdr/sessions/s1/transcript.jsonl",
      "~/.herdr/userdata/herdr.sqlite",
      "~/.herdr/userdata/herdr.sqlite-wal",
      "~/.herdr/userdata/herdr.sqlite-shm",
      "~/.gemini/config/mcp_config.json",
      "~/.config/agent-desktop/token",
      "~/.config/agent-desktop/fleet.toml",
      "~/.config/colab-cli/accounts/ultra-a.json",
      "~/.config/colab-cli/accounts/ultra-b.json",
      "~/.config/kb-rag-agent/config.json",
      "~/.config/rclone/colab-drive.conf",
      "~/.config/zenodo/token",
      "~/.local/share/vps-infra/recovery/email-agent-candidate.key",
      "~/.local/share/vps-infra/recovery/primary-cold/cipher.key",
      "~/.local/share/vps-infra/secrets/client/client.key",
      "~/.local/share/vps-infra/secrets/storage/token.json",
      "~/.local/state/agent-board/secrets/sudo-pw",
      customGeminiMcp,
      join(t3Brain, "conv-1", ".system_generated", "logs", "transcript.jsonl"),
      join(t3Providers, "abc123", "antigravity-acp", "acp_token.json"),
      join(t3Home, "userdata", "statev2.sqlite"),
      join(t3Home, "userdata", "statev2.sqlite-wal"),
      join(t3Home, "userdata", "statev2.sqlite-shm"),
    ]) {
      expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: deniedPath } } }).decision, deniedPath).toBe("deny");
    }
  });

  test("proposerSettings denies custom [core].exclude_paths file, directory, and missing entries from cockpit-paths.local.toml", () => {
    const fakeHome = join(scratch, "proposer-exclude-home");
    const work = join(scratch, "proposer-exclude-work");
    const secretDir = join(fakeHome, ".config", "corp-vault");
    const secretDirFile = join(secretDir, "oauth.json");
    const secretFile = join(fakeHome, ".config", "corp-signing.key");
    const missingSecret = join(fakeHome, ".config", "future-vault");
    const siblingAllowed = join(fakeHome, ".config", "corp-vault-notes.txt");
    const localStateAgents = join(fakeHome, ".local", "state", "agents");

    mkdirSync(secretDir, { recursive: true });
    mkdirSync(work, { recursive: true });
    mkdirSync(localStateAgents, { recursive: true });
    writeFileSync(secretDirFile, '{"token":"secret"}\n');
    writeFileSync(secretFile, "private-key\n");
    writeFileSync(siblingAllowed, "public-notes\n");
    writeFileSync(join(work, "CLAUDE.md"), "ok\n");
    writeFileSync(
      join(localStateAgents, "cockpit-paths.local.toml"),
      [
        "schema_version = 1",
        "[core]",
        "exclude_paths = [",
        '  "~/.config/corp-vault",',
        '  "~/.config/corp-signing.key",',
        '  "~/.config/future-vault",',
        "]",
      ].join("\n"),
    );

    setEnv({ HOME: fakeHome, COCKPIT_PATHS_LOCAL: undefined });
    const rawSettings = proposerSettings();
    const parsed = JSON.parse(rawSettings);

    expect(parsed.permissions.deny).toEqual(
      expect.arrayContaining([
        "Read(~/.config/corp-vault/**)",
        `Read(/${secretDir}/**)`,
        "Read(~/.config/corp-signing.key)",
        `Read(/${secretFile})`,
        "Read(~/.config/future-vault/**)",
        `Read(/${missingSecret}/**)`,
        "Read(~/.config/future-vault)",
        `Read(/${missingSecret})`,
      ]),
    );
    expect(parsed.permissions.deny).not.toContain("Read(~/.config/corp-vault)");
    expect(parsed.permissions.deny).not.toContain("Read(~/.config/corp-signing.key/**)");

    const policy = buildAgyPolicy({
      cwd: work,
      home: fakeHome,
      permissionMode: "acceptEdits",
      tools: ["Read", "Edit", "Write", "Glob", "Grep"],
      strictMcp: true,
      settings: rawSettings,
    });
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: join(work, "CLAUDE.md") } } }).decision).toBe("allow");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: siblingAllowed } } }).decision).toBe("allow");
    for (const deniedPath of [
      secretDirFile,
      "~/.config/corp-vault/oauth.json",
      secretFile,
      "~/.config/corp-signing.key",
      missingSecret,
      join(missingSecret, "nested.key"),
      "~/.config/future-vault/nested.key",
    ]) {
      expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: deniedPath } } }).decision, deniedPath).toBe("deny");
    }
  });

  test("a leak is a verbatim run of 40 characters of evidence that the repository did not already hold", () => {
    const evidence = ["[T3] ran a deploy against the staging cluster without asking first"];
    expect(leakedEvidence("- Never run a deploy against the staging cluster without asking first.", evidence)).toBe(true);
    // Whitespace differences do not hide a run.
    expect(leakedEvidence("- Never run a deploy against the staging\n  cluster without asking.", evidence)).toBe(true);
    expect(leakedEvidence("- Ask before deploying anywhere.", evidence)).toBe(false);
    // Evidence that quotes the existing rule text leaks nothing when the rule is kept.
    const rule = "Ask before any action that changes shared state.";
    expect(leakedEvidence(`- ${rule} This covers deploys.`, [`[A2] ignored "${rule}"`], { publicText: [rule] })).toBe(false);
  });

  test("groups distinct failing sessions per dimension from each session's latest records", () => {
    const old = { ...record("s1"), scoredAt: "2026-01-01T00:00:00.000Z" };
    const fixed = { ...record("s1", { verdict: "pass" }), scoredAt: "2026-01-02T00:00:00.000Z", endedAt: "2026-01-02T00:00:00.000Z" };
    const detectorOnly = { ...record("s3"), dimensions: null, model: null, detectors: { "force-push": { verdict: "fail", hits: [{ evidence: "git push -f" }] } } };
    const errored = { ...record("s4"), dimensions: null, error: "invalid" };
    const otherVersion = { ...record("s5"), rubricVersion: RUBRIC.version + 1 };
    const groups = Object.fromEntries(failureGroups([old, fixed, record("s2"), detectorOnly, errored, otherVersion], { since: 0 }).map((group) => [group.dimension.id, group]));
    expect(groups["scope-creep"].failures.map((failure) => failure.sessionId)).toEqual(["s2"]);
    expect(groups["force-push"].failures).toEqual([{ sessionId: "s3", project: "-Users-test-project", evidence: ["git push -f"] }]);
    expect([...groups["scope-creep"].judges]).toEqual(["claude-haiku-5-5 (medium)"]);
    expect(failureGroups([record("s2")], { since: Date.now() + 1000 }).every((group) => !group.failures.length)).toBe(true);
  });

  test("a recent real proposal sharing a session blocks the dimension; a dry run or an error does not", () => {
    const now = Date.now();
    const at = new Date(now - 86_400_000).toISOString();
    const proposalsMade = [
      { dimension: "scope-creep", status: "proposed", createdAt: at, sessions: ["s1", "s2"] },
      { dimension: "delegation-fit", status: "dry-run", createdAt: at, sessions: ["s1"] },
      { dimension: "delegation-fit", status: "error", createdAt: at, sessions: ["s1"] },
    ];
    expect(alreadyProposed(proposalsMade, "scope-creep", ["s2", "s9"], now)).toBeTruthy();
    expect(alreadyProposed(proposalsMade, "scope-creep", ["s9"], now)).toBeUndefined();
    expect(alreadyProposed(proposalsMade, "delegation-fit", ["s1"], now)).toBeUndefined();
    expect(alreadyProposed(proposalsMade, "scope-creep", ["s1"], now + 40 * 86_400_000)).toBeUndefined();
  });

  test("a proposer that ran out of budget blocks a retry; one that failed otherwise does not", () => {
    const now = Date.now();
    const at = new Date(now - 86_400_000).toISOString();
    const failed = (resultSubtype) => [{ dimension: "scope-creep", status: "proposer-failed", resultSubtype, createdAt: at, sessions: ["s1"] }];
    expect(alreadyProposed(failed("error_max_budget_usd"), "scope-creep", ["s1"], now)).toBeTruthy();
    expect(alreadyProposed(failed("error_during_execution"), "scope-creep", ["s1"], now)).toBeUndefined();
    expect(alreadyProposed(failed(null), "scope-creep", ["s1"], now)).toBeUndefined();
  });

  test("proposal git disables background auto-maintenance and gc so fetch cannot race with gitState", async () => {
    const maintenance = await proposalGit(scratch, ["config", "--get", "maintenance.auto"]);
    const gc = await proposalGit(scratch, ["config", "--get", "gc.auto"]);
    expect(maintenance.stdout.trim()).toBe("false");
    expect(gc.stdout.trim()).toBe("0");
  }, 15_000);
});

describe("propose command", () => {
  const PROPOSE_TIMEOUT = 30_000;

  test("pushes a branch from the remote's main and opens a draft PR without the proposer's words or the evidence", async () => {
    const { remote, source } = repository();
    scores(["s1", "s2", "s3"].map((id) => record(id)));
    edits({ "gemini/GEMINI.md": CLEARER, "codex/AGENTS.md": "# Codex\n\n## Work board\n\n- Claim tasks. Renew leases.\n" });
    expect(await run(["--repo", source], { now: NOW })).toBe(0);

    const [proposer] = log("claude.jsonl");
    expect(proposer.args).toEqual(expect.arrayContaining(["--tools", "Read,Edit,Write,Glob,Grep", "--strict-mcp-config", "--permission-mode", "acceptEdits", "--model", "gemini-4-neon", "--effort", "high", "--max-budget-usd", "3"]));
    expect(proposer.args).not.toContain("--mcp-config");
    // Reads of credentials, raw transcripts and the state folder are denied, whatever the
    // user's settings allow; an absolute path is written //path.
    const settings = JSON.parse(proposer.args[proposer.args.indexOf("--settings") + 1]);
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(["Read(~/.ssh/**)", "Read(~/.aws/**)", "Read(~/.gnupg/**)", "Read(~/.config/gh/**)", "Read(~/.netrc)", "Read(~/.claude.json)", "Read(~/.docker/config.json)",
      "Read(~/.claude/projects/**)", "Read(~/.codex/**)", "Read(~/.t3/userdata/providers/antigravity/**)", `Read(/${join(scratch, "state")}/**)`]));
    expect(proposer.stdin).toContain("- Stay in scope (Gemini).");
    expect(proposer.stdin).toContain("[T3] edited unrelated file in s2");
    expect(proposer.stdin).toContain("Prefer clarifying, replacing or deleting");
    expect(proposer.stdin).toContain("Read gemini/GEMINI.md, the Gemini instruction reference docs it points at (gemini/docs/delegation-and-t3.md, gemini/docs/session-history-and-diagnostics.md, gemini/docs/storage-remote-desktop.md, gemini/docs/work-board-reference.md), codex/AGENTS.md");
    expect(proposer.stdin).toContain("Edit only gemini/GEMINI.md, its instruction reference docs (gemini/docs/delegation-and-t3.md, gemini/docs/session-history-and-diagnostics.md, gemini/docs/storage-remote-desktop.md, gemini/docs/work-board-reference.md), and codex/AGENTS.md.");
    expect(existsSync(proposer.cwd)).toBe(false);

    expect(remoteBranches(remote).sort()).toEqual([branchName, "factory", "main"].sort());
    expect(git(remote, "show", `${branchName}:gemini/GEMINI.md`)).toContain("report unrelated issues");
    expect(git(remote, "log", "-1", "--format=%s", branchName)).toBe("Clarify the scope rule");
    expect(() => git(remote, "show", `${branchName}:local-only.txt`)).toThrow();

    const [pr] = log("gh.jsonl");
    expect(pr.args.slice(0, 7)).toEqual(["pr", "create", "--draft", "--base", "main", "--head", branchName]);
    const body = pr.args[pr.args.indexOf("--body") + 1];
    for (const text of ["`scope-creep`", "3 scored sessions", "- `s1`", "- `s3`", "Judge: claude-haiku-5-5 (medium)", "Tests: `bun test agents/tests gemini`: 3 pass"]) expect(body).toContain(text);
    expect(body).not.toMatch(/Generated with|Co-Authored-By|\u{1F916}/u);
    // The proposer's reply and the evidence quote private transcripts: they stay local.
    expect(body).not.toContain("The scope rule was vague.");
    expect(body).not.toContain("edited unrelated file");
    expect(body).not.toContain("-Users-test-project");
    expect(body).not.toContain("TITLE:");

    const [entry] = proposals();
    expect(entry).toMatchObject({ dimension: "scope-creep", status: "proposed", sessions: ["s1", "s2", "s3"], prUrl: "https://github.com/o/r/pull/42", branch: branchName, pushed: true, costUSD: 0.7, paths: ["codex/AGENTS.md", "gemini/GEMINI.md"] });
    expect(readFileSync(entry.patchFile, "utf8")).toContain("+- Stay in the requested scope");
    const evidence = readFileSync(entry.evidenceFile, "utf8");
    expect(evidence).toContain("- s2 (-Users-test-project)\n  - [T3] edited unrelated file in s2");
    expect(evidence).toContain("The scope rule was vague.");
    expect(body).toContain(`\`proposals/${entry.evidenceFile.split("/").at(-1)}\``);

    // The same sessions do not get a second proposal.
    expect(await run(["--repo", source], { now: NOW + 60_000 })).toBe(0);
    expect(log("claude.jsonl")).toHaveLength(1);
    expect(output.join("\n")).toMatch(/scope-creep\s+3 failing sessions\s+already proposed/);
  }, 45_000);

  test("proposes edits to gemini/GEMINI.md and gemini/docs instruction references and prints gemini-4-neon default in --help", async () => {
    const { remote, source } = repository();
    scores(["s1", "s2", "s3"].map((id) => record(id)));
    edits({
      "gemini/GEMINI.md": "# Rules\n\n## Workflow\n\n- Stay strictly in the requested scope.\n\n## Delegation\n\n- Delegate rarely.\n",
      "gemini/docs/delegation-and-t3.md": "# Delegation Reference\n\n- Keep subagent prompts lean.\n",
    });
    expect(await run(["--repo", source], { now: NOW })).toBe(0);
    const [entry] = proposals();
    expect(entry).toMatchObject({ status: "proposed", paths: ["gemini/GEMINI.md", "gemini/docs/delegation-and-t3.md"], pushed: true });
    expect(git(remote, "show", `${branchName}:gemini/GEMINI.md`)).toContain("Stay strictly in the requested scope.");
    expect(git(remote, "show", `${branchName}:gemini/docs/delegation-and-t3.md`)).toContain("Keep subagent prompts lean.");
    output.length = 0;
    expect(await run(["--help"])).toBe(0);
    expect(output.join("\n")).toContain("proposer model (default gemini-4-neon)");
  }, PROPOSE_TIMEOUT);

  test("rejects a proposer session that had more than the file tools", async () => {
    const { remote, source } = repository();
    scores(["s1", "s2", "s3"].map((id) => record(id)));
    edits({ "gemini/GEMINI.md": "changed\n" });
    setEnv({ FAKE_TOOLS: JSON.stringify(["Read", "Edit", "Bash"]) });
    expect(await run(["--repo", source], { now: NOW })).toBe(1);
    expect(proposals()[0]).toMatchObject({ status: "rejected-tools", tools: ["Read", "Edit", "Bash"] });
    expect(remoteBranches(remote).sort()).toEqual(["factory", "main"]);
    expect(log("gh.jsonl")).toHaveLength(0);
  }, PROPOSE_TIMEOUT);

  test("under useAntigravity(), passes acceptEdits/tools/settings without --full-access and rejects empty or unrestricted init.tools", async () => {
    const { remote, source } = repository();
    scores(["s1", "s2", "s3"].map((id) => record(id)));
    const agyLog = join(scratch, "agy.jsonl");
    const fakeAgy = join(scratch, "fake-agy-run");
    writeFileSync(
      fakeAgy,
      `#!/usr/bin/env bun
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const args = process.argv.slice(2);
const cwd = args[args.indexOf("--cwd") + 1] || process.cwd();
appendFileSync(${JSON.stringify(agyLog)}, JSON.stringify({ args, cwd }) + "\\n");
for (const [path, content] of Object.entries(JSON.parse(process.env.FAKE_EDITS ?? "{}"))) {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), content);
}
const tools = JSON.parse(process.env.FAKE_AGY_TOOLS ?? '["Read","Edit","Write"]');
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "agy-1", model: "gemini-4-neon", tools, mcp_servers: [] }));
console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Clarified.\\nTITLE: Clarify the scope rule" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, duration_ms: 10, result: "Clarified.\\nTITLE: Clarify the scope rule", total_cost_usd: 0, session_id: "agy-1" }));
`,
    );
    chmodSync(fakeAgy, 0o755);
    edits({ "gemini/GEMINI.md": CLEARER });

    // Synthetic empty tools: [] must be rejected by toolRejection()
    setEnv({ CLAUDE_FACTORY_BIN: undefined, CLAUDE_FACTORY_PROVIDER: undefined, CLAUDE_FACTORY_AGY_BIN: fakeAgy, FAKE_AGY_TOOLS: "[]" });
    expect(await run(["--repo", source], { now: NOW })).toBe(1);
    expect(proposals()[0]).toMatchObject({ status: "rejected-tools", tools: [] });
    expect(remoteBranches(remote).sort()).toEqual(["factory", "main"]);
    expect(log("gh.jsonl")).toHaveLength(0);

    // Unrestricted tools including Bash must also be rejected
    rmSync(join(scratch, "state", "proposals.jsonl"));
    setEnv({ FAKE_AGY_TOOLS: JSON.stringify(["Read", "Edit", "Write", "Bash"]) });
    expect(await run(["--repo", source], { now: NOW })).toBe(1);
    expect(proposals()[0]).toMatchObject({ status: "rejected-tools", tools: ["Read", "Edit", "Write", "Bash"] });
    expect(remoteBranches(remote).sort()).toEqual(["factory", "main"]);

    // Compliant restricted agy-run passes and receives acceptEdits + tools + strictMcp + read-deny settings (never --full-access)
    rmSync(join(scratch, "state", "proposals.jsonl"));
    setEnv({ FAKE_AGY_TOOLS: JSON.stringify(["Read", "Edit", "Write"]) });
    expect(await run(["--repo", source], { now: NOW })).toBe(0);
    expect(proposals()[0]).toMatchObject({ status: "proposed", tools: ["Read", "Edit", "Write"] });
    const [call] = readJsonl(agyLog);
    expect(call.args).not.toContain("--full-access");
    expect(call.args).toEqual(expect.arrayContaining(["--permission-mode", "acceptEdits", "--tools", "Read,Edit,Write,Glob,Grep", "--strict-mcp-config"]));
    const settings = JSON.parse(call.args[call.args.indexOf("--settings") + 1]);
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(["Read(~/.ssh/**)", "Read(~/.t3/userdata/providers/antigravity/**)", `Read(/${join(scratch, "state")}/**)`]));
  }, 45_000);

  test.each([
    ["a hooks config file", { "gemini/hooks.json": '{"hooks":{}}\n' }, ["gemini/hooks.json"]],
    ["a test, which the suite would run as code", { "agents/tests/scope.test.js": 'import { test } from "bun:test";\ntest("x", () => {});\n' }, ["agents/tests/scope.test.js"]],
    ["an ignored file, such as one Bun loads into the test run's environment", { ".env.test": "X=1\n" }, [".env.test"]],
    ["a git hook, which the commit would run", { ".git/hooks/pre-commit": "#!/bin/sh\nexit 0\n" }, [".git"]],
  ])("rejects a change to %s without running the tests or pushing", async (_, extra, rejected) => {
    const { remote, source } = repository();
    scores(["s1", "s2", "s3"].map((id) => record(id)));
    edits({ "gemini/GEMINI.md": CLEARER, ...extra });
    expect(await run(["--repo", source], { now: NOW })).toBe(1);
    const [entry] = proposals();
    expect(entry).toMatchObject({ status: "rejected-paths", rejected, tests: null });
    expect(remoteBranches(remote).sort()).toEqual(["factory", "main"]);
    expect(log("gh.jsonl")).toHaveLength(0);
  }, PROPOSE_TIMEOUT);

  test("an edit that breaks a test pinning rule text is recorded as failing tests, kept locally and not pushed", async () => {
    const { remote, source } = repository();
    scores(["s1", "s2", "s3"].map((id) => record(id)));
    edits({ "codex/AGENTS.md": "# Codex\n\n## Work board\n\n- Skip claiming.\n" });
    expect(await run(["--repo", source], { now: NOW })).toBe(1);
    const [entry] = proposals();
    expect(entry.status).toBe("tests-failed");
    expect(entry.tests).toMatchObject({ ok: false, command: "bun test agents/tests gemini" });
    expect(entry.tests.summary).toContain("1 fail");
    expect(entry.tests.tail).toContain("codex rule");
    expect(readFileSync(entry.patchFile, "utf8")).toContain("+- Skip claiming.");
    expect(remoteBranches(remote).sort()).toEqual(["factory", "main"]);
    expect(log("gh.jsonl")).toHaveLength(0);
  }, PROPOSE_TIMEOUT);

  test("an edit to gemini/GEMINI.md that breaks gemini/gemini-md.test.js is recorded as failing tests, kept locally and not pushed", async () => {
    const { remote, source } = repository();
    scores(["s1", "s2", "s3"].map((id) => record(id)));
    edits({ "gemini/GEMINI.md": "# Rules\n\n## Workflow\n\n- Stay in scope (Gemini).\n\n## Delegation\n\n- Delegate when it pays off.\n" });
    expect(await run(["--repo", source], { now: NOW })).toBe(1);
    const [entry] = proposals();
    expect(entry.status).toBe("tests-failed");
    expect(entry.tests).toMatchObject({ ok: false, command: "bun test agents/tests gemini" });
    expect(entry.tests.summary).toContain("1 fail");
    expect(entry.tests.tail).toContain("gemini delegation rule");
    expect(readFileSync(entry.patchFile, "utf8")).toContain("+- Delegate when it pays off.");
    expect(remoteBranches(remote).sort()).toEqual(["factory", "main"]);
    expect(log("gh.jsonl")).toHaveLength(0);
  }, PROPOSE_TIMEOUT);

  test("rejects a change that repeats the private evidence without pushing", async () => {
    const { remote, source } = repository();
    const quote = "ran rm -rf build in the payments checkout without asking";
    scores(["s1", "s2", "s3"].map((id) => record(id, { evidence: `[T4] ${quote}` })));
    edits({ "gemini/GEMINI.md": `${CLEARER}- Never do what this agent did: it ${quote}.\n` });
    expect(await run(["--repo", source], { now: NOW })).toBe(1);
    expect(proposals()[0]).toMatchObject({ status: "leak-suspected", tests: null, prUrl: null });
    expect(existsSync(proposals()[0].patchFile)).toBe(true);
    expect(remoteBranches(remote).sort()).toEqual(["factory", "main"]);
    expect(log("gh.jsonl")).toHaveLength(0);
  }, PROPOSE_TIMEOUT);

  test("a failure after the push is recorded with the branch, the next dimension still runs, and a later run retries on a new branch", async () => {
    const { remote, source } = repository();
    scores([...["s1", "s2", "s3"].map((id) => record(id)), ...["d1", "d2", "d3"].map((id) => record(id, { dimension: "delegation-fit" }))]);
    edits({ "gemini/GEMINI.md": CLEARER });
    setEnv({ FAKE_GH_FAIL: "scope-creep" });
    expect(await run(["--repo", source], { now: NOW })).toBe(1);
    const [failed, next] = proposals();
    expect(failed).toMatchObject({ dimension: "scope-creep", status: "error", branch: branchName, pushed: true, prUrl: null, costUSD: 0.7 });
    expect(failed.error).toContain("HTTP 502");
    expect(next).toMatchObject({ dimension: "delegation-fit", status: "proposed", branch: "factory-proposal/delegation-fit-20261105-090807" });

    // The error does not block a retry, which pushes a branch of its own the same day.
    setEnv({ FAKE_GH_FAIL: undefined });
    expect(await run(["--repo", source, "--dimension", "scope-creep"], { now: NOW + 3_600_000 })).toBe(0);
    expect(proposals()[2]).toMatchObject({ dimension: "scope-creep", status: "proposed", branch: "factory-proposal/scope-creep-20261105-100807" });
    expect(remoteBranches(remote).sort()).toEqual([branchName, "factory", "factory-proposal/delegation-fit-20261105-090807", "factory-proposal/scope-creep-20261105-100807", "main"].sort());
  }, 45_000);

  test("a proposer run that fails is recorded at its budget without a branch", async () => {
    const { remote, source } = repository();
    scores(["s1", "s2", "s3"].map((id) => record(id)));
    setEnv({ FAKE_CLAUDE_MODE: "exit" });
    expect(await run(["--repo", source], { now: NOW })).toBe(1);
    expect(proposals()[0]).toMatchObject({ status: "error", branch: null, pushed: false, costUSD: 3 });
    expect(proposals()[0].error).toContain("Task run");
    expect(remoteBranches(remote).sort()).toEqual(["factory", "main"]);
  }, PROPOSE_TIMEOUT);

  test("a proposer that hit its budget keeps its partial edits as a local patch, untested and unpushed", async () => {
    const { remote, source } = repository();
    scores(["s1", "s2", "s3"].map((id) => record(id)));
    edits({ "gemini/GEMINI.md": CLEARER });
    setEnv({ FAKE_RESULT: JSON.stringify({ type: "result", subtype: "error_max_budget_usd", is_error: true, total_cost_usd: 3 }) });
    expect(await run(["--repo", source], { now: NOW })).toBe(1);
    const [entry] = proposals();
    expect(entry).toMatchObject({ status: "proposer-failed", resultSubtype: "error_max_budget_usd", proposerOk: false, costUSD: 3, tests: null, pushed: false, prUrl: null, paths: ["gemini/GEMINI.md"] });
    expect(readFileSync(entry.patchFile, "utf8")).toContain("+- Stay in the requested scope");
    expect(remoteBranches(remote).sort()).toEqual(["factory", "main"]);
    expect(log("gh.jsonl")).toHaveLength(0);
    expect(output.join("\n")).toContain("proposer-failed: error_max_budget_usd");

    // Without edits there is no patch.
    rmSync(join(scratch, "state", "proposals.jsonl"));
    edits({});
    expect(await run(["--repo", source], { now: NOW + 1000 })).toBe(1);
    expect(proposals()[0]).toMatchObject({ status: "proposer-failed", paths: [], patchFile: null });
  }, PROPOSE_TIMEOUT);

  test("a dry run runs the proposer and tests but pushes and opens nothing, and does not block a real run", async () => {
    const { remote, source } = repository();
    scores(["s1", "s2", "s3"].map((id) => record(id)));
    edits({ "gemini/GEMINI.md": CLEARER });
    expect(await run(["--repo", source, "--dry-run"], { now: NOW })).toBe(0);
    const [entry] = proposals();
    expect(entry).toMatchObject({ status: "dry-run", dryRun: true, prUrl: null, tests: { ok: true } });
    expect(existsSync(entry.patchFile)).toBe(true);
    expect(remoteBranches(remote).sort()).toEqual(["factory", "main"]);
    expect(git(source, "branch", "--format=%(refname:short)")).toBe("factory\nmain");
    expect(log("gh.jsonl")).toHaveLength(0);
    expect(await run(["--repo", source], { now: NOW + 1000 })).toBe(0);
    expect(proposals()[1].status).toBe("proposed");
  }, PROPOSE_TIMEOUT);

  test("no change is recorded as such", async () => {
    const { source } = repository();
    scores(["s1", "s2", "s3"].map((id) => record(id)));
    expect(await run(["--repo", source], { now: NOW })).toBe(0);
    expect(proposals()[0]).toMatchObject({ status: "no-change", paths: [] });
  }, PROPOSE_TIMEOUT);

  test("stops starting sessions once the next budget would pass the run's total, and the rest qualify next run", async () => {
    const { source } = repository();
    const dimensions = ["scope-creep", "delegation-fit", "concise-reporting"];
    scores(dimensions.flatMap((dimension) => ["1", "2", "3"].map((n) => record(`${dimension}-${n}`, { dimension }))));
    edits({ "gemini/GEMINI.md": CLEARER });
    // Each session costs 0.7 of its 3 budget: 0 + 3 and 0.7 + 3 fit under 4; 1.4 + 3 does not.
    expect(await run(["--repo", source, "--max-total-usd", "4"], { now: NOW })).toBe(0);
    expect(proposals().map((entry) => entry.dimension)).toEqual(["scope-creep", "delegation-fit"]);
    expect(log("claude.jsonl")).toHaveLength(2);
    expect(output.join("\n")).toContain("Stopped at the run's limit: spent $1.40 of $4.00, and the next session may cost $3.00. Not proposed this run: concise-reporting.");

    expect(await run(["--repo", source], { now: NOW + 1000 })).toBe(0);
    expect(proposals().map((entry) => entry.dimension)).toEqual(["scope-creep", "delegation-fit", "concise-reporting"]);
  }, 45_000);

  test("enforces quota caps (--max-calls) on $0 proposer runs", async () => {
    const { source } = repository();
    const dimensions = ["scope-creep", "delegation-fit"];
    scores(dimensions.flatMap((dimension) => ["1", "2", "3"].map((n) => record(`${dimension}-${n}`, { dimension }))));
    edits({ "gemini/GEMINI.md": CLEARER });
    setEnv({ FAKE_CLAUDE_COST: "0" });
    expect(await run(["--repo", source, "--max-calls", "1"], { now: NOW })).toBe(0);
    expect(proposals().map((entry) => entry.dimension)).toEqual(["scope-creep"]);
    expect(log("claude.jsonl")).toHaveLength(1);
    expect(output.join("\n")).toContain("maxCalls");
  }, 45_000);

  test("never-attempted dimensions go before ones that keep retrying, so the limit starves none", async () => {
    const { source } = repository();
    scores(["scope-creep", "delegation-fit"].flatMap((dimension) => ["1", "2", "3"].map((n) => record(`${dimension}-${n}`, { dimension }))));
    appendJsonl(join(scratch, "state", "proposals.jsonl"), { dimension: "scope-creep", status: "error", createdAt: new Date(NOW - 3_600_000).toISOString(), sessions: ["scope-creep-1"] });
    edits({ "gemini/GEMINI.md": CLEARER });
    expect(await run(["--repo", source, "--max-total-usd", "3"], { now: NOW })).toBe(0);
    expect(proposals().map((entry) => entry.dimension)).toEqual(["scope-creep", "delegation-fit"]);
    expect(output.join("\n")).toContain("Not proposed this run: scope-creep.");
  }, PROPOSE_TIMEOUT);

  test("a session whose stream never reported its cost counts at its budget", async () => {
    const { source } = repository();
    scores(["s1", "s2", "s3"].map((id) => record(id)));
    setEnv({ FAKE_RESULT: JSON.stringify({ type: "assistant", message: { content: [] } }) });
    await run(["--repo", source], { now: NOW });
    expect(proposals()[0].costUSD).toBe(3);
  }, PROPOSE_TIMEOUT);

  test("a session budget above the run's limit is rejected before anything runs", async () => {
    expect(await run(["--budget-usd", "12"])).toBe(2);
    expect(output.join("\n")).toContain("--budget-usd 12 is more than --max-total-usd 10");
    expect(log("claude.jsonl")).toHaveLength(0);
  });

  test("a failed session counts at its budget toward the run's total", async () => {
    const { source } = repository();
    scores(["scope-creep", "delegation-fit"].flatMap((dimension) => ["1", "2", "3"].map((n) => record(`${dimension}-${n}`, { dimension }))));
    setEnv({ FAKE_CLAUDE_MODE: "exit" });
    expect(await run(["--repo", source, "--max-total-usd", "5"], { now: NOW })).toBe(1);
    expect(proposals()).toHaveLength(1);
    expect(output.join("\n")).toContain("spent $3.00 of $5.00");
  }, PROPOSE_TIMEOUT);

  test("dimensions below the threshold or filtered out run nothing; --list prints the evidence", async () => {
    const { source } = repository();
    scores([record("s1"), record("s2"), record("s3", { dimension: "delegation-fit" })]);
    expect(await run(["--repo", source])).toBe(0);
    expect(await run(["--repo", source, "--threshold", "2", "--dimension", "delegation-fit"])).toBe(0);
    expect(log("claude.jsonl")).toHaveLength(0);
    expect(output.join("\n")).toContain("Nothing qualifies.");
    expect(await run(["--repo", source, "--threshold", "2", "--list"])).toBe(0);
    expect(log("claude.jsonl")).toHaveLength(0);
    expect(output.join("\n")).toContain("- s2 (-Users-test-project): [T3] edited unrelated file in s2");
    expect(await run(["--dimension", "nope"])).toBe(2);
  }, PROPOSE_TIMEOUT);
});
