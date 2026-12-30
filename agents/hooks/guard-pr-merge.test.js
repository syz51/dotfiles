import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkMainMergeLease,
  circleciRunsOnPullRequests,
  classifyChecks,
  extractMcpPrMergeInput,
  findMcpMergeViolation,
  findMergeViolation,
  parseMerge,
  runBoard,
  runGh,
  runsOnEveryPullRequest,
} from "./guard-pr-merge.js";
import { globMatches } from "./shell.js";

const HOOK = join(import.meta.dir, "guard-pr-merge.js");

const run = (name, status, conclusion, extra = {}) => ({ __typename: "CheckRun", workflowName: "Checks", name, status, conclusion, ...extra });
const context = (name, state) => ({ __typename: "StatusContext", context: name, state });
const PASSING = [run("Portable tests", "COMPLETED", "SUCCESS")];
const VIEW = { number: 12, url: "https://github.com/o/r/pull/12", state: "OPEN", isDraft: false, mergeStateStatus: "CLEAN", baseRefName: "main", headRefOid: "abc123", statusCheckRollup: PASSING };
const HEAD = VIEW.headRefOid;
const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
const NOT_FOUND = { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
const PROTECTED = { protection: { enabled: true, required_status_checks: { enforcement_level: "everyone", contexts: ["Portable tests"], checks: [] } } };
const WORKFLOWS = { total_count: 1, workflows: [{ path: ".github/workflows/checks.yml", state: "active" }] };

// Actions jobs as the rollup and the GraphQL answer show them. GitHub records a job it never
// started for billing as a failed run with no steps and one failure-level annotation on .github.
// It adds notices on .github to a job on a migrating runner label, such as ubuntu-latest.
const BILLING_TEXT = "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings";
const BUDGET_BILLING_TEXT = "The job was not started because an Actions budget is preventing further use.";
const job = (name, id, conclusion = "FAILURE") => run(name, "COMPLETED", conclusion, { workflowName: "Checks", detailsUrl: `https://github.com/o/r/actions/runs/7/job/${id}` });
const graphRun = (id, steps, annotations) => ({ databaseId: id, steps: { totalCount: steps }, annotations: { totalCount: annotations.length, nodes: annotations } });
const BILLING = { path: ".github", message: BILLING_TEXT, annotationLevel: "FAILURE" };
const BUDGET_BILLING = { path: ".github", message: BUDGET_BILLING_TEXT, annotationLevel: "FAILURE" };
const NOTICE = { path: ".github", message: "The ubuntu-latest label will migrate to Ubuntu 26 beginning October 19, 2026.", annotationLevel: "NOTICE" };
const billingRun = (id, ...others) => graphRun(id, 0, [BILLING, ...others]);
const budgetBillingRun = (id, ...others) => graphRun(id, 0, [BUDGET_BILLING, ...others]);
const graph = (runs, slug = "github-actions") => ({ data: { repository: { object: { checkSuites: { nodes: [{ app: { slug: "vercel" }, checkRuns: { nodes: [] } }, { app: { slug }, checkRuns: { nodes: runs } }] } } } } });

// The answer to the guard's GraphQL query for the CI configuration: `files` and `baseFiles` map
// each name in .github/workflows at the head commit and on the base branch to its text (an
// object: the entry itself), and `circleci` is false/null, true (an ungated config), YAML text,
// or the GraphQL blob object itself.
const CIRCLECI_DEFAULT = "version: 2.1\nworkflows:\n  build:\n    jobs: [test]\n";
const CIRCLECI_FALLBACK = [
  "version: 2.1",
  "parameters:",
  "  run-fallback:",
  "    type: boolean",
  "    default: false",
  "workflows:",
  "  github-fallback:",
  "    when: << pipeline.parameters.run-fallback >>",
  "    jobs: [ci-check]",
  "",
].join("\n");
const circleCiBlob = (circleci) => {
  if (circleci === false || circleci === null || circleci === undefined) return null;
  if (circleci === true) return { text: CIRCLECI_DEFAULT, isTruncated: false };
  if (typeof circleci === "string") return { text: circleci, isTruncated: false };
  return circleci;
};
const tree = (files) => (Object.keys(files).length === 0 ? null : { entries: Object.entries(files).map(([name, text]) =>
  (typeof text === "object" ? { name, ...text } : { name, type: "blob", object: { text, isTruncated: false } })) });
const ciFiles = ({ files = {}, baseFiles = {}, circleci = false, head = HEAD } = {}) => ({ data: { repository: {
  head: head === null ? null : { oid: head }, workflows: tree(files), baseWorkflows: tree(baseFiles),
  circleci: circleCiBlob(circleci) } } });
const isCiQuery = (args) => args.some((arg) => arg.startsWith("query=") && arg.includes("workflows: object"));
const PR_WORKFLOW = "name: Checks\non: [push, pull_request]\njobs: {}\n";

// A stubbed gh. `view` overrides the pull request fields; `branch`, `rules`, `workflows`, `ci`
// (ciFiles' options, or a function returning gh's result), `actionsRuns` (the Actions runs REST
// answer, or a function), `compare` (the base-ancestry compare REST answer, or a function), and
// `graphql` (the failed-jobs query) are the API answers (undefined: none). `calls` records
// { dir, args } for each call.
function fakeGh({ view = {}, branch, rules, workflows, ci, actionsRuns, compare, graphql, calls = [] } = {}) {
  return (dir, args) => {
    calls.push({ dir, args });
    if (args[0] === "pr") return ok({ ...VIEW, ...view });
    const path = args[3];
    if (path === "graphql" && isCiQuery(args)) return typeof ci === "function" ? ci() : ok(ciFiles({ head: view.headRefOid ?? HEAD, ...ci }));
    if (path === "graphql") {
      if (graphql === undefined) throw new Error("unexpected GraphQL call");
      return typeof graphql === "function" ? graphql() : ok(graphql);
    }
    if (path.includes("/compare/")) {
      if (typeof compare === "function") return compare(path, args);
      return ok(compare ?? { ahead_by: 0, behind_by: 0, status: "identical" });
    }
    if (path.includes("/rules/branches/")) {
      if (typeof rules === "function") return rules(path, args);
      return rules === undefined ? ok([]) : ok(rules);
    }
    if (path.includes("/branches/")) {
      if (typeof branch === "function") return branch(path, args);
      return ok(branch ?? { protection: { enabled: false } });
    }
    if (path.includes("/actions/workflows")) return workflows === undefined ? ok({ total_count: 0, workflows: [] }) : ok(workflows);
    if (path.includes("/actions/runs")) {
      if (typeof actionsRuns === "function") return actionsRuns();
      return ok(actionsRuns ?? { total_count: 0, workflow_runs: [] });
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
}

const verdict = (command, options = {}, cwd = "/repo") => findMergeViolation(command, cwd, fakeGh(options));
// A merge that passes must pin the head commit the guard judged (dotfiles-290). The cases that test
// something else pin it with this, after the first " merge".
const pinned = (command) => command.replace(" merge", ` merge --match-head-commit ${HEAD}`);

describe("refuses", () => {
  test.each([
    ["gh pr merge 12 --admin", {}, "--admin bypasses"],
    ["gh pr merge 12 --squash --admin=true", {}, "--admin bypasses"],
    // a short value flag with trailing `=` keeps `=` as its value in pflag and does not swallow the next word (dotfiles-874)
    ["gh pr merge 12 -t= --admin", {}, "--admin bypasses"],
    ["gh pr merge 12 -b= --admin", {}, "--admin bypasses"],
    ["gh pr merge 12 -R= --admin", {}, "--admin bypasses"],
    ["gh pr merge 12 -sdR= --admin", {}, "--admin bypasses"],
    ["gh pr merge 12 -A= --admin", {}, "--admin bypasses"],
    ["gh pr merge 12 -F= --admin", {}, "--admin bypasses"],
    ["gh pr merge 12 -b= --unknown-flag", {}, "does not know the option"],
    ["gh pr merge 12 -t= --unknown-flag", {}, "does not know the option"],
    // env -S puts its words first, so the words after the string are the merge's arguments (dotfiles-339)
    ["env -S 'gh pr' merge 12 -R o/r --admin", {}, "--admin bypasses"],
    ["env -S 'gh pr merge 12 -R o/r' --admin", {}, "--admin bypasses"],
    ["gh pr merge 12 --auto --admin", { branch: PROTECTED }, "--admin bypasses"],
    ["gh pr merge 12", { view: { isDraft: true } }, "is a draft"],
    // without required checks, only an update and a wait help, also for an --auto merge that just got here
    ["gh pr merge 12", { view: { mergeStateStatus: "BEHIND" } }, "is behind main. Update it first (`gh pr update-branch https://github.com/o/r/pull/12`), then wait for its checks to pass."],
    ["gh pr merge 12 --auto --squash", { view: { mergeStateStatus: "BEHIND" } }, "then wait for its checks to pass."],
    // with required checks, the refusal points at auto-merge, so an agent stops re-waiting by hand (dotfiles-282);
    // the update names the URL, so it reaches the pull request that -R chose from any directory
    ["gh pr merge 12 --squash", { view: { mergeStateStatus: "BEHIND" }, branch: PROTECTED }, "Update it first (`gh pr update-branch https://github.com/o/r/pull/12`), then, in a separate command, rerun this merge with --auto and watch the pull request; GitHub merges it once main's required checks pass."],
    ["gh pr merge 12 -R o/r --squash", { view: { mergeStateStatus: "BEHIND" }, rules: [{ type: "required_status_checks" }] }, "`gh pr update-branch https://github.com/o/r/pull/12`), then, in a separate command, rerun this merge with --auto"],
    ["gh pr merge 12", { view: { mergeStateStatus: "DIRTY" } }, "conflicts with main"],
    // a non-COMPLETED run without a conclusion is still running; one with a failing conclusion counts as failed
    ["gh pr merge 12", { view: { statusCheckRollup: [run("Portable tests", "IN_PROGRESS", "")] } }, "still running"],
    ["gh pr merge 12", { view: { statusCheckRollup: [run("Portable tests", "IN_PROGRESS", null)] } }, "still running"],
    ["gh pr merge 12", { view: { statusCheckRollup: [run("Portable tests", "QUEUED", "")] } }, "still running"],
    ["gh pr merge 12", { view: { statusCheckRollup: [run("Portable tests", "IN_PROGRESS", "FAILURE")] } }, "checks failed"],
    ["gh pr merge 12", { view: { statusCheckRollup: [run("Portable tests", "QUEUED", "CANCELLED")] } }, "checks failed"],
    ["gh pr merge 12", { view: { statusCheckRollup: [run("Portable tests", "COMPLETED", "")] } }, "checks failed"],
    ["gh pr merge 12", { view: { statusCheckRollup: [...PASSING, context("ci/x", "PENDING")] } }, "still running"],
    ["gh pr merge 12", { view: { statusCheckRollup: [context("ci/x", "EXPECTED")] } }, "still running"],
    ["gh pr merge 12", { view: { statusCheckRollup: [run("Portable tests", "COMPLETED", "FAILURE")] } }, "checks failed"],
    ["gh pr merge 12", { view: { statusCheckRollup: [run("Portable tests", "COMPLETED", "CANCELLED")] } }, "checks failed"],
    ["gh pr merge 12", { view: { statusCheckRollup: [run("Portable tests", "COMPLETED", "TIMED_OUT")] } }, "checks failed"],
    ["gh pr merge 12", { view: { statusCheckRollup: [run("Portable tests", "COMPLETED", "ACTION_REQUIRED")] } }, "checks failed"],
    ["gh pr merge 12", { view: { statusCheckRollup: [context("ci/x", "FAILURE")] } }, "checks failed"],
    ["gh pr merge 12", { view: { statusCheckRollup: [context("ci/x", "ERROR")] } }, "checks failed"],
    // no check yet from a workflow that runs on every pull request: CI may not have started
    ["gh pr merge 12", { view: { statusCheckRollup: [] }, ci: { files: { "checks.yml": PR_WORKFLOW } } }, 'no check yet from workflow "Checks"'],
    // --auto is a direct merge where the base branch requires no checks
    ["gh pr merge 12 --auto", { view: { statusCheckRollup: [run("Portable tests", "IN_PROGRESS", "")] } }, "still running"],
    ["gh pr merge 12 --auto", { view: { mergeStateStatus: "BLOCKED", statusCheckRollup: [run("t", "IN_PROGRESS", "")] }, branch: { protection: { required_status_checks: { enforcement_level: "off", contexts: ["x"] } } } }, "still running"],
    ["gh pr merge 12 --auto", { view: { isDraft: true, mergeStateStatus: "BLOCKED" }, branch: PROTECTED }, "is a draft"],
    // gh merges at once rather than enabling auto-merge when the pull request can merge now
    ["gh pr merge 12 --auto", { view: { mergeStateStatus: "UNSTABLE", statusCheckRollup: [...PASSING, run("Lint", "COMPLETED", "FAILURE")] }, branch: PROTECTED }, "checks failed"],
    ["gh pr merge 12 --auto", { view: { mergeStateStatus: "CLEAN", statusCheckRollup: [] }, branch: PROTECTED, ci: { files: { "checks.yml": PR_WORKFLOW } } }, "CI may not have started"],
    // the shell fills in the selector, repository, an option or the subcommand
    ["gh pr merge $PR", {}, "the shell fills in `$PR`"],
    ["gh pr merge \"$(gh pr list -q .[0].number)\"", {}, "the shell fills in"],
    ["gh pr merge 12 -R $REPO", {}, "the shell fills in"],
    ["gh pr merge 12 --repo=${REPO}", {}, "the shell fills in"],
    ["gh pr -R $REPO merge 12", {}, "the shell fills in the repository"],
    ["gh pr merge 12 --$OPT", {}, "the shell fills in"],
    ["gh pr $SUB 12", {}, "the gh pr subcommand"],
    ["gh $CMD merge 12", {}, "the gh subcommand"],
    ["$GH pr merge 12", {}, "the command name"],
    ["GH_REPO=o/other gh pr merge 12", {}, "sets GH_REPO"],
    ["export GH_REPO=o/other; gh pr merge 12", {}, "sets GH_REPO"],
    ["GH_HOST=ghe.example gh pr merge 12", {}, "sets GH_HOST"],
    // gh resolves -R against GH_HOST, which the guard's own query does not see
    ["GH_HOST=ghe.example gh pr merge 12 -R o/r", {}, "sets GH_HOST"],
    // an unquoted value the shell fills in can vanish and shift the selector
    ["gh pr merge --body $B 12", {}, "the shell fills in `$B`"],
    ["gh pr merge 12 --subject \"$(date)\"", {}, "the shell fills in"],
    // xargs appends the selector, which the guard cannot see
    ["echo 13 | xargs gh pr merge --squash", {}, "xargs adds arguments"],
    // a push before an unpinned merge moves the head after the guard reads its checks;
    // a post-merge mover passes the mover check, so an unpinned merge still fails on missing pin
    ["git push && gh pr merge 12", {}, "also runs `git push`, which may push a new head"],
    ["git push -u origin feature; gh pr merge 12 --squash", {}, "also runs `git push -u origin feature`"],
    ["gh pr merge 12 && git push", {}, "Pin the merge to that commit"],
    ["git -C /repo push & gh pr merge 12", {}, "also runs `git -C /repo push`"],
    ["bash -c 'git push' && gh pr merge 12", {}, "also runs `git push`"],
    ["GIT push && gh pr merge 12", {}, "also runs `GIT push`"],
    ["$GIT push && gh pr merge 12", {}, "also runs `$GIT push`"],
    ["git $SUB && gh pr merge 12", {}, "also runs `git $SUB`"],
    ["[g]it push && gh pr merge 12", {}, "also runs `[g]it push`"],
    // an alias, even one set with -c, may push: aliases cannot take a read-only subcommand's name
    ["git -c alias.p=push p origin HEAD && gh pr merge 12", {}, "also runs `git -c alias.p=push p origin HEAD`"],
    // a branch or pull request change makes a merge without a selector pick another pull request
    ["gh pr checkout 13 && gh pr merge --squash -d", {}, "also runs `gh pr checkout 13`"],
    ["git switch feature-b && gh pr merge --squash", {}, "also runs `git switch feature-b`"],
    ["git checkout feature-b && gh pr merge", {}, "also runs `git checkout feature-b`"],
    ["gh repo set-default o/other && gh pr merge 12", {}, "also runs `gh repo set-default o/other`"],
    ["gh pr update-branch 12 && gh pr merge 12", {}, "also runs `gh pr update-branch 12`"],
    ["gh api -X PATCH repos/o/r/git/refs/heads/x -f sha=abc; gh pr merge 12", {}, "also runs `gh api -X PATCH"],
    ["gh api repos/o/r/git/refs -f ref=refs/heads/x && gh pr merge 12", {}, "also runs `gh api repos/o/r/git/refs"],
    ["gh pr merge 12 && gh pr merge 13", {}, "runs another `gh pr merge`"],
    // GIT_DIR and GIT_WORK_TREE change the repository gh resolves
    ["GIT_DIR=/other/.git gh pr merge 12", {}, "sets GIT_DIR or GIT_WORK_TREE"],
    // a glob can name gh, its subcommand, or the selector
    ["/opt/homebrew/bin/[g]h pr merge 12 --admin", {}, "--admin bypasses"],
    ["g? pr merge 12 --admin", {}, "--admin bypasses"],
    ["gh pr m[e]rge 12 --admin", {}, "the gh pr subcommand"],
    ["gh p* merge 12", {}, "the gh subcommand"],
    ["gh pr merge 1? --squash", {}, "the shell fills in `1?`"],
    ["noglob gh pr merge 12 --admin", {}, "--admin bypasses"],
    ["nocorrect gh pr merge 12 --admin", {}, "--admin bypasses"],
    // a body the guard cannot read gets a route that works
    ["gh pr merge 12 --body 'Fixes `foo`'", {}, "pass --body-file"],
    // an option the guard does not know could take a value and hide the selector
    ["gh pr merge --new-option 12", {}, "does not know the option"],
    ["gh pr merge -x 12", {}, "does not know the option"],
    // gh reads options before the subcommand too, and may take the next word as a value
    ["gh pr --foo merge 12", {}, "before the subcommand"],
    ["gh --admin=true pr merge 12", {}, "before the subcommand"],
    ["gh -b x pr merge 12", {}, "before the subcommand"],
    ["gh -R o/r pr merge 12 --admin", {}, "--admin bypasses"],
    // the directory, and so the repository, is unknown
    ["cd \"$DIR\" && gh pr merge 12", {}, "cannot tell which directory"],
    ["ssh host gh pr merge 12", {}, "on another host over ssh"],
    // a directory on another host stays unknown, so the advice names -R, not a literal cd
    ["ssh host 'cd /repo && gh pr merge 12'", {}, "Pass -R OWNER/REPO"],
    // wrappers and shells
    ["cd /repo && gh pr merge 12 --squash", { view: { isDraft: true } }, "is a draft"],
    ["bash -c 'gh pr merge 12'", { view: { isDraft: true } }, "is a draft"],
    ["sudo -u me gh pr merge 12", { view: { isDraft: true } }, "is a draft"],
    ["/opt/homebrew/bin/gh pr merge 12", { view: { isDraft: true } }, "is a draft"],
    ["GH pr merge 12", { view: { isDraft: true } }, "is a draft"],
    ["x=$(gh pr merge 12)", { view: { isDraft: true } }, "is a draft"],
    [`${"eval ".repeat(12)}gh pr merge 12`, {}, "too deeply"],
    // merges through the API skip the checks
    ["gh api -X PUT repos/o/r/pulls/12/merge", {}, "through the API"],
    ["gh api --method PUT /repos/o/r/pulls/$N/merge -f merge_method=squash", {}, "through the API"],
    ["gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: \"x\"}) { clientMutationId } }'", {}, "through the API"],
    ["gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {pullRequestId: \"x\"}) { clientMutationId } }'", {}, "through the API"],
    ["gh --method=PUT api repos/o/r/pulls/12/merge", {}, "through the API"],
    ["gh -X PUT api repos/o/r/pulls/12/merge", {}, "through the API"],
    ["gh api graphql --input - <<'EOF'\n{\"query\": \"mutation { mergePullRequest(input: {}) { clientMutationId } }\"}\nEOF", {}, "through the API"],
    ["$GH api repos/o/r/pulls/12/merge", {}, "the command name"],
  ])("%s", (command, options, reason) => {
    const violation = verdict(command, options);
    expect(violation).toBeString();
    expect(violation).toContain(reason);
  });

  test("names the command, the pull request and the failing checks", () => {
    const violation = verdict("gh pr merge 12 --squash", { view: { statusCheckRollup: [...PASSING, run("Lint", "COMPLETED", "FAILURE")] } });
    expect(violation).toStartWith("`gh pr merge 12 --squash`: checks failed on pull request #12's head commit: Checks / Lint (FAILURE).");
  });

  test.each([
    ["gh exits with an error", () => ({ code: 1, stdout: "", stderr: "GraphQL: Could not resolve to a PullRequest\nmore" }), "Could not resolve to a PullRequest"],
    ["gh times out", () => { throw new Error("spawnSync gh ETIMEDOUT"); }, "ETIMEDOUT"],
    ["gh prints no JSON", () => ({ code: 0, stdout: "oops", stderr: "" }), "not JSON"],
  ])("when %s", (_, gh, reason) => {
    const violation = findMergeViolation("gh pr merge 12", "/repo", gh);
    expect(violation).toContain(reason);
    expect(violation).toContain("The guard refuses a merge it cannot check");
  });

  test("when a later API query fails", () => {
    const gh = (dir, args) => (args[0] === "pr" ? ok({ ...VIEW, statusCheckRollup: [] }) : { code: 1, stdout: "", stderr: "HTTP 500" });
    expect(findMergeViolation("gh pr merge 12", "/repo", gh)).toContain("gh could not read the CI configuration (HTTP 500)");
  });

  test("once the time budget is spent", () => {
    const calls = [];
    expect(findMergeViolation("gh pr merge 12", "/repo", fakeGh({ calls }), { budgetMs: 0 })).toContain("ran out of time");
    expect(calls).toHaveLength(0);
  });
});

describe("allows", () => {
  test.each([
    ["gh pr merge 12 --squash --delete-branch", {}],
    ["gh pr merge 12 -sd", {}],
    ["gh pr merge 12 --admin=false", {}],
    ["gh pr merge 12", { view: { statusCheckRollup: [run("a", "COMPLETED", "SUCCESS"), run("b", "COMPLETED", "NEUTRAL"), run("c", "COMPLETED", "SKIPPED"), context("ci/x", "SUCCESS")] } }],
    // a check run with a passing conclusion is finished even if GitHub left status non-COMPLETED (dotfiles-360)
    ["gh pr merge 12", { view: { statusCheckRollup: [...PASSING, run("Changes", "IN_PROGRESS", "SUCCESS"), run("Docs", "QUEUED", "SKIPPED"), run("Info", "IN_PROGRESS", "NEUTRAL")] } }],
    // no checks where no CI runs on every pull request
    ["gh pr merge 12", { view: { statusCheckRollup: [] } }],
    // the Actions API lists a workflow as active that the head commit no longer has
    ["gh pr merge 12", { view: { statusCheckRollup: [] }, workflows: WORKFLOWS }],
    // --auto where the base branch requires checks, by protection or a ruleset: GitHub waits for them
    ["gh pr merge 12 --auto --squash", { branch: PROTECTED, view: { mergeStateStatus: "BLOCKED", statusCheckRollup: [run("Portable tests", "IN_PROGRESS", "")] } }],
    ["gh pr merge 12 --auto", { rules: [{ type: "required_status_checks" }], view: { mergeStateStatus: "BEHIND", statusCheckRollup: [] }, workflows: WORKFLOWS }],
    ["gh pr merge 12 --disable-auto", { view: { isDraft: true } }],
    ["gh pr merge --help", { view: { isDraft: true } }],
    // gh refuses a closed or merged pull request itself
    ["gh pr merge 12", { view: { state: "MERGED", mergeStateStatus: "UNKNOWN", statusCheckRollup: [] }, workflows: WORKFLOWS }],
    // other gh and git commands
    ["gh pr view 12", { view: { isDraft: true } }],
    ["gh pr create --title merge", { view: { isDraft: true } }],
    ["gh api repos/o/r/pulls/12", {}],
    ["gh api repos/o/r/merges", {}],
    ["git merge --ff-only origin/main", {}],
    ["echo gh pr merge 12", { view: { isDraft: true } }],
    // a push with no merge in the same command, or a merge after a fetch or pull
    ["git push && gh pr view 12", {}],
    ["git fetch && git pull --ff-only && gh pr merge 12", {}],
    ["echo git push && gh pr merge 12", {}],
    // read-only git and gh commands in the same command
    ["git status && git log -1 && gh pr checks 12 && gh pr merge 12", {}],
    ["gh api repos/o/r/pulls/12/reviews && gh pr merge 12", {}],
    ["gh api -X GET repos/o/r/issues -f state=open && gh pr merge 12", {}],
    ["gh pr view 12 && gh pr merge 12 --squash", {}],
    // a glob that cannot match gh, and one in a body value
    ["l? && gh pr merge 12", {}],
    ["gh pr merge 12 --subject 'Fix it?'", {}],
  ])("%s", (command, options) => {
    expect(verdict(pinned(command), options)).toBeUndefined();
  });

  // The rollup does not say which event started a run, so a later success with the same name,
  // say from pull_request, must not hide a failure from push.
  test("every run with the same name counts, in either order", () => {
    const failed = run("t", "COMPLETED", "FAILURE", { completedAt: "2026-11-08T10:00:00Z" });
    const passed = run("t", "COMPLETED", "SUCCESS", { completedAt: "2026-11-08T11:00:00Z" });
    expect(verdict("gh pr merge 12", { view: { statusCheckRollup: [failed, passed] } })).toContain("checks failed");
    expect(verdict("gh pr merge 12", { view: { statusCheckRollup: [passed, failed] } })).toContain("checks failed");
    expect(classifyChecks([failed, run("t", "QUEUED", "")])).toEqual({ pending: ["Checks / t"], failed: ["Checks / t (FAILURE)"], actionsFailed: 0 });
    // runs from different workflow runs, as a push run and a pull_request run are, all count
    const pushRun = run("t", "COMPLETED", "FAILURE", { detailsUrl: "https://github.com/o/r/actions/runs/1/job/10", startedAt: "2026-11-08T10:00:00Z" });
    const prRun = run("t", "COMPLETED", "SUCCESS", { detailsUrl: "https://github.com/o/r/actions/runs/2/job/20", startedAt: "2026-11-08T11:00:00Z" });
    expect(classifyChecks([pushRun, prRun]).failed).toEqual(["Checks / t (FAILURE)"]);
  });

  // A re-run keeps the workflow run's id and adds a new attempt of each job.
  test("only the latest attempt of a job in one workflow run counts", () => {
    const attempt = (conclusion, startedAt, job, status = "COMPLETED") =>
      run("t", status, conclusion, { detailsUrl: `https://github.com/o/r/actions/runs/7/job/${job}`, startedAt });
    const first = attempt("FAILURE", "2026-11-08T10:00:00Z", 1);
    const second = attempt("SUCCESS", "2026-11-08T11:00:00Z", 2);
    expect(classifyChecks([first, second])).toEqual({ pending: [], failed: [], actionsFailed: 0 });
    expect(classifyChecks([second, first])).toEqual({ pending: [], failed: [], actionsFailed: 0 });
    expect(verdict(pinned("gh pr merge 12"), { view: { statusCheckRollup: [first, second] } })).toBeUndefined();
    // a queued re-run has no start time yet, or GitHub's zero time, and is the latest
    expect(classifyChecks([first, attempt("", null, 3, "QUEUED")]).pending).toEqual(["Checks / t"]);
    expect(classifyChecks([first, attempt("", "0001-01-01T00:00:00Z", 3, "QUEUED")]).pending).toEqual(["Checks / t"]);
    // a failed re-run still fails
    expect(classifyChecks([second, attempt("FAILURE", "2026-11-08T12:00:00Z", 4)]).failed).toEqual(["Checks / t (FAILURE)"]);
  });

  // Same-event supersession across different Actions workflow runs on the same head commit
  // (dotfiles-868: superseded pull_request FAILURE; dotfiles-396: superseded CANCELLED).
  describe("superseded same-event Actions runs (dotfiles-868, dotfiles-396)", () => {
    const actionsCheck = (name, runId, jobId, conclusion, { workflowName = "Agent Context Budget", status = "COMPLETED", startedAt = "2026-11-25T01:25:49Z", ...extra } = {}) =>
      run(name, status, conclusion, {
        workflowName,
        detailsUrl: `https://github.com/o/r/actions/runs/${runId}/job/${jobId}`,
        startedAt,
        ...extra,
      });
    const wfRun = (id, event, run_started_at, extra = {}) => ({
      id,
      event,
      head_sha: HEAD,
      workflow_id: 100,
      run_number: id,
      run_started_at,
      created_at: run_started_at,
      html_url: `https://github.com/o/r/actions/runs/${id}`,
      ...extra,
    });
    const runMap = (...runs) => new Map(runs.map((r) => [String(r.id), {
      event: r.event,
      startedAt: r.run_started_at ?? r.created_at,
      workflowId: r.workflow_id,
      runNumber: r.run_number,
      htmlUrl: r.html_url,
    }]));
    const runsCalls = (calls) => calls.filter((call) => call.args[3]?.includes("/actions/runs"));
    const graphCalls = (calls) => calls.filter((call) => call.args[3] === "graphql" && !isCiQuery(call.args));

    test("passes a CANCELLED Actions job superseded by a later passing same-event run (pull_request, pull_request_target, push)", () => {
      // pull_request opened cancelled by concurrency when labeled started (syz51/t3code#14)
      const cancelledPr = actionsCheck("Agent context budget", 10, 1001, "CANCELLED", { startedAt: "2026-11-11T10:23:30Z" });
      const passedPr = actionsCheck("Agent context budget", 11, 1002, "SUCCESS", { startedAt: "2026-11-11T10:23:35Z" });
      const prRuns = [wfRun(10, "pull_request", "2026-11-11T10:23:29Z"), wfRun(11, "pull_request", "2026-11-11T10:23:32Z")];
      expect(classifyChecks([cancelledPr, passedPr], new Set(), runMap(...prRuns))).toEqual({ pending: [], failed: [], actionsFailed: 0 });
      const calls = [];
      expect(verdict(pinned("gh pr merge 12 --squash"), {
        view: { statusCheckRollup: [cancelledPr, passedPr] },
        actionsRuns: { total_count: 2, workflow_runs: prRuns },
        calls,
      })).toBeUndefined();
      expect(runsCalls(calls)).toHaveLength(1);
      expect(runsCalls(calls)[0].args).toEqual(["api", "--hostname", "github.com", `repos/o/r/actions/runs?head_sha=${HEAD}&per_page=100`]);
      expect(graphCalls(calls)).toHaveLength(0);

      // pull_request_target synchronize cancelled by ready_for_review in the same second, with
      // SUCCESS and SKIPPED passing twins (syz51/t3code#71)
      const syncCancelled = actionsCheck("Collect PR targets", 20, 2001, "CANCELLED", { workflowName: "PR Vouch", startedAt: "2026-11-27T02:24:45Z" });
      const readyPassed = actionsCheck("Collect PR targets", 21, 2002, "SUCCESS", { workflowName: "PR Vouch", startedAt: "2026-11-27T02:24:47Z" });
      const syncSkippedCancelled = actionsCheck("Sync PR size label definitions", 20, 2003, "CANCELLED", { workflowName: "PR Vouch", startedAt: "2026-11-27T02:24:45Z" });
      const readySkipped = actionsCheck("Sync PR size label definitions", 21, 2004, "SKIPPED", { workflowName: "PR Vouch", startedAt: "2026-11-27T02:24:55Z" });
      const targetRuns = [
        wfRun(20, "pull_request_target", "2026-11-27T02:24:43Z", { workflow_id: 200, run_number: 139 }),
        wfRun(21, "pull_request_target", "2026-11-27T02:24:43Z", { workflow_id: 200, run_number: 140 }),
      ];
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [syncCancelled, readyPassed, syncSkippedCancelled, readySkipped] },
        actionsRuns: { total_count: 2, workflow_runs: targetRuns },
      })).toBeUndefined();

      // push CANCELLED superseded by a later passing push run
      const pushCancelled = actionsCheck("Test", 30, 3001, "CANCELLED", { workflowName: "CI", startedAt: null });
      const pushPassed = actionsCheck("Test", 31, 3002, "NEUTRAL", { workflowName: "CI", startedAt: "2026-11-27T03:00:10Z" });
      const pushRuns = [
        wfRun(30, "push", null, { created_at: "2026-11-27T03:00:00Z" }),
        wfRun(31, "push", "2026-11-27T03:00:05Z"),
      ];
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [pushCancelled, pushPassed] },
        actionsRuns: { total_count: 2, workflow_runs: pushRuns },
      })).toBeUndefined();

      // MCP pull_request_merge shares the same superseded-CANCELLED handling
      expect(findMcpMergeViolation(
        { number: 12, expectedHeadSha: HEAD },
        "/repo",
        fakeGh({ view: { statusCheckRollup: [cancelledPr, passedPr] }, actionsRuns: { total_count: 2, workflow_runs: prRuns } }),
      )).toBeUndefined();
    });

    test("passes a FAILURE pull_request Actions job superseded by a later passing pull_request run", () => {
      // syz51/t3code#65: opened failed before labeled passed seconds later
      const openedFail = actionsCheck("Agent context budget", 40, 4001, "FAILURE", { startedAt: "2026-11-25T01:25:49Z" });
      const labeledPass = actionsCheck("Agent context budget", 41, 4002, "SUCCESS", { startedAt: "2026-11-25T01:26:04Z" });
      const runs = [
        wfRun(40, "pull_request", "2026-11-25T01:25:44Z", { run_number: 110 }),
        wfRun(41, "pull_request", "2026-11-25T01:26:02Z", { run_number: 111 }),
      ];
      expect(classifyChecks([openedFail, labeledPass], new Set(), runMap(...runs))).toEqual({ pending: [], failed: [], actionsFailed: 0 });
      const calls = [];
      expect(verdict(pinned("gh pr merge 12 --squash"), {
        view: { statusCheckRollup: [openedFail, labeledPass] },
        actionsRuns: { total_count: 2, workflow_runs: runs },
        calls,
      })).toBeUndefined();
      expect(runsCalls(calls)).toHaveLength(1);
      expect(graphCalls(calls)).toHaveLength(0);

      // syz51/t3code#69: opened failed and labeled passed within the exact same second for both
      // workflow run_started_at and job startedAt; per-workflow run_number breaks the tie
      const tieFail = actionsCheck("Agent context budget", 50, 5001, "FAILURE", { startedAt: "2026-11-26T07:42:52Z" });
      const tiePass = actionsCheck("Agent context budget", 51, 5002, "SUCCESS", { startedAt: "2026-11-26T07:42:52Z" });
      const tieRuns = [
        wfRun(50, "pull_request", "2026-11-26T07:42:50Z", { workflow_id: 410, run_number: 120 }),
        wfRun(51, "pull_request", "2026-11-26T07:42:50Z", { workflow_id: 410, run_number: 121 }),
      ];
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [tieFail, tiePass] },
        actionsRuns: { total_count: 2, workflow_runs: tieRuns },
      })).toBeUndefined();

      // Same-second run_started_at tie without run_number falls back to job-level startedAt
      const jobTieFail = actionsCheck("Agent context budget", 52, 5003, "FAILURE", { startedAt: "2026-11-26T07:42:51Z" });
      const jobTiePass = actionsCheck("Agent context budget", 53, 5004, "SUCCESS", { startedAt: "2026-11-26T07:42:52Z" });
      const noRunNumberRuns = [
        { id: 52, event: "pull_request", head_sha: HEAD, run_started_at: "2026-11-26T07:42:50Z" },
        { id: 53, event: "pull_request", head_sha: HEAD, run_started_at: "2026-11-26T07:42:50Z" },
      ];
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [jobTieFail, jobTiePass] },
        actionsRuns: { total_count: 2, workflow_runs: noRunNumberRuns },
      })).toBeUndefined();

      // Stuck non-COMPLETED status with final conclusions (dotfiles-360) still supersedes cleanly
      const stuckFail = actionsCheck("Agent context budget", 40, 4001, "FAILURE", { status: "IN_PROGRESS", startedAt: "2026-11-25T01:25:49Z" });
      const stuckPass = actionsCheck("Agent context budget", 41, 4002, "SUCCESS", { status: "IN_PROGRESS", startedAt: "2026-11-25T01:26:04Z" });
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [stuckFail, stuckPass] },
        actionsRuns: { total_count: 2, workflow_runs: runs },
      })).toBeUndefined();

      // MCP pull_request_merge shares the same superseded pull_request FAILURE handling
      expect(findMcpMergeViolation(
        { number: 12, expectedHeadSha: HEAD },
        "/repo",
        fakeGh({ view: { statusCheckRollup: [openedFail, labeledPass] }, actionsRuns: { total_count: 2, workflow_runs: runs } }),
      )).toBeUndefined();

      // SKIPPED or NEUTRAL on a later pull_request run did not pass the check and must not
      // supersede a FAILURE (unlike CANCELLED, where SKIPPED/NEUTRAL twins are valid)
      for (const conclusion of ["SKIPPED", "NEUTRAL"]) {
        const nonSuccessLater = actionsCheck("Agent context budget", 41, 4002, conclusion, { startedAt: "2026-11-25T01:26:04Z" });
        expect(classifyChecks([openedFail, nonSuccessLater], new Set(), runMap(...runs)).failed)
          .toEqual(["Agent Context Budget / Agent context budget (FAILURE)"]);
        const skipCalls = [];
        expect(verdict(pinned("gh pr merge 12"), {
          view: { statusCheckRollup: [openedFail, nonSuccessLater] },
          actionsRuns: { total_count: 2, workflow_runs: runs },
          graphql: graph([]),
          calls: skipCalls,
        })).toContain("Agent Context Budget / Agent context budget (FAILURE)");
        expect(runsCalls(skipCalls)).toHaveLength(0);
      }
    });

    test("resolves a superseded CANCELLED job alongside a billing-skipped FAILURE job and reports pending jobs accurately", () => {
      const cancelled = actionsCheck("Lint", 60, 6001, "CANCELLED", { workflowName: "Checks", startedAt: "2026-11-25T01:00:00Z" });
      const passed = actionsCheck("Lint", 61, 6002, "SUCCESS", { workflowName: "Checks", startedAt: "2026-11-25T01:01:00Z" });
      const billingFailed = job("build", 11, "FAILURE");
      const runs = [
        wfRun(60, "pull_request", "2026-11-25T01:00:00Z"),
        wfRun(61, "pull_request", "2026-11-25T01:01:00Z"),
      ];
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [cancelled, passed, billingFailed, context("ci/circleci: build", "SUCCESS")] },
        actionsRuns: { total_count: 2, workflow_runs: runs },
        graphql: graph([billingRun(11)]),
      })).toBeUndefined();

      // When another job is still running, clearing the superseded CANCELLED job reports "still running"
      const pendingJob = actionsCheck("Tests", 61, 6003, "", { workflowName: "Checks", status: "IN_PROGRESS" });
      const pendingViolation = verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [cancelled, passed, pendingJob] },
        actionsRuns: { total_count: 2, workflow_runs: runs },
      });
      expect(pendingViolation).toContain("checks are still running on pull request #12's head commit: Checks / Tests");
      expect(pendingViolation).not.toContain("checks failed");
    });

    test.each([
      ["push CANCELLED vs later pull_request SUCCESS", "CANCELLED", "push", "pull_request"],
      ["push FAILURE vs later pull_request SUCCESS", "FAILURE", "push", "pull_request"],
      ["pull_request CANCELLED vs later push SUCCESS", "CANCELLED", "pull_request", "push"],
      ["pull_request FAILURE vs later push SUCCESS", "FAILURE", "pull_request", "push"],
      ["pull_request_target CANCELLED vs later pull_request SUCCESS", "CANCELLED", "pull_request_target", "pull_request"],
      ["pull_request CANCELLED vs later pull_request_target SUCCESS", "CANCELLED", "pull_request", "pull_request_target"],
      ["pull_request_target FAILURE vs later pull_request SUCCESS", "FAILURE", "pull_request_target", "pull_request"],
      ["pull_request FAILURE vs later workflow_dispatch SUCCESS", "FAILURE", "pull_request", "workflow_dispatch"],
      // FAILURE supersession is restricted to pull_request runs; push / pull_request_target / workflow_dispatch FAILURE stay refused
      ["push FAILURE vs later push SUCCESS", "FAILURE", "push", "push"],
      ["pull_request_target FAILURE vs later pull_request_target SUCCESS", "FAILURE", "pull_request_target", "pull_request_target"],
      ["workflow_dispatch FAILURE vs later workflow_dispatch SUCCESS", "FAILURE", "workflow_dispatch", "workflow_dispatch"],
    ])("refuses cross-event or non-pull_request FAILURE: %s", (_, conclusion, badEvent, passEvent) => {
      const bad = actionsCheck("Test", 70, 7001, conclusion, { workflowName: "CI", startedAt: "2026-11-25T01:00:00Z" });
      const pass = actionsCheck("Test", 71, 7002, "SUCCESS", { workflowName: "CI", startedAt: "2026-11-25T01:05:00Z" });
      const runs = [wfRun(70, badEvent, "2026-11-25T01:00:00Z"), wfRun(71, passEvent, "2026-11-25T01:05:00Z")];
      expect(classifyChecks([bad, pass], new Set(), runMap(...runs)).failed).toEqual([`CI / Test (${conclusion})`]);
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [bad, pass] },
        actionsRuns: { total_count: 2, workflow_runs: runs },
        graphql: graph([]),
      })).toContain(`CI / Test (${conclusion})`);
    });

    test.each(["CANCELLED", "FAILURE"])("refuses %s when the only passing same-event twin started earlier, tied without ordering, or lacks timestamps", (conclusion) => {
      const earlierPass = actionsCheck("Agent context budget", 80, 8001, "SUCCESS", { startedAt: "2026-11-25T01:00:05Z" });
      const laterBad = actionsCheck("Agent context budget", 81, 8002, conclusion, { startedAt: "2026-11-25T01:05:05Z" });
      // Earlier passing run
      const earlierRuns = [
        wfRun(80, "pull_request", "2026-11-25T01:00:00Z", { run_number: 10 }),
        wfRun(81, "pull_request", "2026-11-25T01:05:00Z", { run_number: 11 }),
      ];
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [earlierPass, laterBad] },
        actionsRuns: { total_count: 2, workflow_runs: earlierRuns },
        graphql: graph([]),
      })).toContain(`Agent Context Budget / Agent context budget (${conclusion})`);

      // Rerun of an older failed run (run_number 10) that ran AFTER the passing run (run_number 11):
      // run_started_at is later on the failed run, so it must stay refused
      const rerunFailRuns = [
        wfRun(81, "pull_request", "2026-11-25T01:35:52Z", { created_at: "2026-11-25T01:25:44Z", run_number: 10 }),
        wfRun(80, "pull_request", "2026-11-25T01:26:02Z", { created_at: "2026-11-25T01:26:02Z", run_number: 11 }),
      ];
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [earlierPass, laterBad] },
        actionsRuns: { total_count: 2, workflow_runs: rerunFailRuns },
        graphql: graph([]),
      })).toContain(`Agent Context Budget / Agent context budget (${conclusion})`);

      // Same-second tie where passing run has LOWER run_number -> refused
      const reverseTieRuns = [
        wfRun(80, "pull_request", "2026-11-26T07:42:50Z", { workflow_id: 410, run_number: 120 }),
        wfRun(81, "pull_request", "2026-11-26T07:42:50Z", { workflow_id: 410, run_number: 121 }),
      ];
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [earlierPass, laterBad] },
        actionsRuns: { total_count: 2, workflow_runs: reverseTieRuns },
        graphql: graph([]),
      })).toContain(`Agent Context Budget / Agent context budget (${conclusion})`);

      // Exact tie on both run_started_at and job startedAt with no run_number -> fails closed
      const tiedPass = actionsCheck("Agent context budget", 80, 8001, "SUCCESS", { startedAt: "2026-11-26T07:42:52Z" });
      const tiedBad = actionsCheck("Agent context budget", 81, 8002, conclusion, { startedAt: "2026-11-26T07:42:52Z" });
      const tiedRuns = [
        { id: 80, event: "pull_request", head_sha: HEAD, run_started_at: "2026-11-26T07:42:50Z" },
        { id: 81, event: "pull_request", head_sha: HEAD, run_started_at: "2026-11-26T07:42:50Z" },
      ];
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [tiedPass, tiedBad] },
        actionsRuns: { total_count: 2, workflow_runs: tiedRuns },
        graphql: graph([]),
      })).toContain(`Agent Context Budget / Agent context budget (${conclusion})`);

      // Missing / zero-time timestamps everywhere -> fails closed
      const zeroPass = actionsCheck("Agent context budget", 80, 8001, "SUCCESS", { startedAt: "0001-01-01T00:00:00Z" });
      const zeroBad = actionsCheck("Agent context budget", 81, 8002, conclusion, { startedAt: null });
      const zeroRuns = [
        { id: 80, event: "pull_request", head_sha: HEAD, run_started_at: null, created_at: null },
        { id: 81, event: "pull_request", head_sha: HEAD, run_started_at: "0001-01-01T00:00:00Z", created_at: null },
      ];
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [zeroPass, zeroBad] },
        actionsRuns: { total_count: 2, workflow_runs: zeroRuns },
        graphql: graph([]),
      })).toContain(`Agent Context Budget / Agent context budget (${conclusion})`);

      // Partial re-run (`gh run rerun --failed`) on an earlier workflow run #10 advances run #10's
      // run_started_at to 10:05:00Z while its untouched passing job A keeps startedAt 10:00:05Z;
      // job A must NOT supersede run #11's newer 10:02:05Z failure/cancellation (or a queued cancel
      // whose workflow run started at 10:02:00Z)
      const stalePassingJob = actionsCheck("Agent context budget", 80, 8001, "SUCCESS", { startedAt: "2026-11-25T10:00:05Z" });
      const newerBadJob = actionsCheck("Agent context budget", 81, 8002, conclusion, { startedAt: "2026-11-25T10:02:05Z" });
      const queuedBadJob = actionsCheck("Agent context budget", 81, 8002, conclusion, { startedAt: null });
      const partialRerunRuns = [
        wfRun(80, "pull_request", "2026-11-25T10:05:00Z", { created_at: "2026-11-25T10:00:00Z", run_number: 10 }),
        wfRun(81, "pull_request", "2026-11-25T10:02:00Z", { created_at: "2026-11-25T10:02:00Z", run_number: 11 }),
      ];
      for (const bad of [newerBadJob, queuedBadJob]) {
        expect(verdict(pinned("gh pr merge 12"), {
          view: { statusCheckRollup: [stalePassingJob, bad] },
          actionsRuns: { total_count: 2, workflow_runs: partialRerunRuns },
          graphql: graph([]),
        })).toContain(`Agent Context Budget / Agent context budget (${conclusion})`);
      }
    });

    test("refuses non-Actions checks, status contexts, mismatched workflows/URLs/SHAs, and non-CANCELLED/FAILURE conclusions", () => {
      const prPass = actionsCheck("build", 91, 9101, "SUCCESS", { workflowName: "Checks", startedAt: "2026-11-25T01:05:00Z" });
      const runs = [
        wfRun(90, "pull_request", "2026-11-25T01:00:00Z", { workflow_id: 100 }),
        wfRun(91, "pull_request", "2026-11-25T01:05:00Z", { workflow_id: 100 }),
      ];

      // Non-Actions CheckRun with CANCELLED or FAILURE stays refused without calling actions/runs
      for (const conclusion of ["CANCELLED", "FAILURE"]) {
        const calls = [];
        const nonActionsBad = run("build", "COMPLETED", conclusion, { workflowName: "Checks", detailsUrl: "https://ci.example/1", startedAt: "2026-11-25T01:00:00Z" });
        expect(verdict(pinned("gh pr merge 12"), {
          view: { statusCheckRollup: [nonActionsBad, prPass] },
          actionsRuns: { total_count: 2, workflow_runs: runs },
          calls,
        })).toContain(`Checks / build (${conclusion})`);
        expect(runsCalls(calls)).toHaveLength(0);
      }

      // StatusContext with FAILURE or ERROR stays refused without calling actions/runs
      for (const state of ["FAILURE", "ERROR"]) {
        const calls = [];
        expect(verdict(pinned("gh pr merge 12"), {
          view: { statusCheckRollup: [context("ci/build", state), context("ci/build", "SUCCESS")] },
          actionsRuns: { total_count: 2, workflow_runs: runs },
          calls,
        })).toContain(`ci/build (${state})`);
        expect(runsCalls(calls)).toHaveLength(0);
      }

      // TIMED_OUT Actions job is never superseded and does not trigger actions/runs
      const timedOutCalls = [];
      const timedOut = actionsCheck("build", 90, 9001, "TIMED_OUT", { workflowName: "Checks", startedAt: "2026-11-25T01:00:00Z" });
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [timedOut, prPass] },
        actionsRuns: { total_count: 2, workflow_runs: runs },
        calls: timedOutCalls,
      })).toContain("Checks / build (TIMED_OUT)");
      expect(runsCalls(timedOutCalls)).toHaveLength(0);

      // Different workflowName, different job name, or empty workflowName stay refused
      const diffWorkflow = actionsCheck("build", 90, 9001, "CANCELLED", { workflowName: "Other", startedAt: "2026-11-25T01:00:00Z" });
      const diffJob = actionsCheck("lint", 90, 9001, "CANCELLED", { workflowName: "Checks", startedAt: "2026-11-25T01:00:00Z" });
      const emptyWorkflow = actionsCheck("build", 90, 9001, "CANCELLED", { workflowName: "", startedAt: "2026-11-25T01:00:00Z" });
      const emptyWorkflowPass = actionsCheck("build", 91, 9101, "SUCCESS", { workflowName: "", startedAt: "2026-11-25T01:05:00Z" });
      for (const rollup of [[diffWorkflow, prPass], [diffJob, prPass], [emptyWorkflow, emptyWorkflowPass]]) {
        const calls = [];
        expect(verdict(pinned("gh pr merge 12"), {
          view: { statusCheckRollup: rollup },
          actionsRuns: { total_count: 2, workflow_runs: runs },
          calls,
        })).toContain("(CANCELLED)");
        expect(runsCalls(calls)).toHaveLength(0);
      }

      // Different workflow_id sharing the same display workflowName stays refused
      const sameNameCancelled = actionsCheck("build", 90, 9001, "CANCELLED", { workflowName: "Checks", startedAt: "2026-11-25T01:00:00Z" });
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [sameNameCancelled, prPass] },
        actionsRuns: {
          total_count: 2,
          workflow_runs: [
            wfRun(90, "pull_request", "2026-11-25T01:00:00Z", { workflow_id: 100 }),
            wfRun(91, "pull_request", "2026-11-25T01:05:00Z", { workflow_id: 200 }),
          ],
        },
      })).toContain("Checks / build (CANCELLED)");

      // Spoofed detailsUrl on another host does not match run.html_url -> refused
      const spoofedPass = run("build", "COMPLETED", "SUCCESS", {
        workflowName: "Checks",
        detailsUrl: "https://evil.example/o/r/actions/runs/91/job/9101",
        startedAt: "2026-11-25T01:05:00Z",
      });
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [sameNameCancelled, spoofedPass] },
        actionsRuns: { total_count: 2, workflow_runs: runs },
      })).toContain("Checks / build (CANCELLED)");

      // Actions run belonging to a different head_sha is ignored -> refused
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [sameNameCancelled, prPass] },
        actionsRuns: {
          total_count: 2,
          workflow_runs: [
            wfRun(90, "pull_request", "2026-11-25T01:00:00Z"),
            wfRun(91, "pull_request", "2026-11-25T01:05:00Z", { head_sha: "different-sha" }),
          ],
        },
      })).toContain("Checks / build (CANCELLED)");

      // Missing run or missing event in API response -> refused
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [sameNameCancelled, prPass] },
        actionsRuns: { total_count: 1, workflow_runs: [wfRun(90, "", "2026-11-25T01:00:00Z")] },
      })).toContain("Checks / build (CANCELLED)");
    });

    test.each([
      ["gh exits with an error", () => ({ code: 1, stdout: "", stderr: "HTTP 502 Bad Gateway" }), "gh could not read the head commit's Actions workflow runs (HTTP 502 Bad Gateway)"],
      ["gh times out", () => { throw new Error("spawnSync gh ETIMEDOUT"); }, "gh could not read the head commit's Actions workflow runs (spawnSync gh ETIMEDOUT)"],
      ["gh prints no JSON", () => ({ code: 0, stdout: "<html>", stderr: "" }), "not JSON when asked to read the head commit's Actions workflow runs"],
    ])("fails closed when the Actions runs API query %s", (_, actionsRuns, reason) => {
      const cancelled = actionsCheck("Agent context budget", 10, 1001, "CANCELLED", { startedAt: "2026-11-11T10:23:30Z" });
      const passed = actionsCheck("Agent context budget", 11, 1002, "SUCCESS", { startedAt: "2026-11-11T10:23:35Z" });
      const violation = verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [cancelled, passed] },
        actionsRuns,
      });
      expect(violation).toContain(reason);
      expect(violation).toContain("The guard refuses a merge it cannot check");
    });

    test("makes no Actions runs API call when an un-resolvable failure is also present", () => {
      const cancelled = actionsCheck("Agent context budget", 10, 1001, "CANCELLED", { startedAt: "2026-11-11T10:23:30Z" });
      const passed = actionsCheck("Agent context budget", 11, 1002, "SUCCESS", { startedAt: "2026-11-11T10:23:35Z" });
      const calls = [];
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [cancelled, passed, context("ci/other", "FAILURE")] },
        calls,
      })).toContain("ci/other (FAILURE)");
      expect(runsCalls(calls)).toHaveLength(0);
    });
  });

  // GitHub can leave a check run at status IN_PROGRESS after recording a final conclusion (dotfiles-360).
  test("treats a check run with a non-empty conclusion as finished regardless of status", () => {
    const stuckSuccess = run("Changes", "IN_PROGRESS", "SUCCESS", { workflowName: "CI" });
    expect(classifyChecks([...PASSING, stuckSuccess])).toEqual({ pending: [], failed: [], actionsFailed: 0 });
    expect(verdict(pinned("gh pr merge 12"), { view: { statusCheckRollup: [...PASSING, stuckSuccess] } })).toBeUndefined();
    expect(findMcpMergeViolation({ number: 12, expectedHeadSha: HEAD }, "/repo", fakeGh({ view: { statusCheckRollup: [...PASSING, stuckSuccess] } }))).toBeUndefined();

    // non-COMPLETED with FAILURE counts as failed, not running, and counts toward actionsFailed when it is an Actions job
    const stuckFail = run("Lint", "IN_PROGRESS", "FAILURE", { workflowName: "CI", detailsUrl: "https://github.com/o/r/actions/runs/7/job/31" });
    expect(classifyChecks([...PASSING, stuckFail])).toEqual({ pending: [], failed: ["CI / Lint (FAILURE)"], actionsFailed: 1 });
    const failViolation = verdict("gh pr merge 12", { view: { statusCheckRollup: [...PASSING, stuckFail] }, graphql: graph([]) });
    expect(failViolation).toContain("checks failed");
    expect(failViolation).not.toContain("still running");

    // non-COMPLETED with no conclusion still blocks as running
    for (const empty of ["", null, undefined, "   "]) {
      expect(classifyChecks([run("Changes", "IN_PROGRESS", empty, { workflowName: "CI" })])).toEqual({ pending: ["CI / Changes"], failed: [], actionsFailed: 0 });
    }

    // COMPLETED with no conclusion stays failed, not pending
    expect(classifyChecks([run("Changes", "COMPLETED", "", { workflowName: "CI" })])).toEqual({ pending: [], failed: ["CI / Changes (no conclusion)"], actionsFailed: 0 });
  });

  test("globMatches reads zsh's *, ? and [...]", () => {
    expect(globMatches("[g]h", "gh")).toBe(true);
    expect(globMatches("G?", "gh")).toBe(true);
    expect(globMatches("*", "gh")).toBe(true);
    expect(globMatches("[!g]h", "gh")).toBe(false);
    expect(globMatches("l?", "gh")).toBe(false);
    expect(globMatches("g.", "gh")).toBe(false);
  });
});

