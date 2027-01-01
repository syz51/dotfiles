import contextlib
from datetime import datetime, timezone
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import check_host  # noqa: E402


class CheckGhAuthTests(unittest.TestCase):
    def test_missing_gh_binary_fails(self):
        result = check_host.check_gh_auth(which=lambda _: None)
        self.assertFalse(result.ok)
        self.assertIn("not found", result.detail)

    def test_invalid_token_401_fails(self):
        def fake_run(cmd):
            return check_host.CommandOutput(1, "", "X Failed to log in to github.com (HTTP 401)")

        result = check_host.check_gh_auth(run=fake_run, which=lambda name: f"/usr/local/bin/{name}")
        self.assertFalse(result.ok)
        self.assertIn("401", result.detail)
        self.assertIn("--insecure-storage", result.fix)

    def test_keyring_only_hosts_yml_fails_when_file_token_required(self):
        with tempfile.TemporaryDirectory() as tmp:
            hosts = Path(tmp) / "hosts.yml"
            hosts.write_text("github.com:\n    git_protocol: ssh\n    user: example\n", encoding="utf-8")
            os.chmod(hosts, 0o600)

            result = check_host.check_gh_auth(
                run=lambda _: check_host.CommandOutput(0, "Logged in"),
                which=lambda name: f"/usr/local/bin/{name}",
                gh_hosts_path=hosts,
                require_file_token=True,
            )
            self.assertFalse(result.ok)
            self.assertIn("no oauth_token", result.detail)

    def test_file_backed_token_with_broad_permissions_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            hosts = Path(tmp) / "hosts.yml"
            hosts.write_text(
                "github.com:\n    user: example\n    oauth_token: gho_fake_test_value\n",
                encoding="utf-8",
            )
            os.chmod(hosts, 0o644)

            result = check_host.check_gh_auth(
                run=lambda _: check_host.CommandOutput(0, "Logged in"),
                which=lambda name: f"/usr/local/bin/{name}",
                gh_hosts_path=hosts,
                require_file_token=True,
            )
            self.assertFalse(result.ok)
            self.assertIn("0644", result.detail)
            self.assertNotIn("gho_fake_test_value", result.detail)
            self.assertNotIn("gho_fake_test_value", result.fix)

    def test_file_backed_0600_token_passes_without_exposing_secret(self):
        with tempfile.TemporaryDirectory() as tmp:
            hosts = Path(tmp) / "hosts.yml"
            hosts.write_text(
                "github.com:\n    users:\n        example:\n            oauth_token: gho_fake_test_value\n",
                encoding="utf-8",
            )
            os.chmod(hosts, 0o600)

            result = check_host.check_gh_auth(
                run=lambda _: check_host.CommandOutput(0, "Logged in"),
                which=lambda name: f"/usr/local/bin/{name}",
                gh_hosts_path=hosts,
                require_file_token=True,
            )
            self.assertTrue(result.ok)
            self.assertNotIn("gho_fake_test_value", result.detail)

    def test_commented_oauth_token_does_not_pass(self):
        with tempfile.TemporaryDirectory() as tmp:
            hosts = Path(tmp) / "hosts.yml"
            hosts.write_text(
                "github.com:\n    # oauth_token: not-active\n    user: example\n",
                encoding="utf-8",
            )
            os.chmod(hosts, 0o600)

            result = check_host.check_gh_auth(
                run=lambda _: check_host.CommandOutput(0, "Logged in"),
                which=lambda name: f"/usr/local/bin/{name}",
                gh_hosts_path=hosts,
                require_file_token=True,
            )
            self.assertFalse(result.ok)


class CheckGitIdentityTests(unittest.TestCase):
    def test_missing_git_binary_fails(self):
        result = check_host.check_git_identity(which=lambda _: None)
        self.assertFalse(result.ok)
        self.assertIn("not found", result.detail)

    def test_git_config_error_fails(self):
        result = check_host.check_git_identity(
            run=lambda _: check_host.CommandOutput(128, "", "fatal: bad config line"),
            which=lambda name: f"/usr/bin/{name}",
        )
        self.assertFalse(result.ok)
        self.assertIn("bad config line", result.detail)

    def test_missing_both_name_and_email_fails_and_suggests_file_gitconfig(self):
        result = check_host.check_git_identity(
            run=lambda _: check_host.CommandOutput(0, "global\talias.st=status\n"),
            which=lambda name: f"/usr/bin/{name}",
        )
        self.assertFalse(result.ok)
        self.assertIn("user.name and user.email", result.detail)
        self.assertIn("git config --file ~/.gitconfig user.name", result.fix)
        self.assertIn("git config --file ~/.gitconfig user.email", result.fix)

    def test_missing_email_only_fails(self):
        result = check_host.check_git_identity(
            run=lambda _: check_host.CommandOutput(0, "global\tuser.name=Test User\n"),
            which=lambda name: f"/usr/bin/{name}",
        )
        self.assertFalse(result.ok)
        self.assertIn("user.email", result.detail)
        self.assertNotIn("user.name", result.detail)

    def test_local_repo_only_identity_does_not_satisfy_global_check(self):
        output = (
            "local\tuser.name=Repo Local\n"
            "local\tuser.email=local@example.invalid\n"
            "worktree\tuser.name=Worktree Only\n"
        )
        result = check_host.check_git_identity(
            run=lambda _: check_host.CommandOutput(0, output),
            which=lambda name: f"/usr/bin/{name}",
        )
        self.assertFalse(result.ok)
        self.assertIn("user.name and user.email", result.detail)

    def test_global_name_and_email_pass_without_echoing_email(self):
        output = (
            "global\tuser.name=Test User\n"
            "global\tuser.email=test-user@example.invalid\n"
        )
        result = check_host.check_git_identity(
            run=lambda _: check_host.CommandOutput(0, output),
            which=lambda name: f"/usr/bin/{name}",
        )
        self.assertTrue(result.ok)
        self.assertNotIn("test-user@example.invalid", result.detail)

    def test_last_wins_empty_global_override_fails(self):
        output = (
            "global\tuser.name=Test User\n"
            "global\tuser.email=test-user@example.invalid\n"
            "global\tuser.email=\n"
        )
        result = check_host.check_git_identity(
            run=lambda _: check_host.CommandOutput(0, output),
            which=lambda name: f"/usr/bin/{name}",
        )
        self.assertFalse(result.ok)
        self.assertIn("user.email", result.detail)


