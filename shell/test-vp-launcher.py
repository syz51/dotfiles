"""The vp/vpr launcher runs the nearest project's own Vite+ CLI, using fake projects."""
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

BIN_DIR = Path(__file__).resolve().parent / 'bin'
LAUNCHERS = {
    'vp': BIN_DIR / 'vp',
    'vpr': BIN_DIR / 'vpr',
}


def make_isolated_bin(path: Path, tools: tuple[str, ...]) -> Path:
    """Create a minimal bin directory symlinking only the requested system tools."""
    path.mkdir(parents=True, exist_ok=True)
    for name in tools:
        target = shutil.which(name, path='/usr/bin:/bin')
        if target is None:
            raise AssertionError(f'required system tool {name!r} not found in /usr/bin:/bin')
        link = path / name
        if not link.exists() and not link.is_symlink():
            link.symlink_to(target)
    return path


def fake_cli(
    project: Path,
    name: str,
    cmd: str = 'vp',
    *,
    subdir: tuple[str, ...] = ('node_modules', '.bin'),
) -> Path:
    bin_dir = project.joinpath(*subdir)
    bin_dir.mkdir(parents=True, exist_ok=True)
    script = bin_dir / cmd
    # With "nested DIR [LAUNCHER]", it starts that launcher in DIR as a child, as a test fixture would.
    script.write_text(
        '#!/bin/sh\n'
        f'if [ "$1" = nested ]; then target="${{3:-{LAUNCHERS[cmd]}}}"; cd "$2" && "$target" inner; exit $?; fi\n'
        f'echo "{name}:{cmd} $*"\nexit 3\n'
    )
    script.chmod(0o755)
    return script


def fake_node(bin_dir: Path, label: str) -> Path:
    bin_dir.mkdir(parents=True, exist_ok=True)
    node = bin_dir / 'node'
    node.write_text(
        '#!/bin/sh\n'
        'script=$1\n'
        'shift\n'
        'resolved=$(command -v node 2>/dev/null || true)\n'
        f'printf "node:{label} script=%s args=%s which=%s path=%s\\n" "$(basename -- "$script")" "$*" "$resolved" "$PATH"\n'
    )
    node.chmod(0o755)
    return node


def fake_env_node_cli(
    project: Path,
    cmd: str = 'vp',
    *,
    subdir: tuple[str, ...] = ('node_modules', '.bin'),
) -> Path:
    bin_dir = project.joinpath(*subdir)
    bin_dir.mkdir(parents=True, exist_ok=True)
    script = bin_dir / cmd
    script.write_text('#!/usr/bin/env node\n// fake vite-plus entry\n')
    script.chmod(0o755)
    return script


