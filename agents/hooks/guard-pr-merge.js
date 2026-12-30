// PreToolUse hook for shell and PR-merge tools. Enforces the merge rule in ~/.gemini/config/GEMINI.md's
// Autonomy section: agents merge their pull requests only once the checks pass. Before a
// `gh pr merge` runs, it reads the pull request with `gh pr view` and refuses --admin, a draft,
// an active `main-merge` sentinel lease held by another task/owner on the target repo's work board
// (allowing the senior lease holder or same task, and degrading safely when `board` is absent,
// disabled via AGENT_BOARD_HOOKS=off, unreachable, or has no board/lease for the repo),
// a branch that is BEHIND its base or DIRTY with conflicts, and a head commit with a pending or
// failed check, or with no check yet from CI that runs on the pull request: an Actions workflow
// whose pull_request trigger, at the head commit, or pull_request_target trigger, on the base
// branch, has no path filter, has `types` omitted or including both `opened` and `synchronize`,
// and either has no branch filter or has a valid `branches`/`branches-ignore` filter matching the
// PR's base branch, and CircleCI where .circleci/config.yml exists at
// the head commit unless every workflow is statically gated off under its default parameters;
// one GraphQL call reads those files. A workflow with a path filter, non-matching or unparsable
// branch filter, or a `types` filter missing `opened` or `synchronize` is not
// expected, so its check can still arrive after the merge. A workflow that Actions lists as
// disabled is not expected either. --auto
// passes when the base branch requires status checks and gh will enable auto-merge rather than
// merge at once, because GitHub then waits for the required checks; otherwise it is checked like
// a direct merge. It also refuses `gh api` calls to the pulls/<n>/merge endpoint and the
// mergePullRequest and enablePullRequestAutoMerge mutations, which skip these checks. shell.js
// follows the shell syntax around the command, so `cd`, `sh -c`, wrappers, substitutions and
// `ssh` are seen; any merge argument the shell fills in, arguments xargs adds (except read-only
// subcommands and strictly read-only `gh api` GET calls under a single replace-only `xargs` `-I`/
// standalone `-i`/`--replace` whose placeholder is embedded after a non-`-` literal prefix in the
// endpoint argument), options before `merge` other than -R, a command that sets GH_HOST, and one that sets GH_REPO without a literal
// -R are refused, as are GIT_DIR, GIT_WORK_TREE and a glob in the command name, selector or
// subcommand. The hook runs once before the whole command, so it refuses a second merge in the
// same command and piped or backgrounded forms with a non-read-only git or gh command (bare
// `git tag` with no arguments and read-only `git tag` `-l`/`--list`/`-v`/`--verify`/`-h`/`--help`
// without mutating flags count as read-only; `git tag <name>` and mutating flags stay movers). A
// non-read-only git or gh command (including a non-background pipeline) strictly after a single
// top-level non-piped, non-backgrounded merge in a sequential list (`&&`, `;`, `||`, or newline)
// passes, because it cannot run before the merge completes or change what was checked; a
// backgrounded post-merge mover, a piped or backgrounded merge, or a merge inside a loop,
// function body, group, subshell, or nested script still refuses movers. Before a merge
// that names its pull request by number or URL and pins --match-head-commit, only an allowlist of
// commands whose effect the head pin catches passes (`git add`, `git commit`, `git push`,
// `gh pr update-branch`, and `gh pr edit` without `--base`/`-B`); any other non-read-only git or
// gh command (such as `gh pr edit --base`, `gh api` writes, `gh repo edit`, `gh pr create`,
// `gh pr checkout`, `git switch`, `git remote`, `git config`, or `gh repo set-default`), and any
// mover before an unpinned or selector-less merge, stays refused. Within one Actions workflow run only the latest
// attempt of each job counts, so a passing re-run replaces a failed attempt. Across different
// workflow runs on the same head commit, a CANCELLED Actions job counts as passed when a later
// passing Actions job (SUCCESS, NEUTRAL, or SKIPPED) from a different run started by the same
// event (e.g. pull_request or pull_request_target) has the same workflow and job name, and a
// FAILURE pull_request Actions job counts as passed when superseded by a later SUCCESS
// pull_request run of the same workflow and job name; one REST call to the Actions runs API reads
// each run's event and start time when a qualifying twin exists and can decide the merge.
// Cross-event failures/cancellations, earlier-only passes, and non-Actions checks stay refused. A failed Actions job
// that GitHub never started for billing, with no steps, the billing annotation and at most
// GitHub's notices besides, counts as passed when a passing non-Actions check is named
// "<context>: <job name>", such as "ci/circleci: build", or another passing Actions check on the
// same head commit has the same workflow and job name; one GraphQL call reads those jobs'
// steps and annotations along with the head commit's Actions check runs (such as workflow_dispatch
// runs absent from statusCheckRollup), and only when every failed check is a failed Actions job. When a merge
// relies on billing-skipped fallback checks (which test the head commit rather than GitHub's
// synthetic merge commit) and checks otherwise pass, one REST call
// (`repos/<owner>/<name>/compare/<head>...<base>?per_page=1`) verifies that the head commit
// contains the current base branch (`ahead_by === 0`), failing closed on compare errors or
// invalid/non-zero `ahead_by` and refusing behind-base before missing-pin without querying
// branch protection or rulesets (which return HTTP 403 on private GitHub Free repos). A merge it
// checks like a direct merge must pin the head commit it judged with --match-head-commit, so
// GitHub refuses the merge if the head moves after the check; the refusal names the SHA and the
// command to rerun. A pin that is not the head is refused for every merge. It fails closed:
// a gh query that fails or times out, a workflow file that does not parse, an unknown merge
// option and a crash all block the merge (exit 2, with the reason on stderr). It cannot see gh aliases,
// scripts, a merge endpoint held wholly in a variable, a mutation read from a file, or other
// HTTP clients such as curl.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { expands, ghSubcommands, GIT_VALUE_OPTIONS, GLOB, globMatches, visitCommands } from "./shell.js";

const TOO_DEEP = "it nests shell commands too deeply to check.";
// `gh pr merge --help`: options without a value, and options that take one, by long name.
const MERGE_FLAGS = new Set(["--admin", "--auto", "--disable-auto", "--delete-branch", "--merge", "--rebase", "--squash", "--help"]);
const MERGE_VALUE_FLAGS = new Set(["--author-email", "--body", "--body-file", "--match-head-commit", "--subject", "--repo"]);
const SHORT_FLAGS = { A: "--author-email", b: "--body", F: "--body-file", t: "--subject", R: "--repo", d: "--delete-branch",
  m: "--merge", r: "--rebase", s: "--squash", h: "--help" };
// pflag's boolean spellings for an option given as --flag=value.
const TRUE = new Set(["1", "t", "T", "true", "TRUE", "True"]);
const FALSE = new Set(["0", "f", "F", "false", "FALSE", "False"]);
const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
// gh merges at once, without enabling auto-merge, when the pull request is in one of these states.
const MERGEABLE_NOW = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);
const VIEW_FIELDS = "number,url,state,isDraft,mergeStateStatus,baseRefName,headRefOid,statusCheckRollup";
// An Actions job's check run links to its job page; the last number is the check run's id.
const ACTIONS_JOB = /\/actions\/runs\/(\d+)\/job\/(\d+)/;
// GitHub records each Actions job it never started for billing as a failed check run with no
// steps and one failure-level annotation, on path .github, whose message starts with one of these
// prefixes. GitHub may add notice-level annotations on .github, such as a runner label's migration notice.
const BILLING_PREFIXES = [
  "The job was not started because recent account payments have failed or your spending limit",
  "The job was not started because an Actions budget is preventing further use.",
];
// The failed check runs in the head commit's Actions suites (with their steps and annotations),
// along with each suite's workflow name and check runs so head-commit Actions runs absent from
// `gh pr view --json statusCheckRollup` (such as `workflow_dispatch` on Dependabot PRs) can
// satisfy billing-skipped jobs while still failing closed when pending or failed.
// 15368 is the github-actions app on github.com; on another host the call finds no suites, so
// failed jobs stay failed. The page sizes keep the call at about 12 GraphQL rate-limit points.
const FAILED_RUNS_QUERY = `query($owner: String!, $name: String!, $oid: GitObjectID!) {
  repository(owner: $owner, name: $name) { object(oid: $oid) { ... on Commit {
    checkSuites(first: 20, filterBy: {appId: 15368}) { nodes { app { slug }
      workflowRun { workflow { name } }
      checkRuns(first: 30, filterBy: {checkType: ALL, conclusions: [FAILURE]}) { nodes {
        databaseId steps(first: 1) { totalCount } annotations(first: 10) { totalCount nodes { path message annotationLevel } } } }
      headRuns: checkRuns(first: 100, filterBy: {checkType: ALL}) { totalCount nodes {
        databaseId name status conclusion detailsUrl startedAt } } } } } } } }`;
// The CI configuration: each file in .github/workflows, with its text, at the head commit and on
// the base branch, which pull_request_target runs its workflows from, and .circleci/config.yml
// at the head commit with its text. `head` confirms the commit was found.
const WORKFLOW_DIR = ".github/workflows";
const CIRCLECI_CONFIG = ".circleci/config.yml";
const WORKFLOW_FILES = "... on Tree { entries { name type object { ... on Blob { text isTruncated } } } }";
const CI_FILES_QUERY = `query($owner: String!, $name: String!, $oid: GitObjectID!, $workflows: String!, $baseWorkflows: String!, $circleci: String!) {
  repository(owner: $owner, name: $name) { head: object(oid: $oid) { oid }
    workflows: object(expression: $workflows) { ${WORKFLOW_FILES} }
    baseWorkflows: object(expression: $baseWorkflows) { ${WORKFLOW_FILES} }
    circleci: object(expression: $circleci) { ... on Blob { text isTruncated } } } }`;
const PR_EVENTS = ["pull_request", "pull_request_target"];
// CircleCI reports a commit status named ci/circleci: <job>, or, through its GitHub App, check
// runs that link to its site.
const CIRCLECI_RUN = /^https:\/\/(?:[\w-]+\.)*circleci\.com\//;
const CIRCLECI_PARAM = /^<<\s*pipeline\.parameters\.([A-Za-z0-9_-]+)\s*>>$/;
const MAX_CIRCLECI_WHEN_DEPTH = 20;
// Path filters depend on the PR's changed files, which the guard does not evaluate; workflows
// with them stay not expected. Only these keys are recognized under pull_request / pull_request_target.
const PR_PATH_FILTERS = ["paths", "paths-ignore"];
const PR_KNOWN_FILTERS = new Set(["paths", "paths-ignore", "branches", "branches-ignore", "types"]);
const REGEX_META = /[.*+?^${}()|[\]\\]/g;
const MERGE_ENDPOINT = /(?:^|\/)pulls\/[^/\s]+\/merge(?:$|[/?#\s])/;
const MERGE_MUTATIONS = /\b(?:mergePullRequest|enablePullRequestAutoMerge)\b/;
// Each gh call gets at most this long, and the hook stops querying once the budget is spent,
// so it refuses before settings.json's 45-second timeout, which would let the command through.
export const CALL_TIMEOUT_MS = 8000;
export const BOARD_CALL_TIMEOUT_MS = 3000;
export const BUDGET_MS = 35000;
const MAIN_MERGE_LEASE = "main-merge";

class Refusal extends Error {}

/** The options and selector of `gh pr merge args`; `repo` is the -R value given before `merge`, if any. */
export function parseMerge(args, repo) {
  const merge = { admin: false, auto: false, disableAuto: false, help: false, repo, repoEndIndex: repo !== undefined ? -1 : undefined, matchHead: undefined, selector: undefined, selectorIndex: undefined, unresolved: undefined, unknown: undefined };
  const set = (name, value, endIndex) => {
    if (name === "--repo") {
      merge.repo = value;
      merge.repoEndIndex = endIndex;
    } else if (name === "--match-head-commit") merge.matchHead = value;
    else if (name === "--admin") merge.admin = value;
    else if (name === "--auto") merge.auto = value;
    else if (name === "--disable-auto") merge.disableAuto = value;
    else if (name === "--help") merge.help = value;
  };
  // The index in `args` of each positional word.
  const positionals = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      for (let k = i + 1; k < args.length; k += 1) positionals.push(k);
      break;
    }
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const name = equals === -1 ? arg : arg.slice(0, equals);
      if (MERGE_VALUE_FLAGS.has(name)) {
        set(name, equals === -1 ? args[++i] : arg.slice(equals + 1), i);
      } else if (MERGE_FLAGS.has(name)) {
        const inline = equals === -1 ? undefined : arg.slice(equals + 1);
        set(name, inline === undefined || (name === "--disable-auto" ? TRUE.has(inline) : !FALSE.has(inline)), i);
      } else merge.unknown ??= arg;
    } else if (arg.startsWith("-") && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        const name = SHORT_FLAGS[arg[k]];
        if (name === undefined) {
          merge.unknown ??= arg;
          break;
        }
        if (MERGE_VALUE_FLAGS.has(name)) {
          // pflag consumes the next word only when the short flag ends the word; attached
          // characters are its value, stripping a leading `=` only when characters follow it.
          const rest = arg.slice(k + 1);
          set(name, k + 1 === arg.length ? args[++i] : rest.length > 1 && rest.startsWith("=") ? rest.slice(1) : rest, i);
          break;
        }
        set(name, true, i);
      }
    } else positionals.push(i);
  }
  merge.selectorIndex = positionals[0];
  merge.selector = args[merge.selectorIndex];
  // Unquoted, a word the shell fills in can become no word or several and shift the others, and
  // the parser has dropped the quotes, so any such word hides what the merge does.
  // A glob in a positional or repository can match a file name and become another value or option.
  merge.unresolved = args.find(expands) ?? [...positionals.map((index) => args[index]), merge.repo].find((word) => word !== undefined && GLOB.test(word));
  return merge;
}