class CheckGitCredentialTests(unittest.TestCase):
    VALID_CONFIG = (
        "system\tcredential.helper=osxkeychain\n"
        "global\tcredential.https://github.com.helper=\n"
        "global\tcredential.https://github.com.helper=!/opt/homebrew/bin/gh auth git-credential\n"
    )
    VALID_FILL = check_host.CommandOutput(
        0,
        "protocol=https\nhost=github.com\nusername=octocat\npassword=gho_secret_token_do_not_echo\n",
    )

    def test_missing_git_binary_fails(self):
        result = check_host.check_git_credential(which=lambda _: None)
        self.assertFalse(result.ok)
        self.assertIn("not found", result.detail)

    def test_git_config_error_fails(self):
        result = check_host.check_git_credential(
            run=lambda _: check_host.CommandOutput(128, "", "fatal: bad config line"),
            which=lambda name: f"/usr/bin/{name}",
            credential_fill=lambda _: self.VALID_FILL,
        )
        self.assertFalse(result.ok)
        self.assertIn("bad config line", result.detail)

    def test_missing_helper_fails_and_suggests_gh_setup_git(self):
        result = check_host.check_git_credential(
            run=lambda _: check_host.CommandOutput(0, "global\tuser.name=Test\n"),
            which=lambda name: f"/usr/bin/{name}",
            credential_fill=lambda _: self.VALID_FILL,
        )
        self.assertFalse(result.ok)
        self.assertIn("no global gh auth git-credential helper", result.detail)
        self.assertIn("gh auth setup-git --hostname github.com", result.fix)

    def test_system_osxkeychain_only_fails(self):
        result = check_host.check_git_credential(
            run=lambda _: check_host.CommandOutput(0, "system\tcredential.helper=osxkeychain\n"),
            which=lambda name: f"/usr/bin/{name}",
            credential_fill=lambda _: self.VALID_FILL,
        )
        self.assertFalse(result.ok)
        self.assertIn("osxkeychain", result.detail)

    def test_gh_helper_without_empty_reset_after_osxkeychain_fails(self):
        output = (
            "system\tcredential.helper=osxkeychain\n"
            "global\tcredential.https://github.com.helper=!/opt/homebrew/bin/gh auth git-credential\n"
        )
        result = check_host.check_git_credential(
            run=lambda _: check_host.CommandOutput(0, output),
            which=lambda name: f"/usr/bin/{name}",
            credential_fill=lambda _: self.VALID_FILL,
        )
        self.assertFalse(result.ok)
        self.assertIn("inherits credential helper", result.detail)
        self.assertIn("osxkeychain", result.detail)

    def test_unknown_scope_osxkeychain_only_fails(self):
        result = check_host.check_git_credential(
            run=lambda _: check_host.CommandOutput(0, "unknown\tcredential.helper=osxkeychain\n"),
            which=lambda name: f"/usr/bin/{name}",
            credential_fill=lambda _: self.VALID_FILL,
        )
        self.assertFalse(result.ok)
        self.assertIn("osxkeychain", result.detail)

    def test_gh_helper_without_empty_reset_after_unknown_scope_osxkeychain_fails(self):
        output = (
            "unknown\tcredential.helper=osxkeychain\n"
            "global\tcredential.https://github.com.helper=!/opt/homebrew/bin/gh auth git-credential\n"
        )
        result = check_host.check_git_credential(
            run=lambda _: check_host.CommandOutput(0, output),
            which=lambda name: f"/usr/bin/{name}",
            credential_fill=lambda _: self.VALID_FILL,
        )
        self.assertFalse(result.ok)
        self.assertIn("inherits credential helper", result.detail)
        self.assertIn("osxkeychain", result.detail)

    def test_unknown_scope_osxkeychain_reset_by_global_empty_helper_passes(self):
        output = (
            "unknown\tcredential.helper=osxkeychain\n"
            "global\tcredential.https://github.com.helper=\n"
            "global\tcredential.https://github.com.helper=!/opt/homebrew/bin/gh auth git-credential\n"
        )
        result = check_host.check_git_credential(
            run=lambda _: check_host.CommandOutput(0, output),
            which=lambda name: f"/usr/bin/{name}",
            credential_fill=lambda _: self.VALID_FILL,
        )
        self.assertTrue(result.ok)

    def test_repo_local_only_helper_does_not_satisfy_global_check(self):
        output = (
            "local\tcredential.https://github.com.helper=\n"
            "local\tcredential.https://github.com.helper=!/usr/bin/gh auth git-credential\n"
        )
        result = check_host.check_git_credential(
            run=lambda _: check_host.CommandOutput(0, output),
            which=lambda name: f"/usr/bin/{name}",
            credential_fill=lambda _: self.VALID_FILL,
        )
        self.assertFalse(result.ok)
        self.assertIn("no global gh auth git-credential helper", result.detail)

    def test_later_empty_reset_clears_gh_helper_and_fails(self):
        output = (
            "global\tcredential.https://github.com.helper=!/usr/bin/gh auth git-credential\n"
            "global\tcredential.https://github.com.helper=\n"
        )
        result = check_host.check_git_credential(
            run=lambda _: check_host.CommandOutput(0, output),
            which=lambda name: f"/usr/bin/{name}",
            credential_fill=lambda _: self.VALID_FILL,
        )
        self.assertFalse(result.ok)

    def test_failed_credential_fill_fails_without_leaking_secret(self):
        result = check_host.check_git_credential(
            run=lambda _: check_host.CommandOutput(0, self.VALID_CONFIG),
            which=lambda name: f"/usr/bin/{name}",
            credential_fill=lambda _: check_host.CommandOutput(
                128,
                "password=gho_must_not_leak\n",
                "fatal: could not read Username for 'https://github.com': terminal prompts disabled\n",
            ),
        )
        self.assertFalse(result.ok)
        self.assertIn("could not read Username", result.detail)
        self.assertNotIn("gho_must_not_leak", result.detail)

    def test_incomplete_credential_fill_fails(self):
        result = check_host.check_git_credential(
            run=lambda _: check_host.CommandOutput(0, self.VALID_CONFIG),
            which=lambda name: f"/usr/bin/{name}",
            credential_fill=lambda _: check_host.CommandOutput(0, "protocol=https\nhost=github.com\nusername=octocat\n"),
        )
        self.assertFalse(result.ok)
        self.assertIn("incomplete credentials", result.detail)

    def test_valid_config_and_fill_passes_without_echoing_credentials(self):
        result = check_host.check_git_credential(
            run=lambda _: check_host.CommandOutput(0, self.VALID_CONFIG),
            which=lambda name: f"/usr/bin/{name}",
            credential_fill=lambda _: self.VALID_FILL,
        )
        self.assertTrue(result.ok)
        self.assertNotIn("octocat", result.detail)
        self.assertNotIn("gho_secret_token_do_not_echo", result.detail)


