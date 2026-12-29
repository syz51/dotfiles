import importlib.util
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "dependabot_sweep.py"
spec = importlib.util.spec_from_file_location("dependabot_sweep", SCRIPT)
ds = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ds)


def make_repo(
    name: str,
    *,
    archived: bool = False,
    squash: bool = True,
    merge: bool = False,
    rebase: bool = False,
    auto_merge: bool = True,
) -> dict:
    return {
        "full_name": name,
        "archived": archived,
        "default_branch": "main",
        "allow_squash_merge": squash,
        "allow_merge_commit": merge,
        "allow_rebase_merge": rebase,
        "allow_auto_merge": auto_merge,
    }


def make_pr(
    number: int = 1,
    *,
    title: str = "Bump foo from 1.2.3 to 1.3.0",
    body: str = "",
    head: str = "abc1234567890",
    draft: bool = False,
    mergeable: str = "MERGEABLE",
    merge_state: str = "CLEAN",
    review_decision: str = "",
    auto_merge: dict | None = None,
    checks: list[dict] | None = None,
    files: list[str] | None = None,
    labels: list[str] | None = None,
    comments: list[dict] | None = None,
    commits: list[dict] | None = None,
) -> dict:
    return {
        "number": number,
        "title": title,
        "url": f"https://github.com/syz51/demo/pull/{number}",
        "headRefOid": head,
        "baseRefName": "main",
        "isDraft": draft,
        "mergeable": mergeable,
        "mergeStateStatus": merge_state,
        "reviewDecision": review_decision,
        "autoMergeRequest": auto_merge,
        "statusCheckRollup": checks if checks is not None else [{"name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS"}],
        "body": body,
        "files": [{"path": p} for p in (files or ["package.json"])],
        "labels": [{"name": l} for l in (labels or ["dependencies"])],
        "comments": comments or [],
        "commits": commits or [{"committedDate": "2026-11-20T00:00:00Z"}],
    }


class VersionDetectionTests(unittest.TestCase):
    def test_parse_version_variants(self):
        self.assertEqual(ds.parse_version("1.99.1-slim-bookworm"), (1, 99, 1))
        self.assertEqual(ds.parse_version("1.2.1+spec-1.1.0"), (1, 2, 1))
        self.assertEqual(ds.parse_version("v6"), (6, 0, 0))
        self.assertEqual(ds.parse_version("^2.0"), (2, 0, 0))
        self.assertEqual(ds.parse_version(">=1.4.2"), (1, 4, 2))
        self.assertIsNone(ds.parse_version("latest"))

    def test_single_major_bump_from_title(self):
        majors = ds.detect_major_bumps(
            "build(deps-dev): bump typescript from 6.0.3 to 7.0.2 in /web",
            "",
            ["web/package.json"],
            ["dependencies", "javascript"],
        )
        self.assertEqual(majors, ["typescript: 6.0.3 -> 7.0.2"])

    def test_requirement_and_range_prefix_major_bump(self):
        majors = ds.detect_major_bumps(
            "Bump reqwest requirement from 0.12 to 0.13",
            "Updates the requirements on reqwest to permit the latest version.",
            ["Cargo.toml"],
            ["dependencies", "rust"],
        )
        self.assertEqual(majors, ["reqwest: 0.12 -> 0.13"])

        js_majors = ds.detect_major_bumps(
            "Bump foo requirement from ^1.0 to ^2.0",
            "",
            ["package.json"],
            ["dependencies"],
        )
        self.assertEqual(js_majors, ["foo: ^1.0 -> ^2.0"])

    def test_minor_and_patch_not_major(self):
        majors = ds.detect_major_bumps(
            "build(deps): bump rust from 1.99.1-slim-bookworm to 1.100.0-slim-bookworm",
            "",
            ["Dockerfile"],
            ["dependencies", "docker"],
        )
        self.assertEqual(majors, [])

    def test_grouped_body_table_and_updates_line_detect_major(self):
        body = (
            "Bumps the web group:\n\n"
            "| Package | From | To |\n"
            "| --- | --- | --- |\n"
            "| [react](https://example.com) | `19.2.0` | `19.3.1` |\n"
            "| [vite](https://example.com) | `6.4.0` | `7.0.0` |\n"
            "\nUpdates `eslint` from 9.1.0 to 10.0.0\n"
        )
        majors = ds.detect_major_bumps(
            "build(deps): bump the web group across 1 directory with 3 updates",
            body,
            ["web/package.json"],
            ["dependencies"],
        )
        self.assertEqual(majors, ["eslint: 9.1.0 -> 10.0.0", "vite: 6.4.0 -> 7.0.0"])

    def test_cargo_zero_x_minor_is_major_but_patch_is_not(self):
        body = (
            "Updates `signal-hook` from 0.4.5 to 0.4.6\n"
            "Updates `reqwest` from 0.12.9 to 0.13.0\n"
        )
        majors = ds.detect_major_bumps(
            "Bump the rust-dependencies group across 1 directory with 2 updates",
            body,
            ["Cargo.lock"],
            ["dependencies", "rust"],
        )
        self.assertEqual(majors, ["reqwest: 0.12.9 -> 0.13.0"])


