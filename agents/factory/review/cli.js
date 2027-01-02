// review: the weekly review of each board repository's main. One diff-review session
// (via Antigravity / Gemini 4 Neon through agy-run) reviews the last days of main in a
// fresh clone; a verify session checks each finding against the current code. Confirmed
// findings are filed as proposals on the repository's board; the result, rejected findings
// with their reasons included, is printed and kept in the state folder. Settings live in
// config.json beside this file.
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { claudeTempDir, removeSessionArtifacts } from "../../tests/lib/cleanup.js";
import { childEnv, runProcess } from "../../tests/lib/process.js";
import { resultEvent } from "../../tests/lib/stream.js";
import { BUDGET_OPTION_DEFS, createBudget, extractUsage, normalizeBudgetLimits, parseBudgetOptions } from "../lib/budget.js";
import { ClaudeCallError, runTask } from "../lib/claude.js";
import { clip } from "../lib/proposal.js";
import { readJson, statePath, stateReadPath, writeJsonAtomic } from "../lib/state.js";
import { benchSettings } from "../bench/runner.js";
import { call, listTasks } from "../board/cli.js";

export const CONFIG_FILE = join(import.meta.dir, "config.json");
export const DIFF_REVIEW_SKILL = join(import.meta.dir, "..", "..", "skills", "diff-review", "SKILL.md");
// The non-LLM script identity the filed proposals carry (avoids interactive LLM runs).
export const AGENT = "script:factory-weekly-review";
const REVIEW_TIMEOUT_MS = 40 * 60_000;
const VERIFY_TIMEOUT_MS = 20 * 60_000;
const REVIEW_TOOLS = ["Read", "Grep", "Glob", "Bash"];
const VERIFY_TOOLS = ["Read", "Grep", "Glob", "Bash"];
const OUTPUT_CHARS = 60_000;
const CLOSED = new Set(["done", "dropped"]);
const UNKNOWN_REGISTER_FLAG = /(?:unexpected|unknown|unrecognized)\s+(?:argument|option|flag)\s+['"`]?--register\b|found argument\s+['"`]?--register\b.*wasn't expected/i;

const USAGE = `Usage: bun ~/.config/agents/factory/cli.js review [options]

Reviews the last days of main for each configured board's repositories with the diff-review
skill on Gemini 4 Neon (via agy-run), checks each finding against current main, and files
the confirmed ones as proposals on that board. Settings: ${CONFIG_FILE}.

  --board SLUG   review only this board's repositories (repeatable)
  --dry-run      review and verify, but file nothing
  --config PATH  another config file
  --max-calls N  stop starting review/verify sessions after N calls (default 20)
  --max-uncached-input-tokens N
                 stop once uncached input tokens (input + cacheWrite) reach N (default 4000000)
  --max-output-tokens N
                 stop once output tokens reach N (default 400000)
  --max-wall-ms N
                 stop once elapsed wall time reaches N ms (default 7200000)
  --json         print the result as JSON
  --help`;

const LEVELS = ["low", "medium", "high", "xhigh", "max"];
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const FULL_MODEL_ID = /^(?:claude|gemini)-[a-z0-9.-]+$/;
const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const GITHUB_REPO = /^github\.com\/([\w.-]+)\/([\w.-]+)$/;

export const DEFAULT_LIMITS = {
  maxCalls: 20,
  maxUncachedInputTokens: 4_000_000,
  maxOutputTokens: 400_000,
  maxWallMs: 7_200_000,
};

function validateBudgetFields(obj, prefix, problems) {
  for (const key of ["maxCalls", "maxUncachedInputTokens", "maxOutputTokens", "maxWallMs"]) {
    if (obj[key] === undefined || obj[key] === null) continue;
    if (typeof obj[key] !== "number" || !Number.isInteger(obj[key]) || obj[key] < 0)
      problems.push(`${prefix}${key} must be a non-negative integer`);
  }
  for (const key of ["maxUsd", "maxTotalUsd"]) {
    if (obj[key] === undefined || obj[key] === null) continue;
    if (typeof obj[key] !== "number" || !Number.isFinite(obj[key]) || obj[key] < 0)
      problems.push(`${prefix}${key} must be a non-negative number`);
  }
}

// The config, checked: { boards, discoverAutopilot?, excludeBoards?, rotate?, days, branch,
// model, level, verifyModel, verifyEffort, reviewBudgetUsd, verifyBudgetUsd, maxCalls?,
// maxUncachedInputTokens?, maxOutputTokens?, maxWallMs?, maxUsd?, perBoard? }.
export function loadConfig(file = CONFIG_FILE) {
  const config = JSON.parse(readFileSync(file, "utf8"));
  const problems = [];
  if (config.discoverAutopilot !== undefined && typeof config.discoverAutopilot !== "boolean")
    problems.push("discoverAutopilot must be a boolean");
  const discover = config.discoverAutopilot === true;
  if (config.rotate !== undefined && typeof config.rotate !== "boolean")
    problems.push("rotate must be a boolean");
  if (config.excludeBoards !== undefined && (!Array.isArray(config.excludeBoards) || !config.excludeBoards.every((slug) => typeof slug === "string" && SLUG.test(slug))))
    problems.push("excludeBoards must be a list of board slugs");
  const boardsValid = Array.isArray(config.boards) && config.boards.every((slug) => typeof slug === "string" && SLUG.test(slug));
  if (!boardsValid || (!discover && !config.boards.length))
    problems.push(discover ? "boards must be a list of board slugs" : "boards must be a non-empty list of board slugs");
  else if (!discover && Array.isArray(config.excludeBoards)) {
    const excluded = new Set(config.excludeBoards);
    if (config.boards.every((slug) => excluded.has(slug)))
      problems.push("boards must leave at least one board after excludeBoards");
  }
  if (!Number.isInteger(config.days) || config.days < 1) problems.push("days must be a positive integer");
  if (typeof config.branch !== "string" || !/^[\w./-]+$/.test(config.branch)) problems.push("branch must be a branch name");
  for (const key of ["model", "verifyModel"]) if (!FULL_MODEL_ID.test(config[key] ?? "")) problems.push(`${key} must be a full model ID`);
  if (!LEVELS.includes(config.level)) problems.push(`level must be one of ${LEVELS.join(", ")}`);
  if (!EFFORTS.includes(config.verifyEffort)) problems.push(`verifyEffort must be one of ${EFFORTS.join(", ")}`);
  for (const key of ["reviewBudgetUsd", "verifyBudgetUsd"]) if (!(typeof config[key] === "number" && config[key] > 0)) problems.push(`${key} must be a positive number`);
  validateBudgetFields(config, "", problems);
  if (config.perBoard !== undefined && config.perBoard !== null) {
    if (typeof config.perBoard !== "object" || Array.isArray(config.perBoard))
      problems.push("perBoard must be an object");
    else validateBudgetFields(config.perBoard, "perBoard.", problems);
  }
  if (problems.length) throw new Error(`${file}: ${problems.join("; ")}`);
  return config;
}

// Where to clone a board's repository from, such as github.com/o/n. CLAUDE_FACTORY_REVIEW_REMOTE
// replaces GitHub with a folder holding one repository per name (tests use local ones).
export function remoteUrl(repo, env = process.env) {
  const match = GITHUB_REPO.exec(repo);
  if (!match) throw new Error(`${repo}: only github.com/<owner>/<name> repositories are supported`);
  return env.CLAUDE_FACTORY_REVIEW_REMOTE ? join(env.CLAUDE_FACTORY_REVIEW_REMOTE, match[2]) : `git@github.com:${match[1]}/${match[2]}.git`;
}

// The configured boards' repositories: [{ board, repo }]. A missing board or one with no
// repository is an error, as the config names it.
export async function boardRepos(slugs) {
  const boards = await call(["boards", "--json"], { retry: "read" });
  if (!Array.isArray(boards)) throw new Error("board boards: expected a list of boards");
  return slugs.flatMap((slug) => {
    const board = boards.find((entry) => entry?.slug === slug);
    if (!board) throw new Error(`board ${slug} does not exist`);
    if (!Array.isArray(board.repos) || !board.repos.length) throw new Error(`board ${slug} has no repository`);
    return board.repos.map((repo) => ({ board: slug, repo }));
  });
}

// Resolves configured boards (and, when discoverAutopilot is true, any additional active
// autopilot project boards with GitHub repositories) into [{ board, repo }] targets.
// Boards in excludeBoards are skipped. When onlyBoards is supplied (--board), every slug
// must belong to the resolved set and only those boards are expanded.
export async function resolveTargets(config, { onlyBoards = null, boards = null } = {}) {
  const allBoards = boards ?? await call(["boards", "--json"], { retry: "read" });
  if (!Array.isArray(allBoards)) throw new Error("board boards: expected a list of boards");
  const bySlug = new Map();
  for (const entry of allBoards) {
    if (typeof entry?.slug === "string") bySlug.set(entry.slug, entry);
  }
  const exclude = new Set(config.excludeBoards ?? []);
  const explicitSlugs = [];
  const seen = new Set();
  for (const slug of config.boards ?? []) {
    if (exclude.has(slug) || seen.has(slug)) continue;
    seen.add(slug);
    explicitSlugs.push(slug);
  }
  const discovered = [];
  if (config.discoverAutopilot) {
    for (const entry of allBoards) {
      const slug = entry?.slug;
      if (typeof slug !== "string" || seen.has(slug) || exclude.has(slug)) continue;
      if (entry.status !== "active" || entry.autopilot !== true || entry.kind === "inbox") continue;
      const repos = (Array.isArray(entry.repos) ? entry.repos : []).filter((repo) => typeof repo === "string" && GITHUB_REPO.test(repo));
      if (!repos.length) continue;
      seen.add(slug);
      discovered.push({ slug, repos });
    }
    discovered.sort((a, b) => a.slug.localeCompare(b.slug));
  }
  const discoveredBySlug = new Map(discovered.map((entry) => [entry.slug, entry.repos]));
  const allowedSlugs = [...explicitSlugs, ...discovered.map((entry) => entry.slug)];
  const allowedSet = new Set(allowedSlugs);
  if (onlyBoards?.length) {
    const unknown = onlyBoards.filter((slug) => !allowedSet.has(slug));
    if (unknown.length) return { targets: [], boards: allowedSlugs, unknown };
  }
  const selectedSlugs = onlyBoards?.length ? [...new Set(onlyBoards)] : allowedSlugs;
  const targets = selectedSlugs.flatMap((slug) => {
    if (discoveredBySlug.has(slug)) return discoveredBySlug.get(slug).map((repo) => ({ board: slug, repo }));
    const board = bySlug.get(slug);
    if (!board) throw new Error(`board ${slug} does not exist`);
    if (!Array.isArray(board.repos) || !board.repos.length) throw new Error(`board ${slug} has no repository`);
    return board.repos.map((repo) => ({ board: slug, repo }));
  });
  return { targets, boards: selectedSlugs, unknown: [] };
}

export const targetKey = ({ board, repo }) => `${board}:${repo}`;

export function rotateTargets(targets, nextKey) {
  if (!nextKey || targets.length <= 1) return targets;
  const index = targets.findIndex((target) => targetKey(target) === nextKey);
  return index > 0 ? [...targets.slice(index), ...targets.slice(0, index)] : targets;
}

const isBudgetSkipped = (record) =>
  (typeof record?.skipped === "string" && /^(?:quota|per-board) budget reached\b/.test(record.skipped))
  || (typeof record?.error === "string" && /^verify skipped: (?:quota|per-board) budget reached\b/.test(record.error));

export function nextRotationKey(records) {
  const first = records.find(isBudgetSkipped);
  return first ? targetKey(first) : null;
}

// Per-board budget whose wall-clock stopwatch runs only while that board's repositories
// are actively executing, so time spent on other boards never penalizes a board.
export function createBoardBudget(limits, clock = Date.now) {
  let accumulatedMs = 0;
  let activeSince = null;
  const now = () => accumulatedMs + (activeSince === null ? 0 : Math.max(0, clock() - activeSince));
  const budget = createBudget(limits, { startedAt: 0, now });
  return {
    ...budget,
    enter() {
      if (activeSince === null) activeSince = clock();
    },
    leave() {
      if (activeSince !== null) {
        accumulatedMs += Math.max(0, clock() - activeSince);
        activeSince = null;
      }
    },
  };
}

// Clamps a session timeout so neither the run-level nor per-board maxWallMs is overshot.
export function effectiveTimeout(defaultMs, budgets = []) {
  let limit = defaultMs;
  for (const b of budgets) {
    if (!b || b.limits?.maxWallMs === null || b.limits?.maxWallMs === undefined) continue;
    const remaining = b.limits.maxWallMs - b.elapsedMs();
    if (remaining < limit) limit = remaining;
  }
  return Math.max(1, Math.floor(limit));
}

function checkBudgets(budget, boardBudget, next = { nextCalls: 1 }) {
  if (budget) {
    const check = budget.check(next);
    if (!check.ok) return { ok: false, scope: "run", label: `quota budget reached (${check.reason})` };
  }
  if (boardBudget) {
    const check = boardBudget.check(next);
    if (!check.ok) return { ok: false, scope: "board", label: `per-board budget reached (${check.reason})` };
  }
  return { ok: true, scope: null, label: null };
}

function recordBudgets(budget, boardBudget, entry) {
  if (budget) budget.record(entry);
  if (boardBudget) boardBudget.record(entry);
}

async function git(args, cwd) {
  const run = await runProcess(["git", ...args], { cwd, env: childEnv(process.env), timeout: 300_000, maxBytes: 64 * 1024 * 1024 });
  if (run.code !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.trim()}`);
  return run.stdout.trim();
}

// A clone of url at the branch's head with no remote, so nothing a session runs there can
// reach the real repository. base is the branch's last first-parent commit from before
// the window; commits counts the first-parent commits after it. base is null when the
// branch has no commit that old.
export async function prepare(url, dir, { branch, days, now = Date.now() }) {
  await git(["clone", "--quiet", "--no-checkout", url, dir], tmpdir());
  const ref = `origin/${branch}`;
  const head = await git(["rev-parse", "--verify", `${ref}^{commit}`], dir);
  const before = new Date(now - days * 86_400_000).toISOString();
  const base = (await git(["rev-list", "-1", "--first-parent", `--before=${before}`, ref], dir)) || null;
  const commits = base ? Number(await git(["rev-list", "--count", "--first-parent", `${base}..${head}`], dir)) : null;
  await git(["checkout", "--quiet", "--detach", head], dir);
  await git(["remote", "remove", "origin"], dir);
  return { base, head, commits };
}

// Reads the diff-review skill body (without YAML frontmatter) so the review session runs
// the exact tracked recipe even in an isolated headless profile (such as agy-run).
export function diffReviewInstructions(file = DIFF_REVIEW_SKILL) {
  return readFileSync(file, "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, "").trim();
}

export function reviewPrompt({ base, head }, { skill = diffReviewInstructions() } = {}) {
  return [
    `Follow the diff-review skill instructions below to review the git diff range \`${base}...${head}\`.`,
    `Target: ${base}...${head}`,
    skill,
  ].join("\n\n");
}