class CheckCargoDenyTests(unittest.TestCase):
    def test_missing_cargo_deny_fails(self):
        result = check_host.check_cargo_deny(which=lambda _: None)
        self.assertFalse(result.ok)
        self.assertIn("not found", result.detail)

    def test_old_version_0_18_5_fails_for_cvss4(self):
        result = check_host.check_cargo_deny(
            run=lambda _: check_host.CommandOutput(0, "cargo-deny 0.18.5\n"),
            which=lambda name: f"/Users/example/.cargo/bin/{name}",
        )
        self.assertFalse(result.ok)
        self.assertIn("0.18.5", result.detail)
        self.assertIn("CVSS:4.0", result.detail)

    def test_version_0_19_0_and_0_22_3_pass(self):
        for ver in ("0.19.0", "0.22.3"):
            with self.subTest(ver=ver):
                result = check_host.check_cargo_deny(
                    run=lambda _, v=ver: check_host.CommandOutput(0, f"cargo-deny {v}\n"),
                    which=lambda name: f"/usr/local/bin/{name}",
                )
                self.assertTrue(result.ok)
                self.assertIn(ver, result.detail)

    def test_unparseable_version_fails(self):
        result = check_host.check_cargo_deny(
            run=lambda _: check_host.CommandOutput(0, "cargo-deny dev\n"),
            which=lambda name: f"/usr/local/bin/{name}",
        )
        self.assertFalse(result.ok)
        self.assertIn("could not parse", result.detail)


class CheckPostgresTests(unittest.TestCase):
    def test_skip_postgres_passes_marked_skipped(self):
        result = check_host.check_postgres(skip=True)
        self.assertTrue(result.ok)
        self.assertTrue(result.skipped)

    def test_pg_isready_and_psql_pg17_passes(self):
        seen = []

        def fake_run(cmd):
            seen.append(list(cmd))
            if cmd[0].endswith("/psql"):
                return check_host.CommandOutput(0, "17.12\n")
            return check_host.CommandOutput(0, "127.0.0.1:54329 - accepting connections\n")

        result = check_host.check_postgres(
            run=fake_run,
            which=lambda name: f"/usr/bin/{name}" if name in ("pg_isready", "psql") else None,
            platform="linux",
        )
        self.assertTrue(result.ok)
        self.assertIn("17.12", result.detail)
        self.assertEqual(
            seen,
            [
                ["/usr/bin/pg_isready", "-h", "127.0.0.1", "-p", "54329", "-U", "kbrag", "-d", "kbrag"],
                ["/usr/bin/psql", "-h", "127.0.0.1", "-p", "54329", "-U", "kbrag", "-d", "kbrag", "-w", "-Atc", "SHOW server_version;"],
            ],
        )

    def test_pg_isready_without_psql_passes(self):
        seen = []

        def fake_run(cmd):
            seen.append(list(cmd))
            return check_host.CommandOutput(0, "127.0.0.1:54329 - accepting connections\n")

        result = check_host.check_postgres(
            run=fake_run,
            which=lambda name: "/usr/local/bin/pg_isready" if name == "pg_isready" else None,
        )
        self.assertTrue(result.ok)
        self.assertEqual(
            seen,
            [["/usr/local/bin/pg_isready", "-h", "127.0.0.1", "-p", "54329", "-U", "kbrag", "-d", "kbrag"]],
        )

    def test_wrong_postgres_major_version_fails(self):
        def fake_run(cmd):
            if cmd[0].endswith("/psql"):
                return check_host.CommandOutput(0, "18.7\n")
            return check_host.CommandOutput(0, "127.0.0.1:54329 - accepting connections\n")

        result = check_host.check_postgres(
            run=fake_run,
            which=lambda name: f"/usr/bin/{name}" if name in ("pg_isready", "psql") else None,
            platform="linux",
        )
        self.assertFalse(result.ok)
        self.assertIn("18.7", result.detail)
        self.assertIn("PostgreSQL 17", result.detail)

    def test_wrong_major_version_allowed_when_expected_major_disabled(self):
        def fake_run(cmd):
            if cmd[0].endswith("/psql"):
                return check_host.CommandOutput(0, "18.7\n")
            return check_host.CommandOutput(0, "127.0.0.1:54329 - accepting connections\n")

        result = check_host.check_postgres(
            run=fake_run,
            which=lambda name: f"/usr/bin/{name}" if name in ("pg_isready", "psql") else None,
            expected_major=None,
            platform="linux",
        )
        self.assertTrue(result.ok)
        self.assertIn("18.7", result.detail)

    def test_psql_missing_database_or_role_fails(self):
        def fake_run(cmd):
            if cmd[0].endswith("/psql"):
                return check_host.CommandOutput(2, "", 'psql: error: FATAL:  database "kbrag" does not exist\n')
            return check_host.CommandOutput(0, "127.0.0.1:54329 - accepting connections\n")

        result = check_host.check_postgres(
            run=fake_run,
            which=lambda name: f"/usr/bin/{name}" if name in ("pg_isready", "psql") else None,
            platform="linux",
        )
        self.assertFalse(result.ok)
        self.assertIn('database "kbrag" does not exist', result.detail)

    def test_psql_no_password_supplied_passes_with_unverified_note(self):
        def fake_run(cmd):
            if cmd[0].endswith("/psql"):
                return check_host.CommandOutput(2, "", "psql: error: fe_sendauth: no password supplied\n")
            return check_host.CommandOutput(0, "127.0.0.1:54329 - accepting connections\n")

        result = check_host.check_postgres(
            run=fake_run,
            which=lambda name: f"/usr/bin/{name}" if name in ("pg_isready", "psql") else None,
            platform="linux",
        )
        self.assertTrue(result.ok)
        self.assertIn("version unverified", result.detail)

    def test_psql_password_auth_failed_fails(self):
        def fake_run(cmd):
            if cmd[0].endswith("/psql"):
                return check_host.CommandOutput(2, "", 'psql: error: FATAL:  password authentication failed for user "kbrag"\n')
            return check_host.CommandOutput(0, "127.0.0.1:54329 - accepting connections\n")

        result = check_host.check_postgres(
            run=fake_run,
            which=lambda name: f"/usr/bin/{name}" if name in ("pg_isready", "psql") else None,
            platform="linux",
        )
        self.assertFalse(result.ok)
        self.assertIn("password authentication failed", result.detail)

    def test_tcp_fallback_when_pg_isready_absent(self):
        result = check_host.check_postgres(
            which=lambda _: None,
            tcp_probe=lambda host, port, timeout: (host, port) == ("127.0.0.1", 54329),
        )
        self.assertTrue(result.ok)
        self.assertIn("TCP port reachable", result.detail)

    def test_unreachable_without_docker_on_macos_suggests_postgres_or_docker(self):
        result = check_host.check_postgres(
            which=lambda _: None,
            tcp_probe=lambda _h, _p, _t: False,
            platform="darwin",
        )
        self.assertFalse(result.ok)
        self.assertIn("Postgres 17", result.fix)
        self.assertIn("Docker/Colima", result.fix)

    def test_unreachable_with_stopped_docker_on_macos_suggests_colima_start(self):
        def fake_which(name):
            return "/usr/local/bin/docker" if name == "docker" else None

        result = check_host.check_postgres(
            run=lambda _: check_host.CommandOutput(1, "", "Cannot connect to Docker daemon"),
            which=fake_which,
            tcp_probe=lambda _h, _p, _t: False,
            platform="darwin",
        )
        self.assertFalse(result.ok)
        self.assertIn("colima start", result.fix)

    def test_unreachable_linux_docker_sock_permission_denied_without_initdb(self):
        def fake_which(name):
            return "/usr/bin/docker" if name == "docker" else None

        result = check_host.check_postgres(
            run=lambda _: check_host.CommandOutput(
                1,
                "",
                "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock",
            ),
            which=fake_which,
            tcp_probe=lambda _h, _p, _t: False,
            platform="linux",
        )
        self.assertFalse(result.ok)
        self.assertIn("docker.sock permission denied", result.detail)
        self.assertIn("no local postgres/initdb binary", result.detail)
        self.assertIn("postgres:17-alpine", result.fix)
        self.assertNotIn("colima", result.fix.lower())
        self.assertNotIn("Postgres.app", result.fix)

    def test_unreachable_linux_stopped_docker_suggests_systemctl(self):
        def fake_which(name):
            return "/usr/bin/docker" if name == "docker" else None

        result = check_host.check_postgres(
            run=lambda _: check_host.CommandOutput(1, "", "Cannot connect to the Docker daemon"),
            which=fake_which,
            tcp_probe=lambda _h, _p, _t: False,
            platform="linux",
        )
        self.assertFalse(result.ok)
        self.assertIn("systemctl enable --now docker", result.fix)
        self.assertNotIn("colima", result.fix.lower())

    def test_unreachable_linux_without_docker_or_pg_bins_avoids_macos_hints(self):
        result = check_host.check_postgres(
            which=lambda _: None,
            tcp_probe=lambda _h, _p, _t: False,
            platform="linux",
        )
        self.assertFalse(result.ok)
        self.assertIn("neither docker nor local postgres/initdb", result.detail)
        self.assertIn("PostgreSQL 17", result.fix)
        self.assertNotIn("Postgres.app", result.fix)
        self.assertNotIn("Colima", result.fix)

    def test_unreachable_linux_with_working_docker_suggests_persistent_container(self):
        def fake_which(name):
            return "/usr/bin/docker" if name == "docker" else None

        result = check_host.check_postgres(
            run=lambda _: check_host.CommandOutput(0, "Server Version: 28.0.0\n"),
            which=fake_which,
            tcp_probe=lambda _h, _p, _t: False,
            platform="linux",
        )
        self.assertFalse(result.ok)
        self.assertIn("postgres:17-alpine", result.fix)
        self.assertIn("127.0.0.1:54329", result.fix)


