#!/usr/bin/env python3
"""Plan and verify Dependabot PR actions across all non-archived repos of a GitHub owner.

This script inspects open pull requests authored by `app/dependabot` via the `gh` CLI,
skips archived repositories, parses version bumps (including major bumps inside grouped
PRs, `requirement` bumps, and Cargo `0.x` minor bumps), deduplicates re-run check runs,
resolves billing-skipped GitHub Actions fallbacks (CircleCI / head-commit Actions runs)
with base-ancestry verification, checks base-branch required status checks, and classifies
each PR into one deterministic action bucket:

- `ready_to_merge`: green checks, mergeable, clean, not a major bump, not blocked
- `update_branch`: green checks, not a major bump, branch is BEHIND base
- `conflicting`: merge conflict (CONFLICTING / DIRTY)
- `failing_checks`: one or more checks failed
- `major_bump`: contains a major version bump (or Cargo 0.x minor bump)
- `pending_checks`: checks are still running or queued
- `no_ci`: no CI checks reported on the PR
- `blocked`: review required, changes requested, or branch protection blocked
- `skip_draft`: PR is marked as draft
- `needs_review`: mergeability unknown or other state needing inspection

It never mutates GitHub state; the scheduled T3 routine in `dependabot-sweep.prompt.md`
executes merges, branch updates, and board proposals using this plan.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import re
import subprocess
import sys
import time
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote

DEFAULT_OWNER = "syz51"
DEFAULT_TIMEOUT = 60
DEFAULT_RETRY_DELAY = 2.0
DEFAULT_WORKERS = 8
SEARCH_LIMIT = 100
ACTIONABLE_ACTIONS = frozenset({"ready_to_merge", "update_branch", "conflicting"})
ACTIONS_JOB_RE = re.compile(r"/actions/runs/(\d+)/job/(\d+)")

BILLING_PREFIXES = (
    "The job was not started because recent account payments have failed or your spending limit",
    "The job was not started because an Actions budget is preventing further use.",
)
FAILED_RUNS_QUERY = """query($owner: String!, $name: String!, $oid: GitObjectID!) {
  repository(owner: $owner, name: $name) { object(oid: $oid) { ... on Commit {
    checkSuites(first: 20, filterBy: {appId: 15368}) { nodes { app { slug }
      workflowRun { workflow { name } }
      checkRuns(first: 30, filterBy: {checkType: ALL, conclusions: [FAILURE]}) { nodes {
        databaseId steps(first: 1) { totalCount } annotations(first: 10) { totalCount nodes { path message annotationLevel } } } }
      headRuns: checkRuns(first: 100, filterBy: {checkType: ALL}) { totalCount nodes {
        databaseId name status conclusion detailsUrl startedAt } } } } } } } }"""

FAILED_CONCLUSIONS = frozenset(
    {
        "FAILURE",
        "ERROR",
        "TIMED_OUT",
        "ACTION_REQUIRED",
        "STARTUP_FAILURE",
        "CANCELLED",
    }
)
PENDING_STATES = frozenset(
    {
        "PENDING",
        "EXPECTED",
        "QUEUED",
        "IN_PROGRESS",
        "WAITING",
        "REQUESTED",
    }
)
BENIGN_CONCLUSIONS = frozenset({"NEUTRAL", "SKIPPED", "STALE"})

VERSION_TOKEN = r"(?:[~^>=<]+)?v?\d+(?:\.\d+)*(?:[+-][0-9A-Za-z._-]+)?"
TITLE_BUMP_RE = re.compile(
    rf"\bbump\s+(?P<pkg>[^\s]+)(?:\s+requirement)?\s+from\s+(?P<old>{VERSION_TOKEN})\s+to\s+(?P<new>{VERSION_TOKEN})",
    re.IGNORECASE,
)
BODY_UPDATES_RE = re.compile(
    rf"^\s*Updates\s+`(?P<pkg>[^`]+)`\s+from\s+`?(?P<old>{VERSION_TOKEN})`?\s+to\s+`?(?P<new>{VERSION_TOKEN})`?",
    re.IGNORECASE | re.MULTILINE,
)
TABLE_ROW_RE = re.compile(
    rf"^\|\s*(?:\[(?P<link_pkg>[^\]]+)\]\([^)]+\)|`?(?P<plain_pkg>[^|`]+?)`?)\s*\|\s*`?(?P<old>{VERSION_TOKEN})`?\s*\|\s*`?(?P<new>{VERSION_TOKEN})`?\s*\|",
    re.MULTILINE,
)
REBASE_COMMAND_LINE_RE = re.compile(r"^\s*@dependabot\s+rebase\s*$", re.IGNORECASE | re.MULTILINE)

TRANSIENT_GH_PATTERNS = (
    "something went wrong while executing your query",
    "502 bad gateway",
    "503 service unavailable",
    "504 gateway timeout",
    "http 500",
    "http 502",
    "http 503",
    "http 504",
    "eof",
    "connection reset",
)

Runner = Callable[[list[str], int], subprocess.CompletedProcess[str]]


def default_runner(cmd: list[str], timeout: int) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def is_transient_gh_error(detail: str) -> bool:
    lowered = detail.lower()
    return any(pattern in lowered for pattern in TRANSIENT_GH_PATTERNS)


def run_gh_json(
    args: list[str],
    *,
    runner: Runner | None = None,
    timeout: int = DEFAULT_TIMEOUT,
    retry_delay: float = DEFAULT_RETRY_DELAY,
) -> Any:
    active_runner = runner or default_runner
    cmd = ["gh", *args]
    last_detail = ""
    for attempt in range(2):
        proc = active_runner(cmd, timeout)
        if proc.returncode == 0:
            text = proc.stdout.strip()
            if not text:
                return None
            try:
                return json.loads(text)
            except json.JSONDecodeError as exc:
                raise RuntimeError(f"`{' '.join(cmd)}` returned invalid JSON: {exc}") from exc
        last_detail = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
        if attempt == 0 and is_transient_gh_error(last_detail):
            if retry_delay > 0:
                time.sleep(retry_delay)
            continue
        break
    raise RuntimeError(f"`{' '.join(cmd)}` failed: {last_detail}")


def parse_version(raw: str) -> tuple[int, int, int] | None:
    cleaned = raw.strip().lstrip("~^>=< ").lstrip("vV")
    # Strip build metadata and prerelease/tag suffixes (e.g. +spec-1.1.0, -slim-bookworm).
    cleaned = re.split(r"[+-]", cleaned, maxsplit=1)[0]
    parts = cleaned.split(".")
    if not parts or not all(part.isdigit() for part in parts):
        return None
    nums = [int(part) for part in parts[:3]]
    while len(nums) < 3:
        nums.append(0)
    return (nums[0], nums[1], nums[2])


def is_cargo_pr(files: list[str], labels: list[str]) -> bool:
    if any(label.lower() in {"rust", "cargo"} for label in labels):
        return True
    return any(Path(path).name in {"Cargo.toml", "Cargo.lock"} for path in files)


def is_major_bump(old_raw: str, new_raw: str, *, cargo: bool = False) -> bool:
    old = parse_version(old_raw)
    new = parse_version(new_raw)
    if old is None or new is None:
        return False
    if new[0] > old[0]:
        return True
    if cargo and old[0] == 0 and new[0] == 0 and new[1] > old[1]:
        return True
    return False


def extract_version_bumps(title: str, body: str) -> list[tuple[str, str, str]]:
    bumps: list[tuple[str, str, str]] = []
    seen: set[tuple[str, str, str]] = set()

    def add(pkg: str, old: str, new: str) -> None:
        item = (pkg.strip(), old.strip(), new.strip())
        if item not in seen:
            seen.add(item)
            bumps.append(item)

    for match in TITLE_BUMP_RE.finditer(title or ""):
        add(match.group("pkg"), match.group("old"), match.group("new"))
    for match in BODY_UPDATES_RE.finditer(body or ""):
        add(match.group("pkg"), match.group("old"), match.group("new"))
    for match in TABLE_ROW_RE.finditer(body or ""):
        pkg = match.group("link_pkg") or match.group("plain_pkg") or ""
        if pkg.strip().lower() in {"package", "dependency", "---"}:
            continue
        add(pkg, match.group("old"), match.group("new"))
    return bumps


def detect_major_bumps(
    title: str,
    body: str,
    files: list[str],
    labels: list[str],
) -> list[str]:
    cargo = is_cargo_pr(files, labels)
    majors: list[str] = []
    for pkg, old, new in extract_version_bumps(title, body):
        if is_major_bump(old, new, cargo=cargo):
            majors.append(f"{pkg}: {old} -> {new}")
    return majors


def _normalize_timestamp(value: Any) -> str:
    ts = str(value or "").strip()
    if not ts or ts.startswith("0001-"):
        return ""
    return ts


def _actions_run_id(item: dict[str, Any]) -> str | None:
    """Return the GitHub Actions workflow run ID for an Actions CheckRun, else None."""
    typename = item.get("__typename")
    if typename and typename != "CheckRun":
        return None
    details_url = str(item.get("detailsUrl") or "")
    match = ACTIONS_JOB_RE.search(details_url)
    return match.group(1) if match else None


def _actions_job_id(item: dict[str, Any]) -> str | None:
    """Return the GitHub Actions job ID for an Actions CheckRun, else None."""
    typename = item.get("__typename")
    if typename and typename != "CheckRun":
        return None
    details_url = str(item.get("detailsUrl") or "")
    match = ACTIONS_JOB_RE.search(details_url)
    return match.group(2) if match else None


def _is_check_passed(item: dict[str, Any]) -> bool:
    status = str(item.get("status") or "").strip().upper()
    conclusion = str(item.get("conclusion") or "").strip().upper()
    state = str(item.get("state") or "").strip().upper()
    if status and status != "COMPLETED" and not conclusion:
        return False
    return (conclusion or state) == "SUCCESS"


def _is_check_pending(item: dict[str, Any]) -> bool:
    status = str(item.get("status") or "").strip().upper()
    conclusion = str(item.get("conclusion") or "").strip().upper()
    state = str(item.get("state") or "").strip().upper()
    if status and status != "COMPLETED" and not conclusion:
        return True
    verdict = conclusion or state
    return verdict in PENDING_STATES or not verdict


def _is_billing_skipped_check(
    item: dict[str, Any],
    billing_skipped: set[str] | frozenset[str],
) -> bool:
    if not billing_skipped:
        return False
    job_id = _actions_job_id(item)
    if job_id is None or job_id not in billing_skipped:
        return False
    status = str(item.get("status") or "").strip().upper()
    conclusion = str(item.get("conclusion") or "").strip().upper()
    if status and status != "COMPLETED" and not conclusion:
        return False
    return conclusion == "FAILURE"


def _merge_billing_head_checks(
    rollup: list[dict[str, Any]],
    billing_skipped: set[str] | frozenset[str],
    head_checks: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Append non-duplicate head-commit Actions checks for workflows with billing-skipped jobs."""
    if not billing_skipped or not head_checks:
        return rollup
    latest_rollup = _dedupe_check_runs(rollup)
    skipped_workflows = {
        str(item.get("workflowName") or "")
        for item in latest_rollup
        if _is_billing_skipped_check(item, billing_skipped) and item.get("workflowName")
    }
    if not skipped_workflows:
        return rollup
    seen_jobs = {job_id for item in rollup if (job_id := _actions_job_id(item)) is not None}
    extra_checks: list[dict[str, Any]] = []
    for check in head_checks:
        job_id = _actions_job_id(check)
        if (
            job_id is None
            or job_id in seen_jobs
            or str(check.get("workflowName") or "") not in skipped_workflows
        ):
            continue
        seen_jobs.add(job_id)
        extra_checks.append(check)
    return [*rollup, *extra_checks] if extra_checks else rollup


