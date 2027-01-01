import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { childEnv, runProcess } from "../../tests/lib/process.js";
import { audit, auditPaths, commandSegments, commandWords, frontMatter, hookTestFinding, hostPostureFindings } from "./audit.js";

const CLI = join(import.meta.dir, "..", "cli.js");
// Shaped like a real token so a leak would be obvious; never valid anywhere.
const TOKEN = "sk-ant-oat01-FAKEtoken0000DO-NOT-LEAK-7f3c9e";
let scratch;
let home;
let config;

const write = (path, content) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  return path;
};
const script = (path) => {
  write(path, "#!/bin/sh\nexit 0\n");
  chmodSync(path, 0o755);
  return path;
};

const SETTINGS = {
  permissions: { defaultMode: "bypassPermissions", allow: ["Bash(git status)", "Bash(*)"] },
  skipDangerousModePermissionPrompt: true,
  sandbox: { enabled: false },
  enabledPlugins: { "formatter@team": true, "off@team": false },
  hooks: {
    PreToolUse: [{ matcher: "^Bash$", hooks: [
      { type: "command", command: "\"$HOME/bin/runner\" \"$HOME/.claude/hooks/guard.js\"" },
      { type: "command", command: "\"$HOME/bin/runner\" \"$HOME/.claude/hooks/gone.js\" --flag" },
      { type: "command", command: "$CLAUDE_PROJECT_DIR/hook.sh" },
    ] }],
    PostToolUse: [{ hooks: [{ type: "command", command: "~/bin/missing-tool hook && echo done" }] }],
  },
};

const CLAUDE_JSON = {
  oauthAccount: { token: TOKEN },
  mcpServers: {
    remote: { type: "http", url: `https://mcp.example.com/?key=${TOKEN}`, headers: { Authorization: `Bearer ${TOKEN}` } },
    local: { command: "node", args: ["server.js", `--token=${TOKEN}`], env: { API_KEY: TOKEN } },
    odd: { type: TOKEN },
  },
  projects: {
    "/work/app": { mcpServers: { local: { command: "node", env: { SECRET: TOKEN } }, db: { type: "stdio", command: "db", args: [TOKEN] } } },
  },
};

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "claude-factory-audit-"));
  home = join(scratch, "home");
  config = join(home, ".claude");
  script(join(home, "bin", "runner"));
  write(join(config, "hooks", "guard.js"), "");
  write(join(config, "settings.json"), SETTINGS);
  write(join(config, ".claude.json"), CLAUDE_JSON);
  write(join(config, "agents", "looker.md"), "---\nname: looker\ndescription: \"Read-only investigation\"\nmodel: haiku\ndisallowedTools: Write, Edit\n---\n\nInvestigate only.\n");
  write(join(config, "agents", "runner.md"), "---\nname: runner\ndescription: Does things\npermissionMode: bypassPermissions\ntools:\n  - Read\n  - Bash\n---\nBody\n");
});
afterEach(() => rmSync(scratch, { recursive: true, force: true }));

const env = (extra = {}) => childEnv(process.env, {
  HOME: home,
  CLAUDE_CONFIG_DIR: config,
  GEMINI_CONFIG_DIR: "",
  CODEX_HOME: "",
  CLAUDE_FACTORY_STATE: join(scratch, "state"),
  PATH: "/usr/bin:/bin",
  ...extra,
});
const cli = async (args, extra) => {
  const result = await runProcess([process.execPath, CLI, "audit", ...args], { cwd: scratch, env: env(extra) });
  return { ...result, all: `${result.stdout}\n${result.stderr}` };
};
const json = async (args = [], extra) => {
  const result = await cli(["--json", ...args], extra);
  return { ...result, report: JSON.parse(result.stdout) };
};
const byId = (report) => Object.fromEntries(report.findings.map((item) => [item.id, item]));

