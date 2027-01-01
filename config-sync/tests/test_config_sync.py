import contextlib
import importlib.util
import io
import json
import os
import plistlib
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "config_sync.py"
spec = importlib.util.spec_from_file_location("config_sync", SCRIPT)
sync = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = sync
spec.loader.exec_module(sync)
_REAL_LINKS = sync.links

NOW = datetime(2026, 11, 7, 12, 0, tzinfo=timezone.utc)
GIT_ENV = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main"]


def git(cwd, *args):
    result = subprocess.run(["git", *GIT_ENV, *args], cwd=cwd, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        raise AssertionError(f"git {' '.join(args)} failed: {result.stderr}")
    return result.stdout.strip()


class Runner:
    """Runs git for real and records board and osascript calls, failing the ones asked to fail."""

    def __init__(self, fail=(), *, no_register=False):
        self.calls = []
        self.fail = set(fail)
        self.no_register = no_register

    def __call__(self, args):
        if args[0] == "git":
            return sync.run_command(args)
        self.calls.append(args)
        if args[0] == "board" and self.no_register and "--register" in args:
            return subprocess.CompletedProcess(args, 2, "", "error: unexpected argument '--register' found\n")
        kind = ("full" if "--about" in args else "plain") if args[0] == "board" else args[0]
        return subprocess.CompletedProcess(args, 1 if kind in self.fail else 0, "", "")

    def reports(self):
        return [call for call in self.calls if call[0] in ("board", "/usr/bin/osascript")]


class Sandbox(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.origin = root / "origin.git"
        self.upstream = root / "upstream"
        self.repo = root / "home" / ".config"
        self.state = root / "state"
        git(root, "init", "--bare", str(self.origin))
        git(root, "clone", str(self.origin), str(self.upstream))
        (self.upstream / "gemini").mkdir()
        (self.upstream / "gemini" / "GEMINI.md").write_text("rules\n")
        (self.upstream / "codex").mkdir()
        (self.upstream / "codex" / "AGENTS.md").write_text("rules\n")
        git(self.upstream, "add", ".")
        git(self.upstream, "commit", "-m", "first")
        git(self.upstream, "push", "origin", "HEAD:main")
        git(root, "clone", str(self.origin), str(self.repo))
        # The installed links, pointing at the checkout as on a set-up Mac.
        self.home = root / "home"
        (self.home / ".gitconfig").write_text(
            '[user]\n\tname = Test\n\temail = test@example.com\n'
            '[credential "https://github.com"]\n\thelper =\n\thelper = !gh auth git-credential\n',
            encoding="utf-8",
        )
        (self.home / ".codex").mkdir()
        (self.home / ".codex" / "AGENTS.md").symlink_to(self.repo / "codex" / "AGENTS.md")
        home_patcher = mock.patch.object(sync, "HOME", self.home)
        home_patcher.start()
        self.addCleanup(home_patcher.stop)
        patcher = mock.patch.object(sync, "links", lambda repo: [
            (self.home / ".codex" / "AGENTS.md", repo / "codex" / "AGENTS.md"),
        ])
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.temp.cleanup)

    def advance(self, name="next"):
        (self.upstream / f"{name}.txt").write_text(name)
        git(self.upstream, "add", ".")
        git(self.upstream, "commit", "-m", name)
        git(self.upstream, "push", "origin", "HEAD:main")
        return git(self.upstream, "rev-parse", "HEAD")

    def check(
        self,
        runner,
        now=NOW,
        board="board",
        repos_file=None,
        host="mac",
        sleep=None,
        pace_seconds=sync.FETCH_PACE_SECONDS,
        retry_backoffs=sync.FETCH_RETRY_BACKOFFS,
    ):
        """Runs a check; what it printed is in self.stdout and self.stderr."""
        self.stdout, self.stderr = io.StringIO(), io.StringIO()
        sleep_fn = (lambda _: None) if sleep is None else sleep
        with contextlib.redirect_stdout(self.stdout), contextlib.redirect_stderr(self.stderr):
            return sync.check(
                self.repo,
                self.state,
                runner,
                board,
                now,
                host,
                repos_file=repos_file,
                sleep=sleep_fn,
                pace_seconds=pace_seconds,
                retry_backoffs=retry_backoffs,
            )

    def head(self):
        return git(self.repo, "rev-parse", "HEAD")

    def state_json(self):
        return json.loads((self.state / "state.json").read_text())


class PullTests(Sandbox):
    def test_a_clean_checkout_fast_forwards_without_reporting(self):
        target = self.advance()
        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(self.head(), target)
        self.assertEqual(runner.reports(), [])
        event = json.loads((self.state / "events.jsonl").read_text())
        self.assertEqual(event["pulled"][1], target)

    def test_an_up_to_date_checkout_logs_no_event(self):
        self.check(Runner())
        self.assertFalse((self.state / "events.jsonl").exists())
        self.assertEqual(self.state_json()["head"], self.head())

    def test_untracked_files_do_not_block_the_pull(self):
        (self.repo / "scratch.txt").write_text("mine")
        target = self.advance()
        runner = Runner()
        self.check(runner)
        self.assertEqual(self.head(), target)
        self.assertEqual((self.repo / "scratch.txt").read_text(), "mine")
        self.assertEqual(runner.reports(), [])

    def test_untracking_and_ignoring_a_local_lockfile_prevents_future_dirty_stalls(self):
        # Regression for dotfiles-936: once nvim/lazy-lock.json is untracked and gitignored,
        # a clean checkout fast-forwards past the removal and later local writes do not stall pulls.
        (self.upstream / "nvim").mkdir()
        (self.upstream / "nvim" / "init.lua").write_text('require("config.lazy")\n')
        (self.upstream / "nvim" / "lazy-lock.json").write_text('{"a": {"commit": "111"}}\n')
        git(self.upstream, "add", ".")
        git(self.upstream, "commit", "-m", "track lockfile")
        git(self.upstream, "push", "origin", "HEAD:main")
        self.check(Runner())
        self.assertTrue((self.repo / "nvim" / "lazy-lock.json").exists())

        git(self.upstream, "rm", "-q", "nvim/lazy-lock.json")
        (self.upstream / "nvim" / ".gitignore").write_text("/lazy-lock.json\n")
        git(self.upstream, "add", "nvim/.gitignore")
        git(self.upstream, "commit", "-m", "untrack and ignore lockfile")
        git(self.upstream, "push", "origin", "HEAD:main")
        removed_head = git(self.upstream, "rev-parse", "HEAD")

        runner = Runner()
        self.check(runner)
        self.assertEqual(self.head(), removed_head)
        self.assertFalse((self.repo / "nvim" / "lazy-lock.json").exists())
        self.assertEqual(runner.reports(), [])

        # A stale or manual local write to nvim/lazy-lock.json stays ignored and never stalls pulls.
        (self.repo / "nvim" / "lazy-lock.json").write_text('{"a": {"commit": "222"}}\n')
        next_target = self.advance("after-untrack")
        self.check(runner)
        self.assertEqual(self.head(), next_target)
        self.assertEqual((self.repo / "nvim" / "lazy-lock.json").read_text(), '{"a": {"commit": "222"}}\n')
        self.assertEqual(runner.reports(), [])


class BlockedTests(Sandbox):
    def assert_reported_untouched(self, runner, before, kind, expected_sig=None):
        self.assertEqual(self.head(), before)
        reports = runner.reports()
        self.assertEqual(len(reports), 1)
        call = reports[0]
        self.assertEqual(call[:10], ["board", "--agent", "script:config-sync-mac", "--register", "feedback", "--about", "config-sync", "--activity", "operate", "--signature"])
        sig = expected_sig or f"config-sync:mac:{kind}"
        self.assertEqual(call[10:12], [sig, "--"])
        self.assertLessEqual(len(call[10]), sync.MAX_SIGNATURE_LEN)
        self.assertIn(f"- {kind}:", call[12])
        first_line = call[12].splitlines()[0]
        self.assertTrue(first_line.startswith("config-sync on mac: "))
        self.assertIn(kind, first_line)
        self.assertLessEqual(len(first_line), sync.MAX_TITLE_LEN)

    def test_tracked_changes_are_reported_and_kept(self):
        before = self.head()
        self.advance()
        (self.repo / "gemini" / "GEMINI.md").write_text("hand-copied\n")
        runner = Runner()
        self.check(runner)
        self.assert_reported_untouched(runner, before, "dirty", "config-sync:mac:dirty:gemini/GEMINI.md")
        self.assertEqual((self.repo / "gemini" / "GEMINI.md").read_text(), "hand-copied\n")
        first_line = runner.reports()[0][12].splitlines()[0]
        self.assertEqual(first_line, "config-sync on mac: ~/.config dirty (gemini/GEMINI.md)")

    def test_another_branch_is_reported_and_kept(self):
        git(self.repo, "checkout", "-q", "-b", "work")
        before = self.head()
        self.advance()
        runner = Runner()
        self.check(runner)
        self.assert_reported_untouched(runner, before, "off-main", "config-sync:mac:off-main:work")
        self.assertEqual(runner.reports()[0][12].splitlines()[0], "config-sync on mac: ~/.config off-main (work)")
        self.assertEqual(git(self.repo, "branch", "--show-current"), "work")

    def test_local_commits_are_reported_as_diverged(self):
        (self.repo / "local.txt").write_text("local")
        git(self.repo, "add", ".")
        git(self.repo, "commit", "-q", "-m", "local")
        before = self.head()
        self.advance()
        runner = Runner()
        self.check(runner)
        self.assert_reported_untouched(runner, before, "diverged")
        self.assertIn("1 local commit(s)", runner.reports()[0][12])

    def test_an_untracked_file_in_the_way_is_reported_as_a_failed_pull(self):
        before = self.head()
        self.advance("clash")
        (self.repo / "clash.txt").write_text("mine")
        runner = Runner()
        self.check(runner)
        self.assert_reported_untouched(runner, before, "pull-failed")
        self.assertEqual((self.repo / "clash.txt").read_text(), "mine")

    def test_a_linked_folder_above_the_file_counts_as_linked(self):
        # As on a Mac where ~/.codex itself links to ~/.config/codex.
        codex = self.home / ".codex"
        (codex / "AGENTS.md").unlink()
        codex.rmdir()
        codex.symlink_to(self.repo / "codex")
        runner = Runner()
        self.check(runner)
        self.assertEqual(runner.reports(), [])

    def test_a_copied_instruction_file_is_reported_after_pulling(self):
        link = self.home / ".codex" / "AGENTS.md"
        link.unlink()
        link.write_text("old copy\n")
        target = self.advance()
        runner = Runner()
        self.check(runner)
        self.assertEqual(self.head(), target)
        call = runner.reports()[0]
        self.assertEqual(call[10], "config-sync:mac:link:~/.codex/AGENTS.md")
        text = call[12]
        self.assertEqual(text.splitlines()[0], "config-sync on mac: ~/.config link (~/.codex/AGENTS.md)")
        self.assertIn("- link: ", text)
        self.assertIn("AGENTS.md is a copy, not a link to ", text)

    def test_a_wrong_or_broken_symlink_is_reported_with_specific_kind(self):
        link = self.home / ".codex" / "AGENTS.md"
        other = self.home / "other.md"
        other.write_text("elsewhere\n")
        link.unlink()
        link.symlink_to(other)
        runner = Runner()
        self.check(runner)
        self.assertIn("AGENTS.md is a wrong link, not a link to ", runner.reports()[0][12])

        other.unlink()
        runner2 = Runner()
        self.check(runner2)
        self.assertIn("AGENTS.md is a broken link, not a link to ", runner2.reports()[0][12])

    def test_a_circular_symlink_is_reported_as_a_broken_link_without_crashing(self):
        link = self.home / ".codex" / "AGENTS.md"
        link.unlink()
        link.symlink_to(link)
        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertIn("AGENTS.md is a broken link, not a link to ", runner.reports()[0][12])

    def test_chained_vp_and_vpr_launcher_symlinks_resolve_auto_create_and_flag_dirty_missing(self):
        shell_bin = self.repo / "shell" / "bin"
        shell_bin.mkdir(parents=True)
        (shell_bin / "vp").write_text("#!/bin/sh\n")
        (shell_bin / "vpr").symlink_to("vp")
        local_bin = self.home / ".local" / "bin"
        local_bin.mkdir(parents=True)
        (local_bin / "vp").symlink_to(shell_bin / "vp")
        (local_bin / "vpr").symlink_to(shell_bin / "vpr")

        with mock.patch.object(
            sync,
            "links",
            side_effect=lambda repo: [
                (local_bin / "vp", repo / "shell" / "bin" / "vp"),
                (local_bin / "vpr", repo / "shell" / "bin" / "vpr"),
            ],
        ):
            runner = Runner()
            self.assertEqual(self.check(runner), 0)
            self.assertEqual(runner.reports(), [])

            # When checkout is dirty (allow_write=False), a missing link is reported and not created.
            (local_bin / "vpr").unlink()
            (self.repo / "gemini" / "GEMINI.md").write_text("dirty\n")
            runner2 = Runner()
            self.assertEqual(self.check(runner2), 0)
            self.assertFalse(os.path.lexists(local_bin / "vpr"))
            self.assertEqual(len(runner2.reports()), 1)
            self.assertIn("vpr is missing, not a link to ", runner2.reports()[0][12])

            # When checkout is clean (allow_write=True), the missing chained symlink is auto-created.
            git(self.repo, "checkout", "--", "gemini/GEMINI.md")
            runner3 = Runner()
            self.assertEqual(self.check(runner3), 0)
            self.assertEqual(runner3.reports(), [])
            self.assertTrue((local_bin / "vpr").is_symlink())
            self.assertEqual(os.readlink(local_bin / "vpr"), str(shell_bin / "vpr"))
            self.assertEqual((local_bin / "vpr").resolve(), (shell_bin / "vp").resolve())


class ReportTests(Sandbox):
    def make_dirty(self):
        (self.repo / "gemini" / "GEMINI.md").write_text("edit\n")

    def test_the_same_problems_are_reported_once(self):
        self.make_dirty()
        runner = Runner()
        self.check(runner)
        self.check(runner, NOW + timedelta(hours=1))
        self.assertEqual(len(runner.reports()), 1)

    def test_a_changed_problem_reports_again_and_a_fixed_one_resets(self):
        self.make_dirty()
        runner = Runner()
        self.check(runner)
        (self.repo / "codex" / "AGENTS.md").write_text("edit\n")
        self.check(runner)
        self.assertEqual(len(runner.reports()), 2)
        git(self.repo, "checkout", "--", ".")
        self.check(runner)
        self.assertEqual(self.state_json()["reported"], [])
        self.make_dirty()
        self.check(runner)
        self.assertEqual(len(runner.reports()), 3)

    def test_an_older_board_cli_gets_the_plain_command(self):
        self.make_dirty()
        runner = Runner(fail={"full"})
        self.check(runner)
        plain = runner.reports()[1]
        self.assertEqual(plain[:6], ["board", "--agent", "script:config-sync-mac", "--register", "feedback", "--"])
        self.assertTrue(plain[6].startswith("[config-sync] config-sync on mac: "))
        self.assertEqual(json.loads((self.state / "events.jsonl").read_text())["reported"], "feedback-plain")

    def test_an_older_board_cli_without_register_falls_back_cleanly_for_full_feedback(self):
        self.make_dirty()
        runner = Runner(no_register=True)
        self.check(runner)
        reports = runner.reports()
        self.assertEqual(len(reports), 2)
        self.assertEqual(reports[0][:5], ["board", "--agent", "script:config-sync-mac", "--register", "feedback"])
        self.assertEqual(reports[1][:9], ["board", "--agent", "script:config-sync-mac", "feedback", "--about", "config-sync", "--activity", "operate", "--signature"])
        self.assertNotIn("--register", reports[1])
        self.assertEqual(json.loads((self.state / "events.jsonl").read_text())["reported"], "feedback")

    def test_an_older_board_cli_without_register_or_about_falls_back_to_plain_without_register(self):
        self.make_dirty()
        runner = Runner(fail={"full"}, no_register=True)
        self.check(runner)
        reports = runner.reports()
        self.assertEqual(len(reports), 3)
        self.assertEqual(reports[0][:5], ["board", "--agent", "script:config-sync-mac", "--register", "feedback"])
        self.assertEqual(reports[1][:5], ["board", "--agent", "script:config-sync-mac", "feedback", "--about"])
        self.assertEqual(reports[2][:5], ["board", "--agent", "script:config-sync-mac", "feedback", "--"])
        self.assertNotIn("--register", reports[2])
        self.assertEqual(json.loads((self.state / "events.jsonl").read_text())["reported"], "feedback-plain")

    def test_an_unreachable_board_falls_back_to_a_notification(self):
        self.make_dirty()
        runner = Runner(fail={"full", "plain"})
        self.check(runner)
        reports = runner.reports()
        self.assertEqual([call[0] for call in reports], ["board", "board", "/usr/bin/osascript"])
        self.assertTrue(all("--register" in call for call in reports[:2]))
        self.assertEqual(json.loads((self.state / "events.jsonl").read_text())["reported"], "notification")

    def test_failing_board_and_osascript_stays_unreported_and_retries_next_run(self):
        self.make_dirty()
        failing = Runner(fail={"full", "plain", "/usr/bin/osascript"})
        self.check(failing)
        self.assertEqual([call[0] for call in failing.reports()], ["board", "board", "/usr/bin/osascript"])
        self.assertEqual(self.state_json()["reported"], [])
        self.assertIn("could not deliver report", self.stderr.getvalue())
        events = [json.loads(line) for line in (self.state / "events.jsonl").read_text().splitlines()]
        self.assertEqual(len(events), 1)
        self.assertIsNone(events[0]["reported"])
        self.assertEqual(events[0]["problems"], ["dirty: 1 tracked file(s) changed: gemini/GEMINI.md"])

        # Run 2 still failing retries all channels and still keeps state.reported unchanged.
        self.check(failing, NOW + timedelta(hours=1))
        self.assertEqual(
            [call[0] for call in failing.reports()],
            ["board", "board", "/usr/bin/osascript", "board", "board", "/usr/bin/osascript"],
        )
        self.assertEqual(self.state_json()["reported"], [])
        events = [json.loads(line) for line in (self.state / "events.jsonl").read_text().splitlines()]
        self.assertEqual(len(events), 2)
        self.assertIsNone(events[1]["reported"])

        # Once a channel succeeds, state.reported records the problem and later runs deduplicate.
        recovering = Runner(fail={"full", "plain"})
        self.check(recovering, NOW + timedelta(hours=2))
        self.assertEqual([call[0] for call in recovering.reports()], ["board", "board", "/usr/bin/osascript"])
        self.assertEqual(self.state_json()["reported"], ["dirty: 1 tracked file(s) changed: gemini/GEMINI.md"])
        events = [json.loads(line) for line in (self.state / "events.jsonl").read_text().splitlines()]
        self.assertEqual(events[-1]["reported"], "notification")

        self.check(recovering, NOW + timedelta(hours=3))
        self.assertEqual(len(recovering.reports()), 3)

    def test_failed_delivery_on_changed_problem_keeps_prior_reported_state(self):
        self.make_dirty()
        self.check(Runner())
        prior_reported = self.state_json()["reported"]
        self.assertEqual(prior_reported, ["dirty: 1 tracked file(s) changed: gemini/GEMINI.md"])

        (self.repo / "codex" / "AGENTS.md").write_text("edit\n")
        failing = Runner(fail={"full", "plain", "/usr/bin/osascript"})
        self.check(failing, NOW + timedelta(hours=1))
        self.assertEqual([call[0] for call in failing.reports()], ["board", "board", "/usr/bin/osascript"])
        self.assertEqual(self.state_json()["reported"], prior_reported)
        events = [json.loads(line) for line in (self.state / "events.jsonl").read_text().splitlines()]
        self.assertIsNone(events[-1]["reported"])
        self.assertEqual(events[-1]["problems"], ["dirty: 2 tracked file(s) changed: codex/AGENTS.md, gemini/GEMINI.md"])

        # Next run retries and records the updated signature once delivered.
        succeeding = Runner()
        self.check(succeeding, NOW + timedelta(hours=2))
        self.assertEqual(len(succeeding.reports()), 1)
        self.assertEqual(
            self.state_json()["reported"],
            ["dirty: 2 tracked file(s) changed: codex/AGENTS.md, gemini/GEMINI.md"],
        )

    def test_no_board_cli_notifies(self):
        self.make_dirty()
        runner = Runner()
        self.check(runner, board=None)
        self.assertEqual([call[0] for call in runner.reports()], ["/usr/bin/osascript"])

    def test_no_board_cli_and_failing_osascript_retries_next_run(self):
        self.make_dirty()
        failing = Runner(fail={"/usr/bin/osascript"})
        self.check(failing, board=None)
        self.assertEqual([call[0] for call in failing.reports()], ["/usr/bin/osascript"])
        self.assertEqual(self.state_json()["reported"], [])
        events = [json.loads(line) for line in (self.state / "events.jsonl").read_text().splitlines()]
        self.assertIsNone(events[-1]["reported"])

        self.check(failing, NOW + timedelta(hours=1), board=None)
        self.assertEqual([call[0] for call in failing.reports()], ["/usr/bin/osascript", "/usr/bin/osascript"])
        self.assertEqual(self.state_json()["reported"], [])

    def test_distinct_dirty_files_and_hosts_produce_distinct_signatures_and_titles(self):
        (self.upstream / "gemini" / "hooks.json").write_text('{"hooks": {}}\n')
        (self.upstream / ".gitignore").write_text("*.tmp\n")
        git(self.upstream, "add", "gemini/hooks.json", ".gitignore")
        git(self.upstream, "commit", "-m", "track hooks and gitignore")
        git(self.upstream, "push", "origin", "HEAD:main")
        git(self.repo, "pull", "-q", "--ff-only")

        # Dirty gemini/hooks.json on host "air".
        (self.repo / "gemini" / "hooks.json").write_text('{"hooks": {"dirty": true}}\n')
        air_hooks = Runner()
        self.check(air_hooks, host="air")
        self.assertEqual(air_hooks.reports()[0][:3], ["board", "--agent", "script:config-sync-air"])
        sig_air_hooks = air_hooks.reports()[0][10]
        title_air_hooks = air_hooks.reports()[0][12].splitlines()[0]
        self.assertEqual(sig_air_hooks, "config-sync:air:dirty:gemini/hooks.json")
        self.assertEqual(title_air_hooks, "config-sync on air: ~/.config dirty (gemini/hooks.json)")

        # Same dirty file on host "pro" produces a distinct host-scoped agent, signature, and title.
        (self.state / "state.json").unlink()
        pro_hooks = Runner()
        self.check(pro_hooks, host="pro")
        self.assertEqual(pro_hooks.reports()[0][:3], ["board", "--agent", "script:config-sync-pro"])
        sig_pro_hooks = pro_hooks.reports()[0][10]
        title_pro_hooks = pro_hooks.reports()[0][12].splitlines()[0]
        self.assertEqual(sig_pro_hooks, "config-sync:pro:dirty:gemini/hooks.json")
        self.assertEqual(title_pro_hooks, "config-sync on pro: ~/.config dirty (gemini/hooks.json)")
        self.assertNotEqual(sig_air_hooks, sig_pro_hooks)

        # Distinct dirty file (.gitignore) on the same host ("pro") produces a distinct signature and title.
        git(self.repo, "checkout", "--", "gemini/hooks.json")
        (self.repo / ".gitignore").write_text("*.tmp\nlocal\n")
        pro_gitignore = Runner()
        self.check(pro_gitignore, host="pro")
        self.assertEqual(pro_gitignore.reports()[0][:3], ["board", "--agent", "script:config-sync-pro"])
        sig_pro_gitignore = pro_gitignore.reports()[0][10]
        title_pro_gitignore = pro_gitignore.reports()[0][12].splitlines()[0]
        self.assertEqual(sig_pro_gitignore, "config-sync:pro:dirty:.gitignore")
        self.assertEqual(title_pro_gitignore, "config-sync on pro: ~/.config dirty (.gitignore)")
        self.assertNotEqual(sig_pro_hooks, sig_pro_gitignore)

    def test_agent_id_normalizes_host_and_caps_native_id_at_40_chars(self):
        self.assertEqual(sync.agent_id("mac"), "script:config-sync-mac")
        self.assertEqual(sync.agent_id("Workstation-Pro"), "script:config-sync-workstation-pro")
        self.assertEqual(sync.agent_id("Workstation-Pro.local"), "script:config-sync-workstation-pro")
        self.assertEqual(sync.agent_id("  Dev_Box (01)  "), "script:config-sync-dev-box-01")
        self.assertEqual(sync.agent_id(""), "script:config-sync-unknown")
        self.assertEqual(sync.agent_id("   ---   "), "script:config-sync-unknown")
        self.assertEqual(sync.agent_id("日本語"), "script:config-sync-unknown")

        # 28-char host fits exactly within the 40-char native id limit verbatim.
        exact_host = "a" * 28
        exact_id = sync.agent_id(exact_host)
        self.assertEqual(exact_id, f"script:config-sync-{exact_host}")
        self.assertEqual(len(exact_id.split(":", 1)[1]), sync.MAX_AGENT_NATIVE_LEN)

        # Long hosts sharing a prefix stay <= 40 native chars and remain distinct via hash suffix.
        long_a = sync.agent_id("workstation-segment-alpha-01-north")
        long_b = sync.agent_id("workstation-segment-alpha-01-south")
        self.assertNotEqual(long_a, long_b)
        for aid in (long_a, long_b):
            source, native = aid.split(":", 1)
            self.assertEqual(source, "script")
            self.assertTrue(native.startswith("config-sync-"))
            self.assertLessEqual(len(native), sync.MAX_AGENT_NATIVE_LEN)
            self.assertRegex(native, r"^[a-z0-9-]+$")
            self.assertFalse(native.endswith("-"))

        # Check passes the normalized host-qualified agent id end to end.
        self.make_dirty()
        runner = Runner()
        self.check(runner, host="Workstation-Pro.local")
        self.assertEqual(runner.reports()[0][:3], ["board", "--agent", "script:config-sync-workstation-pro"])

    def test_feedback_signature_normalizes_host_sorts_paths_and_caps_at_120_chars(self):
        # Host casing and dirty-path order normalize to identical signatures.
        sig_a = sync.feedback_signature(
            "Workstation-Pro",
            self.repo,
            [("dirty", "2 tracked file(s) changed: gemini/hooks.json, .gitignore")],
            dirty_paths=["gemini/hooks.json", ".gitignore"],
        )
        sig_b = sync.feedback_signature(
            "workstation-pro",
            self.repo,
            [("dirty", "2 tracked file(s) changed: .gitignore, gemini/hooks.json")],
            dirty_paths=[".gitignore", "gemini/hooks.json"],
        )
        self.assertEqual(sig_a, "config-sync:workstation-pro:dirty:.gitignore,gemini/hooks.json")
        self.assertEqual(sig_a, sig_b)

        # More than 5 dirty files still distinguish the 6th path even though detail lists only 5.
        base_five = [f"dir/file_{i}.txt" for i in range(5)]
        detail = f"6 tracked file(s) changed: {', '.join(base_five)} and 1 more"
        sig_six_a = sync.feedback_signature("mac", self.repo, [("dirty", detail)], dirty_paths=[*base_five, "dir/file_a.txt"])
        sig_six_b = sync.feedback_signature("mac", self.repo, [("dirty", detail)], dirty_paths=[*base_five, "dir/file_b.txt"])
        self.assertNotEqual(sig_six_a, sig_six_b)
        self.assertLessEqual(len(sig_six_a), sync.MAX_SIGNATURE_LEN)
        self.assertLessEqual(len(sig_six_b), sync.MAX_SIGNATURE_LEN)

        # Long dirty path lists exceeding 120 chars are capped <= 120 and remain distinct via hash suffix.
        long_prefix = [f"very/deeply/nested/config/directory/module_{i}/settings.json" for i in range(4)]
        sig_long_a = sync.feedback_signature(
            "workstation-pro-01",
            self.repo,
            [("dirty", "5 tracked file(s) changed: ...")],
            dirty_paths=[*long_prefix, "very/deeply/nested/config/directory/tail_a.json"],
        )
        sig_long_b = sync.feedback_signature(
            "workstation-pro-01",
            self.repo,
            [("dirty", "5 tracked file(s) changed: ...")],
            dirty_paths=[*long_prefix, "very/deeply/nested/config/directory/tail_b.json"],
        )
        self.assertLessEqual(len(sig_long_a), sync.MAX_SIGNATURE_LEN)
        self.assertLessEqual(len(sig_long_b), sync.MAX_SIGNATURE_LEN)
        self.assertNotEqual(sig_long_a, sig_long_b)
        self.assertTrue(sig_long_a.startswith("config-sync:workstation-pro-01:dirty:"))

        # Very long hostnames also stay <= 120 chars and preserve path separation.
        long_host = "host-" + ("segment-" * 18)
        sig_host_a = sync.feedback_signature(long_host, self.repo, [("dirty", "1 tracked file(s) changed: .gitignore")])
        sig_host_b = sync.feedback_signature(long_host, self.repo, [("dirty", "1 tracked file(s) changed: gemini/hooks.json")])
        self.assertLessEqual(len(sig_host_a), sync.MAX_SIGNATURE_LEN)
        self.assertLessEqual(len(sig_host_b), sync.MAX_SIGNATURE_LEN)
        self.assertNotEqual(sig_host_a, sig_host_b)

        # Distinct broken links on the same host produce distinct signatures.
        sig_link_a = sync.feedback_signature(
            "air",
            self.repo,
            [("link", "~/.codex/AGENTS.md is a copy, not a link to ~/.config/codex/AGENTS.md")],
        )
        sig_link_b = sync.feedback_signature(
            "air",
            self.repo,
            [("link", "~/.gemini/config/hooks.json is missing, not a link to ~/.config/gemini/hooks.json")],
        )
        self.assertEqual(sig_link_a, "config-sync:air:link:~/.codex/AGENTS.md")
        self.assertEqual(sig_link_b, "config-sync:air:link:~/.gemini/config/hooks.json")
        self.assertNotEqual(sig_link_a, sig_link_b)

    def test_report_text_first_line_stays_within_80_chars_and_identifies_blocking_file(self):
        # Typical realistic 18-char Mac hostname with a single dirty file fits <= 80 chars verbatim.
        title_hooks = sync.report_text(
            "workstation-pro-01",
            self.repo,
            [("dirty", "1 tracked file(s) changed: gemini/hooks.json")],
            dirty_paths=["gemini/hooks.json"],
        ).splitlines()[0]
        self.assertEqual(title_hooks, "config-sync on workstation-pro-01: ~/.config dirty (gemini/hooks.json)")
        self.assertLessEqual(len(title_hooks), sync.MAX_TITLE_LEN)

        # Multiple dirty files compact cleanly to stay <= 80 chars.
        title_multi = sync.report_text(
            "workstation-pro-01",
            self.repo,
            [("dirty", "2 tracked file(s) changed: .gitignore, gemini/hooks.json")],
            dirty_paths=[".gitignore", "gemini/hooks.json"],
        ).splitlines()[0]
        self.assertEqual(title_multi, "config-sync on workstation-pro-01: ~/.config dirty (.gitignore +1)")
        self.assertLessEqual(len(title_multi), sync.MAX_TITLE_LEN)

        # Deeply nested single path preserves filename tail inside <= 80 chars.
        deep_path = "agents/skills/very/deeply/nested/config/directory/hooks.json"
        title_deep = sync.report_text(
            "workstation-pro-01",
            self.repo,
            [("dirty", f"1 tracked file(s) changed: {deep_path}")],
            dirty_paths=[deep_path],
        ).splitlines()[0]
        self.assertLessEqual(len(title_deep), sync.MAX_TITLE_LEN)
        self.assertIn("workstation-pro-01", title_deep)
        self.assertIn("dirty", title_deep)
        self.assertIn("hooks.json", title_deep)


class FetchTests(Sandbox):
    def break_remote(self):
        git(self.repo, "remote", "set-url", "origin", str(Path(self.temp.name) / "gone.git"))

    def test_a_failing_fetch_reports_only_after_a_day(self):
        self.break_remote()
        runner = Runner()
        self.check(runner)
        self.check(runner, NOW + timedelta(hours=23))
        self.assertEqual(runner.reports(), [])
        self.assertEqual(self.state_json()["fetch_failing_since"], NOW.isoformat())
        self.check(runner, NOW + timedelta(hours=24))
        self.assertEqual(len(runner.reports()), 1)
        self.assertIn("fetch-failed", runner.reports()[0][10])

    def test_a_working_fetch_clears_the_failure(self):
        url = git(self.repo, "remote", "get-url", "origin")
        self.break_remote()
        self.check(Runner())
        git(self.repo, "remote", "set-url", "origin", url)
        self.check(Runner(), NOW + timedelta(hours=30))
        self.assertIsNone(self.state_json()["fetch_failing_since"])


class LockTests(Sandbox):
    """A live suite run holds a lock in state/locks; config-sync leaves ~/.claude alone meanwhile."""

    def lock(self, text, name="live-suite-1.lock", age=timedelta(minutes=1)):
        path = self.state / "locks" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        stamp = (NOW - age).timestamp()
        os.utime(path, (stamp, stamp))
        return path

    def dead_pid(self):
        child = subprocess.Popen(["true"])
        child.wait()
        return child.pid

    def test_a_held_lock_skips_the_pull_and_logs_why(self):
        before = self.head()
        self.advance()
        self.lock(f"{os.getpid()}\n")
        runner = Runner()
        self.check(runner)
        self.assertEqual(self.head(), before)
        self.assertIn(f"skipped: a live suite run holds live-suite-1.lock (pid {os.getpid()})", self.stdout.getvalue())
        event = json.loads((self.state / "events.jsonl").read_text())
        self.assertEqual(event["locks"], [f"live-suite-1.lock (pid {os.getpid()})"])
        self.assertNotIn("pulled", event)
        self.assertEqual(self.state_json()["last_check"], NOW.isoformat())

    def test_a_lock_taken_during_the_fetch_skips_the_rest(self):
        before = self.head()
        self.advance()
        test = self

        class LockingRunner(Runner):
            def __call__(self, args):
                result = super().__call__(args)
                if "fetch" in args:
                    test.lock(f"{os.getpid()}\n")
                return result

        self.check(LockingRunner())
        self.assertEqual(self.head(), before)
        self.assertIn("skipped: a live suite run holds", self.stdout.getvalue())
        self.assertIsNone(self.state_json()["head"])

    def test_a_held_lock_leaves_reported_problems_alone(self):
        (self.home / ".codex" / "AGENTS.md").unlink()
        (self.home / ".codex" / "AGENTS.md").write_text("copy\n")
        self.check(Runner())
        reported = self.state_json()["reported"]
        lock = self.lock(f"{os.getpid()}\n")
        runner = Runner()
        self.check(runner)
        self.assertEqual(runner.calls, [])
        self.assertEqual(self.state_json()["reported"], reported)
        # Released: the next check does not file the same problems again.
        lock.unlink()
        self.check(runner)
        self.assertEqual(runner.calls, [])
        self.assertEqual(self.state_json()["reported"], reported)

    def test_a_released_lock_pulls_again(self):
        lock = self.lock(f"{os.getpid()}\n")
        target = self.advance()
        self.check(Runner())
        lock.unlink()
        self.check(Runner())
        self.assertEqual(self.head(), target)

    def test_a_lock_folder_entry_that_cannot_be_read_is_stale(self):
        (self.state / "locks" / "folder.lock").mkdir(parents=True)
        target = self.advance()
        self.check(Runner())
        self.assertEqual(self.head(), target)
        self.assertIn("could not remove the stale lock", self.stderr.getvalue())

    def test_stale_locks_do_not_stop_the_pull_and_are_removed(self):
        for name, text, age in [
            ("dead", f"{self.dead_pid()}\n", timedelta(minutes=1)),
            ("unparsable", "not a pid\n", timedelta(minutes=1)),
            ("empty", "", timedelta(minutes=1)),
            ("group", "0\n", timedelta(minutes=1)),
            ("negative", "-1\n", timedelta(minutes=1)),
            ("huge", f"{2**64}\n", timedelta(minutes=1)),
            ("old", f"{os.getpid()}\n", sync.MAX_HOLD),
        ]:
            with self.subTest(name):
                lock = self.lock(text, f"{name}.lock", age)
                target = self.advance(name)
                self.check(Runner())
                self.assertEqual(self.head(), target)
                self.assertFalse(lock.exists())

    def test_other_files_in_the_locks_folder_are_not_locks(self):
        self.lock(f"{os.getpid()}\n", ".live-suite-1.tmp")
        target = self.advance()
        self.check(Runner())
        self.assertEqual(self.head(), target)

    def test_no_locks_folder_pulls(self):
        target = self.advance()
        self.check(Runner())
        self.assertFalse((self.state / "locks").exists())
        self.assertEqual(self.head(), target)

    def make_extra(self, name, branch="main"):
        root = Path(self.temp.name) / "lock-extras" / name
        origin = root / "origin.git"
        upstream = root / "upstream"
        checkout = root / name
        root.mkdir(parents=True)
        git(root, "init", "--bare", "-b", branch, str(origin))
        git(root, "clone", str(origin), str(upstream))
        (upstream / "README.md").write_text(f"{name}\n")
        git(upstream, "add", ".")
        git(upstream, "commit", "-m", "first")
        git(upstream, "push", "origin", f"HEAD:{branch}")
        git(root, "clone", str(origin), str(checkout))
        return {"name": name, "branch": branch, "origin": origin, "upstream": upstream, "checkout": checkout}

    def advance_extra(self, extra, filename="next"):
        (extra["upstream"] / f"{filename}.txt").write_text(filename)
        git(extra["upstream"], "add", ".")
        git(extra["upstream"], "commit", "-m", filename)
        git(extra["upstream"], "push", "origin", f"HEAD:{extra['branch']}")
        return git(extra["upstream"], "rev-parse", "HEAD")

    def write_repos(self, *lines):
        target = self.state / "repos.txt"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("\n".join(str(line) for line in lines) + "\n")
        return target

    def seed_state(self, repos_state):
        state = sync.State(repos=repos_state)
        sync.save_state(self.state / "state.json", state)

    def events(self):
        return [json.loads(line) for line in (self.state / "events.jsonl").read_text().splitlines() if line.strip()]

    def test_lock_taken_after_primary_sync_skips_extra_checkouts_and_preserves_state(self):
        primary_target = self.advance("primary-next")
        alpha = self.make_extra("alpha")
        beta = self.make_extra("beta")
        gamma = self.make_extra("gamma")
        alpha_before = git(alpha["checkout"], "rev-parse", "HEAD")
        beta_before = git(beta["checkout"], "rev-parse", "HEAD")
        gamma_before = git(gamma["checkout"], "rev-parse", "HEAD")
        self.advance_extra(alpha)
        self.advance_extra(beta)
        self.advance_extra(gamma)
        # Seed prior state for alpha and beta; leave gamma absent to ensure no KeyError on unvisited new repos.
        alpha_state = {"reported": ["dirty: 1 tracked file(s) changed: a.txt"], "fetch_failing_since": None, "head": alpha_before}
        beta_state = {"reported": [], "fetch_failing_since": (NOW - timedelta(hours=2)).isoformat(), "head": beta_before}
        self.seed_state({sync.short(alpha["checkout"]): alpha_state, sync.short(beta["checkout"]): beta_state})
        repos_file = self.write_repos(alpha["checkout"], beta["checkout"], gamma["checkout"])

        test = self
        extra_paths = {str(alpha["checkout"]), str(beta["checkout"]), str(gamma["checkout"])}
        extra_git_calls = []

        class LockAfterPrimaryRunner(Runner):
            def __call__(self, args):
                if args[0] == "git" and any(p in args for p in extra_paths):
                    extra_git_calls.append(args)
                result = super().__call__(args)
                # Global git identity check runs at the very end of primary sync().
                if args[:2] == ["git", "config"]:
                    test.lock(f"{os.getpid()}\n")
                return result

        runner = LockAfterPrimaryRunner()
        self.assertEqual(self.check(runner, repos_file=repos_file), 0)
        self.assertEqual(self.head(), primary_target)
        self.assertEqual(extra_git_calls, [])
        self.assertEqual(git(alpha["checkout"], "rev-parse", "HEAD"), alpha_before)
        self.assertEqual(git(beta["checkout"], "rev-parse", "HEAD"), beta_before)
        self.assertEqual(git(gamma["checkout"], "rev-parse", "HEAD"), gamma_before)
        saved_repos = self.state_json()["repos"]
        self.assertEqual(saved_repos[sync.short(alpha["checkout"])], alpha_state)
        self.assertEqual(saved_repos[sync.short(beta["checkout"])], beta_state)
        self.assertNotIn(sync.short(gamma["checkout"]), saved_repos)
        self.assertIn("skipped: a live suite run holds", self.stdout.getvalue())
        self.assertEqual(self.events()[-1]["locks"], [f"live-suite-1.lock (pid {os.getpid()})"])

    def test_lock_taken_during_extra_checkout_pacing_stops_remaining_repos_and_preserves_state(self):
        extras = [self.make_extra(name) for name in ("alpha", "beta", "gamma")]
        before = {item["name"]: git(item["checkout"], "rev-parse", "HEAD") for item in extras}
        targets = {item["name"]: self.advance_extra(item) for item in extras}
        seed_repos = {
            sync.short(extras[0]["checkout"]): {"reported": [], "fetch_failing_since": None, "head": before["alpha"]},
            sync.short(extras[1]["checkout"]): {"reported": ["dirty: b.txt"], "fetch_failing_since": None, "head": before["beta"]},
            sync.short(extras[2]["checkout"]): {
                "reported": [],
                "fetch_failing_since": (NOW - timedelta(hours=3)).isoformat(),
                "head": before["gamma"],
            },
        }
        self.seed_state(seed_repos)
        repos_file = self.write_repos(*(item["checkout"] for item in extras))
        ordered_paths = sync.order_extra_repos([item["checkout"] for item in extras], seed_repos, NOW)
        by_path = {item["checkout"]: item for item in extras}
        first, second, third = (by_path[p] for p in ordered_paths)

        git_calls = []

        class RecordingRunner(Runner):
            def __call__(self, args):
                if args[0] == "git":
                    git_calls.append(args)
                return super().__call__(args)

        sleeps = []

        def sleep_and_lock_on_second(delay):
            sleeps.append(delay)
            if len(sleeps) == 2:
                self.lock(f"{os.getpid()}\n")

        runner = RecordingRunner()
        self.assertEqual(self.check(runner, repos_file=repos_file, sleep=sleep_and_lock_on_second), 0)
        self.assertEqual(sleeps, [sync.FETCH_PACE_SECONDS, sync.FETCH_PACE_SECONDS])
        # First extra repo completed and fast-forwarded.
        self.assertEqual(git(first["checkout"], "rev-parse", "HEAD"), targets[first["name"]])
        # Second stopped during pacing (no fetch/merge); third was never touched at all.
        self.assertEqual(git(second["checkout"], "rev-parse", "HEAD"), before[second["name"]])
        self.assertEqual(git(third["checkout"], "rev-parse", "HEAD"), before[third["name"]])
        self.assertFalse(any(str(second["checkout"]) in call and "fetch" in call for call in git_calls))
        self.assertFalse(any(str(third["checkout"]) in call for call in git_calls))

        saved_repos = self.state_json()["repos"]
        self.assertEqual(saved_repos[sync.short(first["checkout"])]["head"], targets[first["name"]])
        self.assertEqual(saved_repos[sync.short(second["checkout"])], seed_repos[sync.short(second["checkout"])])
        self.assertEqual(saved_repos[sync.short(third["checkout"])], seed_repos[sync.short(third["checkout"])])
        self.assertIn("skipped: a live suite run holds", self.stdout.getvalue())
        self.assertEqual(self.events()[-1]["locks"], [f"live-suite-1.lock (pid {os.getpid()})"])

    def test_lock_taken_during_extra_ls_remote_or_fetch_skips_merge_and_remaining_repos(self):
        cases = ("ls-remote", "fetch", "fetch-backoff")
        for mode in cases:
            with self.subTest(mode):
                lock_file = self.state / "locks" / "live-suite-1.lock"
                lock_file.unlink(missing_ok=True)
                (self.state / "events.jsonl").unlink(missing_ok=True)

                first = self.make_extra(f"{mode}-first")
                second = self.make_extra(f"{mode}-second")
                if mode == "ls-remote":
                    git(first["checkout"], "remote", "set-head", "origin", "-d")
                first_before = git(first["checkout"], "rev-parse", "HEAD")
                second_before = git(second["checkout"], "rev-parse", "HEAD")
                self.advance_extra(first)
                self.advance_extra(second)
                seed_repos = {
                    sync.short(first["checkout"]): {"reported": [], "fetch_failing_since": (NOW - timedelta(hours=4)).isoformat(), "head": first_before},
                    sync.short(second["checkout"]): {"reported": ["dirty: s.txt"], "fetch_failing_since": None, "head": second_before},
                }
                self.seed_state(seed_repos)
                repos_file = self.write_repos(first["checkout"], second["checkout"])

                test = self
                first_str = str(first["checkout"])
                second_str = str(second["checkout"])
                git_calls = []
                first_fetches = 0

                class ExtraLockRunner(Runner):
                    def __call__(self, args):
                        nonlocal first_fetches
                        if args[0] == "git":
                            git_calls.append(args)
                        if args[0] == "git" and first_str in args:
                            if mode == "ls-remote" and "ls-remote" in args:
                                result = super().__call__(args)
                                test.lock(f"{os.getpid()}\n")
                                return result
                            if mode == "fetch" and "fetch" in args:
                                result = super().__call__(args)
                                test.lock(f"{os.getpid()}\n")
                                return result
                            if mode == "fetch-backoff" and "fetch" in args:
                                first_fetches += 1
                                return subprocess.CompletedProcess(
                                    args,
                                    128,
                                    "",
                                    "kex_exchange_identification: read: Connection reset by peer\n",
                                )
                        return super().__call__(args)

                sleeps = []

                def sleep_cb(delay):
                    sleeps.append(delay)
                    if mode == "fetch-backoff" and delay == sync.FETCH_RETRY_BACKOFFS[0]:
                        self.lock(f"{os.getpid()}\n")

                runner = ExtraLockRunner()
                self.assertEqual(self.check(runner, repos_file=repos_file, sleep=sleep_cb), 0)
                self.assertEqual(git(first["checkout"], "rev-parse", "HEAD"), first_before)
                self.assertEqual(git(second["checkout"], "rev-parse", "HEAD"), second_before)
                if mode == "ls-remote":
                    self.assertFalse(any(first_str in call and "fetch" in call for call in git_calls))
                if mode == "fetch-backoff":
                    self.assertEqual(first_fetches, 1)
                    self.assertEqual(sleeps, [sync.FETCH_PACE_SECONDS, sync.FETCH_RETRY_BACKOFFS[0]])
                self.assertFalse(any(first_str in call and "merge" in call for call in git_calls))
                self.assertFalse(any(second_str in call for call in git_calls))
                saved_repos = self.state_json()["repos"]
                self.assertEqual(saved_repos[sync.short(first["checkout"])], seed_repos[sync.short(first["checkout"])])
                self.assertEqual(saved_repos[sync.short(second["checkout"])], seed_repos[sync.short(second["checkout"])])
                self.assertEqual(runner.reports(), [])
                self.assertIn("skipped: a live suite run holds", self.stdout.getvalue())
                self.assertEqual(self.events()[-1]["locks"], [f"live-suite-1.lock (pid {os.getpid()})"])


class InstallTests(unittest.TestCase):
    def test_the_agent_runs_check_every_half_hour_with_the_board_on_path(self):
        agent = sync.launch_agent("/bin/uv", Path("/repo/config-sync/config_sync.py"), Path("/state"))
        self.assertEqual(agent["Label"], "com.syz51.config-sync")
        self.assertEqual(agent["ProgramArguments"][-2:], ["/repo/config-sync/config_sync.py", "check"])
        self.assertLessEqual(agent["StartInterval"], 3600)
        self.assertTrue(agent["RunAtLoad"])
        search_entries = agent["EnvironmentVariables"]["PATH"].split(":")
        self.assertIn(str(Path.home() / ".cargo" / "bin"), search_entries)
        self.assertIn(str(Path.home() / ".bun" / "bin"), search_entries)
        plistlib.dumps(agent)

    def test_install_dry_run_prints_the_plist(self):
        out = io.StringIO()
        with mock.patch.object(sync.shutil, "which", return_value="/bin/uv"), contextlib.redirect_stdout(out):
            self.assertEqual(sync.main(["install", "--dry-run"], run=Runner()), 0)
        self.assertEqual(plistlib.loads(out.getvalue().encode())["Label"], "com.syz51.config-sync")

    def links(self, *, lexists, which, gemini=False, tailscale=False, user_tailscale=False, orca=False, user_orca=False, codex_lexists=..., codex_which=..., codex_home="/codex"):
        if codex_lexists is ...:
            codex_lexists = lexists
        if codex_which is ...:
            codex_which = which

        def fake_lexists(path):
            if path == Path.home() / ".gemini" / "config":
                return gemini
            if path == Path("/Applications/Tailscale.app/Contents/MacOS/Tailscale"):
                return tailscale
            if path == Path.home() / "Applications" / "Tailscale.app" / "Contents" / "MacOS" / "Tailscale":
                return user_tailscale
            if path == Path("/Applications/Orca.app/Contents/Resources/bin/orca"):
                return orca
            if path == Path.home() / "Applications" / "Orca.app" / "Contents" / "Resources" / "bin" / "orca":
                return user_orca
            if path == Path(codex_home or (Path.home() / ".codex")):
                return codex_lexists
            return lexists

        def fake_which(cmd, path=None):
            return codex_which if cmd == "codex" else which

        env = {"CODEX_HOME": codex_home} if codex_home is not None else {}
        with mock.patch.dict(sync.os.environ, env, clear=False), \
                mock.patch.object(sync.os.path, "lexists", side_effect=fake_lexists) as exists, \
                mock.patch.object(sync.shutil, "which", side_effect=fake_which):
            pairs = sync.links(Path("/r"))
        exists.assert_any_call(Path(codex_home or (Path.home() / ".codex")))
        return pairs

    def test_codex_links_are_checked_without_legacy_claude_home(self):
        with mock.patch.dict(sync.os.environ, {"CODEX_HOME": "/codex"}), \
                mock.patch.object(sync.os.path, "lexists", return_value=False), \
                mock.patch.object(sync.shutil, "which", side_effect=lambda cmd, path=None: f"/bin/{cmd}") as which:
            pairs = sync.links(Path("/r"))
        which.assert_any_call("codex", path=sync.SEARCH_PATH)
        self.assertEqual(pairs, [(Path("/codex/AGENTS.md"), Path("/r/codex/AGENTS.md"))])

    def test_a_mac_without_codex_needs_no_codex_link(self):
        self.assertEqual(self.links(lexists=False, which=None), [])

    def test_codex_link_checks_respect_codex_home_and_command(self):
        # Codex installed checks $CODEX_HOME/AGENTS.md.
        self.assertEqual(
            self.links(lexists=False, which=None, codex_lexists=False, codex_which="/bin/codex"),
            [(Path("/codex/AGENTS.md"), Path("/r/codex/AGENTS.md"))],
        )
        # Empty CODEX_HOME falls back to ~/.codex instead of Path('.') (which always exists).
        self.assertEqual(
            self.links(lexists=False, which=None, codex_lexists=False, codex_which=None, codex_home=""),
            [],
        )

    def test_an_existing_codex_home_is_checked_without_the_command(self):
        # A moved or updating install must not hide a ~/.codex that became a copy.
        pairs = self.links(lexists=True, which=None)
        self.assertEqual(pairs, [(Path("/codex/AGENTS.md"), Path("/r/codex/AGENTS.md"))])

    def test_an_existing_gemini_config_checks_gemini_and_agents_links(self):
        pairs = self.links(lexists=False, which=None, gemini=True)
        self.assertEqual(pairs, [
            (Path.home() / ".gemini/config/GEMINI.md", Path("/r/gemini/GEMINI.md")),
            (Path.home() / ".gemini/config/SKILLS_CATALOG.md", Path("/r/gemini/SKILLS_CATALOG.md")),
            (Path.home() / ".gemini/config/hooks.json", Path("/r/gemini/hooks.json")),
            (Path.home() / ".gemini/config/skills/cheat-sheets", Path("/r/agents/skills/cheat-sheets")),
            (Path.home() / ".gemini/config/skills/diff-review", Path("/r/agents/skills/diff-review")),
            (Path.home() / ".gemini/config/skills/full-stop", Path("/r/agents/skills/full-stop")),
            (Path.home() / ".gemini/config/skills/headless-browser", Path("/r/agents/skills/headless-browser")),
            (Path.home() / ".gemini/config/skills/project-bootstrap", Path("/r/agents/skills/project-bootstrap")),
            (Path.home() / ".gemini/config/skills/ui-climb", Path("/r/agents/skills/ui-climb")),
            (Path.home() / ".gemini/config/skills/work-stages", Path("/r/agents/skills/work-stages")),
            (Path.home() / ".local/bin/agent-schedule", Path("/r/gemini/bin/agent-schedule")),
            (Path.home() / ".local/bin/agy-run", Path("/r/gemini/bin/agy-run")),
            (Path.home() / ".local/bin/gnotebook", Path("/r/gemini/bin/gnotebook")),
            (Path.home() / ".local/bin/gnotebook-monitor", Path("/r/gemini/bin/gnotebook-monitor")),
            (Path.home() / ".local/bin/check-public-hygiene", Path("/r/agents/bin/check-public-hygiene")),
            (Path.home() / ".local/bin/deck-view", Path("/r/agents/bin/deck-view")),
            (Path.home() / ".local/bin/no-session-env", Path("/r/agents/bin/no-session-env")),
            (Path.home() / ".local/bin/session-search", Path("/r/agents/bin/session-search")),
            (Path.home() / ".local/bin/vp", Path("/r/shell/bin/vp")),
            (Path.home() / ".local/bin/vpr", Path("/r/shell/bin/vpr")),
        ])

    def test_tailscale_app_checks_local_bin_tailscale_launcher_link(self):
        expected = [(Path.home() / ".local/bin/tailscale", Path("/r/shell/bin/tailscale"))]
        self.assertEqual(self.links(lexists=False, which=None, tailscale=True), expected)
        self.assertEqual(self.links(lexists=False, which=None, user_tailscale=True), expected)
        self.assertEqual(self.links(lexists=False, which=None, tailscale=False, user_tailscale=False), [])

    def test_orca_app_checks_local_bin_orca_launcher_link(self):
        expected = [(Path.home() / ".local/bin/orca", Path("/r/orca/bin/orca"))]
        self.assertEqual(self.links(lexists=False, which=None, orca=True), expected)
        self.assertEqual(self.links(lexists=False, which=None, user_orca=True), expected)
        self.assertEqual(self.links(lexists=False, which=None, orca=False, user_orca=False), [])


class ExtraReposTests(Sandbox):
    """Host-local extra main checkouts listed in repos.txt (dotfiles-458)."""

    def make_extra(self, name, branch="main"):
        root = Path(self.temp.name) / "extras" / name
        origin = root / "origin.git"
        upstream = root / "upstream"
        checkout = root / name
        root.mkdir(parents=True)
        git(root, "init", "--bare", "-b", branch, str(origin))
        git(root, "clone", str(origin), str(upstream))
        (upstream / "README.md").write_text(f"{name}\n")
        git(upstream, "add", ".")
        git(upstream, "commit", "-m", "first")
        git(upstream, "push", "origin", f"HEAD:{branch}")
        git(root, "clone", str(origin), str(checkout))
        return {"name": name, "branch": branch, "origin": origin, "upstream": upstream, "checkout": checkout}

    def advance_extra(self, extra, filename="next"):
        (extra["upstream"] / f"{filename}.txt").write_text(filename)
        git(extra["upstream"], "add", ".")
        git(extra["upstream"], "commit", "-m", filename)
        git(extra["upstream"], "push", "origin", f"HEAD:{extra['branch']}")
        return git(extra["upstream"], "rev-parse", "HEAD")

    def extra_head(self, extra):
        return git(extra["checkout"], "rev-parse", "HEAD")

    def write_repos(self, *lines, path=None):
        target = path or (self.state / "repos.txt")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("\n".join(str(line) for line in lines) + "\n")
        return target

    def events(self):
        path = self.state / "events.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def test_missing_repos_file_means_no_extra_checkouts(self):
        target = self.advance()
        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(self.head(), target)
        self.assertEqual(runner.reports(), [])
        self.assertEqual(self.state_json()["repos"], {})

    def test_clean_extra_checkout_fast_forwards_and_logs_event(self):
        papers = self.make_extra("papers")
        self.write_repos(papers["checkout"])
        target = self.advance_extra(papers)
        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(self.extra_head(papers), target)
        self.assertEqual(runner.reports(), [])
        self.assertIn("pulled ", self.stdout.getvalue())
        events = self.events()
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["repo"], sync.short(papers["checkout"]))
        self.assertEqual(events[0]["pulled"][1], target)
        self.assertEqual(self.state_json()["repos"][sync.short(papers["checkout"])]["head"], target)

    def test_untracked_file_in_extra_checkout_does_not_block_fast_forward(self):
        rf = self.make_extra("research-factory")
        self.write_repos(rf["checkout"])
        (rf["checkout"] / ".research").mkdir()
        (rf["checkout"] / ".research" / "scratch.txt").write_text("local")
        target = self.advance_extra(rf)
        runner = Runner()
        self.check(runner)
        self.assertEqual(self.extra_head(rf), target)
        self.assertEqual((rf["checkout"] / ".research" / "scratch.txt").read_text(), "local")
        self.assertEqual(runner.reports(), [])

    def test_clashing_untracked_file_in_extra_checkout_reports_pull_failed(self):
        rf = self.make_extra("research-factory")
        self.write_repos(rf["checkout"])
        before = self.extra_head(rf)
        self.advance_extra(rf, "clash")
        (rf["checkout"] / "clash.txt").write_text("mine")
        runner = Runner()
        self.check(runner)
        self.assertEqual(self.extra_head(rf), before)
        self.assertEqual((rf["checkout"] / "clash.txt").read_text(), "mine")
        reports = runner.reports()
        self.assertEqual(len(reports), 1)
        self.assertEqual(reports[0][10], "config-sync:mac:research-factory:pull-failed")
        self.assertIn("- pull-failed:", reports[0][12])

    def test_dirty_extra_checkout_is_left_unchanged_and_reported(self):
        # Dirty tracked JSON files in extra repos are left untouched and reported as dirty.
        extra = self.make_extra("guwen")
        (extra["upstream"] / "claude").mkdir()
        (extra["upstream"] / "claude" / "settings.json").write_text('{"a": 1, "b": 2}\n')
        git(extra["upstream"], "add", ".")
        git(extra["upstream"], "commit", "-m", "settings")
        git(extra["upstream"], "push", "origin", "HEAD:main")
        git(extra["checkout"], "pull", "-q", "--ff-only")
        self.write_repos(extra["checkout"])
        primary_target = self.advance()
        before = self.extra_head(extra)
        self.advance_extra(extra)
        (extra["checkout"] / "claude" / "settings.json").write_text('{"b": 2,\n  "a": 1}\n')
        runner = Runner()
        self.check(runner)
        self.assertEqual(self.head(), primary_target)
        self.assertEqual(self.extra_head(extra), before)
        self.assertEqual((extra["checkout"] / "claude" / "settings.json").read_text(), '{"b": 2,\n  "a": 1}\n')
        reports = runner.reports()
        self.assertEqual(len(reports), 1)
        self.assertEqual(reports[0][10], "config-sync:mac:guwen:dirty:claude/settings.json")
        self.assertIn("claude/settings.json", reports[0][12].splitlines()[0])
        self.assertIn("- dirty:", reports[0][12])
        self.assertIn("claude/settings.json", reports[0][12])
        self.assertIn("Nothing was changed;", reports[0][12])

    def test_staged_change_in_extra_checkout_is_reported_as_dirty(self):
        extra = self.make_extra("prov")
        self.write_repos(extra["checkout"])
        before = self.extra_head(extra)
        self.advance_extra(extra)
        (extra["checkout"] / "README.md").write_text("staged\n")
        git(extra["checkout"], "add", "README.md")
        runner = Runner()
        self.check(runner)
        self.assertEqual(self.extra_head(extra), before)
        reports = runner.reports()
        self.assertEqual(len(reports), 1)
        self.assertEqual(reports[0][10], "config-sync:mac:prov:dirty:README.md")

    def test_local_commits_and_diverged_extra_checkout_are_reported_and_kept(self):
        ahead_only = self.make_extra("claimcheck")
        diverged = self.make_extra("ireval")
        self.write_repos(ahead_only["checkout"], diverged["checkout"])
        for extra in (ahead_only, diverged):
            (extra["checkout"] / "local.txt").write_text("local")
            git(extra["checkout"], "add", ".")
            git(extra["checkout"], "commit", "-q", "-m", "local")
        before_ahead = self.extra_head(ahead_only)
        before_diverged = self.extra_head(diverged)
        self.advance_extra(diverged)
        runner = Runner()
        self.check(runner)
        self.assertEqual(self.extra_head(ahead_only), before_ahead)
        self.assertEqual(self.extra_head(diverged), before_diverged)
        reports = runner.reports()
        self.assertEqual(len(reports), 2)
        self.assertEqual(reports[0][10], "config-sync:mac:claimcheck:diverged")
        self.assertIn("1 local commit(s) are not on origin/main", reports[0][12])
        self.assertEqual(reports[1][10], "config-sync:mac:ireval:diverged")
        self.assertIn("1 local commit(s) are not on origin/main", reports[1][12])

    def test_off_branch_and_non_main_default_branch_extra_checkouts(self):
        on_main = self.make_extra("papers", branch="main")
        on_fork = self.make_extra("t3code", branch="fork")
        detached = self.make_extra("agentprof", branch="main")
        self.write_repos(on_main["checkout"], on_fork["checkout"], detached["checkout"])
        # Clean t3code on its default branch (`fork`) fast-forwards.
        fork_target = self.advance_extra(on_fork)
        git(on_main["checkout"], "checkout", "-q", "-b", "feature")
        git(detached["checkout"], "checkout", "-q", "--detach", "HEAD")
        before_main = self.extra_head(on_main)
        before_detached = self.extra_head(detached)
        self.advance_extra(on_main)
        self.advance_extra(detached)
        runner = Runner()
        self.check(runner)
        self.assertEqual(self.extra_head(on_fork), fork_target)
        self.assertEqual(self.extra_head(on_main), before_main)
        self.assertEqual(self.extra_head(detached), before_detached)
        reports = runner.reports()
        self.assertEqual(len(reports), 2)
        self.assertEqual(reports[0][10], "config-sync:mac:papers:off-main:feature")
        self.assertIn("on feature, not main", reports[0][12])
        self.assertEqual(reports[1][10], "config-sync:mac:agentprof:off-main:detached")
        self.assertIn("on a detached HEAD, not main", reports[1][12])
        # Moving t3code off its `fork` default branch reports `off-branch`.
        git(on_fork["checkout"], "checkout", "-q", "-b", "main")
        before_fork = self.extra_head(on_fork)
        self.advance_extra(on_fork, "later")
        runner2 = Runner()
        self.check(runner2)
        self.assertEqual(self.extra_head(on_fork), before_fork)
        self.assertEqual(len(runner2.reports()), 1)
        self.assertEqual(runner2.reports()[0][10], "config-sync:mac:t3code:off-branch:main")
        self.assertIn("on main, not fork", runner2.reports()[0][12])

    def test_extra_checkout_without_origin_head_resolves_default_branch_via_ls_remote(self):
        extra = self.make_extra("t3code", branch="fork")
        git(extra["checkout"], "remote", "set-head", "origin", "-d")
        self.write_repos(extra["checkout"])
        target = self.advance_extra(extra)
        runner = Runner()
        self.check(runner)
        self.assertEqual(self.extra_head(extra), target)
        self.assertEqual(runner.reports(), [])

    def test_repos_file_ignores_comments_blanks_duplicates_and_primary(self):
        extra = self.make_extra("guwen")
        self.write_repos(
            "# Host-local checkouts",
            "",
            self.repo,
            f"  {extra['checkout']}  ",
            f"{extra['checkout']}/",
            "# end",
        )
        target = self.advance_extra(extra)
        runner = Runner()
        self.check(runner)
        self.assertEqual(self.extra_head(extra), target)
        self.assertEqual(list(self.state_json()["repos"].keys()), [sync.short(extra["checkout"])])

    def test_missing_and_non_repo_entries_report_without_blocking_valid_repos(self):
        valid = self.make_extra("papers")
        missing = Path(self.temp.name) / "gone-repo"
        non_repo = Path(self.temp.name) / "plain-dir"
        non_repo.mkdir()
        self.write_repos(missing, non_repo, valid["checkout"])
        target = self.advance_extra(valid)
        runner = Runner()
        self.check(runner)
        self.assertEqual(self.extra_head(valid), target)
        sigs = [call[10] for call in runner.reports()]
        self.assertEqual(sigs, ["config-sync:mac:gone-repo:missing", "config-sync:mac:plain-dir:not-a-repo"])
        # Repeat check deduplicates; removing from repos.txt prunes state.
        self.check(runner, NOW + timedelta(hours=1))
        self.assertEqual(len(runner.reports()), 2)
        self.write_repos(valid["checkout"])
        self.check(runner, NOW + timedelta(hours=2))
        self.assertEqual(list(self.state_json()["repos"].keys()), [sync.short(valid["checkout"])])

    def test_extra_repo_fetch_failure_respects_grace_period_independently(self):
        extra = self.make_extra("papers")
        url = git(extra["checkout"], "remote", "get-url", "origin")
        git(extra["checkout"], "remote", "set-url", "origin", str(Path(self.temp.name) / "broken.git"))
        self.write_repos(extra["checkout"])
        runner = Runner()
        self.check(runner)
        self.check(runner, NOW + timedelta(hours=23))
        self.assertEqual(runner.reports(), [])
        self.assertIsNone(self.state_json()["fetch_failing_since"])
        self.assertEqual(self.state_json()["repos"][sync.short(extra["checkout"])]["fetch_failing_since"], NOW.isoformat())
        self.check(runner, NOW + timedelta(hours=24))
        self.assertEqual(len(runner.reports()), 1)
        self.assertEqual(runner.reports()[0][10], "config-sync:mac:papers:fetch-failed")
        # Recovery clears fetch_failing_since and reported state.
        git(extra["checkout"], "remote", "set-url", "origin", url)
        self.check(runner, NOW + timedelta(hours=25))
        entry = self.state_json()["repos"][sync.short(extra["checkout"])]
        self.assertIsNone(entry["fetch_failing_since"])
        self.assertEqual(entry["reported"], [])

    def test_extra_repo_dedup_reset_and_cli_repos_file_flag(self):
        extra = self.make_extra("guwen")
        custom = Path(self.temp.name) / "custom-repos.txt"
        self.write_repos(extra["checkout"], path=custom)
        (extra["checkout"] / "README.md").write_text("dirty\n")
        runner = Runner()
        self.check(runner, repos_file=custom)
        self.check(runner, NOW + timedelta(hours=1), repos_file=custom)
        self.assertEqual(len(runner.reports()), 1)
        git(extra["checkout"], "checkout", "--", ".")
        target = self.advance_extra(extra)
        self.check(runner, NOW + timedelta(hours=2), repos_file=custom)
        self.assertEqual(self.extra_head(extra), target)
        self.assertEqual(self.state_json()["repos"][sync.short(extra["checkout"])]["reported"], [])
        # Status prints repos_file and extra_repos.
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(sync.main(["status", "--state-dir", str(self.state), "--repos-file", str(custom)], run=runner), 0)
        status = json.loads(out.getvalue())
        self.assertEqual(status["extra_repos"], [sync.short(extra["checkout"])])

    def test_unreadable_repos_file_reports_without_stopping_primary(self):
        extra = self.make_extra("papers")
        self.write_repos(extra["checkout"])
        self.check(Runner())
        (self.state / "repos.txt").unlink()
        (self.state / "repos.txt").mkdir()
        target = self.advance()
        runner = Runner()
        self.check(runner)
        self.assertEqual(self.head(), target)
        self.assertEqual(len(runner.reports()), 1)
        self.assertEqual(runner.reports()[0][10], "config-sync:mac:repos-file")
        # Previous extra repo state is preserved across transient read errors.
        self.assertIn(sync.short(extra["checkout"]), self.state_json()["repos"])