describe("resolves the pull request", () => {
  const query = (command, cwd = "/repo") => {
    const calls = [];
    expect(findMergeViolation(pinned(command), cwd, fakeGh({ calls }))).toBeUndefined();
    return calls[0];
  };
  const json = ["--json", "number,url,state,isDraft,mergeStateStatus,baseRefName,headRefOid,statusCheckRollup"];

  test.each([
    ["gh pr merge 12", ["pr", "view", "12", ...json]],
    ["gh pr merge https://github.com/o/r/pull/12", ["pr", "view", "https://github.com/o/r/pull/12", ...json]],
    ["gh pr merge feature-branch", ["pr", "view", "feature-branch", ...json]],
    ["gh pr merge --squash", ["pr", "view", ...json]],
    ["gh pr merge 12 -R o/r", ["pr", "view", "12", "--repo", "o/r", ...json]],
    ["gh pr merge 12 -Ro/r", ["pr", "view", "12", "--repo", "o/r", ...json]],
    ["gh pr merge 12 -R=o/r", ["pr", "view", "12", "--repo", "o/r", ...json]],
    ["gh pr merge -t= 12", ["pr", "view", "12", ...json]],
    ["gh pr merge 12 --repo=o/r", ["pr", "view", "12", "--repo", "o/r", ...json]],
    ["gh pr -R o/r merge 12", ["pr", "view", "12", "--repo", "o/r", ...json]],
    ["gh pr merge -b 'body text' -t subject -- 12", ["pr", "view", "12", ...json]],
    ["GH_REPO=o/r gh pr merge 12 -R o/r", ["pr", "view", "12", "--repo", "o/r", ...json]],
    ["gh -R o/r pr merge 12", ["pr", "view", "12", "--repo", "o/r", ...json]],
    // gh uses the last -R, which env -S puts after the string's words
    ["env -S 'gh pr merge 12 -R good/repo' -R other/repo", ["pr", "view", "12", "--repo", "other/repo", ...json]],
    ["gh pr merge 12 --body \"$B\" -R o/r", undefined],
  ])("%s", (command, args) => {
    if (args === undefined) expect(findMergeViolation(command, "/repo", fakeGh())).toContain("the shell fills in");
    else expect(query(command)).toEqual({ dir: "/repo", args });
  });

  test("in the directory the command runs in", () => {
    expect(query("cd /other && gh pr merge 12").dir).toBe("/other");
    expect(query("(cd /other && ls); gh pr merge 13").dir).toBe("/repo");
    expect(query("cd /other | cat; gh pr merge 13").dir).toBe("/repo");
    // zsh runs a pipeline's last part in the current shell, so its cd moves later commands
    expect(query("ls | cd /other; gh pr merge 13").dir).toBe("/other");
    expect(query("ls | (cd /other); gh pr merge 13").dir).toBe("/repo");
    expect(query("cd /other & gh pr merge 13").dir).toBe("/repo");
    expect(query("(cd /other; gh pr merge 13)").dir).toBe("/other");
  });

  test("from a URL or -R when the directory is unknown", () => {
    expect(query("cd \"$D\" && gh pr merge https://github.com/o/r/pull/12").args[2]).toBe("https://github.com/o/r/pull/12");
    expect(query("cd \"$D\" && gh pr merge 12 -R o/r").args).toContain("o/r");
  });

  test("and queries the API on the pull request's host", () => {
    const calls = [];
    findMergeViolation("gh pr merge 12 --auto", "/repo", fakeGh({ calls, view: { url: "https://ghe.example/team/app/pull/12", baseRefName: "release/1", mergeStateStatus: "BLOCKED" } }));
    expect(calls.slice(1).map((call) => call.args)).toEqual([
      ["api", "--hostname", "ghe.example", "repos/team/app/branches/release%2F1"],
      ["api", "--hostname", "ghe.example", "repos/team/app/rules/branches/release%2F1"],
      ["api", "--hostname", "ghe.example", "graphql", ...calls[3].args.slice(4)],
    ]);
    expect(calls[3].args).toContain("owner=team");
  });
});

