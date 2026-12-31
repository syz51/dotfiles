import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkGlobalContextBudget,
  loadGlobalContextBudget,
  REPO_ROOT,
  REQUIRED_BUDGET_KEYS,
} from "../lib/context-budget.js";

const SCRIPT = join(REPO_ROOT, "agents", "lib", "context-budget.js");

const tempDirs = [];
function makeTempDir(prefix = "context-budget-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("globalContextBudget.json CI gate", () => {
  test("passes on dotfiles main and locks GEMINI.md and SKILLS_CATALOG.md without coupling to host board MCP schemas", () => {
    const budget = loadGlobalContextBudget(join(REPO_ROOT, "globalContextBudget.json"));
    for (const key of REQUIRED_BUDGET_KEYS) {
      expect(typeof budget[key]).toBe("number");
      expect(budget[key]).toBeGreaterThan(0);
    }

    const res = checkGlobalContextBudget({ repoDir: REPO_ROOT, boardMcpDir: null });
    expect(res.ok, res.violations.join("\n")).toBe(true);
    expect(res.violations).toEqual([]);
    expect(res.measured.geminiMdBytes).toBeLessThanOrEqual(budget.geminiMdBytes);
    expect(res.measured.skillsCatalogBytes).toBeLessThanOrEqual(budget.skillsCatalogBytes);
    expect(res.measured.boardMcpMeasured).toBe(false);

    const cli = spawnSync(process.execPath, [SCRIPT, "--check", "--board-mcp-dir", ""], {
      encoding: "utf8",
    });
    expect(cli.status, cli.stderr).toBe(0);
    expect(cli.stdout).toContain("globalContextBudget: ok");
    expect(cli.stdout).toContain("(local schemas absent)");
  });

  test("checks boardMcpToolSchemaListBytes via fixtures while isolating offline runs from live host schemas", () => {
    const budget = loadGlobalContextBudget(join(REPO_ROOT, "globalContextBudget.json"));
    const dir = makeTempDir();
    const okMcpDir = join(dir, "mcp-ok");
    mkdirSync(okMcpDir, { recursive: true });
    writeFileSync(join(okMcpDir, "task_claim.json"), JSON.stringify({ name: "task_claim" }), "utf8");
    writeFileSync(join(okMcpDir, "instructions.md"), "board instructions", "utf8");

    const okRes = checkGlobalContextBudget({ repoDir: REPO_ROOT, boardMcpDir: okMcpDir });
    expect(okRes.ok, okRes.violations.join("\n")).toBe(true);
    expect(okRes.measured.boardMcpMeasured).toBe(true);
    expect(okRes.measured.boardMcpToolCount).toBe(1);
    expect(okRes.measured.boardMcpToolSchemaListBytes).toBeLessThanOrEqual(
      budget.boardMcpToolSchemaListBytes,
    );

    const okCli = spawnSync(process.execPath, [SCRIPT, "--check"], {
      encoding: "utf8",
      env: { ...process.env, BOARD_MCP_SCHEMA_DIR: okMcpDir },
    });
    expect(okCli.status, okCli.stderr).toBe(0);
    expect(okCli.stdout).toContain("globalContextBudget: ok");
    expect(okCli.stdout).toContain("(1 tools)");

    // Simulate a host running a newer external agent-board whose live schemas exceed the cap.
    const fakeHome = join(dir, "fake-home");
    const hostMcpDir = join(fakeHome, ".gemini", "antigravity-cli", "mcp", "board");
    mkdirSync(hostMcpDir, { recursive: true });
    const instructions = "board instructions";
    const overCapBytes = budget.boardMcpToolSchemaListBytes + 118;
    const jsonPrefix = '{"name":"task_update","pad":"';
    const jsonSuffix = '"}';
    const padBytes = overCapBytes - instructions.length - jsonPrefix.length - jsonSuffix.length;
    writeFileSync(join(hostMcpDir, "instructions.md"), instructions, "utf8");
    writeFileSync(
      join(hostMcpDir, "task_update.json"),
      `${jsonPrefix}${"x".repeat(padBytes)}${jsonSuffix}`,
      "utf8",
    );

    const liveEnv = { ...process.env, HOME: fakeHome };
    delete liveEnv.BOARD_MCP_SCHEMA_DIR;

    const liveCli = spawnSync(process.execPath, [SCRIPT, "--check"], {
      encoding: "utf8",
      env: liveEnv,
    });
    expect(liveCli.status).toBe(1);
    expect(liveCli.stderr).toContain("board MCP tool schema list");
    expect(liveCli.stderr).toContain(`${overCapBytes} bytes`);

    const envIsolatedCli = spawnSync(process.execPath, [SCRIPT, "--check"], {
      encoding: "utf8",
      env: { ...liveEnv, BOARD_MCP_SCHEMA_DIR: "" },
    });
    expect(envIsolatedCli.status, envIsolatedCli.stderr).toBe(0);
    expect(envIsolatedCli.stdout).toContain("globalContextBudget: ok");
    expect(envIsolatedCli.stdout).toContain("(local schemas absent)");

    const flagIsolatedCli = spawnSync(
      process.execPath,
      [SCRIPT, "--check", "--board-mcp-dir", ""],
      {
        encoding: "utf8",
        env: liveEnv,
      },
    );
    expect(flagIsolatedCli.status, flagIsolatedCli.stderr).toBe(0);
    expect(flagIsolatedCli.stdout).toContain("globalContextBudget: ok");
    expect(flagIsolatedCli.stdout).toContain("(local schemas absent)");
  });

  test("fails when GEMINI.md exceeds the configured byte cap", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "gemini"), { recursive: true });
    writeFileSync(join(dir, "gemini", "GEMINI.md"), "a".repeat(200), "utf8");
    writeFileSync(join(dir, "gemini", "SKILLS_CATALOG.md"), "b".repeat(100), "utf8");
    writeFileSync(
      join(dir, "globalContextBudget.json"),
      JSON.stringify({ geminiMdBytes: 150, skillsCatalogBytes: 100, boardMcpToolSchemaListBytes: 500 }),
      "utf8",
    );

    const res = checkGlobalContextBudget({ repoDir: dir, boardMcpDir: null });
    expect(res.ok).toBe(false);
    expect(res.violations).toHaveLength(1);
    expect(res.violations[0]).toContain("gemini/GEMINI.md");
    expect(res.violations[0]).toContain("200 bytes");

    const cli = spawnSync(process.execPath, [SCRIPT, "--check", "--repo", dir, "--board-mcp-dir", ""], {
      encoding: "utf8",
    });
    expect(cli.status).toBe(1);
    expect(cli.stderr).toContain("gemini/GEMINI.md");
  });

  test("fails when SKILLS_CATALOG.md or board MCP tool schema list exceeds cap", () => {
    const dir = makeTempDir();
    const mcpDir = join(dir, "mcp-board");
    mkdirSync(join(dir, "gemini"), { recursive: true });
    mkdirSync(mcpDir, { recursive: true });
    writeFileSync(join(dir, "gemini", "GEMINI.md"), "a".repeat(100), "utf8");
    writeFileSync(join(dir, "gemini", "SKILLS_CATALOG.md"), "b".repeat(150), "utf8");
    writeFileSync(join(mcpDir, "task_claim.json"), JSON.stringify({ name: "task_claim", pad: "x".repeat(300) }), "utf8");
    writeFileSync(join(mcpDir, "instructions.md"), "board instructions", "utf8");
    writeFileSync(
      join(dir, "globalContextBudget.json"),
      JSON.stringify({ geminiMdBytes: 100, skillsCatalogBytes: 120, boardMcpToolSchemaListBytes: 200 }),
      "utf8",
    );

    const res = checkGlobalContextBudget({ repoDir: dir, boardMcpDir: mcpDir });
    expect(res.ok).toBe(false);
    expect(res.measured.boardMcpMeasured).toBe(true);
    expect(res.measured.boardMcpToolCount).toBe(1);
    expect(res.violations.some((v) => v.includes("gemini/SKILLS_CATALOG.md"))).toBe(true);
    expect(res.violations.some((v) => v.includes("board MCP tool schema list"))).toBe(true);
  });

  test("context-budget.yml workflow is SHA-pinned and checks globalContextBudget.json", () => {
    const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/context-budget.yml"), "utf8");
    expect(workflow).toContain("globalContextBudget.json");
    const uses = [...workflow.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const ref of uses) {
      expect(ref).toMatch(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/);
    }
  });
});