// True when the diff-review output is explicitly an empty JSON findings array `[]`.
export function isEmptyReview(text) {
  const trimmed = String(text ?? "").trim();
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
  const candidate = (fenced ? fenced[1] : trimmed).trim();
  if (candidate !== "[]") return false;
  return true;
}

export const verifySchema = {
  type: "object",
  additionalProperties: false,
  required: ["findings"],
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["summary", "location", "verdict", "reason", "title", "change", "size", "priority"],
        properties: {
          summary: { type: "string" },
          location: { type: "string" },
          verdict: { enum: ["confirmed", "rejected"] },
          reason: { type: "string" },
          title: { type: "string" },
          change: { type: "string" },
          size: { enum: ["S", "M", "L"] },
          priority: { enum: ["p1", "p2", "p3"] },
        },
      },
    },
  },
};

// The verify session's prompt: the review's output, the range, and the open tasks' titles
// on the board, so a finding already filed is rejected rather than filed twice.
export function verifyPrompt({ base, head, output, titles }) {
  const review = output.length > OUTPUT_CHARS ? `${output.slice(0, OUTPUT_CHARS)}\n[review output cut at ${OUTPUT_CHARS} characters]` : output;
  return [
    `A code review of the changes ${base}..${head} in this repository reported the findings below. This checkout is at ${head}, the current main.`,
    "Check each distinct finding against the code here. Open the cited code, follow how it is called, and use git log or git show when the history matters. Do not edit any file.",
    "- confirmed: the defect is in the current code and causes wrong behavior, a crash, data loss or a security gap you can describe concretely.",
    "- rejected: the code does not have the problem, a later commit already fixed it, the behavior is intended (a comment, test or doc says so), it is only style or taste, or an open task below already covers it.",
    "For each finding give: summary, one sentence on the problem; location, path:line in the current code; verdict; reason, the evidence for the verdict in one or two sentences; title, an imperative title for the fix under 72 characters; change, the fix in one or two sentences; size, S, M or L; priority, p1 when it does harm now, p2 when each hit wastes a paid run or more than 10 minutes, else p3. List the findings in the review's order; when the review reported none, return an empty list.",
    `Open tasks on this repository's board:\n${titles.length ? titles.map((title) => `- ${title}`).join("\n") : "(none)"}`,
    `The review's output:\n<review>\n${review || "(no output)"}\n</review>`,
  ].join("\n\n");
}

