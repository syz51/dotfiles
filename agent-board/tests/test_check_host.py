from datetime import datetime, timezone
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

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


class DoctorProbesTests(unittest.TestCase):
    def test_tailscale_key_expiry_disabled_passes(self):
        for expiry in (None, "0001-01-01T00:00:00Z"):
            payload = json.dumps({"BackendState": "Running", "Self": {"KeyExpiry": expiry}})
            res = check_host.check_tailscale_key_expiry(
                run=lambda _, p=payload: check_host.CommandOutput(0, p),
                which=lambda name: f"/usr/bin/{name}",
                platform="linux",
            )
            self.assertTrue(res.ok)
            self.assertIn("disabled", res.detail)

        res_non_dict = check_host.check_tailscale_key_expiry(
            run=lambda _: check_host.CommandOutput(0, "null"),
            which=lambda name: f"/usr/bin/{name}",
            platform="linux",
        )
        self.assertFalse(res_non_dict.ok)

    def test_tailscale_key_expiry_respects_timezone_offsets(self):
        # 2027-01-31T02:00:00+08:00 == 2027-01-30T18:00:00Z -> 29 days after 2027-01-01T00:00:00Z
        payload = json.dumps({"BackendState": "Running", "Self": {"KeyExpiry": "2027-01-31T02:00:00+08:00"}})
        now = datetime(2027, 1, 1, tzinfo=timezone.utc)
        res = check_host.check_tailscale_key_expiry(
            run=lambda _: check_host.CommandOutput(0, payload),
            which=lambda name: f"/usr/bin/{name}",
            platform="linux",
            now=now,
            warn_days=30,
        )
        self.assertFalse(res.ok)
        self.assertIn("29 days left", res.detail)

    def test_tailscale_key_expiry_soon_or_required_fails(self):
        payload = json.dumps({"BackendState": "Running", "Self": {"KeyExpiry": "2027-01-15T00:00:00Z"}})
        now = datetime(2027, 1, 1, tzinfo=timezone.utc)
        res = check_host.check_tailscale_key_expiry(
            run=lambda _: check_host.CommandOutput(0, payload),
            which=lambda name: f"/usr/bin/{name}",
            platform="linux",
            now=now,
            warn_days=30,
        )
        self.assertFalse(res.ok)
        self.assertIn("14 days left", res.detail)

        payload_far = json.dumps({"BackendState": "Running", "Self": {"KeyExpiry": "2027-06-27T00:00:00Z"}})
        res_ok = check_host.check_tailscale_key_expiry(
            run=lambda _: check_host.CommandOutput(0, payload_far),
            which=lambda name: f"/usr/bin/{name}",
            platform="linux",
            now=now,
            warn_days=30,
        )
        self.assertTrue(res_ok.ok)
        res_strict = check_host.check_tailscale_key_expiry(
            run=lambda _: check_host.CommandOutput(0, payload_far),
            which=lambda name: f"/usr/bin/{name}",
            platform="linux",
            now=now,
            require_disabled=True,
        )
        self.assertFalse(res_strict.ok)

    def test_linux_tmp_mount_flags_tmpfs_and_skips_macos(self):
        res_mac = check_host.check_linux_tmp_mount(platform="darwin")
        self.assertTrue(res_mac.ok)
        self.assertTrue(res_mac.skipped)

        res_tmpfs = check_host.check_linux_tmp_mount(
            run=lambda _: check_host.CommandOutput(0, "btrfs\ntmpfs\n"),
            platform="linux",
        )
        self.assertFalse(res_tmpfs.ok)
        self.assertIn("tmp.mount", res_tmpfs.fix)

        res_btrfs = check_host.check_linux_tmp_mount(
            run=lambda _: check_host.CommandOutput(0, "btrfs\n"),
            platform="linux",
        )
        self.assertTrue(res_btrfs.ok)
        self.assertIn("btrfs", res_btrfs.detail)

    def test_macbook_rapl_cap_detects_100w_drift_and_passes_22w(self):
        with tempfile.TemporaryDirectory() as tmp:
            dmi = Path(tmp) / "product_name"
            rapl = Path(tmp) / "pl1_uw"
            dmi.write_text("MacBookPro15,1\n", encoding="utf-8")
            rapl.write_text("100000000\n", encoding="utf-8")

            res_bad = check_host.check_macbook_rapl_cap(
                platform="linux", dmi_product_path=dmi, rapl_pl1_path=rapl
            )
            self.assertFalse(res_bad.ok)
            self.assertIn("100.0 W", res_bad.detail)

            rapl.write_text("0\n", encoding="utf-8")
            res_zero = check_host.check_macbook_rapl_cap(
                platform="linux", dmi_product_path=dmi, rapl_pl1_path=rapl
            )
            self.assertFalse(res_zero.ok)
            self.assertIn("unset", res_zero.detail)

            rapl.write_text("22000000\n", encoding="utf-8")
            enabled = Path(tmp) / "enabled"
            enabled.write_text("0\n", encoding="utf-8")
            res_disabled = check_host.check_macbook_rapl_cap(
                platform="linux", dmi_product_path=dmi, rapl_pl1_path=rapl, rapl_enabled_path=enabled
            )
            self.assertFalse(res_disabled.ok)
            self.assertIn("disabled", res_disabled.detail)

            enabled.write_text("1\n", encoding="utf-8")
            res_ok = check_host.check_macbook_rapl_cap(
                platform="linux", dmi_product_path=dmi, rapl_pl1_path=rapl, rapl_enabled_path=enabled
            )
            self.assertTrue(res_ok.ok)
            self.assertIn("22.0 W", res_ok.detail)

            dmi.write_text("ThinkPad X1\n", encoding="utf-8")
            res_skip = check_host.check_macbook_rapl_cap(
                platform="linux", dmi_product_path=dmi, rapl_pl1_path=rapl
            )
            self.assertTrue(res_skip.ok)
            self.assertTrue(res_skip.skipped)

    def test_git_tmp_packs_flags_large_leaks_and_respects_age_and_bare_repos(self):
        with tempfile.TemporaryDirectory() as tmp:
            pack_dir = Path(tmp) / "repo" / ".git" / "objects" / "pack"
            pack_dir.mkdir(parents=True)
            pack = pack_dir / "tmp_pack_deadbeef"
            pack.write_bytes(b"x" * 2048)
            bare_pack_dir = Path(tmp) / "mirror.git" / "objects" / "pack"
            bare_pack_dir.mkdir(parents=True)
            (Path(tmp) / "mirror.git" / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
            bare_pack = bare_pack_dir / "tmp_pack_cafebabe"
            bare_pack.write_bytes(b"y" * 2048)

            # Fresh packs (active fetch) are skipped.
            now_ts = pack.stat().st_mtime + 10
            res_fresh = check_host.check_git_tmp_packs(
                roots=[Path(tmp)], warn_bytes=1024, min_age_secs=1800, now_ts=now_ts
            )
            self.assertTrue(res_fresh.ok)

            # Stale packs across both normal and bare repos are counted.
            old_now = pack.stat().st_mtime + 3600
            res_fail = check_host.check_git_tmp_packs(
                roots=[Path(tmp)], warn_bytes=3000, min_age_secs=1800, now_ts=old_now
            )
            self.assertFalse(res_fail.ok)
            self.assertIn("2 leftover", res_fail.detail)

    def test_orphan_dev_servers_detects_old_reparented_vite_and_skips_services(self):
        ps_out = (
            "   1    0 10-00:00:00 /sbin/systemd\n"
            " 500    1  2-01:00:00 node /home/u/app/node_modules/.bin/vite --port 5173\n"
            " 501  499  3-00:00:00 node /home/u/app/node_modules/.bin/vite --port 5174\n"
            " 502    1     00:15:00 python3 -m http.server 8000\n"
            " 503    1  3-00:00:00 vllm serve --port 8000\n"
            " 504    1  3-00:00:00 node /home/u/vite-dashboard/dist/server.js\n"
            " 505    1  3-00:00:00 npm run dev\n"
        )
        res = check_host.check_orphan_dev_servers(
            run=lambda _: check_host.CommandOutput(0, ps_out),
            is_dedicated_service=lambda pid: pid == "505",
        )
        self.assertFalse(res.ok)
        self.assertIn("1 orphan", res.detail)
        self.assertIn("oldest 2d", res.detail)

        res_clean = check_host.check_orphan_dev_servers(
            run=lambda _: check_host.CommandOutput(0, "1 0 10-00:00:00 /sbin/systemd\n"),
            is_dedicated_service=lambda _: False,
        )
        self.assertTrue(res_clean.ok)

    def test_main_doctor_cli_wiring(self):
        buf = io.StringIO()

        def fake_run(cmd):
            if "gh" in cmd[0]:
                return check_host.CommandOutput(0, "ok")
            if cmd[0].endswith("/git") or cmd[0] == "git":
                return check_host.CommandOutput(0, MainCliTests.VALID_GIT_CONFIG)
            if "cargo-deny" in cmd[0]:
                return check_host.CommandOutput(0, "cargo-deny 0.22.3")
            if "tailscale" in cmd[0]:
                return check_host.CommandOutput(
                    0, json.dumps({"BackendState": "Running", "Self": {"KeyExpiry": None}})
                )
            if cmd[0] == "ps":
                return check_host.CommandOutput(0, "1 0 10-00:00:00 /sbin/launchd\n")
            return check_host.CommandOutput(0, "ok")

        with contextlib.redirect_stdout(buf):
            rc = check_host.main(
                ["--doctor", "--json", "--no-require-gh-file-token", "--skip-postgres"],
                run=fake_run,
                which=lambda name: f"/usr/local/bin/{name}",
                credential_fill=lambda _: MainCliTests.VALID_FILL,
                platform="darwin",
            )
        self.assertEqual(rc, 0)
        payload = json.loads(buf.getvalue())
        self.assertTrue(payload["ok"])
        names = [c["name"] for c in payload["checks"]]
        self.assertEqual(
            names,
            [
                "gh-auth",
                "git-identity",
                "git-credential",
                "cargo-deny",
                "postgres",
                "tailscale-key-expiry",
                "linux-tmp-mount",
                "macbook-rapl-cap",
                "git-tmp-packs",
                "orphan-dev-servers",
            ],
        )


if __name__ == "__main__":
    unittest.main()