// GitHub refused both Actions jobs for billing, and another CI ran them instead.
describe("an Actions job GitHub never started for billing", () => {
  const BUILD = job("build", 11);
  const TEST = job("test", 12);
  const FALLBACKS = [context("ci/circleci: build", "SUCCESS"), context("ci/circleci: test", "SUCCESS")];
  const BOTH = graph([billingRun(11), billingRun(12)]);
  const merge = (rollup, graphql, calls) => verdict(pinned("gh pr merge 12 --merge"), { view: { statusCheckRollup: rollup }, graphql, calls });
  const graphCalls = (calls) => calls.filter((call) => call.args[3] === "graphql" && !isCiQuery(call.args));

  test("passes when a non-Actions check of the same job passed, after one GraphQL call on the head commit", () => {
    const calls = [];
    expect(merge([BUILD, TEST, ...FALLBACKS], BOTH, calls)).toBeUndefined();
    expect(graphCalls(calls)).toHaveLength(1);
    const { args } = graphCalls(calls)[0];
    expect(args.slice(0, 4)).toEqual(["api", "--hostname", "github.com", "graphql"]);
    expect(args).toContain("owner=o");
    expect(args).toContain("name=r");
    expect(args).toContain("oid=abc123");
    // only the Actions app's suites, in small pages, to keep the rate-limit cost low
    expect(args.find((arg) => arg.startsWith("query="))).toContain("checkSuites(first: 20, filterBy: {appId: 15368})");
    // a non-Actions check run counts as well as a status, and a pull_request run of the same workflow shares the fallback
    const prRun = run("build", "COMPLETED", "FAILURE", { workflowName: "Checks", detailsUrl: "https://github.com/o/r/actions/runs/8/job/13" });
    expect(merge([BUILD, prRun, run("ci/other: build", "COMPLETED", "SUCCESS", { workflowName: "", detailsUrl: "https://ci.example/1" })],
      graph([billingRun(11), billingRun(13)]))).toBeUndefined();
  });

  test("makes no GraphQL call unless every failed check is a failed Actions job", () => {
    const calls = [];
    expect(merge([job("build", 11, "SUCCESS"), ...FALLBACKS], undefined, calls)).toBeUndefined();
    // a failed attempt that a passing re-run replaced
    const rerun = run("build", "COMPLETED", "SUCCESS", { workflowName: "Checks", detailsUrl: "https://github.com/o/r/actions/runs/7/job/21", startedAt: "2026-11-08T11:00:00Z" });
    expect(merge([{ ...BUILD, startedAt: "2026-11-08T10:00:00Z" }, rerun], undefined, calls)).toBeUndefined();
    // the merge is refused anyway: a failed status, a failed non-Actions check run, a cancelled Actions job
    expect(merge([BUILD, ...FALLBACKS, context("ci/other", "FAILURE")], undefined, calls)).toContain("ci/other (FAILURE)");
    expect(merge([BUILD, ...FALLBACKS, run("Lint", "COMPLETED", "FAILURE", { detailsUrl: "https://ci.example/2" })], undefined, calls)).toContain("Checks / Lint (FAILURE)");
    expect(merge([BUILD, ...FALLBACKS, job("lint", 14, "CANCELLED")], undefined, calls)).toContain("Checks / lint (CANCELLED)");
    expect(graphCalls(calls)).toHaveLength(0);
  });

  test("refuses a job with steps even when its annotation carries the billing text", () => {
    // `::error file=.github,line=1::<text>` writes the same annotation from a job that ran
    const violation = merge([BUILD, ...FALLBACKS], graph([graphRun(11, 3, [BILLING])]));
    expect(violation).toContain("checks failed on pull request #12's head commit: Checks / build (FAILURE)");
    expect(merge([BUILD, ...FALLBACKS], graph([graphRun(11, 3, [BILLING, NOTICE])]))).toContain("Checks / build (FAILURE)");
  });

  test("passes a skipped job that also carries GitHub's notices on .github, and reads every annotation's level", () => {
    const calls = [];
    expect(merge([BUILD, TEST, ...FALLBACKS], graph([billingRun(11, NOTICE), billingRun(12, NOTICE, { ...NOTICE, message: "another notice" })]), calls)).toBeUndefined();
    const query = graphCalls(calls)[0].args.find((arg) => arg.startsWith("query="));
    expect(query).toContain("annotations(first: 10) { totalCount nodes { path message annotationLevel } }");
    // the notice may come first, and up to ten annotations are read
    expect(merge([BUILD, ...FALLBACKS], graph([graphRun(11, 0, [NOTICE, BILLING])]))).toBeUndefined();
    expect(merge([BUILD, ...FALLBACKS], graph([billingRun(11, ...Array(9).fill(NOTICE))]))).toBeUndefined();
  });

  test.each([
    ["has no annotation", graphRun(11, 0, [])],
    ["has another annotation", graphRun(11, 0, [{ ...BILLING, message: "The workflow is not valid." }])],
    ["quotes the billing text inside another message", graphRun(11, 0, [{ ...BILLING, message: `Invalid input "${BILLING_TEXT}"` }])],
    ["has the billing text on another path", graphRun(11, 0, [{ ...BILLING, path: ".github/workflows/ci.yml" }])],
    ["has a second annotation", billingRun(11, { ...BILLING, message: "other" })],
    ["has more annotations than the call read", { ...billingRun(11), annotations: { totalCount: 3, nodes: billingRun(11).annotations.nodes } }],
    ["has no step count", { ...billingRun(11), steps: undefined }],
    // only notices may join the billing annotation, and only on .github
    ["has only notices", graphRun(11, 0, [NOTICE])],
    ["has the billing text only as a notice", graphRun(11, 0, [{ ...BILLING, annotationLevel: "NOTICE" }, NOTICE])],
    ["has the billing text without a level", graphRun(11, 0, [{ path: ".github", message: BILLING_TEXT }])],
    ["has the billing text as a warning", graphRun(11, 0, [{ ...BILLING, annotationLevel: "WARNING" }])],
    ["has a warning next to the billing annotation", billingRun(11, { ...NOTICE, annotationLevel: "WARNING" })],
    ["has another failure next to the billing annotation", billingRun(11, NOTICE, { ...NOTICE, annotationLevel: "FAILURE" })],
    ["has the billing annotation twice", billingRun(11, BILLING)],
    ["has a notice without a level", billingRun(11, { path: ".github", message: NOTICE.message })],
    ["has a notice on another path", billingRun(11, { ...NOTICE, path: ".github/workflows/ci.yml" })],
    ["has a notice without a path", billingRun(11, { ...NOTICE, path: null })],
    ["has more notices than the call read", { ...billingRun(11, ...Array(9).fill(NOTICE)), annotations: { totalCount: 11, nodes: billingRun(11, ...Array(9).fill(NOTICE)).annotations.nodes } }],
  ])("refuses a job that %s", (_, graphRunAnswer) => {
    expect(merge([BUILD, ...FALLBACKS], graph([graphRunAnswer]))).toContain("Checks / build (FAILURE)");
  });

  // GitHub's Actions budget wording emits the same structural failure shape on .github (dotfiles-1018).
  describe("Actions budget billing refusal wording (dotfiles-1018)", () => {
    test("passes with a passing fallback check and optional .github notices", () => {
      expect(merge([BUILD, TEST, ...FALLBACKS], graph([budgetBillingRun(11), budgetBillingRun(12)]))).toBeUndefined();
      expect(merge([BUILD, ...FALLBACKS], graph([budgetBillingRun(11, NOTICE)]))).toBeUndefined();
      expect(merge([BUILD, ...FALLBACKS], graph([graphRun(11, 0, [NOTICE, BUDGET_BILLING])]))).toBeUndefined();
      // Mixed legacy spending-limit and new Actions-budget skipped jobs in the same commit both pass with fallbacks
      expect(merge([BUILD, TEST, ...FALLBACKS], graph([billingRun(11), budgetBillingRun(12, NOTICE)]))).toBeUndefined();
      // MCP pull_request_merge shares the same billingSkippedJobs check
      expect(findMcpMergeViolation(
        { number: 12, expectedHeadSha: HEAD },
        "/repo",
        fakeGh({ view: { statusCheckRollup: [BUILD, FALLBACKS[0]] }, graphql: graph([budgetBillingRun(11, NOTICE)]) }),
      )).toBeUndefined();
    });

    test("refuses when there is no passing fallback check", () => {
      expect(merge([BUILD], graph([budgetBillingRun(11)])))
        .toContain("Checks / build (not started for billing, and no passing non-Actions check is named \"<context>: build\" or passing Actions check matches \"Checks / build\")");
      expect(findMcpMergeViolation(
        { number: 12, expectedHeadSha: HEAD },
        "/repo",
        fakeGh({ view: { statusCheckRollup: [BUILD] }, graphql: graph([budgetBillingRun(11)]) }),
      )).toContain("not started for billing");
    });

    test.each([
      ["has steps > 0", graphRun(11, 3, [BUDGET_BILLING])],
      ["has steps > 0 with a notice", graphRun(11, 3, [BUDGET_BILLING, NOTICE])],
      ["quotes the budget billing text inside another message", graphRun(11, 0, [{ ...BUDGET_BILLING, message: `Invalid input "${BUDGET_BILLING_TEXT}"` }])],
      ["has the budget billing text on another path", graphRun(11, 0, [{ ...BUDGET_BILLING, path: ".github/workflows/ci.yml" }])],
      ["has the budget billing text without a path", graphRun(11, 0, [{ ...BUDGET_BILLING, path: null }])],
      ["has the budget billing text as a notice", graphRun(11, 0, [{ ...BUDGET_BILLING, annotationLevel: "NOTICE" }])],
      ["has the budget billing text as a warning", graphRun(11, 0, [{ ...BUDGET_BILLING, annotationLevel: "WARNING" }])],
      ["has the budget billing text without a level", graphRun(11, 0, [{ path: ".github", message: BUDGET_BILLING_TEXT }])],
      ["pairs budget billing with another FAILURE annotation", budgetBillingRun(11, { path: ".github", message: "other failure", annotationLevel: "FAILURE" })],
      ["pairs budget billing with a WARNING annotation", budgetBillingRun(11, { ...NOTICE, annotationLevel: "WARNING" })],
      ["pairs budget billing with an unlevelled annotation", budgetBillingRun(11, { path: ".github", message: NOTICE.message })],
      ["pairs budget billing with a notice off .github", budgetBillingRun(11, { ...NOTICE, path: ".github/workflows/ci.yml" })],
      ["repeats the budget billing annotation twice", budgetBillingRun(11, BUDGET_BILLING)],
      ["pairs budget billing with the legacy billing annotation", budgetBillingRun(11, BILLING)],
      ["has no annotations object", { ...budgetBillingRun(11), annotations: null }],
    ])("refuses a budget-refused job that %s", (_, graphRunAnswer) => {
      expect(merge([BUILD, ...FALLBACKS], graph([graphRunAnswer]))).toContain("Checks / build (FAILURE)");
    });

    test("refuses a budget-refused run reported by another app", () => {
      expect(merge([BUILD, ...FALLBACKS], graph([budgetBillingRun(11)], "some-app"))).toContain("Checks / build (FAILURE)");
    });
  });

  test("refuses a run that another app reports, or that the call did not return", () => {
    expect(merge([BUILD, ...FALLBACKS], graph([billingRun(11)], "some-app"))).toContain("Checks / build (FAILURE)");
    expect(merge([BUILD, ...FALLBACKS], graph([billingRun(99)]))).toContain("Checks / build (FAILURE)");
    expect(merge([BUILD, ...FALLBACKS], { data: { repository: { object: null } } })).toContain("Checks / build (FAILURE)");
  });

  test("refuses a skipped job without a passing non-Actions check of its name, and names it", () => {
    const violation = merge([BUILD, TEST, FALLBACKS[0]], BOTH);
    expect(violation).toContain("checks failed on pull request #12's head commit: Checks / test (not started for billing, and no passing non-Actions check is named \"<context>: test\" or passing Actions check matches \"Checks / test\")");
    expect(violation).not.toContain("/ build");
    // a failed fallback is a failed check of its own, so the guard refuses without the GraphQL call
    expect(merge([BUILD, context("ci/circleci: build", "FAILURE")])).toContain("ci/circleci: build (FAILURE)");
    // no fallback at all, a skipped one, a name that only ends the same, and an Actions job of that name
    for (const others of [[], [run("ci/x: build", "COMPLETED", "SKIPPED", { workflowName: "" })],
      [context("ci/circleci: prebuild", "SUCCESS")], [context("build", "SUCCESS")], [job("ci: build", 13, "SUCCESS")]]) {
      expect(merge([BUILD, ...others], graph([billingRun(11)]))).toContain("Checks / build (not started for billing");
    }
  });

  test("refuses skipped jobs of different workflows that share a name, since one check cannot stand for both", () => {
    const docs = run("build", "COMPLETED", "FAILURE", { workflowName: "Docs", detailsUrl: "https://github.com/o/r/actions/runs/9/job/15" });
    const violation = merge([BUILD, docs, ...FALLBACKS], graph([billingRun(11), billingRun(15)]));
    expect(violation).toContain("Checks / build (not started for billing, and a skipped job of another workflow has the same name");
    expect(violation).toContain("Docs / build (not started for billing, and a skipped job of another workflow has the same name");
  });

  test("waits while the non-Actions check of its name is pending", () => {
    expect(merge([BUILD, context("ci/circleci: build", "PENDING")], graph([billingRun(11)])))
      .toContain("checks are still running on pull request #12's head commit: ci/circleci: build.");
    expect(merge([BUILD, run("ci/other: build", "IN_PROGRESS", "", { workflowName: "", detailsUrl: "https://ci.example/3" })], graph([billingRun(11)])))
      .toContain("checks are still running on pull request #12's head commit: ci/other: build.");
    expect(merge([BUILD, run("ci/other: build", "IN_PROGRESS", null, { workflowName: "", detailsUrl: "https://ci.example/3" })], graph([billingRun(11)])))
      .toContain("checks are still running on pull request #12's head commit: ci/other: build.");
  });

  test("applies the same finished test to billing-skipped jobs and fallback check runs (dotfiles-360)", () => {
    const stuckSkipped = run("build", "IN_PROGRESS", "FAILURE", { workflowName: "Checks", detailsUrl: "https://github.com/o/r/actions/runs/7/job/11" });
    const stuckFallbackSuccess = run("ci/other: build", "IN_PROGRESS", "SUCCESS", { workflowName: "", detailsUrl: "https://ci.example/4" });
    const stuckFallbackSkipped = run("ci/other: build", "IN_PROGRESS", "SKIPPED", { workflowName: "", detailsUrl: "https://ci.example/5" });
    const stuckFallbackFailure = run("ci/other: build", "IN_PROGRESS", "FAILURE", { workflowName: "", detailsUrl: "https://ci.example/6" });

    // billing-skipped job with non-COMPLETED status and FAILURE conclusion passes with a passing fallback
    expect(merge([stuckSkipped, FALLBACKS[0]], graph([billingRun(11)]))).toBeUndefined();
    // fallback CheckRun with non-COMPLETED status and SUCCESS conclusion counts as passed, not running
    expect(merge([BUILD, stuckFallbackSuccess], graph([billingRun(11)]))).toBeUndefined();
    expect(merge([stuckSkipped, stuckFallbackSuccess], graph([billingRun(11)]))).toBeUndefined();
    // fallback CheckRun with non-COMPLETED status and non-SUCCESS conclusion counts as finished (not running), so the skipped job fails
    expect(merge([BUILD, stuckFallbackSkipped], graph([billingRun(11)])))
      .toContain("Checks / build (not started for billing, and no passing non-Actions check is named \"<context>: build\" or passing Actions check matches \"Checks / build\")");
    expect(classifyChecks([BUILD, stuckFallbackFailure], new Set(["11"]))).toEqual({
      pending: [],
      failed: [
        "Checks / build (not started for billing, and no passing non-Actions check is named \"<context>: build\" or passing Actions check matches \"Checks / build\")",
        "ci/other: build (FAILURE)",
      ],
      actionsFailed: 0,
    });
  });

  // Tier-3 workflow_dispatch runs the same workflow and job names on self-hosted runners (dotfiles-938).
  describe("Actions workflow_dispatch fallback with matching (workflowName, name) (dotfiles-938)", () => {
    const dispatchJob = (name, id, conclusion = "SUCCESS", { workflowName = "Checks", runId = 8, status = "COMPLETED", ...extra } = {}) =>
      run(name, status, conclusion, { workflowName, detailsUrl: `https://github.com/o/r/actions/runs/${runId}/job/${id}`, ...extra });

    test("allows merge when a billing-skipped CheckRun has a passing Actions CheckRun with matching workflowName and name", () => {
      const dispatchBuild = dispatchJob("build", 21, "SUCCESS");
      const dispatchTest = dispatchJob("test", 22, "SUCCESS");
      expect(classifyChecks([BUILD, dispatchBuild], new Set(["11"]))).toEqual({ pending: [], failed: [], actionsFailed: 0 });
      expect(merge([BUILD, TEST, dispatchBuild, dispatchTest], BOTH)).toBeUndefined();
      // Stuck-status SUCCESS conclusion on the workflow_dispatch CheckRun counts as passed too
      const stuckDispatch = dispatchJob("build", 23, "SUCCESS", { status: "IN_PROGRESS" });
      expect(merge([BUILD, stuckDispatch], graph([billingRun(11)]))).toBeUndefined();
      // MCP pull_request_merge shares the same fallback check
      expect(findMcpMergeViolation(
        { number: 12, expectedHeadSha: HEAD },
        "/repo",
        fakeGh({ view: { statusCheckRollup: [BUILD, dispatchBuild] }, graphql: graph([billingRun(11)]) }),
      )).toBeUndefined();
      // If one job lacks a fallback, only that job is reported as failed
      const partial = merge([BUILD, TEST, dispatchBuild], BOTH);
      expect(partial).toContain("Checks / test (not started for billing");
      expect(partial).not.toContain("/ build");
    });

    test("blocks when the matching Actions CheckRun is still pending or failed or non-SUCCESS", () => {
      // Pending workflow_dispatch runs block with "still running"
      for (const pending of [
        dispatchJob("build", 21, "", { status: "IN_PROGRESS" }),
        dispatchJob("build", 21, null, { status: "QUEUED" }),
      ]) {
        expect(classifyChecks([BUILD, pending], new Set(["11"]))).toEqual({ pending: ["Checks / build"], failed: [], actionsFailed: 0 });
        expect(merge([BUILD, pending], graph([billingRun(11)])))
          .toContain("checks are still running on pull request #12's head commit: Checks / build.");
      }

      // Failing workflow_dispatch runs stay blocked
      for (const failed of [
        dispatchJob("build", 21, "FAILURE"),
        dispatchJob("build", 21, "CANCELLED"),
        dispatchJob("build", 21, "TIMED_OUT"),
        dispatchJob("build", 21, "FAILURE", { status: "IN_PROGRESS" }),
      ]) {
        const result = classifyChecks([BUILD, failed], new Set(["11"]));
        expect(result.failed).toHaveLength(2);
        expect(result.failed[0]).toContain("Checks / build (not started for billing");
        expect(result.failed[1]).toBe(`Checks / build (${failed.conclusion})`);
        expect(merge([BUILD, failed], graph([billingRun(11)]))).toContain(`Checks / build (${failed.conclusion})`);
      }

      // SKIPPED or NEUTRAL Actions runs did not run the checks and do not satisfy a billing-skipped job
      for (const conclusion of ["SKIPPED", "NEUTRAL"]) {
        const nonPassing = dispatchJob("build", 21, conclusion);
        expect(classifyChecks([BUILD, nonPassing], new Set(["11"])).failed)
          .toEqual(["Checks / build (not started for billing, and no passing non-Actions check is named \"<context>: build\" or passing Actions check matches \"Checks / build\")"]);
        expect(merge([BUILD, nonPassing], graph([billingRun(11)]))).toContain("Checks / build (not started for billing");
      }

      // Another billing-skipped job of the same (workflowName, name) does not satisfy itself or its peer
      const secondSkipped = dispatchJob("build", 21, "FAILURE", { runId: 9 });
      expect(merge([BUILD, secondSkipped], graph([billingRun(11), billingRun(21)]))).toContain("Checks / build (not started for billing");
    });

    test("blocks when the passing CheckRun has a different workflowName, a different name, or is not an Actions CheckRun", () => {
      const differentWorkflow = dispatchJob("build", 21, "SUCCESS", { workflowName: "Other Workflow" });
      const differentName = dispatchJob("lint", 21, "SUCCESS", { workflowName: "Checks" });
      const nonActionsSameFields = run("build", "COMPLETED", "SUCCESS", { workflowName: "Checks", detailsUrl: "https://ci.example/1" });
      for (const other of [differentWorkflow, differentName, nonActionsSameFields]) {
        expect(classifyChecks([BUILD, other], new Set(["11"])).failed)
          .toEqual(["Checks / build (not started for billing, and no passing non-Actions check is named \"<context>: build\" or passing Actions check matches \"Checks / build\")"]);
        expect(merge([BUILD, other], graph([billingRun(11)]))).toContain("Checks / build (not started for billing");
      }
      // A billing-skipped check without workflowName does not match another check lacking workflowName
      const noWorkflowSkipped = run("build", "COMPLETED", "FAILURE", { workflowName: "", detailsUrl: "https://github.com/o/r/actions/runs/7/job/11" });
      const noWorkflowPass = dispatchJob("build", 21, "SUCCESS", { workflowName: "" });
      expect(classifyChecks([noWorkflowSkipped, noWorkflowPass], new Set(["11"])).failed[0]).toContain("not started for billing");
    });

    test("keeps non-billing FAILURE CheckRuns strictly blocked even with a passing same-(workflowName, name) CheckRun", () => {
      const dispatchBuild = dispatchJob("build", 21, "SUCCESS");
      // Direct classifyChecks with empty billingSkipped
      expect(classifyChecks([BUILD, dispatchBuild])).toEqual({
        pending: [],
        failed: ["Checks / build (FAILURE)"],
        actionsFailed: 1,
      });
      // End-to-end: failed job ran steps, so GraphQL does not mark it billingSkipped
      expect(merge([BUILD, dispatchBuild], graph([graphRun(11, 3, [BILLING])]))).toContain("Checks / build (FAILURE)");
      // End-to-end: failed job had a non-billing failure annotation
      expect(merge([BUILD, dispatchBuild], graph([graphRun(11, 0, [{ path: ".github", message: "The workflow is not valid.", annotationLevel: "FAILURE" }])])))
        .toContain("Checks / build (FAILURE)");
      // A real failed workflow_dispatch alongside a billing-skipped PR run and a later passing dispatch run still blocks
      const realFailedDispatch = dispatchJob("build", 20, "FAILURE", { runId: 8 });
      const passingDispatch = dispatchJob("build", 21, "SUCCESS", { runId: 9 });
      expect(merge([BUILD, realFailedDispatch, passingDispatch], graph([billingRun(11), graphRun(20, 2, [{ path: "src/a.js", message: "test failed", annotationLevel: "FAILURE" }])])))
        .toContain("Checks / build (FAILURE)");
    });

    test("resolves ambiguous job names across workflows using exact (workflowName, name) Actions fallbacks", () => {
      const docsSkipped = run("build", "COMPLETED", "FAILURE", { workflowName: "Docs", detailsUrl: "https://github.com/o/r/actions/runs/9/job/15" });
      const checksDispatch = dispatchJob("build", 21, "SUCCESS", { workflowName: "Checks", runId: 10 });
      const docsDispatch = dispatchJob("build", 22, "SUCCESS", { workflowName: "Docs", runId: 11 });
      // Both workflows covered by their own matching Actions fallbacks -> allowed
      expect(merge([BUILD, docsSkipped, checksDispatch, docsDispatch], graph([billingRun(11), billingRun(15)]))).toBeUndefined();
      // Only Checks covered by Actions fallback; non-Actions ci/circleci: build still cannot disambiguate Docs / build
      const partial = merge([BUILD, docsSkipped, checksDispatch, FALLBACKS[0]], graph([billingRun(11), billingRun(15)]));
      expect(partial).toContain("Docs / build (not started for billing, and a skipped job of another workflow has the same name");
      expect(partial).not.toContain("Checks / build");
    });

    test("uses only the latest attempt of a workflow_dispatch run as the fallback", () => {
      const failedAttempt = dispatchJob("build", 21, "FAILURE", { runId: 8, startedAt: "2026-11-28T10:00:00Z" });
      const passedRerun = dispatchJob("build", 22, "SUCCESS", { runId: 8, startedAt: "2026-11-28T11:00:00Z" });
      expect(merge([BUILD, failedAttempt, passedRerun], graph([billingRun(11)]))).toBeUndefined();

      const passedFirst = dispatchJob("build", 21, "SUCCESS", { runId: 8, startedAt: "2026-11-28T10:00:00Z" });
      const failedRerun = dispatchJob("build", 22, "FAILURE", { runId: 8, startedAt: "2026-11-28T11:00:00Z" });
      expect(merge([BUILD, passedFirst, failedRerun], graph([billingRun(11)]))).toContain("Checks / build (FAILURE)");
    });
  });

  // Dependabot PRs on private repos omit workflow_dispatch runs from statusCheckRollup; the
  // billing GraphQL query on Commit.checkSuites also reads head-commit Actions check runs (dotfiles-1173).
  describe("head-commit workflow_dispatch checks absent from statusCheckRollup (dotfiles-1173)", () => {
    const headNode = (name, id, conclusion = "SUCCESS", { runId = 8, status = "COMPLETED", startedAt = "2026-12-29T07:10:00Z", detailsUrl } = {}) => ({
      databaseId: id,
      name,
      status,
      conclusion,
      detailsUrl: detailsUrl ?? `https://github.com/o/r/actions/runs/${runId}/job/${id}`,
      startedAt,
    });
    const suite = (workflowName, { failed = [], head = [], slug = "github-actions", totalCount = head.length, workflowRun } = {}) => ({
      app: { slug },
      workflowRun: workflowRun === undefined ? { workflow: { name: workflowName } } : workflowRun,
      checkRuns: { nodes: failed },
      headRuns: { totalCount, nodes: head },
    });
    const suitesGraph = (...nodes) => ({ data: { repository: { object: { checkSuites: { nodes } } } } });
    const compareCalls = (calls) => calls.filter((call) => typeof call.args[3] === "string" && call.args[3].includes("/compare/"));
    const runsCalls = (calls) => calls.filter((call) => typeof call.args[3] === "string" && call.args[3].includes("/actions/runs"));
    const protectionCalls = (calls) => calls.filter((call) => typeof call.args[3] === "string" && (call.args[3].includes("/branches/") || call.args[3].includes("/rules/branches/")));
    const freeRepo403 = () => ({ code: 1, stdout: "", stderr: "gh: Upgrade to GitHub Pro or make this repository public to enable this feature (HTTP 403)" });

    test("allows Bash and MCP merges when a passing head-commit workflow_dispatch suite matches a billing-skipped job absent from statusCheckRollup", () => {
      // Mirrors Dependabot PR (e.g. kb-rag#194): PR suite has billing-skipped Gate + SKIPPED downstream jobs;
      // passing workflow_dispatch suite exists only on Commit.checkSuites.
      const gateFailed = run("Gate", "COMPLETED", "FAILURE", { workflowName: "CI", detailsUrl: "https://github.com/o/r/actions/runs/7/job/11" });
      const backendSkipped = run("Backend", "COMPLETED", "SKIPPED", { workflowName: "CI", detailsUrl: "https://github.com/o/r/actions/runs/7/job/12" });
      const prSuite = suite("CI", {
        failed: [billingRun(11)],
        head: [
          headNode("Gate", 11, "FAILURE", { runId: 7 }),
          headNode("Backend", 12, "SKIPPED", { runId: 7 }),
        ],
      });
      const dispatchSuite = suite("CI", {
        head: [
          headNode("Gate", 21, "SUCCESS", { runId: 8 }),
          headNode("Backend", 22, "SUCCESS", { runId: 8 }),
          headNode("Build & Push", 23, "SKIPPED", { runId: 8 }),
        ],
      });
      const bashCalls = [];
      expect(verdict(pinned("gh pr merge 12 --squash"), {
        view: { statusCheckRollup: [gateFailed, backendSkipped] },
        graphql: suitesGraph(prSuite, dispatchSuite),
        compare: { ahead_by: 0, behind_by: 1, status: "behind" },
        calls: bashCalls,
      })).toBeUndefined();
      expect(graphCalls(bashCalls)).toHaveLength(1);
      const query = graphCalls(bashCalls)[0].args.find((arg) => arg.startsWith("query="));
      expect(query).toContain("workflowRun { workflow { name } }");
      expect(query).toContain("headRuns: checkRuns(first: 100, filterBy: {checkType: ALL})");
      expect(compareCalls(bashCalls)).toHaveLength(1);
      expect(runsCalls(bashCalls)).toHaveLength(0);

      // MCP pull_request_merge shares the same head-commit fallback check
      const mcpCalls = [];
      expect(findMcpMergeViolation(
        { number: 12, expectedHeadSha: HEAD },
        "/repo",
        fakeGh({
          view: { statusCheckRollup: [gateFailed, backendSkipped] },
          graphql: suitesGraph(prSuite, dispatchSuite),
          compare: { ahead_by: 0, behind_by: 0, status: "identical" },
          calls: mcpCalls,
        }),
      )).toBeUndefined();
      expect(compareCalls(mcpCalls)).toHaveLength(1);

      // Stuck non-COMPLETED status with SUCCESS conclusion on the head-commit run passes too
      const stuckDispatch = suite("CI", {
        head: [headNode("Gate", 21, "SUCCESS", { runId: 8, status: "IN_PROGRESS" })],
      });
      expect(merge([gateFailed], suitesGraph(prSuite, stuckDispatch))).toBeUndefined();
    });

    test("preserves base-branch compare check and fails closed when head is behind base or compare fails", () => {
      const gateFailed = run("Gate", "COMPLETED", "FAILURE", { workflowName: "CI", detailsUrl: "https://github.com/o/r/actions/runs/7/job/11" });
      const gql = suitesGraph(
        suite("CI", { failed: [billingRun(11)], head: [headNode("Gate", 11, "FAILURE", { runId: 7 })] }),
        suite("CI", { head: [headNode("Gate", 21, "SUCCESS", { runId: 8 })] }),
      );

      // Unpinned Bash merge with ahead_by > 0 refuses behind-base before missing-pin without calling requiresChecks
      const bashCalls = [];
      const behind = verdict("gh pr merge 12 --squash", {
        view: { statusCheckRollup: [gateFailed] },
        graphql: gql,
        compare: { ahead_by: 2, behind_by: 1, status: "diverged" },
        branch: freeRepo403,
        rules: freeRepo403,
        calls: bashCalls,
      });
      expect(behind).toContain("is behind main");
      expect(behind).toContain("billing-skipped fallback checks tested the head commit");
      expect(behind).not.toContain("--match-head-commit");
      expect(protectionCalls(bashCalls)).toHaveLength(0);

      // MCP merge with ahead_by > 0 refuses behind-base
      const mcpBehind = findMcpMergeViolation(
        { number: 12, expectedHeadSha: HEAD },
        "/repo",
        fakeGh({
          view: { statusCheckRollup: [gateFailed] },
          graphql: gql,
          compare: { ahead_by: 1, behind_by: 0, status: "ahead" },
          branch: freeRepo403,
          rules: freeRepo403,
        }),
      );
      expect(mcpBehind).toContain("is behind main");
      expect(mcpBehind).toContain("(1 commit ahead)");

      // Compare error fails closed
      const compareErr = verdict(pinned("gh pr merge 12 --squash"), {
        view: { statusCheckRollup: [gateFailed] },
        graphql: gql,
        compare: () => ({ code: 1, stdout: "", stderr: "gh: Internal Server Error (HTTP 500)" }),
      });
      expect(compareErr).toContain("gh could not compare");
    });

    test("fails closed when the head-commit workflow_dispatch suite is pending, failed, non-SUCCESS, truncated, or untrusted", () => {
      const gateFailed = run("Gate", "COMPLETED", "FAILURE", { workflowName: "CI", detailsUrl: "https://github.com/o/r/actions/runs/7/job/11" });
      const prSuite = suite("CI", { failed: [billingRun(11)], head: [headNode("Gate", 11, "FAILURE", { runId: 7 })] });

      // Pending matching job blocks with "still running"
      for (const pending of [
        headNode("Gate", 21, null, { runId: 8, status: "IN_PROGRESS" }),
        headNode("Gate", 21, "", { runId: 8, status: "QUEUED" }),
      ]) {
        expect(merge([gateFailed], suitesGraph(prSuite, suite("CI", { head: [pending] }))))
          .toContain("checks are still running on pull request #12's head commit: CI / Gate.");
      }

      // Matching job passed, but a sibling job in the same workflow_dispatch run is still running -> blocks
      expect(merge([gateFailed], suitesGraph(prSuite, suite("CI", {
        head: [
          headNode("Gate", 21, "SUCCESS", { runId: 8 }),
          headNode("Backend", 22, null, { runId: 8, status: "IN_PROGRESS" }),
        ],
      })))).toContain("checks are still running on pull request #12's head commit: CI / Backend.");

      // Matching job passed, but a sibling job in the same workflow_dispatch run failed (real failure) -> blocks
      expect(merge([gateFailed], suitesGraph(prSuite, suite("CI", {
        failed: [graphRun(22, 4, [{ path: "src/main.rs", message: "test failed", annotationLevel: "FAILURE" }])],
        head: [
          headNode("Gate", 21, "SUCCESS", { runId: 8 }),
          headNode("Backend", 22, "FAILURE", { runId: 8 }),
        ],
      })))).toContain("CI / Backend (FAILURE)");

      // Matching job passed, but a sibling job in the same workflow_dispatch run was also billing-skipped -> blocks
      expect(merge([gateFailed], suitesGraph(prSuite, suite("CI", {
        failed: [billingRun(22)],
        head: [
          headNode("Gate", 21, "SUCCESS", { runId: 8 }),
          headNode("Backend", 22, "FAILURE", { runId: 8 }),
        ],
      })))).toContain("CI / Backend (not started for billing");

      // SKIPPED or NEUTRAL head-commit run does not satisfy a billing-skipped job
      for (const conclusion of ["SKIPPED", "NEUTRAL"]) {
        expect(merge([gateFailed], suitesGraph(prSuite, suite("CI", {
          head: [headNode("Gate", 21, conclusion, { runId: 8 })],
        })))).toContain("CI / Gate (not started for billing");
      }

      // Truncated headRuns (totalCount > nodes.length) is ignored so it cannot hide a failed/pending job
      expect(merge([gateFailed], suitesGraph(prSuite, suite("CI", {
        head: [headNode("Gate", 21, "SUCCESS", { runId: 8 })],
        totalCount: 101,
      })))).toContain("CI / Gate (not started for billing");

      // Non-github-actions app slug, missing workflowRun, non-Actions detailsUrl, or mismatched databaseId -> ignored
      for (const badSuite of [
        suite("CI", { slug: "other-app", head: [headNode("Gate", 21, "SUCCESS", { runId: 8 })] }),
        suite("CI", { workflowRun: null, head: [headNode("Gate", 21, "SUCCESS", { runId: 8 })] }),
        suite("", { head: [headNode("Gate", 21, "SUCCESS", { runId: 8 })] }),
        suite("CI", { head: [headNode("Gate", 21, "SUCCESS", { runId: 8, detailsUrl: "https://ci.example/job/21" })] }),
        suite("CI", { head: [headNode("Gate", 999, "SUCCESS", { runId: 8, detailsUrl: "https://github.com/o/r/actions/runs/8/job/21" })] }),
      ]) {
        expect(merge([gateFailed], suitesGraph(prSuite, badSuite))).toContain("CI / Gate (not started for billing");
      }
    });

    test("fails closed on mismatched workflow/job names and never excuses non-billing failures", () => {
      const gateFailed = run("Gate", "COMPLETED", "FAILURE", { workflowName: "CI", detailsUrl: "https://github.com/o/r/actions/runs/7/job/11" });
      const prSuite = suite("CI", { failed: [billingRun(11)], head: [headNode("Gate", 11, "FAILURE", { runId: 7 })] });

      // Different workflowName or different job name stays refused
      expect(merge([gateFailed], suitesGraph(prSuite, suite("Other Workflow", {
        head: [headNode("Gate", 21, "SUCCESS", { runId: 8 })],
      })))).toContain("CI / Gate (not started for billing");
      expect(merge([gateFailed], suitesGraph(prSuite, suite("CI", {
        head: [headNode("Lint", 21, "SUCCESS", { runId: 8 })],
      })))).toContain("CI / Gate (not started for billing");

      // Real failure (steps > 0) stays refused even with a matching passing head-commit workflow_dispatch suite
      const realFailSuite = suite("CI", {
        failed: [graphRun(11, 3, [BILLING])],
        head: [headNode("Gate", 11, "FAILURE", { runId: 7 })],
      });
      const dispatchSuite = suite("CI", { head: [headNode("Gate", 21, "SUCCESS", { runId: 8 })] });
      expect(merge([gateFailed], suitesGraph(realFailSuite, dispatchSuite))).toContain("CI / Gate (FAILURE)");

      // Unrelated failing workflow_dispatch suite for a different workflow does not break a satisfied billing-skipped workflow
      const unrelatedFail = suite("Nightly Benchmark", {
        head: [headNode("bench", 31, "FAILURE", { runId: 9 })],
      });
      expect(merge([gateFailed], suitesGraph(prSuite, dispatchSuite, unrelatedFail))).toBeUndefined();
    });

    test("disambiguates shared job names across workflows and handles re-runs and superseded CANCELLED head-commit runs", () => {
      // Shared job name across two billing-skipped workflows
      const docsSkipped = run("build", "COMPLETED", "FAILURE", { workflowName: "Docs", detailsUrl: "https://github.com/o/r/actions/runs/9/job/15" });
      const bothPr = [
        suite("Checks", { failed: [billingRun(11)] }),
        suite("Docs", { failed: [billingRun(15)] }),
      ];
      const checksDispatch = suite("Checks", { head: [headNode("build", 21, "SUCCESS", { runId: 10 })] });
      const docsDispatch = suite("Docs", { head: [headNode("build", 22, "SUCCESS", { runId: 11 })] });
      expect(merge([BUILD, docsSkipped], suitesGraph(...bothPr, checksDispatch, docsDispatch))).toBeUndefined();
      const onlyChecks = merge([BUILD, docsSkipped], suitesGraph(...bothPr, checksDispatch));
      expect(onlyChecks).toContain("Docs / build (not started for billing");
      expect(onlyChecks).not.toContain("Checks / build");

      // Re-run within the same head-commit workflow_dispatch run: latest attempt decides
      const prSuite = suite("Checks", { failed: [billingRun(11)] });
      expect(merge([BUILD], suitesGraph(prSuite, suite("Checks", {
        head: [
          headNode("build", 21, "FAILURE", { runId: 8, startedAt: "2026-12-29T07:00:00Z" }),
          headNode("build", 22, "SUCCESS", { runId: 8, startedAt: "2026-12-29T07:05:00Z" }),
        ],
      })))).toBeUndefined();
      expect(merge([BUILD], suitesGraph(prSuite, suite("Checks", {
        head: [
          headNode("build", 21, "SUCCESS", { runId: 8, startedAt: "2026-12-29T07:00:00Z" }),
          headNode("build", 22, "FAILURE", { runId: 8, startedAt: "2026-12-29T07:05:00Z" }),
        ],
      })))).toContain("Checks / build (FAILURE)");

      // Earlier CANCELLED workflow_dispatch run superseded by a later passing workflow_dispatch run on the same head commit
      const calls = [];
      expect(verdict(pinned("gh pr merge 12 --squash"), {
        view: { statusCheckRollup: [BUILD] },
        graphql: suitesGraph(
          prSuite,
          suite("Checks", { head: [headNode("build", 21, "CANCELLED", { runId: 8, startedAt: "2026-12-29T07:00:00Z" })] }),
          suite("Checks", { head: [headNode("build", 22, "SUCCESS", { runId: 9, startedAt: "2026-12-29T07:05:00Z" })] }),
        ),
        actionsRuns: {
          workflow_runs: [
            { id: 8, head_sha: HEAD, event: "workflow_dispatch", run_started_at: "2026-12-29T07:00:00Z", workflow_id: 1, run_number: 1, html_url: "https://github.com/o/r/actions/runs/8" },
            { id: 9, head_sha: HEAD, event: "workflow_dispatch", run_started_at: "2026-12-29T07:05:00Z", workflow_id: 1, run_number: 2, html_url: "https://github.com/o/r/actions/runs/9" },
          ],
        },
        calls,
      })).toBeUndefined();
      expect(runsCalls(calls)).toHaveLength(1);

      // Earlier real FAILURE workflow_dispatch run is NOT superseded by a later passing workflow_dispatch run
      expect(verdict(pinned("gh pr merge 12 --squash"), {
        view: { statusCheckRollup: [BUILD] },
        graphql: suitesGraph(
          prSuite,
          suite("Checks", {
            failed: [graphRun(21, 2, [{ path: "src/a.js", message: "test failed", annotationLevel: "FAILURE" }])],
            head: [headNode("build", 21, "FAILURE", { runId: 8, startedAt: "2026-12-29T07:00:00Z" })],
          }),
          suite("Checks", { head: [headNode("build", 22, "SUCCESS", { runId: 9, startedAt: "2026-12-29T07:05:00Z" })] }),
        ),
        actionsRuns: {
          workflow_runs: [
            { id: 8, head_sha: HEAD, event: "workflow_dispatch", run_started_at: "2026-12-29T07:00:00Z", workflow_id: 1, run_number: 1, html_url: "https://github.com/o/r/actions/runs/8" },
            { id: 9, head_sha: HEAD, event: "workflow_dispatch", run_started_at: "2026-12-29T07:05:00Z", workflow_id: 1, run_number: 2, html_url: "https://github.com/o/r/actions/runs/9" },
          ],
        },
      })).toContain("Checks / build (FAILURE)");
    });
  });

  test("refuses a real failed Actions job next to a skipped one", () => {
    const violation = merge([BUILD, ...FALLBACKS, job("lint", 14)], graph([billingRun(11), graphRun(14, 5, [{ path: "src/a.js", message: "lint error" }])]));
    expect(violation).toContain("Checks / lint (FAILURE)");
    expect(violation).not.toContain("/ build");
  });

  test.each([
    ["gh exits with an error", () => ({ code: 1, stdout: "", stderr: "GraphQL: Something went wrong" }), "gh could not read the failed Actions jobs' steps and annotations (GraphQL: Something went wrong)"],
    ["gh times out", () => { throw new Error("spawnSync gh ETIMEDOUT"); }, "gh could not read the failed Actions jobs' steps and annotations (spawnSync gh ETIMEDOUT)"],
    ["gh prints no JSON", () => ({ code: 0, stdout: "<html>", stderr: "" }), "not JSON when asked to read the failed Actions jobs' steps"],
  ])("refuses when %s", (_, graphql, reason) => {
    const violation = merge([BUILD, ...FALLBACKS], graphql);
    expect(violation).toContain(reason);
    expect(violation).toContain("The guard refuses a merge it cannot check");
  });

  test("refuses once the time budget is spent before the GraphQL call", () => {
    let now = 1000;
    const realNow = Date.now;
    Date.now = () => now;
    try {
      const gh = (dir, args) => {
        if (args[0] === "pr") { now += 50; return ok({ ...VIEW, statusCheckRollup: [BUILD, ...FALLBACKS] }); }
        throw new Error("no call after the budget");
      };
      expect(findMergeViolation("gh pr merge 12", "/repo", gh, { budgetMs: 40 })).toContain("gh ran out of time to read the failed Actions jobs' steps and annotations.");
    } finally {
      Date.now = realNow;
    }
  });

  // Fallback checks test the PR head rather than GitHub's merge commit, and private GitHub Free
  // repos never set mergeStateStatus to BEHIND (dotfiles-1012).
  describe("base ancestry check for billing-skipped fallback PRs (dotfiles-1012)", () => {
    const compareCalls = (calls) => calls.filter((call) => typeof call.args[3] === "string" && call.args[3].includes("/compare/"));
    const protectionCalls = (calls) => calls.filter((call) => typeof call.args[3] === "string" && (call.args[3].includes("/branches/") || call.args[3].includes("/rules/branches/")));
    const freeRepo403 = () => ({ code: 1, stdout: "", stderr: "gh: Upgrade to GitHub Pro or make this repository public to enable this feature (HTTP 403)" });

    test("allows Bash and MCP merges when ahead_by === 0 and queries /compare/{head}...{base}?per_page=1", () => {
      for (const compare of [
        { ahead_by: 0, behind_by: 0, status: "identical" },
        { ahead_by: 0, behind_by: 4, status: "behind" },
      ]) {
        const bashCalls = [];
        expect(verdict(pinned("gh pr merge 12 --squash"), {
          view: { statusCheckRollup: [BUILD, FALLBACKS[0]] },
          graphql: graph([billingRun(11)]),
          compare,
          calls: bashCalls,
        })).toBeUndefined();
        expect(compareCalls(bashCalls)).toEqual([
          { dir: "/repo", args: ["api", "--hostname", "github.com", `repos/o/r/compare/${HEAD}...main?per_page=1`] },
        ]);

        const mcpCalls = [];
        expect(findMcpMergeViolation(
          { number: 12, expectedHeadSha: HEAD },
          "/repo",
          fakeGh({
            view: { statusCheckRollup: [BUILD, FALLBACKS[0]] },
            graphql: graph([billingRun(11)]),
            compare,
            calls: mcpCalls,
          }),
        )).toBeUndefined();
        expect(compareCalls(mcpCalls)).toEqual([
          { dir: "/repo", args: ["api", "--hostname", "github.com", `repos/o/r/compare/${HEAD}...main?per_page=1`] },
        ]);
      }

      // Also checks base ancestry for Tier-3 workflow_dispatch fallbacks
      const dispatchBuild = run("build", "COMPLETED", "SUCCESS", {
        workflowName: "Checks",
        detailsUrl: "https://github.com/o/r/actions/runs/8/job/21",
      });
      const dispatchCalls = [];
      expect(verdict(pinned("gh pr merge 12 --squash"), {
        view: { statusCheckRollup: [BUILD, dispatchBuild] },
        graphql: graph([billingRun(11)]),
        compare: { ahead_by: 0, behind_by: 2, status: "behind" },
        calls: dispatchCalls,
      })).toBeUndefined();
      expect(compareCalls(dispatchCalls)).toHaveLength(1);
    });

    test("refuses Bash and MCP merges when ahead_by > 0 without calling requiresChecks (even on private Free repos)", () => {
      const bashCalls = [];
      const bashRefusal = verdict(pinned("gh pr merge 12 --squash"), {
        view: { statusCheckRollup: [BUILD, FALLBACKS[0]] },
        graphql: graph([billingRun(11)]),
        compare: { ahead_by: 2, behind_by: 5, status: "diverged" },
        branch: freeRepo403,
        rules: freeRepo403,
        calls: bashCalls,
      });
      expect(bashRefusal).toContain("pull request #12 is behind main. Update it first (`gh pr update-branch https://github.com/o/r/pull/12`), then wait for its checks to pass.");
      expect(bashRefusal).toContain("billing-skipped fallback checks tested the head commit, which does not contain current main (2 commits ahead).");
      expect(bashRefusal).not.toContain("--auto");
      expect(protectionCalls(bashCalls)).toHaveLength(0);

      // Singular commit phrasing
      const singular = verdict(pinned("gh pr merge 12 --squash"), {
        view: { statusCheckRollup: [BUILD, FALLBACKS[0]] },
        graphql: graph([billingRun(11)]),
        compare: { ahead_by: 1, behind_by: 0, status: "ahead" },
        branch: freeRepo403,
        rules: freeRepo403,
      });
      expect(singular).toContain("(1 commit ahead).");

      const mcpCalls = [];
      const mcpRefusal = findMcpMergeViolation(
        { number: 12, expectedHeadSha: HEAD },
        "/repo",
        fakeGh({
          view: { statusCheckRollup: [BUILD, FALLBACKS[0]] },
          graphql: graph([billingRun(11)]),
          compare: { ahead_by: 6, behind_by: 3, status: "diverged" },
          branch: freeRepo403,
          rules: freeRepo403,
          calls: mcpCalls,
        }),
      );
      expect(mcpRefusal).toContain("pull request #12 is behind main. Update it first (`gh pr update-branch https://github.com/o/r/pull/12`), then wait for its checks to pass.");
      expect(mcpRefusal).toContain("billing-skipped fallback checks tested the head commit, which does not contain current main (6 commits ahead).");
      expect(mcpRefusal).not.toContain("auto=true");
      expect(protectionCalls(mcpCalls)).toHaveLength(0);

      // Tier-3 workflow_dispatch fallback with ahead_by > 0 is also refused
      const dispatchBuild = run("build", "COMPLETED", "SUCCESS", {
        workflowName: "Checks",
        detailsUrl: "https://github.com/o/r/actions/runs/8/job/21",
      });
      expect(verdict(pinned("gh pr merge 12 --squash"), {
        view: { statusCheckRollup: [BUILD, dispatchBuild] },
        graphql: graph([billingRun(11)]),
        compare: { ahead_by: 3, behind_by: 1, status: "diverged" },
        branch: freeRepo403,
        rules: freeRepo403,
      })).toContain("is behind main");
    });

    test("refuses behind-base before missing-pin and for --auto on CLEAN Free repos without calling requiresChecks", () => {
      // Unpinned Bash merge: refuses behind-base rather than asking the agent to pin a stale head
      const bashCalls = [];
      const unpinnedBash = verdict("gh pr merge 12 --squash", {
        view: { statusCheckRollup: [BUILD, FALLBACKS[0]] },
        graphql: graph([billingRun(11)]),
        compare: { ahead_by: 2, behind_by: 1, status: "diverged" },
        branch: freeRepo403,
        rules: freeRepo403,
        calls: bashCalls,
      });
      expect(unpinnedBash).toContain("is behind main");
      expect(unpinnedBash).not.toContain("--match-head-commit");
      expect(protectionCalls(bashCalls)).toHaveLength(0);

      // Unpinned MCP merge: refuses behind-base before missing expectedHeadSha
      const mcpCalls = [];
      const unpinnedMcp = findMcpMergeViolation(
        { number: 12 },
        "/repo",
        fakeGh({
          view: { statusCheckRollup: [BUILD, FALLBACKS[0]] },
          graphql: graph([billingRun(11)]),
          compare: { ahead_by: 2, behind_by: 1, status: "diverged" },
          branch: freeRepo403,
          rules: freeRepo403,
          calls: mcpCalls,
        }),
      );
      expect(unpinnedMcp).toContain("is behind main");
      expect(unpinnedMcp).not.toContain("expectedHeadSha");
      expect(protectionCalls(mcpCalls)).toHaveLength(0);

      // --auto / auto: true on a CLEAN private Free repo still refuses behind-base without calling requiresChecks
      const autoBashCalls = [];
      const autoBash = verdict(pinned("gh pr merge 12 --auto --squash"), {
        view: { mergeStateStatus: "CLEAN", statusCheckRollup: [BUILD, FALLBACKS[0]] },
        graphql: graph([billingRun(11)]),
        compare: { ahead_by: 2, behind_by: 1, status: "diverged" },
        branch: freeRepo403,
        rules: freeRepo403,
        calls: autoBashCalls,
      });
      expect(autoBash).toContain("is behind main");
      expect(protectionCalls(autoBashCalls)).toHaveLength(0);

      const autoMcpCalls = [];
      const autoMcp = findMcpMergeViolation(
        { number: 12, auto: true, expectedHeadSha: HEAD },
        "/repo",
        fakeGh({
          view: { mergeStateStatus: "CLEAN", statusCheckRollup: [BUILD, FALLBACKS[0]] },
          graphql: graph([billingRun(11)]),
          compare: { ahead_by: 2, behind_by: 1, status: "diverged" },
          branch: freeRepo403,
          rules: freeRepo403,
          calls: autoMcpCalls,
        }),
      );
      expect(autoMcp).toContain("is behind main");
      expect(protectionCalls(autoMcpCalls)).toHaveLength(0);
    });

    test("URL-encodes slash-containing base branches in the compare endpoint", () => {
      const base = "release/v2";
      const okCalls = [];
      expect(verdict(pinned("gh pr merge 12 --squash"), {
        view: { baseRefName: base, statusCheckRollup: [BUILD, FALLBACKS[0]] },
        graphql: graph([billingRun(11)]),
        compare: { ahead_by: 0, behind_by: 1, status: "behind" },
        calls: okCalls,
      })).toBeUndefined();
      expect(compareCalls(okCalls)).toEqual([
        { dir: "/repo", args: ["api", "--hostname", "github.com", `repos/o/r/compare/${HEAD}...release%2Fv2?per_page=1`] },
      ]);

      const behindCalls = [];
      const behind = findMcpMergeViolation(
        { number: 12, expectedHeadSha: HEAD },
        "/repo",
        fakeGh({
          view: { baseRefName: "fix/opencode-setup-complete", statusCheckRollup: [BUILD, FALLBACKS[0]] },
          graphql: graph([billingRun(11)]),
          compare: { ahead_by: 3, behind_by: 588, status: "diverged" },
          calls: behindCalls,
        }),
      );
      expect(behind).toContain("is behind fix/opencode-setup-complete");
      expect(behind).toContain("(3 commits ahead)");
      expect(compareCalls(behindCalls)).toEqual([
        { dir: "/repo", args: ["api", "--hostname", "github.com", `repos/o/r/compare/${HEAD}...fix%2Fopencode-setup-complete?per_page=1`] },
      ]);
    });

    test.each([
      ["gh exits with HTTP 500", () => ({ code: 1, stdout: "", stderr: "gh: Internal Server Error (HTTP 500)" }), `gh could not compare ${HEAD} with main (gh: Internal Server Error (HTTP 500))`],
      ["gh exits with HTTP 404", () => NOT_FOUND, `gh could not compare ${HEAD} with main (gh: Not Found (HTTP 404))`],
      ["gh times out", () => { throw new Error("spawnSync gh ETIMEDOUT"); }, `gh could not compare ${HEAD} with main (spawnSync gh ETIMEDOUT)`],
      ["gh returns non-JSON", () => ({ code: 0, stdout: "<html>", stderr: "" }), `not JSON when asked to compare ${HEAD} with main`],
      ["ahead_by is missing", {}, "invalid ahead_by (undefined)"],
      ["ahead_by is null", { ahead_by: null }, "invalid ahead_by (null)"],
      ["ahead_by is negative", { ahead_by: -1 }, "invalid ahead_by (-1)"],
      ["ahead_by is a float", { ahead_by: 1.5 }, "invalid ahead_by (1.5)"],
      ["ahead_by is a string", { ahead_by: "0" }, "invalid ahead_by (0)"],
      ["ahead_by is a boolean", { ahead_by: false }, "invalid ahead_by (false)"],
      ["response is null", () => ({ code: 0, stdout: "null", stderr: "" }), "invalid ahead_by (undefined)"],
      ["response is an array", () => ({ code: 0, stdout: "[]", stderr: "" }), "invalid ahead_by (undefined)"],
    ])("fails closed for Bash and MCP when compare %s", (_, compare, reason) => {
      const bashRes = verdict(pinned("gh pr merge 12 --squash"), {
        view: { statusCheckRollup: [BUILD, FALLBACKS[0]] },
        graphql: graph([billingRun(11)]),
        compare,
      });
      expect(bashRes).toContain(reason);
      expect(bashRes).toContain("The guard refuses a merge it cannot check");

      const mcpRes = findMcpMergeViolation(
        { number: 12, expectedHeadSha: HEAD },
        "/repo",
        fakeGh({
          view: { statusCheckRollup: [BUILD, FALLBACKS[0]] },
          graphql: graph([billingRun(11)]),
          compare,
        }),
      );
      expect(mcpRes).toContain(reason);
      expect(mcpRes).toContain("The guard refuses a merge it cannot check");
    });

    test("fails closed when baseRefName is empty or the time budget is spent before compare", () => {
      const noBase = verdict(pinned("gh pr merge 12 --squash"), {
        view: { baseRefName: "", statusCheckRollup: [BUILD, FALLBACKS[0]] },
        graphql: graph([billingRun(11)]),
        compare: () => { throw new Error("compare should not be called without baseRefName"); },
      });
      expect(noBase).toContain("did not include headRefOid and baseRefName");

      let now = 1000;
      const realNow = Date.now;
      Date.now = () => now;
      try {
        const gh = (dir, args) => {
          if (args[0] === "pr") return ok({ ...VIEW, statusCheckRollup: [BUILD, FALLBACKS[0]] });
          if (args[3] === "graphql" && isCiQuery(args)) {
            now += 50;
            return ok(ciFiles());
          }
          if (args[3] === "graphql") return ok(graph([billingRun(11)]));
          throw new Error("no compare call after the budget");
        };
        expect(findMergeViolation(pinned("gh pr merge 12 --squash"), "/repo", gh, { budgetMs: 40 }))
          .toContain(`gh ran out of time to compare ${HEAD} with main.`);
      } finally {
        Date.now = realNow;
      }
    });

    test("makes zero compare calls on non-fallback, failing, pending, missing-CI, superseded, BEHIND, or DIRTY PRs", () => {
      const forbidCompare = () => { throw new Error("unexpected compare call"); };

      // Ordinary Tier-1 passing PR (Bash & MCP)
      const calls = [];
      expect(verdict(pinned("gh pr merge 12 --squash"), { compare: forbidCompare, calls })).toBeUndefined();
      expect(findMcpMergeViolation(
        { number: 12, expectedHeadSha: HEAD },
        "/repo",
        fakeGh({ compare: forbidCompare, calls }),
      )).toBeUndefined();

      // Failed non-billing Actions job
      expect(verdict(pinned("gh pr merge 12 --squash"), {
        view: { statusCheckRollup: [BUILD, FALLBACKS[0]] },
        graphql: graph([graphRun(11, 2, [BILLING])]),
        compare: forbidCompare,
        calls,
      })).toContain("Checks / build (FAILURE)");

      // Billing-skipped job with missing fallback (failing)
      expect(verdict(pinned("gh pr merge 12 --squash"), {
        view: { statusCheckRollup: [BUILD] },
        graphql: graph([billingRun(11)]),
        compare: forbidCompare,
        calls,
      })).toContain("not started for billing");

      // Billing-skipped job with pending fallback
      expect(verdict(pinned("gh pr merge 12 --squash"), {
        view: { statusCheckRollup: [BUILD, context("ci/circleci: build", "PENDING")] },
        graphql: graph([billingRun(11)]),
        compare: forbidCompare,
        calls,
      })).toContain("still running");

      // Billing-skipped job whose fallback passed, but another expected workflow has no check yet
      expect(verdict(pinned("gh pr merge 12 --squash"), {
        view: { statusCheckRollup: [BUILD, FALLBACKS[0]] },
        graphql: graph([billingRun(11)]),
        ci: { files: { "lint.yml": "name: Lint\non: pull_request\njobs: {}\n" } },
        workflows: { total_count: 1, workflows: [{ path: ".github/workflows/lint.yml", state: "active" }] },
        compare: forbidCompare,
        calls,
      })).toContain('no check yet from workflow "Lint"');

      // Already BEHIND or DIRTY
      expect(verdict(pinned("gh pr merge 12 --squash"), {
        view: { mergeStateStatus: "BEHIND", statusCheckRollup: [BUILD, FALLBACKS[0]] },
        compare: forbidCompare,
        calls,
      })).toContain("is behind main");
      expect(verdict(pinned("gh pr merge 12 --squash"), {
        view: { mergeStateStatus: "DIRTY", statusCheckRollup: [BUILD, FALLBACKS[0]] },
        compare: forbidCompare,
        calls,
      })).toContain("conflicts with main");

      // Superseded FAILURE Actions job (resolved via actionsRuns, no billing-skipped fallback needed)
      const earlierFail = run("build", "COMPLETED", "FAILURE", {
        workflowName: "Checks",
        detailsUrl: "https://github.com/o/r/actions/runs/7/job/11",
        startedAt: "2026-12-20T10:00:00Z",
      });
      const laterPass = run("build", "COMPLETED", "SUCCESS", {
        workflowName: "Checks",
        detailsUrl: "https://github.com/o/r/actions/runs/8/job/12",
        startedAt: "2026-12-20T10:05:00Z",
      });
      expect(verdict(pinned("gh pr merge 12 --squash"), {
        view: { statusCheckRollup: [earlierFail, laterPass] },
        actionsRuns: {
          workflow_runs: [
            { id: 7, head_sha: HEAD, event: "pull_request", run_started_at: "2026-12-20T10:00:00Z", workflow_id: 1, run_number: 1, html_url: "https://github.com/o/r/actions/runs/7" },
            { id: 8, head_sha: HEAD, event: "pull_request", run_started_at: "2026-12-20T10:05:00Z", workflow_id: 1, run_number: 2, html_url: "https://github.com/o/r/actions/runs/8" },
          ],
        },
        compare: forbidCompare,
        calls,
      })).toBeUndefined();

      expect(compareCalls(calls)).toHaveLength(0);
    });
  });
});

