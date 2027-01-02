// Stage 3 Escalation & Compression Ladder: detects verified or recurring (>= 3x
// post-adoption) rules with deterministic predicates from `lessons/*.md` +
// `scores.jsonl` + `lab evaluate`, and files deduplicated, bounded compilation tasks
// on each rule's owning board requiring `$0` deterministic enforcement + prose
// compression/retirement in the same PR.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { BODY_LIST_LIMIT, BODY_LIST_MAX_PAGES, call, listTasks } from "../board/cli.js";
import { clip } from "../lib/proposal.js";
import { readJsonl } from "../lib/state.js";
import { detectorDimensions } from "../scoring/rubric.js";
import { scoresFile } from "../scoring/score.js";
import { DEFAULT_LESSONS_DIR, latestBySession, summarizeDetectorHits } from "./evaluate.js";

export const AGENT = "script:factory-evolve";
export const DEFAULT_MAX_COMPILE_TASKS = 3;
export const DEFAULT_MAX_REGRESSION_TASKS = 3;
export const DEFAULT_RECURRENCE_THRESHOLD = 3;
export const DEFAULT_BOARD = "dotfiles";

export const UNKNOWN_REGISTER_FLAG = /(?:unexpected|unknown|unrecognized)\s+(?:argument|option|flag)\s+['"`]?--register\b|found argument\s+['"`]?--register\b.*wasn't expected/i;
const UNKNOWN_ICEBOX_FLAG = /(?:unexpected|unknown|unrecognized)\s+(?:argument|option|flag)\s+['"`]?--icebox\b|found argument\s+['"`]?--icebox\b.*wasn't expected/i;

const ACTIVE_STATUSES = new Set(["adopted", "verified"]);
const DETECTOR_IDS = new Set(detectorDimensions().map((dimension) => dimension.id));

const RESEARCH_FACTORY_TOOLS = new Set([
  "lab", "lab-check", "research-factory", "claimcheck", "papers", "prov", "ireval", "agentprof",
]);
const FLEET_HUB_TOOLS = new Set(["fleet-hub", "blood"]);
const LOCAL_CHECKER_TOOLS = new Set(["oxlint", "eslint", "clippy", "ruff", "ast-grep", "hook", "shell", "file", "checker"]);
const CODE_PATTERN_LINTERS = new Set(["clippy", "oxlint", "eslint", "ruff", "ast-grep"]);
const CODE_PATTERN_CHECKERS = new Set([...CODE_PATTERN_LINTERS, "checker"]);
const SESSION_HOOK_CHECKERS = new Set(["detector", "hook", "shell"]);
const CODE_PATTERN_TARGET_RE = /\b(?:clippy(?:\.toml)?|oxlint|eslint|ruff|ast-grep|disallowed-(?:methods|types)|no-restricted-(?:imports|syntax)|count-ratchet|ratchet|linter|lint)\b/i;
const EXPLICIT_SESSION_HOOK_TARGET_RE = /(?:^|[\s/])agents\/hooks\b|\b(?:pre-tool|post-tool|session[- ]hook)\b|\$0\s+hook\b/i;
const GENERIC_HOOK_TARGET_RE = /\bhook\b/i;
const NON_CODE_TOOL_TARGET_RE = /\b(?:lab\s+check\s+rule|fleet-hub\s+blood\s+rule)\b/i;
const SWEEP_DISABLE_VALUES = new Set(["false", "none", "off", "no", "skip"]);
const SWEEP_ENABLE_KEYWORDS = new Set(["true", "yes", "required", "on", "auto"]);
const DETERMINISTIC_TOOLS = new Set([...RESEARCH_FACTORY_TOOLS, ...FLEET_HUB_TOOLS, ...LOCAL_CHECKER_TOOLS]);
export const COMPILE_INTENT = /(?:\b(?:compile|stage\s*3|deterministic\s+(?:hook|check|checker|code|rule)|retire\s+prose)\b|(?:^|[^\w$])\$0\b(?!\.\d))/i;
export const REGRESSION_INTENT = /\b(?:regress(?:ion|ed)|verdict:\s*worse|guard[- ]hardening|investigat(?:e|ion))\b/i;

function unquote(raw) {
  const value = raw.trim();
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    const inner = value.slice(1, -1);
    return value.startsWith('"') ? inner.replace(/\\(["\\])/g, "$1") : inner;
  }
  return value;
}

function parseScalar(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null" || trimmed === "~") return null;
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    return inner ? inner.split(",").map((part) => unquote(part)).filter(Boolean) : [];
  }
  return unquote(trimmed);
}

/**
 * Parses YAML frontmatter from a `lessons/*.md` file (scalars, lists, and one-level
 * nested maps like `metric:` and `compile:`). Returns null if frontmatter is absent.
 */
export function parseLessonFrontmatter(text, { file = null, path = null } = {}) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(String(text ?? ""));
  if (!match) return null;
  const [, block, body] = match;
  const data = {};
  let currentKey = null;

  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine.trim() || /^\s*#/.test(rawLine)) continue;
    const listMatch = /^\s+-\s+(.*)$/.exec(rawLine);
    if (listMatch && currentKey) {
      if (!Array.isArray(data[currentKey])) data[currentKey] = [];
      data[currentKey].push(parseScalar(listMatch[1]));
      continue;
    }
    const nestedMatch = /^(\s+)([A-Za-z0-9_-]+):\s*(.*)$/.exec(rawLine);
    if (nestedMatch && currentKey) {
      if (!data[currentKey] || typeof data[currentKey] !== "object" || Array.isArray(data[currentKey])) {
        data[currentKey] = {};
      }
      data[currentKey][nestedMatch[2]] = parseScalar(nestedMatch[3]);
      continue;
    }
    const topMatch = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(rawLine);
    if (!topMatch) continue;
    const [, key, rest] = topMatch;
    if (rest.trim() === "") {
      currentKey = key;
      data[key] = null;
    } else {
      currentKey = null;
      data[key] = parseScalar(rest);
    }
  }

  const fallbackId = file ? basename(file, ".md") : null;
  return {
    ...data,
    id: typeof data.id === "string" && data.id.trim() ? data.id.trim() : fallbackId,
    file: file ?? (path ? basename(path) : null),
    path,
    body: body.trim(),
  };
}

/**
 * Loads all tracked `*.md` lesson files with valid frontmatter from `lessonsDir`.
 */
export function loadLessons(lessonsDir = DEFAULT_LESSONS_DIR) {
  if (!lessonsDir || !existsSync(lessonsDir)) return [];
  const lessons = [];
  for (const entry of readdirSync(lessonsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const fullPath = join(lessonsDir, entry.name);
    const parsed = parseLessonFrontmatter(readFileSync(fullPath, "utf8"), { file: entry.name, path: fullPath });
    if (parsed?.id) lessons.push(parsed);
  }
  return lessons;
}

/**
 * Counts distinct failing sessions in `scores.jsonl` occurring at or after `lesson.adopted`
 * for `factory:<rule>` metrics.
 */
export function countPostAdoptionFailures(records, lesson) {
  const tool = typeof lesson?.metric?.tool === "string" ? lesson.metric.tool.trim().toLowerCase() : null;
  const rule = typeof lesson?.metric?.rule === "string" ? lesson.metric.rule.trim() : null;
  if (tool !== "factory" || !rule) return 0;
  const cutoff = typeof lesson?.adopted === "string" ? Date.parse(lesson.adopted) : NaN;
  if (Number.isNaN(cutoff)) return 0;

  let count = 0;
  for (const { latest, latestJudged } of latestBySession(records).values()) {
    const stamp = Date.parse(latest.startedAt ?? latest.endedAt ?? latest.scoredAt ?? "");
    if (Number.isNaN(stamp) || stamp < cutoff) continue;
    const detectorFail = latest.detectors?.[rule]?.verdict === "fail";
    const judgeFail = latestJudged?.dimensions?.[rule]?.verdict === "fail";
    if (detectorFail || judgeFail) count += 1;
  }
  return count;
}

/**
 * Checks whether a lesson has a deterministic AST/shell/file/checker predicate
 * eligible for Stage 3 `$0` code compilation.
 */
export function classifyDeterministicPredicate(lesson) {
  if (lesson?.compile === false || lesson?.compile?.enabled === false || lesson?.deterministic === false || lesson?.compilable === false) {
    return { deterministic: false, predicate: null, reason: "compilation disabled in frontmatter" };
  }
  const explicitPredicate = (typeof lesson?.compile?.predicate === "string" && lesson.compile.predicate.trim())
    || (typeof lesson?.predicate === "string" && lesson.predicate.trim())
    || null;
  if (explicitPredicate) {
    return { deterministic: true, predicate: explicitPredicate, reason: null };
  }
  const compileObj = lesson?.compile && typeof lesson.compile === "object" && !Array.isArray(lesson.compile) ? lesson.compile : null;
  if (compileObj && (compileObj.target || compileObj.board || compileObj.repo || compileObj.enabled === true)) {
    return { deterministic: true, predicate: "checker", reason: null };
  }
  if (lesson?.deterministic === true || lesson?.compilable === true) {
    return { deterministic: true, predicate: "checker", reason: null };
  }

  const tool = typeof lesson?.metric?.tool === "string" ? lesson.metric.tool.trim().toLowerCase() : null;
  const rule = typeof lesson?.metric?.rule === "string" ? lesson.metric.rule.trim() : null;
  if (tool === "factory") {
    if (rule && DETECTOR_IDS.has(rule)) {
      return { deterministic: true, predicate: "detector", reason: null };
    }
    return { deterministic: false, predicate: null, reason: `factory:${rule ?? "?"} is not a deterministic detector and declares no compile predicate` };
  }
  if (tool && DETERMINISTIC_TOOLS.has(tool)) {
    return { deterministic: true, predicate: tool, reason: null };
  }
  return { deterministic: false, predicate: null, reason: "no deterministic predicate" };
}

function explicitBoard(lesson) {
  for (const value of [lesson?.compile?.board, lesson?.owning_board, lesson?.target_board, lesson?.board]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function explicitRepo(lesson) {
  for (const value of [lesson?.compile?.repo, lesson?.repo]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function boardFromRepo(repo, boards) {
  const normalized = repo.replace(/^https?:\/\//, "").replace(/\.git$/, "").trim();
  if (Array.isArray(boards)) {
    for (const entry of boards) {
      if (!entry?.slug || !Array.isArray(entry.repos)) continue;
      if (entry.repos.some((r) => r === normalized || r.endsWith(`/${normalized}`))) return entry.slug;
    }
  }
  const tail = normalized.split("/").filter(Boolean).at(-1);
  return tail || null;
}

/**
 * Resolves the owning board slug and target checker hint for a Stage 3 compilation candidate.
 */
export function resolveOwningBoard(lesson, { defaultBoard = DEFAULT_BOARD, boards = null } = {}) {
  const tool = typeof lesson?.metric?.tool === "string" ? lesson.metric.tool.trim().toLowerCase() : "";
  const predicate = (typeof lesson?.compile?.predicate === "string" ? lesson.compile.predicate : typeof lesson?.predicate === "string" ? lesson.predicate : "").trim().toLowerCase();
  const explicitTarget = (typeof lesson?.compile?.target === "string" && lesson.compile.target.trim())
    || (typeof lesson?.target === "string" && lesson.target.trim())
    || null;

  let board = explicitBoard(lesson);
  if (!board) {
    const repo = explicitRepo(lesson);
    if (repo) board = boardFromRepo(repo, boards);
  }
  if (!board) {
    if (RESEARCH_FACTORY_TOOLS.has(tool) || predicate === "lab-check" || /\b(?:lab check|research-factory)\b/i.test(explicitTarget ?? "")) {
      board = "research-factory";
    } else if (FLEET_HUB_TOOLS.has(tool) || predicate === "blood" || /\b(?:fleet-hub|\.blood|blood)\b/i.test(explicitTarget ?? "")) {
      board = "fleet-hub";
    } else if (tool === "factory" || /\bagents\/hooks\b/i.test(explicitTarget ?? "")) {
      board = "dotfiles";
    } else {
      board = defaultBoard;
    }
  }

  let targetHint = explicitTarget;
  if (!targetHint) {
    const linter = CODE_PATTERN_LINTERS.has(tool) ? tool : (CODE_PATTERN_LINTERS.has(predicate) ? predicate : null);
    if (linter) targetHint = `${linter} / local checker`;
    else if (board === "research-factory" || RESEARCH_FACTORY_TOOLS.has(tool)) targetHint = "lab check rule";
    else if (board === "fleet-hub" || FLEET_HUB_TOOLS.has(tool) || predicate === "blood") targetHint = "fleet-hub Blood rule";
    else if (tool === "checker" || predicate === "checker") targetHint = "$0 deterministic checker";
    else if (board === "dotfiles" || tool === "factory" || predicate === "hook" || predicate === "shell") targetHint = "agents/hooks/ $0 hook";
    else targetHint = "$0 deterministic checker";
  }

  return { board, targetHint };
}

/**
 * Selects Stage 3 compilation candidates from parsed lessons, `lab evaluate` verdicts,
 * and `scores.jsonl` records.
 */
export function selectCompilationCandidates({
  lessons = [],
  evaluations = [],
  records = [],
  recurrenceThreshold = DEFAULT_RECURRENCE_THRESHOLD,
  defaultBoard = DEFAULT_BOARD,
  boards = null,
} = {}) {
  const evalByLesson = new Map();
  for (const row of evaluations ?? []) {
    if (typeof row?.lesson === "string" && row.lesson) evalByLesson.set(row.lesson, row);
  }

  const candidates = [];
  const skipped = [];

  for (const lesson of lessons) {
    const status = typeof lesson.status === "string" ? lesson.status.trim().toLowerCase() : "";
    if (!ACTIVE_STATUSES.has(status)) {
      skipped.push({ lesson: lesson.id, reason: `status is ${status || "missing"}` });
      continue;
    }

    const evalRow = evalByLesson.get(lesson.id) ?? null;
    if (evalRow?.verdict === "worse") {
      skipped.push({ lesson: lesson.id, reason: "regression (verdict: worse)" });
      continue;
    }

    const evalAfterPositives = typeof evalRow?.after?.positives === "number" ? evalRow.after.positives : 0;
    const scoresAfterPositives = countPostAdoptionFailures(records, lesson);
    const postAdoptionFailures = Math.max(evalAfterPositives, scoresAfterPositives);

    const isVerified = status === "verified" || evalRow?.verdict === "improved";
    const isRecurring = postAdoptionFailures >= recurrenceThreshold;
    if (!isVerified && !isRecurring) {
      skipped.push({
        lesson: lesson.id,
        reason: `not verified (${evalRow?.verdict ?? status}) and post-adoption failures ${postAdoptionFailures} < ${recurrenceThreshold}`,
      });
      continue;
    }

    const det = classifyDeterministicPredicate(lesson);
    if (!det.deterministic) {
      skipped.push({ lesson: lesson.id, reason: det.reason });
      continue;
    }

    const { board, targetHint } = resolveOwningBoard(lesson, { defaultBoard, boards });
    const metric = lesson.metric?.tool && lesson.metric?.rule
      ? `${lesson.metric.tool}:${lesson.metric.rule}`
      : (typeof evalRow?.metric === "string" ? evalRow.metric : null);
    const triggers = [
      ...(isVerified ? ["verified"] : []),
      ...(isRecurring ? ["recurring"] : []),
    ];

    candidates.push({
      lesson,
      lessonId: lesson.id,
      metric,
      predicate: det.predicate,
      board,
      targetHint,
      triggers,
      postAdoptionFailures,
      evaluation: evalRow,
      priority: isRecurring ? "p2" : "p3",
    });
  }

  // Recurring rules (>= 3x post-adoption) first (most failures first), then verified
  // rules (strongest p_lower first), then lexicographical lesson ID for determinism.
  candidates.sort((a, b) => {
    const aRec = a.triggers.includes("recurring") ? 1 : 0;
    const bRec = b.triggers.includes("recurring") ? 1 : 0;
    if (aRec !== bRec) return bRec - aRec;
    if (a.postAdoptionFailures !== b.postAdoptionFailures) return b.postAdoptionFailures - a.postAdoptionFailures;
    const aP = typeof a.evaluation?.p_lower === "number" ? a.evaluation.p_lower : 1;
    const bP = typeof b.evaluation?.p_lower === "number" ? b.evaluation.p_lower : 1;
    if (aP !== bP) return aP - bP;
    return a.lessonId.localeCompare(b.lessonId);
  });

  return { candidates, skipped };
}

export const compileKey = (lessonId) => `stage3-compile:${lessonId}`;
export const regressionKey = (lessonId) => `regression-investigate:${lessonId}`;

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsToken(text, token) {
  if (!text || !token) return false;
  const re = new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegex(token)}(?:$|[^A-Za-z0-9_-])`, "i");
  return re.test(text);
}

/**
 * Finds an existing open, closed, or icebox compilation task for the same rule/lesson ID.
 */
export function findExistingCompilationTask(tasks, candidate) {
  const key = compileKey(candidate.lessonId);
  const keyPattern = new RegExp(`Compile-Key:\\s*\`?${escapeRegex(key)}\`?(?=$|[^A-Za-z0-9_-])`, "i");
  const regressionKeyPattern = /Regression-Key:\s*`?regression-investigate:/i;
  const lessonIdPattern = new RegExp(`Lesson-ID:\\s*\`?${escapeRegex(candidate.lessonId)}\`?(?=$|[^A-Za-z0-9_-])`, "i");
  const metricPattern = candidate.metric
    ? new RegExp(`Metric:\\s*\`?${escapeRegex(candidate.metric)}\`?(?=$|[^A-Za-z0-9_:-])`, "i")
    : null;

  for (const task of tasks ?? []) {
    const title = typeof task?.title === "string" ? task.title : "";
    const body = typeof task?.body === "string" ? task.body : "";
    if (keyPattern.test(body)) return task;
    if (regressionKeyPattern.test(body)) continue;
    if (lessonIdPattern.test(body)) return task;

    const combined = `${title}\n${body}`;
    if (!COMPILE_INTENT.test(combined)) continue;
    if (containsToken(combined, candidate.lessonId)) return task;
    if (metricPattern && metricPattern.test(body)) return task;
    if (candidate.metric && combined.includes(`\`${candidate.metric}\``)) return task;
  }
  return null;
}

/**
 * Selects `kind: bad` lessons that regressed statistically (`verdict: worse`) with
 * `>= recurrenceThreshold` post-adoption failures for bounded regression-investigation
 * proposals (kept strictly separate from Stage 3 `$0` compilation).
 */
export function selectRegressionCandidates({
  lessons = [],
  evaluations = [],
  records = [],
  recurrenceThreshold = DEFAULT_RECURRENCE_THRESHOLD,
  defaultBoard = DEFAULT_BOARD,
  boards = null,
} = {}) {
  const evalByLesson = new Map();
  for (const row of evaluations ?? []) {
    if (typeof row?.lesson === "string" && row.lesson) evalByLesson.set(row.lesson, row);
  }

  const candidates = [];
  const skipped = [];

  for (const lesson of lessons) {
    const evalRow = evalByLesson.get(lesson.id) ?? null;
    if (evalRow?.verdict !== "worse") continue;

    const status = typeof lesson.status === "string" ? lesson.status.trim().toLowerCase() : "";
    if (!ACTIVE_STATUSES.has(status)) {
      skipped.push({ lesson: lesson.id, reason: `status is ${status || "missing"}` });
      continue;
    }

    const kind = typeof lesson.kind === "string" ? lesson.kind.trim().toLowerCase() : "";
    if (kind !== "bad") {
      skipped.push({ lesson: lesson.id, reason: `kind is ${kind || "missing"} (not bad)` });
      continue;
    }

    const evalAfterPositives = typeof evalRow?.after?.positives === "number" ? evalRow.after.positives : 0;
    const scoresAfterPositives = countPostAdoptionFailures(records, lesson);
    const postAdoptionFailures = Math.max(evalAfterPositives, scoresAfterPositives);
    if (postAdoptionFailures < recurrenceThreshold) {
      skipped.push({
        lesson: lesson.id,
        reason: `post-adoption failures ${postAdoptionFailures} < ${recurrenceThreshold}`,
      });
      continue;
    }

    const { board, targetHint } = resolveOwningBoard(lesson, { defaultBoard, boards });
    const tool = typeof lesson.metric?.tool === "string" ? lesson.metric.tool.trim().toLowerCase() : null;
    const rule = typeof lesson.metric?.rule === "string" ? lesson.metric.rule.trim() : null;
    const metric = tool && rule
      ? `${tool}:${rule}`
      : (typeof evalRow?.metric === "string" ? evalRow.metric : null);
    const hitBreakdown = tool === "factory" && rule
      ? summarizeDetectorHits(records, rule, { since: lesson.adopted ?? null, maxSamples: 5 })
      : null;

    candidates.push({
      lesson,
      lessonId: lesson.id,
      metric,
      board,
      targetHint,
      postAdoptionFailures,
      evaluation: evalRow,
      hitBreakdown,
      priority: "p2",
    });
  }

  candidates.sort((a, b) => {
    const aUnblocked = a.hitBreakdown?.unblockedHits ?? 0;
    const bUnblocked = b.hitBreakdown?.unblockedHits ?? 0;
    if (aUnblocked !== bUnblocked) return bUnblocked - aUnblocked;
    if (a.postAdoptionFailures !== b.postAdoptionFailures) return b.postAdoptionFailures - a.postAdoptionFailures;
    const aDelta = (a.evaluation?.after?.rate ?? 0) - (a.evaluation?.before?.rate ?? 0);
    const bDelta = (b.evaluation?.after?.rate ?? 0) - (b.evaluation?.before?.rate ?? 0);
    if (aDelta !== bDelta) return bDelta - aDelta;
    return a.lessonId.localeCompare(b.lessonId);
  });

  return { candidates, skipped };
}

/**
 * Finds an existing open, closed, or icebox regression-investigation proposal for the
 * same rule/lesson ID without colliding with Stage 3 compilation tasks.
 */
export function findExistingRegressionTask(tasks, candidate) {
  const key = regressionKey(candidate.lessonId);
  const keyPattern = new RegExp(`Regression-Key:\\s*\`?${escapeRegex(key)}\`?(?=$|[^A-Za-z0-9_-])`, "i");
  const compileKeyPattern = /Compile-Key:\s*`?stage3-compile:/i;
  const lessonIdPattern = new RegExp(`Lesson-ID:\\s*\`?${escapeRegex(candidate.lessonId)}\`?(?=$|[^A-Za-z0-9_-])`, "i");
  const metricPattern = candidate.metric
    ? new RegExp(`Metric:\\s*\`?${escapeRegex(candidate.metric)}\`?(?=$|[^A-Za-z0-9_:-])`, "i")
    : null;

  for (const task of tasks ?? []) {
    const title = typeof task?.title === "string" ? task.title : "";
    const body = typeof task?.body === "string" ? task.body : "";
    if (keyPattern.test(body)) return task;
    if (compileKeyPattern.test(body)) continue;

    const combined = `${title}\n${body}`;
    if (!REGRESSION_INTENT.test(combined)) continue;
    if (lessonIdPattern.test(body)) return task;
    if (metricPattern && metricPattern.test(body)) return task;
    if (REGRESSION_INTENT.test(title)) {
      if (containsToken(title, candidate.lessonId)) return task;
      if (candidate.metric && (title.includes(candidate.metric) || combined.includes(`\`${candidate.metric}\``))) return task;
    }
  }
  return null;
}

/**
 * Builds the title, body, acceptance checks, priority, and size for a `Proposal:`
 * regression-investigation / guard-hardening task.
 */
export function buildRegressionTask(candidate) {
  const { lesson, lessonId, metric, board, targetHint, postAdoptionFailures, evaluation, hitBreakdown, priority } = candidate;
  const label = lesson.title || lesson.metric?.rule || lessonId;
  const title = clip(`Proposal: investigate ${label} regression`, 72);

  const before = evaluation?.before ? `${evaluation.before.positives ?? "?"}/${evaluation.before.n} (${pct(evaluation.before.rate)})` : "n/a";
  const after = evaluation?.after ? `${evaluation.after.positives ?? "?"}/${evaluation.after.n} (${pct(evaluation.after.rate)})` : "n/a";
  const pParts = [];
  if (typeof evaluation?.p_lower === "number") pParts.push(`p_lower=${evaluation.p_lower.toFixed(4)}`);
  if (typeof evaluation?.p_upper === "number") pParts.push(`p_upper=${evaluation.p_upper.toFixed(4)}`);
  const pStr = pParts.length ? `, ${pParts.join(", ")}` : "";

  const evidenceLines = [
    `- \`lab evaluate\` verdict: \`worse\` (before ${before} -> after ${after}${pStr})`,
    `- Post-adoption failing sessions: ${postAdoptionFailures} (adopted ${lesson.adopted ?? "unknown date"})`,
  ];

  if (hitBreakdown && hitBreakdown.totalHits > 0) {
    const { totalHits, blockedHits, unblockedHits, unknownHits, byTool } = hitBreakdown;
    if (blockedHits > 0 || unblockedHits > 0) {
      const legacyPart = unknownHits > 0 ? `, ${unknownHits} legacyHits` : "";
      evidenceLines.push(`- Post-adoption detector hits: ${totalHits} total (${blockedHits} blockedHits at \`$0\`, ${unblockedHits} unblockedHits${legacyPart})`);
      if (unblockedHits > 0) {
        evidenceLines.push(`- Triage signal: ${unblockedHits} unblocked hit(s) executed without hook denial — investigate guard bypass or detector/hook gap.`);
      } else {
        evidenceLines.push(`- Triage signal: all ${blockedHits} recorded hit(s) were blocked by the hook at \`$0\` — indicates prompt/muscle-memory friction rather than an unblocked bypass.`);
      }
    } else {
      evidenceLines.push(`- Post-adoption detector hits: ${totalHits} total (${unknownHits} legacy hits without blocked/unblocked split)`);
    }
    const toolSummary = Object.entries(byTool ?? {})
      .sort(([, a], [, b]) => b.total - a.total)
      .slice(0, 5)
      .map(([tool, counts]) => {
        const split = counts.blocked > 0 || counts.unblocked > 0 ? ` (${counts.blocked} blocked, ${counts.unblocked} unblocked)` : "";
        return `\`${tool}\`: ${counts.total}${split}`;
      });
    if (toolSummary.length) evidenceLines.push(`- Top tools: ${toolSummary.join(", ")}`);
  }

  const sampleLines = (hitBreakdown?.samples ?? []).map((sample) => {
    const tagParts = [sample.sessionId, sample.harness];
    if (sample.tool) tagParts.push(sample.tool);
    if (sample.blocked === true) tagParts.push("blocked");
    else if (sample.blocked === false) tagParts.push("unblocked");
    return `- [${tagParts.join(" | ")}] ${sample.evidence}`;
  });

  const bodyLines = [
    `Proposal to investigate a statistically significant post-adoption regression (\`verdict: worse\`) for \`kind: bad\` lesson \`${lessonId}\` instead of auto-compiling it in Stage 3.`,
    "",
    "## Rule & Lesson",
    `- Lesson: \`${lessonId}\`${lesson.file ? ` (\`lessons/${lesson.file}\`)` : ""}`,
    ...(lesson.rule ? [`- Prose rule: ${lesson.rule}`] : []),
    ...(metric ? [`- Metric: \`${metric}\``] : []),
    `- Owning board / target: \`${board}\` (\`${targetHint}\`)`,
    "",
    "## Regression Evidence (`lab evaluate` + `scores.jsonl`)",
    ...evidenceLines,
    ...(sampleLines.length ? ["", "## Sample Post-Adoption Hits", ...sampleLines] : []),
    "",
    "## Proposed Investigation & Hardening",
    `1. Root-cause why \`${metric ?? lessonId}\` regressed after adoption (separate \`$0\` hook-blocked attempts from genuine unblocked bypasses or detector/rule drift).`,
    `2. Harden \`${targetHint}\`, tighten the detector, or refine the instruction rule with regression tests, and update \`lessons/${lesson.file ?? `${lessonId}.md`}\`.`,
    "",
    "## Metadata",
    `Regression-Key: ${regressionKey(lessonId)}`,
    `Lesson-ID: ${lessonId}`,
    ...(metric ? [`Metric: ${metric}`] : []),
    "Filed-By: factory evolve --evaluate",
  ];
  const rawBody = bodyLines.join("\n");
  const body = rawBody.length > 4000 ? `${rawBody.slice(0, 3999)}…` : rawBody;

  const accept = [
    `Root-caused verdict:worse post-adoption regression for ${lessonId}${metric ? ` (${metric})` : ""} (separating hook-blocked attempts from unblocked bypasses)`,
    `Hardened guard/detector (${targetHint}) or updated rule and lesson ${lessonId} with unit tests`,
    "Owning repo verification suite exits 0",
  ].join("\n");

  return { title, body, accept, priority, size: "s" };
}

const pct = (value) => (typeof value === "number" ? `${(value * 100).toFixed(1)}%` : "n/a");

/**
 * Determines whether a Stage 3 compilation candidate targets a code-pattern checker
 * that requires a legacy-exemplar sweep or monotonic count-ratchet step, honoring
 * optional `compile.sweep` frontmatter overrides.
 */
export function resolveLegacySweep(candidate) {
  const lesson = candidate?.lesson ?? {};
  const compileObj = lesson?.compile && typeof lesson.compile === "object" && !Array.isArray(lesson.compile)
    ? lesson.compile
    : null;
  const explicit = compileObj?.sweep;

  if (explicit === false) {
    return { required: false, mode: "none", hint: null, reason: "disabled in compile.sweep" };
  }
  if (explicit === true) {
    return { required: true, mode: "migrate-or-ratchet", hint: null, reason: "enabled in compile.sweep" };
  }
  if (typeof explicit === "string") {
    const trimmed = explicit.trim();
    if (trimmed) {
      const lower = trimmed.toLowerCase();
      if (SWEEP_DISABLE_VALUES.has(lower)) {
        return { required: false, mode: "none", hint: null, reason: "disabled in compile.sweep" };
      }
      if (SWEEP_ENABLE_KEYWORDS.has(lower)) {
        return { required: true, mode: "migrate-or-ratchet", hint: null, reason: "enabled in compile.sweep" };
      }
      if (lower === "migrate") {
        return { required: true, mode: "migrate", hint: null, reason: "configured in compile.sweep" };
      }
      if (lower === "ratchet" || lower === "count-ratchet") {
        return { required: true, mode: "ratchet", hint: null, reason: "configured in compile.sweep" };
      }
      return { required: true, mode: "custom", hint: trimmed, reason: "configured in compile.sweep" };
    }
  }

  const tool = typeof lesson?.metric?.tool === "string" ? lesson.metric.tool.trim().toLowerCase() : "";
  const explicitPredicate = (typeof compileObj?.predicate === "string" ? compileObj.predicate : typeof lesson?.predicate === "string" ? lesson.predicate : "").trim().toLowerCase();
  const predicate = typeof candidate?.predicate === "string" ? candidate.predicate.trim().toLowerCase() : explicitPredicate;
  const targetHint = typeof candidate?.targetHint === "string" ? candidate.targetHint.trim() : "";

  if (EXPLICIT_SESSION_HOOK_TARGET_RE.test(targetHint)) {
    return { required: false, mode: "none", hint: null, reason: `session/hook target (${targetHint})` };
  }
  if (CODE_PATTERN_TARGET_RE.test(targetHint)) {
    return { required: true, mode: "migrate-or-ratchet", hint: null, reason: `target matches code-pattern checker (${targetHint})` };
  }
  if (GENERIC_HOOK_TARGET_RE.test(targetHint)) {
    return { required: false, mode: "none", hint: null, reason: `session/hook target (${targetHint})` };
  }
  if (CODE_PATTERN_CHECKERS.has(tool) || CODE_PATTERN_CHECKERS.has(explicitPredicate)) {
    return { required: true, mode: "migrate-or-ratchet", hint: null, reason: `code-pattern checker (${CODE_PATTERN_CHECKERS.has(tool) ? tool : explicitPredicate})` };
  }
  if (NON_CODE_TOOL_TARGET_RE.test(targetHint) || RESEARCH_FACTORY_TOOLS.has(tool) || FLEET_HUB_TOOLS.has(tool) || explicitPredicate === "blood") {
    return { required: false, mode: "none", hint: null, reason: `non-code-pattern target (${tool || explicitPredicate || targetHint})` };
  }
  if (SESSION_HOOK_CHECKERS.has(tool) || SESSION_HOOK_CHECKERS.has(explicitPredicate) || SESSION_HOOK_CHECKERS.has(predicate)) {
    return { required: false, mode: "none", hint: null, reason: `session/hook predicate (${explicitPredicate || predicate || tool})` };
  }
  if (CODE_PATTERN_CHECKERS.has(predicate)) {
    return { required: true, mode: "migrate-or-ratchet", hint: null, reason: `code-pattern predicate (${predicate})` };
  }
  return { required: false, mode: "none", hint: null, reason: `non-code-pattern target (${predicate || tool || "unknown"})` };
}

/**
 * Builds the title, body, acceptance checks, priority, and size for a Stage 3
 * compilation board task. Never includes raw private transcript quotes.
 */
export function buildCompilationTask(candidate) {
  const { lesson, lessonId, metric, predicate, board, targetHint, triggers, postAdoptionFailures, evaluation, priority } = candidate;
  const label = lesson.title || lesson.metric?.rule || lessonId;
  const title = clip(`Compile ${label} into $0 deterministic check`, 72);
  const sweep = resolveLegacySweep(candidate);

  const evidenceLines = [];
  if (evaluation) {
    const before = evaluation.before ? `${evaluation.before.positives ?? "?"}/${evaluation.before.n} (${pct(evaluation.before.rate)})` : "n/a";
    const after = evaluation.after ? `${evaluation.after.positives ?? "?"}/${evaluation.after.n} (${pct(evaluation.after.rate)})` : "n/a";
    const pStr = typeof evaluation.p_lower === "number" ? `, p_lower=${evaluation.p_lower.toFixed(4)}` : "";
    evidenceLines.push(`- \`lab evaluate\` verdict: \`${evaluation.verdict}\` (before ${before} -> after ${after}${pStr})`);
  }
  if (triggers.includes("recurring")) {
    evidenceLines.push(`- Post-adoption recurrences: ${postAdoptionFailures} failing sessions after adoption (${lesson.adopted ?? "unknown date"})`);
  }
  if (lesson.status === "verified") {
    evidenceLines.push(`- Lesson status: \`verified\``);
  }

  const sweepDetail = sweep.hint
    ? ` Scope: ${clip(sweep.hint, 240).replace(/\.+$/, "")}.`
    : (sweep.mode === "migrate"
      ? " Preferred mode: migrate existing legacy occurrences directly."
      : (sweep.mode === "ratchet" ? " Preferred mode: monotonic count-ratchet." : ""));

  const requiredSteps = sweep.required
    ? [
      `1. Implement and unit-test a \`$0\` deterministic check (\`${targetHint}\`) enforcing this rule (prefer native deny rules where available, e.g. \`clippy.toml\` \`disallowed-methods\`/\`disallowed-types\` or \`oxlint\` \`no-restricted-imports\`/\`no-restricted-syntax\`).`,
      `2. Sweep legacy exemplars in \`${board}\` so future agents do not imitate old patterns: migrate existing occurrences to the canonical pattern, or pin a monotonic count-ratchet (\`legacy_count <= baseline\`, ratcheted to \`0\` and deleted once gone) alongside the native \`$0\` deny rule.${sweepDetail}`,
      `3. Compress or retire the superseded prose rule (and update \`lessons/${lesson.file ?? `${lessonId}.md`}\` status) in the **same PR**, ensuring \`globalContextBudget.json\` stays within cap.`,
    ]
    : [
      `1. Implement and unit-test a \`$0\` deterministic check (\`${targetHint}\`) enforcing this rule.`,
      `2. Compress or retire the superseded prose rule (and update \`lessons/${lesson.file ?? `${lessonId}.md`}\` status) in the **same PR**, ensuring \`globalContextBudget.json\` stays within cap.`,
    ];

  const renderMain = (ruleText) => [
    `Stage 3 Escalation & Compression Ladder compilation task for rule/lesson \`${lessonId}\`.`,
    "",
    "## Rule & Lesson",
    `- Lesson: \`${lessonId}\`${lesson.file ? ` (\`lessons/${lesson.file}\`)` : ""}`,
    ...(ruleText ? [`- Prose rule: ${ruleText}`] : []),
    ...(metric ? [`- Metric: \`${metric}\` (predicate: \`${predicate}\`)`] : [`- Predicate: \`${predicate}\``]),
    `- Owning board / target: \`${board}\` (\`${targetHint}\`)`,
    `- Trigger: ${triggers.join(" + ")}`,
    "",
    "## Evidence (aggregate)",
    ...(evidenceLines.length ? evidenceLines : ["- Qualified via Stage 2 verification"]),
    "",
    "## Required Changes (same PR)",
    ...requiredSteps,
  ].join("\n");

  const metadataBlock = [
    "## Metadata",
    `Compile-Key: ${compileKey(lessonId)}`,
    `Lesson-ID: ${lessonId}`,
    ...(metric ? [`Metric: ${metric}`] : []),
    "Filed-By: factory evolve --evaluate",
  ].join("\n");

  let mainBody = renderMain(lesson.rule);
  let fullBody = `${mainBody}\n\n${metadataBlock}`;
  if (fullBody.length > 4000 && typeof lesson.rule === "string" && lesson.rule.length > 200) {
    const excess = fullBody.length - 4000;
    const targetRuleLen = Math.max(200, lesson.rule.length - excess);
    mainBody = renderMain(clip(lesson.rule, targetRuleLen));
    fullBody = `${mainBody}\n\n${metadataBlock}`;
  }
  let body = fullBody;
  if (fullBody.length > 4000) {
    const suffix = `\n\n${metadataBlock}`;
    const maxMain = Math.max(0, 4000 - suffix.length - 1);
    body = maxMain > 0 ? `${mainBody.slice(0, maxMain)}…${suffix}` : `${fullBody.slice(0, 3999)}…`;
  }

  const accept = [
    `Implemented and unit-tested $0 deterministic check (${targetHint}) for ${lessonId}${metric ? ` (${metric})` : ""}`,
    ...(sweep.required
      ? [`Migrated legacy exemplars in ${board} to the canonical pattern or pinned a monotonic count-ratchet (legacy_count <= baseline, ratcheted to 0 and removed once clean)`]
      : []),
    `Superseded prose rule compressed or retired in the same PR with lesson ${lessonId} updated`,
    "globalContextBudget.json check passes (for dotfiles context changes) and owning repo test suite exits 0",
  ].join("\n");

  return { title, body, accept, priority, size: "s" };
}

