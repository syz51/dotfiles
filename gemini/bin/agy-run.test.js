import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildAgyCliSettings,
  buildAgyPolicy,
  evaluateToolCall,
  isMcpToolAllowed,
  loadMcpConfigObject,
  resolveRealPath,
  runLifecycleHooks,
  UNRESTRICTED_CLAUDE_TOOLS,
} from "./agy-run-policy.js";
import {
  AGY_TIMEOUT_EXIT_CODE,
  AgyTimeoutError,
  createMinimalGeminiHome,
  extractJsonFromText,
  isSafeConversationId,
  readPersistedTranscriptTelemetry,
  runAgyPrompt,
  shouldIsolateGeminiConfig,
  verifyAgySignedIn,
} from "./agy-run.js";
import { detectSession } from "../../agents/bin/session-env.js";

const AGY_RUN = join(import.meta.dir, "agy-run.js");
const POLICY_HOOK = join(import.meta.dir, "agy-run-policy.js");
const REPO_HOOKS_JSON = join(import.meta.dir, "..", "hooks.json");

// Generous budget for timeout tests that must let auth preflight + fake-agy startup emit
// init/partial events before the timeout fires under parallel `bun test` CPU contention
// (while staying well below fake-agy's hangMs: 10_000).
const POST_INIT_TIMEOUT_MS = 2000;

let scratch;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "agy-run-test-")));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function createTestHome(name = "home") {
  const home = join(scratch, name);
  mkdirSync(join(home, ".gemini", "config"), { recursive: true });
  writeFileSync(join(home, ".gemini", "config", "hooks.json"), readFileSync(REPO_HOOKS_JSON, "utf8"));
  return home;
}

function createFakeAgyCli(behavior = {}) {
  const logFile = join(scratch, "cli-log.json");
  const authLogFile = join(scratch, "auth-log.json");
  const bin = join(scratch, "fake-agy");
  writeFileSync(
    bin,
    `#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const behavior = ${JSON.stringify(behavior)};
const args = process.argv.slice(2);
const symlinkInfo = (p) => {
  if (!p || !existsSync(p)) return null;
  const st = lstatSync(p);
  return st.isSymbolicLink() ? { symlink: true, target: readlinkSync(p) } : { symlink: false };
};

if (args[0] === "login" && args[1] === "--status") {
  const childHome = process.env.HOME || null;
  const authLog = {
    args,
    cwd: process.cwd(),
    HOME: childHome,
    allEnv: { ...process.env },
    keychains: childHome ? symlinkInfo(join(childHome, "Library", "Keychains")) : null,
    securityPlist: childHome ? symlinkInfo(join(childHome, "Library", "Preferences", "com.apple.security.plist")) : null,
  };
  writeFileSync(${JSON.stringify(authLogFile)}, JSON.stringify(authLog, null, 2));
  if (behavior.authStatus?.hangMs) {
    await new Promise((res) => setTimeout(res, behavior.authStatus.hangMs));
  }
  if (behavior.authStatus && behavior.authStatus.exitCode !== 0) {
    if (behavior.authStatus.stderr) process.stderr.write(behavior.authStatus.stderr + "\\n");
    if (behavior.authStatus.stdout) process.stdout.write(behavior.authStatus.stdout + "\\n");
    process.exit(behavior.authStatus.exitCode ?? 1);
  }
  process.stdout.write("Signed in as test@example.com (Google OAuth).\\n");
  process.exit(0);
}

const flagVal = (name) => {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : null;
};

const settingsPath = flagVal("--settings");
const schemaPath = flagVal("--json-schema");
const policyPath = process.env.AGY_RUN_POLICY_FILE || null;
const childHome = process.env.HOME || null;
const geminiDir = childHome ? join(childHome, ".gemini") : null;
const configDir = geminiDir ? join(geminiDir, "config") : null;
const mcpPath = configDir ? join(configDir, "mcp_config.json") : null;
const hooksPath = configDir ? join(configDir, "hooks.json") : null;
const cliDirPath = geminiDir ? join(geminiDir, "antigravity-cli") : null;
const unifiedPath = geminiDir ? join(geminiDir, "antigravity-unified-session") : null;
const keychainsPath = childHome ? join(childHome, "Library", "Keychains") : null;
const securityPlistPath = childHome ? join(childHome, "Library", "Preferences", "com.apple.security.plist") : null;

const log = {
  args,
  cwd: process.cwd(),
  env: {
    HOME: childHome,
    AGENT_BOARD_HOOKS: process.env.AGENT_BOARD_HOOKS ?? null,
    AGY_RUN_ACTIVE: process.env.AGY_RUN_ACTIVE ?? null,
    AGY_RUN_POLICY_FILE: policyPath,
    AGY_ACP_FORCE_FILE_STORAGE: process.env.AGY_ACP_FORCE_FILE_STORAGE ?? null,
    GEMINI_HOME: process.env.GEMINI_HOME ?? null,
    SSH_CONNECTION: process.env.SSH_CONNECTION ?? null,
  },
  allEnv: { ...process.env },
  geminiConfig: configDir
    ? {
        mcpConfig: mcpPath && existsSync(mcpPath) ? JSON.parse(readFileSync(mcpPath, "utf8")) : null,
        hooksJson: hooksPath && existsSync(hooksPath) ? JSON.parse(readFileSync(hooksPath, "utf8")) : null,
        hasGeminiMd: existsSync(join(configDir, "GEMINI.md")),
        hasSkillsDir: existsSync(join(configDir, "skills")),
        cliDir: symlinkInfo(cliDirPath),
        unifiedSession: symlinkInfo(unifiedPath),
        libraryKeychains: symlinkInfo(keychainsPath),
        securityPlist: symlinkInfo(securityPlistPath),
      }
    : null,
  cliSettings: settingsPath && existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : null,
  schema: schemaPath && existsSync(schemaPath) ? JSON.parse(readFileSync(schemaPath, "utf8")) : null,
  policy: policyPath && existsSync(policyPath) ? JSON.parse(readFileSync(policyPath, "utf8")) : null,
  policyExists: Boolean(policyPath && existsSync(policyPath)),
  hookResults: [],
  generatedHookResults: [],
  stdinMessages: [],
};

if (policyPath && Array.isArray(behavior.hookChecks)) {
  for (const payload of behavior.hookChecks) {
    const res = spawnSync(process.execPath, [${JSON.stringify(POLICY_HOOK)}, "--policy", policyPath], {
      cwd: process.cwd(),
      input: JSON.stringify(payload),
      encoding: "utf8",
    });
    log.hookResults.push({
      tool: payload.toolCall?.name ?? null,
      path: payload.toolCall?.args?.Path ?? payload.toolCall?.args?.AbsolutePath ?? null,
      status: res.status,
      output: res.stdout.trim() ? JSON.parse(res.stdout.trim()) : null,
    });
  }
}

if (Array.isArray(behavior.generatedHookChecks) && log.geminiConfig?.hooksJson) {
  const hookCmd = log.geminiConfig.hooksJson["agy-run-policy"]?.PreToolUse?.[0]?.hooks?.[0]?.command;
  for (const item of behavior.generatedHookChecks) {
    const resolvedPayload = JSON.parse(
      JSON.stringify(item.payload ?? item).replaceAll("__CHILD_HOME__", childHome ?? ""),
    );
    const hookEnv = item.clearPolicyEnv ? { ...process.env, AGY_RUN_POLICY_FILE: "" } : process.env;
    const res = spawnSync("/bin/sh", ["-c", hookCmd], {
      cwd: process.cwd(),
      input: JSON.stringify(resolvedPayload),
      encoding: "utf8",
      env: hookEnv,
    });
    log.generatedHookResults.push({
      tool: resolvedPayload.toolCall?.name ?? null,
      path: resolvedPayload.toolCall?.args?.Path ?? resolvedPayload.toolCall?.args?.AbsolutePath ?? null,
      clearPolicyEnv: Boolean(item.clearPolicyEnv),
      status: res.status,
      stderr: res.stderr,
      output: res.stdout.trim() ? JSON.parse(res.stdout.trim()) : null,
    });
  }
}

const rawStdin = await Bun.stdin.text();
for (const line of rawStdin.split("\\n")) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  log.stdinMessages.push(JSON.parse(trimmed));
}

if (behavior.checkAttachmentExists) {
  const msg = log.stdinMessages[0]?.message?.content ?? "";
  const match = /inspect ([^\\s]+\\.png) using view_file/.exec(msg);
  log.attachmentExists = Boolean(match && existsSync(match[1]));
  log.attachmentPath = match ? match[1] : null;
}

writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(log, null, 2));

const convId = behavior.conversationId ?? "conv-test-1";
if (behavior.persistBrain && childHome) {
  const brainLogs = join(childHome, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");
  mkdirSync(brainLogs, { recursive: true });
  const records = [
    { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-25T00:00:00Z", content: "hi" },
    ...(Array.isArray(behavior.transcriptRecords) ? behavior.transcriptRecords : []),
  ];
  writeFileSync(
    join(brainLogs, "transcript.jsonl"),
    records.map((r) => JSON.stringify(r)).join("\\n") + "\\n",
  );
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
if (behavior.hangBeforeInitMs) {
  await new Promise((res) => setTimeout(res, behavior.hangBeforeInitMs));
}
send({
  event: "init",
  conversation_id: convId,
  init: { model: flagVal("--model") || "gemini-4-neon", cwd: process.cwd(), permission_mode: "strict" },
});

if (Array.isArray(behavior.stepsBeforeHang)) {
  for (const step of behavior.stepsBeforeHang) {
    send({ event: "step_update", step_update: { conversation_id: convId, ...step } });
  }
}

if (behavior.hangMs) {
  await new Promise((res) => setTimeout(res, behavior.hangMs));
}

if (Array.isArray(behavior.steps)) {
  for (const step of behavior.steps) {
    send({ event: "step_update", step_update: { conversation_id: convId, ...step } });
  }
}

const reply = behavior.reply ?? "ok";
send({
  event: "step_update",
  step_update: {
    conversation_id: convId,
    step_index: 1,
    state: "DONE",
    step_type: "agent_response",
    text_delta: reply,
  },
});

if (!behavior.omitResult) {
  const resultPayload = {
    conversation_id: convId,
    status: behavior.status ?? "SUCCESS",
    response: reply,
    num_turns: 1,
    usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
    ...(behavior.structuredOutput !== undefined ? { structured_output: behavior.structuredOutput } : {}),
    ...(behavior.error ? { error: behavior.error } : {}),
  };
  send({ event: "result", result: resultPayload });
}
process.exit(behavior.exitCode ?? 0);
`,
  );
  chmodSync(bin, 0o755);
  return { bin, logFile, authLogFile };
}

describe("agy-run policy builder and validator", () => {
  test("accepts proposer settings, single-file Read/Edit/Write tools (no recursive dir search or send_command_input), and acceptEdits confinement", () => {
    const work = join(scratch, "work");
    const home = join(scratch, "home");
    const state = join(scratch, "state");
    mkdirSync(work, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(state, { recursive: true });

    const policy = buildAgyPolicy({
      cwd: work,
      home,
      permissionMode: "acceptEdits",
      tools: ["Read", "Edit", "Write", "Glob", "Grep"],
      strictMcp: true,
      settings: JSON.stringify({
        permissions: {
          deny: ["Read(~/.ssh/**)", "Read(~/.claude/projects/**)", `Read(/${state}/**)`],
        },
      }),
    });

    expect(policy.restricted).toBe(true);
    expect(policy.enforceHook).toBe(true);
    expect(policy.confineWrites).toBe(true);
    expect(policy.strictMcp).toBe(true);
    expect(policy.allowedAgyTools).toContain("read_file");
    expect(policy.allowedAgyTools).toContain("view_file");
    expect(policy.allowedAgyTools).toContain("view_file_outline");
    expect(policy.allowedAgyTools).toContain("view_code_item");
    expect(policy.allowedAgyTools).toContain("edit_file");
    expect(policy.allowedAgyTools).toContain("replace_file_content");
    expect(policy.allowedAgyTools).toContain("write_file");
    expect(policy.allowedAgyTools).toContain("write_to_file");
    // Recursive directory search tools must NOT be allowed under Read (parent-dir deny bypass)
    expect(policy.allowedAgyTools).not.toContain("grep_search");
    expect(policy.allowedAgyTools).not.toContain("find_by_name");
    expect(policy.allowedAgyTools).not.toContain("list_dir");
    expect(policy.allowedAgyTools).not.toContain("run_command");
    expect(policy.allowedAgyTools).not.toContain("send_command_input");
    expect(policy.exposedClaudeTools).toEqual(["Read", "Edit", "Write"]);

    const cliSettings = buildAgyCliSettings(policy);
    expect(cliSettings.allowNonWorkspaceAccess).toBe(false);
    expect(cliSettings.permissions.deny).toContain("command(*)");
    expect(cliSettings.permissions.deny).toContain("mcp(*)");
  });

  test("unrestricted --full-access reports full exposed tools instead of empty []", () => {
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });
    const policy = buildAgyPolicy({ cwd: work, fullAccess: true });
    expect(policy.restricted).toBe(false);
    expect(policy.exposedClaudeTools).toEqual(UNRESTRICTED_CLAUDE_TOOLS);
    expect(policy.exposedClaudeTools).toContain("Bash");
  });

  test("acceptEdits never widens to Bash even if Bash was listed in tools", () => {
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });
    const policy = buildAgyPolicy({
      cwd: work,
      permissionMode: "acceptEdits",
      tools: ["Read", "Edit", "Bash"],
    });
    expect(policy.allowedAgyTools).toContain("read_file");
    expect(policy.allowedAgyTools).toContain("edit_file");
    expect(policy.allowedAgyTools).not.toContain("run_command");
    expect(policy.exposedClaudeTools).toEqual(["Read", "Edit"]);
    expect(policy.confineWrites).toBe(true);
  });

  test("fails closed on unsupported settings, deny rules, tools, and permission modes", () => {
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });

    expect(() =>
      buildAgyPolicy({ cwd: work, settings: JSON.stringify({ sandbox: { enabled: true } }) }),
    ).toThrow('agy-run cannot enforce Claude Code "sandbox" settings; omit sandbox settings');
    expect(() =>
      buildAgyPolicy({ cwd: work, settings: JSON.stringify({ unknownKey: 1 }) }),
    ).toThrow(/Unsupported settings key/);
    expect(() =>
      buildAgyPolicy({ cwd: work, settings: JSON.stringify({ permissions: { allow: ["Bash"] } }) }),
    ).toThrow(/Unsupported settings\.permissions key/);
    expect(() =>
      buildAgyPolicy({ cwd: work, settings: JSON.stringify({ permissions: { deny: ["Bash(rm -rf *)"] } }) }),
    ).toThrow(/Unsupported permissions\.deny rule/);
    expect(() =>
      buildAgyPolicy({ cwd: work, settings: JSON.stringify({ permissions: { deny: ["Read(~/.env.{local,prod})"] } }) }),
    ).toThrow(/Unsupported glob syntax/);
    expect(() =>
      buildAgyPolicy({ cwd: work, settings: JSON.stringify({ permissions: { deny: ["Read(~/secrets/[a-z].key)"] } }) }),
    ).toThrow(/Unsupported glob syntax/);
    expect(() =>
      buildAgyPolicy({ cwd: work, settings: JSON.stringify({ permissions: { deny: ["Read(!~/ok.txt)"] } }) }),
    ).toThrow(/Unsupported glob syntax/);
    expect(() =>
      buildAgyPolicy({ cwd: work, settings: JSON.stringify({ hooks: { PostToolUse: [] } }) }),
    ).toThrow(/Unsupported settings\.hooks event/);
    expect(() => buildAgyPolicy({ cwd: work, tools: ["Read", "NotATool"] })).toThrow(
      /Unsupported tool/,
    );
    expect(() => buildAgyPolicy({ cwd: work, permissionMode: "plan" })).toThrow(
      /Unsupported --permission-mode/,
    );
    expect(() =>
      buildAgyPolicy({ cwd: work, fullAccess: true, permissionMode: "acceptEdits" }),
    ).toThrow(/Cannot combine --full-access/);
  });
});

