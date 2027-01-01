from __future__ import annotations

import contextlib
import io
import ipaddress
import json
import plistlib
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import orca_host as oh


def _write_profile_db(db_path: Path, settings: dict) -> None:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(db_path)
    try:
        con.execute(
            """
            CREATE TABLE IF NOT EXISTS profile_state_documents (
                domain TEXT PRIMARY KEY NOT NULL,
                payload TEXT NOT NULL,
                domain_version INTEGER NOT NULL,
                revision INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                content_hash TEXT NOT NULL
            )
            """
        )
        con.execute(
            "INSERT OR REPLACE INTO profile_state_documents VALUES (?, ?, 1, 1, 1, 'hash')",
            ("settings", json.dumps(settings)),
        )
        con.commit()
    finally:
        con.close()


def _compliant_settings() -> dict:
    return {
        "agentStatusHooksEnabled": False,
        "defaultTuiAgent": "antigravity",
        "disabledTuiAgents": list(oh.REQUIRED_DISABLED_TUI_AGENTS),
        "botsEnabled": False,
        "antigravityServerAutoUpdateEnabled": False,
        "refreshLocalBaseRefOnWorktreeCreate": True,
        "keepComputerAwakeWhileAgentsRun": True,
        "deleteAgentTranscriptsWithWorkspace": False,
        "deleteChatHistoryWithWorkspace": False,
        "deleteOrcaChatsWithWorkspace": False,
        "telemetry": {"optedIn": False},
        "automaticAccountSwitching": False,
    }