export async function listBoardTasksAllStatuses(board) {
  const pageOptions = { limit: BODY_LIST_LIMIT, maxPages: BODY_LIST_MAX_PAGES };
  const activeAndClosed = await listTasks(["--board", board, "--detailed", "--fields", "id,title,status,body,created_at,updated_at"], pageOptions);
  let icebox = [];
  try {
    icebox = await listTasks(["--board", board, "--icebox", "--detailed", "--fields", "id,title,status,body,created_at,updated_at"], pageOptions);
  } catch (error) {
    if (!UNKNOWN_ICEBOX_FLAG.test(String(error?.message ?? ""))) throw error;
  }
  const seen = new Set();
  const combined = [];
  for (const task of [...activeAndClosed, ...icebox]) {
    if (typeof task?.id === "string") {
      if (seen.has(task.id)) continue;
      seen.add(task.id);
    }
    combined.push(task);
  }
  return combined;
}

/**
 * Evaluates Stage 3 compilation candidates and files deduplicated, bounded tasks on
 * each candidate's owning board (or reports them without mutating in `dryRun` mode).
 */
export async function fileCompilationTasks({
  evaluation = null,
  scoresPath = scoresFile(),
  lessonsDir = DEFAULT_LESSONS_DIR,
  maxTasks = DEFAULT_MAX_COMPILE_TASKS,
  recurrenceThreshold = DEFAULT_RECURRENCE_THRESHOLD,
  dryRun = false,
  defaultBoard = DEFAULT_BOARD,
} = {}) {
  const lessons = loadLessons(lessonsDir);
  const records = scoresPath && existsSync(scoresPath) ? readJsonl(scoresPath) : [];
  const needsBoardLookup = lessons.some((lesson) => !explicitBoard(lesson) && explicitRepo(lesson));
  const errors = [];
  let boards = null;
  if (needsBoardLookup) {
    try {
      boards = await call(["boards", "--json"], { retry: "read" });
    } catch (error) {
      errors.push(`board boards: ${error.message}`);
    }
  }

  const { candidates, skipped } = selectCompilationCandidates({
    lessons,
    evaluations: evaluation?.evaluations ?? [],
    records,
    recurrenceThreshold,
    defaultBoard,
    boards,
  });

  const result = {
    dryRun,
    maxTasks,
    recurrenceThreshold,
    eligible: candidates.length,
    filed: [],
    duplicates: [],
    capped: [],
    skipped,
    errors,
  };

  if (candidates.length === 0) return result;

  const boardTasks = new Map();
  const boardErrors = new Map();
  for (const board of new Set(candidates.map((candidate) => candidate.board))) {
    try {
      boardTasks.set(board, await listBoardTasksAllStatuses(board));
    } catch (error) {
      const msg = `${board}: ${error.message}`;
      boardErrors.set(board, msg);
      result.errors.push(msg);
    }
  }

  const seenInRun = new Set();
  let passRegister = true;

  for (const candidate of candidates) {
    if (seenInRun.has(candidate.lessonId)) {
      result.duplicates.push({
        lesson: candidate.lessonId,
        board: candidate.board,
        metric: candidate.metric,
        existingTask: null,
        existingStatus: "same-run",
      });
      continue;
    }
    seenInRun.add(candidate.lessonId);

    if (boardErrors.has(candidate.board)) {
      result.skipped.push({
        lesson: candidate.lessonId,
        reason: `dedup check failed for board ${candidate.board}`,
      });
      continue;
    }

    const existing = findExistingCompilationTask(boardTasks.get(candidate.board), candidate);
    if (existing) {
      result.duplicates.push({
        lesson: candidate.lessonId,
        board: candidate.board,
        metric: candidate.metric,
        existingTask: existing.id ?? null,
        existingStatus: existing.status ?? "unknown",
      });
      continue;
    }

    if (result.filed.length >= maxTasks) {
      result.capped.push({
        lesson: candidate.lessonId,
        board: candidate.board,
        metric: candidate.metric,
        triggers: candidate.triggers,
      });
      continue;
    }

    const spec = buildCompilationTask(candidate);
    if (dryRun) {
      result.filed.push({
        lesson: candidate.lessonId,
        board: candidate.board,
        metric: candidate.metric,
        triggers: candidate.triggers,
        priority: spec.priority,
        title: spec.title,
        task: null,
        dryRun: true,
      });
      continue;
    }

    const baseArgs = [
      "add", spec.title,
      "--board", candidate.board,
      "--priority", spec.priority,
      "--size", spec.size,
      "--body", spec.body,
      "--accept", spec.accept,
      "--agent", AGENT,
    ];
    try {
      let added;
      try {
        added = await call([...baseArgs, ...(passRegister ? ["--register"] : []), "--json"], {
          what: `board add on ${candidate.board}`,
          retry: "connect",
        });
      } catch (error) {
        if (!passRegister || !UNKNOWN_REGISTER_FLAG.test(String(error?.message ?? ""))) throw error;
        passRegister = false;
        added = await call([...baseArgs, "--json"], { what: `board add on ${candidate.board}`, retry: "connect" });
      }
      const entry = {
        lesson: candidate.lessonId,
        board: candidate.board,
        metric: candidate.metric,
        triggers: candidate.triggers,
        priority: spec.priority,
        title: spec.title,
        task: added?.id ?? null,
        dryRun: false,
      };
      result.filed.push(entry);
      // Record in local board cache so subsequent candidates in this run see it too.
      boardTasks.get(candidate.board).push({ id: added?.id, title: spec.title, status: "open", body: spec.body });
    } catch (error) {
      result.errors.push(`${candidate.lessonId} (${candidate.board}): ${error.message}`);
    }
  }

  return result;
}