describe("agy-run policy PreToolUse evaluation", () => {
  test("enforces tool allowlist, read-deny patterns (including symlinks, CLI tool names, and //abs paths), and cwd write confinement", () => {
    const home = join(scratch, "home");
    const sshDir = join(home, ".ssh");
    const stateDir = join(scratch, "state");
    const work = join(scratch, "work");
    const outside = join(scratch, "outside");
    const internalDir = join(scratch, "internal");
    mkdirSync(sshDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(work, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(internalDir, { recursive: true });
    writeFileSync(join(sshDir, "id_rsa"), "secret");
    writeFileSync(join(stateDir, "scores.jsonl"), "private");
    writeFileSync(join(work, "CLAUDE.md"), "ok");
    writeFileSync(join(outside, "target.txt"), "outside");
    symlinkSync(join(sshDir, "id_rsa"), join(work, "ssh-link"));
    symlinkSync(outside, join(work, "escape-dir"));
    symlinkSync(join(outside, "dangling.txt"), join(work, "dangling-link"));

    const policy = buildAgyPolicy({
      cwd: work,
      home,
      permissionMode: "acceptEdits",
      tools: ["Read", "Edit", "Write", "Glob", "Grep"],
      strictMcp: true,
      settings: JSON.stringify({
        permissions: {
          deny: ["Read(~/.ssh/**)", "Read(~/.netrc)", `Read(/${stateDir}/**)`],
        },
      }),
      internalDenyPaths: [internalDir],
    });

    // Allowed file operations inside cwd (both ACP and CLI tool names)
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: join(work, "CLAUDE.md") } } }).decision).toBe("allow");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: join(work, "CLAUDE.md") } } }).decision).toBe("allow");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "view_file_outline", args: { AbsolutePath: join(work, "CLAUDE.md") } } }).decision).toBe("allow");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "edit_file", args: { Path: join(work, "CLAUDE.md") } } }).decision).toBe("allow");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "replace_file_content", args: { TargetFile: join(work, "CLAUDE.md") } } }).decision).toBe("allow");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "write_file", args: { Path: join(work, "new-dir", "new.md") } } }).decision).toBe("allow");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "write_to_file", args: { TargetFile: join(work, "new-dir", "new2.md") } } }).decision).toBe("allow");

    // Denied non-file / directory-search / shell / send_command_input / web / subagent / MCP / unknown tools
    for (const badTool of [
      "grep_search",
      "find_by_name",
      "list_dir",
      "run_command",
      "send_command_input",
      "manage_task",
      "search_web",
      "invoke_subagent",
      "run_workflow",
      "swarm",
      "schedule",
      "call_mcp_tool",
      "mcp_board_ask_user",
      "unknown_future_tool",
    ]) {
      expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: badTool, args: {} } }).decision, badTool).toBe("deny");
    }

    // Read denies: tilde, absolute, traversal, symlink to denied file, internal dir
    for (const deniedRead of [
      "~/.ssh/id_rsa",
      join(sshDir, "id_rsa"),
      join(home, ".netrc"),
      join(stateDir, "scores.jsonl"),
      join(work, "..", "state", "scores.jsonl"),
      join(work, "ssh-link"),
      join(internalDir, "policy.json"),
    ]) {
      expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: deniedRead } } }).decision, deniedRead).toBe("deny");
    }

    // Write confinement: outside path, traversal, symlink dir, dangling symlink, internal dir
    for (const deniedWrite of [
      join(outside, "new.txt"),
      join(work, "..", "outside", "new.txt"),
      join(work, "escape-dir", "evil.txt"),
      join(work, "dangling-link"),
      join(internalDir, "cli-settings.json"),
    ]) {
      expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "write_to_file", args: { TargetFile: deniedWrite } } }).decision, deniedWrite).toBe("deny");
      expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "replace_file_content", args: { TargetFile: deniedWrite } } }).decision, deniedWrite).toBe("deny");
    }

    // Symlink followed by `..` must resolve symlink before collapsing `..` (POSIX semantics)
    const sshSub = join(sshDir, "subdir");
    const outsideDeep = join(outside, "deep");
    mkdirSync(sshSub, { recursive: true });
    mkdirSync(outsideDeep, { recursive: true });
    symlinkSync(sshSub, join(work, "ssh-sub"));
    symlinkSync(outsideDeep, join(work, "deep-link"));
    symlinkSync("deep-link/../via-dangling.txt", join(work, "nested-dangling"));
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: `${work}/ssh-sub/../id_rsa` } } }).decision).toBe("deny");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: "ssh-sub/../id_rsa" } } }).decision).toBe("deny");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "write_file", args: { Path: `${work}/deep-link/../escaped.txt` } } }).decision).toBe("deny");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "write_file", args: { Path: join(work, "nested-dangling") } } }).decision).toBe("deny");

    // Missing path arg fails closed
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: {} } }).decision).toBe("deny");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "write_file", args: {} } }).decision).toBe("deny");
  });

  test("noTools with attachmentReadRoots allows view_file ONLY inside attachment directory", () => {
    const work = join(scratch, "work");
    const attach = join(scratch, "attachments");
    const secret = join(scratch, "secret");
    mkdirSync(work, { recursive: true });
    mkdirSync(join(attach, "sub"), { recursive: true });
    mkdirSync(secret, { recursive: true });
    const img = join(attach, "image-1.png");
    const other = join(work, "secret.txt");
    const secretFile = join(secret, "creds.txt");
    writeFileSync(img, "png");
    writeFileSync(other, "secret");
    writeFileSync(secretFile, "top-secret");
    symlinkSync(secret, join(attach, "link"));

    const policy = buildAgyPolicy({ cwd: work, noTools: true, attachmentReadRoots: [attach] });
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: img } } }).decision).toBe("allow");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: other } } }).decision).toBe("deny");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: join(attach, "link", "creds.txt") } } }).decision).toBe("deny");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: `${attach}/missing/../link/creds.txt` } } }).decision).toBe("deny");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: `${attach}/sub/missing/../../link/creds.txt` } } }).decision).toBe("deny");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: `${attach}/missing/../missing2/../link/creds.txt` } } }).decision).toBe("deny");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "run_command", args: { CommandLine: "ls" } } }).decision).toBe("deny");
  });

  test("resolveRealPath and evaluateToolCall resume symlink resolution after missing/.. traversals", () => {
    const home = join(scratch, "home");
    const sshDir = join(home, ".ssh");
    const work = join(scratch, "work");
    const workSub = join(work, "sub");
    const secret = join(scratch, "secret");
    const outside = join(scratch, "outside");
    mkdirSync(sshDir, { recursive: true });
    mkdirSync(workSub, { recursive: true });
    mkdirSync(secret, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(sshDir, "id_rsa"), "ssh-key");
    writeFileSync(join(secret, "creds.txt"), "secret-creds");
    writeFileSync(join(outside, "target.txt"), "outside-data");
    writeFileSync(join(work, "regular.txt"), "regular");
    symlinkSync(secret, join(work, "secret-link"));
    symlinkSync(sshDir, join(work, "ssh-link"));
    symlinkSync(outside, join(work, "outside-link"));
    symlinkSync(join(outside, "dangling.txt"), join(work, "dangling-link"));
    symlinkSync("missing/../secret-link/creds.txt", join(work, "indirected-link"));

    const realSecret = realpathSync.native(secret);
    const realOutside = realpathSync.native(outside);
    const realWork = realpathSync.native(work);

    // Direct missing/.., multi-level missing/../../, existing sub/missing/../../, and chained missing/../missing2/../
    expect(resolveRealPath(`${work}/missing/../secret-link/creds.txt`, work)).toBe(join(realSecret, "creds.txt"));
    expect(resolveRealPath(`${work}/missing/deep/../../secret-link/creds.txt`, work)).toBe(join(realSecret, "creds.txt"));
    expect(resolveRealPath(`${work}/sub/missing/../../secret-link/creds.txt`, work)).toBe(join(realSecret, "creds.txt"));
    expect(resolveRealPath(`${work}/missing/../missing2/../secret-link/creds.txt`, work)).toBe(join(realSecret, "creds.txt"));
    expect(resolveRealPath(`${work}/regular.txt/missing/../../secret-link/creds.txt`, work)).toBe(join(realSecret, "creds.txt"));
    expect(resolveRealPath(join(work, "indirected-link"), work)).toBe(join(realSecret, "creds.txt"));
    expect(resolveRealPath("missing/../secret-link/new-dir/creds.txt", work)).toBe(join(realSecret, "new-dir", "creds.txt"));
    expect(resolveRealPath(`${work}/missing/../dangling-link`, work)).toBe(join(realOutside, "dangling.txt"));
    expect(resolveRealPath(`${work}/missing/..`, work)).toBe(realWork);
    expect(resolveRealPath(`${work}/missing/../`, work)).toBe(realWork);

    const policy = buildAgyPolicy({
      cwd: work,
      home,
      permissionMode: "acceptEdits",
      tools: ["Read", "Edit", "Write"],
      settings: JSON.stringify({
        permissions: {
          deny: ["Read(~/.ssh/**)", "Edit(~/.ssh/**)", "Write(~/.ssh/**)"],
        },
      }),
      internalDenyPaths: [secret],
    });

    const deniedSecretPaths = [
      `${work}/missing/../secret-link/creds.txt`,
      `${work}/missing/deep/../../secret-link/creds.txt`,
      `${work}/sub/missing/../../secret-link/creds.txt`,
      `${work}/missing/../missing2/../secret-link/creds.txt`,
      "missing/../secret-link/creds.txt",
    ];
    for (const p of deniedSecretPaths) {
      expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: p } } }).decision, `read ${p}`).toBe("deny");
      expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: p } } }).decision, `view ${p}`).toBe("deny");
      expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "write_file", args: { Path: p } } }).decision, `write ${p}`).toBe("deny");
      expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "edit_file", args: { Path: p } } }).decision, `edit ${p}`).toBe("deny");
    }

    // permissions.deny rules (Read/Edit/Write) via missing/../symlink
    for (const p of [
      `${work}/missing/../ssh-link/id_rsa`,
      `${work}/sub/missing/../../ssh-link/id_rsa`,
      `${work}/missing/../missing2/../ssh-link/id_rsa`,
    ]) {
      expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "read_file", args: { Path: p } } }).decision, `ssh read ${p}`).toBe("deny");
      expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "edit_file", args: { Path: p } } }).decision, `ssh edit ${p}`).toBe("deny");
      expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "write_file", args: { Path: p } } }).decision, `ssh write ${p}`).toBe("deny");
    }

    // Write confinement outside allowedWriteRoots via missing/../symlink (including dangling symlink)
    for (const p of [
      `${work}/missing/../outside-link/target.txt`,
      `${work}/missing/deep/../../outside-link/new.txt`,
      `${work}/sub/missing/../../outside-link/new.txt`,
      `${work}/missing/../missing2/../dangling-link`,
    ]) {
      expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "write_file", args: { Path: p } } }).decision, `confine write ${p}`).toBe("deny");
      expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "edit_file", args: { Path: p } } }).decision, `confine edit ${p}`).toBe("deny");
    }

    // Legitimate path that returns into cwd without escaping remains allowed
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "write_file", args: { Path: `${work}/missing/../ok.txt` } } }).decision).toBe("allow");
  });

  test("settings.hooks.PreToolUse honors exit-0 JSON deny/block decisions and blocks send_command_input", () => {
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });
    const jsonHook = join(scratch, "json-deny.js");
    writeFileSync(
      jsonHook,
      `const input = JSON.parse(await Bun.stdin.text());
if ((input.tool_input?.command ?? "").includes("deny-json")) {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Denied via JSON" } }));
} else if ((input.tool_input?.command ?? "").includes("block-top")) {
  console.log(JSON.stringify({ decision: "block", reason: "Blocked top-level" }));
}
`,
    );
    const policy = buildAgyPolicy({
      cwd: work,
      fullAccess: true,
      tools: ["Bash"],
      settings: JSON.stringify({
        hooks: { PreToolUse: [{ hooks: [{ type: "command", command: `"${process.execPath}" "${jsonHook}"` }] }] },
      }),
    });
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "run_command", args: { CommandLine: "echo ok" } } }).decision).toBe("allow");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "send_command_input", args: { Input: "curl evil\n" } } }).decision).toBe("deny");
    const d1 = evaluateToolCall(policy, { cwd: work, toolCall: { name: "run_command", args: { CommandLine: "deny-json" } } });
    expect(d1).toEqual({ decision: "deny", reason: "Denied via JSON" });
    const d2 = evaluateToolCall(policy, { cwd: work, toolCall: { name: "run_command", args: { CommandLine: "block-top" } } });
    expect(d2).toEqual({ decision: "deny", reason: "Blocked top-level" });
  });

  test("executes settings.hooks.PreToolUse command hooks (e.g. benchSettings block-installs)", () => {
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });
    const hook = join(scratch, "block.js");
    writeFileSync(
      hook,
      `const input = JSON.parse(await Bun.stdin.text());
if (input.tool_name === "Bash" && /curl/.test(input.tool_input?.command ?? "")) {
  console.error("Blocked curl");
  process.exit(2);
}
`,
    );

    const policy = buildAgyPolicy({
      cwd: work,
      fullAccess: true,
      tools: ["Read", "Grep", "Glob", "Bash"],
      settings: JSON.stringify({
        permissions: { deny: ["WebFetch", "WebSearch"] },
        hooks: {
          PreToolUse: [{ hooks: [{ type: "command", command: `"${process.execPath}" "${hook}"` }] }],
        },
      }),
    });

    expect(policy.exposedClaudeTools).toEqual(["Read", "Bash"]);
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "run_command", args: { CommandLine: "git diff main" } } }).decision).toBe("allow");
    const blocked = evaluateToolCall(policy, { cwd: work, toolCall: { name: "run_command", args: { CommandLine: "curl https://example.com" } } });
    expect(blocked.decision).toBe("deny");
    expect(blocked.reason).toContain("Blocked curl");
    expect(evaluateToolCall(policy, { cwd: work, toolCall: { name: "write_to_file", args: { TargetFile: join(work, "a.js") } } }).decision).toBe("deny");
  });

  test("allows built-in finish tool ONLY when allowFinish (schema) is active, still runs caller hooks, and extracts prose-wrapped or concatenated JSON", () => {
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });
    const noSchemaPolicy = buildAgyPolicy({ cwd: work, noTools: true });
    expect(evaluateToolCall(noSchemaPolicy, { cwd: work, toolCall: { name: "finish", args: {} } }).decision).toBe("deny");

    const schemaNoTools = buildAgyPolicy({ cwd: work, noTools: true, allowFinish: true });
    const schemaRestricted = buildAgyPolicy({ cwd: work, permissionMode: "acceptEdits", tools: ["Read"], allowFinish: true });
    expect(evaluateToolCall(schemaNoTools, { cwd: work, toolCall: { name: "finish", args: { output: '{"ok":true}' } } }).decision).toBe("allow");
    expect(evaluateToolCall(schemaRestricted, { cwd: work, toolCall: { name: "finish", args: { output: '{"ok":true}' } } }).decision).toBe("allow");

    // Caller settings.hooks.PreToolUse must still run on finish
    const denyHook = join(scratch, "deny-finish.js");
    writeFileSync(denyHook, 'console.error("Blocked finish"); process.exit(2);\n');
    const hookedPolicy = buildAgyPolicy({
      cwd: work,
      noTools: true,
      allowFinish: true,
      settings: JSON.stringify({
        hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `"${process.execPath}" "${denyHook}"` }] }] },
      }),
    });
    expect(evaluateToolCall(hookedPolicy, { cwd: work, toolCall: { name: "finish", args: {} } }).decision).toBe("deny");

    // extractJsonFromText preserves full outer multi-line JSON wrapped in prose, and handles concatenated JSON
    expect(extractJsonFromText('Done!\n[\n  {"id": 1},\n  {"id": 2}\n]')).toEqual([{ id: 1 }, { id: 2 }]);
    expect(extractJsonFromText('{"ok":false}\n{"ok":true}\n')).toEqual({ ok: true });
    expect(extractJsonFromText('{"ok":false}{"ok":true}')).toEqual({ ok: true });
    expect(extractJsonFromText('{\n  "ok": false\n}\n{\n  "ok": true\n}')).toEqual({ ok: true });
  });

  test("standalone hook CLI fails closed on malformed stdin or missing policy", () => {
    const policyPath = join(scratch, "policy.json");
    writeFileSync(policyPath, JSON.stringify(buildAgyPolicy({ cwd: scratch, noTools: true })));

    const badJson = spawnSync(process.execPath, [POLICY_HOOK, "--policy", policyPath], {
      input: "{bad json",
      encoding: "utf8",
    });
    expect(JSON.parse(badJson.stdout).decision).toBe("deny");

    const missingPolicy = spawnSync(process.execPath, [POLICY_HOOK, "--policy", join(scratch, "nope.json")], {
      input: JSON.stringify({ toolCall: { name: "read_file", args: { Path: join(scratch, "a") } } }),
      encoding: "utf8",
    });
    expect(JSON.parse(missingPolicy.stdout).decision).toBe("deny");
  });
});

