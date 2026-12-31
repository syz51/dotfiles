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
  test("passes on dotfiles main and locks GEMINI.md, SKILLS_CATALOG.md, and board MCP schema list", () => {
    const budget = loadGlobalContextBudget(join(REPO_ROOT, "globalContextBudget.json"));
    for (const key of REQUIRED_BUDGET_KEYS) {
      expect(typeof budget[key]).toBe("number");
      expect(budget[key]).toBeGreaterThan(0);
    }

    const res = checkGlobalContextBudget({ repoDir: REPO_ROOT });
    expect(res.ok, res.violations.join("\n")).toBe(true);
    expect(res.violations).toEqual([]);
    expect(res.measured.geminiMdBytes).toBeLessThanOrEqual(budget.geminiMdBytes);
    expect(res.measured.skillsCatalogBytes).toBeLessThanOrEqual(budget.skillsCatalogBytes);
    if (res.measured.boardMcpMeasured) {
      expect(res.measured.boardMcpToolSchemaListBytes).toBeLessThanOrEqual(
        budget.boardMcpToolSchemaListBytes,
      );
    }

    const cli = spawnSync(process.execPath, [SCRIPT, "--check"], { encoding: "utf8" });
    expect(cli.status, cli.stderr).toBe(0);
    expect(cli.stdout).toContain("globalContextBudget: ok");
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