export function compilationSummaryLines(compilation) {
  if (!compilation) return [];
  const verb = compilation.dryRun ? "would file" : "filed";
  const lines = [
    `Stage 3 compilation candidates: ${compilation.eligible} eligible (${compilation.filed.length} ${verb}, ${compilation.duplicates.length} duplicate, ${compilation.capped.length} capped; limit ${compilation.maxTasks})`,
  ];
  for (const item of compilation.filed) {
    const tag = item.dryRun ? "Would file" : `Filed ${item.task ?? "(unknown id)"}`;
    lines.push(`- ${tag} [${item.board}] ${item.lesson} (${item.triggers.join("+")}): ${item.title}`);
  }
  for (const item of compilation.duplicates) {
    lines.push(`- Duplicate [${item.board}] ${item.lesson}: already tracked by ${item.existingTask ?? "earlier candidate"} (${item.existingStatus})`);
  }
  for (const item of compilation.capped) {
    lines.push(`- Capped [${item.board}] ${item.lesson} (${item.triggers.join("+")}): deferred by per-run limit (${compilation.maxTasks})`);
  }
  return lines;
}

/**
 * Evaluates `kind: bad` `verdict: worse` regression candidates and files deduplicated,
 * bounded `Proposal:` investigation/guard-hardening tasks (`--auto false`) on each
 * candidate's owning board (or reports them without mutating in `dryRun` mode).
 */