/** The id of the Actions job that check `check` reports, or undefined for any other check. */
const actionsJob = (check) => (check.__typename === "CheckRun" ? ACTIONS_JOB.exec(check.detailsUrl ?? "")?.[2] : undefined);
/** The id of the Actions workflow run that check `check` belongs to, or undefined for any other check. */
const actionsRun = (check) => (check.__typename === "CheckRun" ? ACTIONS_JOB.exec(check.detailsUrl ?? "")?.[1] : undefined);
// GitHub can leave a check run's status at IN_PROGRESS after recording a final conclusion;
// treat any non-empty conclusion (or COMPLETED status) as finished and judge by conclusion.
const isFinished = (check) => check.status === "COMPLETED" || (typeof check.conclusion === "string" && check.conclusion.trim() !== "");

/** Parses an ISO-8601 timestamp into positive epoch milliseconds, ignoring GitHub's zero time. */
function parseTime(value) {
  if (typeof value !== "string" || value.startsWith("0001-")) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

const matchesRunUrl = (check, runInfo) => !runInfo?.htmlUrl
  || (check.detailsUrl ?? "").toLowerCase().startsWith(`${runInfo.htmlUrl.toLowerCase()}/job/`);

const supersedesConclusion = (check, other) => (check.conclusion === "FAILURE"
  ? other.conclusion === "SUCCESS"
  : PASSED.has(other.conclusion));

/**
 * Whether Actions job `other` (in workflow run `otherRun`) started strictly after Actions job
 * `check` (in workflow run `checkRun`). Rejects any passing job whose job-level `startedAt`
 * predates `check`'s job or workflow run start time (e.g. an untouched passing job from a
 * partially re-run workflow whose `run_started_at` advanced on `gh run rerun --failed`), then
 * compares workflow run start times, breaking exact 1-second ties with GitHub's per-workflow
 * monotonic `runNumber` (when both belong to the same `workflowId`) and job-level `startedAt`.
 * Fails closed when ordering cannot be established.
 */
function startedAfter(other, check, otherRun, checkRun) {
  const otherRunStart = parseTime(otherRun?.startedAt);
  const checkRunStart = parseTime(checkRun?.startedAt);
  const otherJobStart = parseTime(other.startedAt);
  const checkJobStart = parseTime(check.startedAt);
  if (otherJobStart !== undefined && checkJobStart !== undefined && otherJobStart < checkJobStart) return false;
  if (otherJobStart !== undefined && checkRunStart !== undefined && otherJobStart < checkRunStart) return false;
  if (otherRunStart !== undefined && checkRunStart !== undefined) {
    if (otherRunStart !== checkRunStart) return otherRunStart > checkRunStart;
    if (otherRun.workflowId !== undefined && otherRun.workflowId === checkRun.workflowId
      && Number.isInteger(otherRun.runNumber) && Number.isInteger(checkRun.runNumber)
      && otherRun.runNumber !== checkRun.runNumber) {
      return otherRun.runNumber > checkRun.runNumber;
    }
    return otherJobStart !== undefined && checkJobStart !== undefined && otherJobStart > checkJobStart;
  }
  return otherJobStart !== undefined && checkJobStart !== undefined && otherJobStart > checkJobStart;
}

/**
 * Whether `check` is a CANCELLED Actions job superseded by a later passing same-event Actions job,
 * or a FAILURE pull_request Actions job superseded by a later SUCCESS pull_request Actions job,
 * of the same workflow and job name from a different workflow run on the same head commit.
 */
function isSuperseded(check, checks, actionsRuns) {
  if (!isFinished(check) || (check.conclusion !== "CANCELLED" && check.conclusion !== "FAILURE")) return false;
  if (!check.workflowName || !check.name) return false;
  const runId = actionsRun(check);
  if (runId === undefined) return false;
  const runInfo = actionsRuns.get(runId);
  if (!runInfo || typeof runInfo.event !== "string" || runInfo.event === "" || !matchesRunUrl(check, runInfo)) return false;
  // FAILURE supersession applies only to pull_request runs (e.g. opened failed before labeled passed);
  // CANCELLED supersession applies to any same-event pair (e.g. pull_request or pull_request_target).
  if (check.conclusion === "FAILURE" && runInfo.event !== "pull_request") return false;
  return checks.some((other) => {
    if (other === check || !isFinished(other) || !supersedesConclusion(check, other)) return false;
    if (other.workflowName !== check.workflowName || other.name !== check.name) return false;
    const otherRunId = actionsRun(other);
    if (otherRunId === undefined || otherRunId === runId) return false;
    const otherRunInfo = actionsRuns.get(otherRunId);
    if (!otherRunInfo || otherRunInfo.event !== runInfo.event || !matchesRunUrl(other, otherRunInfo)) return false;
    if ((runInfo.workflowId !== undefined || otherRunInfo.workflowId !== undefined)
      && runInfo.workflowId !== otherRunInfo.workflowId) return false;
    return startedAfter(other, check, otherRunInfo, runInfo);
  });
}

function hasPassingActionsTwin(check, checks) {
  if (!check.workflowName || !check.name) return false;
  const runId = actionsRun(check);
  if (runId === undefined) return false;
  return checks.some((other) => other !== check
    && isFinished(other) && supersedesConclusion(check, other)
    && other.workflowName === check.workflowName && other.name === check.name
    && actionsRun(other) !== undefined && actionsRun(other) !== runId);
}

/**
 * Whether querying the head commit's Actions workflow runs can help decide the merge: at least one
 * CANCELLED or FAILURE Actions job has a passing Actions twin from a different workflow run, and
 * no un-resolvable failure (non-Actions check, status context, other conclusion, or CANCELLED job
 * without a passing twin) will refuse the merge regardless.
 */
function needsActionsRuns(rollup, billingSkipped = new Set()) {
  const checks = latestChecks(rollup);
  let hasCandidate = false;
  for (const check of checks) {
    if (check.__typename === "CheckRun") {
      if (!isFinished(check) || PASSED.has(check.conclusion)) continue;
      if (actionsRun(check) === undefined) return false;
      if (check.conclusion === "FAILURE" && billingSkipped.has(actionsJob(check))) continue;
      if (check.conclusion === "CANCELLED") {
        if (!hasPassingActionsTwin(check, checks)) return false;
        hasCandidate = true;
      } else if (check.conclusion === "FAILURE") {
        if (hasPassingActionsTwin(check, checks)) hasCandidate = true;
      } else return false;
    } else if (check.__typename === "StatusContext") {
      if (check.state !== "PENDING" && check.state !== "EXPECTED" && check.state !== "SUCCESS") return false;
    } else return false;
  }
  return hasCandidate;
}

/**
 * The checks on the head commit that count. Runs of different workflow runs all count: a later
 * run with the same name, say from pull_request, does not hide a failed one from push. Within one
 * Actions workflow run, which a re-run reuses, only the latest attempt of each job counts.
 */
function latestChecks(rollup) {
  // A re-run attempt that has not started yet has no start time, or GitHub's zero time.
  const started = (check) => (!check.startedAt || check.startedAt.startsWith("0001-") ? "9999" : check.startedAt);
  const latest = new Map();
  for (const check of rollup) {
    const run = actionsRun(check);
    const key = run === undefined ? Symbol("check") : `${run}\0${check.workflowName}\0${check.name}`;
    if (!latest.has(key) || started(check) >= started(latest.get(key))) latest.set(key, check);
  }
  return [...latest.values()];
}

/**
 * The checks on the head commit that are still running and those that failed, as display names,
 * and how many of the failed ones are failed Actions jobs. `billingSkipped` holds the ids of
 * failed Actions jobs that GitHub never started for billing. Such a job passes when another
 * Actions check with the same workflow and job name succeeded, or when a non-Actions check
 * named "<context>: <job name>" succeeded, and waits while one is pending; without one it
 * fails. A non-Actions check cannot stand for a skipped job when a skipped job of another
 * workflow has the same name, because the guard cannot tell which workflow it stands for.
 * `actionsRuns` maps each Actions workflow run id on the head commit to `{ event, startedAt,
 * workflowId, runNumber, htmlUrl }` from the Actions runs API so a CANCELLED Actions job (any
 * event) or a FAILURE pull_request Actions job superseded by a later passing same-event run of
 * the same workflow and job name passes while cross-event and earlier-only runs stay refused.
 */
export function classifyChecks(rollup, billingSkipped = new Set(), actionsRuns = new Map()) {
  const pending = [];
  const failed = [];
  let actionsFailed = 0;
  const checks = latestChecks(rollup);
  const isSupersededCheck = (check) => isSuperseded(check, checks, actionsRuns);
  const isSkipped = (check) => isFinished(check) && check.conclusion === "FAILURE"
    && billingSkipped.has(actionsJob(check)) && !isSupersededCheck(check);
  const workflowsOf = new Map();
  for (const check of checks.filter(isSkipped)) workflowsOf.set(check.name, (workflowsOf.get(check.name) ?? new Set()).add(check.workflowName));
  for (const check of checks) {
    if (check.__typename === "CheckRun") {
      const name = check.workflowName ? `${check.workflowName} / ${check.name}` : check.name;
      if (!isFinished(check)) pending.push(name);
      else if (isSupersededCheck(check)) continue;
      else if (isSkipped(check)) {
        const ambiguousName = workflowsOf.get(check.name).size > 1;
        const actionsFallbacks = check.workflowName && check.name
          ? checks.filter((other) => actionsJob(other) !== undefined && other.workflowName === check.workflowName && other.name === check.name && !isSkipped(other))
          : [];
        const nonActionsFallbacks = ambiguousName
          ? []
          : checks.filter((other) => actionsJob(other) === undefined && (other.context ?? other.name ?? "").endsWith(`: ${check.name}`));
        const fallbacks = [...actionsFallbacks, ...nonActionsFallbacks];
        const passed = fallbacks.some((other) => other.state === "SUCCESS" || (other.__typename === "CheckRun" && isFinished(other) && other.conclusion === "SUCCESS"));
        // A pending fallback is listed as pending itself.
        const running = fallbacks.some((other) => other.state === "PENDING" || other.state === "EXPECTED" || (other.__typename === "CheckRun" && !isFinished(other)));
        if (!passed && !running) {
          failed.push(ambiguousName
            ? `${name} (not started for billing, and a skipped job of another workflow has the same name, so no "<context>: ${check.name}" check can stand for it, and no passing Actions check matches "${name}")`
            : `${name} (not started for billing, and no passing non-Actions check is named "<context>: ${check.name}" or passing Actions check matches "${name}")`);
        }
      } else if (!PASSED.has(check.conclusion)) {
        failed.push(`${name} (${check.conclusion || "no conclusion"})`);
        if (check.conclusion === "FAILURE" && actionsJob(check) !== undefined) actionsFailed += 1;
      }
    } else if (check.__typename === "StatusContext") {
      if (check.state === "PENDING" || check.state === "EXPECTED") pending.push(check.context);
      else if (check.state !== "SUCCESS") failed.push(`${check.context} (${check.state})`);
    } else failed.push(`${check.name ?? check.context ?? "a check"} of unknown type ${check.__typename}`);
  }
  return { pending, failed, actionsFailed };
}

const list = (names) => (names.length > 5 ? `${names.slice(0, 5).join(", ")} and ${names.length - 5} more` : names.join(", "));
const firstLine = (text) => (text ?? "").trim().split("\n")[0] || "no output";

/**
 * Runs gh through `run(dir, args, timeoutMs)`, which returns { code, stdout, stderr } and throws
 * when gh could not run or timed out. Returns the parsed JSON, or `missing` on HTTP 404.
 */
function makeQuery(run, deadline) {
  return (dir, args, what, missing) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Refusal(`gh ran out of time to ${what}.`);
    let result;
    try {
      result = run(dir, args, Math.min(CALL_TIMEOUT_MS, left));
    } catch (error) {
      throw new Refusal(`gh could not ${what} (${error.message}).`);
    }
    if (result.code !== 0) {
      if (missing !== undefined && /HTTP 404/.test(result.stderr ?? "")) return missing;
      throw new Refusal(`gh could not ${what} (${firstLine(result.stderr)}).`);
    }
    try {
      return JSON.parse(result.stdout);
    } catch {
      throw new Refusal(`gh returned output that is not JSON when asked to ${what}.`);
    }
  };
}

