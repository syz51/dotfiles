"""The tailscale launcher runs Tailscale.app's bundled CLI or falls back to another PATH binary."""
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest

LAUNCHER = Path(__file__).resolve().parent / 'bin' / 'tailscale'
SYSTEM_TOOLS = ('head', 'grep', 'realpath', 'perl')


def make_isolated_bin(
    path: Path,
    tools: tuple[str, ...],
    *,
    search_path: str = '/usr/bin:/bin',
) -> Path:
    """Create a minimal bin directory symlinking only the requested system tools."""
    path.mkdir(parents=True, exist_ok=True)
    for name in tools:
        target = shutil.which(name, path=search_path)
        if target is None:
            raise AssertionError(f'required system tool {name!r} not found in {search_path}')
        link = path / name
        if not link.exists() and not link.is_symlink():
            link.symlink_to(target)
    return path


def make_script(path: Path, body: str, mode: int = 0o755) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text('#!/bin/sh\n' + body)
    path.chmod(mode)
    return path


def fake_app(apps_dir: Path, label: str, exit_code: int = 0) -> Path:
    return make_script(
        apps_dir / 'Tailscale.app' / 'Contents' / 'MacOS' / 'Tailscale',
        f'printf "%s|" "{label}"\n'
        'printf "%s|" "$0"\n'
        'for arg in "$@"; do printf "[%s]" "$arg"; done\n'
        'printf "\\n"\n'
        f'exit {exit_code}\n',
    )


