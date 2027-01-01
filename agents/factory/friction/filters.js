// Allowlist classifier for documented working-as-intended refusals that friction capture
// should skip instead of auto-filing onto board-feedback (which otherwise wakes Triage runs
// on already-decided policy behavior).
//
// Only explicitly allowlisted refusals are filtered. Genuine hook crashes/errors, gh/API
// failures, false-positive contexts, and any non-allowlisted refusal return null so capture
// continues to file them.

const CRASH_OR_ERROR = new RegExp([
  "Blocked by the guard-pr-merge hook:\\s*the guard failed\\b",
  "\\bthe guard failed\\s*\\(",
  "\\bThe guard refuses a merge it cannot check\\b",
  "(?:^|\\n)(?:Encountered error in (?:tool|step) execution:\\s*)?(?:error|board):\\s*internal:",
  "\\b(?:ReferenceError|TypeError|SyntaxError|RangeError|URIError|EvalError|AggregateError|UnhandledPromiseRejection|ENOENT|EACCES|EPERM|ETIMEDOUT|ECONNREFUSED|Segmentation fault|stack overflow|panicked at)\\b",
  "\\b(?:hook crashed|hook failed|hook timed out|non-blocking (?:hook )?error|command timed out)\\b",
].join("|"), "i");

const FINDING_CRASH_OR_ERROR = new RegExp([
  CRASH_OR_ERROR.source,
  "\\b(?:crash(?:ed|es|ing)?|exception|stack trace|timed?\\s*out|timeout|panic(?:ked)?|internal error|50[0234]|bad gateway|server unreachable|hook (?:error|crash|failure|failed|bug))\\b",
].join("|"), "i");

// Board parallel_tasks capacity refusals (working as intended per agent-board-512).
const BOARD_PARALLEL_TASKS_ERROR = /(?:^|\n)(?:(?:Encountered error in (?:tool|step) execution|Script failed):\s*)?(?:error|board):\s*claim_refused:[^\n]*\bparallel_tasks\s+limit\b/i;
const BOARD_PARALLEL_TASKS_FRAGMENT = /\bclaim_refused\b[^\n]*\bparallel_tasks\b|\bis at its parallel_tasks limit\b/i;
const BOARD_PARALLEL_TASKS_BUG = /\(\s*0\s*\/\s*[1-9]\d*\s*\)|\b(?:wrong|stale|leaked|phantom|no (?:tasks?|doing)|zero tasks?)\b/i;
const BOARD_CLAIM_WORD = /\b(?:board\s+claim|task_claim|claim(?:ing|s)?)\b/i;
const PARALLEL_TASKS_LIMIT = /\bparallel_tasks\s+limit\b/i;