class CheckTailscaleKeyExpiryTests(unittest.TestCase):
    NOW = datetime(2027, 1, 1, 12, 0, 0, tzinfo=timezone.utc)

    def test_missing_tailscale_binary_is_skipped(self):
        result = check_host.check_tailscale_key_expiry(which=lambda _: None, now=self.NOW)
        self.assertTrue(result.ok)
        self.assertTrue(result.skipped)

    def test_tailscale_command_failure_fails(self):
        result = check_host.check_tailscale_key_expiry(
            run=lambda _: check_host.CommandOutput(1, "", "failed to connect to local tailscaled"),
            which=lambda name: f"/usr/bin/{name}",
            now=self.NOW,
        )
        self.assertFalse(result.ok)
        self.assertIn("tailscaled", result.detail)

    def test_invalid_json_fails(self):
        result = check_host.check_tailscale_key_expiry(
            run=lambda _: check_host.CommandOutput(0, "{not-json"),
            which=lambda name: f"/usr/bin/{name}",
            now=self.NOW,
        )
        self.assertFalse(result.ok)
        self.assertIn("could not parse", result.detail)

    def test_stopped_backend_state_fails(self):
        payload = json.dumps({"BackendState": "Stopped", "Self": {}})
        result = check_host.check_tailscale_key_expiry(
            run=lambda _: check_host.CommandOutput(0, payload),
            which=lambda name: f"/usr/bin/{name}",
            now=self.NOW,
        )
        self.assertFalse(result.ok)
        self.assertIn("Stopped", result.detail)

    def test_disabled_key_expiry_variants_pass(self):
        for self_obj in (
            {"HostName": "worker-host"},
            {"HostName": "worker-host", "KeyExpiry": None},
            {"HostName": "worker-host", "KeyExpiry": ""},
            {"HostName": "worker-host", "KeyExpiry": "0001-01-01T00:00:00Z"},
        ):
            with self.subTest(self_obj=self_obj):
                payload = json.dumps({"BackendState": "Running", "Self": self_obj})
                result = check_host.check_tailscale_key_expiry(
                    run=lambda _, p=payload: check_host.CommandOutput(0, p),
                    which=lambda name: f"/usr/bin/{name}",
                    now=self.NOW,
                )
                self.assertTrue(result.ok)
                self.assertFalse(result.skipped)
                self.assertIn("disabled", result.detail)

    def test_future_key_expiry_fails_with_days_remaining(self):
        payload = json.dumps(
            {
                "BackendState": "Running",
                "Self": {"HostName": "worker-host", "KeyExpiry": "2027-06-27T11:10:27.123456789Z"},
            }
        )
        result = check_host.check_tailscale_key_expiry(
            run=lambda _: check_host.CommandOutput(0, payload),
            which=lambda name: f"/usr/bin/{name}",
            now=self.NOW,
        )
        self.assertFalse(result.ok)
        self.assertIn("2027-06-27T11:10:27.123456789Z", result.detail)
        self.assertIn("in 176d", result.detail)
        self.assertIn("Disable key expiry", result.fix)

    def test_expired_key_fails_with_days_ago(self):
        payload = json.dumps(
            {
                "BackendState": "Running",
                "Self": {"HostName": "worker-host", "KeyExpiry": "2026-12-22T12:00:00Z"},
            }
        )
        result = check_host.check_tailscale_key_expiry(
            run=lambda _: check_host.CommandOutput(0, payload),
            which=lambda name: f"/usr/bin/{name}",
            now=self.NOW,
        )
        self.assertFalse(result.ok)
        self.assertIn("expired", result.detail)
        self.assertIn("10d ago", result.detail)
        self.assertIn("sudo tailscale up", result.fix)

    def test_unparseable_key_expiry_fails(self):
        payload = json.dumps({"BackendState": "Running", "Self": {"KeyExpiry": "soon"}})
        result = check_host.check_tailscale_key_expiry(
            run=lambda _: check_host.CommandOutput(0, payload),
            which=lambda name: f"/usr/bin/{name}",
            now=self.NOW,
        )
        self.assertFalse(result.ok)
        self.assertIn("soon", result.detail)