// The guard expects a check from each workflow at the head commit that runs on every pull
// request, and from CircleCI where it is configured (dotfiles-291).
describe("CI that runs on every pull request", () => {
  test.each([
    ["pull_request", true],
    ["pull_request_target", true],
    ["push", false],
    [["push", "pull_request"], true],
    [["push", "schedule"], false],
    [{ pull_request: null }, true],
    [{ pull_request: {} }, true],
    [{ pull_request_target: null, push: { branches: ["main"] } }, true],
    // a filter the guard does not evaluate, or a branch filter with no base branch to test against
    [{ pull_request: { paths: ["src/**"] } }, false],
    [{ pull_request: { "paths-ignore": ["docs/**"] } }, false],
    [{ pull_request: { branches: ["main"] } }, false],
    [{ pull_request: { "branches-ignore": ["dev"] } }, false],
    [{ pull_request: { types: ["opened"] } }, false],
    [{ pull_request: { types: ["synchronize"] } }, false],
    [{ pull_request: { types: ["opened", "synchronize"] } }, true],
    [{ pull_request: { types: ["opened", "synchronize", "reopened", "labeled"] } }, true],
    [{ pull_request: { types: ["opened"] }, pull_request_target: null }, true],
    // marketing-frontend's shape: dispatch only, and dispatch with tag pushes
    [{ workflow_dispatch: null }, false],
    [{ workflow_dispatch: null, push: { tags: ["v*"] } }, false],
    [{ schedule: [{ cron: "0 0 * * *" }] }, false],
    [{ workflow_call: null }, false],
    [{ pull_request: ["opened"] }, false],
    [null, false],
    [undefined, false],
  ])("on: %j runs on every pull request: %p", (on, expected) => {
    expect(runsOnEveryPullRequest(on)).toBe(expected);
  });

  const merge = (options) => verdict(pinned("gh pr merge 12"), options);
  const CHECKS = run("test", "COMPLETED", "SUCCESS", { workflowName: "Checks" });

  test.each([
    ["no checks yet", [], { "checks.yml": PR_WORKFLOW }, 'workflow "Checks"'],
    // a fast third-party status passed before the Actions runs appeared
    ["only a third-party status", [context("license/cla", "SUCCESS")], { "checks.yml": PR_WORKFLOW }, 'workflow "Checks"'],
    ["a run of another workflow only", [run("lint", "COMPLETED", "SUCCESS", { workflowName: "Lint" })], { "checks.yml": PR_WORKFLOW }, 'workflow "Checks"'],
    ["a workflow without a name, named by its path", [], { "ci.yaml": "on:\n  pull_request:\n" }, 'workflow ".github/workflows/ci.yaml"'],
    // two workflows share a name, and only one has a workflow run
    ["one run for two workflows of the same name", [CHECKS], { "a.yml": PR_WORKFLOW, "b.yml": PR_WORKFLOW }, 'workflow "Checks"'],
    ["two missing workflows", [], { "a.yml": "name: A\non: pull_request\n", "b.yml": "name: B\non: [pull_request]\n" }, 'workflow "A", workflow "B"'],
  ])("refuses with %s", (_, rollup, files, missing) => {
    expect(merge({ view: { statusCheckRollup: rollup }, ci: { files } })).toContain(`pull request #12's head commit has no check yet from ${missing}, which run on every pull request`);
  });

  // GitHub runs pull_request_target workflows from the base branch, not the head commit.
  test("expects pull_request_target workflows from the base branch, and pull_request ones from the head commit", () => {
    const target = "name: Target\non: pull_request_target\n";
    expect(merge({ view: { statusCheckRollup: [] }, ci: { baseFiles: { "t.yml": target } } })).toContain('no check yet from workflow "Target"');
    expect(merge({ view: { statusCheckRollup: [] }, ci: { files: { "t.yml": target } } })).toBeUndefined();
    expect(merge({ view: { statusCheckRollup: [] }, ci: { baseFiles: { "checks.yml": PR_WORKFLOW } } })).toBeUndefined();
    expect(merge({ view: { statusCheckRollup: [] }, ci: { baseFiles: { "t.yml": "on: [pull_request_target\n" } } })).toContain(".github/workflows/t.yml on main does not parse as YAML");
  });

  test("keeps expecting a workflow that Actions lists as active", () => {
    const workflows = { workflows: [{ path: ".github/workflows/checks.yml", state: "active" }] };
    expect(merge({ view: { statusCheckRollup: [] }, ci: { files: { "checks.yml": PR_WORKFLOW } }, workflows })).toContain('workflow "Checks"');
  });

  test("refuses when CircleCI is configured and has not reported, also with only a CircleCI check run", () => {
    for (const rollup of [[], [CHECKS], [run("ci/circleci: build", "COMPLETED", "SUCCESS", { workflowName: undefined })]]) {
      expect(merge({ view: { statusCheckRollup: rollup }, ci: { circleci: true } })).toContain("no check yet from CircleCI");
    }
    expect(merge({ view: { statusCheckRollup: [] }, ci: { circleci: true, files: { "checks.yml": PR_WORKFLOW } } })).toContain('workflow "Checks", CircleCI');
  });

  test.each([
    ["the workflow file does not parse", { "checks.yml": "on: [pull_request\n" }, ".github/workflows/checks.yml at the head commit does not parse as YAML"],
    ["the workflow file is not a mapping", { "checks.yml": "- pull_request\n" }, ".github/workflows/checks.yml at the head commit is not a YAML mapping"],
    ["the workflow file is truncated", { "checks.yml": { type: "blob", object: { text: "on: push", isTruncated: true } } }, "gh could not read the text of .github/workflows/checks.yml"],
    ["the workflow file is binary", { "checks.yml": { type: "blob", object: { text: null, isTruncated: false } } }, "gh could not read the text of .github/workflows/checks.yml"],
  ])("refuses when %s", (_, files, reason) => {
    const violation = merge({ ci: { files } });
    expect(violation).toContain(reason);
    expect(violation).toContain("The guard refuses a merge it cannot check");
  });

  test.each([
    ["the query fails", () => ({ code: 1, stdout: "", stderr: "GraphQL: Something went wrong" }), "gh could not read the CI configuration (GraphQL: Something went wrong)"],
    ["the query times out", () => { throw new Error("spawnSync gh ETIMEDOUT"); }, "gh could not read the CI configuration (spawnSync gh ETIMEDOUT)"],
    ["the head commit is not found", () => ok(ciFiles({ head: null })), "gh could not find the head commit abc123"],
  ])("refuses when %s", (_, ci, reason) => {
    expect(merge({ ci })).toContain(reason);
  });

  test.each([
    ["no CI configuration", [], {}],
    ["dispatch, push, schedule, tag and reusable workflows only", [], {
      "ci.yml": "on:\n  workflow_dispatch:\n", "image.yml": "on:\n  workflow_dispatch:\n  push:\n    tags:\n      - v*\n",
      "nightly.yml": "on:\n  schedule:\n    - cron: '0 3 * * *'\n", "main.yml": "on:\n  push:\n    branches: [main]\n", "reuse.yml": "on: workflow_call\n" }],
    ["workflows with filtered pull request triggers", [], { "docs.yml": "on:\n  pull_request:\n    paths: [docs/**]\n", "rel.yml": "on:\n  pull_request:\n    branches: [release]\n" }],
    ["a check from the workflow", [CHECKS], { "checks.yml": PR_WORKFLOW }],
    ["a check from the workflow named by its path", [run("t", "COMPLETED", "SUCCESS", { workflowName: ".github/workflows/ci.yml" })], { "ci.yml": "on: pull_request\n" }],
    // GitHub runs only YAML files directly in .github/workflows
    ["files GitHub does not run", [], { "README.md": "on: pull_request\n", "ci.yml.disabled": "on: pull_request\n", nested: { type: "tree", object: {} } }],
  ])("passes with %s", (_, rollup, files) => {
    const calls = [];
    expect(verdict(pinned("gh pr merge 12"), { view: { statusCheckRollup: rollup }, ci: { files }, calls })).toBeUndefined();
    // one added call: the CI configuration query, and no workflow list
    expect(calls.map((call) => (call.args[0] === "pr" ? "pr" : call.args[3]))).toEqual(["pr", "graphql"]);
    expect(calls[1].args).toContain("oid=abc123");
    expect(calls[1].args).toContain("circleci=abc123:.circleci/config.yml");
    expect(calls[1].args).toContain("baseWorkflows=main:.github/workflows");
  });

  test("passes when CircleCI reported a status, or a check run through its GitHub App", () => {
    expect(merge({ view: { statusCheckRollup: [context("ci/circleci: build", "SUCCESS")] }, ci: { circleci: true } })).toBeUndefined();
    const app = run("build", "COMPLETED", "SUCCESS", { workflowName: "", detailsUrl: "https://app.circleci.com/pipelines/gh/o/r/1/workflows/w/jobs/1" });
    expect(merge({ view: { statusCheckRollup: [app] }, ci: { circleci: true } })).toBeUndefined();
    // even if .circleci/config.yml is truncated, a passing CircleCI check already satisfies the guard
    expect(merge({ view: { statusCheckRollup: [context("ci/circleci: build", "SUCCESS")] }, ci: { circleci: { text: "", isTruncated: true } } })).toBeUndefined();
  });

  // On-demand fallback configs like syz51/email-agent gate every workflow off by default (board-feedback-1237).
  describe("CircleCI opt-in fallback evaluation", () => {
    test.each([
      ["absent blob", null, false],
      ["email-agent on-demand fallback", CIRCLECI_FALLBACK, false],
      ["no spaces inside parameter brackets", "version: 2.1\nparameters:\n  run-fallback:\n    type: boolean\n    default: false\nworkflows:\n  fb:\n    when: <<pipeline.parameters.run-fallback>>\n    jobs: [test]\n", false],
      ["literal when: false", "version: 2.1\nworkflows:\n  off:\n    when: false\n    jobs: [test]\n", false],
      ["when: and with a false term and a dynamic branch term", "version: 2.1\nparameters:\n  run-fallback:\n    type: boolean\n    default: false\nworkflows:\n  fb:\n    when:\n      and:\n        - << pipeline.parameters.run-fallback >>\n        - equal: [main, << pipeline.git.branch >>]\n    jobs: [test]\n", false],
      ["when: equal false against string default", "version: 2.1\nparameters:\n  mode:\n    type: string\n    default: off\nworkflows:\n  fb:\n    when:\n      equal: [fallback, << pipeline.parameters.mode >>]\n    jobs: [test]\n", false],
      ["when: equal false against enum default", "version: 2.1\nparameters:\n  mode:\n    type: enum\n    enum: [off, fallback]\n    default: off\nworkflows:\n  fb:\n    when:\n      equal: [fallback, << pipeline.parameters.mode >>]\n    jobs: [test]\n", false],
      ["when: equal false against integer default", "version: 2.1\nparameters:\n  level:\n    type: integer\n    default: 0\nworkflows:\n  fb:\n    when:\n      equal: [1, << pipeline.parameters.level >>]\n    jobs: [test]\n", false],
      ["when: or of false terms", "version: 2.1\nparameters:\n  a:\n    type: boolean\n    default: false\nworkflows:\n  fb:\n    when:\n      or:\n        - false\n        - << pipeline.parameters.a >>\n    jobs: [test]\n", false],
      ["when: not true", "version: 2.1\nparameters:\n  skip:\n    type: boolean\n    default: true\nworkflows:\n  fb:\n    when:\n      not: << pipeline.parameters.skip >>\n    jobs: [test]\n", false],
      ["unless: true", "version: 2.1\nparameters:\n  skip:\n    type: boolean\n    default: true\nworkflows:\n  fb:\n    unless: << pipeline.parameters.skip >>\n    jobs: [test]\n", false],
      ["unless: not default-false parameter", "version: 2.1\nparameters:\n  run-fallback:\n    type: boolean\n    default: false\nworkflows:\n  fb:\n    unless:\n      not: << pipeline.parameters.run-fallback >>\n    jobs: [test]\n", false],
      ["workflows.version ignored alongside gated workflows", "version: 2.1\nparameters:\n  a:\n    type: boolean\n    default: false\nworkflows:\n  version: 2\n  fb1:\n    when: << pipeline.parameters.a >>\n    jobs: [a]\n  fb2:\n    when: false\n    jobs: [b]\n", false],
      // normal / active configs must continue expecting CircleCI
      ["ungated workflow", CIRCLECI_DEFAULT, true],
      ["default-true parameter", "version: 2.1\nparameters:\n  run-ci:\n    type: boolean\n    default: true\nworkflows:\n  ci:\n    when: << pipeline.parameters.run-ci >>\n    jobs: [test]\n", true],
      ["mixed gated and ungated workflows", "version: 2.1\nparameters:\n  run-fallback:\n    type: boolean\n    default: false\nworkflows:\n  fallback:\n    when: << pipeline.parameters.run-fallback >>\n    jobs: [a]\n  always:\n    jobs: [b]\n", true],
      ["when: equal true", "version: 2.1\nparameters:\n  mode:\n    type: string\n    default: ci\nworkflows:\n  ci:\n    when:\n      equal: [ci, << pipeline.parameters.mode >>]\n    jobs: [test]\n", true],
      ["when: or with dynamic term", "version: 2.1\nparameters:\n  run-fallback:\n    type: boolean\n    default: false\nworkflows:\n  ci:\n    when:\n      or:\n        - << pipeline.parameters.run-fallback >>\n        - equal: [main, << pipeline.git.branch >>]\n    jobs: [test]\n", true],
      ["unless: false", "version: 2.1\nworkflows:\n  ci:\n    unless: false\n    jobs: [test]\n", true],
      // fail-closed cases
      ["truncated blob", { text: CIRCLECI_FALLBACK, isTruncated: true }, true],
      ["binary / null text blob", { text: null, isTruncated: false }, true],
      ["non-blob object without text", { oid: "c1" }, true],
      ["invalid YAML", "workflows: [\n", true],
      ["non-mapping YAML", "- workflows\n", true],
      ["legacy v2.0 config without workflows", "version: 2\njobs:\n  build:\n    docker: [{ image: cimg/base:stable }]\n", true],
      ["empty workflows with version only", "version: 2.1\nworkflows:\n  version: 2\n", true],
      ["undeclared parameter", "version: 2.1\nworkflows:\n  fb:\n    when: << pipeline.parameters.missing >>\n    jobs: [test]\n", true],
      ["parameter without default", "version: 2.1\nparameters:\n  run-fallback:\n    type: boolean\nworkflows:\n  fb:\n    when: << pipeline.parameters.run-fallback >>\n    jobs: [test]\n", true],
      ["parameter default type mismatch", "version: 2.1\nparameters:\n  run-fallback:\n    type: boolean\n    default: 'false'\nworkflows:\n  fb:\n    when: << pipeline.parameters.run-fallback >>\n    jobs: [test]\n", true],
      ["string parameter in boolean when position", "version: 2.1\nparameters:\n  empty:\n    type: string\n    default: ''\nworkflows:\n  fb:\n    when: << pipeline.parameters.empty >>\n    jobs: [test]\n", true],
      ["unknown when operator (matches)", "version: 2.1\nworkflows:\n  fb:\n    when:\n      matches:\n        pattern: '^release$'\n        value: << pipeline.git.branch >>\n    jobs: [test]\n", true],
      ["both when and unless present", "version: 2.1\nworkflows:\n  fb:\n    when: false\n    unless: true\n    jobs: [test]\n", true],
      ["non-mapping parameters", "version: 2.1\nparameters: [bad]\nworkflows:\n  fb:\n    when: false\n    jobs: [test]\n", true],
      ["empty file", "", true],
      ["when nesting exceeding depth limit", `version: 2.1\nworkflows:\n  fb:\n    when: ${"{ not: ".repeat(22)}false${" }".repeat(22)}\n    jobs: [test]\n`, true],
    ])("%s -> expects CircleCI: %p", (_, input, expected) => {
      const blob = input === null ? null : typeof input === "string" ? { text: input, isTruncated: false } : input;
      expect(circleciRunsOnPullRequests(blob)).toBe(expected);
    });

    test("allows merge when CircleCI only has an opt-in fallback workflow and Actions checks pass", () => {
      const calls = [];
      expect(verdict(pinned("gh pr merge 12"), {
        view: { statusCheckRollup: [CHECKS] },
        ci: { files: { "checks.yml": PR_WORKFLOW }, circleci: CIRCLECI_FALLBACK },
        calls,
      })).toBeUndefined();
      const ciQuery = calls[1].args.find((arg) => arg.startsWith("query="));
      expect(ciQuery).toContain("circleci: object(expression: $circleci) { ... on Blob { text isTruncated } }");
      // MCP pull_request_merge shares the same logic
      expect(findMcpMergeViolation(
        { number: 12, expectedHeadSha: HEAD },
        "/repo",
        fakeGh({ view: { statusCheckRollup: [CHECKS] }, ci: { files: { "checks.yml": PR_WORKFLOW }, circleci: CIRCLECI_FALLBACK } }),
      )).toBeUndefined();
    });

    test.each([
      ["normal ungated workflow", CIRCLECI_DEFAULT],
      ["default-true parameter", "version: 2.1\nparameters:\n  run-ci:\n    type: boolean\n    default: true\nworkflows:\n  ci:\n    when: << pipeline.parameters.run-ci >>\n    jobs: [test]\n"],
      ["mixed gated and ungated workflows", "version: 2.1\nparameters:\n  run-fallback:\n    type: boolean\n    default: false\nworkflows:\n  fallback:\n    when: << pipeline.parameters.run-fallback >>\n    jobs: [a]\n  always:\n    jobs: [b]\n"],
      ["truncated config", { text: CIRCLECI_FALLBACK, isTruncated: true }],
      ["empty config file", ""],
      ["invalid YAML", "workflows: [\n"],
      ["unknown when expression", "version: 2.1\nworkflows:\n  ci:\n    when: << pipeline.git.branch >>\n    jobs: [test]\n"],
    ])("blocks merge until CircleCI reports for %s", (_, circleci) => {
      expect(merge({ view: { statusCheckRollup: [CHECKS] }, ci: { files: { "checks.yml": PR_WORKFLOW }, circleci } }))
        .toContain("no check yet from CircleCI");
    });
  });

  test("passes two workflows of the same name once each has a workflow run", () => {
    const rollup = [job("test", 1, "SUCCESS"), { ...job("test", 2, "SUCCESS"), detailsUrl: "https://github.com/o/r/actions/runs/8/job/2" }];
    expect(merge({ view: { statusCheckRollup: rollup }, ci: { files: { "a.yml": PR_WORKFLOW, "b.yml": PR_WORKFLOW } } })).toBeUndefined();
  });

  test("waits for matching pull_request / pull_request_target branch and types filters (dotfiles-758)", () => {
    const branchWorkflow = "name: Branch CI\non:\n  pull_request:\n    branches: [main]\n";
    const ignoreWorkflow = "name: Non-Dev CI\non:\n  pull_request:\n    branches-ignore: [dev]\n";
    const globTypesWorkflow = "name: Release CI\non:\n  pull_request:\n    branches:\n      - 'release/**'\n      - '!release/beta/**'\n    types: [opened, synchronize, reopened]\n";
    const targetBranchWorkflow = "name: Target Main\non:\n  pull_request_target:\n    branches: [main]\n    types: [opened, synchronize]\n";

    // Matching branch / branches-ignore / types filters block 0-check merges until CI reports
    expect(merge({ view: { statusCheckRollup: [] }, ci: { files: { "ci.yml": branchWorkflow } } }))
      .toContain('no check yet from workflow "Branch CI"');
    expect(merge({ view: { statusCheckRollup: [] }, ci: { files: { "ci.yml": ignoreWorkflow } } }))
      .toContain('no check yet from workflow "Non-Dev CI"');
    expect(merge({ view: { baseRefName: "release/v1/rc", statusCheckRollup: [] }, ci: { files: { "ci.yml": globTypesWorkflow } } }))
      .toContain('no check yet from workflow "Release CI"');
    expect(merge({ view: { statusCheckRollup: [] }, ci: { baseFiles: { "target.yml": targetBranchWorkflow } } }))
      .toContain('no check yet from workflow "Target Main"');
    // MCP pull_request_merge shares the same matching branch filter check
    expect(findMcpMergeViolation(
      { number: 12, expectedHeadSha: HEAD },
      "/repo",
      fakeGh({ view: { statusCheckRollup: [] }, ci: { files: { "ci.yml": branchWorkflow } } }),
    )).toContain('no check yet from workflow "Branch CI"');

    // Once the expected workflow reports a passing check, the merge is allowed
    const branchCheck = run("test", "COMPLETED", "SUCCESS", { workflowName: "Branch CI" });
    expect(merge({ view: { statusCheckRollup: [branchCheck] }, ci: { files: { "ci.yml": branchWorkflow } } }))
      .toBeUndefined();

    // Non-matching branch filters, negated matches, path filters, incomplete types, and unparsable patterns stay skipped
    expect(merge({ view: { baseRefName: "develop", statusCheckRollup: [] }, ci: { files: { "ci.yml": branchWorkflow } } }))
      .toBeUndefined();
    expect(merge({ view: { baseRefName: "dev", statusCheckRollup: [] }, ci: { files: { "ci.yml": ignoreWorkflow } } }))
      .toBeUndefined();
    expect(merge({ view: { baseRefName: "release/beta/1", statusCheckRollup: [] }, ci: { files: { "ci.yml": globTypesWorkflow } } }))
      .toBeUndefined();
    expect(merge({ view: { baseRefName: "release", statusCheckRollup: [] }, ci: { baseFiles: { "target.yml": targetBranchWorkflow } } }))
      .toBeUndefined();
    for (const skipped of [
      "name: PathFiltered\non:\n  pull_request:\n    branches: [main]\n    paths: [src/**]\n",
      "name: PathIgnored\non:\n  pull_request:\n    branches: [main]\n    paths-ignore: [docs/**]\n",
      "name: OpenedOnly\non:\n  pull_request:\n    branches: [main]\n    types: [opened]\n",
      "name: SyncOnly\non:\n  pull_request:\n    branches: [main]\n    types: [synchronize]\n",
      "name: Unparsable\non:\n  pull_request:\n    branches: ['release/[0-9']\n",
      "name: BothBranchFilters\non:\n  pull_request:\n    branches: [main]\n    branches-ignore: [dev]\n",
    ]) {
      expect(merge({ view: { statusCheckRollup: [] }, ci: { files: { "ci.yml": skipped } } }))
        .toBeUndefined();
    }
  });

  describe("branch and types filter evaluation (dotfiles-758)", () => {
    const pr = (filters) => ({ pull_request: filters });

    test.each([
      // exact, single-string, and case-sensitive branches
      [pr({ branches: ["main"] }), "main", true],
      [pr({ branches: ["main"] }), "develop", false],
      [pr({ branches: ["main"] }), "Main", false],
      [pr({ branches: "main" }), "main", true],
      [pr({ branches: "main" }), "dev", false],
      [pr({ branches: ["main", "release"] }), "release", true],
      // `*` (non-slash) and `**` (including `/`)
      [pr({ branches: ["*"] }), "main", true],
      [pr({ branches: ["*"] }), "release/v1", false],
      [pr({ branches: ["**"] }), "main", true],
      [pr({ branches: ["**"] }), "release/v1/beta", true],
      [pr({ branches: ["release/*"] }), "release/v1", true],
      [pr({ branches: ["release/*"] }), "release/v1/beta", false],
      [pr({ branches: ["release/*"] }), "release", false],
      [pr({ branches: ["release/**"] }), "release/v1", true],
      [pr({ branches: ["release/**"] }), "release/v1/beta", true],
      [pr({ branches: ["release/**"] }), "release", false],
      [pr({ branches: ["releases/**-alpha"] }), "releases/beta/v1-alpha", true],
      [pr({ branches: ["releases/**-alpha"] }), "releases/-alpha", true],
      [pr({ branches: ["releases/**-alpha"] }), "releases/v1-beta", false],
      [pr({ branches: ["***"] }), "a/b/c", true],
      // `?` (zero or one of preceding char) and `+` (one or more of preceding char)
      [pr({ branches: ["main?"] }), "main", true],
      [pr({ branches: ["main?"] }), "mai", true],
      [pr({ branches: ["main?"] }), "mains", false],
      [pr({ branches: ["release-+"] }), "release-", true],
      [pr({ branches: ["release-+"] }), "release---", true],
      [pr({ branches: ["release-+"] }), "release", false],
      [pr({ branches: ["v[0-9]+.[0-9]+"] }), "v1.0", true],
      [pr({ branches: ["v[0-9]+.[0-9]+"] }), "v12.34", true],
      [pr({ branches: ["v[0-9]+.[0-9]+"] }), "v1x0", false],
      [pr({ branches: ["v[0-9]+.[0-9]+"] }), "v.0", false],
      // `[...]` character classes and alphanumeric ranges
      [pr({ branches: ["release/v[1-2].0"] }), "release/v1.0", true],
      [pr({ branches: ["release/v[1-2].0"] }), "release/v2.0", true],
      [pr({ branches: ["release/v[1-2].0"] }), "release/v3.0", false],
      [pr({ branches: ["[mM]ain"] }), "main", true],
      [pr({ branches: ["[mM]ain"] }), "Main", true],
      [pr({ branches: ["[0-9a-z]+"] }), "v1", true],
      [pr({ branches: ["[0-9a-z]+"] }), "V1", false],
      // backslash escapes and literal regex metacharacters
      [pr({ branches: ["foo\\*bar"] }), "foo*bar", true],
      [pr({ branches: ["foo\\*bar"] }), "fooxbar", false],
      [pr({ branches: ["foo\\?bar"] }), "foo?bar", true],
      [pr({ branches: ["foo\\?bar"] }), "foobar", false],
      [pr({ branches: ["foo\\+bar"] }), "foo+bar", true],
      [pr({ branches: ["foo\\+bar"] }), "foooobar", false],
      [pr({ branches: ["foo\\[0\\]"] }), "foo[0]", true],
      [pr({ branches: ["foo\\\\bar"] }), "foo\\bar", true],
      [pr({ branches: ["\\!main"] }), "!main", true],
      [pr({ branches: ["\\!main"] }), "main", false],
      [pr({ branches: ["(main)"] }), "(main)", true],
      [pr({ branches: ["(main)"] }), "main", false],
      [pr({ branches: ["main|dev"] }), "main|dev", true],
      [pr({ branches: ["main|dev"] }), "main", false],
      // `!` negation ordering under `branches` (last match wins)
      [pr({ branches: ["**", "!dev"] }), "main", true],
      [pr({ branches: ["**", "!dev"] }), "dev", false],
      [pr({ branches: ["releases/**", "!releases/v1/**"] }), "releases/v2/a", true],
      [pr({ branches: ["releases/**", "!releases/v1/**"] }), "releases/v1/a", false],
      [pr({ branches: ["releases/**", "!releases/v1/**", "releases/v1/hotfix"] }), "releases/v1/hotfix", true],
      [pr({ branches: ["releases/**", "!releases/v1/**", "releases/v1/hotfix"] }), "releases/v1/other", false],
      [pr({ branches: ["!main", "**"] }), "main", true],
      [pr({ branches: ["main", "!main"] }), "main", false],
      // `branches-ignore`
      [pr({ "branches-ignore": ["dev"] }), "main", true],
      [pr({ "branches-ignore": ["dev"] }), "dev", false],
      [pr({ "branches-ignore": "dev" }), "main", true],
      [pr({ "branches-ignore": "dev" }), "dev", false],
      [pr({ "branches-ignore": ["release/**"] }), "main", true],
      [pr({ "branches-ignore": ["release/**"] }), "release/v1/a", false],
      [pr({ "branches-ignore": ["release/*"] }), "release/v1/a", true],
      // `types` filter (must include both `opened` and `synchronize`)
      [pr({ branches: ["main"], types: ["opened", "synchronize"] }), "main", true],
      [pr({ branches: ["main"], types: ["opened", "synchronize", "reopened"] }), "main", true],
      [pr({ branches: ["main"], types: ["opened"] }), "main", false],
      [pr({ branches: ["main"], types: ["synchronize"] }), "main", false],
      [pr({ branches: ["main"], types: ["opened", "reopened"] }), "main", false],
      [pr({ branches: ["main"], types: ["synchronize", "reopened"] }), "main", false],
      [pr({ branches: ["main"], types: [] }), "main", false],
      [pr({ branches: ["main"], types: "opened" }), "main", false],
      [pr({ branches: ["main"], types: null }), "main", false],
      [pr({ branches: ["main"], types: ["opened", "synchronize", 123] }), "main", false],
      [pr({ branches: ["main"], types: ["opened", "synchronize", ""] }), "main", false],
      [pr({ "branches-ignore": ["dev"], types: ["opened", "synchronize"] }), "main", true],
      [pr({ "branches-ignore": ["dev"], types: ["opened", "synchronize"] }), "dev", false],
      // path filters always stay skipped even when branches & types match
      [pr({ branches: ["main"], paths: ["src/**"] }), "main", false],
      [pr({ branches: ["main"], "paths-ignore": ["docs/**"] }), "main", false],
      [pr({ types: ["opened", "synchronize"], paths: ["src/**"] }), "main", false],
      // unparsable / invalid branch filters and patterns stay not expected
      [pr({ branches: ["main"], "branches-ignore": ["dev"] }), "main", false],
      [pr({ branches: [] }), "main", false],
      [pr({ branches: null }), "main", false],
      [pr({ branches: "" }), "main", false],
      [pr({ branches: [1] }), "1", false],
      [pr({ branches: ["main", ""] }), "main", false],
      [pr({ "branches-ignore": [] }), "main", false],
      [pr({ "branches-ignore": null }), "main", false],
      [pr({ branches: ["!dev"] }), "main", false],
      [pr({ "branches-ignore": ["!main"] }), "main", false],
      [pr({ branches: ["**", "!"] }), "main", false],
      [pr({ branches: ["main", "release/[0-9"] }), "main", false],
      [pr({ "branches-ignore": ["dev", "release/[0-9"] }), "main", false],
      [pr({ branches: ["?main"] }), "main", false],
      [pr({ branches: ["+main"] }), "main", false],
      [pr({ branches: ["*?main"] }), "main", false],
      [pr({ branches: ["**?main"] }), "main", false],
      [pr({ branches: ["*+main"] }), "main", false],
      [pr({ branches: ["a??"] }), "a", false],
      [pr({ branches: ["a++"] }), "a", false],
      [pr({ branches: ["[]"] }), "a", false],
      [pr({ branches: ["[abc"] }), "a", false],
      [pr({ branches: ["abc]"] }), "abc]", false],
      [pr({ branches: ["[^0-9]"] }), "a", false],
      [pr({ branches: ["[!0-9]"] }), "a", false],
      [pr({ branches: ["[z-a]"] }), "m", false],
      [pr({ branches: ["[a-Z]"] }), "a", false],
      [pr({ branches: ["[a-9]"] }), "a", false],
      [pr({ branches: ["[a-]"] }), "a", false],
      [pr({ branches: ["[-a]"] }), "a", false],
      [pr({ branches: ["[a-z-0]"] }), "a", false],
      [pr({ branches: ["[[a]]"] }), "a", false],
      [pr({ branches: ["main\\"] }), "main", false],
      [pr({ branches: ["{main,master}"] }), "main", false],
      [pr({ branches: ["main"], draft: false }), "main", false],
      // missing/empty base branch with branch filter stays not expected
      [pr({ branches: ["main"] }), "", false],
      [pr({ branches: ["main"] }), undefined, false],
      // pull_request_target uses the same filter rules
      [{ pull_request_target: { branches: ["main"], types: ["opened", "synchronize"] } }, "main", true],
      [{ pull_request_target: { branches: ["release"] } }, "main", false],
    ])("runsOnEveryPullRequest(%j, PR_EVENTS, %j) === %p", (on, base, expected) => {
      expect(runsOnEveryPullRequest(on, undefined, base)).toBe(expected);
    });
  });

  test("does not expect a workflow that Actions lists as disabled", () => {
    const calls = [];
    const workflows = { workflows: [{ path: ".github/workflows/checks.yml", state: "disabled_manually" }] };
    expect(verdict(pinned("gh pr merge 12"), { view: { statusCheckRollup: [] }, ci: { files: { "checks.yml": PR_WORKFLOW } }, workflows, calls })).toBeUndefined();
    expect(calls.at(-1).args[3]).toBe("repos/o/r/actions/workflows?per_page=100");
  });

  test("waits for pending and failed checks before reading the CI configuration", () => {
    const calls = [];
    expect(verdict(pinned("gh pr merge 12"), { view: { statusCheckRollup: [run("t", "QUEUED", "")] }, calls })).toContain("still running");
    expect(calls).toHaveLength(1);
  });
});