class ClassificationTests(unittest.TestCase):
    def test_ready_to_merge_clean_with_benign_neutral_skipped_and_stale(self):
        repo = make_repo("syz51/demo")
        pr = make_pr(
            checks=[
                {"name": "rust", "status": "COMPLETED", "conclusion": "SUCCESS"},
                {"name": "CodeQL", "status": "COMPLETED", "conclusion": "NEUTRAL"},
                {"name": "image", "status": "COMPLETED", "conclusion": "SKIPPED"},
                {"name": "old-job", "status": "COMPLETED", "conclusion": "STALE"},
            ]
        )
        result = ds.classify_pr(pr, repo, requires_status_checks=True)
        self.assertEqual(result["action"], "ready_to_merge")
        self.assertEqual(result["mergeMethod"], "squash")
        self.assertTrue(result["requiresStatusChecks"])

    def test_rerun_success_supersedes_older_failure(self):
        repo = make_repo("syz51/demo")
        failed = {
            "__typename": "CheckRun",
            "workflowName": "CI",
            "name": "test",
            "status": "COMPLETED",
            "conclusion": "FAILURE",
            "startedAt": "2026-11-20T00:01:00Z",
            "completedAt": "2026-11-20T00:02:00Z",
            "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/1",
        }
        passed = {
            "__typename": "CheckRun",
            "workflowName": "CI",
            "name": "test",
            "status": "COMPLETED",
            "conclusion": "SUCCESS",
            "startedAt": "2026-11-20T00:05:00Z",
            "completedAt": "2026-11-20T00:06:00Z",
            "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/2",
        }
        for order in ([failed, passed], [passed, failed]):
            with self.subTest(reversed=order[0] is passed):
                result = ds.classify_pr(make_pr(checks=order), repo)
                self.assertEqual(result["action"], "ready_to_merge")
                self.assertEqual(result["checks"]["passedCount"], 1)
                self.assertEqual(result["checks"]["failed"], [])

    def test_different_actions_run_ids_stay_distinct(self):
        repo = make_repo("syz51/demo")
        failed = {
            "__typename": "CheckRun",
            "workflowName": "CI",
            "name": "test",
            "status": "COMPLETED",
            "conclusion": "FAILURE",
            "startedAt": "2026-11-20T00:01:00Z",
            "completedAt": "2026-11-20T00:02:00Z",
            "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/1",
        }
        passed = {
            "__typename": "CheckRun",
            "workflowName": "CI",
            "name": "test",
            "status": "COMPLETED",
            "conclusion": "SUCCESS",
            "startedAt": "2026-11-20T00:05:00Z",
            "completedAt": "2026-11-20T00:06:00Z",
            "detailsUrl": "https://github.com/syz51/demo/actions/runs/200/job/2",
        }
        for order in ([failed, passed], [passed, failed]):
            with self.subTest(reversed=order[0] is passed):
                result = ds.classify_pr(make_pr(checks=order), repo)
                self.assertEqual(result["action"], "failing_checks")
                self.assertEqual(result["checks"]["state"], "failed")
                self.assertEqual(result["checks"]["passedCount"], 1)
                self.assertEqual(len(result["checks"]["failed"]), 1)
                self.assertEqual(result["checks"]["failed"][0]["name"], "test")

    def test_non_actions_checks_stay_distinct(self):
        repo = make_repo("syz51/demo")
        external_failed = {
            "__typename": "CheckRun",
            "workflowName": "",
            "name": "ci/circleci: build",
            "status": "COMPLETED",
            "conclusion": "FAILURE",
            "startedAt": "2026-11-20T00:01:00Z",
            "detailsUrl": "https://circleci.com/gh/syz51/demo/10",
        }
        external_passed = {
            "__typename": "CheckRun",
            "workflowName": "",
            "name": "ci/circleci: build",
            "status": "COMPLETED",
            "conclusion": "SUCCESS",
            "startedAt": "2026-11-20T00:05:00Z",
            "detailsUrl": "https://circleci.com/gh/syz51/demo/11",
        }
        status_failed = {
            "__typename": "StatusContext",
            "context": "Vercel",
            "state": "FAILURE",
            "targetUrl": "https://github.com/syz51/demo/actions/runs/100/job/1",
        }
        status_passed = {
            "__typename": "StatusContext",
            "context": "Vercel",
            "state": "SUCCESS",
            "targetUrl": "https://github.com/syz51/demo/actions/runs/100/job/2",
        }
        for pair in ([external_failed, external_passed], [status_failed, status_passed]):
            with self.subTest(kind=pair[0]["__typename"]):
                result = ds.classify_pr(make_pr(checks=pair), repo)
                self.assertEqual(result["action"], "failing_checks")
                self.assertEqual(result["checks"]["state"], "failed")
                self.assertEqual(result["checks"]["passedCount"], 1)
                self.assertEqual(len(result["checks"]["failed"]), 1)

    def test_older_stuck_pending_does_not_mask_newer_failure_in_same_run(self):
        repo = make_repo("syz51/demo")
        stuck_pending = {
            "__typename": "CheckRun",
            "workflowName": "CI",
            "name": "test",
            "status": "IN_PROGRESS",
            "conclusion": "",
            "startedAt": "2026-11-20T01:00:00Z",
            "completedAt": "0001-01-01T00:00:00Z",
            "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/1",
        }
        newer_failure = {
            "__typename": "CheckRun",
            "workflowName": "CI",
            "name": "test",
            "status": "COMPLETED",
            "conclusion": "FAILURE",
            "startedAt": "2026-11-20T02:00:00Z",
            "completedAt": "2026-11-20T02:05:00Z",
            "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/2",
        }
        for order in ([stuck_pending, newer_failure], [newer_failure, stuck_pending]):
            with self.subTest(reversed=order[0] is newer_failure):
                result = ds.classify_pr(make_pr(checks=order), repo)
                self.assertEqual(result["action"], "failing_checks")
                self.assertEqual(result["checks"]["state"], "failed")
                self.assertEqual(result["checks"]["pending"], [])
                self.assertEqual(len(result["checks"]["failed"]), 1)

    def test_in_progress_with_failure_conclusion_is_failing(self):
        repo = make_repo("syz51/demo")
        pr = make_pr(
            checks=[
                {
                    "__typename": "CheckRun",
                    "workflowName": "CI",
                    "name": "test",
                    "status": "IN_PROGRESS",
                    "conclusion": "FAILURE",
                    "startedAt": "2026-11-20T01:00:00Z",
                    "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/1",
                }
            ]
        )
        result = ds.classify_pr(pr, repo)
        self.assertEqual(result["action"], "failing_checks")
        self.assertEqual(result["checks"]["state"], "failed")

    def test_queued_rerun_supersedes_older_passing_run(self):
        repo = make_repo("syz51/demo")
        completed = {
            "__typename": "CheckRun",
            "workflowName": "CI",
            "name": "test",
            "status": "COMPLETED",
            "conclusion": "SUCCESS",
            "startedAt": "2026-11-20T00:01:00Z",
            "completedAt": "2026-11-20T00:05:00Z",
            "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/1",
        }
        for queued in (
            {
                "__typename": "CheckRun",
                "workflowName": "CI",
                "name": "test",
                "status": "QUEUED",
                "conclusion": "",
                "startedAt": None,
                "completedAt": None,
                "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/2",
            },
            {
                "__typename": "CheckRun",
                "workflowName": "CI",
                "name": "test",
                "status": "QUEUED",
                "conclusion": "",
                "startedAt": "0001-01-01T00:00:00Z",
                "completedAt": "0001-01-01T00:00:00Z",
                "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/2",
            },
            {
                "__typename": "CheckRun",
                "workflowName": "CI",
                "name": "test",
                "status": "IN_PROGRESS",
                "conclusion": "",
                "startedAt": "2026-11-20T00:04:00Z",
                "completedAt": "0001-01-01T00:00:00Z",
                "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/2",
            },
        ):
            for order in ([completed, queued], [queued, completed]):
                with self.subTest(queued=queued, reversed=order[0] is queued):
                    result = ds.classify_pr(make_pr(checks=order), repo)
                    self.assertEqual(result["action"], "pending_checks")
                    self.assertEqual(result["checks"]["state"], "pending")
                    self.assertEqual(result["checks"]["pending"], ["test"])
                    self.assertEqual(result["checks"]["passedCount"], 0)
                    self.assertEqual(result["checks"]["failed"], [])

    def test_queued_rerun_supersedes_older_failing_run(self):
        repo = make_repo("syz51/demo")
        failed = {
            "__typename": "CheckRun",
            "workflowName": "CI",
            "name": "test",
            "status": "COMPLETED",
            "conclusion": "FAILURE",
            "startedAt": "2026-11-20T00:01:00Z",
            "completedAt": "2026-11-20T00:05:00Z",
            "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/1",
        }
        for queued in (
            {
                "__typename": "CheckRun",
                "workflowName": "CI",
                "name": "test",
                "status": "QUEUED",
                "conclusion": "",
                "startedAt": None,
                "completedAt": None,
                "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/2",
            },
            {
                "__typename": "CheckRun",
                "workflowName": "CI",
                "name": "test",
                "status": "QUEUED",
                "conclusion": "",
                "startedAt": "0001-01-01T00:00:00Z",
                "completedAt": "0001-01-01T00:00:00Z",
                "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/2",
            },
            {
                "__typename": "CheckRun",
                "workflowName": "CI",
                "name": "test",
                "status": "IN_PROGRESS",
                "conclusion": "",
                "startedAt": "2026-11-20T00:06:00Z",
                "completedAt": "0001-01-01T00:00:00Z",
                "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/2",
            },
        ):
            for order in ([failed, queued], [queued, failed]):
                with self.subTest(queued=queued, reversed=order[0] is queued):
                    result = ds.classify_pr(make_pr(checks=order), repo)
                    self.assertEqual(result["action"], "pending_checks")
                    self.assertEqual(result["checks"]["state"], "pending")
                    self.assertEqual(result["checks"]["pending"], ["test"])
                    self.assertEqual(result["checks"]["failed"], [])

    def test_completed_run_with_zero_completed_at_ranks_by_started_at(self):
        repo = make_repo("syz51/demo")
        pr = make_pr(
            checks=[
                {
                    "__typename": "CheckRun",
                    "workflowName": "CI",
                    "name": "test",
                    "status": "COMPLETED",
                    "conclusion": "FAILURE",
                    "startedAt": "2026-11-20T00:01:00Z",
                    "completedAt": "2026-11-20T00:02:00Z",
                    "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/1",
                },
                {
                    "__typename": "CheckRun",
                    "workflowName": "CI",
                    "name": "test",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "startedAt": "2026-11-20T00:05:00Z",
                    "completedAt": "0001-01-01T00:00:00Z",
                    "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/2",
                },
            ]
        )
        result = ds.classify_pr(pr, repo)
        self.assertEqual(result["action"], "ready_to_merge")
        self.assertEqual(result["checks"]["passedCount"], 1)
        self.assertEqual(result["checks"]["failed"], [])

    def test_completed_unstarted_failure_sorts_behind_timestamped_passing_rerun(self):
        repo = make_repo("syz51/demo")
        passed = {
            "__typename": "CheckRun",
            "workflowName": "CI",
            "name": "test",
            "status": "COMPLETED",
            "conclusion": "SUCCESS",
            "startedAt": "2026-11-20T00:05:00Z",
            "completedAt": "2026-11-20T00:06:00Z",
            "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/2",
        }
        for unstarted_failed in (
            {
                "__typename": "CheckRun",
                "workflowName": "CI",
                "name": "test",
                "status": "COMPLETED",
                "conclusion": "STARTUP_FAILURE",
                "startedAt": None,
                "completedAt": "2026-11-20T00:01:00Z",
                "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/1",
            },
            {
                "__typename": "CheckRun",
                "workflowName": "CI",
                "name": "test",
                "status": "COMPLETED",
                "conclusion": "CANCELLED",
                "startedAt": "0001-01-01T00:00:00Z",
                "completedAt": "2026-11-20T00:02:00Z",
                "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/1",
            },
            {
                "__typename": "CheckRun",
                "workflowName": "CI",
                "name": "test",
                "status": "COMPLETED",
                "conclusion": "FAILURE",
                "startedAt": "0001-01-01T00:00:00Z",
                "completedAt": "0001-01-01T00:00:00Z",
                "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/1",
            },
            {
                "__typename": "CheckRun",
                "workflowName": "CI",
                "name": "test",
                "status": "IN_PROGRESS",
                "conclusion": "FAILURE",
                "startedAt": None,
                "completedAt": None,
                "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/1",
            },
        ):
            for order in ([unstarted_failed, passed], [passed, unstarted_failed]):
                with self.subTest(unstarted_failed=unstarted_failed, reversed=order[0] is passed):
                    result = ds.classify_pr(make_pr(checks=order), repo)
                    self.assertEqual(result["action"], "ready_to_merge")
                    self.assertEqual(result["checks"]["passedCount"], 1)
                    self.assertEqual(result["checks"]["failed"], [])

    def test_completed_unstarted_rerun_uses_completed_at_fallback(self):
        repo = make_repo("syz51/demo")
        earlier_passed = {
            "__typename": "CheckRun",
            "workflowName": "CI",
            "name": "test",
            "status": "COMPLETED",
            "conclusion": "SUCCESS",
            "startedAt": "2026-11-20T00:01:00Z",
            "completedAt": "2026-11-20T00:02:00Z",
            "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/1",
        }
        later_unstarted_cancelled = {
            "__typename": "CheckRun",
            "workflowName": "CI",
            "name": "test",
            "status": "COMPLETED",
            "conclusion": "CANCELLED",
            "startedAt": "0001-01-01T00:00:00Z",
            "completedAt": "2026-11-20T00:05:00Z",
            "detailsUrl": "https://github.com/syz51/demo/actions/runs/100/job/2",
        }
        for order in ([earlier_passed, later_unstarted_cancelled], [later_unstarted_cancelled, earlier_passed]):
            with self.subTest(reversed=order[0] is later_unstarted_cancelled):
                result = ds.classify_pr(make_pr(checks=order), repo)
                self.assertEqual(result["action"], "failing_checks")
                self.assertEqual(result["checks"]["state"], "failed")
                self.assertEqual(result["checks"]["passedCount"], 0)
                self.assertEqual(len(result["checks"]["failed"]), 1)
                self.assertEqual(result["checks"]["failed"][0]["verdict"], "CANCELLED")

    def test_update_branch_when_behind_and_green(self):
        repo = make_repo("syz51/demo")
        pr = make_pr(merge_state="BEHIND")
        result = ds.classify_pr(pr, repo)
        self.assertEqual(result["action"], "update_branch")

    def test_changes_requested_takes_precedence_over_behind(self):
        repo = make_repo("syz51/demo")
        pr = make_pr(merge_state="BEHIND", review_decision="CHANGES_REQUESTED")
        result = ds.classify_pr(pr, repo)
        self.assertEqual(result["action"], "blocked")

    def test_conflicting_with_no_ci_is_conflicting_not_no_ci(self):
        repo = make_repo("syz51/demo")
        pr = make_pr(checks=[], mergeable="CONFLICTING", merge_state="DIRTY")
        result = ds.classify_pr(pr, repo)
        self.assertEqual(result["action"], "conflicting")

    def test_failing_checks_takes_precedence_over_major_and_behind(self):
        repo = make_repo("syz51/demo")
        pr = make_pr(
            title="Bump typescript from 6.0.3 to 7.0.2",
            merge_state="BEHIND",
            checks=[
                {"name": "rust", "status": "COMPLETED", "conclusion": "SUCCESS"},
                {"name": "web", "status": "COMPLETED", "conclusion": "FAILURE", "detailsUrl": "https://example.com/runs/42"},
            ],
        )
        result = ds.classify_pr(pr, repo)
        self.assertEqual(result["action"], "failing_checks")
        self.assertEqual(result["majorBumps"], ["typescript: 6.0.3 -> 7.0.2"])
        self.assertEqual(result["checks"]["failed"][0]["name"], "web")

    def test_green_major_bump_is_not_ready_to_merge(self):
        repo = make_repo("syz51/demo")
        pr = make_pr(title="Bump actions/checkout from 6.0.2 to 7.0.0")
        result = ds.classify_pr(pr, repo)
        self.assertEqual(result["action"], "major_bump")

    def test_no_ci_is_not_auto_merged(self):
        repo = make_repo("syz51/demo")
        pr = make_pr(checks=[])
        result = ds.classify_pr(pr, repo)
        self.assertEqual(result["action"], "no_ci")

    def test_pending_checks_detected(self):
        repo = make_repo("syz51/demo")
        pr = make_pr(checks=[{"name": "ci", "status": "IN_PROGRESS", "conclusion": ""}])
        result = ds.classify_pr(pr, repo)
        self.assertEqual(result["action"], "pending_checks")

    def test_conflicting_and_recent_rebase_ignores_bots_and_inline_prose(self):
        repo = make_repo("syz51/demo")
        # Bot comment or inline prose must not count as a rebase command.
        prose_pr = make_pr(
            mergeable="CONFLICTING",
            merge_state="DIRTY",
            comments=[
                {"author": {"login": "dependabot[bot]"}, "body": "@dependabot rebase", "createdAt": "2026-11-21T00:00:00Z"},
                {"author": {"login": "syz51"}, "body": "You can comment `@dependabot rebase` later.", "createdAt": "2026-11-21T01:00:00Z"},
            ],
            commits=[{"committedDate": "2026-11-20T00:00:00Z"}],
        )
        self.assertFalse(ds.classify_pr(prose_pr, repo)["alreadyRebased"])

        cmd_pr = make_pr(
            mergeable="CONFLICTING",
            merge_state="DIRTY",
            comments=[
                {"author": {"login": "syz51"}, "body": "@dependabot rebase\n", "createdAt": "2026-11-21T00:00:00Z"},
            ],
            commits=[{"committedDate": "2026-11-20T00:00:00Z"}],
        )
        result = ds.classify_pr(cmd_pr, repo)
        self.assertEqual(result["action"], "conflicting")
        self.assertTrue(result["alreadyRebased"])

    def test_blocked_and_draft(self):
        repo = make_repo("syz51/demo", squash=False, merge=True)
        blocked = ds.classify_pr(make_pr(merge_state="BLOCKED"), repo)
        self.assertEqual(blocked["action"], "blocked")
        self.assertEqual(blocked["mergeMethod"], "merge")
        draft = ds.classify_pr(make_pr(draft=True), repo)
        self.assertEqual(draft["action"], "skip_draft")