describe("audit command", () => {
  const AUDIT_TIMEOUT = 30_000;

  test("reports the posture with a severity and fix per finding", async () => {
    const { report, code } = await json();
    const found = byId(report);
    expect(code).toBe(1);
    expect(found["permissions.default-bypass"].severity).toBe("high");
    expect(found["permissions.skip-dangerous-prompt"].severity).toBe("low");
    expect(found["permissions.writes-outside-workdir"].severity).toBe("low");
    expect(found["permissions.broad-allow"]).toMatchObject({ severity: "medium", title: "permissions.allow has tool-wide rules: Bash(*)" });
    expect(found["sandbox.disabled"].severity).toBe("medium");
    expect(found["mcp.claude-ai-connectors-on"].severity).toBe("info");
    expect(found["plugin:formatter@team"].severity).toBe("low");
    expect(found["plugin:off@team"]).toBeUndefined();
    for (const item of report.findings) {
      expect(["high", "medium", "low", "info"]).toContain(item.severity);
      expect(item.fix.length).toBeGreaterThan(0);
    }
    expect(report.failing.sort()).toEqual(["agent:runner:bypass", "permissions.broad-allow", "permissions.default-bypass", "sandbox.disabled",
      "hook.missing-script:PreToolUse:\"$HOME/.claude/hooks/gone.js\"", "hook.missing-executable:PostToolUse:~/bin/missing-tool"].sort());
  }, AUDIT_TIMEOUT);

  test("flags missing hook executables and scripts, high where a guard fails open", async () => {
    const found = byId((await json()).report);
    expect(found["hook.missing-script:PreToolUse:\"$HOME/.claude/hooks/gone.js\""].severity).toBe("high");
    expect(found["hook.missing-executable:PostToolUse:~/bin/missing-tool"].severity).toBe("medium");
    expect(found["hook.unchecked:PreToolUse:$CLAUDE_PROJECT_DIR/hook.sh"].severity).toBe("info");
    expect(Object.keys(found).filter((id) => id.startsWith("hook.") && (id.includes("guard.js") || id.includes("runner")))).toEqual([]);
    expect(found["hooks.count"].title).toBe("4 command hooks configured");
  }, AUDIT_TIMEOUT);

  test("reads settings.local.json too: its scalars win and its lists add", async () => {
    write(join(config, "settings.local.json"), {
      permissions: { defaultMode: "acceptEdits", allow: ["Write"] },
      hooks: { Stop: [{ hooks: [{ type: "command", command: "/nowhere/stop-hook" }] }] },
    });
    const found = byId((await json()).report);
    expect(found["permissions.default-bypass"]).toBeUndefined();
    expect(found["permissions.default-mode"].title).toContain("acceptEdits");
    expect(found["permissions.broad-allow"].title).toBe("permissions.allow has tool-wide rules: Bash(*), Write");
    expect(found["hook.missing-executable:Stop:/nowhere/stop-hook"].severity).toBe("medium");
  }, AUDIT_TIMEOUT);

  test("lists MCP servers by name and type, and never prints a value from .claude.json", async () => {
    const { report, all } = await json();
    const found = byId(report);
    expect(found["mcp:remote:http"].title).toBe("MCP server remote (http; user)");
    expect(found["mcp:local:stdio"]).toMatchObject({ severity: "low", title: expect.stringContaining("(stdio; user, 1 project)") });
    expect(found["mcp:odd:unknown"]).toBeDefined();
    expect(found["mcp:db:stdio"].title).toContain("1 project");
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain("FAKEtoken");
    const text = await cli([]);
    expect(text.all).not.toContain("FAKEtoken");
    await cli(["--update-baseline"]);
    expect(readFileSync(join(scratch, "state", "audit-baseline.json"), "utf8")).not.toContain("FAKEtoken");
  }, AUDIT_TIMEOUT);

  test("a .claude.json that does not parse is reported without its contents", async () => {
    write(join(config, ".claude.json"), `{"mcpServers": {"x": {"env": {"K": "${TOKEN}"}}}, oops`);
    const { report, all } = await json();
    expect(byId(report)["mcp.config-unreadable"].severity).toBe("medium");
    expect(all).not.toContain("FAKEtoken");
  }, AUDIT_TIMEOUT);

  test("reports each agent's tool limits and flags weak ones", async () => {
    const found = byId((await json()).report);
    expect(found["agent:looker"].title).toBe("Agent looker: model haiku, tools all, disallowedTools Write, Edit");
    expect(found["agent:looker:read-only-by-instruction"].severity).toBe("low");
    expect(found["agent:runner"].title).toContain("tools Read, Bash");
    expect(found["agent:runner:bypass"].severity).toBe("medium");
    expect(found["agent:runner:read-only-by-instruction"]).toBeUndefined();
  }, AUDIT_TIMEOUT);

  test("a baseline accepts findings by id; --fail-on sets the threshold for the rest", async () => {
    expect((await cli(["--update-baseline"])).code).toBe(0);
    const accepted = await json();
    expect(accepted.code).toBe(0);
    expect(accepted.report.failing).toEqual([]);
    expect(accepted.report.findings.every((item) => item.accepted)).toBe(true);

    // A new medium finding fails the default threshold but not --fail-on high.
    write(join(config, "settings.local.json"), { permissions: { allow: ["Edit"] }, disableClaudeAiConnectors: true });
    const changed = await cli(["--update-baseline", "--baseline", join(scratch, "other.json")]);
    expect(changed.code).toBe(0);
    rmSync(join(config, "settings.local.json"));
    write(join(config, "settings.local.json"), { hooks: { Stop: [{ hooks: [{ type: "command", command: "/nowhere/x" }] }] } });
    const regressed = await json();
    expect(regressed.code).toBe(1);
    expect(regressed.report.failing).toEqual(["hook.missing-executable:Stop:/nowhere/x"]);
    expect((await cli(["--fail-on", "high"])).code).toBe(0);
    expect((await cli(["--fail-on", "none"])).code).toBe(0);
    expect((await cli(["--fail-on", "low"])).code).toBe(1);

    // Text output names what fails.
    const text = await cli([]);
    expect(text.stdout).toContain("1 finding at or above medium not in the baseline: hook.missing-executable:Stop:/nowhere/x");
    expect(text.stdout).toContain("[accepted]");
  }, AUDIT_TIMEOUT);

  test("a finding accepted at one severity fails again when it grows more severe", async () => {
    write(join(config, "settings.json"), { ...SETTINGS, hooks: {}, sandbox: { enabled: true } });
    await cli(["--update-baseline"]);
    expect((await cli([])).code).toBe(0);
    write(join(config, "settings.json"), { ...SETTINGS, hooks: {}, sandbox: { enabled: false } });
    const { report, code } = await json();
    expect(code).toBe(1);
    expect(report.failing).toContain("permissions.default-bypass");
  }, AUDIT_TIMEOUT);

  test("rejects unknown options and severities with exit 2", async () => {
    expect((await cli(["--nope"])).code).toBe(2);
    const bad = await cli(["--fail-on", "critical"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("--fail-on must be one of");
    const help = await cli(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("~/.gemini/config/hooks.json");
    expect(help.stdout).toContain("~/.codex/hooks.json");
    expect(help.stdout).toContain("~/.claude");
    expect(help.stdout).toContain("agents/hooks and gemini/hooks");
  }, AUDIT_TIMEOUT);

  test("a malformed baseline fails loudly", async () => {
    write(join(scratch, "state", "audit-baseline.json"), { accepted: [] });
    const result = await cli([]);
    expect(result.code).not.toBe(0);
    expect(result.all).toContain("not an audit baseline");
  }, AUDIT_TIMEOUT);

  test("audits Antigravity hooks.json (grouped schema, direct Stop/SessionStart hooks, and agy-run-policy wrapper) without Claude files", async () => {
    rmSync(config, { recursive: true, force: true });
    const bunBin = script(join(home, ".bun", "bin", "bun"));
    const policyScript = write(join(home, ".config", "gemini", "bin", "agy-run-policy.js"), "");
    const runHook = write(join(home, ".config", "gemini", "hooks", "run-hook.js"), "");
    const boardHook = script(join(home, ".config", "agents", "hooks", "board-hook.sh"));
    const agyHooks = {
      "agy-run-policy": {
        PreToolUse: [{
          matcher: "*",
          hooks: [{
            type: "command",
            command: 'if [ -n "${AGY_RUN_POLICY_FILE:-}" ]; then "$HOME/.bun/bin/bun" "$HOME/.config/gemini/bin/agy-run-policy.js" --policy "$AGY_RUN_POLICY_FILE" || { [ -t 0 ] || cat >/dev/null 2>&1; printf \'{"decision":"deny","reason":"agy-run-policy hook execution failed"}\\n\'; }; else [ -t 0 ] || cat >/dev/null 2>&1; printf \'{"decision":"allow"}\\n\'; fi',
          }],
        }],
      },
      "command-guards": {
        PreToolUse: [{
          matcher: "run_command",
          hooks: [{ type: "command", command: '"$HOME/.bun/bin/bun" "$HOME/.config/gemini/hooks/run-hook.js" pre-tool-use guard-git-push' }],
        }],
        Stop: [{ type: "command", command: '"$HOME/.bun/bin/bun" "$HOME/.config/gemini/hooks/run-hook.js" stop guard-wakeup' }],
      },
      "board-integration": {
        SessionStart: [{ type: "command", command: '/bin/sh "$HOME/.config/agents/hooks/board-hook.sh" session-start antigravity' }],
        PreToolUse: [{
          matcher: "run_command",
          hooks: [{ type: "command", command: '/bin/sh -c \'exec "$HOME/.bun/bin/bun" "$HOME/.config/gemini/hooks/run-hook.js" pre-tool-use\'' }],
        }],
      },
      "disabled-group": {
        enabled: false,
        PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: '"/nowhere/disabled-hook"' }] }],
      },
    };
    write(join(home, ".gemini", "config", "hooks.json"), agyHooks);

    // Healthy Antigravity setup: all 5 active command hooks pass, no retired-Claude noise.
    const ok = await json();
    const okById = byId(ok.report);
    expect(ok.code).toBe(0);
    expect(okById["hooks.count"].title).toBe("5 command hooks configured");
    expect(okById["settings.missing"]).toBeUndefined();
    expect(okById["sandbox.disabled"]).toBeUndefined();
    expect(okById["agents.none"]).toBeUndefined();
    expect(Object.keys(okById).filter((id) => id.startsWith("hook."))).toEqual([]);

    // Removing agy-run-policy.js flags a high-severity PreToolUse missing-script finding.
    rmSync(policyScript);
    const missingPolicy = await json();
    const policyById = byId(missingPolicy.report);
    expect(missingPolicy.code).toBe(1);
    expect(policyById['hook.missing-script:PreToolUse:"$HOME/.config/gemini/bin/agy-run-policy.js"']).toMatchObject({
      severity: "high",
      title: expect.stringContaining("gemini/hooks.json (agy-run-policy)"),
    });
    expect(missingPolicy.report.failing).toContain('hook.missing-script:PreToolUse:"$HOME/.config/gemini/bin/agy-run-policy.js"');

    // Removing run-hook.js flags both PreToolUse (high) and direct Stop (medium), and removing bun flags one deduplicated high finding.
    rmSync(runHook);
    rmSync(bunBin);
    rmSync(boardHook);
    const broken = await json();
    const brokenById = byId(broken.report);
    expect(brokenById['hook.missing-executable:PreToolUse:"$HOME/.bun/bin/bun"'].severity).toBe("high");
    expect(broken.report.findings.filter((item) => item.id === 'hook.missing-executable:PreToolUse:"$HOME/.bun/bin/bun"')).toHaveLength(1);
    expect(brokenById['hook.missing-script:PreToolUse:"$HOME/.config/gemini/hooks/run-hook.js"'].severity).toBe("high");
    expect(brokenById['hook.missing-script:Stop:"$HOME/.config/gemini/hooks/run-hook.js"'].severity).toBe("medium");
    expect(brokenById['hook.missing-script:SessionStart:"$HOME/.config/agents/hooks/board-hook.sh"'].severity).toBe("medium");
  }, AUDIT_TIMEOUT);

  test("audits Antigravity mcp_config.json by server name and transport only, redacting secrets and query strings", async () => {
    rmSync(config, { recursive: true, force: true });
    write(join(home, ".gemini", "config", "mcp_config.json"), {
      mcpServers: {
        board: { command: "/bin/sh", args: ["-c", `exec "$HOME/.cargo/bin/board" --token=${TOKEN}`], env: { SECRET_KEY: TOKEN } },
        "t3-code": { disabled: false, serverUrl: `https://mcp.example.com/sse?api_key=${TOKEN}`, headers: { Authorization: `Bearer ${TOKEN}` } },
        docs: { httpUrl: `https://docs.example.com/mcp?token=${TOKEN}` },
        live: { url: `wss://ws.example.com/mcp?auth=${TOKEN}` },
        stream: { type: "streamable-http", serverUrl: `https://stream.example.com/?k=${TOKEN}` },
        off: { disabled: true, command: "should-not-appear", env: { LEAK: TOKEN } },
        odd: { type: TOKEN },
      },
    });
    const { report, all, code } = await json();
    const found = byId(report);
    expect(code).toBe(0);
    expect(found["mcp:board:stdio"]).toMatchObject({ severity: "low", title: expect.stringContaining("(stdio; antigravity)") });
    expect(found["mcp:t3-code:http"]).toMatchObject({ severity: "info", title: "MCP server t3-code (http; antigravity)" });
    expect(found["mcp:docs:http"]).toMatchObject({ severity: "info", title: "MCP server docs (http; antigravity)" });
    expect(found["mcp:live:ws"]).toMatchObject({ severity: "info", title: "MCP server live (ws; antigravity)" });
    expect(found["mcp:stream:http"]).toMatchObject({ severity: "info", title: "MCP server stream (http; antigravity)" });
    expect(found["mcp:odd:unknown"]).toMatchObject({ severity: "info", title: "MCP server odd (unknown; antigravity)" });
    expect(found["mcp:off:stdio"]).toBeUndefined();
    for (const secret of [TOKEN, "FAKEtoken", "api_key=", "Bearer", "SECRET_KEY", "mcp.example.com"]) {
      expect(all).not.toContain(secret);
    }
    const textOut = await cli([]);
    expect(textOut.all).not.toContain("FAKEtoken");
    await cli(["--update-baseline"]);
    expect(readFileSync(join(scratch, "state", "audit-baseline.json"), "utf8")).not.toContain("FAKEtoken");

    // Merging with .claude.json keeps a single finding id with combined scope.
    write(join(config, ".claude.json"), { mcpServers: { board: { command: "board", env: { KEY: TOKEN } } } });
    const merged = byId((await json()).report);
    expect(merged["mcp:board:stdio"].title).toContain("(stdio; user, antigravity)");
  }, AUDIT_TIMEOUT);

  test("unreadable Antigravity mcp_config.json and hooks.json are reported at medium without leaking contents", async () => {
    rmSync(config, { recursive: true, force: true });
    write(join(home, ".gemini", "config", "mcp_config.json"), `{"mcpServers":{"x":{"headers":{"Auth":"Bearer ${TOKEN}"}}}, broken`);
    write(join(home, ".gemini", "config", "hooks.json"), `{"bad": "${TOKEN}", oops`);
    const { report, all, code } = await json();
    const found = byId(report);
    expect(code).toBe(1);
    expect(found["mcp.config-unreadable:antigravity"].severity).toBe("medium");
    expect(found["hooks.unreadable:antigravity"].severity).toBe("medium");
    expect(all).not.toContain("FAKEtoken");
  }, AUDIT_TIMEOUT);

  test("audits Codex hooks.json (default ~/.codex and $CODEX_HOME) and flags missing PreToolUse targets at high", async () => {
    rmSync(config, { recursive: true, force: true });
    const codexDir = join(scratch, "custom-codex");
    script(join(home, ".bun", "bin", "bun"));
    write(join(home, ".config", "agents", "hooks", "guard-git-push.js"), "");
    write(join(codexDir, "hooks.json"), {
      hooks: {
        PreToolUse: [{
          matcher: "^Bash$",
          hooks: [
            { type: "command", command: '"$HOME/.atuin/bin/atuin" hook codex' },
            { type: "command", command: '"$HOME/.bun/bin/bun" "$HOME/.config/agents/hooks/guard-git-push.js"' },
            { type: "command", command: '"$HOME/.bun/bin/bun" "$HOME/.config/agents/hooks/guard-docker.js"' },
          ],
        }],
        Stop: [{
          hooks: [{ type: "command", command: '/bin/sh "$HOME/.config/agents/hooks/board-hook.sh" stop codex' }],
        }],
      },
    });
    const { report, code } = await json([], { CODEX_HOME: codexDir });
    const found = byId(report);
    expect(code).toBe(1);
    expect(found["hooks.count"].title).toBe("4 command hooks configured");
    expect(found['hook.missing-executable:PreToolUse:"$HOME/.atuin/bin/atuin"']).toMatchObject({
      severity: "high",
      title: expect.stringContaining("codex/hooks.json"),
    });
    expect(found['hook.missing-script:PreToolUse:"$HOME/.config/agents/hooks/guard-docker.js"'].severity).toBe("high");
    expect(found['hook.missing-script:Stop:"$HOME/.config/agents/hooks/board-hook.sh"'].severity).toBe("medium");
    expect(found['hook.missing-script:PreToolUse:"$HOME/.config/agents/hooks/guard-git-push.js"']).toBeUndefined();

    // Default ~/.codex/hooks.json is discovered when CODEX_HOME is unset.
    write(join(home, ".codex", "hooks.json"), {
      hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command: '"$HOME/.bun/bin/bun" "$HOME/.config/agents/hooks/guard-git-push.js"' }] }] },
    });
    const defaultCodex = await json();
    expect(defaultCodex.code).toBe(0);
    expect(byId(defaultCodex.report)["hooks.count"].title).toBe("1 command hooks configured");

    // Unreadable Codex hooks.json reports medium without leaking contents.
    write(join(codexDir, "hooks.json"), `{"hooks": "${TOKEN}", bad`);
    const bad = await json([], { CODEX_HOME: codexDir });
    expect(byId(bad.report)["hooks.unreadable:codex"].severity).toBe("medium");
    expect(bad.all).not.toContain("FAKEtoken");
  }, AUDIT_TIMEOUT);

  test("reports missing settings and MCP configs cleanly when no harness configs exist", async () => {
    rmSync(config, { recursive: true, force: true });
    const { report, code } = await json();
    const found = byId(report);
    expect(code).toBe(0);
    expect(found["settings.missing"].severity).toBe("info");
    expect(found["hooks.count"].title).toBe("0 command hooks configured");
    expect(found["mcp.config-missing"].severity).toBe("info");
  }, AUDIT_TIMEOUT);
});