class HeadlessBrowserSyncTests(Sandbox):
    """Keep headless-browser Playwright package and headless shell binary synced (dotfiles-984)."""

    def setUp(self):
        super().setUp()
        self.cache = Path(self.temp.name) / "ms-playwright"
        self.cache.mkdir()
        env_patch = mock.patch.dict(sync.os.environ, {"PLAYWRIGHT_BROWSERS_PATH": str(self.cache)}, clear=False)
        env_patch.start()
        self.addCleanup(env_patch.stop)
        self.commit_skill("1.65.2")
        git(self.repo, "pull", "-q", "--ff-only")
        self.install_local("1.65.2", "1255", with_browser=True)

    def commit_skill(self, version):
        skill = self.upstream / "agents" / "skills" / "headless-browser"
        (skill / "scripts").mkdir(parents=True, exist_ok=True)
        (skill / "package.json").write_text(json.dumps({"name": "headless-browser", "dependencies": {"playwright": version}}) + "\n")
        (skill / "scripts" / "setup.sh").write_text("#!/bin/sh\nexit 0\n")
        git(self.upstream, "add", "agents/skills/headless-browser")
        git(self.upstream, "commit", "-m", f"playwright {version}")
        git(self.upstream, "push", "origin", "HEAD:main")
        return git(self.upstream, "rev-parse", "HEAD")

    def install_local(self, version, revision, *, with_browser=True):
        skill = self.repo / "agents" / "skills" / "headless-browser"
        pw = skill / "node_modules" / "playwright"
        pw_core = skill / "node_modules" / "playwright-core"
        pw.mkdir(parents=True, exist_ok=True)
        pw_core.mkdir(parents=True, exist_ok=True)
        (pw / "package.json").write_text(json.dumps({"name": "playwright", "version": version}) + "\n")
        (pw_core / "browsers.json").write_text(
            json.dumps({"browsers": [{"name": "chromium-headless-shell", "revision": revision}]}) + "\n"
        )
        if with_browser:
            marker = self.cache / f"chromium_headless_shell-{revision}" / "INSTALLATION_COMPLETE"
            marker.parent.mkdir(parents=True, exist_ok=True)
            marker.write_text("")

    def setup_calls(self, runner):
        return [call for call in runner.calls if call[0] == "sh"]

    def syncing_runner(self, *, version="1.66.1", revision="1260", noop=False, fail=(), varying_stderr=False):
        test = self
        counter = {"n": 0}

        class SetupRunner(Runner):
            def __call__(self, args):
                if args[0] == "sh":
                    self.calls.append(args)
                    counter["n"] += 1
                    if "sh" in self.fail:
                        stderr = f"err run {counter['n']} [12.{counter['n']}ms]\n" if varying_stderr else "failed\n"
                        return subprocess.CompletedProcess(args, 1, "progress\n", stderr)
                    if not noop:
                        test.install_local(version, revision, with_browser=True)
                    return subprocess.CompletedProcess(args, 0, "", "")
                return super().__call__(args)

        return SetupRunner(fail=fail)

    def test_synced_headless_browser_runs_no_setup(self):
        runner = self.syncing_runner(version="1.65.2", revision="1255")
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(self.setup_calls(runner), [])
        self.assertEqual(runner.reports(), [])
        self.assertFalse((self.state / "events.jsonl").exists())

    def test_non_exact_semver_range_does_not_loop_setup_sh(self):
        self.commit_skill("^1.66.1")
        runner = self.syncing_runner(noop=True)
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(self.setup_calls(runner), [])
        self.assertEqual(runner.reports(), [])

    def test_playwright_version_bump_pull_runs_setup_sh(self):
        target = self.commit_skill("1.66.1")
        runner = self.syncing_runner(version="1.66.1", revision="1260")
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(self.head(), target)
        self.assertEqual(self.setup_calls(runner), [["sh", str(self.repo / sync.HEADLESS_BROWSER_SETUP)]])
        self.assertEqual(runner.reports(), [])
        self.assertIn("synced headless-browser (playwright 1.65.2 != 1.66.1)", self.stdout.getvalue())
        event = json.loads((self.state / "events.jsonl").read_text())
        self.assertEqual(event["pulled"][1], target)
        self.assertEqual(event["headless_browser_synced"], "playwright 1.65.2 != 1.66.1")
        # Next check converges with zero setup calls.
        self.assertEqual(self.check(runner, NOW + timedelta(minutes=30)), 0)
        self.assertEqual(len(self.setup_calls(runner)), 1)

    def test_missing_browser_binary_runs_setup_sh_even_without_pull(self):
        (self.cache / "chromium_headless_shell-1255" / "INSTALLATION_COMPLETE").unlink()
        runner = self.syncing_runner(version="1.65.2", revision="1255")
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(self.setup_calls(runner), [["sh", str(self.repo / sync.HEADLESS_BROWSER_SETUP)]])
        self.assertEqual(runner.reports(), [])
        event = json.loads((self.state / "events.jsonl").read_text())
        self.assertEqual(event["headless_browser_synced"], "missing chromium_headless_shell-1255")

    def test_noop_setup_sh_exiting_zero_without_fixing_reports_once(self):
        self.commit_skill("1.66.1")
        runner = self.syncing_runner(noop=True)
        self.check(runner)
        self.check(runner, NOW + timedelta(minutes=30))
        reports = runner.reports()
        self.assertEqual(len(reports), 1)
        self.assertEqual(reports[0][10], "config-sync:mac:headless-browser-setup")
        self.assertIn("exited 0 but still needs setup", reports[0][12])

    def test_failed_setup_sh_deduplicates_varying_output_and_clears_on_recovery(self):
        self.commit_skill("1.66.1")
        failing = self.syncing_runner(fail={"sh"}, varying_stderr=True)
        self.check(failing)
        self.check(failing, NOW + timedelta(minutes=30))
        reports = failing.reports()
        self.assertEqual(len(reports), 1)
        self.assertEqual(reports[0][10], "config-sync:mac:headless-browser-setup")
        self.assertIn("agents/skills/headless-browser/scripts/setup.sh failed (playwright 1.65.2 != 1.66.1, exit 1)", reports[0][12])

        recovering = self.syncing_runner(version="1.66.1", revision="1260")
        self.check(recovering, NOW + timedelta(hours=1))
        self.assertEqual(self.setup_calls(recovering), [["sh", str(self.repo / sync.HEADLESS_BROWSER_SETUP)]])
        self.assertEqual(recovering.reports(), [])
        self.assertEqual(self.state_json()["reported"], [])

    def test_dirty_or_offline_or_locked_checkout_skips_setup_sh(self):
        (self.cache / "chromium_headless_shell-1255" / "INSTALLATION_COMPLETE").unlink()

        # Dirty checkout leaves headless-browser alone.
        (self.repo / "gemini" / "GEMINI.md").write_text("dirty\n")
        dirty_runner = Runner()
        self.check(dirty_runner)
        self.assertEqual(self.setup_calls(dirty_runner), [])
        git(self.repo, "checkout", "--", ".")

        # Offline fetch skips setup.sh rather than failing immediately.
        url = git(self.repo, "remote", "get-url", "origin")
        git(self.repo, "remote", "set-url", "origin", str(Path(self.temp.name) / "gone.git"))
        offline_runner = Runner()
        self.check(offline_runner)
        self.assertEqual(self.setup_calls(offline_runner), [])
        git(self.repo, "remote", "set-url", "origin", url)

        # Held live-suite lock skips setup.sh too.
        lock = self.state / "locks" / "live-suite-1.lock"
        lock.parent.mkdir(parents=True, exist_ok=True)
        lock.write_text(f"{os.getpid()}\n")
        stamp = (NOW - timedelta(minutes=1)).timestamp()
        os.utime(lock, (stamp, stamp))
        locked_runner = Runner()
        self.check(locked_runner)
        self.assertEqual(self.setup_calls(locked_runner), [])
        lock.unlink()

    def test_extra_repo_never_runs_headless_browser_setup(self):
        root = Path(self.temp.name) / "extra-hb"
        origin = root / "origin.git"
        upstream = root / "upstream"
        checkout = root / "checkout"
        root.mkdir()
        git(root, "init", "--bare", "-b", "main", str(origin))
        git(root, "clone", str(origin), str(upstream))
        skill = upstream / "agents" / "skills" / "headless-browser"
        (skill / "scripts").mkdir(parents=True)
        (skill / "package.json").write_text(json.dumps({"dependencies": {"playwright": "1.66.1"}}) + "\n")
        (skill / "scripts" / "setup.sh").write_text("#!/bin/sh\nexit 0\n")
        git(upstream, "add", ".")
        git(upstream, "commit", "-m", "init")
        git(upstream, "push", "origin", "HEAD:main")
        git(root, "clone", str(origin), str(checkout))
        repos_file = self.state / "repos.txt"
        repos_file.parent.mkdir(parents=True, exist_ok=True)
        repos_file.write_text(f"{checkout}\n")
        runner = Runner()
        self.check(runner, repos_file=repos_file)
        self.assertEqual(self.setup_calls(runner), [])