export async function fileRegressionTasks({
  evaluation = null,
  scoresPath = scoresFile(),
  lessonsDir = DEFAULT_LESSONS_DIR,
  maxTasks = DEFAULT_MAX_REGRESSION_TASKS,
  recurrenceThreshold = DEFAULT_RECURRENCE_THRESHOLD,
  dryRun = false,
  defaultBoard = DEFAULT_BOARD,
} = {}) {
  const lessons = loadLessons(lessonsDir);
  const records = scoresPath && existsSync(scoresPath) ? readJsonl(scoresPath) : [];
  const needsBoardLookup = lessons.some((lesson) => !explicitBoard(lesson) && explicitRepo(lesson));
  const errors = [];
  let boards = null;
  if (needsBoardLookup) {
    try {
      boards = await call(["boards", "--json"], { retry: "read" });
    } catch (error) {
      errors.push(`board boards: ${error.message}`);
    }
  }

  const { candidates, skipped } = selectRegressionCandidates({
    lessons,
    evaluations: evaluation?.evaluations ?? [],
    records,
    recurrenceThreshold,
    defaultBoard,
    boards,
  });

  const result = {
    dryRun,
    maxTasks,
    recurrenceThreshold,
    eligible: candidates.length,
    filed: [],
    duplicates: [],
    capped: [],
    skipped,
    errors,
  };

  if (candidates.length === 0) return result;

  const boardTasks = new Map();
  const boardErrors = new Map();
  for (const board of new Set(candidates.map((candidate) => candidate.board))) {
    try {
      boardTasks.set(board, await listBoardTasksAllStatuses(board));
    } catch (error) {
      const msg = `${board}: ${error.message}`;
      boardErrors.set(board, msg);
      result.errors.push(msg);
    }
  }

  const seenInRun = new Set();
  let passRegister = true;

  const hitSummary = (hb) => (hb && hb.totalHits > 0
    ? { totalHits: hb.totalHits, blockedHits: hb.blockedHits, unblockedHits: hb.unblockedHits, unknownHits: hb.unknownHits }
    : null);

  for (const candidate of candidates) {
    if (seenInRun.has(candidate.lessonId)) {
      result.duplicates.push({
        lesson: candidate.lessonId,
        board: candidate.board,
        metric: candidate.metric,
        existingTask: null,
        existingStatus: "same-run",
      });
      continue;
    }
    seenInRun.add(candidate.lessonId);

    if (boardErrors.has(candidate.board)) {
      result.skipped.push({
        lesson: candidate.lessonId,
        reason: `dedup check failed for board ${candidate.board}`,
      });
      continue;
    }

    const existing = findExistingRegressionTask(boardTasks.get(candidate.board), candidate);
    if (existing) {
      result.duplicates.push({
        lesson: candidate.lessonId,
        board: candidate.board,
        metric: candidate.metric,
        existingTask: existing.id ?? null,
        existingStatus: existing.status ?? "unknown",
      });
      continue;
    }

    if (result.filed.length >= maxTasks) {
      result.capped.push({
        lesson: candidate.lessonId,
        board: candidate.board,
        metric: candidate.metric,
        postAdoptionFailures: candidate.postAdoptionFailures,
        hitBreakdown: hitSummary(candidate.hitBreakdown),
      });
      continue;
    }

    const spec = buildRegressionTask(candidate);
    const meta = {
      lesson: candidate.lessonId,
      board: candidate.board,
      metric: candidate.metric,
      priority: spec.priority,
      title: spec.title,
      postAdoptionFailures: candidate.postAdoptionFailures,
      beforeRate: candidate.evaluation?.before?.rate ?? null,
      afterRate: candidate.evaluation?.after?.rate ?? null,
      hitBreakdown: hitSummary(candidate.hitBreakdown),
    };

    if (dryRun) {
      result.filed.push({ ...meta, task: null, dryRun: true });
      continue;
    }

    const baseArgs = [
      "add", spec.title,
      "--board", candidate.board,
      "--priority", spec.priority,
      "--size", spec.size,
      "--auto", "false",
      "--body", spec.body,
      "--accept", spec.accept,
      "--agent", AGENT,
    ];
    try {
      let added;
      try {
        added = await call([...baseArgs, ...(passRegister ? ["--register"] : []), "--json"], {
          what: `board add on ${candidate.board}`,
          retry: "connect",
        });
      } catch (error) {
        if (!passRegister || !UNKNOWN_REGISTER_FLAG.test(String(error?.message ?? ""))) throw error;
        passRegister = false;
        added = await call([...baseArgs, "--json"], { what: `board add on ${candidate.board}`, retry: "connect" });
      }
      result.filed.push({ ...meta, task: added?.id ?? null, dryRun: false });
      boardTasks.get(candidate.board).push({ id: added?.id, title: spec.title, status: "open", body: spec.body });
    } catch (error) {
      result.errors.push(`${candidate.lessonId} (${candidate.board}): ${error.message}`);
    }
  }

  return result;
}

