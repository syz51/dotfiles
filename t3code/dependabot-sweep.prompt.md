# Daily Dependabot PR check and merge across syz51 repos

Check open Dependabot pull requests across all non-archived `syz51` repositories, merge
clean green minor/patch/grouped updates, update behind branches, and inspect major bumps
or failing checks to file board proposals when code changes are needed. Follow these
steps exactly. Start no subagents.

1. Plan. Run:

   ```sh
   uv run --no-project --python 3.13 python -B ~/.config/t3code/dependabot_sweep.py \
     --log ~/.local/state/t3-dependabot-sweep/sweep.jsonl --phase plan --json
   ```

   If the command fails completely with no JSON output, stop and report the error. If it
   returns JSON with `errors`, note the errors and still process the listed PRs. Each PR
   includes `changedSinceLastRun` (diffed against the previous entry in `sweep.jsonl`),
   and top-level `disappearedPrs` lists PRs closed, merged, or superseded since the last
   run. If `activePrCount` is `0`, skip to step 7.

2. Check existing boards once by running `board boards`, keeping the map of repository
   names to board slugs. For every boarded repo that has open PRs in the plan, list its
   open tasks once up front (`board ls --board <slug> --open`) so you do not run one
   search per PR. Whenever you need full details for multiple tasks, batch them in one
   call (`board show id1 id2 ...`, up to 20 ids).

3. Merge `ready_to_merge` PRs (one `gh pr merge` per shell command — never chain two
   merges or combine `update-branch` and `merge` in one shell command):
   - First, if the repo has a work board, check its open tasks (from step 2, or
     `board ls --board <slug> --open --search "#<number>"`). If an open board task
     already owns this PR with extra manual verification beyond CI (such as a smoke
     test), leave the PR for that task and record the task id.
   - Otherwise, merge pinned to the inspected `headRefOid` using the PR's `mergeMethod`
     (preferring `--squash`; never `--admin`):

     ```sh
     gh pr merge <number> -R <repo> --<mergeMethod> --match-head-commit <headRefOid>
     ```

   - If a repo has multiple `ready_to_merge` PRs, re-check the next PR's `mergeable` and
     `mergeStateStatus` after the first merge; if it became `BEHIND`, `DIRTY`, or
     `CONFLICTING`, handle it under step 4 instead.

4. Update `update_branch` and `conflicting` PRs:
   - For `update_branch` (`BEHIND` with green checks and not a major bump): run
     `gh pr update-branch <number> -R <repo>` (fall back to commenting `@dependabot rebase`
     if GitHub refuses the branch update). In a **separate** shell command afterward, ONLY
     when `allowAutoMerge` is `true`, `requiresStatusChecks` is `true`, and
     `autoMergeEnabled` is `false` (and no open board task requires extra manual
     verification), enable auto-merge:

     ```sh
     gh pr merge <number> -R <repo> --auto --<mergeMethod>
     ```

     When `requiresStatusChecks` is `false`, do not pass `--auto`; leave the updated PR
     for the next run once its checks pass.
   - For `conflicting`: if `alreadyRebased` is `false`, comment `@dependabot rebase` once
     (`gh pr comment <number> -R <repo> --body "@dependabot rebase"`). If `alreadyRebased`
     is `true`, treat it as needing manual resolution under step 5.

5. Inspect `failing_checks`, `major_bump`, `no_ci`, `blocked`, `needs_review`, and
   persistent `conflicting` PRs (never auto-merge these):
   - If `changedSinceLastRun` is `false` and an open board task from step 2 already covers
     the PR, record it as already tracked without re-reading failed logs, PR diffs, or
     running `board show`.
   - For PRs with `changedSinceLastRun: true`, or any PR not covered by an open board task
     (including unboarded repos):
     - For `failing_checks`, inspect the failed run log tail:
       `gh run view <run_id> -R <repo> --log-failed | tail -n 60`.
     - For `major_bump`, check the PR body/release notes and CI status to identify breaking
       changes or required migrations.
     - Do not edit repository files or push code fixes from this routine.
     - If the repo has a work board:
       - Check open tasks from step 2 (or `board ls --board <slug> --open --search "#<number>"`,
         batching `board show id1 id2 ...` when needed). Also check `disappearedPrs` in
         case Dependabot superseded an older tracked PR; if so, update the existing task
         with `board note` instead of filing a duplicate.
       - If an open task already covers this PR, add a note only if the PR state or failure
         changed meaningfully; never duplicate it.
       - Otherwise, file a proposal with:
         `board add --board <slug> --auto false --priority p3 --size <xs|s|m|l> "<title>" --body "Proposal: ..."`
         giving the problem, evidence (PR number, head SHA, failed check or breaking
         change), recommended change, and `--accept` criteria.
     - If the repo has no work board, record the PR, state, and failure/major-bump summary
       in your report.
   - Leave `pending_checks` and `skip_draft` untouched and list them briefly.

6. Verify (only when mutations occurred). If you merged a PR, updated a branch, enabled
   auto-merge, or commented `@dependabot rebase` in steps 3–4, run:

   ```sh
   uv run --no-project --python 3.13 python -B ~/.config/t3code/dependabot_sweep.py \
     --log ~/.local/state/t3-dependabot-sweep/sweep.jsonl --phase verify
   ```

   If 0 PR mutations were performed in steps 3–4, skip this verify step (step 1 already
   logged the current snapshot).

7. Settle. If running inside a T3 thread and step 1 (and step 6, when run) succeeded with
   no errors and no unboarded repo requires user action (PRs waiting on CI after
   `update-branch`/`@dependabot rebase` or tracked by a board task do not block settling),
   call `t3_thread_organize` with `action: "settle"` and no `threadId`
   before writing the final report. When running natively outside T3 (e.g., via
   LaunchAgent + `agy-run`), skip `t3_thread_organize` and proceed directly to step 8.

8. Report concisely as the turn's last message with no trailing tool call (at most 12
   lines): counts merged, updated/auto-merge enabled, filed on boards (with task ids),
   already tracked (with task ids), pending/skipped, any errors or unboarded repos needing
   attention, and whether this thread was settled. End with an `Open items:` line listing
   any filed or remaining relevant task ids (or `Open items: none` / `Open items: no action: <reason>`)
   so the `open-items` Stop hook passes without retries.