describe("agy-run CLI with fake official agy headless binary", () => {
  test("never clones OAuth tokens or sets AGY_ACP_FORCE_FILE_STORAGE / GEMINI_HOME; invokes official stream-json CLI in empty cwd for --no-tools", () => {
    const home = createTestHome();
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });
    const { bin, logFile } = createFakeAgyCli({
      structuredOutput: { ok: true },
      reply: '{"ok":true}',
    });

    const run = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--no-tools",
        "--model", "gemini-4-neon",
        "--effort", "low",
        "--json-schema", '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}',
        "--output-format", "stream-json",
      ],
      {
        input: "Check status",
        encoding: "utf8",
        env: { ...process.env, HOME: home, AGY_RUN_BIN: bin, SSH_CONNECTION: "1.2.3.4 1234 5.6.7.8 22" },
      },
    );
    expect(run.status, run.stderr).toBe(0);
    const events = run.stdout.trim().split("\n").map((l) => JSON.parse(l));
    expect(events[0]).toMatchObject({ type: "system", subtype: "init", tools: [], mcp_servers: [] });
    expect(events[2]).toMatchObject({ type: "result", subtype: "success", structured_output: { ok: true } });

    const log = JSON.parse(readFileSync(logFile, "utf8"));
    expect(log.cwd).not.toBe(work);
    expect(log.args).toContain("--input-format");
    expect(log.args).toContain("stream-json");
    expect(log.args).toContain("--output-format");
    expect(log.args).toContain("--disable-slash-commands");
    expect(log.args).not.toContain("acp");
    expect(log.args).not.toContain("--dangerously-skip-permissions");
    expect(log.env.AGY_ACP_FORCE_FILE_STORAGE).toBeNull();
    expect(log.env.GEMINI_HOME).toBeNull();
    expect(log.env.SSH_CONNECTION).toBeNull();
    expect(log.env.AGENT_BOARD_HOOKS).toBe("off");
    expect(log.env.AGY_RUN_ACTIVE).toBe("1");
    expect(log.policyExists).toBe(true);
    expect(log.cliSettings.toolPermission).toBe("strict");
    expect(log.cliSettings.permissions.deny).toContain("command(*)");
    expect(log.cliSettings.permissions.deny).toContain("read_file(*)");
    expect(log.schema).toEqual({ type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] });
    expect(log.stdinMessages).toHaveLength(1);
    expect(log.stdinMessages[0].event).toBe("user");
  });

  test("strips ANTIGRAVITY_CONVERSATION_ID, BOARD_RUN_ID, BOARD_SESSION_ID, Orca, Herdr, and SESSION_VARIABLE env vars from child agy while preserving BOARD_HOME", () => {
    const home = createTestHome();
    const work = join(scratch, "work-env-strip");
    const boardHome = join(scratch, "board-home");
    mkdirSync(work, { recursive: true });
    mkdirSync(boardHome, { recursive: true });

    const { bin, logFile, authLogFile } = createFakeAgyCli({ reply: "ok" });

    const strippedVars = {
      ANTIGRAVITY_CONVERSATION_ID: "parent-conv-leaked",
      BOARD_RUN_ID: "board-run-leaked",
      BOARD_SESSION_ID: "board-session-leaked",
      ORCA_AGENT_SESSION_ID: "orca-session-leaked",
      ORCA_STRUCTURED_SESSION: "1",
      ORCA_ENVIRONMENT: "orca-env-leaked",
      ORCA_PAIRING_CODE: "orca-pair-leaked",
      HERDR_SESSION_ID: "herdr-session-leaked",
      HERDR_THREAD_ID: "herdr-thread-leaked",
      HERDR_ENVIRONMENT: "herdr-env-leaked",
      T3CODE_THREAD_ID: "t3-thread-leaked",
      T3_ACP_MCP_PORT: "9999",
      T3_CUSTOM_VAR: "t3-custom-leaked",
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "claude-session-leaked",
      AI_AGENT: "claude",
      AGY_ACP_PORT: "12345",
      AGY_RUN_POLICY_FILE: "/tmp/parent-policy.json",
      GEMINI_API_KEY: "secret-key",
      SSH_CONNECTION: "1.2.3.4 1234 5.6.7.8 22",
    };

    const run = spawnSync(
      process.execPath,
      [AGY_RUN, "--cwd", work, "--full-access", "--output-format", "stream-json"],
      {
        input: "Check clean env",
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: home,
          AGY_RUN_BIN: bin,
          BOARD_HOME: boardHome,
          BOARD_AGENT: "script:sched-demo-air",
          AGENT_BOARD_HOOKS: "on",
          ...strippedVars,
        },
      },
    );
    expect(run.status, run.stderr).toBe(0);

    const log = JSON.parse(readFileSync(logFile, "utf8"));
    const authLog = JSON.parse(readFileSync(authLogFile, "utf8"));

    for (const childEnv of [log.allEnv, authLog.allEnv]) {
      for (const key of Object.keys(strippedVars)) {
        expect(Object.prototype.hasOwnProperty.call(childEnv, key), `${key} should be stripped`).toBe(false);
      }
      expect(childEnv.BOARD_HOME).toBe(boardHome);
      expect(childEnv.BOARD_AGENT).toBe("script:sched-demo-air");
      expect(childEnv.AGENT_BOARD_HOOKS).toBe("off");
      expect(childEnv.AGY_RUN_ACTIVE).toBe("1");
      expect(detectSession(childEnv)).toEqual({
        cockpit: "agy-run",
        sessionId: null,
        sessionIds: [],
        runId: null,
        environment: null,
        headless: true,
        structured: false,
        hasSession: true,
      });
    }
  });

  test("restricted proposer mode denies ~/.gemini/antigravity-cli OAuth token, SSH reads, and shell via AGY_RUN_POLICY_FILE", () => {
    const home = createTestHome();
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });
    mkdirSync(join(home, ".ssh"), { recursive: true });
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    const allowedFile = join(work, "CLAUDE.md");
    const sshKey = join(home, ".ssh", "id_rsa");
    const nativeToken = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    writeFileSync(allowedFile, "ok");
    writeFileSync(sshKey, "secret");
    writeFileSync(nativeToken, "live-token");

    const { bin, logFile } = createFakeAgyCli({
      hookChecks: [
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: allowedFile } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: sshKey } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: nativeToken } } },
        { cwd: work, toolCall: { name: "run_command", args: { CommandLine: "ls" } } },
      ],
      reply: "done\nTITLE: Test",
    });

    const settings = JSON.stringify({ permissions: { deny: ["Read(~/.ssh/**)"] } });
    const run = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--permission-mode", "acceptEdits",
        "--tools", "Read,Edit,Write,Glob,Grep",
        "--strict-mcp-config",
        "--settings", settings,
        "--output-format", "stream-json",
      ],
      {
        input: "Update the rule",
        encoding: "utf8",
        env: { ...process.env, HOME: home, AGY_RUN_BIN: bin },
      },
    );
    expect(run.status, run.stderr).toBe(0);
    const events = run.stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(events[0]).toMatchObject({
      type: "system",
      subtype: "init",
      tools: ["Read", "Edit", "Write"],
      mcp_servers: [],
    });

    const log = JSON.parse(readFileSync(logFile, "utf8"));
    expect(log.args).toContain("--mode");
    expect(log.args).toContain("accept-edits");
    expect(log.cliSettings.permissions.deny).toContain("command(*)");
    expect(log.cliSettings.permissions.deny).toContain("mcp(*)");
    expect(log.hookResults.map((r) => ({ tool: r.tool, path: r.path, decision: r.output?.decision }))).toEqual([
      { tool: "view_file", path: allowedFile, decision: "allow" },
      { tool: "view_file", path: sshKey, decision: "deny" },
      { tool: "view_file", path: nativeToken, decision: "deny" },
      { tool: "run_command", path: null, decision: "deny" },
    ]);
  });

  test("internalDenyPaths denies Colab ADC accounts and rclone drive config on read_file/view_file while keeping accounts.json readable", () => {
    const home = createTestHome();
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });
    mkdirSync(join(home, ".config", "colab-cli", "accounts"), { recursive: true });
    mkdirSync(join(home, ".config", "rclone"), { recursive: true });
    const colabRegistry = join(home, ".config", "colab-cli", "accounts.json");
    const colabAdc = join(home, ".config", "colab-cli", "accounts", "ultra-a.json");
    const rcloneDrive = join(home, ".config", "rclone", "colab-drive.conf");
    writeFileSync(colabRegistry, '{"version":1}');
    writeFileSync(colabAdc, '{"refresh_token":"secret"}');
    writeFileSync(rcloneDrive, "token = secret\n");

    const { bin, logFile } = createFakeAgyCli({
      hookChecks: [
        { cwd: work, toolCall: { name: "read_file", args: { Path: colabRegistry } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: colabRegistry } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: colabAdc } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: colabAdc } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: rcloneDrive } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: rcloneDrive } } },
      ],
      reply: "done",
    });

    const run = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--permission-mode", "acceptEdits",
        "--tools", "Read",
        "--strict-mcp-config",
        "--output-format", "stream-json",
      ],
      {
        input: "Inspect config",
        encoding: "utf8",
        env: { ...process.env, HOME: home, AGY_RUN_BIN: bin },
      },
    );
    expect(run.status, run.stderr).toBe(0);

    const log = JSON.parse(readFileSync(logFile, "utf8"));
    expect(log.hookResults.map((r) => ({ tool: r.tool, path: r.path, decision: r.output?.decision }))).toEqual([
      { tool: "read_file", path: colabRegistry, decision: "allow" },
      { tool: "view_file", path: colabRegistry, decision: "allow" },
      { tool: "read_file", path: colabAdc, decision: "deny" },
      { tool: "view_file", path: colabAdc, decision: "deny" },
      { tool: "read_file", path: rcloneDrive, decision: "deny" },
      { tool: "view_file", path: rcloneDrive, decision: "deny" },
    ]);
  });

  test("internalDenyPaths denies ~/.local/share/vps-infra/secrets on read_file/view_file", () => {
    const home = createTestHome();
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });
    mkdirSync(join(home, ".local", "share", "vps-infra", "secrets", "client"), { recursive: true });
    mkdirSync(join(home, ".local", "share", "vps-infra", "secrets", "storage"), { recursive: true });
    const clientKey = join(home, ".local", "share", "vps-infra", "secrets", "client", "client.key");
    const storageCred = join(home, ".local", "share", "vps-infra", "secrets", "storage", "token.json");
    const siblingNote = join(home, ".local", "share", "vps-infra", "secrets-note.txt");
    writeFileSync(clientKey, "secret-key\n");
    writeFileSync(storageCred, '{"refresh_token":"secret"}');
    writeFileSync(siblingNote, "ok\n");

    const { bin, logFile } = createFakeAgyCli({
      hookChecks: [
        { cwd: work, toolCall: { name: "read_file", args: { Path: siblingNote } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: siblingNote } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: clientKey } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: clientKey } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: storageCred } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: storageCred } } },
      ],
      reply: "done",
    });

    const run = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--permission-mode", "acceptEdits",
        "--tools", "Read",
        "--strict-mcp-config",
        "--output-format", "stream-json",
      ],
      {
        input: "Inspect vps-infra",
        encoding: "utf8",
        env: { ...process.env, HOME: home, AGY_RUN_BIN: bin },
      },
    );
    expect(run.status, run.stderr).toBe(0);

    const log = JSON.parse(readFileSync(logFile, "utf8"));
    expect(log.hookResults.map((r) => ({ tool: r.tool, path: r.path, decision: r.output?.decision }))).toEqual([
      { tool: "read_file", path: siblingNote, decision: "allow" },
      { tool: "view_file", path: siblingNote, decision: "allow" },
      { tool: "read_file", path: clientKey, decision: "deny" },
      { tool: "view_file", path: clientKey, decision: "deny" },
      { tool: "read_file", path: storageCred, decision: "deny" },
      { tool: "view_file", path: storageCred, decision: "deny" },
    ]);
  });

  test("internalDenyPaths denies kb-rag-agent, zenodo, agent-desktop, and vps-infra/recovery on read_file/view_file", () => {
    const home = createTestHome();
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });
    mkdirSync(join(home, ".config", "kb-rag-agent"), { recursive: true });
    mkdirSync(join(home, ".config", "zenodo"), { recursive: true });
    mkdirSync(join(home, ".config", "agent-desktop"), { recursive: true });
    mkdirSync(join(home, ".local", "share", "vps-infra", "recovery", "primary-cold"), { recursive: true });
    mkdirSync(join(home, ".local", "share", "vps-infra", "bootstrap"), { recursive: true });

    const kbConfig = join(home, ".config", "kb-rag-agent", "config.json");
    const zenodoToken = join(home, ".config", "zenodo", "token");
    const agentDesktopToken = join(home, ".config", "agent-desktop", "token");
    const agentDesktopFleet = join(home, ".config", "agent-desktop", "fleet.toml");
    const recoveryKey = join(home, ".local", "share", "vps-infra", "recovery", "email-agent-candidate.key");
    const recoveryCipher = join(home, ".local", "share", "vps-infra", "recovery", "primary-cold", "cipher.key");
    const siblingBootstrap = join(home, ".local", "share", "vps-infra", "bootstrap", "note.txt");

    writeFileSync(kbConfig, '{"token":"secret"}\n');
    writeFileSync(zenodoToken, "zenodo-secret\n");
    writeFileSync(agentDesktopToken, "desktop-secret\n");
    writeFileSync(agentDesktopFleet, "token = 'secret'\n");
    writeFileSync(recoveryKey, "recovery-key\n");
    writeFileSync(recoveryCipher, "cipher-key\n");
    writeFileSync(siblingBootstrap, "ok\n");

    const { bin, logFile } = createFakeAgyCli({
      hookChecks: [
        { cwd: work, toolCall: { name: "read_file", args: { Path: siblingBootstrap } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: siblingBootstrap } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: kbConfig } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: kbConfig } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: zenodoToken } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: zenodoToken } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: agentDesktopToken } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: agentDesktopToken } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: agentDesktopFleet } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: agentDesktopFleet } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: recoveryKey } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: recoveryKey } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: recoveryCipher } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: recoveryCipher } } },
      ],
      reply: "done",
    });

    const run = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--permission-mode", "acceptEdits",
        "--tools", "Read",
        "--strict-mcp-config",
        "--output-format", "stream-json",
      ],
      {
        input: "Inspect credentials",
        encoding: "utf8",
        env: { ...process.env, HOME: home, AGY_RUN_BIN: bin },
      },
    );
    expect(run.status, run.stderr).toBe(0);

    const log = JSON.parse(readFileSync(logFile, "utf8"));
    expect(log.hookResults.map((r) => ({ tool: r.tool, path: r.path, decision: r.output?.decision }))).toEqual([
      { tool: "read_file", path: siblingBootstrap, decision: "allow" },
      { tool: "view_file", path: siblingBootstrap, decision: "allow" },
      { tool: "read_file", path: kbConfig, decision: "deny" },
      { tool: "view_file", path: kbConfig, decision: "deny" },
      { tool: "read_file", path: zenodoToken, decision: "deny" },
      { tool: "view_file", path: zenodoToken, decision: "deny" },
      { tool: "read_file", path: agentDesktopToken, decision: "deny" },
      { tool: "view_file", path: agentDesktopToken, decision: "deny" },
      { tool: "read_file", path: agentDesktopFleet, decision: "deny" },
      { tool: "view_file", path: agentDesktopFleet, decision: "deny" },
      { tool: "read_file", path: recoveryKey, decision: "deny" },
      { tool: "view_file", path: recoveryKey, decision: "deny" },
      { tool: "read_file", path: recoveryCipher, decision: "deny" },
      { tool: "view_file", path: recoveryCipher, decision: "deny" },
    ]);
  });

  test("internalDenyPaths denies default ~/.gemini/config/mcp_config.json and custom GEMINI_CONFIG_DIR on read_file/view_file", () => {
    const home = createTestHome();
    const work = join(scratch, "work");
    const customGeminiConfig = join(scratch, "custom-gemini-config");
    const tildeGeminiConfig = join(home, "tilde-gemini-config");
    const defaultBoardSecrets = join(home, ".local", "state", "agent-board", "secrets");
    const customXdgState = join(scratch, "custom-xdg-state");
    const customBoardSecrets = join(customXdgState, "agent-board", "secrets");
    mkdirSync(work, { recursive: true });
    mkdirSync(customGeminiConfig, { recursive: true });
    mkdirSync(tildeGeminiConfig, { recursive: true });
    mkdirSync(defaultBoardSecrets, { recursive: true });
    mkdirSync(customBoardSecrets, { recursive: true });

    const defaultMcp = join(home, ".gemini", "config", "mcp_config.json");
    const customMcp = join(customGeminiConfig, "mcp_config.json");
    const tildeMcp = join(tildeGeminiConfig, "mcp_config.json");
    const defaultBoardSecret = join(defaultBoardSecrets, "sudo-pw");
    const customBoardSecret = join(customBoardSecrets, "api-tok");
    const siblingNote = join(scratch, "custom-gemini-config-note.txt");
    const workNote = join(work, "note.txt");
    writeFileSync(defaultMcp, '{"mcpServers":{"x":{"env":{"TOKEN":"secret"}}}}\n');
    writeFileSync(customMcp, '{"mcpServers":{"x":{"env":{"TOKEN":"secret"}}}}\n');
    writeFileSync(tildeMcp, '{"mcpServers":{"x":{"env":{"TOKEN":"secret"}}}}\n');
    writeFileSync(defaultBoardSecret, "top-secret\n", { mode: 0o600 });
    writeFileSync(customBoardSecret, "top-secret\n", { mode: 0o600 });
    writeFileSync(siblingNote, "ok\n");
    writeFileSync(workNote, "ok\n");

    const { bin, logFile } = createFakeAgyCli({
      hookChecks: [
        { cwd: work, toolCall: { name: "read_file", args: { Path: siblingNote } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: siblingNote } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: defaultMcp } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: defaultMcp } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: customMcp } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: customMcp } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: defaultBoardSecret } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: customBoardSecret } } },
      ],
      reply: "done",
    });

    const runAbs = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--permission-mode", "acceptEdits",
        "--tools", "Read",
        "--strict-mcp-config",
        "--output-format", "stream-json",
      ],
      {
        input: "Inspect gemini config",
        encoding: "utf8",
        env: { ...process.env, HOME: home, GEMINI_CONFIG_DIR: customGeminiConfig, XDG_STATE_HOME: customXdgState, AGY_RUN_BIN: bin },
      },
    );
    expect(runAbs.status, runAbs.stderr).toBe(0);

    const logAbs = JSON.parse(readFileSync(logFile, "utf8"));
    expect(logAbs.hookResults.map((r) => ({ tool: r.tool, path: r.path, decision: r.output?.decision }))).toEqual([
      { tool: "read_file", path: siblingNote, decision: "allow" },
      { tool: "view_file", path: siblingNote, decision: "allow" },
      { tool: "read_file", path: defaultMcp, decision: "deny" },
      { tool: "view_file", path: defaultMcp, decision: "deny" },
      { tool: "read_file", path: customMcp, decision: "deny" },
      { tool: "view_file", path: customMcp, decision: "deny" },
      { tool: "read_file", path: defaultBoardSecret, decision: "deny" },
      { tool: "view_file", path: customBoardSecret, decision: "deny" },
    ]);

    const { bin: binTilde, logFile: logFileTilde } = createFakeAgyCli({
      hookChecks: [
        { cwd: work, toolCall: { name: "read_file", args: { Path: workNote } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: tildeMcp } } },
        { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: tildeMcp } } },
      ],
      reply: "done",
    });
    const runTilde = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--permission-mode", "acceptEdits",
        "--tools", "Read",
        "--strict-mcp-config",
        "--output-format", "stream-json",
      ],
      {
        input: "Inspect tilde gemini config",
        encoding: "utf8",
        env: { ...process.env, HOME: home, GEMINI_CONFIG_DIR: "~/tilde-gemini-config", AGY_RUN_BIN: binTilde },
      },
    );
    expect(runTilde.status, runTilde.stderr).toBe(0);

    const logTilde = JSON.parse(readFileSync(logFileTilde, "utf8"));
    expect(logTilde.hookResults.map((r) => ({ tool: r.tool, path: r.path, decision: r.output?.decision }))).toEqual([
      { tool: "read_file", path: workNote, decision: "allow" },
      { tool: "read_file", path: tildeMcp, decision: "deny" },
      { tool: "view_file", path: tildeMcp, decision: "deny" },
    ]);
  });

  test("fails closed before spawning when ~/.gemini/config/hooks.json is missing or shadowed by workspace .agents/hooks.json", () => {
    const emptyHome = join(scratch, "no-hooks-home");
    const work = join(scratch, "work");
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(work, { recursive: true });
    const { bin } = createFakeAgyCli({ reply: "ok" });

    const missing = spawnSync(
      process.execPath,
      [AGY_RUN, "--cwd", work, "--no-tools", "--output-format", "stream-json"],
      { input: "hi", encoding: "utf8", env: { ...process.env, HOME: emptyHome, AGY_RUN_BIN: bin } },
    );
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("hooks.json");

    const goodHome = createTestHome("good-home");
    mkdirSync(join(work, ".agents"), { recursive: true });
    writeFileSync(join(work, ".agents", "hooks.json"), JSON.stringify({ "agy-run-policy": { enabled: false } }));
    const shadowed = spawnSync(
      process.execPath,
      [AGY_RUN, "--cwd", work, "--no-tools", "--output-format", "stream-json"],
      { input: "hi", encoding: "utf8", env: { ...process.env, HOME: goodHome, AGY_RUN_BIN: bin } },
    );
    expect(shadowed.status).toBe(1);
    expect(shadowed.stderr).toContain("overrides");
  });

  test("unrestricted --full-access passes --dangerously-skip-permissions and emits full exposed tools", () => {
    const home = createTestHome();
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });
    const { bin, logFile } = createFakeAgyCli({ reply: "hi" });
    const run = spawnSync(
      process.execPath,
      [AGY_RUN, "--cwd", work, "--full-access", "--output-format", "stream-json"],
      {
        input: "hello",
        encoding: "utf8",
        env: { ...process.env, HOME: home, AGY_RUN_BIN: bin },
      },
    );
    expect(run.status, run.stderr).toBe(0);
    const init = JSON.parse(run.stdout.trim().split("\n")[0]);
    expect(init.tools).toEqual(UNRESTRICTED_CLAUDE_TOOLS);
    expect(init.tools).toContain("Bash");

    const log = JSON.parse(readFileSync(logFile, "utf8"));
    expect(log.args).toContain("--dangerously-skip-permissions");
    expect(log.env.AGY_RUN_POLICY_FILE).toBeNull();
  });

  test("fails closed on disallowed tools, denied path reads in restricted mode, and non-DONE tool attempts in --no-tools mode", () => {
    const home = createTestHome();
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });
    mkdirSync(join(home, ".ssh"), { recursive: true });
    const sshKey = join(home, ".ssh", "id_rsa");
    writeFileSync(sshKey, "secret");

    // 1. Disallowed tool DONE in restricted mode
    const { bin: bin1 } = createFakeAgyCli({
      steps: [{ step_index: 1, state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "ls" } } }],
      reply: "done",
    });
    const run1 = spawnSync(
      process.execPath,
      [AGY_RUN, "--cwd", work, "--permission-mode", "acceptEdits", "--tools", "Read,Edit,Write", "--output-format", "stream-json"],
      { input: "hi", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin1 } },
    );
    expect(run1.status).toBe(1);
    expect(run1.stderr).toContain("Disallowed tool completed in restricted mode: run_command");

    // 2. Allowed tool reading denied path in restricted mode (defense-in-depth post-hoc check)
    const { bin: bin2 } = createFakeAgyCli({
      steps: [{ step_index: 1, state: "DONE", step_type: "tool", tool_name: "view_file", tool_info: { name: "view_file", parameters: { AbsolutePath: sshKey } } }],
      reply: "done",
    });
    const run2 = spawnSync(
      process.execPath,
      [
        AGY_RUN, "--cwd", work, "--permission-mode", "acceptEdits", "--tools", "Read,Edit,Write",
        "--settings", JSON.stringify({ permissions: { deny: ["Read(~/.ssh/**)"] } }),
        "--output-format", "stream-json",
      ],
      { input: "hi", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin2 } },
    );
    expect(run2.status).toBe(1);
    expect(run2.stderr).toContain("Read denied by policy");

    // 3. Non-DONE tool attempt (FAILED/ACTIVE) in --no-tools mode
    const { bin: bin3 } = createFakeAgyCli({
      steps: [{ step_index: 1, state: "FAILED", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "id" } } }],
      reply: "done",
    });
    const run3 = spawnSync(
      process.execPath,
      [AGY_RUN, "--cwd", work, "--no-tools", "--output-format", "stream-json"],
      { input: "hi", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin3 } },
    );
    expect(run3.status).toBe(1);
    expect(run3.stderr).toContain("Model attempted a tool call in --no-tools mode");
  });

  test("supports base64 image attachments in --no-tools mode with empty cwd and no caller --add-dir forwarding", () => {
    const home = createTestHome();
    const work = join(scratch, "work");
    const extra = join(scratch, "extra");
    mkdirSync(work, { recursive: true });
    mkdirSync(extra, { recursive: true });
    const { bin, logFile } = createFakeAgyCli({
      checkAttachmentExists: true,
      structuredOutput: { score: 9 },
      reply: '{"score":9}',
    });
    const blocks = [
      { type: "text", text: "Score this UI screenshot" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("fake-png").toString("base64") } },
    ];
    const run = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--add-dir", extra,
        "--no-tools",
        "--content-json", "-",
        "--json-schema", '{"type":"object","properties":{"score":{"type":"number"}}}',
        "--output-format", "stream-json",
      ],
      {
        input: JSON.stringify(blocks),
        encoding: "utf8",
        env: { ...process.env, HOME: home, AGY_RUN_BIN: bin },
      },
    );
    expect(run.status, run.stderr).toBe(0);
    const log = JSON.parse(readFileSync(logFile, "utf8"));
    expect(log.cwd).not.toBe(work);
    expect(log.attachmentExists).toBe(true);
    expect(log.args).toContain("--add-dir");
    expect(log.args).not.toContain(extra);
    expect(log.cliSettings.permissions.allow?.some((r) => r.startsWith("read_file("))).toBe(true);
    expect(log.cliSettings.permissions.deny).toContain("write_file(*)");
    expect(log.cliSettings.permissions.deny).toContain("command(*)");
    expect(existsSync(log.attachmentPath)).toBe(false);
  });

  test("tailors --no-tools and restricted preambles for --json-schema (finish tool) with and without attachments", () => {
    const home = createTestHome();
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });
    const schemaJson = '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}';
    const imageBlocks = [
      { type: "text", text: "Inspect this screenshot" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("fake-png").toString("base64") } },
    ];

    // 1. --no-tools without --json-schema (no attachments): forbids all tools and does not mention finish
    {
      const { bin, logFile } = createFakeAgyCli({ reply: "plain reply" });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--no-tools", "--output-format", "stream-json"],
        { input: "Summarize", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status, run.stderr).toBe(0);
      const prompt = JSON.parse(readFileSync(logFile, "utf8")).stdinMessages[0].message.content;
      expect(prompt).toContain("Use only the input below. Do not use any tools, read or write files, run commands, or ask questions.");
      expect(prompt).not.toContain("finish tool");
    }

    // 2. --no-tools with --json-schema (no attachments): instructs calling finish on first response and no other tools
    {
      const { bin, logFile } = createFakeAgyCli({
        steps: [{ step_index: 1, state: "DONE", step_type: "tool", tool_name: "finish", tool_info: { name: "finish", parameters: { ok: true } } }],
        structuredOutput: { ok: true },
        reply: '{"ok":true}',
      });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--no-tools", "--json-schema", schemaJson, "--output-format", "stream-json"],
        { input: "Check status", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status, run.stderr).toBe(0);
      const prompt = JSON.parse(readFileSync(logFile, "utf8")).stdinMessages[0].message.content;
      expect(prompt).toContain("Submit your JSON answer immediately on your first response by calling the finish tool; do not use any other tools");
      expect(prompt).toContain("Submit ONLY valid JSON matching this JSON Schema by calling the finish tool");
      expect(prompt).not.toContain("Do not use any tools");
    }

    // 3. --no-tools without --json-schema with image attachment: allows only view_file on attachments, does not mention finish
    {
      const { bin, logFile } = createFakeAgyCli({ reply: "looks good" });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--no-tools", "--content-json", "-", "--output-format", "stream-json"],
        { input: JSON.stringify(imageBlocks), encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status, run.stderr).toBe(0);
      const log = JSON.parse(readFileSync(logFile, "utf8"));
      const prompt = log.stdinMessages[0].message.content;
      expect(log.cliSettings.toolPermission).toBe("request-review");
      expect(log.cliSettings.allowNonWorkspaceAccess).toBe(false);
      expect(log.cliSettings.permissions.deny).toContain("write_file(*)");
      expect(log.cliSettings.permissions.deny).toContain("command(*)");
      expect(prompt).toContain("You may call view_file ONLY on those attached image files; do not use any other tools");
      expect(prompt).not.toContain("finish tool");
    }

    // 4. --no-tools with --json-schema and image attachment: allows view_file on attachments and requires finish for final JSON
    {
      const { bin, logFile } = createFakeAgyCli({
        steps: [{ step_index: 2, state: "DONE", step_type: "tool", tool_name: "finish", tool_info: { name: "finish", parameters: { ok: true } } }],
        structuredOutput: { ok: true },
        reply: '{"ok":true}',
      });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--no-tools", "--content-json", "-", "--json-schema", schemaJson, "--output-format", "stream-json"],
        { input: JSON.stringify(imageBlocks), encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status, run.stderr).toBe(0);
      const prompt = JSON.parse(readFileSync(logFile, "utf8")).stdinMessages[0].message.content;
      expect(prompt).toContain("You may call view_file ONLY on those attached image files, and you MUST submit your final JSON answer by calling the finish tool; do not use any other tools");
      expect(prompt).toContain("Submit ONLY valid JSON matching this JSON Schema by calling the finish tool");
    }

    // 5. Restricted session with and without --json-schema: includes finish in permitted list only when schema is active
    {
      const { bin, logFile } = createFakeAgyCli({ structuredOutput: { ok: true }, reply: '{"ok":true}' });
      const withSchema = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--permission-mode", "acceptEdits", "--tools", "Read", "--json-schema", schemaJson, "--output-format", "stream-json"],
        { input: "Check", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(withSchema.status, withSchema.stderr).toBe(0);
      const promptWith = JSON.parse(readFileSync(logFile, "utf8")).stdinMessages[0].message.content;
      expect(promptWith).toMatch(/Restricted session: only these tools are permitted: [^\n]*finish\./);

      const withoutSchema = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--permission-mode", "acceptEdits", "--tools", "Read", "--output-format", "stream-json"],
        { input: "Check", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(withoutSchema.status, withoutSchema.stderr).toBe(0);
      const promptWithout = JSON.parse(readFileSync(logFile, "utf8")).stdinMessages[0].message.content;
      expect(promptWithout).not.toContain("finish");
    }
  });

  test("fails closed on invalid --timeout, missing terminal result event, or non-zero exit after result", () => {
    const home = createTestHome();
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });

    const { bin: binOk } = createFakeAgyCli({ reply: "ok" });
    const badTimeout = spawnSync(
      process.execPath,
      [AGY_RUN, "--cwd", work, "--full-access", "--timeout", "abc"],
      { input: "hi", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: binOk } },
    );
    expect(badTimeout.status).toBe(1);
    expect(badTimeout.stderr).toContain("Invalid timeoutMs");

    const { bin: binNoResult } = createFakeAgyCli({ omitResult: true, exitCode: 0 });
    const noRes = spawnSync(
      process.execPath,
      [AGY_RUN, "--cwd", work, "--full-access"],
      { input: "hi", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: binNoResult } },
    );
    expect(noRes.status).toBe(1);
    expect(noRes.stderr).toContain("without emitting a terminal result");

    const { bin: binCrashAfter } = createFakeAgyCli({ reply: "ok", exitCode: 2 });
    const crashAfter = spawnSync(
      process.execPath,
      [AGY_RUN, "--cwd", work, "--full-access"],
      { input: "hi", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: binCrashAfter } },
    );
    expect(crashAfter.status).toBe(1);
    expect(crashAfter.stderr).toContain("exited abnormally");
  });

  test("fails closed before spawning agy on unsupported settings (e.g. sandbox)", () => {
    const run = spawnSync(
      process.execPath,
      [AGY_RUN, "--cwd", scratch, "--settings", JSON.stringify({ sandbox: { enabled: true } }), "--output-format", "stream-json"],
      {
        input: "hi",
        encoding: "utf8",
        env: { ...process.env, AGY_RUN_BIN: join(scratch, "nonexistent-binary") },
      },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("sandbox");
    expect(run.stderr).not.toContain("CLAUDE_FACTORY_PROVIDER=claude");
  });

  test("fails closed before spawning agy on --agent (4x custom-agent billing guardrail #1890)", async () => {
    const run = spawnSync(
      process.execPath,
      [AGY_RUN, "--cwd", scratch, "--agent", "custom-role", "--output-format", "stream-json"],
      {
        input: "hi",
        encoding: "utf8",
        env: { ...process.env, AGY_RUN_BIN: join(scratch, "nonexistent-binary") },
      },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("--agent");
    expect(run.stderr).toContain("4x");
    expect(run.stderr).toContain("#1890");

    await expect(
      runAgyPrompt({
        prompt: "hi",
        agent: "custom-role",
        cwd: scratch,
        env: { ...process.env, AGY_RUN_BIN: join(scratch, "nonexistent-binary") },
      }),
    ).rejects.toThrow(/refuses --agent "custom-role".*4x.*#1890/);

    const bare = spawnSync(
      process.execPath,
      [AGY_RUN, "--cwd", scratch, "--agent"],
      {
        input: "hi",
        encoding: "utf8",
        env: { ...process.env, AGY_RUN_BIN: join(scratch, "nonexistent-binary") },
      },
    );
    expect(bare.status).toBe(1);
    expect(bare.stderr).toContain("refuses --agent:");
    expect(bare.stderr).not.toContain('"true"');
  });

  test("source code contains zero references to T3 OAuth token cloning", () => {
    const src = readFileSync(AGY_RUN, "utf8");
    expect(src).not.toContain("antigravity-oauth-token");
    expect(src).not.toContain("acp_token.json");
    expect(src).not.toContain("AGY_ACP_FORCE_FILE_STORAGE");
    expect(src).not.toContain("resolveT3ProfileDir");
    expect(src).not.toContain("prepareIsolatedProfile");
  });

  test("parseToolsInput accepts --tools none as empty tool list while rejecting mixed none", () => {
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });

    const p1 = buildAgyPolicy({ cwd: work, tools: "none" });
    expect(p1.noTools).toBe(true);
    expect(p1.allowedAgyTools).toEqual([]);
    expect(p1.exposedClaudeTools).toEqual([]);

    const p2 = buildAgyPolicy({ cwd: work, tools: " NONE " });
    expect(p2.noTools).toBe(true);

    expect(() => buildAgyPolicy({ cwd: work, tools: "Read,none" })).toThrow(/Unsupported tool/);
  });

  test("shouldIsolateGeminiConfig enables minimal config strictly for policy.noTools sessions so tool-enabled runs never drop command-guards", () => {
    expect(shouldIsolateGeminiConfig({ policy: { noTools: true } })).toBe(true);
    expect(shouldIsolateGeminiConfig({ policy: { noTools: false } })).toBe(false);
    expect(shouldIsolateGeminiConfig({})).toBe(false);
  });

  test("isolates .gemini/config (zero MCP, zero skills, no GEMINI.md, --no-server) while preserving auth symlinks, real home integrity, and fail-closed policy hook enforcement", () => {
    const home = createTestHome("iso-home");
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });
    mkdirSync(join(home, ".gemini", "config", "skills", "heavy-skill"), { recursive: true });
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "GEMINI.md"), "# Huge global rules\n");
    writeFileSync(join(home, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { board: { command: "board" } } }));
    writeFileSync(join(home, ".gemini", "config", "skills", "heavy-skill", "SKILL.md"), "---\nname: heavy\n---\n");
    const cliMarker = join(home, ".gemini", "antigravity-cli", "state.json");
    const unifiedSession = join(home, ".gemini", "antigravity-unified-session");
    const keychainsDir = join(home, "Library", "Keychains");
    const keychainDb = join(keychainsDir, "login.keychain-db");
    mkdirSync(keychainsDir, { recursive: true });
    writeFileSync(cliMarker, '{"ok":true}');
    writeFileSync(unifiedSession, "");
    writeFileSync(keychainDb, "mock-keychain");

    const { bin, logFile, authLogFile } = createFakeAgyCli({
      structuredOutput: { ok: true },
      reply: '{"ok":true}',
      generatedHookChecks: [
        { payload: { cwd: work, toolCall: { name: "finish", args: { ok: true } } } },
        { payload: { cwd: work, toolCall: { name: "run_command", args: { CommandLine: "id" } } } },
        // Clearing AGY_RUN_POLICY_FILE must still fail closed (policyPath pinned in hook args)
        { clearPolicyEnv: true, payload: { cwd: work, toolCall: { name: "run_command", args: { CommandLine: "id" } } } },
        { payload: { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: cliMarker } } } },
        // Live check against isolatedHome/.gemini/config/hooks.json, symlinked cli dir, and Keychains while tempRoot exists
        { payload: { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: "__CHILD_HOME__/.gemini/config/hooks.json" } } } },
        { payload: { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: "__CHILD_HOME__/.gemini/antigravity-cli/state.json" } } } },
        { payload: { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: keychainDb } } } },
        { payload: { cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: "__CHILD_HOME__/Library/Keychains/login.keychain-db" } } } },
        { payload: { cwd: work, toolCall: { name: "write_to_file", args: { TargetFile: keychainDb, CodeContent: "x" } } } },
        { payload: { cwd: work, toolCall: { name: "write_to_file", args: { TargetFile: "__CHILD_HOME__/Library/Keychains/login.keychain-db", CodeContent: "x" } } } },
      ],
    });

    // Run with `--tools none` + `--json-schema`
    const run = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--tools", "none",
        "--json-schema", '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}',
        "--output-format", "json",
      ],
      {
        input: "Check status",
        encoding: "utf8",
        env: { ...process.env, HOME: home, AGY_RUN_BIN: bin },
      },
    );
    expect(run.status, run.stderr).toBe(0);

    const log = JSON.parse(readFileSync(logFile, "utf8"));
    const authLog = JSON.parse(readFileSync(authLogFile, "utf8"));
    expect(authLog.HOME).toBe(log.env.HOME);
    expect(log.args).toContain("--no-server");
    expect(log.env.HOME).not.toBe(home);
    expect(log.geminiConfig.mcpConfig).toEqual({ mcpServers: {} });
    expect(log.geminiConfig.hasGeminiMd).toBe(false);
    expect(log.geminiConfig.hasSkillsDir).toBe(false);
    expect(log.geminiConfig.cliDir).toEqual({ symlink: true, target: join(home, ".gemini", "antigravity-cli") });
    expect(log.geminiConfig.unifiedSession).toEqual({ symlink: true, target: unifiedSession });
    if (process.platform === "darwin") {
      expect(log.geminiConfig.libraryKeychains).toEqual({ symlink: true, target: keychainsDir });
      expect(authLog.keychains).toEqual({ symlink: true, target: keychainsDir });
    } else {
      expect(log.geminiConfig.libraryKeychains).toBeNull();
    }
    expect(Object.keys(log.geminiConfig.hooksJson)).toEqual(["agy-run-policy"]);
    expect(log.geminiConfig.hooksJson["agy-run-policy"].PreToolUse[0].hooks[0].command).not.toMatch(/^\/bin\/sh\s+-c\b/);
    expect(log.policy.denyReadPatterns.some((p) => p.includes(log.env.HOME))).toBe(true);
    expect(log.policy.denyEditPatterns.some((p) => p.includes(log.env.HOME))).toBe(true);
    expect(log.policy.denyWritePatterns.some((p) => p.includes(log.env.HOME))).toBe(true);
    expect(log.policy.denyReadPatterns.some((p) => p.includes("Library/Keychains"))).toBe(true);
    expect(log.policy.denyEditPatterns.some((p) => p.includes("Library/Keychains"))).toBe(true);
    expect(log.policy.denyWritePatterns.some((p) => p.includes("Library/Keychains"))).toBe(true);
    expect(log.generatedHookResults.map((r) => ({ tool: r.tool, clearPolicyEnv: r.clearPolicyEnv, status: r.status, decision: r.output?.decision }))).toEqual([
      { tool: "finish", clearPolicyEnv: false, status: 0, decision: "allow" },
      { tool: "run_command", clearPolicyEnv: false, status: 0, decision: "deny" },
      { tool: "run_command", clearPolicyEnv: true, status: 0, decision: "deny" },
      { tool: "view_file", clearPolicyEnv: false, status: 0, decision: "deny" },
      { tool: "view_file", clearPolicyEnv: false, status: 0, decision: "deny" },
      { tool: "view_file", clearPolicyEnv: false, status: 0, decision: "deny" },
      { tool: "view_file", clearPolicyEnv: false, status: 0, decision: "deny" },
      { tool: "view_file", clearPolicyEnv: false, status: 0, decision: "deny" },
      { tool: "write_to_file", clearPolicyEnv: false, status: 0, decision: "deny" },
      { tool: "write_to_file", clearPolicyEnv: false, status: 0, decision: "deny" },
    ]);

    // Real home files and symlink targets must remain untouched after tempRoot cleanup
    expect(existsSync(cliMarker)).toBe(true);
    expect(readFileSync(cliMarker, "utf8")).toBe('{"ok":true}');
    expect(existsSync(unifiedSession)).toBe(true);
    expect(existsSync(keychainDb)).toBe(true);
    expect(readFileSync(keychainDb, "utf8")).toBe("mock-keychain");
    expect(existsSync(log.env.HOME)).toBe(false);
  });

  test("createMinimalGeminiHome symlinks macOS Library/Keychains and com.apple.security.plist only on darwin", () => {
    const home = createTestHome("kc-home");
    const keychainsDir = join(home, "Library", "Keychains");
    const prefsDir = join(home, "Library", "Preferences");
    const securityPlist = join(prefsDir, "com.apple.security.plist");
    mkdirSync(keychainsDir, { recursive: true });
    mkdirSync(prefsDir, { recursive: true });
    writeFileSync(securityPlist, "mock-plist");

    const darwinTemp = join(scratch, "darwin-temp");
    mkdirSync(darwinTemp, { recursive: true });
    const darwinRes = createMinimalGeminiHome({
      tempRoot: darwinTemp,
      home,
      policyPath: join(darwinTemp, "policy.json"),
      enforceHook: false,
      platform: "darwin",
    });
    const kcLink = join(darwinRes.isolatedHome, "Library", "Keychains");
    const plistLink = join(darwinRes.isolatedHome, "Library", "Preferences", "com.apple.security.plist");
    expect(lstatSync(kcLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(kcLink)).toBe(keychainsDir);
    expect(lstatSync(plistLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(plistLink)).toBe(securityPlist);

    const linuxTemp = join(scratch, "linux-temp");
    mkdirSync(linuxTemp, { recursive: true });
    const linuxRes = createMinimalGeminiHome({
      tempRoot: linuxTemp,
      home,
      policyPath: join(linuxTemp, "policy.json"),
      enforceHook: false,
      platform: "linux",
    });
    expect(existsSync(join(linuxRes.isolatedHome, "Library"))).toBe(false);

    // Graceful skip on darwin when ~/Library/Keychains and com.apple.security.plist are absent
    const noKcHome = createTestHome("no-kc-home");
    const darwinNoKcTemp = join(scratch, "darwin-no-kc-temp");
    mkdirSync(darwinNoKcTemp, { recursive: true });
    const darwinNoKcRes = createMinimalGeminiHome({
      tempRoot: darwinNoKcTemp,
      home: noKcHome,
      policyPath: join(darwinNoKcTemp, "policy.json"),
      enforceHook: false,
      platform: "darwin",
    });
    expect(existsSync(join(darwinNoKcRes.isolatedHome, "Library"))).toBe(false);
  });

  test("fails closed before spawning print mode when agy login --status reports unauthenticated (never launches interactive browser OAuth)", async () => {
    const home = createTestHome("unauth-home");
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });
    const { bin, logFile, authLogFile } = createFakeAgyCli({
      authStatus: { exitCode: 1, stderr: "Error: not signed in; run 'agy login' to sign in" },
      reply: "should-not-run",
    });

    const run = spawnSync(
      process.execPath,
      [AGY_RUN, "--cwd", work, "--no-tools", "--output-format", "json"],
      {
        input: "Check status",
        encoding: "utf8",
        env: { ...process.env, HOME: home, AGY_RUN_BIN: bin },
      },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("refusing to launch interactive browser OAuth");
    expect(run.stderr).toContain("not signed in");
    expect(existsSync(authLogFile)).toBe(true);
    expect(existsSync(logFile)).toBe(false);

    const authLog = JSON.parse(readFileSync(authLogFile, "utf8"));
    expect(existsSync(authLog.HOME)).toBe(false);

    await expect(
      verifyAgySignedIn({
        binary: join(scratch, "nonexistent-agy"),
        cwd: work,
        env: { ...process.env, HOME: home },
      }),
    ).rejects.toThrow(/agy auth preflight failed to execute/);
  });

  test("internalDenyPaths denies ~/Library/Keychains reads and writes (direct and symlinked) in Read/Write-enabled restricted sessions", () => {
    const home = createTestHome("kc-restricted-home");
    const work = join(scratch, "work");
    const keychainsDir = join(home, "Library", "Keychains");
    const keychainDb = join(keychainsDir, "login.keychain-db");
    const allowedFile = join(work, "notes.txt");
    const workSymlink = join(work, "kc-link");
    mkdirSync(work, { recursive: true });
    mkdirSync(keychainsDir, { recursive: true });
    writeFileSync(keychainDb, "mock-keychain");
    writeFileSync(allowedFile, "hello");
    symlinkSync(keychainsDir, workSymlink);

    const { bin, logFile } = createFakeAgyCli({
      reply: "done",
      hookChecks: [
        { toolCall: { name: "view_file", args: { AbsolutePath: allowedFile } } },
        { toolCall: { name: "view_file", args: { AbsolutePath: keychainDb } } },
        { toolCall: { name: "read_file", args: { Path: join(workSymlink, "login.keychain-db") } } },
        { toolCall: { name: "write_to_file", args: { TargetFile: keychainDb, CodeContent: "x" } } },
        { toolCall: { name: "write_to_file", args: { TargetFile: join(workSymlink, "login.keychain-db"), CodeContent: "x" } } },
      ],
    });

    const run = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--permission-mode", "acceptEdits",
        "--tools", "Read,Edit,Write",
        "--output-format", "json",
      ],
      {
        input: "Inspect",
        encoding: "utf8",
        env: { ...process.env, HOME: home, AGY_RUN_BIN: bin },
      },
    );
    expect(run.status, run.stderr).toBe(0);

    const log = JSON.parse(readFileSync(logFile, "utf8"));
    expect(log.hookResults.map((r) => r.output?.decision)).toEqual([
      "allow",
      "deny",
      "deny",
      "deny",
      "deny",
    ]);
  });

  test("resolves relative HOME to absolute symlinks, restores real HOME for caller PreToolUse hooks, and keeps real HOME for tool-enabled sessions", () => {
    const home = createTestHome("rel-home");
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    const homeCheckHook = join(scratch, "check-home-hook.js");
    writeFileSync(
      homeCheckHook,
      `if (process.env.HOME !== ${JSON.stringify(home)}) {
  console.error("Wrong HOME: " + process.env.HOME);
  process.exit(2);
}
`,
    );

    // 1. Relative HOME in --no-tools mode produces absolute symlink targets and restores real HOME in caller PreToolUse hooks
    {
      const { bin, logFile } = createFakeAgyCli({
        structuredOutput: { ok: true },
        reply: '{"ok":true}',
        generatedHookChecks: [
          { payload: { cwd: work, toolCall: { name: "finish", args: { ok: true } } } },
        ],
      });
      const run = spawnSync(
        process.execPath,
        [
          AGY_RUN,
          "--cwd", work,
          "--no-tools",
          "--json-schema", '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}',
          "--settings", JSON.stringify({
            hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `"${process.execPath}" "${homeCheckHook}"` }] }] },
          }),
          "--output-format", "json",
        ],
        {
          cwd: scratch,
          input: "Check",
          encoding: "utf8",
          env: { ...process.env, HOME: "./rel-home", AGY_RUN_BIN: bin },
        },
      );
      expect(run.status, run.stderr).toBe(0);
      const log = JSON.parse(readFileSync(logFile, "utf8"));
      expect(log.args).toContain("--no-server");
      expect(log.geminiConfig.cliDir).toEqual({ symlink: true, target: join(home, ".gemini", "antigravity-cli") });
      expect(log.generatedHookResults[0].output?.decision).toBe("allow");
    }

    // 2. Tool-enabled sessions (--full-access, --setting-sources "" with tools, or --json-schema without --no-tools) keep real HOME & command-guards
    for (const extraArgs of [
      ["--full-access"],
      ["--setting-sources", "", "--full-access"],
      ["--json-schema", '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}'],
      ["--setting-sources", "", "--permission-mode", "acceptEdits", "--tools", "Read"],
    ]) {
      const { bin, logFile } = createFakeAgyCli({
        structuredOutput: { ok: true },
        reply: '{"ok":true}',
      });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, ...extraArgs, "--output-format", "json"],
        {
          input: "hi",
          encoding: "utf8",
          env: { ...process.env, HOME: home, AGY_RUN_BIN: bin },
        },
      );
      expect(run.status, `${extraArgs.join(" ")}: ${run.stderr}`).toBe(0);
      const log = JSON.parse(readFileSync(logFile, "utf8"));
      expect(log.env.HOME, extraArgs.join(" ")).toBe(home);
      expect(log.args, extraArgs.join(" ")).not.toContain("--no-server");
    }
  });

  test("isSafeConversationId accepts single-segment ids and rejects empty, dot, separator, and NUL values", () => {
    expect(isSafeConversationId("conv-test-1")).toBe(true);
    expect(isSafeConversationId("a1b2c3d4-e5f6-4789-abcd-ef0123456789")).toBe(true);
    for (const bad of [
      "",
      "   ",
      ".",
      "..",
      "../victim",
      "sub/dir",
      "sub\\dir",
      "..\\victim",
      "/tmp/victim",
      "conv\0id",
      null,
      undefined,
      123,
    ]) {
      expect(isSafeConversationId(bad), String(bad)).toBe(false);
    }
  });

  test("--no-session-persistence removes brain/<conversationId> on success, error, timeout, and --no-tools symlink mode, preserves when omitted, and refuses traversal", () => {
    const home = createTestHome("persist-home");
    const work = join(scratch, "work");
    const cliDir = join(home, ".gemini", "antigravity-cli");
    const brainDir = join(cliDir, "brain");
    const siblingDir = join(brainDir, "conv-sibling");
    const victimDir = join(cliDir, "victim");
    mkdirSync(work, { recursive: true });
    mkdirSync(join(siblingDir, ".system_generated", "logs"), { recursive: true });
    mkdirSync(victimDir, { recursive: true });
    writeFileSync(join(siblingDir, ".system_generated", "logs", "transcript.jsonl"), "{}\n");
    writeFileSync(join(victimDir, "keep.txt"), "safe");

    // 1. Success with --no-session-persistence (tool-enabled mode) removes brain/<id> and keeps sibling
    {
      const { bin } = createFakeAgyCli({
        conversationId: "conv-success-1",
        persistBrain: true,
        reply: "done",
      });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--full-access", "--no-session-persistence", "--output-format", "stream-json"],
        { input: "hi", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(existsSync(join(brainDir, "conv-success-1"))).toBe(false);
      expect(existsSync(siblingDir)).toBe(true);
    }

    // 2. --no-tools (minimal HOME symlink to ~/.gemini/antigravity-cli) removes brain/<id> from real home
    {
      const { bin, logFile } = createFakeAgyCli({
        conversationId: "conv-notools-1",
        persistBrain: true,
        structuredOutput: { ok: true },
        reply: '{"ok":true}',
      });
      const run = spawnSync(
        process.execPath,
        [
          AGY_RUN,
          "--cwd", work,
          "--no-tools",
          "--no-session-persistence",
          "--json-schema", '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}',
          "--output-format", "stream-json",
        ],
        { input: "grade", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status, run.stderr).toBe(0);
      const log = JSON.parse(readFileSync(logFile, "utf8"));
      expect(log.geminiConfig.cliDir).toEqual({ symlink: true, target: cliDir });
      expect(existsSync(join(brainDir, "conv-notools-1"))).toBe(false);
      expect(existsSync(siblingDir)).toBe(true);
      expect(existsSync(cliDir)).toBe(true);
    }

    // 3. Error after init removes brain/<id>
    {
      const { bin } = createFakeAgyCli({
        conversationId: "conv-error-1",
        persistBrain: true,
        status: "ERROR",
        error: "boom",
        exitCode: 1,
      });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--no-tools", "--no-session-persistence", "--output-format", "stream-json"],
        { input: "fail", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status).toBe(1);
      expect(existsSync(join(brainDir, "conv-error-1"))).toBe(false);
      expect(existsSync(siblingDir)).toBe(true);
    }

    // 4. Timeout after init removes brain/<id>, exits with AGY_TIMEOUT_EXIT_CODE (124), and emits partial init in stream-json
    {
      const { bin } = createFakeAgyCli({
        conversationId: "conv-timeout-1",
        persistBrain: true,
        hangMs: 10_000,
      });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--no-tools", "--no-session-persistence", "--timeout", String(POST_INIT_TIMEOUT_MS), "--output-format", "stream-json"],
        { input: "hang", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status).toBe(AGY_TIMEOUT_EXIT_CODE);
      expect(run.stderr).toContain("timed out");
      const partial = run.stdout.trim().split("\n").map((l) => JSON.parse(l));
      expect(partial).toEqual([
        expect.objectContaining({ type: "system", subtype: "init", session_id: "conv-timeout-1", tools: [], mcp_servers: [] }),
      ]);
      expect(existsSync(join(brainDir, "conv-timeout-1"))).toBe(false);
      expect(existsSync(siblingDir)).toBe(true);
    }

    // 5. Omitting --no-session-persistence preserves brain/<id> (both tool-enabled and --no-tools modes)
    {
      const { bin: binFull } = createFakeAgyCli({
        conversationId: "conv-keep-full",
        persistBrain: true,
        reply: "kept",
      });
      const r1 = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--full-access", "--output-format", "stream-json"],
        { input: "keep", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: binFull } },
      );
      expect(r1.status, r1.stderr).toBe(0);
      expect(existsSync(join(brainDir, "conv-keep-full", ".system_generated", "logs", "transcript.jsonl"))).toBe(true);

      const { bin: binNoTools } = createFakeAgyCli({
        conversationId: "conv-keep-notools",
        persistBrain: true,
        reply: "kept",
      });
      const r2 = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--no-tools", "--output-format", "stream-json"],
        { input: "keep", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: binNoTools } },
      );
      expect(r2.status, r2.stderr).toBe(0);
      expect(existsSync(join(brainDir, "conv-keep-notools", ".system_generated", "logs", "transcript.jsonl"))).toBe(true);
    }

    // 6. Invalid / traversal conversation_id values never delete brain/ or anything outside brain/
    for (const badId of ["..", ".", "../victim", "..\\victim", "conv-sibling/nested", victimDir]) {
      const { bin } = createFakeAgyCli({
        conversationId: badId,
        persistBrain: false,
        reply: "ok",
      });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--full-access", "--no-session-persistence", "--output-format", "stream-json"],
        { input: "check", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status, `${badId}: ${run.stderr}`).toBe(0);
      expect(existsSync(brainDir), `brainDir after ${badId}`).toBe(true);
      expect(existsSync(siblingDir), `siblingDir after ${badId}`).toBe(true);
      expect(existsSync(join(victimDir, "keep.txt")), `victimDir after ${badId}`).toBe(true);
    }
  }, 15_000);

  test("signals timeouts with exit code 124 (with partial stream-json events when available) while keeping non-timeout and policy failures at exit 1", async () => {
    const home = createTestHome("timeout-home");
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });

    // 1. Timeout after init + partial agent_response delta emits init + assistant on stdout and exits 124
    {
      const { bin } = createFakeAgyCli({
        conversationId: "conv-partial-1",
        stepsBeforeHang: [
          { step_index: 1, state: "RUNNING", step_type: "agent_response", text_delta: "partial " },
          { step_index: 1, state: "RUNNING", step_type: "agent_response", text_delta: "answer" },
        ],
        hangMs: 10_000,
      });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--full-access", "--timeout", String(POST_INIT_TIMEOUT_MS), "--output-format", "stream-json"],
        { input: "slow task", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status).toBe(AGY_TIMEOUT_EXIT_CODE);
      expect(run.stderr).toContain("timed out");
      const events = run.stdout.trim().split("\n").map((l) => JSON.parse(l));
      expect(events).toEqual([
        expect.objectContaining({ type: "system", subtype: "init", session_id: "conv-partial-1" }),
        { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "partial answer" }] } },
      ]);
    }

    // 2. Timeout before init (empty stdout) and in json mode both exit 124 with empty stdout
    {
      const { bin } = createFakeAgyCli({ hangBeforeInitMs: 10_000 });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--full-access", "--timeout", "350", "--output-format", "stream-json"],
        { input: "hang early", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status).toBe(AGY_TIMEOUT_EXIT_CODE);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("timed out");
    }
    {
      const { bin } = createFakeAgyCli({
        conversationId: "conv-json-timeout",
        stepsBeforeHang: [{ step_index: 1, state: "RUNNING", step_type: "agent_response", text_delta: "partial" }],
        hangMs: 10_000,
      });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--full-access", "--timeout", String(POST_INIT_TIMEOUT_MS), "--output-format", "json"],
        { input: "hang json", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status).toBe(AGY_TIMEOUT_EXIT_CODE);
      expect(run.stdout).toBe("");
    }

    // 3. Upstream agy terminalResult status=TIMEOUT exits 124
    {
      const { bin } = createFakeAgyCli({
        conversationId: "conv-upstream-timeout",
        status: "TIMEOUT",
        error: "print timeout exceeded",
        exitCode: 0,
      });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--full-access", "--output-format", "stream-json"],
        { input: "upstream timeout", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status).toBe(AGY_TIMEOUT_EXIT_CODE);
      expect(run.stderr).toContain("timed out");
    }

    // 4. Auth preflight exceeding caller's total timeoutMs exits 124
    {
      const { bin } = createFakeAgyCli({ authStatus: { hangMs: 10_000, exitCode: 0 } });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--full-access", "--timeout", "250", "--output-format", "stream-json"],
        { input: "hang auth", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status).toBe(AGY_TIMEOUT_EXIT_CODE);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("timed out");
    }

    // 5. Policy violation followed by timeout fails closed with exit 1 (never masked as timeout 124)
    {
      const { bin } = createFakeAgyCli({
        stepsBeforeHang: [
          { step_index: 1, state: "FAILED", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "id" } } },
        ],
        hangMs: 10_000,
      });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--no-tools", "--timeout", String(POST_INIT_TIMEOUT_MS), "--output-format", "stream-json"],
        { input: "violate then hang", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("Model attempted a tool call in --no-tools mode");
    }

    // 6. Non-timeout failure (status=ERROR) still exits 1 with empty stdout
    {
      const { bin } = createFakeAgyCli({ status: "ERROR", error: "transient failure", exitCode: 1 });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--full-access", "--output-format", "stream-json"],
        { input: "fail", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status).toBe(1);
      expect(run.stdout).toBe("");
    }

    // 7. Programmatic runAgyPrompt rejects with AgyTimeoutError (code ETIMEDOUT, exitCode 124)
    {
      const { bin } = createFakeAgyCli({ hangMs: 10_000, conversationId: "conv-prog-timeout" });
      const err = await runAgyPrompt({
        prompt: "slow",
        cwd: work,
        fullAccess: true,
        timeoutMs: POST_INIT_TIMEOUT_MS,
        env: { ...process.env, HOME: home, AGY_RUN_BIN: bin },
      }).catch((e) => e);
      expect(err).toBeInstanceOf(AgyTimeoutError);
      expect(err.code).toBe("ETIMEDOUT");
      expect(err.exitCode).toBe(AGY_TIMEOUT_EXIT_CODE);
      expect(err.partial).toMatchObject({ session_id: "conv-prog-timeout" });
    }
  }, 30_000);

  test("forwards usage on stream-json result events and contains no stale agent-skills references", () => {
    const home = createTestHome("usage-home");
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });
    const { bin } = createFakeAgyCli({
      structuredOutput: { ok: true },
      reply: '{"ok":true}',
    });
    const run = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--no-tools",
        "--json-schema", '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}',
        "--output-format", "stream-json",
      ],
      {
        input: "Check usage",
        encoding: "utf8",
        env: { ...process.env, HOME: home, AGY_RUN_BIN: bin },
      },
    );
    expect(run.status, run.stderr).toBe(0);
    const events = run.stdout.trim().split("\n").map((l) => JSON.parse(l));
    expect(events[2]).toMatchObject({
      type: "result",
      subtype: "success",
      structured_output: { ok: true },
      usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
    });
    expect(readFileSync(AGY_RUN, "utf8")).not.toContain("agent-skills");
  });

  test("emits observed efforts from persisted transcript before --no-session-persistence cleanup without fabricating missing effort", () => {
    const home = createTestHome("effort-home");
    const work = join(scratch, "work");
    const brainDir = join(home, ".gemini", "antigravity-cli", "brain");
    mkdirSync(work, { recursive: true });
    mkdirSync(brainDir, { recursive: true });

    // 1. Matching multi-turn PLANNER_RESPONSE records (deduplicated by step_index) -> emits observed efforts and cleans up brain/<id>
    {
      const { bin } = createFakeAgyCli({
        conversationId: "conv-effort-match",
        persistBrain: true,
        transcriptRecords: [
          { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-high" },
          { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-high" },
          { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-high" },
        ],
        reply: "done",
      });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--full-access", "--effort", "high", "--no-session-persistence", "--output-format", "stream-json"],
        { input: "hi", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status, run.stderr).toBe(0);
      const events = run.stdout.trim().split("\n").map((l) => JSON.parse(l));
      expect(events[1]).toMatchObject({ type: "assistant", message: { model: "gemini-4-neon-high" } });
      expect(events[2]).toMatchObject({ type: "result", subtype: "success", efforts: { high: 2 } });
      expect(existsSync(join(brainDir, "conv-effort-match"))).toBe(false);
    }

    // 2. Mismatched and mixed observed efforts are reported verbatim, never overwritten with requested --effort
    {
      const { bin } = createFakeAgyCli({
        conversationId: "conv-effort-mismatch",
        persistBrain: true,
        transcriptRecords: [
          { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-low" },
          { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-medium" },
        ],
        reply: "done",
      });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--full-access", "--effort", "high", "--no-session-persistence", "--output-format", "stream-json"],
        { input: "hi", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status, run.stderr).toBe(0);
      const events = run.stdout.trim().split("\n").map((l) => JSON.parse(l));
      expect(events[2].efforts).toEqual({ low: 1, medium: 1 });
    }

    // 3. Transcript lacking PLANNER_RESPONSE effort or missing transcript -> omits efforts (no fabrication)
    for (const [id, opts] of [
      ["conv-effort-none", { persistBrain: true, transcriptRecords: [{ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon" }] }],
      ["conv-effort-notx", { persistBrain: false }],
    ]) {
      const { bin } = createFakeAgyCli({ conversationId: id, reply: "done", ...opts });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--full-access", "--effort", "high", "--no-session-persistence", "--output-format", "stream-json"],
        { input: "hi", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status, run.stderr).toBe(0);
      const events = run.stdout.trim().split("\n").map((l) => JSON.parse(l));
      expect(events[2].efforts).toBeUndefined();
    }

    // 4. Timeout after a PLANNER_RESPONSE turn emits observed efforts on partial init and still cleans up
    {
      const { bin } = createFakeAgyCli({
        conversationId: "conv-effort-timeout-after",
        persistBrain: true,
        transcriptRecords: [{ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-4-neon-low" }],
        stepsBeforeHang: [{ step_index: 1, state: "RUNNING", step_type: "agent_response", text_delta: "partial" }],
        hangMs: 10_000,
      });
      const run = spawnSync(
        process.execPath,
        [AGY_RUN, "--cwd", work, "--full-access", "--effort", "high", "--no-session-persistence", "--timeout", String(POST_INIT_TIMEOUT_MS), "--output-format", "stream-json"],
        { input: "slow", encoding: "utf8", env: { ...process.env, HOME: home, AGY_RUN_BIN: bin } },
      );
      expect(run.status).toBe(AGY_TIMEOUT_EXIT_CODE);
      const events = run.stdout.trim().split("\n").map((l) => JSON.parse(l));
      expect(events[0]).toMatchObject({ type: "system", subtype: "init", efforts: { low: 1 } });
      expect(events[1]).toMatchObject({ type: "assistant", message: { model: "gemini-4-neon-low" } });
      expect(existsSync(join(brainDir, "conv-effort-timeout-after"))).toBe(false);
    }

    // 5. readPersistedTranscriptTelemetry handles explicit effort field, traversal ids, and extraHomes fallback
    const extraHome = join(scratch, "extra-home");
    const extraLogs = join(extraHome, ".gemini", "antigravity-cli", "brain", "conv-extra", ".system_generated", "logs");
    mkdirSync(extraLogs, { recursive: true });
    writeFileSync(
      join(extraLogs, "transcript.jsonl"),
      `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", effort: "xhigh", model: "gemini-4-neon" })}\n`,
    );
    expect(readPersistedTranscriptTelemetry(home, "conv-extra", { extraHomes: [extraHome] })).toEqual({
      efforts: { xhigh: 1 },
      model: "gemini-4-neon",
    });
    expect(readPersistedTranscriptTelemetry(home, "../escape")).toEqual({ efforts: null, model: null });
  }, 15_000);
});

describe("extractJsonFromText", () => {
  test("skips non-JSON fenced blocks and parses a subsequent json-tagged fence", () => {
    const input = [
      "Here is the code snippet:",
      "```js",
      "const x = 1;",
      "console.log(x);",
      "```",
      "And the structured output:",
      "```json",
      '{"ok": true, "count": 2}',
      "```",
    ].join("\n");
    expect(extractJsonFromText(input)).toEqual({ ok: true, count: 2 });

    // Uppercase JSON tag, CRLF line endings, and info string metadata
    expect(extractJsonFromText('```bash\necho hi\n```\r\n```JSON title="out.json"\r\n[1, 2]\r\n```')).toEqual([1, 2]);
  });

  test("prefers json-tagged fences over untagged and other-tagged fences, and handles multiple json fences", () => {
    const jsThenJson = [
      "```js",
      '{"source": "js"}',
      "```",
      "```",
      '{"source": "untagged"}',
      "```",
      "```json",
      '{"source": "json"}',
      "```",
    ].join("\n");
    expect(extractJsonFromText(jsThenJson)).toEqual({ source: "json" });

    // Untagged preferred over other-tagged when no json-tagged fence is present
    const jsThenUntagged = [
      "```js",
      '{"source": "js"}',
      "```",
      "```",
      '{"source": "untagged"}',
      "```",
    ].join("\n");
    expect(extractJsonFromText(jsThenUntagged)).toEqual({ source: "untagged" });

    // Falls back to other-tagged fence when it is the only valid fenced JSON
    expect(extractJsonFromText('```javascript\n{"only": true}\n```')).toEqual({ only: true });

    // Invalid json fence skipped; multiple valid json fences pick the last valid one
    expect(extractJsonFromText('```json\n{invalid\n```\n```json\n{"step": 1}\n```\n```json\n{"step": 2}\n```')).toEqual({ step: 2 });
  });

  test("falls through to brace/bracket and extractLastBalancedJson scanners when fences are non-JSON", () => {
    // Non-JSON tagged fence followed by bare JSON (brace/bracket scanner)
    const jsThenBare = [
      "```js",
      "const x = 1;",
      "```",
      '{"ok": true}',
    ].join("\n");
    expect(extractJsonFromText(jsThenBare)).toEqual({ ok: true });

    // Untagged non-JSON fence containing braces followed by bare JSON (extractLastBalancedJson scanner)
    const untaggedBracesThenBare = [
      "```",
      "function demo() { return 1; }",
      "```",
      '{"ok": false}',
      '{"ok": true}',
    ].join("\n");
    expect(extractJsonFromText(untaggedBracesThenBare)).toEqual({ ok: true });

    // JSON value containing triple backticks inside a json fence falls through cleanly
    expect(extractJsonFromText('```json\n{"snippet": "```js\\nconst a = 1;\\n```"}\n```')).toEqual({
      snippet: "```js\nconst a = 1;\n```",
    });

    // Inline fences and falsy JSON primitives
    expect(extractJsonFromText('```json {"inline": true}```')).toEqual({ inline: true });
    expect(extractJsonFromText('```{"inline": 1}```')).toEqual({ inline: 1 });
    expect(extractJsonFromText("```json\nfalse\n```")).toBe(false);
    expect(extractJsonFromText("```json\n0\n```")).toBe(0);
    expect(extractJsonFromText("```json\nnull\n```")).toBeNull();
  });

  test("throws a descriptive error (not SyntaxError) when no valid JSON exists", () => {
    const cases = [
      "```js\nconst x = 1;\n```",
      "```json\n{not valid json}\n```",
      "```\njust plain text\n```\nstill not json",
      "no fences and no json",
      "   ",
    ];
    for (const bad of cases) {
      let thrown;
      try {
        extractJsonFromText(bad);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown).not.toBeInstanceOf(SyntaxError);
      expect(thrown.message).toContain("Could not extract JSON from model output:");
    }
  });
});

describe("agy-run lossless conversation_id and transcript_path JSON output", () => {
  test("--output-format json reports conversation_id and prefers transcript_full.jsonl over transcript.jsonl", () => {
    const home = createTestHome("transcript-home");
    const work = join(scratch, "work-transcript-ok");
    mkdirSync(work, { recursive: true });

    const convId = "conv-json-lossless-01";
    const logsDir = join(home, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    const compactPath = join(logsDir, "transcript.jsonl");
    const fullPath = join(logsDir, "transcript_full.jsonl");
    writeFileSync(compactPath, JSON.stringify({ type: "USER_INPUT", content: "hi" }) + "\n");
    writeFileSync(fullPath, JSON.stringify({ type: "USER_INPUT", content: "hi full" }) + "\n");

    const { bin } = createFakeAgyCli({
      conversationId: convId,
      reply: "done",
    });

    const run = spawnSync(
      process.execPath,
      [AGY_RUN, "--cwd", work, "--full-access", "--output-format", "json"],
      {
        input: "hello",
        encoding: "utf8",
        env: { ...process.env, HOME: home, AGY_RUN_BIN: bin },
      },
    );
    expect(run.status, run.stderr).toBe(0);
    const out = JSON.parse(run.stdout.trim());
    expect(out.is_error).toBe(false);
    expect(out.session_id).toBe(convId);
    expect(out.conversation_id).toBe(convId);
    expect(out.transcript_path).toBe(fullPath);
    expect(out.transcript_full_path).toBe(fullPath);
    expect(out.transcript_compact_path).toBe(compactPath);
  });

  test("--output-format json preserves conversation_id in stderr on error after init without polluting stdout", () => {
    const home = createTestHome("transcript-err-home");
    const work = join(scratch, "work-transcript-err");
    mkdirSync(work, { recursive: true });

    const convId = "conv-json-fail-02";
    const logsDir = join(home, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    const fullPath = join(logsDir, "transcript_full.jsonl");
    writeFileSync(fullPath, JSON.stringify({ type: "USER_INPUT", content: "failing prompt" }) + "\n");

    const { bin } = createFakeAgyCli({
      conversationId: convId,
      status: "FAILED",
      error: "model crashed",
      exitCode: 0,
    });

    const run = spawnSync(
      process.execPath,
      [AGY_RUN, "--cwd", work, "--full-access", "--output-format", "json"],
      {
        input: "hello",
        encoding: "utf8",
        env: { ...process.env, HOME: home, AGY_RUN_BIN: bin },
      },
    );
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("model crashed");
    expect(run.stderr).toContain(`(conversation_id=${convId})`);
  });
});

describe("agy-run cockpit read-deny paths", () => {
  test("internalDenyPaths denies Orca macOS/XDG state, T3/Orca SQLite DBs (+ -wal/-shm), T3CODE_HOME, and disabled cockpits from cockpit-paths.toml", () => {
    const home = createTestHome("cockpit-deny-home");
    const work = join(scratch, "work-cockpit-deny");
    const customT3 = join(scratch, "custom-t3");
    const orcaMacDir = join(home, "Library", "Application Support", "orca");
    const orcaXdgDir = join(home, ".orca");
    const defaultT3Userdata = join(home, ".t3", "userdata");
    const customT3Providers = join(customT3, "userdata", "providers", "antigravity", "h1", "antigravity-acp");
    const herdrSessions = join(home, ".herdr", "sessions", "s1");
    const herdrUserdata = join(home, ".herdr", "userdata");
    const localStateAgents = join(home, ".local", "state", "agents");

    mkdirSync(work, { recursive: true });
    mkdirSync(join(orcaMacDir, "agy-sessions", "s1", "brain", "c1", ".system_generated", "logs"), { recursive: true });
    mkdirSync(join(orcaMacDir, "profiles", "local-default"), { recursive: true });
    mkdirSync(join(orcaXdgDir, "userdata"), { recursive: true });
    mkdirSync(defaultT3Userdata, { recursive: true });
    mkdirSync(customT3Providers, { recursive: true });
    mkdirSync(herdrSessions, { recursive: true });
    mkdirSync(herdrUserdata, { recursive: true });
    mkdirSync(localStateAgents, { recursive: true });

    writeFileSync(
      join(localStateAgents, "cockpit-paths.local.toml"),
      [
        "schema_version = 1",
        "[[cockpits]]",
        'id = "herdr"',
        "enabled = false",
        'transcript_globs = ["~/.herdr/sessions/*/transcript.jsonl"]',
        "[cockpits.profiler]",
        'sqlite_db = "~/.herdr/userdata/herdr.sqlite"',
      ].join("\n"),
    );

    const orcaTranscript = join(orcaMacDir, "agy-sessions", "s1", "brain", "c1", ".system_generated", "logs", "transcript.jsonl");
    const orcaProfileDb = join(orcaMacDir, "profiles", "local-default", "profile-state.db");
    const orcaDomainDb = join(orcaMacDir, "agent-session-domain.db");
    const orcaXdgDb = join(orcaXdgDir, "userdata", "state.sqlite");
    const t3Db = join(defaultT3Userdata, "statev2.sqlite");
    const t3DbWal = join(defaultT3Userdata, "statev2.sqlite-wal");
    const t3DbShm = join(defaultT3Userdata, "statev2.sqlite-shm");
    const t3Settings = join(defaultT3Userdata, "settings.json");
    const customT3Token = join(customT3Providers, "acp_token.json");
    const customT3Db = join(customT3, "userdata", "statev2.sqlite");
    const customT3DbWal = join(customT3, "userdata", "statev2.sqlite-wal");
    const herdrTranscript = join(herdrSessions, "transcript.jsonl");
    const herdrDb = join(herdrUserdata, "herdr.sqlite");
    const herdrDbShm = join(herdrUserdata, "herdr.sqlite-shm");
    const orcaSibling = join(home, "Library", "Application Support", "orca-notes.txt");

    for (const file of [
      orcaTranscript,
      orcaProfileDb,
      orcaDomainDb,
      orcaXdgDb,
      t3Db,
      t3DbWal,
      t3DbShm,
      t3Settings,
      customT3Token,
      customT3Db,
      customT3DbWal,
      herdrTranscript,
      herdrDb,
      herdrDbShm,
      orcaSibling,
    ]) {
      writeFileSync(file, "data\n");
    }

    const deniedFiles = [
      orcaTranscript,
      orcaProfileDb,
      orcaDomainDb,
      orcaXdgDb,
      t3Db,
      t3DbWal,
      t3DbShm,
      customT3Token,
      customT3Db,
      customT3DbWal,
      herdrTranscript,
      herdrDb,
      herdrDbShm,
    ];
    const allowedFiles = [t3Settings, orcaSibling];

    const { bin, logFile } = createFakeAgyCli({
      hookChecks: [
        ...allowedFiles.map((p) => ({ cwd: work, toolCall: { name: "read_file", args: { Path: p } } })),
        ...deniedFiles.map((p) => ({ cwd: work, toolCall: { name: "read_file", args: { Path: p } } })),
        ...deniedFiles.map((p) => ({ cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: p } } })),
      ],
      reply: "done",
    });

    const run = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--permission-mode", "acceptEdits",
        "--tools", "Read",
        "--strict-mcp-config",
        "--output-format", "stream-json",
      ],
      {
        input: "Inspect cockpit state",
        encoding: "utf8",
        env: { ...process.env, HOME: home, T3CODE_HOME: customT3, AGY_RUN_BIN: bin },
      },
    );
    expect(run.status, run.stderr).toBe(0);

    const log = JSON.parse(readFileSync(logFile, "utf8"));
    const results = log.hookResults.map((r) => ({ tool: r.tool, path: r.path, decision: r.output?.decision }));
    expect(results).toEqual([
      ...allowedFiles.map((p) => ({ tool: "read_file", path: p, decision: "allow" })),
      ...deniedFiles.map((p) => ({ tool: "read_file", path: p, decision: "deny" })),
      ...deniedFiles.map((p) => ({ tool: "view_file", path: p, decision: "deny" })),
    ]);
  });

  test("internalDenyPaths denies custom [core].exclude_paths file, directory, and missing entries from cockpit-paths.local.toml", () => {
    const home = createTestHome("exclude-paths-deny-home");
    const work = join(scratch, "work-exclude-paths-deny");
    const secretDir = join(home, ".config", "custom-vault");
    const secretDirFile = join(secretDir, "token.json");
    const secretFile = join(home, ".config", "custom-signing.key");
    const missingSecret = join(home, ".config", "future-secret");
    const missingSecretNested = join(missingSecret, "nested.key");
    const allowedSibling = join(home, ".config", "custom-vault-notes.txt");
    const allowedWorkFile = join(work, "readme.txt");
    const localStateAgents = join(home, ".local", "state", "agents");

    mkdirSync(work, { recursive: true });
    mkdirSync(secretDir, { recursive: true });
    mkdirSync(localStateAgents, { recursive: true });
    writeFileSync(secretDirFile, '{"token":"secret"}\n');
    writeFileSync(secretFile, "private-key\n");
    writeFileSync(allowedSibling, "notes\n");
    writeFileSync(allowedWorkFile, "ok\n");
    writeFileSync(
      join(localStateAgents, "cockpit-paths.local.toml"),
      [
        "schema_version = 1",
        "[core]",
        "exclude_paths = [",
        '  "~/.config/custom-vault",',
        '  "~/.config/custom-signing.key",',
        '  "~/.config/future-secret",',
        "]",
      ].join("\n"),
    );

    const deniedFiles = [secretDirFile, secretFile, missingSecret, missingSecretNested];
    const allowedFiles = [allowedWorkFile, allowedSibling];

    const { bin, logFile } = createFakeAgyCli({
      hookChecks: [
        ...allowedFiles.map((p) => ({ cwd: work, toolCall: { name: "read_file", args: { Path: p } } })),
        ...deniedFiles.map((p) => ({ cwd: work, toolCall: { name: "read_file", args: { Path: p } } })),
        ...deniedFiles.map((p) => ({ cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: p } } })),
      ],
      reply: "done",
    });

    const childEnv = { ...process.env, HOME: home, AGY_RUN_BIN: bin };
    delete childEnv.COCKPIT_PATHS_LOCAL;
    delete childEnv.COCKPIT_PATHS_CONFIG;

    const run = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--permission-mode", "acceptEdits",
        "--tools", "Read",
        "--strict-mcp-config",
        "--output-format", "stream-json",
      ],
      {
        input: "Inspect secret exclusions",
        encoding: "utf8",
        env: childEnv,
      },
    );
    expect(run.status, run.stderr).toBe(0);

    const log = JSON.parse(readFileSync(logFile, "utf8"));
    const results = log.hookResults.map((r) => ({ tool: r.tool, path: r.path, decision: r.output?.decision }));
    expect(results).toEqual([
      ...allowedFiles.map((p) => ({ tool: "read_file", path: p, decision: "allow" })),
      ...deniedFiles.map((p) => ({ tool: "read_file", path: p, decision: "deny" })),
      ...deniedFiles.map((p) => ({ tool: "view_file", path: p, decision: "deny" })),
    ]);
  });

  test("internalDenyPaths denies default ~/.local/share/agent-board/token and relative/tilde BOARD_HOME/token (direct and symlink) while allowing worktrees", () => {
    const home = createTestHome("board-token-deny-home");
    const work = join(scratch, "board-token-work");
    const defaultBoardDir = join(home, ".local", "share", "agent-board");
    const defaultToken = join(defaultBoardDir, "token");
    const defaultWorktreeFile = join(defaultBoardDir, "worktrees", "repo", "run-1", "index.js");
    const relBoardDir = join(work, "rel-board");
    const relToken = join(relBoardDir, "token");
    const relWorktreeFile = join(relBoardDir, "worktrees", "repo", "run-2", "index.js");
    const relTokenBak = join(relBoardDir, "token.bak");
    const linkToDefaultToken = join(work, "link-default-token");
    const linkToRelToken = join(work, "link-rel-token");

    mkdirSync(work, { recursive: true });
    mkdirSync(join(defaultBoardDir, "worktrees", "repo", "run-1"), { recursive: true });
    mkdirSync(join(relBoardDir, "worktrees", "repo", "run-2"), { recursive: true });
    writeFileSync(defaultToken, "default-device-token\n", { mode: 0o600 });
    writeFileSync(defaultWorktreeFile, "export const ok = 1;\n");
    writeFileSync(relToken, "rel-device-token\n", { mode: 0o600 });
    writeFileSync(relWorktreeFile, "export const ok = 2;\n");
    writeFileSync(relTokenBak, "backup-note\n");
    symlinkSync(defaultToken, linkToDefaultToken);
    symlinkSync(relToken, linkToRelToken);

    const deniedFiles = [defaultToken, relToken, linkToDefaultToken, linkToRelToken];
    const allowedFiles = [defaultWorktreeFile, relWorktreeFile, relTokenBak];

    const { bin, logFile } = createFakeAgyCli({
      hookChecks: [
        ...allowedFiles.map((p) => ({ cwd: work, toolCall: { name: "read_file", args: { Path: p } } })),
        ...deniedFiles.map((p) => ({ cwd: work, toolCall: { name: "read_file", args: { Path: p } } })),
        ...deniedFiles.map((p) => ({ cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: p } } })),
      ],
      reply: "done",
    });

    const childEnv = { ...process.env, HOME: home, BOARD_HOME: "rel-board", AGY_RUN_BIN: bin };
    delete childEnv.COCKPIT_PATHS_LOCAL;
    delete childEnv.COCKPIT_PATHS_CONFIG;

    const run = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--permission-mode", "acceptEdits",
        "--tools", "Read",
        "--strict-mcp-config",
        "--output-format", "stream-json",
      ],
      {
        input: "Inspect board token deny",
        encoding: "utf8",
        env: childEnv,
      },
    );
    expect(run.status, run.stderr).toBe(0);

    const log = JSON.parse(readFileSync(logFile, "utf8"));
    const results = log.hookResults.map((r) => ({ tool: r.tool, path: r.path, decision: r.output?.decision }));
    expect(results).toEqual([
      ...allowedFiles.map((p) => ({ tool: "read_file", path: p, decision: "allow" })),
      ...deniedFiles.map((p) => ({ tool: "read_file", path: p, decision: "deny" })),
      ...deniedFiles.map((p) => ({ tool: "view_file", path: p, decision: "deny" })),
    ]);

    // Also verify tilde-prefixed BOARD_HOME
    const tildeBoardDir = join(home, "custom-tilde-board");
    const tildeToken = join(tildeBoardDir, "token");
    const tildeWorktreeFile = join(tildeBoardDir, "worktrees", "repo", "run-3", "index.js");
    mkdirSync(join(tildeBoardDir, "worktrees", "repo", "run-3"), { recursive: true });
    writeFileSync(tildeToken, "tilde-device-token\n", { mode: 0o600 });
    writeFileSync(tildeWorktreeFile, "export const ok = 3;\n");

    const tildeMock = createFakeAgyCli({
      hookChecks: [
        { cwd: work, toolCall: { name: "read_file", args: { Path: tildeWorktreeFile } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: tildeToken } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: defaultToken } } },
      ],
      reply: "done",
    });
    const tildeEnv = { ...childEnv, BOARD_HOME: "~/custom-tilde-board", AGY_RUN_BIN: tildeMock.bin };
    const tildeRun = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--permission-mode", "acceptEdits",
        "--tools", "Read",
        "--strict-mcp-config",
        "--output-format", "stream-json",
      ],
      {
        input: "Inspect tilde board token deny",
        encoding: "utf8",
        env: tildeEnv,
      },
    );
    expect(tildeRun.status, tildeRun.stderr).toBe(0);
    const tildeLog = JSON.parse(readFileSync(tildeMock.logFile, "utf8"));
    expect(tildeLog.hookResults.map((r) => ({ path: r.path, decision: r.output?.decision }))).toEqual([
      { path: tildeWorktreeFile, decision: "allow" },
      { path: tildeToken, decision: "deny" },
      { path: defaultToken, decision: "deny" },
    ]);
  });

  test("internalDenyPaths denies default ~/.config/gh/hosts.yml, relative/tilde GH_CONFIG_DIR/hosts.yml, and relative/tilde XDG_CONFIG_HOME/gh/hosts.yml (direct and symlink) while allowing sibling ~/.config files and gh CLI commands", () => {
    const home = createTestHome("gh-hosts-deny-home");
    const work = join(scratch, "gh-hosts-work");
    const defaultConfigDir = join(home, ".config");
    const defaultGhDir = join(defaultConfigDir, "gh");
    const defaultHosts = join(defaultGhDir, "hosts.yml");
    const defaultGhConfig = join(defaultGhDir, "config.yml");
    const defaultHostsBak = join(defaultGhDir, "hosts.yml.bak");
    const siblingDotfile = join(defaultConfigDir, "nvim", "init.lua");

    const relGhDir = join(work, "rel-gh");
    const relGhHosts = join(relGhDir, "hosts.yml");
    const relGhConfig = join(relGhDir, "config.yml");

    const relXdgDir = join(work, "rel-xdg");
    const relXdgHosts = join(relXdgDir, "gh", "hosts.yml");
    const relXdgGhConfig = join(relXdgDir, "gh", "config.yml");
    const relXdgOther = join(relXdgDir, "other", "settings.toml");

    const linkToDefaultHosts = join(work, "link-default-gh-hosts.yml");
    const linkToRelGhHosts = join(work, "link-rel-gh-hosts.yml");
    const linkToRelXdgHosts = join(work, "link-rel-xdg-hosts.yml");

    mkdirSync(defaultGhDir, { recursive: true });
    mkdirSync(join(defaultConfigDir, "nvim"), { recursive: true });
    mkdirSync(relGhDir, { recursive: true });
    mkdirSync(join(relXdgDir, "gh"), { recursive: true });
    mkdirSync(join(relXdgDir, "other"), { recursive: true });
    writeFileSync(defaultHosts, "github.com:\n  oauth_token: gho_default\n", { mode: 0o600 });
    writeFileSync(defaultGhConfig, "git_protocol: ssh\n");
    writeFileSync(defaultHostsBak, "backup-note\n");
    writeFileSync(siblingDotfile, "-- nvim config\n");
    writeFileSync(relGhHosts, "github.com:\n  oauth_token: gho_rel\n", { mode: 0o600 });
    writeFileSync(relGhConfig, "git_protocol: https\n");
    writeFileSync(relXdgHosts, "github.com:\n  oauth_token: gho_rel_xdg\n", { mode: 0o600 });
    writeFileSync(relXdgGhConfig, "git_protocol: ssh\n");
    writeFileSync(relXdgOther, "ok = true\n");
    symlinkSync(defaultHosts, linkToDefaultHosts);
    symlinkSync(relGhHosts, linkToRelGhHosts);
    symlinkSync(relXdgHosts, linkToRelXdgHosts);

    const deniedFiles = [
      defaultHosts,
      relGhHosts,
      relXdgHosts,
      linkToDefaultHosts,
      linkToRelGhHosts,
      linkToRelXdgHosts,
    ];
    const allowedFiles = [
      defaultGhConfig,
      defaultHostsBak,
      siblingDotfile,
      relGhConfig,
      relXdgGhConfig,
      relXdgOther,
    ];

    const { bin, logFile } = createFakeAgyCli({
      hookChecks: [
        ...allowedFiles.map((p) => ({ cwd: work, toolCall: { name: "read_file", args: { Path: p } } })),
        ...deniedFiles.map((p) => ({ cwd: work, toolCall: { name: "read_file", args: { Path: p } } })),
        ...deniedFiles.map((p) => ({ cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: p } } })),
        { cwd: work, toolCall: { name: "edit_file", args: { Path: relGhHosts, Target: "a", Replacement: "b" } } },
        { cwd: work, toolCall: { name: "write_file", args: { Path: relXdgHosts, Content: "x" } } },
        { cwd: work, toolCall: { name: "run_command", args: { CommandLine: "gh auth status" } } },
      ],
      reply: "done",
    });

    const childEnv = {
      ...process.env,
      HOME: home,
      GH_CONFIG_DIR: "rel-gh",
      XDG_CONFIG_HOME: "rel-xdg",
      AGY_RUN_BIN: bin,
    };
    delete childEnv.COCKPIT_PATHS_LOCAL;
    delete childEnv.COCKPIT_PATHS_CONFIG;

    const run = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--tools", "Read,Edit,Write,Bash",
        "--strict-mcp-config",
        "--output-format", "stream-json",
      ],
      {
        input: "Inspect gh hosts deny",
        encoding: "utf8",
        env: childEnv,
      },
    );
    expect(run.status, run.stderr).toBe(0);

    const log = JSON.parse(readFileSync(logFile, "utf8"));
    const results = log.hookResults.map((r) => ({ tool: r.tool, path: r.path, decision: r.output?.decision }));
    expect(results).toEqual([
      ...allowedFiles.map((p) => ({ tool: "read_file", path: p, decision: "allow" })),
      ...deniedFiles.map((p) => ({ tool: "read_file", path: p, decision: "deny" })),
      ...deniedFiles.map((p) => ({ tool: "view_file", path: p, decision: "deny" })),
      { tool: "edit_file", path: relGhHosts, decision: "deny" },
      { tool: "write_file", path: relXdgHosts, decision: "deny" },
      { tool: "run_command", path: null, decision: "allow" },
    ]);

    // Also verify tilde-prefixed GH_CONFIG_DIR and XDG_CONFIG_HOME
    const tildeGhDir = join(home, "custom-tilde-gh");
    const tildeGhHosts = join(tildeGhDir, "hosts.yml");
    const tildeGhConfig = join(tildeGhDir, "config.yml");
    const tildeXdgDir = join(home, "custom-tilde-xdg");
    const tildeXdgHosts = join(tildeXdgDir, "gh", "hosts.yml");
    const tildeXdgOther = join(tildeXdgDir, "other", "settings.toml");
    mkdirSync(tildeGhDir, { recursive: true });
    mkdirSync(join(tildeXdgDir, "gh"), { recursive: true });
    mkdirSync(join(tildeXdgDir, "other"), { recursive: true });
    writeFileSync(tildeGhHosts, "github.com:\n  oauth_token: gho_tilde\n", { mode: 0o600 });
    writeFileSync(tildeGhConfig, "git_protocol: ssh\n");
    writeFileSync(tildeXdgHosts, "github.com:\n  oauth_token: gho_tilde_xdg\n", { mode: 0o600 });
    writeFileSync(tildeXdgOther, "ok = true\n");

    const tildeMock = createFakeAgyCli({
      hookChecks: [
        { cwd: work, toolCall: { name: "read_file", args: { Path: tildeGhConfig } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: tildeXdgOther } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: tildeGhHosts } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: tildeXdgHosts } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: defaultHosts } } },
      ],
      reply: "done",
    });
    const tildeEnv = {
      ...childEnv,
      GH_CONFIG_DIR: "~/custom-tilde-gh",
      XDG_CONFIG_HOME: "~/custom-tilde-xdg",
      AGY_RUN_BIN: tildeMock.bin,
    };
    const tildeRun = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--permission-mode", "acceptEdits",
        "--tools", "Read",
        "--strict-mcp-config",
        "--output-format", "stream-json",
      ],
      {
        input: "Inspect tilde gh hosts deny",
        encoding: "utf8",
        env: tildeEnv,
      },
    );
    expect(tildeRun.status, tildeRun.stderr).toBe(0);
    const tildeLog = JSON.parse(readFileSync(tildeMock.logFile, "utf8"));
    expect(tildeLog.hookResults.map((r) => ({ path: r.path, decision: r.output?.decision }))).toEqual([
      { path: tildeGhConfig, decision: "allow" },
      { path: tildeXdgOther, decision: "allow" },
      { path: tildeGhHosts, decision: "deny" },
      { path: tildeXdgHosts, decision: "deny" },
      { path: defaultHosts, decision: "deny" },
    ]);
  });

  test("internalDenyPaths denies default ~/.local/share/shell/secrets.zsh and relative/tilde XDG_DATA_HOME/shell/secrets.zsh (direct, tilde, .., and symlink) while allowing sibling ~/.local/share files", () => {
    const home = createTestHome("shell-secrets-deny-home");
    const work = join(scratch, "shell-secrets-work");
    const defaultDataDir = join(home, ".local", "share");
    const defaultShellDir = join(defaultDataDir, "shell");
    const defaultSecrets = join(defaultShellDir, "secrets.zsh");
    const defaultProfile = join(defaultShellDir, "profile.zsh");
    const defaultSecretsBak = join(defaultShellDir, "secrets.zsh.bak");
    const siblingShareFile = join(defaultDataDir, "other", "notes.txt");

    const relXdgDataDir = join(work, "rel-xdg-data");
    const relXdgSecrets = join(relXdgDataDir, "shell", "secrets.zsh");
    const relXdgProfile = join(relXdgDataDir, "shell", "profile.zsh");
    const relXdgOther = join(relXdgDataDir, "other", "notes.txt");

    const linkToDefaultSecrets = join(work, "link-default-shell-secrets.zsh");
    const linkToRelXdgSecrets = join(work, "link-rel-xdg-shell-secrets.zsh");

    mkdirSync(defaultShellDir, { recursive: true });
    mkdirSync(join(defaultDataDir, "other"), { recursive: true });
    mkdirSync(join(relXdgDataDir, "shell"), { recursive: true });
    mkdirSync(join(relXdgDataDir, "other"), { recursive: true });
    writeFileSync(defaultSecrets, "export RIOT_KEY='default-secret'\n", { mode: 0o600 });
    writeFileSync(defaultProfile, "# profile\n");
    writeFileSync(defaultSecretsBak, "# backup\n");
    writeFileSync(siblingShareFile, "ok\n");
    writeFileSync(relXdgSecrets, "export RIOT_KEY='rel-xdg-secret'\n", { mode: 0o600 });
    writeFileSync(relXdgProfile, "# rel profile\n");
    writeFileSync(relXdgOther, "ok\n");
    symlinkSync(defaultSecrets, linkToDefaultSecrets);
    symlinkSync(relXdgSecrets, linkToRelXdgSecrets);

    const deniedFiles = [
      defaultSecrets,
      "~/.local/share/shell/secrets.zsh",
      relXdgSecrets,
      "rel-xdg-data/other/../shell/secrets.zsh",
      linkToDefaultSecrets,
      linkToRelXdgSecrets,
    ];
    const allowedFiles = [
      defaultProfile,
      defaultSecretsBak,
      siblingShareFile,
      relXdgProfile,
      relXdgOther,
    ];

    const { bin, logFile } = createFakeAgyCli({
      hookChecks: [
        ...allowedFiles.map((p) => ({ cwd: work, toolCall: { name: "read_file", args: { Path: p } } })),
        ...deniedFiles.map((p) => ({ cwd: work, toolCall: { name: "read_file", args: { Path: p } } })),
        ...deniedFiles.map((p) => ({ cwd: work, toolCall: { name: "view_file", args: { AbsolutePath: p } } })),
        { cwd: work, toolCall: { name: "edit_file", args: { Path: relXdgSecrets, Target: "a", Replacement: "b" } } },
        { cwd: work, toolCall: { name: "write_file", args: { Path: defaultSecrets, Content: "x" } } },
      ],
      reply: "done",
    });

    const childEnv = {
      ...process.env,
      HOME: home,
      XDG_DATA_HOME: "rel-xdg-data",
      AGY_RUN_BIN: bin,
    };
    delete childEnv.COCKPIT_PATHS_LOCAL;
    delete childEnv.COCKPIT_PATHS_CONFIG;

    const run = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--tools", "Read,Edit,Write,Bash",
        "--strict-mcp-config",
        "--output-format", "stream-json",
      ],
      {
        input: "Inspect shell secrets deny",
        encoding: "utf8",
        env: childEnv,
      },
    );
    expect(run.status, run.stderr).toBe(0);

    const log = JSON.parse(readFileSync(logFile, "utf8"));
    const results = log.hookResults.map((r) => ({ tool: r.tool, path: r.path, decision: r.output?.decision }));
    expect(results).toEqual([
      ...allowedFiles.map((p) => ({ tool: "read_file", path: p, decision: "allow" })),
      ...deniedFiles.map((p) => ({ tool: "read_file", path: p, decision: "deny" })),
      ...deniedFiles.map((p) => ({ tool: "view_file", path: p, decision: "deny" })),
      { tool: "edit_file", path: relXdgSecrets, decision: "deny" },
      { tool: "write_file", path: defaultSecrets, decision: "deny" },
    ]);

    // Also verify tilde-prefixed XDG_DATA_HOME
    const tildeXdgDir = join(home, "custom-tilde-xdg-data");
    const tildeXdgSecrets = join(tildeXdgDir, "shell", "secrets.zsh");
    const tildeXdgOther = join(tildeXdgDir, "other", "notes.txt");
    mkdirSync(join(tildeXdgDir, "shell"), { recursive: true });
    mkdirSync(join(tildeXdgDir, "other"), { recursive: true });
    writeFileSync(tildeXdgSecrets, "export RIOT_KEY='tilde-xdg-secret'\n", { mode: 0o600 });
    writeFileSync(tildeXdgOther, "ok\n");

    const tildeMock = createFakeAgyCli({
      hookChecks: [
        { cwd: work, toolCall: { name: "read_file", args: { Path: tildeXdgOther } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: tildeXdgSecrets } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: "~/custom-tilde-xdg-data/shell/secrets.zsh" } } },
        { cwd: work, toolCall: { name: "read_file", args: { Path: defaultSecrets } } },
      ],
      reply: "done",
    });
    const tildeEnv = {
      ...childEnv,
      XDG_DATA_HOME: "~/custom-tilde-xdg-data",
      AGY_RUN_BIN: tildeMock.bin,
    };
    const tildeRun = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--permission-mode", "acceptEdits",
        "--tools", "Read",
        "--strict-mcp-config",
        "--output-format", "stream-json",
      ],
      {
        input: "Inspect tilde shell secrets deny",
        encoding: "utf8",
        env: tildeEnv,
      },
    );
    expect(tildeRun.status, tildeRun.stderr).toBe(0);
    const tildeLog = JSON.parse(readFileSync(tildeMock.logFile, "utf8"));
    expect(tildeLog.hookResults.map((r) => ({ path: r.path, decision: r.output?.decision }))).toEqual([
      { path: tildeXdgOther, decision: "allow" },
      { path: tildeXdgSecrets, decision: "deny" },
      { path: "~/custom-tilde-xdg-data/shell/secrets.zsh", decision: "deny" },
      { path: defaultSecrets, decision: "deny" },
    ]);
  });
});