test("parseMerge reads short option groups and values", () => {
  expect(parseMerge(["-sdR", "o/r", "12"])).toMatchObject({ repo: "o/r", repoEndIndex: 1, selector: "12", admin: false });
  expect(parseMerge(["-b", "--admin", "12"])).toMatchObject({ admin: false, selector: "12", repoEndIndex: undefined });
  expect(parseMerge(["12", "-t=", "--admin"])).toMatchObject({ selector: "12", admin: true, unknown: undefined });
  expect(parseMerge(["12", "-b=", "--unknown-flag"])).toMatchObject({ selector: "12", unknown: "--unknown-flag" });
  expect(parseMerge(["12", "-R=", "--admin"])).toMatchObject({ selector: "12", repo: "=", repoEndIndex: 1, admin: true });
  expect(parseMerge(["-sdR=", "--admin", "12"])).toMatchObject({ selector: "12", repo: "=", repoEndIndex: 0, admin: true });
  expect(parseMerge(["12", "-R=o/r"])).toMatchObject({ selector: "12", repo: "o/r", repoEndIndex: 1 });
  expect(parseMerge(["12", "-R==o/r"])).toMatchObject({ selector: "12", repo: "=o/r", repoEndIndex: 1 });
  expect(parseMerge(["12", "--merge"], "o/r")).toMatchObject({ selector: "12", repo: "o/r", repoEndIndex: -1 });
  expect(parseMerge(["12", "-R", "o/r", "--match-head-commit", "$SHA"])).toMatchObject({ selector: "12", repo: "o/r", repoEndIndex: 2, unresolved: "$SHA" });
  expect(parseMerge(["12", "-t=", "--match-head-commit", "abc"])).toMatchObject({ selector: "12", matchHead: "abc" });
  expect(parseMerge(["-t=", "12"])).toMatchObject({ selector: "12", selectorIndex: 1 });
  expect(parseMerge(["--auto=false", "12"])).toMatchObject({ auto: false });
  expect(parseMerge(["12", "--match-head-commit", "abc"])).toMatchObject({ matchHead: "abc", selector: "12" });
  expect(parseMerge(["--match-head-commit=abc", "12"])).toMatchObject({ matchHead: "abc", selector: "12" });
});

// GitHub refuses a merge whose --match-head-commit is not the head, so a push after the check
// cannot merge on the checks of the commit before (dotfiles-290).
describe("pins the merge to the head commit it checked", () => {
  test.each([
    [`gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`gh pr merge 12 --squash --match-head-commit=${HEAD}`, {}],
    [`gh pr merge 12 -t= --match-head-commit ${HEAD}`, {}],
    [`cd /other && gh pr merge 12 -R o/r --match-head-commit ${HEAD} --delete-branch`, {}],
    // GitHub waits for the required checks of whatever head it merges, so this --auto needs no pin
    ["gh pr merge 12 --auto --squash", { branch: PROTECTED, view: { mergeStateStatus: "BLOCKED" } }],
    // these merge nothing now
    ["gh pr merge 12 --disable-auto", {}],
    ["gh pr merge --help", {}],
    ["gh pr merge 12", { view: { state: "MERGED", mergeStateStatus: "UNKNOWN" } }],
  ])("allows %s", (command, options) => {
    expect(verdict(command, options)).toBeUndefined();
  });

  test("refuses a merge without a pin, and names the SHA and the command to rerun", () => {
    expect(verdict("gh pr merge 12 --squash")).toBe("`gh pr merge 12 --squash`: the checks passed on pull request #12's head commit abc123. "
      + "Pin the merge to that commit, so GitHub refuses it if the head moves: `gh pr merge https://github.com/o/r/pull/12 --match-head-commit abc123 --squash`.");
    // an --auto merge that the guard checks like a direct merge
    expect(verdict("gh pr merge 12 --auto --squash")).toContain("`gh pr merge https://github.com/o/r/pull/12 --match-head-commit abc123 --auto --squash`");
    expect(verdict("gh pr merge 12 --auto", { branch: PROTECTED })).toContain("--match-head-commit abc123");
    // the rerun command quotes a word with spaces or quotes
    expect(verdict("gh pr merge 12 -t \"it's done\" -b 'a body'")).toContain("`gh pr merge https://github.com/o/r/pull/12 --match-head-commit abc123 -t 'it'\\''s done' -b 'a body'`");
  });

  // Explains why --auto / auto: true fell through to direct-merge checks (dotfiles-395).
  describe("explains why --auto fell through to direct-merge checks (dotfiles-395)", () => {
    const mcpVerdict = (toolInput, options = {}, cwd = "/repo") => findMcpMergeViolation(toolInput, cwd, fakeGh(options));
    const RULESET = [{ type: "required_status_checks" }];

    test.each(["BLOCKED", "CLEAN", "HAS_HOOKS", "UNSTABLE"])(
      "Bash --auto on unprotected base (%s) names the base branch, explains GitHub will not wait, and points to watch_pull_request",
      (mergeStateStatus) => {
        const pending = verdict("gh pr merge 12 --auto --merge", {
          view: { baseRefName: "fork", mergeStateStatus, statusCheckRollup: [run("Portable tests", "IN_PROGRESS", "")] },
        });
        expect(pending).toBe(
          "`gh pr merge 12 --auto --merge`: checks are still running on pull request #12's head commit: Checks / Portable tests. "
          + "fork requires no status checks, so GitHub would not wait and `--auto` is checked like a direct merge. "
          + "Watch the pull request (`watch_pull_request` in T3) instead of polling, and merge once checks pass.",
        );

        const failed = verdict("gh pr merge 12 --auto --merge", {
          view: { baseRefName: "fork", mergeStateStatus, statusCheckRollup: [run("Lint", "COMPLETED", "FAILURE")] },
        });
        expect(failed).toContain("fork requires no status checks, so GitHub would not wait and `--auto` is checked like a direct merge.");
        expect(failed).toContain("watch the pull request (`watch_pull_request` in T3) instead of polling, and merge once every check passes.");

        const missing = verdict("gh pr merge 12 --auto --merge", {
          view: { baseRefName: "fork", mergeStateStatus, statusCheckRollup: [] },
          ci: { files: { "checks.yml": PR_WORKFLOW } },
        });
        expect(missing).toContain("fork requires no status checks, so GitHub would not wait and `--auto` is checked like a direct merge.");
        expect(missing).toContain("Watch the pull request (`watch_pull_request` in T3) instead of polling, and merge once checks appear and pass.");

        const missingPin = verdict("gh pr merge 12 --auto --merge", {
          view: { baseRefName: "fork", mergeStateStatus },
        });
        expect(missingPin).toBe(
          "`gh pr merge 12 --auto --merge`: the checks passed on pull request #12's head commit abc123. "
          + "fork requires no status checks, so GitHub would not wait and `--auto` is checked like a direct merge and requires a head-commit pin. "
          + "Pin the merge to that commit, so GitHub refuses it if the head moves: `gh pr merge https://github.com/o/r/pull/12 --match-head-commit abc123 --auto --merge`.",
        );
      },
    );

    test("Bash --auto on unprotected base BEHIND and DIRTY explains why --auto fell through", () => {
      const behind = verdict("gh pr merge 12 --auto --squash", { view: { baseRefName: "fork", mergeStateStatus: "BEHIND" } });
      expect(behind).toContain("pull request #12 is behind fork. fork requires no status checks, so GitHub would not wait and `--auto` is checked like a direct merge.");
      expect(behind).toContain("then wait for its checks to pass. Watch the pull request (`watch_pull_request` in T3) instead of polling, and merge once checks pass.");

      const dirty = verdict("gh pr merge 12 --auto --squash", { view: { baseRefName: "fork", mergeStateStatus: "DIRTY" } });
      expect(dirty).toContain("pull request #12 conflicts with fork. fork requires no status checks, so GitHub would not wait and `--auto` is checked like a direct merge.");
      expect(dirty).toContain("watch the pull request (`watch_pull_request` in T3) instead of polling, and merge once checks pass.");
    });

    test.each([
      ["CLEAN", { branch: PROTECTED }],
      ["HAS_HOOKS", { branch: PROTECTED }],
      ["UNSTABLE", { rules: RULESET }],
    ])(
      "Bash --auto on check-requiring base in %s explains GitHub already considers the PR mergeable and --auto would merge immediately",
      (mergeStateStatus, protection) => {
        const pending = verdict("gh pr merge 12 --auto --merge", {
          ...protection,
          view: { mergeStateStatus, statusCheckRollup: [...PASSING, run("CodeQL / Analyze (rust)", "IN_PROGRESS", "", { workflowName: "" })] },
        });
        expect(pending).toBe(
          "`gh pr merge 12 --auto --merge`: checks are still running on pull request #12's head commit: CodeQL / Analyze (rust). "
          + `GitHub already considers pull request #12 mergeable (${mergeStateStatus}) because main's required checks passed, so \`--auto\` would merge immediately instead of waiting for the remaining checks. `
          + "Wait or watch (`watch_pull_request` in T3) until they finish and pass, then merge (or leave a ready PR for the dispatcher).",
        );

        const failed = verdict("gh pr merge 12 --auto --merge", {
          ...protection,
          view: { mergeStateStatus, statusCheckRollup: [...PASSING, run("Lint", "COMPLETED", "FAILURE")] },
        });
        expect(failed).toContain(`GitHub already considers pull request #12 mergeable (${mergeStateStatus}) because main's required checks passed, so \`--auto\` would merge immediately instead of waiting for the remaining checks.`);
        expect(failed).toContain("wait or watch (`watch_pull_request` in T3) until every check passes, then merge (or leave a ready PR for the dispatcher).");

        const missing = verdict("gh pr merge 12 --auto --merge", {
          ...protection,
          view: { mergeStateStatus, statusCheckRollup: [] },
          ci: { files: { "checks.yml": PR_WORKFLOW } },
        });
        expect(missing).toContain(`GitHub already considers pull request #12 mergeable (${mergeStateStatus}) because main's required checks passed, so \`--auto\` would merge immediately instead of waiting for the remaining checks.`);
        expect(missing).toContain("Wait or watch (`watch_pull_request` in T3) for their checks to appear and pass, then merge (or leave a ready PR for the dispatcher).");

        const missingPin = verdict("gh pr merge 12 --auto --merge", {
          ...protection,
          view: { mergeStateStatus },
        });
        expect(missingPin).toBe(
          "`gh pr merge 12 --auto --merge`: the checks passed on pull request #12's head commit abc123. "
          + `GitHub already considers pull request #12 mergeable (${mergeStateStatus}) because main's required checks passed, so \`--auto\` would merge immediately instead of waiting and requires a head-commit pin. `
          + "Pin the merge to that commit, so GitHub refuses it if the head moves: `gh pr merge https://github.com/o/r/pull/12 --match-head-commit abc123 --auto --merge`.",
        );
      },
    );

    test.each(["BLOCKED", "CLEAN", "UNSTABLE"])(
      "MCP pull_request_merge auto=true on unprotected base (%s) explains why auto: true fell through",
      (mergeStateStatus) => {
        const pending = mcpVerdict(
          { number: 12, auto: true, expectedHeadSha: HEAD },
          { view: { baseRefName: "fork", mergeStateStatus, statusCheckRollup: [run("Portable tests", "IN_PROGRESS", "")] } },
        );
        expect(pending).toBe(
          "pull_request_merge: checks are still running on pull request #12's head commit: Checks / Portable tests. "
          + "fork requires no status checks, so GitHub would not wait and `auto: true` is checked like a direct merge. "
          + "Watch the pull request (`watch_pull_request` in T3) instead of polling, and merge once checks pass.",
        );

        const missingPin = mcpVerdict(
          { number: 12, auto: true },
          { view: { baseRefName: "fork", mergeStateStatus } },
        );
        expect(missingPin).toBe(
          "pull_request_merge: the checks passed on pull request #12's head commit abc123. "
          + "fork requires no status checks, so GitHub would not wait and `auto: true` is checked like a direct merge and requires a head-commit pin. "
          + 'Pin the merge to that commit by passing expectedHeadSha "abc123", so GitHub refuses it if the head moves.',
        );
      },
    );

    test("MCP pull_request_merge auto=true on unprotected base BEHIND and DIRTY explains fall-through", () => {
      const behind = mcpVerdict({ number: 12, auto: true }, { view: { baseRefName: "fork", mergeStateStatus: "BEHIND" } });
      expect(behind).toContain("fork requires no status checks, so GitHub would not wait and `auto: true` is checked like a direct merge.");
      expect(behind).toContain("then wait for its checks to pass. Watch the pull request (`watch_pull_request` in T3) instead of polling, and merge once checks pass.");

      const dirty = mcpVerdict({ number: 12, auto: true }, { view: { baseRefName: "fork", mergeStateStatus: "DIRTY" } });
      expect(dirty).toContain("fork requires no status checks, so GitHub would not wait and `auto: true` is checked like a direct merge.");
      expect(dirty).toContain("watch the pull request (`watch_pull_request` in T3) instead of polling, and merge once checks pass.");
    });

    test.each([
      ["CLEAN", { branch: PROTECTED }],
      ["HAS_HOOKS", { branch: PROTECTED }],
      ["UNSTABLE", { rules: RULESET }],
    ])(
      "MCP pull_request_merge auto=true on check-requiring base in %s explains immediate merge",
      (mergeStateStatus, protection) => {
        const pending = mcpVerdict(
          { number: 12, auto: true, expectedHeadSha: HEAD },
          { ...protection, view: { mergeStateStatus, statusCheckRollup: [...PASSING, run("CodeQL", "IN_PROGRESS", "", { workflowName: "" })] } },
        );
        expect(pending).toBe(
          "pull_request_merge: checks are still running on pull request #12's head commit: CodeQL. "
          + `GitHub already considers pull request #12 mergeable (${mergeStateStatus}) because main's required checks passed, so \`auto: true\` would merge immediately instead of waiting for the remaining checks. `
          + "Wait or watch (`watch_pull_request` in T3) until they finish and pass, then merge (or leave a ready PR for the dispatcher).",
        );

        const failed = mcpVerdict(
          { number: 12, auto: true, expectedHeadSha: HEAD },
          { ...protection, view: { mergeStateStatus, statusCheckRollup: [...PASSING, run("Lint", "COMPLETED", "FAILURE")] } },
        );
        expect(failed).toContain(`GitHub already considers pull request #12 mergeable (${mergeStateStatus}) because main's required checks passed, so \`auto: true\` would merge immediately instead of waiting for the remaining checks.`);

        const missing = mcpVerdict(
          { number: 12, auto: true, expectedHeadSha: HEAD },
          { ...protection, view: { mergeStateStatus, statusCheckRollup: [] }, ci: { files: { "checks.yml": PR_WORKFLOW } } },
        );
        expect(missing).toContain(`GitHub already considers pull request #12 mergeable (${mergeStateStatus}) because main's required checks passed, so \`auto: true\` would merge immediately instead of waiting for the remaining checks.`);

        const missingPin = mcpVerdict(
          { number: 12, auto: true },
          { ...protection, view: { mergeStateStatus } },
        );
        expect(missingPin).toBe(
          "pull_request_merge: the checks passed on pull request #12's head commit abc123. "
          + `GitHub already considers pull request #12 mergeable (${mergeStateStatus}) because main's required checks passed, so \`auto: true\` would merge immediately instead of waiting and requires a head-commit pin. `
          + 'Pin the merge to that commit by passing expectedHeadSha "abc123", so GitHub refuses it if the head moves.',
        );
      },
    );

    test("keeps non-auto Bash and MCP refusals at their exact current text", () => {
      expect(verdict("gh pr merge 12 --squash", { view: { statusCheckRollup: [run("Portable tests", "IN_PROGRESS", "")] } }))
        .toBe("`gh pr merge 12 --squash`: checks are still running on pull request #12's head commit: Checks / Portable tests. Wait until they finish and pass, then merge.");
      expect(verdict("gh pr merge 12 --squash", { view: { statusCheckRollup: [run("Lint", "COMPLETED", "FAILURE")] } }))
        .toBe("`gh pr merge 12 --squash`: checks failed on pull request #12's head commit: Checks / Lint (FAILURE). Fix them; merge only once every check passes.");
      expect(verdict("gh pr merge 12 --squash", { view: { statusCheckRollup: [] }, ci: { files: { "checks.yml": PR_WORKFLOW } } }))
        .toBe('`gh pr merge 12 --squash`: pull request #12\'s head commit has no check yet from workflow "Checks", which run on every pull request, so CI may not have started. Wait for their checks to appear and pass, then merge.');
      expect(verdict("gh pr merge 12 --squash", { view: { mergeStateStatus: "DIRTY" } }))
        .toBe("`gh pr merge 12 --squash`: pull request #12 conflicts with main. Resolve the conflicts first, then wait for its checks to pass.");

      expect(mcpVerdict({ number: 12, expectedHeadSha: HEAD }, { view: { statusCheckRollup: [run("Portable tests", "IN_PROGRESS", "")] } }))
        .toBe("pull_request_merge: checks are still running on pull request #12's head commit: Checks / Portable tests. Wait until they finish and pass, then merge.");
      expect(mcpVerdict({ number: 12 }))
        .toBe('pull_request_merge: the checks passed on pull request #12\'s head commit abc123. Pin the merge to that commit by passing expectedHeadSha "abc123", so GitHub refuses it if the head moves.');
    });

    test("makes no branch-protection calls on allowed pinned --auto merges and preserves refusal if protection lookup errors on MERGEABLE_NOW", () => {
      const calls = [];
      expect(verdict(`gh pr merge 12 --auto --match-head-commit ${HEAD}`, { calls })).toBeUndefined();
      expect(calls.map((c) => (c.args[0] === "pr" ? "pr" : c.args[3]))).toEqual(["pr", "graphql"]);

      const failingProtectionGh = (dir, args) => {
        if (args[0] === "pr") return ok({ ...VIEW, mergeStateStatus: "CLEAN", statusCheckRollup: [run("CodeQL", "IN_PROGRESS", "")] });
        return { code: 1, stdout: "", stderr: "HTTP 500" };
      };
      expect(findMergeViolation("gh pr merge 12 --auto", "/repo", failingProtectionGh))
        .toBe("`gh pr merge 12 --auto`: checks are still running on pull request #12's head commit: Checks / CodeQL. Wait until they finish and pass, then merge.");
    });
  });

  // A `cd`, `ssh` or the current branch chose the pull request; the URL names it from any directory.
  test.each([
    ["cd /other && gh pr merge 12 --squash", "`gh pr merge https://github.com/o/r/pull/12 --match-head-commit abc123 --squash`"],
    ["gh pr merge --squash", "`gh pr merge https://github.com/o/r/pull/12 --match-head-commit abc123 --squash`"],
    ["gh pr merge", "`gh pr merge https://github.com/o/r/pull/12 --match-head-commit abc123`"],
    ["gh -R o/r pr merge -b body -- 12", "`gh -R o/r pr merge https://github.com/o/r/pull/12 --match-head-commit abc123 -b body --`"],
    ["ssh host gh pr merge 12 -R o/r -d", "`gh pr merge https://github.com/o/r/pull/12 --match-head-commit abc123 -R o/r -d`"],
  ])("names the pull request by its URL in the rerun command: %s", (command, rerun) => {
    expect(verdict(command)).toContain(rerun);
  });

  test.each([
    ["gh pr merge 12 --match-head-commit 0000000", {}],
    ["gh pr merge 12 --match-head-commit=0000000 --auto", { branch: PROTECTED, view: { mergeStateStatus: "BLOCKED" } }],
    // empty or sub-4-character inputs (below Git's minimum abbreviated SHA length) are not treated as short head SHAs
    ["gh pr merge 12 --match-head-commit=", {}],
    ["gh pr merge 12 --match-head-commit ''", {}],
    [`gh pr merge 12 --match-head-commit ${HEAD.slice(0, 1)}`, {}],
    [`gh pr merge 12 --match-head-commit ${HEAD.slice(0, 3)}`, {}],
    // a same-length wrong SHA that shares a leading prefix with head is still a wrong commit
    ["gh pr merge 12 --match-head-commit 990711c5", { view: { headRefOid: "990711c81234567890abcdef1234567890abcdef" } }],
  ])("refuses a non-prefix wrong pin as not the head: %s", (command, options) => {
    const head = options.view?.headRefOid ?? HEAD;
    const violation = verdict(command, options);
    expect(violation).toContain(`is not pull request #12's head commit ${head}. Wait for that commit's checks to pass,`);
    // the rerun command replaces the stale pin
    expect(violation).toMatch(new RegExp(`rerun with it: \`gh pr merge https://github\\.com/o/r/pull/12 --match-head-commit ${head}[^\`]*\`\\.$`));
    expect(violation.match(/--match-head-commit/g)).toHaveLength(3);
  });

  // An abbreviated prefix of the current head SHA is not a wrong commit: ask for the full 40-char SHA
  // without telling the agent to wait for checks (dotfiles-454).
  describe("refuses a short prefix of the head SHA with a full 40-character SHA hint (dotfiles-454)", () => {
    const FULL_HEAD = "990711c81234567890abcdef1234567890abcdef";

    test.each([
      [`gh pr merge 12 --match-head-commit ${HEAD.slice(0, 4)}`, {}, HEAD.slice(0, 4), HEAD],
      [`gh pr merge 12 --squash --match-head-commit ${FULL_HEAD.slice(0, 7)}`, { view: { headRefOid: FULL_HEAD } }, FULL_HEAD.slice(0, 7), FULL_HEAD],
      [`gh pr merge 12 --squash --match-head-commit=${FULL_HEAD.slice(0, 8)}`, { view: { headRefOid: FULL_HEAD } }, FULL_HEAD.slice(0, 8), FULL_HEAD],
      [`gh pr merge 12 --match-head-commit ${FULL_HEAD.slice(0, 12)} --auto`, { branch: PROTECTED, view: { headRefOid: FULL_HEAD, mergeStateStatus: "BLOCKED" } }, FULL_HEAD.slice(0, 12), FULL_HEAD],
    ])("refuses %s", (command, options, shortSha, fullHead) => {
      const violation = verdict(command, options);
      expect(violation).toContain(`--match-head-commit ${shortSha} is a short SHA of pull request #12's head commit; use the full 40-character SHA: rerun with `);
      expect(violation).toMatch(new RegExp(`rerun with \`gh pr merge https://github\\.com/o/r/pull/12 --match-head-commit ${fullHead}[^\`]*\`\\.$`));
      expect(violation.match(/--match-head-commit/g)).toHaveLength(3);
      expect(violation.toLowerCase()).not.toContain("wait for");
      expect(violation).not.toContain("is not pull request #12's head commit");
    });

    test("keeps extra flags in the rerun command for a short head SHA", () => {
      expect(verdict(`gh pr merge 12 --squash --match-head-commit ${FULL_HEAD.slice(0, 8)}`, { view: { headRefOid: FULL_HEAD } }))
        .toBe(
          `\`gh pr merge 12 --squash --match-head-commit ${FULL_HEAD.slice(0, 8)}\`: `
          + `--match-head-commit ${FULL_HEAD.slice(0, 8)} is a short SHA of pull request #12's head commit; `
          + `use the full 40-character SHA: rerun with \`gh pr merge https://github.com/o/r/pull/12 --match-head-commit ${FULL_HEAD} --squash\`.`,
        );
    });
  });

  test.each([
    ["gh pr merge 12 --match-head-commit \"$SHA\"", "the shell fills in `$SHA`"],
    ["gh pr merge 12 --match-head-commit $(git rev-parse HEAD)", "the shell fills in"],
    // without a head pin, a pre-merge push is still refused before calling gh
    ["git push && gh pr merge 12", "the same command also runs `git push`"],
  ])("refuses %s", (command, reason) => {
    expect(verdict(command)).toContain(reason);
  });

  test("checks the pin against the SHA from the same query as the checks", () => {
    const calls = [];
    expect(verdict("gh pr merge 12 --match-head-commit def456", { view: { headRefOid: "def456" }, calls })).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[0].args.at(-1)).toContain("headRefOid,statusCheckRollup");
    expect(calls[1].args).toContain("workflows=def456:.github/workflows");
  });
});