/** Whether branch `base` of `repo` (`repos/OWNER/NAME`) requires status checks, through branch protection or a ruleset. */
function requiresChecks(query, dir, api, repo, base) {
  const branch = encodeURIComponent(base);
  const required = query(dir, [...api, `${repo}/branches/${branch}`], "read the base branch's protection", {}).protection?.required_status_checks;
  if (required && required.enforcement_level !== "off" && ((required.contexts ?? []).length > 0 || (required.checks ?? []).length > 0)) return true;
  const rules = query(dir, [...api, `${repo}/rules/branches/${branch}`], "read the base branch's rulesets", []);
  return Array.isArray(rules) && rules.some((rule) => rule.type === "required_status_checks");
}

/**
 * Metadata for Actions workflow runs on commit `oid` of `repo`, keyed by workflow run id:
 * trigger `event`, start time (`run_started_at`, falling back to `created_at`), `workflowId`,
 * `runNumber`, and `htmlUrl`. Runs whose `head_sha` does not match `oid` are ignored.
 */
function actionsRunsForCommit(query, dir, api, repo, oid) {
  const answer = query(dir, [...api, `${repo}/actions/runs?head_sha=${encodeURIComponent(oid)}&per_page=100`],
    "read the head commit's Actions workflow runs");
  const runs = new Map();
  for (const run of Array.isArray(answer?.workflow_runs) ? answer.workflow_runs : []) {
    if (run?.id === undefined || run?.id === null) continue;
    if (run.head_sha !== undefined && run.head_sha !== oid) continue;
    const event = typeof run.event === "string" && run.event !== "" ? run.event : undefined;
    const startedAt = parseTime(run.run_started_at) !== undefined ? run.run_started_at : run.created_at;
    const workflowId = typeof run.workflow_id === "number" && Number.isFinite(run.workflow_id) ? run.workflow_id : undefined;
    const runNumber = typeof run.run_number === "number" && Number.isInteger(run.run_number) ? run.run_number : undefined;
    const htmlUrl = typeof run.html_url === "string" && run.html_url !== "" ? run.html_url.replace(/\/+$/, "") : undefined;
    runs.set(String(run.id), { event, startedAt, workflowId, runNumber, htmlUrl });
  }
  return runs;
}

/**
 * Reads the head commit's Actions check suites in one GraphQL call on commit `oid` of `owner/name`
 * and returns `{ skipped, headChecks }`:
 * - `skipped`: ids of failed Actions jobs that GitHub never started for billing (a FAILURE check
 *   run of the github-actions app with no steps and all its annotations on path .github: exactly one
 *   failure-level billing annotation, and only notices besides; a job with steps ran, and one with
 *   more annotations than the call read fails).
 * - `headChecks`: CheckRun objects for the Actions check runs on commit `oid` (including runs such
 *   as `workflow_dispatch` absent from `gh pr view --json statusCheckRollup`). A suite whose
 *   `headRuns` was truncated (`totalCount > nodes.length`) is skipped so it cannot hide a pending
 *   or failing job beyond the returned page.
 */