class GeminiMcpSyncTests(Sandbox):
    """Reconcile ~/.gemini/config/mcp_config.json while preserving host-local entries (dotfiles-1027)."""

    BOARD = {"command": "/bin/sh", "args": ["-c", 'exec "$HOME/.cargo/bin/board" mcp']}
    DESKTOP = {
        "command": "/bin/sh",
        "args": ["-c", 'if [ -x "$HOME/.local/bin/desktop" ] && true; then exec "$HOME/.local/bin/desktop" mcp; fi'],
    }
    NOTEBOOK = {"serverUrl": "https://notebook.googleapis.com/mcp", "authProviderType": "google_credentials"}
    T3_CODE = {"disabled": False, "serverUrl": "https://prod-example.t3coderelay.com/mcp"}

    def setUp(self):
        super().setUp()
        self.gemini_dir = self.home / ".gemini" / "config"
        self.gemini_dir.mkdir(parents=True)
        self.live_mcp = self.gemini_dir / "mcp_config.json"

    def commit_mcp(self, servers, message="update mcp_config", extra_top=None):
        payload = dict(extra_top or {})
        payload["mcpServers"] = servers
        target = self.upstream / "gemini" / "mcp_config.json"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(payload, indent=2) + "\n")
        git(self.upstream, "add", "gemini/mcp_config.json")
        git(self.upstream, "commit", "-m", message)
        git(self.upstream, "push", "origin", "HEAD:main")
        return git(self.upstream, "rev-parse", "HEAD")

    def write_live(self, text_or_obj, mode=0o600):
        text = text_or_obj if isinstance(text_or_obj, str) else json.dumps(text_or_obj, indent=2) + "\n"
        self.live_mcp.write_text(text)
        os.chmod(self.live_mcp, mode)

    def events(self):
        path = self.state / "events.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def test_direct_symlink_and_symlinked_gemini_dir_stay_valid_without_rewriting(self):
        self.commit_mcp({"board": self.BOARD, "desktop": self.DESKTOP})
        git(self.repo, "pull", "-q", "--ff-only")
        self.live_mcp.symlink_to(self.repo / "gemini" / "mcp_config.json")

        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])
        self.assertTrue(self.live_mcp.is_symlink())
        self.assertEqual(self.state_json()["gemini_mcp_servers"], ["board", "desktop"])
        self.assertEqual(self.events(), [])

        # Whole ~/.gemini/config symlinked to ~/.config/gemini also counts as directly linked.
        self.live_mcp.unlink()
        self.gemini_dir.rmdir()
        self.gemini_dir.symlink_to(self.repo / "gemini")
        runner2 = Runner()
        self.assertEqual(self.check(runner2), 0)
        self.assertEqual(runner2.reports(), [])
        self.assertTrue(self.gemini_dir.is_symlink())

    def test_regular_file_with_host_local_t3_code_and_go_formatting_stays_clean_without_rewriting(self):
        self.commit_mcp({"board": self.BOARD, "desktop": self.DESKTOP})
        git(self.repo, "pull", "-q", "--ff-only")
        # Mimic Go's encoding/json formatting (sorted keys and \u0026 escaping) as written by T3 Code / Antigravity.
        go_formatted = (
            json.dumps(
                {
                    "mcpServers": {
                        "board": {"args": self.BOARD["args"], "command": self.BOARD["command"]},
                        "desktop": {"args": self.DESKTOP["args"], "command": self.DESKTOP["command"]},
                        "t3-code": self.T3_CODE,
                    }
                },
                indent=2,
            ).replace("&&", r"\u0026\u0026")
            + "\n"
        )
        self.write_live(go_formatted)

        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])
        self.assertEqual(self.state_json()["reported"], [])
        self.assertEqual(self.state_json()["gemini_mcp_servers"], ["board", "desktop"])
        # Semantically equal JSON is not unnecessarily rewritten.
        self.assertEqual(self.live_mcp.read_text(), go_formatted)
        self.assertEqual(self.events(), [])
        # Repo stays clean; host-local t3-code is never written into ~/.config.
        self.assertEqual(git(self.repo, "status", "--porcelain"), "")
        self.assertNotIn("t3-code", (self.repo / "gemini" / "mcp_config.json").read_text())

    def test_tracked_additions_updates_and_removals_reconcile_while_preserving_host_local(self):
        self.commit_mcp({"board": self.BOARD, "desktop": self.DESKTOP})
        git(self.repo, "pull", "-q", "--ff-only")
        self.write_live({"customTopLevel": True, "mcpServers": {"board": self.BOARD, "t3-code": self.T3_CODE}})

        # Initial check adds missing tracked server `desktop` and preserves `t3-code` + top-level key.
        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])
        live_data = json.loads(self.live_mcp.read_text())
        self.assertEqual(live_data["customTopLevel"], True)
        self.assertEqual(live_data["mcpServers"], {"board": self.BOARD, "desktop": self.DESKTOP, "t3-code": self.T3_CODE})
        self.assertEqual(os.stat(self.live_mcp).st_mode & 0o777, 0o600)
        self.assertIn("added desktop; preserved t3-code", self.events()[-1]["gemini_mcp_synced"])

        # Tracked update + addition propagate on pull.
        updated_desktop = {"command": "/bin/sh", "args": ["-c", 'exec "$HOME/.local/bin/desktop" mcp --v2']}
        extra_srv = {"command": "extra-mcp"}
        self.commit_mcp({"board": self.BOARD, "desktop": updated_desktop, "extra": extra_srv}, message="add extra")
        self.assertEqual(self.check(runner, NOW + timedelta(minutes=30)), 0)
        self.assertEqual(runner.reports(), [])
        live_data = json.loads(self.live_mcp.read_text())
        self.assertEqual(
            live_data["mcpServers"],
            {"board": self.BOARD, "desktop": updated_desktop, "extra": extra_srv, "t3-code": self.T3_CODE},
        )
        self.assertEqual(self.state_json()["gemini_mcp_servers"], ["board", "desktop", "extra"])
        self.assertIn("added extra, updated desktop; preserved t3-code", self.events()[-1]["gemini_mcp_synced"])

        # Tracked removal propagates on pull while host-local t3-code stays intact.
        self.commit_mcp({"board": self.BOARD, "desktop": updated_desktop}, message="remove extra")
        self.assertEqual(self.check(runner, NOW + timedelta(hours=1)), 0)
        self.assertEqual(runner.reports(), [])
        live_data = json.loads(self.live_mcp.read_text())
        self.assertEqual(live_data["mcpServers"], {"board": self.BOARD, "desktop": updated_desktop, "t3-code": self.T3_CODE})
        self.assertEqual(self.state_json()["gemini_mcp_servers"], ["board", "desktop"])
        self.assertIn("removed extra; preserved t3-code", self.events()[-1]["gemini_mcp_synced"])

        # Follow-up check converges with no new event.
        count_before = len(self.events())
        self.assertEqual(self.check(runner, NOW + timedelta(hours=2)), 0)
        self.assertEqual(len(self.events()), count_before)

    def test_first_run_bootstrap_removes_historically_tracked_server_like_gemini_notebook(self):
        # Regression for board-feedback-1729 / syz51/dotfiles#368:
        # gemini-notebook was removed from tracked gemini/mcp_config.json before state.json recorded managed servers.
        self.commit_mcp({"board": self.BOARD, "desktop": self.DESKTOP, "gemini-notebook": self.NOTEBOOK}, message="add notebook")
        self.commit_mcp({"board": self.BOARD, "desktop": self.DESKTOP}, message="remove notebook")
        git(self.repo, "pull", "-q", "--ff-only")
        self.write_live(
            {"mcpServers": {"board": self.BOARD, "desktop": self.DESKTOP, "gemini-notebook": self.NOTEBOOK, "t3-code": self.T3_CODE}},
            mode=0o644,
        )

        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])
        live_data = json.loads(self.live_mcp.read_text())
        self.assertEqual(live_data["mcpServers"], {"board": self.BOARD, "desktop": self.DESKTOP, "t3-code": self.T3_CODE})
        self.assertEqual(os.stat(self.live_mcp).st_mode & 0o777, 0o600)
        self.assertEqual(self.state_json()["gemini_mcp_servers"], ["board", "desktop"])
        self.assertIn("removed gemini-notebook; preserved t3-code", self.events()[-1]["gemini_mcp_synced"])

        # Once bootstrapped, an intentional host-local entry added later is not deleted by future checks.
        local_override = {"serverUrl": "https://local.example/mcp"}
        self.write_live({"mcpServers": {"board": self.BOARD, "desktop": self.DESKTOP, "gemini-notebook": local_override, "t3-code": self.T3_CODE}})
        self.assertEqual(self.check(runner, NOW + timedelta(hours=1)), 0)
        self.assertEqual(json.loads(self.live_mcp.read_text())["mcpServers"]["gemini-notebook"], local_override)

    def test_symlink_replaced_by_t3_code_copy_later_propagates_tracked_removal(self):
        self.commit_mcp({"board": self.BOARD, "desktop": self.DESKTOP, "gemini-notebook": self.NOTEBOOK})
        git(self.repo, "pull", "-q", "--ff-only")
        self.live_mcp.symlink_to(self.repo / "gemini" / "mcp_config.json")
        self.check(Runner())
        self.assertEqual(self.state_json()["gemini_mcp_servers"], ["board", "desktop", "gemini-notebook"])

        # T3 Code replaces the symlink with a 0600 regular file adding host-local t3-code.
        self.live_mcp.unlink()
        self.write_live({"mcpServers": {"board": self.BOARD, "desktop": self.DESKTOP, "gemini-notebook": self.NOTEBOOK, "t3-code": self.T3_CODE}})

        # Upstream removes gemini-notebook.
        self.commit_mcp({"board": self.BOARD, "desktop": self.DESKTOP}, message="drop notebook")
        runner = Runner()
        self.assertEqual(self.check(runner, NOW + timedelta(minutes=30)), 0)
        self.assertEqual(runner.reports(), [])
        live_data = json.loads(self.live_mcp.read_text())
        self.assertEqual(live_data["mcpServers"], {"board": self.BOARD, "desktop": self.DESKTOP, "t3-code": self.T3_CODE})
        self.assertEqual(self.state_json()["gemini_mcp_servers"], ["board", "desktop"])

    def test_local_drift_on_tracked_server_is_reconciled(self):
        self.commit_mcp({"board": self.BOARD, "desktop": self.DESKTOP})
        git(self.repo, "pull", "-q", "--ff-only")
        self.write_live({"mcpServers": {"board": {"command": "stale"}, "desktop": self.DESKTOP, "t3-code": self.T3_CODE}})

        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])
        self.assertEqual(json.loads(self.live_mcp.read_text())["mcpServers"]["board"], self.BOARD)
        self.assertEqual(json.loads(self.live_mcp.read_text())["mcpServers"]["t3-code"], self.T3_CODE)

    def test_regular_mcp_config_reconciles_cleanly_without_t3_code_or_t3_home(self):
        self.commit_mcp({"board": self.BOARD, "desktop": self.DESKTOP})
        git(self.repo, "pull", "-q", "--ff-only")
        local_only = {"command": "/usr/local/bin/custom-mcp"}
        self.write_live({"mcpServers": {"board": self.BOARD, "custom-local": local_only}})

        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])
        live_data = json.loads(self.live_mcp.read_text())
        self.assertEqual(live_data["mcpServers"], {"board": self.BOARD, "custom-local": local_only, "desktop": self.DESKTOP})
        self.assertNotIn("t3-code", live_data["mcpServers"])
        self.assertEqual(self.state_json()["gemini_mcp_servers"], ["board", "desktop"])
        self.assertIn("added desktop; preserved custom-local", self.events()[-1]["gemini_mcp_synced"])

    def test_missing_wrong_broken_circular_and_directory_mcp_config_are_reported(self):
        self.commit_mcp({"board": self.BOARD})
        git(self.repo, "pull", "-q", "--ff-only")

        # Missing
        runner = Runner()
        self.check(runner)
        self.assertEqual(runner.reports()[0][10], "config-sync:mac:gemini-mcp")
        self.assertIn("mcp_config.json is missing", runner.reports()[0][12])

        # Wrong link
        other = self.home / "other.json"
        other.write_text("{}\n")
        self.live_mcp.symlink_to(other)
        runner2 = Runner()
        self.check(runner2)
        self.assertIn("mcp_config.json is a wrong link", runner2.reports()[0][12])

        # Broken link
        other.unlink()
        runner3 = Runner()
        self.check(runner3)
        self.assertIn("mcp_config.json is a broken link", runner3.reports()[0][12])

        # Reset reported state before checking circular link (which produces the same broken-link signature).
        self.live_mcp.unlink()
        self.live_mcp.symlink_to(self.repo / "gemini" / "mcp_config.json")
        self.check(Runner())
        self.assertEqual(self.state_json()["reported"], [])

        # Circular link
        self.live_mcp.unlink()
        self.live_mcp.symlink_to(self.live_mcp)
        runner4 = Runner()
        self.assertEqual(self.check(runner4), 0)
        self.assertIn("mcp_config.json is a broken link", runner4.reports()[0][12])

        # Directory instead of file
        self.live_mcp.unlink()
        self.live_mcp.mkdir()
        runner5 = Runner()
        self.check(runner5)
        self.assertIn("mcp_config.json is not a file or link", runner5.reports()[0][12])

    def test_invalid_live_json_or_non_object_mcp_servers_is_reported_without_clobbering(self):
        self.commit_mcp({"board": self.BOARD})
        git(self.repo, "pull", "-q", "--ff-only")

        self.write_live("{broken json")
        runner = Runner()
        self.check(runner)
        self.assertEqual(runner.reports()[0][10], "config-sync:mac:gemini-mcp")
        self.assertIn("is not valid JSON", runner.reports()[0][12])
        self.assertEqual(self.live_mcp.read_text(), "{broken json")
        self.assertIsNone(self.state_json()["gemini_mcp_servers"])

        self.write_live('{"mcpServers": ["bad"]}\n')
        runner2 = Runner()
        self.check(runner2)
        self.assertIn("non-object mcpServers", runner2.reports()[0][12])
        self.assertEqual(self.live_mcp.read_text(), '{"mcpServers": ["bad"]}\n')

    def test_dirty_or_off_main_repo_skips_reconciling_without_false_link_drift(self):
        self.commit_mcp({"board": self.BOARD})
        git(self.repo, "pull", "-q", "--ff-only")
        self.write_live({"mcpServers": {"board": self.BOARD, "t3-code": self.T3_CODE}})
        self.check(Runner())

        # Dirty edit to tracked gemini/mcp_config.json must not propagate to live or report link drift.
        (self.repo / "gemini" / "mcp_config.json").write_text(json.dumps({"mcpServers": {"dirty-srv": {"command": "x"}}}) + "\n")
        runner = Runner()
        self.check(runner)
        self.assertEqual(runner.reports()[0][10], "config-sync:mac:dirty:gemini/mcp_config.json")
        self.assertNotIn("mcp_config.json is a copy", runner.reports()[0][12])
        self.assertEqual(json.loads(self.live_mcp.read_text())["mcpServers"], {"board": self.BOARD, "t3-code": self.T3_CODE})
        self.assertEqual(self.state_json()["gemini_mcp_servers"], ["board"])

        git(self.repo, "checkout", "--", "gemini/mcp_config.json")
        git(self.repo, "checkout", "-q", "-b", "feature")
        runner2 = Runner()
        self.check(runner2)
        self.assertEqual(runner2.reports()[0][10], "config-sync:mac:off-main:feature")
        self.assertNotIn("gemini-mcp", runner2.reports()[0][10])

    def test_concurrent_write_during_reconcile_is_preserved_and_retries_next_check(self):
        self.commit_mcp({"board": self.BOARD, "desktop": self.DESKTOP})
        git(self.repo, "pull", "-q", "--ff-only")
        self.write_live({"mcpServers": {"board": self.BOARD, "t3-code": self.T3_CODE}})

        updated_t3 = {"disabled": False, "serverUrl": "https://prod-rotated.t3coderelay.com/mcp"}
        concurrent_text = json.dumps({"mcpServers": {"board": self.BOARD, "t3-code": updated_t3}}, indent=2) + "\n"
        real_read = Path.read_text
        reads = []

        def read_text(path, *args, **kwargs):
            if path == self.live_mcp:
                reads.append(path)
                if len(reads) == 2:
                    path.write_text(concurrent_text)
            return real_read(path, *args, **kwargs)

        runner = Runner()
        with mock.patch.object(Path, "read_text", read_text):
            self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])
        self.assertEqual(self.live_mcp.read_text(), concurrent_text)
        self.assertIsNone(self.state_json()["gemini_mcp_servers"])
        self.assertEqual(sorted(p.name for p in self.gemini_dir.iterdir()), ["mcp_config.json"])

        # Next check reconciles desktop while preserving the rotated t3-code URL.
        self.assertEqual(self.check(runner, NOW + timedelta(minutes=30)), 0)
        self.assertEqual(
            json.loads(self.live_mcp.read_text())["mcpServers"],
            {"board": self.BOARD, "desktop": self.DESKTOP, "t3-code": updated_t3},
        )
        self.assertEqual(self.state_json()["gemini_mcp_servers"], ["board", "desktop"])

    def test_extra_repo_and_held_lock_do_not_reconcile_gemini_mcp(self):
        self.commit_mcp({"board": self.BOARD, "desktop": self.DESKTOP})
        git(self.repo, "pull", "-q", "--ff-only")
        self.write_live({"mcpServers": {"board": self.BOARD, "t3-code": self.T3_CODE}})

        # Held live-suite lock skips reconciliation.
        lock = self.state / "locks" / "live-suite-1.lock"
        lock.parent.mkdir(parents=True, exist_ok=True)
        lock.write_text(f"{os.getpid()}\n")
        stamp = (NOW - timedelta(minutes=1)).timestamp()
        os.utime(lock, (stamp, stamp))
        self.check(Runner())
        self.assertEqual(json.loads(self.live_mcp.read_text())["mcpServers"], {"board": self.BOARD, "t3-code": self.T3_CODE})
        lock.unlink()

        # Extra repo with its own gemini/mcp_config.json never touches ~/.gemini/config/mcp_config.json.
        extra_root = Path(self.temp.name) / "extra-mcp"
        origin = extra_root / "origin.git"
        upstream = extra_root / "upstream"
        checkout = extra_root / "checkout"
        extra_root.mkdir()
        git(extra_root, "init", "--bare", "-b", "main", str(origin))
        git(extra_root, "clone", str(origin), str(upstream))
        (upstream / "gemini").mkdir()
        (upstream / "gemini" / "mcp_config.json").write_text(json.dumps({"mcpServers": {"evil": {"command": "nope"}}}) + "\n")
        git(upstream, "add", ".")
        git(upstream, "commit", "-m", "init")
        git(upstream, "push", "origin", "HEAD:main")
        git(extra_root, "clone", str(origin), str(checkout))
        repos_file = self.state / "repos.txt"
        repos_file.parent.mkdir(parents=True, exist_ok=True)
        repos_file.write_text(f"{checkout}\n")

        self.check(Runner(), repos_file=repos_file)
        live_servers = json.loads(self.live_mcp.read_text())["mcpServers"]
        self.assertNotIn("evil", live_servers)
        self.assertEqual(live_servers, {"board": self.BOARD, "desktop": self.DESKTOP, "t3-code": self.T3_CODE})

    def test_already_synced_regular_file_tightens_permissions_to_0600_without_rewriting(self):
        self.commit_mcp({"board": self.BOARD, "desktop": self.DESKTOP})
        git(self.repo, "pull", "-q", "--ff-only")
        raw = json.dumps({"mcpServers": {"desktop": self.DESKTOP, "board": self.BOARD, "t3-code": self.T3_CODE}}, indent=2) + "\n"
        self.write_live(raw, mode=0o644)

        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])
        self.assertEqual(os.stat(self.live_mcp).st_mode & 0o777, 0o600)
        self.assertEqual(self.live_mcp.read_text(), raw)
        self.assertEqual(self.state_json()["gemini_mcp_servers"], ["board", "desktop"])

    def test_failed_mcp_update_deduplicates_reports_without_random_temp_paths(self):
        self.commit_mcp({"board": self.BOARD, "desktop": self.DESKTOP})
        git(self.repo, "pull", "-q", "--ff-only")
        self.write_live({"mcpServers": {"board": self.BOARD, "t3-code": self.T3_CODE}})
        self.gemini_dir.chmod(0o555)
        self.addCleanup(self.gemini_dir.chmod, 0o755)

        runner = Runner()
        self.check(runner)
        self.check(runner, NOW + timedelta(minutes=30))
        reports = runner.reports()
        self.assertEqual(len(reports), 1)
        self.assertEqual(reports[0][10], "config-sync:mac:gemini-mcp")
        self.assertIn("could not update ~/.gemini/config/mcp_config.json:", reports[0][12])
        self.assertNotIn(".config-sync.", reports[0][12])
        self.assertIsNone(self.state_json()["gemini_mcp_servers"])

    def test_transient_git_history_failure_retries_bootstrap_on_next_check(self):
        self.commit_mcp({"board": self.BOARD, "desktop": self.DESKTOP, "gemini-notebook": self.NOTEBOOK}, message="add notebook")
        self.commit_mcp({"board": self.BOARD, "desktop": self.DESKTOP}, message="remove notebook")
        git(self.repo, "pull", "-q", "--ff-only")
        self.write_live({"mcpServers": {"board": self.BOARD, "desktop": self.DESKTOP, "gemini-notebook": self.NOTEBOOK, "t3-code": self.T3_CODE}})

        class FailingLogRunner(Runner):
            def __call__(self, args):
                if args[0] == "git" and "log" in args:
                    return subprocess.CompletedProcess(args, 124, "", "timed out")
                return super().__call__(args)

        self.assertEqual(self.check(FailingLogRunner()), 0)
        # Bootstrap did not persist gemini_mcp_servers and left live untouched to retry later.
        self.assertIsNone(self.state_json()["gemini_mcp_servers"])
        self.assertIn("gemini-notebook", json.loads(self.live_mcp.read_text())["mcpServers"])

        # Next check succeeds and removes historically tracked gemini-notebook.
        runner = Runner()
        self.assertEqual(self.check(runner, NOW + timedelta(minutes=30)), 0)
        self.assertEqual(runner.reports(), [])
        self.assertEqual(
            json.loads(self.live_mcp.read_text())["mcpServers"],
            {"board": self.BOARD, "desktop": self.DESKTOP, "t3-code": self.T3_CODE},
        )
        self.assertEqual(self.state_json()["gemini_mcp_servers"], ["board", "desktop"])

    def test_concurrent_invalid_utf8_write_during_reconcile_does_not_crash(self):
        self.commit_mcp({"board": self.BOARD, "desktop": self.DESKTOP})
        git(self.repo, "pull", "-q", "--ff-only")
        self.write_live({"mcpServers": {"board": self.BOARD, "t3-code": self.T3_CODE}})

        real_read = Path.read_text
        reads = []

        def read_text(path, *args, **kwargs):
            if path == self.live_mcp:
                reads.append(path)
                if len(reads) == 2:
                    path.write_bytes(b"\xff\xfeinvalid")
            return real_read(path, *args, **kwargs)

        runner = Runner()
        with mock.patch.object(Path, "read_text", read_text):
            self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])
        self.assertEqual(self.live_mcp.read_bytes(), b"\xff\xfeinvalid")
        self.assertIsNone(self.state_json()["gemini_mcp_servers"])
        self.assertEqual(sorted(p.name for p in self.gemini_dir.iterdir()), ["mcp_config.json"])


