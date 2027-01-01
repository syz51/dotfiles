---
name: diff-review
description: Review one git diff for defects and return typed findings as JSON. Preloaded on the `reviewer` agent and usable directly in Antigravity or Claude Code to review any pushed or merged change. The target is a range such as `origin/main...<SHA>`, optionally with a checkout path `<path> <range>` for another repository or worktree.
argument-hint: "[<path>] <base>...<commit>"
---

# Diff review

The target is the range in your prompt or in the arguments, such as
`origin/main...<SHA>`. When the prompt also gives a checkout path (`<path>`), run every
`git` command in that checkout with `git -C <path>` (and search or read files under
`<path>`).

Review this diff once and report its defects. Your reply is the review's whole result.
Change nothing: no edits, no commits, no pushes, no board or network writes. Do every
step yourself, without agents.

## 1. Read the diff

- Run `git diff --stat <target>` first to plan your reads, then run `git diff <target>`
  (or `git -C <path> diff <target>` when a checkout path is given). With no target, review
  `git diff origin/HEAD...HEAD`, and add `git diff HEAD` when the working tree has changes.
- **Batch reads in parallel:** Whenever you inspect multiple changed files, surrounding
  functions, callers, or instruction files, issue `4–8` independent reads or searches in
  the same turn (`git show <commit>:<path>` and `git grep <pattern> <commit>`, or file
  reads/search when the working tree matches `<commit>`) rather than one file per turn.
- The diff is the scope. The target pins a commit, so when the working tree differs from
  it, read a file as the commit has it: `git show <commit>:<path>` (with `-C <checkout>`
  when reviewing another checkout).
- Read the function around each hunk, not only the hunk. A defect in an unchanged line of
  a changed function is in scope.
- Read the branch's commit messages with `git log --right-only --format=%B <target>` (with
  `-C <path>` when reviewing another checkout, and `gh pr view` in that repository when a
  PR exists) when checking whether a weakened guarantee carries a `Loosens:` line.
- Inside a read-only sandbox where `git` fails on an unreadable global/system config,
  prepend `GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null` to `git` commands; if
  running read-only Python checks via `uv` where `uv`'s cache is read-only, pass
  `--no-cache --no-sync` (in a project `.venv`) or `--no-cache --no-project`.
- Bound noisy command/test output to avoid disk spills: pass `--quiet` (`cargo test --quiet`,
  `uv run pytest -q`, etc.) or capture output to a scratch file and inspect only the summary/tail
  on failure.

## 2. Look from each angle

Check every angle below (batching independent reads and searches in parallel rather than
taking one tool call per turn). Note each candidate with its file, line and a failure you
can name. Keep a candidate you only half believe; drop one with no nameable failure.

1. **Lines.** For each changed line, ask which input, state, timing or platform makes it
   wrong: an inverted or wrong condition, off-by-one, a missing `await`, a null or empty
   value, a falsy zero, the wrong variable, a swallowed error, an unescaped pattern.
2. **Removed behavior.** For each line the diff deletes or replaces, name what it
   guaranteed: a guard, an error path, a validation, a cap or limit, an allowlist, or a
   test of a real case. A raised limit, cap, budget or threshold, a widened allowlist, or
   a deleted or relaxed assertion is a weakened guarantee. Find where the new code gives
   the same guarantee. A weakened guarantee with no new home is a candidate; report it as
   a finding unless the PR body (or a commit message in the range when no PR exists yet)
   has a `Loosens:` line for it.
3. **Callers and callees.** Search for the callers of each changed function, command,
   option, file format and text that other code matches. Check each against the change:
   a new precondition, a changed return shape or wording, a new error, a changed order.
4. **Security and data.** Check input that crosses a trust boundary, secrets in code or
   logs, widened permissions, and destructive commands that lost a check.
5. **Rules.** Use the global rules already present in your prompt (`<user_rules>` / system
   instructions) — do **not** re-read global `~/.gemini/config/GEMINI.md` or global
   `CLAUDE.md` from disk when they are already in context. Read only repo-local instruction
   files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`) at the repository root and in parent folders
   of a changed file. Report a breach only when you can quote the rule and the line that
   breaks it.
6. **Tests and documents.** Find behavior the diff changes while its tests or documents
   still describe the old behavior, and new risky logic that no test reaches.
7. **Cleanup.** Find code the diff adds that repeats an existing helper, that is dead or
   more complex than its job needs, or that repeats work. Name the simpler form. Also flag
   legacy pattern mimicry where the diff introduces or repeats a deprecated or superseded
   pattern alongside a newer canonical helper (use `conventions` or `simplification`, name
   the canonical exemplar, and when multiple legacy copies remain, suggest a `$0` lint
   ratchet such as `clippy.toml` `disallowed-methods` or `oxlint` `no-restricted-*`).

## 3. Report

Merge candidates that name the same defect at the same place. Do not verify or judge them
again. Order them by severity, defects before cleanup, and keep at most 10.

Reply with only a JSON array, `[]` when nothing remains:

```json
[
  {
    "file": "path/from/the/repository/root.ext",
    "line": 123,
    "category": "correctness",
    "summary": "One sentence that states the defect.",
    "failure_scenario": "The inputs or state, then the wrong result or the cost."
  }
]
```

`category` is one of `correctness`, `security`, `reliability`, `efficiency`,
`simplification`, `test-coverage`, `conventions` and `docs`. Do not call `ReportFindings`:
the session that asked for the review records the outcomes.