export function regressionSummaryLines(regressions) {
  if (!regressions) return [];
  const verb = regressions.dryRun ? "would file" : "filed";
  const lines = [
    `Regression investigation proposals (verdict: worse): ${regressions.eligible} eligible (${regressions.filed.length} ${verb}, ${regressions.duplicates.length} duplicate, ${regressions.capped.length} capped; limit ${regressions.maxTasks})`,
  ];
  const formatSplit = (hb) => (hb && (hb.blockedHits > 0 || hb.unblockedHits > 0)
    ? `, blockedHits: ${hb.blockedHits}, unblockedHits: ${hb.unblockedHits}`
    : "");
  for (const item of regressions.filed) {
    const tag = item.dryRun ? "Would file" : `Filed ${item.task ?? "(unknown id)"}`;
    const rates = `${pct(item.beforeRate)} -> ${pct(item.afterRate)}`;
    lines.push(`- ${tag} [${item.board}] ${item.lesson} (${rates}, ${item.postAdoptionFailures} fails${formatSplit(item.hitBreakdown)}): ${item.title}`);
  }
  for (const item of regressions.duplicates) {
    lines.push(`- Duplicate [${item.board}] ${item.lesson}: already tracked by ${item.existingTask ?? "earlier proposal"} (${item.existingStatus})`);
  }
  for (const item of regressions.capped) {
    lines.push(`- Capped [${item.board}] ${item.lesson} (${item.postAdoptionFailures} fails${formatSplit(item.hitBreakdown)}): deferred by per-run limit (${regressions.maxTasks})`);
  }
  return lines;
}