// Titles of every non-closed task on the board.
export async function openTitles(board) {
  const tasks = await listTasks(["--board", board, "--open", "--fields", "id,title,status"]);
  return tasks.filter((task) => !CLOSED.has(task?.status) && typeof task?.title === "string").map((task) => task.title);
}

// The proposal body for one confirmed finding.
export function proposalBody(finding, { repo, base, head, level, date }) {
  return [
    `Proposal: ${finding.summary}`,
    `Evidence: the weekly review (diff-review ${level}) of ${repo} main ${base.slice(0, 8)}..${head.slice(0, 8)} reported it at ${finding.location}. A verify pass on ${head.slice(0, 8)} confirmed it: ${finding.reason}`,
    `Change: ${finding.change}`,
    `Size: ${finding.size}`,
    `Found by the factory's weekly review of main on ${date}.`,
  ].join("\n\n");
}

const sessionError = (task) => {
  const final = resultEvent(task.events);
  const text = clip(String(final?.result ?? ""), 200);
  return task.timedOut ? "timed out" : final ? `${final.subtype}${final.is_error ? ", is_error" : ""}${text ? `: ${text}` : ""}` : "no result event";
};

// One repository's review: { board, repo, base, head, commits, recipe, reviewCostUSD,
// verifyCostUSD, confirmed: [finding + task (+ error when filing failed)],
// rejected: [finding], skipped, error }. A failed session or board call ends the
// repository with error set; what it spent and every confirmed finding are kept.
export async function reviewRepo({ board, repo }, config, { file = true, now = Date.now(), env = process.env, budget = null, boardBudget = null } = {}) {
  const date = new Date(now).toISOString().slice(0, 10);
  const record = { board, repo, base: null, head: null, commits: null, recipe: null, reviewCostUSD: 0, verifyCostUSD: 0, confirmed: [], rejected: [], skipped: null, error: null };
  boardBudget?.enter?.();
  let root = null;
  try {
    const preCheck = checkBudgets(budget, boardBudget, { nextCalls: 1 });
    if (!preCheck.ok) return { ...record, skipped: preCheck.label };
    root = realpathSync(mkdtempSync(join(tmpdir(), "claude-factory-review-")));
    const sessionEnv = { CLAUDE_CODE_TMPDIR: root, TMPDIR: root };
    const dir = join(root, "repo");
    Object.assign(record, await prepare(remoteUrl(repo, env), dir, { branch: config.branch, days: config.days, now }));
    // A repository younger than the window would need a review of its whole history, a
    // different and costlier job; it is skipped until it is old enough.
    if (!record.base) return { ...record, skipped: `${config.branch} has no commit older than ${config.days} days` };
    if (record.commits === 0) return record;
    const reviewCheck = checkBudgets(budget, boardBudget, { nextCalls: 1 });
    if (!reviewCheck.ok) return { ...record, skipped: reviewCheck.label };
    const settings = join(root, "settings.json");
    writeFileSync(settings, JSON.stringify(benchSettings()));
    let task;
    try {
      task = await runTask({
        prompt: reviewPrompt({ base: record.base, head: record.head }), cwd: dir, model: config.model, effort: config.level,
        settings, tools: REVIEW_TOOLS, budgetUsd: config.reviewBudgetUsd,
        timeoutMs: effectiveTimeout(REVIEW_TIMEOUT_MS, [budget, boardBudget]), env: sessionEnv,
      });
    } catch (error) {
      if (!(error instanceof ClaudeCallError)) throw error;
      recordBudgets(budget, boardBudget, { calls: 1, usage: extractUsage(error), usd: error.costUSD ?? config.reviewBudgetUsd });
      return { ...record, reviewCostUSD: error.costUSD ?? config.reviewBudgetUsd, error: `review session: ${error.message}` };
    }
    record.reviewCostUSD = task.costUSD;
    recordBudgets(budget, boardBudget, { calls: 1, usage: extractUsage(task), usd: task.costUSD });
    record.recipe = `diff-review (${config.level})`;
    if (!task.ok) return { ...record, error: `review session ended without a result (${sessionError(task)})` };
    const reviewOutput = task.finalText.trim();
    if (!reviewOutput) return { ...record, error: "review session returned no output" };
    if (isEmptyReview(reviewOutput)) return record;
    const verifyCheck = checkBudgets(budget, boardBudget, { nextCalls: 1 });
    if (!verifyCheck.ok) return { ...record, error: `verify skipped: ${verifyCheck.label}` };
    const titles = await openTitles(board);
    const postTitlesCheck = checkBudgets(budget, boardBudget, { nextCalls: 1 });
    if (!postTitlesCheck.ok) return { ...record, error: `verify skipped: ${postTitlesCheck.label}` };
    let verify;
    try {
      verify = await runTask({
        prompt: verifyPrompt({ base: record.base, head: record.head, output: reviewOutput, titles }), cwd: dir, model: config.verifyModel,
        effort: config.verifyEffort, settings, tools: VERIFY_TOOLS, schema: verifySchema, budgetUsd: config.verifyBudgetUsd,
        timeoutMs: effectiveTimeout(VERIFY_TIMEOUT_MS, [budget, boardBudget]), env: sessionEnv,
      });
    } catch (error) {
      if (!(error instanceof ClaudeCallError)) throw error;
      recordBudgets(budget, boardBudget, { calls: 1, usage: extractUsage(error), usd: error.costUSD ?? config.verifyBudgetUsd });
      return { ...record, verifyCostUSD: error.costUSD ?? config.verifyBudgetUsd, error: `verify session: ${error.message}` };
    }
    record.verifyCostUSD = verify.costUSD;
    recordBudgets(budget, boardBudget, { calls: 1, usage: extractUsage(verify), usd: verify.costUSD });
    const findings = verify.output?.findings;
    if (!verify.ok || !Array.isArray(findings)) return { ...record, error: `verify session ended without findings (${verify.ok ? "no structured output" : sessionError(verify)})` };
    record.rejected = findings.filter((finding) => finding.verdict === "rejected");
    let passRegister = true;
    const addErrors = [];
    for (const finding of findings.filter((one) => one.verdict === "confirmed")) {
      if (!file) {
        record.confirmed.push({ ...finding, task: null });
        continue;
      }
      const title = clip(finding.title, 72);
      const body = proposalBody(finding, { repo, base: record.base, head: record.head, level: config.level, date });
      const baseArgs = ["add", title, "--board", board, "--body", body.length > 4000 ? `${body.slice(0, 3999)}…` : body, "--priority", finding.priority, "--auto", "false", "--agent", AGENT];
      try {
        let added;
        try {
          added = await call([...baseArgs, ...(passRegister ? ["--register"] : []), "--json"], { what: `board add on ${board}`, retry: "connect" });
        } catch (error) {
          if (!passRegister || !UNKNOWN_REGISTER_FLAG.test(String(error?.message ?? ""))) throw error;
          passRegister = false;
          added = await call([...baseArgs, "--json"], { what: `board add on ${board}`, retry: "connect" });
        }
        record.confirmed.push({ ...finding, task: added?.id ?? null });
      } catch (error) {
        const message = error?.message || String(error);
        addErrors.push(message);
        record.confirmed.push({ ...finding, task: null, error: message });
      }
    }
    if (addErrors.length) record.error = addErrors.join("; ");
    return record;
  } catch (error) {
    return { ...record, error: error.message };
  } finally {
    boardBudget?.leave?.();
    if (root) {
      removeSessionArtifacts({ bases: [join(homedir(), ".claude", "projects"), claudeTempDir()], roots: [root] });
      rmSync(root, { recursive: true, force: true });
    }
  }
}

