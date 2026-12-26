from __future__ import annotations

import ipaddress
import json
import plistlib
import shutil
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
        self.assertNotIn("--grant-desktop-control", parsed["ProgramArguments"])
        self.assertEqual(parsed["EnvironmentVariables"]["ORCA_SERVE_RUNTIME"], "orcad")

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


if __name__ == "__main__":
    unittest.main()