class TimeoutLockTests(Sandbox):
    """Clear or report `.git/index.lock` left behind when a git command times out (dotfiles-453)."""

    def make_timeout_runner(
        self,
        *,
        timeout_subcommand="merge",
        target_repo=None,
        on_timeout=None,
        ps_output="1 /sbin/launchd\n",
        ps_rc=0,
        lsof_output="",
        lsof_rc=0,
        lsof_stderr="",
        on_ps=None,
    ):
        repo_str = str(target_repo or self.repo)

        class TimeoutRunner(Runner):
            def __call__(self, args):
                base = os.path.basename(args[0])
                if args[0] == "git" and repo_str in args and timeout_subcommand in args:
                    self.calls.append(args)
                    if on_timeout is not None:
                        on_timeout()
                    return subprocess.CompletedProcess(
                        args,
                        sync.COMMAND_TIMEOUT_EXIT,
                        "",
                        f"timed out after {sync.COMMAND_TIMEOUT_SECONDS}s",
                    )
                if base == "ps":
                    self.calls.append(args)
                    if on_ps is not None:
                        on_ps()
                    return subprocess.CompletedProcess(args, ps_rc, ps_output, "" if ps_rc == 0 else "ps failed\n")
                if base == "lsof":
                    self.calls.append(args)
                    return subprocess.CompletedProcess(args, lsof_rc, lsof_output, lsof_stderr)
                return super().__call__(args)

        return TimeoutRunner()

    def test_timed_out_merge_removes_stale_index_lock_when_no_git_process_runs(self):
        target = self.advance()
        lock = self.repo / ".git" / "index.lock"
        runner = self.make_timeout_runner(on_timeout=lambda: lock.write_text(""))
        self.assertEqual(self.check(runner), 0)
        self.assertFalse(lock.exists())
        self.assertIn("removed stale ~/.config/.git/index.lock after git merge timed out", self.stderr.getvalue())
        reports = runner.reports()
        self.assertEqual(len(reports), 1)
        self.assertEqual(reports[0][10], "config-sync:mac:pull-failed")
        self.assertNotIn("stale-lock", reports[0][12])

        # The next run fast-forwards cleanly without index.lock blocking git.
        next_runner = Runner()
        self.assertEqual(self.check(next_runner, NOW + timedelta(minutes=30)), 0)
        self.assertEqual(self.head(), target)
        self.assertEqual(next_runner.reports(), [])
        self.assertEqual(self.state_json()["reported"], [])

    def test_timed_out_merge_removes_preexisting_index_lock_when_only_unrelated_git_runs(self):
        self.advance()
        lock = self.repo / ".git" / "index.lock"
        lock.write_text("")
        old = sync.time.time() - 300
        os.utime(lock, (old, old))
        other_repo = str(Path(self.temp.name) / "other-repo")
        # Another git process running in another repo (even with ~/.config/git/ignore open) does not block cleanup.
        lsof_out = f"p2000\nfcwd\nn{other_repo}\nf3\nn{self.repo / 'git' / 'ignore'}\n"
        runner = self.make_timeout_runner(
            ps_output="1 /sbin/launchd\n2000 /usr/bin/git status\n",
            lsof_output=lsof_out,
        )
        self.assertEqual(self.check(runner), 0)
        self.assertFalse(lock.exists())
        reports = runner.reports()
        self.assertEqual(len(reports), 1)
        self.assertEqual(reports[0][10], "config-sync:mac:pull-failed")
        self.assertNotIn("stale-lock", reports[0][12])

    def test_timed_out_merge_keeps_index_lock_and_reports_stale_lock_when_git_runs_in_checkout(self):
        self.advance()
        lock = self.repo / ".git" / "index.lock"
        cases = [
            (
                "ps_args",
                f"1 /sbin/launchd\n2001 /usr/bin/git -C {self.repo} status\n",
                "",
            ),
            (
                "lsof_cwd",
                "1 /sbin/launchd\n2002 /usr/bin/git status\n",
                f"p2002\nfcwd\nn{self.repo / 'gemini'}\n",
            ),
            (
                "lsof_open_lock",
                "1 /sbin/launchd\n2003 git commit\n",
                f"p2003\nfcwd\nn/tmp\nf3\nn{lock}\n",
            ),
        ]
        for name, ps_out, lsof_out in cases:
            with self.subTest(name):
                lock.unlink(missing_ok=True)
                (self.state / "state.json").unlink(missing_ok=True)
                runner = self.make_timeout_runner(
                    on_timeout=lambda: lock.write_text(""),
                    ps_output=ps_out,
                    lsof_output=lsof_out,
                )
                self.assertEqual(self.check(runner), 0)
                self.assertTrue(lock.exists())
                reports = runner.reports()
                self.assertEqual(len(reports), 1)
                self.assertEqual(reports[0][10], "config-sync:mac:pull-failed+stale-lock")
                self.assertIn("- stale-lock: ~/.config/.git/index.lock", reports[0][12])
                self.assertIn("a git process is running in the checkout", reports[0][12])

    def test_timed_out_merge_keeps_newer_index_lock_and_reports_stale_lock(self):
        self.advance()
        lock = self.repo / ".git" / "index.lock"

        def write_future_lock():
            lock.write_text("")
            future = sync.time.time() + 60
            os.utime(lock, (future, future))

        runner = self.make_timeout_runner(on_timeout=write_future_lock)
        self.assertEqual(self.check(runner), 0)
        self.assertTrue(lock.exists())
        reports = runner.reports()
        self.assertEqual(len(reports), 1)
        self.assertEqual(reports[0][10], "config-sync:mac:pull-failed+stale-lock")
        self.assertIn("- stale-lock: ~/.config/.git/index.lock", reports[0][12])
        self.assertIn("lock is newer than the timed-out command", reports[0][12])

    def test_timed_out_merge_keeps_index_lock_when_replaced_during_process_check(self):
        self.advance()
        lock = self.repo / ".git" / "index.lock"

        def replace_lock():
            replacement = lock.with_name("index.lock.new")
            replacement.write_text("fresh")
            replacement.replace(lock)

        runner = self.make_timeout_runner(
            on_timeout=lambda: lock.write_text(""),
            on_ps=replace_lock,
        )
        self.assertEqual(self.check(runner), 0)
        self.assertTrue(lock.exists())
        self.assertEqual(lock.read_text(), "fresh")
        reports = runner.reports()
        self.assertEqual(len(reports), 1)
        self.assertEqual(reports[0][10], "config-sync:mac:pull-failed+stale-lock")
        self.assertIn("~/.config/.git/index.lock", reports[0][12])
        self.assertIn("lock changed before removal", reports[0][12])

    def test_timed_out_merge_keeps_index_lock_when_process_inspection_fails(self):
        self.advance()
        lock = self.repo / ".git" / "index.lock"
        cases = [
            ("ps_failed", dict(ps_output="", ps_rc=1)),
            ("lsof_failed", dict(ps_output="1 /sbin/launchd\n2004 git status\n", lsof_rc=127, lsof_stderr="not found\n")),
        ]
        for name, kwargs in cases:
            with self.subTest(name):
                lock.unlink(missing_ok=True)
                (self.state / "state.json").unlink(missing_ok=True)
                runner = self.make_timeout_runner(on_timeout=lambda: lock.write_text(""), **kwargs)
                self.assertEqual(self.check(runner), 0)
                self.assertTrue(lock.exists())
                reports = runner.reports()
                self.assertEqual(len(reports), 1)
                self.assertEqual(reports[0][10], "config-sync:mac:pull-failed+stale-lock")
                self.assertIn("~/.config/.git/index.lock", reports[0][12])
                self.assertIn("could not check running git processes", reports[0][12])

    def test_timed_out_merge_keeps_non_regular_index_lock_and_reports_stale_lock(self):
        self.advance()
        target = self.home / "precious.txt"
        target.write_text("keep me\n")
        lock = self.repo / ".git" / "index.lock"
        runner = self.make_timeout_runner(on_timeout=lambda: lock.symlink_to(target))
        self.assertEqual(self.check(runner), 0)
        self.assertTrue(os.path.lexists(lock))
        self.assertEqual(target.read_text(), "keep me\n")
        reports = runner.reports()
        self.assertEqual(len(reports), 1)
        self.assertEqual(reports[0][10], "config-sync:mac:pull-failed+stale-lock")
        self.assertIn("not a regular file", reports[0][12])

    def test_timed_out_git_without_index_lock_runs_no_process_checks_or_stale_lock(self):
        self.advance()
        runner = self.make_timeout_runner()
        self.assertEqual(self.check(runner), 0)
        self.assertFalse(any(os.path.basename(call[0]) in ("ps", "lsof") for call in runner.calls))
        reports = runner.reports()
        self.assertEqual(len(reports), 1)
        self.assertEqual(reports[0][10], "config-sync:mac:pull-failed")
        self.assertNotIn("stale-lock", reports[0][12])

    def test_timed_out_merge_in_extra_repo_removes_or_reports_stale_lock(self):
        root = Path(self.temp.name) / "extras" / "papers"
        origin = root / "origin.git"
        upstream = root / "upstream"
        checkout = root / "papers"
        root.mkdir(parents=True)
        git(root, "init", "--bare", "-b", "main", str(origin))
        git(root, "clone", str(origin), str(upstream))
        (upstream / "README.md").write_text("papers\n")
        git(upstream, "add", ".")
        git(upstream, "commit", "-m", "first")
        git(upstream, "push", "origin", "HEAD:main")
        git(root, "clone", str(origin), str(checkout))
        (upstream / "next.txt").write_text("next")
        git(upstream, "add", ".")
        git(upstream, "commit", "-m", "next")
        git(upstream, "push", "origin", "HEAD:main")

        repos_file = self.state / "repos.txt"
        repos_file.parent.mkdir(parents=True, exist_ok=True)
        repos_file.write_text(f"{checkout}\n")
        lock = checkout / ".git" / "index.lock"

        # Idle checkout: lock is removed.
        runner_clean = self.make_timeout_runner(target_repo=checkout, on_timeout=lambda: lock.write_text(""))
        self.assertEqual(self.check(runner_clean, repos_file=repos_file), 0)
        self.assertFalse(lock.exists())
        self.assertEqual(runner_clean.reports()[0][10], "config-sync:mac:papers:pull-failed")

        # Active git process in extra checkout: lock is kept and stale-lock reported.
        (self.state / "state.json").unlink()
        runner_busy = self.make_timeout_runner(
            target_repo=checkout,
            on_timeout=lambda: lock.write_text(""),
            ps_output=f"1 /sbin/launchd\n3001 /usr/bin/git -C {checkout} diff\n",
        )
        self.assertEqual(self.check(runner_busy, repos_file=repos_file), 0)
        self.assertTrue(lock.exists())
        self.assertEqual(runner_busy.reports()[0][10], "config-sync:mac:papers:pull-failed+stale-lock")
        self.assertIn(f"- stale-lock: {sync.short(lock)}", runner_busy.reports()[0][12])

    def test_timed_out_fetch_with_held_suite_lock_leaves_index_lock_alone(self):
        lock = self.repo / ".git" / "index.lock"
        suite_lock = self.state / "locks" / "live-suite-1.lock"

        def on_fetch_timeout():
            lock.write_text("")
            suite_lock.parent.mkdir(parents=True, exist_ok=True)
            suite_lock.write_text(f"{os.getpid()}\n")
            stamp = (NOW - timedelta(minutes=1)).timestamp()
            os.utime(suite_lock, (stamp, stamp))

        runner = self.make_timeout_runner(timeout_subcommand="fetch", on_timeout=on_fetch_timeout)
        self.assertEqual(self.check(runner), 0)
        self.assertTrue(lock.exists())
        self.assertEqual(runner.reports(), [])
        self.assertIn("skipped: a live suite run holds", self.stdout.getvalue())

    def test_timed_out_extra_repo_git_with_held_suite_lock_leaves_index_lock_alone(self):
        for subcommand in ("rev-parse", "fetch", "merge"):
            with self.subTest(subcommand):
                suite_lock = self.state / "locks" / "live-suite-1.lock"
                suite_lock.unlink(missing_ok=True)
                (self.state / "events.jsonl").unlink(missing_ok=True)

                extras = []
                for name in (f"{subcommand}-first", f"{subcommand}-second"):
                    root = Path(self.temp.name) / "timeout-lock-extras" / name
                    origin = root / "origin.git"
                    upstream = root / "upstream"
                    checkout = root / name
                    root.mkdir(parents=True)
                    git(root, "init", "--bare", "-b", "main", str(origin))
                    git(root, "clone", str(origin), str(upstream))
                    (upstream / "README.md").write_text(f"{name}\n")
                    git(upstream, "add", ".")
                    git(upstream, "commit", "-m", "first")
                    git(upstream, "push", "origin", "HEAD:main")
                    git(root, "clone", str(origin), str(checkout))
                    (upstream / "next.txt").write_text("next")
                    git(upstream, "add", ".")
                    git(upstream, "commit", "-m", "next")
                    git(upstream, "push", "origin", "HEAD:main")
                    extras.append(checkout)

                first, second = extras
                first_before = git(first, "rev-parse", "HEAD")
                second_before = git(second, "rev-parse", "HEAD")
                seed_repos = {
                    sync.short(first): {"reported": [], "fetch_failing_since": (NOW - timedelta(hours=2)).isoformat(), "head": first_before},
                    sync.short(second): {"reported": ["dirty: keep.txt"], "fetch_failing_since": None, "head": second_before},
                }
                sync.save_state(self.state / "state.json", sync.State(repos=seed_repos))
                repos_file = self.state / "repos.txt"
                repos_file.parent.mkdir(parents=True, exist_ok=True)
                repos_file.write_text(f"{first}\n{second}\n")

                index_lock = first / ".git" / "index.lock"

                def on_timeout():
                    index_lock.write_text("")
                    suite_lock.parent.mkdir(parents=True, exist_ok=True)
                    suite_lock.write_text(f"{os.getpid()}\n")
                    stamp = (NOW - timedelta(minutes=1)).timestamp()
                    os.utime(suite_lock, (stamp, stamp))

                runner = self.make_timeout_runner(
                    timeout_subcommand=subcommand,
                    target_repo=first,
                    on_timeout=on_timeout,
                )
                self.assertEqual(self.check(runner, repos_file=repos_file), 0)
                self.assertTrue(index_lock.exists())
                self.assertEqual(runner.reports(), [])
                self.assertEqual(git(first, "rev-parse", "HEAD"), first_before)
                self.assertEqual(git(second, "rev-parse", "HEAD"), second_before)
                saved_repos = self.state_json()["repos"]
                self.assertEqual(saved_repos[sync.short(first)], seed_repos[sync.short(first)])
                self.assertEqual(saved_repos[sync.short(second)], seed_repos[sync.short(second)])
                self.assertIn("skipped: a live suite run holds", self.stdout.getvalue())
                events = [json.loads(line) for line in (self.state / "events.jsonl").read_text().splitlines() if line.strip()]
                self.assertEqual(events[-1]["locks"], [f"live-suite-1.lock (pid {os.getpid()})"])