class CheckLinuxTmpTmpfsTests(unittest.TestCase):
    def test_skipped_on_macos(self):
        result = check_host.check_linux_tmp_tmpfs(platform="darwin")
        self.assertTrue(result.ok)
        self.assertTrue(result.skipped)

    def test_missing_mounts_file_fails(self):
        result = check_host.check_linux_tmp_tmpfs(
            platform="linux",
            mounts_path=Path("/nonexistent/proc/mounts"),
        )
        self.assertFalse(result.ok)
        self.assertIn("could not read", result.detail)

    def test_tmp_mounted_as_tmpfs_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            mounts = Path(tmp) / "mounts"
            mounts.write_text(
                "/dev/nvme0n1p2 / btrfs rw,relatime 0 0\n"
                "tmpfs /tmp tmpfs rw,nosuid,nodev,nr_inodes=1048576,inode64,huge=advise,usrquota 0 0\n",
                encoding="utf-8",
            )
            result = check_host.check_linux_tmp_tmpfs(platform="linux", mounts_path=mounts)
            self.assertFalse(result.ok)
            self.assertIn("tmpfs", result.detail)
            self.assertIn("systemctl mask tmp.mount", result.fix)

    def test_tmp_on_root_btrfs_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            mounts = Path(tmp) / "mounts"
            mounts.write_text(
                "/dev/nvme0n1p2 / btrfs rw,relatime 0 0\n"
                "tmpfs /run tmpfs rw,nosuid,nodev 0 0\n",
                encoding="utf-8",
            )
            result = check_host.check_linux_tmp_tmpfs(platform="linux", mounts_path=mounts)
            self.assertTrue(result.ok)
            self.assertIn("btrfs", result.detail)

    def test_last_mount_for_tmp_wins(self):
        with tempfile.TemporaryDirectory() as tmp:
            mounts = Path(tmp) / "mounts"
            mounts.write_text(
                "/dev/nvme0n1p2 / ext4 rw 0 0\n"
                "tmpfs /tmp tmpfs rw 0 0\n"
                "/dev/nvme0n1p3 /tmp ext4 rw 0 0\n",
                encoding="utf-8",
            )
            result = check_host.check_linux_tmp_tmpfs(platform="linux", mounts_path=mounts)
            self.assertTrue(result.ok)
            self.assertIn("ext4", result.detail)

    def test_tmp_inheriting_tmpfs_root_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            mounts = Path(tmp) / "mounts"
            mounts.write_text("tmpfs / tmpfs rw 0 0\n", encoding="utf-8")
            result = check_host.check_linux_tmp_tmpfs(platform="linux", mounts_path=mounts)
            self.assertFalse(result.ok)


class CheckRaplPl1CapTests(unittest.TestCase):
    def test_skipped_on_macos(self):
        result = check_host.check_rapl_pl1_cap(platform="darwin")
        self.assertTrue(result.ok)
        self.assertTrue(result.skipped)

    def test_skipped_when_dmi_missing(self):
        result = check_host.check_rapl_pl1_cap(
            platform="linux",
            dmi_product_path=Path("/nonexistent/product_name"),
        )
        self.assertTrue(result.ok)
        self.assertTrue(result.skipped)

    def test_skipped_on_non_target_hardware(self):
        with tempfile.TemporaryDirectory() as tmp:
            dmi = Path(tmp) / "product_name"
            dmi.write_text("ThinkPad X1 Carbon Gen 11\n", encoding="utf-8")
            result = check_host.check_rapl_pl1_cap(platform="linux", dmi_product_path=dmi)
            self.assertTrue(result.ok)
            self.assertTrue(result.skipped)

    def test_macbookpro15_1_missing_rapl_file_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            dmi = Path(tmp) / "product_name"
            dmi.write_text("MacBookPro15,1\n", encoding="utf-8")
            result = check_host.check_rapl_pl1_cap(
                platform="linux",
                dmi_product_path=dmi,
                rapl_pl1_path=Path(tmp) / "missing_pl1",
            )
            self.assertFalse(result.ok)
            self.assertIn("could not read", result.detail)

    def test_macbookpro15_1_drifted_100w_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            dmi = Path(tmp) / "product_name"
            pl1 = Path(tmp) / "constraint_0_power_limit_uw"
            dmi.write_text("MacBookPro15,1\n", encoding="utf-8")
            pl1.write_text("100000000\n", encoding="utf-8")
            result = check_host.check_rapl_pl1_cap(
                platform="linux",
                dmi_product_path=dmi,
                rapl_pl1_path=pl1,
            )
            self.assertFalse(result.ok)
            self.assertIn("100.0 W", result.detail)
            self.assertIn("> 35 W", result.detail)
            self.assertIn("35000000", result.fix)

    def test_macbookpro15_1_at_or_below_35w_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            dmi = Path(tmp) / "product_name"
            pl1 = Path(tmp) / "constraint_0_power_limit_uw"
            dmi.write_text("MacBookPro15,1\n", encoding="utf-8")
            for uw in ("35000000", "28000000"):
                with self.subTest(uw=uw):
                    pl1.write_text(f"{uw}\n", encoding="utf-8")
                    result = check_host.check_rapl_pl1_cap(
                        platform="linux",
                        dmi_product_path=dmi,
                        rapl_pl1_path=pl1,
                    )
                    self.assertTrue(result.ok)
                    self.assertFalse(result.skipped)

    def test_macbookpro15_1_slightly_above_35w_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            dmi = Path(tmp) / "product_name"
            pl1 = Path(tmp) / "constraint_0_power_limit_uw"
            dmi.write_text("MacBookPro15,1\n", encoding="utf-8")
            pl1.write_text("35000001\n", encoding="utf-8")
            result = check_host.check_rapl_pl1_cap(
                platform="linux",
                dmi_product_path=dmi,
                rapl_pl1_path=pl1,
            )
            self.assertFalse(result.ok)

    def test_macbookpro15_1_invalid_rapl_value_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            dmi = Path(tmp) / "product_name"
            pl1 = Path(tmp) / "constraint_0_power_limit_uw"
            dmi.write_text("MacBookPro15,1\n", encoding="utf-8")
            for bad in ("not-a-number", "0", "-5"):
                with self.subTest(bad=bad):
                    pl1.write_text(f"{bad}\n", encoding="utf-8")
                    result = check_host.check_rapl_pl1_cap(
                        platform="linux",
                        dmi_product_path=dmi,
                        rapl_pl1_path=pl1,
                    )
                    self.assertFalse(result.ok)