function billingSkippedJobs(query, dir, api, owner, name, oid) {
  const answer = query(dir, [...api, "graphql", "-f", `query=${FAILED_RUNS_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `oid=${oid}`],
    "read the failed Actions jobs' steps and annotations");
  const skipped = new Set();
  const headChecks = [];
  for (const suite of answer?.data?.repository?.object?.checkSuites?.nodes ?? []) {
    if (suite?.app?.slug !== "github-actions") continue;
    for (const run of suite.checkRuns?.nodes ?? []) {
      const annotations = run?.annotations?.nodes ?? [];
      if (run?.steps?.totalCount !== 0 || annotations.length !== run?.annotations?.totalCount
        || !annotations.every((annotation) => annotation?.path === ".github")) continue;
      const billing = annotations.filter((annotation) => annotation.annotationLevel === "FAILURE"
        && typeof annotation.message === "string"
        && BILLING_PREFIXES.some((prefix) => annotation.message.startsWith(prefix)));
      if (billing.length === 1 && annotations.every((annotation) => annotation === billing[0] || annotation.annotationLevel === "NOTICE")) {
        skipped.add(String(run.databaseId));
      }
    }
    const workflowName = suite?.workflowRun?.workflow?.name;
    const headNodes = suite?.headRuns?.nodes;
    if (typeof workflowName !== "string" || workflowName === "" || !Array.isArray(headNodes)) continue;
    if (typeof suite.headRuns.totalCount === "number" && suite.headRuns.totalCount > headNodes.length) continue;
    for (const run of headNodes) {
      if (!run || typeof run.name !== "string" || run.name === "") continue;
      const check = {
        __typename: "CheckRun",
        workflowName,
        name: run.name,
        status: run.status,
        conclusion: run.conclusion ?? "",
        detailsUrl: typeof run.detailsUrl === "string" ? run.detailsUrl : "",
        startedAt: run.startedAt ?? null,
      };
      const jobId = actionsJob(check);
      if (jobId === undefined) continue;
      if (run.databaseId !== undefined && run.databaseId !== null && String(run.databaseId) !== jobId) continue;
      headChecks.push(check);
    }
  }
  return { skipped, headChecks };
}

const escapeRegex = (text) => text.replace(REGEX_META, "\\$&");

/**
 * Compiles a single positive GitHub Actions branch filter pattern into an anchored case-sensitive
 * RegExp (`*`, `**`, `?`, `+`, alphanumeric `[...]` ranges, `\` escapes). Returns null for
 * unparsable or ambiguous patterns so callers leave them not expected.
 */
function compileBranchPattern(pattern) {
  if (typeof pattern !== "string" || pattern.length === 0) return null;
  let source = "";
  let canQuantify = false;
  for (let i = 0; i < pattern.length; ) {
    const c = pattern[i];
    if (c === "\\") {
      if (i + 1 >= pattern.length) return null;
      source += escapeRegex(pattern[i + 1]);
      canQuantify = true;
      i += 2;
    } else if (c === "*") {
      if (pattern[i + 1] === "*") {
        while (pattern[i] === "*") i += 1;
        source += ".*";
      } else {
        source += "[^/]*";
        i += 1;
      }
      canQuantify = false;
    } else if (c === "?" || c === "+") {
      if (!canQuantify) return null;
      source += c;
      canQuantify = false;
      i += 1;
    } else if (c === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close <= i + 1) return null;
      const body = pattern.slice(i + 1, close);
      let cls = "";
      for (let k = 0; k < body.length; ) {
        const ch = body[k];
        if (!/[A-Za-z0-9]/.test(ch)) return null;
        if (k + 1 < body.length && body[k + 1] === "-") {
          if (k + 2 >= body.length) return null;
          const end = body[k + 2];
          const sameRange = (
            (ch >= "a" && ch <= "z" && end >= "a" && end <= "z")
            || (ch >= "A" && ch <= "Z" && end >= "A" && end <= "Z")
            || (ch >= "0" && ch <= "9" && end >= "0" && end <= "9")
          );
          if (!sameRange || ch > end) return null;
          cls += `${ch}-${end}`;
          k += 3;
        } else {
          cls += ch;
          k += 1;
        }
      }
      source += `[${cls}]`;
      canQuantify = true;
      i = close + 1;
    } else if (c === "]" || c === "{" || c === "}") {
      return null;
    } else {
      source += escapeRegex(c);
      canQuantify = true;
      i += 1;
    }
  }
  try {
    return new RegExp(`^${source}$`);
  } catch {
    return null;
  }
}

function normalizeBranchPatterns(raw) {
  if (typeof raw === "string") return raw.length > 0 ? [raw] : null;
  if (Array.isArray(raw) && raw.length > 0 && raw.every((item) => typeof item === "string" && item.length > 0)) {
    return raw;
  }
  return null;
}

function matchesBranchFilter(filters, base) {
  const hasBranches = Object.hasOwn(filters, "branches");
  const hasBranchesIgnore = Object.hasOwn(filters, "branches-ignore");
  if (!hasBranches && !hasBranchesIgnore) return true;
  if (hasBranches && hasBranchesIgnore) return false;
  if (typeof base !== "string" || base === "") return false;
  if (hasBranches) {
    const patterns = normalizeBranchPatterns(filters.branches);
    if (!patterns) return false;
    const compiled = [];
    let hasPositive = false;
    for (const entry of patterns) {
      const negated = entry.startsWith("!");
      const regex = compileBranchPattern(negated ? entry.slice(1) : entry);
      if (!regex) return false;
      if (!negated) hasPositive = true;
      compiled.push({ negated, regex });
    }
    if (!hasPositive) return false;
    let matched = false;
    for (const { negated, regex } of compiled) {
      if (regex.test(base)) matched = !negated;
    }
    return matched;
  }
  const patterns = normalizeBranchPatterns(filters["branches-ignore"]);
  if (!patterns) return false;
  const compiled = [];
  for (const entry of patterns) {
    if (entry.startsWith("!")) return false;
    const regex = compileBranchPattern(entry);
    if (!regex) return false;
    compiled.push(regex);
  }
  return !compiled.some((regex) => regex.test(base));
}

function matchesPrTypes(filters) {
  if (!Object.hasOwn(filters, "types")) return true;
  const { types } = filters;
  return Array.isArray(types)
    && types.every((type) => typeof type === "string" && type !== "")
    && types.includes("opened")
    && types.includes("synchronize");
}

/**
 * Whether a workflow's `on:` value runs it on a pull request targeting `base` through one of
 * `events` (pull_request or pull_request_target) in string, list or map form: no path filter,
 * `types` either omitted or including both `opened` and `synchronize`, and any `branches` /
 * `branches-ignore` filter matching `base` (unparsable patterns or filters without `base` stay
 * not expected).
 */
export function runsOnEveryPullRequest(on, events = PR_EVENTS, base) {
  if (typeof on === "string") return events.includes(on);
  if (Array.isArray(on)) return on.some((event) => events.includes(event));
  if (on === null || typeof on !== "object") return false;
  return events.some((event) => {
    if (!Object.hasOwn(on, event)) return false;
    const filters = on[event];
    if (filters === null) return true;
    if (typeof filters !== "object" || Array.isArray(filters)) return false;
    if (PR_PATH_FILTERS.some((filter) => Object.hasOwn(filters, filter))) return false;
    if (Object.keys(filters).some((key) => !PR_KNOWN_FILTERS.has(key))) return false;
    return matchesPrTypes(filters) && matchesBranchFilter(filters, base);
  });
}

/**
 * The workflows of `tree`, a .github/workflows tree read by CI_FILES_QUERY at `where`, as
 * { path, workflow }. GitHub runs only the YAML files directly in it. A file whose text gh
 * could not read, or that does not parse as a YAML mapping, refuses the merge.
 */
function readWorkflows(tree, where) {
  const workflows = [];
  for (const entry of tree?.entries ?? []) {
    if (entry?.type !== "blob" || !/\.ya?ml$/.test(entry.name)) continue;
    const path = `${WORKFLOW_DIR}/${entry.name}`;
    const text = entry.object?.text;
    if (typeof text !== "string" || entry.object.isTruncated) throw new Refusal(`gh could not read the text of ${path} ${where}.`);
    let workflow;
    try {
      workflow = Bun.YAML.parse(text);
    } catch (error) {
      throw new Refusal(`${path} ${where} does not parse as YAML (${firstLine(error.message)}), so the guard cannot tell whether it runs on pull requests.`);
    }
    if (workflow === null || typeof workflow !== "object" || Array.isArray(workflow)) {
      throw new Refusal(`${path} ${where} is not a YAML mapping, so the guard cannot tell whether it runs on pull requests.`);
    }
    workflows.push({ path, workflow });
  }
  return workflows;
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Maps each declared CircleCI pipeline parameter with a typed default value to that default.
 * Returns null if `parameters` is present but not a YAML mapping.
 */
function circleCiParameterDefaults(parameters) {
  const defaults = new Map();
  if (parameters === undefined || parameters === null) return defaults;
  if (!isPlainObject(parameters)) return null;
  for (const [name, spec] of Object.entries(parameters)) {
    if (!isPlainObject(spec) || !Object.hasOwn(spec, "default")) continue;
    const { type, default: value } = spec;
    if (type === "boolean" && typeof value === "boolean") defaults.set(name, value);
    else if (type === "string" && typeof value === "string") defaults.set(name, value);
    else if (type === "integer" && typeof value === "number" && Number.isInteger(value)) defaults.set(name, value);
    else if (type === "enum" && typeof value === "string" && Array.isArray(spec.enum) && spec.enum.includes(value)) defaults.set(name, value);
  }
  return defaults;
}

/** Resolves a static scalar or declared `<< pipeline.parameters.<name> >>` reference, else undefined. */
function resolveCircleCiValue(value, defaults) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const match = CIRCLECI_PARAM.exec(value);
    if (match) return defaults.has(match[1]) ? defaults.get(match[1]) : undefined;
    if (value.includes("<<") || value.includes(">>")) return undefined;
    return value;
  }
  return undefined;
}

/**
 * Evaluates a CircleCI 2.1 workflow `when`/`unless` logic statement under default pipeline
 * parameters using three-valued logic: returns true, false, or undefined when indeterminate.
 */
function evalCircleCiCondition(expr, defaults, depth = 0) {
  if (depth > MAX_CIRCLECI_WHEN_DEPTH) return undefined;
  if (typeof expr === "boolean") return expr;
  if (typeof expr === "string") {
    const match = CIRCLECI_PARAM.exec(expr);
    if (!match) return undefined;
    const value = defaults.get(match[1]);
    return typeof value === "boolean" ? value : undefined;
  }
  if (!isPlainObject(expr)) return undefined;
  const keys = Object.keys(expr);
  if (keys.length !== 1) return undefined;
  const [key] = keys;
  const operand = expr[key];
  if (key === "not") {
    const value = evalCircleCiCondition(operand, defaults, depth + 1);
    return value === undefined ? undefined : !value;
  }
  if (key === "and") {
    if (!Array.isArray(operand) || operand.length === 0) return undefined;
    let hasUnknown = false;
    for (const item of operand) {
      const value = evalCircleCiCondition(item, defaults, depth + 1);
      if (value === false) return false;
      if (value === undefined) hasUnknown = true;
    }
    return hasUnknown ? undefined : true;
  }
  if (key === "or") {
    if (!Array.isArray(operand) || operand.length === 0) return undefined;
    let hasUnknown = false;
    for (const item of operand) {
      const value = evalCircleCiCondition(item, defaults, depth + 1);
      if (value === true) return true;
      if (value === undefined) hasUnknown = true;
    }
    return hasUnknown ? undefined : false;
  }
  if (key === "equal") {
    if (!Array.isArray(operand) || operand.length < 2) return undefined;
    let first;
    let hasUnknown = false;
    for (const item of operand) {
      const resolved = resolveCircleCiValue(item, defaults);
      if (resolved === undefined) hasUnknown = true;
      else if (first === undefined) first = resolved;
      else if (resolved !== first) return false;
    }
    return hasUnknown ? undefined : true;
  }
  return undefined;
}

/**
 * Whether a .circleci/config.yml blob (`{ text, isTruncated }`) can run a workflow on ordinary
 * pull requests under its declared default pipeline parameters. Returns false only when the file
 * is absent, or when it parses as a YAML mapping with at least one workflow and every workflow is
 * statically gated off (`when` evaluates to false or `unless` evaluates to true). Fails closed
 * (returns true) when truncated, unreadable, invalid YAML, legacy v2.0 without `workflows`, or
 * when any workflow is ungated or indeterminate.
 */
export function circleciRunsOnPullRequests(blob) {
  if (!blob) return false;
  if (typeof blob.text !== "string" || blob.isTruncated) return true;
  let config;
  try {
    config = Bun.YAML.parse(blob.text);
  } catch {
    return true;
  }
  if (!isPlainObject(config) || !isPlainObject(config.workflows)) return true;
  const defaults = circleCiParameterDefaults(config.parameters);
  if (defaults === null) return true;
  const workflows = Object.entries(config.workflows).filter(([name, value]) => !(name === "version" && !isPlainObject(value)));
  if (workflows.length === 0) return true;
  for (const [, workflow] of workflows) {
    if (!isPlainObject(workflow)) return true;
    const hasWhen = Object.hasOwn(workflow, "when");
    const hasUnless = Object.hasOwn(workflow, "unless");
    if (hasWhen === hasUnless) return true;
    if (hasWhen && evalCircleCiCondition(workflow.when, defaults) !== false) return true;
    if (hasUnless && evalCircleCiCondition(workflow.unless, defaults) !== true) return true;
  }
  return false;
}

/**
 * The CI the head commit `oid` should have a check from, but has none in `rollup`: each Actions
 * workflow that runs on a pull request targeting `base` (no path filter, `types` omitted or
 * including both `opened` and `synchronize`, and matching `branches`/`branches-ignore`), from the
 * head commit for pull_request and from base branch `base` for pull_request_target, and CircleCI,
 * when .circleci/config.yml exists at the head commit and can run a workflow under its default
 * parameters. A workflow is named by its `name:`, else its path; where several expected workflows
 * share a name, each needs its own workflow run. One GraphQL call reads the files. Only when a
 * workflow is missing, a REST call reads the workflows' states, so one that is disabled in Actions
 * is not expected.
 */
function missingCi(query, dir, api, repo, owner, name, oid, base, rollup) {
  const answer = query(dir, [...api, "graphql", "-f", `query=${CI_FILES_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`,
    "-f", `oid=${oid}`, "-f", `workflows=${oid}:${WORKFLOW_DIR}`, "-f", `baseWorkflows=${base}:${WORKFLOW_DIR}`,
    "-f", `circleci=${oid}:${CIRCLECI_CONFIG}`], "read the CI configuration");
  const repository = answer?.data?.repository;
  // Without the commit, the files read as absent, and nothing would be expected.
  if (repository?.head?.oid !== oid) throw new Refusal(`gh could not find the head commit ${oid} to read its CI configuration.`);
  const expect = (workflows, event) => workflows.filter(({ workflow }) => runsOnEveryPullRequest(workflow.on, [event], base))
    .map(({ path, workflow }) => ({ path, name: typeof workflow.name === "string" && workflow.name !== "" ? workflow.name : path }));
  const expected = [...expect(readWorkflows(repository.workflows, "at the head commit"), "pull_request"),
    ...expect(readWorkflows(repository.baseWorkflows, `on ${base}`), "pull_request_target")];
  // The workflow runs that reported a check run, by workflow name.
  const runs = new Map();
  for (const check of rollup.filter((check) => check.__typename === "CheckRun" && check.workflowName)) {
    const run = ACTIONS_JOB.exec(check.detailsUrl ?? "")?.[1] ?? check.detailsUrl ?? Symbol("run");
    runs.set(check.workflowName, (runs.get(check.workflowName) ?? new Set()).add(run));
  }
  const missingNames = (workflows) => {
    const wanted = Map.groupBy(workflows, (workflow) => workflow.name);
    return [...wanted].filter(([workflowName, list]) => (runs.get(workflowName)?.size ?? 0) < list.length).map(([workflowName]) => workflowName);
  };
  let missing = missingNames(expected);
  if (missing.length > 0) {
    const listed = query(dir, [...api, `${repo}/actions/workflows?per_page=100`], "list the repository's workflows", { workflows: [] });
    const disabled = new Set((listed.workflows ?? []).filter((workflow) => workflow.state !== "active").map((workflow) => workflow.path));
    missing = missingNames(expected.filter((workflow) => !disabled.has(workflow.path)));
  }
  const names = missing.map((workflowName) => `workflow "${workflowName}"`);
  const circleci = (check) => (check.__typename === "StatusContext" && check.context?.startsWith("ci/circleci"))
    || (check.__typename === "CheckRun" && CIRCLECI_RUN.test(check.detailsUrl ?? ""));
  if (repository.circleci && !rollup.some(circleci) && circleciRunsOnPullRequests(repository.circleci)) names.push("CircleCI");
  return names;
}

/**
 * How many commits `base` is ahead of `head` on `repo`, via GitHub's compare API
 * (`repos/{owner}/{name}/compare/{head}...{base}?per_page=1`). Returns 0 when `head` contains
 * current `base`, a positive integer when `base` has commits missing from `head`, and throws
 * Refusal (fail closed) on missing refs, API errors, or missing/negative/non-integer `ahead_by`.
 */
function baseAheadOfHead(query, dir, api, repo, head, base) {
  if (typeof head !== "string" || head === "" || typeof base !== "string" || base === "") {
    throw new Refusal("the pull request response did not include headRefOid and baseRefName to verify base ancestry.");
  }
  const path = `${repo}/compare/${encodeURIComponent(head)}...${encodeURIComponent(base)}?per_page=1`;
  const answer = query(dir, [...api, path], `compare ${head} with ${base}`);
  if (!isPlainObject(answer) || typeof answer.ahead_by !== "number" || !Number.isInteger(answer.ahead_by) || answer.ahead_by < 0) {
    throw new Refusal(`gh returned an invalid ahead_by (${String(answer?.ahead_by)}) when comparing ${head} with ${base}.`);
  }
  return answer.ahead_by;
}

/**
 * Checks the target repo's work board for an active `main-merge` sentinel lease.
 * Degrades safely (returns undefined) when `boardRunner` is unset, returns null (board missing or
 * AGENT_BOARD_HOOKS=off), or fails/returns invalid JSON when listing repo leases. Once an active
 * `main-merge` lease is found on `repoKey`, verifies via `board leases --mine --repo <repoKey>`
 * whether the caller holds the senior lease (earliest `created_at`, tie-broken by lowest `id`) or
 * shares its non-empty task; otherwise refuses the merge.
 */
export function checkMainMergeLease(boardRunner, dir, repoKey, pr, deadline) {
  if (typeof boardRunner !== "function" || !repoKey) return undefined;
  const left = deadline - Date.now();
  if (left <= 0) return undefined;
  let listResult;
  try {
    listResult = boardRunner(dir, ["leases", "--repo", repoKey, "--json"], Math.min(BOARD_CALL_TIMEOUT_MS, left));
  } catch {
    return undefined;
  }
  if (!listResult || listResult.code !== 0) return undefined;
  let leases;
  try {
    leases = JSON.parse(listResult.stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(leases)) return undefined;
  const matchesRepo = (lease) =>
    lease.repo === undefined || lease.repo === null || String(lease.repo).toLowerCase() === repoKey;
  const active = leases.filter((lease) =>
    lease !== null && typeof lease === "object" && lease.glob === MAIN_MERGE_LEASE && matchesRepo(lease));
  if (active.length === 0) return undefined;

  // Follow board lease seniority: earliest created_at wins, tie-broken by lowest integer id.
  const [holder] = [...active].sort((a, b) => {
    const ta = parseTime(a.created_at);
    const tb = parseTime(b.created_at);
    if (ta !== undefined && tb !== undefined && ta !== tb) return ta - tb;
    if (Number.isInteger(a.id) && Number.isInteger(b.id) && a.id !== b.id) return a.id - b.id;
    return 0;
  });

  let mine = [];
  const mineLeft = deadline - Date.now();
  if (mineLeft > 0) {
    try {
      const mineResult = boardRunner(dir, ["leases", "--mine", "--repo", repoKey, "--json"], Math.min(BOARD_CALL_TIMEOUT_MS, mineLeft));
      if (mineResult && mineResult.code === 0) {
        const parsed = JSON.parse(mineResult.stdout);
        if (Array.isArray(parsed)) mine = parsed;
      }
    } catch {
      // Active main-merge lease already confirmed; fail closed if ownership lookup fails.
    }
  }

  const holderId = holder.id;
  const holderAgent = typeof holder.agent === "string" && holder.agent !== "" ? holder.agent : undefined;
  const holderTask = typeof holder.task === "string" && holder.task !== "" ? holder.task : undefined;
  const isHolder = mine.some((lease) =>
    lease !== null
    && typeof lease === "object"
    && matchesRepo(lease)
    && (
      (holderId !== undefined && lease.id === holderId)
      || (holderAgent !== undefined && lease.agent === holderAgent)
      || (holderTask !== undefined && lease.task === holderTask)
    ));
  if (isHolder) return undefined;

  const leaseLabel = holderId !== undefined ? `lease #${holderId}` : "an active lease";
  const taskPart = holderTask !== undefined ? ` for ${holderTask}` : "";
  const agentPart = holderAgent !== undefined ? ` by ${holderAgent}` : "";
  const expiresPart = typeof holder.expires_at === "string" && holder.expires_at !== "" ? ` (expires ${holder.expires_at})` : "";
  return `cannot merge ${pr}: ${repoKey} has an active \`${MAIN_MERGE_LEASE}\` sentinel ${leaseLabel}${taskPart}${agentPart}${expiresPart}. `
    + `Wait for the holder to finish and release \`${MAIN_MERGE_LEASE}\` (check with \`board leases --repo ${repoKey}\`), `
    + "then update onto the new base branch if needed and rerun the merge.";
}

/**
 * Core GitHub verification shared by `gh pr merge` (Bash) and T3's `pull_request_merge` (MCP).
 * Returns why the merge must not run, or undefined.
 */
function judgePullRequest({ selector, repo: repoFlag, auto, autoLabel, matchHead, formatShortPin, formatStalePin, formatMissingPin, formatBehind }, where, query, { boardRunner, deadline } = {}) {
  const view = query(where, ["pr", "view", ...(selector === undefined ? [] : [selector]),
    ...(repoFlag === undefined ? [] : ["--repo", repoFlag]), "--json", VIEW_FIELDS], "read the pull request");
  if (view.state !== "OPEN") return undefined; // gh refuses to merge a closed or merged pull request itself
  const url = new URL(view.url);
  const [owner, name] = url.pathname.split("/").filter(Boolean);
  const api = ["api", "--hostname", url.host];
  const repo = `repos/${owner}/${name}`;
  const pr = `pull request #${view.number}`;
  // The rollup is the checks of this commit, read in the same query.
  const head = view.headRefOid;
  if (matchHead !== undefined && matchHead !== head) {
    if (typeof head === "string" && matchHead.length >= 4 && head.startsWith(matchHead)) {
      return formatShortPin(pr, head, view.url);
    }
    return formatStalePin(pr, head, view.url);
  }
  if (view.isDraft) return `${pr} is a draft. Mark it ready with \`gh pr ready\` only when the work is done and its checks pass.`;
  if (boardRunner && url.host && owner && name) {
    const repoKey = `${url.host}/${owner}/${name}`.toLowerCase();
    const leaseViolation = checkMainMergeLease(boardRunner, where, repoKey, pr, deadline);
    if (leaseViolation) return leaseViolation;
  }
  let baseProtected;
  const baseRequiresChecks = () => (baseProtected ??= requiresChecks(query, where, api, repo, view.baseRefName));
  if (auto && !MERGEABLE_NOW.has(view.mergeStateStatus) && baseRequiresChecks()) return undefined;
  // Explain why --auto / auto: true fell through to direct-merge checks: either the base branch
  // requires no status checks (distinguished even when mergeStateStatus is in MERGEABLE_NOW) or
  // required checks already passed so GitHub considers the PR mergeable now and would merge at once.
  const autoFallthrough = () => {
    if (!auto) return null;
    let protectedBase;
    try {
      protectedBase = baseRequiresChecks();
    } catch (error) {
      if (error instanceof Refusal) return null;
      throw error;
    }
    if (!protectedBase) return "no-required-checks";
    if (MERGEABLE_NOW.has(view.mergeStateStatus)) return "mergeable-now";
    return null;
  };
  const autoReason = (cause, forPin = false) => {
    if (cause === "no-required-checks") {
      return `${view.baseRefName} requires no status checks, so GitHub would not wait and ${autoLabel} is checked like a direct merge${forPin ? " and requires a head-commit pin" : ""}`;
    }
    if (cause === "mergeable-now") {
      return `GitHub already considers ${pr} mergeable (${view.mergeStateStatus}) because ${view.baseRefName}'s required checks passed, so ${autoLabel} would merge immediately instead of waiting${forPin ? " and requires a head-commit pin" : " for the remaining checks"}`;
    }
    return undefined;
  };
  if (view.mergeStateStatus === "BEHIND") {
    // A required check makes GitHub wait, so auto-merge saves re-waiting each time the branch falls behind.
    const cause = autoFallthrough();
    return formatBehind(pr, view.baseRefName, view.url, !auto && baseRequiresChecks(), autoReason(cause));
  }
  if (view.mergeStateStatus === "DIRTY") {
    const why = autoReason(autoFallthrough());
    if (why) {
      return `${pr} conflicts with ${view.baseRefName}. ${why}. Resolve the conflicts first, then watch the pull request (\`watch_pull_request\` in T3) instead of polling, and merge once checks pass.`;
    }
    return `${pr} conflicts with ${view.baseRefName}. Resolve the conflicts first, then wait for its checks to pass.`;
  }
  const rollup = view.statusCheckRollup ?? [];
  let checks = classifyChecks(rollup);
  let actionsRuns = new Map();
  let fetchedActionsRuns = false;
  if (checks.failed.length > 0 && needsActionsRuns(rollup)) {
    actionsRuns = actionsRunsForCommit(query, where, api, repo, head);
    fetchedActionsRuns = true;
    checks = classifyChecks(rollup, undefined, actionsRuns);
  }
  // The GraphQL call costs time and rate-limit points, so it runs only when billing can decide
  // the merge: every remaining failed check is a failed Actions job.
  let billingSkipped = new Set();
  if (checks.failed.length > 0 && checks.failed.length === checks.actionsFailed) {
    const billing = billingSkippedJobs(query, where, api, owner, name, head);
    billingSkipped = billing.skipped;
    const latestRollup = latestChecks(rollup);
    const skippedWorkflows = new Set(
      latestRollup
        .filter((check) => check.__typename === "CheckRun" && isFinished(check) && check.conclusion === "FAILURE"
          && billingSkipped.has(actionsJob(check)) && !isSuperseded(check, latestRollup, actionsRuns)
          && typeof check.workflowName === "string" && check.workflowName !== "")
        .map((check) => check.workflowName),
    );
    const seenJobs = new Set(rollup.map(actionsJob).filter((id) => id !== undefined));
    const extraChecks = [];
    for (const check of billing.headChecks) {
      const jobId = actionsJob(check);
      if (!skippedWorkflows.has(check.workflowName) || seenJobs.has(jobId)) continue;
      seenJobs.add(jobId);
      extraChecks.push(check);
    }
    const effectiveRollup = extraChecks.length > 0 ? [...rollup, ...extraChecks] : rollup;
    checks = classifyChecks(effectiveRollup, billingSkipped, actionsRuns);
    if (extraChecks.length > 0 && checks.failed.length > 0 && !fetchedActionsRuns && needsActionsRuns(effectiveRollup, billingSkipped)) {
      actionsRuns = actionsRunsForCommit(query, where, api, repo, head);
      fetchedActionsRuns = true;
      checks = classifyChecks(effectiveRollup, billingSkipped, actionsRuns);
    }
  }
  const { pending, failed } = checks;
  if (failed.length > 0) {
    const cause = autoFallthrough();
    const why = autoReason(cause);
    if (cause === "no-required-checks") {
      return `checks failed on ${pr}'s head commit: ${list(failed)}. ${why}. Fix them, watch the pull request (\`watch_pull_request\` in T3) instead of polling, and merge once every check passes.`;
    }
    if (cause === "mergeable-now") {
      return `checks failed on ${pr}'s head commit: ${list(failed)}. ${why}. Fix them, wait or watch (\`watch_pull_request\` in T3) until every check passes, then merge (or leave a ready PR for the dispatcher).`;
    }
    return `checks failed on ${pr}'s head commit: ${list(failed)}. Fix them; merge only once every check passes.`;
  }
  if (pending.length > 0) {
    const cause = autoFallthrough();
    const why = autoReason(cause);
    if (cause === "no-required-checks") {
      return `checks are still running on ${pr}'s head commit: ${list(pending)}. ${why}. Watch the pull request (\`watch_pull_request\` in T3) instead of polling, and merge once checks pass.`;
    }
    if (cause === "mergeable-now") {
      return `checks are still running on ${pr}'s head commit: ${list(pending)}. ${why}. Wait or watch (\`watch_pull_request\` in T3) until they finish and pass, then merge (or leave a ready PR for the dispatcher).`;
    }
    return `checks are still running on ${pr}'s head commit: ${list(pending)}. Wait until they finish and pass, then merge.`;
  }
  const missing = missingCi(query, where, api, repo, owner, name, head, view.baseRefName, rollup);
  if (missing.length > 0) {
    const cause = autoFallthrough();
    const why = autoReason(cause);
    if (cause === "no-required-checks") {
      return `${pr}'s head commit has no check yet from ${list(missing)}, which run on every pull request, so CI may not have started. ${why}. Watch the pull request (\`watch_pull_request\` in T3) instead of polling, and merge once checks appear and pass.`;
    }
    if (cause === "mergeable-now") {
      return `${pr}'s head commit has no check yet from ${list(missing)}, which run on every pull request, so CI may not have started. ${why}. Wait or watch (\`watch_pull_request\` in T3) for their checks to appear and pass, then merge (or leave a ready PR for the dispatcher).`;
    }
    return `${pr}'s head commit has no check yet from ${list(missing)}, which run on every pull request, so CI may not have started. Wait for their checks to appear and pass, then merge.`;
  }
  // Billing-skipped fallback checks (such as CircleCI or Tier-3 workflow_dispatch) test the PR
  // head commit rather than GitHub's synthetic merge commit with the base branch, and private
  // repositories on GitHub Free cannot enable branch protection or rulesets to report
  // mergeStateStatus BEHIND. Verify base ancestry directly before allowing a fallback-backed
  // merge, refusing behind-base before missing-pin without calling requiresChecks (which 403s on
  // private Free repos).
  if (billingSkipped.size > 0) {
    const ahead = baseAheadOfHead(query, where, api, repo, head, view.baseRefName);
    if (ahead > 0) {
      return `${formatBehind(pr, view.baseRefName, view.url, false)} `
        + `Its billing-skipped fallback checks tested the head commit, which does not contain current ${view.baseRefName} (${ahead} ${ahead === 1 ? "commit" : "commits"} ahead).`;
    }
  }
  // GitHub refuses a merge whose --match-head-commit / expectedHeadSha is not the head, so a
  // commit pushed after this check cannot merge on the checks of the one before.
  if (matchHead === undefined) {
    return formatMissingPin(pr, head, view.url, autoReason(autoFallthrough(), true));
  }
  return undefined;
}

/** Why `gh pr merge` with `merge` run in `dir` must not run, or undefined. */
function judgeMerge(merge, words, next, dir, query, { setsHost, setsRepo, setsGitDir, remote, boardRunner, deadline }) {
  if (merge.unresolved !== undefined) {
    return `the shell fills in \`${merge.unresolved}\`, so the guard cannot see which pull request it merges or how. Write the pull request, repository and options out literally. `
      + "The guard cannot see quotes, so for a body with `$`, backticks or braces, write it to a file and pass --body-file.";
  }
  if (merge.unknown !== undefined) return `the guard does not know the option \`${merge.unknown}\`, so it cannot tell what this merge does. Use the options \`gh pr merge --help\` lists.`;
  if (merge.help) return undefined;
  if (merge.admin) return "--admin bypasses the repository's merge requirements. Never use it: merge only once the checks pass.";
  if (merge.disableAuto && !merge.auto) return undefined; // it only turns auto-merge off
  if (setsHost) return "the command sets GH_HOST, which the guard does not follow. Name the repository with -R HOST/OWNER/REPO instead.";
  if (setsRepo && merge.repo === undefined) return "the command sets GH_REPO, which the guard does not follow. Name the repository with -R OWNER/REPO instead.";
  if (setsGitDir) return "the command sets GIT_DIR or GIT_WORK_TREE, which change the repository and branch gh reads, and the guard does not follow them. Run the merge without them.";
  if (dir === undefined && merge.repo === undefined && !/^https?:\/\//.test(merge.selector ?? "")) {
    if (remote) {
      return "it runs on another host over ssh, whose directory, and so repository, the guard cannot read. "
        + "Pass -R OWNER/REPO and the pull request number, or the pull request's URL.";
    }
    return "the guard cannot tell which directory, and so which repository, it runs in. Run it after a literal `cd`, or pass -R OWNER/REPO and the pull request number.";
  }
  const where = dir ?? process.cwd();
  return judgePullRequest(
    {
      selector: merge.selector,
      repo: merge.repo,
      auto: merge.auto,
      autoLabel: "`--auto`",
      matchHead: merge.matchHead,
      formatShortPin: (pr, head, url) =>
        `--match-head-commit ${merge.matchHead} is a short SHA of ${pr}'s head commit; use the full 40-character SHA: rerun with ${rerun(words, next, merge, url, head)}.`,
      formatStalePin: (pr, head, url) =>
        `--match-head-commit ${merge.matchHead} is not ${pr}'s head commit ${head}. Wait for that commit's checks to pass, then rerun with it: ${rerun(words, next, merge, url, head)}.`,
      formatMissingPin: (pr, head, url, autoWhy) =>
        `the checks passed on ${pr}'s head commit ${head}.${autoWhy ? ` ${autoWhy}.` : ""} Pin the merge to that commit, so GitHub refuses it if the head moves: ${rerun(words, next, merge, url, head)}.`,
      formatBehind: (pr, base, url, suggestAuto, autoWhy) => {
        // The URL names the pull request from any directory, whatever -R or selector the merge used.
        const update = `${pr} is behind ${base}.${autoWhy ? ` ${autoWhy}.` : ""} Update it first (\`gh pr update-branch ${url}\`)`;
        if (autoWhy) {
          return `${update}, then wait for its checks to pass. Watch the pull request (\`watch_pull_request\` in T3) instead of polling, and merge once checks pass.`;
        }
        return suggestAuto
          ? `${update}, then, in a separate command, rerun this merge with --auto and watch the pull request; GitHub merges it once ${base}'s required checks pass.`
          : `${update}, then wait for its checks to pass.`;
      },
    },
    where,
    query,
    { boardRunner, deadline },
  );
}

/**
 * `gh pr merge` command `words`, whose arguments start at `next`, quoted to rerun from any directory:
 * pull request `url` and `--match-head-commit sha` right after `merge`, in place of `merge`'s
 * selector and any pin. A `cd`, `ssh` or the current branch may have chosen the pull request; the URL names it alone.
 */
function rerun(words, next, merge, url, sha) {
  const shell = (word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);
  const kept = [...words.slice(0, next).map(shell), url, "--match-head-commit", sha];
  for (let i = next; i < words.length; i += 1) {
    if (words[i] === "--match-head-commit") i += 1;
    else if (i !== next + merge.selectorIndex && !words[i].startsWith("--match-head-commit=")) kept.push(shell(words[i]));
  }
  return `\`${kept.join(" ")}\``;
}

const quoted = (words) => `\`${words.join(" ")}\``;
const unsure = (word) => expands(word) || GLOB.test(word);

/** Whether the command name `word` runs `program`, or may: the shell fills it in, or a glob can match it. */
const runs = (word, program) => {
  const name = basename(word).toLowerCase();
  return name === program || expands(word) || (GLOB.test(name) && globMatches(name, program));
};

// git subcommands that neither push nor change the branch or remote that gh resolves a pull
// request from. Aliases cannot take these names, so any other subcommand may push.
const GIT_READ_ONLY = new Set(["blame", "cat-file", "describe", "diff", "fetch", "for-each-ref", "grep", "help", "log", "ls-files",
  "ls-remote", "merge-base", "pull", "rev-list", "rev-parse", "shortlog", "show", "show-ref", "status", "version"]);
// Read-only `git tag` options (`git tag -h`). Any option outside these allowlists (such as
// `-a`/`-s`/`-u`/`-d`/`-f`/`-m`/`-F`/`-e`/`--delete`/`--force`/`--annotate`/`--sign`/`--trailer`)
// keeps `git tag` treated as a mover.
const GIT_TAG_READ_ONLY_MODE_FLAGS = new Set(["--list", "--verify", "--help"]);
const GIT_TAG_READ_ONLY_FLAGS = new Set(["--ignore-case", "--no-ignore-case", "--omit-empty", "--no-omit-empty",
  "--no-column", "--no-color", "--no-sort", "--no-format", "--no-points-at"]);
const GIT_TAG_READ_ONLY_VALUE_FLAGS = new Set(["--sort", "--format", "--points-at", "--contains", "--no-contains", "--merged", "--no-merged"]);
const GIT_TAG_READ_ONLY_INLINE_VALUE_FLAGS = new Set(["--column", "--color"]);
// gh subcommands that change nothing a merge depends on; `gh api` is checked by its method and flags.
const GH_READ_ONLY = { pr: ["checks", "diff", "list", "status", "view"], run: ["list", "view", "watch"], repo: ["list", "view"],
  issue: ["list", "view"], auth: ["status"] };
// `gh api --help`: read-only boolean flags, read-only value flags, and field flags.
const GH_API_BOOL_FLAGS = new Set(["--allow-escape-sequences", "--include", "--paginate", "--silent", "--slurp", "--verbose", "--help"]);
const GH_API_VALUE_FLAGS = new Set(["--cache", "--header", "--hostname", "--jq", "--preview", "--template"]);
const GH_API_STRICT_VALUE_FLAGS = new Set(["--cache", "--hostname", "--preview"]);
const GH_API_SHORT_BOOL_FLAGS = new Set(["i", "h"]);
const GH_API_SHORT_VALUE_FLAGS = new Set(["H", "q", "p", "t"]);
const GH_API_FIELD_FLAGS = new Set(["--field", "--raw-field"]);
const GH_API_SHORT_FIELD_FLAGS = new Set(["f", "F"]);
const PFLAG_BOOL_VALUE = /^(?:0|1|t|f|T|F|true|false|TRUE|FALSE|True|False)$/;
const XARGS_PLACEHOLDER = "${xargs}";

/**
 * Whether an unquoted glob in `word` could expand to a pathname starting with `-` (which could
 * inject a mutating option such as `-XPUT` when `word` is a space-separated flag value). Allows
 * jq/template brackets like `[.check_runs[] | .name]` whose leading character class cannot match `-`.
 */
function canGlobDash(word) {
  if (word === "") return false;
  if (word[0] === "*" || word[0] === "?") return true;
  if (word[0] !== "[") return false;
  if (word[1] === "!" || word[1] === "^") return true;
  const close = word.indexOf("]", 2);
  if (close === -1) return false;
  const cls = word.slice(1, close);
  return cls.includes("-") || cls.includes("[:");
}
// Pull request selectors that name a specific pull request rather than the current or a named branch.
const PR_NUMBER = /^[1-9]\d*$/;
const PR_URL = /^https?:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/[1-9]\d*(?:[/?#]|$)/;
// Pre-merge allowlist: git and gh commands whose effect on the pull request is caught by
// `--match-head-commit` (or harmless PR metadata edits) and that cannot change the PR base branch
// or which repository `gh` resolves.
const PRE_MERGE_GIT = new Set(["add", "commit", "push"]);
const GH_PR_UPDATE_BRANCH_FLAGS = new Set(["--rebase", "--help"]);
const GH_PR_UPDATE_BRANCH_VALUE_FLAGS = new Set(["--repo"]);
const GH_PR_UPDATE_BRANCH_SHORT_VALUE_FLAGS = new Set(["R"]);
// `gh pr edit --help` flags excluding `-B`/`--base`, which changes the base branch and is not caught by the head pin.
const GH_PR_EDIT_FLAGS = new Set(["--remove-milestone", "--help"]);
const GH_PR_EDIT_VALUE_FLAGS = new Set(["--add-assignee", "--add-label", "--add-project", "--add-reviewer", "--attach",
  "--body", "--body-file", "--milestone", "--remove-assignee", "--remove-label", "--remove-project", "--remove-reviewer",
  "--title", "--repo"]);
const GH_PR_EDIT_SHORT_VALUE_FLAGS = new Set(["b", "F", "m", "t", "R"]);

/**
 * Whether `git tag <args>` is strictly read-only: bare `git tag` with no arguments, or an explicit
 * read-only mode (`-l`/`--list`, `-v`/`--verify`, or `-h`/`--help`) using only read-only listing/
 * verify flags (no mutating or unknown flags, and no xargs-appended arguments). Bare `git tag <name>`
 * creates a tag and stays a mover.
 */
function isReadOnlyGitTag(args, appended) {
  if (appended) return false;
  if (args.length === 0) return true;
  let hasReadOnlyMode = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") break;
    // Before a read-only mode flag is seen, any shell expansion or glob could expand to `-m`,
    // `--format`, or `--` and swallow a later `-l`/`-v`/`-h` flag.
    if (!hasReadOnlyMode && unsure(arg)) return false;
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const name = equals === -1 ? arg : arg.slice(0, equals);
      if (GIT_TAG_READ_ONLY_MODE_FLAGS.has(name)) {
        if (equals !== -1) return false;
        hasReadOnlyMode = true;
      } else if (GIT_TAG_READ_ONLY_VALUE_FLAGS.has(name)) {
        if (equals === -1) {
          i += 1;
          if (!hasReadOnlyMode && i < args.length && unsure(args[i])) return false;
        }
      } else if (GIT_TAG_READ_ONLY_INLINE_VALUE_FLAGS.has(name)) {
        // `--column[=<style>]` and `--color[=<when>]` accept an optional `=` value and never consume the next word.
      } else if (GIT_TAG_READ_ONLY_FLAGS.has(name)) {
        if (equals !== -1) return false;
      } else {
        return false;
      }
    } else if (arg.startsWith("-") && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        const ch = arg[k];
        if (ch === "l" || ch === "v" || ch === "h") {
          hasReadOnlyMode = true;
        } else if (ch === "i") {
          continue;
        } else if (ch === "n") {
          // `-n[<num>]` consumes the rest of the word as an integer line count (if present).
          const rest = arg.slice(k + 1);
          if (rest !== "" && !/^\d+$/.test(rest)) return false;
          break;
        } else {
          return false;
        }
      }
    }
  }
  return hasReadOnlyMode;
}

/**
 * Whether `words` is a strictly read-only `gh api` GET command.
 * Under `xargs` (`appended`), only a single replace-only `xargs` (`xargsReplaceOnly`) is allowed,
 * payload/field flags (`-f`/`-F`/`--field`/`--raw-field`/`--input`) are always refused, and any
 * `${xargs}` placeholder may appear only inside a single non-`graphql` endpoint argument after a
 * non-`-` literal prefix (never in flags, flag values, or at the start of an argument).
 * Outside `xargs`, `-f`/`-F`/`--field`/`--raw-field` are allowed only when an explicit `-X GET`
 * or `--method GET` is present (and every `-X`/`--method` is `GET`).
 */
function isReadOnlyGhApi(words, { appended = false, xargsReplaceOnly = false } = {}) {
  if (appended && !xargsReplaceOnly) return false;
  if (words.some((word) => MERGE_ENDPOINT.test(word) || MERGE_MUTATIONS.test(word))) return false;
  const { path: [group], next, repo, other } = ghSubcommands(words, 1);
  if (group !== "api" || other !== undefined || repo !== undefined) return false;
  const args = words.slice(next);
  const positionals = [];
  let hasGetMethod = false;
  let hasFields = false;
  let hasHelp = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      for (let k = i + 1; k < args.length; k += 1) positionals.push(args[k]);
      break;
    }
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const name = equals === -1 ? arg : arg.slice(0, equals);
      const inline = equals === -1 ? undefined : arg.slice(equals + 1);
      if (name === "--method") {
        const value = equals === -1 ? args[++i] : inline;
        if (value === undefined || expands(value) || value.toUpperCase() !== "GET") return false;
        hasGetMethod = true;
      } else if (GH_API_FIELD_FLAGS.has(name)) {
        const value = equals === -1 ? args[++i] : inline;
        if (appended || value === undefined || expands(value) || (equals === -1 && canGlobDash(value))) return false;
        hasFields = true;
      } else if (name === "--input") {
        return false;
      } else if (GH_API_VALUE_FLAGS.has(name)) {
        const value = equals === -1 ? args[++i] : inline;
        if (value === undefined || expands(value)) return false;
        if (equals === -1 && (GH_API_STRICT_VALUE_FLAGS.has(name) ? GLOB.test(value) : canGlobDash(value))) return false;
      } else if (GH_API_BOOL_FLAGS.has(name)) {
        if (inline !== undefined && !PFLAG_BOOL_VALUE.test(inline)) return false;
        if (name === "--help") hasHelp = true;
      } else {
        return false;
      }
    } else if (arg.startsWith("-") && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        const ch = arg[k];
        if (GH_API_SHORT_BOOL_FLAGS.has(ch)) {
          if (ch === "h") hasHelp = true;
          continue;
        }
        const rest = arg.slice(k + 1);
        const separate = k + 1 === arg.length;
        const value = separate ? args[++i] : rest.length > 1 && rest.startsWith("=") ? rest.slice(1) : rest;
        if (ch === "X") {
          if (value === undefined || expands(value) || value.toUpperCase() !== "GET") return false;
          hasGetMethod = true;
          break;
        }
        if (GH_API_SHORT_FIELD_FLAGS.has(ch)) {
          if (appended || value === undefined || expands(value) || (separate && canGlobDash(value))) return false;
          hasFields = true;
          break;
        }
        if (GH_API_SHORT_VALUE_FLAGS.has(ch)) {
          if (value === undefined || expands(value)) return false;
          if (separate && (ch === "p" ? GLOB.test(value) : canGlobDash(value))) return false;
          break;
        }
        return false;
      }
    } else {
      positionals.push(arg);
    }
  }
  if (hasFields && !hasGetMethod) return false;
  if (positionals.length === 0) return hasHelp;
  if (positionals.length !== 1) return false;
  const [endpoint] = positionals;
  if (endpoint === "" || endpoint.startsWith("-") || GLOB.test(endpoint[0])) return false;
  if (appended) {
    if (endpoint.startsWith(XARGS_PLACEHOLDER)) return false;
    if (expands(endpoint.replaceAll(XARGS_PLACEHOLDER, ""))) return false;
  } else if (expands(endpoint)) {
    return false;
  }
  if (/^\/?graphql(?:$|[/?#])/i.test(endpoint)) return false;
  return true;
}

/**
 * Whether `words`, a command other than `gh pr merge`, may push a new head or change which pull
 * request or repository a merge without a selector picks: anything but a read-only git or gh
 * command, and any command whose name the shell fills in.
 */
function mayMoveHead(words, appended, xargsReplaceOnly = false) {
  if (expands(words[0])) return true;
  if (runs(words[0], "git")) {
    let i = 1;
    while (i < words.length && words[i].startsWith("-")) {
      if (words[i] === "--" || unsure(words[i])) return true;
      if (GIT_VALUE_OPTIONS.has(words[i])) {
        if (words[i + 1] === undefined || unsure(words[i + 1])) return true;
        i += 2;
      } else i += 1;
    }
    // xargs may add the subcommand itself.
    if (words[i] === undefined) return appended;
    if (words[i] === "tag") return !isReadOnlyGitTag(words.slice(i + 1), appended);
    return !GIT_READ_ONLY.has(words[i]);
  }
  if (!runs(words[0], "gh")) return false;
  const { path: [first] } = ghSubcommands(words, 1);
  if (first === undefined) return appended;
  if (first === "api") return !isReadOnlyGhApi(words, { appended, xargsReplaceOnly });
  const { path: [group, subcommand], other } = ghSubcommands(words, 2);
  return other !== undefined || !(GH_READ_ONLY[group] ?? []).includes(subcommand);
}

/** Whether `args` for a `gh pr` subcommand use only allowed literal flags and have no shell expansions. */
function hasOnlyAllowedGhFlags(args, boolFlags, valueFlags, shortValueFlags) {
  if (args.some(expands)) return false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const name = equals === -1 ? arg : arg.slice(0, equals);
      if (valueFlags.has(name)) {
        if (equals === -1) i += 1;
      } else if (!boolFlags.has(name)) return false;
    } else if (arg.startsWith("-") && arg.length > 1) {
      for (let k = 1; k < arg.length; k += 1) {
        if (shortValueFlags.has(arg[k])) {
          // pflag attaches any remaining characters (including `=`) as this flag's value,
          // so only a bare short flag at the end of the word consumes the next argument.
          if (k + 1 === arg.length) i += 1;
          break;
        }
        return false;
      }
    }
  }
  return true;
}

