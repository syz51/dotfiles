import contextlib
import importlib.util
import io
import json
import os
import plistlib
import stat
import subprocess
import sys
import tempfile
import textwrap
import unittest
from unittest import mock
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "disk_space_alert.py"
spec = importlib.util.spec_from_file_location("disk_space_alert", SCRIPT)
alert = importlib.util.module_from_spec(spec)
# dataclasses resolve string annotations through sys.modules.
sys.modules[spec.name] = alert
spec.loader.exec_module(alert)
# No test may reach the real Claude Code, T3, or agent-board folders: the defaults point at an empty sandbox.
SANDBOX = tempfile.TemporaryDirectory()
alert.DEFAULT_CLAUDE_TMP = Path(SANDBOX.name) / "claude-tmp"
alert.DEFAULT_CLAUDE_PROJECTS = Path(SANDBOX.name) / "projects"
alert.DEFAULT_CLAUDE_SESSIONS = Path(SANDBOX.name) / "sessions"
alert.DEFAULT_WORKTREES = Path(SANDBOX.name) / "worktrees"
alert.DEFAULT_COCKPIT_PATHS = Path(SANDBOX.name) / "cockpit-paths.toml"
alert.DEFAULT_COCKPIT_PATHS_LOCAL = Path(SANDBOX.name) / "cockpit-paths.local.toml"
alert.DEFAULT_SECRETS_DIR = Path(SANDBOX.name) / "agent-board-secrets"
alert.DEFAULT_T3_DB = Path(SANDBOX.name) / "statev2.sqlite"
alert.DEFAULT_BOARD_HOME = Path(SANDBOX.name) / "agent-board"
alert.DEFAULT_BOARD_WORKTREES = alert.DEFAULT_BOARD_HOME / "worktrees"
alert.DEFAULT_BOARD_DB = alert.DEFAULT_BOARD_HOME / "state" / "daemon.db"
alert.DEFAULT_BOARD_CONFIG = alert.DEFAULT_BOARD_HOME / "config.toml"
alert.DEFAULT_BOARD = Path(SANDBOX.name) / "absent-board"
alert.BOARD_SEARCH_PATH = str(Path(SANDBOX.name) / "empty-bin")
alert.KACHE_SEARCH_PATH = str(Path(SANDBOX.name) / "empty-bin")
alert.DEFAULT_BUN_CACHE = Path(SANDBOX.name) / "bun-cache"
alert.DEFAULT_PLAYWRIGHT_CACHE = Path(SANDBOX.name) / "ms-playwright"
alert.DEFAULT_FNM_MULTISHELLS = Path(SANDBOX.name) / "fnm_multishells"
alert.DEFAULT_SAI_STORAGE_DIR = Path(SANDBOX.name) / "sai-storage"
os.environ.pop("BOARD_HOME", None)
os.environ.pop("T3CODE_HOME", None)
os.environ.pop("COCKPIT_PATHS_CONFIG", None)
os.environ.pop("COCKPIT_PATHS_LOCAL", None)

NOW = datetime(2026, 11, 7, 12, 0, tzinfo=timezone.utc)
THREAD = "mcp:11111111-2222-3333-4444-555555555555"


class FakeRunner:
    """Records commands and answers `board host` and `osascript` calls."""

    def __init__(self, start_code=0, send_code=0, notify_code=0, start_stdout=None,
                 send_stdout=None, info_code=0, info_stdout=None, host_kind="t3",
                 start_stderr=None, send_stderr=None,
                 ps="/sbin/launchd\n", lsof="p1\nn/\n", ps_code=0,
                 ps_shells=None, ps_shells_code=None):
        self.calls = []
        self.start_code = start_code
        self.send_code = send_code
        self.notify_code = notify_code
        self.info_code = info_code
        self.host_kind = host_kind
        self.start_stdout = start_stdout if start_stdout is not None else json.dumps(
            {"session_id": THREAD, "host_kind": host_kind, "status": "starting"}, indent=2
        )
        self.send_stdout = send_stdout if send_stdout is not None else json.dumps(
            {"session_id": THREAD, "host_kind": host_kind, "delivered": True, "status": "queued"},
            indent=2,
        )
        self.info_stdout = info_stdout if info_stdout is not None else json.dumps(
            {
                "kind": host_kind,
                "device": "test-host",
                "available": True,
                "capabilities": {
                    "supports_steer": True,
                    "supports_interrupt": True,
                    "supports_pr_link": True,
                    "supports_worktree_create": True,
                },
            },
            indent=2,
        )
        self.start_stderr = start_stderr
        self.send_stderr = send_stderr
        self.ps, self.lsof, self.ps_code = ps, lsof, ps_code
        self.ps_shells, self.ps_shells_code = ps_shells, ps_shells_code

    def __call__(self, args, input_text):
        self.calls.append((list(args), input_text))
        if args[0] == "ps":
            if "etime=" in args[-1]:
                code = self.ps_code if self.ps_shells_code is None else self.ps_shells_code
                if self.ps_shells is not None:
                    out = self.ps_shells
                elif self.ps == "":
                    out = ""
                else:
                    out = "    1 10-00:00:00 /sbin/launchd\n"
                return subprocess.CompletedProcess(args, code, out, "")
            return subprocess.CompletedProcess(args, self.ps_code, self.ps, "")
        if args[0] == "lsof":
            return subprocess.CompletedProcess(args, 1, self.lsof, "lsof: WARNING")
        if args[1:3] == ["host", "info"]:
            out = self.info_stdout if self.info_code == 0 else (self.info_stdout or "")
            err = "" if self.info_code == 0 else "host info failed"
            return subprocess.CompletedProcess(args, self.info_code, out, err)
        if args[1:3] == ["host", "launch"]:
            out = self.start_stdout if self.start_code == 0 else (self.start_stdout if self.start_stdout.startswith('{"error"') else "")
            err = (
                self.start_stderr
                if self.start_stderr is not None
                else (
                    f"timed out after {alert.COMMAND_TIMEOUT_SECONDS} seconds"
                    if self.start_code == alert.TIMEOUT_EXIT
                    else "server unreachable"
                )
            )
            return subprocess.CompletedProcess(args, self.start_code, out, err)
        if args[1:3] == ["host", "send"]:
            out = self.send_stdout if self.send_code == 0 else (self.send_stdout if self.send_stdout.startswith('{"error"') else "{}")
            err = (
                self.send_stderr
                if self.send_stderr is not None
                else (
                    f"timed out after {alert.COMMAND_TIMEOUT_SECONDS} seconds"
                    if self.send_code == alert.TIMEOUT_EXIT
                    else "session_not_found: Session was not found."
                )
            )
            return subprocess.CompletedProcess(args, self.send_code, out, err)
        return subprocess.CompletedProcess(args, self.notify_code, "", "notification refused")

    def kinds(self):
        kinds = []
        for args, _ in self.calls:
            if args[0] in ("ps", "lsof"):
                kinds.append(args[0])
            elif args[1:3] == ["host", "info"]:
                kinds.append("info")
            elif args[1:3] == ["host", "launch"]:
                kinds.append("launch")
            elif args[1:3] == ["host", "send"]:
                kinds.append("send")
            else:
                kinds.append("notify")
        return kinds


CONFIG = alert.Config(
    interactive_notify=True,
    interactive_board="board",
    interactive_project="/scratch",
    osascript="osascript",
)


class ClassifyTest(unittest.TestCase):
    def test_thresholds_from_ok(self):
        self.assertEqual(alert.classify(30.0, "ok", 30, 20), "ok")
        self.assertEqual(alert.classify(29.9, "ok", 30, 20), "low")
        self.assertEqual(alert.classify(20.0, "ok", 30, 20), "low")
        self.assertEqual(alert.classify(19.9, "ok", 30, 20), "critical")

    def test_low_eases_only_past_margin(self):
        self.assertEqual(alert.classify(31.9, "low", 30, 20), "low")
        self.assertEqual(alert.classify(32.0, "low", 30, 20), "ok")

    def test_critical_eases_only_past_margin(self):
        self.assertEqual(alert.classify(21.9, "critical", 30, 20), "critical")
        self.assertEqual(alert.classify(22.0, "critical", 30, 20), "low")
        self.assertEqual(alert.classify(31.0, "critical", 30, 20), "low")
        self.assertEqual(alert.classify(40.0, "critical", 30, 20), "ok")


class PlanTest(unittest.TestCase):
    def test_no_event_while_ok(self):
        self.assertIsNone(alert.plan(alert.State(), "ok", NOW))

    def test_worse_level_escalates(self):
        self.assertEqual(alert.plan(alert.State(), "low", NOW), "escalated")
        recent = alert.State(level="low", last_alert_at=NOW.isoformat())
        self.assertEqual(alert.plan(recent, "critical", NOW), "escalated")

    def test_same_level_reminds_after_a_day(self):
        recent = alert.State(level="low", last_alert_at=(NOW - timedelta(hours=23)).isoformat())
        self.assertIsNone(alert.plan(recent, "low", NOW))
        old = alert.State(level="low", last_alert_at=(NOW - timedelta(hours=24)).isoformat())
        self.assertEqual(alert.plan(old, "low", NOW), "reminder")

    def test_easing_from_critical_to_low_is_quiet(self):
        recent = alert.State(level="critical", last_alert_at=NOW.isoformat())
        self.assertIsNone(alert.plan(recent, "low", NOW))

    def test_pending_delivery_retries(self):
        pending = alert.State(level="low", last_alert_at=NOW.isoformat(), pending=True)
        self.assertEqual(alert.plan(pending, "low", NOW), "retry")

    def test_back_to_ok_recovers(self):
        self.assertEqual(alert.plan(alert.State(level="low"), "ok", NOW), "recovered")


class CheckTest(unittest.TestCase):
    def test_first_alert_launches_interactive_session_and_notifies(self):
        run = FakeRunner(host_kind="orca")
        state, record = alert.check(25.0, alert.State(), NOW, CONFIG, run)
        self.assertEqual(run.kinds(), ["launch", "notify"])
        launch_args, stdin_text = run.calls[0]
        self.assertIsNone(stdin_text)
        self.assertEqual(
            launch_args[:8],
            ["board", "host", "launch", "--json", "--project", "/scratch", "--worktree", "none"],
        )
        self.assertEqual(launch_args[8], "--title=Low disk space: 25.0 GB free")
        self.assertTrue(launch_args[9].startswith("--prompt="))
        self.assertIn("25.0 GB", launch_args[9])
        self.assertIn("Do not delete, move or change anything", launch_args[9])
        self.assertIn("Details in interactive host (orca).", run.calls[1][0][-1])
        self.assertEqual(
            state,
            alert.State("low", THREAD, "orca", NOW.isoformat(timespec="seconds"), False),
        )
        self.assertEqual(record["event"], "escalated")
        self.assertEqual(record["host_session_id"], THREAD)
        self.assertEqual(record["host_kind"], "orca")
        self.assertIsNone(record["host_error"])

    def test_later_alert_reuses_same_interactive_session(self):
        run = FakeRunner(host_kind="herdr")
        previous = alert.State("low", THREAD, "herdr", (NOW - timedelta(hours=1)).isoformat(), False)
        state, record = alert.check(15.0, previous, NOW, CONFIG, run)
        self.assertEqual(run.kinds(), ["send", "notify"])
        send_args, stdin_text = run.calls[0]
        self.assertIsNone(stdin_text)
        self.assertEqual(send_args[:5], ["board", "host", "send", "--json", THREAD])
        self.assertTrue(send_args[5].startswith("--message="))
        self.assertIn("15.0 GB", send_args[5])
        self.assertIn("critical", run.calls[1][0][-2].lower())
        self.assertEqual(state.level, "critical")
        self.assertEqual(state.host_session_id, THREAD)
        self.assertEqual(state.host_kind, "herdr")

    def test_missing_session_or_delivered_false_falls_back_to_launch(self):
        run = FakeRunner(send_code=1, host_kind="t3")
        previous = alert.State("low", "sess:gone", "t3", (NOW - timedelta(days=2)).isoformat(), False)
        state, record = alert.check(25.0, previous, NOW, CONFIG, run)
        self.assertEqual(run.kinds(), ["send", "launch", "notify"])
        self.assertEqual(state.host_session_id, THREAD)
        self.assertEqual(state.host_kind, "t3")
        self.assertFalse(state.pending)
        self.assertEqual(record["event"], "reminder")
        self.assertEqual(record["host_session_id"], THREAD)
        self.assertIn("send exit 1: session_not_found: Session was not found.", record["host_error"])
        self.assertIn("Details in interactive host (t3).", run.calls[-1][0][-1])

        # delivered: false on send also falls back to launch
        run2 = FakeRunner(
            send_code=0,
            send_stdout=json.dumps({"session_id": "sess:stale", "delivered": False}),
            host_kind="orca",
        )
        state2, record2 = alert.check(25.0, previous, NOW, CONFIG, run2)
        self.assertEqual(run2.kinds(), ["send", "launch", "notify"])
        self.assertEqual(state2.host_session_id, THREAD)
        self.assertEqual(state2.host_kind, "orca")
        self.assertIn("delivered=false", record2["host_error"])

    def test_send_timeout_launches_no_session_keeps_session_id_and_records_error(self):
        run = FakeRunner(send_code=alert.TIMEOUT_EXIT)
        previous = alert.State("low", THREAD, "t3", (NOW - timedelta(hours=1)).isoformat(), False)
        state, record = alert.check(15.0, previous, NOW, CONFIG, run)
        self.assertEqual(run.kinds(), ["send", "notify"])
        self.assertEqual(state.level, "critical")
        self.assertEqual(state.host_session_id, THREAD)
        self.assertEqual(state.host_kind, "t3")
        self.assertFalse(state.pending)
        self.assertEqual(record["host_session_id"], THREAD)
        self.assertIn("send timed out", record["host_error"])
        self.assertIn("not launching a new session or retrying", record["host_error"])
        self.assertIn("may not have received it", run.calls[-1][0][-1])
        later, later_record = alert.check(15.0, state, NOW + timedelta(minutes=10), CONFIG, run)
        self.assertEqual(run.kinds(), ["send", "notify"])
        self.assertEqual(later.host_session_id, THREAD)
        self.assertFalse(later.pending)
        self.assertIsNone(later_record)

    def test_retry_send_timeout_launches_no_session_and_clears_pending(self):
        run = FakeRunner(send_code=alert.TIMEOUT_EXIT)
        pending = alert.State("low", THREAD, "t3", NOW.isoformat(), True)
        state, record = alert.check(25.0, pending, NOW + timedelta(minutes=10), CONFIG, run)
        self.assertEqual(run.kinds(), ["send"])
        self.assertEqual(state.host_session_id, THREAD)
        self.assertFalse(state.pending)
        self.assertEqual(record["host_session_id"], THREAD)
        self.assertIn("send timed out", record["host_error"])

    def test_unreachable_host_marks_pending_and_says_so(self):
        run = FakeRunner(start_code=1)
        state, record = alert.check(25.0, alert.State(), NOW, CONFIG, run)
        self.assertTrue(state.pending)
        self.assertIsNone(state.host_session_id)
        self.assertIn("launch exit 1", record["host_error"])
        self.assertIn("could not be reached; retrying", run.calls[-1][0][-1])
        self.assertEqual(state.last_alert_at, NOW.isoformat(timespec="seconds"))

    def test_no_interactive_host_is_not_retried(self):
        err_json = json.dumps(
            {"error": {"code": "no_interactive_host", "message": "kind=none", "next": "configure [interactive_host]"}}
        )
        run = FakeRunner(start_code=1, start_stdout=err_json)
        state, record = alert.check(25.0, alert.State(), NOW, CONFIG, run)
        self.assertFalse(state.pending)
        self.assertIn("no_interactive_host: kind=none", record["host_error"])
        self.assertIn("configure [interactive_host]", record["host_error"])

    def test_unsupported_board_host_subcommand_on_launch_skips_cleanly_without_retry(self):
        clap_err = "error: unrecognized subcommand 'host'\n\nUsage: board [OPTIONS] <COMMAND>\n"
        run = FakeRunner(start_code=2, start_stderr=clap_err)
        state, record = alert.check(19.3, alert.State(), NOW, CONFIG, run)
        self.assertEqual(run.kinds(), ["launch", "notify"])
        self.assertEqual(state.level, "critical")
        self.assertFalse(state.pending)
        self.assertIsNone(state.host_session_id)
        self.assertIsNone(record["host_error"])
        self.assertEqual(record["host_skipped"], alert.UNSUPPORTED_BOARD_HOST_SKIPPED)
        self.assertIn("Interactive host skipped (board CLI lacks `board host`).", run.calls[-1][0][-1])
        self.assertNotIn("Details in interactive host", run.calls[-1][0][-1])

    def test_unsupported_board_host_subcommand_on_send_skips_launch_and_clears_retry(self):
        clap_err = "error: unrecognized subcommand 'host'\n\nUsage: board [OPTIONS] <COMMAND>\n"
        run = FakeRunner(send_code=2, send_stderr=clap_err, start_code=2, start_stderr=clap_err)
        pending = alert.State("critical", THREAD, None, NOW.isoformat(timespec="seconds"), True, 272, False)
        state, record = alert.check(19.5, pending, NOW + timedelta(minutes=10), CONFIG, run)
        self.assertEqual(run.kinds(), ["send"])
        self.assertFalse(state.pending)
        self.assertEqual(state.host_session_id, THREAD)
        self.assertEqual(state.ask_id, 272)
        self.assertEqual(record["event"], "retry")
        self.assertIsNone(record["host_error"])
        self.assertEqual(record["host_skipped"], alert.UNSUPPORTED_BOARD_HOST_SKIPPED)

        # Next check does not retry again.
        later, later_record = alert.check(19.5, state, NOW + timedelta(minutes=20), CONFIG, run)
        self.assertEqual(run.kinds(), ["send"])
        self.assertIsNone(later_record)
        self.assertFalse(later.pending)

    def test_structured_host_error_envelope_is_not_misclassified_as_unsupported_subcommand(self):
        err_json = json.dumps(
            {"error": {"code": "host_error", "message": "unrecognized subcommand 'host'"}}
        )
        run = FakeRunner(start_code=1, start_stdout=err_json, start_stderr="unrecognized subcommand 'host'")
        state, record = alert.check(25.0, alert.State(), NOW, CONFIG, run)
        self.assertTrue(state.pending)
        self.assertIn("host_error", record["host_error"])
        self.assertNotIn("host_skipped", record)

    def test_failed_send_and_launch_keeps_session_and_retries(self):
        run = FakeRunner(send_code=1, start_code=1)
        previous = alert.State("low", THREAD, "t3", (NOW - timedelta(days=2)).isoformat(), False)
        state, record = alert.check(25.0, previous, NOW, CONFIG, run)
        self.assertTrue(state.pending)
        self.assertEqual(state.host_session_id, THREAD)
        self.assertEqual(state.host_kind, "t3")
        self.assertIn("send exit 1", record["host_error"])
        self.assertIn("launch exit 1", record["host_error"])

    def test_retry_delivers_without_notifying_again(self):
        run = FakeRunner(host_kind="orca")
        pending = alert.State("low", None, None, NOW.isoformat(), True)
        state, record = alert.check(25.0, pending, NOW + timedelta(minutes=10), CONFIG, run)
        self.assertEqual(run.kinds(), ["launch"])
        self.assertFalse(state.pending)
        self.assertEqual(state.host_session_id, THREAD)
        self.assertEqual(state.host_kind, "orca")
        self.assertEqual(state.last_alert_at, NOW.isoformat())

    def test_failed_retry_stays_pending_quietly(self):
        run = FakeRunner(start_code=1)
        pending = alert.State("low", None, None, NOW.isoformat(), True)
        state, _ = alert.check(25.0, pending, NOW + timedelta(minutes=10), CONFIG, run)
        self.assertEqual(run.kinds(), ["launch"])
        self.assertTrue(state.pending)

    def test_launch_without_session_id_is_not_retried(self):
        run = FakeRunner(start_stdout="not json")
        state, record = alert.check(25.0, alert.State(), NOW, CONFIG, run)
        self.assertFalse(state.pending)
        self.assertIsNone(state.host_session_id)
        self.assertIn("no session id, not retrying", record["host_error"])
        self.assertIn("may not have received it", run.calls[-1][0][-1])
        later, _ = alert.check(25.0, state, NOW + timedelta(minutes=10), CONFIG, run)
        self.assertEqual(run.kinds(), ["launch", "notify"])
        self.assertFalse(later.pending)

    def test_launch_timeout_is_not_retried(self):
        run = FakeRunner(start_code=alert.TIMEOUT_EXIT)
        state, record = alert.check(25.0, alert.State(), NOW, CONFIG, run)
        self.assertFalse(state.pending)
        self.assertIn("not retrying in case it went through", record["host_error"])

    def test_parse_json_object_handles_pretty_printed_and_prefixed_json(self):
        stdout = 'warning: update available\n{\n  "session_id": "sess-abc",\n  "host_kind": "orca"\n}\n'
        parsed = alert.parse_json_object(stdout)
        self.assertEqual(parsed, {"session_id": "sess-abc", "host_kind": "orca"})
        self.assertIsNone(alert.parse_json_object('["not-a-dict"]\n'))

    def test_recovery_notifies_once_and_clears_host_session_and_kind(self):
        run = FakeRunner()
        previous = alert.State("critical", THREAD, "t3", NOW.isoformat(), False)
        state, record = alert.check(40.0, previous, NOW, CONFIG, run)
        self.assertEqual(run.kinds(), ["notify"])
        self.assertEqual(run.calls[0][0][-2], "Disk space recovered")
        self.assertEqual(state, alert.State())
        self.assertIsNone(state.host_session_id)
        self.assertIsNone(state.host_kind)
        self.assertEqual(record["event"], "recovered")

    def test_quiet_check_only_updates_level(self):
        run = FakeRunner()
        previous = alert.State("critical", THREAD, "t3", NOW.isoformat(), False)
        state, record = alert.check(25.0, previous, NOW, CONFIG, run)
        self.assertEqual(run.calls, [])
        self.assertIsNone(record)
        self.assertEqual(state, alert.State("low", THREAD, "t3", NOW.isoformat(), False))

    def test_channels_can_be_disabled(self):
        run = FakeRunner()
        config = alert.Config(interactive_notify=False, osascript=None)
        state, record = alert.check(15.0, alert.State(), NOW, config, run)
        self.assertEqual(run.calls, [])
        self.assertFalse(state.pending)
        self.assertEqual(state.level, "critical")

    def test_notification_failure_is_recorded(self):
        run = FakeRunner(notify_code=1)
        _, record = alert.check(25.0, alert.State(), NOW, CONFIG, run)
        self.assertIn("osascript exit 1", record["notify_error"])


SESSION = "0a9024fd-a30a-4bb8-8c37-bbfa4baf0b29"
OTHER = "4225d866-30e2-494e-a22c-4a2fb40e92ac"


def dead_pid():
    """A pid that just exited and was reaped."""
    child = subprocess.Popen(["true"])
    child.wait()
    return child.pid