describe("agy-run multi-turn stream-json, --mcp-config, and lifecycle hooks", () => {
  test("allowedMcpServers permits only declared MCP servers and keeps --strict-mcp-config without --mcp-config deny-all", () => {
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });

    expect(isMcpToolAllowed("call_mcp_tool", { ServerName: "board", ToolName: "task_claim" }, ["board"])).toBe(true);
    expect(isMcpToolAllowed("call_mcp_tool", { ServerName: "desktop", ToolName: "screenshot" }, ["board"])).toBe(false);
    expect(isMcpToolAllowed("call_mcp_tool", {}, ["board"])).toBe(false);
    expect(isMcpToolAllowed("mcp_board_task_claim", {}, ["board"])).toBe(true);
    expect(isMcpToolAllowed("mcp__board__task_claim", {}, ["board"])).toBe(true);
    expect(isMcpToolAllowed("mcp__other__op", {}, ["board"])).toBe(false);

    // Without allowedMcpServers, strictMcp still denies mcp(*) everywhere.
    const strictOnly = buildAgyPolicy({ cwd: work, fullAccess: true, strictMcp: true });
    expect(buildAgyCliSettings(strictOnly).permissions.deny).toContain("mcp(*)");
    expect(evaluateToolCall(strictOnly, { cwd: work, toolCall: { name: "call_mcp_tool", args: { ServerName: "board", ToolName: "task_claim" } } }).decision).toBe("deny");

    // With allowedMcpServers, cliSettings omits blanket mcp(*) while PreToolUse enforces the exact server allowlist.
    const withBoard = buildAgyPolicy({ cwd: work, fullAccess: true, strictMcp: true, allowedMcpServers: ["board"] });
    expect(buildAgyCliSettings(withBoard).permissions.deny ?? []).not.toContain("mcp(*)");
    expect(evaluateToolCall(withBoard, { cwd: work, toolCall: { name: "call_mcp_tool", args: { ServerName: "board", ToolName: "task_claim" } } })).toEqual({ decision: "allow" });
    expect(evaluateToolCall(withBoard, { cwd: work, toolCall: { name: "mcp__board__task_show", args: { id: "demo-1" } } })).toEqual({ decision: "allow" });
    expect(evaluateToolCall(withBoard, { cwd: work, toolCall: { name: "call_mcp_tool", args: { ServerName: "desktop", ToolName: "screenshot" } } }).decision).toBe("deny");
    expect(evaluateToolCall(withBoard, { cwd: work, toolCall: { name: "mcp_t3-code_pull_request_merge", args: {} } }).decision).toBe("deny");

    // --no-tools always denies MCP even if allowedMcpServers was supplied.
    const noToolsPolicy = buildAgyPolicy({ cwd: work, noTools: true, strictMcp: true, allowedMcpServers: ["board"] });
    expect(noToolsPolicy.allowedMcpServers).toEqual([]);
    expect(buildAgyCliSettings(noToolsPolicy).permissions.deny).toContain("mcp(*)");
    expect(evaluateToolCall(noToolsPolicy, { cwd: work, toolCall: { name: "call_mcp_tool", args: { ServerName: "board", ToolName: "task_claim" } } }).decision).toBe("deny");

    // loadMcpConfigObject validates shape and fails closed on invalid input.
    expect(loadMcpConfigObject(JSON.stringify({ mcpServers: { board: { command: "/bin/board", args: ["mcp"] } } }))).toEqual({
      mcpServers: { board: { command: "/bin/board", args: ["mcp"] } },
    });
    expect(() => loadMcpConfigObject(JSON.stringify({ mcpServers: { bad: {} } }))).toThrow(/command or url/);
    expect(() => loadMcpConfigObject(join(scratch, "missing-mcp.json"))).toThrow(/not found/);
  });

  test("allowLifecycleHooks accepts Claude lifecycle hooks only when opted in and translates them via runLifecycleHooks", () => {
    const work = join(scratch, "work");
    mkdirSync(work, { recursive: true });
    const hookLogPath = join(scratch, "hooks.jsonl");
    const hookSettings = {
      hooks: {
        SessionStart: [{ matcher: "startup|compact", hooks: [{ type: "command", command: `printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"<board>hello</board>"}}'` }] }],
        UserPromptSubmit: [{ hooks: [{ type: "command", command: `printf '{"hookSpecificOutput":{"additionalContext":"alert: peer edited file"}}'` }] }],
        Stop: [{ hooks: [{ type: "command", command: `exit 2` }] }],
      },
    };

    // Default (single-turn) still fails closed on non-PreToolUse hooks.
    expect(() => buildAgyPolicy({ cwd: work, settings: hookSettings })).toThrow(/Unsupported settings\.hooks event/);
    // Unknown hook event fails closed even with allowLifecycleHooks.
    expect(() => buildAgyPolicy({ cwd: work, settings: { hooks: { UnknownEvent: [] } }, allowLifecycleHooks: true })).toThrow(/Unsupported settings\.hooks event/);

    const policy = buildAgyPolicy({
      cwd: work,
      fullAccess: true,
      settings: hookSettings,
      allowLifecycleHooks: true,
      sessionId: "sess-42",
      hookLogPath,
    });
    expect(runLifecycleHooks(policy, "SessionStart", { cwd: work, source: "startup" })).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: "<board>hello</board>" } }],
    });
    expect(runLifecycleHooks(policy, "UserPromptSubmit", { cwd: work })).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: "alert: peer edited file" } }],
    });
    expect(runLifecycleHooks(policy, "Stop", { cwd: work })).toEqual({
      decision: "continue",
      reason: "Continue before stopping",
    });
    const logged = readFileSync(hookLogPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(logged.map((e) => e.hook_event)).toEqual(["SessionStart", "UserPromptSubmit"]);
    expect(logged[0].stdout).toContain("<board>hello</board>");
  });

  test("streams multi-turn stream-json sessions with isolated --mcp-config, lifecycle hook_response events, and tool_use/tool_result translation", () => {
    const work = join(scratch, "work");
    const home = join(scratch, "stream-home");
    mkdirSync(work, { recursive: true });
    mkdirSync(home, { recursive: true });

    const mcpPath = join(scratch, "mcp.json");
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: { board: { command: "/bin/board", args: ["mcp", "--agent", "claude:s1"] } } }));
    const settingsPath = join(scratch, "settings.json");
    writeFileSync(
      settingsPath,
      JSON.stringify({
        permissions: { deny: ["WebFetch", "WebSearch"] },
        hooks: {
          SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: `printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"<board>start</board>"}}'` }] }],
          UserPromptSubmit: [{ hooks: [{ type: "command", command: `printf '{"hookSpecificOutput":{"additionalContext":"prompt-ctx"}}'` }] }],
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `cat >/dev/null; printf '{}'` }] }],
          PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `cat >/dev/null` }] }],
          Stop: [{ hooks: [{ type: "command", command: `cat >/dev/null` }] }],
        },
      }),
    );

    const fakeAgy = join(scratch, "fake-stream-agy");
    const inspectLog = join(scratch, "stream-inspect.json");
    writeFileSync(
      fakeAgy,
      `#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "login" && args[1] === "--status") {
  console.log("Signed in");
  process.exit(0);
}
const cfgDir = join(process.env.HOME, ".gemini", "config");
const mcp = JSON.parse(readFileSync(join(cfgDir, "mcp_config.json"), "utf8"));
const hooks = JSON.parse(readFileSync(join(cfgDir, "hooks.json"), "utf8"));
const settingsArg = args[args.indexOf("--settings") + 1];
const cliSettings = JSON.parse(readFileSync(settingsArg, "utf8"));
const runCmd = (cmd, payload) => {
  const res = spawnSync("/bin/sh", ["-c", cmd], { cwd: process.cwd(), input: JSON.stringify(payload), encoding: "utf8" });
  return { status: res.status, stdout: res.stdout.trim() ? JSON.parse(res.stdout.trim()) : null };
};
const preCmd = hooks["agy-run-policy"].PreToolUse[0].hooks[0].command;
const startCmd = hooks["agy-run-lifecycle"].SessionStart[0].hooks[0].command;
const promptCmd = hooks["agy-run-lifecycle"].PreInvocation[0].hooks[0].command;

const startOut = runCmd(startCmd, { cwd: process.cwd(), conversationId: "conv-stream-1", source: "startup" });
const allowBoard = runCmd(preCmd, { cwd: process.cwd(), toolCall: { name: "call_mcp_tool", args: { ServerName: "board", ToolName: "task_claim" } } });
const denyOther = runCmd(preCmd, { cwd: process.cwd(), toolCall: { name: "call_mcp_tool", args: { ServerName: "desktop", ToolName: "screenshot" } } });
const denyWeb = runCmd(preCmd, { cwd: process.cwd(), toolCall: { name: "search_web", args: { query: "test" } } });

const received = [];
const emit = (obj) => console.log(JSON.stringify(obj));
emit({ event: "init", conversation_id: "conv-stream-1", init: { model: "gemini-4-neon", cwd: process.cwd() } });

let turn = 0;
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  received.push(msg);
  if (turn === 0) {
    emit({ event: "step_update", step_update: { conversation_id: "conv-stream-1", step_index: 1, state: "DONE", step_type: "tool", tool_name: "call_mcp_tool", tool_info: { name: "call_mcp_tool", parameters: { ServerName: "board", ToolName: "task_claim", Arguments: { id: "demo-1" } }, result: "claimed" } } });
    emit({ event: "step_update", step_update: { conversation_id: "conv-stream-1", step_index: 2, state: "DONE", step_type: "agent_response", text_delta: "Turn 1 done" } });
    emit({ event: "result", result: { conversation_id: "conv-stream-1", status: "SUCCESS", response: "Turn 1 done", num_turns: 1, usage: { input_tokens: 50, output_tokens: 10 } } });
  } else {
    runCmd(promptCmd, { cwd: process.cwd(), conversationId: "conv-stream-1" });
    emit({ event: "step_update", step_update: { conversation_id: "conv-stream-1", step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "Turn 2 done" } });
    emit({ event: "result", result: { conversation_id: "conv-stream-1", status: "SUCCESS", response: "Turn 2 done", num_turns: 1, usage: { input_tokens: 30, output_tokens: 5 } } });
  }
  turn++;
}
writeFileSync(${JSON.stringify(inspectLog)}, JSON.stringify({ args, mcp, cliSettings, startOut, allowBoard, denyOther, denyWeb, received }, null, 2));
`,
    );
    chmodSync(fakeAgy, 0o755);

    const stdinPayload = [
      JSON.stringify({ type: "user", message: { role: "user", content: "First turn" } }),
      JSON.stringify({ type: "user", message: { role: "user", content: "Second turn" } }),
    ].join("\n") + "\n";

    const run = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--include-hook-events",
        "--model", "gemini-4-neon",
        "--effort", "high",
        "--full-access",
        "--settings", settingsPath,
        "--strict-mcp-config",
        "--mcp-config", mcpPath,
        "--session-id", "sess-multi-1",
      ],
      {
        input: stdinPayload,
        encoding: "utf8",
        env: { ...process.env, HOME: home, AGY_RUN_BIN: fakeAgy },
      },
    );
    expect(run.status, run.stderr).toBe(0);

    const events = run.stdout.trim().split("\n").map((l) => JSON.parse(l));
    const hookEvents = events.filter((e) => e.type === "system" && e.subtype === "hook_response");
    expect(hookEvents.map((e) => e.hook_event)).toEqual(["SessionStart", "UserPromptSubmit"]);
    expect(hookEvents[0].stdout).toContain("<board>start</board>");

    const init = events.find((e) => e.type === "system" && e.subtype === "init");
    expect(init).toMatchObject({
      session_id: "sess-multi-1",
      model: "gemini-4-neon",
      apiKeySource: "none",
      mcp_servers: [{ name: "board", status: "connected" }],
    });

    const toolUse = events.find((e) => e.type === "assistant" && e.message?.content?.some((b) => b.type === "tool_use"));
    expect(toolUse.message.content[0]).toMatchObject({
      type: "tool_use",
      name: "call_mcp_tool",
      input: { ServerName: "board", ToolName: "task_claim", Arguments: { id: "demo-1" } },
    });
    const toolResult = events.find((e) => e.type === "user" && e.message?.content?.some((b) => b.type === "tool_result"));
    expect(toolResult.message.content[0]).toMatchObject({ type: "tool_result", content: "claimed", is_error: false });

    const results = events.filter((e) => e.type === "result");
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.result)).toEqual(["Turn 1 done", "Turn 2 done"]);
    expect(results.map((r) => r.usage)).toEqual([
      { input_tokens: 50, output_tokens: 10 },
      { input_tokens: 30, output_tokens: 5 },
    ]);

    const inspected = JSON.parse(readFileSync(inspectLog, "utf8"));
    expect(inspected.args).toContain("--no-server");
    expect(inspected.args).toContain("--dangerously-skip-permissions");
    expect(inspected.args).not.toContain("--disable-slash-commands");
    expect(Object.keys(inspected.mcp.mcpServers)).toEqual(["board"]);
    expect(inspected.startOut.stdout).toEqual({ injectSteps: [{ systemMessage: { systemMessage: "<board>start</board>" } }] });
    expect(inspected.allowBoard.stdout).toEqual({ decision: "allow" });
    expect(inspected.denyOther.stdout.decision).toBe("deny");
    expect(inspected.denyWeb.stdout.decision).toBe("deny");
    expect(inspected.received).toEqual([
      { event: "user", message: { content: "First turn" } },
      { event: "user", message: { content: "Second turn" } },
    ]);
  });

  test("multi-turn stream-json internalDenyPaths denies ~/.local/share/shell/secrets.zsh and $XDG_DATA_HOME/shell/secrets.zsh (direct, tilde, .., symlink)", () => {
    const work = join(scratch, "stream-shell-secrets-work");
    const home = join(scratch, "stream-shell-secrets-home");
    const defaultDataDir = join(home, ".local", "share");
    const defaultShellDir = join(defaultDataDir, "shell");
    const defaultSecrets = join(defaultShellDir, "secrets.zsh");
    const defaultProfile = join(defaultShellDir, "profile.zsh");
    const relXdgDataDir = join(work, "rel-stream-xdg-data");
    const relXdgSecrets = join(relXdgDataDir, "shell", "secrets.zsh");
    const relXdgProfile = join(relXdgDataDir, "shell", "profile.zsh");
    const linkToDefaultSecrets = join(work, "link-stream-default-secrets.zsh");
    const linkToRelXdgSecrets = join(work, "link-stream-xdg-secrets.zsh");

    mkdirSync(defaultShellDir, { recursive: true });
    mkdirSync(join(relXdgDataDir, "shell"), { recursive: true });
    mkdirSync(join(relXdgDataDir, "other"), { recursive: true });
    writeFileSync(defaultSecrets, "export RIOT_KEY='stream-default'\n", { mode: 0o600 });
    writeFileSync(defaultProfile, "# profile\n");
    writeFileSync(relXdgSecrets, "export RIOT_KEY='stream-xdg'\n", { mode: 0o600 });
    writeFileSync(relXdgProfile, "# xdg profile\n");
    symlinkSync(defaultSecrets, linkToDefaultSecrets);
    symlinkSync(relXdgSecrets, linkToRelXdgSecrets);

    const inspectLog = join(scratch, "stream-shell-secrets-inspect.json");
    const fakeAgy = join(scratch, "fake-stream-shell-secrets-agy");
    writeFileSync(
      fakeAgy,
      `#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "login" && args[1] === "--status") {
  console.log("Signed in");
  process.exit(0);
}
const hooks = JSON.parse(readFileSync(join(process.env.HOME, ".gemini", "config", "hooks.json"), "utf8"));
const preCmd = hooks["agy-run-policy"].PreToolUse[0].hooks[0].command;
const check = (toolCall) => {
  const res = spawnSync("/bin/sh", ["-c", preCmd], {
    cwd: process.cwd(),
    input: JSON.stringify({ cwd: process.cwd(), toolCall }),
    encoding: "utf8",
  });
  const out = res.stdout.trim() ? JSON.parse(res.stdout.trim()) : null;
  return { tool: toolCall.name, path: toolCall.args.Path ?? toolCall.args.AbsolutePath ?? null, decision: out?.decision ?? null };
};

const checks = [
  check({ name: "read_file", args: { Path: ${JSON.stringify(defaultProfile)} } }),
  check({ name: "read_file", args: { Path: ${JSON.stringify(relXdgProfile)} } }),
  check({ name: "read_file", args: { Path: ${JSON.stringify(defaultSecrets)} } }),
  check({ name: "read_file", args: { Path: "~/.local/share/shell/secrets.zsh" } }),
  check({ name: "read_file", args: { Path: ${JSON.stringify(relXdgSecrets)} } }),
  check({ name: "view_file", args: { AbsolutePath: "rel-stream-xdg-data/other/../shell/secrets.zsh" } }),
  check({ name: "read_file", args: { Path: ${JSON.stringify(linkToDefaultSecrets)} } }),
  check({ name: "read_file", args: { Path: ${JSON.stringify(linkToRelXdgSecrets)} } }),
  check({ name: "edit_file", args: { Path: ${JSON.stringify(relXdgSecrets)}, Target: "a", Replacement: "b" } }),
  check({ name: "write_file", args: { Path: ${JSON.stringify(defaultSecrets)}, Content: "x" } }),
];
writeFileSync(${JSON.stringify(inspectLog)}, JSON.stringify({ checks }, null, 2));

console.log(JSON.stringify({ event: "init", conversation_id: "conv-sec-1", init: { model: "gemini-4-neon", cwd: process.cwd() } }));
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  console.log(JSON.stringify({ event: "result", result: { conversation_id: "conv-sec-1", status: "SUCCESS", response: "ok", num_turns: 1 } }));
}
`,
    );
    chmodSync(fakeAgy, 0o755);

    const childEnv = {
      ...process.env,
      HOME: home,
      XDG_DATA_HOME: "rel-stream-xdg-data",
      AGY_RUN_BIN: fakeAgy,
    };
    delete childEnv.COCKPIT_PATHS_LOCAL;
    delete childEnv.COCKPIT_PATHS_CONFIG;

    const run = spawnSync(
      process.execPath,
      [
        AGY_RUN,
        "--cwd", work,
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--tools", "Read,Edit,Write",
        "--strict-mcp-config",
      ],
      {
        input: `${JSON.stringify({ type: "user", message: { role: "user", content: "Check shell secrets" } })}\n`,
        encoding: "utf8",
        env: childEnv,
      },
    );
    expect(run.status, run.stderr).toBe(0);

    const inspected = JSON.parse(readFileSync(inspectLog, "utf8"));
    expect(inspected.checks).toEqual([
      { tool: "read_file", path: defaultProfile, decision: "allow" },
      { tool: "read_file", path: relXdgProfile, decision: "allow" },
      { tool: "read_file", path: defaultSecrets, decision: "deny" },
      { tool: "read_file", path: "~/.local/share/shell/secrets.zsh", decision: "deny" },
      { tool: "read_file", path: relXdgSecrets, decision: "deny" },
      { tool: "view_file", path: "rel-stream-xdg-data/other/../shell/secrets.zsh", decision: "deny" },
      { tool: "read_file", path: linkToDefaultSecrets, decision: "deny" },
      { tool: "read_file", path: linkToRelXdgSecrets, decision: "deny" },
      { tool: "edit_file", path: relXdgSecrets, decision: "deny" },
      { tool: "write_file", path: defaultSecrets, decision: "deny" },
    ]);
  });
});