// Documented working-as-intended guard-runtimes refusals (agents/hooks/guard-runtimes.js).
// Deliberately excludes `node` (node-repos.json false positives) and `vp` (subcommand allowlist).
const GUARD_RUNTIMES_PREFIX = /Blocked by the guard-runtimes hook:/i;
const GUARD_RUNTIMES_PYTHON = /\bruns (?:python|pip|pypy|ipython|pytest|py\.test)(?:\d+(?:\.\d+)*)?(?: directly| through [^\n.]+)\.\s*Run Python through uv instead:/i;
const GUARD_RUNTIMES_REMOTE_PYTHON = /\bruns (?:python|pip|pypy|ipython|pytest|py\.test)(?:\d+(?:\.\d+)*)?(?: through [^\n.]+)? on the remote host over ssh\.\s*Python packaging and test tools run through uv there too:/i;
const GUARD_RUNTIMES_VENV_TRUNCATED = /Blocked by the guard-runtimes hook:\s*`[^`]*\/bin\/python(?:\d+(?:\.\d+)*)?(?:\s|`|$)/i;
const GUARD_RUNTIMES_PYTHON_FIRST_SENTENCE = /Blocked by the guard-runtimes hook:\s*`[^`]+`\s+runs (?:python|pip|pypy|ipython|pytest|py\.test)(?:\d+(?:\.\d+)*)?(?: directly| through [^\n.]+)\.(?:\s|$)/i;
const GUARD_RUNTIMES_CODEX = /The user has no Codex subscription, so never start the Codex CLI or a gpt-\* model\./;
const GUARD_RUNTIMES_MODEL = /which is a disallowed (?:Claude|OpenAI\/Codex) model\. The user has no (?:Claude plan|Codex subscription)\b|The user has no Claude plan, so never start the Claude CLI or call Anthropic models\./;
const GUARD_RUNTIMES_JS_PM = /\bruns (?:npm|npx|pnpm|pnpx|yarn|yarnpkg|corepack)(?: through [^\n.]+)?\.\s*Use `bun` or `bunx` instead/i;
const NON_ALLOWLISTED_RUNTIME_CONTEXT = /\b(?:heredoc|quoted prose|comment|false positive|falsely|node-repos|vp\s+(?:check|test|run))\b|<<|\b(?:rg|grep|echo|printf)\s+[^\n]*\bpython|\b--body\b/i;

// Documented working-as-intended guard-pr-merge refusals (agents/hooks/guard-pr-merge.js).
// Deliberately excludes missingCi, checks failed/pending, behind/dirty, main-merge lease,
// unknown options, unknown cwd, xargs-gh gaps, gh failures, and hook crashes.
const GUARD_PR_MERGE_PREFIX = /Blocked by the guard-pr-merge hook:/i;
const GUARD_PR_MERGE_MULTIPLE = /the same command runs another `gh pr merge`, and the first merge can change what the second one merges/i;
const GUARD_PR_MERGE_MOVER_FULL = /the same command also runs\s+(.+?)(?:\s+in a pipeline or background job|\s+while the merge is inside a loop, function or group whose run order the guard cannot verify)?,?\s*(?:which|so it) may push a new head or change which pull request gh merges/i;
const GUARD_PR_MERGE_MOVER_READY = /the same command also runs\s+(.+?)\.\s*The guard checks PR state before the command runs \(refusing drafts\), and `gh pr ready` can fire `ready_for_review` checks/i;
const GUARD_PR_MERGE_MOVER_TRUNCATED = /Blocked by the guard-pr-merge hook:\s*`[^`]+`:\s*the same command also runs\s+(`[^`]+`|[^\n,]+)(?:\s*$|\s*[,.])/i;
const GUARD_PR_MERGE_SHELL_EXPANSION = new RegExp([
  "the shell fills in the command name `[^`]+`, so the guard cannot see whether it merges a pull request",
  "the shell fills in `[^`]+`, so the guard cannot see which pull request it merges or how",
  "the shell fills in the gh(?: pr)? subcommand `[^`]+`, so the guard cannot see whether it merges",
  "the shell fills in the repository `[^`]+`\\. Write it out literally\\.",
].join("|"), "i");
const GUARD_PR_MERGE_OPAQUE_XARGS = /xargs runs the words it reads as a command or script the guard cannot see, so it may merge a pull request/i;
const GUARD_PR_MERGE_POLICY = new RegExp([
  "--admin bypasses the repository's merge requirements\\. Never use it",
  "it merges a pull request through the API, which skips the guard's checks",
  "stack=true merges multiple pull requests at once, including lower stack layers the guard cannot check",
  "pull request #\\d+ is a draft\\. Mark it ready with `gh pr ready`",
  "Pin the merge to that commit(?: by passing expectedHeadSha \"[^\"]+\")?, so GitHub refuses it if the head moves",
  "(?:--match-head-commit|expectedHeadSha) \\S+ is a short SHA of pull request #\\d+'s head commit; use the full 40-character SHA",
  "(?:--match-head-commit|expectedHeadSha) \\S+ is not pull request #\\d+'s head commit ",
].join("|"), "i");

// Strictly read-only commands that should never be flagged as a pre-merge mover; if
// guard-pr-merge ever refuses one, let capture report the regression.
const READ_ONLY_MOVER = /^(?:git\s+(?:status|diff|log|show|rev-parse)\b|gh\s+(?:pr\s+(?:view|checks|status|diff|list)|run\s+(?:list|view)|repo\s+view)\b)/i;

function isReadOnlyMover(rawMover) {
  const cleaned = String(rawMover ?? "").replace(/^[`'"\s.]+|[`'"\s.]+$/g, "");
  return READ_ONLY_MOVER.test(cleaned);
}

function matchGuardPrMergeBody(text, { requirePrefix = true } = {}) {
  if (requirePrefix && !GUARD_PR_MERGE_PREFIX.test(text)) return null;
  if (GUARD_PR_MERGE_MULTIPLE.test(text)) return "guard-pr-merge-multiple";
  const moverMatch = GUARD_PR_MERGE_MOVER_FULL.exec(text)
    ?? GUARD_PR_MERGE_MOVER_READY.exec(text)
    ?? GUARD_PR_MERGE_MOVER_TRUNCATED.exec(text);
  if (moverMatch) {
    const mover = moverMatch[1];
    if (isReadOnlyMover(mover)) return null;
    // Metadata-only `gh pr edit` (without `--base`/`-B`) is allowed before a pinned
    // `--match-head-commit` merge (dotfiles-756); if it is ever blocked there, capture it.
    if (/--match-head-commit\b/.test(text) && /\bgh\s+pr\s+edit\b/i.test(mover) && !/(?:^|\s)(?:--base\b|-B\b)/.test(mover)) {
      return null;
    }
    return "guard-pr-merge-pre-merge-mover";
  }
  if (GUARD_PR_MERGE_SHELL_EXPANSION.test(text)) return "guard-pr-merge-shell-expansion";
  if (GUARD_PR_MERGE_OPAQUE_XARGS.test(text)) return "guard-pr-merge-opaque-xargs";
  if (GUARD_PR_MERGE_POLICY.test(text)) return "guard-pr-merge-policy";
  return null;
}

function matchGuardRuntimesBody(text, { allowTruncated = false } = {}) {
  if (!GUARD_RUNTIMES_PREFIX.test(text)) return null;
  if (
    GUARD_RUNTIMES_PYTHON.test(text)
    || GUARD_RUNTIMES_REMOTE_PYTHON.test(text)
    || (allowTruncated && (GUARD_RUNTIMES_VENV_TRUNCATED.test(text) || GUARD_RUNTIMES_PYTHON_FIRST_SENTENCE.test(text)))
  ) {
    return "guard-runtimes-python";
  }
  if (GUARD_RUNTIMES_CODEX.test(text)) return "guard-runtimes-codex";
  if (GUARD_RUNTIMES_MODEL.test(text)) return "guard-runtimes-model";
  if (GUARD_RUNTIMES_JS_PM.test(text)) return "guard-runtimes-js-pm";
  return null;
}

/**
 * Classifies a raw tool output or hook message. Returns a short allowlisted filter reason
 * when the text is a documented working-as-intended refusal, or null otherwise.
 */
export function expectedRefusalReason(text, { isBoard = false } = {}) {
  const value = String(text ?? "");
  if (!value || CRASH_OR_ERROR.test(value)) return null;
  if (isBoard && BOARD_PARALLEL_TASKS_ERROR.test(value) && !BOARD_PARALLEL_TASKS_BUG.test(value)) {
    return "board-parallel-tasks-limit";
  }
  const runtimes = matchGuardRuntimesBody(value);
  if (runtimes) return runtimes;
  const prMerge = matchGuardPrMergeBody(value, { requirePrefix: true });
  if (prMerge) return prMerge;
  return null;
}

/**
 * Classifies a judge finding before filing to board-feedback. Returns a short allowlisted
 * filter reason when the finding reports a documented working-as-intended refusal, or null
 * when it should be filed normally.
 */
export function expectedFindingReason(finding) {
  if (!finding || typeof finding !== "object") return null;
  const about = String(finding.about ?? "");
  const title = String(finding.title ?? "");
  const detail = String(finding.detail ?? "");
  const error = String(finding.error ?? "");
  const prose = `${title}\n${detail}`;
  const all = `${prose}\n${error}`;
  if (FINDING_CRASH_OR_ERROR.test(all)) return null;

  // 1. Expected board parallel_tasks capacity refusals.
  if (!BOARD_PARALLEL_TASKS_BUG.test(all)) {
    if (BOARD_PARALLEL_TASKS_ERROR.test(error) || BOARD_PARALLEL_TASKS_FRAGMENT.test(error)) {
      return "board-parallel-tasks-limit";
    }
    if ((about === "board" || /\bboard\b/i.test(prose)) && BOARD_CLAIM_WORD.test(prose) && PARALLEL_TASKS_LIMIT.test(prose)) {
      return "board-parallel-tasks-limit";
    }
  }

  // 2. Documented working-as-intended guard-runtimes refusals.
  if (!NON_ALLOWLISTED_RUNTIME_CONTEXT.test(prose)) {
    const runtimesFromError = matchGuardRuntimesBody(error, { allowTruncated: true });
    if (runtimesFromError) return runtimesFromError;
    if (/\bguard-runtimes\b/i.test(prose) && /\bvenv\b/i.test(prose) && /\b(?:bin\/)?python(?:\d+(?:\.\d+)*)?\b/i.test(prose)) {
      return "guard-runtimes-python";
    }
  }

  // 3. Documented working-as-intended guard-pr-merge refusals.
  const prMergeContext = about === "hooks" || /\bguard-pr-merge\b/i.test(all);
  const prMergeFromError = matchGuardPrMergeBody(error, { requirePrefix: !prMergeContext });
  if (prMergeFromError) return prMergeFromError;
  if (/\bguard-pr-merge\b/i.test(prose)) {
    if (/\|\|[^\n]*\bgh pr merge\b|\bfallback\b[^\n]*\bgh pr merge\b|\bchaining\s+gh pr merge\b/i.test(prose)) {
      return "guard-pr-merge-multiple";
    }
    const pinnedMetadataEdit = /--match-head-commit\b/.test(prose) && /\bgh pr edit\b/i.test(prose) && !/(?:^|\s)(?:--base\b|-B\b)/.test(prose);
    if (!pinnedMetadataEdit && /\b(?:gh pr (?:edit|create|ready)|git worktree|acp-mcp-call)\b[^\n]*\b(?:chained|before|with)\b[^\n]*\b(?:gh pr )?merge\b/i.test(prose)) {
      return "guard-pr-merge-pre-merge-mover";
    }
    if (/\bshell-expanded\b[^\n]*\b(?:command|before|merge)\b/i.test(prose)) {
      return "guard-pr-merge-pre-merge-mover";
    }
  }

  return null;
}