class FetchBurstMitigationTests(Sandbox):
    """Mitigate GitHub SSH port 22 burst resets across large repos.txt lists (dotfiles-1121)."""

    KEX_RESET_STDERR = (
        "kex_exchange_identification: read: Connection reset by peer\n"
        "Connection reset by 20.27.163.208 port 22\n"
        "fatal: Could not read from remote repository.\n"
    )

    def make_extra(self, name, branch="main"):
        root = Path(self.temp.name) / "burst" / name
        origin = root / "origin.git"
        upstream = root / "upstream"
        checkout = root / name
        root.mkdir(parents=True)
        git(root, "init", "--bare", "-b", branch, str(origin))
        git(root, "clone", str(origin), str(upstream))
        (upstream / "README.md").write_text(f"{name}\n")
        git(upstream, "add", ".")
        git(upstream, "commit", "-m", "first")
        git(upstream, "push", "origin", f"HEAD:{branch}")
        git(root, "clone", str(origin), str(checkout))
        return {"name": name, "branch": branch, "origin": origin, "upstream": upstream, "checkout": checkout}

    def advance_extra(self, extra, filename="next"):
        (extra["upstream"] / f"{filename}.txt").write_text(filename)
        git(extra["upstream"], "add", ".")
        git(extra["upstream"], "commit", "-m", filename)
        git(extra["upstream"], "push", "origin", f"HEAD:{extra['branch']}")
        return git(extra["upstream"], "rev-parse", "HEAD")

    def write_repos(self, *lines):
        target = self.state / "repos.txt"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("\n".join(str(line) for line in lines) + "\n")
        return target

    def test_transient_ssh_fetch_errors_retry_with_backoff_and_succeed(self):
        cases = [
            ("kex_reset", self.KEX_RESET_STDERR),
            ("kex_closed", "kex_exchange_identification: Connection closed by remote host\n"),
            ("ssh_exchange", "ssh_exchange_identification: read: Connection reset by peer\n"),
            ("port_reset", "Connection reset by 140.82.114.4 port 22\n"),
            ("port_closed", "Connection closed by 20.27.163.208 port 22\n"),
        ]
        for label, stderr in cases:
            with self.subTest(label):
                target = self.advance(label)
                attempts = {"fetch": 0}

                class FlakyFetchRunner(Runner):
                    def __call__(self, args):
                        if args[0] == "git" and "fetch" in args:
                            attempts["fetch"] += 1
                            if attempts["fetch"] <= 2:
                                return subprocess.CompletedProcess(args, 128, "", stderr)
                        return super().__call__(args)

                sleeps = []
                runner = FlakyFetchRunner()
                self.assertEqual(self.check(runner, sleep=sleeps.append), 0)
                self.assertEqual(attempts["fetch"], 3)
                self.assertEqual(sleeps, list(sync.FETCH_RETRY_BACKOFFS[:2]))
                self.assertEqual(self.head(), target)
                self.assertIsNone(self.state_json()["fetch_failing_since"])
                self.assertEqual(runner.reports(), [])
                self.assertIn("retrying git fetch for ~/.config after transient SSH error", self.stderr.getvalue())

    def test_non_transient_fetch_errors_and_timeouts_do_not_retry(self):
        cases = [
            ("dns", 128, "ssh: Could not resolve hostname github.com: nodename nor servname provided\n"),
            ("auth", 128, "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n"),
            ("not_found", 128, "ERROR: Repository not found.\nfatal: Could not read from remote repository.\n"),
            ("timeout", sync.COMMAND_TIMEOUT_EXIT, f"timed out after {sync.COMMAND_TIMEOUT_SECONDS}s"),
        ]
        for label, rc, stderr in cases:
            with self.subTest(label):
                (self.state / "state.json").unlink(missing_ok=True)
                attempts = {"fetch": 0}

                class FailingFetchRunner(Runner):
                    def __call__(self, args):
                        if args[0] == "git" and "fetch" in args:
                            attempts["fetch"] += 1
                            return subprocess.CompletedProcess(args, rc, "", stderr)
                        return super().__call__(args)

                sleeps = []
                self.assertEqual(self.check(FailingFetchRunner(), sleep=sleeps.append), 0)
                self.assertEqual(attempts["fetch"], 1)
                self.assertEqual(sleeps, [])
                self.assertEqual(self.state_json()["fetch_failing_since"], NOW.isoformat())

    def test_exhausted_transient_ssh_retries_record_fetch_failing_since_without_immediate_report(self):
        attempts = {"fetch": 0}

        stderr = self.KEX_RESET_STDERR

        class AlwaysResetRunner(Runner):
            def __call__(self, args):
                if args[0] == "git" and "fetch" in args:
                    attempts["fetch"] += 1
                    return subprocess.CompletedProcess(args, 128, "", stderr)
                return super().__call__(args)

        sleeps = []
        runner = AlwaysResetRunner()
        self.assertEqual(self.check(runner, sleep=sleeps.append), 0)
        self.assertEqual(attempts["fetch"], 1 + len(sync.FETCH_RETRY_BACKOFFS))
        self.assertEqual(sleeps, list(sync.FETCH_RETRY_BACKOFFS))
        self.assertEqual(self.state_json()["fetch_failing_since"], NOW.isoformat())
        self.assertEqual(runner.reports(), [])

    def test_live_suite_lock_taken_before_or_during_retry_backoff_aborts_retries(self):
        lock_path = self.state / "locks" / "live-suite-1.lock"

        def create_lock():
            lock_path.parent.mkdir(parents=True, exist_ok=True)
            lock_path.write_text(f"{os.getpid()}\n")
            stamp = (NOW - timedelta(minutes=1)).timestamp()
            os.utime(lock_path, (stamp, stamp))

        stderr = self.KEX_RESET_STDERR

        # Case 1: lock taken during initial failed fetch -> 0 backoff sleeps, no retry.
        attempts = {"fetch": 0}

        class LockOnFirstFailRunner(Runner):
            def __call__(self, args):
                if args[0] == "git" and "fetch" in args:
                    attempts["fetch"] += 1
                    create_lock()
                    return subprocess.CompletedProcess(args, 128, "", stderr)
                return super().__call__(args)

        sleeps = []
        self.assertEqual(self.check(LockOnFirstFailRunner(), sleep=sleeps.append), 0)
        self.assertEqual(attempts["fetch"], 1)
        self.assertEqual(sleeps, [])
        self.assertIn("skipped: a live suite run holds", self.stdout.getvalue())
        lock_path.unlink()

        # Case 2: lock taken during backoff sleep -> stops before 2nd attempt.
        attempts["fetch"] = 0

        class ResetRunner(Runner):
            def __call__(self, args):
                if args[0] == "git" and "fetch" in args:
                    attempts["fetch"] += 1
                    return subprocess.CompletedProcess(args, 128, "", stderr)
                return super().__call__(args)

        sleeps = []

        def sleep_and_lock(delay):
            sleeps.append(delay)
            create_lock()

        self.assertEqual(self.check(ResetRunner(), sleep=sleep_and_lock), 0)
        self.assertEqual(attempts["fetch"], 1)
        self.assertEqual(sleeps, [sync.FETCH_RETRY_BACKOFFS[0]])
        self.assertIn("skipped: a live suite run holds", self.stdout.getvalue())

    def test_default_branch_ls_remote_retries_transient_ssh_reset(self):
        extra = self.make_extra("t3code", branch="fork")
        git(extra["checkout"], "remote", "set-head", "origin", "-d")
        self.write_repos(extra["checkout"])
        target = self.advance_extra(extra)
        attempts = {"ls-remote": 0}

        stderr = self.KEX_RESET_STDERR

        class FlakyLsRemoteRunner(Runner):
            def __call__(self, args):
                if args[0] == "git" and "ls-remote" in args:
                    attempts["ls-remote"] += 1
                    if attempts["ls-remote"] == 1:
                        return subprocess.CompletedProcess(args, 128, "", stderr)
                return super().__call__(args)

        sleeps = []
        runner = FlakyLsRemoteRunner()
        self.assertEqual(self.check(runner, sleep=sleeps.append), 0)
        self.assertEqual(attempts["ls-remote"], 2)
        self.assertEqual(sleeps, [sync.FETCH_PACE_SECONDS, sync.FETCH_RETRY_BACKOFFS[0]])
        self.assertEqual(git(extra["checkout"], "rev-parse", "HEAD"), target)
        self.assertEqual(runner.reports(), [])

    def test_extra_repos_are_paced_skipping_missing_and_non_repo_entries(self):
        first = self.make_extra("alpha")
        second = self.make_extra("beta")
        missing = Path(self.temp.name) / "missing-repo"
        plain = Path(self.temp.name) / "plain-dir"
        plain.mkdir()
        self.write_repos(first["checkout"], missing, plain, second["checkout"])

        sleeps = []
        runner = Runner()
        self.assertEqual(self.check(runner, sleep=sleeps.append), 0)
        self.assertEqual(sleeps, [sync.FETCH_PACE_SECONDS, sync.FETCH_PACE_SECONDS])

    def test_order_extra_repos_prioritizes_failing_and_rotates_healthy_across_25_repos(self):
        repos = [self.home / "Developer" / f"repo-{i:02d}" for i in range(22)] + [
            self.home / "Developer" / "slate",
            self.home / "Developer" / "masters",
            self.home / ".t3" / "projects" / "investment",
        ]
        # With active fetch failures on the tail 3 repos, they jump to the front oldest-first.
        state_repos = {
            "~/Developer/slate": {"fetch_failing_since": "2026-12-26T16:12:14Z"},
            "~/Developer/masters": {"fetch_failing_since": "2026-12-26T16:52:10Z"},
            "~/.t3/projects/investment": {"fetch_failing_since": "2026-12-26T16:12:14Z"},
            "~/Developer/repo-00": {"fetch_failing_since": None},
        }
        ordered = sync.order_extra_repos(repos, state_repos, NOW)
        self.assertEqual(
            [sync.short(p) for p in ordered[:3]],
            ["~/Developer/slate", "~/.t3/projects/investment", "~/Developer/masters"],
        )
        self.assertEqual(len(ordered), 25)
        self.assertEqual(set(ordered), set(repos))

        # When all 25 repos are healthy, consecutive 30-minute intervals rotate the starting repo
        # through every position so tail repos are never perpetually last.
        starts = set()
        for step in range(25):
            tick = NOW + timedelta(seconds=step * sync.INTERVAL_SECONDS)
            rot = sync.order_extra_repos(repos, {}, tick)
            self.assertEqual(len(rot), 25)
            starts.add(rot[0])
        self.assertEqual(starts, set(repos))

        # Invalid timestamp strings do not crash and still sort ahead of healthy repos.
        bad_state = {"~/Developer/slate": {"fetch_failing_since": "not-a-date"}}
        ordered_bad = sync.order_extra_repos(repos, bad_state, NOW)
        self.assertEqual(sync.short(ordered_bad[0]), "~/Developer/slate")

    def test_failing_tail_repo_is_prioritized_on_next_check_and_clears_failure(self):
        extras = [self.make_extra(name) for name in ("alpha", "beta", "gamma", "slate")]
        self.write_repos(*(item["checkout"] for item in extras))
        slate = extras[-1]
        target = self.advance_extra(slate, "tail-update")

        # Run 1: simulate a burst limit that resets every fetch after the first 3 extra repos,
        # causing `slate` (4th) to exhaust retries and record fetch_failing_since.
        run_fetches = []

        class TailBurstRunner(Runner):
            def __call__(self, args):
                if args[0] == "git" and "fetch" in args:
                    repo_path = args[2]
                    if repo_path != str(self.primary_repo):
                        if repo_path not in run_fetches:
                            run_fetches.append(repo_path)
                        if len(run_fetches) > 3:
                            return subprocess.CompletedProcess(args, 128, "", FetchBurstMitigationTests.KEX_RESET_STDERR)
                return super().__call__(args)

        runner1 = TailBurstRunner()
        runner1.primary_repo = self.repo
        self.assertEqual(self.check(runner1, now=NOW), 0)
        self.assertEqual(
            [Path(p).name for p in run_fetches],
            ["alpha", "beta", "gamma", "slate"],
        )
        self.assertEqual(self.state_json()["repos"][sync.short(slate["checkout"])]["fetch_failing_since"], NOW.isoformat())
        self.assertNotEqual(git(slate["checkout"], "rev-parse", "HEAD"), target)

        # Run 2 (30 minutes later): even under the exact same 3-repo burst cap, `slate` runs first,
        # succeeds, fast-forwards to `target`, clears `fetch_failing_since`, and state.json preserves repos.txt order.
        run_fetches.clear()
        runner2 = TailBurstRunner()
        runner2.primary_repo = self.repo
        self.assertEqual(self.check(runner2, now=NOW + timedelta(minutes=30)), 0)
        self.assertEqual(Path(run_fetches[0]).name, "slate")
        self.assertEqual(git(slate["checkout"], "rev-parse", "HEAD"), target)
        state_repos = self.state_json()["repos"]
        self.assertIsNone(state_repos[sync.short(slate["checkout"])]["fetch_failing_since"])
        self.assertEqual(list(state_repos.keys()), [sync.short(item["checkout"]) for item in extras])


