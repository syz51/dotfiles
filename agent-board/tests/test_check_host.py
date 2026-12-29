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

    def test_pg_isready_success_passes(self):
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

    def test_tcp_fallback_when_pg_isready_absent(self):
        result = check_host.check_postgres(
            which=lambda _: None,
            tcp_probe=lambda host, port, timeout: (host, port) == ("127.0.0.1", 54329),
        )
        self.assertTrue(result.ok)
        self.assertIn("TCP port reachable", result.detail)

    def test_unreachable_without_docker_suggests_postgres_or_docker(self):
        result = check_host.check_postgres(
            which=lambda _: None,
            tcp_probe=lambda _h, _p, _t: False,
        )
        self.assertFalse(result.ok)
        self.assertIn("Postgres 17", result.fix)
        self.assertIn("Docker/Colima", result.fix)

    def test_unreachable_with_stopped_docker_suggests_colima_start(self):
        def fake_which(name):
            return "/usr/local/bin/docker" if name == "docker" else None

        result = check_host.check_postgres(
            run=lambda _: check_host.CommandOutput(1, "", "Cannot connect to Docker daemon"),
            which=fake_which,
            tcp_probe=lambda _h, _p, _t: False,
        )
        self.assertFalse(result.ok)
        self.assertIn("colima start", result.fix)


class MainCliTests(unittest.TestCase):
    def test_json_output_and_exit_codes(self):
        with tempfile.TemporaryDirectory() as tmp:
            hosts = Path(tmp) / "hosts.yml"
            hosts.write_text("github.com:\n    oauth_token: gho_fake\n", encoding="utf-8")
            os.chmod(hosts, 0o600)

            def fake_run(cmd):
                if "gh" in cmd[0]:
                    return check_host.CommandOutput(0, "ok")
                if cmd[0].endswith("/git") or cmd[0] == "git":
                    return check_host.CommandOutput(0, "global\tuser.name=Test\nglobal\tuser.email=test@example.invalid\n")
                if "cargo-deny" in cmd[0]:
                    return check_host.CommandOutput(0, "cargo-deny 0.22.3")
                return check_host.CommandOutput(0, "accepting connections")

            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = check_host.main(
                    ["--json", "--gh-hosts-path", str(hosts), "--require-gh-file-token"],
                    run=fake_run,
                    which=lambda name: f"/usr/local/bin/{name}",
                )
            self.assertEqual(rc, 0)
            payload = json.loads(buf.getvalue())
            self.assertTrue(payload["ok"])
            self.assertEqual([c["name"] for c in payload["checks"]], ["gh-auth", "git-identity", "cargo-deny", "postgres"])

    def test_failing_check_returns_exit_1(self):
        buf = io.StringIO()

        def fake_run(cmd):
            if "cargo-deny" in cmd[0]:
                return check_host.CommandOutput(0, "cargo-deny 0.18.5")
            if cmd[0].endswith("/git") or cmd[0] == "git":
                return check_host.CommandOutput(0, "global\tuser.name=Test\nglobal\tuser.email=test@example.invalid\n")
            return check_host.CommandOutput(0, "ok")

        with contextlib.redirect_stdout(buf):
            rc = check_host.main(
                ["--no-require-gh-file-token", "--skip-postgres"],
                run=fake_run,
                which=lambda name: f"/usr/local/bin/{name}",
            )
        self.assertEqual(rc, 1)
        self.assertIn("[FAIL] cargo-deny", buf.getvalue())

    def test_invalid_port_rejected(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as ctx:
            check_host.build_parser().parse_args(["--pg-port", "70000"])
        self.assertEqual(ctx.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