/**
 * Whether `words` is in the strict pre-merge allowlist: a command whose effect on the pull request
 * is caught by `--match-head-commit` (or harmless PR metadata edits) and that cannot change the
 * base branch or which repository `gh` resolves. Any xargs-appended, globbed, or shell-filled
 * command stays refused.
 */
function isPreMergeAllowed(words, appended) {
  if (appended || words.length === 0 || unsure(words[0])) return false;
  const name = basename(words[0]).toLowerCase();
  if (name === "git") {
    let i = 1;
    while (i < words.length && words[i].startsWith("-")) {
      if (words[i] === "--" || expands(words[i])) return false;
      if (GIT_VALUE_OPTIONS.has(words[i])) {
        if (words[i + 1] === undefined || expands(words[i + 1])) return false;
        i += 2;
      } else i += 1;
    }
    return words[i] !== undefined && PRE_MERGE_GIT.has(words[i]);
  }
  if (name !== "gh") return false;
  const { path: [group, subcommand], next, repo, other } = ghSubcommands(words, 2);
  if (other !== undefined || group !== "pr" || (repo !== undefined && expands(repo))) return false;
  const args = words.slice(next);
  if (subcommand === "update-branch") {
    return hasOnlyAllowedGhFlags(args, GH_PR_UPDATE_BRANCH_FLAGS, GH_PR_UPDATE_BRANCH_VALUE_FLAGS, GH_PR_UPDATE_BRANCH_SHORT_VALUE_FLAGS);
  }
  if (subcommand === "edit") {
    return hasOnlyAllowedGhFlags(args, GH_PR_EDIT_FLAGS, GH_PR_EDIT_VALUE_FLAGS, GH_PR_EDIT_SHORT_VALUE_FLAGS);
  }
  return false;
}