class SweepTest(unittest.TestCase):
    """Files made now count as idle two days ahead; a recent change is an mtime set
    after the 24-hour cutoff."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.claude_tmp = self.root / "claude-501"
        self.projects = self.root / "projects"
        self.registry = self.root / "sessions"
        self.registry.mkdir()
        self.now = datetime.now(timezone.utc) + timedelta(days=2)
        self.project = "-Users-me-repo"
        self.config = replace(
            CONFIG,
            state_dir=self.root / "state",
            claude_tmp=self.claude_tmp,
            claude_projects=self.projects,
            claude_sessions=self.registry,
        )

    def tearDown(self):
        for folder, dirs, _ in os.walk(self.root):
            for name in dirs:
                path = os.path.join(folder, name)
                if not os.path.islink(path):
                    os.chmod(path, 0o700)
        self.tmp.cleanup()

    def session(self, session_id=SESSION, size=4096):
        folder = self.claude_tmp / self.project / session_id
        (folder / "scratchpad" / "target").mkdir(parents=True)
        (folder / "scratchpad" / "target" / "lib.rlib").write_bytes(b"x" * size)
        (folder / "tasks").mkdir()
        transcripts = self.projects / self.project
        transcripts.mkdir(parents=True, exist_ok=True)
        (transcripts / f"{session_id}.jsonl").write_text("{}\n")
        return folder

    def touch_recent(self, path):
        recent = (self.now - timedelta(hours=1)).timestamp()
        os.utime(path, (recent, recent), follow_symlinks=False)

    def sweep(self, runner=None, dry_run=False, clock=None):
        options = {"clock": clock} if clock else {}
        return alert.sweep_sessions(self.config, runner or FakeRunner(), self.now, dry_run, **options)

    def test_idle_session_is_removed_with_its_size(self):
        folder = self.session(size=100_000)
        swept = self.sweep()
        self.assertEqual([item.path for item in swept], [str(folder)])
        self.assertGreaterEqual(swept[0].bytes, 100_000)
        self.assertIsNone(swept[0].error)
        self.assertFalse(folder.exists())
        self.assertTrue((self.projects / self.project / f"{SESSION}.jsonl").exists())

    def test_hard_links_count_once(self):
        folder = self.session(size=1_000_000)
        os.link(folder / "scratchpad" / "target" / "lib.rlib", folder / "scratchpad" / "copy.rlib")
        (size,) = [item.bytes for item in self.sweep(dry_run=True)]
        self.assertLess(size, 1_500_000)

    def test_recent_file_in_the_folder_keeps_it(self):
        folder = self.session()
        self.touch_recent(folder / "scratchpad" / "target" / "lib.rlib")
        self.assertEqual(self.sweep(), [])
        self.assertTrue(folder.exists())

    def test_recent_transcript_or_subagent_transcript_keeps_it(self):
        folder = self.session()
        self.touch_recent(self.projects / self.project / f"{SESSION}.jsonl")
        self.assertEqual(self.sweep(), [])
        other = self.session(OTHER)
        subagents = self.projects / self.project / OTHER / "subagents"
        subagents.mkdir(parents=True)
        (subagents / "agent-a1.jsonl").write_text("{}\n")
        self.touch_recent(subagents / "agent-a1.jsonl")
        self.assertEqual(self.sweep(), [])
        self.assertTrue(folder.exists() and other.exists())

    def test_running_processes_keep_their_sessions(self):
        named = self.session()
        inside = self.session(OTHER)
        runner = FakeRunner(
            ps=f"/bin/zsh\ncat {named}/scratchpad/login.fifo\n",
            lsof=f"p10\nfcwd\nn/\np11\nfcwd\nn{inside}/scratchpad/target\n",
        )
        self.assertEqual(self.sweep(runner), [])
        self.assertTrue(named.exists() and inside.exists())

    def test_registered_running_session_is_kept_and_a_dead_one_is_not(self):
        live = self.session()
        gone = self.session(OTHER)
        (self.registry / f"{os.getpid()}.json").write_text(json.dumps({"pid": os.getpid(), "sessionId": SESSION}))
        (self.registry / f"{dead_pid()}.json").write_text(json.dumps({"sessionId": OTHER}))
        self.assertEqual([item.path for item in self.sweep()], [str(gone)])
        self.assertTrue(live.exists())

    def test_unreadable_registry_entry_of_a_running_process_removes_nothing(self):
        folder = self.session()
        (self.registry / f"{os.getpid()}.json").write_text("{not json")
        self.assertEqual(self.sweep(), [])
        self.assertTrue(folder.exists())

    def test_unreadable_process_list_removes_nothing(self):
        folder = self.session()
        self.assertEqual(self.sweep(FakeRunner(ps_code=1, ps="")), [])
        self.assertEqual(self.sweep(FakeRunner(lsof="")), [])
        self.assertTrue(folder.exists())

    def test_unreadable_folder_inside_a_session_keeps_it(self):
        folder = self.session()
        locked = folder / "scratchpad" / "locked"
        locked.mkdir()
        (locked / "file").write_text("x")
        locked.chmod(0o600)
        self.assertEqual(self.sweep(), [])
        self.assertTrue(folder.exists())

    def test_read_only_folders_are_removed(self):
        folder = self.session()
        cache = folder / "scratchpad" / "go" / "pkg" / "mod" / "example.com@v1"
        cache.mkdir(parents=True)
        (cache / "go.mod").write_text("module example.com\n")
        for path in (cache, cache.parent, cache.parent.parent):
            path.chmod(0o555)
        (swept,) = self.sweep()
        self.assertIsNone(swept.error)
        self.assertFalse(folder.exists())

    def test_session_resumed_during_a_long_sweep_is_kept(self):
        first = self.session()
        second = self.session(OTHER)
        runner = FakeRunner()
        times = iter([0.0, 10.0, 10.0])

        def clock():
            # The registry gains the second session once the first snapshot is old.
            value = next(times)
            if value:
                (self.registry / f"{os.getpid()}.json").write_text(json.dumps({"sessionId": OTHER}))
            return value

        self.assertEqual([item.path for item in self.sweep(runner, clock=clock)], [str(first)])
        self.assertTrue(second.exists())
        self.assertEqual(runner.kinds(), ["ps", "lsof", "ps", "lsof"])

    def test_only_session_folders_are_candidates(self):
        self.session()
        project = self.claude_tmp / self.project
        (project / "not-a-session").mkdir()
        (self.claude_tmp / "cache-break-state-x.json").write_text("{}")
        (self.claude_tmp / "uv-1.lock").touch()
        target = self.root / "keep"
        (target / "data").mkdir(parents=True)
        (project / OTHER).symlink_to(target, target_is_directory=True)
        (self.claude_tmp / "-linked-project").symlink_to(project, target_is_directory=True)
        self.assertEqual(len(self.sweep()), 1)
        self.assertTrue((project / "not-a-session").exists())
        self.assertTrue((self.claude_tmp / "cache-break-state-x.json").exists())
        self.assertTrue((target / "data").exists())

    def test_dry_run_lists_without_removing(self):
        folder = self.session()
        swept = self.sweep(dry_run=True)
        self.assertEqual([item.path for item in swept], [str(folder)])
        self.assertTrue(folder.exists())

    def test_nothing_idle_reads_no_process_list(self):
        runner = FakeRunner()
        self.assertEqual(self.sweep(runner), [])
        folder = self.session()
        self.touch_recent(folder / "tasks")
        self.assertEqual(self.sweep(runner), [])
        self.assertEqual(runner.calls, [])

    def readings(self, *values):
        values = iter(values)
        return lambda: next(values)

    def events(self):
        path = self.config.state_dir / "events.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()]

    def test_low_space_check_alerts_then_sweeps_and_says_what_it_freed(self):
        folder = self.session(size=20_000_000)
        runner = FakeRunner()
        with contextlib.redirect_stdout(io.StringIO()):
            code = alert.run_check(self.config, runner, self.readings(25.0), self.now)
        self.assertEqual(code, 0)
        self.assertFalse(folder.exists())
        self.assertEqual(runner.kinds(), ["launch", "notify", "ps", "lsof", "notify"])
        self.assertEqual(runner.calls[4][0][-2], "Disk space: idle build output removed")
        self.assertIn("removed 1 idle Claude Code session scratch folder (about 20 MB)", runner.calls[4][0][-1])
        events = self.events()
        self.assertEqual([event["event"] for event in events], ["escalated", "swept"])
        self.assertEqual(events[0]["free_gb"], 25.0)
        self.assertEqual(events[1]["removed"], [str(folder)])
        self.assertEqual(list((self.config.state_dir / "trash").iterdir()), [])

    def test_critical_alert_is_logged_and_sent_before_any_sweep_starts(self):
        self.session()
        runner = FakeRunner()
        seen = []

        def sweep(config, *args, **kwargs):
            # What the sweep finds when it starts: the alert already sent and logged.
            seen.append((runner.kinds(), [event["event"] for event in self.events()],
                         json.loads((config.state_dir / "state.json").read_text())["level"]))
            return [], [], None

        with mock.patch.object(alert, "sweep", side_effect=sweep), contextlib.redirect_stdout(io.StringIO()):
            alert.run_check(self.config, runner, self.readings(5.0), self.now)
        self.assertEqual(seen, [(["launch", "notify"], ["escalated"], "critical")])
        self.assertIn("Critical disk space", runner.calls[1][0][-2])

    def test_sweep_stops_at_its_time_limit_and_the_run_ends(self):
        first = self.session()
        second = self.session(OTHER)
        runner = FakeRunner()
        # Each read of the clock moves it on a minute; the limit is 3 minutes.
        ticks = iter(range(0, 6000, 60))
        config = replace(self.config, sweep_minutes=3)
        with contextlib.redirect_stdout(io.StringIO()):
            code = alert.run_check(config, runner, self.readings(25.0), self.now, clock=lambda: next(ticks))
        self.assertEqual(code, 0)
        events = self.events()
        self.assertEqual([event["event"] for event in events], ["escalated", "swept", "sweep_stopped"])
        self.assertEqual(events[2]["limit_minutes"], 3)
        # The first session left its place at once; the second was never touched.
        self.assertEqual(events[1]["removed"], [str(first)])
        self.assertFalse(first.exists())
        self.assertTrue(second.exists())
        # What the stopped deletion left waits in the trash, and the next sweep removes it.
        trash = self.config.state_dir / "trash"
        self.assertEqual(len(list(trash.iterdir())), 1)
        alert.sweep(self.config, runner, self.now, "low")
        self.assertEqual(list(trash.iterdir()), [])
        self.assertFalse(second.exists())

    def test_folder_that_cannot_move_to_the_trash_is_removed_in_place(self):
        folder = self.session()
        (self.config.state_dir).mkdir(parents=True)
        (self.config.state_dir / "trash").write_text("not a folder")
        (swept,) = self.sweep()
        self.assertIsNone(swept.error)
        self.assertFalse(folder.exists())

    def test_failed_sweep_still_alerts(self):
        self.session()
        runner = FakeRunner()
        with mock.patch.object(alert, "sweep_sessions", side_effect=PermissionError("denied")), \
                contextlib.redirect_stdout(io.StringIO()):
            code = alert.run_check(self.config, runner, self.readings(25.0), self.now)
        self.assertEqual(code, 1)
        self.assertEqual(runner.kinds(), ["launch", "notify"])
        self.assertEqual([event["event"] for event in self.events()], ["escalated", "sweep_failed"])

    def test_ok_space_or_no_sweep_leaves_sessions(self):
        folder = self.session()
        runner = FakeRunner()
        alert.run_check(self.config, runner, self.readings(50.0), self.now)
        with contextlib.redirect_stdout(io.StringIO()):
            alert.run_check(replace(self.config, claude_tmp=None), runner, self.readings(25.0), self.now)
        self.assertTrue(folder.exists())
        self.assertNotIn("ps", runner.kinds())

    def test_ok_space_still_finishes_the_trash(self):
        folder = self.session()
        bin_ = self.config.state_dir / "trash" / "left"
        (bin_ / "deps").mkdir(parents=True)
        (bin_ / "deps" / "libx.rlib").write_bytes(b"x")
        runner = FakeRunner()
        alert.run_check(self.config, runner, self.readings(50.0), self.now)
        self.assertFalse(bin_.exists())
        self.assertTrue(folder.exists())
        self.assertEqual(runner.calls, [])

    def test_trash_entry_that_fails_keeps_neither_the_others_nor_quiet(self):
        trash = self.config.state_dir / "trash"
        for name in ("a", "b"):
            (trash / name).mkdir(parents=True)
        real = alert.remove_tree

        def remove(path, limit):
            if path.name == "a":
                raise PermissionError("denied")
            real(path, limit)

        with mock.patch.object(alert, "remove_tree", side_effect=remove), self.assertRaises(PermissionError):
            alert.empty_trash(trash, alert.Limit())
        self.assertEqual([entry.name for entry in trash.iterdir()], ["a"])

    def test_config_defaults_follow_the_module_defaults(self):
        config = alert.Config()
        self.assertEqual(config.claude_projects, alert.DEFAULT_CLAUDE_PROJECTS)
        self.assertEqual(config.claude_sessions, alert.DEFAULT_CLAUDE_SESSIONS)
        self.assertTrue(str(config.claude_projects).startswith(SANDBOX.name))
        self.assertFalse(config.interactive_notify)
        self.assertIsNone(config.interactive_board)
        self.assertIsNone(config.board)
        self.assertIsNone(config.worktrees)
        self.assertIsNone(config.board_worktrees)

    def test_sizes_read_in_megabytes_below_a_gigabyte(self):
        self.assertEqual(alert.format_size(20_000_000), "20 MB")
        self.assertEqual(alert.format_size(2_500_000_000), "2.5 GB")


class TargetSweepTest(unittest.TestCase):
    """Cargo target folders in T3 worktrees and in the Claude Code worktrees of their
    repositories. Files made now count as idle two days ahead."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.worktrees = self.root / "t3-worktrees"
        self.repo = self.root / "repo"
        (self.repo / ".git" / "worktrees").mkdir(parents=True)
        self.registry = self.root / "sessions"
        self.registry.mkdir()
        self.now = datetime.now(timezone.utc) + timedelta(days=2)
        self.config = replace(
            CONFIG, state_dir=self.root / "state", claude_sessions=self.registry, worktrees=self.worktrees
        )

    def tearDown(self):
        self.tmp.cleanup()

    def worktree(self, path, name):
        """A linked worktree of self.repo at path, with a source file."""
        (path / "src").mkdir(parents=True)
        (path / "src" / "lib.rs").write_text("pub fn f() {}\n")
        (path / "Cargo.toml").write_text("[package]\nname = 'x'\n")
        (path / ".git").write_text(f"gitdir: {self.repo}/.git/worktrees/{name}\n")
        return path

    def t3_worktree(self, name="t3-1", project="repo"):
        return self.worktree(self.worktrees / project / name, name)

    def target(self, folder, size=4096, tag=alert.CARGO_TAG + b"\n# cargo\n"):
        (folder / "debug" / "deps").mkdir(parents=True)
        (folder / "debug" / "deps" / "libx.rlib").write_bytes(b"x" * size)
        for name in alert.CARGO_LOCKS:
            (folder / "debug" / name).touch()
        if tag is not None:
            (folder / "CACHEDIR.TAG").write_bytes(tag)
        return folder

    def set_mtime(self, path, hours_ago):
        when = (self.now - timedelta(hours=hours_ago)).timestamp()
        os.utime(path, (when, when))

    def built(self, target):
        return (target / "debug" / "deps" / "libx.rlib").exists()

    def assert_emptied(self, target):
        """Only the tag, the lock files and the folders holding them are left."""
        left = sorted(str(path.relative_to(target)) for path in target.rglob("*"))
        self.assertEqual(left, ["CACHEDIR.TAG", "debug", *sorted(f"debug/{name}" for name in alert.CARGO_LOCKS)])

    def sweep(self, runner=None, level="low", dry_run=False):
        return alert.sweep_targets(self.config, runner or FakeRunner(), self.now, level, dry_run)

    def test_idle_targets_in_t3_and_claude_worktrees_are_removed(self):
        tree = self.t3_worktree()
        top = self.target(tree / "target", size=100_000)
        nested = self.target(tree / "services" / "api" / "target")
        claude = self.worktree(self.repo / ".claude" / "worktrees" / "wt-a", "wt-a")
        claude_target = self.target(claude / "target")
        swept = self.sweep()
        self.assertEqual(
            sorted(item.path for item in swept), sorted(map(str, (top, nested, claude_target)))
        )
        self.assertTrue(all(item.kind == "target" and item.error is None for item in swept))
        self.assertGreaterEqual(max(item.bytes for item in swept), 100_000)
        for folder in (top, nested, claude_target):
            self.assert_emptied(folder)
        self.assertTrue((tree / "src" / "lib.rs").exists() and (claude / "Cargo.toml").exists())

    def test_only_cargo_tagged_target_folders_are_candidates(self):
        tree = self.t3_worktree()
        untagged = self.target(tree / "target", tag=None)
        other_tag = self.target(tree / "a" / "target", tag=b"Signature: 0000\n")
        named_build = self.target(tree / "build")
        hidden = self.target(tree / ".cache" / "target")
        modules = self.target(tree / "node_modules" / "pkg" / "target")
        real = self.target(self.root / "elsewhere" / "target")
        (tree / "b").mkdir()
        (tree / "b" / "target").symlink_to(real, target_is_directory=True)
        self.assertEqual(self.sweep(), [])
        for folder in (untagged, other_tag, named_build, hidden, modules, real):
            self.assertTrue(folder.exists())

    def test_recent_change_keeps_it_for_the_level_idle_time(self):
        target = self.target(self.t3_worktree() / "target")
        self.set_mtime(target / "debug" / "deps" / "libx.rlib", hours_ago=3)
        self.assertEqual(self.sweep(level="low"), [])
        self.assertTrue(self.built(target))
        self.assertEqual([item.path for item in self.sweep(level="critical")], [str(target)])
        self.assert_emptied(target)

    def test_held_build_lock_keeps_it(self):
        target = self.target(self.t3_worktree() / "target")
        descriptor = os.open(target / "debug" / ".cargo-build-lock", os.O_RDONLY)
        try:
            alert.fcntl.flock(descriptor, alert.fcntl.LOCK_EX | alert.fcntl.LOCK_NB)
            self.assertEqual(self.sweep(), [])
            self.assertTrue(self.built(target))
        finally:
            os.close(descriptor)
        self.assertEqual([item.path for item in self.sweep()], [str(target)])

    def test_locks_are_released_when_a_later_one_is_held(self):
        target = self.target(self.t3_worktree() / "target")
        locks = alert.build_lock_files(target)
        # The files sort by name, so .cargo-lock is taken last.
        self.assertEqual(locks[-1], target / "debug" / ".cargo-lock")
        descriptor = os.open(locks[-1], os.O_RDONLY)
        try:
            alert.fcntl.flock(descriptor, alert.fcntl.LOCK_EX | alert.fcntl.LOCK_NB)
            self.assertIsNone(alert.take_build_locks(locks))
            # The locks taken before the held one were released.
            again = alert.take_build_locks(locks[:-1])
            self.assertEqual(len(again), len(alert.CARGO_LOCKS) - 1)
            alert.release(again)
        finally:
            os.close(descriptor)

    def test_locks_tag_and_profile_folders_outlive_the_sweep(self):
        target = self.target(self.t3_worktree() / "target")
        triple = target / "aarch64-apple-darwin" / "release"
        (triple / "build").mkdir(parents=True)
        (triple / "build" / "out.o").write_bytes(b"x" * 4096)
        (triple / ".cargo-lock").touch()
        (target / "doc").mkdir()
        (target / ".rustc_info.json").write_text("{}")
        locks = alert.build_lock_files(target)
        self.assertEqual(len(locks), len(alert.CARGO_LOCKS) + 1)
        inodes = {lock: lock.stat().st_ino for lock in locks}
        tag = (target / "CACHEDIR.TAG").read_bytes()
        self.assertEqual([item.path for item in self.sweep()], [str(target)])
        # A build waiting on these locks gets the same files, in a folder still tagged.
        self.assertEqual({lock: lock.stat().st_ino for lock in locks}, inodes)
        self.assertEqual((target / "CACHEDIR.TAG").read_bytes(), tag)
        self.assertEqual(sorted(path.name for path in triple.iterdir()), [".cargo-lock"])
        self.assertFalse((target / "doc").exists() or (target / ".rustc_info.json").exists())
        self.assertFalse((target / "debug" / "deps").exists())

    def test_emptied_target_is_not_swept_again(self):
        target = self.target(self.t3_worktree() / "target")
        self.assertEqual(len(self.sweep()), 1)
        runner = FakeRunner()
        self.assertEqual(self.sweep(runner), [])
        self.assertEqual(runner.calls, [])
        self.assert_emptied(target)

    def test_unreadable_registry_does_not_stop_the_target_sweep(self):
        (self.registry / f"{os.getpid()}.json").write_text("not json")
        target = self.target(self.t3_worktree() / "target")
        self.assertEqual([item.path for item in self.sweep()], [str(target)])

    def test_failing_session_sweep_keeps_the_target_sweep(self):
        target = self.target(self.t3_worktree() / "target")
        with mock.patch.object(alert, "sweep_sessions", side_effect=PermissionError("denied")):
            swept, failures, stopped = alert.sweep(self.config, FakeRunner(), self.now)
        self.assertIsNone(stopped)
        self.assertEqual([item.path for item in swept], [str(target)])
        self.assertEqual([(failure["sweep"], failure["error"]) for failure in failures], [("sessions", "denied")])
        self.assert_emptied(target)

    def test_target_sweep_stopped_mid_deletion_empties_the_folder_and_frees_its_locks(self):
        first = self.target(self.t3_worktree("t3-1") / "target")
        second = self.target(self.t3_worktree("t3-2") / "target")
        ticks = iter(range(100))
        limit = alert.Limit(3, lambda: next(ticks))
        swept = alert.sweep_targets(self.config, FakeRunner(), self.now, limit=limit)
        self.assertTrue(limit.reached)
        self.assertEqual([(item.path, item.error) for item in swept], [(str(first), None)])
        self.assert_emptied(first)
        self.assertTrue((second / "debug" / "deps" / "libx.rlib").exists())
        self.assertEqual(len(list((self.config.state_dir / "trash").iterdir())), 1)
        held = alert.take_build_locks(alert.build_lock_files(first))
        self.assertIsNotNone(held)
        alert.release(held)

    def test_running_processes_keep_their_targets(self):
        named = self.target(self.t3_worktree("t3-1") / "target")
        inside = self.target(self.t3_worktree("t3-2") / "target")
        beside = self.target(self.t3_worktree("t3-3") / "target")
        runner = FakeRunner(
            ps=f"/bin/zsh\n{named}/debug/deps/daemon-1234 --serve\n",
            lsof=f"p10\nfcwd\nn{inside}/debug\np11\nfcwd\nn{beside.parent}\n",
        )
        self.assertEqual([item.path for item in self.sweep(runner)], [str(beside)])
        self.assertTrue(self.built(named) and self.built(inside))

    def test_unreadable_process_list_removes_nothing(self):
        target = self.target(self.t3_worktree() / "target")
        self.assertEqual(self.sweep(FakeRunner(ps_code=1, ps="")), [])
        self.assertTrue(self.built(target))

    def test_dry_run_lists_without_removing(self):
        target = self.target(self.t3_worktree() / "target")
        (swept,) = self.sweep(dry_run=True)
        self.assertEqual((swept.path, swept.kind), (str(target), "target"))
        self.assertTrue(self.built(target))

    def test_nothing_to_sweep_reads_no_process_list(self):
        runner = FakeRunner()
        self.assertEqual(self.sweep(runner), [])
        self.assertEqual(alert.sweep_targets(replace(self.config, worktrees=None), runner, self.now), [])
        target = self.target(self.t3_worktree() / "target")
        self.set_mtime(target / "debug" / "deps" / "libx.rlib", hours_ago=0.5)
        self.assertEqual(self.sweep(runner, level="critical"), [])
        self.assertEqual(runner.calls, [])

    def test_main_checkout_reads_only_linked_worktree_git_files(self):
        tree = self.t3_worktree()
        self.assertEqual(alert.main_checkout(tree), self.repo)
        (tree / ".git").write_text(f"gitdir: {os.path.relpath(self.repo, tree)}/.git/worktrees/t3-1\n")
        self.assertEqual(alert.main_checkout(tree), self.repo)
        (tree / ".git").write_text("gitdir: /somewhere/else\n")
        self.assertIsNone(alert.main_checkout(tree))
        (tree / ".git").unlink()
        (tree / ".git").mkdir()
        self.assertIsNone(alert.main_checkout(tree))

    def test_low_space_check_sweeps_targets_and_says_so(self):
        target = self.target(self.t3_worktree() / "target", size=3_000_000)
        runner = FakeRunner()
        values = iter((25.0, 27.0))
        with contextlib.redirect_stdout(io.StringIO()):
            code = alert.run_check(self.config, runner, lambda: next(values), self.now)
        self.assertEqual(code, 0)
        self.assert_emptied(target)
        self.assertIn("removed 1 idle Rust target folder in agent worktrees (about 3 MB)", runner.calls[-1][0][-1])

    def test_note_names_both_kinds(self):
        swept = [
            alert.Swept("/a", 1_000_000_000),
            alert.Swept("/b", 2_000_000_000, kind="target"),
            alert.Swept("/c", 500_000_000, kind="target"),
            alert.Swept("/d", 9_000_000_000, "Permission denied", "target"),
        ]
        self.assertEqual(
            alert.sweep_note(swept),
            "The monitor removed 1 idle Claude Code session scratch folder and 2 idle Rust "
            "target folders in agent worktrees (about 3.5 GB).",
        )