const usd = (value) => `$${value.toFixed(2)}`;

// Headline lines for the weekly report: per repository the range, cost, the filed
// proposals and the rejected findings with their reasons.
export function summaryLines(result) {
  const lines = [];
  for (const repo of result.repos) {
    const cost = usd(repo.reviewCostUSD + repo.verifyCostUSD);
    const range = repo.base && repo.head ? `${repo.base.slice(0, 8)}..${repo.head.slice(0, 8)}, ${repo.commits} commits` : "no range";
    if (repo.error) lines.push(`${repo.repo}: FAILED (${range}, ${cost}): ${repo.error}`);
    else if (repo.skipped) lines.push(`${repo.repo}: skipped: ${repo.skipped}`);
    else if (repo.commits === 0) lines.push(`${repo.repo}: no commits on main in ${result.days} days`);
    else lines.push(`${repo.repo} (${range}, ${cost}${repo.recipe ? `, ${repo.recipe.split(" → ")[0]}` : ""}): ${repo.confirmed.length} confirmed, ${repo.rejected.length} rejected`);
    for (const finding of repo.confirmed) {
      if (finding.error) lines.push(`- Not filed (${clip(finding.error, 300)}): ${finding.title} (${finding.location})`);
      else lines.push(`- Filed ${finding.task ?? "(dry run, not filed)"}: ${finding.title} (${finding.location})`);
    }
    for (const finding of repo.rejected) lines.push(`- Rejected: ${clip(finding.summary, 200)} (${finding.location}). ${clip(finding.reason, 300)}`);
  }
  lines.push(`Total cost ${usd(result.costUSD)}`);
  return lines;
}