/**
 * Whether `words` is a `gh pr ready` command (excluding `--undo`, which converts back to draft),
 * kept out of `isPreMergeAllowed` (dotfiles-756) so it gets a targeted refusal explaining the
 * pre-command draft check and `ready_for_review` checks instead of the generic head-mover message.
 */
function isGhPrReady(words, appended) {
  if (appended || words.length === 0 || unsure(words[0])) return false;
  if (basename(words[0]).toLowerCase() !== "gh") return false;
  const { path: [group, subcommand], next, other } = ghSubcommands(words, 2);
  if (other !== undefined || group !== "pr" || subcommand !== "ready") return false;
  for (let i = next; i < words.length; i += 1) {
    const arg = words[i];
    if (arg === "--") break;
    if (arg === "--undo" || arg.startsWith("--undo=")) return false;
  }
  return true;
}

/** Whether parsed `merge` names its pull request by number or URL and literally pins --match-head-commit. */
function isPinnedExplicitMerge(merge) {
  return merge.unresolved === undefined
    && merge.unknown === undefined
    && typeof merge.matchHead === "string" && merge.matchHead !== ""
    && typeof merge.selector === "string" && (PR_NUMBER.test(merge.selector) || PR_URL.test(merge.selector));
}

const isApiMerge = (words, source) =>
  words.some((word) => MERGE_ENDPOINT.test(word) || MERGE_MUTATIONS.test(word))
  || (words.includes("api") && MERGE_MUTATIONS.test(source));