class PlanAndCliTests(unittest.TestCase):
    def test_build_plan_skips_archived_checks_rules_and_logs(self):
        calls: list[list[str]] = []

        def fake_runner(cmd: list[str], timeout: int) -> subprocess.CompletedProcess[str]:
            calls.append(cmd)
            if cmd[:3] == ["gh", "search", "prs"]:
                self.assertIn("--archived=false", cmd)
                payload = [
                    {"repository": {"nameWithOwner": "syz51/old"}, "number": 1, "title": "Bump a from 1.0.0 to 1.0.1", "url": "u1", "isDraft": False},
                    {"repository": {"nameWithOwner": "syz51/active"}, "number": 19, "title": "Bump b from 3.3.0 to 3.4.0", "url": "u2", "isDraft": False},
                ]
            elif cmd == ["gh", "api", "repos/syz51/old"]:
                payload = make_repo("syz51/old", archived=True)
            elif cmd == ["gh", "api", "repos/syz51/active"]:
                payload = make_repo("syz51/active", archived=False)
            elif cmd[:4] == ["gh", "pr", "view", "19"]:
                payload = make_pr(19, title="Bump b from 3.3.0 to 3.4.0")
            elif cmd == ["gh", "api", "repos/syz51/active/rules/branches/main"]:
                payload = [
                    {
                        "type": "required_status_checks",
                        "parameters": {"required_status_checks": [{"context": "ci"}]},
                    }
                ]
            else:
                raise AssertionError(f"Unexpected command: {cmd}")
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(payload), stderr="")

        plan = ds.build_plan("syz51", runner=fake_runner, retry_delay=0)
        self.assertEqual(plan["activePrCount"], 1)
        self.assertEqual(plan["archivedSkippedCount"], 1)
        self.assertEqual(plan["archivedRepos"], {"syz51/old": 1})
        self.assertEqual(plan["counts"], {"ready_to_merge": 1})
        self.assertTrue(plan["prs"][0]["requiresStatusChecks"])
        self.assertEqual(plan["errors"], [])
        self.assertFalse(any("syz51/old" in cmd and "view" in cmd for cmd in calls))

        with tempfile.TemporaryDirectory() as tmp:
            log_file = Path(tmp) / "sweep.jsonl"
            ds.append_log(log_file, "plan", plan)
            lines = log_file.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines), 1)
            entry = json.loads(lines[0])
            self.assertEqual(entry["phase"], "plan")
            self.assertEqual(entry["activePrCount"], 1)
            self.assertEqual(entry["archivedSkippedCount"], 1)

    def test_search_limit_truncation_records_error(self):
        def fake_runner(cmd: list[str], timeout: int) -> subprocess.CompletedProcess[str]:
            if cmd[:3] == ["gh", "search", "prs"]:
                payload = [
                    {"repository": {"nameWithOwner": "syz51/old"}, "number": i, "title": "t", "url": "u", "isDraft": False}
                    for i in range(ds.SEARCH_LIMIT)
                ]
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(payload), stderr="")
            if cmd == ["gh", "api", "repos/syz51/old"]:
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(make_repo("syz51/old", archived=True)), stderr="")
            raise AssertionError(f"Unexpected command: {cmd}")

        plan = ds.build_plan("syz51", runner=fake_runner, retry_delay=0)
        self.assertTrue(any("truncated" in err["error"] for err in plan["errors"]))

    def test_transient_graphql_error_retries_once(self):
        attempts = {"count": 0}

        def flaky_runner(cmd: list[str], timeout: int) -> subprocess.CompletedProcess[str]:
            attempts["count"] += 1
            if attempts["count"] == 1:
                return subprocess.CompletedProcess(
                    cmd, 1, stdout="", stderr="GraphQL: Something went wrong while executing your query"
                )
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"ok": True}), stderr="")

        data = ds.run_gh_json(["pr", "view", "1"], runner=flaky_runner, retry_delay=0)
        self.assertEqual(data, {"ok": True})
        self.assertEqual(attempts["count"], 2)

    def test_parallel_build_plan_and_non_default_base_branch(self):
        import threading

        active_threads: set[int] = set()
        lock = threading.Lock()
        barrier = threading.Barrier(2, timeout=2.0)

        def fake_runner(cmd: list[str], timeout: int) -> subprocess.CompletedProcess[str]:
            if cmd[:3] == ["gh", "search", "prs"]:
                payload = [
                    {"repository": {"nameWithOwner": "syz51/repo-b"}, "number": 2, "title": "Bump b from 1.0.0 to 1.0.1", "url": "u2", "isDraft": False},
                    {"repository": {"nameWithOwner": "syz51/repo-a"}, "number": 1, "title": "Bump a from 1.0.0 to 1.0.1", "url": "u1", "isDraft": False},
                ]
            elif cmd == ["gh", "api", "repos/syz51/repo-a"]:
                with lock:
                    active_threads.add(threading.get_ident())
                try:
                    barrier.wait()
                except threading.BrokenBarrierError:
                    pass
                payload = make_repo("syz51/repo-a")
            elif cmd == ["gh", "api", "repos/syz51/repo-b"]:
                with lock:
                    active_threads.add(threading.get_ident())
                try:
                    barrier.wait()
                except threading.BrokenBarrierError:
                    pass
                payload = make_repo("syz51/repo-b")
            elif cmd[:4] == ["gh", "pr", "view", "1"]:
                payload = make_pr(1, title="Bump a from 1.0.0 to 1.0.1")
                payload["baseRefName"] = "release"
            elif cmd[:4] == ["gh", "pr", "view", "2"]:
                payload = make_pr(2, title="Bump b from 1.0.0 to 1.0.1")
            elif cmd == ["gh", "api", "repos/syz51/repo-a/rules/branches/main"]:
                payload = []
            elif cmd == ["gh", "api", "repos/syz51/repo-a/branches/main/protection/required_status_checks"]:
                payload = {}
            elif cmd == ["gh", "api", "repos/syz51/repo-a/rules/branches/release"]:
                payload = [{"type": "required_status_checks", "parameters": {"required_status_checks": [{"context": "ci"}]}}]
            elif cmd == ["gh", "api", "repos/syz51/repo-b/rules/branches/main"]:
                payload = []
            elif cmd == ["gh", "api", "repos/syz51/repo-b/branches/main/protection/required_status_checks"]:
                payload = {}
            else:
                raise AssertionError(f"Unexpected command: {cmd}")
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(payload), stderr="")

        plan = ds.build_plan("syz51", runner=fake_runner, retry_delay=0, workers=4)
        self.assertGreaterEqual(len(active_threads), 2)
        self.assertEqual([(p["repo"], p["number"]) for p in plan["prs"]], [("syz51/repo-a", 1), ("syz51/repo-b", 2)])
        self.assertTrue(plan["prs"][0]["requiresStatusChecks"])
        self.assertFalse(plan["prs"][1]["requiresStatusChecks"])
        self.assertEqual(plan["errors"], [])

    def test_delta_detection_and_compact_plan(self):
        repo = make_repo("syz51/demo")
        unchanged_pr = ds.classify_pr(
            make_pr(
                10,
                title="Bump foo from 1.0.0 to 2.0.0",
                head="sha-unchanged",
                checks=[{"name": "ci", "status": "COMPLETED", "conclusion": "SUCCESS"}],
            ),
            repo,
        )
        changed_head_pr = ds.classify_pr(
            make_pr(
                11,
                title="Bump bar from 1.0.0 to 1.1.0",
                head="sha-new",
                checks=[{"name": "msrv", "status": "COMPLETED", "conclusion": "FAILURE", "detailsUrl": "https://github.com/syz51/demo/actions/runs/55/job/9"}],
            ),
            repo,
        )
        actionable_unchanged = ds.classify_pr(
            make_pr(
                12,
                title="Bump baz from 1.0.0 to 1.0.1",
                head="sha-conflict",
                mergeable="CONFLICTING",
                merge_state="DIRTY",
            ),
            repo,
        )
        new_pr = ds.classify_pr(
            make_pr(13, title="Bump qux from 1.0.0 to 1.0.1", head="sha-fresh"),
            repo,
        )

        with tempfile.TemporaryDirectory() as tmp:
            log_file = Path(tmp) / "sweep.jsonl"
            log_file.write_text(
                "not valid json\n"
                + json.dumps({"at": "2026-12-20T00:00:00+00:00", "owner": "other", "prs": []})
                + "\n"
                + json.dumps(
                    {
                        "at": "2026-12-24T01:30:00+00:00",
                        "phase": "verify",
                        "owner": "syz51",
                        "prs": [
                            {"repo": "syz51/demo", "number": 10, "action": "major_bump", "headRefOid": "sha-unchanged", "majorBumps": ["foo: 1.0.0 -> 2.0.0"], "failedChecks": []},
                            {"repo": "syz51/demo", "number": 11, "action": "failing_checks", "headRefOid": "sha-old", "majorBumps": [], "failedChecks": ["msrv"]},
                            {"repo": "syz51/demo", "number": 12, "action": "conflicting", "headRefOid": "sha-conflict", "majorBumps": [], "failedChecks": []},
                            {"repo": "syz51/demo", "number": 9, "action": "failing_checks", "headRefOid": "sha-gone", "majorBumps": [], "failedChecks": ["site"]},
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            prev = ds.load_previous_snapshot(log_file, "syz51")
            self.assertIsNotNone(prev)
            self.assertEqual(prev["at"], "2026-12-24T01:30:00+00:00")

        plan = {
            "owner": "syz51",
            "activePrCount": 4,
            "archivedSkippedCount": 0,
            "archivedRepos": {},
            "counts": {"conflicting": 1, "failing_checks": 1, "major_bump": 1, "ready_to_merge": 1},
            "prs": [unchanged_pr, changed_head_pr, actionable_unchanged, new_pr],
            "errors": [],
        }
        ds.apply_delta(plan, prev)
        self.assertEqual(plan["previousSnapshotAt"], "2026-12-24T01:30:00+00:00")
        self.assertEqual(plan["changedPrCount"], 2)
        self.assertEqual(plan["unchangedPrCount"], 2)
        self.assertEqual(plan["disappearedPrs"], [{"repo": "syz51/demo", "number": 9, "previousAction": "failing_checks"}])

        by_num = {p["number"]: p for p in plan["prs"]}
        self.assertFalse(by_num[10]["changedSinceLastRun"])
        self.assertTrue(by_num[11]["changedSinceLastRun"])
        self.assertEqual(by_num[11]["previousHeadRefOid"], "sha-old")
        self.assertFalse(by_num[12]["changedSinceLastRun"])
        self.assertTrue(by_num[13]["changedSinceLastRun"])
        self.assertIsNone(by_num[13]["previousAction"])

        compact = ds.compact_plan(plan)
        c_by_num = {p["number"]: p for p in compact["prs"]}
        # Unchanged non-actionable PR is compacted without merge metadata or files.
        self.assertEqual(
            set(c_by_num[10].keys()),
            {"repo", "number", "title", "headRefOid", "action", "changedSinceLastRun", "majorBumps"},
        )
        # Changed failing PR keeps full actionable metadata and check failure URL.
        self.assertIn("checks", c_by_num[11])
        self.assertEqual(c_by_num[11]["checks"]["failed"][0]["url"], "https://github.com/syz51/demo/actions/runs/55/job/9")
        self.assertNotIn("files", c_by_num[11])
        # Unchanged failing_checks retains failure URLs and unchanged blocked retains reason.
        unchanged_failing = ds.classify_pr(
            make_pr(
                14,
                title="Bump fail from 1.0.0 to 1.0.1",
                head="sha-fail",
                checks=[{"name": "msrv", "status": "COMPLETED", "conclusion": "FAILURE", "detailsUrl": "https://github.com/syz51/demo/actions/runs/77/job/3"}],
            ),
            repo,
        )
        unchanged_failing["changedSinceLastRun"] = False
        unchanged_blocked = ds.classify_pr(
            make_pr(15, title="Bump blk from 1.0.0 to 1.0.1", head="sha-blk", merge_state="BLOCKED"),
            repo,
        )
        unchanged_blocked["changedSinceLastRun"] = False
        compact_extra = ds.compact_plan({**plan, "prs": [unchanged_failing, unchanged_blocked]})
        self.assertEqual(
            compact_extra["prs"][0]["failedChecks"],
            [{"name": "msrv", "url": "https://github.com/syz51/demo/actions/runs/77/job/3"}],
        )
        self.assertIn("blocked", compact_extra["prs"][1]["reason"])
        # Unchanged actionable PR (conflicting) retains alreadyRebased explicitly.
        self.assertIn("alreadyRebased", c_by_num[12])
        self.assertFalse(c_by_num[12]["alreadyRebased"])
        # New ready_to_merge PR retains mergeMethod and headRefOid.
        self.assertEqual(c_by_num[13]["mergeMethod"], "squash")
        self.assertEqual(c_by_num[13]["headRefOid"], "sha-fresh")

        text = ds.format_text(plan)
        self.assertIn("changed=2, unchanged=2, disappeared=1", text)
        self.assertIn("[unchanged]", text)
        self.assertIn("[new]", text)
        self.assertIn("[disappeared] syz51/demo#9", text)

    def test_delta_excludes_errored_and_truncated_targets_and_skips_errored_snapshots(self):
        with tempfile.TemporaryDirectory() as tmp:
            log_file = Path(tmp) / "sweep.jsonl"
            log_file.write_text(
                json.dumps(
                    {
                        "at": "2026-12-23T01:30:00+00:00",
                        "owner": "syz51",
                        "prs": [
                            {"repo": "syz51/repo-ok", "number": 1, "action": "major_bump", "headRefOid": "s1", "majorBumps": [], "failedChecks": []},
                            {"repo": "syz51/repo-err", "number": 2, "action": "failing_checks", "headRefOid": "s2", "majorBumps": [], "failedChecks": ["ci"]},
                            {"repo": "syz51/repo-ok", "number": 3, "action": "failing_checks", "headRefOid": "s3", "majorBumps": [], "failedChecks": ["ci"]},
                        ],
                        "errors": [],
                    }
                )
                + "\n"
                + json.dumps(
                    {
                        "at": "2026-12-24T01:30:00+00:00",
                        "owner": "syz51",
                        "prs": [],
                        "errors": [{"target": "syz51/repo-err", "error": "HTTP 502"}],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            prev = ds.load_previous_snapshot(log_file, "syz51")
            self.assertIsNotNone(prev)
            self.assertEqual(prev["at"], "2026-12-23T01:30:00+00:00")

        # Repo-level and PR-level errors must not appear in disappearedPrs.
        partial_plan = {
            "owner": "syz51",
            "activePrCount": 0,
            "archivedSkippedCount": 0,
            "archivedRepos": {},
            "counts": {},
            "prs": [],
            "errors": [
                {"target": "syz51/repo-err", "error": "HTTP 502"},
                {"target": "syz51/repo-ok#3", "error": "timeout"},
            ],
        }
        ds.apply_delta(partial_plan, prev)
        self.assertEqual(
            partial_plan["disappearedPrs"],
            [{"repo": "syz51/repo-ok", "number": 1, "previousAction": "major_bump"}],
        )

        # Truncated owner search must not emit disappearedPrs at all.
        truncated_plan = {
            "owner": "syz51",
            "activePrCount": 0,
            "archivedSkippedCount": 0,
            "archivedRepos": {},
            "counts": {},
            "prs": [],
            "errors": [{"target": "owner:syz51", "error": "truncated"}],
        }
        ds.apply_delta(truncated_plan, prev)
        self.assertEqual(truncated_plan["disappearedPrs"], [])

    def test_build_plan_isolates_malformed_pr_classification_errors(self):
        def fake_runner(cmd: list[str], timeout: int) -> subprocess.CompletedProcess[str]:
            if cmd[:3] == ["gh", "search", "prs"]:
                payload = [
                    {"repository": {"nameWithOwner": "syz51/demo"}, "number": 1, "title": "bad", "url": "u1", "isDraft": False},
                    {"repository": {"nameWithOwner": "syz51/demo"}, "number": 2, "title": "Bump ok from 1.0.0 to 1.0.1", "url": "u2", "isDraft": False},
                ]
            elif cmd == ["gh", "api", "repos/syz51/demo"]:
                payload = make_repo("syz51/demo")
            elif cmd[:4] == ["gh", "pr", "view", "1"]:
                payload = {"title": "missing number"}
            elif cmd[:4] == ["gh", "pr", "view", "2"]:
                payload = make_pr(2, title="Bump ok from 1.0.0 to 1.0.1")
            elif cmd == ["gh", "api", "repos/syz51/demo/rules/branches/main"]:
                payload = []
            elif cmd == ["gh", "api", "repos/syz51/demo/branches/main/protection/required_status_checks"]:
                payload = {}
            else:
                raise AssertionError(f"Unexpected command: {cmd}")
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(payload), stderr="")

        plan = ds.build_plan("syz51", runner=fake_runner, retry_delay=0)
        self.assertEqual(plan["activePrCount"], 1)
        self.assertEqual(plan["prs"][0]["number"], 2)
        self.assertEqual(len(plan["errors"]), 1)
        self.assertEqual(plan["errors"][0]["target"], "syz51/demo#1")

    def test_main_reads_prior_log_before_appending_and_prints_compact_json(self):
        import contextlib
        import io
        from unittest import mock

        def fake_runner(cmd: list[str], timeout: int) -> subprocess.CompletedProcess[str]:
            if cmd[:3] == ["gh", "search", "prs"]:
                payload = [
                    {"repository": {"nameWithOwner": "syz51/demo"}, "number": 10, "title": "Bump foo from 1.0.0 to 2.0.0", "url": "u10", "isDraft": False},
                ]
            elif cmd == ["gh", "api", "repos/syz51/demo"]:
                payload = make_repo("syz51/demo")
            elif cmd[:4] == ["gh", "pr", "view", "10"]:
                payload = make_pr(10, title="Bump foo from 1.0.0 to 2.0.0", head="sha-same")
            elif cmd == ["gh", "api", "repos/syz51/demo/rules/branches/main"]:
                payload = []
            elif cmd == ["gh", "api", "repos/syz51/demo/branches/main/protection/required_status_checks"]:
                payload = {}
            else:
                raise AssertionError(f"Unexpected command: {cmd}")
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(payload), stderr="")

        with tempfile.TemporaryDirectory() as tmp:
            log_file = Path(tmp) / "sweep.jsonl"
            log_file.write_text(
                json.dumps(
                    {
                        "at": "2026-12-24T01:30:00+00:00",
                        "phase": "verify",
                        "owner": "syz51",
                        "prs": [
                            {
                                "repo": "syz51/demo",
                                "number": 10,
                                "action": "major_bump",
                                "headRefOid": "sha-same",
                                "majorBumps": ["foo: 1.0.0 -> 2.0.0"],
                                "failedChecks": [],
                            }
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            buf = io.StringIO()
            with mock.patch.object(ds, "default_runner", fake_runner):
                with contextlib.redirect_stdout(buf):
                    rc = ds.main(["--owner", "syz51", "--log", str(log_file), "--phase", "plan", "--json", "--retry-delay", "0"])
            self.assertEqual(rc, 0)
            raw_out = buf.getvalue().strip()
            self.assertNotIn("\n", raw_out)
            out = json.loads(raw_out)
            self.assertEqual(out["activePrCount"], 1)
            self.assertEqual(out["previousSnapshotAt"], "2026-12-24T01:30:00+00:00")
            self.assertEqual(out["unchangedPrCount"], 1)
            self.assertEqual(out["prs"][0]["repo"], "syz51/demo")
            self.assertFalse(out["prs"][0]["changedSinceLastRun"])
            self.assertNotIn("files", out["prs"][0])
            self.assertEqual(len(log_file.read_text(encoding="utf-8").splitlines()), 2)

    def test_prompt_references_script_and_log_path(self):
        prompt = (SCRIPT.parent / "dependabot-sweep.prompt.md").read_text(encoding="utf-8")
        self.assertIn("~/.config/t3code/dependabot_sweep.py", prompt)
        self.assertIn("--log ~/.local/state/t3-dependabot-sweep/sweep.jsonl", prompt)
        self.assertIn("--match-head-commit", prompt)
        self.assertIn("requiresStatusChecks", prompt)
        self.assertIn("needs_review", prompt)
        self.assertIn("t3_thread_organize", prompt)
        self.assertIn("changedSinceLastRun", prompt)
        self.assertIn("--open", prompt)
        self.assertIn("board show", prompt)
        self.assertIn("--size", prompt)
        self.assertIn("Open items:", prompt)
        self.assertNotIn("codex-commit", prompt)

    def test_prompt_settles_before_final_report_without_trailing_tool_call(self):
        prompt = (SCRIPT.parent / "dependabot-sweep.prompt.md").read_text(encoding="utf-8")
        verify_pos = prompt.index("6. Verify")
        settle_pos = prompt.index("7. Settle.")
        report_pos = prompt.index("8. Report")
        self.assertLess(verify_pos, settle_pos)
        self.assertLess(settle_pos, report_pos)
        self.assertIn("skip to step 7", prompt)
        settle_step = prompt[settle_pos:report_pos]
        report_step = prompt[report_pos:]
        self.assertIn("t3_thread_organize", settle_step)
        self.assertIn('action: "settle"', settle_step)
        self.assertIn("before writing the final report", settle_step)
        self.assertIn("LaunchAgent", settle_step)
        self.assertIn("no trailing tool call", report_step)
        self.assertIn("Open items:", report_step)


def make_actions_check(
    name: str,
    *,
    workflow: str = "CI",
    run_id: int = 7,
    job_id: int = 11,
    status: str = "COMPLETED",
    conclusion: str = "FAILURE",
    started_at: str | None = "2026-12-29T07:00:00Z",
    completed_at: str | None = "2026-12-29T07:01:00Z",
) -> dict:
    return {
        "__typename": "CheckRun",
        "workflowName": workflow,
        "name": name,
        "status": status,
        "conclusion": conclusion,
        "startedAt": started_at,
        "completedAt": completed_at,
        "detailsUrl": f"https://github.com/syz51/demo/actions/runs/{run_id}/job/{job_id}",
    }


def make_billing_failed_node(
    job_id: int,
    *,
    prefix: str = ds.BILLING_PREFIXES[0],
    steps: int = 0,
    extra_annotations: list[dict] | None = None,
    annotation_total: int | None = None,
) -> dict:
    annotations = [
        {"path": ".github", "message": f"{prefix} (account billing)", "annotationLevel": "FAILURE"},
        *(extra_annotations or []),
    ]
    return {
        "databaseId": job_id,
        "steps": {"totalCount": steps},
        "annotations": {
            "totalCount": len(annotations) if annotation_total is None else annotation_total,
            "nodes": annotations,
        },
    }


def make_head_run_node(
    name: str,
    job_id: int,
    *,
    run_id: int = 8,
    status: str = "COMPLETED",
    conclusion: str | None = "SUCCESS",
    started_at: str | None = "2026-12-29T07:10:00Z",
    details_url: str | None = None,
    database_id: int | None = None,
) -> dict:
    return {
        "databaseId": job_id if database_id is None else database_id,
        "name": name,
        "status": status,
        "conclusion": conclusion,
        "detailsUrl": details_url or f"https://github.com/syz51/demo/actions/runs/{run_id}/job/{job_id}",
        "startedAt": started_at,
    }


def make_check_suite(
    workflow_name: str | None,
    *,
    failed: list[dict] | None = None,
    head: list[dict] | None = None,
    head_total: int | None = None,
    slug: str = "github-actions",
) -> dict:
    head_nodes = head or []
    return {
        "app": {"slug": slug},
        "workflowRun": {"workflow": {"name": workflow_name}} if workflow_name is not None else None,
        "checkRuns": {"nodes": failed or []},
        "headRuns": {
            "totalCount": len(head_nodes) if head_total is None else head_total,
            "nodes": head_nodes,
        },
    }


def make_suites_graphql(*suites: dict) -> dict:
    return {"data": {"repository": {"object": {"checkSuites": {"nodes": list(suites)}}}}}


class BillingFallbackTests(unittest.TestCase):
    def _run_plan_for_pr(
        self,
        pr: dict,
        *,
        graphql_response: dict | subprocess.CompletedProcess[str] | None = None,
        compare_response: dict | subprocess.CompletedProcess[str] | None = None,
        repo_meta: dict | None = None,
        calls: list[list[str]] | None = None,
    ) -> dict:
        meta = repo_meta or make_repo("syz51/demo")
        repo = meta["full_name"]
        number = pr["number"]
        recorded = calls if calls is not None else []

        def fake_runner(cmd: list[str], timeout: int) -> subprocess.CompletedProcess[str]:
            recorded.append(cmd)
            if cmd[:3] == ["gh", "search", "prs"]:
                payload = [
                    {
                        "repository": {"nameWithOwner": repo},
                        "number": number,
                        "title": pr["title"],
                        "url": pr["url"],
                        "isDraft": pr["isDraft"],
                    }
                ]
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(payload), stderr="")
            if cmd == ["gh", "api", f"repos/{repo}"]:
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(meta), stderr="")
            if cmd[:4] == ["gh", "pr", "view", str(number)]:
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(pr), stderr="")
            if cmd[:2] == ["gh", "api"] and (
                f"repos/{repo}/rules/branches/" in cmd[2] or f"repos/{repo}/branches/" in cmd[2]
            ):
                return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="HTTP 403")
            if cmd[:3] == ["gh", "api", "graphql"]:
                if graphql_response is None:
                    raise AssertionError(f"Unexpected GraphQL call: {cmd}")
                if isinstance(graphql_response, subprocess.CompletedProcess):
                    return graphql_response
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(graphql_response), stderr="")
            if cmd[:2] == ["gh", "api"] and f"repos/{repo}/compare/" in cmd[2]:
                if compare_response is None:
                    raise AssertionError(f"Unexpected compare call: {cmd}")
                if isinstance(compare_response, subprocess.CompletedProcess):
                    return compare_response
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(compare_response), stderr="")
            raise AssertionError(f"Unexpected command: {cmd}")

        return ds.build_plan("syz51", runner=fake_runner, retry_delay=0)

    def test_billing_skipped_with_passing_circleci_fallback_ready_and_behind(self):
        actions_failed = make_actions_check("build", workflow="Checks", run_id=7, job_id=11)
        circleci_status = {
            "__typename": "StatusContext",
            "context": "ci/circleci: build",
            "state": "SUCCESS",
            "targetUrl": "https://circleci.com/gh/syz51/demo/10",
        }
        circleci_check_run = {
            "__typename": "CheckRun",
            "workflowName": "",
            "name": "ci/circleci: build",
            "status": "COMPLETED",
            "conclusion": "SUCCESS",
            "detailsUrl": "https://circleci.com/gh/syz51/demo/10",
        }
        for fallback, prefix, merge_state in (
            (circleci_status, ds.BILLING_PREFIXES[0], "UNSTABLE"),
            (circleci_check_run, ds.BILLING_PREFIXES[1], "CLEAN"),
        ):
            with self.subTest(kind=fallback["__typename"], merge_state=merge_state):
                pr = make_pr(
                    12,
                    head="headsha123",
                    merge_state=merge_state,
                    checks=[actions_failed, fallback],
                )
                suites = make_suites_graphql(
                    make_check_suite(
                        "Checks",
                        failed=[
                            make_billing_failed_node(
                                11,
                                prefix=prefix,
                                extra_annotations=[
                                    {
                                        "path": ".github",
                                        "message": "ubuntu-22.04 migration notice",
                                        "annotationLevel": "NOTICE",
                                    }
                                ],
                            )
                        ],
                    )
                )
                calls: list[list[str]] = []
                plan = self._run_plan_for_pr(
                    pr,
                    graphql_response=suites,
                    compare_response={"ahead_by": 0, "behind_by": 1, "status": "behind"},
                    calls=calls,
                )
                self.assertEqual(plan["errors"], [])
                item = plan["prs"][0]
                self.assertEqual(item["action"], "ready_to_merge")
                self.assertEqual(item["checks"]["state"], "passed")
                self.assertEqual(item["checks"]["billingFallbackCount"], 1)
                self.assertEqual(ds.compact_plan(plan)["prs"][0]["checks"]["billingFallbackCount"], 1)
                self.assertIn(
                    ["gh", "api", "repos/syz51/demo/compare/headsha123...main?per_page=1"],
                    calls,
                )

                # Same PR when base is ahead of head -> update_branch.
                behind_plan = self._run_plan_for_pr(
                    pr,
                    graphql_response=suites,
                    compare_response={"ahead_by": 2, "behind_by": 1, "status": "diverged"},
                )
                self.assertEqual(behind_plan["prs"][0]["action"], "update_branch")
                self.assertIn("behind main by 2 commits", behind_plan["prs"][0]["reason"])

    def test_billing_skipped_with_passing_head_workflow_dispatch_fallback(self):
        gate_failed = make_actions_check("Gate", workflow="CI", run_id=7, job_id=11, conclusion="FAILURE")
        backend_skipped = make_actions_check("Backend", workflow="CI", run_id=7, job_id=12, conclusion="SKIPPED")
        pr = make_pr(
            194,
            head="deadbeef1234",
            merge_state="UNSTABLE",
            checks=[gate_failed, backend_skipped],
        )
        pr["baseRefName"] = "release/1.0"
        pr_suite = make_check_suite(
            "CI",
            failed=[make_billing_failed_node(11)],
            head=[
                make_head_run_node("Gate", 11, run_id=7, conclusion="FAILURE"),
                make_head_run_node("Backend", 12, run_id=7, conclusion="SKIPPED"),
            ],
        )
        dispatch_suite = make_check_suite(
            "CI",
            head=[
                make_head_run_node("Gate", 21, run_id=8, status="IN_PROGRESS", conclusion="SUCCESS"),
                make_head_run_node("Backend", 22, run_id=8, conclusion="SUCCESS"),
                make_head_run_node("Build & Push", 23, run_id=8, conclusion="SKIPPED"),
            ],
        )
        unrelated_fail = make_check_suite(
            "Nightly Benchmark",
            head=[make_head_run_node("bench", 31, run_id=9, conclusion="FAILURE")],
        )
        calls: list[list[str]] = []
        plan = self._run_plan_for_pr(
            pr,
            graphql_response=make_suites_graphql(pr_suite, dispatch_suite, unrelated_fail),
            compare_response={"ahead_by": 0, "behind_by": 0, "status": "identical"},
            calls=calls,
        )
        self.assertEqual(plan["errors"], [])
        self.assertEqual(plan["prs"][0]["action"], "ready_to_merge")
        self.assertEqual(plan["prs"][0]["checks"]["passedCount"], 2)
        self.assertEqual(plan["prs"][0]["checks"]["billingFallbackCount"], 1)
        gql_calls = [c for c in calls if c[:3] == ["gh", "api", "graphql"]]
        self.assertEqual(len(gql_calls), 1)
        self.assertIn("headRuns: checkRuns(first: 100, filterBy: {checkType: ALL})", " ".join(gql_calls[0]))
        self.assertIn(
            ["gh", "api", "repos/syz51/demo/compare/deadbeef1234...release%2F1.0?per_page=1"],
            calls,
        )

        # Behind base by 1 commit -> update_branch (singular wording).
        behind = self._run_plan_for_pr(
            pr,
            graphql_response=make_suites_graphql(pr_suite, dispatch_suite),
            compare_response={"ahead_by": 1, "behind_by": 1, "status": "diverged"},
        )
        self.assertEqual(behind["prs"][0]["action"], "update_branch")
        self.assertIn("behind release/1.0 by 1 commit", behind["prs"][0]["reason"])

    def test_head_workflow_dispatch_reruns_pending_failed_and_truncated_fail_closed(self):
        gate_failed = make_actions_check("Gate", workflow="CI", run_id=7, job_id=11, conclusion="FAILURE")
        pr = make_pr(20, head="headsha", merge_state="UNSTABLE", checks=[gate_failed])
        pr_suite = make_check_suite("CI", failed=[make_billing_failed_node(11)])

        # Pending matching headRun -> pending_checks (no compare call).
        pending_match = self._run_plan_for_pr(
            pr,
            graphql_response=make_suites_graphql(
                pr_suite,
                make_check_suite("CI", head=[make_head_run_node("Gate", 21, run_id=8, status="IN_PROGRESS", conclusion=None)]),
            ),
        )
        self.assertEqual(pending_match["prs"][0]["action"], "pending_checks")

        # Passing matching headRun + pending sibling job -> pending_checks (no compare call).
        pending_sibling = self._run_plan_for_pr(
            pr,
            graphql_response=make_suites_graphql(
                pr_suite,
                make_check_suite(
                    "CI",
                    head=[
                        make_head_run_node("Gate", 21, run_id=8, conclusion="SUCCESS"),
                        make_head_run_node("Backend", 22, run_id=8, status="QUEUED", conclusion=None),
                    ],
                ),
            ),
        )
        self.assertEqual(pending_sibling["prs"][0]["action"], "pending_checks")

        # Passing matching headRun + failing sibling job -> failing_checks.
        failed_sibling = self._run_plan_for_pr(
            pr,
            graphql_response=make_suites_graphql(
                pr_suite,
                make_check_suite(
                    "CI",
                    head=[
                        make_head_run_node("Gate", 21, run_id=8, conclusion="SUCCESS"),
                        make_head_run_node("Backend", 22, run_id=8, conclusion="FAILURE"),
                    ],
                ),
            ),
        )
        self.assertEqual(failed_sibling["prs"][0]["action"], "failing_checks")

        # Truncated headRuns (totalCount > len(nodes)) -> skipped, stays failing_checks.
        truncated = self._run_plan_for_pr(
            pr,
            graphql_response=make_suites_graphql(
                pr_suite,
                make_check_suite(
                    "CI",
                    head=[make_head_run_node("Gate", 21, run_id=8, conclusion="SUCCESS")],
                    head_total=101,
                ),
            ),
        )
        self.assertEqual(truncated["prs"][0]["action"], "failing_checks")

        # Mismatched databaseId vs detailsUrl job id -> ignored, stays failing_checks.
        mismatched_id = self._run_plan_for_pr(
            pr,
            graphql_response=make_suites_graphql(
                pr_suite,
                make_check_suite(
                    "CI",
                    head=[make_head_run_node("Gate", 21, run_id=8, conclusion="SUCCESS", database_id=999)],
                ),
            ),
        )
        self.assertEqual(mismatched_id["prs"][0]["action"], "failing_checks")

        # Re-run within the same headRun workflow_dispatch run: latest attempt decides.
        rerun_passed = self._run_plan_for_pr(
            pr,
            graphql_response=make_suites_graphql(
                pr_suite,
                make_check_suite(
                    "CI",
                    head=[
                        make_head_run_node("Gate", 21, run_id=8, conclusion="FAILURE", started_at="2026-12-29T07:00:00Z"),
                        make_head_run_node("Gate", 22, run_id=8, conclusion="SUCCESS", started_at="2026-12-29T07:05:00Z"),
                    ],
                ),
            ),
            compare_response={"ahead_by": 0},
        )
        self.assertEqual(rerun_passed["prs"][0]["action"], "ready_to_merge")

        rerun_failed = self._run_plan_for_pr(
            pr,
            graphql_response=make_suites_graphql(
                pr_suite,
                make_check_suite(
                    "CI",
                    head=[
                        make_head_run_node("Gate", 21, run_id=8, conclusion="SUCCESS", started_at="2026-12-29T07:00:00Z"),
                        make_head_run_node("Gate", 22, run_id=8, conclusion="FAILURE", started_at="2026-12-29T07:05:00Z"),
                    ],
                ),
            ),
        )
        self.assertEqual(rerun_failed["prs"][0]["action"], "failing_checks")

    def test_ambiguous_non_actions_and_disambiguated_actions_fallbacks(self):
        checks_build = make_actions_check("build", workflow="Checks", run_id=7, job_id=11)
        docs_build = make_actions_check("build", workflow="Docs", run_id=9, job_id=15)
        circleci_build = {
            "__typename": "StatusContext",
            "context": "ci/circleci: build",
            "state": "SUCCESS",
        }
        pr = make_pr(30, head="headsha", merge_state="UNSTABLE", checks=[checks_build, docs_build, circleci_build])
        both_pr_suites = [
            make_check_suite("Checks", failed=[make_billing_failed_node(11)]),
            make_check_suite("Docs", failed=[make_billing_failed_node(15)]),
        ]

        # Non-Actions fallback cannot disambiguate shared job name across two skipped workflows.
        ambiguous = self._run_plan_for_pr(pr, graphql_response=make_suites_graphql(*both_pr_suites))
        self.assertEqual(ambiguous["prs"][0]["action"], "failing_checks")
        self.assertEqual(len(ambiguous["prs"][0]["checks"]["failed"]), 2)

        # Passing workflow_dispatch runs for both workflows satisfy both.
        both_dispatched = self._run_plan_for_pr(
            pr,
            graphql_response=make_suites_graphql(
                *both_pr_suites,
                make_check_suite("Checks", head=[make_head_run_node("build", 21, run_id=10, conclusion="SUCCESS")]),
                make_check_suite("Docs", head=[make_head_run_node("build", 22, run_id=11, conclusion="SUCCESS")]),
            ),
            compare_response={"ahead_by": 0},
        )
        self.assertEqual(both_dispatched["prs"][0]["action"], "ready_to_merge")

        # Passing workflow_dispatch run for only one workflow leaves the other failing.
        only_one = self._run_plan_for_pr(
            pr,
            graphql_response=make_suites_graphql(
                *both_pr_suites,
                make_check_suite("Checks", head=[make_head_run_node("build", 21, run_id=10, conclusion="SUCCESS")]),
            ),
        )
        self.assertEqual(only_one["prs"][0]["action"], "failing_checks")
        self.assertEqual(len(only_one["prs"][0]["checks"]["failed"]), 1)

    def test_non_billing_failures_and_unqualified_fallbacks_stay_failing(self):
        build_failed = make_actions_check("build", workflow="Checks", run_id=7, job_id=11)
        circleci_ok = {"__typename": "StatusContext", "context": "ci/circleci: build", "state": "SUCCESS"}
        pr = make_pr(40, head="headsha", merge_state="UNSTABLE", checks=[build_failed, circleci_ok])

        # Each of these disqualifies billing-skipped detection.
        bad_suites = [
            ("steps > 0", make_check_suite("Checks", failed=[make_billing_failed_node(11, steps=1)])),
            (
                "non-.github annotation",
                make_check_suite(
                    "Checks",
                    failed=[
                        make_billing_failed_node(
                            11,
                            extra_annotations=[{"path": "src/a.py", "message": "x", "annotationLevel": "NOTICE"}],
                        )
                    ],
                ),
            ),
            (
                "warning annotation",
                make_check_suite(
                    "Checks",
                    failed=[
                        make_billing_failed_node(
                            11,
                            extra_annotations=[{"path": ".github", "message": "warn", "annotationLevel": "WARNING"}],
                        )
                    ],
                ),
            ),
            (
                "truncated annotations",
                make_check_suite("Checks", failed=[make_billing_failed_node(11, annotation_total=11)]),
            ),
            (
                "non-github-actions slug",
                make_check_suite("Checks", failed=[make_billing_failed_node(11)], slug="other-app"),
            ),
        ]
        for label, suite in bad_suites:
            with self.subTest(case=label):
                plan = self._run_plan_for_pr(pr, graphql_response=make_suites_graphql(suite))
                self.assertEqual(plan["prs"][0]["action"], "failing_checks")

        # Mixed non-Actions failure or CANCELLED Actions check skips GraphQL completely.
        for extra_check in (
            {"__typename": "StatusContext", "context": "ci/circleci: lint", "state": "FAILURE"},
            make_actions_check("lint", workflow="Checks", run_id=7, job_id=12, conclusion="CANCELLED"),
        ):
            with self.subTest(extra=extra_check):
                mixed_pr = make_pr(41, head="headsha", merge_state="UNSTABLE", checks=[build_failed, circleci_ok, extra_check])
                plan = self._run_plan_for_pr(mixed_pr)  # graphql_response=None asserts no GraphQL call
                self.assertEqual(plan["prs"][0]["action"], "failing_checks")

        # Non-SUCCESS fallback (SKIPPED/NEUTRAL) or missing `<context>: ` prefix stays failing.
        for bad_fallback in (
            {"__typename": "CheckRun", "name": "ci/circleci: build", "status": "COMPLETED", "conclusion": "SKIPPED", "detailsUrl": "https://circleci.com/1"},
            {"__typename": "StatusContext", "context": "build", "state": "SUCCESS"},
            {"__typename": "StatusContext", "context": ": build", "state": "SUCCESS"},
            make_actions_check("build", workflow="OtherWorkflow", run_id=9, job_id=25, conclusion="SUCCESS"),
        ):
            with self.subTest(fallback=bad_fallback):
                unqualified_pr = make_pr(42, head="headsha", merge_state="UNSTABLE", checks=[build_failed, bad_fallback])
                plan = self._run_plan_for_pr(
                    unqualified_pr,
                    graphql_response=make_suites_graphql(make_check_suite("Checks", failed=[make_billing_failed_node(11)])),
                )
                self.assertEqual(plan["prs"][0]["action"], "failing_checks")

        # Pending non-Actions fallback -> pending_checks (no compare call).
        pending_circleci = make_pr(
            43,
            head="headsha",
            merge_state="UNSTABLE",
            checks=[build_failed, {"__typename": "StatusContext", "context": "ci/circleci: build", "state": "PENDING"}],
        )
        pending_plan = self._run_plan_for_pr(
            pending_circleci,
            graphql_response=make_suites_graphql(make_check_suite("Checks", failed=[make_billing_failed_node(11)])),
        )
        self.assertEqual(pending_plan["prs"][0]["action"], "pending_checks")

    def test_compare_and_graphql_errors_and_state_precedence_fail_closed(self):
        build_failed = make_actions_check("build", workflow="Checks", run_id=7, job_id=11)
        circleci_ok = {"__typename": "StatusContext", "context": "ci/circleci: build", "state": "SUCCESS"}
        pr = make_pr(50, head="headsha", merge_state="UNSTABLE", checks=[build_failed, circleci_ok])
        suites = make_suites_graphql(make_check_suite("Checks", failed=[make_billing_failed_node(11)]))

        # Compare API error -> needs_review (fail closed, no top-level error).
        compare_err = self._run_plan_for_pr(
            pr,
            graphql_response=suites,
            compare_response=subprocess.CompletedProcess(["gh"], 1, stdout="", stderr="HTTP 404 Not Found"),
        )
        self.assertEqual(compare_err["errors"], [])
        self.assertEqual(compare_err["prs"][0]["action"], "needs_review")
        self.assertIn("base ancestry verification failed", compare_err["prs"][0]["reason"])

        # Invalid ahead_by payloads -> needs_review.
        for bad_payload in (
            {},
            {"ahead_by": None},
            {"ahead_by": -1},
            {"ahead_by": "0"},
            {"ahead_by": True},
            {"ahead_by": False},
            {"ahead_by": 1.5},
        ):
            with self.subTest(compare=bad_payload):
                bad_plan = self._run_plan_for_pr(pr, graphql_response=suites, compare_response=bad_payload)
                self.assertEqual(bad_plan["errors"], [])
                self.assertEqual(bad_plan["prs"][0]["action"], "needs_review")

        # Missing baseRefName -> fail closed to needs_review without calling compare.
        no_base_pr = make_pr(51, head="headsha", merge_state="UNSTABLE", checks=[build_failed, circleci_ok])
        no_base_pr["baseRefName"] = ""
        no_base_plan = self._run_plan_for_pr(no_base_pr, graphql_response=suites)
        self.assertEqual(no_base_plan["prs"][0]["action"], "needs_review")

        # GraphQL failure -> fail closed to failing_checks.
        for bad_gql in (
            subprocess.CompletedProcess(["gh"], 1, stdout="", stderr="GraphQL error"),
            {"errors": [{"message": "forbidden"}]},
        ):
            with self.subTest(gql=bad_gql):
                gql_err = self._run_plan_for_pr(pr, graphql_response=bad_gql)
                self.assertEqual(gql_err["errors"], [])
                self.assertEqual(gql_err["prs"][0]["action"], "failing_checks")

        # Major bump, BEHIND, and BLOCKED keep precedence and skip compare.
        major_pr = make_pr(
            52,
            title="Bump foo from 1.0.0 to 2.0.0",
            head="headsha",
            merge_state="UNSTABLE",
            checks=[build_failed, circleci_ok],
        )
        self.assertEqual(self._run_plan_for_pr(major_pr, graphql_response=suites)["prs"][0]["action"], "major_bump")

        behind_pr = make_pr(53, head="headsha", merge_state="BEHIND", checks=[build_failed, circleci_ok])
        self.assertEqual(self._run_plan_for_pr(behind_pr, graphql_response=suites)["prs"][0]["action"], "update_branch")

        blocked_pr = make_pr(54, head="headsha", merge_state="BLOCKED", checks=[build_failed, circleci_ok])
        self.assertEqual(self._run_plan_for_pr(blocked_pr, graphql_response=suites)["prs"][0]["action"], "blocked")

        # Non-billing UNSTABLE PR remains needs_review, and direct classify_pr without ahead_by fails closed.
        non_billing_unstable = ds.classify_pr(make_pr(55, merge_state="UNSTABLE"), make_repo("syz51/demo"))
        self.assertEqual(non_billing_unstable["action"], "needs_review")
        unverified_direct = ds.classify_pr(pr, make_repo("syz51/demo"), billing_skipped={"11"})
        self.assertEqual(unverified_direct["action"], "needs_review")


if __name__ == "__main__":
    unittest.main()