def _started_sort_key(item: dict[str, Any]) -> str:
    """Return a comparable start-time key; only unfinished unstarted checks sort newest."""
    ts = _normalize_timestamp(item.get("startedAt"))
    if ts:
        return ts
    status = str(item.get("status") or "").strip().upper()
    conclusion = str(item.get("conclusion") or "").strip().upper()
    if not conclusion and status != "COMPLETED":
        return "9999"
    return _normalize_timestamp(item.get("completedAt"))


def _dedupe_check_runs(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Keep the latest attempt per Actions (run_id, workflowName, name); keep non-Actions checks distinct."""
    latest: dict[tuple[Any, ...], tuple[str, int, dict[str, Any]]] = {}
    for index, item in enumerate(items):
        run_id = _actions_run_id(item)
        if run_id is None:
            key: tuple[Any, ...] = ("distinct", index)
        else:
            name = str(item.get("name") or item.get("context") or f"unknown-{index}")
            workflow = str(item.get("workflowName") or "")
            key = ("actions", run_id, workflow, name)
        started = _started_sort_key(item)
        prev = latest.get(key)
        if prev is None or (started, index) >= (prev[0], prev[1]):
            latest[key] = (started, index, item)
    return [entry[2] for entry in latest.values()]


def classify_checks(
    rollup: list[dict[str, Any]] | None,
    *,
    billing_skipped: set[str] | frozenset[str] | None = None,
) -> dict[str, Any]:
    items = _dedupe_check_runs(rollup or [])
    skipped_ids = billing_skipped or frozenset()
    passed: list[str] = []
    failed: list[dict[str, str]] = []
    pending: list[str] = []
    neutral: list[str] = []
    actions_failed_count = 0
    billing_fallback_count = 0

    workflows_of: dict[str, set[str]] = {}
    if skipped_ids:
        for item in items:
            if _is_billing_skipped_check(item, skipped_ids):
                job_name = str(item.get("name") or "")
                wf_name = str(item.get("workflowName") or "")
                workflows_of.setdefault(job_name, set()).add(wf_name)

    for item in items:
        name = str(item.get("name") or item.get("context") or "unknown")
        status = str(item.get("status") or "").upper()
        conclusion = str(item.get("conclusion") or "").upper()
        state = str(item.get("state") or "").upper()
        url = str(item.get("detailsUrl") or item.get("targetUrl") or "")

        if status and status != "COMPLETED" and not conclusion:
            pending.append(name)
            continue

        if _is_billing_skipped_check(item, skipped_ids):
            job_name = str(item.get("name") or "")
            wf_name = str(item.get("workflowName") or "")
            ambiguous_name = len(workflows_of.get(job_name, ())) > 1
            actions_fallbacks = (
                [
                    other
                    for other in items
                    if _actions_job_id(other) is not None
                    and str(other.get("workflowName") or "") == wf_name
                    and str(other.get("name") or "") == job_name
                    and not _is_billing_skipped_check(other, skipped_ids)
                ]
                if wf_name and job_name
                else []
            )
            suffix = f": {job_name}"
            non_actions_fallbacks = (
                [
                    other
                    for other in items
                    if _actions_job_id(other) is None
                    and (label := str(other.get("context") or other.get("name") or "")).endswith(suffix)
                    and len(label) > len(suffix)
                ]
                if job_name and not ambiguous_name
                else []
            )
            fallbacks = [*actions_fallbacks, *non_actions_fallbacks]
            if any(_is_check_passed(other) for other in fallbacks):
                billing_fallback_count += 1
            elif not any(_is_check_pending(other) for other in fallbacks):
                failed.append({"name": name, "verdict": conclusion or state, "url": url})
            continue

        verdict = conclusion or state
        if verdict in FAILED_CONCLUSIONS:
            failed.append({"name": name, "verdict": verdict, "url": url})
            if verdict == "FAILURE" and _actions_job_id(item) is not None:
                actions_failed_count += 1
        elif verdict in PENDING_STATES or not verdict:
            pending.append(name)
        elif verdict == "SUCCESS":
            passed.append(name)
        elif verdict in BENIGN_CONCLUSIONS:
            neutral.append(name)
        else:
            pending.append(name)

    if failed:
        summary_state = "failed"
    elif pending:
        summary_state = "pending"
    elif passed:
        summary_state = "passed"
    else:
        summary_state = "none"

    return {
        "state": summary_state,
        "total": len(items),
        "passedCount": len(passed),
        "failed": failed,
        "pending": pending,
        "neutralCount": len(neutral),
        "actionsFailedCount": actions_failed_count,
        "billingFallbackCount": billing_fallback_count,
    }


def choose_merge_method(repo_meta: dict[str, Any]) -> str | None:
    if repo_meta.get("allow_squash_merge"):
        return "squash"
    if repo_meta.get("allow_merge_commit"):
        return "merge"
    if repo_meta.get("allow_rebase_merge"):
        return "rebase"
    return None


def _is_bot_author(comment: dict[str, Any]) -> bool:
    author = comment.get("author") or {}
    login = str(author.get("login") or "").lower()
    if not login:
        return False
    return login.endswith("[bot]") or login in {"dependabot", "app/dependabot"}


def has_recent_rebase_comment(pr: dict[str, Any]) -> bool:
    comments = pr.get("comments") or []
    if not comments:
        return False
    commits = pr.get("commits") or []
    latest_commit_at = ""
    for commit in commits:
        ts = str(commit.get("committedDate") or "")
        if ts > latest_commit_at:
            latest_commit_at = ts

    for comment in comments:
        if _is_bot_author(comment):
            continue
        body = str(comment.get("body") or "")
        created_at = str(comment.get("createdAt") or "")
        if REBASE_COMMAND_LINE_RE.search(body):
            if not latest_commit_at or created_at >= latest_commit_at:
                return True
    return False


def fetch_requires_status_checks(
    repo: str,
    branch: str,
    *,
    runner: Runner | None = None,
    timeout: int = DEFAULT_TIMEOUT,
    retry_delay: float = DEFAULT_RETRY_DELAY,
) -> bool:
    encoded_branch = quote(branch, safe="")
    try:
        rules = run_gh_json(
            ["api", f"repos/{repo}/rules/branches/{encoded_branch}"],
            runner=runner,
            timeout=timeout,
            retry_delay=retry_delay,
        )
        if isinstance(rules, list):
            for rule in rules:
                if not isinstance(rule, dict):
                    continue
                if rule.get("type") == "required_status_checks":
                    params = rule.get("parameters") or {}
                    if params.get("required_status_checks"):
                        return True
    except RuntimeError:
        pass

    try:
        protection = run_gh_json(
            ["api", f"repos/{repo}/branches/{encoded_branch}/protection/required_status_checks"],
            runner=runner,
            timeout=timeout,
            retry_delay=retry_delay,
        )
        if isinstance(protection, dict):
            if protection.get("contexts") or protection.get("checks"):
                return True
    except RuntimeError:
        pass

    return False


def fetch_billing_skipped_jobs(
    repo: str,
    head_oid: str,
    *,
    runner: Runner | None = None,
    timeout: int = DEFAULT_TIMEOUT,
    retry_delay: float = DEFAULT_RETRY_DELAY,
) -> tuple[set[str], list[dict[str, Any]]]:
    """Read Commit.checkSuites for head_oid to detect billing-skipped Actions jobs and headRuns."""
    if "/" not in repo:
        raise RuntimeError(f"invalid repository name: {repo!r}")
    owner, name = repo.split("/", 1)
    if not owner or not name or not head_oid:
        raise RuntimeError(f"missing owner, repo name, or head OID for {repo!r}")
    answer = run_gh_json(
        [
            "api",
            "graphql",
            "-f",
            f"query={FAILED_RUNS_QUERY}",
            "-f",
            f"owner={owner}",
            "-f",
            f"name={name}",
            "-f",
            f"oid={head_oid}",
        ],
        runner=runner,
        timeout=timeout,
        retry_delay=retry_delay,
    )
    if not isinstance(answer, dict) or answer.get("errors"):
        raise RuntimeError(f"unexpected GraphQL response for {repo}@{head_oid}")
    suites = (
        ((((answer.get("data") or {}).get("repository") or {}).get("object") or {}).get("checkSuites") or {})
        .get("nodes")
    )
    if not isinstance(suites, list):
        return (set(), [])

    skipped: set[str] = set()
    head_checks: list[dict[str, Any]] = []
    for suite in suites:
        if not isinstance(suite, dict):
            continue
        if (suite.get("app") or {}).get("slug") != "github-actions":
            continue
        for run in (suite.get("checkRuns") or {}).get("nodes") or []:
            if not isinstance(run, dict):
                continue
            db_id = run.get("databaseId")
            if db_id is None or isinstance(db_id, bool):
                continue
            steps_total = (run.get("steps") or {}).get("totalCount")
            ann_obj = run.get("annotations") or {}
            ann_total = ann_obj.get("totalCount")
            annotations = ann_obj.get("nodes")
            if (
                type(steps_total) is not int
                or steps_total != 0
                or type(ann_total) is not int
                or not isinstance(annotations, list)
                or len(annotations) != ann_total
            ):
                continue
            if not all(isinstance(ann, dict) and ann.get("path") == ".github" for ann in annotations):
                continue
            billing = [
                ann
                for ann in annotations
                if ann.get("annotationLevel") == "FAILURE"
                and isinstance(ann.get("message"), str)
                and ann["message"].startswith(BILLING_PREFIXES)
            ]
            if len(billing) == 1 and all(
                ann is billing[0] or ann.get("annotationLevel") == "NOTICE"
                for ann in annotations
            ):
                skipped.add(str(db_id))

        workflow_name = ((suite.get("workflowRun") or {}).get("workflow") or {}).get("name")
        head_runs = suite.get("headRuns") or {}
        head_nodes = head_runs.get("nodes")
        if not isinstance(workflow_name, str) or not workflow_name or not isinstance(head_nodes, list):
            continue
        head_total = head_runs.get("totalCount")
        if type(head_total) is not int or head_total < 0 or head_total > len(head_nodes):
            continue
        for run in head_nodes:
            if not isinstance(run, dict):
                continue
            run_name = run.get("name")
            if not isinstance(run_name, str) or not run_name:
                continue
            details_url = run.get("detailsUrl")
            check = {
                "__typename": "CheckRun",
                "workflowName": workflow_name,
                "name": run_name,
                "status": run.get("status") or "",
                "conclusion": run.get("conclusion") or "",
                "detailsUrl": details_url if isinstance(details_url, str) else "",
                "startedAt": run.get("startedAt"),
            }
            job_id = _actions_job_id(check)
            if job_id is None:
                continue
            db_id = run.get("databaseId")
            if db_id is not None and (isinstance(db_id, bool) or str(db_id) != job_id):
                continue
            head_checks.append(check)

    return (skipped, head_checks)


def fetch_base_ahead_of_head(
    repo: str,
    head: str,
    base: str,
    *,
    runner: Runner | None = None,
    timeout: int = DEFAULT_TIMEOUT,
    retry_delay: float = DEFAULT_RETRY_DELAY,
) -> int:
    """Return how many commits `base` is ahead of `head` via GitHub's compare API (fail-closed)."""
    if not head or not base:
        raise RuntimeError("missing headRefOid or baseRefName to verify base ancestry")
    encoded_head = quote(head, safe="")
    encoded_base = quote(base, safe="")
    answer = run_gh_json(
        ["api", f"repos/{repo}/compare/{encoded_head}...{encoded_base}?per_page=1"],
        runner=runner,
        timeout=timeout,
        retry_delay=retry_delay,
    )
    if not isinstance(answer, dict):
        raise RuntimeError(f"unexpected compare response for {repo} {head}...{base}")
    ahead_by = answer.get("ahead_by")
    if type(ahead_by) is not int or ahead_by < 0:
        raise RuntimeError(f"invalid ahead_by ({ahead_by!r}) when comparing {head} with {base}")
    return ahead_by


def inspect_billing_fallbacks(
    repo: str,
    pr: dict[str, Any],
    *,
    runner: Runner | None = None,
    timeout: int = DEFAULT_TIMEOUT,
    retry_delay: float = DEFAULT_RETRY_DELAY,
) -> dict[str, Any]:
    """Query billing-skipped Actions jobs, headRuns, and base ancestry when eligible."""
    if pr.get("isDraft"):
        return {}
    rollup = pr.get("statusCheckRollup")
    if not isinstance(rollup, list):
        return {}
    initial = classify_checks(rollup)
    if not initial["failed"] or len(initial["failed"]) != initial["actionsFailedCount"]:
        return {}
    head_oid = str(pr.get("headRefOid") or "")
    if not head_oid:
        return {}
    try:
        billing_skipped, head_checks = fetch_billing_skipped_jobs(
            repo,
            head_oid,
            runner=runner,
            timeout=timeout,
            retry_delay=retry_delay,
        )
    except RuntimeError:
        return {}
    if not billing_skipped:
        return {}

    effective_rollup = _merge_billing_head_checks(rollup, billing_skipped, head_checks)
    resolved_checks = classify_checks(effective_rollup, billing_skipped=billing_skipped)

    files = [str(f.get("path") or "") for f in (pr.get("files") or []) if f.get("path")]
    labels = [str(l.get("name") or "") for l in (pr.get("labels") or []) if l.get("name")]
    major_bumps = detect_major_bumps(str(pr.get("title") or ""), str(pr.get("body") or ""), files, labels)
    review_decision = str(pr.get("reviewDecision") or "").upper()
    mergeable = str(pr.get("mergeable") or "UNKNOWN").upper()
    merge_state = str(pr.get("mergeStateStatus") or "UNKNOWN").upper()

    base_ahead: int | None = None
    base_ahead_error: str | None = None
    if (
        resolved_checks["state"] == "passed"
        and resolved_checks["billingFallbackCount"] > 0
        and not major_bumps
        and review_decision not in {"CHANGES_REQUESTED", "REVIEW_REQUIRED"}
        and mergeable == "MERGEABLE"
        and merge_state in {"CLEAN", "HAS_HOOKS", "UNSTABLE"}
    ):
        base_branch = str(pr.get("baseRefName") or "")
        try:
            base_ahead = fetch_base_ahead_of_head(
                repo,
                head_oid,
                base_branch,
                runner=runner,
                timeout=timeout,
                retry_delay=retry_delay,
            )
        except RuntimeError as exc:
            base_ahead_error = str(exc)

    return {
        "billing_skipped": billing_skipped,
        "head_checks": head_checks,
        "base_ahead_of_head": base_ahead,
        "base_ahead_error": base_ahead_error,
    }


def classify_pr(
    pr: dict[str, Any],
    repo_meta: dict[str, Any],
    *,
    requires_status_checks: bool = False,
    billing_skipped: set[str] | frozenset[str] | None = None,
    head_checks: list[dict[str, Any]] | None = None,
    base_ahead_of_head: int | None = None,
    base_ahead_error: str | None = None,
) -> dict[str, Any]:
    files = [str(f.get("path") or "") for f in (pr.get("files") or []) if f.get("path")]
    labels = [str(l.get("name") or "") for l in (pr.get("labels") or []) if l.get("name")]
    title = str(pr.get("title") or "")
    body = str(pr.get("body") or "")
    rollup = pr.get("statusCheckRollup") or []
    effective_rollup = _merge_billing_head_checks(rollup, billing_skipped or frozenset(), head_checks or [])
    checks = classify_checks(effective_rollup, billing_skipped=billing_skipped)
    billing_fallback_used = checks["billingFallbackCount"] > 0
    major_bumps = detect_major_bumps(title, body, files, labels)

    mergeable = str(pr.get("mergeable") or "UNKNOWN").upper()
    merge_state = str(pr.get("mergeStateStatus") or "UNKNOWN").upper()
    review_decision = str(pr.get("reviewDecision") or "").upper()
    is_draft = bool(pr.get("isDraft"))
    auto_merge_enabled = pr.get("autoMergeRequest") is not None
    base_branch = str(pr.get("baseRefName") or repo_meta.get("default_branch") or "main")

    if is_draft:
        action = "skip_draft"
        reason = "PR is a draft"
    elif checks["state"] == "failed":
        action = "failing_checks"
        failed_names = ", ".join(item["name"] for item in checks["failed"])
        reason = f"failing checks: {failed_names}"
    elif major_bumps:
        action = "major_bump"
        reason = f"major version bump: {', '.join(major_bumps)}"
    elif review_decision in {"CHANGES_REQUESTED", "REVIEW_REQUIRED"}:
        action = "blocked"
        reason = f"blocked by reviewDecision={review_decision}"
    elif mergeable == "CONFLICTING" or merge_state == "DIRTY":
        action = "conflicting"
        reason = "merge conflict with base branch"
    elif checks["state"] == "pending":
        action = "pending_checks"
        reason = f"checks still running: {', '.join(checks['pending'])}"
    elif checks["state"] == "none":
        action = "no_ci"
        reason = "no passing CI checks reported on PR"
    elif merge_state == "BEHIND":
        action = "update_branch"
        reason = "checks passed but branch is BEHIND base"
    elif merge_state == "BLOCKED":
        action = "blocked"
        reason = f"blocked (mergeStateStatus={merge_state}, reviewDecision={review_decision or 'NONE'})"
    elif (
        billing_fallback_used
        and checks["state"] == "passed"
        and mergeable == "MERGEABLE"
        and merge_state in {"CLEAN", "HAS_HOOKS", "UNSTABLE"}
    ):
        if (
            base_ahead_error
            or base_ahead_of_head is None
            or type(base_ahead_of_head) is not int
            or base_ahead_of_head < 0
        ):
            detail = base_ahead_error or f"invalid ahead_by ({base_ahead_of_head!r})"
            action = "needs_review"
            reason = f"billing-skipped fallback checks passed, but base ancestry verification failed: {detail}"
        elif base_ahead_of_head > 0:
            commit_word = "commit" if base_ahead_of_head == 1 else "commits"
            action = "update_branch"
            reason = (
                f"billing-skipped fallback checks passed, but head is behind {base_branch} "
                f"by {base_ahead_of_head} {commit_word}"
            )
        else:
            action = "ready_to_merge"
            reason = f"all {checks['passedCount']} checks passed via billing-skipped fallback and PR is {merge_state}"
    elif checks["state"] == "passed" and mergeable == "MERGEABLE" and merge_state in {"CLEAN", "HAS_HOOKS"}:
        action = "ready_to_merge"
        reason = f"all {checks['passedCount']} checks passed and PR is {merge_state}"
    else:
        action = "needs_review"
        reason = f"unhandled state (mergeable={mergeable}, mergeStateStatus={merge_state})"

    return {
        "repo": str(repo_meta.get("full_name") or ""),
        "number": int(pr["number"]),
        "title": title,
        "url": str(pr.get("url") or ""),
        "headRefOid": str(pr.get("headRefOid") or ""),
        "baseRefName": base_branch,
        "action": action,
        "reason": reason,
        "mergeMethod": choose_merge_method(repo_meta),
        "allowAutoMerge": bool(repo_meta.get("allow_auto_merge")),
        "requiresStatusChecks": requires_status_checks,
        "autoMergeEnabled": auto_merge_enabled,
        "mergeable": mergeable,
        "mergeStateStatus": merge_state,
        "reviewDecision": review_decision,
        "majorBumps": major_bumps,
        "checks": checks,
        "alreadyRebased": has_recent_rebase_comment(pr),
    }


def fetch_pr_details(
    repo: str,
    number: int,
    *,
    runner: Runner | None = None,
    timeout: int = DEFAULT_TIMEOUT,
    retry_delay: float = DEFAULT_RETRY_DELAY,
) -> dict[str, Any]:
    fields = (
        "number,title,url,headRefOid,baseRefName,isDraft,mergeable,mergeStateStatus,"
        "reviewDecision,autoMergeRequest,statusCheckRollup,body,files,labels,comments,commits"
    )
    args = ["pr", "view", str(number), "-R", repo, "--json", fields]
    data = run_gh_json(args, runner=runner, timeout=timeout, retry_delay=retry_delay)
    if not isinstance(data, dict):
        raise RuntimeError(f"Unexpected gh pr view payload for {repo}#{number}")

    if (
        retry_delay > 0
        and str(data.get("mergeable") or "").upper() == "UNKNOWN"
        and not data.get("isDraft")
    ):
        time.sleep(retry_delay)
        refreshed = run_gh_json(args, runner=runner, timeout=timeout, retry_delay=retry_delay)
        if isinstance(refreshed, dict):
            data = refreshed
    return data


def load_previous_snapshot(log_path: Path | None, owner: str) -> dict[str, Any] | None:
    if log_path is None or not log_path.exists():
        return None
    try:
        lines = log_path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return None
    for line in reversed(lines):
        stripped = line.strip()
        if not stripped:
            continue
        try:
            record = json.loads(stripped)
        except json.JSONDecodeError:
            continue
        if (
            isinstance(record, dict)
            and record.get("owner") == owner
            and isinstance(record.get("prs"), list)
            and not record.get("errors")
        ):
            return record
    return None


def apply_delta(plan: dict[str, Any], previous: dict[str, Any] | None) -> dict[str, Any]:
    if previous is None:
        for item in plan["prs"]:
            item["changedSinceLastRun"] = True
            item["previousAction"] = None
            item["previousHeadRefOid"] = None
        plan["previousSnapshotAt"] = None
        plan["changedPrCount"] = len(plan["prs"])
        plan["unchangedPrCount"] = 0
        plan["disappearedPrs"] = []
        return plan

    prev_by_key: dict[tuple[str, int], dict[str, Any]] = {}
    for entry in previous.get("prs") or []:
        if not isinstance(entry, dict):
            continue
        repo = entry.get("repo")
        number = entry.get("number")
        if isinstance(repo, str) and isinstance(number, int) and not isinstance(number, bool):
            prev_by_key[(repo, number)] = entry

    current_keys: set[tuple[str, int]] = set()
    changed_count = 0
    unchanged_count = 0
    for item in plan["prs"]:
        key = (item["repo"], item["number"])
        current_keys.add(key)
        prev = prev_by_key.get(key)
        if prev is None:
            item["changedSinceLastRun"] = True
            item["previousAction"] = None
            item["previousHeadRefOid"] = None
            changed_count += 1
        else:
            prev_action = prev.get("action")
            prev_head = prev.get("headRefOid")
            prev_failed = sorted(str(c) for c in (prev.get("failedChecks") or []))
            prev_majors = sorted(str(m) for m in (prev.get("majorBumps") or []))
            cur_failed = sorted(c["name"] for c in item["checks"]["failed"])
            cur_majors = sorted(item["majorBumps"])
            changed = (
                item["action"] != prev_action
                or item["headRefOid"] != prev_head
                or cur_failed != prev_failed
                or cur_majors != prev_majors
            )
            item["changedSinceLastRun"] = changed
            item["previousAction"] = prev_action
            item["previousHeadRefOid"] = prev_head
            if changed:
                changed_count += 1
            else:
                unchanged_count += 1

    errored_targets = {str(err.get("target") or "") for err in (plan.get("errors") or [])}
    owner_truncated = f"owner:{plan['owner']}" in errored_targets
    if owner_truncated:
        disappeared: list[dict[str, Any]] = []
    else:
        disappeared = [
            {
                "repo": repo,
                "number": number,
                "previousAction": prev.get("action"),
            }
            for (repo, number), prev in sorted(prev_by_key.items())
            if (repo, number) not in current_keys
            and repo not in errored_targets
            and f"{repo}#{number}" not in errored_targets
            and f"#{number}" not in errored_targets
        ]

    plan["previousSnapshotAt"] = previous.get("at")
    plan["changedPrCount"] = changed_count
    plan["unchangedPrCount"] = unchanged_count
    plan["disappearedPrs"] = disappeared
    return plan


def build_plan(
    owner: str,
    *,
    runner: Runner | None = None,
    timeout: int = DEFAULT_TIMEOUT,
    retry_delay: float = DEFAULT_RETRY_DELAY,
    workers: int = DEFAULT_WORKERS,
    previous_snapshot: dict[str, Any] | None = None,
) -> dict[str, Any]:
    max_workers = max(1, int(workers))
    search_args = [
        "search",
        "prs",
        "--state",
        "open",
        "--author",
        "app/dependabot",
        "--owner",
        owner,
        "--archived=false",
        "--limit",
        str(SEARCH_LIMIT),
        "--json",
        "repository,number,title,url,isDraft",
    ]
    raw_prs = run_gh_json(search_args, runner=runner, timeout=timeout, retry_delay=retry_delay)
    if raw_prs is None:
        raw_prs = []
    if not isinstance(raw_prs, list):
        raise RuntimeError("Unexpected gh search prs response")

    repo_cache: dict[str, dict[str, Any]] = {}
    branch_checks_cache: dict[tuple[str, str], bool] = {}
    archived_repos: dict[str, int] = Counter()
    items: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []

    if len(raw_prs) >= SEARCH_LIMIT:
        errors.append(
            {
                "target": f"owner:{owner}",
                "error": f"gh search prs returned {len(raw_prs)} results (limit {SEARCH_LIMIT}); results may be truncated",
            }
        )

    parsed_entries: list[tuple[str, int]] = []
    for entry in raw_prs:
        repo_info = entry.get("repository") or {}
        repo = str(repo_info.get("nameWithOwner") or "")
        number = int(entry["number"])
        if not repo:
            errors.append({"target": f"#{number}", "error": "missing repository.nameWithOwner"})
            continue
        parsed_entries.append((repo, number))

    unique_repos = sorted({repo for repo, _ in parsed_entries})

    def _fetch_repo_meta(repo_name: str) -> dict[str, Any]:
        meta = run_gh_json(
            ["api", f"repos/{repo_name}"],
            runner=runner,
            timeout=timeout,
            retry_delay=retry_delay,
        )
        if not isinstance(meta, dict):
            raise RuntimeError("unexpected repo metadata")
        return meta

    if unique_repos:
        with ThreadPoolExecutor(max_workers=min(max_workers, len(unique_repos))) as pool:
            repo_futures = {repo: pool.submit(_fetch_repo_meta, repo) for repo in unique_repos}
            for repo, future in repo_futures.items():
                try:
                    repo_cache[repo] = future.result()
                except Exception as exc:
                    errors.append({"target": repo, "error": str(exc)})
                    repo_cache[repo] = {"_error": True}

    active_entries: list[tuple[str, int]] = []
    for repo, number in parsed_entries:
        meta = repo_cache.get(repo, {})
        if meta.get("_error"):
            continue
        if meta.get("archived"):
            archived_repos[repo] += 1
            continue
        active_entries.append((repo, number))

    active_repos = sorted({repo for repo, _ in active_entries})
    fetched_details: list[tuple[str, int, dict[str, Any]]] = []

    if active_entries:
        total_jobs = len(active_entries) + len(active_repos)
        with ThreadPoolExecutor(max_workers=min(max_workers, total_jobs)) as pool:
            pr_futures = [
                (
                    repo,
                    number,
                    pool.submit(
                        fetch_pr_details,
                        repo,
                        number,
                        runner=runner,
                        timeout=timeout,
                        retry_delay=retry_delay,
                    ),
                )
                for repo, number in active_entries
            ]
            branch_futures = {}
            for repo in active_repos:
                default_branch = str(repo_cache[repo].get("default_branch") or "main")
                branch_futures[(repo, default_branch)] = pool.submit(
                    fetch_requires_status_checks,
                    repo,
                    default_branch,
                    runner=runner,
                    timeout=timeout,
                    retry_delay=retry_delay,
                )

            for branch_key, future in branch_futures.items():
                try:
                    branch_checks_cache[branch_key] = bool(future.result())
                except Exception:
                    branch_checks_cache[branch_key] = False

            for repo, number, future in pr_futures:
                try:
                    fetched_details.append((repo, number, future.result()))
                except Exception as exc:
                    errors.append({"target": f"{repo}#{number}", "error": str(exc)})

    extra_branches = sorted(
        {
            (repo, str(detail.get("baseRefName") or repo_cache[repo].get("default_branch") or "main"))
            for repo, _number, detail in fetched_details
        }
        - set(branch_checks_cache)
    )
    if extra_branches:
        with ThreadPoolExecutor(max_workers=min(max_workers, len(extra_branches))) as pool:
            extra_futures = {
                branch_key: pool.submit(
                    fetch_requires_status_checks,
                    branch_key[0],
                    branch_key[1],
                    runner=runner,
                    timeout=timeout,
                    retry_delay=retry_delay,
                )
                for branch_key in extra_branches
            }
            for branch_key, future in extra_futures.items():
                try:
                    branch_checks_cache[branch_key] = bool(future.result())
                except Exception:
                    branch_checks_cache[branch_key] = False

    billing_contexts: dict[tuple[str, int], dict[str, Any]] = {}
    billing_candidates: list[tuple[str, int, dict[str, Any]]] = []
    for repo, number, detail in fetched_details:
        if not detail.get("isDraft") and detail.get("headRefOid") and isinstance(detail.get("statusCheckRollup"), list):
            try:
                initial_checks = classify_checks(detail["statusCheckRollup"])
            except Exception:
                continue
            if initial_checks["failed"] and len(initial_checks["failed"]) == initial_checks["actionsFailedCount"]:
                billing_candidates.append((repo, number, detail))

    if billing_candidates:
        with ThreadPoolExecutor(max_workers=min(max_workers, len(billing_candidates))) as pool:
            billing_futures = {
                (repo, number): pool.submit(
                    inspect_billing_fallbacks,
                    repo,
                    detail,
                    runner=runner,
                    timeout=timeout,
                    retry_delay=retry_delay,
                )
                for repo, number, detail in billing_candidates
            }
            for pr_key, future in billing_futures.items():
                try:
                    billing_contexts[pr_key] = future.result()
                except Exception:
                    billing_contexts[pr_key] = {}

    for repo, number, detail in fetched_details:
        meta = repo_cache[repo]
        try:
            base_branch = str(detail.get("baseRefName") or meta.get("default_branch") or "main")
            billing_ctx = billing_contexts.get((repo, number), {})
            items.append(
                classify_pr(
                    detail,
                    meta,
                    requires_status_checks=branch_checks_cache.get((repo, base_branch), False),
                    billing_skipped=billing_ctx.get("billing_skipped"),
                    head_checks=billing_ctx.get("head_checks"),
                    base_ahead_of_head=billing_ctx.get("base_ahead_of_head"),
                    base_ahead_error=billing_ctx.get("base_ahead_error"),
                )
            )
        except Exception as exc:
            errors.append({"target": f"{repo}#{number}", "error": str(exc)})

    items.sort(key=lambda item: (item["repo"], item["number"]))
    errors.sort(key=lambda err: (err["target"], err["error"]))
    counts = dict(sorted(Counter(item["action"] for item in items).items()))

    plan: dict[str, Any] = {
        "owner": owner,
        "activePrCount": len(items),
        "archivedSkippedCount": sum(archived_repos.values()),
        "archivedRepos": dict(sorted(archived_repos.items())),
        "counts": counts,
        "prs": items,
        "errors": errors,
    }
    return apply_delta(plan, previous_snapshot)


def _compact_checks(checks: dict[str, Any]) -> dict[str, Any]:
    compact: dict[str, Any] = {
        "state": checks["state"],
        "total": checks["total"],
        "passedCount": checks["passedCount"],
    }
    if checks["failed"]:
        compact["failed"] = checks["failed"]
    if checks["pending"]:
        compact["pending"] = checks["pending"]
    if checks["neutralCount"]:
        compact["neutralCount"] = checks["neutralCount"]
    if checks.get("billingFallbackCount"):
        compact["billingFallbackCount"] = checks["billingFallbackCount"]
    return compact


def compact_plan(plan: dict[str, Any]) -> dict[str, Any]:
    """Return a compact JSON representation that stays under tool output truncation limits."""
    compact_prs: list[dict[str, Any]] = []
    for item in plan["prs"]:
        if not item.get("changedSinceLastRun", True) and item["action"] not in ACTIONABLE_ACTIONS:
            entry: dict[str, Any] = {
                "repo": item["repo"],
                "number": item["number"],
                "title": item["title"],
                "headRefOid": item["headRefOid"],
                "action": item["action"],
                "changedSinceLastRun": False,
            }
            if item["action"] in {"blocked", "needs_review"}:
                entry["reason"] = item["reason"]
            if item["majorBumps"]:
                entry["majorBumps"] = item["majorBumps"]
            if item["checks"]["failed"]:
                entry["failedChecks"] = [
                    {"name": c["name"], "url": c["url"]} if c.get("url") else {"name": c["name"]}
                    for c in item["checks"]["failed"]
                ]
            if item["checks"]["pending"]:
                entry["pendingChecks"] = item["checks"]["pending"]
            compact_prs.append(entry)
            continue

        entry = {
            "repo": item["repo"],
            "number": item["number"],
            "title": item["title"],
            "url": item["url"],
            "headRefOid": item["headRefOid"],
            "baseRefName": item["baseRefName"],
            "action": item["action"],
            "reason": item["reason"],
            "changedSinceLastRun": item.get("changedSinceLastRun", True),
            "mergeMethod": item["mergeMethod"],
            "allowAutoMerge": item["allowAutoMerge"],
            "requiresStatusChecks": item["requiresStatusChecks"],
            "autoMergeEnabled": item["autoMergeEnabled"],
            "mergeable": item["mergeable"],
            "mergeStateStatus": item["mergeStateStatus"],
            "checks": _compact_checks(item["checks"]),
        }
        if item["reviewDecision"]:
            entry["reviewDecision"] = item["reviewDecision"]
        if item["majorBumps"]:
            entry["majorBumps"] = item["majorBumps"]
        if item["action"] == "conflicting" or item["alreadyRebased"]:
            entry["alreadyRebased"] = item["alreadyRebased"]
        if item.get("previousAction") is not None:
            entry["previousAction"] = item["previousAction"]
        if item.get("previousHeadRefOid") is not None:
            entry["previousHeadRefOid"] = item["previousHeadRefOid"]
        compact_prs.append(entry)

    out: dict[str, Any] = {
        "owner": plan["owner"],
        "activePrCount": plan["activePrCount"],
        "archivedSkippedCount": plan["archivedSkippedCount"],
        "counts": plan["counts"],
        "previousSnapshotAt": plan.get("previousSnapshotAt"),
        "changedPrCount": plan.get("changedPrCount", len(plan["prs"])),
        "unchangedPrCount": plan.get("unchangedPrCount", 0),
        "prs": compact_prs,
        "errors": plan["errors"],
    }
    if plan["archivedRepos"]:
        out["archivedRepos"] = plan["archivedRepos"]
    if plan.get("disappearedPrs"):
        out["disappearedPrs"] = plan["disappearedPrs"]
    return out


def append_log(log_path: Path, phase: str, plan: dict[str, Any]) -> None:
    log_path.parent.mkdir(parents=True, exist_ok=True)
    record = {
        "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "phase": phase,
        "owner": plan["owner"],
        "activePrCount": plan["activePrCount"],
        "archivedSkippedCount": plan["archivedSkippedCount"],
        "counts": plan["counts"],
        "prs": [
            {
                "repo": item["repo"],
                "number": item["number"],
                "action": item["action"],
                "headRefOid": item["headRefOid"],
                "majorBumps": item["majorBumps"],
                "failedChecks": [c["name"] for c in item["checks"]["failed"]],
            }
            for item in plan["prs"]
        ],
        "errors": plan["errors"],
    }
    with log_path.open("a", encoding="utf-8") as log:
        log.write(json.dumps(record) + "\n")


def format_text(plan: dict[str, Any]) -> str:
    header = (
        f"Dependabot sweep ({plan['owner']}): {plan['activePrCount']} active PR(s), "
        f"{plan['archivedSkippedCount']} archived PR(s) skipped"
    )
    if plan.get("previousSnapshotAt"):
        header += (
            f" (changed={plan.get('changedPrCount', 0)}, "
            f"unchanged={plan.get('unchangedPrCount', 0)}, "
            f"disappeared={len(plan.get('disappearedPrs') or [])})"
        )
    lines = [header]
    if plan["counts"]:
        summary = ", ".join(f"{action}={count}" for action, count in plan["counts"].items())
        lines.append(f"Counts: {summary}")
    for item in plan["prs"]:
        sha = item["headRefOid"][:10] if item["headRefOid"] else "unknown"
        delta = ""
        if plan.get("previousSnapshotAt"):
            if not item.get("changedSinceLastRun", True):
                delta = " [unchanged]"
            elif item.get("previousAction") is None:
                delta = " [new]"
            else:
                delta = f" [was {item['previousAction']}]"
        lines.append(
            f"- [{item['action']}]{delta} {item['repo']}#{item['number']} ({sha}): "
            f"{item['title']} -- {item['reason']}"
        )
    for gone in plan.get("disappearedPrs") or []:
        lines.append(
            f"- [disappeared] {gone['repo']}#{gone['number']} (was {gone.get('previousAction') or 'unknown'})"
        )
    for err in plan["errors"]:
        lines.append(f"error: {err['target']}: {err['error']}")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--owner", default=DEFAULT_OWNER, help="GitHub owner to sweep")
    parser.add_argument("--phase", default="plan", help="label for log entries (plan or verify)")
    parser.add_argument("--log", type=Path, help="append a JSON line per call to this file")
    parser.add_argument("--json", action="store_true", dest="as_json", help="print compact JSON plan")
    parser.add_argument(
        "--full-json",
        action="store_true",
        dest="as_full_json",
        help="print full indented JSON plan without compacting unchanged PRs",
    )
    parser.add_argument("--timeout", type=int, default=DEFAULT_TIMEOUT, help="per-gh-call timeout in seconds")
    parser.add_argument(
        "--workers",
        type=int,
        default=DEFAULT_WORKERS,
        help="max parallel read-only gh subprocess calls",
    )
    parser.add_argument(
        "--retry-delay",
        type=float,
        default=DEFAULT_RETRY_DELAY,
        help="seconds to wait before re-querying UNKNOWN mergeability or transient errors (0 to disable)",
    )
    args = parser.parse_args(argv)

    previous_snapshot = load_previous_snapshot(args.log, args.owner)

    try:
        plan = build_plan(
            args.owner,
            timeout=args.timeout,
            retry_delay=args.retry_delay,
            workers=args.workers,
            previous_snapshot=previous_snapshot,
        )
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    if args.log is not None:
        append_log(args.log, args.phase, plan)

    if args.as_full_json:
        print(json.dumps(plan, indent=2))
    elif args.as_json:
        print(json.dumps(compact_plan(plan), separators=(",", ":")))
    else:
        print(format_text(plan))

    return 1 if plan["errors"] else 0


if __name__ == "__main__":
    sys.exit(main())