class TailscaleLauncherTest(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp(prefix='tailscale-launcher-test-')).resolve()
        self.addCleanup(subprocess.run, ['rm', '-rf', str(self.root)])
        self.home = self.root / 'home'
        self.home.mkdir()
        self.apps = self.root / 'Applications'
        self.apps.mkdir()
        self.local_bin = self.home / '.local' / 'bin'
        self.local_bin.mkdir(parents=True)
        self.system_bin = make_isolated_bin(self.root / 'system-bin', SYSTEM_TOOLS)
        self.link = self.local_bin / 'tailscale'
        self.link.symlink_to(LAUNCHER)

    def run_launcher(self, *args: str,
                     extra_path: list[Path] | None = None,
                     apps_dir: Path | str | None = None,
                     proxy_socket: Path | str | None = '',
                     proxy_bin: Path | str | None = None,
                     proxy_fallback_dirs: list[Path] | str | None = '',
                     include_system_path: bool = True,
                     extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess:
        path_parts = [str(self.local_bin)]
        if extra_path:
            path_parts.extend(str(p) for p in extra_path)
        if include_system_path:
            path_parts.append(str(self.system_bin))
        env = {
            'HOME': str(self.home),
            'PATH': ':'.join(path_parts),
            'TAILSCALE_APPLICATIONS_DIR': str(self.apps if apps_dir is None else apps_dir),
        }
        if proxy_socket is not None:
            env['TAILSCALE_PROXY_SOCKET'] = str(proxy_socket)
        if proxy_bin is not None:
            env['TAILSCALE_PROXY_BIN'] = str(proxy_bin)
        if proxy_fallback_dirs is not None:
            if isinstance(proxy_fallback_dirs, list):
                env['TAILSCALE_PROXY_FALLBACK_DIRS'] = ':'.join(str(p) for p in proxy_fallback_dirs)
            else:
                env['TAILSCALE_PROXY_FALLBACK_DIRS'] = proxy_fallback_dirs
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            [str(self.link), *args],
            cwd=self.root,
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
        )

    def make_unix_socket(self, name: str = 'tailscaled.socket', listen: bool = True) -> Path:
        # Keep socket path short (<104 bytes on macOS).
        sock_dir = Path(tempfile.mkdtemp(prefix='ts-sock-', dir='/tmp')).resolve()
        self.addCleanup(subprocess.run, ['rm', '-rf', str(sock_dir)])
        sock_path = sock_dir / name
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.bind(str(sock_path))
        if listen:
            sock.listen(16)
            self.addCleanup(sock.close)
        else:
            # Close without unlinking to simulate a stale socket left after SIGKILL.
            sock.close()
        return sock_path

    def test_runs_system_applications_tailscale_preserving_bundle_argv0_args_and_exit_code(self) -> None:
        app_bin = fake_app(self.apps, 'system-app', exit_code=4)
        result = self.run_launcher('status', '--json', 'arg with spaces', '')
        self.assertEqual(result.returncode, 4)
        self.assertEqual(result.stderr, '')
        # argv[0] must be the real app-bundle binary path, not ~/.local/bin/tailscale,
        # so macOS NSBundle resolves Tailscale.app's bundleIdentifier.
        self.assertEqual(
            result.stdout,
            f'system-app|{app_bin}|[status][--json][arg with spaces][]\n',
        )

    def test_prefers_system_applications_over_user_applications_and_path(self) -> None:
        fake_app(self.apps, 'system-app')
        fake_app(self.home / 'Applications', 'user-app')
        other_bin = self.root / 'homebrew'
        make_script(other_bin / 'tailscale', 'echo homebrew\n')
        result = self.run_launcher('version', extra_path=[other_bin])
        self.assertEqual(result.returncode, 0)
        self.assertTrue(result.stdout.startswith('system-app|'))

    def test_falls_back_to_user_applications_when_system_app_missing_or_not_executable(self) -> None:
        non_exec = fake_app(self.apps, 'system-app')
        non_exec.chmod(0o644)
        user_bin = fake_app(self.home / 'Applications', 'user-app', exit_code=2)
        result = self.run_launcher('version')
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stdout, f'user-app|{user_bin}|[version]\n')

    def test_falls_back_to_other_tailscale_on_path_without_recursing_into_self(self) -> None:
        # Put a second symlink to the launcher ahead of the real fallback binary, plus a spaced dir.
        extra_self = self.root / 'more links'
        extra_self.mkdir()
        (extra_self / 'tailscale').symlink_to(self.link)
        homebrew = self.root / 'brew bin'
        homebrew.mkdir()
        # Use Python (not /bin/sh, which resets IFS on startup) so we verify the
        # launcher does not leak its temporary IFS=: into an exported IFS env var.
        fallback = homebrew / 'tailscale'
        fallback.write_text(
            f'#!{sys.executable}\n'
            'import os, sys\n'
            'print(f"brew:{\' \'.join(sys.argv[1:])}|IFS={os.environ.get(\'IFS\')!r}")\n'
            'sys.exit(5)\n'
        )
        fallback.chmod(0o755)
        result = self.run_launcher(
            'ip', '-4',
            extra_path=[extra_self, homebrew],
            include_system_path=False,
            extra_env={'IFS': ' \t\n'},
        )
        self.assertEqual(result.returncode, 5, result.stderr)
        self.assertEqual(result.stdout, "brew:ip -4|IFS=' \\t\\n'\n")
        self.assertEqual(result.stderr, '')

    def test_skips_non_executable_and_directory_candidates_on_path(self) -> None:
        bad_dir = self.root / 'dir-bin'
        (bad_dir / 'tailscale').mkdir(parents=True)
        non_exec = self.root / 'non-exec'
        make_script(non_exec / 'tailscale', 'echo nope\n', mode=0o644)
        good_bin = self.root / 'good-bin'
        make_script(good_bin / 'tailscale', 'echo good "$*"\n')
        result = self.run_launcher('ping', 'sai', extra_path=[bad_dir, non_exec, good_bin])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, 'good ping sai\n')

    def test_exits_127_when_neither_app_nor_other_tailscale_exists(self) -> None:
        result = self.run_launcher('version', include_system_path=False)
        self.assertEqual(result.returncode, 127)
        self.assertEqual(result.stdout, '')
        self.assertIn('Tailscale.app not found', result.stderr)
        self.assertIn('no other tailscale binary on PATH', result.stderr)

    def test_exits_127_cleanly_when_applications_dir_override_is_empty(self) -> None:
        result = self.run_launcher('version', apps_dir='', include_system_path=False)
        self.assertEqual(result.returncode, 127)
        self.assertEqual(result.stdout, '')
        self.assertIn('Tailscale.app not found and no other tailscale binary on PATH', result.stderr)

    def test_works_via_non_interactive_zsh_with_local_bin_on_path(self) -> None:
        fake_app(self.apps, 'zsh-app')
        env = {
            'HOME': str(self.home),
            'PATH': f'{self.local_bin}:/usr/bin:/bin',
            'TAILSCALE_APPLICATIONS_DIR': str(self.apps),
            'TAILSCALE_PROXY_SOCKET': '',
        }
        result = subprocess.run(
            ['/bin/zsh', '-fc', 'command -v tailscale && tailscale version'],
            cwd=self.root,
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        self.assertEqual(lines[0], str(self.link))
        self.assertTrue(lines[1].startswith('zsh-app|'))
        self.assertTrue(lines[1].endswith('|[version]'))

    def test_routes_to_cli_with_socket_when_proxy_socket_is_active(self) -> None:
        fake_app(self.apps, 'system-app')
        sock_path = self.make_unix_socket()
        brew_bin = self.root / 'brew-bin'
        make_script(
            brew_bin / 'tailscale',
            'printf "proxy-cli|"\n'
            'for arg in "$@"; do printf "[%s]" "$arg"; done\n'
            'printf "\\n"\n'
            'exit 3\n',
        )
        result = self.run_launcher(
            'status', '--json', 'arg with spaces', '',
            extra_path=[brew_bin],
            proxy_socket=sock_path,
        )
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertEqual(
            result.stdout,
            f'proxy-cli|[--socket={sock_path}][status][--json][arg with spaces][]\n',
        )

    def test_preserves_caller_socket_flag_without_duplicating_proxy_socket(self) -> None:
        fake_app(self.apps, 'system-app')
        sock_path = self.make_unix_socket()
        brew_bin = self.root / 'brew-bin'
        make_script(
            brew_bin / 'tailscale',
            'for arg in "$@"; do printf "[%s]" "$arg"; done\nprintf "\\n"\n',
        )
        for args in (
            ('--socket=/custom.sock', 'status'),
            ('--socket', '/custom.sock', 'status'),
            ('-socket=/custom.sock', 'status'),
        ):
            result = self.run_launcher(*args, extra_path=[brew_bin], proxy_socket=sock_path)
            self.assertEqual(result.returncode, 0, result.stderr)
            expected = ''.join(f'[{a}]' for a in args) + '\n'
            self.assertEqual(result.stdout, expected)

    def test_falls_back_to_app_when_proxy_socket_exists_without_cli_binary(self) -> None:
        app_bin = fake_app(self.apps, 'system-app')
        sock_path = self.make_unix_socket()
        result = self.run_launcher(
            'status',
            proxy_socket=sock_path,
            include_system_path=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, f'system-app|{app_bin}|[status]\n')

    def test_falls_back_to_app_when_proxy_socket_is_stale_not_listening(self) -> None:
        app_bin = fake_app(self.apps, 'system-app')
        stale_sock = self.make_unix_socket(listen=False)
        brew_bin = self.root / 'brew-bin'
        make_script(brew_bin / 'tailscale', 'echo wrong\n')
        result = self.run_launcher(
            'status',
            extra_path=[brew_bin],
            proxy_socket=stale_sock,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, f'system-app|{app_bin}|[status]\n')

    def test_skips_tailscale_app_shim_on_path_and_picks_real_cli(self) -> None:
        fake_app(self.apps, 'system-app')
        sock_path = self.make_unix_socket()
        usr_local = self.root / 'usr-local-bin'
        make_script(
            usr_local / 'tailscale',
            '/Applications/Tailscale.app/Contents/MacOS/Tailscale "$@"\n',
        )
        brew_bin = self.root / 'opt-homebrew-bin'
        make_script(
            brew_bin / 'tailscale',
            'printf "brew-real|%s\\n" "$*"\n',
        )
        # Even when /usr/local/bin precedes /opt/homebrew/bin on PATH (macOS path_helper default)
        # or when brew_bin is only in fallback dirs, skip the Tailscale.app shim.
        result_path = self.run_launcher(
            'status',
            extra_path=[usr_local, brew_bin],
            proxy_socket=sock_path,
        )
        self.assertEqual(result_path.returncode, 0, result_path.stderr)
        self.assertEqual(result_path.stdout, f'brew-real|--socket={sock_path} status\n')

        result_fallback = self.run_launcher(
            'status',
            extra_path=[usr_local],
            proxy_socket=sock_path,
            proxy_fallback_dirs=[brew_bin],
        )
        self.assertEqual(result_fallback.returncode, 0, result_fallback.stderr)
        self.assertEqual(result_fallback.stdout, f'brew-real|--socket={sock_path} status\n')

    def test_isolated_system_path_excludes_host_tailscale_for_proxy_fallback(self) -> None:
        fake_app(self.apps, 'system-app')
        sock_path = self.make_unix_socket()
        usr_local = self.root / 'usr-local-bin'
        make_script(
            usr_local / 'tailscale',
            '/Applications/Tailscale.app/Contents/MacOS/Tailscale "$@"\n',
        )
        brew_bin = self.root / 'opt-homebrew-bin'
        make_script(
            brew_bin / 'tailscale',
            'printf "brew-real|%s\\n" "$*"\n',
        )
        # Simulate a Linux host where /usr/bin contains a system tailscale binary.
        fake_usr_bin = self.root / 'fake-usr-bin'
        make_script(fake_usr_bin / 'tailscale', 'printf "host-usr-bin-tailscale\\n"; exit 99\n')
        isolated_bin = make_isolated_bin(
            self.root / 'isolated-from-fake-usr-bin',
            SYSTEM_TOOLS,
            search_path=f'{fake_usr_bin}:/usr/bin:/bin',
        )
        self.assertFalse((isolated_bin / 'tailscale').exists())
        self.assertFalse((self.system_bin / 'tailscale').exists())

        result = self.run_launcher(
            'status',
            extra_path=[usr_local, isolated_bin],
            proxy_socket=sock_path,
            proxy_fallback_dirs=[brew_bin],
            include_system_path=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, f'brew-real|--socket={sock_path} status\n')

    def test_prepends_proxy_socket_when_socket_flag_appears_after_subcommand(self) -> None:
        fake_app(self.apps, 'system-app')
        sock_path = self.make_unix_socket()
        brew_bin = self.root / 'brew-bin'
        make_script(
            brew_bin / 'tailscale',
            'for arg in "$@"; do printf "[%s]" "$arg"; done\nprintf "\\n"\n',
        )
        result = self.run_launcher(
            'ssh', 'sai', 'mycmd', '--socket=/tmp/remote.sock',
            extra_path=[brew_bin],
            proxy_socket=sock_path,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            result.stdout,
            f'[--socket={sock_path}][ssh][sai][mycmd][--socket=/tmp/remote.sock]\n',
        )

    def test_empty_or_invalid_proxy_bin_override_honors_disable_without_path_fallback(self) -> None:
        app_bin = fake_app(self.apps, 'system-app')
        sock_path = self.make_unix_socket()
        brew_bin = self.root / 'brew-bin'
        make_script(brew_bin / 'tailscale', 'echo wrong\n')
        for override in ('', str(self.root / 'missing-tailscale')):
            result = self.run_launcher(
                'status',
                extra_path=[brew_bin],
                proxy_socket=sock_path,
                proxy_bin=override,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout, f'system-app|{app_bin}|[status]\n')

    def test_ignores_regular_file_at_proxy_socket_path(self) -> None:
        app_bin = fake_app(self.apps, 'system-app')
        regular_file = self.root / 'not-a-socket'
        regular_file.write_text('not a socket\n')
        brew_bin = self.root / 'brew-bin'
        make_script(brew_bin / 'tailscale', 'echo wrong\n')
        result = self.run_launcher(
            'status',
            extra_path=[brew_bin],
            proxy_socket=regular_file,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, f'system-app|{app_bin}|[status]\n')

    def test_uses_explicit_tailscale_proxy_bin_override(self) -> None:
        fake_app(self.apps, 'system-app')
        sock_path = self.make_unix_socket()
        explicit_cli = make_script(
            self.root / 'custom-cli' / 'tailscale',
            'printf "explicit|%s\\n" "$*"\n',
        )
        result = self.run_launcher(
            'ip', '-4',
            proxy_socket=sock_path,
            proxy_bin=explicit_cli,
            include_system_path=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, f'explicit|--socket={sock_path} ip -4\n')


if __name__ == '__main__':
    unittest.main()