describe("audit internals", () => {
  test("commandWords splits like sh, expands known variables and stops at operators", () => {
    const vars = { HOME: "/h", CLAUDE_CONFIG_DIR: "/c" };
    const words = (command) => commandWords(command, vars).map(({ text, unresolved }) => (unresolved ? `?${text}` : text));
    expect(words("\"$HOME/bin/x\" '$HOME/lit' ${CLAUDE_CONFIG_DIR}/hooks/a.js")).toEqual(["/h/bin/x", "$HOME/lit", "/c/hooks/a.js"]);
    expect(words("~/bin/tool --flag && rm -rf /")).toEqual(["/h/bin/tool", "--flag"]);
    expect(words("a\\ b \"c \\\"d\\\"\" | e")).toEqual(["a b", "c \"d\""]);
    expect(words("$CLAUDE_PROJECT_DIR/x.sh")).toEqual(["?$CLAUDE_PROJECT_DIR/x.sh"]);
  });

  test("commandSegments splits compound shell hooks and skips redirections", () => {
    const vars = { HOME: "/h", CLAUDE_CONFIG_DIR: "/c", GEMINI_CONFIG_DIR: "/g", CODEX_HOME: "/x" };
    const segs = (cmd) => commandSegments(cmd, vars).map((seg) => seg.map((w) => (w.unresolved ? `?${w.text}` : w.text)));
    const policy = 'if [ -n "${AGY_RUN_POLICY_FILE:-}" ]; then "$HOME/.bun/bin/bun" "$HOME/.config/gemini/bin/agy-run-policy.js" --policy "$AGY_RUN_POLICY_FILE" || { [ -t 0 ] || cat >/dev/null 2>&1; printf \'{"decision":"deny"}\\n\'; }; else [ -t 0 ] || cat >/dev/null 2>&1; printf \'{"decision":"allow"}\\n\'; fi';
    const parsed = segs(policy);
    expect(parsed).toContainEqual(["then", "/h/.bun/bin/bun", "/h/.config/gemini/bin/agy-run-policy.js", "--policy", "?$AGY_RUN_POLICY_FILE"]);
    expect(parsed).toContainEqual(["cat"]);
    expect(segs('FOO=1 "$CODEX_HOME/bin/x" "$GEMINI_CONFIG_DIR/a.js" > /tmp/out 2>&1 # comment')).toEqual([
      ["FOO=1", "/x/bin/x", "/g/a.js"],
    ]);
  });

  test("auditPaths discovers Claude, Antigravity, and Codex config paths with env overrides", () => {
    expect(auditPaths({ HOME: "/u" })).toMatchObject({
      configDir: "/u/.claude",
      claudeJson: "/u/.claude.json",
      geminiConfigDir: "/u/.gemini/config",
      geminiHooks: "/u/.gemini/config/hooks.json",
      geminiMcpConfig: "/u/.gemini/config/mcp_config.json",
      codexHome: "/u/.codex",
      codexHooks: "/u/.codex/hooks.json",
      hooksTests: [
        join(import.meta.dir, "..", "..", "hooks"),
        join(import.meta.dir, "..", "..", "..", "gemini", "hooks"),
      ],
    });
    expect(auditPaths({ HOME: "/u", CLAUDE_CONFIG_DIR: "/c", GEMINI_CONFIG_DIR: "/g", CODEX_HOME: "/x" })).toMatchObject({
      configDir: "/c",
      claudeJson: "/c/.claude.json",
      geminiHooks: "/g/hooks.json",
      geminiMcpConfig: "/g/mcp_config.json",
      codexHooks: "/x/hooks.json",
    });
  });

  test("frontMatter reads scalars and both list forms", () => {
    expect(frontMatter("---\nname: a\ntools: Read, Bash\ndisallowedTools:\n  - Write\n  - \"Edit\"\n---\nbody")).toEqual({
      name: "a", tools: "Read, Bash", disallowedTools: ["Write", "Edit"],
    });
    expect(frontMatter("no front matter")).toBeNull();
  });

  test("--with-tests reports passing and failing hook suites (single path and agents/hooks + gemini/hooks arrays)", async () => {
    const passing = write(join(scratch, "agents-hooks", "ok.test.js"), "import { test, expect } from 'bun:test';\ntest('ok', () => expect(1).toBe(1));\n");
    const failing = write(join(scratch, "fail", "bad.test.js"), "import { test, expect } from 'bun:test';\ntest('bad', () => expect(1).toBe(2));\n");
    const geminiPass = write(
      join(scratch, "gemini-hooks-pass", "run-hook.test.js"),
      "import { test, expect } from 'bun:test';\ntest('agy 1', () => expect(true).toBe(true));\ntest('agy 2', () => expect(2 + 2).toBe(4));\n",
    );
    const geminiFail = write(
      join(scratch, "gemini-hooks-fail", "run-hook.test.js"),
      "import { test, expect } from 'bun:test';\ntest('agy ok', () => expect(true).toBe(true));\ntest('agy bad', () => expect(true).toBe(false));\n",
    );
    const agentsDir = dirname(passing);
    const failDir = dirname(failing);
    const geminiPassDir = dirname(geminiPass);
    const geminiFailDir = dirname(geminiFail);
    const absentDir = join(scratch, "absent");
    const absentGeminiDir = join(scratch, "absent-gemini");

    // Backwards-compatible single string path.
    expect(await hookTestFinding(agentsDir)).toMatchObject({ id: "hooks.tests", severity: "info", title: "Hook tests pass (1 pass, 0 fail)" });
    expect(await hookTestFinding(failDir)).toMatchObject({ id: "hooks.tests-failed", severity: "high" });
    expect(await hookTestFinding(absentDir)).toMatchObject({ id: "hooks.tests-missing", severity: "medium" });

    // Combined agents/hooks + gemini/hooks array: passing, failing gemini/hooks, and missing directories.
    expect(await hookTestFinding([agentsDir, geminiPassDir])).toMatchObject({
      id: "hooks.tests",
      severity: "info",
      title: "Hook tests pass (3 pass, 0 fail)",
    });
    expect(await hookTestFinding([agentsDir, geminiFailDir])).toMatchObject({
      id: "hooks.tests-failed",
      severity: "high",
      title: expect.stringContaining("2 pass, 1 fail"),
      fix: expect.stringContaining(geminiFailDir),
    });
    expect(await hookTestFinding([agentsDir, absentGeminiDir])).toMatchObject({
      id: "hooks.tests-missing",
      severity: "medium",
      title: expect.stringContaining(absentGeminiDir),
    });
    expect(await hookTestFinding([failDir, absentGeminiDir])).toMatchObject({
      id: "hooks.tests-failed",
      severity: "high",
      title: expect.stringContaining(absentGeminiDir),
    });
    expect(await hookTestFinding([absentDir, absentGeminiDir])).toMatchObject({
      id: "hooks.tests-missing",
      severity: "medium",
      title: expect.stringContaining(absentGeminiDir),
    });

    // End-to-end audit({ withTests: true }) picks up both passing and failing gemini/hooks suites.
    const passFindings = await audit({
      paths: { home, configDir: config, claudeJson: join(scratch, "none.json"), hooksTests: [agentsDir, geminiPassDir] },
      env: env(),
      withTests: true,
    });
    expect(passFindings.find((item) => item.id === "hooks.tests")).toMatchObject({
      severity: "info",
      title: "Hook tests pass (3 pass, 0 fail)",
    });
    const failFindings = await audit({
      paths: { home, configDir: config, claudeJson: join(scratch, "none.json"), hooksTests: [agentsDir, geminiFailDir] },
      env: env(),
      withTests: true,
    });
    expect(failFindings.find((item) => item.id === "hooks.tests-failed")).toMatchObject({
      severity: "high",
      title: expect.stringContaining("2 pass, 1 fail"),
    });
  }, 60_000);

  test("strict sandbox settings pass the audit's sandbox checks", async () => {
    write(join(config, "settings.json"), {
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        allowUnsandboxedCommands: false,
        excludedCommands: [],
        network: { allowedDomains: [], strictAllowlist: true, allowLocalBinding: false, allowAllUnixSockets: false },
        filesystem: { allowWrite: [], denyRead: ["~/.ssh", "~/.aws", "~/.config/gh", "~/.claude.json"] },
      },
      permissions: {
        defaultMode: "bypassPermissions",
        blockWritesOutsideWorkingDirectories: true,
        deny: ["WebFetch", "WebSearch"],
      },
      disableClaudeAiConnectors: true,
    });
    const findings = await audit({ paths: { home, configDir: config, claudeJson: join(scratch, "none.json") }, env: env() });
    const flagged = findings.filter((item) => item.severity !== "info" && /^(sandbox|permissions)\./.test(item.id)).map((item) => `${item.severity} ${item.id}`);
    expect(flagged).toEqual(["medium permissions.default-bypass"]);
  });
});

