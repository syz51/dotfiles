// agents/bin/no-session-env: runs a command without the parent session's
// variables and keeps the rest of the environment.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { detectSession, SESSION_VARIABLE, sessionVariables } from "../bin/session-env.js";
import { childEnv } from "./lib/process.js";

const COMMAND = join(import.meta.dir, "..", "bin", "no-session-env");
const PATH = `${dirname(process.execPath)}:/usr/bin:/bin`;

const root = mkdtempSync(join(tmpdir(), "no-session-env-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// The variables a T3 Code session put in its Bash tool's environment (Claude Code 2.1.322),
// with made-up values, and names the pattern must leave alone.
const SESSION = {
  CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "t3-code", CLAUDE_CODE_CHILD_SESSION: "1", CLAUDE_EFFORT: "high",
  CLAUDE_CODE_SESSION_ID: "session", CLAUDE_CODE_SESSION_ATTENDED: "1", CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/socket",
  CLAUDE_CODE_MESSAGING_TOKEN: "token", CLAUDE_CODE_EXECPATH: "/bin/claude", CLAUDE_PID: "1",
  CLAUDE_AGENT_SDK_VERSION: "0.0.0", AI_AGENT: "claude-code", T3CODE_THREAD_ID: "thread", T3CODE_CLI_PATH: "/bin/t3",
  T3CODE_DESKTOP_HOST_SCOPE: "scope",
  T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:1234/mcp", T3_ACP_MCP_AUTHORIZATION: "Bearer token",
  T3_ACP_MCP_ENTRYPOINT: "/app/index.cjs", T3_ACP_MCP_NODE: "/bin/node",
  AGY_RUN_ACTIVE: "1",
  ANTIGRAVITY_CONVERSATION_ID: "conv-123",
  BOARD_RUN_ID: "run-123",
  BOARD_SESSION_ID: "board-sess-123",
};
const KEPT = {
  PATH, HOME: "/home/someone", USER: "someone", LOGNAME: "someone", SHELL: "/bin/zsh", TERM: "xterm-256color", LANG: "en_US.UTF-8",
  ANTHROPIC_API_KEY: "kept", NOT_CLAUDE_X: "kept", CLAUDE: "kept", AI_AGENTS: "kept", T3CODE: "kept", T3_ACP_MCP: "kept",
  AGY_RUN_POLICY_FILE: "/tmp/policy.json", AGY_RUN_ACTIVE_EXTRA: "kept",
  BOARD_HOME: "/tmp/board",
  SPACED: "a b  c", MULTILINE: "line 1\nCLAUDECODE=1\nline 3",
};

// Variables the system adds on its own: /bin/sh, which runs the script, exports PWD and
// SHLVL, and macOS adds __CF_USER_TEXT_ENCODING to every process.
const ADDED = ["PWD", "SHLVL", "__CF_USER_TEXT_ENCODING"];

// The environment a command sees through no-session-env, read with `env -0` so values
// may hold newlines.
function seenEnv(env, { command = COMMAND, cwd, args = [] } = {}) {
  const run = spawnSync(command, [...args, "env", "-0"], { env, cwd, encoding: "utf8" });
  expect(run.status).toBe(0);
  const seen = Object.fromEntries(run.stdout.split("\0").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  for (const name of ADDED) delete seen[name];
  return seen;
}

test("removes every session variable and keeps the rest unchanged", () => {
  expect(seenEnv({ ...KEPT, ...SESSION })).toEqual(KEPT);
});

test("passes the environment through unchanged outside a session", () => {
  expect(seenEnv(KEPT)).toEqual(KEPT);
});

test("works through a link in another folder, as installed in ~/.local/bin", () => {
  const bin = join(root, "bin");
  mkdirSync(bin);
  symlinkSync(COMMAND, join(bin, "no-session-env"));
  expect(seenEnv({ ...KEPT, ...SESSION }, { command: join(bin, "no-session-env") })).toEqual(KEPT);
});

test("a caller's bunfig.toml preload and .env do not change the list", () => {
  const project = join(root, "project");
  mkdirSync(project);
  writeFileSync(join(project, "preload.js"), 'console.log("HOME PATH");\n');
  writeFileSync(join(project, "bunfig.toml"), 'preload = ["./preload.js"]\n');
  writeFileSync(join(project, ".env"), "CLAUDE_FROM_DOTENV=1\n");
  expect(seenEnv({ ...KEPT, ...SESSION }, { cwd: project })).toEqual(KEPT);
});

test("variables given as NAME=value before the command are put back", () => {
  const seen = seenEnv({ ...KEPT, ...SESSION }, { args: ["CLAUDE_CONFIG_DIR=/cfg"] });
  expect(seen).toEqual({ ...KEPT, CLAUDE_CONFIG_DIR: "/cfg" });
});

test("without arguments prints the cleaned environment", () => {
  const run = spawnSync(COMMAND, [], { env: { ...KEPT, ...SESSION }, encoding: "utf8" });
  expect(run.status).toBe(0);
  expect(run.stdout).toContain("HOME=/home/someone\n");
  expect(run.stdout).toContain("AGY_RUN_POLICY_FILE=/tmp/policy.json\n");
  expect(run.stdout).toContain("BOARD_HOME=/tmp/board\n");
  expect(run.stdout).not.toMatch(/^(?:CLAUDE_CODE_SESSION_ID|T3CODE_THREAD_ID|T3CODE_DESKTOP_HOST_SCOPE|T3_ACP_MCP_ENDPOINT|T3_ACP_MCP_NODE|AI_AGENT|AGY_RUN_ACTIVE|ANTIGRAVITY_CONVERSATION_ID|BOARD_RUN_ID|BOARD_SESSION_ID)=/m);
});

test("passes arguments and exit status through and replaces itself with the command", () => {
  const run = spawnSync(COMMAND, ["sh", "-c", 'printf "%s|" "$@" "$$"; exit 7', "sh", "two words", "", "-u"], { env: { ...KEPT, ...SESSION }, encoding: "utf8" });
  expect(run.status).toBe(7);
  expect(run.stdout).toBe(`two words||-u|${run.pid}|`);
});

test("fails when bun is missing instead of running the command with the session's variables", () => {
  const run = spawnSync(COMMAND, ["sh", "-c", "echo ran"], { env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent", CLAUDECODE: "1" }, encoding: "utf8" });
  expect(run.status).not.toBe(0);
  expect(run.stdout).toBe("");
});

test("the command and the test harness remove the same variables", () => {
  const env = { ...KEPT, ...SESSION };
  expect(sessionVariables(env).sort()).toEqual(Object.keys(SESSION).sort());
  expect(Object.keys(childEnv(env)).filter((name) => SESSION_VARIABLE.test(name))).toEqual([]);
  expect(childEnv(env)).toEqual({ ...KEPT, AGENT_BOARD_HOOKS: "off" });
});

test("strips exact AGY_RUN_ACTIVE while keeping AGY_RUN_POLICY_FILE and other AGY_RUN_* variables", () => {
  const env = {
    ...KEPT,
    AGY_RUN_ACTIVE: "1",
    AGY_RUN_POLICY_FILE: "/tmp/agy-policy.json",
    AGY_RUN_ACTIVE_EXTRA: "kept",
  };
  expect(SESSION_VARIABLE.test("AGY_RUN_ACTIVE")).toBe(true);
  expect(SESSION_VARIABLE.test("AGY_RUN_POLICY_FILE")).toBe(false);
  expect(SESSION_VARIABLE.test("AGY_RUN_ACTIVE_EXTRA")).toBe(false);
  expect(sessionVariables(env)).toEqual(["AGY_RUN_ACTIVE"]);
  expect(seenEnv(env)).toEqual({
    ...KEPT,
    AGY_RUN_POLICY_FILE: "/tmp/agy-policy.json",
    AGY_RUN_ACTIVE_EXTRA: "kept",
  });
  expect(childEnv(env)).toEqual({
    ...KEPT,
    AGY_RUN_POLICY_FILE: "/tmp/agy-policy.json",
    AGY_RUN_ACTIVE_EXTRA: "kept",
    AGENT_BOARD_HOOKS: "off",
  });
});

test("strips T3_ACP_MCP_* and T3CODE_* variables while keeping T3_ACP_MCP", () => {
  const env = {
    ...KEPT,
    T3CODE_DESKTOP_HOST_SCOPE: "scope",
    T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:4321/mcp",
    T3_ACP_MCP_AUTHORIZATION: "Bearer secret",
    T3_ACP_MCP_ENTRYPOINT: "/app/t3.cjs",
    T3_ACP_MCP_NODE: "/usr/local/bin/node",
    T3_ACP_MCP_CALL: "/app/acp-mcp-call",
  };
  for (const name of [
    "T3CODE_DESKTOP_HOST_SCOPE",
    "T3_ACP_MCP_ENDPOINT",
    "T3_ACP_MCP_AUTHORIZATION",
    "T3_ACP_MCP_ENTRYPOINT",
    "T3_ACP_MCP_NODE",
    "T3_ACP_MCP_CALL",
  ]) {
    expect(SESSION_VARIABLE.test(name)).toBe(true);
  }
  expect(SESSION_VARIABLE.test("T3_ACP_MCP")).toBe(false);
  expect(sessionVariables(env).sort()).toEqual([
    "T3CODE_DESKTOP_HOST_SCOPE",
    "T3_ACP_MCP_AUTHORIZATION",
    "T3_ACP_MCP_CALL",
    "T3_ACP_MCP_ENDPOINT",
    "T3_ACP_MCP_ENTRYPOINT",
    "T3_ACP_MCP_NODE",
  ]);
  expect(seenEnv(env)).toEqual(KEPT);
  expect(childEnv(env)).toEqual({ ...KEPT, AGENT_BOARD_HOOKS: "off" });
});

test("strips Orca and Herdr cockpit session variables while leaving unrelated vars untouched", () => {
  const env = {
    ...KEPT,
    ORCA_AGENT_SESSION_ID: "orca-sess-1",
    ORCA_STRUCTURED_SESSION: "1",
    ORCA_ENVIRONMENT: "mac-air",
    ORCA_PAIRING_CODE: "123456",
    ORCA_UNRELATED: "kept",
    HERDR_SESSION_ID: "herdr-sess-1",
    HERDR_THREAD_ID: "herdr-thread-1",
    HERDR: "kept",
  };
  for (const name of [
    "ORCA_AGENT_SESSION_ID",
    "ORCA_STRUCTURED_SESSION",
    "ORCA_ENVIRONMENT",
    "ORCA_PAIRING_CODE",
    "HERDR_SESSION_ID",
    "HERDR_THREAD_ID",
  ]) {
    expect(SESSION_VARIABLE.test(name)).toBe(true);
  }
  expect(SESSION_VARIABLE.test("ORCA_UNRELATED")).toBe(false);
  expect(SESSION_VARIABLE.test("HERDR")).toBe(false);
  expect(seenEnv(env)).toEqual({ ...KEPT, ORCA_UNRELATED: "kept", HERDR: "kept" });
});

test("strips Antigravity and agent-board session variables while keeping BOARD_HOME and non-matching names", () => {
  const keptExtra = {
    BOARD_HOME: "/tmp/board-home",
    BOARD_API_URL: "http://127.0.0.1:8787",
    ANTIGRAVITY_CONVERSATION_ID_EXTRA: "kept",
    BOARD_RUN_ID_EXTRA: "kept",
    BOARD_SESSION_ID_EXTRA: "kept",
  };
  const env = {
    ...KEPT,
    ...keptExtra,
    ANTIGRAVITY_CONVERSATION_ID: "conv-parent",
    BOARD_RUN_ID: "run-parent",
    BOARD_SESSION_ID: "sess-parent",
  };
  for (const name of ["ANTIGRAVITY_CONVERSATION_ID", "BOARD_RUN_ID", "BOARD_SESSION_ID"]) {
    expect(SESSION_VARIABLE.test(name)).toBe(true);
  }
  for (const name of Object.keys(keptExtra)) {
    expect(SESSION_VARIABLE.test(name)).toBe(false);
  }
  expect(sessionVariables(env).sort()).toEqual([
    "ANTIGRAVITY_CONVERSATION_ID",
    "BOARD_RUN_ID",
    "BOARD_SESSION_ID",
  ]);
  expect(seenEnv(env)).toEqual({ ...KEPT, ...keptExtra });
  expect(childEnv(env)).toEqual({ ...KEPT, ...keptExtra, AGENT_BOARD_HOOKS: "off" });
});

test("detectSession normalizes T3, Orca, Herdr, Claude, agy-run, and board sessions", () => {
  expect(detectSession({})).toEqual({
    cockpit: null,
    sessionId: null,
    sessionIds: [],
    runId: null,
    environment: null,
    headless: false,
    structured: false,
    hasSession: false,
  });

  expect(
    detectSession({
      ORCA_AGENT_SESSION_ID: "orca-123",
      ORCA_STRUCTURED_SESSION: "true",
      ORCA_ENVIRONMENT: "pro",
      BOARD_RUN_ID: "run-abc",
    }),
  ).toEqual({
    cockpit: "orca",
    sessionId: "orca-123",
    sessionIds: ["orca-123"],
    runId: "run-abc",
    environment: "pro",
    headless: false,
    structured: true,
    hasSession: true,
  });

  expect(detectSession({ HERDR_SESSION_ID: "herdr-1", HERDR_ENVIRONMENT: "vps" })).toMatchObject({
    cockpit: "herdr",
    sessionId: "herdr-1",
    sessionIds: ["herdr-1"],
    environment: "vps",
    hasSession: true,
  });

  expect(
    detectSession(
      { T3CODE_THREAD_ID: "t3-1", ANTIGRAVITY_CONVERSATION_ID: "conv-1" },
      { threadId: "t3-1", conversationId: "conv-2" },
    ),
  ).toMatchObject({
    cockpit: "t3",
    sessionId: "t3-1",
    sessionIds: ["t3-1", "conv-2", "conv-1"],
    hasSession: true,
  });

  expect(detectSession({ AGY_RUN_ACTIVE: "1", T3CODE_THREAD_ID: "t3-1" })).toMatchObject({
    cockpit: "agy-run",
    headless: true,
  });

  expect(detectSession({ BOARD_RUN_ID: "run-only" })).toMatchObject({
    cockpit: "board",
    runId: "run-only",
    hasSession: true,
  });
});