class StateFileTest(unittest.TestCase):
    def test_round_trip(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "nested" / "state.json"
            state = alert.State("low", THREAD, "orca", NOW.isoformat(), True, 42, False)
            alert.save_state(path, state)
            self.assertEqual(alert.load_state(path), state)

    def test_legacy_thread_id_migrates_to_host_session_id(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "state.json"
            path.write_text(json.dumps({"level": "low", "thread_id": THREAD, "pending": False}))
            loaded = alert.load_state(path)
            self.assertEqual(loaded.level, "low")
            self.assertEqual(loaded.host_session_id, THREAD)
            self.assertIsNone(loaded.host_kind)

    def test_missing_file_is_fresh_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(alert.load_state(Path(tmp) / "state.json"), alert.State())

    def test_corrupt_or_invalid_file_is_fresh_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "state.json"
            for content in ("{not json", "[]", '{"level": "full"}', '{"last_alert_at": "soon"}', '{"host_kind": 123}'):
                path.write_text(content)
                with contextlib.redirect_stderr(io.StringIO()) as err:
                    self.assertEqual(alert.load_state(path), alert.State())
                self.assertIn("Ignoring", err.getvalue())


class MeasureTest(unittest.TestCase):
    def test_free_space_matches_statvfs(self):
        stats = os.statvfs("/")
        self.assertAlmostEqual(alert.free_gb("/"), stats.f_bavail * stats.f_frsize / 1e9, delta=1.0)
        self.assertGreater(alert.free_gb("/"), 0)


class LaunchAgentTest(unittest.TestCase):
    def test_plist_runs_check_every_ten_minutes(self):
        agent = alert.launch_agent(
            "/bin/uv", Path("/repo/disk-alert/disk_space_alert.py"), Path("/state"), 30.0, 20.0
        )
        decoded = plistlib.loads(plistlib.dumps(agent))
        self.assertEqual(decoded["Label"], "com.syz51.disk-space-alert")
        self.assertEqual(
            decoded["ProgramArguments"],
            ["/bin/uv", "run", "--no-cache", "--no-project", "--python", "3.11", "python", "-B",
             "/repo/disk-alert/disk_space_alert.py", "check", "--low-gb", "30",
             "--critical-gb", "20", "--sweep-minutes", "5"],
        )
        self.assertEqual(decoded["StartInterval"], 600)
        # Background would let macOS throttle the sweep's disk I/O and CPU.
        self.assertEqual(decoded["ProcessType"], "Standard")
        self.assertTrue(decoded["RunAtLoad"])
        self.assertEqual(decoded["StandardErrorPath"], "/state/launchd.log")

    def test_install_dry_run_prints_plist_without_loading(self):
        run = FakeRunner()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = alert.main(
                ["install", "--dry-run", "--low-gb", "50", "--critical-gb", "25", "--sweep-minutes", "2.5"], run=run
            )
        self.assertEqual(code, 0)
        self.assertEqual(run.calls, [])
        decoded = plistlib.loads(out.getvalue().encode())
        self.assertEqual(
            decoded["ProgramArguments"][-8:],
            [str(SCRIPT), "check", "--low-gb", "50", "--critical-gb", "25", "--sweep-minutes", "2.5"],
        )

    def test_sweep_minutes_must_be_above_zero(self):
        for value in ("0", "-1", "nan"):
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                alert.main(["check", "--sweep-minutes", value, "--free-gb", "50"])

    def test_install_rejects_inverted_thresholds(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            alert.main(["install", "--dry-run", "--low-gb", "20", "--critical-gb", "25"])


class CommandLineTest(unittest.TestCase):
    """Runs the real command runner against fake `board` (`board host` + `board ask`) and `osascript`."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.log = self.root / "calls.log"
        self.board = self.fake_program(
            "board",
            f"""
            printf 'board %s\\n' "$*" >> '{self.log}'
            case " $* " in
              *" host info "*)
                [ -f '{self.root}/host-unsupported' ] && {{ printf "error: unrecognized subcommand 'host'\\n\\nUsage: board [OPTIONS] <COMMAND>\\n" >&2; exit 2; }}
                [ -f '{self.root}/host-down' ] && {{ echo '{{"error":{{"code":"host_offline","message":"connection refused"}}}}'; echo 'connection refused' >&2; exit 1; }}
                echo '{{"kind":"t3","device":"test-mac","available":true,"capabilities":{{"supports_steer":true}}}}'
                ;;
              *" host launch "*)
                [ -f '{self.root}/host-unsupported' ] && {{ printf "error: unrecognized subcommand 'host'\\n\\nUsage: board [OPTIONS] <COMMAND>\\n" >&2; exit 2; }}
                [ -f '{self.root}/host-down' ] && {{ echo 'connection refused' >&2; exit 1; }}
                echo '{{"session_id":"{THREAD}","host_kind":"t3","status":"starting"}}'
                ;;
              *" host send "*)
                [ -f '{self.root}/host-unsupported' ] && {{ printf "error: unrecognized subcommand 'host'\\n\\nUsage: board [OPTIONS] <COMMAND>\\n" >&2; exit 2; }}
                [ -f '{self.root}/host-down' ] && {{ echo 'connection refused' >&2; exit 1; }}
                echo '{{"session_id":"{THREAD}","host_kind":"t3","delivered":true,"status":"queued"}}'
                ;;
              *" ask "*)
                echo '{{"id": 77, "status": "open"}}'
                ;;
              *" withdraw "*)
                echo '{{"id": 77, "status": "withdrawn"}}'
                ;;
            esac
            """,
        )
        self.osascript = self.fake_program(
            "osascript", f"""printf 'notify %s\\n' "$*" >> '{self.log}'"""
        )
        self.state_dir = self.root / "state"
        # Isolate CLI tests from host ps/lsof so offline suites pass without lsof installed.
        running_processes_patch = mock.patch.object(
            alert,
            "running_processes",
            return_value=alert.Processes(frozenset(), "/sbin/launchd\n", ("/",)),
        )
        self.running_processes_mock = running_processes_patch.start()
        self.addCleanup(running_processes_patch.stop)

    def tearDown(self):
        self.tmp.cleanup()

    def fake_program(self, name, body):
        path = self.root / name
        path.write_text("#!/bin/sh\n" + textwrap.dedent(body))
        path.chmod(path.stat().st_mode | stat.S_IEXEC)
        return str(path)

    def check(self, free, extra=()):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = alert.main(
                ["check", "--free-gb", str(free), "--state-dir", str(self.state_dir),
                 "--interactive-notify", "--no-board", "--board", self.board,
                 "--interactive-project", "dotfiles",
                 "--osascript", self.osascript, *extra]
            )
        return code, out.getvalue()

    def test_episode_end_to_end(self):
        self.assertEqual(self.check(50), (0, ""))
        self.assertFalse(self.log.exists())

        code, out = self.check(25)
        self.assertEqual(code, 0)
        rec1 = json.loads(out)
        self.assertEqual(rec1["event"], "escalated")
        self.assertEqual(rec1["host_session_id"], THREAD)
        self.assertEqual(rec1["host_kind"], "t3")
        log = self.log.read_text()
        self.assertIn("board host launch --json --project dotfiles --worktree none --title=Low disk space: 25.0 GB free", log)
        self.assertIn("read-only check", log)
        self.assertIn("notify -e on run argv", log)
        state1 = json.loads((self.state_dir / "state.json").read_text())
        self.assertEqual(state1["host_session_id"], THREAD)
        self.assertEqual(state1["host_kind"], "t3")

        self.assertEqual(self.check(24), (0, ""))

        code, out = self.check(15)
        self.assertEqual(json.loads(out)["event"], "escalated")
        self.assertIn(f"board host send --json {THREAD} --message=", self.log.read_text())

        code, out = self.check(45)
        self.assertEqual(json.loads(out)["event"], "recovered")
        state = json.loads((self.state_dir / "state.json").read_text())
        self.assertEqual(state["level"], "ok")
        self.assertIsNone(state["host_session_id"])
        self.assertIsNone(state["host_kind"])
        events = (self.state_dir / "events.jsonl").read_text().splitlines()
        self.assertEqual([json.loads(e)["event"] for e in events], ["escalated", "escalated", "recovered"])

    def test_interactive_host_outage_is_retried(self):
        (self.root / "host-down").touch()
        code, out = self.check(25)
        self.assertEqual(code, 1)
        self.assertIn("connection refused", json.loads(out)["host_error"])
        self.assertIn("retrying", self.log.read_text())

        (self.root / "host-down").unlink()
        code, out = self.check(25)
        self.assertEqual(code, 0)
        record = json.loads(out)
        self.assertEqual(record["event"], "retry")
        self.assertEqual(record["host_session_id"], THREAD)
        self.assertEqual(record["host_kind"], "t3")
        self.assertEqual(self.log.read_text().count("notify "), 1)

    def test_missing_board_program_is_reported(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = alert.main(
                ["check", "--free-gb", "25", "--state-dir", str(self.state_dir),
                 "--interactive-notify", "--no-board", "--board", str(self.root / "absent"),
                 "--osascript", self.osascript]
            )
        self.assertEqual(code, 1)
        self.assertIn("launch exit 127", json.loads(out.getvalue())["host_error"])

    def test_deprecated_t3_notify_alias_routes_through_board_host_and_warns(self):
        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = alert.main(
                ["check", "--free-gb", "25", "--state-dir", str(self.state_dir),
                 "--t3-notify", "--no-board", "--board", self.board,
                 "--t3-project", "/scratch", "--osascript", self.osascript]
            )
        self.assertEqual(code, 0)
        self.assertIn("--t3-notify is deprecated", err.getvalue())
        rec = json.loads(out.getvalue())
        self.assertEqual(rec["host_session_id"], THREAD)
        self.assertEqual(rec["host_kind"], "t3")
        self.assertIn("board host launch --json --project /scratch --worktree none", self.log.read_text())

    def test_unsupported_board_host_cli_exits_zero_for_check_retry_dry_run_and_test(self):
        (self.root / "host-unsupported").touch()

        # 1. Critical escalation with --t3-notify still succeeds via board ask + osascript and exits 0.
        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = alert.main(
                ["check", "--free-gb", "19.3", "--state-dir", str(self.state_dir),
                 "--t3-notify", "--board", self.board, "--board-slug", "dotfiles",
                 "--osascript", self.osascript]
            )
        self.assertEqual(code, 0)
        rec = json.loads(out.getvalue())
        self.assertEqual(rec["event"], "escalated")
        self.assertEqual(rec["level"], "critical")
        self.assertEqual(rec["ask_id"], 77)
        self.assertIsNone(rec["board_error"])
        self.assertIsNone(rec["host_error"])
        self.assertEqual(rec["host_skipped"], alert.UNSUPPORTED_BOARD_HOST_SKIPPED)
        saved = json.loads((self.state_dir / "state.json").read_text())
        self.assertFalse(saved["pending"])
        self.assertEqual(saved["ask_id"], 77)

        # 2. Pre-existing pending retry state with persisted session clears cleanly on `send` without calling `launch`.
        (self.state_dir / "state.json").write_text(
            json.dumps(
                {
                    "level": "critical",
                    "host_session_id": THREAD,
                    "host_kind": None,
                    "last_alert_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                    "pending": True,
                    "ask_id": 272,
                    "board_pending": False,
                }
            )
        )
        self.log.unlink()
        out_retry = io.StringIO()
        with contextlib.redirect_stdout(out_retry), contextlib.redirect_stderr(io.StringIO()):
            code_retry = alert.main(
                ["check", "--free-gb", "19.5", "--state-dir", str(self.state_dir),
                 "--t3-notify", "--board", self.board, "--board-slug", "dotfiles",
                 "--osascript", self.osascript]
            )
        self.assertEqual(code_retry, 0)
        rec_retry = json.loads(out_retry.getvalue())
        self.assertEqual(rec_retry["event"], "retry")
        self.assertIsNone(rec_retry["host_error"])
        self.assertEqual(rec_retry["host_skipped"], alert.UNSUPPORTED_BOARD_HOST_SKIPPED)
        retry_log = self.log.read_text()
        self.assertIn(f"board host send --json {THREAD}", retry_log)
        self.assertNotIn("board host launch", retry_log)
        self.assertFalse(json.loads((self.state_dir / "state.json").read_text())["pending"])

        # 3. `check --dry-run --interactive-notify` probes `host info` and exits 0 with action="skip".
        out_dry = io.StringIO()
        with contextlib.redirect_stdout(out_dry):
            code_dry = alert.main(
                ["check", "--dry-run", "--free-gb", "19.5", "--state-dir", str(self.state_dir),
                 "--interactive-notify", "--board", self.board, "--osascript", self.osascript]
            )
        self.assertEqual(code_dry, 0)
        dry_payload = json.loads(out_dry.getvalue())
        self.assertFalse(dry_payload["interactive_host"]["available"])
        self.assertTrue(dry_payload["interactive_host"]["unsupported"])
        self.assertEqual(dry_payload["interactive_host"]["action"], "skip")
        self.assertNotIn("error", dry_payload["interactive_host"])

        # 4. `test --interactive-notify` exits 0 with host_skipped when `board host` is unsupported.
        out_test = io.StringIO()
        with contextlib.redirect_stdout(out_test):
            code_test = alert.main(
                ["test", "--volume", "/", "--state-dir", str(self.state_dir),
                 "--interactive-notify", "--board", self.board, "--osascript", self.osascript]
            )
        self.assertEqual(code_test, 0)
        test_rec = json.loads(out_test.getvalue())
        self.assertIsNone(test_rec["host_error"])
        self.assertEqual(test_rec["host_skipped"], alert.UNSUPPORTED_BOARD_HOST_SKIPPED)
        self.assertEqual(test_rec["ask_id"], 77)

    def test_dry_run_with_interactive_notify_probes_board_host_info_read_only(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = alert.main(
                ["check", "--dry-run", "--free-gb", "25", "--state-dir", str(self.state_dir),
                 "--interactive-notify", "--board", self.board, "--osascript", self.osascript]
            )
        self.assertEqual(code, 0)
        payload = json.loads(out.getvalue())
        self.assertEqual(payload["channels"], {"notify": True, "board": True, "interactive": True})
        self.assertEqual(payload["interactive_host"]["kind"], "t3")
        self.assertTrue(payload["interactive_host"]["available"])
        self.assertEqual(payload["interactive_host"]["action"], "launch")
        log_text = self.log.read_text()
        self.assertIn("board host info --json", log_text)
        self.assertNotIn("host launch", log_text)
        self.assertNotIn("ask", log_text)
        self.assertFalse((self.state_dir / "state.json").exists())

    def test_default_check_skips_interactive_host_and_uses_native_notify_and_board(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = alert.main(
                ["check", "--free-gb", "25", "--state-dir", str(self.state_dir),
                 "--board", self.board, "--board-slug", "dotfiles",
                 "--osascript", self.osascript]
            )
        self.assertEqual(code, 0)
        record = json.loads(out.getvalue())
        self.assertEqual(record["event"], "escalated")
        self.assertIsNone(record["host_error"])
        self.assertIsNone(record["host_session_id"])
        self.assertIsNone(record["host_kind"])
        self.assertEqual(record["ask_id"], 77)
        self.assertIsNone(record["board_error"])
        log_text = self.log.read_text()
        self.assertNotIn("host launch", log_text)
        self.assertIn("board --agent script:disk-alert-", log_text)
        self.assertIn("--register ask --board dotfiles --kind action --option Acknowledge --json --", log_text)
        self.assertIn("Sent to board/Telegram.", log_text)

        # --no-interactive and --no-t3 both override --interactive-notify / --t3-notify.
        out2 = io.StringIO()
        with contextlib.redirect_stdout(out2), contextlib.redirect_stderr(io.StringIO()):
            code2 = alert.main(
                ["check", "--free-gb", "15", "--state-dir", str(self.state_dir),
                 "--interactive-notify", "--no-interactive", "--board", self.board,
                 "--osascript", self.osascript]
            )
        self.assertEqual(code2, 0)
        rec2 = json.loads(out2.getvalue())
        self.assertIsNone(rec2["host_error"])
        self.assertIsNone(rec2["host_session_id"])
        self.assertEqual(rec2["ask_id"], 77)

        # Recovery withdraws the open board ask and resets state.
        out3 = io.StringIO()
        with contextlib.redirect_stdout(out3):
            code3 = alert.main(
                ["check", "--free-gb", "45", "--state-dir", str(self.state_dir),
                 "--board", self.board, "--osascript", self.osascript]
            )
        self.assertEqual(code3, 0)
        rec3 = json.loads(out3.getvalue())
        self.assertEqual(rec3["event"], "recovered")
        self.assertIsNone(rec3["board_error"])
        self.assertIn("withdraw --json 77", self.log.read_text())
        saved = json.loads((self.state_dir / "state.json").read_text())
        self.assertEqual(saved["level"], "ok")
        self.assertIsNone(saved["ask_id"])
        self.assertFalse(saved["board_pending"])

    def idle_session(self):
        claude_tmp = self.root / "claude-tmp"
        folder = claude_tmp / "-p" / SESSION
        folder.mkdir(parents=True)
        return claude_tmp, folder

    def idle_target(self):
        """A cargo target folder in a T3 worktree under root/worktrees."""
        target = self.root / "worktrees" / "repo" / "t3-1" / "target"
        (target / "debug").mkdir(parents=True)
        (target / "debug" / "libx.rlib").write_bytes(b"x" * 4096)
        (target / "CACHEDIR.TAG").write_bytes(alert.CARGO_TAG + b"\n")
        return target

    def sweep_args(self, claude_tmp):
        return ["--claude-tmp", str(claude_tmp), "--claude-projects", str(self.root / "projects"),
                "--claude-sessions", str(self.root / "sessions"), "--worktrees", str(self.root / "worktrees")]

    def test_sweep_command_lists_removes_and_logs(self):
        claude_tmp, folder = self.idle_session()
        target = self.idle_target()
        later = datetime.now(timezone.utc) + timedelta(days=2)
        base = ["sweep", "--state-dir", str(self.state_dir), *self.sweep_args(claude_tmp)]
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(alert.main(base + ["--dry-run"], now=later), 0)
        listed = json.loads(out.getvalue())
        self.assertTrue(listed["dry_run"])
        self.assertEqual([item["path"] for item in listed["sessions"]], [str(folder)])
        self.assertEqual([item["path"] for item in listed["targets"]], [str(target)])
        self.assertTrue(folder.exists() and (target / "debug").exists())
        self.assertEqual(listed["failures"], [])
        self.assertFalse((self.state_dir / "events.jsonl").exists())

        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(alert.main(base + ["--no-sweep"], now=later), 0)
        self.assertTrue(folder.exists() and (target / "debug").exists())

        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(alert.main(base, now=later), 0)
        self.assertFalse(folder.exists())
        self.assertEqual([path.name for path in target.iterdir()], ["CACHEDIR.TAG"])
        (event,) = [json.loads(line) for line in (self.state_dir / "events.jsonl").read_text().splitlines()]
        self.assertEqual((event["event"], event["removed"]), ("swept", [str(folder), str(target)]))

    def test_simulated_reading_never_sweeps(self):
        claude_tmp, folder = self.idle_session()
        target = self.idle_target()
        later = datetime.now(timezone.utc) + timedelta(days=2)
        with contextlib.redirect_stdout(io.StringIO()):
            alert.main(
                ["check", "--free-gb", "15", "--state-dir", str(self.state_dir), "--board", self.board,
                 "--osascript", self.osascript, *self.sweep_args(claude_tmp)],
                now=later,
            )
        self.assertTrue(folder.exists() and (target / "debug").exists())
        self.running_processes_mock.assert_not_called()

    def test_failed_sweep_command_logs_it_and_fails(self):
        claude_tmp, _folder = self.idle_session()
        target = self.idle_target()
        later = datetime.now(timezone.utc) + timedelta(days=2)
        out = io.StringIO()
        with mock.patch.object(alert, "sweep_sessions", side_effect=PermissionError("denied")), \
                contextlib.redirect_stdout(out):
            code = alert.main(["sweep", "--state-dir", str(self.state_dir), *self.sweep_args(claude_tmp)], now=later)
        self.assertEqual(code, 1)
        printed = json.loads(out.getvalue())
        self.assertEqual([item["path"] for item in printed["targets"]], [str(target)])
        self.assertEqual([failure["sweep"] for failure in printed["failures"]], ["sessions"])
        events = [json.loads(line) for line in (self.state_dir / "events.jsonl").read_text().splitlines()]
        self.assertEqual([event["event"] for event in events], ["sweep_failed", "swept"])

    def test_critical_must_be_below_low(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            alert.main(["check", "--low-gb", "20", "--critical-gb", "30"])


def init_t3_db(db_path: Path, threads=(), runs=(), requests=()):
    import sqlite3
    conn = sqlite3.connect(db_path)
    try:
        conn.executescript(
            """
            CREATE TABLE orchestration_v2_projection_threads (
                thread_id TEXT PRIMARY KEY,
                payload_json TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_runs (
                run_id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                status TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_runtime_requests (
                request_id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                status TEXT NOT NULL
            );
            """
        )
        for tid, wt, updated_at in threads:
            conn.execute(
                "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?)",
                (tid, json.dumps({"worktreePath": str(wt)}), updated_at),
            )
        for rid, tid, status in runs:
            conn.execute("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?)", (rid, tid, status))
        for qid, tid, status in requests:
            conn.execute(
                "INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, ?)",
                (qid, tid, status),
            )
        conn.commit()
    finally:
        conn.close()


class DailyWorktreeSweepTest(unittest.TestCase):
    """Real git repository + linked worktrees + read-only T3 SQLite DB."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.origin = self.root / "origin.git"
        self.repo = self.root / "repo"
        self.worktrees = self.root / "worktrees"
        self.db_path = self.root / "statev2.sqlite"
        self.now = datetime.now(timezone.utc) + timedelta(days=5)
        self.old_iso = (self.now - timedelta(days=3)).isoformat()
        self.recent_iso = (self.now - timedelta(hours=2)).isoformat()
        self.git_env = {
            **os.environ,
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
            "GIT_AUTHOR_DATE": "2026-11-01T00:00:00Z",
            "GIT_COMMITTER_DATE": "2026-11-01T00:00:00Z",
        }
        self._git(self.root, "init", "--bare", "-b", "main", str(self.origin))
        self._git(self.root, "clone", str(self.origin), str(self.repo))
        (self.repo / "README.md").write_text("hello\n")
        (self.repo / ".gitignore").write_text(".env\n.env.*\n!.env.example\ntarget/\n")
        (self.repo / ".env.example").write_text("KEY=value\n")
        self._git(self.repo, "add", ".")
        self._git(self.repo, "commit", "-m", "initial")
        self._git(self.repo, "push", "-u", "origin", "main")
        self._git(self.repo, "remote", "set-head", "origin", "main")
        init_t3_db(self.db_path)
        self.config = replace(
            CONFIG,
            state_dir=self.root / "state",
            worktrees=self.worktrees,
            t3_db=self.db_path,
            search_path="",
        )

    def tearDown(self):
        self.tmp.cleanup()

    def _git(self, cwd: Path, *args: str):
        return subprocess.run(
            ["git", "-C", str(cwd), *args],
            env=self.git_env,
            capture_output=True,
            text=True,
            check=True,
        )

    def add_worktree(self, name: str, ref: str = "HEAD", detach: bool = True, branch: str | None = None) -> Path:
        path = self.worktrees / "repo" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        if branch is not None:
            self._git(self.repo, "worktree", "add", "-b", branch, str(path), ref)
        elif detach:
            self._git(self.repo, "worktree", "add", "--detach", str(path), ref)
        else:
            self._git(self.repo, "worktree", "add", str(path), ref)
        return path

    def make_runner(self, ps="/sbin/launchd\n", lsof="p1\nn/\n"):
        def run(args, input_text):
            if args[0] == "ps":
                return subprocess.CompletedProcess(args, 0, ps, "")
            if args[0] == "lsof":
                return subprocess.CompletedProcess(args, 1, lsof, "")
            return alert.run_command(args, input_text)
        return run

    def test_clean_idle_merged_worktree_is_removed_and_dry_run_preserves_it(self):
        tree = self.add_worktree("wt-merged")
        dry = alert.sweep_merged_worktrees(self.config, self.make_runner(), self.now, dry_run=True)
        self.assertEqual([item.path for item in dry], [str(tree)])
        self.assertTrue(tree.exists())

        swept = alert.sweep_merged_worktrees(self.config, self.make_runner(), self.now, dry_run=False)
        self.assertEqual([(item.path, item.kind, item.error) for item in swept], [(str(tree), "worktree", None)])
        self.assertFalse(tree.exists())

    def test_dirty_unmerged_or_secret_env_worktrees_are_kept(self):
        dirty = self.add_worktree("wt-dirty")
        (dirty / "README.md").write_text("changed\n")

        untracked = self.add_worktree("wt-untracked")
        (untracked / "notes.txt").write_text("keep\n")

        unmerged = self.add_worktree("wt-unmerged", branch="feat/unmerged")
        (unmerged / "new.txt").write_text("commit\n")
        self._git(unmerged, "add", "new.txt")
        self._git(unmerged, "commit", "-m", "ahead")

        secret_env = self.add_worktree("wt-secret")
        (secret_env / ".env").write_text("SECRET=real\n")

        nested_secret = self.add_worktree("wt-nested-secret")
        (nested_secret / "apps" / "web").mkdir(parents=True)
        (nested_secret / "apps" / "web" / ".env.local").write_text("TOKEN=secret\n")

        copy_env = self.add_worktree("wt-example-env")
        (copy_env / ".env").write_text("KEY=value\n")

        swept = alert.sweep_merged_worktrees(self.config, self.make_runner(), self.now, dry_run=False)
        self.assertEqual([item.path for item in swept], [str(copy_env)])
        self.assertTrue(
            dirty.exists() and untracked.exists() and unmerged.exists()
            and secret_env.exists() and nested_secret.exists()
        )
        self.assertFalse(copy_env.exists())

    def test_recent_locked_or_open_handle_worktrees_are_kept(self):
        recent = self.add_worktree("wt-recent-mtime")
        recent_ts = (self.now - timedelta(hours=12)).timestamp()
        os.utime(recent / "README.md", (recent_ts, recent_ts))
        os.utime(recent, (recent_ts, recent_ts))

        locked = self.add_worktree("wt-locked")
        self._git(self.repo, "worktree", "lock", str(locked))

        open_fd = self.add_worktree("wt-open-fd")
        runner = self.make_runner(lsof=f"p77\nf4\nn{open_fd}/README.md\n")

        swept = alert.sweep_merged_worktrees(self.config, runner, self.now, dry_run=False)
        self.assertEqual(swept, [])
        self.assertTrue(recent.exists() and locked.exists() and open_fd.exists())

    def test_daily_no_sweep_still_prunes_worktrees_and_no_worktree_prune_still_sweeps_targets(self):
        tree = self.add_worktree("wt-flags")
        target = tree / "target"
        (target / "debug").mkdir(parents=True)
        (target / "debug" / "libx.rlib").write_bytes(b"x" * 4096)
        (target / "CACHEDIR.TAG").write_bytes(alert.CARGO_TAG + b"\n")
        base_args = [
            "daily", "--dry-run", "--state-dir", str(self.root / "state"),
            "--worktrees", str(self.worktrees), "--t3-db", str(self.db_path),
            "--claude-tmp", str(self.root / "no-tmp"),
            "--bun-cache", str(self.root / "no-bun"),
            "--playwright-cache", str(self.root / "no-pw"),
            "--no-notify",
        ]
        out_no_sweep = io.StringIO()
        with contextlib.redirect_stdout(out_no_sweep):
            self.assertEqual(alert.main(base_args + ["--no-sweep"], run=self.make_runner(), now=self.now), 0)
        parsed = json.loads(out_no_sweep.getvalue())
        self.assertEqual(parsed["targets"], [])
        self.assertEqual([item["path"] for item in parsed["worktrees"]], [str(tree)])

        out_no_wt = io.StringIO()
        with contextlib.redirect_stdout(out_no_wt):
            self.assertEqual(alert.main(base_args + ["--no-worktree-prune"], run=self.make_runner(), now=self.now), 0)
        parsed_wt = json.loads(out_no_wt.getvalue())
        self.assertEqual(parsed_wt["worktrees"], [])
        self.assertEqual([item["path"] for item in parsed_wt["targets"]], [str(target)])

    def test_active_pending_or_recent_t3_thread_holds_worktree(self):
        active_wt = self.add_worktree("wt-active")
        pending_wt = self.add_worktree("wt-pending")
        recent_wt = self.add_worktree("wt-recent")
        old_wt = self.add_worktree("wt-old")
        self.db_path.unlink()
        init_t3_db(
            self.db_path,
            threads=[
                ("t1", active_wt, self.old_iso),
                ("t2", pending_wt, self.old_iso),
                ("t3", recent_wt, self.recent_iso),
                ("t4", old_wt, self.old_iso),
            ],
            runs=[("r1", "t1", "running"), ("r4", "t4", "completed")],
            requests=[("q2", "t2", "pending")],
        )
        swept = alert.sweep_merged_worktrees(self.config, self.make_runner(), self.now, dry_run=False)
        self.assertEqual([item.path for item in swept], [str(old_wt)])
        self.assertTrue(active_wt.exists() and pending_wt.exists() and recent_wt.exists())

    def test_upstream_fork_branch_counts_as_base_ref(self):
        self._git(self.repo, "checkout", "-b", "fork")
        (self.repo / "fork.txt").write_text("fork\n")
        self._git(self.repo, "add", "fork.txt")
        self._git(self.repo, "commit", "-m", "fork commit")
        self._git(self.repo, "push", "-u", "origin", "fork")
        tree = self.add_worktree("wt-fork", ref="origin/fork")
        swept = alert.sweep_merged_worktrees(self.config, self.make_runner(), self.now, dry_run=False)
        self.assertEqual([item.path for item in swept], [str(tree)])
        self.assertFalse(tree.exists())

    def test_unreadable_t3_db_fails_closed(self):
        tree = self.add_worktree("wt-db-err")
        self.db_path.unlink()
        with self.assertRaises(OSError):
            alert.sweep_merged_worktrees(self.config, self.make_runner(), self.now, dry_run=False)
        self.assertTrue(tree.exists())

    def test_running_process_keeps_merged_worktree(self):
        tree = self.add_worktree("wt-busy")
        runner = self.make_runner(lsof=f"p42\nfcwd\nn{tree}\n")
        self.assertEqual(alert.sweep_merged_worktrees(self.config, runner, self.now, dry_run=False), [])
        self.assertTrue(tree.exists())


class DailyCacheAndLaunchAgentTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.now = datetime.now(timezone.utc) + timedelta(days=3)
        self.playwright = self.root / "ms-playwright"
        self.bun_cache = self.root / "bun-cache"
        self.bin_dir = self.root / "bin"
        self.bin_dir.mkdir()
        self.config = replace(
            CONFIG,
            state_dir=self.root / "state",
            playwright_cache=self.playwright,
            bun_cache=self.bun_cache,
            bun_cache_max_gb=0.0001,  # 100 KB for fast tests
            search_path=str(self.bin_dir),
        )

    def tearDown(self):
        self.tmp.cleanup()

    def make_tool(self, name: str):
        path = self.bin_dir / name
        path.write_text("#!/bin/sh\nexit 0\n")
        path.chmod(0o755)
        return path

    def test_playwright_keeps_newest_and_drops_older_idle_revisions(self):
        old_shell = self.playwright / "chromium_headless_shell-1248"
        new_shell = self.playwright / "chromium_headless_shell-1255"
        only_chrome = self.playwright / "chromium-1255"
        for d in (old_shell, new_shell, only_chrome):
            d.mkdir(parents=True)
            (d / "bin").write_bytes(b"x" * 8192)
        # Self-invocation mentioning --playwright-cache must not falsely block cleanup.
        runner = FakeRunner(ps="/bin/uv run disk_space_alert.py daily --playwright-cache /tmp/ms-playwright\n")
        swept = alert.sweep_playwright_cache(self.config, runner, self.now, dry_run=False)
        self.assertEqual([(item.path, item.kind) for item in swept], [(str(old_shell), "playwright")])
        self.assertFalse(old_shell.exists())
        self.assertTrue(new_shell.exists() and only_chrome.exists())

    def test_playwright_keeps_recent_older_revision(self):
        old_shell = self.playwright / "chromium_headless_shell-1248"
        new_shell = self.playwright / "chromium_headless_shell-1255"
        for d in (old_shell, new_shell):
            d.mkdir(parents=True)
            (d / "bin").write_bytes(b"x" * 4096)
        recent_ts = (self.now - timedelta(hours=2)).timestamp()
        os.utime(old_shell / "bin", (recent_ts, recent_ts))
        self.assertEqual(alert.sweep_playwright_cache(self.config, FakeRunner(), self.now, dry_run=False), [])
        self.assertTrue(old_shell.exists())

    def test_playwright_skips_when_headless_shell_is_running(self):
        old_shell = self.playwright / "chromium_headless_shell-1248"
        new_shell = self.playwright / "chromium_headless_shell-1255"
        for d in (old_shell, new_shell):
            d.mkdir(parents=True)
            (d / "bin").write_bytes(b"x" * 4096)
        runner = FakeRunner(ps="/usr/bin/chrome-headless-shell --remote-debugging-port=9222\n")
        self.assertEqual(alert.sweep_playwright_cache(self.config, runner, self.now, dry_run=False), [])
        self.assertTrue(old_shell.exists())

    def test_tool_caches_respect_caps_and_running_processes(self):
        uv = self.make_tool("uv")
        brew = self.make_tool("brew")
        bun = self.make_tool("bun")
        self.bun_cache.mkdir()
        (self.bun_cache / "pkg.tgz").write_bytes(b"x" * 200_000)

        # Postgres under /opt/homebrew/opt/... and `bun server.ts` must NOT block brew/bun cleanup.
        recorded = []

        def ok_runner(args, input_text):
            recorded.append(list(args))
            if args[0] == "ps":
                return subprocess.CompletedProcess(
                    args, 0, "/opt/homebrew/opt/postgresql@17/bin/postgres\nbun server.ts --port 59807\n", ""
                )
            if args[0] == "lsof":
                return subprocess.CompletedProcess(args, 1, "p1\nn/\n", "")
            return subprocess.CompletedProcess(args, 0, "", "")

        results = alert.sweep_tool_caches(self.config, ok_runner, dry_run=False)
        self.assertTrue(all(r["ran"] and r["error"] is None for r in results))
        self.assertIn([str(uv), "cache", "prune"], recorded)
        self.assertIn([str(brew), "cleanup", "--prune=14", "-s"], recorded)
        self.assertIn([str(bun), "pm", "cache", "rm"], recorded)

        # Running brew + bun install/bunx/flagged bun must skip both.
        for bun_cmd in ("bun install", "bunx vitest", "bun --cwd app install", "bun x prettier"):
            def busy_runner(args, input_text, cmd=bun_cmd):
                if args[0] == "ps":
                    return subprocess.CompletedProcess(args, 0, f"/opt/homebrew/bin/brew upgrade\n{cmd}\n", "")
                if args[0] == "lsof":
                    return subprocess.CompletedProcess(args, 1, "p1\nn/\n", "")
                return subprocess.CompletedProcess(args, 0, "", "")

            busy = {r["tool"]: r for r in alert.sweep_tool_caches(self.config, busy_runner, dry_run=False)}
            self.assertEqual(busy["brew"].get("skipped"), "brew_running")
            self.assertEqual(busy["bun"].get("skipped"), "bun_install_running", bun_cmd)

        # Fresh snapshot is taken after brew cleanup: a bun install that starts during brew blocks bun.
        phase = {"brew_done": False}

        def mid_run_runner(args, input_text):
            if args[0] == "ps":
                text = "bun install\n" if phase["brew_done"] else "/sbin/launchd\n"
                return subprocess.CompletedProcess(args, 0, text, "")
            if args[0] == "lsof":
                return subprocess.CompletedProcess(args, 1, "p1\nn/\n", "")
            if args[0] == str(brew):
                phase["brew_done"] = True
            return subprocess.CompletedProcess(args, 0, "", "")

        mid = {r["tool"]: r for r in alert.sweep_tool_caches(self.config, mid_run_runner, dry_run=False)}
        self.assertTrue(mid["brew"]["ran"])
        self.assertEqual(mid["bun"].get("skipped"), "bun_install_running")

        # Below cap skips bun without calling it.
        small = replace(self.config, bun_cache_max_gb=10.0)
        small_res = {r["tool"]: r for r in alert.sweep_tool_caches(small, ok_runner, dry_run=False)}
        self.assertEqual(small_res["bun"].get("skipped"), "below_cap")

    def test_daily_launch_agent_and_install_cleanup_on_bootstrap_failure(self):
        agent = alert.daily_launch_agent(
            "/bin/uv", Path("/repo/disk-alert/disk_space_alert.py"), Path("/state"),
            hour=4, minute=30, sweep_minutes=10.0, bun_cache_max_gb=1.0, brew_prune_days=14,
        )
        decoded = plistlib.loads(plistlib.dumps(agent))
        self.assertEqual(decoded["Label"], "com.syz51.disk-space-daily")
        self.assertEqual(decoded["StartCalendarInterval"], {"Hour": 4, "Minute": 30})
        self.assertFalse(decoded["RunAtLoad"])
        self.assertEqual(decoded["ProcessType"], "Standard")
        self.assertEqual(
            decoded["ProgramArguments"][:6],
            ["/bin/uv", "run", "--no-cache", "--no-project", "--python", "3.11"],
        )
        self.assertEqual(
            decoded["ProgramArguments"][-8:],
            ["/repo/disk-alert/disk_space_alert.py", "daily", "--sweep-minutes", "10",
             "--bun-cache-max-gb", "1", "--brew-prune-days", "14"],
        )

        # Failed bootstrap must remove the plist rather than leaving a broken file on disk.
        target = self.root / "LaunchAgents" / "com.syz51.disk-space-daily.plist"

        def fail_bootstrap(args, _input):
            code = 1 if args[:2] == ["launchctl", "bootstrap"] else 0
            return subprocess.CompletedProcess(args, code, "", "bootstrap error")

        with mock.patch.object(alert, "LAUNCH_AGENTS", target.parent), \
                mock.patch.object(alert, "DEFAULT_STATE_DIR", self.root / "state"), \
                contextlib.redirect_stderr(io.StringIO()):
            rc = alert.install_plist(fail_bootstrap, alert.DAILY_LABEL, target, agent, dry_run=False)
        self.assertEqual(rc, 1)
        self.assertFalse(target.exists())

    def test_sweep_lock_skips_overlapping_daily_run(self):
        self.config.state_dir.mkdir(parents=True)
        lock_fd = os.open(self.config.state_dir / "sweep.lock", os.O_CREAT | os.O_RDWR, 0o600)
        try:
            alert.fcntl.flock(lock_fd, alert.fcntl.LOCK_EX | alert.fcntl.LOCK_NB)
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.run_daily(self.config, FakeRunner(), self.now, dry_run=False)
            self.assertEqual(code, 0)
            self.assertEqual(json.loads(out.getvalue())["event"], "daily_skipped")
        finally:
            alert.fcntl.flock(lock_fd, alert.fcntl.LOCK_UN)
            os.close(lock_fd)

    def test_daily_cli_validation_and_quiet_success(self):
        for bad in (["install-daily", "--hour", "24"], ["install-daily", "--minute", "60"]):
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                alert.main(bad)
        runner = FakeRunner()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = alert.run_daily(replace(self.config, search_path=""), runner, self.now, dry_run=False)
        self.assertEqual(code, 0)
        # Quiet on success: no notification sent.
        self.assertNotIn("notify", runner.kinds())
        events = [json.loads(line) for line in (self.config.state_dir / "events.jsonl").read_text().splitlines()]
        self.assertEqual(events[-1]["event"], "daily")

    def test_daily_notifies_on_failure_and_respects_time_limit(self):
        # Missing t3_db with worktrees causes worktree step failure -> exits 1 and notifies.
        (self.root / "wts").mkdir()
        failing = replace(
            self.config, worktrees=self.root / "wts", t3_db=self.root / "missing.sqlite", search_path=""
        )
        runner = FakeRunner()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = alert.run_daily(failing, runner, self.now, dry_run=False)
        self.assertEqual(code, 1)
        self.assertIn("notify", runner.kinds())
        self.assertEqual(json.loads(out.getvalue())["failures"][0]["step"], "worktrees")

        # Expired time limit stops cleanly and records stopped=True.
        ticks = iter([0.0, 10_000.0, 10_000.0, 10_000.0, 10_000.0])
        out2 = io.StringIO()
        with contextlib.redirect_stdout(out2):
            code2 = alert.run_daily(
                replace(self.config, sweep_minutes=1.0, search_path=""),
                FakeRunner(), self.now, dry_run=True, clock=lambda: next(ticks),
            )
        self.assertEqual(code2, 0)
        self.assertTrue(json.loads(out2.getvalue())["stopped"])

    def test_uv_cache_prune_uses_longer_timeout_and_treats_timeout_as_warning(self):
        uv = self.make_tool("uv")
        seen_timeouts = []

        def timeout_runner(args, input_text, timeout=None):
            if args == [str(uv), "cache", "prune"]:
                seen_timeouts.append(timeout)
                return subprocess.CompletedProcess(
                    args, alert.TIMEOUT_EXIT, "", f"timed out after {timeout} seconds"
                )
            if args == [str(uv), "cache", "dir"]:
                return subprocess.CompletedProcess(args, 0, "", "")
            if args[0] == "ps":
                return subprocess.CompletedProcess(args, 0, "/sbin/launchd\n", "")
            if args[0] == "lsof":
                return subprocess.CompletedProcess(args, 1, "p1\nn/\n", "")
            return subprocess.CompletedProcess(args, 0, "", "")

        # Direct sweep_tool_caches uses UV_PRUNE_TIMEOUT_SECONDS when no finite deadline is set.
        caches = alert.sweep_tool_caches(self.config, timeout_runner, dry_run=False)
        self.assertEqual(seen_timeouts, [alert.UV_PRUNE_TIMEOUT_SECONDS])
        self.assertEqual(len(caches), 1)
        self.assertTrue(caches[0]["ran"])
        self.assertIsNone(caches[0]["error"])
        self.assertIn(f"timed out after {alert.UV_PRUNE_TIMEOUT_SECONDS} seconds", caches[0]["warning"])

        # run_daily treats a uv cache prune timeout as a warning: exits 0 and does not notify.
        notified = []

        def daily_timeout_runner(args, input_text, timeout=None):
            if args[0] == self.config.osascript:
                notified.append(args)
            return timeout_runner(args, input_text, timeout=timeout)

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = alert.run_daily(
                replace(self.config, sweep_minutes=2.0),
                daily_timeout_runner,
                self.now,
                dry_run=False,
            )
        self.assertEqual(code, 0)
        self.assertEqual(notified, [])
        # Timeout was bounded by remaining sweep budget (~120s <= 300s).
        self.assertLessEqual(seen_timeouts[-1], 120)
        self.assertGreater(seen_timeouts[-1], 0)
        summary = json.loads(out.getvalue())
        self.assertIn("uv", summary["warnings"])
        events = [json.loads(line) for line in (self.config.state_dir / "events.jsonl").read_text().splitlines()]
        self.assertEqual(events[-1]["errors"], {})
        self.assertIn("uv", events[-1]["warnings"])

    def test_uv_cache_prune_non_timeout_error_still_fails_daily(self):
        uv = self.make_tool("uv")
        notified = []

        def fail_runner(args, input_text, timeout=None):
            if args == [str(uv), "cache", "prune"]:
                return subprocess.CompletedProcess(args, 1, "", "permission denied")
            if args == [str(uv), "cache", "dir"]:
                return subprocess.CompletedProcess(args, 0, "", "")
            if args[0] == self.config.osascript:
                notified.append(args)
            return subprocess.CompletedProcess(args, 0, "", "")

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = alert.run_daily(self.config, fail_runner, self.now, dry_run=False)
        self.assertEqual(code, 1)
        self.assertEqual(len(notified), 1)
        summary = json.loads(out.getvalue())
        self.assertEqual(summary["warnings"], {})
        self.assertEqual(summary["caches"][0]["error"], "permission denied")

    def test_uv_cache_in_use_skips_prune_when_lock_is_held(self):
        uv = self.make_tool("uv")
        uv_cache = self.root / "uv-cache"
        uv_cache.mkdir()
        lock_file = uv_cache / ".lock"
        lock_file.touch()

        recorded = []

        def runner(args, input_text):
            recorded.append(list(args))
            if args == [str(uv), "cache", "dir"]:
                return subprocess.CompletedProcess(args, 0, f"{uv_cache}\n", "")
            return subprocess.CompletedProcess(args, 0, "", "")

        # Hold a shared lock on .lock (just like an outer `uv run` without --no-cache).
        lock_fd = os.open(lock_file, os.O_RDWR)
        try:
            alert.fcntl.flock(lock_fd, alert.fcntl.LOCK_SH | alert.fcntl.LOCK_NB)
            res = alert.sweep_tool_caches(self.config, runner, dry_run=False)
            self.assertEqual(res[0]["skipped"], "uv_cache_in_use")
            self.assertFalse(res[0]["ran"])
            self.assertIsNone(res[0]["error"])
            self.assertNotIn([str(uv), "cache", "prune"], recorded)
        finally:
            alert.fcntl.flock(lock_fd, alert.fcntl.LOCK_UN)
            os.close(lock_fd)

        # Once unlocked, uv cache prune runs normally.
        res2 = alert.sweep_tool_caches(self.config, runner, dry_run=False)
        self.assertTrue(res2[0]["ran"])
        self.assertIsNone(res2[0]["error"])
        self.assertIn([str(uv), "cache", "prune"], recorded)

    def test_uv_cache_prune_skips_when_budget_expires_during_lock_probe(self):
        uv = self.make_tool("uv")
        ticks = iter([50.0, 105.0])
        limit = alert.Limit(deadline=100.0, clock=lambda: next(ticks))
        called = []

        def runner(args, input_text, timeout=None):
            called.append(list(args))
            return subprocess.CompletedProcess(args, 0, "", "")

        res = alert.sweep_tool_caches(self.config, runner, dry_run=False, limit=limit)
        self.assertEqual(res, [])
        self.assertTrue(limit.reached)
        self.assertNotIn([str(uv), "cache", "prune"], called)

    def test_run_command_respects_custom_timeout(self):
        with mock.patch.object(alert.subprocess, "run", side_effect=subprocess.TimeoutExpired(["uv"], 300)):
            res = alert.run_command(["uv", "cache", "prune"], timeout=300)
        self.assertEqual(res.returncode, alert.TIMEOUT_EXIT)
        self.assertEqual(res.stderr, "timed out after 300 seconds")

    def test_sweep_lock_writes_pid_and_truncates_on_release(self):
        with alert.sweep_lock(self.config.state_dir) as acquired:
            self.assertTrue(acquired)
            owner = alert.read_sweep_lock_owner(self.config.state_dir)
            self.assertIsNotNone(owner)
            self.assertEqual(owner["pid"], os.getpid())
            self.assertIn("started_at", owner)
        self.assertIsNone(alert.read_sweep_lock_owner(self.config.state_dir))

    def test_sweep_lock_recovers_stale_dead_pid_when_unlocked_and_when_flock_blocked(self):
        self.config.state_dir.mkdir(parents=True)
        lock_path = self.config.state_dir / "sweep.lock"
        stale_pid = dead_pid()

        # Case 1: crashed holder left dead PID in unlocked sweep.lock.
        lock_path.write_text(json.dumps({"pid": stale_pid, "started_at": "2026-11-01T00:00:00+00:00"}) + "\n")
        with alert.sweep_lock(self.config.state_dir) as acquired:
            self.assertTrue(acquired)
            self.assertEqual(alert.read_sweep_lock_owner(self.config.state_dir)["pid"], os.getpid())

        # Case 2: dead PID in sweep.lock while flock is still held (e.g. leaked FD in orphaned child).
        lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            alert.fcntl.flock(lock_fd, alert.fcntl.LOCK_EX | alert.fcntl.LOCK_NB)
            os.ftruncate(lock_fd, 0)
            os.lseek(lock_fd, 0, os.SEEK_SET)
            os.write(lock_fd, (json.dumps({"pid": stale_pid}) + "\n").encode())
            stale_ino = os.fstat(lock_fd).st_ino

            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.run_daily(
                    replace(self.config, search_path=""), FakeRunner(), self.now, dry_run=False
                )
            self.assertEqual(code, 0)
            self.assertEqual(json.loads(out.getvalue())["event"], "daily")
            # A fresh inode replaced the stale locked file.
            self.assertNotEqual(lock_path.stat().st_ino, stale_ino)
        finally:
            alert.fcntl.flock(lock_fd, alert.fcntl.LOCK_UN)
            os.close(lock_fd)

        # Case 3: plain integer dead PID text in locked sweep.lock also recovers.
        lock_fd2 = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            alert.fcntl.flock(lock_fd2, alert.fcntl.LOCK_EX | alert.fcntl.LOCK_NB)
            os.ftruncate(lock_fd2, 0)
            os.lseek(lock_fd2, 0, os.SEEK_SET)
            os.write(lock_fd2, f"{stale_pid}\n".encode())
            with alert.sweep_lock(self.config.state_dir) as acquired:
                self.assertTrue(acquired)
                self.assertEqual(alert.read_sweep_lock_owner(self.config.state_dir)["pid"], os.getpid())
        finally:
            alert.fcntl.flock(lock_fd2, alert.fcntl.LOCK_UN)
            os.close(lock_fd2)

    def test_sweep_lock_does_not_break_live_pid_and_logs_holder_pid(self):
        self.config.state_dir.mkdir(parents=True)
        lock_path = self.config.state_dir / "sweep.lock"
        lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            alert.fcntl.flock(lock_fd, alert.fcntl.LOCK_EX | alert.fcntl.LOCK_NB)
            os.ftruncate(lock_fd, 0)
            os.lseek(lock_fd, 0, os.SEEK_SET)
            os.write(lock_fd, (json.dumps({"pid": os.getpid()}) + "\n").encode())
            live_ino = os.fstat(lock_fd).st_ino

            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.run_daily(
                    replace(self.config, search_path=""), FakeRunner(), self.now, dry_run=False
                )
            self.assertEqual(code, 0)
            record = json.loads(out.getvalue())
            self.assertEqual(record["event"], "daily_skipped")
            self.assertEqual(record["holder_pid"], os.getpid())
            # Inode was NOT unlinked or replaced.
            self.assertEqual(lock_path.stat().st_ino, live_ino)
        finally:
            alert.fcntl.flock(lock_fd, alert.fcntl.LOCK_UN)
            os.close(lock_fd)


class DailyBranchPruneTest(unittest.TestCase):
    """Real git repositories verifying safe ancestry-merged (`-d`) and squash-merged (`-D`) branch pruning guards."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.now = datetime.now(timezone.utc)
        self.old_dt = self.now - timedelta(days=5)
        self.recent_dt = self.now - timedelta(hours=2)
        self.old_ts = str(int(self.old_dt.timestamp()))
        self.recent_ts = str(int(self.recent_dt.timestamp()))
        self.base_env = {
            **{k: v for k, v in os.environ.items() if not k.startswith("GIT_")},
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
        }
        self.counter = 0
        self.repo = self.make_repo("repo")

    def tearDown(self):
        self.tmp.cleanup()

    def _git(self, cwd: Path, *args: str, ts: str | None = None) -> str:
        env = dict(self.base_env)
        if ts is not None:
            env["GIT_AUTHOR_DATE"] = f"{ts} +0000"
            env["GIT_COMMITTER_DATE"] = f"{ts} +0000"
        return subprocess.run(
            ["git", "-C", str(cwd), *args],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()

    def make_repo(self, name: str, default_branch: str = "main") -> Path:
        origin = self.root / f"{name}-origin.git"
        repo = self.root / name
        self._git(self.root, "init", "-q", "--bare", "-b", default_branch, str(origin))
        self._git(self.root, "init", "-q", "-b", default_branch, str(repo))
        self._git(repo, "commit", "-q", "--allow-empty", "-m", "initial", ts=self.old_ts)
        self._git(repo, "remote", "add", "origin", str(origin))
        self._git(repo, "push", "-q", "-u", "origin", default_branch)
        self._git(repo, "remote", "set-head", "origin", default_branch)
        return repo

    def _age_branch_refs(self, repo: Path, branch: str, when: datetime) -> None:
        """Backdate loose ref and reflog timestamps so a test branch simulates an older ref."""
        common = Path(self._git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"))
        epoch = int(when.timestamp())
        loose = common / "refs" / "heads" / branch
        if loose.is_file():
            os.utime(loose, (epoch, epoch))
        reflog = common / "logs" / "refs" / "heads" / branch
        if reflog.is_file():
            rewritten = alert.REFLOG_TIMESTAMP.sub(f"> {epoch} +0000\t", reflog.read_text())
            reflog.write_text(rewritten)
            os.utime(reflog, (epoch, epoch))

    def make_branch(
        self,
        repo: Path,
        name: str,
        *,
        base: str = "main",
        merged: bool = True,
        commit_dt: datetime | None = None,
        ref_dt: datetime | None = None,
        zero_commits: bool = False,
        push_default: bool = True,
        fast_forward_local: bool = True,
    ) -> str:
        self.counter += 1
        commit_dt = commit_dt or self.old_dt
        ref_dt = ref_dt or commit_dt
        ts = str(int(commit_dt.timestamp()))
        self._git(repo, "branch", name, base)
        if not zero_commits:
            tree = self._git(repo, "rev-parse", f"{name}^{{tree}}")
            commit = self._git(repo, "commit-tree", tree, "-p", name, "-m", f"work {self.counter}", ts=ts)
            self._git(repo, "update-ref", "-m", "commit", f"refs/heads/{name}", commit)
            if merged:
                merge = self._git(
                    repo, "commit-tree", tree, "-p", base, "-p", commit, "-m", f"merge {name}", ts=ts
                )
                if fast_forward_local:
                    self._git(repo, "update-ref", f"refs/heads/{base}", merge)
                    cur = subprocess.run(
                        ["git", "-C", str(repo), "symbolic-ref", "--quiet", "--short", "HEAD"],
                        capture_output=True, text=True,
                    ).stdout.strip()
                    if cur == base:
                        self._git(repo, "reset", "-q", "--hard", base)
                if push_default:
                    self._git(repo, "push", "-q", "origin", f"{merge}:refs/heads/{base}")
                    self._git(repo, "update-ref", f"refs/remotes/origin/{base}", merge)
        self._age_branch_refs(repo, name, ref_dt)
        return self._git(repo, "rev-parse", f"refs/heads/{name}")

    def has_branch(self, repo: Path, name: str) -> bool:
        return subprocess.run(
            ["git", "-C", str(repo), "rev-parse", "-q", "--verify", f"refs/heads/{name}"],
            capture_output=True,
        ).returncode == 0

    def config_for(self, *repos: Path, **kwargs) -> alert.Config:
        return replace(
            CONFIG,
            state_dir=self.root / "state",
            prune_branches=True,
            branch_repos=tuple(repos),
            search_path="",
            **kwargs,
        )

    def test_prunes_old_merged_branches_with_lowercase_d_only_and_dry_run_preserves_them(self):
        tip = self.make_branch(self.repo, "feat/old-merged")
        self.make_branch(self.repo, "feat/unmerged", merged=False)
        recorded = []

        def spy_runner(args, input_text):
            recorded.append(list(args))
            return alert.run_command(args, input_text)

        dry, errs = alert.sweep_merged_branches(self.config_for(self.repo), spy_runner, self.now, dry_run=True)
        self.assertEqual(errs, [])
        self.assertEqual(dry[0]["deleted"], [{"branch": "feat/old-merged", "sha": tip}])
        self.assertTrue(self.has_branch(self.repo, "feat/old-merged"))
        self.assertTrue(self.has_branch(self.repo, "feat/unmerged"))

        res, errs2 = alert.sweep_merged_branches(self.config_for(self.repo), spy_runner, self.now, dry_run=False)
        self.assertEqual(errs2, [])
        self.assertIsNone(res[0]["error"])
        self.assertEqual(res[0]["deleted"], [{"branch": "feat/old-merged", "sha": tip}])
        self.assertFalse(self.has_branch(self.repo, "feat/old-merged"))
        self.assertTrue(self.has_branch(self.repo, "feat/unmerged"))

        # Verify lowercase `-d -- <branch>` was used and `-D` / `--force` / `-f` were never passed to `git branch`.
        branch_cmds = [cmd for cmd in recorded if "branch" in cmd]
        self.assertTrue(any(cmd[-3:] == ["-d", "--", "feat/old-merged"] for cmd in branch_cmds))
        for cmd in branch_cmds:
            self.assertNotIn("-D", cmd)
            self.assertNotIn("--force", cmd)
            self.assertNotIn("-f", cmd)

    def test_preserves_current_worktree_and_rebasing_branches(self):
        self.make_branch(self.repo, "feat/current")
        self.make_branch(self.repo, "feat/worktree")
        self.make_branch(self.repo, "feat/rebasing")
        self.make_branch(self.repo, "feat/bisecting")
        self.make_branch(self.repo, "feat/deletable")

        self._git(self.repo, "switch", "-q", "feat/current")
        wt = self.root / "wt-active"
        self._git(self.repo, "worktree", "add", "-q", str(wt), "feat/worktree")
        wt_rebase = self.root / "wt-rebase"
        self._git(self.repo, "worktree", "add", "-q", str(wt_rebase), "feat/rebasing")
        env = {**self.base_env, "GIT_SEQUENCE_EDITOR": "sed -i.bak s/^pick/edit/"}
        subprocess.run(
            ["git", "-C", str(wt_rebase), "rebase", "-q", "-i", "HEAD~1"],
            env=env, capture_output=True, text=True, check=True,
        )
        wt_bisect = self.root / "wt-bisect"
        self._git(self.repo, "worktree", "add", "-q", str(wt_bisect), "feat/bisecting")
        self._git(wt_bisect, "bisect", "start", "HEAD", "HEAD~1")

        # Advance feat/current to main tip so HEAD contains feat/deletable while feat/current is checked out.
        self._git(self.repo, "reset", "-q", "--hard", "main")
        self._age_branch_refs(self.repo, "feat/current", self.old_dt)

        dry, dry_errs = alert.sweep_merged_branches(self.config_for(self.repo), alert.run_command, self.now, dry_run=True)
        self.assertEqual(dry_errs, [])
        self.assertEqual([d["branch"] for d in dry[0]["deleted"]], ["feat/deletable"])
        dry_reasons = {p["branch"]: p["reason"] for p in dry[0]["protected"]}
        for name in ("feat/current", "feat/worktree", "feat/rebasing", "feat/bisecting"):
            self.assertEqual(dry_reasons[name], "checked_out", name)

        res, errs = alert.sweep_merged_branches(self.config_for(self.repo), alert.run_command, self.now, dry_run=False)
        self.assertEqual(errs, [])
        self.assertIsNone(res[0]["error"])
        self.assertEqual([d["branch"] for d in res[0]["deleted"]], ["feat/deletable"])
        reasons = {p["branch"]: p["reason"] for p in res[0]["protected"]}
        self.assertEqual(reasons["feat/current"], "checked_out")
        self.assertEqual(reasons["feat/worktree"], "checked_out")
        self.assertEqual(reasons["feat/rebasing"], "checked_out")
        self.assertEqual(reasons["feat/bisecting"], "checked_out")
        self.assertEqual(reasons["main"], "default_branch")
        for keep in ("main", "feat/current", "feat/worktree", "feat/rebasing", "feat/bisecting"):
            self.assertTrue(self.has_branch(self.repo, keep), keep)
        self.assertFalse(self.has_branch(self.repo, "feat/deletable"))

    def test_git_branch_d_stderr_classification_under_non_english_locale(self):
        # Verify run_command forces LC_ALL=C/LANGUAGE=C for git so localized macOS/LaunchAgent
        # locales never break stderr classification when `git branch -d` refuses a branch.
        self.make_branch(self.repo, "feat/rebasing")
        self.make_branch(self.repo, "feat/deletable")
        wt_rebase = self.root / "wt-locale-rebase"
        self._git(self.repo, "worktree", "add", "-q", str(wt_rebase), "feat/rebasing")
        env = {**self.base_env, "GIT_SEQUENCE_EDITOR": "sed -i.bak s/^pick/edit/"}
        subprocess.run(
            ["git", "-C", str(wt_rebase), "rebase", "-q", "-i", "HEAD~1"],
            env=env, capture_output=True, text=True, check=True,
        )

        # Simulate both an explicit Chinese locale and macOS launchd's unset LANG/LC_ALL + LC_CTYPE=UTF-8.
        locale_envs = [
            {**os.environ, "LANG": "zh_CN.UTF-8", "LC_ALL": "zh_CN.UTF-8", "LANGUAGE": "zh_CN"},
            {
                **{k: v for k, v in os.environ.items() if k not in ("LANG", "LC_ALL", "LC_MESSAGES", "LANGUAGE")},
                "LC_CTYPE": "UTF-8",
            },
        ]
        for idx, patched_env in enumerate(locale_envs):
            with mock.patch.dict(os.environ, patched_env, clear=True):
                # Bypass pre-check to simulate a worktree race and force real `git branch -d` refusal.
                with mock.patch.object(alert, "_checked_out_worktree_branches", return_value=set()):
                    res, errs = alert.sweep_merged_branches(
                        self.config_for(self.repo), alert.run_command, self.now, dry_run=False
                    )
                self.assertEqual(errs, [], f"locale env #{idx}")
                self.assertIsNone(res[0]["error"], f"locale env #{idx}")
                reasons = {p["branch"]: p["reason"] for p in res[0]["protected"]}
                self.assertEqual(reasons["feat/rebasing"], "in_use_by_worktree", f"locale env #{idx}")
                self.assertTrue(self.has_branch(self.repo, "feat/rebasing"))
        self.assertFalse(self.has_branch(self.repo, "feat/deletable"))

    def test_preserves_default_and_protected_branches_even_when_detached(self):
        # Protect main, master, and fork even when HEAD is detached.
        self.make_branch(self.repo, "master", zero_commits=True, ref_dt=self.old_dt)
        self.make_branch(self.repo, "fork", zero_commits=True, ref_dt=self.old_dt)
        self.make_branch(self.repo, "feat/old")
        self._git(self.repo, "switch", "-q", "--detach", "main")

        # Also test a repo whose origin/HEAD is `fork` (like t3code) and one with custom `develop`.
        fork_repo = self.make_repo("fork-repo", default_branch="fork")
        self.make_branch(fork_repo, "main", base="fork", zero_commits=True, ref_dt=self.old_dt)
        self.make_branch(fork_repo, "feat/fork-old", base="fork")
        self._git(fork_repo, "switch", "-q", "--detach", "fork")

        dev_repo = self.make_repo("dev-repo", default_branch="develop")
        self.make_branch(dev_repo, "feat/dev-old", base="develop")
        self._git(dev_repo, "switch", "-q", "--detach", "develop")

        res, errs = alert.sweep_merged_branches(
            self.config_for(self.repo, fork_repo, dev_repo), alert.run_command, self.now, dry_run=False
        )
        self.assertEqual(errs, [])
        by_repo = {r["repo"]: r for r in res}

        self.assertEqual([d["branch"] for d in by_repo[str(self.repo)]["deleted"]], ["feat/old"])
        for name in ("main", "master", "fork"):
            self.assertTrue(self.has_branch(self.repo, name))

        self.assertEqual([d["branch"] for d in by_repo[str(fork_repo)]["deleted"]], ["feat/fork-old"])
        for name in ("fork", "main"):
            self.assertTrue(self.has_branch(fork_repo, name))

        self.assertEqual([d["branch"] for d in by_repo[str(dev_repo)]["deleted"]], ["feat/dev-old"])
        self.assertTrue(self.has_branch(dev_repo, "develop"))

    def test_preserves_recent_commits_and_brand_new_zero_commit_branches(self):
        # Record an old (>24h) base commit BEFORE any recent commit is merged into main so every
        # 0-commit branch below inherits an old tip commit and genuinely tests reflog / loose-ref guards.
        old_base = self._git(self.repo, "rev-parse", "main")
        old_epoch = int(self.old_dt.timestamp())
        common = Path(self._git(self.repo, "rev-parse", "--path-format=absolute", "--git-common-dir"))

        # 1. Control: old 0-commit branch on old_base (old commit, old reflog, old loose ref) -> DELETED.
        self.make_branch(
            self.repo, "feat/old-zero-commit", base=old_base, zero_commits=True, commit_dt=self.old_dt, ref_dt=self.old_dt
        )
        # 2. Brand-new 0-commit branch off old_base -> protected via reflog/loose ref, NOT commit timestamp.
        self.make_branch(
            self.repo, "feat/brand-new-zero-commit", base=old_base, zero_commits=True, commit_dt=self.old_dt, ref_dt=self.now
        )
        # 3. Old packed branch (old commit + old reflog, packed into packed-refs) -> DELETED.
        self.make_branch(self.repo, "feat/old-packed", commit_dt=self.old_dt, ref_dt=self.old_dt)
        # 4. Packed 0-commit branch off old_base with recent reflog update (no loose ref) -> protected via reflog ONLY.
        self.make_branch(
            self.repo, "feat/recent-packed", base=old_base, zero_commits=True, commit_dt=self.old_dt, ref_dt=self.recent_dt
        )
        self._git(self.repo, "pack-refs", "--all")
        self.assertFalse((common / "refs" / "heads" / "feat/recent-packed").exists())

        # 5. Brand-new 0-commit branch off old_base with reflogs disabled -> protected via loose-ref mtime ONLY.
        self._git(self.repo, "config", "core.logAllRefUpdates", "false")
        self.make_branch(
            self.repo, "feat/brand-new-loose-no-reflog", base=old_base, zero_commits=True, commit_dt=self.old_dt, ref_dt=self.now
        )
        self._git(self.repo, "config", "core.logAllRefUpdates", "true")
        self.assertFalse((common / "logs" / "refs" / "heads" / "feat/brand-new-loose-no-reflog").exists())

        # Verify every 0-commit test branch genuinely points at the 5-day-old commit.
        for name in (
            "feat/old-zero-commit",
            "feat/brand-new-zero-commit",
            "feat/recent-packed",
            "feat/brand-new-loose-no-reflog",
        ):
            self.assertEqual(int(self._git(self.repo, "log", "-1", "--format=%ct", name)), old_epoch, name)

        # 6. Recent commit (< 24h) merged into origin/main with backdated ref/reflog -> protected via commit timestamp ONLY.
        self.make_branch(self.repo, "feat/recent-commit", commit_dt=self.recent_dt, ref_dt=self.old_dt)

        res, errs = alert.sweep_merged_branches(self.config_for(self.repo), alert.run_command, self.now, dry_run=False)
        self.assertEqual(errs, [])
        self.assertIsNone(res[0]["error"])
        self.assertEqual(
            {d["branch"] for d in res[0]["deleted"]},
            {"feat/old-zero-commit", "feat/old-packed"},
        )
        reasons = {p["branch"]: p["reason"] for p in res[0]["protected"]}
        for kept in (
            "feat/recent-commit",
            "feat/brand-new-zero-commit",
            "feat/recent-packed",
            "feat/brand-new-loose-no-reflog",
        ):
            self.assertEqual(reasons[kept], "recent", kept)
            self.assertTrue(self.has_branch(self.repo, kept), kept)
        self.assertFalse(self.has_branch(self.repo, "feat/old-zero-commit"))
        self.assertFalse(self.has_branch(self.repo, "feat/old-packed"))

    def test_upstream_rules_match_git_branch_d_for_stale_gone_and_synced_upstreams(self):
        # 1. Stale upstream: branch is merged into main/origin/main AND HEAD, but ahead of its
        #    configured upstream refs/remotes/origin/feat/stale-up. `git branch -d` refuses it,
        #    so BOTH dry-run and real run must keep it as `not_merged_into_upstream`.
        self._git(self.repo, "switch", "-q", "-c", "feat/stale-up")
        self._git(self.repo, "commit", "-q", "--allow-empty", "-m", "stale v1", ts=self.old_ts)
        self._git(self.repo, "push", "-q", "-u", "origin", "feat/stale-up")
        self._git(self.repo, "commit", "-q", "--allow-empty", "-m", "stale v2", ts=self.old_ts)
        self._git(self.repo, "switch", "-q", "main")
        self._git(self.repo, "merge", "-q", "--no-ff", "feat/stale-up", "-m", "merge stale-up", ts=self.old_ts)
        self._git(self.repo, "push", "-q", "origin", "main")
        self._age_branch_refs(self.repo, "feat/stale-up", self.old_dt)

        # 2. Gone/pruned upstream: upstream configured in git config, remote ref deleted/pruned,
        #    branch merged into HEAD + origin/main -> deleted in BOTH dry-run and real run.
        self._git(self.repo, "switch", "-q", "-c", "feat/gone-up")
        self._git(self.repo, "commit", "-q", "--allow-empty", "-m", "gone v1", ts=self.old_ts)
        self._git(self.repo, "push", "-q", "-u", "origin", "feat/gone-up")
        self._git(self.repo, "commit", "-q", "--allow-empty", "-m", "gone v2", ts=self.old_ts)
        self._git(self.repo, "switch", "-q", "main")
        self._git(self.repo, "merge", "-q", "--no-ff", "feat/gone-up", "-m", "merge gone-up", ts=self.old_ts)
        self._git(self.repo, "push", "-q", "origin", "main")
        self._git(self.repo, "push", "-q", "origin", "--delete", "feat/gone-up")
        self._age_branch_refs(self.repo, "feat/gone-up", self.old_dt)

        # 3. Synced upstream with local main/HEAD behind origin/main: branch is merged into
        #    origin/main AND into its own upstream refs/remotes/origin/feat/synced-up ->
        #    `git branch -d` deletes it, so BOTH dry-run and real run report it deleted.
        tip_synced = self.make_branch(self.repo, "feat/synced-up", fast_forward_local=False)
        self._git(self.repo, "push", "-q", "-u", "origin", "feat/synced-up")
        self._age_branch_refs(self.repo, "feat/synced-up", self.old_dt)

        dry, dry_errs = alert.sweep_merged_branches(self.config_for(self.repo), alert.run_command, self.now, dry_run=True)
        self.assertEqual(dry_errs, [])
        self.assertIsNone(dry[0]["error"])
        self.assertEqual({d["branch"] for d in dry[0]["deleted"]}, {"feat/gone-up", "feat/synced-up"})
        dry_reasons = {p["branch"]: p["reason"] for p in dry[0]["protected"]}
        self.assertEqual(dry_reasons["feat/stale-up"], "not_merged_into_upstream")

        res, errs = alert.sweep_merged_branches(self.config_for(self.repo), alert.run_command, self.now, dry_run=False)
        self.assertEqual(errs, [])
        self.assertIsNone(res[0]["error"])
        self.assertEqual({d["branch"] for d in res[0]["deleted"]}, {"feat/gone-up", "feat/synced-up"})
        real_reasons = {p["branch"]: p["reason"] for p in res[0]["protected"]}
        self.assertEqual(real_reasons["feat/stale-up"], "not_merged_into_upstream")
        self.assertTrue(self.has_branch(self.repo, "feat/stale-up"))
        self.assertFalse(self.has_branch(self.repo, "feat/gone-up"))
        self.assertFalse(self.has_branch(self.repo, "feat/synced-up"))
        self.assertTrue(tip_synced)

    def test_handles_head_behind_origin_default_safely(self):
        # Branch merged into both local main and origin/main -> deleted.
        self.make_branch(self.repo, "feat/merged-both")
        # Branch merged into origin/main ONLY (local main stays behind origin/main) -> skipped safely, no -D, no error.
        self.make_branch(self.repo, "feat/merged-origin-only", fast_forward_local=False)

        dry, _ = alert.sweep_merged_branches(self.config_for(self.repo), alert.run_command, self.now, dry_run=True)
        self.assertEqual([d["branch"] for d in dry[0]["deleted"]], ["feat/merged-both"])
        dry_reasons = {p["branch"]: p["reason"] for p in dry[0]["protected"]}
        self.assertEqual(dry_reasons["feat/merged-origin-only"], "not_merged_into_head")

        res, errs = alert.sweep_merged_branches(self.config_for(self.repo), alert.run_command, self.now, dry_run=False)
        self.assertEqual(errs, [])
        self.assertIsNone(res[0]["error"])
        self.assertEqual([d["branch"] for d in res[0]["deleted"]], ["feat/merged-both"])
        self.assertFalse(self.has_branch(self.repo, "feat/merged-both"))
        self.assertTrue(self.has_branch(self.repo, "feat/merged-origin-only"))

    def test_discovers_managed_repos_deduplicates_and_reports_corrupt_board_config(self):
        cfg_repo = self.make_repo("cfg")
        r1 = self.make_repo("r1")
        r2 = self.make_repo("r2")
        for r in (cfg_repo, r1, r2):
            self.make_branch(r, "feat/stale")

        wt_r1 = self.root / "wt-r1"
        self._git(r1, "worktree", "add", "-q", "--detach", str(wt_r1), "main")
        plain = self.root / "not-a-repo"
        plain.mkdir()

        repos_file = self.root / "repos.txt"
        repos_file.write_text(f"# comment\n\n{r1}\n{r1}\n{plain}\n{self.root / 'missing'}\n")
        board_cfg = self.root / "board.toml"
        board_cfg.write_text(
            f'[projects]\n"a" = "{r2}"\n"dup" = "{wt_r1}"\n\n[board_projects]\n"b" = "{cfg_repo}"\n'
        )

        config = replace(
            CONFIG,
            state_dir=self.root / "state",
            prune_branches=True,
            config_repo=cfg_repo,
            repos_file=repos_file,
            board_config=board_cfg,
            search_path="",
        )
        res, errs = alert.sweep_merged_branches(config, alert.run_command, self.now, dry_run=False)
        self.assertEqual(errs, [])
        self.assertEqual(len(res), 3)
        self.assertEqual({r["repo"] for r in res}, {str(cfg_repo), str(r1), str(r2)})
        for r in (cfg_repo, r1, r2):
            self.assertFalse(self.has_branch(r, "feat/stale"))

        # Corrupt board.toml reports a config error while still processing valid repos.txt entries.
        bad_cfg = self.root / "bad.toml"
        bad_cfg.write_text("not = [valid toml\n")
        self.make_branch(r1, "feat/stale-2")
        bad_config = replace(config, board_config=bad_cfg)
        res2, errs2 = alert.sweep_merged_branches(bad_config, alert.run_command, self.now, dry_run=False)
        self.assertEqual(len(errs2), 1)
        self.assertIn("could not parse", errs2[0])
        self.assertFalse(self.has_branch(r1, "feat/stale-2"))

    def test_fallback_origin_default_and_ambiguous_or_missing_origin_skips_safely(self):
        # 1. Missing origin/HEAD but unambiguous origin/main -> resolves and prunes.
        unset = self.make_repo("unset")
        self._git(unset, "remote", "set-head", "origin", "-d")
        self.make_branch(unset, "feat/old")
        self._git(unset, "switch", "-q", "--detach", "main")

        # 2. Ambiguous: no origin/HEAD, no upstream, both origin/main and origin/fork exist -> skipped.
        ambig = self.make_repo("ambig")
        self._git(ambig, "remote", "set-head", "origin", "-d")
        self._git(ambig, "update-ref", "refs/remotes/origin/fork", "main")
        self._git(ambig, "switch", "-q", "--detach", "main")
        self.make_branch(ambig, "feat/keep")

        # 3. No origin remote -> skipped.
        local_only = self.root / "local-only"
        self._git(self.root, "init", "-q", "-b", "main", str(local_only))
        self._git(local_only, "commit", "-q", "--allow-empty", "-m", "init", ts=self.old_ts)
        self.make_branch(local_only, "feat/local", merged=False, push_default=False)

        res, errs = alert.sweep_merged_branches(
            self.config_for(unset, ambig, local_only), alert.run_command, self.now, dry_run=False
        )
        self.assertEqual(errs, [])
        by_repo = {r["repo"]: r for r in res}
        self.assertEqual([d["branch"] for d in by_repo[str(unset)]["deleted"]], ["feat/old"])
        self.assertEqual(by_repo[str(ambig)]["skipped"], "ambiguous_default_branch")
        self.assertTrue(self.has_branch(ambig, "feat/keep"))
        self.assertEqual(by_repo[str(local_only)]["skipped"], "no_origin_default")
        self.assertTrue(self.has_branch(local_only, "feat/local"))

    def test_moved_since_check_and_daily_and_cli_integration(self):
        self.make_branch(self.repo, "feat/racing")
        self.make_branch(self.repo, "feat/clean")

        # Simulate feat/racing moving between listing and deletion.
        def racy_runner(args, input_text):
            if args[:4] == ["git", "-C", str(self.repo), "rev-parse"] and "refs/heads/feat/racing^{commit}" in args:
                return subprocess.CompletedProcess(args, 0, "0" * 40 + "\n", "")
            return alert.run_command(args, input_text)

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = alert.run_daily(self.config_for(self.repo), racy_runner, self.now, dry_run=False)
        self.assertEqual(code, 0)
        summary = json.loads(out.getvalue())
        self.assertEqual([d["branch"] for d in summary["branches"][0]["deleted"]], ["feat/clean"])
        reasons = {p["branch"]: p["reason"] for p in summary["branches"][0]["protected"]}
        self.assertEqual(reasons["feat/racing"], "moved_since_check")
        self.assertTrue(self.has_branch(self.repo, "feat/racing"))
        self.assertFalse(self.has_branch(self.repo, "feat/clean"))
        events = [json.loads(line) for line in (self.root / "state" / "events.jsonl").read_text().splitlines()]
        self.assertEqual(events[-1]["branches_deleted"], 1)
        self.assertEqual(events[-1]["branches"][0]["deleted"], ["feat/clean"])

        # CLI `prune-branches --dry-run` and real run via main().
        # Both `feat/racing` (kept above only due to simulated move) and `feat/cli-old` are now eligible.
        self.make_branch(self.repo, "feat/cli-old")
        out_dry = io.StringIO()
        with contextlib.redirect_stdout(out_dry):
            rc_dry = alert.main(
                ["prune-branches", "--dry-run", "--no-default-repos", "--repo", str(self.repo)],
                run=alert.run_command,
                now=self.now,
            )
        self.assertEqual(rc_dry, 0)
        dry_payload = json.loads(out_dry.getvalue())
        self.assertTrue(dry_payload["dry_run"])
        self.assertEqual(dry_payload["deleted_count"], 2)
        self.assertEqual(
            {d["branch"] for d in dry_payload["repos"][0]["deleted"]},
            {"feat/racing", "feat/cli-old"},
        )
        self.assertTrue(self.has_branch(self.repo, "feat/cli-old"))

        out_real = io.StringIO()
        with contextlib.redirect_stdout(out_real):
            rc_real = alert.main(
                ["prune-branches", "--no-default-repos", "--repo", str(self.repo)],
                run=alert.run_command,
                now=self.now,
            )
        self.assertEqual(rc_real, 0)
        self.assertFalse(self.has_branch(self.repo, "feat/cli-old"))
        self.assertFalse(self.has_branch(self.repo, "feat/racing"))

    def _git_objects(self, repo: Path) -> set[str]:
        common = Path(self._git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"))
        objects_dir = common / "objects"
        return {
            str(path.relative_to(objects_dir))
            for path in objects_dir.rglob("*")
            if path.is_file()
        }

    def _commit_files(
        self,
        repo: Path,
        files: dict[str, bytes | str | None],
        message: str,
        *,
        ts: str | None = None,
    ) -> str:
        for rel, content in files.items():
            target = repo / rel
            if content is None:
                if target.exists():
                    target.unlink()
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                if isinstance(content, bytes):
                    target.write_bytes(content)
                else:
                    target.write_text(content, encoding="utf-8")
        self._git(repo, "add", "-A")
        self._git(repo, "commit", "-q", "-m", message, ts=ts or self.old_ts)
        return self._git(repo, "rev-parse", "HEAD")

    def _squash_merge_into_main(self, repo: Path, branch: str, *, ts: str | None = None) -> str:
        self._git(repo, "switch", "-q", "main")
        self._git(repo, "merge", "-q", "--squash", branch)
        self._git(repo, "commit", "-q", "-m", f"squash {branch}", ts=ts or self.old_ts)
        squash_sha = self._git(repo, "rev-parse", "HEAD")
        self._git(repo, "push", "-q", "origin", "main")
        return squash_sha

    def test_prunes_squash_merged_branches_with_uppercase_D_while_keeping_lowercase_d_for_ancestry_merged_and_no_dangling_objects(self):
        # Seed main with a shared file so line-shifted squash-merges are also exercised.
        self._commit_files(
            self.repo,
            {"shared.txt": "".join(f"line {i}\n" for i in range(1, 41))},
            "seed shared",
        )
        self._git(self.repo, "push", "-q", "origin", "main")
        base_sha = self._git(self.repo, "rev-parse", "main")

        # 1. Normal ancestry-merged branch -> must use `git branch -d` ONLY.
        self._git(self.repo, "switch", "-q", "-c", "feat/ancestry-merged", base_sha)
        ancestry_tip = self._commit_files(self.repo, {"ancestry.txt": "merged normally\n"}, "ancestry work")
        self._git(self.repo, "switch", "-q", "main")
        self._git(self.repo, "merge", "-q", "--no-ff", "feat/ancestry-merged", "-m", "merge ancestry", ts=self.old_ts)
        self._git(self.repo, "push", "-q", "origin", "main")
        self._age_branch_refs(self.repo, "feat/ancestry-merged", self.old_dt)

        # 2. Multi-commit squash-merged branch (text + binary + line-shifted edit after main advances).
        self._git(self.repo, "switch", "-q", "-c", "feat/squash-multi", base_sha)
        self._commit_files(
            self.repo,
            {"multi.txt": "step 1\n", "blob.bin": b"\x00\x01\x02squash-binary\xff"},
            "multi c1",
        )
        shared_lines = (self.repo / "shared.txt").read_text(encoding="utf-8").splitlines(keepends=True)
        shared_lines[35] = "line 36 edited by feat/squash-multi\n"
        squash_multi_tip = self._commit_files(
            self.repo,
            {"multi.txt": "step 1\nstep 2\n", "shared.txt": "".join(shared_lines)},
            "multi c2",
        )
        # Main advances at the top of shared.txt (shifting line numbers) before squash-merging.
        self._git(self.repo, "switch", "-q", "main")
        main_shared = "header 1\nheader 2\n" + (self.repo / "shared.txt").read_text(encoding="utf-8")
        self._commit_files(self.repo, {"shared.txt": main_shared, "other.txt": "unrelated\n"}, "main advances")
        squash_multi_commit = self._squash_merge_into_main(self.repo, "feat/squash-multi")
        self._age_branch_refs(self.repo, "feat/squash-multi", self.old_dt)

        # 3. Squash-merged branch with pruned (`: gone`) upstream -> pruned with `-D`.
        self._git(self.repo, "switch", "-q", "-c", "feat/squash-gone-up", "main")
        squash_gone_tip = self._commit_files(self.repo, {"gone.txt": "gone upstream\n"}, "gone work")
        self._git(self.repo, "push", "-q", "-u", "origin", "feat/squash-gone-up")
        squash_gone_commit = self._squash_merge_into_main(self.repo, "feat/squash-gone-up")
        self._git(self.repo, "push", "-q", "origin", "--delete", "feat/squash-gone-up")
        self._age_branch_refs(self.repo, "feat/squash-gone-up", self.old_dt)

        # 4. Squash-merged branch with synced upstream (`origin/feat == local tip`) -> pruned with `-D`.
        self._git(self.repo, "switch", "-q", "-c", "feat/squash-synced-up", "main")
        squash_synced_tip = self._commit_files(self.repo, {"synced.txt": "synced upstream\n"}, "synced work")
        self._git(self.repo, "push", "-q", "-u", "origin", "feat/squash-synced-up")
        squash_synced_commit = self._squash_merge_into_main(self.repo, "feat/squash-synced-up")
        self._age_branch_refs(self.repo, "feat/squash-synced-up", self.old_dt)

        # 5. Squash-merged branch created tracking `origin/main` -> pruned with `-D`.
        self._git(self.repo, "switch", "-q", "-c", "feat/squash-tracks-main", "--track", "origin/main")
        squash_track_tip = self._commit_files(self.repo, {"tracks_main.txt": "tracks default\n"}, "tracks main")
        squash_track_commit = self._squash_merge_into_main(self.repo, "feat/squash-tracks-main")
        self._age_branch_refs(self.repo, "feat/squash-tracks-main", self.old_dt)

        # 6. Unmerged branch with real diff -> PRESERVED.
        self._git(self.repo, "switch", "-q", "-c", "feat/unmerged-real", "main")
        self._commit_files(self.repo, {"wip.txt": "never merged\n"}, "wip")
        self._age_branch_refs(self.repo, "feat/unmerged-real", self.old_dt)

        # 7. Unmerged branch whose remote upstream is `: gone` -> PRESERVED (never prune `: gone` without patch-id proof).
        self._git(self.repo, "switch", "-q", "-c", "feat/unmerged-gone-up", "main")
        self._commit_files(self.repo, {"unmerged_gone.txt": "deleted remote only\n"}, "unmerged gone")
        self._git(self.repo, "push", "-q", "-u", "origin", "feat/unmerged-gone-up")
        self._git(self.repo, "push", "-q", "origin", "--delete", "feat/unmerged-gone-up")
        self._age_branch_refs(self.repo, "feat/unmerged-gone-up", self.old_dt)

        # 8. Partially squashed branch: commit 1 was squashed, commit 2 was added after -> PRESERVED.
        self._git(self.repo, "switch", "-q", "-c", "feat/partially-squashed", "main")
        self._commit_files(self.repo, {"partial.txt": "part 1\n"}, "partial c1")
        self._squash_merge_into_main(self.repo, "feat/partially-squashed")
        self._git(self.repo, "switch", "-q", "feat/partially-squashed")
        self._commit_files(self.repo, {"partial.txt": "part 1\npart 2 unmerged\n"}, "partial c2")
        self._git(self.repo, "switch", "-q", "main")
        self._age_branch_refs(self.repo, "feat/partially-squashed", self.old_dt)

        objects_before = self._git_objects(self.repo)
        recorded: list[list[str]] = []

        def spy_runner(args, input_text):
            recorded.append(list(args))
            return alert.run_command(args, input_text)

        expected_deleted_names = {
            "feat/ancestry-merged",
            "feat/squash-multi",
            "feat/squash-gone-up",
            "feat/squash-synced-up",
            "feat/squash-tracks-main",
        }
        expected_kept_names = {
            "main",
            "feat/unmerged-real",
            "feat/unmerged-gone-up",
            "feat/partially-squashed",
        }

        dry, dry_errs = alert.sweep_merged_branches(self.config_for(self.repo), spy_runner, self.now, dry_run=True)
        self.assertEqual(dry_errs, [])
        self.assertIsNone(dry[0]["error"])
        self.assertEqual({d["branch"] for d in dry[0]["deleted"]}, expected_deleted_names)
        self.assertEqual(self._git_objects(self.repo), objects_before)
        for name in expected_deleted_names | expected_kept_names:
            self.assertTrue(self.has_branch(self.repo, name), f"dry-run deleted {name}")
        for cmd in recorded:
            self.assertNotIn("commit-tree", cmd)
            self.assertNotIn("fetch", cmd)
            if "branch" in cmd:
                self.assertNotIn("-d", cmd)
                self.assertNotIn("-D", cmd)

        recorded.clear()
        res, errs = alert.sweep_merged_branches(self.config_for(self.repo), spy_runner, self.now, dry_run=False)
        self.assertEqual(errs, [])
        self.assertIsNone(res[0]["error"])
        self.assertEqual(self._git_objects(self.repo), objects_before)

        by_branch = {d["branch"]: d for d in res[0]["deleted"]}
        self.assertEqual(set(by_branch), expected_deleted_names)
        self.assertEqual(by_branch["feat/ancestry-merged"], {"branch": "feat/ancestry-merged", "sha": ancestry_tip})
        self.assertEqual(
            by_branch["feat/squash-multi"],
            {
                "branch": "feat/squash-multi",
                "sha": squash_multi_tip,
                "squash_merged": True,
                "matched_commit": squash_multi_commit,
            },
        )
        self.assertEqual(by_branch["feat/squash-gone-up"]["sha"], squash_gone_tip)
        self.assertEqual(by_branch["feat/squash-gone-up"]["matched_commit"], squash_gone_commit)
        self.assertEqual(by_branch["feat/squash-synced-up"]["sha"], squash_synced_tip)
        self.assertEqual(by_branch["feat/squash-synced-up"]["matched_commit"], squash_synced_commit)
        self.assertEqual(by_branch["feat/squash-tracks-main"]["sha"], squash_track_tip)
        self.assertEqual(by_branch["feat/squash-tracks-main"]["matched_commit"], squash_track_commit)

        for gone in expected_deleted_names:
            self.assertFalse(self.has_branch(self.repo, gone), f"expected {gone} pruned")
        for kept in expected_kept_names:
            self.assertTrue(self.has_branch(self.repo, kept), f"expected {kept} kept")

        # Verify `-d` was used ONLY for ancestry-merged, `-D` ONLY for verified squash-merged, and no commit-tree/fetch.
        branch_delete_cmds = [cmd for cmd in recorded if "branch" in cmd and ("-d" in cmd or "-D" in cmd)]
        self.assertIn(["-d", "--", "feat/ancestry-merged"], [cmd[-3:] for cmd in branch_delete_cmds])
        for cmd in branch_delete_cmds:
            if cmd[-1] == "feat/ancestry-merged":
                self.assertIn("-d", cmd)
                self.assertNotIn("-D", cmd)
            else:
                self.assertIn("-D", cmd)
                self.assertIn(cmd[-1], expected_deleted_names - {"feat/ancestry-merged"})
        for cmd in recorded:
            self.assertNotIn("commit-tree", cmd)
            self.assertNotIn("fetch", cmd)

    def test_squash_merged_guards_preserve_worktree_protected_recent_empty_diff_and_upstream_diverged(self):
        self._commit_files(self.repo, {"base.txt": "base\n"}, "base")
        self._git(self.repo, "push", "-q", "origin", "main")

        def make_squashed(name: str, filename: str, *, commit_dt: datetime | None = None, ref_dt: datetime | None = None) -> str:
            cdt = commit_dt or self.old_dt
            rdt = ref_dt or cdt
            ts = str(int(cdt.timestamp()))
            self._git(self.repo, "switch", "-q", "-c", name, "main")
            tip = self._commit_files(self.repo, {filename: f"content for {name}\n"}, f"work {name}", ts=ts)
            self._squash_merge_into_main(self.repo, name, ts=ts)
            self._age_branch_refs(self.repo, name, rdt)
            return tip

        # 1. Checked out in a linked worktree -> checked_out.
        make_squashed("feat/squash-wt", "wt.txt")
        wt = self.root / "wt-squash"
        self._git(self.repo, "worktree", "add", "-q", str(wt), "feat/squash-wt")

        # 2. Mid-rebase in a linked worktree -> checked_out.
        make_squashed("feat/squash-rebase", "rebase.txt")
        wt_rebase = self.root / "wt-squash-rebase"
        self._git(self.repo, "worktree", "add", "-q", str(wt_rebase), "feat/squash-rebase")
        env = {**self.base_env, "GIT_SEQUENCE_EDITOR": "sed -i.bak s/^pick/edit/"}
        subprocess.run(
            ["git", "-C", str(wt_rebase), "rebase", "-q", "-i", "HEAD~1"],
            env=env, capture_output=True, text=True, check=True,
        )

        # 3. Recent squash-merged branch (<24h) -> recent.
        make_squashed("feat/squash-recent", "recent.txt", commit_dt=self.recent_dt)

        # 4. Protected branch name (`master`) -> default_branch.
        make_squashed("master", "master_change.txt")

        # 5. Non-ancestry-merged empty-commit branch -> empty_diff.
        self._git(self.repo, "switch", "-q", "-c", "feat/empty-commit", "main")
        self._git(self.repo, "commit", "-q", "--allow-empty", "-m", "empty commit", ts=self.old_ts)
        self._git(self.repo, "switch", "-q", "main")
        self._age_branch_refs(self.repo, "feat/empty-commit", self.old_dt)

        # 6. Non-ancestry-merged self-reverted branch (net diff is empty) -> empty_diff.
        self._git(self.repo, "switch", "-q", "-c", "feat/self-reverted", "main")
        self._commit_files(self.repo, {"temp.txt": "added\n"}, "add temp")
        self._commit_files(self.repo, {"temp.txt": None}, "remove temp")
        self._git(self.repo, "switch", "-q", "main")
        self._age_branch_refs(self.repo, "feat/self-reverted", self.old_dt)

        # 7. Existing upstream ref is AHEAD of local tip -> upstream_ahead.
        self._git(self.repo, "switch", "-q", "-c", "feat/squash-up-ahead", "main")
        c1_ahead = self._commit_files(self.repo, {"up_ahead.txt": "v1\n"}, "up ahead v1")
        self._git(self.repo, "push", "-q", "-u", "origin", "feat/squash-up-ahead")
        self._squash_merge_into_main(self.repo, "feat/squash-up-ahead")
        self._git(self.repo, "switch", "-q", "feat/squash-up-ahead")
        self._commit_files(self.repo, {"up_ahead.txt": "v1\nv2 on remote\n"}, "up ahead v2")
        self._git(self.repo, "push", "-q", "origin", "feat/squash-up-ahead")
        self._git(self.repo, "reset", "-q", "--hard", c1_ahead)
        self._git(self.repo, "switch", "-q", "main")
        self._age_branch_refs(self.repo, "feat/squash-up-ahead", self.old_dt)

        # 8. Existing upstream ref DIVERGED from local tip and default_ref -> upstream_diverged.
        self._git(self.repo, "switch", "-q", "-c", "feat/squash-up-diverged", "main")
        c1_div = self._commit_files(self.repo, {"up_div.txt": "v1\n"}, "up div v1")
        self._git(self.repo, "push", "-q", "-u", "origin", "feat/squash-up-diverged")
        self._squash_merge_into_main(self.repo, "feat/squash-up-diverged")
        self._git(self.repo, "switch", "-q", "feat/squash-up-diverged")
        self._git(self.repo, "reset", "-q", "--hard", f"{c1_div}~1")
        self._commit_files(self.repo, {"up_div.txt": "different remote work\n"}, "up div remote")
        self._git(self.repo, "push", "-q", "--force", "origin", "feat/squash-up-diverged")
        self._git(self.repo, "reset", "-q", "--hard", c1_div)
        self._git(self.repo, "switch", "-q", "main")
        self._age_branch_refs(self.repo, "feat/squash-up-diverged", self.old_dt)

        # 9. Stale upstream behind local tip (local ahead of upstream, upstream not in default_ref) -> upstream_diverged.
        self._git(self.repo, "switch", "-q", "-c", "feat/squash-up-stale", "main")
        self._commit_files(self.repo, {"up_stale.txt": "v1\n"}, "up stale v1")
        self._git(self.repo, "push", "-q", "-u", "origin", "feat/squash-up-stale")
        self._commit_files(self.repo, {"up_stale.txt": "v1\nv2\n"}, "up stale v2")
        self._squash_merge_into_main(self.repo, "feat/squash-up-stale")
        self._age_branch_refs(self.repo, "feat/squash-up-stale", self.old_dt)

        # 10. Orphan branch with unrelated history -> preserved.
        self._git(self.repo, "switch", "-q", "--orphan", "feat/orphan")
        self._commit_files(self.repo, {"orphan.txt": "orphan\n"}, "orphan")
        self._git(self.repo, "switch", "-q", "main")
        self._age_branch_refs(self.repo, "feat/orphan", self.old_dt)

        # 11. Control squash-merged branch -> pruned.
        make_squashed("feat/squash-ok", "ok.txt")

        dry, dry_errs = alert.sweep_merged_branches(self.config_for(self.repo), alert.run_command, self.now, dry_run=True)
        self.assertEqual(dry_errs, [])
        self.assertIsNone(dry[0]["error"])
        self.assertEqual([d["branch"] for d in dry[0]["deleted"]], ["feat/squash-ok"])

        res, errs = alert.sweep_merged_branches(self.config_for(self.repo), alert.run_command, self.now, dry_run=False)
        self.assertEqual(errs, [])
        self.assertIsNone(res[0]["error"])
        self.assertEqual([d["branch"] for d in res[0]["deleted"]], ["feat/squash-ok"])
        self.assertFalse(self.has_branch(self.repo, "feat/squash-ok"))

        reasons = {p["branch"]: p["reason"] for p in res[0]["protected"]}
        self.assertEqual(reasons["feat/squash-wt"], "checked_out")
        self.assertEqual(reasons["feat/squash-rebase"], "checked_out")
        self.assertEqual(reasons["feat/squash-recent"], "recent")
        self.assertEqual(reasons["master"], "default_branch")
        self.assertEqual(reasons["feat/empty-commit"], "empty_diff")
        self.assertEqual(reasons["feat/self-reverted"], "empty_diff")
        self.assertEqual(reasons["feat/squash-up-ahead"], "upstream_ahead")
        self.assertEqual(reasons["feat/squash-up-diverged"], "upstream_diverged")
        self.assertEqual(reasons["feat/squash-up-stale"], "upstream_diverged")
        for kept in (
            "main",
            "master",
            "feat/squash-wt",
            "feat/squash-rebase",
            "feat/squash-recent",
            "feat/empty-commit",
            "feat/self-reverted",
            "feat/squash-up-ahead",
            "feat/squash-up-diverged",
            "feat/squash-up-stale",
            "feat/orphan",
        ):
            self.assertTrue(self.has_branch(self.repo, kept), f"expected {kept} preserved")

    def test_squash_merged_tip_moved_since_check_and_fail_closed_on_git_errors_and_timeouts(self):
        self._commit_files(self.repo, {"base.txt": "base\n"}, "base")
        self._git(self.repo, "push", "-q", "origin", "main")

        def make_squashed(name: str, filename: str, *, push_upstream: bool = False) -> str:
            self._git(self.repo, "switch", "-q", "-c", name, "main")
            tip = self._commit_files(self.repo, {filename: f"payload {name}\n"}, f"work {name}")
            if push_upstream:
                self._git(self.repo, "push", "-q", "-u", "origin", name)
            self._squash_merge_into_main(self.repo, name)
            self._age_branch_refs(self.repo, name, self.old_dt)
            return tip

        racing_tip = make_squashed("feat/squash-racing", "racing.txt")
        timeout_diff_tip = make_squashed("feat/squash-timeout-diff", "tdiff.txt")
        timeout_pid_tip = make_squashed("feat/squash-timeout-pid", "tpid.txt")
        make_squashed("feat/squash-timeout-up", "tup.txt", push_upstream=True)
        unicode_tip = make_squashed("feat/squash-unicode", "tuni.txt")
        make_squashed("feat/squash-clean", "clean.txt")

        delete_calls: list[list[str]] = []

        def fault_runner(args, input_text):
            if "branch" in args and ("-D" in args or "-d" in args):
                delete_calls.append(list(args))
            # 1. Simulate concurrent tip move right before `git branch -D`.
            if "rev-parse" in args and "refs/heads/feat/squash-racing^{commit}" in args:
                return subprocess.CompletedProcess(args, 0, "f" * 40 + "\n", "")
            # 2. Simulate git timeout on diff for timeout_diff_tip.
            if "diff" in args and timeout_diff_tip in args:
                return subprocess.CompletedProcess(args, alert.TIMEOUT_EXIT, "", "timed out")
            # 3. Simulate git timeout on patch-id for timeout_pid_tip's branch diff.
            if (
                "patch-id" in args
                and input_text
                and not input_text.startswith("commit ")
                and "payload feat/squash-timeout-pid" in input_text
            ):
                return subprocess.CompletedProcess(args, alert.TIMEOUT_EXIT, "", "timed out")
            # 4. Simulate git timeout on upstream rev-parse for feat/squash-timeout-up.
            if "rev-parse" in args and "refs/remotes/origin/feat/squash-timeout-up^{commit}" in args:
                return subprocess.CompletedProcess(args, alert.TIMEOUT_EXIT, "", "timed out")
            # 5. Simulate UnicodeDecodeError on raw non-UTF-8 diff output.
            if "diff" in args and unicode_tip in args:
                raise UnicodeDecodeError("utf-8", b"\xff", 0, 1, "invalid start byte")
            return alert.run_command(args, input_text)

        res, errs = alert.sweep_merged_branches(self.config_for(self.repo), fault_runner, self.now, dry_run=False)
        self.assertEqual(errs, [])
        self.assertIsNone(res[0]["error"])
        self.assertEqual([d["branch"] for d in res[0]["deleted"]], ["feat/squash-clean"])
        self.assertEqual([cmd[-3:] for cmd in delete_calls], [["-D", "--", "feat/squash-clean"]])

        reasons = {p["branch"]: p["reason"] for p in res[0]["protected"]}
        self.assertEqual(reasons["feat/squash-racing"], "moved_since_check")
        self.assertEqual(reasons["feat/squash-timeout-diff"], "squash_check_failed")
        self.assertEqual(reasons["feat/squash-timeout-pid"], "squash_check_failed")
        self.assertEqual(reasons["feat/squash-timeout-up"], "squash_check_failed")
        self.assertEqual(reasons["feat/squash-unicode"], "squash_check_failed")
        self.assertTrue(racing_tip)
        for kept in (
            "feat/squash-racing",
            "feat/squash-timeout-diff",
            "feat/squash-timeout-pid",
            "feat/squash-timeout-up",
            "feat/squash-unicode",
        ):
            self.assertTrue(self.has_branch(self.repo, kept), f"expected {kept} preserved")
        self.assertFalse(self.has_branch(self.repo, "feat/squash-clean"))

        # 6. Simulate timeout on `git log -p` scanning default_ref commits -> fails closed, deletes nothing.
        def log_timeout_runner(args, input_text):
            if "log" in args and "--no-walk=unsorted" in args:
                return subprocess.CompletedProcess(args, alert.TIMEOUT_EXIT, "", "timed out")
            return alert.run_command(args, input_text)

        res_log, errs_log = alert.sweep_merged_branches(
            self.config_for(self.repo), log_timeout_runner, self.now, dry_run=False
        )
        self.assertEqual(errs_log, [])
        self.assertEqual(res_log[0]["deleted"], [])
        log_reasons = {p["branch"]: p["reason"] for p in res_log[0]["protected"]}
        self.assertEqual(log_reasons["feat/squash-racing"], "squash_check_failed")
        self.assertTrue(self.has_branch(self.repo, "feat/squash-racing"))


class MemorySwapAlertTest(unittest.TestCase):
    SAMPLE_TOP = textwrap.dedent("""\
        Processes: 412 total, 2 running, 410 sleeping, 2100 threads
        2026/12/25 18:56:04
        PhysMem: 15G used (2078M wired, 2825M compressor), 182M unused.

        PID    MEM   COMMAND
        0      6192K kernel_task
        101    22528M python3.13
        202    6144M+ com.apple.Virtua
        303    1740M- rustc
        404    680M  T3 Code (Beta)
    """)

    SAMPLE_PS = textwrap.dedent("""\
          101 /opt/homebrew/bin/python3.13
          202 /System/Library/Frameworks/Virtualization.framework/Versions/A/XPCServices/com.apple.Virtualization.VirtualMachine.xpc/Contents/MacOS/com.apple.Virtualization.VirtualMachine
          303 /Users/tester/.rustup/toolchains/stable/bin/rustc
    """)

    SAMPLE_LSOF = textwrap.dedent("""\
        p101
        fcwd
        n/Users/tester/Developer/masters bakeoff
        p202
        fcwd
        n/
        p303
        ftxt
        n/ignored/not-a-cwd
        fcwd
        n/Users/tester/.t3/worktrees/dotfiles/task-dotfiles-471
    """)

    def make_memory_runner(
        self,
        swap_line="total = 8192.00M  used = 7987.20M  free = 204.80M  (encrypted)",
        pressure=1,
        sysctl_code=0,
        top_out=None,
        top_code=0,
        ps_out=None,
        ps_code=0,
        lsof_out=None,
        lsof_code=1,
        notify_code=0,
    ):
        calls = []

        def runner(args, input_text=None):
            calls.append((list(args), input_text))
            cmd = args[0]
            if cmd == "sysctl":
                out = (
                    f"vm.swapusage: {swap_line}\n"
                    f"kern.memorystatus_vm_pressure_level: {pressure}\n"
                )
                return subprocess.CompletedProcess(args, sysctl_code, out if sysctl_code == 0 else "", "sysctl failed")
            if cmd == "top":
                out = self.SAMPLE_TOP if top_out is None else top_out
                return subprocess.CompletedProcess(args, top_code, out if top_code == 0 else "", "top failed")
            if cmd == "ps":
                out = self.SAMPLE_PS if ps_out is None else ps_out
                return subprocess.CompletedProcess(args, ps_code, out if ps_code == 0 else "", "ps failed")
            if cmd == "lsof":
                out = self.SAMPLE_LSOF if lsof_out is None else lsof_out
                return subprocess.CompletedProcess(args, lsof_code, out, "lsof: WARNING")
            if cmd == "launchctl":
                return subprocess.CompletedProcess(args, 0, "", "")
            if cmd == "osascript" or cmd.endswith("/osascript"):
                return subprocess.CompletedProcess(args, notify_code, "", "notification refused")
            return subprocess.CompletedProcess(args, 0, json.dumps({"threadId": THREAD}), "")

        return runner, calls

    def test_loads_tracked_config_and_merges_state_dir_override(self):
        cfg = alert.load_memory_config()
        self.assertGreater(cfg.swap_used_gb, 0)
        self.assertGreaterEqual(cfg.swap_hysteresis_gb, 0)
        self.assertLess(cfg.swap_hysteresis_gb, cfg.swap_used_gb)
        self.assertEqual(cfg.pressure_critical_level, 4)
        self.assertEqual(cfg.top_processes, 3)

        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / "state"
            state_dir.mkdir()
            (state_dir / "config.toml").write_text("[memory]\nswap_used_gb = 12.5\n")
            merged = alert.load_memory_config(state_dir=state_dir)
            self.assertEqual(merged.swap_used_gb, 12.5)
            self.assertEqual(merged.pressure_critical_level, cfg.pressure_critical_level)
            self.assertEqual(merged.top_processes, cfg.top_processes)

            explicit = Path(tmp) / "custom.toml"
            explicit.write_text(textwrap.dedent("""\
                [memory]
                swap_used_gb = 4.0
                swap_hysteresis_gb = 0.5
                pressure_critical_level = 4
                remind_after_hours = 6.0
                top_processes = 3
            """))
            loaded = alert.load_memory_config(config_file=explicit, state_dir=state_dir)
            self.assertEqual(loaded.swap_used_gb, 4.0)
            self.assertEqual(loaded.remind_after_hours, 6.0)

    def test_rejects_missing_or_invalid_memory_config(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "missing.toml"
            with self.assertRaises(alert.ConfigError):
                alert.load_memory_config(config_file=missing)

            bad_cases = [
                "not = [valid toml",
                "[other]\nx = 1\n",
                "[memory]\nswap_used_gb = 6.0\n",
                "[memory]\nswap_used_gb = 6.0\nswap_hysteresis_gb = 1.0\npressure_critical_level = 4\nremind_after_hours = 24\ntop_processes = 3\nextra = 1\n",
                "[memory]\nswap_used_gb = true\nswap_hysteresis_gb = 1.0\npressure_critical_level = 4\nremind_after_hours = 24\ntop_processes = 3\n",
                "[memory]\nswap_used_gb = 0.0\nswap_hysteresis_gb = 0.0\npressure_critical_level = 4\nremind_after_hours = 24\ntop_processes = 3\n",
                "[memory]\nswap_used_gb = 6.0\nswap_hysteresis_gb = 6.0\npressure_critical_level = 4\nremind_after_hours = 24\ntop_processes = 3\n",
                "[memory]\nswap_used_gb = 6.0\nswap_hysteresis_gb = 1.0\npressure_critical_level = 0\nremind_after_hours = 24\ntop_processes = 3\n",
                "[memory]\nswap_used_gb = 6.0\nswap_hysteresis_gb = 1.0\npressure_critical_level = 4\nremind_after_hours = 0\ntop_processes = 3\n",
                "[memory]\nswap_used_gb = 6.0\nswap_hysteresis_gb = 1.0\npressure_critical_level = 4\nremind_after_hours = 24\ntop_processes = 0\n",
            ]
            for index, content in enumerate(bad_cases):
                path = Path(tmp) / f"bad-{index}.toml"
                path.write_text(content)
                with self.assertRaises(alert.ConfigError, msg=f"case {index}"):
                    alert.load_memory_config(config_file=path)

    def test_parse_sysctl_memory_and_errors(self):
        reading = alert.parse_sysctl_memory(
            "vm.swapusage: total = 3072.00M  used = 1536.00M  free = 1536.00M  (encrypted)\n"
            "kern.memorystatus_vm_pressure_level: 2\n"
        )
        self.assertAlmostEqual(reading.swap_used_gb, 1.5, places=4)
        self.assertAlmostEqual(reading.swap_total_gb, 3.0, places=4)
        self.assertAlmostEqual(reading.swap_free_gb, 1.5, places=4)
        self.assertEqual(reading.pressure_level, 2)

        zero_reading = alert.parse_sysctl_memory(
            "vm.swapusage: total = 0.00M  used = 0.00M  free = 0.00M\n"
            "kern.memorystatus_vm_pressure_level: 1\n"
        )
        self.assertEqual(zero_reading.swap_used_gb, 0.0)
        self.assertEqual(zero_reading.pressure_level, 1)

        for bad in (
            "kern.memorystatus_vm_pressure_level: 1\n",
            "vm.swapusage: total = 1024.00M  used = 0.00M\n",
            "vm.swapusage: total = 1024.00M\nkern.memorystatus_vm_pressure_level: 1\n",
            "vm.swapusage: used = 100.00M\nkern.memorystatus_vm_pressure_level: bad\n",
            "vm.swapusage: used = 100.00M\nkern.memorystatus_vm_pressure_level: -1\n",
        ):
            with self.assertRaises(ValueError):
                alert.parse_sysctl_memory(bad)

    def test_top_memory_processes_ranks_by_footprint_and_resolves_names_and_cwds(self):
        runner, calls = self.make_memory_runner()
        procs, warnings = alert.top_memory_processes(runner, 3)
        self.assertEqual(warnings, [])
        self.assertEqual([p.pid for p in procs], [101, 202, 303])
        self.assertEqual(
            [p.name for p in procs],
            ["python3.13", "com.apple.Virtualization.VirtualMachine", "rustc"],
        )
        self.assertEqual(
            [p.cwd for p in procs],
            [
                "/Users/tester/Developer/masters bakeoff",
                "/",
                "/Users/tester/.t3/worktrees/dotfiles/task-dotfiles-471",
            ],
        )
        self.assertEqual(procs[0].footprint_bytes, 22528 * 1024 ** 2)
        self.assertEqual([c[0][0] for c in calls], ["top", "ps", "lsof"])

        # Handles top failure gracefully.
        bad_runner, _ = self.make_memory_runner(top_code=1)
        procs, warnings = alert.top_memory_processes(bad_runner, 3)
        self.assertEqual(procs, [])
        self.assertEqual(len(warnings), 1)
        self.assertIn("top exit 1", warnings[0])

    def test_classify_and_plan_memory_with_hysteresis_and_rate_limit(self):
        mem_cfg = alert.MemoryConfig(
            swap_used_gb=6.0,
            swap_hysteresis_gb=1.0,
            pressure_critical_level=4,
            remind_after_hours=24.0,
            top_processes=3,
        )
        # Normal stays ok.
        self.assertEqual(alert.classify_memory(alert.MemoryReading(6.0, 1), "ok", mem_cfg), "ok")
        self.assertEqual(alert.classify_memory(alert.MemoryReading(2.0, 2), "ok", mem_cfg), "ok")
        # Exceeding swap_used_gb -> high; critical pressure -> critical.
        self.assertEqual(alert.classify_memory(alert.MemoryReading(6.1, 1), "ok", mem_cfg), "high")
        self.assertEqual(alert.classify_memory(alert.MemoryReading(0.5, 4), "ok", mem_cfg), "critical")
        # Hysteresis prevents flapping near 6.0 GB (clears at <= 5.0 GB).
        self.assertEqual(alert.classify_memory(alert.MemoryReading(5.5, 1), "high", mem_cfg), "high")
        self.assertEqual(alert.classify_memory(alert.MemoryReading(5.0, 1), "high", mem_cfg), "ok")
        # Critical stays critical during WARN (2), eases when NORMAL (1).
        self.assertEqual(alert.classify_memory(alert.MemoryReading(1.0, 2), "critical", mem_cfg), "critical")
        self.assertEqual(alert.classify_memory(alert.MemoryReading(1.0, 1), "critical", mem_cfg), "ok")
        self.assertEqual(alert.classify_memory(alert.MemoryReading(5.5, 1), "critical", mem_cfg), "high")

        # Rate-limit planning.
        self.assertIsNone(alert.plan_memory(alert.MemoryState(), "ok", NOW, mem_cfg))
        self.assertEqual(alert.plan_memory(alert.MemoryState(), "high", NOW, mem_cfg), "escalated")
        active = alert.MemoryState("high", NOW.isoformat())
        self.assertIsNone(alert.plan_memory(active, "high", NOW + timedelta(hours=23), mem_cfg))
        self.assertEqual(alert.plan_memory(active, "high", NOW + timedelta(hours=24), mem_cfg), "reminder")
        self.assertEqual(alert.plan_memory(active, "critical", NOW + timedelta(minutes=10), mem_cfg), "escalated")
        crit = alert.MemoryState("critical", NOW.isoformat())
        self.assertIsNone(alert.plan_memory(crit, "high", NOW + timedelta(minutes=10), mem_cfg))
        self.assertEqual(alert.plan_memory(crit, "ok", NOW + timedelta(minutes=10), mem_cfg), "recovered")

    def test_check_memory_notifies_with_top_three_processes_and_skips_top_when_quiet(self):
        mem_cfg = alert.MemoryConfig(6.0, 1.0, 4, 24.0, 3)
        config = alert.Config(interactive_notify=True, interactive_board="board", osascript="osascript", memory=mem_cfg)
        # Process 303 missing from lsof (e.g. another user's daemon) should display unknown.
        partial_lsof = "p101\nfcwd\nn/tmp/masters\np202\nfcwd\nn/\n"
        runner, calls = self.make_memory_runner(lsof_out=partial_lsof)

        # Normal reading is completely quiet and does not run top/ps/lsof/osascript.
        state, record = alert.check_memory(alert.MemoryReading(1.5, 1, 3.0), alert.MemoryState(), NOW, config, runner)
        self.assertEqual(state, alert.MemoryState())
        self.assertIsNone(record)
        self.assertEqual(calls, [])

        # High swap triggers macOS notification naming top 3 processes + cwds, with no t3 call.
        state, record = alert.check_memory(alert.MemoryReading(7.8, 1, 8.0), state, NOW, config, runner)
        self.assertEqual(state.level, "high")
        self.assertEqual(record["event"], "memory_escalated")
        self.assertEqual(record["reasons"], ["swap_used"])
        self.assertEqual(len(record["top_processes"]), 3)
        self.assertEqual([c[0][0] for c in calls], ["top", "ps", "lsof", "osascript"])
        notify_title, notify_body = calls[-1][0][-2], calls[-1][0][-1]
        self.assertIn("High swap usage: 7.8 GB used", notify_title)
        self.assertIn("python3.13 (22.0 GB, /tmp/masters)", notify_body)
        self.assertIn("com.apple.Virtualization.VirtualMachine (6.0 GB, /)", notify_body)
        self.assertIn("rustc (1.7 GB, unknown)", notify_body)

        # Repeat 10 minutes later is rate-limited: zero commands invoked.
        calls.clear()
        state, record = alert.check_memory(
            alert.MemoryReading(7.9, 1, 8.0), state, NOW + timedelta(minutes=10), config, runner
        )
        self.assertIsNone(record)
        self.assertEqual(calls, [])

        # Critical pressure escalates immediately.
        state, record = alert.check_memory(
            alert.MemoryReading(7.9, 4, 8.0), state, NOW + timedelta(minutes=20), config, runner
        )
        self.assertEqual(state.level, "critical")
        self.assertEqual(record["event"], "memory_escalated")
        self.assertEqual(record["reasons"], ["pressure_critical", "swap_used"])
        self.assertIn("Critical memory pressure", calls[-1][0][-2])

        # Recovery notifies once and resets state without calling top.
        calls.clear()
        state, record = alert.check_memory(
            alert.MemoryReading(3.0, 1, 4.0), state, NOW + timedelta(minutes=30), config, runner
        )
        self.assertEqual(state, alert.MemoryState())
        self.assertEqual(record["event"], "memory_recovered")
        self.assertEqual([c[0][0] for c in calls], ["osascript"])
        self.assertEqual(calls[0][0][-2], "Memory pressure recovered")

    def test_check_memory_preserves_state_when_notify_fails_and_retries_next_check(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / "state"
            mem_state_path = state_dir / "memory-state.json"
            mem_cfg = alert.MemoryConfig(6.0, 1.0, 4, 24.0, 3)
            config = alert.Config(state_dir=state_dir, osascript="osascript", memory=mem_cfg)

            def run_once(reading, when, notify_code):
                runner, calls = self.make_memory_runner(notify_code=notify_code)
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    code = alert.run_check(
                        config, runner, None, when, memory_measure=lambda: reading
                    )
                text = out.getvalue().strip()
                event = json.loads(text) if text else None
                saved = json.loads(mem_state_path.read_text())
                return code, event, saved, calls

            # 1) Escalation (ok -> high) fails: state stays ok, next check retries and succeeds.
            t0 = NOW
            code, event, saved, calls = run_once(alert.MemoryReading(7.8, 1, 8.0), t0, notify_code=1)
            self.assertEqual(code, 1)
            self.assertEqual(event["event"], "memory_escalated")
            self.assertIn("osascript exit 1", event["notify_error"])
            self.assertEqual(saved, {"level": "ok", "last_alert_at": None})
            self.assertEqual(sum(1 for c in calls if c[0][0] == "osascript"), 1)

            t1 = t0 + timedelta(minutes=10)
            code, event, saved, calls = run_once(alert.MemoryReading(7.8, 1, 8.0), t1, notify_code=0)
            self.assertEqual(code, 0)
            self.assertEqual(event["event"], "memory_escalated")
            self.assertIsNone(event["notify_error"])
            self.assertEqual(saved, {"level": "high", "last_alert_at": t1.isoformat(timespec="seconds")})
            self.assertEqual(sum(1 for c in calls if c[0][0] == "osascript"), 1)

            # Subsequent check within remind_after is rate-limited.
            code, event, saved, calls = run_once(
                alert.MemoryReading(7.9, 1, 8.0), t1 + timedelta(minutes=10), notify_code=0
            )
            self.assertEqual(code, 0)
            self.assertIsNone(event)
            self.assertEqual(calls, [])
            self.assertEqual(saved, {"level": "high", "last_alert_at": t1.isoformat(timespec="seconds")})

            # 2) Escalation (high -> critical) fails: state stays high with prior timestamp, retries next check.
            t2 = t1 + timedelta(minutes=20)
            code, event, saved, calls = run_once(alert.MemoryReading(7.9, 4, 8.0), t2, notify_code=1)
            self.assertEqual(code, 1)
            self.assertEqual(event["event"], "memory_escalated")
            self.assertEqual(event["level"], "critical")
            self.assertIn("osascript exit 1", event["notify_error"])
            self.assertEqual(saved, {"level": "high", "last_alert_at": t1.isoformat(timespec="seconds")})

            t3 = t2 + timedelta(minutes=10)
            code, event, saved, calls = run_once(alert.MemoryReading(7.9, 4, 8.0), t3, notify_code=0)
            self.assertEqual(code, 0)
            self.assertEqual(event["event"], "memory_escalated")
            self.assertEqual(event["level"], "critical")
            self.assertIsNone(event["notify_error"])
            self.assertEqual(saved, {"level": "critical", "last_alert_at": t3.isoformat(timespec="seconds")})

            # 3) Reminder after 24h fails: last_alert_at unchanged, retries 10m later and succeeds, then rate-limits.
            t4 = t3 + timedelta(hours=24)
            code, event, saved, calls = run_once(alert.MemoryReading(7.9, 4, 8.0), t4, notify_code=1)
            self.assertEqual(code, 1)
            self.assertEqual(event["event"], "memory_reminder")
            self.assertIn("osascript exit 1", event["notify_error"])
            self.assertEqual(saved, {"level": "critical", "last_alert_at": t3.isoformat(timespec="seconds")})

            t5 = t4 + timedelta(minutes=10)
            code, event, saved, calls = run_once(alert.MemoryReading(7.9, 4, 8.0), t5, notify_code=0)
            self.assertEqual(code, 0)
            self.assertEqual(event["event"], "memory_reminder")
            self.assertIsNone(event["notify_error"])
            self.assertEqual(saved, {"level": "critical", "last_alert_at": t5.isoformat(timespec="seconds")})

            code, event, saved, calls = run_once(
                alert.MemoryReading(7.9, 4, 8.0), t5 + timedelta(hours=1), notify_code=0
            )
            self.assertEqual(code, 0)
            self.assertIsNone(event)
            self.assertEqual(calls, [])

            # 4) Recovery fails: state is not cleared, retries 10m later and succeeds, then stays quiet.
            t6 = t5 + timedelta(hours=2)
            code, event, saved, calls = run_once(alert.MemoryReading(2.0, 1, 8.0), t6, notify_code=1)
            self.assertEqual(code, 1)
            self.assertEqual(event["event"], "memory_recovered")
            self.assertIn("osascript exit 1", event["notify_error"])
            self.assertEqual(saved, {"level": "critical", "last_alert_at": t5.isoformat(timespec="seconds")})
            self.assertEqual([c[0][0] for c in calls], ["osascript"])

            t7 = t6 + timedelta(minutes=10)
            code, event, saved, calls = run_once(alert.MemoryReading(2.0, 1, 8.0), t7, notify_code=0)
            self.assertEqual(code, 0)
            self.assertEqual(event["event"], "memory_recovered")
            self.assertIsNone(event["notify_error"])
            self.assertEqual(saved, {"level": "ok", "last_alert_at": None})
            self.assertEqual([c[0][0] for c in calls], ["osascript"])

            code, event, saved, calls = run_once(
                alert.MemoryReading(2.0, 1, 8.0), t7 + timedelta(minutes=10), notify_code=0
            )
            self.assertEqual(code, 0)
            self.assertIsNone(event)
            self.assertEqual(calls, [])
            self.assertEqual(saved, {"level": "ok", "last_alert_at": None})

    def test_memory_state_file_round_trip_and_corrupt_recovery(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "nested" / "memory-state.json"
            self.assertEqual(alert.load_memory_state(path), alert.MemoryState())
            state = alert.MemoryState("high", NOW.isoformat())
            alert.save_memory_state(path, state)
            self.assertEqual(alert.load_memory_state(path), state)

            for content in ("{bad", "[]", '{"level": "panic"}', '{"last_alert_at": "soon"}'):
                path.write_text(content)
                with contextlib.redirect_stderr(io.StringIO()) as err:
                    self.assertEqual(alert.load_memory_state(path), alert.MemoryState())
                self.assertIn("Ignoring", err.getvalue())

    def test_cli_dry_run_and_stateful_rate_limiting_and_config_override(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state_dir = root / "state"
            cfg_path = root / "mem.toml"
            cfg_path.write_text(textwrap.dedent("""\
                [memory]
                swap_used_gb = 4.0
                swap_hysteresis_gb = 0.5
                pressure_critical_level = 4
                remind_after_hours = 12.0
                top_processes = 3
            """))
            runner, calls = self.make_memory_runner()

            # 1) Dry run at normal level stays quiet and touches nothing.
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.main(
                    ["check", "--dry-run", "--swap-used-gb", "2.0", "--memory-pressure", "normal",
                     "--config", str(cfg_path), "--state-dir", str(state_dir), "--osascript", "osascript"],
                    run=runner,
                    now=NOW,
                )
            self.assertEqual(code, 0)
            payload = json.loads(out.getvalue())
            self.assertTrue(payload["dry_run"])
            self.assertNotIn("disk", payload)
            self.assertFalse(payload["memory"]["would_alert"])
            self.assertEqual(payload["memory"]["level"], "ok")
            self.assertFalse(state_dir.exists())
            self.assertEqual(calls, [])

            # 2) Dry run at high swap fires in preview without mutating state or notifying.
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.main(
                    ["check", "--dry-run", "--swap-used-gb", "5.0", "--memory-pressure", "normal",
                     "--config", str(cfg_path), "--state-dir", str(state_dir), "--osascript", "osascript"],
                    run=runner,
                    now=NOW,
                )
            self.assertEqual(code, 0)
            payload = json.loads(out.getvalue())
            self.assertTrue(payload["memory"]["would_alert"])
            self.assertEqual(payload["memory"]["event"], "memory_escalated")
            self.assertEqual(len(payload["memory"]["top_processes"]), 3)
            self.assertIn("python3.13", payload["memory"]["body"])
            self.assertFalse(state_dir.exists())
            self.assertNotIn("osascript", [c[0][0] for c in calls])

            # 3) Dry run at critical pressure fires even at low swap.
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.main(
                    ["check", "--dry-run", "--swap-used-gb", "1.0", "--memory-pressure", "critical",
                     "--config", str(cfg_path), "--state-dir", str(state_dir), "--osascript", "osascript"],
                    run=runner,
                    now=NOW,
                )
            self.assertEqual(code, 0)
            payload = json.loads(out.getvalue())
            self.assertTrue(payload["memory"]["would_alert"])
            self.assertEqual(payload["memory"]["level"], "critical")
            self.assertEqual(payload["memory"]["reasons"], ["pressure_critical"])

            # 4) Stateful run fires once, rate-limits repeat, reminds after 12h, then recovers.
            calls.clear()
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.main(
                    ["check", "--swap-used-gb", "5.0", "--memory-pressure", "normal",
                     "--config", str(cfg_path), "--state-dir", str(state_dir), "--osascript", "osascript"],
                    run=runner,
                    now=NOW,
                )
            self.assertEqual(code, 0)
            self.assertEqual(json.loads(out.getvalue())["event"], "memory_escalated")
            self.assertEqual(sum(1 for c in calls if c[0][0] == "osascript"), 1)

            calls.clear()
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.main(
                    ["check", "--swap-used-gb", "5.2", "--memory-pressure", "normal",
                     "--config", str(cfg_path), "--state-dir", str(state_dir), "--osascript", "osascript"],
                    run=runner,
                    now=NOW + timedelta(hours=1),
                )
            self.assertEqual(code, 0)
            self.assertEqual(out.getvalue(), "")
            self.assertEqual(calls, [])

            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.main(
                    ["check", "--swap-used-gb", "5.2", "--memory-pressure", "normal",
                     "--config", str(cfg_path), "--state-dir", str(state_dir), "--osascript", "osascript"],
                    run=runner,
                    now=NOW + timedelta(hours=12),
                )
            self.assertEqual(code, 0)
            self.assertEqual(json.loads(out.getvalue())["event"], "memory_reminder")

            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.main(
                    ["check", "--swap-used-gb", "2.0", "--memory-pressure", "normal",
                     "--config", str(cfg_path), "--state-dir", str(state_dir), "--osascript", "osascript"],
                    run=runner,
                    now=NOW + timedelta(hours=13),
                )
            self.assertEqual(code, 0)
            self.assertEqual(json.loads(out.getvalue())["event"], "memory_recovered")
            saved = json.loads((state_dir / "memory-state.json").read_text())
            self.assertEqual(saved, {"level": "ok", "last_alert_at": None})

    def test_bad_memory_config_or_sysctl_failure_still_alerts_disk(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / "state"
            runner, calls = self.make_memory_runner(sysctl_code=1)
            config = alert.Config(
                state_dir=state_dir,
                osascript="osascript",
                memory=alert.MemoryConfig(6.0, 1.0, 4, 24.0, 3),
            )
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.run_check(config, runner, lambda: 15.0, NOW)
            self.assertEqual(code, 1)
            events = [json.loads(line) for line in out.getvalue().splitlines()]
            self.assertEqual([e["event"] for e in events], ["escalated", "memory_error"])
            self.assertEqual(sum(1 for c in calls if c[0][0] == "osascript"), 1)

            # Broken config error also still runs disk check.
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.run_check(
                    alert.Config(state_dir=Path(tmp) / "state2", osascript="osascript"),
                    runner,
                    lambda: 15.0,
                    NOW,
                    memory_config_error="bad config",
                )
            self.assertEqual(code, 1)
            events = [json.loads(line) for line in out.getvalue().splitlines()]
            self.assertEqual([e["event"] for e in events], ["escalated", "memory_error"])

    def test_status_reports_memory_and_install_supports_optional_config(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / "state"
            runner, _ = self.make_memory_runner(
                swap_line="total = 4096.00M  used = 1024.00M  free = 3072.00M  (encrypted)",
                pressure=1,
            )
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.main(
                    ["status", "--volume", "/", "--state-dir", str(state_dir)],
                    run=runner,
                )
            self.assertEqual(code, 0)
            payload = json.loads(out.getvalue())
            self.assertEqual(payload["memory"]["swap_used_gb"], 1.0)
            self.assertEqual(payload["memory"]["pressure_level"], 1)
            self.assertEqual(payload["memory"]["level_now"], "ok")
            self.assertEqual(len(payload["memory"]["top_processes"]), 3)

            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.main(
                    ["install", "--dry-run", "--config", "/tmp/disk-alert.toml"],
                    run=runner,
                )
            self.assertEqual(code, 0)
            decoded = plistlib.loads(out.getvalue().encode())
            self.assertEqual(decoded["ProgramArguments"][-2:], ["--config", "/tmp/disk-alert.toml"])

    def test_format_cwd_and_invalid_pressure_and_simulated_memory_never_sweeps(self):
        fake_home = Path("/Users/tester")
        self.assertEqual(alert.format_cwd(str(fake_home), home=fake_home), "~")
        self.assertEqual(
            alert.format_cwd("/Users/tester/.t3/worktrees/dotfiles/task-471", home=fake_home),
            "~/.t3/worktrees/dotfiles/task-471",
        )
        self.assertEqual(alert.format_cwd("/", home=fake_home), "/")
        self.assertEqual(alert.format_cwd(None, home=fake_home), "unknown")

        for bad in ("0", "-1", "high"):
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                alert.main(["check", "--dry-run", "--memory-pressure", bad])

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            claude_tmp = root / "claude-tmp"
            folder = claude_tmp / "-p" / SESSION
            folder.mkdir(parents=True)
            runner, _ = self.make_memory_runner()
            with contextlib.redirect_stdout(io.StringIO()):
                code = alert.main(
                    ["check", "--swap-used-gb", "8.0", "--state-dir", str(root / "state"),
                     "--claude-tmp", str(claude_tmp), "--osascript", "osascript"],
                    run=runner,
                    now=datetime.now(timezone.utc) + timedelta(days=2),
                )
            self.assertEqual(code, 0)
            self.assertTrue(folder.exists())


def init_board_db(db_path: Path, local_runs=(), worktrees=()):
    import sqlite3
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path)
    try:
        conn.executescript(
            """
            CREATE TABLE local_runs (
                run_id TEXT PRIMARY KEY,
                worktree_path TEXT,
                state TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE worktrees (
                id TEXT PRIMARY KEY,
                path TEXT NOT NULL,
                status TEXT NOT NULL,
                last_used_at INTEGER NOT NULL
            );
            """
        )
        for rid, wt, state, updated_at in local_runs:
            conn.execute(
                "INSERT INTO local_runs VALUES (?, ?, ?, ?)",
                (rid, str(wt) if wt is not None else None, state, updated_at),
            )
        for wid, wt, status, last_used_at in worktrees:
            conn.execute(
                "INSERT INTO worktrees VALUES (?, ?, ?, ?)",
                (wid, str(wt), status, last_used_at),
            )
        conn.commit()
    finally:
        conn.close()


class BoardAlertTest(unittest.TestCase):
    """Native macOS + board/Telegram alerts by default, with --t3-notify opt-in."""

    def make_board_runner(self, ask_codes=None, withdraw_code=0, withdraw_stderr="", notify_code=0,
                          reject_register=False, pretty_ask_json=False):
        calls = []
        ask_iter = iter(ask_codes if ask_codes is not None else [0] * 10)
        next_id = [100]

        def runner(args, input_text=None):
            calls.append((list(args), input_text))
            if args[0] == "board":
                if reject_register and "--register" in args:
                    return subprocess.CompletedProcess(
                        args, 2, "", "error: unexpected argument '--register' found"
                    )
                if "ask" in args:
                    code = next(ask_iter, 0)
                    if code == 0:
                        next_id[0] += 1
                        payload = {
                            "agent": "script:disk-alert-pro-host",
                            "answer": None,
                            "answered_at": None,
                            "answered_via": None,
                            "board": "dotfiles",
                            "created_at": "2026-12-25T18:49:06.805Z",
                            "id": next_id[0],
                            "kind": "action",
                            "options": ["Acknowledge"],
                            "question": args[-1],
                            "status": "open",
                            "task": None,
                        }
                        body = json.dumps(payload, indent=2) if pretty_ask_json else json.dumps(
                            {"id": next_id[0], "status": "open"}
                        )
                        return subprocess.CompletedProcess(args, 0, body + "\n", "")
                    if code == alert.TIMEOUT_EXIT:
                        return subprocess.CompletedProcess(args, alert.TIMEOUT_EXIT, "", "timed out after 90 seconds")
                    return subprocess.CompletedProcess(args, code, "", "server unreachable")
                if "withdraw" in args:
                    return subprocess.CompletedProcess(args, withdraw_code, "{}", withdraw_stderr)
            if args[0] == "osascript":
                return subprocess.CompletedProcess(args, notify_code, "", "notification refused")
            if args[0] == "top":
                return subprocess.CompletedProcess(args, 0, MemorySwapAlertTest.SAMPLE_TOP, "")
            if args[0] == "ps":
                return subprocess.CompletedProcess(args, 0, MemorySwapAlertTest.SAMPLE_PS, "")
            if args[0] == "lsof":
                return subprocess.CompletedProcess(args, 1, MemorySwapAlertTest.SAMPLE_LSOF, "")
            if args[0] == "sysctl":
                out = (
                    "vm.swapusage: total = 4096.00M  used = 1024.00M  free = 3072.00M\n"
                    "kern.memorystatus_vm_pressure_level: 1\n"
                )
                return subprocess.CompletedProcess(args, 0, out, "")
            if args[0] == "launchctl":
                return subprocess.CompletedProcess(args, 0, "", "")
            return subprocess.CompletedProcess(args, 0, "", "")

        return runner, calls

    def test_created_ask_id_parses_multiline_and_single_line_json(self):
        # Real multi-line pretty-printed output from `board ask --json`.
        multiline = textwrap.dedent("""\
            {
              "agent": "script:disk-alert-sunmacbook-air",
              "answer": null,
              "answered_at": null,
              "answered_via": null,
              "board": "dotfiles",
              "created_at": "2026-12-25T18:49:06.805Z",
              "id": 269,
              "kind": "action",
              "options": [
                "Acknowledge"
              ],
              "question": "Critical disk space on sunmacbook-air: 19.4 GB free",
              "status": "open",
              "task": null
            }
        """)
        self.assertEqual(alert.created_ask_id(multiline), 269)

        # Single-line JSON output.
        self.assertEqual(alert.created_ask_id('{"id": 101, "status": "open"}\n'), 101)

        # Leading/trailing non-JSON lines (including stray `{`) and nested `id` do not confuse parsing.
        wrapped = (
            "registered agent {ok}\n"
            '{\n  "id": 270,\n  "meta": {\n    "id": 999\n  },\n  "status": "open"\n}\n'
            "done\n"
        )
        self.assertEqual(alert.created_ask_id(wrapped), 270)

        # Multiple JSON objects return the last valid positive integer `id`.
        multiple = '{"id": 12, "event": "registered"}\n{\n  "id": 271,\n  "status": "open"\n}\n'
        self.assertEqual(alert.created_ask_id(multiple), 271)

        # Trailing object without an `id` does not clobber the earlier ask id.
        trailing_no_id = '{\n  "id": 272,\n  "status": "open"\n}\n{"notice": "sent"}\n'
        self.assertEqual(alert.created_ask_id(trailing_no_id), 272)

        # Invalid, nested-only, non-positive, boolean, or missing ids return None.
        for bad in (
            "",
            "   \n",
            "plain text without json",
            '{"id": 0}',
            '{"id": -3}',
            '{"id": true}',
            '{"id": "269"}',
            '{"nested": {"id": 999}}',
            'prefix\n{"nested": {"id": 999}}\n',
            '[{"id": 269}]',
        ):
            self.assertIsNone(alert.created_ask_id(bad), f"expected None for {bad!r}")

    def test_board_multiline_ask_json_tracks_id_and_withdraws_on_recovery(self):
        runner, calls = self.make_board_runner(pretty_ask_json=True)
        config = alert.Config(
            board="board",
            board_slug="dotfiles",
            board_host="sunmacbook-air",
            osascript="osascript",
        )
        # First alert (ok -> low) stores ask_id from pretty-printed multi-line JSON.
        state, rec = alert.check(25.0, alert.State(), NOW, config, runner)
        self.assertEqual(state.level, "low")
        self.assertEqual(state.ask_id, 101)
        self.assertFalse(state.board_pending)
        self.assertIsNone(rec["board_error"])

        # Escalation (low -> critical) withdraws ask 101 and records ask 102 from multi-line JSON.
        calls.clear()
        state, rec = alert.check(15.0, state, NOW + timedelta(minutes=10), config, runner)
        self.assertEqual(state.level, "critical")
        self.assertEqual(state.ask_id, 102)
        self.assertIsNone(rec["board_error"])
        self.assertIn("withdraw", calls[0][0])
        self.assertIn("101", calls[0][0])

        # Recovery withdraws ask 102 and clears state.
        calls.clear()
        state, rec = alert.check(40.0, state, NOW + timedelta(minutes=20), config, runner)
        self.assertEqual(state, alert.State())
        self.assertEqual(rec["event"], "recovered")
        self.assertIsNone(rec["board_error"])
        self.assertEqual([c[0][0] for c in calls], ["osascript", "board"])
        self.assertIn("withdraw", calls[1][0])
        self.assertIn("102", calls[1][0])

    def test_board_agent_id_host_qualification_and_config_device(self):
        self.assertEqual(alert.board_agent_id("yizhemacbook-pro"), "script:disk-alert-yizhemacbook-pro")
        self.assertEqual(alert.board_agent_id("Workstation_Air.local"), "script:disk-alert-workstation-air")
        long_id = alert.board_agent_id("a-very-long-macbook-hostname-that-exceeds-forty-characters")
        self.assertTrue(long_id.startswith("script:disk-alert-"))
        self.assertLessEqual(len(long_id.removeprefix("script:")), alert.MAX_AGENT_NATIVE_LEN)

        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "config.toml"
            cfg.write_text('device = "pro-host"\n')
            self.assertEqual(alert.board_host_name(cfg), "pro-host")

    def test_board_disk_escalation_replaces_ask_and_recovery_withdraws(self):
        runner, calls = self.make_board_runner()
        config = alert.Config(
            board="board",
            board_slug="dotfiles",
            board_host="pro-host",
            osascript="osascript",
        )
        # First alert (ok -> low): board ask + macOS notification, zero interactive host calls.
        state, rec = alert.check(25.0, alert.State(), NOW, config, runner)
        self.assertEqual(state.level, "low")
        self.assertEqual(state.ask_id, 101)
        self.assertFalse(state.board_pending)
        self.assertIsNone(rec["board_error"])
        self.assertIsNone(rec["host_error"])
        self.assertEqual([c[0][0] for c in calls], ["board", "osascript"])
        self.assertIn("Sent to board/Telegram.", calls[-1][0][-1])
        self.assertNotIn("T3 Code", calls[-1][0][-1])

        # Escalation (low -> critical): withdraws ask 101, creates ask 102, notifies macOS.
        calls.clear()
        state, rec = alert.check(15.0, state, NOW + timedelta(minutes=10), config, runner)
        self.assertEqual(state.level, "critical")
        self.assertEqual(state.ask_id, 102)
        self.assertEqual([c[0][0] for c in calls], ["board", "board", "osascript"])
        self.assertIn("withdraw", calls[0][0])
        self.assertIn("101", calls[0][0])
        self.assertIn("ask", calls[1][0])

        # Recovery withdraws ask 102 and resets state.
        calls.clear()
        state, rec = alert.check(40.0, state, NOW + timedelta(minutes=20), config, runner)
        self.assertEqual(state, alert.State())
        self.assertEqual(rec["event"], "recovered")
        self.assertIsNone(rec["board_error"])
        self.assertEqual([c[0][0] for c in calls], ["osascript", "board"])
        self.assertIn("withdraw", calls[1][0])
        self.assertIn("102", calls[1][0])

        # Already-answered ask on recovery produces no error.
        closed_runner, _ = self.make_board_runner(withdraw_code=1, withdraw_stderr="ask 102 is already answered")
        _, rec_closed = alert.check(
            40.0,
            alert.State(level="low", last_alert_at=NOW.isoformat(), ask_id=102),
            NOW,
            config,
            closed_runner,
        )
        self.assertIsNone(rec_closed["board_error"])

    def test_board_outage_retries_quietly_and_timeout_or_no_id_does_not_retry(self):
        runner, calls = self.make_board_runner(ask_codes=[1, 0])
        config = alert.Config(board="board", board_host="pro-host", osascript="osascript")
        state, rec = alert.check(25.0, alert.State(), NOW, config, runner)
        self.assertTrue(state.board_pending)
        self.assertIsNone(state.ask_id)
        self.assertIn("board ask exit 1", rec["board_error"])
        self.assertIn("could not be reached; retrying", calls[-1][0][-1])

        # Retry succeeds without repeating macOS notification.
        calls.clear()
        state, rec = alert.check(25.0, state, NOW + timedelta(minutes=10), config, runner)
        self.assertEqual(rec["event"], "retry")
        self.assertFalse(state.board_pending)
        self.assertEqual(state.ask_id, 101)
        self.assertEqual([c[0][0] for c in calls], ["board"])

        # Timeout does not retry.
        timeout_runner, _ = self.make_board_runner(ask_codes=[alert.TIMEOUT_EXIT])
        st_to, rec_to = alert.check(25.0, alert.State(), NOW, config, timeout_runner)
        self.assertFalse(st_to.board_pending)
        self.assertIn("not retrying", rec_to["board_error"])

        # Fallback without --register works on older board CLIs.
        old_runner, old_calls = self.make_board_runner(reject_register=True)
        st_old, rec_old = alert.check(25.0, alert.State(), NOW, config, old_runner)
        self.assertEqual(st_old.ask_id, 101)
        self.assertIsNone(rec_old["board_error"])
        self.assertIn("--register", old_calls[0][0])
        self.assertNotIn("--register", old_calls[1][0])

    def test_memory_alert_uses_board_with_retry_and_recovery_and_no_spam_on_notify_fail(self):
        mem_cfg = alert.MemoryConfig(6.0, 1.0, 4, 24.0, 3)
        config = alert.Config(board="board", board_host="air-host", osascript="osascript", memory=mem_cfg)

        # Outright board failure sets board_pending and retries quietly on next check.
        runner, calls = self.make_board_runner(ask_codes=[1, 0])
        state, rec = alert.check_memory(alert.MemoryReading(7.8, 1, 8.0), alert.MemoryState(), NOW, config, runner)
        self.assertEqual(state.level, "high")
        self.assertTrue(state.board_pending)
        self.assertIn("board ask exit 1", rec["board_error"])
        self.assertEqual([c[0][0] for c in calls], ["top", "ps", "lsof", "osascript", "board"])

        calls.clear()
        state, rec = alert.check_memory(
            alert.MemoryReading(7.8, 1, 8.0), state, NOW + timedelta(minutes=10), config, runner
        )
        self.assertEqual(rec["event"], "memory_retry")
        self.assertFalse(state.board_pending)
        self.assertEqual(state.ask_id, 101)
        self.assertNotIn("osascript", [c[0][0] for c in calls])

        # Recovery withdraws ask 101.
        calls.clear()
        state, rec = alert.check_memory(
            alert.MemoryReading(2.0, 1, 8.0), state, NOW + timedelta(minutes=20), config, runner
        )
        self.assertEqual(state, alert.MemoryState())
        self.assertIsNone(rec["board_error"])
        self.assertEqual([c[0][0] for c in calls], ["osascript", "board"])
        self.assertIn("withdraw", calls[1][0])

        # If osascript fails while board succeeds, retrying osascript next check does not spam board.
        fail_notify_runner, fail_calls = self.make_board_runner(notify_code=1)
        st1, rec1 = alert.check_memory(alert.MemoryReading(7.8, 1, 8.0), alert.MemoryState(), NOW, config, fail_notify_runner)
        self.assertEqual(st1.level, "ok")
        self.assertEqual(st1.ask_id, 101)
        self.assertEqual(sum(1 for c in fail_calls if c[0][0] == "board"), 1)

        ok_notify_runner, ok_calls = self.make_board_runner(notify_code=0)
        st2, rec2 = alert.check_memory(
            alert.MemoryReading(7.8, 1, 8.0), st1, NOW + timedelta(minutes=10), config, ok_notify_runner
        )
        self.assertEqual(st2.level, "high")
        self.assertEqual(st2.ask_id, 101)
        self.assertEqual(sum(1 for c in ok_calls if c[0][0] == "board"), 0)

    def test_test_status_dry_run_and_install_defaults_have_zero_t3_dependency(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / "state"
            runner, calls = self.make_board_runner()

            # `test` uses board + osascript by default, never `board host`.
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.main(
                    ["test", "--volume", "/", "--state-dir", str(state_dir),
                     "--board", "board", "--osascript", "osascript"],
                    run=runner,
                    now=NOW,
                )
            self.assertEqual(code, 0)
            rec = json.loads(out.getvalue())
            self.assertEqual(rec["ask_id"], 101)
            self.assertIsNone(rec["host_error"])
            self.assertIsNone(rec["host_session_id"])
            self.assertEqual([c[0][0] for c in calls], ["board", "osascript"])

            # `test --interactive-notify` calls both `board ask` and `board host launch`.
            test_calls = []

            def interactive_test_runner(args, input_text):
                test_calls.append(list(args))
                if args[0] == "board" and args[1:3] == ["host", "launch"]:
                    return subprocess.CompletedProcess(
                        args, 0, json.dumps({"session_id": "sess-test-1", "host_kind": "orca"}), ""
                    )
                if args[0] == "board" and "ask" in args:
                    return subprocess.CompletedProcess(args, 0, '{"id": 202}\n', "")
                return subprocess.CompletedProcess(args, 0, "", "")

            out_int = io.StringIO()
            with contextlib.redirect_stdout(out_int):
                code_int = alert.main(
                    ["test", "--volume", "/", "--state-dir", str(state_dir),
                     "--interactive-notify", "--interactive-project", "dotfiles",
                     "--board", "board", "--osascript", "osascript"],
                    run=interactive_test_runner,
                    now=NOW,
                )
            self.assertEqual(code_int, 0)
            rec_int = json.loads(out_int.getvalue())
            self.assertEqual(rec_int["ask_id"], 202)
            self.assertEqual(rec_int["host_session_id"], "sess-test-1")
            self.assertEqual(rec_int["host_kind"], "orca")
            self.assertIsNone(rec_int["host_error"])
            self.assertTrue(any(c[1:3] == ["host", "launch"] for c in test_calls))
            self.assertIn("interactive host (orca)", test_calls[-1][-1])

            # `check --dry-run` and `status` report channels with interactive=False by default.
            calls.clear()
            out_dry = io.StringIO()
            with contextlib.redirect_stdout(out_dry):
                rc_dry = alert.main(
                    ["check", "--dry-run", "--free-gb", "25", "--state-dir", str(state_dir),
                     "--board", "board", "--osascript", "osascript"],
                    run=runner,
                    now=NOW,
                )
            self.assertEqual(rc_dry, 0)
            dry_payload = json.loads(out_dry.getvalue())
            self.assertEqual(dry_payload["channels"], {"notify": True, "board": True, "interactive": False})
            self.assertEqual(calls, [])

            out_status = io.StringIO()
            with contextlib.redirect_stdout(out_status):
                rc_status = alert.main(
                    ["status", "--volume", "/", "--state-dir", str(state_dir), "--board", "board"],
                    run=runner,
                    now=NOW,
                )
            self.assertEqual(rc_status, 0)
            status_payload = json.loads(out_status.getvalue())
            self.assertEqual(status_payload["channels"], {"notify": True, "board": True, "interactive": False})

            # `install --dry-run` defaults to no --interactive-notify and includes ~/.cargo/bin in PATH.
            out_plist = io.StringIO()
            with contextlib.redirect_stdout(out_plist):
                rc_inst = alert.main(["install", "--dry-run"], run=runner)
            self.assertEqual(rc_inst, 0)
            plist = plistlib.loads(out_plist.getvalue().encode())
            self.assertNotIn("--interactive-notify", plist["ProgramArguments"])
            self.assertNotIn("--t3-notify", plist["ProgramArguments"])
            self.assertIn(".cargo/bin", plist["EnvironmentVariables"]["PATH"])

            # `install --dry-run --interactive-notify` writes canonical --interactive-notify flag.
            out_plist_int = io.StringIO()
            with contextlib.redirect_stdout(out_plist_int):
                rc_inst_int = alert.main(
                    ["install", "--dry-run", "--interactive-notify", "--interactive-project", "dotfiles"],
                    run=runner,
                )
            self.assertEqual(rc_inst_int, 0)
            plist_int = plistlib.loads(out_plist_int.getvalue().encode())
            self.assertIn("--interactive-notify", plist_int["ProgramArguments"])
            self.assertIn("--interactive-project", plist_int["ProgramArguments"])
            self.assertIn("dotfiles", plist_int["ProgramArguments"])

            # Deprecated `install --dry-run --t3-notify` emits canonical --interactive-notify and warns.
            out_plist_t3 = io.StringIO()
            err_plist_t3 = io.StringIO()
            with contextlib.redirect_stdout(out_plist_t3), contextlib.redirect_stderr(err_plist_t3):
                rc_inst_t3 = alert.main(["install", "--dry-run", "--t3-notify"], run=runner)
            self.assertEqual(rc_inst_t3, 0)
            self.assertIn("--t3-notify is deprecated", err_plist_t3.getvalue())
            plist_t3 = plistlib.loads(out_plist_t3.getvalue().encode())
            self.assertIn("--interactive-notify", plist_t3["ProgramArguments"])
            self.assertNotIn("--t3-notify", plist_t3["ProgramArguments"])


class BoardWorktreeSweepTest(unittest.TestCase):
    """Dual-root sweeping across $BOARD_HOME/worktrees and optional ~/.t3/worktrees without requiring statev2.sqlite."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.origin = self.root / "origin.git"
        self.repo = self.root / "repo"
        self.board_home = self.root / "board-home"
        self.board_worktrees = self.board_home / "worktrees"
        self.board_db = self.board_home / "state" / "daemon.db"
        self.t3_worktrees = self.root / "t3-worktrees"
        self.now = datetime.now(timezone.utc) + timedelta(days=5)
        self.old_ms = int((self.now - timedelta(days=3)).timestamp() * 1000)
        self.recent_ms = int((self.now - timedelta(hours=2)).timestamp() * 1000)
        self.git_env = {
            **os.environ,
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
            "GIT_AUTHOR_DATE": "2026-11-01T00:00:00Z",
            "GIT_COMMITTER_DATE": "2026-11-01T00:00:00Z",
        }
        self._git(self.root, "init", "--bare", "-b", "main", str(self.origin))
        self._git(self.root, "clone", str(self.origin), str(self.repo))
        (self.repo / "README.md").write_text("hello\n")
        (self.repo / ".gitignore").write_text("target/\n")
        self._git(self.repo, "add", ".")
        self._git(self.repo, "commit", "-m", "initial")
        self._git(self.repo, "push", "-u", "origin", "main")
        self._git(self.repo, "remote", "set-head", "origin", "main")

    def tearDown(self):
        self.tmp.cleanup()

    def _git(self, cwd: Path, *args: str):
        return subprocess.run(
            ["git", "-C", str(cwd), *args],
            env=self.git_env,
            capture_output=True,
            text=True,
            check=True,
        )

    def add_wt(self, root: Path, project: str, name: str) -> Path:
        path = root / project / name
        path.parent.mkdir(parents=True, exist_ok=True)
        self._git(self.repo, "worktree", "add", "--detach", str(path), "HEAD")
        return path

    def make_target(self, folder: Path) -> Path:
        (folder / "debug" / "deps").mkdir(parents=True)
        (folder / "debug" / "deps" / "libx.rlib").write_bytes(b"x" * 8192)
        (folder / "CACHEDIR.TAG").write_bytes(alert.CARGO_TAG + b"\n")
        return folder

    def make_runner(self, ps="/sbin/launchd\n", lsof="p1\nn/\n"):
        def run(args, input_text):
            if args[0] == "ps":
                return subprocess.CompletedProcess(args, 0, ps, "")
            if args[0] == "lsof":
                return subprocess.CompletedProcess(args, 1, lsof, "")
            return alert.run_command(args, input_text)
        return run

    def test_sweeps_idle_targets_across_board_and_t3_worktrees_skipping_build_cache(self):
        board_wt = self.add_wt(self.board_worktrees, "github.com-syz51-repo", "run-1")
        t3_wt = self.add_wt(self.t3_worktrees, ".config", "t3-1")
        board_target = self.make_target(board_wt / "target")
        t3_target = self.make_target(t3_wt / "target")
        cache_target = self.make_target(
            self.board_worktrees / ".build-cache" / "github.com-syz51-repo" / "task-1" / "target"
        )
        config = alert.Config(
            state_dir=self.root / "state",
            board_worktrees=self.board_worktrees,
            worktrees=self.t3_worktrees,
            osascript=None,
        )
        swept = alert.sweep_targets(config, self.make_runner(), self.now, level="low")
        self.assertEqual(sorted(item.path for item in swept), sorted([str(board_target), str(t3_target)]))
        self.assertFalse((board_target / "debug").exists())
        self.assertFalse((t3_target / "debug").exists())
        # Daemon CoW .build-cache must never be touched.
        self.assertTrue((cache_target / "debug" / "deps" / "libx.rlib").exists())

    def test_daily_sweeps_clean_merged_worktrees_across_both_roots_without_statev2_sqlite(self):
        board_wt = self.add_wt(self.board_worktrees, "github.com-syz51-repo", "run-old")
        t3_wt = self.add_wt(self.t3_worktrees, "repo", "t3-old")
        # Also create .build-cache entry to ensure worktree prune skips it.
        build_cache = self.board_worktrees / ".build-cache" / "github.com-syz51-repo" / "task-9"
        build_cache.mkdir(parents=True)
        (build_cache / "marker").write_text("keep\n")

        with mock.patch.dict(os.environ, {"BOARD_HOME": str(self.board_home), "HOME": str(self.root)}):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.main(
                    ["daily", "--state-dir", str(self.root / "state"),
                     "--worktrees", str(self.t3_worktrees),
                     "--claude-tmp", str(self.root / "no-tmp"),
                     "--bun-cache", str(self.root / "no-bun"),
                     "--playwright-cache", str(self.root / "no-pw"),
                     "--no-orca-updater-prune",
                     "--no-branch-prune", "--no-board", "--no-notify"],
                    run=self.make_runner(),
                    now=self.now,
                )
        self.assertEqual(code, 0)
        summary = json.loads(out.getvalue())
        self.assertEqual(summary["failures"], [])
        self.assertEqual(sorted(item["path"] for item in summary["worktrees"]), sorted([str(board_wt), str(t3_wt)]))
        self.assertFalse(board_wt.exists())
        self.assertFalse(t3_wt.exists())
        self.assertTrue((build_cache / "marker").exists())

    def test_daemon_db_holds_active_and_recent_worktrees_and_fails_closed_when_corrupt(self):
        active_run_wt = self.add_wt(self.board_worktrees, "repo", "run-active")
        recent_run_wt = self.add_wt(self.board_worktrees, "repo", "run-recent")
        active_wt_row = self.add_wt(self.board_worktrees, "repo", "wt-active-row")
        old_finished_wt = self.add_wt(self.board_worktrees, "repo", "run-old-done")
        init_board_db(
            self.board_db,
            local_runs=[
                ("r1", active_run_wt, "running", self.old_ms),
                ("r2", recent_run_wt, "finished", self.recent_ms),
                ("r3", old_finished_wt, "finished", self.old_ms),
            ],
            worktrees=[
                ("w1", active_wt_row, "active", self.old_ms),
                ("w2", old_finished_wt, "released", self.old_ms),
            ],
        )
        config = alert.Config(
            state_dir=self.root / "state",
            board_worktrees=self.board_worktrees,
            board_db=self.board_db,
            osascript=None,
        )
        swept = alert.sweep_merged_worktrees(config, self.make_runner(), self.now, dry_run=False)
        self.assertEqual([item.path for item in swept], [str(old_finished_wt)])
        self.assertTrue(active_run_wt.exists() and recent_run_wt.exists() and active_wt_row.exists())
        self.assertFalse(old_finished_wt.exists())

        # Corrupt daemon.db fails closed.
        self.board_db.write_text("not a sqlite database")
        with self.assertRaises(OSError):
            alert.sweep_merged_worktrees(config, self.make_runner(), self.now, dry_run=False)

    def test_daily_no_t3_skips_corrupt_statev2_and_failure_alerts_board(self):
        t3_wt = self.add_wt(self.t3_worktrees, "repo", "t3-clean")
        corrupt_t3_db = self.root / "corrupt-statev2.sqlite"
        corrupt_t3_db.write_text("corrupt")

        with mock.patch.dict(os.environ, {"HOME": str(self.root)}), mock.patch.object(alert, "DEFAULT_T3_DB", corrupt_t3_db):
            # --no-t3 skips statev2.sqlite even if present and corrupt.
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.main(
                    ["daily", "--dry-run", "--no-t3", "--state-dir", str(self.root / "state"),
                     "--board-worktrees", str(self.board_worktrees),
                     "--worktrees", str(self.t3_worktrees),
                     "--claude-tmp", str(self.root / "no-tmp"),
                     "--bun-cache", str(self.root / "no-bun"),
                     "--playwright-cache", str(self.root / "no-pw"),
                     "--no-orca-updater-prune",
                     "--no-branch-prune", "--no-board", "--no-notify"],
                    run=self.make_runner(),
                    now=self.now,
                )
            self.assertEqual(code, 0)
            self.assertEqual([item["path"] for item in json.loads(out.getvalue())["worktrees"]], [str(t3_wt)])

            # Without --no-t3, a corrupt existing statev2.sqlite fails closed and notifies board + osascript.
            board_calls = []

            def failing_daily_runner(args, input_text):
                if args[0] in ("board", "osascript"):
                    board_calls.append(list(args))
                    return subprocess.CompletedProcess(args, 0, '{"id": 55, "status": "open"}\n', "")
                return self.make_runner()(args, input_text)

            out2 = io.StringIO()
            with contextlib.redirect_stdout(out2):
                code2 = alert.main(
                    ["daily", "--state-dir", str(self.root / "state"),
                     "--board-worktrees", str(self.board_worktrees),
                     "--worktrees", str(self.t3_worktrees),
                     "--claude-tmp", str(self.root / "no-tmp"),
                     "--bun-cache", str(self.root / "no-bun"),
                     "--playwright-cache", str(self.root / "no-pw"),
                     "--no-orca-updater-prune",
                     "--no-branch-prune", "--board", "board", "--osascript", "osascript"],
                    run=failing_daily_runner,
                    now=self.now,
                )
            self.assertEqual(code2, 1)
            self.assertEqual([c[0] for c in board_calls], ["osascript", "board"])
            self.assertIn("worktrees", board_calls[1][-1])
            self.assertTrue(t3_wt.exists())

    def test_daily_with_cockpit_paths_without_worktrees_flag_consults_t3_db_and_fails_closed(self):
        active_wt = self.add_wt(self.t3_worktrees, "repo", "t3-active")
        stale_wt = self.add_wt(self.t3_worktrees, "repo", "t3-stale")
        t3_db = self.root / ".t3" / "userdata" / "statev2.sqlite"
        t3_db.parent.mkdir(parents=True, exist_ok=True)
        init_t3_db(
            t3_db,
            threads=[("t-active", str(active_wt), "2026-01-01T00:00:00Z")],
            runs=[("run-1", "t-active", "running")],
        )

        reg_file = self.root / "cockpit-paths.toml"
        reg_file.write_text(
            textwrap.dedent(
                f"""
                schema_version = 1
                [core]
                worktree_roots = ["{self.board_worktrees}"]
                [[cockpits]]
                id = "t3"
                enabled = true
                worktree_roots = ["{self.t3_worktrees}"]
                [cockpits.retention]
                lsof_guard = true
                roots = [{{ path = "{self.t3_worktrees}", kind = "worktrees", idle_hours = 48 }}]
                [cockpits.profiler]
                sqlite_db = "{t3_db}"
                """
            ).strip()
            + "\n",
            encoding="utf-8",
        )

        with mock.patch.dict(os.environ, {"BOARD_HOME": str(self.board_home), "HOME": str(self.root)}):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.main(
                    ["daily", "--state-dir", str(self.root / "state"),
                     "--cockpit-paths", str(reg_file),
                     "--claude-tmp", str(self.root / "no-tmp"),
                     "--bun-cache", str(self.root / "no-bun"),
                     "--playwright-cache", str(self.root / "no-pw"),
                     "--no-orca-updater-prune",
                     "--no-branch-prune", "--no-board", "--no-notify"],
                    run=self.make_runner(),
                    now=self.now,
                )
        self.assertEqual(code, 0)
        summary = json.loads(out.getvalue())
        self.assertEqual(summary["failures"], [])
        self.assertEqual([item["path"] for item in summary["worktrees"]], [str(stale_wt)])
        self.assertTrue(active_wt.exists())
        self.assertFalse(stale_wt.exists())

        # Corrupt statev2.sqlite must fail closed even when worktrees come only from cockpit-paths.toml.
        stale_wt2 = self.add_wt(self.t3_worktrees, "repo", "t3-stale-2")
        t3_db.write_text("not a sqlite database")
        with mock.patch.dict(os.environ, {"BOARD_HOME": str(self.board_home), "HOME": str(self.root)}):
            out2 = io.StringIO()
            with contextlib.redirect_stdout(out2):
                code2 = alert.main(
                    ["daily", "--state-dir", str(self.root / "state"),
                     "--cockpit-paths", str(reg_file),
                     "--claude-tmp", str(self.root / "no-tmp"),
                     "--bun-cache", str(self.root / "no-bun"),
                     "--playwright-cache", str(self.root / "no-pw"),
                     "--no-orca-updater-prune",
                     "--no-branch-prune", "--no-board", "--no-notify"],
                    run=self.make_runner(),
                    now=self.now,
                )
        self.assertEqual(code2, 1)
        summary2 = json.loads(out2.getvalue())
        self.assertEqual(summary2["failures"][0]["step"], "worktrees")
        self.assertTrue(stale_wt2.exists())
        self.assertTrue(active_wt.exists())

    def test_daily_explicit_worktrees_overrides_cockpit_paths_retention_worktree_roots(self):
        repo_registry = Path(__file__).resolve().parents[2] / "agents" / "cockpit-paths.toml"
        fake_t3_home = self.root / "fake-t3-home"
        cockpit_t3_wt = self.add_wt(fake_t3_home / "worktrees", "repo", "cockpit-should-not-sweep")
        override_wt_root = self.root / "explicit-worktrees"
        override_wt = self.add_wt(override_wt_root, "repo", "explicit-clean")
        board_wt = self.add_wt(self.board_worktrees, "github.com-syz51-repo", "board-clean")

        with mock.patch.dict(
            os.environ,
            {
                "HOME": str(self.root),
                "COCKPIT_PATHS_CONFIG": str(repo_registry),
                "T3CODE_HOME": str(fake_t3_home),
                "BOARD_HOME": str(self.board_home),
            },
        ):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = alert.main(
                    ["daily", "--state-dir", str(self.root / "state"),
                     "--worktrees", str(override_wt_root),
                     "--no-t3",
                     "--claude-tmp", str(self.root / "no-tmp"),
                     "--bun-cache", str(self.root / "no-bun"),
                     "--playwright-cache", str(self.root / "no-pw"),
                     "--no-orca-updater-prune",
                     "--no-branch-prune", "--no-board", "--no-notify"],
                    run=self.make_runner(),
                    now=self.now,
                )
        self.assertEqual(code, 0)
        summary = json.loads(out.getvalue())
        self.assertEqual(summary["failures"], [])
        self.assertEqual(
            sorted(item["path"] for item in summary["worktrees"]),
            sorted([str(board_wt), str(override_wt)]),
        )
        self.assertTrue(cockpit_t3_wt.exists())
        self.assertFalse(override_wt.exists())
        self.assertFalse(board_wt.exists())


class CockpitPathsRetentionTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.now = datetime.now(timezone.utc) + timedelta(hours=72)

    def tearDown(self):
        self.tmp.cleanup()

    def test_loads_worktree_and_retention_roots_from_cockpit_paths_and_enforces_lsof_guard(self):
        orca_wt = self.root / ".orca" / "worktrees"
        orca_cache = self.root / ".orca" / "cache"
        secrets_dir = self.root / ".local" / "state" / "agent-board" / "secrets"
        orca_wt.mkdir(parents=True)
        orca_cache.mkdir(parents=True)
        secrets_dir.mkdir(parents=True)

        old_entry = orca_cache / "stale.log"
        open_entry = orca_cache / "active.log"
        old_entry.write_text("old data\n")
        open_entry.write_text("active data\n")
        old_ts = (self.now - timedelta(hours=72)).timestamp()
        os.utime(old_entry, (old_ts, old_ts))
        os.utime(open_entry, (old_ts, old_ts))

        reg_file = self.root / "cockpit-paths.toml"
        reg_file.write_text(
            textwrap.dedent(
                f"""
                schema_version = 1
                [core]
                worktree_roots = ["{self.root / 'board-wt'}"]
                [[cockpits]]
                id = "t3"
                enabled = false
                worktree_roots = ["{self.root / '.t3' / 'worktrees'}"]
                [[cockpits]]
                id = "orca"
                enabled = true
                worktree_roots = ["{orca_wt}"]
                [cockpits.retention]
                lsof_guard = true
                roots = [
                  {{ path = "{orca_wt}", kind = "worktrees", idle_hours = 48 }},
                  {{ path = "{orca_cache}", kind = "dir", idle_hours = 24 }},
                ]
                """
            ).strip()
            + "\n",
            encoding="utf-8",
        )

        loaded = alert.load_disk_alert_cockpit_paths(reg_file)
        assert loaded is not None
        self.assertFalse(loaded["t3_enabled"])
        self.assertIn(orca_wt, loaded["worktree_roots"])

        config = alert.Config(
            state_dir=self.root / "state",
            extra_worktree_roots=loaded["worktree_roots"],
            retention_roots=loaded["retention_roots"],
            secret_excludes=(secrets_dir,),
        )
        self.assertIn(orca_wt, alert.worktree_roots(config))

        # 1. Fail closed when lsof fails (empty stdout): nothing removed
        failing_lsof = FakeRunner(lsof="")
        swept_fail = alert.sweep_retention_roots(config, failing_lsof, self.now, dry_run=False)
        self.assertEqual(swept_fail, [])
        self.assertTrue(old_entry.exists())

        # 2. Succeeds when lsof works, skipping open_entry while removing old_entry
        open_lsof = FakeRunner(lsof=f"p10\nn{open_entry.resolve()}\n")
        swept_ok = alert.sweep_retention_roots(config, open_lsof, self.now, dry_run=False)
        self.assertEqual([item.path for item in swept_ok], [str(old_entry)])
        self.assertFalse(old_entry.exists())
        self.assertTrue(open_entry.exists())

        # 3. Direct call with lsof_guard = False refuses (fail-closed)
        bad_cfg = alert.Config(
            state_dir=self.root / "state",
            retention_roots=({"cockpit_id": "orca", "path": orca_cache, "kind": "dir", "lsof_guard": False},),
        )
        with self.assertRaises(OSError):
            alert.sweep_retention_roots(bad_cfg, open_lsof, self.now, dry_run=False)

        # 4. Secret directory is unconditionally excluded even if passed in retention_roots
        secret_file = secrets_dir / "sudo-pw"
        secret_file.write_text("top-secret\n")
        os.utime(secret_file, (old_ts, old_ts))
        sec_cfg = alert.Config(
            state_dir=self.root / "state",
            retention_roots=({"cockpit_id": "orca", "path": secrets_dir, "kind": "dir", "lsof_guard": True, "idle_hours": 1},),
            secret_excludes=(secrets_dir,),
        )
        self.assertEqual(alert.sweep_retention_roots(sec_cfg, open_lsof, self.now, dry_run=False), [])
        self.assertTrue(secret_file.exists())

    def test_core_retention_sweeps_old_idle_brain_dirs_and_spares_recent_open_and_excluded(self):
        repo_registry = Path(__file__).resolve().parents[2] / "agents" / "cockpit-paths.toml"
        future_now = datetime.now(timezone.utc) + timedelta(days=45)
        cli_root = self.root / ".gemini" / "antigravity-cli"
        brain_root = cli_root / "brain"
        brain_root.mkdir(parents=True)

        # Sibling SQLite DB and Orca agy-sessions must remain untouched (non-goals).
        summaries_db = cli_root / "conversation_summaries.db"
        summaries_db.write_text("sqlite-placeholder\n")
        orca_agy_transcript = (
            self.root
            / "Library"
            / "Application Support"
            / "orca"
            / "agy-sessions"
            / "sess-1"
            / "brain"
            / "conv-orca"
            / ".system_generated"
            / "logs"
            / "transcript.jsonl"
        )
        orca_agy_transcript.parent.mkdir(parents=True)
        orca_agy_transcript.write_text('{"event":"orca"}\n')

        def make_conv(name: str, age_days=None) -> tuple[Path, Path]:
            conv_dir = brain_root / name
            transcript = conv_dir / ".system_generated" / "logs" / "transcript.jsonl"
            transcript.parent.mkdir(parents=True)
            transcript.write_text(f'{{"conv":"{name}"}}\n')
            if age_days is not None:
                ts = (future_now - timedelta(days=age_days)).timestamp()
                for p in (transcript, transcript.parent, transcript.parent.parent, conv_dir):
                    os.utime(p, (ts, ts))
            return conv_dir, transcript

        # Created at wall-clock now -> 45d older than future_now (> 30d cutoff).
        old_idle_dir, _ = make_conv("conv-old-idle")
        old_open_dir, old_open_transcript = make_conv("conv-old-open")
        # Modified 10d before future_now (< 30d cutoff).
        recent_dir, _ = make_conv("conv-recent", age_days=10)

        # Mandatory secret path outside brain remains untouched even when >30d old.
        secrets_dir = self.root / ".local" / "state" / "agent-board" / "secrets"
        secrets_dir.mkdir(parents=True)
        secret_file = secrets_dir / "api.key"
        secret_file.write_text("top-secret\n")

        no_local = self.root / "nonexistent-local.toml"
        with mock.patch.dict(os.environ, {"HOME": str(self.root)}, clear=False):
            loaded = alert.load_disk_alert_cockpit_paths(repo_registry, local_path=no_local)
            assert loaded is not None
            core_specs = [
                spec for spec in loaded["retention_roots"]
                if spec.get("cockpit_id") == "core" and spec.get("kind") == "brain"
            ]
            self.assertEqual(len(core_specs), 1)
            self.assertEqual(core_specs[0]["path"], brain_root)
            self.assertEqual(core_specs[0]["max_age_days"], 30.0)
            self.assertTrue(core_specs[0]["lsof_guard"])

        config = alert.Config(
            state_dir=self.root / "state",
            extra_worktree_roots=loaded["worktree_roots"],
            retention_roots=loaded["retention_roots"],
            secret_excludes=loaded["secret_excludes"],
        )

        # 1. Fail closed when lsof cannot be read: nothing removed.
        swept_fail = alert.sweep_retention_roots(config, FakeRunner(lsof=""), future_now, dry_run=False)
        self.assertEqual(swept_fail, [])
        self.assertTrue(old_idle_dir.exists())

        # 2. When lsof works, prune only >30d idle brain folder; spare <30d, lsof-open, secrets, and siblings.
        open_lsof = FakeRunner(lsof=f"p10\nn{old_open_transcript.resolve()}\n")
        swept_ok = alert.sweep_retention_roots(config, open_lsof, future_now, dry_run=False)
        self.assertEqual([item.path for item in swept_ok], [str(old_idle_dir)])
        self.assertFalse(old_idle_dir.exists())
        self.assertTrue(recent_dir.exists())
        self.assertTrue(old_open_dir.exists())
        self.assertTrue(secret_file.exists())
        self.assertTrue(summaries_db.exists())
        self.assertTrue(orca_agy_transcript.exists())

        # 3. If an excluded path sits inside the retention root, sweep_retention_roots fails closed and spares it.
        excluded_dir, _ = make_conv("conv-excluded-secret")
        overlay = self.root / "cockpit-paths.local.toml"
        overlay.write_text(
            textwrap.dedent(
                f"""
                schema_version = 1
                [core]
                exclude_paths = ["{excluded_dir}"]
                """
            ).strip()
            + "\n",
            encoding="utf-8",
        )
        with mock.patch.dict(os.environ, {"HOME": str(self.root)}, clear=False):
            loaded_excluded = alert.load_disk_alert_cockpit_paths(repo_registry, local_path=overlay)
            assert loaded_excluded is not None
        excluded_cfg = alert.Config(
            state_dir=self.root / "state",
            extra_worktree_roots=loaded_excluded["worktree_roots"],
            retention_roots=loaded_excluded["retention_roots"],
            secret_excludes=loaded_excluded["secret_excludes"],
        )
        self.assertEqual(alert.sweep_retention_roots(excluded_cfg, open_lsof, future_now, dry_run=False), [])
        self.assertTrue(excluded_dir.exists())

        # 4. [core.retention] with lsof_guard = false fails closed at loader and sweeper boundaries.
        bad_core_reg = self.root / "bad-core-retention.toml"
        bad_core_reg.write_text(
            textwrap.dedent(
                f"""
                schema_version = 1
                [core]
                [core.retention]
                lsof_guard = false
                roots = [{{ path = "{brain_root}", kind = "brain", max_age_days = 30 }}]
                cockpits = []
                """
            ).strip()
            + "\n",
            encoding="utf-8",
        )
        with self.assertRaises(alert.ConfigError):
            alert.load_disk_alert_cockpit_paths(bad_core_reg, local_path=no_local)

        bad_cfg = alert.Config(
            state_dir=self.root / "state",
            retention_roots=(
                {"cockpit_id": "core", "path": brain_root, "kind": "brain", "max_age_days": 30, "lsof_guard": False},
            ),
        )
        with self.assertRaises(OSError):
            alert.sweep_retention_roots(bad_cfg, open_lsof, future_now, dry_run=False)


class BuildCacheAndKacheGcTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.board_worktrees = self.root / "agent-board" / "worktrees"
        self.cache_root = self.board_worktrees / ".build-cache" / "github.com-syz51-agent-board"
        self.now = NOW

    def tearDown(self):
        self.tmp.cleanup()

    def make_slot(self, name: str, updated_at: datetime, payload: bytes = b"artifact") -> Path:
        slot = self.cache_root / name
        deps = slot / "target" / "debug" / "deps"
        deps.mkdir(parents=True, exist_ok=True)
        (slot / "target" / "CACHEDIR.TAG").write_bytes(alert.CARGO_TAG + b"\n")
        (deps / "libx.rlib").write_bytes(payload)
        (slot / "meta.json").write_text(
            json.dumps({
                "task_id": None if name == "_baseline" else name,
                "repo_slug": "github.com-syz51-agent-board",
                "source_kind": "worker",
                "source_run_id": f"run-{name}",
                "updated_at": updated_at.isoformat(),
            }),
            encoding="utf-8",
        )
        return slot

    def make_fake_kache(self) -> tuple[Path, Path]:
        bin_dir = self.root / "bin"
        bin_dir.mkdir(exist_ok=True)
        kache = bin_dir / "kache"
        kache.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        kache.chmod(0o755)
        return bin_dir, kache

    def test_low_prunes_non_baseline_oldest_first_and_critical_also_prunes_baseline(self):
        older = self.make_slot("agent-board-1", self.now - timedelta(hours=3))
        newer = self.make_slot("agent-board-2", self.now - timedelta(hours=1))
        baseline = self.make_slot("_baseline", self.now - timedelta(hours=2))
        staging = self.board_worktrees / ".build-cache" / ".staging" / "old-orphan"
        staging.mkdir(parents=True)
        old_ts = (self.now - timedelta(hours=2)).timestamp()
        os.utime(staging, (old_ts, old_ts))

        config = alert.Config(state_dir=self.root / "state", board_worktrees=self.board_worktrees)
        runner = FakeRunner()

        swept_low = alert.sweep_build_cache(config, runner, self.now, level="low")
        self.assertEqual([item.path for item in swept_low], [str(older), str(newer)])
        self.assertTrue(all(item.kind == "build_cache" for item in swept_low))
        self.assertFalse(older.exists())
        self.assertFalse(newer.exists())
        self.assertTrue(baseline.exists())
        self.assertTrue(staging.exists())

        swept_crit = alert.sweep_build_cache(config, runner, self.now, level="critical")
        self.assertEqual([item.path for item in swept_crit], [str(baseline)])
        self.assertFalse(baseline.exists())
        self.assertTrue(staging.exists())

    def test_skips_active_staging_in_use_slot_and_cargo_locked_slot(self):
        slot_open = self.make_slot("agent-board-open", self.now - timedelta(hours=2))
        slot_locked = self.make_slot("agent-board-locked", self.now - timedelta(hours=1))
        lock_file = slot_locked / "target" / "debug" / ".cargo-lock"
        lock_file.write_bytes(b"")

        config = alert.Config(state_dir=self.root / "state", board_worktrees=self.board_worktrees)

        # Active staging skips the whole pass.
        staging = self.board_worktrees / ".build-cache" / ".staging" / "in-flight"
        staging.mkdir(parents=True)
        now_ts = self.now.timestamp()
        os.utime(staging, (now_ts, now_ts))
        self.assertEqual(alert.sweep_build_cache(config, FakeRunner(), self.now, level="low"), [])
        self.assertTrue(slot_open.exists())

        # Once staging is gone, open file descriptor (distinct from cwd) and held cargo lock
        # still protect their slots.
        staging.rmdir()
        import fcntl
        fd = os.open(lock_file, os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            open_file = slot_open.resolve() / "target" / "debug" / "deps" / "libx.rlib"

            def fd_only_runner(args, input_text):
                if args[0] == "ps":
                    return subprocess.CompletedProcess(args, 0, "/sbin/launchd\n", "")
                if args[0] == "lsof" and "-d" in args and "cwd" in args:
                    return subprocess.CompletedProcess(args, 0, "p1\nn/\n", "")
                if args[0] == "lsof" and "-u" in args:
                    return subprocess.CompletedProcess(args, 0, f"p42\nn{open_file}\n", "")
                return subprocess.CompletedProcess(args, 0, "", "")

            swept = alert.sweep_build_cache(config, fd_only_runner, self.now, level="low")
            self.assertEqual(swept, [])
            self.assertTrue(slot_open.exists())
            self.assertTrue(slot_locked.exists())
        finally:
            os.close(fd)

    def test_sweep_invokes_kache_gc_after_unpinning_and_skips_when_cargo_running(self):
        slot = self.make_slot("agent-board-9", self.now - timedelta(hours=1))
        bin_dir, kache = self.make_fake_kache()
        config = alert.Config(
            state_dir=self.root / "state",
            board_worktrees=self.board_worktrees,
            kache_search_path=str(bin_dir),
        )

        # Dry run lists the slot and never invokes kache gc.
        dry_runner = FakeRunner()
        swept_dry, failures_dry, _ = alert.sweep(config, dry_runner, self.now, level="low", dry_run=True)
        self.assertEqual([item.path for item in swept_dry], [str(slot)])
        self.assertEqual(failures_dry, [])
        self.assertTrue(slot.exists())
        self.assertFalse(any(call[0][0] == str(kache) for call in dry_runner.calls))

        # Active cargo skips kache gc while still pruning the unlocked build-cache slot.
        cargo_runner = FakeRunner(ps="/usr/bin/cargo test --workspace\n")
        swept_cargo, failures_cargo, _ = alert.sweep(config, cargo_runner, self.now, level="low")
        self.assertEqual([item.path for item in swept_cargo], [str(slot)])
        self.assertEqual(failures_cargo, [])
        self.assertFalse(any(call[0][0] == str(kache) for call in cargo_runner.calls))

        # With no cargo running, unpinning a build-cache slot runs `kache gc`.
        slot2 = self.make_slot("agent-board-10", self.now - timedelta(hours=1))
        ok_runner = FakeRunner()
        swept_ok, failures_ok, _ = alert.sweep(config, ok_runner, self.now, level="low")
        self.assertEqual([item.path for item in swept_ok], [str(slot2)])
        self.assertEqual(failures_ok, [])
        self.assertTrue(any(call[0] == [str(kache), "gc"] for call in ok_runner.calls))

    def test_kache_gc_critical_trash_failures_daily_exclusion_and_reporting(self):
        bin_dir, kache = self.make_fake_kache()
        config = alert.Config(
            state_dir=self.root / "state",
            board_worktrees=self.board_worktrees,
            kache_search_path=str(bin_dir),
        )

        # Critical sweep runs kache gc even when nothing new was swept, and records failures.
        fail_calls = []

        def failing_kache(args, input_text):
            fail_calls.append(list(args))
            if args[0] == "ps":
                return subprocess.CompletedProcess(args, 0, "/sbin/launchd\n", "")
            if args[0] == "lsof":
                return subprocess.CompletedProcess(args, 0, "p1\nn/\n", "")
            if args[0] == str(kache):
                return subprocess.CompletedProcess(args, 1, "", "kache gc failed")
            return subprocess.CompletedProcess(args, 0, "", "")

        swept, failures, _ = alert.sweep(config, failing_kache, self.now, level="critical")
        self.assertEqual(swept, [])
        self.assertIn([str(kache), "gc"], fail_calls)
        self.assertEqual([(f["sweep"], f["error"]) for f in failures], [("kache_gc", "kache gc failed")])

        # Timeout warning is surfaced as a kache_gc failure (not silently dropped).
        def timeout_kache(args, input_text):
            if args[0] == "ps":
                return subprocess.CompletedProcess(args, 0, "/sbin/launchd\n", "")
            if args[0] == "lsof":
                return subprocess.CompletedProcess(args, 0, "p1\nn/\n", "")
            if args[0] == str(kache):
                return subprocess.CompletedProcess(args, alert.TIMEOUT_EXIT, "", "timed out")
            return subprocess.CompletedProcess(args, 0, "", "")

        _, timeout_failures, _ = alert.sweep(config, timeout_kache, self.now, level="critical")
        self.assertEqual([(f["sweep"], f["error"]) for f in timeout_failures], [("kache_gc", "timed out")])

        # Unreadable processes skips kache gc cleanly without invoking it.
        unreadable_runner = FakeRunner(ps_code=1)
        res = alert.run_kache_gc(config, unreadable_runner)
        self.assertEqual(res["skipped"], "unreadable_processes")
        self.assertFalse(any(call[0][0] == str(kache) for call in unreadable_runner.calls))

        # Emptying prior trash under `low` triggers kache gc even when nothing new was swept.
        leftover = alert.trash_dir(config) / "old-target"
        leftover.mkdir(parents=True)
        (leftover / "blob").write_bytes(b"data")
        trash_runner = FakeRunner()
        _, trash_failures, _ = alert.sweep(config, trash_runner, self.now, level="low")
        self.assertEqual(trash_failures, [])
        self.assertTrue(any(call[0] == [str(kache), "gc"] for call in trash_runner.calls))

        # Daily level neither prunes .build-cache nor runs kache gc.
        slot = self.make_slot("agent-board-daily", self.now - timedelta(hours=2))
        daily_runner = FakeRunner()
        swept_daily, daily_failures, _ = alert.sweep(config, daily_runner, self.now, level="daily")
        self.assertEqual(swept_daily, [])
        self.assertEqual(daily_failures, [])
        self.assertTrue(slot.exists())
        self.assertFalse(any(call[0][0] == str(kache) for call in daily_runner.calls))

        # sweep_note and run_sweep report build_cache items cleanly.
        note = alert.sweep_note([alert.Swept(str(slot), 5_000_000, None, "build_cache")])
        self.assertIn("1 agent-board build-cache slot", note)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = alert.run_sweep(config, FakeRunner(), self.now, dry_run=True)
        self.assertEqual(code, 0)
        payload = json.loads(out.getvalue())
        self.assertEqual([item["path"] for item in payload["build_cache"]], [str(slot)])


class FnmMultishellsSweepTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.now = datetime.now(timezone.utc) + timedelta(days=3)
        self.fnm_root = self.root / "fnm_multishells"
        self.fnm_root.mkdir()
        self.node_target = self.root / "fnm" / "node-versions" / "v24.22.1" / "installation"
        self.node_target.mkdir(parents=True)
        (self.node_target / "node").write_text("binary\n")
        self.config = replace(
            CONFIG,
            state_dir=self.root / "state",
            fnm_multishells=self.fnm_root,
            fnm_idle_hours=24.0,
            search_path="",
        )

    def tearDown(self):
        self.tmp.cleanup()

    def test_prunes_stale_dead_entries_while_keeping_active_recent_and_unrelated(self):
        # Dead stale symlink pointing to a real Node installation (target must remain intact).
        dead_link = self.fnm_root / "90001_1798000000001"
        dead_link.symlink_to(self.node_target)
        # Dangling dead stale symlink.
        dangling_link = self.fnm_root / "90002_1798000000002"
        dangling_link.symlink_to(self.root / "missing-node")
        # Dead stale directory entry.
        dead_dir = self.fnm_root / "90003_1798000000003"
        dead_dir.mkdir()
        (dead_dir / "marker").write_bytes(b"x" * 4096)
        # Prefix non-collision: 1234_1000 must still be pruned when 1234_10005 is active.
        prefix_dead = self.fnm_root / "1234_1000"
        prefix_dead.symlink_to(self.node_target)

        # Active long-lived shell referenced via FNM_MULTISHELL_PATH (old symlink, dead fnm PID).
        active_env = self.fnm_root / "90004_1798000000004"
        active_env.symlink_to(self.node_target)
        # Active shell referenced only via PATH=.../bin.
        active_path = self.fnm_root / "1234_10005"
        active_path.symlink_to(self.node_target)
        # Live PID entry (even without env mention).
        live_pid_link = self.fnm_root / f"{os.getpid()}_1798000000006"
        live_pid_link.symlink_to(self.node_target)
        # Recent symlink (<24h idle).
        recent_link = self.fnm_root / "90007_1798000000007"
        recent_link.symlink_to(self.node_target)
        recent_ts = (self.now - timedelta(hours=2)).timestamp()
        os.utime(recent_link, (recent_ts, recent_ts), follow_symlinks=False)
        # Unrelated file and folder.
        unrelated_file = self.fnm_root / "notes.txt"
        unrelated_file.write_text("keep\n")
        unrelated_dir = self.fnm_root / "custom-dir"
        unrelated_dir.mkdir()

        ps_env = (
            f"zsh FNM_MULTISHELL_PATH={active_env} HOME=/tmp\n"
            f"zsh PATH={active_path}/bin:/usr/bin\n"
        )
        # Open handle on shared node_target must NOT block pruning dead symlinks.
        lsof_out = f"p1\nn{self.node_target}/node\n"
        runner = FakeRunner(ps=ps_env, lsof=lsof_out)

        def fake_alive(pid: int) -> bool:
            return pid == os.getpid()

        expected = sorted([str(dead_link), str(dangling_link), str(dead_dir), str(prefix_dead)])
        with mock.patch.object(alert, "pid_is_alive", side_effect=fake_alive):
            dry = alert.sweep_fnm_multishells(self.config, runner, self.now, dry_run=True)
            self.assertEqual(sorted(item.path for item in dry), expected)
            self.assertTrue(all(item.kind == "fnm_multishell" and item.error is None for item in dry))
            self.assertTrue(dead_link.is_symlink() and dead_dir.is_dir())
            self.assertIn(["ps", "-axEww", "-o", "command="], [c[0] for c in runner.calls])

            swept = alert.sweep_fnm_multishells(self.config, runner, self.now, dry_run=False)
        self.assertEqual(sorted(item.path for item in swept), expected)
        self.assertTrue(all(item.error is None for item in swept))
        for gone in (dead_link, dangling_link, dead_dir, prefix_dead):
            self.assertFalse(gone.exists() or gone.is_symlink(), f"expected {gone} removed")
        for kept in (active_env, active_path, live_pid_link, recent_link, unrelated_file, unrelated_dir):
            self.assertTrue(kept.exists() or kept.is_symlink(), f"expected {kept} kept")
        # Shared Node installation target must be completely untouched.
        self.assertTrue((self.node_target / "node").is_file())

    def test_fails_closed_when_ps_or_lsof_unreadable_and_skips_open_dir(self):
        dead_link = self.fnm_root / "90010_1798000000010"
        dead_link.symlink_to(self.node_target)
        open_dir = self.fnm_root / "90011_1798000000011"
        open_dir.mkdir()
        (open_dir / "bin").write_text("x\n")

        with mock.patch.object(alert, "pid_is_alive", return_value=False):
            # Unreadable ps -> fail closed, remove nothing.
            self.assertEqual(
                alert.sweep_fnm_multishells(self.config, FakeRunner(ps_code=1), self.now, dry_run=False),
                [],
            )
            self.assertTrue(dead_link.is_symlink() and open_dir.is_dir())

            # Directory candidate present + unreadable lsof -> fail closed, remove nothing.
            self.assertEqual(
                alert.sweep_fnm_multishells(self.config, FakeRunner(lsof=""), self.now, dry_run=False),
                [],
            )
            self.assertTrue(dead_link.is_symlink() and open_dir.is_dir())

            # Open handle inside directory candidate keeps directory, while dead symlink is pruned.
            runner = FakeRunner(lsof=f"p1\nn{open_dir}/bin\n")
            swept = alert.sweep_fnm_multishells(self.config, runner, self.now, dry_run=False)
        self.assertEqual([item.path for item in swept], [str(dead_link)])
        self.assertFalse(dead_link.is_symlink())
        self.assertTrue(open_dir.is_dir())

    def test_preserves_idle_sip_shell_symlink_via_startup_window_while_pruning_same_day_dead(self):
        # Simulate macOS SIP stripping env vars from /bin/zsh and /bin/bash in `ps -axEww`:
        # neither shell's FNM_MULTISHELL_PATH appears in ps -axEww and both fnm subshell PIDs are dead.
        zsh_start = self.now - timedelta(days=1, hours=2)  # etime = 01-02:00:00 (>24h idle)
        bash_start = self.now - timedelta(days=1, hours=5, minutes=30)  # etime = 01-05:30:00

        def make_link(pid: int, ts_dt: datetime) -> Path:
            ts_ms = int(ts_dt.timestamp() * 1000)
            link = self.fnm_root / f"{pid}_{ts_ms}"
            link.symlink_to(self.node_target)
            old_ts = ts_dt.timestamp()
            os.utime(link, (old_ts, old_ts), follow_symlinks=False)
            return link

        # Active idle login -zsh: symlink created 0.4s after shell start (exact macOS fnm env behavior).
        zsh_active = make_link(62246, zsh_start + timedelta(milliseconds=400))
        # Active idle -zsh rounding edge: symlink timestamp 2s before estimated start (within -5s margin).
        zsh_rounding = make_link(62247, zsh_start - timedelta(seconds=2))
        # Active idle /bin/bash: slow rc took 45s before `eval "$(fnm env)"` (within +120s margin).
        bash_active = make_link(71002, bash_start + timedelta(seconds=45))

        # Unrelated dead symlinks from the SAME day outside the startup windows MUST still be pruned.
        dead_before_zsh = make_link(61900, zsh_start - timedelta(minutes=5))
        dead_after_zsh = make_link(62900, zsh_start + timedelta(minutes=3))
        dead_same_day = make_link(55000, self.now - timedelta(days=1, hours=10))

        # SIP-stripped ps -axEww output: zero FNM_MULTISHELL_PATH / PATH env vars for /bin/zsh or /bin/bash.
        ps_env = "/sbin/launchd\n-zsh\n/bin/bash\n"
        ps_shells = (
            "    1 15-04:29:00 /sbin/launchd\n"
            "62227 01-02:00:00 -zsh\n"
            "71000 01-05:30:00 /bin/bash\n"
            "90000 01-10:00:00 /System/Library/CoreServices/ReportCrash\n"
        )
        runner = FakeRunner(ps=ps_env, ps_shells=ps_shells)
        expected_pruned = sorted([str(dead_before_zsh), str(dead_after_zsh), str(dead_same_day)])

        with mock.patch.object(alert, "pid_is_alive", return_value=False):
            swept = alert.sweep_fnm_multishells(self.config, runner, self.now, dry_run=False)

        self.assertIn(["ps", "-axww", "-o", "pid=,etime=,comm="], [c[0] for c in runner.calls])
        self.assertEqual(sorted(item.path for item in swept), expected_pruned)
        self.assertTrue(all(item.error is None and item.kind == "fnm_multishell" for item in swept))
        for kept in (zsh_active, zsh_rounding, bash_active):
            self.assertTrue(kept.is_symlink(), f"expected active SIP shell symlink {kept} preserved")
        for gone in (dead_before_zsh, dead_after_zsh, dead_same_day):
            self.assertFalse(gone.exists() or gone.is_symlink(), f"expected dead symlink {gone} pruned")

    def test_fails_closed_when_shell_ps_unreadable_or_malformed(self):
        dead_link = self.fnm_root / "90020_1798000000020"
        dead_link.symlink_to(self.node_target)

        with mock.patch.object(alert, "pid_is_alive", return_value=False):
            # Non-zero exit from shell ps -> fail closed.
            self.assertEqual(
                alert.sweep_fnm_multishells(
                    self.config, FakeRunner(ps_shells_code=1), self.now, dry_run=False
                ),
                [],
            )
            # Empty or unparseable output -> fail closed.
            self.assertEqual(
                alert.sweep_fnm_multishells(
                    self.config, FakeRunner(ps_shells="not a process table\n"), self.now, dry_run=False
                ),
                [],
            )
            # Live shell row with unparseable etime -> fail closed.
            self.assertEqual(
                alert.sweep_fnm_multishells(
                    self.config,
                    FakeRunner(ps_shells="    1 10-00:00:00 /sbin/launchd\n62227 ?? -zsh\n"),
                    self.now,
                    dry_run=False,
                ),
                [],
            )
        self.assertTrue(dead_link.is_symlink())

    def test_parse_ps_etime_and_timestamp_units(self):
        self.assertEqual(alert.parse_ps_etime("00:17"), 17)
        self.assertEqual(alert.parse_ps_etime("22:15:51"), 22 * 3600 + 15 * 60 + 51)
        self.assertEqual(alert.parse_ps_etime("01-00:43:45"), 86400 + 43 * 60 + 45)
        self.assertIsNone(alert.parse_ps_etime("15-29:00"))
        self.assertIsNone(alert.parse_ps_etime("-"))
        self.assertIsNone(alert.parse_ps_etime(""))

        self.assertAlmostEqual(alert._fnm_entry_timestamp_seconds(1798543284381), 1798543284.381)
        self.assertAlmostEqual(alert._fnm_entry_timestamp_seconds(1798543284), 1798543284.0)
        self.assertAlmostEqual(alert._fnm_entry_timestamp_seconds(1798543284381000), 1798543284.381)
        self.assertAlmostEqual(alert._fnm_entry_timestamp_seconds(1798543284381000000), 1798543284.381)
        self.assertIsNone(alert._fnm_entry_timestamp_seconds(1000))

    def test_daily_advances_now_for_fnm_shell_etime_after_slow_earlier_steps(self):
        # Earlier daily steps take 5 minutes (300s) before sweep_fnm_multishells runs.
        # Live -zsh started 26h before daily start, so at +300s its ps etime is 01-02:05:00.
        zsh_start = self.now - timedelta(days=1, hours=2)
        ts_ms = int((zsh_start + timedelta(seconds=1)).timestamp() * 1000)
        active_link = self.fnm_root / f"62246_{ts_ms}"
        active_link.symlink_to(self.node_target)
        old_ts = zsh_start.timestamp()
        os.utime(active_link, (old_ts, old_ts), follow_symlinks=False)

        dead_ts = int((zsh_start - timedelta(hours=2)).timestamp() * 1000)
        dead_link = self.fnm_root / f"60000_{dead_ts}"
        dead_link.symlink_to(self.node_target)
        os.utime(dead_link, (old_ts - 7200, old_ts - 7200), follow_symlinks=False)

        now_clock = [1000.0]

        def fake_clock() -> float:
            return now_clock[0]

        def slow_sweep(*_args, **_kwargs):
            now_clock[0] += 300.0  # 5 minutes elapsed before fnm sweep runs
            return [], [], None

        runner = FakeRunner(
            ps="/sbin/launchd\n-zsh\n",
            ps_shells="    1 15-04:29:00 /sbin/launchd\n62227 01-02:05:00 -zsh\n",
        )
        cfg = replace(
            self.config,
            sweep_minutes=alert.DEFAULT_DAILY_SWEEP_MINUTES,
            prune_worktrees=False,
            prune_branches=False,
            playwright_cache=None,
            bun_cache=None,
            sai_storage_dir=None,
            search_path="",
        )
        out = io.StringIO()
        with mock.patch.object(alert, "sweep", side_effect=slow_sweep), \
                mock.patch.object(alert, "pid_is_alive", return_value=False), \
                contextlib.redirect_stdout(out):
            rc = alert.run_daily(cfg, runner, self.now, dry_run=False, clock=fake_clock)
        self.assertEqual(rc, 0)
        payload = json.loads(out.getvalue())
        self.assertEqual([item["path"] for item in payload["fnm_multishells"]], [str(dead_link)])
        self.assertTrue(active_link.is_symlink())
        self.assertFalse(dead_link.is_symlink())


class SaiStorageBackupSweepTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.now = datetime.now(timezone.utc) + timedelta(days=3)
        self.sai_dir = self.root / "Sai Storage"
        self.sai_dir.mkdir()
        self.config = replace(
            CONFIG,
            state_dir=self.root / "state",
            sai_storage_dir=self.sai_dir,
            sai_backup_keep=3,
            sai_backup_idle_hours=24.0,
            search_path="",
        )

    def tearDown(self):
        self.tmp.cleanup()

    def make_backup(self, name: str, age_hours: float | None = None) -> Path:
        folder = self.sai_dir / name
        folder.mkdir()
        (folder / "storage.yml").write_bytes(b"y" * 4096)
        if age_hours is not None:
            ts = (self.now - timedelta(hours=age_hours)).timestamp()
            os.utime(folder / "storage.yml", (ts, ts))
            os.utime(folder, (ts, ts))
        return folder

    def test_keeps_newest_n_and_protects_files_symlinks_non_backup_dirs_and_recent(self):
        b1 = self.make_backup("backup-20261107T050017Z")
        b2 = self.make_backup("backup-20261127T165947Z-vps355")
        b3 = self.make_backup("backup-20261222-vps-380")
        b4 = self.make_backup("backup-20261224-vps472")
        b5 = self.make_backup("backup-20261226-vps529")
        b6 = self.make_backup("backup-20261230-vps597")
        # Regular files starting with backup- MUST never be touched.
        secret_pw = self.sai_dir / "backup-password"
        secret_pw.write_text("secret\n")
        excludes = self.sai_dir / "backup-excludes.txt"
        excludes.write_text("*.tmp\n")
        paths = self.sai_dir / "backup-paths.txt"
        paths.write_text("/data\n")
        # Symlink matching backup-* MUST never be touched.
        link_backup = self.sai_dir / "backup-20261001-symlink"
        link_backup.symlink_to(b6)
        # Non-backup directories MUST never be touched.
        replicas = self.sai_dir / "replicas"
        replicas.mkdir()
        (replicas / "pack").write_bytes(b"r" * 4096)

        # Dry run previews the 3 oldest without deleting.
        dry = alert.sweep_sai_storage_backups(self.config, FakeRunner(), self.now, dry_run=True)
        self.assertEqual(
            [(item.path, item.kind, item.error) for item in dry],
            [(str(b1), "sai_storage_backup", None), (str(b2), "sai_storage_backup", None), (str(b3), "sai_storage_backup", None)],
        )
        self.assertTrue(b1.is_dir() and b2.is_dir() and b3.is_dir())

        # Make b3 recent (<24h idle): only b1 and b2 should be removed.
        recent_ts = (self.now - timedelta(hours=2)).timestamp()
        os.utime(b3 / "storage.yml", (recent_ts, recent_ts))
        swept = alert.sweep_sai_storage_backups(self.config, FakeRunner(), self.now, dry_run=False)
        self.assertEqual([item.path for item in swept], [str(b1), str(b2)])
        self.assertFalse(b1.exists() or b2.exists())
        for kept in (b3, b4, b5, b6, secret_pw, excludes, paths, link_backup, replicas):
            self.assertTrue(kept.exists() or kept.is_symlink(), f"expected {kept} kept")

        # When count <= keep, removes nothing and makes zero process/lsof calls.
        b3_old_ts = (self.now - timedelta(days=5)).timestamp()
        os.utime(b3 / "storage.yml", (b3_old_ts, b3_old_ts))
        os.utime(b3, (b3_old_ts, b3_old_ts))
        # Now 4 remain (b3..b6), keep=4 -> nothing to do.
        runner_noop = FakeRunner()
        self.assertEqual(
            alert.sweep_sai_storage_backups(replace(self.config, sai_backup_keep=4), runner_noop, self.now, dry_run=False),
            [],
        )
        self.assertEqual(runner_noop.calls, [])

    def test_fails_closed_and_skips_in_use_backup_dirs(self):
        b1 = self.make_backup("backup-20261101-old1")
        b2 = self.make_backup("backup-20261102-old2")
        b3 = self.make_backup("backup-20261201-keep1")
        b4 = self.make_backup("backup-20261202-keep2")
        cfg = replace(self.config, sai_backup_keep=2)

        # Unreadable ps or lsof -> fail closed.
        self.assertEqual(alert.sweep_sai_storage_backups(cfg, FakeRunner(ps_code=1), self.now, dry_run=False), [])
        self.assertEqual(alert.sweep_sai_storage_backups(cfg, FakeRunner(lsof=""), self.now, dry_run=False), [])
        self.assertTrue(b1.is_dir() and b2.is_dir())

        # b1 open via lsof, b2 mentioned in ps -> both kept.
        busy = FakeRunner(ps=f"cp {b2}/storage.yml /tmp/x\n", lsof=f"p1\nn{b1}/storage.yml\n")
        self.assertEqual(alert.sweep_sai_storage_backups(cfg, busy, self.now, dry_run=False), [])
        self.assertTrue(b1.is_dir() and b2.is_dir() and b3.is_dir() and b4.is_dir())

    def test_daily_cli_runs_fnm_and_sai_backup_pruning_and_honors_disable_flags(self):
        fnm_dir = self.root / "fnm_multishells"
        fnm_dir.mkdir()
        dead_link = fnm_dir / "90099_1798000000099"
        dead_link.symlink_to(self.root / "node-install")
        b1 = self.make_backup("backup-20261101-old")
        b2 = self.make_backup("backup-20261201-mid")
        b3 = self.make_backup("backup-20261230-new")

        base_args = [
            "daily",
            "--state-dir", str(self.root / "state"),
            "--no-board",
            "--no-notify",
            "--no-sweep",
            "--no-worktree-prune",
            "--no-branch-prune",
            "--playwright-cache", str(self.root / "no-pw"),
            "--bun-cache", str(self.root / "no-bun"),
            "--fnm-multishells", str(fnm_dir),
            "--sai-storage-dir", str(self.sai_dir),
            "--sai-backup-keep", "2",
            "--no-orca-updater-prune",
        ]
        # Disable flags skip both steps cleanly.
        out_disabled = io.StringIO()
        with mock.patch.dict(os.environ, {"HOME": str(self.root)}), \
                mock.patch.object(alert, "pid_is_alive", return_value=False), \
                mock.patch.object(alert, "DAILY_SEARCH_PATH", ""), \
                contextlib.redirect_stdout(out_disabled):
            rc = alert.main(base_args + ["--no-fnm-prune", "--no-sai-backup-prune"], run=FakeRunner(), now=self.now)
        self.assertEqual(rc, 0)
        parsed_disabled = json.loads(out_disabled.getvalue())
        self.assertEqual(parsed_disabled["fnm_multishells"], [])
        self.assertEqual(parsed_disabled["sai_storage_backups"], [])
        self.assertTrue(dead_link.is_symlink() and b1.is_dir())

        # Enabled daily run prunes both and records them in summary + events.jsonl.
        out_enabled = io.StringIO()
        with mock.patch.dict(os.environ, {"HOME": str(self.root)}), \
                mock.patch.object(alert, "pid_is_alive", return_value=False), \
                mock.patch.object(alert, "DAILY_SEARCH_PATH", ""), \
                contextlib.redirect_stdout(out_enabled):
            rc = alert.main(base_args, run=FakeRunner(), now=self.now)
        self.assertEqual(rc, 0)
        parsed = json.loads(out_enabled.getvalue())
        self.assertEqual([item["path"] for item in parsed["fnm_multishells"]], [str(dead_link)])
        self.assertEqual([item["path"] for item in parsed["sai_storage_backups"]], [str(b1)])
        self.assertFalse(dead_link.is_symlink())
        self.assertFalse(b1.exists())
        self.assertTrue(b2.is_dir() and b3.is_dir())
        events = [json.loads(line) for line in (self.root / "state" / "events.jsonl").read_text().splitlines()]
        self.assertIn(str(dead_link), events[-1]["removed"])
        self.assertIn(str(b1), events[-1]["removed"])


class SweepOrcaUpdaterCacheTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name).resolve()
        self.cache_dir = self.root / "orca-updater"
        self.cache_dir.mkdir()
        self.app_dir = self.root / "Orca.app"
        (self.app_dir / "Contents").mkdir(parents=True)
        # Future reference clock so freshly created files' st_ctime <= cutoff.
        self.now = datetime.now(timezone.utc) + timedelta(days=30)
        self.config = alert.Config(
            state_dir=self.root / "state",
            orca_updater_cache=self.cache_dir,
            orca_app=self.app_dir,
            orca_updater_idle_hours=1.0,
            orca_updater_abandoned_days=7.0,
        )

    def tearDown(self):
        self.temp.cleanup()

    def write_installed_version(self, version: str):
        plist_bytes = plistlib.dumps({"CFBundleShortVersionString": version})
        (self.app_dir / "Contents" / "Info.plist").write_bytes(plist_bytes)

    def populate_cache(self, cached_version: str, *, age_hours: float = 3.0):
        pending = self.cache_dir / "pending"
        pending.mkdir(exist_ok=True)
        info = pending / "update-info.json"
        info.write_text(json.dumps({"fileName": f"Orca-{cached_version}-arm64-mac.zip"}))
        pending_zip = pending / f"Orca-{cached_version}-arm64-mac.zip"
        pending_zip.write_bytes(b"z" * 4096)
        root_zip = self.cache_dir / "update.zip"
        root_zip.write_bytes(b"u" * 4096)
        ts = (self.now - timedelta(hours=age_hours)).timestamp()
        for p in (info, pending_zip, pending, root_zip, self.cache_dir):
            os.utime(p, (ts, ts))
        return root_zip, pending

    def test_sweeps_already_installed_version_and_preserves_newer_pending_update(self):
        self.write_installed_version("1.4.329")
        root_zip, pending = self.populate_cache("1.4.329", age_hours=3.0)

        dry = alert.sweep_orca_updater_cache(self.config, FakeRunner(), self.now, dry_run=True)
        self.assertEqual(len(dry), 2)
        self.assertTrue(all(item.kind == "orca_updater" and item.error is None for item in dry))
        self.assertTrue(root_zip.exists() and pending.is_dir())

        swept = alert.sweep_orca_updater_cache(self.config, FakeRunner(), self.now, dry_run=False)
        self.assertEqual(len(swept), 2)
        self.assertFalse(root_zip.exists() or pending.exists())

        # Newer pending update (<7d idle) must be preserved.
        root_zip2, pending2 = self.populate_cache("1.4.330", age_hours=3.0)
        self.assertEqual(alert.sweep_orca_updater_cache(self.config, FakeRunner(), self.now, dry_run=False), [])
        self.assertTrue(root_zip2.exists() and pending2.is_dir())

        # Prerelease installed (1.4.329-beta.1) must preserve stable 1.4.329 update.
        self.write_installed_version("1.4.329-beta.1")
        alert.shutil.rmtree(pending2)
        root_zip2.unlink()
        root_zip_rel, pending_rel = self.populate_cache("1.4.329", age_hours=3.0)
        self.assertEqual(alert.sweep_orca_updater_cache(self.config, FakeRunner(), self.now, dry_run=False), [])
        self.assertTrue(root_zip_rel.exists() and pending_rel.is_dir())

        # Paused newer .blockmap in pending/ alongside older installed zip must preserve cache.
        self.write_installed_version("1.4.329")
        newer_bm = pending_rel / "Orca-1.4.330-arm64-mac.zip.blockmap"
        newer_bm.write_bytes(b"b" * 256)
        ts = (self.now - timedelta(hours=3)).timestamp()
        os.utime(newer_bm, (ts, ts))
        os.utime(pending_rel, (ts, ts))
        self.assertEqual(alert.sweep_orca_updater_cache(self.config, FakeRunner(), self.now, dry_run=False), [])
        self.assertTrue(newer_bm.exists())

        # Abandoned newer download (>=7d idle) IS swept.
        old_ts = (self.now - timedelta(days=8)).timestamp()
        for p in (
            pending_rel / "update-info.json",
            pending_rel / "Orca-1.4.329-arm64-mac.zip",
            newer_bm,
            pending_rel,
            root_zip_rel,
            self.cache_dir,
        ):
            os.utime(p, (old_ts, old_ts))
        swept_old = alert.sweep_orca_updater_cache(self.config, FakeRunner(), self.now, dry_run=False)
        self.assertEqual(len(swept_old), 2)
        self.assertFalse(root_zip_rel.exists() or pending_rel.exists())

    def test_refreshes_lsof_between_entries_and_stops_if_cache_becomes_busy(self):
        self.write_installed_version("1.4.329")
        root_zip, pending = self.populate_cache("1.4.329", age_hours=3.0)
        ticks = iter([0.0, 100.0, 100.0])
        lsof_calls = {"n": 0}

        def dynamic_runner(args, input_text):
            if args[0] == "lsof" and "-d" not in args:
                lsof_calls["n"] += 1
                if lsof_calls["n"] == 1:
                    return subprocess.CompletedProcess(args, 0, "p1\nn/\n", "")
                return subprocess.CompletedProcess(args, 0, f"p2\nn{root_zip}\n", "")
            return FakeRunner()(args, input_text)

        swept = alert.sweep_orca_updater_cache(
            self.config, dynamic_runner, self.now, dry_run=False, clock=lambda: next(ticks)
        )
        # First entry (pending) removed; second entry (update.zip) kept because refreshed lsof saw it open.
        self.assertEqual(len(swept), 1)
        self.assertFalse(pending.exists())
        self.assertTrue(root_zip.exists())

    def test_python_fallback_cockpit_paths_matches_orca_retention_roots(self):
        fb = alert._cockpit_paths.default_fallback_registry()
        self.assertTrue(fb["core"]["retention"]["lsof_guard"])
        self.assertEqual(
            fb["core"]["retention"]["roots"],
            [{"path": "~/.gemini/antigravity-cli/brain", "kind": "brain", "max_age_days": 30}],
        )
        orca = next(c for c in fb["cockpits"] if c["id"] == "orca")
        self.assertTrue(orca["retention"]["lsof_guard"])
        self.assertEqual(
            orca["retention"]["roots"],
            [
                {"path": "~/orca/workspaces", "kind": "worktrees", "idle_hours": 48},
                {"path": "~/Library/Application Support/orca/agent-session-attachments", "kind": "attachments", "max_age_days": 30},
                {"path": "~/Library/Application Support/orca/chat-scratch", "kind": "scratch", "max_age_days": 14},
            ],
        )

    def test_skips_recent_activity_and_fails_closed_on_open_handles(self):
        self.write_installed_version("1.4.329")
        root_zip, pending = self.populate_cache("1.4.329", age_hours=0.25)
        self.assertEqual(alert.sweep_orca_updater_cache(self.config, FakeRunner(), self.now, dry_run=False), [])
        self.assertTrue(root_zip.exists())

        # Make idle > 1h, but lsof reports open file or ps/lsof fails -> fail closed.
        ts = (self.now - timedelta(hours=3)).timestamp()
        for p in (pending / "update-info.json", pending / "Orca-1.4.329-arm64-mac.zip", pending, root_zip, self.cache_dir):
            os.utime(p, (ts, ts))
        self.assertEqual(alert.sweep_orca_updater_cache(self.config, FakeRunner(ps_code=1), self.now, dry_run=False), [])
        self.assertEqual(alert.sweep_orca_updater_cache(self.config, FakeRunner(lsof=""), self.now, dry_run=False), [])
        busy = FakeRunner(lsof=f"p1\nn{root_zip}\n")
        self.assertEqual(alert.sweep_orca_updater_cache(self.config, busy, self.now, dry_run=False), [])
        self.assertTrue(root_zip.exists())

    def test_daily_cli_runs_orca_updater_cleanup_and_honors_disable_flag(self):
        self.write_installed_version("1.4.329")
        root_zip, pending = self.populate_cache("1.4.329", age_hours=3.0)
        empty_registry = self.root / "cockpit-paths.toml"
        empty_registry.write_text("schema_version = 1\ncockpits = []\n[core]\nworktree_roots = []\n", encoding="utf-8")
        base_args = [
            "daily",
            "--state-dir", str(self.root / "state"),
            "--cockpit-paths", str(empty_registry),
            "--no-board",
            "--no-notify",
            "--no-sweep",
            "--no-worktree-prune",
            "--no-branch-prune",
            "--no-fnm-prune",
            "--no-sai-backup-prune",
            "--playwright-cache", str(self.root / "no-pw"),
            "--bun-cache", str(self.root / "no-bun"),
            "--orca-updater-cache", str(self.cache_dir),
            "--orca-app", str(self.app_dir),
        ]
        out_disabled = io.StringIO()
        with mock.patch.dict(os.environ, {"HOME": str(self.root)}), \
                mock.patch.object(alert, "DAILY_SEARCH_PATH", ""), \
                contextlib.redirect_stdout(out_disabled):
            rc = alert.main(base_args + ["--no-orca-updater-prune"], run=FakeRunner(), now=self.now)
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(out_disabled.getvalue())["orca_updater"], [])
        self.assertTrue(root_zip.exists())

        out_enabled = io.StringIO()
        with mock.patch.dict(os.environ, {"HOME": str(self.root)}), \
                mock.patch.object(alert, "DAILY_SEARCH_PATH", ""), \
                contextlib.redirect_stdout(out_enabled):
            rc = alert.main(base_args, run=FakeRunner(), now=self.now)
        self.assertEqual(rc, 0)
        parsed = json.loads(out_enabled.getvalue())
        self.assertEqual(len(parsed["orca_updater"]), 2)
        self.assertFalse(root_zip.exists() or pending.exists())


if __name__ == "__main__":
    unittest.main()