describe("chained commands with a pinned or top-level merge (dotfiles-756)", () => {
  const URL = "https://github.com/o/r/pull/12";

  test.each([
    // pre-merge allowlist before a merge naming its PR by number or URL and pinning --match-head-commit
    [`gh pr update-branch 12 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`gh pr update-branch 12 --rebase && gh pr merge ${URL} --squash --match-head-commit ${HEAD}`, {}],
    [`git push && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git push -u origin feature; gh pr merge 12 --squash --match-head-commit=${HEAD}`, {}],
    [`git add -A && git commit -m "fix" && git push && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git -C /repo push && gh pr merge ${URL} --match-head-commit ${HEAD}`, {}],
    [`gh pr edit 12 --body "updated summary" && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`gh pr edit 12 --title "New title" --add-label bug -F body.md && gh pr merge ${URL} --match-head-commit ${HEAD}`, {}],
    [`gh pr edit 12 -b -B && gh pr merge 12 --match-head-commit ${HEAD}`, {}],
    // post-merge commands strictly after a single top-level merge in a sequential list
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} && git push origin --delete feat`, {}],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD}; git push origin --delete feat`, {}],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD}\ngit push origin --delete feat`, {}],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} && gh run rerun 99`, {}],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} && git merge --ff-only origin/main`, {}],
    [`gh pr merge --squash --match-head-commit ${HEAD} && git push origin --delete feat`, {}],
    ["gh pr merge 12 --auto --squash && git push origin --delete feat", { branch: PROTECTED, view: { mergeStateStatus: "BLOCKED" } }],
    [`cd /other && gh pr merge 12 --squash --match-head-commit ${HEAD} && git branch -d feat && git push origin --delete feat`, {}],
    // both an allowlisted pre-merge command and a post-merge cleanup command
    [`gh pr update-branch 12 && gh pr merge 12 --squash --match-head-commit ${HEAD} && git push origin --delete feat`, {}],
    // a closed loop or function before a top-level merge does not prevent post-merge pass
    [`for i in 1; do echo ok; done && gh pr merge 12 --squash --match-head-commit ${HEAD} && git push origin --delete feat`, {}],
    // a non-background pipeline strictly after a top-level merge cannot run before the merge completes (dotfiles-959)
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} && git push | cat`, {}],
    // a benign process substitution with no mover still passes
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} > >(cat)`, {}],
  ])("allows %s", (command, options) => {
    expect(verdict(command, options)).toBeUndefined();
  });

  test("still runs GitHub checks on allowed chained merges", () => {
    expect(verdict(`gh pr update-branch 12 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, { view: { isDraft: true } }))
      .toContain("is a draft");
    expect(verdict(`gh pr update-branch 12 && gh pr merge 12 --squash --match-head-commit 0000000`))
      .toContain("is not pull request #12's head commit");
    expect(verdict(`gh pr merge 12 --squash --match-head-commit ${HEAD} && git push origin --delete feat`, { view: { mergeStateStatus: "BEHIND" } }))
      .toContain("is behind main");
  });

  test.each([
    // pre-merge commands the head pin does not cover
    [`gh pr edit 12 --base develop && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh pr edit 12 --base develop`"],
    [`gh pr edit 12 --base=develop && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh pr edit 12 --base=develop`"],
    [`gh pr edit 12 -B develop && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh pr edit 12 -B develop`"],
    [`gh pr edit 12 -Bdevelop && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh pr edit 12 -Bdevelop`"],
    [`gh pr edit 12 -b= --base develop && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh pr edit 12 -b= --base develop`"],
    [`gh pr edit 12 -b= -B develop && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh pr edit 12 -b= -B develop`"],
    [`gh pr edit 12 -R= --base develop && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh pr edit 12 -R= --base develop`"],
    [`gh pr edit 12 --body= --base develop && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh pr edit 12 --body= --base develop`"],
    [`gh pr edit 12 -bfoo --base develop && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh pr edit 12 -bfoo --base develop`"],
    [`gh pr update-branch 12 -R= --unknown && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh pr update-branch 12 -R= --unknown`"],
    [`gh pr edit 12 --unknown-flag && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh pr edit 12 --unknown-flag`"],
    [`gh pr edit 12 $OPT && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh pr edit 12 $OPT`"],
    [`gh pr -B develop edit 12 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh pr -B develop edit 12`"],
    [`gh api -X PATCH repos/o/r/pulls/12 -f base=develop && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh api -X PATCH"],
    [`gh api repos/o/r/pulls/12 -f base=develop && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh api repos/o/r/pulls/12"],
    [`gh repo edit --allow-squash-merge && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh repo edit --allow-squash-merge`"],
    [`gh pr ready 12 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh pr ready 12`"],
    [`gh pr create --title x --body y && gh pr merge --auto`, "also runs `gh pr create"],
    [`gh pr create --title x --body y && gh pr merge 12 --auto --match-head-commit ${HEAD}`, "also runs `gh pr create"],
    // commands that can change which repository gh resolves before a number-only merge without -R
    [`git remote set-url origin https://github.com/other/r.git && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git remote set-url"],
    [`git config remote.origin.url https://github.com/other/r.git && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git config"],
    [`gh repo set-default o/other && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh repo set-default o/other`"],
    // non-allowlisted or obfuscated pre-merge commands, including alongside an allowlisted one
    [`git push && gh repo edit && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh repo edit`"],
    [`git -c alias.p=push p origin HEAD && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git -c alias.p=push"],
    [`[g]it push && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `[g]it push`"],
    [`$GIT push && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `$GIT push`"],
    [`git -$OPT push && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git -$OPT push`"],
    [`git -C $DIR push && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git -C $DIR push`"],
    [`gh -R $REPO pr edit 12 --body ok && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh -R $REPO pr edit"],
    [`echo --base other | xargs gh pr edit 12 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "xargs adds arguments"],
    // selector-less or branch-selector merge with pre-merge mover
    [`gh pr checkout 13 && gh pr merge --squash --match-head-commit ${HEAD}`, "also runs `gh pr checkout 13`"],
    [`git switch feature-b && gh pr merge --squash --match-head-commit ${HEAD}`, "also runs `git switch feature-b`"],
    [`git push && gh pr merge --squash --match-head-commit ${HEAD}`, "also runs `git push`"],
    [`git push && gh pr merge feature-branch --squash --match-head-commit ${HEAD}`, "also runs `git push`"],
    // two merges in one call, even pinned
    [`gh pr merge 12 --match-head-commit ${HEAD} && gh pr merge 13 --match-head-commit ${HEAD}`, "runs another `gh pr merge`"],
    // post-merge pass does NOT hold inside a loop, function body, group, subshell, conditional, or nested script
    [`for i in 1 2; do gh pr merge 12 --squash --match-head-commit ${HEAD}; git push; done`, "inside a loop, function or group"],
    [`for ((i=0; i<2; i++)); do gh pr merge 12 --squash --match-head-commit ${HEAD}; git push; done`, "inside a loop, function or group"],
    [`while true; do gh pr merge 12 --squash --match-head-commit ${HEAD} && git push; done`, "inside a loop, function or group"],
    [`until false; do gh pr merge 12 --squash --match-head-commit ${HEAD}; git push; done`, "inside a loop, function or group"],
    [`select x in 1 2; do gh pr merge 12 --squash --match-head-commit ${HEAD}; git push; done`, "inside a loop, function or group"],
    [`repeat 2; do gh pr merge 12 --squash --match-head-commit ${HEAD}; git push; done`, "inside a loop, function or group"],
    [`f() { gh pr merge 12 --squash --match-head-commit ${HEAD}; git push; }; f`, "inside a loop, function or group"],
    [`function f { gh pr merge 12 --squash --match-head-commit ${HEAD}; git push; }; f`, "inside a loop, function or group"],
    [`f() gh pr merge 12 --squash --match-head-commit ${HEAD}; git push; f`, "inside a loop, function or group"],
    [`{ gh pr merge 12 --squash --match-head-commit ${HEAD}; git push; }`, "inside a loop, function or group"],
    [`(gh pr merge 12 --squash --match-head-commit ${HEAD} && git push)`, "inside a loop, function or group"],
    [`if true; then gh pr merge 12 --squash --match-head-commit ${HEAD}; git push; fi`, "inside a loop, function or group"],
    [`case a in a) gh pr merge 12 --squash --match-head-commit ${HEAD}; git push;; esac`, "inside a loop, function or group"],
    [`bash -c 'gh pr merge 12 --squash --match-head-commit ${HEAD} && git push'`, "inside a loop, function or group"],
    [`x=$(gh pr merge 12 --squash --match-head-commit ${HEAD}); git push`, "inside a loop, function or group"],
    // piped and backgrounded forms
    [`git push | gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} | git push`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} | cat && git push`, "in a pipeline or background job"],
    [`git push | cat && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`git push & gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} & git push`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} && git push &`, "in a pipeline or background job"],
    [`{ git push; } & gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`(git push &) && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} && (git push &)`, "in a pipeline or background job"],
    [`({ git push; echo ok; } &) && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} && ({ git push; echo ok; } &)`, "in a pipeline or background job"],
    [`({ git push; } && echo ok &) && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`((git push; echo ok) &) && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`(for i in 1; do git push; done &) && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`(if true; then git push; fi &) && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`coproc git push; gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`coproc gh pr merge 12 --squash --match-head-commit ${HEAD}; git push`, "in a pipeline or background job"],
    [`coproc { echo ok; git push; } && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`coproc NAME { echo ok; git push; } && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} && coproc { echo ok; git push; }`, "in a pipeline or background job"],
    [`coproc (echo ok; git push) && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`coproc NAME (echo ok; git push) && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} && coproc (echo ok; git push)`, "in a pipeline or background job"],
    [`coproc for i in 1; do git push; done && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    // process substitutions >(...) and <(...) run concurrently via pipe, and =(...) still checks pre-merge allowlist
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} > >(gh pr edit 12 --base develop)`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} 2> >(gh api -X PATCH repos/o/r/pulls/12 -f base=develop)`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} > >(gh repo edit)`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} &> >(gh repo edit)`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} >> >(gh repo edit)`, "in a pipeline or background job"],
    [`gh pr merge --squash --match-head-commit ${HEAD} > >(git switch other)`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} < <(git push)`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} --body-file=<(gh pr edit 12 --base develop)`, "in a pipeline or background job"],
    [`echo hi > >(git push) && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`echo hi < <(git push) && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} && echo hi > >(git push)`, "in a pipeline or background job"],
    [`(echo hi) > >(git push) && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`> >(git push) && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`cat <(gh pr merge 12 --squash --match-head-commit ${HEAD}) && git push`, "in a pipeline or background job"],
    [`echo hi > >(gh pr merge 12 --squash --match-head-commit ${HEAD}) && git push`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} >>(gh repo edit)`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} >>>(gh repo edit)`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} >|>(gh repo edit)`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} 2>>(gh repo edit)`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} 2>|>(gh repo edit)`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} <<(git push)`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} < =(gh pr edit 12 --base develop)`, "also runs `gh pr edit 12 --base develop`"],
    // quoted closing keywords inside loops, functions, conditionals, or backgrounded brace groups
    [`for i in 1 2; do echo ok; "done"; gh pr merge 12 --squash --match-head-commit ${HEAD}; git push; done`, "inside a loop, function or group"],
    [`{ echo ok; "}"; gh pr merge 12 --squash --match-head-commit ${HEAD}; git push; }`, "inside a loop, function or group"],
    [`f() { echo ok; "}"; gh pr merge 12 --squash --match-head-commit ${HEAD}; git push; }; f`, "inside a loop, function or group"],
    [`if true; then echo ok; "fi"; gh pr merge 12 --squash --match-head-commit ${HEAD}; git push; fi`, "inside a loop, function or group"],
    [`{ git push; "}"; echo ok; } & gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
  ])("refuses %s", (command, reason) => {
    const calls = [];
    const violation = verdict(command, { calls });
    expect(violation).toBeString();
    expect(violation).toContain(reason);
    expect(calls).toHaveLength(0);
  });

  test("returns a targeted refusal when gh pr ready is chained before gh pr merge (dotfiles-1069)", () => {
    const targetedCases = [
      `gh pr ready 12 && gh pr merge 12 --squash --match-head-commit ${HEAD}`,
      "gh pr ready 12 && gh pr merge 12 --auto --squash",
      `gh pr ready 12 && gh pr merge 12 --auto --squash --match-head-commit ${HEAD}`,
      "gh pr ready && gh pr merge --auto --squash",
      `gh -R o/r pr ready 12 && gh pr merge 12 -R o/r --squash --match-head-commit ${HEAD}`,
      `git push && gh pr ready 12 && gh pr merge 12 --squash --match-head-commit ${HEAD}`,
    ];
    for (const command of targetedCases) {
      const calls = [];
      const violation = verdict(command, { calls });
      expect(violation, command).toBeString();
      expect(violation, command).toContain("checks PR state before the command runs (refusing drafts)");
      expect(violation, command).toContain("ready_for_review");
      expect(violation, command).toContain("--match-head-commit");
      expect(violation, command).toContain("Run `gh pr ready` in its own shell call first, confirm checks pass, then merge in a separate call.");
      expect(violation, command).not.toContain("may push a new head or change which pull request gh merges");
      expect(calls, command).toHaveLength(0);
    }

    // Other non-allowlisted pre-merge movers (including `gh pr ready --undo`) stay on the generic mover message.
    const genericCases = [
      `gh pr edit 12 --base develop && gh pr merge 12 --squash --match-head-commit ${HEAD}`,
      `gh repo edit --allow-squash-merge && gh pr merge 12 --squash --match-head-commit ${HEAD}`,
      "gh pr create --title x --body y && gh pr merge --auto",
      `gh pr ready 12 --undo && gh pr merge 12 --squash --match-head-commit ${HEAD}`,
    ];
    for (const command of genericCases) {
      const calls = [];
      const violation = verdict(command, { calls });
      expect(violation, command).toBeString();
      expect(violation, command).toContain("may push a new head or change which pull request gh merges");
      expect(violation, command).not.toContain("ready_for_review");
      expect(calls, command).toHaveLength(0);
    }
  });
});

describe("read-only git tag and post-merge pipelines (dotfiles-959)", () => {
  test.each([
    // exact reported pattern (board-feedback-1417) and pre-merge read-only git tag pipelines
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} && git tag -l v*-nightly* --sort=-creatordate | head -5`, {}],
    [`git tag -l v*-nightly* --sort=-creatordate | head -5 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    // strictly read-only git tag forms before a merge (both pinned and unpinned-with-auto)
    [`git tag && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git tag -l && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git tag --list 'v*' && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git tag --list --sort=-creatordate --ignore-case --omit-empty --column=never --color=never 'v*' && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git tag --sort -creatordate -l 'v*' && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git tag -l --sort -creatordate 'v*' && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git tag -l --format '%(refname:short)' --points-at HEAD --contains HEAD --no-contains main --merged HEAD --no-merged main && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git tag -li 'v*' && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git tag -il 'v*' && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git tag -ln5 'v*' && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git tag -ln 'v*' && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git tag -l -- -d && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git tag -l "$PATTERN" && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git tag -v v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git tag --verify --format='%(refname:short)' v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git tag -v "$TAG" && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git tag -h && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git tag --help && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git -C /repo --no-pager tag -l 'v*' && gh pr merge 12 --squash --match-head-commit ${HEAD}`, {}],
    [`git tag -l 'v*' && gh pr merge 12 --auto --squash`, { branch: PROTECTED, view: { mergeStateStatus: "BLOCKED" } }],
    // non-background pipelines strictly after a top-level non-piped/non-backgrounded merge
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} && git push origin --delete feat | cat`, {}],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD}; git push | tee /tmp/out`, {}],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} && git push |& cat`, {}],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD}\ngit tag v1.0 | cat`, {}],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} && gh run rerun 99 | head -5`, {}],
    [`gh pr merge 12 --auto --squash && git push origin --delete feat | cat`, { branch: PROTECTED, view: { mergeStateStatus: "BLOCKED" } }],
  ])("allows %s", (command, options) => {
    expect(verdict(command, options)).toBeUndefined();
  });

  test("still runs GitHub checks on merges chained with read-only git tag or post-merge pipelines", () => {
    expect(verdict(`git tag -l 'v*' && gh pr merge 12 --squash --match-head-commit ${HEAD}`, { view: { isDraft: true } }))
      .toContain("is a draft");
    expect(verdict(`gh pr merge 12 --squash --match-head-commit ${HEAD} && git push | cat`, { view: { mergeStateStatus: "BEHIND" } }))
      .toContain("is behind main");
    expect(verdict("gh pr merge 12 --squash && git tag -l v* | head -5"))
      .toContain("Pin the merge to that commit");
  });

  test.each([
    // bare `git tag <name>` creates a tag and must stay a mover
    [`git tag v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag v1.0`"],
    [`git tag v1.0 HEAD && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag v1.0 HEAD`"],
    [`git tag -- -l && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -- -l`"],
    [`git tag -- -h && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -- -h`"],
    [`git tag - && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -`"],
    [`git tag --sort=-creatordate v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag --sort=-creatordate v1.0`"],
    // value options consuming `-l` must not fool the read-only check
    [`git tag --format -l v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag --format -l v1.0`"],
    [`git tag --contains -l v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag --contains -l v1.0`"],
    [`git tag -m -l v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -m -l v1.0`"],
    // mutating git tag flags (standalone or combined with -l/-v/-h)
    [`git tag -a v1.0 -m release && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -a v1.0 -m release`"],
    [`git tag --annotate v1.0 -m release && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag --annotate v1.0 -m release`"],
    [`git tag -s v1.0 -m release && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -s v1.0 -m release`"],
    [`git tag --sign v1.0 -m release && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag --sign v1.0 -m release`"],
    [`git tag -u KEY v1.0 -m release && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -u KEY v1.0 -m release`"],
    [`git tag --local-user=KEY v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag --local-user=KEY v1.0`"],
    [`git tag -d v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -d v1.0`"],
    [`git tag --delete v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag --delete v1.0`"],
    [`git tag -f v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -f v1.0`"],
    [`git tag --force v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag --force v1.0`"],
    [`git tag -F msg.txt v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -F msg.txt v1.0`"],
    [`git tag -e v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -e v1.0`"],
    [`git tag --trailer a=b v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag --trailer a=b v1.0`"],
    [`git tag -l -d v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -l -d v1.0`"],
    [`git tag -l --delete v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -l --delete v1.0`"],
    [`git tag -l -a v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -l -a v1.0`"],
    [`git tag -l -f v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -l -f v1.0`"],
    [`git tag -l -s v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -l -s v1.0`"],
    [`git tag -l -u KEY v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -l -u KEY v1.0`"],
    [`git tag -l -m msg v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -l -m msg v1.0`"],
    [`git tag -l -F msg.txt v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -l -F msg.txt v1.0`"],
    [`git tag -la v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -la v1.0`"],
    [`git tag -ld v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -ld v1.0`"],
    [`git tag -a --help && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -a --help`"],
    [`git tag -d -h && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -d -h`"],
    [`git tag --help -a && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag --help -a`"],
    // unknown, abbreviated, or shell-filled options stay refused (fail closed)
    [`git tag --del v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag --del v1.0`"],
    [`git tag --unknown -l && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag --unknown -l`"],
    [`git tag --list=true && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag --list=true`"],
    [`git tag -na v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -na v1.0`"],
    [`git tag $OPT -l && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag $OPT -l`"],
    [`git tag ?m -l v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag ?m -l v1.0`"],
    [`git tag * -l v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag * -l v1.0`"],
    [`git tag [-]* -v v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag [-]* -v v1.0`"],
    [`git tag --sort ?m -l v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag --sort ?m -l v1.0`"],
    [`git tag --sort=?m -l v1.0 && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag --sort=?m -l v1.0`"],
    [`git tag --sort=$SORT -l && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag --sort=$SORT -l`"],
    [`git tag --sort $SORT -l && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag --sort $SORT -l`"],
    [`git tag -l --$OPT && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -l --$OPT`"],
    [`git tag -l -$OPT && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git tag -l -$OPT`"],
    // expanded, globbed, or `--` leading git global options must fail closed before identifying `tag` or read-only subcommands
    [`git --$OPT tag remote set-url origin https://evil/r -v && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git --$OPT tag"],
    [`git -$OPT tag push -v && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git -$OPT tag push -v`"],
    [`git -? tag push -v && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git -? tag push -v`"],
    [`git -C $DIR tag -l && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git -C $DIR tag -l`"],
    [`git -C * tag -l && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git -C * tag -l`"],
    [`git -- tag -l && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git -- tag -l`"],
    [`git --$OPT status remote set-url origin https://evil/r && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `git --$OPT status"],
    // xargs-appended git tag stays a mover
    [`echo v1.0 | xargs git tag && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`echo v1.0 | xargs git tag -l && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    // piped/background/nested/second-merge regressions remain blocked
    [`git tag v1.0 | cat && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} | cat && git push | cat`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} && git push | cat &`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD}; git push | cat &`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} && (git push | cat &)`, "in a pipeline or background job"],
    [`for i in 1 2; do gh pr merge 12 --squash --match-head-commit ${HEAD} && git push | cat; done`, "in a pipeline or background job"],
    [`(gh pr merge 12 --squash --match-head-commit ${HEAD} && git push | cat)`, "in a pipeline or background job"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} && echo ok | gh pr merge 13 --squash --match-head-commit ${HEAD}`, "runs another `gh pr merge`"],
    [`gh pr merge 12 --squash --match-head-commit ${HEAD} && gh pr merge 13 --squash --match-head-commit ${HEAD} | cat`, "runs another `gh pr merge`"],
  ])("refuses %s", (command, reason) => {
    const calls = [];
    const violation = verdict(command, { calls });
    expect(violation).toBeString();
    expect(violation).toContain(reason);
    expect(calls).toHaveLength(0);
  });
});

describe("the hook", () => {
  let root;
  let bin;
  const env = () => ({ ...process.env, AGENT_BOARD_HOOKS: "off", PATH: `${bin}:${process.env.PATH}`, FAKE_GH_LOG: join(root, "log") });
  const hook = (stdin, extraEnv = {}) => {
    const result = Bun.spawnSync({ cmd: [process.execPath, HOOK], stdin: Buffer.from(stdin), env: { ...env(), ...extraEnv } });
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };
  const bash = (command, extraEnv) => hook(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: root }), extraEnv);
  // Every reply also answers the CI configuration query: no workflows at the head commit.
  const reply = (value) => writeFileSync(join(root, "reply"), JSON.stringify({ ...value, data: { ...value.data, repository: { ...ciFiles().data.repository, ...value.data?.repository } } }));

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "guard-pr-merge-"));
    bin = join(root, "bin");
    Bun.spawnSync({ cmd: ["mkdir", bin] });
    // A fake gh: logs its arguments and GH_REPO, then prints the reply file or fails.
    writeFileSync(join(bin, "gh"), [
      "#!/bin/sh",
      'echo "GH_REPO=$GH_REPO $*" >> "$FAKE_GH_LOG"',
      'if [ -n "$FAKE_GH_SLEEP" ]; then sleep "$FAKE_GH_SLEEP"; fi',
      'if [ -n "$FAKE_GH_FAIL" ]; then echo "$FAKE_GH_FAIL" >&2; exit 1; fi',
      `cat "${join(root, "reply")}"`,
      "",
    ].join("\n"));
    chmodSync(join(bin, "gh"), 0o755);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("blocks a draft with exit 2 and the reason", () => {
    reply({ ...VIEW, isDraft: true });
    const result = bash("gh pr merge 12 --squash");
    expect(result.code).toBe(2);
    expect(result.stderr).toStartWith("Blocked by the guard-pr-merge hook: `gh pr merge 12 --squash`: pull request #12 is a draft.");
  });

  test("allows a merge whose checks pass, and gh sees GH_REPO from the environment", () => {
    reply(VIEW);
    rmSync(join(root, "log"), { force: true });
    expect(bash(pinned("gh pr merge 12 --squash"), { GH_REPO: "o/r" })).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(readFileSync(join(root, "log"), "utf8")).toStartWith("GH_REPO=o/r pr view 12 --json");
  });

  // The guard refuses and never rewrites the command, so it prints no updatedInput (dotfiles-290).
  test("blocks a merge without the head pin, names the SHA and the command, and prints nothing on stdout", () => {
    reply(VIEW);
    const result = bash("cd /tmp && gh pr merge 12 --squash -R o/r");
    expect(result).toEqual({ code: 2, stdout: "",
      stderr: "Blocked by the guard-pr-merge hook: `gh pr merge 12 --squash -R o/r`: the checks passed on pull request #12's head commit abc123. "
        + "Pin the merge to that commit, so GitHub refuses it if the head moves: `gh pr merge https://github.com/o/r/pull/12 --match-head-commit abc123 --squash -R o/r`.\n" });
    const stale = bash("gh pr merge 12 --squash --match-head-commit 0000000");
    expect(stale.code).toBe(2);
    expect(stale.stderr).toContain("--match-head-commit 0000000 is not pull request #12's head commit abc123.");
    const shortPin = bash(`gh pr merge 12 --squash --match-head-commit ${HEAD.slice(0, 4)}`);
    expect(shortPin.code).toBe(2);
    expect(shortPin.stdout).toBe("");
    expect(shortPin.stderr).toContain(`--match-head-commit ${HEAD.slice(0, 4)} is a short SHA of pull request #12's head commit; use the full 40-character SHA: rerun with \`gh pr merge https://github.com/o/r/pull/12 --match-head-commit ${HEAD} --squash\`.`);
    expect(shortPin.stderr.toLowerCase()).not.toContain("wait for");
  });

  test("blocks when gh fails", () => {
    const result = bash("gh pr merge 12", { FAKE_GH_FAIL: "HTTP 502" });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("gh could not read the pull request (HTTP 502)");
  });

  test("stops a gh call that runs past its timeout", () => {
    const saved = { PATH: process.env.PATH, FAKE_GH_SLEEP: process.env.FAKE_GH_SLEEP, FAKE_GH_LOG: process.env.FAKE_GH_LOG };
    Object.assign(process.env, { PATH: env().PATH, FAKE_GH_SLEEP: "5", FAKE_GH_LOG: join(root, "log") });
    try {
      const started = Date.now();
      expect(() => runGh(root, ["pr", "view"], 300)).toThrow();
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  test.each([
    ["a line continuation inside the subcommand", "gh pr m\\\nerge 12 --admin", "--admin bypasses"],
    ["a line continuation splitting every token", "g\\\nh p\\\nr m\\\nerge --admin 999999", "--admin bypasses"],
    ["a line continuation splitting gh with a brace-expanded subcommand", "g\\\nh pr {m,v}erge 12", "the shell fills in the gh pr subcommand"],
    ["a brace-expanded command name", "{g,x}h pr merge 12", "the shell fills in the command name"],
    ["a brace-expanded subcommand", "gh pr {m,v}erge 12", "the shell fills in the gh pr subcommand"],
    ["an opaque xargs brace-placeholder command", "printf 'foo\\n' | xargs -I{} {}", "xargs runs the words it reads"],
    ["an opaque xargs command without gh or metacharacters", "xargs sudo < cmds", "xargs runs the words it reads"],
    ["an opaque xargs command via env -S without space", "env -Sxargs sudo < cmds", "xargs runs the words it reads"],
    ["an opaque xargs command via env -S with escaped space", "env -S 'xargs\\_sudo' < cmds", "xargs runs the words it reads"],
    ["an opaque xargs command split by a line continuation", "x\\\nargs sudo < cmds", "xargs runs the words it reads"],
    ["an opaque xargs command with quotes inside xargs", 'x"a"rgs sudo < cmds', "xargs runs the words it reads"],
    ["an opaque xargs command with a backslash inside xargs", "x\\args sudo < cmds", "xargs runs the words it reads"],
    ["a subcommand the shell fills in mid-word", "gh pr mer${E}ge 12 --admin", "the shell fills in"],
    ["a subcommand from a command substitution", "gh pr \"$(printf m)erge\" 12", "the shell fills in"],
    ["an ANSI-C quoted subcommand", "gh pr $'\\x6derge' 12", "the shell fills in"],
  ])("blocks %s", (_, command, reason) => {
    const result = bash(command);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(reason);
  });

  test("allows benign brace-expanded and xargs commands through the prefilter", () => {
    for (const command of [
      "echo {a,b}",
      "find . | xargs grep foo",
      "ls | xargs rm -f",
      "git ls-files | xargs wc -l",
      "xargs < cmds",
    ]) {
      expect(bash(command), command).toEqual({ code: 0, stdout: "", stderr: "" });
    }
  });

  test("enforces active main-merge sentinel leases end-to-end via BOARD_BIN (dotfiles-1070)", () => {
    const fakeBoard = join(root, "fake-board");
    const boardLog = join(root, "board.log");
    writeFileSync(fakeBoard, [
      "#!/bin/sh",
      'echo "$*" >> "$FAKE_BOARD_LOG"',
      'if [ -n "$FAKE_BOARD_FAIL_LIST" ] && [ "$2" != "--mine" ]; then echo "$FAKE_BOARD_FAIL_LIST" >&2; exit 1; fi',
      'if [ "$2" = "--mine" ]; then',
      '  if [ -n "$FAKE_BOARD_FAIL_MINE" ]; then echo "$FAKE_BOARD_FAIL_MINE" >&2; exit 1; fi',
      '  printf "%s\\n" "${FAKE_BOARD_MINE:-[]}"',
      "else",
      '  printf "%s\\n" "${FAKE_BOARD_LEASES:-[]}"',
      "fi",
      "",
    ].join("\n"));
    chmodSync(fakeBoard, 0o755);

    const vpsView = { ...VIEW, number: 286, url: "https://github.com/syz51/vps/pull/286" };
    const holderLease = {
      id: 463,
      agent: "t3:mcp:holder",
      task: "vps-476",
      repo: "github.com/syz51/vps",
      glob: "main-merge",
      created_at: "2026-12-25T07:10:10.509Z",
      expires_at: "2026-12-25T08:16:07.570Z",
    };
    reply(vpsView);

    // Non-holder is blocked with exit 2 and lease details
    rmSync(boardLog, { force: true });
    const blocked = bash(pinned("gh pr merge 286 --squash"), {
      AGENT_BOARD_HOOKS: "",
      BOARD_BIN: fakeBoard,
      FAKE_BOARD_LOG: boardLog,
      FAKE_BOARD_LEASES: JSON.stringify([holderLease]),
      FAKE_BOARD_MINE: "[]",
    });
    expect(blocked.code).toBe(2);
    expect(blocked.stderr).toContain("Blocked by the guard-pr-merge hook:");
    expect(blocked.stderr).toContain("`main-merge` sentinel lease #463 for vps-476 by t3:mcp:holder");
    expect(blocked.stderr).toContain("board leases --repo github.com/syz51/vps");
    expect(readFileSync(boardLog, "utf8").trim().split("\n")).toEqual([
      "leases --repo github.com/syz51/vps --json",
      "leases --mine --repo github.com/syz51/vps --json",
    ]);

    // Lease holder is allowed
    const allowed = bash(pinned("gh pr merge 286 --squash"), {
      AGENT_BOARD_HOOKS: "",
      BOARD_BIN: fakeBoard,
      FAKE_BOARD_LOG: boardLog,
      FAKE_BOARD_LEASES: JSON.stringify([holderLease]),
      FAKE_BOARD_MINE: JSON.stringify([holderLease]),
    });
    expect(allowed).toEqual({ code: 0, stdout: "", stderr: "" });

    // AGENT_BOARD_HOOKS=off skips board check completely
    rmSync(boardLog, { force: true });
    const hooksOff = bash(pinned("gh pr merge 286 --squash"), {
      AGENT_BOARD_HOOKS: "off",
      BOARD_BIN: fakeBoard,
      FAKE_BOARD_LOG: boardLog,
      FAKE_BOARD_LEASES: JSON.stringify([holderLease]),
      FAKE_BOARD_MINE: "[]",
    });
    expect(hooksOff).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(() => readFileSync(boardLog, "utf8")).toThrow();

    // Missing board binary or failing board leases query degrades safely
    const missingBin = bash(pinned("gh pr merge 286 --squash"), {
      AGENT_BOARD_HOOKS: "",
      BOARD_BIN: join(root, "does-not-exist-board"),
    });
    expect(missingBin).toEqual({ code: 0, stdout: "", stderr: "" });

    const failingBoard = bash(pinned("gh pr merge 286 --squash"), {
      AGENT_BOARD_HOOKS: "",
      BOARD_BIN: fakeBoard,
      FAKE_BOARD_LOG: boardLog,
      FAKE_BOARD_FAIL_LIST: "board: server unreachable",
    });
    expect(failingBoard).toEqual({ code: 0, stdout: "", stderr: "" });
  });

  test("blocks rather than crash on input it cannot parse", () => {
    const result = hook("{ not json, gh pr merge 12");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("the guard failed");
  });

  // The fake gh prints one reply to every call: the pull request's fields, the GraphQL answer, and compare's ahead_by.
  test("passes a billing-skipped job with a GitHub notice, and refuses behind-base, invalid compare, warning, or steps", () => {
    const rollup = [job("Scan history", 11), context("ci/circleci: Scan history", "SUCCESS")];
    const answer = (runs, extra = { ahead_by: 0 }) => reply({ ...VIEW, statusCheckRollup: rollup, ...graph(runs), ...extra });
    answer([billingRun(11, NOTICE)]);
    rmSync(join(root, "log"), { force: true });
    expect(bash(pinned("gh pr merge 12 --squash"), { GH_REPO: "o/r" })).toEqual({ code: 0, stdout: "", stderr: "" });
    const log = readFileSync(join(root, "log"), "utf8");
    expect(log).toContain("graphql");
    expect(log).toContain(`repos/o/r/compare/${HEAD}...main?per_page=1`);

    // Behind-base fallback PR -> blocked with exit 2
    answer([billingRun(11, NOTICE)], { ahead_by: 2 });
    const behind = bash(pinned("gh pr merge 12 --squash"), { GH_REPO: "o/r" });
    expect(behind.code).toBe(2);
    expect(behind.stderr).toContain("pull request #12 is behind main.");
    expect(behind.stderr).toContain("(2 commits ahead)");

    // Missing ahead_by in compare response -> fail closed with exit 2
    answer([billingRun(11, NOTICE)], {});
    const invalidCompare = bash(pinned("gh pr merge 12 --squash"), { GH_REPO: "o/r" });
    expect(invalidCompare.code).toBe(2);
    expect(invalidCompare.stderr).toContain("invalid ahead_by (undefined)");

    for (const runs of [[billingRun(11, { ...NOTICE, annotationLevel: "WARNING" })], [graphRun(11, 2, [BILLING, NOTICE])]]) {
      answer(runs);
      const result = bash("gh pr merge 12 --squash", { GH_REPO: "o/r" });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("Checks / Scan history (FAILURE)");
    }
  });

  test("skips commands that do not mention merge without calling gh", () => {
    rmSync(join(root, "log"), { force: true });
    expect(bash("gh pr view 12")).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(() => readFileSync(join(root, "log"))).toThrow();
  });

  test("handles Claude Code mcp__t3-code__pull_request_merge PreToolUse inputs", () => {
    const mcp = (toolInput, extraEnv) => hook(
      JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "mcp__t3-code__pull_request_merge", tool_input: toolInput, cwd: root }),
      extraEnv,
    );
    reply({ ...VIEW, isDraft: true });
    const draft = mcp({ number: 12, repository: "o/r", expectedHeadSha: HEAD });
    expect(draft.code).toBe(2);
    expect(draft.stderr).toContain("pull_request_merge: pull request #12 is a draft.");

    reply(VIEW);
    rmSync(join(root, "log"), { force: true });
    expect(mcp({ number: 12, repository: "o/r", expectedHeadSha: HEAD, method: "squash" })).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(readFileSync(join(root, "log"), "utf8")).toContain("pr view 12 --repo o/r --json");

    const missingPin = mcp({ number: 12, repository: "o/r" });
    expect(missingPin.code).toBe(2);
    expect(missingPin.stderr).toContain(`expectedHeadSha "${HEAD}"`);

    const ghFailed = mcp({ number: 12, expectedHeadSha: HEAD }, { FAKE_GH_FAIL: "HTTP 502" });
    expect(ghFailed.code).toBe(2);
    expect(ghFailed.stderr).toContain("gh could not read the pull request (HTTP 502)");
  });

  test("handles deferred mcp__t3-code__tool_call, mcp_t3-code_tool_call, and nested call_mcp_tool PreToolUse inputs (dotfiles-966)", () => {
    const callTool = (toolName, toolInput, extraEnv) => hook(
      JSON.stringify({ hook_event_name: "PreToolUse", tool_name: toolName, tool_input: toolInput, cwd: root }),
      extraEnv,
    );

    // Passing pinned merge via mcp__t3-code__tool_call (object & JSON-string arguments) and nested call_mcp_tool
    reply(VIEW);
    for (const [toolName, toolInput] of [
      ["mcp__t3-code__tool_call", { name: "pull_request_merge", arguments: { number: 12, repository: "o/r", expectedHeadSha: HEAD } }],
      ["mcp__t3-code__tool_call", { name: "pull_request_merge", arguments: JSON.stringify({ number: 12, repository: "o/r", expectedHeadSha: HEAD }) }],
      ["mcp_t3-code_tool_call", { name: "pull_request_merge", arguments: { number: 12, repository: "o/r", expectedHeadSha: HEAD } }],
      ["call_mcp_tool", { ServerName: "t3-code", ToolName: "tool_call", Arguments: { name: "pull_request_merge", arguments: { number: 12, repository: "o/r", expectedHeadSha: HEAD } } }],
      ["call_mcp_tool", { serverName: "t3-code", toolName: "tool_call", arguments: JSON.stringify({ name: "pull_request_merge", arguments: JSON.stringify({ number: 12, repository: "o/r", expectedHeadSha: HEAD }) }) }],
    ]) {
      expect(callTool(toolName, toolInput), `${toolName} ${JSON.stringify(toolInput)}`).toEqual({ code: 0, stdout: "", stderr: "" });
    }

    // Missing expectedHeadSha on proxied merge -> denied
    const missingPin = callTool("mcp__t3-code__tool_call", { name: "pull_request_merge", arguments: { number: 12, repository: "o/r" } });
    expect(missingPin.code).toBe(2);
    expect(missingPin.stderr).toContain(`expectedHeadSha "${HEAD}"`);

    // Omitted arguments on proxied merge still checks current PR and refuses missing pin
    const omittedArgs = callTool("mcp__t3-code__tool_call", { name: "pull_request_merge" });
    expect(omittedArgs.code).toBe(2);
    expect(omittedArgs.stderr).toContain(`expectedHeadSha "${HEAD}"`);

    // Draft PR on proxied merge (direct and nested) -> denied
    reply({ ...VIEW, isDraft: true });
    for (const [toolName, toolInput] of [
      ["mcp__t3-code__tool_call", { name: "pull_request_merge", arguments: { number: 12, repository: "o/r", expectedHeadSha: HEAD } }],
      ["call_mcp_tool", { ServerName: "t3-code", ToolName: "tool_call", Arguments: JSON.stringify({ name: "pull_request_merge", arguments: { number: 12, expectedHeadSha: HEAD } }) }],
    ]) {
      const res = callTool(toolName, toolInput);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("pull_request_merge: pull request #12 is a draft.");
    }

    // Unrelated proxied tool names pass cleanly without invoking gh
    rmSync(join(root, "log"), { force: true });
    for (const [toolName, toolInput] of [
      ["mcp__t3-code__tool_call", { name: "pull_request_read", arguments: { number: 12 } }],
      ["mcp__t3-code__tool_call", { name: "pull_request_create", arguments: { title: "Ship" } }],
      ["mcp_t3-code_tool_call", { name: "t3_thread_list", arguments: {} }],
      ["call_mcp_tool", { ServerName: "t3-code", ToolName: "tool_call", Arguments: { name: "pull_request_read", arguments: { number: 12 } } }],
      ["call_mcp_tool", { ServerName: "board", ToolName: "task_list", Arguments: {} }],
    ]) {
      expect(callTool(toolName, toolInput), JSON.stringify(toolInput)).toEqual({ code: 0, stdout: "", stderr: "" });
    }
    expect(() => readFileSync(join(root, "log"))).toThrow();

    // Malformed proxy or merge arguments fail closed without invoking gh
    for (const [toolName, toolInput] of [
      ["mcp__t3-code__tool_call", "{bad json"],
      ["mcp__t3-code__tool_call", null],
      ["mcp__t3-code__tool_call", []],
      ["mcp__t3-code__tool_call", {}],
      ["mcp__t3-code__tool_call", { name: "" }],
      ["mcp__t3-code__tool_call", { name: 123 }],
      ["mcp__t3-code__tool_call", { name: "pull_request_merge", arguments: "{bad json" }],
      ["mcp__t3-code__tool_call", { name: "pull_request_merge", arguments: null }],
      ["mcp__t3-code__tool_call", { name: "pull_request_merge", arguments: [] }],
      ["call_mcp_tool", "{bad json"],
      ["call_mcp_tool", { ServerName: "t3-code", ToolName: "tool_call", Arguments: "{bad json" }],
      ["call_mcp_tool", { ServerName: "t3-code", ToolName: "tool_call", Arguments: {} }],
      ["call_mcp_tool", { ServerName: "t3-code", ToolName: "tool_call", Arguments: { name: "pull_request_merge", arguments: "{bad json" } }],
    ]) {
      const res = callTool(toolName, toolInput);
      expect(res.code, `${toolName} ${JSON.stringify(toolInput)}`).toBe(2);
      expect(res.stderr).toContain("arguments are not an object");
    }
    expect(() => readFileSync(join(root, "log"))).toThrow();

    // Non-object stdin JSON fails closed
    for (const raw of ["null", "[]", '"str"']) {
      const res = hook(raw);
      expect(res.code, raw).toBe(2);
      expect(res.stderr).toContain("the guard failed");
    }
  });
});

describe("T3 MCP pull_request_merge (dotfiles-824)", () => {
  const mcpVerdict = (toolInput, options = {}, cwd = "/repo") => findMcpMergeViolation(toolInput, cwd, fakeGh(options));

  test("allows a passing direct merge with matching expectedHeadSha, with or without explicit number/repository", () => {
    const calls = [];
    expect(mcpVerdict({ number: 12, repository: "o/r", expectedHeadSha: HEAD, method: "squash" }, { calls })).toBeUndefined();
    expect(calls[0]).toEqual({ dir: "/repo", args: ["pr", "view", "12", "--repo", "o/r", "--json", expect.any(String)] });

    const branchCalls = [];
    expect(mcpVerdict({ expectedHeadSha: HEAD }, { calls: branchCalls }, "/wt")).toBeUndefined();
    expect(branchCalls[0]).toEqual({ dir: "/wt", args: ["pr", "view", "--json", expect.any(String)] });
  });

  test("allows billing-skipped Actions job when CircleCI fallback passed, and refuses without fallback", () => {
    const rollup = [job("build", 11), context("ci/circleci: build", "SUCCESS")];
    expect(
      mcpVerdict(
        { number: 12, expectedHeadSha: HEAD },
        { view: { statusCheckRollup: rollup }, graphql: graph([billingRun(11, NOTICE)]) },
      ),
    ).toBeUndefined();

    const noFallback = mcpVerdict(
      { number: 12, expectedHeadSha: HEAD },
      { view: { statusCheckRollup: [job("build", 11)] }, graphql: graph([billingRun(11)]) },
    );
    expect(noFallback).toContain("not started for billing");
  });

  test("allows auto=true on check-gated bases when not mergeable now, and refuses on ungated or mergeable-now bases", () => {
    expect(
      mcpVerdict(
        { number: 12, auto: true, expectedHeadSha: HEAD },
        { branch: PROTECTED, view: { mergeStateStatus: "BLOCKED", statusCheckRollup: [run("Portable tests", "IN_PROGRESS", "")] } },
      ),
    ).toBeUndefined();

    expect(
      mcpVerdict(
        { number: 12, auto: true },
        { rules: [{ type: "required_status_checks" }], view: { mergeStateStatus: "BEHIND", statusCheckRollup: [] }, workflows: WORKFLOWS },
      ),
    ).toBeUndefined();

    // Ungated base: auto=true must pass direct-merge checks
    expect(
      mcpVerdict(
        { number: 12, auto: true, expectedHeadSha: HEAD },
        { view: { mergeStateStatus: "BLOCKED", statusCheckRollup: [run("Portable tests", "IN_PROGRESS", "")] } },
      ),
    ).toContain("still running");

    // Mergeable-now (UNSTABLE / CLEAN): auto=true merges immediately, so checks/missing-CI still apply
    expect(
      mcpVerdict(
        { number: 12, auto: true, expectedHeadSha: HEAD },
        { branch: PROTECTED, view: { mergeStateStatus: "UNSTABLE", statusCheckRollup: [...PASSING, run("Lint", "COMPLETED", "FAILURE")] } },
      ),
    ).toContain("checks failed");
    expect(
      mcpVerdict(
        { number: 12, auto: true, expectedHeadSha: HEAD },
        { branch: PROTECTED, view: { mergeStateStatus: "CLEAN", statusCheckRollup: [] }, ci: { files: { "checks.yml": PR_WORKFLOW } } },
      ),
    ).toContain("CI may not have started");
  });

  test.each([
    ["a failing check", { number: 12, expectedHeadSha: HEAD }, { view: { statusCheckRollup: [run("Portable tests", "COMPLETED", "FAILURE")] } }, "checks failed"],
    ["a pending check", { number: 12, expectedHeadSha: HEAD }, { view: { statusCheckRollup: [run("Portable tests", "IN_PROGRESS", "")] } }, "still running"],
    ["missing workflow CI", { number: 12, expectedHeadSha: HEAD }, { view: { statusCheckRollup: [] }, ci: { files: { "checks.yml": PR_WORKFLOW } } }, 'no check yet from workflow "Checks"'],
    ["missing CircleCI check", { number: 12, expectedHeadSha: HEAD }, { view: { statusCheckRollup: PASSING }, ci: { circleci: true } }, "no check yet from CircleCI"],
    ["a draft PR", { number: 12, expectedHeadSha: HEAD }, { view: { isDraft: true } }, "is a draft"],
    ["a draft PR with auto=true", { number: 12, auto: true, expectedHeadSha: HEAD }, { branch: PROTECTED, view: { isDraft: true, mergeStateStatus: "BLOCKED" } }, "is a draft"],
    ["a BEHIND PR on check-gated base", { number: 12, expectedHeadSha: HEAD }, { branch: PROTECTED, view: { mergeStateStatus: "BEHIND" } }, "rerun this merge with auto=true"],
    ["a DIRTY PR", { number: 12, expectedHeadSha: HEAD }, { view: { mergeStateStatus: "DIRTY" } }, "conflicts with main"],
    ["a stale expectedHeadSha", { number: 12, expectedHeadSha: "0000000" }, {}, `expectedHeadSha 0000000 is not pull request #12's head commit ${HEAD}`],
    ["a stale expectedHeadSha with auto=true", { number: 12, auto: true, expectedHeadSha: "0000000" }, { branch: PROTECTED, view: { mergeStateStatus: "BLOCKED" } }, `expectedHeadSha 0000000 is not pull request #12's head commit ${HEAD}`],
    ["a sub-4-char expectedHeadSha prefix", { number: 12, expectedHeadSha: HEAD.slice(0, 3) }, {}, `expectedHeadSha ${HEAD.slice(0, 3)} is not pull request #12's head commit ${HEAD}`],
    ["a short-prefix expectedHeadSha", { number: 12, expectedHeadSha: HEAD.slice(0, 4) }, {}, `expectedHeadSha ${HEAD.slice(0, 4)} is a short SHA of pull request #12's head commit; use the full 40-character SHA: rerun with expectedHeadSha "${HEAD}".`],
    ["a short-prefix expectedHeadSha with auto=true", { number: 12, auto: true, expectedHeadSha: HEAD.slice(0, 4) }, { branch: PROTECTED, view: { mergeStateStatus: "BLOCKED" } }, `expectedHeadSha ${HEAD.slice(0, 4)} is a short SHA of pull request #12's head commit; use the full 40-character SHA: rerun with expectedHeadSha "${HEAD}".`],
    ["a missing expectedHeadSha on direct merge", { number: 12 }, {}, `passing expectedHeadSha "${HEAD}"`],
    ["stack=true", { number: 12, expectedHeadSha: HEAD, stack: true }, {}, "stack=true merges multiple pull requests"],
    ["invalid number", { number: -1, expectedHeadSha: HEAD }, {}, "invalid pull request number"],
    ["invalid repository flag", { number: 12, repository: "--admin", expectedHeadSha: HEAD }, {}, "invalid repository"],
    ["invalid auto type", { number: 12, auto: "yes", expectedHeadSha: HEAD }, {}, "invalid auto value"],
    ["invalid expectedHeadSha type", { number: 12, expectedHeadSha: 123 }, {}, "invalid expectedHeadSha"],
    ["non-object input", null, {}, "arguments are not an object"],
    ["invalid environmentId type", { environmentId: { id: "env-remote" }, expectedHeadSha: HEAD }, {}, "invalid environmentId"],
    ["environmentId without repository and number", { environmentId: "env-remote", expectedHeadSha: HEAD }, {}, "environmentId targets another environment"],
  ])("refuses %s", (_, toolInput, options, reason) => {
    const violation = mcpVerdict(toolInput, options);
    expect(violation).toBeString();
    expect(violation).toContain(reason);
  });

  test("allows environmentId when repository and number are both explicit, and allows closed/merged PRs", () => {
    expect(mcpVerdict({ environmentId: "env-remote", repository: "o/r", number: 12, expectedHeadSha: HEAD })).toBeUndefined();
    expect(mcpVerdict({ number: 12, expectedHeadSha: HEAD }, { view: { state: "MERGED", statusCheckRollup: [] }, workflows: WORKFLOWS })).toBeUndefined();
  });

  test("fails closed when gh errors, throws, or runs out of budget", () => {
    expect(findMcpMergeViolation({ number: 12, expectedHeadSha: HEAD }, "/repo", () => ({ code: 1, stdout: "", stderr: "HTTP 502" }))).toContain("HTTP 502");
    expect(findMcpMergeViolation({ number: 12, expectedHeadSha: HEAD }, "/repo", () => { throw new Error("ETIMEDOUT"); })).toContain("ETIMEDOUT");
    expect(findMcpMergeViolation({ number: 12, expectedHeadSha: HEAD }, "/repo", fakeGh(), { budgetMs: 0 })).toContain("ran out of time");
  });

  test("extractMcpPrMergeInput unwraps direct, deferred tool_call, and nested call_mcp_tool invocations (dotfiles-966)", () => {
    // Direct tools
    expect(extractMcpPrMergeInput("mcp__t3-code__pull_request_merge", { number: 12, expectedHeadSha: HEAD })).toEqual({
      number: 12,
      expectedHeadSha: HEAD,
    });
    expect(extractMcpPrMergeInput("mcp_t3-code_pull_request_merge", JSON.stringify({ number: 12 }))).toEqual({ number: 12 });
    expect(extractMcpPrMergeInput("mcp__t3-code__pull_request_merge", undefined)).toEqual({});
    expect(extractMcpPrMergeInput("mcp__t3-code__pull_request_merge", "{bad")).toBe(false);

    // Deferred tool_call proxy (direct, object/JSON-string args, prefixed name, nested tool_call)
    for (const toolName of ["mcp__t3-code__tool_call", "mcp_t3-code_tool_call"]) {
      expect(extractMcpPrMergeInput(toolName, { name: "pull_request_merge", arguments: { number: 12 } })).toEqual({ number: 12 });
      expect(extractMcpPrMergeInput(toolName, { name: " pull_request_merge ", arguments: JSON.stringify({ number: 12 }) })).toEqual({ number: 12 });
      expect(extractMcpPrMergeInput(toolName, { name: "mcp__t3-code__pull_request_merge", arguments: { number: 12 } })).toEqual({ number: 12 });
      expect(extractMcpPrMergeInput(toolName, { name: "pull_request_merge" })).toEqual({});
      expect(extractMcpPrMergeInput(toolName, JSON.stringify({ name: "pull_request_merge", arguments: { number: 12 } }))).toEqual({ number: 12 });
      // Nested tool_call inside tool_call unwraps cleanly; excessive nesting fails closed
      expect(
        extractMcpPrMergeInput(toolName, {
          name: "tool_call",
          arguments: { name: "pull_request_merge", arguments: { number: 12 } },
        }),
      ).toEqual({ number: 12 });
      expect(
        extractMcpPrMergeInput(toolName, {
          name: "tool_call",
          arguments: {
            name: "tool_call",
            arguments: {
              name: "tool_call",
              arguments: {
                name: "tool_call",
                arguments: { name: "pull_request_merge", arguments: { number: 12 } },
              },
            },
          },
        }),
      ).toBe(false);
      // Unrelated proxied tools allow cleanly
      expect(extractMcpPrMergeInput(toolName, { name: "pull_request_read", arguments: { number: 12 } })).toBeNull();
      expect(extractMcpPrMergeInput(toolName, { name: "pull_request_create", arguments: { title: "T" } })).toBeNull();
      // Malformed proxy or inner merge args fail closed
      expect(extractMcpPrMergeInput(toolName, undefined)).toBe(false);
      expect(extractMcpPrMergeInput(toolName, null)).toBe(false);
      expect(extractMcpPrMergeInput(toolName, "{bad")).toBe(false);
      expect(extractMcpPrMergeInput(toolName, {})).toBe(false);
      expect(extractMcpPrMergeInput(toolName, { name: "   " })).toBe(false);
      expect(extractMcpPrMergeInput(toolName, { name: "pull_request_merge", arguments: "{bad" })).toBe(false);
      expect(extractMcpPrMergeInput(toolName, { name: "pull_request_merge", arguments: null })).toBe(false);
      expect(extractMcpPrMergeInput(toolName, { name: "pull_request_merge", arguments: '"{ \\"number\\": 12 }"' })).toBe(false);
    }

    // Nested inside call_mcp_tool
    expect(
      extractMcpPrMergeInput("call_mcp_tool", {
        ServerName: "t3-code",
        ToolName: "tool_call",
        Arguments: JSON.stringify({ name: "pull_request_merge", arguments: JSON.stringify({ number: 12, expectedHeadSha: HEAD }) }),
      }),
    ).toEqual({ number: 12, expectedHeadSha: HEAD });
    expect(
      extractMcpPrMergeInput("call_mcp_tool", {
        ServerName: "t3-code",
        ToolName: "tool_call",
        Arguments: { name: "pull_request_read", arguments: { number: 12 } },
      }),
    ).toBeNull();
    expect(
      extractMcpPrMergeInput("call_mcp_tool", {
        ServerName: "board",
        ToolName: "tool_call",
        Arguments: { name: "pull_request_merge", arguments: { number: 12 } },
      }),
    ).toBeNull();
    // Unrelated ServerName with missing/empty ToolName passes through cleanly, while missing ServerName
    // or missing ToolName on t3-code fails closed.
    expect(extractMcpPrMergeInput("call_mcp_tool", { ServerName: "board", ToolName: "" })).toBeNull();
    expect(extractMcpPrMergeInput("call_mcp_tool", { ServerName: "board" })).toBeNull();
    expect(extractMcpPrMergeInput("call_mcp_tool", { ServerName: "t3-code", ToolName: "" })).toBe(false);
    expect(extractMcpPrMergeInput("call_mcp_tool", { ServerName: "t3-code" })).toBe(false);
    expect(extractMcpPrMergeInput("call_mcp_tool", { ToolName: "pull_request_merge" })).toBe(false);
    expect(
      extractMcpPrMergeInput("call_mcp_tool", {
        ServerName: "t3-code",
        ToolName: "tool_call",
        Arguments: "{bad",
      }),
    ).toBe(false);
  });
});

describe("xargs over ssh", () => {
  // The remote shell runs ssh's words joined, so the words xargs adds land in the merge.
  test.each([
    ["echo --admin | xargs ssh host gh pr merge 12 -R owner/repo"],
    ["echo --admin | xargs ssh host 'gh pr merge 12 -R owner/repo'"],
    ["echo --admin | xargs nice ssh host gh pr merge 12 -R owner/repo"],
    ["echo --admin | xargs ssh host bash -c \\''gh pr merge 12 -R owner/repo'\\'"],
    ["echo --admin | xargs watch gh pr merge 12 -R owner/repo"],
    ["echo --admin | xargs env -S 'gh pr merge 12 -R owner/repo'"],
    ["echo --admin | xargs env -S 'gh pr merge 12 -R owner/repo --subject' ssh"],
    ["echo --admin | xargs sudo gh pr merge 12 -R owner/repo"],
    ["echo --admin | xargs env gh pr merge 12 -R owner/repo"],
  ])("refuses %s", (command) => {
    const calls = [];
    expect(verdict(command, { calls })).toContain("xargs adds arguments");
    expect(calls).toHaveLength(0);
  });

  test("still checks a merge over ssh without xargs", () => {
    expect(verdict("ssh host gh pr merge 12 -R owner/repo", { view: { isDraft: true } })).toContain("is a draft");
  });
});

describe("commands xargs supplies or extends (dotfiles-338)", () => {
  // Each passes every check gh would answer, so only the xargs rule can refuse it.
  test.each([
    // 1: ssh and watch parse the added words again, so they can start a new command
    ["echo '; gh pr merge 12 -R o/r --admin' | xargs ssh host true", "xargs runs the words it reads"],
    ["echo '; gh pr merge 12 -R o/r --admin' | xargs watch true", "xargs runs the words it reads"],
    // 2: ssh with no host or command, and an option added after the host
    ["echo 'host gh pr merge 12 -R o/r --admin' | xargs ssh", "xargs runs the words it reads"],
    ["echo 'host gh pr merge 12 -R o/r --admin' | xargs ssh -p 22", "xargs runs the words it reads"],
    ["echo '-oProxyCommand=gh\\ pr\\ merge\\ 12\\ -R\\ o/r\\ --admin' | xargs ssh host", "xargs runs the words it reads"],
    // 3: wrappers with no command, and a shell's -c without its script
    ["echo 'gh pr merge 12 -R o/r --admin' | xargs sudo", "xargs runs the words it reads"],
    ["echo 'gh pr merge 12 -R o/r --admin' | xargs env", "xargs runs the words it reads"],
    ["echo 'gh pr merge 12 -R o/r --admin' | xargs nice", "xargs runs the words it reads"],
    ["echo 'gh pr merge 12 -R o/r --admin' | xargs bash -c", "xargs runs the words it reads"],
    ["echo 'gh pr merge 12 -R o/r --admin' | xargs xargs", "xargs runs the words it reads"],
    // 4: xargs supplies gh's subcommand, here and over ssh
    ["echo 'merge 12 -R o/r --admin' | xargs gh pr", "xargs adds arguments"],
    ["echo 'pr merge 12 -R o/r' | xargs gh", "xargs adds arguments"],
    ["echo 'merge 12 -R o/r --admin' | xargs ssh host gh pr", "xargs adds arguments"],
    // 5: find runs an -exec the added words supply
    ["echo '-exec gh pr merge 12 -R o/r --admin ;' | xargs find . -maxdepth 0", "xargs runs the words it reads"],
    // 6: a piped reader under xargs gets every line joined into one command
    ["printf 'gh pr merge 12 -R o/r\\n--admin\\n' | xargs ssh host", "xargs runs the words it reads"],
    // -I puts the input in a script or the command name
    ["echo 'gh pr merge 12 -R o/r --admin' | xargs -I{} sh -c '{}'", "xargs runs the words it reads"],
    ["echo gh | xargs -I{} {} pr merge 12 -R o/r --admin", "xargs runs the words it reads"],
    ["echo merge | xargs -I{} gh pr {} 12 -R o/r --admin", "xargs adds arguments"],
    ["echo 12 | xargs gh api -X PUT", "xargs adds arguments"],
  ])("refuses %s", (command, reason) => {
    const calls = [];
    expect(verdict(command, { calls })).toContain(reason);
    expect(calls).toHaveLength(0);
  });

  test("an added git subcommand counts as one that may move the head", () => {
    expect(verdict("echo push | xargs git; gh pr merge 12")).toContain("may push a new head");
  });

  test.each([["git ls-files | xargs grep foo"], ["ls | xargs -n1 basename"], ["find . -name x | xargs rm -f"],
    // a read-only gh subcommand stays read-only whatever words xargs adds
    ["gh pr list -q x | xargs -n1 gh pr view"], ["echo 12 | xargs gh pr checks"],
    ["ls | xargs -I{} sh -c 'test -s \"$1\" && echo \"$1\"' _ {}"],
    ["ls | while IFS= read -r f; do test -s \"$f\" && echo \"$f\"; done"]])("allows %s", (command) => {
    expect(verdict(command)).toBeUndefined();
  });

  test("opaque xargs refusal names the positional sh -c form and a while read loop (dotfiles-757)", () => {
    const reason = verdict("ls | xargs -I{} sh -c 'test -s {} && echo {}'");
    expect(reason).toContain('`xargs -I{} sh -c \'… "$1" …\' _ {}`');
    expect(reason).toContain("`while read`");
  });
});

describe("read-only gh api with replace-only xargs -I (dotfiles-979)", () => {
  test.each([
    "echo 12345 | xargs -I{} gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -I {} gh api repos/o/r/check-suites/{}/check-runs --jq '.check_runs[] | .name'",
    "echo 12345 | xargs -I{} gh api -q '.check_runs[].conclusion' --paginate repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -I{} gh api -X GET repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -I{} gh api --method=GET --paginate --slurp -i --cache 1h -H 'Accept: application/vnd.github+json' repos/{owner}/{repo}/check-suites/{}/check-runs",
    "echo 12345 | xargs -I{} gh api 'repos/o/r/check-suites/{}/check-runs?per_page=100' --jq '[.check_runs[] | .name]'",
    "echo 12345 | xargs -0 -r -P 4 -I% gh api repos/o/r/check-suites/%/check-runs",
    "echo 12345 | xargs -0rI{} gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -i gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs --replace gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs --replace={} gh api repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -I{} -- gh api -- repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -I{} gh api -iXGET repos/o/r/check-suites/{}/check-runs",
    "echo 12345 | xargs -I{} gh api --paginate=true repos/o/r/check-suites/{}/check-runs | jq '.check_runs'",
    "echo 12345 | xargs -I{} gh api --help",
    // chained with a passing pinned merge: read-only gh api under replace-only xargs is not a mover
    `echo 12345 | xargs -I{} gh api repos/o/r/check-suites/{}/check-runs && gh pr merge 12 --squash --match-head-commit ${HEAD}`,
    // non-xargs mutating gh api (non-merge endpoint) remains allowed on its own
    "gh api -X POST repos/o/r/issues/12/comments -f body=hi",
    // non-xargs gh api -X GET with -f query params remains read-only alongside a merge
    `gh api -X GET repos/o/r/issues -f state=open && gh pr merge 12 --squash --match-head-commit ${HEAD}`,
    `gh api --method=GET repos/o/r/issues -F per_page=10 && gh pr merge 12 --squash --match-head-commit ${HEAD}`,
  ])("allows %s", (command) => {
    expect(verdict(command)).toBeUndefined();
  });

  test("still runs GitHub checks on a merge chained with read-only xargs -I gh api", () => {
    expect(verdict(`echo 12345 | xargs -I{} gh api repos/o/r/check-suites/{}/check-runs && gh pr merge 12 --squash --match-head-commit ${HEAD}`, { view: { isDraft: true } }))
      .toContain("is a draft");
  });

  test.each([
    // bare xargs and BSD -J
    ["echo 12345 | xargs gh api repos/o/r/check-suites/12345/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -J{} gh api repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    // -I combined with -J/-n/-L/--max-args/--max-lines or unsafe/expanding xargs options
    ["echo 12345 | xargs -I{} -J% gh api repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} -n1 gh api repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -n1 -I{} gh api repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} -L1 gh api repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} --max-args=1 gh api repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} --max-lines=1 gh api repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} --max-lines gh api repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -i% gh api repos/o/r/check-suites/%/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -ir gh api repos/o/r/check-suites/r/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -0i gh api repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs --replace= gh api repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I '' gh api repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I\"$R\" gh api repos/o/r/check-suites/1/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I \"$R\" gh api repos/o/r/check-suites/1/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs --replace=$R gh api repos/o/r/check-suites/1/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs --unknown -I{} gh api repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs --process-slot-var=GH_HOST -I{} gh api repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -P $N -I{} gh api repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    // chained or nested xargs and reparsed ssh/watch
    ["echo 12345 | xargs -I{} xargs -I% gh api repos/o/r/check-suites/%/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} sh -c 'echo \"$1\" | xargs -I% gh api repos/o/r/check-suites/%/check-runs' _ {}", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} ssh host 'gh api repos/o/r/check-suites/{}/check-runs'", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} watch gh api repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo \"S 'gh pr merge 12 --admin'\" | xargs -I{} env -{} gh api repos/o/r/check-suites/1/check-runs", "xargs runs the words it reads"],
    ["echo gh | xargs -I sudo env sudo pr merge 12 --admin", "xargs runs the words it reads"],
    ["echo gh | xargs -I a=1 env a=1 pr merge 12 --admin", "xargs runs the words it reads"],
    ["echo gh | xargs -I ! env ! pr merge 12 --admin", "xargs runs the words it reads"],
    ["echo gh | xargs -I coproc env coproc pr merge 12 --admin", "xargs runs the words it reads"],
    ["echo --foreground | xargs -I{} timeout {} 10 gh pr merge 12 --admin", "xargs runs the words it reads"],
    ["echo -p | xargs -I -v command -v gh pr merge 12 --admin", "xargs runs the words it reads"],
    // options before `api`
    ["echo 12345 | xargs -I{} gh -X PUT api repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh --method=GET api repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh -R o/r api repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    // merge endpoints and GraphQL mutations / endpoint
    ["echo 12 | xargs -I{} gh api repos/o/r/pulls/{}/merge", "through the API"],
    ["echo 12 | xargs -I{} gh api {} repos/o/r/pulls/12/merge", "through the API"],
    ["echo 12 | xargs -I{} gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'", "through the API"],
    ["echo 12 | xargs -I{} gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId } }'", "through the API"],
    ["echo 12 | xargs -I{} gh api graphql", "xargs adds arguments"],
    ["echo 12 | xargs -I{} gh api /graphql?x={}", "xargs adds arguments"],
    // leading/whole-word placeholders or non-${xargs} expansions
    ["echo -XPUT | xargs -I{} gh api {} repos/o/r/issues", "xargs adds arguments"],
    ["echo -XPUT | xargs -I{} gh api {}", "xargs adds arguments"],
    ["echo -XPUT | xargs -I{} gh api {}/check-runs", "xargs adds arguments"],
    ["echo XPUT | xargs -I{} gh api -{} repos/o/r/issues", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api repos/o/r/pulls/$N/reviews", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api repos/o/r/check-suites/{}/check-runs --jq \"$JQ\"", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api repos/o/r/check-suites/{}/check-runs --jq '{}'", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api repos/o/r/check-suites/{}/check-runs -H '{}'", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api repos/o/r/check-suites/{}/check-runs --hostname {}", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api ?X repos/o/r/issues", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api *", "xargs adds arguments"],
    // space-separated flag values with globs that can expand to mutating flags (e.g. -XPUT)
    ["printf 'pulls/12/%s\\n' merge | xargs -I{} gh api -t * repos/o/r/{}", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api -H * repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api --jq * repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api --jq ?X repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api --jq [-+]* repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api --jq [^a]* repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api --jq []-]* repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api --preview * repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api --cache ?h repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api --hostname a* repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    // unknown flags, mutating/payload flags, bundled short flags, and non-GET/expanding/repeated -X/--method
    ["echo 12345 | xargs -I{} gh api --unknown repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api -Z repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api --paginate=maybe repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api --paginate={} repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api repos/o/r/check-suites/{}/check-runs -f state=open", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api -X GET repos/o/r/check-suites/{}/check-runs -f state=open", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api repos/o/r/check-suites/{}/check-runs -F count=1", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api repos/o/r/check-suites/{}/check-runs --field count=1", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api repos/o/r/check-suites/{}/check-runs --raw-field a=b", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api repos/o/r/check-suites/{}/check-runs --input body.json", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api -X GET repos/o/r/check-suites/{}/check-runs --input body.json", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api -if a=b repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api -iF a=b repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api -iXPUT repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api -iX=PUT repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api -iX PUT repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api -q= -X PUT repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api -X POST repos/o/r/check-suites/{}/rerequest", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api -X PUT repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api --method PATCH repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api --method=DELETE repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api -X {} repos/o/r/check-suites/1/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api -X $M repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api -X GET -X PUT repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api --method GET --method PATCH repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    ["echo 12345 | xargs -I{} gh api -X= repos/o/r/check-suites/{}/check-runs", "xargs adds arguments"],
    // mayMoveHead consistency: mutating/ambiguous non-xargs gh api before a merge stays refused as a mover
    [`gh api -X GET -X PUT repos/o/r/issues && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh api -X GET -X PUT"],
    [`gh api --method GET --method POST repos/o/r/issues && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh api --method GET --method POST"],
    [`gh api -iXPUT repos/o/r/issues && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh api -iXPUT"],
    [`gh api -if state=closed repos/o/r/issues && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh api -if state=closed"],
    [`gh api -iF state=closed repos/o/r/issues && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh api -iF state=closed"],
    [`gh api -X GET repos/o/r/issues --input body.json && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh api -X GET repos/o/r/issues --input body.json"],
    [`gh api --unknown repos/o/r/issues && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh api --unknown"],
    [`gh -X POST api repos/o/r/issues && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh -X POST api"],
    [`gh --method=GET api repos/o/r/issues && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh --method=GET api"],
    [`gh api graphql && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh api graphql"],
    [`gh api $OPT repos/o/r/issues && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh api $OPT"],
    [`gh api -t * repos/o/r/issues && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh api -t *"],
    [`gh api -X GET -f * repos/o/r/issues && gh pr merge 12 --squash --match-head-commit ${HEAD}`, "also runs `gh api -X GET -f *"],
  ])("refuses %s", (command, reason) => {
    const calls = [];
    const violation = verdict(command, { calls });
    expect(violation).toBeString();
    expect(violation).toContain(reason);
    expect(calls).toHaveLength(0);
  });
});

// `gh pr merge --disable-auto` (without `--auto`) only turns auto-merge off and does not merge the PR,
// so chaining it with git/gh mutations is allowed while malformed, --auto, --admin, unresolved,
// xargs, and real-merge combinations stay fail-closed (dotfiles-830).
describe("gh pr merge --disable-auto chaining (dotfiles-830)", () => {
  test.each([
    "gh pr merge 256 --repo syz51/dotfiles --disable-auto && git merge --no-edit origin/main && git push origin HEAD",
    "git push && gh pr merge 256 --repo syz51/dotfiles --disable-auto",
    "gh pr merge 12 --disable-auto && gh pr merge 13 --disable-auto",
    "gh -R syz51/dotfiles pr merge 256 --disable-auto && git push origin HEAD",
    "gh pr merge 12 --disable-auto=true && git push",
    "gh pr merge 12 --disable-auto=1 && git push",
    "gh pr merge 12 --disable-auto=false --disable-auto && git push",
    "gh pr merge 12 --auto=false --disable-auto && git push",
    "(gh pr merge 12 --disable-auto && git push)",
    "gh pr merge 12 --disable-auto | cat && git push",
    "gh pr merge 12 --disable-auto & git push",
  ])("allows %s without querying GitHub", (command) => {
    const calls = [];
    expect(verdict(command, { view: { isDraft: true }, calls })).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  test("never bypasses checks on a real gh pr merge in the same command", () => {
    // `--disable-auto` before a real merge still counts as a mover (fail-closed)
    expect(verdict(`gh pr merge 12 --disable-auto && gh pr merge 13 --squash --match-head-commit ${HEAD}`))
      .toContain("also runs `gh pr merge 12 --disable-auto`");
    expect(verdict("gh pr merge 12 --disable-auto && gh pr merge 13 --squash"))
      .toContain("also runs `gh pr merge 12 --disable-auto`");
    // piped, backgrounded, or grouped with a real merge stays refused
    expect(verdict(`gh pr merge 13 --squash --match-head-commit ${HEAD} & gh pr merge 12 --disable-auto`))
      .toContain("in a pipeline or background job");
    expect(verdict(`(gh pr merge 13 --squash --match-head-commit ${HEAD} && gh pr merge 12 --disable-auto)`))
      .toContain("inside a loop, function or group");
    // strictly after a top-level real merge: the real merge still runs full GitHub checks
    expect(verdict("gh pr merge 13 --squash && gh pr merge 12 --disable-auto"))
      .toContain("Pin the merge to that commit");
    expect(verdict(`gh pr merge 13 --squash --match-head-commit ${HEAD} && gh pr merge 12 --disable-auto`, { view: { isDraft: true } }))
      .toContain("is a draft");
    const calls = [];
    expect(verdict(`gh pr merge 13 --squash --match-head-commit ${HEAD} && gh pr merge 12 --disable-auto`, { calls }))
      .toBeUndefined();
    expect(calls.length).toBeGreaterThan(0);
    // invalid `--disable-auto --auto` beside a real merge is still a second merge
    expect(verdict(`gh pr merge 12 --disable-auto --auto && gh pr merge 13 --squash --match-head-commit ${HEAD}`))
      .toContain("runs another `gh pr merge`");
  });

  test.each([
    // combined with --auto
    ["git push && gh pr merge 12 --disable-auto --auto", "also runs `git push`"],
    ["git push && gh pr merge 12 --auto --disable-auto", "also runs `git push`"],
    ["git push && gh pr merge 12 --disable-auto --auto=true", "also runs `git push`"],
    ["gh pr merge 12 --disable-auto --auto && git push", "Pin the merge to that commit"],
    // combined with --admin
    ["gh pr merge 12 --disable-auto --admin", "--admin bypasses"],
    ["gh pr merge 12 --disable-auto --admin=true", "--admin bypasses"],
    ["gh pr merge 12 --disable-auto --admin && git push", "--admin bypasses"],
    ["git push && gh pr merge 12 --admin --disable-auto", "also runs `git push`"],
    // false or invalid --disable-auto=value spellings
    ["git push && gh pr merge 12 --disable-auto=false", "also runs `git push`"],
    ["git push && gh pr merge 12 --disable-auto=0", "also runs `git push`"],
    ["git push && gh pr merge 12 --disable-auto=f", "also runs `git push`"],
    ["git push && gh pr merge 12 --disable-auto=F", "also runs `git push`"],
    ["git push && gh pr merge 12 --disable-auto=FALSE", "also runs `git push`"],
    ["git push && gh pr merge 12 --disable-auto=False", "also runs `git push`"],
    ["git push && gh pr merge 12 --disable-auto --disable-auto=false", "also runs `git push`"],
    ["git push && gh pr merge 12 --disable-auto=", "also runs `git push`"],
    ["git push && gh pr merge 12 --disable-auto=invalid", "also runs `git push`"],
    ["gh pr merge 12 --disable-auto=false && git push", "Pin the merge to that commit"],
    ["gh pr merge 12 --disable-auto=invalid && git push", "Pin the merge to that commit"],
    // value flag consuming --disable-auto
    ["git push && gh pr merge 12 -b --disable-auto", "also runs `git push`"],
    ["git push && gh pr merge 12 --body --disable-auto", "also runs `git push`"],
    ["git push && gh pr merge 12 -t --disable-auto", "also runs `git push`"],
    ["git push && gh pr merge 12 --subject --disable-auto", "also runs `git push`"],
    ["git push && gh pr merge 12 -F --disable-auto", "also runs `git push`"],
    ["git push && gh pr merge 12 --body-file --disable-auto", "also runs `git push`"],
    ["git push && gh pr merge 12 -A --disable-auto", "also runs `git push`"],
    ["git push && gh pr merge 12 --author-email --disable-auto", "also runs `git push`"],
    ["git push && gh pr merge 12 -R --disable-auto", "also runs `git push`"],
    ["git push && gh pr merge 12 --repo --disable-auto", "also runs `git push`"],
    ["git push && gh pr merge 12 --match-head-commit --disable-auto", "--match-head-commit --disable-auto is not pull request #12's head commit"],
    ["git push && gh pr merge 12 -sb --disable-auto", "also runs `git push`"],
    ["gh pr merge 12 -b --disable-auto && git push", "Pin the merge to that commit"],
    // -- stops flag parsing so --disable-auto is positional
    ["git push && gh pr merge 12 -- --disable-auto", "also runs `git push`"],
    ["git push && gh pr merge -- --disable-auto", "also runs `git push`"],
    ["gh pr merge 12 -- --disable-auto && git push", "Pin the merge to that commit"],
    // unresolved shell expansion or glob in selector, extra positional, or repo
    ["gh pr merge $PR --disable-auto && git push", "the shell fills in `$PR`"],
    ["gh pr merge 12 --repo $REPO --disable-auto && git push", "the shell fills in `$REPO`"],
    ["gh -R $REPO pr merge 12 --disable-auto && git push", "the shell fills in the repository `$REPO`"],
    ["gh pr merge 12 --disable-auto $OPT && git push", "the shell fills in `$OPT`"],
    ["gh pr merge 12 --disable-auto \"$(cmd)\" && git push", "the shell fills in"],
    ["gh pr merge 1? --disable-auto && git push", "the shell fills in `1?`"],
    ["gh pr merge --disable-auto '1*' && git push", "the shell fills in `1*`"],
    ["gh pr merge 12 --repo 'o/*' --disable-auto && git push", "the shell fills in `o/*`"],
    ["gh -R 'o/*' pr merge 12 --disable-auto && git push", "the shell fills in `o/*`"],
    ["gh pr merge 12 --disable-auto * && git push", "the shell fills in `*`"],
    // unknown option or option before subcommand
    ["gh pr merge 12 --disable-auto --unknown-flag && git push", "does not know the option `--unknown-flag`"],
    ["gh pr merge 12 --disable-auto -x && git push", "does not know the option `-x`"],
    ["gh pr --foo merge 12 --disable-auto && git push", "before the subcommand"],
    ["gh --admin=true pr merge 12 --disable-auto && git push", "before the subcommand"],
    // xargs appended arguments
    ["echo --auto | xargs gh pr merge 12 --disable-auto", "xargs adds arguments"],
    ["echo 12 | xargs gh pr merge --disable-auto", "xargs adds arguments"],
    ["echo 12 | xargs -I{} gh pr merge {} --disable-auto", "xargs adds arguments"],
    ["echo --admin | xargs gh pr merge 12 --disable-auto && git push", "xargs adds arguments"],
    // out of scope (cut -> dotfiles-832): chained --help stays refused
    ["git push && gh pr merge --help", "also runs `git push`"],
    ["gh pr merge --help | cat && git push", "in a pipeline or background job"],
  ])("refuses %s", (command, reason) => {
    const violation = verdict(command);
    expect(violation).toBeString();
    expect(violation).toContain(reason);
  });
});

describe("main-merge sentinel lease enforcement (dotfiles-1070)", () => {
  const VPS_VIEW = { ...VIEW, number: 286, url: "https://github.com/syz51/vps/pull/286" };
  const HOLDER_LEASE = {
    id: 463,
    agent: "t3:mcp:holder",
    task: "vps-476",
    repo: "github.com/syz51/vps",
    glob: "main-merge",
    created_at: "2026-12-25T07:10:00.000Z",
    expires_at: "2026-12-25T08:15:00.000Z",
  };
  const OTHER_TASK_LEASE = {
    id: 500,
    agent: "t3:mcp:other",
    task: "vps-499",
    repo: "github.com/syz51/vps",
    glob: "main-merge",
    created_at: "2026-12-25T07:15:00.000Z",
    expires_at: "2026-12-25T08:20:00.000Z",
  };
  const SAME_TASK_JUDGE_LEASE = {
    id: 505,
    agent: "antigravity:judge",
    task: "vps-476",
    repo: "github.com/syz51/vps",
    glob: "main-merge",
    created_at: "2026-12-25T07:20:00.000Z",
    expires_at: "2026-12-25T08:25:00.000Z",
  };

  function fakeBoard({ leases = [], mine = [], listResult, mineResult, calls = [] } = {}) {
    return (dir, args, timeout) => {
      calls.push({ dir, args, timeout });
      if (args.includes("--mine")) {
        if (typeof mineResult === "function") return mineResult(dir, args, timeout);
        return mineResult ?? ok(mine);
      }
      if (typeof listResult === "function") return listResult(dir, args, timeout);
      return listResult ?? ok(leases);
    };
  }

  test("blocks gh pr merge (direct and --auto) and MCP pull_request_merge when another task/owner holds main-merge", () => {
    const boardCalls = [];
    const ghCalls = [];
    const violation = findMergeViolation(
      pinned("gh pr merge 286 --squash"),
      "/repo",
      fakeGh({ view: VPS_VIEW, calls: ghCalls }),
      { runBoard: fakeBoard({ leases: [HOLDER_LEASE], mine: [], calls: boardCalls }) },
    );
    expect(violation).toContain("cannot merge pull request #286: github.com/syz51/vps has an active `main-merge` sentinel lease #463 for vps-476 by t3:mcp:holder (expires 2026-12-25T08:15:00.000Z)");
    expect(violation).toContain("board leases --repo github.com/syz51/vps");
    expect(boardCalls.map((c) => c.args)).toEqual([
      ["leases", "--repo", "github.com/syz51/vps", "--json"],
      ["leases", "--mine", "--repo", "github.com/syz51/vps", "--json"],
    ]);
    // Blocked before CI GraphQL / branch protection queries run
    expect(ghCalls).toHaveLength(1);

    // Also blocks `gh pr merge --auto` on a branch requiring checks so auto-merge cannot race main-merge
    const autoViolation = findMergeViolation(
      "gh pr merge 286 --auto --squash",
      "/repo",
      fakeGh({ view: { ...VPS_VIEW, mergeStateStatus: "BLOCKED" }, branch: PROTECTED }),
      { runBoard: fakeBoard({ leases: [HOLDER_LEASE], mine: [] }) },
    );
    expect(autoViolation).toContain("active `main-merge` sentinel lease #463 for vps-476");

    // Also blocks T3 MCP pull_request_merge (direct and auto: true)
    const mcpDirect = findMcpMergeViolation(
      { number: 286, repository: "syz51/vps", expectedHeadSha: HEAD },
      "/repo",
      fakeGh({ view: VPS_VIEW }),
      { runBoard: fakeBoard({ leases: [HOLDER_LEASE], mine: [] }) },
    );
    expect(mcpDirect).toStartWith("pull_request_merge: cannot merge pull request #286:");
    expect(mcpDirect).toContain("lease #463 for vps-476");

    const mcpAuto = findMcpMergeViolation(
      { number: 286, repository: "syz51/vps", auto: true },
      "/repo",
      fakeGh({ view: { ...VPS_VIEW, mergeStateStatus: "BLOCKED" }, branch: PROTECTED }),
      { runBoard: fakeBoard({ leases: [HOLDER_LEASE], mine: [] }) },
    );
    expect(mcpAuto).toContain("lease #463 for vps-476");
  });

  test("allows the senior main-merge lease holder and same-task holders, while blocking junior conflicting holders", () => {
    // Exact lease holder passes (Bash + MCP)
    expect(findMergeViolation(
      pinned("gh pr merge 288 --squash"),
      "/repo",
      fakeGh({ view: { ...VPS_VIEW, number: 288, url: "https://github.com/syz51/vps/pull/288" } }),
      { runBoard: fakeBoard({ leases: [HOLDER_LEASE], mine: [HOLDER_LEASE] }) },
    )).toBeUndefined();

    expect(findMcpMergeViolation(
      { number: 288, repository: "syz51/vps", expectedHeadSha: HEAD },
      "/repo",
      fakeGh({ view: { ...VPS_VIEW, number: 288, url: "https://github.com/syz51/vps/pull/288" } }),
      { runBoard: fakeBoard({ leases: [HOLDER_LEASE], mine: [HOLDER_LEASE] }) },
    )).toBeUndefined();

    // Same-task review judge holding a lease for vps-476 passes
    expect(findMergeViolation(
      pinned("gh pr merge 288 --squash"),
      "/repo",
      fakeGh({ view: { ...VPS_VIEW, number: 288, url: "https://github.com/syz51/vps/pull/288" } }),
      { runBoard: fakeBoard({ leases: [HOLDER_LEASE, SAME_TASK_JUDGE_LEASE], mine: [SAME_TASK_JUDGE_LEASE] }) },
    )).toBeUndefined();

    // Junior conflicting main-merge holder on a different task (vps-499 #500 after vps-476 #463) stays blocked
    const juniorBlocked = findMergeViolation(
      pinned("gh pr merge 286 --squash"),
      "/repo",
      fakeGh({ view: VPS_VIEW }),
      { runBoard: fakeBoard({ leases: [OTHER_TASK_LEASE, HOLDER_LEASE], mine: [OTHER_TASK_LEASE] }) },
    );
    expect(juniorBlocked).toContain("lease #463 for vps-476 by t3:mcp:holder");

    // Senior holder (#463) is NOT deadlocked by a junior conflicting lease (#500)
    expect(findMergeViolation(
      pinned("gh pr merge 288 --squash"),
      "/repo",
      fakeGh({ view: { ...VPS_VIEW, number: 288, url: "https://github.com/syz51/vps/pull/288" } }),
      { runBoard: fakeBoard({ leases: [OTHER_TASK_LEASE, HOLDER_LEASE], mine: [HOLDER_LEASE] }) },
    )).toBeUndefined();

    // When created_at is absent, lowest integer id breaks seniority
    const noTsSenior = { id: 10, agent: "t3:a", task: "vps-1", repo: "github.com/syz51/vps", glob: "main-merge" };
    const noTsJunior = { id: 20, agent: "t3:b", task: "vps-2", repo: "github.com/syz51/vps", glob: "main-merge" };
    expect(findMergeViolation(
      pinned("gh pr merge 286 --squash"),
      "/repo",
      fakeGh({ view: VPS_VIEW }),
      { runBoard: fakeBoard({ leases: [noTsJunior, noTsSenior], mine: [noTsJunior] }) },
    )).toContain("lease #10 for vps-1 by t3:a");
  });

  test("handles taskless main-merge leases and fails closed when --mine cannot confirm ownership", () => {
    const tasklessHolder = { id: 463, agent: "t3:mcp:holder", task: null, repo: "github.com/syz51/vps", glob: "main-merge" };
    const otherTaskless = { id: 500, agent: "t3:mcp:other", task: null, repo: "github.com/syz51/vps", glob: "other.yml" };

    // Null task never matches null task
    const blocked = findMergeViolation(
      pinned("gh pr merge 286 --squash"),
      "/repo",
      fakeGh({ view: VPS_VIEW }),
      { runBoard: fakeBoard({ leases: [tasklessHolder], mine: [otherTaskless] }) },
    );
    expect(blocked).toContain("sentinel lease #463 by t3:mcp:holder.");
    expect(blocked).not.toContain("null");

    // Exact agent still passes for taskless lease
    expect(findMergeViolation(
      pinned("gh pr merge 286 --squash"),
      "/repo",
      fakeGh({ view: VPS_VIEW }),
      { runBoard: fakeBoard({ leases: [tasklessHolder], mine: [tasklessHolder] }) },
    )).toBeUndefined();

    // Active lease confirmed, then `--mine` fails (no agent id, throw, or invalid JSON) -> fails closed
    for (const mineResult of [
      { code: 1, stdout: "", stderr: "board: no agent id" },
      { code: 0, stdout: "not json", stderr: "" },
      () => { throw new Error("ETIMEDOUT"); },
    ]) {
      const res = findMergeViolation(
        pinned("gh pr merge 286 --squash"),
        "/repo",
        fakeGh({ view: VPS_VIEW }),
        { runBoard: fakeBoard({ leases: [HOLDER_LEASE], mineResult }) },
      );
      expect(res).toContain("lease #463 for vps-476");
    }
  });

  test("allows merges when no main-merge lease is active and degrades safely when board is absent or fails", () => {
    // Empty lease list (e.g. repo has no board) -> skips --mine
    const emptyCalls = [];
    expect(findMergeViolation(
      pinned("gh pr merge 286 --squash"),
      "/repo",
      fakeGh({ view: VPS_VIEW }),
      { runBoard: fakeBoard({ leases: [], calls: emptyCalls }) },
    )).toBeUndefined();
    expect(emptyCalls).toHaveLength(1);

    // File leases only, or main-merge lease on a different repo -> skips --mine
    const unrelatedCalls = [];
    expect(findMergeViolation(
      pinned("gh pr merge 286 --squash"),
      "/repo",
      fakeGh({ view: VPS_VIEW }),
      {
        runBoard: fakeBoard({
          leases: [
            { id: 1, agent: "t3:a", task: "vps-1", repo: "github.com/syz51/vps", glob: "infra/app.yml" },
            { id: 2, agent: "t3:b", task: "dotfiles-1", repo: "github.com/syz51/dotfiles", glob: "main-merge" },
          ],
          calls: unrelatedCalls,
        }),
      },
    )).toBeUndefined();
    expect(unrelatedCalls).toHaveLength(1);

    // Normalizes uppercase host/owner/name when querying board leases
    const gheCalls = [];
    expect(findMergeViolation(
      pinned("gh pr merge 12 --squash"),
      "/repo",
      fakeGh({ view: { ...VIEW, url: "https://GHE.Example/Team/App/pull/12" } }),
      { runBoard: fakeBoard({ leases: [], calls: gheCalls }) },
    )).toBeUndefined();
    expect(gheCalls[0].args).toEqual(["leases", "--repo", "ghe.example/team/app", "--json"]);

    // Degrades safely when board binary is missing (null), exits non-zero, returns invalid JSON/non-array, or throws
    for (const listResult of [
      null,
      { code: 1, stdout: "", stderr: "board: server unreachable" },
      { code: 0, stdout: "not json", stderr: "" },
      { code: 0, stdout: '{"error":"bad"}', stderr: "" },
      () => { throw new Error("ENOENT"); },
    ]) {
      expect(findMergeViolation(
        pinned("gh pr merge 286 --squash"),
        "/repo",
        fakeGh({ view: VPS_VIEW }),
        { runBoard: fakeBoard({ listResult }) },
      )).toBeUndefined();
    }

    // `runBoard` directly returns null when AGENT_BOARD_HOOKS=off or binary is missing
    expect(runBoard("/repo", ["leases", "--json"], 1000, { env: { AGENT_BOARD_HOOKS: "off" } })).toBeNull();
    expect(runBoard("/repo", ["leases", "--json"], 1000, { env: { AGENT_BOARD_HOOKS: "" }, boardBin: "/nonexistent/board-bin" })).toBeNull();
    expect(checkMainMergeLease(undefined, "/repo", "github.com/syz51/vps", "pull request #286", Date.now() + 5000)).toBeUndefined();
  });

  test("preserves earlier refusals and no-op subcommands without querying board", () => {
    const calls = [];
    const board = fakeBoard({ leases: [HOLDER_LEASE], mine: [], calls });
    expect(findMergeViolation("gh pr merge 286 --admin", "/repo", fakeGh({ view: VPS_VIEW }), { runBoard: board })).toContain("--admin bypasses");
    expect(findMergeViolation("gh pr merge 286 --disable-auto", "/repo", fakeGh({ view: VPS_VIEW }), { runBoard: board })).toBeUndefined();
    expect(findMergeViolation("gh pr merge --help", "/repo", fakeGh({ view: VPS_VIEW }), { runBoard: board })).toBeUndefined();
    expect(findMergeViolation(pinned("gh pr merge 286"), "/repo", fakeGh({ view: { ...VPS_VIEW, state: "MERGED" } }), { runBoard: board })).toBeUndefined();
    expect(findMergeViolation(pinned("gh pr merge 286"), "/repo", fakeGh({ view: { ...VPS_VIEW, isDraft: true } }), { runBoard: board })).toContain("is a draft");
    expect(findMergeViolation("gh pr merge 286 --match-head-commit deadbeef", "/repo", fakeGh({ view: VPS_VIEW }), { runBoard: board })).toContain("is not pull request #286's head commit");
    expect(calls).toHaveLength(0);
  });
});