class TestOrcaHost(unittest.TestCase):
    def test_tracked_plist_template_passes_xml_plistlib_and_invariants(self) -> None:
        raw = oh.TEMPLATE_PATH.read_bytes()
        parsed = oh.validate_plist_bytes(raw, require_macos_tools=(sys.platform == "darwin"))
        self.assertEqual(oh.check_serve_plist_invariants(parsed, allow_placeholders=True), [])
        self.assertEqual(parsed["ProgramArguments"][:3], ["/bin/bash", oh.DEFAULT_ORCA_BIN, "serve"])
        self.assertNotIn("--grant-desktop-control", parsed["ProgramArguments"])
        self.assertEqual(parsed["EnvironmentVariables"]["ORCA_SERVE_RUNTIME"], "orcad")
        self.assertGreaterEqual(parsed["ExitTimeOut"], oh.MIN_EXIT_TIMEOUT_SECONDS)
        self.assertIs(parsed["AbandonProcessGroup"], False)

    def test_plist_invariants_reject_direct_app_bundle_exec_and_accept_bash_or_wrapper(self) -> None:
        base = oh.validate_plist_bytes(oh.TEMPLATE_PATH.read_bytes(), require_macos_tools=False)
        tail = base["ProgramArguments"][2:]  # ["serve", "--port", ...]

        for direct_app_path in (
            oh.DEFAULT_ORCA_BIN,
            "/Users/example/Applications/Orca Canary.app/Contents/Resources/bin/orca",
            "/Applications/Orca.APP/Contents/Resources/bin/orca",
        ):
            with self.subTest(direct_app_path=direct_app_path):
                direct = dict(base, ProgramArguments=[direct_app_path, *tail])
                errs = oh.check_serve_plist_invariants(direct, allow_placeholders=True)
                self.assertTrue(
                    any("ProgramArguments[0]" in e and ".app" in e for e in errs),
                    msg=errs,
                )

        # Malformed bash invocation without target script path is rejected.
        bad_bash = dict(base, ProgramArguments=["/bin/bash", *tail])
        errs_bash = oh.check_serve_plist_invariants(bad_bash, allow_placeholders=True)
        self.assertTrue(any("bash" in e for e in errs_bash), msg=errs_bash)

        # Empty ProgramArguments is rejected.
        empty_args = dict(base, ProgramArguments=[])
        errs_empty = oh.check_serve_plist_invariants(empty_args, allow_placeholders=True)
        self.assertTrue(any("non-empty executable" in e for e in errs_empty), msg=errs_empty)

        # /bin/bash + .app script and non-.app wrapper paths are accepted.
        for valid_argv in (
            ["/bin/bash", oh.DEFAULT_ORCA_BIN, *tail],
            ["/bin/bash", "/Users/example/Applications/Orca Canary.app/Contents/Resources/bin/orca", *tail],
            ["/Users/example/.local/bin/orca", *tail],
            ["/Users/example/.config/orca/bin/orca", *tail],
        ):
            with self.subTest(valid_argv=valid_argv[:2]):
                candidate = dict(base, ProgramArguments=valid_argv)
                self.assertEqual(oh.check_serve_plist_invariants(candidate, allow_placeholders=True), [])

    def test_plist_invariants_reject_missing_or_short_exit_timeout_and_abandon_pg(self) -> None:
        base = oh.validate_plist_bytes(oh.TEMPLATE_PATH.read_bytes(), require_macos_tools=False)

        no_timeout = dict(base)
        no_timeout.pop("ExitTimeOut")
        errs = oh.check_serve_plist_invariants(no_timeout, allow_placeholders=True)
        self.assertTrue(any("ExitTimeOut" in e for e in errs), msg=errs)

        short_timeout = dict(base, ExitTimeOut=5)
        errs_short = oh.check_serve_plist_invariants(short_timeout, allow_placeholders=True)
        self.assertTrue(any("ExitTimeOut" in e for e in errs_short), msg=errs_short)

        bool_timeout = dict(base, ExitTimeOut=True)
        errs_bool = oh.check_serve_plist_invariants(bool_timeout, allow_placeholders=True)
        self.assertTrue(any("ExitTimeOut" in e for e in errs_bool), msg=errs_bool)

        abandon_true = dict(base, AbandonProcessGroup=True)
        errs_abandon = oh.check_serve_plist_invariants(abandon_true, allow_placeholders=True)
        self.assertTrue(any("AbandonProcessGroup" in e for e in errs_abandon), msg=errs_abandon)

        abandon_missing = dict(base)
        abandon_missing.pop("AbandonProcessGroup")
        errs_missing = oh.check_serve_plist_invariants(abandon_missing, allow_placeholders=True)
        self.assertTrue(any("AbandonProcessGroup" in e for e in errs_missing), msg=errs_missing)

    def test_validate_plist_rejects_trailing_shell_lines_after_closing_tag(self) -> None:
        raw = oh.TEMPLATE_PATH.read_bytes() + b"\nplutil -lint ~/Library/LaunchAgents/com.syz51.orca.serve.plist\n"
        with self.assertRaises(oh.OrcaHostError) as ctx:
            oh.validate_plist_bytes(raw)
        self.assertIn("</plist>", str(ctx.exception))

    def test_render_serve_plist_substitutes_values_and_refuses_public_binds(self) -> None:
        # Construct synthetic RFC 6598 CGNAT (Tailscale) address dynamically to avoid
        # embedding literal private/Tailscale IPv4 strings in tracked source.
        ts_cgnat_bind = str(ipaddress.IPv4Address(0x64400000 | 0x0001002A))
        with tempfile.TemporaryDirectory() as tmp:
            fake_home = Path(tmp) / "home"
            for valid_bind in (ts_cgnat_bind, "127.0.0.1", "fd7a:115c:a1e0::1"):
                with self.subTest(valid_bind=valid_bind):
                    rendered = oh.render_serve_plist(bind=valid_bind, port=6768, home=fake_home)
                    parsed = oh.validate_plist_bytes(rendered, require_macos_tools=(sys.platform == "darwin"))
                    self.assertEqual(oh.check_serve_plist_invariants(parsed, allow_placeholders=False), [])
                    self.assertEqual(parsed["ProgramArguments"][:3], ["/bin/bash", oh.DEFAULT_ORCA_BIN, "serve"])
                    self.assertEqual(parsed["EnvironmentVariables"]["HOME"], str(fake_home))
                    self.assertEqual(parsed["EnvironmentVariables"]["ORCA_SERVE_RUNTIME"], "orcad")
                    self.assertIn(valid_bind, parsed["ProgramArguments"])
                    self.assertNotIn("__HOME__", rendered.decode("utf-8"))
                    self.assertNotIn("__TAILSCALE_IP__", rendered.decode("utf-8"))

        for bad_bind in (
            "0.0.0.0",
            "::",
            "8.8.8.8",
            "100.63.255.255",
            "100.128.0.1",
            "255.255.255.255",
            "240.0.0.1",
            "__TAILSCALE_IP__",
            "not-an-ip",
            "",
        ):
            with self.subTest(bad_bind=bad_bind):
                with self.assertRaises(oh.OrcaHostError):
                    oh.render_serve_plist(bind=bad_bind)

    def test_render_serve_plist_wraps_app_paths_and_preserves_non_app_wrappers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            fake_home = root / "home"

            # Nonexistent custom .app path is still wrapped via /bin/bash (portable across Linux CI & macOS).
            custom_app_bin = "/Users/example/Applications/Orca Canary.app/Contents/Resources/bin/orca"
            parsed_app = oh.validate_plist_bytes(
                oh.render_serve_plist(bind="127.0.0.1", home=fake_home, orca_bin=custom_app_bin),
                require_macos_tools=False,
            )
            self.assertEqual(parsed_app["ProgramArguments"][:3], ["/bin/bash", custom_app_bin, "serve"])
            self.assertEqual(oh.check_serve_plist_invariants(parsed_app, allow_placeholders=False), [])

            # Non-.app symlink resolving to a .app bash script is unwrapped via /bin/bash.
            app_script = root / "Orca.app" / "Contents" / "Resources" / "bin" / "orca"
            app_script.parent.mkdir(parents=True)
            app_script.write_text("#!/usr/bin/env bash\necho ok\n", encoding="utf-8")
            app_script.chmod(0o755)
            legacy_link = root / "legacy-orca"
            legacy_link.symlink_to(app_script)
            parsed_legacy = oh.validate_plist_bytes(
                oh.render_serve_plist(bind="127.0.0.1", home=fake_home, orca_bin=str(legacy_link)),
                require_macos_tools=False,
            )
            self.assertEqual(parsed_legacy["ProgramArguments"][:3], ["/bin/bash", str(app_script.resolve()), "serve"])

            # Non-.app wrapper paths (including symlink to orca/bin/orca) remain direct.
            wrapper_link = root / "wrapper-orca"
            wrapper_link.symlink_to(oh.DEFAULT_CLI_WRAPPER_PATH)
            for wrapper in (str(wrapper_link), "/Users/example/.local/bin/orca"):
                with self.subTest(wrapper=wrapper):
                    parsed_wrapper = oh.validate_plist_bytes(
                        oh.render_serve_plist(bind="127.0.0.1", home=fake_home, orca_bin=wrapper),
                        require_macos_tools=False,
                    )
                    self.assertEqual(parsed_wrapper["ProgramArguments"][:2], [wrapper, "serve"])
                    self.assertEqual(oh.check_serve_plist_invariants(parsed_wrapper, allow_placeholders=False), [])

    def test_install_serve_writes_atomically_and_leaves_t3_plist_untouched(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_home = Path(tmp) / "home"
            launch_dir = fake_home / "Library" / "LaunchAgents"
            launch_dir.mkdir(parents=True)
            t3_plist = launch_dir / "com.syz51.t3code.desktop.plist"
            t3_plist.write_text("keep-me\n", encoding="utf-8")

            res = oh.install_serve_plist(
                bind="127.0.0.1",
                home=fake_home,
                dry_run=False,
                load=False,
                require_macos_tools=(sys.platform == "darwin"),
            )
            self.assertTrue(res["ok"])
            out_path = Path(res["path"])
            self.assertTrue(out_path.exists())
            parsed = oh.validate_plist_bytes(out_path.read_bytes(), require_macos_tools=(sys.platform == "darwin"))
            self.assertEqual(oh.check_serve_plist_invariants(parsed, allow_placeholders=False), [])
            self.assertEqual(t3_plist.read_text(encoding="utf-8"), "keep-me\n")

    def test_disable_hooks_runs_default_and_sidecar_when_present(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_home = Path(tmp) / "home"
            sidecar_dir = oh.sidecar_data_dir(fake_home)
            sidecar_dir.mkdir(parents=True)

            calls: list[tuple[list[str], str | None]] = []

            def fake_runner(cmd, *, env=None, timeout=30.0):
                calls.append((list(cmd), (env or {}).get("ORCA_USER_DATA_PATH")))
                return subprocess.CompletedProcess(cmd, 0, stdout="ok", stderr="")

            results = oh.disable_hooks(home=fake_home, orca_bin="/fake/orca", runner=fake_runner)
            self.assertEqual([r["profile"] for r in results], ["default", "browser-sidecar-profile"])
            self.assertEqual(
                calls,
                [
                    (["/fake/orca", "agent", "hooks", "off"], None),
                    (["/fake/orca", "agent", "hooks", "off"], str(sidecar_dir)),
                ],
            )

    def test_check_settings_and_hooks_pass_when_compliant_and_catch_regressions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_home = Path(tmp) / "home"
            _write_profile_db(oh.default_profile_db(fake_home), _compliant_settings())
            _write_profile_db(oh.sidecar_profile_db(fake_home), {"agentStatusHooksEnabled": False})
            hooks_path = oh.default_hooks_json(fake_home)
            hooks_path.parent.mkdir(parents=True, exist_ok=True)
            hooks_path.write_text(json.dumps({"hooks": {"PreToolUse": []}}), encoding="utf-8")

            report = oh.check_settings_parity(
                home=fake_home,
                managed_prefs_path=Path(tmp) / "absent.plist",
                hooks_json_path=hooks_path,
            )
            self.assertTrue(report["ok"], msg=report["violations"])

            # Sidecar hook regression + hooks.json injection + .bak file
            _write_profile_db(oh.sidecar_profile_db(fake_home), {"agentStatusHooksEnabled": True})
            hooks_path.write_text(json.dumps({"hooks": {"orca-status": {"command": "/u/.orca/agent-hooks/x.sh"}}}), encoding="utf-8")
            hooks_path.with_name("hooks.json.bak").write_text("{}", encoding="utf-8")
            bad_hooks = oh.check_hooks_state(home=fake_home, hooks_json_path=hooks_path)
            self.assertFalse(bad_hooks["ok"])
            joined = "\n".join(bad_hooks["violations"])
            self.assertIn("browser-sidecar-profile", joined)
            self.assertIn("orca-status", joined)
            self.assertIn("hooks.json.bak", joined)

            # Reset hooks, break settings parity
            _write_profile_db(oh.sidecar_profile_db(fake_home), {"agentStatusHooksEnabled": False})
            hooks_path.write_text(json.dumps({"hooks": {}}), encoding="utf-8")
            hooks_path.with_name("hooks.json.bak").unlink()

            bad_cfg = _compliant_settings()
            bad_cfg["botsEnabled"] = True
            bad_cfg["automaticAccountSwitching"] = True
            bad_cfg["deleteChatHistoryWithWorkspace"] = True
            bad_cfg["telemetry"] = {"optedIn": True}
            bad_cfg["disabledTuiAgents"] = ["claude"]
            _write_profile_db(oh.default_profile_db(fake_home), bad_cfg)

            bad_report = oh.check_settings_parity(
                home=fake_home,
                managed_prefs_path=Path(tmp) / "absent.plist",
                hooks_json_path=hooks_path,
            )
            self.assertFalse(bad_report["ok"])
            bad_text = "\n".join(bad_report["violations"])
            self.assertIn("botsEnabled", bad_text)
            self.assertIn("automaticAccountSwitching", bad_text)
            self.assertIn("deleteChatHistoryWithWorkspace", bad_text)
            self.assertIn("telemetry.optedIn", bad_text)
            self.assertIn("codex", bad_text)

            # Managed Preferences disableTelemetry satisfies telemetry check even if optedIn is omitted
            managed_plist = Path(tmp) / "com.stablyai.orca.plist"
            managed_plist.write_bytes(plistlib.dumps({"disableTelemetry": True}))
            managed_cfg = _compliant_settings()
            managed_cfg["telemetry"] = {}
            _write_profile_db(oh.default_profile_db(fake_home), managed_cfg)
            managed_report = oh.check_settings_parity(
                home=fake_home,
                managed_prefs_path=managed_plist,
                hooks_json_path=hooks_path,
            )
            self.assertTrue(managed_report["ok"], msg=managed_report["violations"])

    def test_validate_plist_propagates_xmllint_and_plutil_failures(self) -> None:
        raw = oh.TEMPLATE_PATH.read_bytes()

        def fail_xmllint(cmd, *, env=None, timeout=30.0):
            if "xmllint" in cmd[0]:
                return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="xml lint boom")
            return subprocess.CompletedProcess(cmd, 0, stdout="OK", stderr="")

        with self.assertRaises(oh.OrcaHostError) as ctx:
            oh.validate_plist_bytes(raw, runner=fail_xmllint, which=lambda name: f"/usr/bin/{name}")
        self.assertIn("xmllint", str(ctx.exception))

        def fail_plutil(cmd, *, env=None, timeout=30.0):
            if "plutil" in cmd[0]:
                return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="plutil boom")
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        with self.assertRaises(oh.OrcaHostError) as ctx2:
            oh.validate_plist_bytes(raw, runner=fail_plutil, which=lambda name: f"/usr/bin/{name}")
        self.assertIn("plutil", str(ctx2.exception))

    def test_find_lingering_serve_pids_excludes_pty_daemon_self_and_reused_lock_pid(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_home = Path(tmp) / "home"
            data_dir = oh.orca_data_dir(fake_home)
            sidecar_dir = oh.sidecar_data_dir(fake_home)
            data_dir.mkdir(parents=True)
            oh.orcad_lock_path(fake_home).write_text(json.dumps({"pid": 4444}), encoding="utf-8")
            oh.orca_runtime_path(fake_home).write_text(json.dumps({"pid": 5555}), encoding="utf-8")

            ps_out = "\n".join(
                [
                    f"1000 1 /Applications/Orca.app/Contents/MacOS/Orca {data_dir}/serve-supervisor/abc/out/cli/index.js serve --port 6768 --supervise",
                    f"1001 1000 {data_dir}/orcad-artifacts/node {data_dir}/orcad-artifacts/orcad-server.js --port 6768",
                    f"1002 1001 {data_dir}/orcad-artifacts/node {data_dir}/orcad-artifacts/daemon-entry.js --socket {data_dir}/daemon/daemon-v75.sock",
                    f"1003 1001 /Applications/Orca.app/Contents/MacOS/Orca --serve --user-data-dir={sidecar_dir}",
                    f"1004 1003 /Applications/Orca.app/Contents/Frameworks/Orca Helper --max-semi-space-size=4 daemon-entry.js --socket {sidecar_dir}/daemon/daemon-v75.sock",
                    f"1005 1 /Applications/Orca.app/Contents/Frameworks/chrome_crashpad_handler --database={sidecar_dir}/Crashpad",
                    "4444 1 /usr/bin/unrelated-reused-process --flag",
                    "5555 1 /opt/node /custom/path/orcad-server.js --port 6768",
                    f"9000 1 /usr/bin/python3 orca/orca_host.py restart-serve --home {fake_home}",
                    "9001 9000 /usr/bin/python3 child-of-self",
                ]
            )

            def fake_runner(cmd, *, env=None, timeout=30.0):
                return subprocess.CompletedProcess(cmd, 0, stdout=ps_out, stderr="")

            rows = oh.find_lingering_serve_pids(home=fake_home, runner=fake_runner, self_pid=9001)
            self.assertEqual([(r["pid"], r["role"]) for r in rows], [
                (1000, "supervisor"),
                (1001, "orcad"),
                (5555, "orcad"),
                (1003, "sidecar"),
            ])

    def test_reap_lingering_serve_processes_escalates_sigterm_to_sigkill(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_home = Path(tmp) / "home"
            data_dir = oh.orca_data_dir(fake_home)
            data_dir.mkdir(parents=True)

            sidecar_dir = oh.sidecar_data_dir(fake_home)
            alive: dict[int, str] = {
                2001: f"2001 1 /Applications/Orca.app/Contents/MacOS/Orca {data_dir}/serve-supervisor/x/index.js serve --supervise",
                2002: f"2002 2001 /node {data_dir}/orcad-artifacts/orcad-server.js --port 6768",
                2003: f"2003 2002 /Applications/Orca.app/Contents/MacOS/Orca --serve --user-data-dir={sidecar_dir}",
            }
            signals_sent: list[tuple[int, int]] = []
            clock = [0.0]

            def fake_runner(cmd, *, env=None, timeout=30.0):
                return subprocess.CompletedProcess(cmd, 0, stdout="\n".join(alive.values()), stderr="")

            def fake_kill(pid: int, sig: int) -> None:
                signals_sent.append((pid, sig))
                # Supervisor exits on SIGTERM; wedged orcad and sidecar only exit on SIGKILL.
                if pid == 2001 and sig == signal.SIGTERM:
                    alive.pop(2001, None)
                elif pid in (2002, 2003) and sig == signal.SIGKILL:
                    alive.pop(pid, None)

            def fake_sleep(dt: float) -> None:
                clock[0] += dt

            report = oh.reap_lingering_serve_processes(
                home=fake_home,
                grace_seconds=1.0,
                kill_wait_seconds=2.0,
                poll_interval=0.5,
                runner=fake_runner,
                kill_fn=fake_kill,
                sleep_fn=fake_sleep,
                monotonic_fn=lambda: clock[0],
                self_pid=9999,
            )
            self.assertEqual(report["termed"], [2001, 2002])
            self.assertEqual(report["killed"], [2002, 2003])
            self.assertEqual(report["remaining"], [])
            self.assertEqual(
                signals_sent,
                [
                    (2001, signal.SIGTERM),
                    (2002, signal.SIGTERM),
                    (2002, signal.SIGKILL),
                    (2003, signal.SIGKILL),
                ],
            )

    def test_restart_serve_bootout_reaps_clears_brake_bootstraps_and_waits_ready(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_home = Path(tmp) / "home"
            data_dir = oh.orca_data_dir(fake_home)
            data_dir.mkdir(parents=True)
            plist_path = oh.launch_agent_path(fake_home)
            plist_path.parent.mkdir(parents=True)
            plist_path.write_bytes(oh.render_serve_plist(bind="127.0.0.1", home=fake_home))
            brake_path = oh.serve_supervisor_brake_path(fake_home)
            brake_path.write_text(json.dumps({"schemaVersion": 1, "failures": [1, 2, 3]}), encoding="utf-8")

            state = {
                "bootstrapped": False,
                "print_calls": 0,
                "bootstrap_calls": 0,
                "status_calls": 0,
                "alive": {
                    3001: f"3001 1 /node {data_dir}/orcad-artifacts/orcad-server.js --port 6768",
                },
            }
            calls: list[list[str]] = []
            clock = [0.0]

            def fake_runner(cmd, *, env=None, timeout=30.0):
                calls.append(list(cmd))
                if cmd[0] == "ps":
                    return subprocess.CompletedProcess(cmd, 0, stdout="\n".join(state["alive"].values()), stderr="")
                if cmd[:2] == ["launchctl", "bootout"]:
                    return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
                if cmd[:2] == ["launchctl", "print"]:
                    state["print_calls"] += 1
                    # First print still sees unloading service, second reports unloaded (exit 113)
                    rc = 0 if state["print_calls"] == 1 else 113
                    return subprocess.CompletedProcess(cmd, rc, stdout="", stderr="")
                if cmd[:2] == ["launchctl", "bootstrap"]:
                    state["bootstrap_calls"] += 1
                    if state["bootstrap_calls"] == 1:
                        return subprocess.CompletedProcess(cmd, 5, stdout="", stderr="Bootstrap failed: 5: Input/output error")
                    state["bootstrapped"] = True
                    state["alive"][4001] = f"4001 1 /node {data_dir}/orcad-artifacts/orcad-server.js --port 6768"
                    return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
                if len(cmd) >= 2 and cmd[1] == "status":
                    state["status_calls"] += 1
                    if state["status_calls"] == 1:
                        return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="starting")
                    payload = {
                        "ok": True,
                        "result": {
                            "app": {"running": True, "pid": 4001},
                            "runtime": {"state": "ready", "reachable": True, "runtimeId": "rt-new"},
                        },
                    }
                    return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(payload), stderr="")
                raise AssertionError(f"unexpected command: {cmd}")

            def fake_kill(pid: int, sig: int) -> None:
                if pid == 3001 and sig == signal.SIGKILL:
                    state["alive"].pop(3001, None)

            def fake_sleep(dt: float) -> None:
                clock[0] += dt

            res = oh.restart_serve(
                home=fake_home,
                plist_path=plist_path,
                orca_bin="/fake/orca",
                grace_seconds=0.5,
                ready_timeout_seconds=10.0,
                uid=501,
                platform="darwin",
                runner=fake_runner,
                kill_fn=fake_kill,
                sleep_fn=fake_sleep,
                monotonic_fn=lambda: clock[0],
                self_pid=9999,
            )
            self.assertTrue(res["ok"])
            self.assertFalse(res["bootout_timed_out"])
            self.assertTrue(res["brake_cleared"])
            self.assertFalse(brake_path.exists())
            self.assertEqual(res["reaped"]["termed"], [3001])
            self.assertEqual(res["reaped"]["killed"], [3001])
            self.assertEqual(res["readiness"]["pid"], 4001)
            self.assertEqual(res["readiness"]["orcad_pids"], [4001])
            self.assertIn(["launchctl", "bootout", f"gui/501/{oh.LABEL}"], calls)
            self.assertEqual(state["bootstrap_calls"], 2)

    def test_restart_serve_recovers_when_bootout_times_out(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_home = Path(tmp) / "home"
            data_dir = oh.orca_data_dir(fake_home)
            sidecar_dir = oh.sidecar_data_dir(fake_home)
            data_dir.mkdir(parents=True)
            plist_path = oh.launch_agent_path(fake_home)
            plist_path.parent.mkdir(parents=True)
            plist_path.write_bytes(oh.render_serve_plist(bind="127.0.0.1", home=fake_home))
            brake_path = oh.serve_supervisor_brake_path(fake_home)
            brake_path.write_text(json.dumps({"schemaVersion": 1, "failures": [1]}), encoding="utf-8")

            state = {
                "bootstrapped": False,
                "alive": {
                    3100: f"3100 1 /Applications/Orca.app/Contents/MacOS/Orca {data_dir}/serve-supervisor/x/index.js serve --supervise",
                    3101: f"3101 3100 /node {data_dir}/orcad-artifacts/orcad-server.js --port 6768",
                    3102: f"3102 3101 /Applications/Orca.app/Contents/MacOS/Orca --serve --user-data-dir={sidecar_dir}",
                },
            }
            calls: list[list[str]] = []
            clock = [0.0]

            def fake_runner(cmd, *, env=None, timeout=30.0):
                calls.append(list(cmd))
                if cmd[0] == "ps":
                    return subprocess.CompletedProcess(cmd, 0, stdout="\n".join(state["alive"].values()), stderr="")
                if cmd[:2] == ["launchctl", "bootout"]:
                    raise subprocess.TimeoutExpired(cmd=cmd, timeout=timeout)
                if cmd[:2] == ["launchctl", "print"]:
                    return subprocess.CompletedProcess(cmd, 113, stdout="", stderr="")
                if cmd[:2] == ["launchctl", "bootstrap"]:
                    state["bootstrapped"] = True
                    state["alive"][4101] = f"4101 1 /node {data_dir}/orcad-artifacts/orcad-server.js --port 6768"
                    return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
                if len(cmd) >= 2 and cmd[1] == "status":
                    payload = {
                        "ok": True,
                        "result": {
                            "app": {"running": True, "pid": 4101},
                            "runtime": {"state": "ready", "reachable": True, "runtimeId": "rt-after-timeout"},
                        },
                    }
                    return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(payload), stderr="")
                raise AssertionError(f"unexpected command: {cmd}")

            def fake_kill(pid: int, sig: int) -> None:
                if sig == signal.SIGKILL:
                    state["alive"].pop(pid, None)

            def fake_sleep(dt: float) -> None:
                clock[0] += dt

            res = oh.restart_serve(
                home=fake_home,
                plist_path=plist_path,
                orca_bin="/fake/orca",
                grace_seconds=0.5,
                ready_timeout_seconds=10.0,
                uid=501,
                platform="darwin",
                runner=fake_runner,
                kill_fn=fake_kill,
                sleep_fn=fake_sleep,
                monotonic_fn=lambda: clock[0],
                self_pid=9999,
            )
            self.assertTrue(res["ok"])
            self.assertTrue(res["bootout_timed_out"])
            self.assertTrue(res["brake_cleared"])
            self.assertFalse(brake_path.exists())
            self.assertEqual(res["reaped"]["termed"], [3100, 3101])
            self.assertEqual(res["reaped"]["killed"], [3100, 3101, 3102])
            self.assertTrue(state["bootstrapped"])
            self.assertEqual(res["readiness"]["pid"], 4101)
            self.assertIn(["launchctl", "bootstrap", "gui/501", str(plist_path)], calls)

    def test_wait_for_serve_ready_retries_after_timeout_and_succeeds(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_home = Path(tmp) / "home"
            data_dir = oh.orca_data_dir(fake_home)
            data_dir.mkdir(parents=True)

            status_calls = [0]
            clock = [0.0]

            def fake_runner(cmd, *, env=None, timeout=30.0):
                if cmd[0] == "ps":
                    ps_line = f"5001 1 /node {data_dir}/orcad-artifacts/orcad-server.js --port 6768"
                    return subprocess.CompletedProcess(cmd, 0, stdout=ps_line, stderr="")
                if len(cmd) >= 2 and cmd[1] == "status":
                    status_calls[0] += 1
                    if status_calls[0] == 1:
                        raise subprocess.TimeoutExpired(cmd=cmd, timeout=timeout)
                    payload = {
                        "ok": True,
                        "result": {
                            "app": {"running": True, "pid": 5001},
                            "runtime": {"state": "ready", "reachable": True, "runtimeId": "rt-retry"},
                        },
                    }
                    return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(payload), stderr="")
                raise AssertionError(f"unexpected command: {cmd}")

            def fake_sleep(dt: float) -> None:
                clock[0] += dt

            ready = oh.wait_for_serve_ready(
                home=fake_home,
                orca_bin="/fake/orca",
                timeout_seconds=5.0,
                poll_interval=0.5,
                runner=fake_runner,
                sleep_fn=fake_sleep,
                monotonic_fn=lambda: clock[0],
                self_pid=9999,
            )
            self.assertEqual(status_calls[0], 2)
            self.assertTrue(ready["ready"])
            self.assertEqual(ready["pid"], 5001)
            self.assertEqual(ready["runtimeId"], "rt-retry")

    def test_wait_for_serve_ready_raises_orca_host_error_when_timeouts_exhaust_deadline(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_home = Path(tmp) / "home"
            data_dir = oh.orca_data_dir(fake_home)
            data_dir.mkdir(parents=True)

            status_calls = [0]
            clock = [0.0]

            def fake_runner(cmd, *, env=None, timeout=30.0):
                if cmd[0] == "ps":
                    ps_line = f"5002 1 /node {data_dir}/orcad-artifacts/orcad-server.js --port 6768"
                    return subprocess.CompletedProcess(cmd, 0, stdout=ps_line, stderr="")
                if len(cmd) >= 2 and cmd[1] == "status":
                    status_calls[0] += 1
                    raise subprocess.TimeoutExpired(cmd=cmd, timeout=timeout)
                raise AssertionError(f"unexpected command: {cmd}")

            def fake_sleep(dt: float) -> None:
                clock[0] += dt

            with self.assertRaises(oh.OrcaHostError) as ctx:
                oh.wait_for_serve_ready(
                    home=fake_home,
                    orca_bin="/fake/orca",
                    timeout_seconds=1.0,
                    poll_interval=0.5,
                    runner=fake_runner,
                    sleep_fn=fake_sleep,
                    monotonic_fn=lambda: clock[0],
                    self_pid=9999,
                )
            self.assertEqual(status_calls[0], 3)
            msg = str(ctx.exception)
            self.assertIn("timed out", msg)
            self.assertIn("15.0s", msg)
            self.assertIn("5002(orcad)", msg)

    def test_check_plugin_runtime_handles_headless_orcad_unavailable_plugin_service(self) -> None:
        calls: list[list[str]] = []

        def fake_runner(cmd, *, env=None, timeout=30.0):
            calls.append(list(cmd))
            if cmd[1] == "status":
                payload = {
                    "ok": True,
                    "result": {
                        "app": {"running": True, "pid": 40334, "desktopWindowStatus": "blocked"},
                        "runtime": {
                            "state": "ready",
                            "reachable": True,
                            "runtimeId": "rt-air",
                            "appVersion": "1.4.323",
                            "remoteUpdateSupport": {
                                "installMode": "unsupported-headless-serve",
                                "automatic": False,
                            },
                        },
                    },
                }
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(payload), stderr="")
            if cmd[1:3] == ["plugin", "list"]:
                err_payload = {
                    "ok": False,
                    "error": {
                        "code": "runtime_error",
                        "message": "Plugin service is not available on this runtime",
                    },
                }
                return subprocess.CompletedProcess(cmd, 1, stdout=json.dumps(err_payload), stderr="")
            raise AssertionError(f"unexpected command: {cmd}")

        report = oh.check_plugin_runtime(orca_bin="/fake/orca", runner=fake_runner)
        self.assertTrue(report["ok"])
        self.assertEqual(report["runtime_kind"], "headless-orcad")
        self.assertEqual(report["desktop_window_status"], "blocked")
        self.assertEqual(report["install_mode"], "unsupported-headless-serve")
        self.assertFalse(report["plugin_service_available"])
        self.assertFalse(report["plugin_panel_shot_available"])
        self.assertTrue(report["offline_cli_available"])
        self.assertEqual(report["plugin_error_code"], "runtime_error")
        self.assertIn("ORCA_SERVE_RUNTIME=orcad", report["reason"])
        self.assertTrue(any("headless-browser" in step for step in report["fallback"]))
        self.assertEqual(
            calls,
            [
                ["/fake/orca", "status", "--environment", "local", "--json"],
                ["/fake/orca", "plugin", "list", "--environment", "local", "--json"],
            ],
        )

    def test_check_plugin_runtime_reports_desktop_available_and_panel_shot_ready(self) -> None:
        def fake_runner(cmd, *, env=None, timeout=30.0):
            if cmd[1] == "status":
                payload = {
                    "ok": True,
                    "result": {
                        "app": {"running": True, "pid": 9889, "desktopWindowStatus": "openable"},
                        "runtime": {
                            "state": "ready",
                            "reachable": True,
                            "runtimeId": "rt-pro",
                            "appVersion": "1.4.328",
                            "remoteUpdateSupport": {"installMode": "interactive", "automatic": True},
                        },
                    },
                }
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(payload), stderr="")
            if cmd[1:3] == ["plugin", "list"]:
                payload = {"ok": True, "result": {"plugins": [{"pluginKey": "a.b"}, {"pluginKey": "c.d"}]}}
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(payload), stderr="")
            raise AssertionError(f"unexpected command: {cmd}")

        report = oh.check_plugin_runtime(orca_bin="/fake/orca", runner=fake_runner)
        self.assertTrue(report["ok"])
        self.assertEqual(report["runtime_kind"], "desktop")
        self.assertTrue(report["plugin_service_available"])
        self.assertTrue(report["plugin_panel_shot_available"])
        self.assertEqual(report["plugin_count"], 2)
        self.assertEqual(report["fallback"], [])

    def test_check_plugin_runtime_fails_on_desktop_error_or_unreachable_runtime(self) -> None:
        def desktop_error_runner(cmd, *, env=None, timeout=30.0):
            if cmd[1] == "status":
                payload = {
                    "ok": True,
                    "result": {
                        "app": {"running": True, "pid": 9889, "desktopWindowStatus": "available"},
                        "runtime": {
                            "state": "ready",
                            "reachable": True,
                            "runtimeId": "rt-pro",
                            "remoteUpdateSupport": {"installMode": "interactive"},
                        },
                    },
                }
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(payload), stderr="")
            if cmd[1:3] == ["plugin", "list"]:
                return subprocess.CompletedProcess(
                    cmd,
                    1,
                    stdout=json.dumps({"ok": False, "error": {"code": "runtime_error", "message": "boom"}}),
                    stderr="",
                )
            raise AssertionError(f"unexpected command: {cmd}")

        err_report = oh.check_plugin_runtime(orca_bin="/fake/orca", runner=desktop_error_runner)
        self.assertFalse(err_report["ok"])
        self.assertEqual(err_report["runtime_kind"], "desktop")
        self.assertFalse(err_report["plugin_service_available"])
        self.assertEqual(err_report["plugin_error_message"], "boom")

        def unreachable_runner(cmd, *, env=None, timeout=30.0):
            return subprocess.CompletedProcess(
                cmd,
                1,
                stdout=json.dumps(
                    {
                        "ok": False,
                        "error": {
                            "code": "remote_runtime_unavailable",
                            "message": "host did not answer",
                        },
                    }
                ),
                stderr="",
            )

        down_report = oh.check_plugin_runtime(
            orca_bin="/fake/orca", environment="desktop-peer", runner=unreachable_runner
        )
        self.assertFalse(down_report["ok"])
        self.assertFalse(down_report["reachable"])
        self.assertEqual(down_report["runtime_kind"], "unreachable")
        self.assertEqual(down_report["error_code"], "remote_runtime_unavailable")
        self.assertIn("host did not answer", down_report["reason"])

    def test_check_plugin_runtime_cli_exit_codes_for_require_flags(self) -> None:
        orig_check = oh.check_plugin_runtime
        try:
            oh.check_plugin_runtime = lambda **kwargs: {
                "ok": True,
                "target": "local",
                "reachable": True,
                "runtime_kind": "headless-orcad",
                "desktop_window_status": "blocked",
                "install_mode": "unsupported-headless-serve",
                "plugin_service_available": False,
                "plugin_panel_shot_available": False,
                "plugin_count": None,
                "offline_cli_available": True,
                "offline_cli_commands": list(oh.OFFLINE_PLUGIN_CLI_COMMANDS),
                "reason": "headless orcad",
                "fallback": list(oh.HEADLESS_PLUGIN_FALLBACK_STEPS),
            }
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                self.assertEqual(oh.main(["check-plugin-runtime", "--json"]), 0)
                self.assertEqual(oh.main(["check-plugin-runtime", "--require-plugin-service"]), 1)
                self.assertEqual(oh.main(["check-plugin-runtime", "--require-panel-shot"]), 1)
            self.assertIn("headless-orcad", buf.getvalue())
        finally:
            oh.check_plugin_runtime = orig_check

    def test_check_and_reap_orphans_detects_ppid1_and_staged_paths_preserving_daemons(self) -> None:
        ps_stdout = "\n".join(
            [
                "97814 1 /Applications/Orca.app/Contents/MacOS/Orca /var/folders/xx/yy/T/some-arg",
                "97815 1 /usr/bin/tail -f /var/folders/xx/Orca.app/orca-runtime.log",
                "97841 1 /Applications/Orca.app/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler --no-rate-limit",
                "97994 1 /Users/example/Library/Application Support/orca/daemon-host/macos/terminal-host-abc/Orca Agents --max-semi-space-size=4 daemon-entry.js",
                "40334 1 /Applications/Orca.app/Contents/Resources/runtime/bun-aot/orca-runtime orcad-server.js --port 6768",
                "97848 97814 /Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper --type=gpu-process",
                "37500 1 /Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper --type=renderer",
                "37510 1 /Applications/Orca.app/Contents/Resources/runtime/bun-aot/orca-runtime --orca-internal-child plugin-host-entry",
                "37520 1 /Applications/Orca.app/Contents/Resources/Orca Menu Bar.app/Contents/MacOS/orca-menu-bar",
                "37530 97814 /private/var/folders/xx/yy/T/AppTranslocation/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper --type=utility",
            ]
        )

        def fake_runner(cmd, *, env=None, timeout=30.0):
            self.assertEqual(cmd[:2], ["ps", "-axo"])
            return subprocess.CompletedProcess(cmd, 0, stdout=ps_stdout, stderr="")

        report = oh.check_orphans(runner=fake_runner, self_pid=99999)
        self.assertFalse(report["ok"])
        self.assertEqual(report["orphan_count"], 4)
        by_pid = {row["pid"]: (row["role"], row["reason"]) for row in report["orphans"]}
        self.assertEqual(
            by_pid,
            {
                37500: ("helper", "orphaned_ppid_1"),
                37510: ("runtime", "orphaned_ppid_1"),
                37520: ("menu-bar", "orphaned_ppid_1"),
                37530: ("helper", "staged_bundle_path"),
            },
        )

        # Dry-run reap sends no signals.
        signals_sent: list[tuple[int, int]] = []
        dry = oh.reap_orphans(
            dry_run=True,
            runner=fake_runner,
            kill_fn=lambda pid, sig: signals_sent.append((pid, sig)),
            self_pid=99999,
        )
        self.assertTrue(dry["dry_run"])
        self.assertEqual(len(dry["found"]), 4)
        self.assertEqual(signals_sent, [])

        # Live reap sends SIGTERM and stops once ps reports clean.
        calls = {"n": 0}

        def clearing_runner(cmd, *, env=None, timeout=30.0):
            calls["n"] += 1
            out = ps_stdout if calls["n"] == 1 else "97814 1 /Applications/Orca.app/Contents/MacOS/Orca\n"
            return subprocess.CompletedProcess(cmd, 0, stdout=out, stderr="")

        reaped = oh.reap_orphans(
            dry_run=False,
            runner=clearing_runner,
            kill_fn=lambda pid, sig: signals_sent.append((pid, sig)),
            sleep_fn=lambda _s: None,
            self_pid=99999,
        )
        self.assertEqual(reaped["termed"], [37500, 37510, 37520, 37530])
        self.assertEqual(reaped["killed"], [])
        self.assertEqual(reaped["remaining"], [])

        # Newly reparented orphan appearing after grace_seconds gets SIGTERM (never blind SIGKILL).
        late_signals: list[tuple[int, int]] = []
        late_calls = {"n": 0}
        now_box = {"t": 0.0}

        def late_runner(cmd, *, env=None, timeout=30.0):
            late_calls["n"] += 1
            if late_calls["n"] == 1:
                out = "37500 1 /Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper --type=renderer\n"
            elif late_calls["n"] == 2:
                now_box["t"] = 20.0
                out = (
                    "37500 1 /Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper --type=renderer\n"
                    "37599 1 /Applications/Orca.app/Contents/Resources/Orca Menu Bar.app/Contents/MacOS/orca-menu-bar\n"
                )
            else:
                out = ""
            return subprocess.CompletedProcess(cmd, 0, stdout=out, stderr="")

        late_res = oh.reap_orphans(
            grace_seconds=10.0,
            dry_run=False,
            runner=late_runner,
            kill_fn=lambda pid, sig: late_signals.append((pid, sig)),
            sleep_fn=lambda _s: None,
            monotonic_fn=lambda: now_box["t"],
            self_pid=99999,
        )
        self.assertIn((37500, signal.SIGTERM), late_signals)
        self.assertIn((37500, signal.SIGKILL), late_signals)
        self.assertIn((37599, signal.SIGTERM), late_signals)
        self.assertNotIn((37599, signal.SIGKILL), late_signals)
        self.assertEqual(late_res["killed"], [37500])

    def test_check_repos_flags_missing_and_non_git_unhidden_local_repos(self) -> None:
        payload = {
            "ok": True,
            "result": {
                "repos": [
                    {"id": "r1", "displayName": "ok-git", "path": "/repo/ok", "kind": "git", "executionHostId": "local"},
                    {"id": "r2", "displayName": "deleted", "path": "/repo/gone", "kind": "git"},
                    {"id": "r3", "displayName": "broken-git", "path": "/repo/nogit", "kind": "git"},
                    {"id": "r4", "displayName": "hidden-gone", "path": "/repo/hidden", "kind": "git", "hiddenAt": 1700000000},
                    {"id": "r5", "displayName": "remote-repo", "path": "/remote/only", "kind": "git", "executionHostId": "env-1"},
                ]
            },
        }
        existing = {"/repo/ok", "/repo/ok/.git", "/repo/nogit"}

        seen_cmds: list[list[str]] = []

        def fake_runner(cmd, *, env=None, timeout=30.0):
            seen_cmds.append(list(cmd))
            if env is not None:
                self.assertNotIn("ORCA_ENVIRONMENT", env)
                self.assertNotIn("ORCA_PAIRING_CODE", env)
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(payload), stderr="")

        report = oh.check_repos(
            orca_bin="/fake/orca",
            runner=fake_runner,
            path_exists=lambda p: p in existing,
        )
        self.assertEqual(seen_cmds[0], ["/fake/orca", "repo", "list", "--environment", "local", "--json"])
        self.assertFalse(report["ok"])
        self.assertEqual(report["active_local_repos"], 3)
        self.assertEqual(
            [(i["id"], i["reason"]) for i in report["issues"]],
            [("r2", "missing_path"), ("r3", "not_a_git_repo")],
        )

        # ok: false or result: null raises OrcaHostError instead of silently reporting ok: true.
        def err_runner(cmd, *, env=None, timeout=30.0):
            return subprocess.CompletedProcess(
                cmd, 0, stdout=json.dumps({"ok": False, "result": None, "error": {"message": "down"}}), stderr=""
            )

        with self.assertRaises(oh.OrcaHostError):
            oh.check_repos(orca_bin="/fake/orca", runner=err_runner)

    def test_check_environments_probes_endpoints_and_never_leaks_tokens(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            data_dir = oh.orca_data_dir(home)
            data_dir.mkdir(parents=True)
            (data_dir / "orca-environments.json").write_text(
                json.dumps(
                    {
                        "version": 1,
                        "environments": [
                            {
                                "id": "env-ok",
                                "name": "peer-up",
                                "endpoints": [
                                    {
                                        "id": "ep-1",
                                        "endpoint": "ws://198.51.100.10:6768",
                                        "deviceToken": "SUPER_SECRET_TOKEN",
                                        "publicKeyB64": "SUPER_SECRET_KEY",
                                    }
                                ],
                            },
                            {
                                "id": "env-stale",
                                "name": "peer-stale",
                                "endpoints": [
                                    {
                                        "id": "ep-2",
                                        "endpoint": "ws://user:URL_SECRET@203.0.113.20:6768/?token=QUERY_SECRET",
                                        "deviceToken": "OTHER_SECRET",
                                    }
                                ],
                            },
                            {
                                "id": "env-badport",
                                "name": "peer-badport",
                                "endpoints": [
                                    {
                                        "id": "ep-3",
                                        "endpoint": "ws://user:BAD_SECRET@203.0.113.20:99999/?k=V",
                                    }
                                ],
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )

            def fake_probe(host: str, port: int, timeout: float):
                if host == "198.51.100.10" and port == 6768:
                    return (True, None)
                return (False, "timed out")

            report = oh.check_environments(home=home, timeout=1.0, tcp_probe=fake_probe)
            self.assertFalse(report["ok"])
            self.assertEqual(len(report["environments"]), 3)
            self.assertEqual([e["name"] for e in report["unreachable"]], ["peer-stale", "peer-badport"])
            self.assertEqual(report["environments"][1]["endpoints"][0]["endpoint"], "ws://203.0.113.20:6768")
            self.assertEqual(report["environments"][2]["endpoints"][0]["error"], "invalid_endpoint_url")
            serialized = json.dumps(report)
            for secret in ("SUPER_SECRET_TOKEN", "SUPER_SECRET_KEY", "OTHER_SECRET", "URL_SECRET", "QUERY_SECRET", "BAD_SECRET"):
                self.assertNotIn(secret, serialized)

            # Null environments field does not crash.
            (data_dir / "orca-environments.json").write_text('{"environments": null}', encoding="utf-8")
            null_report = oh.check_environments(home=home, timeout=1.0, tcp_probe=fake_probe)
            self.assertTrue(null_report["ok"])
            self.assertEqual(null_report["environments"], [])

    def test_orca_cli_argv_wraps_app_bundle_bash_script_and_skips_others(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            app_script = root / "Orca.app" / "Contents" / "Resources" / "bin" / "orca"
            app_script.parent.mkdir(parents=True)
            app_script.write_text("#!/usr/bin/env bash\necho 1.4.329\n", encoding="utf-8")
            app_script.chmod(0o755)

            app_link = root / "orca-link"
            app_link.symlink_to(app_script)

            app_binary = root / "Orca.app" / "Contents" / "Resources" / "bin" / "orca-native"
            app_binary.write_bytes(b"\xcf\xfa\xed\xfe\x00\x00\x00\x00")
            app_binary.chmod(0o755)

            plain_script = root / "plain-orca"
            plain_script.write_text("#!/usr/bin/env bash\necho ok\n", encoding="utf-8")
            plain_script.chmod(0o755)

            self.assertEqual(
                oh.orca_cli_argv(str(app_script), "--version", bash_bin="/bin/bash"),
                ["/bin/bash", str(app_script.resolve()), "--version"],
            )
            self.assertEqual(
                oh.orca_cli_argv(str(app_link), "status", "--json", bash_bin="/bin/bash"),
                ["/bin/bash", str(app_script.resolve()), "status", "--json"],
            )
            self.assertEqual(
                oh.orca_cli_argv(str(app_binary), "--version", bash_bin="/bin/bash"),
                [str(app_binary), "--version"],
            )
            self.assertEqual(
                oh.orca_cli_argv(str(plain_script), "--version", bash_bin="/bin/bash"),
                [str(plain_script), "--version"],
            )
            self.assertEqual(
                oh.orca_cli_argv("/nonexistent/orca", "--version", bash_bin="/bin/bash"),
                ["/nonexistent/orca", "--version"],
            )

    def test_orca_launcher_wrapper_invokes_app_script_via_bash_and_handles_handoff_and_fallback(self) -> None:
        launcher = oh.DEFAULT_CLI_WRAPPER_PATH
        self.assertTrue(launcher.is_file(), f"missing launcher {launcher}")
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            home = root / "home"
            apps = root / "Applications"
            local_bin = home / ".local" / "bin"
            local_bin.mkdir(parents=True)
            link = local_bin / "orca"
            link.symlink_to(launcher)

            fake_bash = root / "fake-bash"
            fake_bash.write_text(
                "#!/bin/sh\n"
                'printf "BASH_WRAPPED|%s|" "$1"\n'
                "shift\n"
                'for a in "$@"; do printf "[%s]" "$a"; done\n'
                'printf "|HANDOFF=%s\\n" "${ORCA_CLI_HANDOFF:-}"\n'
                "exit 7\n",
                encoding="utf-8",
            )
            fake_bash.chmod(0o755)

            app_bin = apps / "Orca.app" / "Contents" / "Resources" / "bin" / "orca"
            app_bin.parent.mkdir(parents=True)
            app_bin.write_text("#!/usr/bin/env bash\necho DIRECT_EXEC_SHOULD_NOT_HAPPEN\n", encoding="utf-8")
            app_bin.chmod(0o755)

            base_env = {
                "HOME": str(home),
                "PATH": f"{local_bin}:/usr/bin:/bin",
                "ORCA_APPLICATIONS_DIR": str(apps),
                "ORCA_BASH_BIN": str(fake_bash),
            }

            # 1. Bundled bash script inside Orca.app is invoked via bash, preserving args and exit code.
            res = subprocess.run(
                [str(link), "plugin", "test", "arg with spaces", ""],
                env=base_env,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(res.returncode, 7)
            self.assertEqual(
                res.stdout.strip(),
                f"BASH_WRAPPED|{app_bin}|[plugin][test][arg with spaces][]|HANDOFF=",
            )

            # 2. ORCA_CLI_COMMAND pointing to another .app script hands off through bash with ORCA_CLI_HANDOFF set.
            canary_bin = root / "Canary.app" / "Contents" / "Resources" / "bin" / "orca"
            canary_bin.parent.mkdir(parents=True)
            canary_bin.write_text("#!/usr/bin/env bash\necho DIRECT\n", encoding="utf-8")
            canary_bin.chmod(0o755)
            res_handoff = subprocess.run(
                [str(link), "--version"],
                env={**base_env, "ORCA_CLI_COMMAND": str(canary_bin)},
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(res_handoff.returncode, 7)
            self.assertEqual(
                res_handoff.stdout.strip(),
                f"BASH_WRAPPED|{canary_bin}|[--version]|HANDOFF={canary_bin}",
            )

            # 3. ORCA_CLI_COMMAND pointing back to ~/.local/bin/orca exports ORCA_CLI_HANDOFF so
            #    Orca.app does not bounce back to ~/.local/bin/orca in an infinite exec loop.
            res_self = subprocess.run(
                [str(link), "--version"],
                env={**base_env, "ORCA_CLI_COMMAND": str(link)},
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(res_self.returncode, 7)
            self.assertEqual(
                res_self.stdout.strip(),
                f"BASH_WRAPPED|{app_bin}|[--version]|HANDOFF={link}",
            )

            # 3b. When ORCA_CLI_HANDOFF already matches ORCA_CLI_COMMAND, preserve the guard on fallthrough.
            res_guard = subprocess.run(
                [str(link), "--version"],
                env={
                    **base_env,
                    "ORCA_CLI_COMMAND": str(canary_bin),
                    "ORCA_CLI_HANDOFF": str(canary_bin),
                },
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(res_guard.returncode, 7)
            self.assertEqual(
                res_guard.stdout.strip(),
                f"BASH_WRAPPED|{app_bin}|[--version]|HANDOFF={canary_bin}",
            )

            # 4. Non-bash executable target (e.g. future native binary / python script) is exec'd directly.
            app_bin.write_text(f"#!{sys.executable}\nimport sys; print('DIRECT_EXEC', sys.argv[1:])\n", encoding="utf-8")
            res_direct = subprocess.run(
                [str(link), "--version"],
                env=base_env,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(res_direct.returncode, 0)
            self.assertEqual(res_direct.stdout.strip(), "DIRECT_EXEC ['--version']")

            # 5. Missing Orca.app falls back to another distinct `orca` on PATH, never recursing on self.
            app_bin.unlink()
            extra_bin = root / "extra-bin"
            extra_bin.mkdir()
            fallback_orca = extra_bin / "orca"
            fallback_orca.write_text("#!/usr/bin/env bash\necho FALLBACK\n", encoding="utf-8")
            fallback_orca.chmod(0o755)
            res_fallback = subprocess.run(
                [str(link), "status"],
                env={**base_env, "PATH": f"{local_bin}:{extra_bin}:/usr/bin:/bin"},
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(res_fallback.returncode, 7)
            self.assertEqual(
                res_fallback.stdout.strip(),
                f"BASH_WRAPPED|{fallback_orca}|[status]|HANDOFF=",
            )

            # 6. No Orca.app and no fallback exits 127 cleanly.
            res_missing = subprocess.run(
                [str(link), "--version"],
                env=base_env,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(res_missing.returncode, 127)
            self.assertIn("not found", res_missing.stderr)

    def test_orca_launcher_wrapper_real_handoff_bounce_never_loops(self) -> None:
        """Exercise real /bin/bash against Orca.app's exact ORCA_CLI_COMMAND handoff logic."""
        launcher = oh.DEFAULT_CLI_WRAPPER_PATH
        self.assertTrue(launcher.is_file(), f"missing launcher {launcher}")
        # Mirrors /Applications/Orca.app/Contents/Resources/bin/orca:6-22.
        handoff_script_template = (
            "#!/usr/bin/env bash\n"
            "set -euo pipefail\n"
            "function real_file() {\n"
            "  local source=$1 dir\n"
            '  while [ -h "$source" ]; do\n'
            '    dir="$(cd -P "$(dirname "$source")" >/dev/null 2>&1 && pwd)"\n'
            '    source="$(readlink "$source")"\n'
            '    [[ $source != /* ]] && source="$dir/$source"\n'
            "  done\n"
            '  echo "$(cd -P "$(dirname "$source")" >/dev/null 2>&1 && pwd)/$(basename "$source")"\n'
            "}\n"
            'SESSION_CLI="${ORCA_CLI_COMMAND:-}"\n'
            'if [[ $SESSION_CLI == /* ]] && [ "${ORCA_CLI_HANDOFF:-}" != "$SESSION_CLI" ] &&\n'
            '  [ -f "$SESSION_CLI" ] && [ -x "$SESSION_CLI" ] &&\n'
            '  [ "$(real_file "$SESSION_CLI")" != "$(real_file "${BASH_SOURCE[0]}")" ]; then\n'
            '  export ORCA_CLI_HANDOFF="$SESSION_CLI"\n'
            '  exec "$SESSION_CLI" "$@"\n'
            "fi\n"
            "unset ORCA_CLI_HANDOFF\n"
            'printf "%s|ARGS=%s|HANDOFF=%s\\n" "__TAG__" "$*" "${ORCA_CLI_HANDOFF:-}"\n'
        )
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            home = root / "home"
            apps = root / "Applications"
            local_bin = home / ".local" / "bin"
            local_bin.mkdir(parents=True)
            link = local_bin / "orca"
            link.symlink_to(launcher)

            app_bin = apps / "Orca.app" / "Contents" / "Resources" / "bin" / "orca"
            app_bin.parent.mkdir(parents=True)
            app_bin.write_text(handoff_script_template.replace("__TAG__", "ORCA_APP"), encoding="utf-8")
            app_bin.chmod(0o755)

            canary_bin = root / "Canary.app" / "Contents" / "Resources" / "bin" / "orca"
            canary_bin.parent.mkdir(parents=True)
            canary_bin.write_text(handoff_script_template.replace("__TAG__", "CANARY_APP"), encoding="utf-8")
            canary_bin.chmod(0o755)

            base_env = {
                "HOME": str(home),
                "PATH": f"{local_bin}:/usr/bin:/bin",
                "ORCA_APPLICATIONS_DIR": str(apps),
            }

            # 1. ORCA_CLI_COMMAND pointing to ~/.local/bin/orca symlink completes without looping.
            r1 = subprocess.run(
                [str(link), "--version"],
                env={**base_env, "ORCA_CLI_COMMAND": str(link)},
                capture_output=True,
                text=True,
                timeout=5,
            )
            self.assertEqual(r1.returncode, 0, r1.stderr)
            self.assertEqual(r1.stdout.strip(), "ORCA_APP|ARGS=--version|HANDOFF=")

            # 2. ORCA_CLI_COMMAND and ORCA_CLI_HANDOFF both set to ~/.local/bin/orca completes without looping.
            r2 = subprocess.run(
                [str(link), "--version"],
                env={**base_env, "ORCA_CLI_COMMAND": str(link), "ORCA_CLI_HANDOFF": str(link)},
                capture_output=True,
                text=True,
                timeout=5,
            )
            self.assertEqual(r2.returncode, 0, r2.stderr)
            self.assertEqual(r2.stdout.strip(), "ORCA_APP|ARGS=--version|HANDOFF=")

            # 3. ORCA_CLI_COMMAND pointing directly to the wrapper target (orca/bin/orca) completes without looping.
            r3 = subprocess.run(
                [str(link), "--version"],
                env={**base_env, "ORCA_CLI_COMMAND": str(launcher.resolve())},
                capture_output=True,
                text=True,
                timeout=5,
            )
            self.assertEqual(r3.returncode, 0, r3.stderr)
            self.assertEqual(r3.stdout.strip(), "ORCA_APP|ARGS=--version|HANDOFF=")

            # 4. Orca.app invoked first with ORCA_CLI_COMMAND=~/.local/bin/orca bounces once to wrapper and back cleanly.
            r4 = subprocess.run(
                ["/bin/bash", str(app_bin), "--version"],
                env={**base_env, "ORCA_CLI_COMMAND": str(link)},
                capture_output=True,
                text=True,
                timeout=5,
            )
            self.assertEqual(r4.returncode, 0, r4.stderr)
            self.assertEqual(r4.stdout.strip(), "ORCA_APP|ARGS=--version|HANDOFF=")

            # 5. ORCA_CLI_COMMAND pointing to a separate Canary.app hands off cleanly without looping.
            r5 = subprocess.run(
                [str(link), "--version"],
                env={**base_env, "ORCA_CLI_COMMAND": str(canary_bin)},
                capture_output=True,
                text=True,
                timeout=5,
            )
            self.assertEqual(r5.returncode, 0, r5.stderr)
            self.assertEqual(r5.stdout.strip(), "CANARY_APP|ARGS=--version|HANDOFF=")

            # 6. Copy of wrapper at ~/.local/bin/orca (not symlink) with ORCA_CLI_COMMAND pointing to itself.
            copy_bin = root / "copy-bin" / "orca"
            copy_bin.parent.mkdir()
            shutil.copy2(launcher, copy_bin)
            r6 = subprocess.run(
                [str(copy_bin), "--version"],
                env={**base_env, "ORCA_CLI_COMMAND": str(copy_bin)},
                capture_output=True,
                text=True,
                timeout=5,
            )
            self.assertEqual(r6.returncode, 0, r6.stderr)
            self.assertEqual(r6.stdout.strip(), "ORCA_APP|ARGS=--version|HANDOFF=")

    def test_install_cli_wrapper_and_check_cli_health(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            home = root / "home"
            home.mkdir()
            local_orca = oh.local_cli_path(home)
            local_orca.parent.mkdir(parents=True)

            # Direct symlink into an .app bundle fails check-cli.
            fake_app_orca = root / "Orca.app" / "Contents" / "Resources" / "bin" / "orca"
            fake_app_orca.parent.mkdir(parents=True)
            fake_app_orca.write_text("#!/usr/bin/env bash\necho 1.4.329\n", encoding="utf-8")
            fake_app_orca.chmod(0o755)
            local_orca.symlink_to(fake_app_orca)

            ticks = iter([100.0, 100.05])
            fast_runner = lambda cmd, *, env=None, timeout=30.0: subprocess.CompletedProcess(cmd, 0, "1.4.329\n", "")
            bad_report = oh.check_cli_health(
                home=home,
                check_tccd=False,
                runner=fast_runner,
                monotonic_fn=lambda: next(ticks),
            )
            self.assertFalse(bad_report["ok"])
            self.assertEqual(bad_report["launcher_kind"], "direct_app_symlink")
            self.assertTrue(any("kTCCServiceSystemPolicyAppBundles" in v for v in bad_report["violations"]))

            # install-cli --dry-run does not modify symlink; real install replaces it atomically.
            dry = oh.install_cli_wrapper(home=home, dry_run=True)
            self.assertTrue(dry["dry_run"])
            self.assertEqual(local_orca.resolve(), fake_app_orca.resolve())

            installed = oh.install_cli_wrapper(home=home)
            self.assertFalse(installed["dry_run"])
            self.assertEqual(local_orca.resolve(), oh.DEFAULT_CLI_WRAPPER_PATH.resolve())

            # Healthy wrapper + wedged macOS tccd produces a warning (ok=True) unless strict_tcc=True.
            def tccd_wedged_runner(cmd, *, env=None, timeout=30.0):
                if cmd[1:] == ["--version"]:
                    return subprocess.CompletedProcess(cmd, 0, "1.4.329\n", "")
                if cmd[:2] == ["ps", "-axo"]:
                    return subprocess.CompletedProcess(
                        cmd,
                        0,
                        "462 501 /System/Library/PrivateFrameworks/TCC.framework/Support/tccd\n"
                        "74553 501 /System/Library/CoreServices/UserNotificationCenter.app/Contents/MacOS/UserNotificationCenter\n",
                        "",
                    )
                if cmd == ["ps", "-M", "-p", "462"]:
                    header = "USER PID TT %CPU STAT PRI STIME UTIME COMMAND\n"
                    rows = "".join(f"u 462 ?? 0.0 S 31 0:00 0:00 tccd\n" for _ in range(26))
                    return subprocess.CompletedProcess(cmd, 0, header + rows, "")
                raise AssertionError(f"unexpected cmd: {cmd}")

            ticks_ok = iter([200.0, 200.04])
            warn_report = oh.check_cli_health(
                home=home,
                uid=501,
                check_tccd=True,
                strict_tcc=False,
                runner=tccd_wedged_runner,
                monotonic_fn=lambda: next(ticks_ok),
            )
            self.assertTrue(warn_report["ok"], warn_report)
            self.assertEqual(warn_report["launcher_kind"], "wrapper_symlink")
            self.assertTrue(warn_report["tccd"]["wedged_suspected"])
            self.assertEqual(warn_report["tccd"]["tccd_threads"], 26)
            self.assertEqual(len(warn_report["warnings"]), 1)

            ticks_strict = iter([300.0, 300.04])
            strict_report = oh.check_cli_health(
                home=home,
                uid=501,
                check_tccd=True,
                strict_tcc=True,
                runner=tccd_wedged_runner,
                monotonic_fn=lambda: next(ticks_strict),
            )
            self.assertFalse(strict_report["ok"])
            self.assertTrue(any("user tccd" in v for v in strict_report["violations"]))

            # Slow --version (> max_version_seconds) fails check-cli.
            ticks_slow = iter([400.0, 434.64])
            slow_report = oh.check_cli_health(
                home=home,
                check_tccd=False,
                runner=fast_runner,
                monotonic_fn=lambda: next(ticks_slow),
            )
            self.assertFalse(slow_report["ok"])
            self.assertFalse(slow_report["version_ok"])
            self.assertTrue(any("exceeds 2.0s limit" in v for v in slow_report["violations"]))


if __name__ == "__main__":
    unittest.main()