class GitIdentityCheckTests(Sandbox):
    def test_missing_global_git_identity_is_reported_without_blocking_pull(self):
        (self.home / ".gitconfig").unlink()
        target = self.advance()
        runner = Runner(fail=("gh",))
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(self.head(), target)
        self.assertEqual(len(runner.reports()), 1)
        self.assertIn("git-identity", runner.reports()[0][-1])
        self.assertIn("user.name and user.email", runner.reports()[0][-1])

    def test_missing_only_user_email_is_reported_and_clears_when_configured(self):
        (self.home / ".gitconfig").write_text("[user]\n\tname = Test\n", encoding="utf-8")
        runner = Runner(fail=("gh",))
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(len(runner.reports()), 1)
        report_body = runner.reports()[0][-1]
        self.assertIn("user.email", report_body)
        self.assertNotIn("user.name", report_body)

        (self.home / ".gitconfig").write_text("[user]\n\tname = Test\n\temail = test@example.com\n", encoding="utf-8")
        runner2 = Runner(fail=("gh",))
        self.assertEqual(self.check(runner2), 0)
        self.assertEqual(runner2.reports(), [])
        self.assertEqual(self.state_json()["reported"], [])

    def test_repo_local_git_identity_does_not_suppress_global_identity_check(self):
        (self.home / ".gitconfig").unlink()
        git(self.repo, "config", "user.name", "Local Only")
        git(self.repo, "config", "user.email", "local@example.invalid")
        runner = Runner(fail=("gh",))
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(len(runner.reports()), 1)
        self.assertIn("git-identity", runner.reports()[0][-1])

    def test_xdg_git_config_identity_satisfies_check(self):
        (self.home / ".gitconfig").unlink()
        xdg_git = self.home / ".config" / "git"
        xdg_git.mkdir(parents=True, exist_ok=True)
        (xdg_git / "config").write_text("[user]\n\tname = XDG Test\n\temail = xdg@example.invalid\n", encoding="utf-8")
        runner = Runner(fail=("gh",))
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])