/**
 * Whether parsed `gh pr merge` options strictly disable auto-merge without merging: no unresolved
 * expansions or globs, no unknown options, no `--admin`, `--disable-auto` enabled, and no `--auto`.
 */
const isDisableAutoOnly = (merge) =>
  merge.unresolved === undefined && merge.unknown === undefined && !merge.admin && merge.disableAuto && !merge.auto;

/**
 * Checks gh command `words` (after `findMergeViolation` has already checked `isApiMerge`).
 * Returns why it must not run, or undefined. A `gh pr merge` that passes the checks on its words
 * is added to `merges` with a `check()` that queries GitHub, so the caller can first see the rest
 * of the command; a literal, non-`--admin` `--disable-auto` without `--auto` is skipped so it can
 * chain with git/gh mutations while still counting as a mover alongside any real `gh pr merge`.
 */
function ghCommand(words, dir, query, state, merges, context) {
  const fail = (reason) => `${quoted(words)}: ${reason}`;
  const { path: [group, subcommand], next, repo, other } = ghSubcommands(words, 2);
  if (group !== undefined && unsure(group)) return fail(`the shell fills in the gh subcommand \`${group}\`, so the guard cannot see whether it merges.`);
  if (other !== undefined && words.includes("pr") && words.includes("merge")) {
    return fail(`the guard cannot tell how gh reads \`${other}\` before the subcommand. Write options after it: \`gh pr merge <number> --squash -R OWNER/REPO\`.`);
  }
  if (group !== "pr") return undefined;
  if (subcommand !== undefined && unsure(subcommand)) return fail(`the shell fills in the gh pr subcommand \`${subcommand}\`, so the guard cannot see whether it merges.`);
  if (subcommand !== "merge") return undefined;
  if (repo !== undefined && expands(repo)) return fail(`the shell fills in the repository \`${repo}\`. Write it out literally.`);
  const merge = parseMerge(words.slice(next), repo);
  if (isDisableAutoOnly(merge)) return undefined;
  merges.push({
    words,
    merge,
    ...context,
    check: () => {
      try {
        const reason = judgeMerge(merge, words, next, dir, query, state);
        return reason && fail(reason);
      } catch (error) {
        if (error instanceof Refusal) return fail(`${error.message} The guard refuses a merge it cannot check; try again, and if gh keeps failing, report it.`);
        throw error;
      }
    },
  });
  return undefined;
}

/**
 * Returns why `command` run from `cwd` must not run, or undefined when it may. `run(dir, args,
 * timeoutMs)` runs gh in `dir` and returns { code, stdout, stderr }; it throws when gh cannot run
 * or times out. A script nested too deeply to check is refused.
 */
export function findMergeViolation(command, cwd, run, { budgetMs = BUDGET_MS, runBoard: boardRunner } = {}) {
  const deadline = Date.now() + budgetMs;
  const query = makeQuery(run, deadline);
  const effectiveBoard = boardRunner !== undefined ? boardRunner : (run === runGh ? runBoard : undefined);
  // gh reads GH_REPO and GH_HOST from the environment; the guard does not track their values.
  // GIT_DIR and GIT_WORK_TREE change the repository and branch gh resolves a pull request from.
  const env = { source: command, setsHost: /\bGH_HOST\b/.test(command), setsRepo: /\bGH_REPO\b/.test(command),
    setsGitDir: /\bGIT_(?:DIR|WORK_TREE)\b/.test(command), boardRunner: effectiveBoard, deadline };
  const merges = [];
  const movers = [];
  const violation = visitCommands(command, cwd, (words, dir, { appended, xargsReplaceOnly, opaque, remote, topLevel, piped, background }) => {
    if (opaque) {
      return `${quoted(words)}: xargs runs the words it reads as a command or script the guard cannot see, so it may merge a pull request. `
        + 'Write the command out literally, pass each item as an argument (`xargs -I{} sh -c \'… "$1" …\' _ {}`), or loop with `while read`.';
    }
    const before = merges.length;
    // macOS volumes ignore case, so GH and Gh run gh too, and a glob such as [g]h can name it.
    const name = basename(words[0]).toLowerCase();
    const isGh = name === "gh" || (GLOB.test(name) && globMatches(name, "gh"));
    if (isGh && isApiMerge(words, env.source)) {
      return `${quoted(words)}: it merges a pull request through the API, which skips the guard's checks. Use \`gh pr merge <number>\` instead.`;
    }
    // The words xargs adds can be the subcommand, the pull request or any option, such as --admin;
    // after a read-only subcommand they only change what it reads, and a single replace-only xargs
    // (`-I`, standalone `-i`, `--replace`) can only substitute within existing words of a strictly
    // read-only `gh api` GET call.
    if (isGh && appended) {
      const { path: [group, subcommand], other } = ghSubcommands(words, 2);
      const readOnlySubcommand = other === undefined && (GH_READ_ONLY[group] ?? []).includes(subcommand);
      if (!readOnlySubcommand && !isReadOnlyGhApi(words, { appended, xargsReplaceOnly })) {
        return `${quoted(words)}: xargs adds arguments the guard cannot see, so it cannot tell whether this gh command merges a pull request. `
          + "Write the gh command out literally, such as `gh pr merge <number>`.";
      }
    }
    let reason;
    if (isGh) reason = ghCommand(words, dir, query, { ...env, remote }, merges, { topLevel, piped, background });
    else if (expands(words[0]) && ((words.includes("pr") && words.includes("merge")) || words.some((word) => MERGE_ENDPOINT.test(word) || MERGE_MUTATIONS.test(word)))) {
      reason = `${quoted(words)}: the shell fills in the command name \`${words[0]}\`, so the guard cannot see whether it merges a pull request. Run \`gh\` by name.`;
    }
    if (reason === undefined && merges.length === before && mayMoveHead(words, appended, xargsReplaceOnly)) {
      movers.push({ words, appended, piped, background, afterMerge: merges.length > 0 });
    }
    return reason;
  }, TOO_DEEP);
  if (violation || merges.length === 0) return violation;
  // The hook runs once, before the whole command, so it checks every merge before any of it runs.
  if (merges.length > 1) {
    return `${quoted(merges[1].words)}: the same command runs another \`gh pr merge\`, and the first merge can change what the second one merges. `
      + "Merge each pull request in its own Bash call.";
  }
  const [entry] = merges;
  const pinnedExplicit = isPinnedExplicitMerge(entry.merge);
  for (const mover of movers) {
    if (mover.afterMerge && entry.topLevel && !entry.piped && !entry.background && !mover.background) {
      continue;
    }
    if (entry.piped || entry.background || mover.piped || mover.background) {
      return `${quoted(entry.words)}: the same command also runs ${quoted(mover.words)} in a pipeline or background job, which may push a new head or change which pull request gh merges. `
        + "Run that command in its own Bash call, or chain it sequentially in an `&&` or `;` list.";
    }
    if (mover.afterMerge) {
      return `${quoted(entry.words)}: the same command also runs ${quoted(mover.words)} while the merge is inside a loop, function or group whose run order the guard cannot verify, so it may push a new head or change which pull request gh merges. `
        + "Run that command in its own Bash call, or chain it after a top-level merge in an `&&` or `;` list.";
    }
    if (pinnedExplicit && isPreMergeAllowed(mover.words, mover.appended)) continue;
    if (isGhPrReady(mover.words, mover.appended)) {
      return `${quoted(entry.words)}: the same command also runs ${quoted(mover.words)}. `
        + "The guard checks PR state before the command runs (refusing drafts), and `gh pr ready` can fire `ready_for_review` checks not caught by `--match-head-commit`. "
        + "Run `gh pr ready` in its own shell call first, confirm checks pass, then merge in a separate call.";
    }
    return `${quoted(entry.words)}: the same command also runs ${quoted(mover.words)}, which may push a new head or change which pull request gh merges. `
      + "The guard checks the pull request once, before the whole command runs, so it would read one head's checks and merge another. "
      + "Run that command in its own Bash call, wait for the head's checks to pass, then merge in a separate call.";
  }
  return entry.check();
}