class CheckGitTmpPacksTests(unittest.TestCase):
    NOW_TS = 1_800_000_000.0

    def test_no_existing_roots_is_skipped(self):
        result = check_host.check_git_tmp_packs(
            scan_roots=[Path("/nonexistent/workspace/root")],
            now_ts=self.NOW_TS,
        )
        self.assertTrue(result.ok)
        self.assertTrue(result.skipped)

    def test_clean_repo_and_fresh_tmp_pack_pass(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "Developer"
            pack_dir = root / "dotfiles" / ".git" / "objects" / "pack"
            pack_dir.mkdir(parents=True)
            fresh = pack_dir / "tmp_pack_active123"
            fresh.write_bytes(b"x" * 2048)
            os.utime(fresh, (self.NOW_TS - 300, self.NOW_TS - 300))

            result = check_host.check_git_tmp_packs(
                scan_roots=[root],
                min_age_seconds=3600.0,
                now_ts=self.NOW_TS,
            )
            self.assertTrue(result.ok)
            self.assertIn("1 repo pack dir(s)", result.detail)

    def test_stale_tmp_pack_in_normal_and_bare_repos_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "Developer"
            pack1 = root / "app" / ".git" / "objects" / "pack"
            pack1.mkdir(parents=True)
            leak1 = pack1 / "tmp_pack_abcdef"
            leak1.write_bytes(b"a" * 4096)
            os.utime(leak1, (self.NOW_TS - 7200, self.NOW_TS - 7200))

            bare = root / "mirror.git"
            (bare / "objects" / "pack").mkdir(parents=True)
            (bare / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
            leak2 = bare / "objects" / "pack" / "tmp_pack_999999"
            leak2.write_bytes(b"b" * 8192)
            os.utime(leak2, (self.NOW_TS - 90000, self.NOW_TS - 90000))

            result = check_host.check_git_tmp_packs(
                scan_roots=[root],
                min_age_seconds=3600.0,
                now_ts=self.NOW_TS,
            )
            self.assertFalse(result.ok)
            self.assertIn("2 leftover git tmp_pack_*", result.detail)
            self.assertIn("tmp_pack_999999", result.detail)
            self.assertIn("tmp_pack_abcdef", result.detail)

    def test_working_tree_is_not_walked(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "Developer"
            repo = root / "monorepo"
            (repo / ".git" / "objects" / "pack").mkdir(parents=True)
            nested_fake = repo / "fixtures" / "fake_repo" / ".git" / "objects" / "pack"
            nested_fake.mkdir(parents=True)
            decoy = nested_fake / "tmp_pack_fixture"
            decoy.write_bytes(b"z" * 1024)
            os.utime(decoy, (self.NOW_TS - 90000, self.NOW_TS - 90000))

            result = check_host.check_git_tmp_packs(
                scan_roots=[root],
                min_age_seconds=3600.0,
                now_ts=self.NOW_TS,
            )
            self.assertTrue(result.ok)

    def test_worktree_commondir_resolves_and_deduplicates_pack_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            main_git = Path(tmp) / "elsewhere" / "main" / ".git"
            pack_dir = main_git / "objects" / "pack"
            wt_gitdir = main_git / "worktrees" / "run-1"
            pack_dir.mkdir(parents=True)
            wt_gitdir.mkdir(parents=True)
            (wt_gitdir / "commondir").write_text("../..\n", encoding="utf-8")

            leak = pack_dir / "tmp_pack_shared"
            leak.write_bytes(b"x" * 2048)
            os.utime(leak, (self.NOW_TS - 7200, self.NOW_TS - 7200))

            wt_root = Path(tmp) / "worktrees"
            wt_dir = wt_root / "repo" / "run-1"
            wt_dir.mkdir(parents=True)
            (wt_dir / ".git").write_text(f"gitdir: {wt_gitdir}\n", encoding="utf-8")

            result = check_host.check_git_tmp_packs(
                scan_roots=[wt_root, main_git.parent.parent],
                min_age_seconds=3600.0,
                now_ts=self.NOW_TS,
            )
            self.assertFalse(result.ok)
            self.assertIn("1 leftover git tmp_pack_*", result.detail)

    def test_vanishing_tmp_pack_mid_scan_does_not_crash(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "Developer"
            pack_dir = root / "repo" / ".git" / "objects" / "pack"
            pack_dir.mkdir(parents=True)

            fake_entry = mock.Mock()
            fake_entry.name = "tmp_pack_raced"
            fake_entry.path = str(pack_dir / "tmp_pack_raced")
            fake_entry.stat.side_effect = FileNotFoundError("renamed by git")

            real_scandir = os.scandir

            def flaky_scandir(path):
                if os.path.realpath(path) == os.path.realpath(pack_dir):
                    cm = mock.MagicMock()
                    cm.__enter__.return_value = [fake_entry]
                    cm.__exit__.return_value = False
                    return cm
                return real_scandir(path)

            with mock.patch("check_host.os.scandir", side_effect=flaky_scandir):
                result = check_host.check_git_tmp_packs(
                    scan_roots=[root],
                    min_age_seconds=3600.0,
                    now_ts=self.NOW_TS,
                )
            self.assertTrue(result.ok)


class CheckOrphanDevServersTests(unittest.TestCase):
    def test_parse_ps_etime(self):
        self.assertEqual(check_host.parse_ps_etime("05:12"), 312)
        self.assertEqual(check_host.parse_ps_etime("17:05:00"), 17 * 3600 + 300)
        self.assertEqual(check_host.parse_ps_etime("1-00:00:00"), 86400)
        self.assertEqual(check_host.parse_ps_etime("08-23:45:42"), 8 * 86400 + 23 * 3600 + 45 * 60 + 42)
        self.assertIsNone(check_host.parse_ps_etime("invalid"))

    def test_missing_ps_binary_is_skipped(self):
        result = check_host.check_orphan_dev_servers(which=lambda _: None)
        self.assertTrue(result.ok)
        self.assertTrue(result.skipped)

    def test_ps_command_failure_fails(self):
        result = check_host.check_orphan_dev_servers(
            run=lambda _: check_host.CommandOutput(1, "", "ps: permission denied"),
            which=lambda name: f"/bin/{name}",
        )
        self.assertFalse(result.ok)
        self.assertIn("ps command failed", result.detail)

    def test_ignores_young_dev_servers_and_benign_long_running_commands(self):
        ps_out = "\n".join(
            [
                "  101     1 23:59:59 node /home/example/app/node_modules/.bin/vite --port 5173",
                "  102     1 10-00:00:00 tail -f /tmp/vite.log",
                "  103     1 05-02:00:00 rg next dev /home/example/Developer",
                "  104     1 03-01:00:00 vim vite.config.ts",
                "  105     1 04-00:00:00 node /srv/prod/dist/server.js",
                "  106     1 04-00:00:00 node /srv/app/node_modules/.bin/next start -p 3000",
                "  107     1 04-00:00:00 uvicorn app.main:app --host 0.0.0.0 --port 8000",
                "  108     1 02-00:00:00 node /app/node_modules/.bin/vite build",
                "  999     1 02-00:00:00 node /app/node_modules/.bin/vite --port 5173",
            ]
        )
        result = check_host.check_orphan_dev_servers(
            run=lambda _: check_host.CommandOutput(0, ps_out),
            which=lambda name: f"/bin/{name}",
            self_pid=999,
        )
        self.assertTrue(result.ok)

    def test_flags_24h_plus_orphan_dev_servers(self):
        ps_out = "\n".join(
            [
                " 1001     1 1-00:00:01 node /home/example/app/node_modules/.bin/vite --host 0.0.0.0",
                " 1002   800 2-04:15:00 node /home/example/web/node_modules/next/dist/bin/next dev -p 3000",
                " 1003     1 1-12:00:00 python3 -m http.server 8000",
                " 1004     1 3-00:00:00 env NODE_ENV=development bun run dev",
                " 1005     1 1-01:00:00 uvicorn app.main:app --reload",
            ]
        )
        result = check_host.check_orphan_dev_servers(
            run=lambda _: check_host.CommandOutput(0, ps_out),
            which=lambda name: f"/bin/{name}",
            self_pid=99999,
        )
        self.assertFalse(result.ok)
        self.assertIn("5 dev server process(es)", result.detail)
        self.assertIn("pid 1004 (bun run dev, 3d 0h)", result.detail)
        self.assertIn("pid 1002 (next dev, 2d 4h)", result.detail)
        self.assertIn("+1 more", result.detail)
        self.assertIn("kill 1004 1002 1003 1005 1001", result.fix)

    def test_match_dev_server_command_variants(self):
        positives = [
            ("node /app/node_modules/vite/bin/vite.js --port 5173", "vite"),
            ("webpack-dev-server --hot", "webpack-dev-server"),
            ("pnpm dev", "pnpm dev"),
            ("npm run dev", "npm run dev"),
            ("bun --hot src/index.ts", "bun --hot"),
            ("npx -y astro dev", "astro dev"),
            ("uv run flask run --port 5000", "flask run"),
            ("flask --app myapp run --port 5000", "flask run"),
            ("bun run --cwd /srv/web dev", "bun run dev"),
            ("python3 manage.py runserver 0.0.0.0:8000", "django runserver"),
            ("esbuild src/app.ts --serve=8000", "esbuild --serve"),
        ]
        for cmd, expected in positives:
            with self.subTest(cmd=cmd):
                self.assertEqual(check_host.match_dev_server_command(cmd), expected)

        negatives = [
            "tail -f /tmp/vite.log",
            "grep -rn 'next dev' /tmp",
            "cat /tmp/webpack-dev-server.out",
            "python3 -c 'print(\"vite\")'",
            "node /srv/prod/index.js",
            "next start",
            "uvicorn app:app",
        ]
        for cmd in negatives:
            with self.subTest(cmd=cmd):
                self.assertIsNone(check_host.match_dev_server_command(cmd))


class MainCliTests(unittest.TestCase):
    VALID_GIT_CONFIG = (
        "global\tuser.name=Test\n"
        "global\tuser.email=test@example.invalid\n"
        "global\tcredential.https://github.com.helper=\n"
        "global\tcredential.https://github.com.helper=!/usr/local/bin/gh auth git-credential\n"
    )
    VALID_FILL = check_host.CommandOutput(
        0,
        "protocol=https\nhost=github.com\nusername=octocat\npassword=gho_fake\n",
    )

    def test_json_output_and_exit_codes(self):
        with tempfile.TemporaryDirectory() as tmp:
            hosts = Path(tmp) / "hosts.yml"
            hosts.write_text("github.com:\n    oauth_token: gho_fake\n", encoding="utf-8")
            os.chmod(hosts, 0o600)

            def fake_run(cmd):
                if "gh" in cmd[0]:
                    return check_host.CommandOutput(0, "ok")
                if cmd[0].endswith("/git") or cmd[0] == "git":
                    return check_host.CommandOutput(0, self.VALID_GIT_CONFIG)
                if "cargo-deny" in cmd[0]:
                    return check_host.CommandOutput(0, "cargo-deny 0.22.3")
                if cmd[0].endswith("/psql"):
                    return check_host.CommandOutput(0, "17.12\n")
                return check_host.CommandOutput(0, "accepting connections")

            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = check_host.main(
                    ["--json", "--gh-hosts-path", str(hosts), "--require-gh-file-token"],
                    run=fake_run,
                    which=lambda name: f"/usr/local/bin/{name}",
                    credential_fill=lambda _: self.VALID_FILL,
                )
            self.assertEqual(rc, 0)
            payload = json.loads(buf.getvalue())
            self.assertTrue(payload["ok"])
            self.assertEqual(
                [c["name"] for c in payload["checks"]],
                ["gh-auth", "git-identity", "git-credential", "cargo-deny", "postgres"],
            )

    def test_failing_check_returns_exit_1(self):
        buf = io.StringIO()

        def fake_run(cmd):
            if "cargo-deny" in cmd[0]:
                return check_host.CommandOutput(0, "cargo-deny 0.18.5")
            if cmd[0].endswith("/git") or cmd[0] == "git":
                return check_host.CommandOutput(0, self.VALID_GIT_CONFIG)
            return check_host.CommandOutput(0, "ok")

        with contextlib.redirect_stdout(buf):
            rc = check_host.main(
                ["--no-require-gh-file-token", "--skip-postgres"],
                run=fake_run,
                which=lambda name: f"/usr/local/bin/{name}",
                credential_fill=lambda _: self.VALID_FILL,
            )
        self.assertEqual(rc, 1)
        self.assertIn("[FAIL] cargo-deny", buf.getvalue())

    def test_invalid_port_rejected(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as ctx:
            check_host.build_parser().parse_args(["--pg-port", "70000"])
        self.assertEqual(ctx.exception.code, 2)

    def test_invalid_pg_major_rejected(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as ctx:
            check_host.build_parser().parse_args(["--pg-major", "-1"])
        self.assertEqual(ctx.exception.code, 2)

    def test_pg_major_zero_disables_version_mismatch_failure(self):
        buf = io.StringIO()

        def fake_run(cmd):
            if "gh" in cmd[0]:
                return check_host.CommandOutput(0, "ok")
            if cmd[0].endswith("/git") or cmd[0] == "git":
                return check_host.CommandOutput(0, self.VALID_GIT_CONFIG)
            if "cargo-deny" in cmd[0]:
                return check_host.CommandOutput(0, "cargo-deny 0.22.3")
            if cmd[0].endswith("/psql"):
                return check_host.CommandOutput(0, "18.7\n")
            return check_host.CommandOutput(0, "accepting connections")

        with contextlib.redirect_stdout(buf):
            rc = check_host.main(
                ["--no-require-gh-file-token", "--pg-major", "0"],
                run=fake_run,
                which=lambda name: f"/usr/bin/{name}",
                credential_fill=lambda _: self.VALID_FILL,
                platform="linux",
            )
        self.assertEqual(rc, 0)
        self.assertIn("Postgres 18.7 accepting connections", buf.getvalue())


    def test_doctor_json_includes_all_probes_and_passes_when_healthy(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            hosts = root / "hosts.yml"
            hosts.write_text("github.com:\n    oauth_token: gho_fake\n", encoding="utf-8")
            os.chmod(hosts, 0o600)

            mounts = root / "mounts"
            mounts.write_text("/dev/nvme0n1p2 / btrfs rw 0 0\n", encoding="utf-8")
            dmi = root / "product_name"
            dmi.write_text("MacBookPro15,1\n", encoding="utf-8")
            pl1 = root / "constraint_0_power_limit_uw"
            pl1.write_text("35000000\n", encoding="utf-8")
            repo_pack = root / "repos" / "demo" / ".git" / "objects" / "pack"
            repo_pack.mkdir(parents=True)

            def fake_run(cmd):
                if "gh" in cmd[0]:
                    return check_host.CommandOutput(0, "ok")
                if cmd[0].endswith("/git") or cmd[0] == "git":
                    return check_host.CommandOutput(0, self.VALID_GIT_CONFIG)
                if "cargo-deny" in cmd[0]:
                    return check_host.CommandOutput(0, "cargo-deny 0.22.3")
                if cmd[0].endswith("/psql"):
                    return check_host.CommandOutput(0, "17.12\n")
                if "tailscale" in cmd[0]:
                    return check_host.CommandOutput(
                        0, json.dumps({"BackendState": "Running", "Self": {"KeyExpiry": None}})
                    )
                if cmd[0].endswith("/ps"):
                    return check_host.CommandOutput(0, "    1     0 10-00:00:00 /sbin/init\n")
                return check_host.CommandOutput(0, "accepting connections")

            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = check_host.main(
                    [
                        "--doctor",
                        "--json",
                        "--gh-hosts-path",
                        str(hosts),
                        "--require-gh-file-token",
                        "--git-scan-root",
                        str(root / "repos"),
                    ],
                    run=fake_run,
                    which=lambda name: f"/usr/bin/{name}",
                    credential_fill=lambda _: self.VALID_FILL,
                    platform="linux",
                    mounts_path=mounts,
                    dmi_product_path=dmi,
                    rapl_pl1_path=pl1,
                    now=datetime(2027, 1, 1, 12, 0, 0, tzinfo=timezone.utc),
                    now_ts=1_800_000_000.0,
                    self_pid=99999,
                )
            self.assertEqual(rc, 0)
            payload = json.loads(buf.getvalue())
            self.assertTrue(payload["ok"])
            self.assertEqual(
                [c["name"] for c in payload["checks"]],
                [
                    "gh-auth",
                    "git-identity",
                    "git-credential",
                    "cargo-deny",
                    "postgres",
                    "tailscale-key-expiry",
                    "tmp-tmpfs",
                    "rapl-pl1-cap",
                    "git-tmp-packs",
                    "orphan-dev-servers",
                ],
            )

    def test_doctor_probe_failure_returns_exit_1(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            mounts = root / "mounts"
            mounts.write_text("tmpfs /tmp tmpfs rw 0 0\n", encoding="utf-8")
            dmi = root / "product_name"
            dmi.write_text("MacBookPro15,1\n", encoding="utf-8")
            pl1 = root / "constraint_0_power_limit_uw"
            pl1.write_text("100000000\n", encoding="utf-8")
            (root / "repos").mkdir()

            def fake_run(cmd):
                if "gh" in cmd[0]:
                    return check_host.CommandOutput(0, "ok")
                if cmd[0].endswith("/git") or cmd[0] == "git":
                    return check_host.CommandOutput(0, self.VALID_GIT_CONFIG)
                if "cargo-deny" in cmd[0]:
                    return check_host.CommandOutput(0, "cargo-deny 0.22.3")
                if "tailscale" in cmd[0]:
                    return check_host.CommandOutput(
                        0,
                        json.dumps(
                            {
                                "BackendState": "Running",
                                "Self": {"KeyExpiry": "2027-06-27T11:10:27Z"},
                            }
                        ),
                    )
                if cmd[0].endswith("/ps"):
                    return check_host.CommandOutput(0, "")
                return check_host.CommandOutput(0, "ok")

            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = check_host.main(
                    [
                        "--doctor",
                        "--no-require-gh-file-token",
                        "--skip-postgres",
                        "--git-scan-root",
                        str(root / "repos"),
                    ],
                    run=fake_run,
                    which=lambda name: f"/usr/bin/{name}",
                    credential_fill=lambda _: self.VALID_FILL,
                    platform="linux",
                    mounts_path=mounts,
                    dmi_product_path=dmi,
                    rapl_pl1_path=pl1,
                    now=datetime(2027, 1, 1, 12, 0, 0, tzinfo=timezone.utc),
                    now_ts=1_800_000_000.0,
                )
            self.assertEqual(rc, 1)
            out = buf.getvalue()
            self.assertIn("[FAIL] tailscale-key-expiry", out)
            self.assertIn("[FAIL] tmp-tmpfs", out)
            self.assertIn("[FAIL] rapl-pl1-cap", out)

    def test_invalid_doctor_numeric_args_rejected(self):
        for flag, bad in (
            ("--rapl-max-watts", "0"),
            ("--rapl-max-watts", "-5"),
            ("--rapl-max-watts", "nan"),
            ("--tmp-pack-min-age-hours", "-1"),
            ("--orphan-min-age-hours", "0"),
            ("--orphan-min-age-hours", "inf"),
        ):
            with self.subTest(flag=flag, bad=bad):
                with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as ctx:
                    check_host.build_parser().parse_args([flag, bad])
                self.assertEqual(ctx.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