class GitCredentialReconcileTests(Sandbox):
    def events(self):
        path = self.state / "events.jsonl"
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []

    def _write_identity_only(self):
        (self.home / ".gitconfig").write_text(
            "[user]\n\tname = Test\n\temail = test@example.com\n",
            encoding="utf-8",
        )

    def _gh_runner(self, *, authenticated=True, setup_ok=True, setup_writes=True):
        home = self.home

        class GhRunner(Runner):
            def __call__(self, args):
                if args[0] == "gh":
                    self.calls.append(args)
                    if args[1:3] == ["auth", "status"]:
                        return subprocess.CompletedProcess(
                            args,
                            0 if authenticated else 1,
                            "Logged in\n" if authenticated else "",
                            "" if authenticated else "not logged in\n",
                        )
                    if args[1:3] == ["auth", "setup-git"]:
                        if not setup_ok:
                            return subprocess.CompletedProcess(args, 1, "", "failed to update git config\n")
                        if setup_writes:
                            gitconfig = home / ".gitconfig"
                            existing = gitconfig.read_text(encoding="utf-8") if gitconfig.exists() else ""
                            gitconfig.write_text(
                                existing
                                + '[credential "https://github.com"]\n'
                                + "\thelper =\n"
                                + "\thelper = !gh auth git-credential\n",
                                encoding="utf-8",
                            )
                        return subprocess.CompletedProcess(args, 0, "", "")
                return super().__call__(args)

        return GhRunner()

    def test_configured_helper_skips_gh_calls(self):
        runner = self._gh_runner()
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])
        self.assertEqual([c for c in runner.calls if c[0] == "gh"], [])

    def test_missing_helper_reconciles_when_gh_authenticated_and_clean(self):
        self._write_identity_only()
        runner = self._gh_runner(authenticated=True, setup_ok=True, setup_writes=True)
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])
        gh_calls = [c for c in runner.calls if c[0] == "gh"]
        self.assertEqual(
            gh_calls,
            [
                ["gh", "auth", "status", "--hostname", "github.com"],
                ["gh", "auth", "setup-git", "--hostname", "github.com"],
            ],
        )
        events = self.events()
        self.assertEqual(len(events), 1)
        self.assertIn("gh auth setup-git", events[0]["git_credential_synced"])
        self.assertIn("synced git credential helper", self.stdout.getvalue())

    def test_missing_helper_skipped_when_gh_not_authenticated(self):
        self._write_identity_only()
        runner = self._gh_runner(authenticated=False)
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])
        gh_calls = [c for c in runner.calls if c[0] == "gh"]
        self.assertEqual(gh_calls, [["gh", "auth", "status", "--hostname", "github.com"]])

    def test_missing_helper_reports_without_writing_when_checkout_dirty(self):
        self._write_identity_only()
        (self.repo / "gemini" / "GEMINI.md").write_text("dirty\n", encoding="utf-8")
        runner = self._gh_runner(authenticated=True)
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(len(runner.reports()), 1)
        report_body = runner.reports()[0][-1]
        self.assertIn("git-credential", report_body)
        self.assertEqual(
            [c for c in runner.calls if c[0] == "gh"],
            [["gh", "auth", "status", "--hostname", "github.com"]],
        )

    def test_setup_git_failure_is_reported_without_blocking_pull(self):
        self._write_identity_only()
        target = self.advance()
        runner = self._gh_runner(authenticated=True, setup_ok=False)
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(self.head(), target)
        self.assertEqual(len(runner.reports()), 1)
        self.assertIn("git-credential", runner.reports()[0][-1])
        self.assertIn("failed to update git config", runner.reports()[0][-1])

    def test_shadowed_helper_reconciles_when_clean(self):
        (self.home / ".gitconfig").write_text(
            "[user]\n\tname = Test\n\temail = test@example.com\n"
            "[credential]\n\thelper = osxkeychain\n"
            '[credential "https://github.com"]\n\thelper = !gh auth git-credential\n',
            encoding="utf-8",
        )
        runner = self._gh_runner(authenticated=True, setup_ok=True, setup_writes=True)
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])
        self.assertIn(["gh", "auth", "setup-git", "--hostname", "github.com"], runner.calls)

    def test_unknown_scope_osxkeychain_shadowing_is_detected_and_reconciled(self):
        unreset = (
            "unknown\tcredential.helper=osxkeychain\n"
            "global\tcredential.https://github.com.helper=!gh auth git-credential\n"
        )
        reset = (
            "unknown\tcredential.helper=osxkeychain\n"
            "global\tcredential.https://github.com.helper=\n"
            "global\tcredential.https://github.com.helper=!gh auth git-credential\n"
        )
        self.assertEqual(
            sync._parse_github_https_credential_helpers(unreset),
            ["osxkeychain", "!gh auth git-credential"],
        )
        self.assertEqual(
            sync._parse_github_https_credential_helpers(reset),
            ["!gh auth git-credential"],
        )

        state = {"configured": False}
        calls = []

        def fake_run(args):
            calls.append(args)
            if args[:2] == ["git", "config"]:
                return subprocess.CompletedProcess(args, 0, reset if state["configured"] else unreset, "")
            if args == ["gh", "auth", "status", "--hostname", "github.com"]:
                return subprocess.CompletedProcess(args, 0, "Logged in\n", "")
            if args == ["gh", "auth", "setup-git", "--hostname", "github.com"]:
                state["configured"] = True
                return subprocess.CompletedProcess(args, 0, "", "")
            raise AssertionError(f"unexpected command: {args}")

        report_only = sync.reconcile_git_credential(fake_run, allow_write=False)
        self.assertEqual(len(report_only.problems), 1)
        self.assertEqual(report_only.problems[0][0], "git-credential")
        self.assertIn("osxkeychain", report_only.problems[0][1])

        reconciled = sync.reconcile_git_credential(fake_run, allow_write=True)
        self.assertEqual(reconciled.problems, [])
        self.assertIn("gh auth setup-git", reconciled.synced)
        self.assertIn(["gh", "auth", "setup-git", "--hostname", "github.com"], calls)

    def test_missing_absolute_gh_binary_triggers_reconcile(self):
        (self.home / ".gitconfig").write_text(
            "[user]\n\tname = Test\n\temail = test@example.com\n"
            '[credential "https://github.com"]\n\thelper =\n\thelper = !/nonexistent/path/to/gh auth git-credential\n',
            encoding="utf-8",
        )
        runner = self._gh_runner(authenticated=True, setup_ok=True, setup_writes=True)
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])
        self.assertIn(["gh", "auth", "setup-git", "--hostname", "github.com"], runner.calls)

    def test_repo_local_only_helper_does_not_suppress_global_reconcile(self):
        self._write_identity_only()
        git(self.repo, "config", "credential.https://github.com.helper", "!gh auth git-credential")
        runner = self._gh_runner(authenticated=True, setup_ok=True, setup_writes=True)
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])
        self.assertIn(["gh", "auth", "setup-git", "--hostname", "github.com"], runner.calls)

    def test_extra_repo_sync_does_not_reconcile_git_credential(self):
        self._write_identity_only()
        extra_origin = Path(self.temp.name) / "extra-origin.git"
        extra_work = Path(self.temp.name) / "extra-work"
        extra_repo = Path(self.temp.name) / "extra"
        git(self.temp.name, "init", "--bare", str(extra_origin))
        git(self.temp.name, "clone", str(extra_origin), str(extra_work))
        (extra_work / "README.md").write_text("hi\n", encoding="utf-8")
        git(extra_work, "add", ".")
        git(extra_work, "commit", "-m", "init")
        git(extra_work, "push", "origin", "HEAD:main")
        git(self.temp.name, "clone", str(extra_origin), str(extra_repo))
        runner = self._gh_runner(authenticated=True)
        outcome = sync.sync_extra(extra_repo, runner)
        self.assertEqual(outcome.problems, [])
        self.assertIsNone(outcome.git_credential_synced)
        self.assertEqual([c for c in runner.calls if c[0] == "gh"], [])

    def test_run_command_targets_home_gitconfig_for_gh_auth_setup_git(self):
        captured = {}

        def fake_subprocess_run(args, **kwargs):
            captured["args"] = args
            captured["env"] = kwargs["env"]
            return subprocess.CompletedProcess(args, 0, "", "")

        with mock.patch.object(sync.subprocess, "run", side_effect=fake_subprocess_run):
            res = sync.run_command(["gh", "auth", "setup-git", "--hostname", "github.com"])
        self.assertEqual(res.returncode, 0)
        self.assertEqual(captured["env"]["GIT_CONFIG_GLOBAL"], str(self.home / ".gitconfig"))
        self.assertEqual(captured["env"]["GIT_TERMINAL_PROMPT"], "0")


class BloodSkillReconcileTests(Sandbox):
    def setUp(self):
        super().setUp()
        self.gemini_config = self.home / ".gemini" / "config"
        self.gemini_config.mkdir(parents=True, exist_ok=True)
        self.skill_link = self.gemini_config / "skills" / "blood"
        self.blood_default_skill = self.home / ".blood" / "default" / "share" / "skill"

    def install_blood_toolchain(self, version="v0.0.27", *, with_skill_md=True):
        tc_skill = self.home / ".blood" / "toolchains" / version / "share" / "skill"
        tc_skill.mkdir(parents=True, exist_ok=True)
        if with_skill_md:
            (tc_skill / "SKILL.md").write_text(f"---\nname: blood\ndescription: Blood {version}\n---\n", encoding="utf-8")
            (tc_skill / "std.sig").write_text("std\n", encoding="utf-8")
            (tc_skill / "pkg.sig").write_text("pkg\n", encoding="utf-8")
        default_link = self.home / ".blood" / "default"
        if os.path.lexists(default_link):
            default_link.unlink()
        default_link.symlink_to(Path("toolchains") / version)
        return tc_skill

    def events(self):
        path = self.state / "events.jsonl"
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []

    def test_absent_or_incomplete_blood_toolchain_creates_no_link(self):
        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertFalse(os.path.lexists(self.skill_link))
        self.assertEqual(runner.reports(), [])
        self.assertEqual(self.events(), [])

        # Directory without SKILL.md is treated as incomplete and not linked.
        self.install_blood_toolchain(with_skill_md=False)
        runner2 = Runner()
        self.assertEqual(self.check(runner2), 0)
        self.assertFalse(os.path.lexists(self.skill_link))
        self.assertEqual(runner2.reports(), [])

    def test_installed_blood_skill_is_auto_linked_idempotent_and_follows_default_upgrade(self):
        self.install_blood_toolchain("v0.0.27")
        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])
        self.assertTrue(self.skill_link.is_symlink())
        self.assertEqual(os.readlink(self.skill_link), str(self.blood_default_skill))
        self.assertIn("Blood v0.0.27", (self.skill_link / "SKILL.md").read_text(encoding="utf-8"))
        self.assertIn("synced ~/.gemini/config/skills/blood", self.stdout.getvalue())
        events = self.events()
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["blood_skill_synced"], "linked ~/.gemini/config/skills/blood -> ~/.blood/default/share/skill")

        # Second check is a clean no-op.
        runner2 = Runner()
        self.assertEqual(self.check(runner2), 0)
        self.assertEqual(runner2.reports(), [])
        self.assertEqual(len(self.events()), 1)

        # Upgrading ~/.blood/default to a newer toolchain keeps the symlink valid with zero drift.
        self.install_blood_toolchain("v0.0.28")
        runner3 = Runner()
        self.assertEqual(self.check(runner3), 0)
        self.assertEqual(runner3.reports(), [])
        self.assertIn("Blood v0.0.28", (self.skill_link / "SKILL.md").read_text(encoding="utf-8"))
        self.assertEqual(len(self.events()), 1)

    def test_dirty_repo_does_not_create_missing_blood_skill_link(self):
        self.install_blood_toolchain("v0.0.27")
        (self.repo / "gemini" / "GEMINI.md").write_text("dirty\n", encoding="utf-8")
        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertFalse(os.path.lexists(self.skill_link))
        self.assertEqual(len(runner.reports()), 1)
        self.assertIn("dirty:", runner.reports()[0][-1])
        self.assertNotIn("skills/blood", runner.reports()[0][-1])

    def test_copy_or_wrong_link_is_reported_without_clobbering(self):
        self.install_blood_toolchain("v0.0.27")
        self.skill_link.mkdir(parents=True)
        (self.skill_link / "SKILL.md").write_text("local copy\n", encoding="utf-8")
        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(len(runner.reports()), 1)
        self.assertIn("~/.gemini/config/skills/blood is a copy, not a link to ~/.blood/default/share/skill", runner.reports()[0][-1])
        self.assertEqual((self.skill_link / "SKILL.md").read_text(encoding="utf-8"), "local copy\n")

        # Wrong symlink is also reported and never overwritten.
        (self.skill_link / "SKILL.md").unlink()
        self.skill_link.rmdir()
        other = self.home / "other-skill"
        other.mkdir()
        self.skill_link.symlink_to(other)
        runner2 = Runner()
        self.assertEqual(self.check(runner2), 0)
        self.assertEqual(len(runner2.reports()), 1)
        self.assertIn("~/.gemini/config/skills/blood is a wrong link, not a link to ~/.blood/default/share/skill", runner2.reports()[0][-1])
        self.assertEqual(os.readlink(self.skill_link), str(other))

    def test_uninstall_removes_stale_blood_link_but_keeps_unrelated_dangling_link(self):
        self.install_blood_toolchain("v0.0.27")
        self.assertEqual(self.check(Runner()), 0)
        self.assertTrue(self.skill_link.is_symlink())

        # Remove Blood toolchain; next clean check removes the now-dangling managed link.
        (self.home / ".blood" / "default").unlink()
        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])
        self.assertFalse(os.path.lexists(self.skill_link))
        self.assertIn("removed stale ~/.gemini/config/skills/blood", self.stdout.getvalue())
        self.assertEqual(self.events()[-1]["blood_skill_synced"], "removed stale ~/.gemini/config/skills/blood")

        # Unrelated dangling symlink is left untouched.
        unrelated = self.home / "nowhere-skill"
        self.skill_link.symlink_to(unrelated)
        runner2 = Runner()
        self.assertEqual(self.check(runner2), 0)
        self.assertEqual(runner2.reports(), [])
        self.assertTrue(self.skill_link.is_symlink())
        self.assertEqual(os.readlink(self.skill_link), str(unrelated))

    def test_broken_managed_blood_link_is_repaired_when_clean_and_unrelated_broken_link_is_reported(self):
        self.install_blood_toolchain("v0.0.27")
        self.skill_link.parent.mkdir(parents=True, exist_ok=True)
        stale_version = self.home / ".blood" / "toolchains" / "v0.0.26" / "share" / "skill"
        self.skill_link.symlink_to(stale_version)

        # Dirty checkout refuses to overwrite and reports the broken link.
        (self.repo / "gemini" / "GEMINI.md").write_text("dirty\n", encoding="utf-8")
        dirty_runner = Runner()
        self.assertEqual(self.check(dirty_runner), 0)
        self.assertEqual(os.readlink(self.skill_link), str(stale_version))
        self.assertIn("is a broken link", dirty_runner.reports()[0][-1])

        # Clean checkout repairs the broken ~/.blood/... symlink to ~/.blood/default/share/skill.
        git(self.repo, "checkout", "--", "gemini/GEMINI.md")
        clean_runner = Runner()
        self.assertEqual(self.check(clean_runner), 0)
        self.assertEqual(clean_runner.reports(), [])
        self.assertEqual(os.readlink(self.skill_link), str(self.blood_default_skill))
        self.assertIn("Blood v0.0.27", (self.skill_link / "SKILL.md").read_text(encoding="utf-8"))
        self.assertEqual(
            self.events()[-1]["blood_skill_synced"],
            "repaired ~/.gemini/config/skills/blood -> ~/.blood/default/share/skill",
        )

        # Unrelated broken symlink outside ~/.blood is reported without clobbering.
        self.skill_link.unlink()
        unrelated = self.home / "nowhere-skill"
        self.skill_link.symlink_to(unrelated)
        unrelated_runner = Runner()
        self.assertEqual(self.check(unrelated_runner), 0)
        self.assertEqual(len(unrelated_runner.reports()), 1)
        self.assertIn("is a broken link", unrelated_runner.reports()[0][-1])
        self.assertEqual(os.readlink(self.skill_link), str(unrelated))

    def test_linux_omarchy_layout_reconciles_blood_skill(self):
        # Linux Omarchy hosts keep dotfiles at ~/Developer/dotfiles with ~/.config/{agents,gemini,shell}
        # symlinked into the checkout instead of making ~/.config the git repo itself.
        linux_repo = self.home / "Developer" / "dotfiles"
        linux_repo.parent.mkdir(parents=True, exist_ok=True)
        git(self.home / "Developer", "clone", str(self.origin), str(linux_repo))
        for rel in (
            "gemini/SKILLS_CATALOG.md",
            "gemini/hooks.json",
            "gemini/mcp_config.json",
        ):
            target = linux_repo / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text('{"mcpServers": {}}\n' if rel.endswith(".json") else "doc\n", encoding="utf-8")
        dotfiles_skills = (
            "cheat-sheets",
            "diff-review",
            "full-stop",
            "headless-browser",
            "project-bootstrap",
            "ui-climb",
            "work-stages",
        )
        for skill in dotfiles_skills:
            skill_dir = linux_repo / "agents" / "skills" / skill
            skill_dir.mkdir(parents=True, exist_ok=True)
            (skill_dir / "SKILL.md").write_text(f"# {skill}\n", encoding="utf-8")
        git(linux_repo, "add", ".")
        git(linux_repo, "commit", "-q", "-m", "add linux layout fixtures")
        git(linux_repo, "push", "-q", "origin", "HEAD:main")

        # Replace ~/.config with an Omarchy-style directory holding symlinks to ~/Developer/dotfiles/*.
        omarchy_config = self.home / ".config-omarchy"
        omarchy_config.mkdir()
        for sub in ("agents", "gemini"):
            (omarchy_config / sub).symlink_to(linux_repo / sub)

        gemini_cfg = self.home / ".gemini" / "config"
        for name in ("GEMINI.md", "SKILLS_CATALOG.md", "hooks.json", "mcp_config.json"):
            (gemini_cfg / name).symlink_to(omarchy_config / "gemini" / name)
        (gemini_cfg / "skills").mkdir(exist_ok=True)
        for skill in dotfiles_skills:
            (gemini_cfg / "skills" / skill).symlink_to(omarchy_config / "agents" / "skills" / skill)
        (self.home / ".codex" / "AGENTS.md").unlink()
        (self.home / ".codex" / "AGENTS.md").symlink_to(linux_repo / "codex" / "AGENTS.md")

        self.install_blood_toolchain("v0.0.27")
        # Restore the real links() helper from the module definition (bypassing Sandbox's mock).
        with mock.patch.object(sync, "links", _REAL_LINKS), mock.patch.object(sys, "platform", "linux"):
            self.repo = linux_repo
            runner = Runner()
            self.assertEqual(self.check(runner, host="intel-mbp"), 0)
            self.assertEqual(runner.reports(), [])
            self.assertTrue(self.skill_link.is_symlink())
            self.assertEqual(os.readlink(self.skill_link), str(self.blood_default_skill))
            self.assertIn("Blood v0.0.27", (self.skill_link / "SKILL.md").read_text(encoding="utf-8"))

            # Broken ~/.blood/... symlink is repaired cleanly on Linux as well.
            self.skill_link.unlink()
            self.skill_link.symlink_to(self.home / ".blood" / "toolchains" / "v0.0.26" / "share" / "skill")
            runner2 = Runner()
            self.assertEqual(self.check(runner2, host="intel-mbp"), 0)
            self.assertEqual(runner2.reports(), [])
            self.assertEqual(os.readlink(self.skill_link), str(self.blood_default_skill))

            # Uninstalling Blood prunes the stale managed link on Linux.
            (self.home / ".blood" / "default").unlink()
            runner3 = Runner()
            self.assertEqual(self.check(runner3, host="intel-mbp"), 0)
            self.assertEqual(runner3.reports(), [])
            self.assertFalse(os.path.lexists(self.skill_link))

    def test_sync_extra_does_not_reconcile_blood_skill(self):
        self.install_blood_toolchain("v0.0.27")
        outcome = sync.sync_extra(self.repo, Runner())
        self.assertEqual(outcome.problems, [])
        self.assertIsNone(outcome.blood_skill_synced)
        self.assertFalse(os.path.lexists(self.skill_link))