def run(
    cwd: Path,
    *args: str,
    cmd: str = 'vp',
    launcher: Path | None = None,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess:
    exe = launcher if launcher is not None else LAUNCHERS[cmd]
    return subprocess.run([str(exe), *args], cwd=cwd, env=env, capture_output=True, text=True)


class VpLauncherTest(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(subprocess.run, ['rm', '-rf', str(self.root)])
        self.no_node_bin = make_isolated_bin(
            self.root / 'no-node-bin',
            ('sh', 'env', 'basename', 'dirname', 'ps', 'tr'),
        )

    def test_runs_the_nearest_project_cli_with_its_arguments_and_exit_code(self) -> None:
        for cmd in ('vp', 'vpr'):
            fake_cli(self.root, 'outer', cmd)
        inner = self.root / 'apps' / 'inner'
        for cmd in ('vp', 'vpr'):
            fake_cli(inner, 'inner', cmd)
        nested = inner / 'src' / 'deep'
        nested.mkdir(parents=True)

        vp_result = run(nested, 'run', 'check:changed', 'a b', cmd='vp')
        self.assertEqual((vp_result.returncode, vp_result.stdout), (3, 'inner:vp run check:changed a b\n'))
        self.assertEqual(run(self.root / 'apps', cmd='vp').stdout, 'outer:vp \n')

        vpr_result = run(nested, 'check', '--flag', 'a b', cmd='vpr')
        self.assertEqual((vpr_result.returncode, vpr_result.stdout), (3, 'inner:vpr check --flag a b\n'))
        self.assertEqual(run(self.root / 'apps', cmd='vpr').stdout, 'outer:vpr \n')

    def test_skips_a_cli_that_is_not_executable(self) -> None:
        for cmd in ('vp', 'vpr'):
            with self.subTest(cmd=cmd):
                root = self.root / cmd
                fake_cli(root, 'outer', cmd)
                inner = root / 'inner'
                fake_cli(inner, 'inner', cmd)
                (inner / 'node_modules' / '.bin' / cmd).chmod(0o644)
                self.assertEqual(run(inner, cmd=cmd).stdout, f'outer:{cmd} \n')

    def test_vpr_does_not_fall_back_to_vp_when_only_vp_is_installed(self) -> None:
        fake_cli(self.root, 'only-vp', 'vp')
        result = run(self.root, 'check', cmd='vpr')
        self.assertEqual(result.returncode, 127)
        self.assertEqual(result.stdout, '')
        self.assertIn('vpr: no node_modules/.bin/vpr', result.stderr)
        self.assertIn('run bun install', result.stderr)

    def test_outside_a_project_runs_the_matching_cli_of_a_calling_project(self) -> None:
        project = self.root / 'project'
        caller_vp = fake_cli(project, 'caller', 'vp')
        caller_vpr = fake_cli(project, 'caller', 'vpr')
        fixture = self.root / 'fixture'
        fixture.mkdir()

        cases = [
            (caller_vp, LAUNCHERS['vp'], 'caller:vp inner\n'),
            (caller_vpr, LAUNCHERS['vpr'], 'caller:vpr inner\n'),
            (caller_vp, LAUNCHERS['vpr'], 'caller:vpr inner\n'),
            (caller_vpr, LAUNCHERS['vp'], 'caller:vp inner\n'),
        ]
        for caller, launcher, expected in cases:
            with self.subTest(caller=caller.name, launcher=launcher.name):
                result = subprocess.run(
                    [str(caller), 'nested', str(fixture), str(launcher)],
                    capture_output=True,
                    text=True,
                )
                self.assertEqual((result.returncode, result.stdout), (3, expected))

    def test_outside_a_project_runs_the_matching_cli_from_vite_plus_bin(self) -> None:
        project = self.root / 'pkg-project'
        subdir = ('node_modules', 'vite-plus', 'bin')
        caller_vp = fake_cli(project, 'pkg', 'vp', subdir=subdir)
        fake_cli(project, 'pkg', 'vpr', subdir=subdir)
        fixture = self.root / 'pkg-fixture'
        fixture.mkdir()

        result = subprocess.run(
            [str(caller_vp), 'nested', str(fixture), str(LAUNCHERS['vpr'])],
            capture_output=True,
            text=True,
        )
        self.assertEqual((result.returncode, result.stdout), (3, 'pkg:vpr inner\n'))

    def test_outside_a_project_fails_when_caller_lacks_matching_vpr(self) -> None:
        caller_vp = fake_cli(self.root / 'vp-only-project', 'caller', 'vp')
        fixture = self.root / 'vp-only-fixture'
        fixture.mkdir()

        result = subprocess.run(
            [str(caller_vp), 'nested', str(fixture), str(LAUNCHERS['vpr'])],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 127)
        self.assertEqual(result.stdout, '')
        self.assertIn('vpr: no node_modules/.bin/vpr', result.stderr)

    def test_dispatches_via_external_symlink_named_vpr(self) -> None:
        fake_cli(self.root, 'proj', 'vp')
        fake_cli(self.root, 'proj', 'vpr')
        link_dir = self.root / 'local-bin'
        link_dir.mkdir()
        for target_name in ('vpr', 'vp'):
            with self.subTest(target=target_name):
                link = link_dir / f'link-{target_name}' / 'vpr'
                link.parent.mkdir()
                link.symlink_to(LAUNCHERS[target_name])
                result = run(self.root, 'check', launcher=link)
                self.assertEqual((result.returncode, result.stdout), (3, 'proj:vpr check\n'))

    def test_fails_with_an_install_hint_outside_a_project(self) -> None:
        for cmd in ('vp', 'vpr'):
            with self.subTest(cmd=cmd):
                result = run(self.root, '--version', cmd=cmd)
                self.assertEqual(result.returncode, 127)
                self.assertEqual(result.stdout, '')
                self.assertIn(f'{cmd}: no node_modules/.bin/{cmd}', result.stderr)
                self.assertIn('run bun install', result.stderr)

    def minimal_env(self, home: Path, **extra: str) -> dict[str, str]:
        env = {
            'PATH': str(self.no_node_bin),
            'HOME': str(home),
        }
        for key, value in extra.items():
            env[key] = value
        return env

    def test_appends_fnm_default_node_when_node_is_missing_from_path(self) -> None:
        for cmd in ('vp', 'vpr'):
            fake_env_node_cli(self.root, cmd)
        cases = [
            ('FNM_DIR with spaces', lambda h: h / 'custom fnm', lambda h: {'FNM_DIR': str(h / 'custom fnm')}),
            ('XDG_DATA_HOME', lambda h: h / 'xdg' / 'fnm', lambda h: {'XDG_DATA_HOME': str(h / 'xdg')}),
            ('~/.local/share/fnm', lambda h: h / '.local' / 'share' / 'fnm', lambda _h: {}),
            ('~/Library/Application Support/fnm', lambda h: h / 'Library' / 'Application Support' / 'fnm', lambda _h: {}),
            ('~/.fnm', lambda h: h / '.fnm', lambda _h: {}),
        ]
        for idx, (label, fnm_dir_fn, extra_env_fn) in enumerate(cases):
            with self.subTest(label=label):
                home = self.root / f'home-{idx}'
                home.mkdir()
                fnm_dir = fnm_dir_fn(home)
                node_bin = fnm_dir / 'aliases' / 'default' / 'bin'
                node_exe = fake_node(node_bin, label)
                env = self.minimal_env(home, **extra_env_fn(home))
                for cmd in ('vp', 'vpr'):
                    result = run(self.root, 'check', '--fix', cmd=cmd, env=env)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn(f'node:{label} script={cmd} args=check --fix', result.stdout)
                    self.assertIn(f'which={node_exe}', result.stdout)
                    self.assertIn(f'path={self.no_node_bin}:{node_bin}', result.stdout)

    def test_preserves_existing_node_on_path_and_skips_unusable_fnm_candidates(self) -> None:
        fake_env_node_cli(self.root, 'vp')
        home = self.root / 'home-existing'
        home.mkdir()
        existing_bin = self.root / 'active-node-bin'
        existing_node = fake_node(existing_bin, 'active')
        fnm_bin = home / '.local' / 'share' / 'fnm' / 'aliases' / 'default' / 'bin'
        fake_node(fnm_bin, 'fnm-default')

        env = self.minimal_env(home, PATH=f'{existing_bin}:{self.no_node_bin}')
        result = run(self.root, 'check', env=env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(
            f'node:active script=vp args=check which={existing_node} path={existing_bin}:{self.no_node_bin}\n',
            result.stdout,
        )

        # Unusable higher-priority FNM_DIR (directory or non-executable node) falls through.
        for kind in ('dir', 'nonexec'):
            with self.subTest(kind=kind):
                bad_fnm = self.root / f'bad-fnm-{kind}'
                bad_node = bad_fnm / 'aliases' / 'default' / 'bin' / 'node'
                if kind == 'dir':
                    bad_node.mkdir(parents=True)
                else:
                    bad_node.parent.mkdir(parents=True)
                    bad_node.write_text('#!/bin/sh\nexit 99\n')
                    bad_node.chmod(0o644)
                fallback_env = self.minimal_env(home, FNM_DIR=str(bad_fnm))
                res = run(self.root, 'check', env=fallback_env)
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertIn('node:fnm-default script=vp args=check', res.stdout)

    def test_ancestor_fallback_also_ensures_node_on_path(self) -> None:
        project = self.root / 'ancestor-project'
        caller_vp = fake_cli(project, 'caller', 'vp')
        fake_env_node_cli(project, 'vpr')
        fixture = self.root / 'ancestor-fixture'
        fixture.mkdir()
        home = self.root / 'ancestor-home'
        home.mkdir()
        node_bin = home / '.local' / 'share' / 'fnm' / 'aliases' / 'default' / 'bin'
        node_exe = fake_node(node_bin, 'ancestor-fnm')
        env = self.minimal_env(home)

        result = subprocess.run(
            [str(caller_vp), 'nested', str(fixture), str(LAUNCHERS['vpr'])],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f'node:ancestor-fnm script=vpr args=inner which={node_exe}', result.stdout)


if __name__ == '__main__':
    unittest.main()
