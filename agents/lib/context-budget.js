// Global context budget gate for dotfiles.
// Locks UTF-8 byte sizes of gemini/GEMINI.md, gemini/SKILLS_CATALOG.md, and the board MCP
// tool schema list (~/.gemini/antigravity-cli/mcp/board when present locally) against
// globalContextBudget.json so uncompensated prompt bloat fails CI.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

export const REPO_ROOT = resolve(dirname(import.meta.path), "..", "..");
export const REQUIRED_BUDGET_KEYS = [
  "geminiMdBytes",
  "skillsCatalogBytes",
  "boardMcpToolSchemaListBytes",
];

function defaultBoardMcpDir(env = process.env, home = homedir()) {
  if (env && Object.hasOwn(env, "BOARD_MCP_SCHEMA_DIR")) {
    const raw = env.BOARD_MCP_SCHEMA_DIR;
    return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
  }
  return join(home, ".gemini", "antigravity-cli", "mcp", "board");
}

export function measureBoardMcpSchemas(dir) {
  if (!dir || !existsSync(dir)) {
    return { measured: false, bytes: null, toolCount: 0, files: [] };
  }
  const entries = readdirSync(dir)
    .filter((name) => name.endsWith(".json") || name === "instructions.md")
    .sort();
  if (entries.length === 0) {
    return { measured: false, bytes: null, toolCount: 0, files: [] };
  }
  let bytes = 0;
  let toolCount = 0;
  for (const name of entries) {
    const full = join(dir, name);
    if (!statSync(full).isFile()) continue;
    bytes += readFileSync(full).length;
    if (name.endsWith(".json")) toolCount += 1;
  }
  return { measured: true, bytes, toolCount, files: entries };
}

export function measureGlobalContext({ repoDir = REPO_ROOT, boardMcpDir } = {}) {
  const geminiMdPath = join(repoDir, "gemini", "GEMINI.md");
  const skillsCatalogPath = join(repoDir, "gemini", "SKILLS_CATALOG.md");

  const geminiMdBytes = readFileSync(geminiMdPath).length;
  const skillsCatalogBytes = readFileSync(skillsCatalogPath).length;
  const resolvedMcpDir = boardMcpDir !== undefined ? boardMcpDir : defaultBoardMcpDir();
  const boardMcp = measureBoardMcpSchemas(resolvedMcpDir);

  return {
    geminiMdBytes,
    skillsCatalogBytes,
    boardMcpToolSchemaListBytes: boardMcp.bytes,
    boardMcpMeasured: boardMcp.measured,
    boardMcpToolCount: boardMcp.toolCount,
  };
}

export function loadGlobalContextBudget(budgetPath = join(REPO_ROOT, "globalContextBudget.json")) {
  const raw = JSON.parse(readFileSync(budgetPath, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${budgetPath}: expected a JSON object`);
  }
  for (const key of REQUIRED_BUDGET_KEYS) {
    const val = raw[key];
    if (typeof val !== "number" || !Number.isInteger(val) || val <= 0) {
      throw new Error(`${budgetPath}: "${key}" must be a positive integer (got ${JSON.stringify(val)})`);
    }
  }
  return raw;
}

export function checkGlobalContextBudget({
  repoDir = REPO_ROOT,
  budgetPath = join(repoDir, "globalContextBudget.json"),
  boardMcpDir,
} = {}) {
  const budget = loadGlobalContextBudget(budgetPath);
  const measured = measureGlobalContext({ repoDir, boardMcpDir });
  const violations = [];

  if (measured.geminiMdBytes > budget.geminiMdBytes) {
    violations.push(
      `gemini/GEMINI.md is ${measured.geminiMdBytes} bytes, exceeding globalContextBudget.json cap of ${budget.geminiMdBytes} bytes (+${measured.geminiMdBytes - budget.geminiMdBytes})`,
    );
  }
  if (measured.skillsCatalogBytes > budget.skillsCatalogBytes) {
    violations.push(
      `gemini/SKILLS_CATALOG.md is ${measured.skillsCatalogBytes} bytes, exceeding globalContextBudget.json cap of ${budget.skillsCatalogBytes} bytes (+${measured.skillsCatalogBytes - budget.skillsCatalogBytes})`,
    );
  }
  if (measured.boardMcpMeasured && measured.boardMcpToolSchemaListBytes > budget.boardMcpToolSchemaListBytes) {
    violations.push(
      `board MCP tool schema list is ${measured.boardMcpToolSchemaListBytes} bytes, exceeding globalContextBudget.json cap of ${budget.boardMcpToolSchemaListBytes} bytes (+${measured.boardMcpToolSchemaListBytes - budget.boardMcpToolSchemaListBytes})`,
    );
  }

  return {
    ok: violations.length === 0,
    budget,
    measured,
    violations,
  };
}

export function runCli(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      options: {
        check: { type: "boolean", default: false },
        repo: { type: "string", default: REPO_ROOT },
        budget: { type: "string" },
        "board-mcp-dir": { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (error) {
    console.error(error.message);
    return 2;
  }

  if (values.help) {
    console.log("Usage: bun agents/lib/context-budget.js [--check] [--repo DIR] [--budget FILE] [--board-mcp-dir DIR] [--json]");
    return 0;
  }

  const repoDir = resolve(values.repo);
  const budgetPath = values.budget ? resolve(values.budget) : join(repoDir, "globalContextBudget.json");
  const result = checkGlobalContextBudget({
    repoDir,
    budgetPath,
    boardMcpDir: values["board-mcp-dir"] !== undefined ? values["board-mcp-dir"] : undefined,
  });

  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    const mcpSummary = result.measured.boardMcpMeasured
      ? `${result.measured.boardMcpToolSchemaListBytes}/${result.budget.boardMcpToolSchemaListBytes}B (${result.measured.boardMcpToolCount} tools)`
      : `cap ${result.budget.boardMcpToolSchemaListBytes}B (local schemas absent)`;
    console.log(
      `globalContextBudget: ok (GEMINI.md ${result.measured.geminiMdBytes}/${result.budget.geminiMdBytes}B, SKILLS_CATALOG.md ${result.measured.skillsCatalogBytes}/${result.budget.skillsCatalogBytes}B, board MCP ${mcpSummary})`,
    );
  } else {
    for (const v of result.violations) console.error(`globalContextBudget violation: ${v}`);
  }

  return result.ok ? 0 : 1;
}

if (import.meta.main) {
  process.exitCode = runCli(process.argv.slice(2));
}