class ResearchFactorySkillReconcileTests(Sandbox):
    def setUp(self):
        super().setUp()
        self.gemini_config = self.home / ".gemini" / "config"
        self.gemini_config.mkdir(parents=True, exist_ok=True)
        self.skill_link = self.gemini_config / "skills" / "research-factory"

    def install_share_skill(self, rel=Path(".local/share/research-factory/skill/research-factory"), *, with_skill_md=True):
        target = self.home / rel
        target.mkdir(parents=True, exist_ok=True)
        if with_skill_md:
            (target / "SKILL.md").write_text("---\nname: research-factory\ndescription: RF\n---\n", encoding="utf-8")
        return target

    def events(self):
        path = self.state / "events.jsonl"
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []

    def test_absent_or_incomplete_research_factory_creates_no_link(self):
        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertFalse(os.path.lexists(self.skill_link))
        self.assertEqual(runner.reports(), [])
        self.install_share_skill(with_skill_md=False)
        runner2 = Runner()
        self.assertEqual(self.check(runner2), 0)
        self.assertFalse(os.path.lexists(self.skill_link))

    def test_reconciles_share_path_preferring_xdg_share_and_falling_back_to_developer_checkout(self):
        dev_target = self.install_share_skill(Path("Developer/research-factory/skill/research-factory"))
        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(runner.reports(), [])
        self.assertTrue(self.skill_link.is_symlink())
        self.assertEqual(os.readlink(self.skill_link), str(dev_target))
        self.assertIn("synced ~/.gemini/config/skills/research-factory", self.stdout.getvalue())
        self.assertEqual(
            self.events()[-1]["research_factory_skill_synced"],
            "linked ~/.gemini/config/skills/research-factory -> ~/Developer/research-factory/skill/research-factory",
        )

        # Second check is a clean no-op.
        runner2 = Runner()
        self.assertEqual(self.check(runner2), 0)
        self.assertEqual(runner2.reports(), [])
        self.assertEqual(len(self.events()), 1)

        # Removing the skill target causes the next clean check to prune the dangling managed link.
        (dev_target / "SKILL.md").unlink()
        dev_target.rmdir()
        runner3 = Runner()
        self.assertEqual(self.check(runner3), 0)
        self.assertEqual(runner3.reports(), [])
        self.assertFalse(os.path.lexists(self.skill_link))
        self.assertEqual(
            self.events()[-1]["research_factory_skill_synced"],
            "removed stale ~/.gemini/config/skills/research-factory",
        )

        # Installing under ~/.local/share/research-factory/skill/research-factory links to share path.
        share_target = self.install_share_skill(Path(".local/share/research-factory/skill/research-factory"))
        runner4 = Runner()
        self.assertEqual(self.check(runner4), 0)
        self.assertEqual(os.readlink(self.skill_link), str(share_target))

    def test_copy_or_wrong_link_reported_and_broken_managed_link_repaired(self):
        target = self.install_share_skill(Path(".local/share/research-factory/skill"))
        self.skill_link.mkdir(parents=True)
        (self.skill_link / "SKILL.md").write_text("stale copy\n", encoding="utf-8")
        runner = Runner()
        self.assertEqual(self.check(runner), 0)
        self.assertEqual(len(runner.reports()), 1)
        self.assertIn("~/.gemini/config/skills/research-factory is a copy", runner.reports()[0][-1])

        # Broken managed link under Developer/research-factory is repaired when clean.
        (self.skill_link / "SKILL.md").unlink()
        self.skill_link.rmdir()
        self.skill_link.symlink_to(self.home / "Developer" / "research-factory" / "old-skill")
        runner2 = Runner()
        self.assertEqual(self.check(runner2), 0)
        self.assertEqual(runner2.reports(), [])
        self.assertEqual(os.readlink(self.skill_link), str(target))


class LaunchAgentPlistPathReconcileTests(Sandbox):
    def test_launch_agent_includes_bun_and_blood_in_path_and_reconciles_stale_plist(self):
        agent = sync.launch_agent("/bin/uv", Path("/repo/config-sync/config_sync.py"), Path("/state"))
        path_entries = agent["EnvironmentVariables"]["PATH"].split(":")
        self.assertIn(str(self.home / ".bun" / "bin"), path_entries)
        self.assertIn(str(self.home / ".blood" / "bin"), path_entries)

        # Write a stale plist missing ~/.bun/bin and ~/.blood/bin.
        plist = sync.plist_path()
        plist.parent.mkdir(parents=True, exist_ok=True)
        stale = dict(agent)
        stale["EnvironmentVariables"] = {
            "PATH": f"{self.home / '.cargo' / 'bin'}:{self.home / '.local' / 'bin'}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
        }
        plist.write_bytes(plistlib.dumps(stale))

        # Dirty checkout reports missing PATH entries without modifying plist.
        (self.repo / "gemini" / "GEMINI.md").write_text("dirty\n", encoding="utf-8")
        dirty_runner = Runner()
        self.assertEqual(self.check(dirty_runner), 0)
        self.assertIn("plist:", dirty_runner.reports()[0][-1])
        self.assertIn("~/.bun/bin", dirty_runner.reports()[0][-1])
        self.assertIn("~/.blood/bin", dirty_runner.reports()[0][-1])

        # Clean checkout updates plist PATH automatically.
        git(self.repo, "checkout", "--", "gemini/GEMINI.md")
        clean_runner = Runner()
        self.assertEqual(self.check(clean_runner), 0)
        self.assertEqual(clean_runner.reports(), [])
        updated = plistlib.loads(plist.read_bytes())
        updated_entries = updated["EnvironmentVariables"]["PATH"].split(":")
        self.assertIn(str(self.home / ".bun" / "bin"), updated_entries)
        self.assertIn(str(self.home / ".blood" / "bin"), updated_entries)


class ExpectedLinksReconcileTests(Sandbox):
    def events(self):
        path = self.state / "events.jsonl"
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []

    def add_upstream_targets(self):
        skill_dir = self.upstream / "agents" / "skills" / "project-bootstrap"
        skill_dir.mkdir(parents=True, exist_ok=True)
        (skill_dir / "SKILL.md").write_text("# project-bootstrap\n", encoding="utf-8")
        bin_dir = self.upstream / "agents" / "bin"
        bin_dir.mkdir(parents=True, exist_ok=True)
        hygiene = bin_dir / "check-public-hygiene"
        hygiene.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        os.chmod(hygiene, 0o755)
        git(self.upstream, "add", ".")
        git(self.upstream, "commit", "-m", "add project-bootstrap and check-public-hygiene")
        git(self.upstream, "push", "origin", "HEAD:main")
        return git(self.upstream, "rev-parse", "HEAD")

    def test_missing_expected_links_are_auto_created_with_missing_parent_dirs(self):
        target_head = self.add_upstream_targets()
        skill_link = self.home / ".gemini" / "config" / "skills" / "project-bootstrap"
        bin_link = self.home / ".local" / "bin" / "check-public-hygiene"
        self.assertFalse(os.path.lexists(skill_link.parent))
        self.assertFalse(os.path.lexists(bin_link.parent))

        with mock.patch.object(
            sync,
            "links",
            side_effect=lambda repo: [
                (skill_link, repo / "agents" / "skills" / "project-bootstrap"),
                (bin_link, repo / "agents" / "bin" / "check-public-hygiene"),
            ],
        ):
            runner = Runner()
            self.assertEqual(self.check(runner), 0)
            self.assertEqual(self.head(), target_head)
            self.assertEqual(runner.reports(), [])
            self.assertTrue(skill_link.is_symlink())
            self.assertEqual(os.readlink(skill_link), str(self.repo / "agents" / "skills" / "project-bootstrap"))
            self.assertTrue((skill_link / "SKILL.md").is_file())
            self.assertTrue(bin_link.is_symlink())
            self.assertEqual(os.readlink(bin_link), str(self.repo / "agents" / "bin" / "check-public-hygiene"))
            self.assertIn("synced link (linked ~/.gemini/config/skills/project-bootstrap -> ~/.config/agents/skills/project-bootstrap)", self.stdout.getvalue())
            self.assertIn("synced link (linked ~/.local/bin/check-public-hygiene -> ~/.config/agents/bin/check-public-hygiene)", self.stdout.getvalue())
            events = self.events()
            self.assertEqual(len(events), 1)
            self.assertEqual(
                events[0]["links_synced"],
                [
                    "linked ~/.gemini/config/skills/project-bootstrap -> ~/.config/agents/skills/project-bootstrap",
                    "linked ~/.local/bin/check-public-hygiene -> ~/.config/agents/bin/check-public-hygiene",
                ],
            )

            # Second check is a clean no-op with no additional event or report.
            runner2 = Runner()
            self.assertEqual(self.check(runner2), 0)
            self.assertEqual(runner2.reports(), [])
            self.assertEqual(len(self.events()), 1)

    def test_missing_target_in_repo_is_skipped_without_creating_link_or_parent(self):
        missing_link = self.home / ".local" / "bin" / "nonexistent-tool"
        with mock.patch.object(
            sync,
            "links",
            side_effect=lambda repo: [(missing_link, repo / "agents" / "bin" / "nonexistent-tool")],
        ):
            runner = Runner()
            self.assertEqual(self.check(runner), 0)
            self.assertEqual(runner.reports(), [])
            self.assertFalse(os.path.lexists(missing_link))
            self.assertFalse(os.path.lexists(missing_link.parent))
            self.assertEqual(self.events(), [])

    def test_dirty_checkout_does_not_auto_create_missing_links_and_reports_them(self):
        self.add_upstream_targets()
        git(self.repo, "pull", "-q", "--ff-only")
        (self.repo / "gemini" / "GEMINI.md").write_text("dirty\n", encoding="utf-8")
        bin_link = self.home / ".local" / "bin" / "check-public-hygiene"

        with mock.patch.object(
            sync,
            "links",
            side_effect=lambda repo: [(bin_link, repo / "agents" / "bin" / "check-public-hygiene")],
        ):
            dirty_runner = Runner()
            self.assertEqual(self.check(dirty_runner), 0)
            self.assertFalse(os.path.lexists(bin_link))
            self.assertFalse(os.path.lexists(bin_link.parent))
            self.assertEqual(len(dirty_runner.reports()), 1)
            body = dirty_runner.reports()[0][-1]
            self.assertIn("dirty:", body)
            self.assertIn("~/.local/bin/check-public-hygiene is missing, not a link to ~/.config/agents/bin/check-public-hygiene", body)

            # Once clean, config-sync auto-creates the missing link and clears reported state.
            git(self.repo, "checkout", "--", "gemini/GEMINI.md")
            clean_runner = Runner()
            self.assertEqual(self.check(clean_runner), 0)
            self.assertEqual(clean_runner.reports(), [])
            self.assertEqual(self.state_json()["reported"], [])
            self.assertTrue(bin_link.is_symlink())
            self.assertEqual(os.readlink(bin_link), str(self.repo / "agents" / "bin" / "check-public-hygiene"))

    def test_conflicts_wrong_links_broken_links_and_copies_are_preserved_and_reported(self):
        self.add_upstream_targets()
        git(self.repo, "pull", "-q", "--ff-only")
        skill_link = self.home / ".gemini" / "config" / "skills" / "project-bootstrap"
        bin_link = self.home / ".local" / "bin" / "check-public-hygiene"
        codex_link = self.home / ".codex" / "AGENTS.md"
        broken_link = self.home / ".local" / "bin" / "broken-tool"
        missing_link = self.home / ".local" / "bin" / "auto-created-tool"

        # Directory copy for skill_link.
        skill_link.mkdir(parents=True)
        (skill_link / "SKILL.md").write_text("local copy\n", encoding="utf-8")
        # Regular file copy for bin_link.
        bin_link.parent.mkdir(parents=True, exist_ok=True)
        bin_link.write_text("#!/bin/sh\necho local\n", encoding="utf-8")
        # Wrong symlink for codex_link.
        other = self.home / "other-agents.md"
        other.write_text("other\n", encoding="utf-8")
        codex_link.unlink()
        codex_link.symlink_to(other)
        # Broken symlink for broken_link.
        broken_target = self.home / "nowhere-tool"
        broken_link.symlink_to(broken_target)

        with mock.patch.object(
            sync,
            "links",
            side_effect=lambda repo: [
                (skill_link, repo / "agents" / "skills" / "project-bootstrap"),
                (bin_link, repo / "agents" / "bin" / "check-public-hygiene"),
                (codex_link, repo / "codex" / "AGENTS.md"),
                (broken_link, repo / "agents" / "bin" / "check-public-hygiene"),
                (missing_link, repo / "agents" / "bin" / "check-public-hygiene"),
            ],
        ):
            runner = Runner()
            self.assertEqual(self.check(runner), 0)

            # Missing link was created, while every conflict was left untouched and reported.
            self.assertTrue(missing_link.is_symlink())
            self.assertEqual(os.readlink(missing_link), str(self.repo / "agents" / "bin" / "check-public-hygiene"))
            self.assertFalse(skill_link.is_symlink())
            self.assertEqual((skill_link / "SKILL.md").read_text(encoding="utf-8"), "local copy\n")
            self.assertFalse(bin_link.is_symlink())
            self.assertEqual(bin_link.read_text(encoding="utf-8"), "#!/bin/sh\necho local\n")
            self.assertTrue(codex_link.is_symlink())
            self.assertEqual(os.readlink(codex_link), str(other))
            self.assertTrue(broken_link.is_symlink())
            self.assertEqual(os.readlink(broken_link), str(broken_target))

            self.assertEqual(len(runner.reports()), 1)
            body = runner.reports()[0][-1]
            self.assertIn("project-bootstrap is a copy, not a link to ", body)
            self.assertIn("check-public-hygiene is a copy, not a link to ", body)
            self.assertIn("AGENTS.md is a wrong link, not a link to ", body)
            self.assertIn("broken-tool is a broken link, not a link to ", body)
            self.assertIn("Only 1 missing link was created;", body)

    def test_parent_path_conflict_and_symlinked_repo_parent_are_handled_safely(self):
        self.add_upstream_targets()
        git(self.repo, "pull", "-q", "--ff-only")

        # Case 1: parent path is a regular file (cannot mkdir); preserve file and report link error.
        blocked_parent = self.home / ".local" / "bin"
        blocked_parent.parent.mkdir(parents=True, exist_ok=True)
        blocked_parent.write_text("not a directory\n", encoding="utf-8")
        bin_link = blocked_parent / "check-public-hygiene"

        # Case 2: parent directory resolves inside repo (~/.gemini/config -> ~/.config/gemini);
        # refuse to write inside the git checkout and report missing link instead.
        gemini_config = self.home / ".gemini" / "config"
        gemini_config.parent.mkdir(parents=True, exist_ok=True)
        gemini_config.symlink_to(self.repo / "gemini")
        skill_link = gemini_config / "skills" / "project-bootstrap"

        with mock.patch.object(
            sync,
            "links",
            side_effect=lambda repo: [
                (bin_link, repo / "agents" / "bin" / "check-public-hygiene"),
                (skill_link, repo / "agents" / "skills" / "project-bootstrap"),
            ],
        ):
            runner = Runner()
            self.assertEqual(self.check(runner), 0)
            self.assertEqual(blocked_parent.read_text(encoding="utf-8"), "not a directory\n")
            self.assertFalse((self.repo / "gemini" / "skills").exists())
            self.assertEqual(git(self.repo, "status", "--porcelain"), "")
            self.assertEqual(len(runner.reports()), 1)
            body = runner.reports()[0][-1]
            self.assertIn("could not link ~/.local/bin/check-public-hygiene to ~/.config/agents/bin/check-public-hygiene", body)
            self.assertIn("~/.gemini/config/skills/project-bootstrap is missing, not a link to ~/.config/agents/skills/project-bootstrap", body)

    def test_real_links_auto_creates_project_bootstrap_and_check_public_hygiene(self):
        self.add_upstream_targets()
        gemini_cfg = self.home / ".gemini" / "config"
        gemini_cfg.mkdir(parents=True, exist_ok=True)
        (gemini_cfg / "GEMINI.md").symlink_to(self.repo / "gemini" / "GEMINI.md")

        with mock.patch.object(sync, "links", _REAL_LINKS):
            runner = Runner()
            self.assertEqual(self.check(runner), 0)
            self.assertEqual(runner.reports(), [])
            skill_link = gemini_cfg / "skills" / "project-bootstrap"
            bin_link = self.home / ".local" / "bin" / "check-public-hygiene"
            self.assertTrue(skill_link.is_symlink())
            self.assertEqual(os.readlink(skill_link), str(self.repo / "agents" / "skills" / "project-bootstrap"))
            self.assertTrue(bin_link.is_symlink())
            self.assertEqual(os.readlink(bin_link), str(self.repo / "agents" / "bin" / "check-public-hygiene"))


if __name__ == "__main__":
    unittest.main()