describe("host posture checks", () => {
  const AUDIT_TIMEOUT = 30_000;

  function writeOrcaDb(dbPath, settings) {
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    try {
      db.run("CREATE TABLE IF NOT EXISTS profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT)");
      db.run("INSERT OR REPLACE INTO profile_state_documents (domain, payload) VALUES (?, ?)", ["settings", JSON.stringify(settings)]);
    } finally {
      db.close();
    }
  }

  function writeHealthyHost(hostHome) {
    script(join(hostHome, ".bun", "bin", "bun"));
    write(join(hostHome, ".config", "gemini", "bin", "agy-run-policy.js"), "// policy\n");
    write(join(hostHome, ".config", "setups.toml"), readFileSync(join(import.meta.dir, "..", "..", "..", "setups.toml"), "utf8"));
    write(join(hostHome, ".config", "agents", "cockpit-paths.toml"), [
      "schema_version = 1",
      "[core]",
      "exclude_paths = [",
      '  "~/.local/state/agent-board/secrets",',
      '  "~/.local/share/agent-board/token",',
      '  "~/.config/gh/hosts.yml",',
      '  "~/.local/share/shell/secrets.zsh",',
      '  "~/Library/Application Support/orca/antigravity-accounts/vault",',
      '  "~/Library/Application Support/orca/orca-e2ee-keypair.json",',
      '  "~/Library/Application Support/orca/agent-session-authority.key",',
      "]",
      "[[cockpits]]",
      'id = "t3"',
      "enabled = true",
    ].join("\n"));
    write(join(hostHome, ".gemini", "config", "hooks.json"), {
      "agy-run-policy": {
        PreToolUse: [{
          matcher: "*",
          hooks: [{ type: "command", command: '"$HOME/.bun/bin/bun" "$HOME/.config/gemini/bin/agy-run-policy.js" --policy "$AGY_RUN_POLICY_FILE"' }],
        }],
      },
    });
    writeOrcaDb(join(hostHome, "Library", "Application Support", "orca", "profiles", "local-default", "profile-state.db"), { agentStatusHooksEnabled: false });
    writeOrcaDb(join(hostHome, "Library", "Application Support", "orca", "browser-sidecar-profile", "profiles", "local-default", "profile-state.db"), { agentStatusHooksEnabled: false });
    write(join(hostHome, "Library", "LaunchAgents", "com.syz51.factory.weekly.plist"), [
      "<plist><dict>",
      "<key>Label</key><string>com.syz51.factory.weekly</string>",
      `<key>StandardOutPath</key><string>${join(hostHome, ".local", "share", "agent-factory", "weekly-launchd.log")}</string>`,
      `<key>StandardErrorPath</key><string>${join(hostHome, ".local", "share", "agent-factory", "weekly-launchd-error.log")}</string>`,
      "</dict></plist>",
    ].join("\n"));
    write(join(hostHome, "Library", "LaunchAgents", "com.syz51.factory.friction.plist"), [
      "<plist><dict>",
      "<key>Label</key><string>com.syz51.factory.friction</string>",
      `<key>StandardOutPath</key><string>${join(hostHome, ".local", "share", "agent-factory", "friction-launchd.log")}</string>`,
      `<key>StandardErrorPath</key><string>${join(hostHome, ".local", "share", "agent-factory", "friction-launchd-error.log")}</string>`,
      "</dict></plist>",
    ].join("\n"));
    write(join(hostHome, "Library", "LaunchAgents", "com.syz51.config-sync.plist"), [
      "<plist><dict>",
      "<key>Label</key><string>com.syz51.config-sync</string>",
      "<key>EnvironmentVariables</key><dict>",
      "<key>PATH</key><string>/Users/u/.cargo/bin:/Users/u/.bun/bin:/Users/u/.blood/bin:/usr/bin:/bin</string>",
      "</dict></dict></plist>",
    ].join("\n"));
  }

  test("passes all 6 Mac host posture checks via the CLI on a healthy host", async () => {
    rmSync(config, { recursive: true, force: true });
    writeHealthyHost(home);
    const { report, code } = await json();
    const found = byId(report);
    expect(code).toBe(0);
    expect(found["posture.agy-run-policy.ok"]).toMatchObject({ severity: "info" });
    expect(found["posture.setups-toml.ok"]).toMatchObject({ severity: "info", title: expect.stringMatching(/^setups\.toml valid \(\d+ setups\)$/) });
    expect(found["posture.cockpit-paths.ok"]).toMatchObject({ severity: "info", title: "cockpit-paths.toml valid (7 core exclude_paths)" });
    expect(found["posture.orca-hooks.ok"]).toMatchObject({ severity: "info", title: "Orca managed status hooks disabled across 2 profiles" });
    expect(found["posture.factory-weekly-launchagent.ok"]).toMatchObject({ severity: "info" });
    expect(found["posture.factory-friction-launchagent.ok"]).toMatchObject({ severity: "info" });
    expect(found["posture.config-sync-plist-path.ok"]).toMatchObject({ severity: "info" });
  }, AUDIT_TIMEOUT);

  test("flags missing/broken posture items across all 6 checks", () => {
    const hostHome = join(scratch, "bad-host");
    writeHealthyHost(hostHome);
    // 1. Unwired agy-run-policy
    const unwiredHooks = { data: { other: { PreToolUse: [] } } };
    // 2. Invalid setups.toml
    write(join(hostHome, ".config", "setups.toml"), "[[setups]\nbroken = [");
    // 3. cockpit-paths.toml missing required secret excludes
    write(join(hostHome, ".config", "agents", "cockpit-paths.toml"), 'schema_version = 1\n[core]\nexclude_paths = ["~/.config/gh/hosts.yml"]\n[[cockpits]]\nid = "t3"\nenabled = true\n');
    // 4. Orca agentStatusHooksEnabled = true on default profile
    writeOrcaDb(join(hostHome, "Library", "Application Support", "orca", "profiles", "local-default", "profile-state.db"), { agentStatusHooksEnabled: true });
    // 5. Missing weekly LaunchAgent
    rmSync(join(hostHome, "Library", "LaunchAgents", "com.syz51.factory.weekly.plist"));
    // 6. config-sync plist PATH missing .bun/bin and .blood/bin
    write(join(hostHome, "Library", "LaunchAgents", "com.syz51.config-sync.plist"), "<plist><dict><key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/bin:/bin</string></dict></dict></plist>");

    const findings = hostPostureFindings({ paths: { home: hostHome, hostChecks: true }, geminiHooks: unwiredHooks });
    const found = Object.fromEntries(findings.map((f) => [f.id, f]));
    expect(found["posture.agy-run-policy.unwired"]).toMatchObject({ severity: "high" });
    expect(found["posture.setups-toml.invalid"]).toMatchObject({ severity: "medium" });
    expect(found["posture.cockpit-paths.exclude-paths"]).toMatchObject({ severity: "high", title: expect.stringContaining("agent-board/secrets") });
    expect(found["posture.orca-hooks:default"]).toMatchObject({ severity: "medium", title: expect.stringContaining("agentStatusHooksEnabled=true") });
    expect(found["posture.factory-weekly-launchagent.missing"]).toMatchObject({ severity: "medium" });
    expect(found["posture.config-sync-plist-path"]).toMatchObject({ severity: "medium", title: expect.stringContaining(".bun/bin, .blood/bin") });

    // Missing agy-run-policy.js, missing setups/cockpit-paths, and Orca status hooks injected into gemini/hooks.json
    const emptyHome = join(scratch, "empty-host");
    mkdirSync(emptyHome, { recursive: true });
    const injectedHooks = { data: { "orca-status": { Stop: [{ type: "command", command: "~/.orca/agent-hooks/status.sh" }] } } };
    const missingFindings = hostPostureFindings({ paths: { home: emptyHome, hostChecks: true }, geminiHooks: injectedHooks });
    const missing = Object.fromEntries(missingFindings.map((f) => [f.id, f]));
    expect(missing["posture.agy-run-policy.missing"]).toMatchObject({ severity: "high" });
    expect(missing["posture.setups-toml.missing"]).toMatchObject({ severity: "medium" });
    expect(missing["posture.cockpit-paths.missing"]).toMatchObject({ severity: "medium" });
    expect(missing["posture.orca-hooks.injected"]).toMatchObject({ severity: "medium" });
    expect(missing["posture.factory-weekly-launchagent.missing"]).toMatchObject({ severity: "medium" });
    expect(missing["posture.config-sync-plist-path.absent"]).toMatchObject({ severity: "info" });

    // Legacy claude-factory log paths in weekly and friction LaunchAgents
    const legacyHome = join(scratch, "legacy-logs-host");
    writeHealthyHost(legacyHome);
    write(join(legacyHome, "Library", "LaunchAgents", "com.syz51.factory.weekly.plist"), [
      "<plist><dict>",
      "<key>Label</key><string>com.syz51.factory.weekly</string>",
      `<key>StandardOutPath</key><string>${join(legacyHome, ".local", "share", "claude-factory", "weekly-launchd.log")}</string>`,
      `<key>StandardErrorPath</key><string>${join(legacyHome, ".local", "share", "claude-factory", "weekly-launchd-error.log")}</string>`,
      "</dict></plist>",
    ].join("\n"));
    write(join(legacyHome, "Library", "LaunchAgents", "com.syz51.factory.friction.plist"), [
      "<plist><dict>",
      "<key>Label</key><string>com.syz51.factory.friction</string>",
      `<key>StandardOutPath</key><string>${join(legacyHome, ".local", "share", "claude-factory", "friction-launchd.log")}</string>`,
      `<key>StandardErrorPath</key><string>${join(legacyHome, ".local", "share", "claude-factory", "friction-launchd-error.log")}</string>`,
      "</dict></plist>",
    ].join("\n"));
    const legacyFindings = hostPostureFindings({ paths: { home: legacyHome, hostChecks: true } });
    const legacy = Object.fromEntries(legacyFindings.map((f) => [f.id, f]));
    expect(legacy["posture.factory-weekly-launchagent.legacy-log-path"]).toMatchObject({
      severity: "medium",
      title: expect.stringContaining("claude-factory/weekly-launchd.log"),
    });
    expect(legacy["posture.factory-friction-launchagent.legacy-log-path"]).toMatchObject({
      severity: "medium",
      title: expect.stringContaining("claude-factory/friction-launchd.log"),
    });
  });

  test("fails cockpit-paths posture check when shell/secrets.zsh or Orca key excludes are removed", () => {
    const allExcludes = [
      ["agent-board/secrets", "~/.local/state/agent-board/secrets"],
      ["agent-board/token", "~/.local/share/agent-board/token"],
      ["gh/hosts.yml", "~/.config/gh/hosts.yml"],
      ["shell/secrets.zsh", "~/.local/share/shell/secrets.zsh"],
      ["orca/antigravity-accounts/vault", "~/Library/Application Support/orca/antigravity-accounts/vault"],
      ["orca/orca-e2ee-keypair.json", "~/Library/Application Support/orca/orca-e2ee-keypair.json"],
      ["orca/agent-session-authority.key", "~/Library/Application Support/orca/agent-session-authority.key"],
    ];
    for (const [omittedSuffix] of allExcludes) {
      const hostHome = join(scratch, `missing-exclude-${omittedSuffix.replace(/[^a-z0-9]+/gi, "-")}`);
      writeHealthyHost(hostHome);
      const remaining = allExcludes.filter(([suffix]) => suffix !== omittedSuffix).map(([, path]) => `  "${path}",`);
      write(join(hostHome, ".config", "agents", "cockpit-paths.toml"), [
        "schema_version = 1",
        "[core]",
        "exclude_paths = [",
        ...remaining,
        "]",
        "[[cockpits]]",
        'id = "t3"',
        "enabled = true",
      ].join("\n"));
      const findings = hostPostureFindings({ paths: { home: hostHome, hostChecks: true } });
      const found = Object.fromEntries(findings.map((f) => [f.id, f]));
      expect(found["posture.cockpit-paths.ok"], omittedSuffix).toBeUndefined();
      expect(found["posture.cockpit-paths.exclude-paths"], omittedSuffix).toMatchObject({
        severity: "high",
        title: expect.stringContaining(omittedSuffix),
      });
    }
  });

  test("validates custom paths.cockpitPathsToml outside paths.home/.config", () => {
    const validToml = [
      "schema_version = 1",
      "[core]",
      "exclude_paths = [",
      '  "~/.local/state/agent-board/secrets",',
      '  "~/.local/share/agent-board/token",',
      '  "~/.config/gh/hosts.yml",',
      '  "~/.local/share/shell/secrets.zsh",',
      '  "~/Library/Application Support/orca/antigravity-accounts/vault",',
      '  "~/Library/Application Support/orca/orca-e2ee-keypair.json",',
      '  "~/Library/Application Support/orca/agent-session-authority.key",',
      "]",
      "[[cockpits]]",
      'id = "t3"',
      "enabled = true",
    ].join("\n");

    // Valid custom cockpitPathsToml succeeds even when default home/.config/agents/cockpit-paths.toml is absent.
    const hostHome = join(scratch, "custom-cockpit-host");
    writeHealthyHost(hostHome);
    rmSync(join(hostHome, ".config", "agents", "cockpit-paths.toml"));
    const customValid = write(join(scratch, "external", "cockpit-paths.toml"), validToml);
    const okFindings = hostPostureFindings({
      paths: { home: hostHome, cockpitPathsToml: customValid, hostChecks: true },
      env: { HOME: hostHome },
    });
    const okFound = Object.fromEntries(okFindings.map((f) => [f.id, f]));
    expect(okFound["posture.cockpit-paths.ok"]).toMatchObject({
      severity: "info",
      title: "cockpit-paths.toml valid (7 core exclude_paths)",
    });
    expect(okFound["posture.cockpit-paths.invalid"]).toBeUndefined();

    // Schema-invalid custom cockpitPathsToml fails loadCockpitPaths even when default home/.config file is valid.
    write(join(hostHome, ".config", "agents", "cockpit-paths.toml"), validToml);
    const customBadSchema = write(
      join(scratch, "external", "cockpit-paths-bad-schema.toml"),
      validToml.replace("schema_version = 1", "schema_version = 99"),
    );
    const badSchemaFindings = hostPostureFindings({
      paths: { home: hostHome, cockpitPathsToml: customBadSchema, hostChecks: true },
      env: { HOME: hostHome },
    });
    const badSchemaFound = Object.fromEntries(badSchemaFindings.map((f) => [f.id, f]));
    expect(badSchemaFound["posture.cockpit-paths.ok"]).toBeUndefined();
    expect(badSchemaFound["posture.cockpit-paths.invalid"]).toMatchObject({
      severity: "medium",
      title: expect.stringContaining("failed validation"),
    });

    // Syntax-invalid custom cockpitPathsToml also fails posture check.
    const customBrokenToml = write(join(scratch, "external", "cockpit-paths-broken.toml"), "schema_version = [\n");
    const brokenFindings = hostPostureFindings({
      paths: { home: hostHome, cockpitPathsToml: customBrokenToml, hostChecks: true },
      env: { HOME: hostHome },
    });
    const brokenFound = Object.fromEntries(brokenFindings.map((f) => [f.id, f]));
    expect(brokenFound["posture.cockpit-paths.ok"]).toBeUndefined();
    expect(brokenFound["posture.cockpit-paths.invalid"]).toMatchObject({
      severity: "medium",
      title: expect.stringContaining("failed validation"),
    });
  });
});