const MCP_MERGE_TOOLS = new Set(["mcp__t3-code__pull_request_merge", "mcp_t3-code_pull_request_merge"]);
const T3_PROXY_TOOLS = new Set(["mcp_t3-code_tool_call", "mcp__t3-code__tool_call"]);
const MAX_T3_PROXY_DEPTH = 4;
const MCP_REPO = /^(?:[^/\s]+\/)?[^/\s]+\/[^/\s]+$/;

function parseMcpEnvelopeObject(rawArgs) {
  if (typeof rawArgs === "string") {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      return null;
    }
    return null;
  }
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) return rawArgs;
  return null;
}

function parseMcpObjectArg(rawArgs, onMalformed) {
  if (rawArgs === undefined) return {};
  const parsed = parseMcpEnvelopeObject(rawArgs);
  if (parsed !== null) return parsed;
  if (onMalformed === "fail-closed") return false;
  if (onMalformed === "empty") return {};
  return null;
}

function unwrapT3ProxyArgs(rawProxyArgs, targetTool, directTools, onMalformed) {
  let current = rawProxyArgs;
  for (let depth = 0; depth < MAX_T3_PROXY_DEPTH; depth += 1) {
    const proxyObj = parseMcpEnvelopeObject(current);
    if (proxyObj === null) {
      return onMalformed === "fail-closed" ? false : null;
    }
    const rawName = proxyObj.name;
    if (typeof rawName !== "string" || rawName.trim() === "") {
      return onMalformed === "fail-closed" ? false : null;
    }
    const proxiedName = rawName.trim();
    const rawInnerArgs = proxyObj.arguments !== undefined ? proxyObj.arguments : proxyObj.Arguments;
    if (proxiedName === "tool_call" || T3_PROXY_TOOLS.has(proxiedName)) {
      current = rawInnerArgs;
      continue;
    }
    if (proxiedName === targetTool || directTools.has(proxiedName)) {
      return parseMcpObjectArg(rawInnerArgs, onMalformed);
    }
    return null;
  }
  return onMalformed === "fail-closed" ? false : null;
}

/**
 * Resolves the argument object for a targeted MCP tool (`server`, `tool`), unwrapping direct tool
 * names, Antigravity's `call_mcp_tool` wrapper, and T3 Code's deferred `tool_call` proxy (both
 * direct and nested inside `call_mcp_tool`, with object or JSON-string arguments).
 *
 * Returns the argument object when targeting `(server, tool)`, `null` for unrelated tools (or on
 * malformed arguments when `onMalformed === "skip"`), or `false` when `onMalformed === "fail-closed"`
 * and the envelope, proxy, or target arguments are malformed.
 */
export function resolveMcpToolInput(
  toolName,
  rawArgs,
  server,
  tool,
  directTools,
  { onMalformed = "skip" } = {},
) {
  if (typeof toolName !== "string" || !toolName) return null;

  if (toolName === "call_mcp_tool") {
    const envelope = parseMcpEnvelopeObject(rawArgs);
    if (envelope === null) {
      return onMalformed === "fail-closed" ? false : null;
    }
    const rawServer = envelope.ServerName !== undefined ? envelope.ServerName : envelope.serverName;
    if (typeof rawServer !== "string" || rawServer.trim() === "") {
      return onMalformed === "fail-closed" ? false : null;
    }
    const serverName = rawServer.trim();
    if (serverName !== server) return null;
    const rawTool = envelope.ToolName !== undefined ? envelope.ToolName : envelope.toolName;
    if (typeof rawTool !== "string" || rawTool.trim() === "") {
      return onMalformed === "fail-closed" ? false : null;
    }
    const mcpToolName = rawTool.trim();
    const innerRaw = envelope.Arguments !== undefined ? envelope.Arguments : envelope.arguments;
    if (server === "t3-code" && (mcpToolName === "tool_call" || T3_PROXY_TOOLS.has(mcpToolName))) {
      return unwrapT3ProxyArgs(innerRaw, tool, directTools, onMalformed);
    }
    if (mcpToolName === tool || directTools.has(mcpToolName)) {
      return parseMcpObjectArg(innerRaw, onMalformed);
    }
    return null;
  }

  if (server === "t3-code" && T3_PROXY_TOOLS.has(toolName)) {
    return unwrapT3ProxyArgs(rawArgs, tool, directTools, onMalformed);
  }

  if (directTools.has(toolName)) {
    return parseMcpObjectArg(rawArgs, onMalformed);
  }

  return null;
}

/**
 * Extracts the T3 `pull_request_merge` argument object from a direct, deferred `tool_call`, or
 * `call_mcp_tool` invocation. Returns `null` for unrelated tool calls, or `false` on malformed
 * envelope/proxy/merge arguments so the fail-closed merge guard refuses them.
 */
export function extractMcpPrMergeInput(toolName, toolInput) {
  return resolveMcpToolInput(toolName, toolInput, "t3-code", "pull_request_merge", MCP_MERGE_TOOLS, {
    onMalformed: "fail-closed",
  });
}

function isMcpMergeOrProxyTool(toolName) {
  return MCP_MERGE_TOOLS.has(toolName) || T3_PROXY_TOOLS.has(toolName) || toolName === "call_mcp_tool";
}

/**
 * Returns why a T3 MCP `pull_request_merge` call with `toolInput` from `cwd` must not run, or
 * undefined when it may. Reuses the exact same GitHub check, billing-skipped fallback,
 * missing-CI, draft, behind/dirty, and head-pin verification as `findMergeViolation`.
 */
export function findMcpMergeViolation(toolInput, cwd, run, { budgetMs = BUDGET_MS, runBoard: boardRunner } = {}) {
  const fail = (reason) => `pull_request_merge: ${reason}`;
  if (toolInput === null || typeof toolInput !== "object" || Array.isArray(toolInput)) {
    return fail("arguments are not an object, so the guard cannot check this merge.");
  }
  if (toolInput.stack !== undefined && toolInput.stack !== false) {
    return fail("stack=true merges multiple pull requests at once, including lower stack layers the guard cannot check. Merge each pull request individually with stack omitted or false.");
  }
  if (toolInput.auto !== undefined && typeof toolInput.auto !== "boolean") {
    return fail(`invalid auto value \`${String(toolInput.auto)}\`, so the guard cannot check this merge.`);
  }
  const auto = toolInput.auto === true;
  let selector;
  if (toolInput.number !== undefined && toolInput.number !== null && toolInput.number !== "") {
    if (typeof toolInput.number === "number" && Number.isInteger(toolInput.number) && toolInput.number > 0) {
      selector = String(toolInput.number);
    } else if (typeof toolInput.number === "string" && /^[1-9]\d*$/.test(toolInput.number.trim())) {
      selector = toolInput.number.trim();
    } else {
      return fail(`invalid pull request number \`${String(toolInput.number)}\`, so the guard cannot check this merge.`);
    }
  }
  let repo;
  if (toolInput.repository !== undefined && toolInput.repository !== null && toolInput.repository !== "") {
    if (typeof toolInput.repository !== "string" || toolInput.repository.startsWith("-") || !MCP_REPO.test(toolInput.repository)) {
      return fail(`invalid repository \`${String(toolInput.repository)}\`, so the guard cannot check this merge.`);
    }
    repo = toolInput.repository;
  }
  let matchHead;
  if (toolInput.expectedHeadSha !== undefined && toolInput.expectedHeadSha !== null && toolInput.expectedHeadSha !== "") {
    if (typeof toolInput.expectedHeadSha !== "string") {
      return fail("invalid expectedHeadSha, so the guard cannot check this merge.");
    }
    matchHead = toolInput.expectedHeadSha;
  }
  if (toolInput.environmentId !== undefined && toolInput.environmentId !== null && toolInput.environmentId !== "") {
    if (typeof toolInput.environmentId !== "string") {
      return fail("invalid environmentId, so the guard cannot check this merge.");
    }
    if (toolInput.environmentId.trim() !== "" && (repo === undefined || selector === undefined)) {
      return fail("environmentId targets another environment whose repository and branch the guard cannot read locally. Pass both repository and number explicitly.");
    }
  }
  const where = typeof cwd === "string" && cwd ? cwd : process.cwd();
  const deadline = Date.now() + budgetMs;
  const query = makeQuery(run, deadline);
  const effectiveBoard = boardRunner !== undefined ? boardRunner : (run === runGh ? runBoard : undefined);
  try {
    const reason = judgePullRequest(
      {
        selector,
        repo,
        auto,
        autoLabel: "`auto: true`",
        matchHead,
        formatShortPin: (pr, head) =>
          `expectedHeadSha ${matchHead} is a short SHA of ${pr}'s head commit; use the full 40-character SHA: rerun with expectedHeadSha "${head}".`,
        formatStalePin: (pr, head) =>
          `expectedHeadSha ${matchHead} is not ${pr}'s head commit ${head}. Wait for that commit's checks to pass, then rerun with expectedHeadSha "${head}".`,
        formatMissingPin: (pr, head, _url, autoWhy) =>
          `the checks passed on ${pr}'s head commit ${head}.${autoWhy ? ` ${autoWhy}.` : ""} Pin the merge to that commit by passing expectedHeadSha "${head}", so GitHub refuses it if the head moves.`,
        formatBehind: (pr, base, url, suggestAuto, autoWhy) => {
          const update = `${pr} is behind ${base}.${autoWhy ? ` ${autoWhy}.` : ""} Update it first (\`gh pr update-branch ${url}\`)`;
          if (autoWhy) {
            return `${update}, then wait for its checks to pass. Watch the pull request (\`watch_pull_request\` in T3) instead of polling, and merge once checks pass.`;
          }
          return suggestAuto
            ? `${update}, then rerun this merge with auto=true and watch the pull request; GitHub merges it once ${base}'s required checks pass.`
            : `${update}, then wait for its checks to pass.`;
        },
      },
      where,
      query,
      { boardRunner: effectiveBoard, deadline },
    );
    return reason && fail(reason);
  } catch (error) {
    if (error instanceof Refusal) return fail(`${error.message} The guard refuses a merge it cannot check; try again, and if gh keeps failing, report it.`);
    throw error;
  }
}

export function runBoard(dir, args, timeout = BOARD_CALL_TIMEOUT_MS, { boardBin, env = process.env } = {}) {
  if (env.AGENT_BOARD_HOOKS === "off") return null;
  const bin = boardBin ?? env.BOARD_BIN ?? join(homedir(), ".cargo/bin/board");
  if (!bin || !existsSync(bin)) return null;
  const result = spawnSync(bin, args, {
    cwd: typeof dir === "string" && dir && existsSync(dir) ? dir : undefined,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
    env: { ...env, NO_COLOR: "1" },
  });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`board was stopped by ${result.signal}, after the ${timeout} ms limit`);
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

export function runGh(dir, args, timeout) {
  const result = spawnSync("gh", args, {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
    env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
  });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`gh was stopped by ${result.signal}, after the ${timeout} ms limit`);
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

if (import.meta.main) {
  let violation;
  try {
    const input = JSON.parse(readFileSync(0, "utf8"));
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("stdin hook payload is not a JSON object");
    }
    const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
    const toolName = input?.tool_name;
    if (isMcpMergeOrProxyTool(toolName)) {
      const mcpInput = extractMcpPrMergeInput(toolName, input?.tool_input);
      if (mcpInput !== null) {
        violation = findMcpMergeViolation(mcpInput, cwd, runGh);
      }
    } else {
      const command = input?.tool_input?.command;
      // A cheap prefilter. Without line continuations, quotes and backslashes, g\<newline>h,
      // m"erge" / m\erge and x"a"rgs read as gh / merge / xargs; a command the shell fills in has
      // $, ` or {, one that a glob names, as in [g]h, has * ? or [, and xargs may run an opaque
      // command or script without naming gh or merge; the parser refuses them when it checks the
      // command.
      if (typeof command === "string" && /merge|gh|xargs|[$`*?[{]/i.test(command.replace(/\\\r?\n/g, "").replace(/["'\\]/g, ""))) {
        violation = findMergeViolation(command, cwd, runGh);
      }
    }
  } catch (error) {
    // A crash would be a non-blocking hook error and let the merge through, so it blocks instead.
    violation = `the guard failed (${error.message}), so it cannot check this command.`;
  }
  if (violation) {
    process.stderr.write(`Blocked by the guard-pr-merge hook: ${violation}\n`);
    process.exit(2);
  }
}