export async function run(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      options: {
        board: { type: "string", multiple: true },
        "dry-run": { type: "boolean", default: false },
        config: { type: "string" },
        ...BUDGET_OPTION_DEFS,
        json: { type: "boolean", default: false },
        help: { type: "boolean", default: false },
      },
    }));
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const config = loadConfig(values.config ?? CONFIG_FILE);
  let quota;
  try {
    quota = parseBudgetOptions(values, {
      maxCalls: config.maxCalls ?? DEFAULT_LIMITS.maxCalls,
      maxUncachedInputTokens: config.maxUncachedInputTokens ?? DEFAULT_LIMITS.maxUncachedInputTokens,
      maxOutputTokens: config.maxOutputTokens ?? DEFAULT_LIMITS.maxOutputTokens,
      maxWallMs: config.maxWallMs ?? DEFAULT_LIMITS.maxWallMs,
      maxUsd: config.maxUsd ?? config.maxTotalUsd,
    });
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  const requestedBoards = values.board?.length ? values.board : null;
  const resolved = await resolveTargets(config, { onlyBoards: requestedBoards });
  if (resolved.unknown.length) {
    console.error(`Not in the config's boards: ${resolved.unknown.join(", ")}`);
    return 2;
  }
  const useRotation = Boolean(config.rotate && !requestedBoards);
  const savedRotation = useRotation ? readJson(stateReadPath(["review", "rotation.json"]), null) : null;
  const startedFrom = typeof savedRotation?.nextKey === "string" ? savedRotation.nextKey : null;
  const orderedTargets = useRotation ? rotateTargets(resolved.targets, startedFrom) : resolved.targets;

  const budget = createBudget(quota);
  const perBoardLimits = config.perBoard && Object.keys(config.perBoard).length ? normalizeBudgetLimits(config.perBoard) : null;
  const boardBudgets = new Map();
  const getBoardBudget = (slug) => {
    if (!perBoardLimits) return null;
    let b = boardBudgets.get(slug);
    if (!b) {
      b = createBoardBudget(perBoardLimits);
      boardBudgets.set(slug, b);
    }
    return b;
  };
  const startedAt = new Date();
  const result = {
    startedAt: startedAt.toISOString(),
    days: config.days,
    level: config.level,
    model: config.model,
    dryRun: values["dry-run"],
    boards: resolved.boards,
    repos: [],
    costUSD: 0,
  };
  for (const target of orderedTargets) {
    result.repos.push(await reviewRepo(target, config, {
      file: !values["dry-run"],
      now: startedAt.getTime(),
      budget,
      boardBudget: getBoardBudget(target.board),
    }));
  }
  result.costUSD = result.repos.reduce((sum, repo) => sum + repo.reviewCostUSD + repo.verifyCostUSD, 0);
  result.quota = budget.snapshot();
  if (boardBudgets.size) {
    result.boardQuotas = Object.fromEntries([...boardBudgets.entries()].map(([slug, b]) => [slug, b.snapshot()]));
  }
  result.finishedAt = new Date().toISOString();
  if (useRotation) {
    const nextKey = nextRotationKey(result.repos);
    result.rotation = { startedFrom, nextKey };
    if (!values["dry-run"]) {
      writeJsonAtomic(statePath("review", "rotation.json"), { nextKey, updatedAt: result.finishedAt });
    }
  }
  writeJsonAtomic(statePath("review", `main-${result.startedAt.slice(0, 10)}.json`), result);
  console.log(values.json ? JSON.stringify(result, null, 2) : summaryLines(result).join("\n"));
  return result.repos.some((repo) => repo.error) ? 1 : 0;
}
