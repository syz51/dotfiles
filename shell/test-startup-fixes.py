"""Shell init cache, completion, PATH and installer boundary checks, using synthetic inputs."""
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent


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


# The layout the first installer targeted: compinit twice and live uv completions.
ZSHRC = '''export KEEP_ME=unchanged
source $ZSH/oh-my-zsh.sh

autoload -Uz compinit

# fnm
  eval "`fnm env --use-on-cd --version-file-strategy=recursive`"
eval "$(uv generate-shell-completion zsh)"
eval "$(uvx --generate-shell-completion zsh)"

fpath=(~/.zsh/functions $fpath)
autoload -Uz compinit
compinit
eval "$(atuin init zsh)"
'''
ZSHRC_INSTALLED = '''export KEEP_ME=unchanged
fpath=(~/.zsh/functions $fpath)
source $ZSH/oh-my-zsh.sh

# fnm
  eval "`fnm env --shell zsh --use-on-cd --version-file-strategy=recursive`"
source "$HOME/.config/shell/completions.zsh"

source "$HOME/.config/shell/interactive.zsh"
'''
BASHRC = '# preserve me\neval "$(atuin init bash)"\n'
# A layout without uv completions, with fnm's shell already named and Atuin's
# PATH set up only after bash initializes it.
PLAIN_ZSHRC = '''plugins=(git)

source $ZSH/oh-my-zsh.sh

if command -v fnm >/dev/null 2>&1; then
  eval "$(fnm env --use-on-cd --version-file-strategy=recursive --shell zsh)"
fi

. "$HOME/.atuin/bin/env"

eval "$(atuin init zsh)"
'''
PLAIN_ZSHRC_INSTALLED = PLAIN_ZSHRC.replace(
    'source $ZSH/oh-my-zsh.sh\n',
    'source $ZSH/oh-my-zsh.sh\nsource "$HOME/.config/shell/completions.zsh"\n',
).replace('eval "$(atuin init zsh)"\n', 'source "$HOME/.config/shell/interactive.zsh"\n')
PLAIN_BASHRC = 'eval "$(atuin init bash)"\n\n. "$HOME/.atuin/bin/env"\n'
ZSHENV = (
    'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:$PATH"\n'
    'export BUN_OPTIONS=--bun\n'
)
ZSHENV_FNM_BLOCK = '''# Fallback Node.js for non-interactive shells (e.g. vp/tsgolint); interactive shells use fnm env.
if ! command -v node >/dev/null 2>&1; then
  () {
    emulate -L zsh
    local _fnm_dir
    for _fnm_dir in \\
      ${FNM_DIR:+"$FNM_DIR"} \\
      ${XDG_DATA_HOME:+"$XDG_DATA_HOME/fnm"} \\
      ${HOME:+"$HOME/.local/share/fnm"} \\
      ${HOME:+"$HOME/Library/Application Support/fnm"} \\
      ${HOME:+"$HOME/.fnm"}; do
      if [[ -f "$_fnm_dir/aliases/default/bin/node" && -x "$_fnm_dir/aliases/default/bin/node" ]]; then
        export PATH="${PATH:+$PATH:}$_fnm_dir/aliases/default/bin"
        break
      fi
    done
  }
fi
'''
ZSHENV_BLOOD_BLOCK = '''# Blood toolchain for non-interactive and interactive shells when installed.
if [[ -n "${HOME:-}" && -d "$HOME/.blood/bin" ]]; then
  case ":${PATH:-}:" in
    *":$HOME/.blood/bin:"*) ;;
    *) export PATH="${PATH:+$PATH:}$HOME/.blood/bin" ;;
  esac
fi
'''
ZSHENV_INSTALLED = ZSHENV + '\n' + ZSHENV_FNM_BLOCK + '\n' + ZSHENV_BLOOD_BLOCK


class ScratchTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(prefix='shell-startup-test-')
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.env = dict(os.environ, TMPDIR=str(self.root),
                        PYTHONDONTWRITEBYTECODE='1')


class FixtureTest(ScratchTest):
    """Fake generators in a private PATH; each call is counted in <command>.calls."""

    def setUp(self):
        super().setUp()
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.sys_bin = make_isolated_bin(
            self.root / 'sys-bin',
            ('cat', 'mkdir', 'mktemp', 'mv', 'rm', 'sh', 'stat'),
        )
        self.cache = self.root / 'cache' / 'shell-cache'
        self.mode = self.root / 'mode'
        self.mode.write_text('good')
        agent_vars = {
            'CLAUDECODE', 'ANTIGRAVITY_AGENT', 'CODEX_THREAD_ID',
            'CODEX_SANDBOX', 'T3CODE_THREAD_ID',
        }
        for name in list(self.env):
            if name.startswith('ATUIN_') or name in agent_vars:
                del self.env[name]
        self.env.update(PATH=f'{self.bin}:{self.sys_bin}',
                        XDG_CACHE_HOME=str(self.cache.parent),
                        XDG_CONFIG_HOME=str(self.root / 'config'),
                        SHELL_TEST_ROOT=str(self.root))

    def script(self, filename, command, body):
        path = self.bin / filename
        path.write_text(f'''#!/bin/sh
printf 'call\\n' >> "$SHELL_TEST_ROOT/{command}.calls"
mode=$(cat "$SHELL_TEST_ROOT/mode")
if [ "$mode" = fail ]; then echo 'fixture failure' >&2; exit 7; fi
if [ "$mode" = syntax ]; then echo 'if then'; exit 0; fi
{body}
''')
        path.chmod(0o755)
        return path

    def calls(self, command):
        path = self.root / f'{command}.calls'
        return path.read_text().count('call\n') if path.exists() else 0

    def zsh(self, script, *args, interactive=False, **env):
        flags = '-fic' if interactive else '-fc'
        result = subprocess.run(['/bin/zsh', flags, script, 'test', *map(str, args)],
                                env=dict(self.env, **env), capture_output=True,
                                text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result


class CompletionTests(FixtureTest):
    def setUp(self):
        super().setUp()
        self.generator('uv-one', 'uv', 'one')
        self.generator('uvx', 'uvx', 'one')
        (self.bin / 'uv').symlink_to('uv-one')

    def generator(self, filename, command, version):
        # Generated like clap's zsh scripts: autoloaded, the file defines the
        # function and runs it; sourced, it registers itself with compdef.
        return self.script(filename, command, f'''cat <<'EOF'
#compdef {command}
_{command}() {{ print -r -- "completed:{command}:{version}"; }}
if [ "$funcstack[1]" = "_{command}" ]; then
  _{command} "$@"
else
  compdef _{command} {command}
fi
EOF''')

    def source(self, version='one', **env):
        script = '''typeset -gA _comps
compdef() { _comps[$2]=$1; }
source "$1"
print -r -- "uv:${_comps[uv]} uvx:${_comps[uvx]}"
print -r -- "deferred:${${functions[_uv]}[(w)1,(w)3]}"
_uv; _uvx
'''
        result = self.zsh(script, ROOT / 'completions.zsh', **env)
        self.assertIn('uv:_uv uvx:_uvx', result.stdout)
        self.assertIn(f'completed:uv:{version}\ncompleted:uvx:one', result.stdout)
        return result

    def test_completions_are_autoloaded_not_parsed_at_startup(self):
        result = self.source()
        self.assertIn('deferred:builtin autoload -X', result.stdout)
        self.assertEqual(result.stderr, '')

    def test_cache_hit_and_executable_identity_invalidation(self):
        self.source()
        self.source()
        self.assertEqual((self.calls('uv'), self.calls('uvx')), (1, 1))
        self.assertEqual(stat.S_IMODE(self.cache.stat().st_mode), 0o700)
        old_inode = (self.cache / '_uv').stat().st_ino
        replacement = self.generator('uv-two', 'uv', 'two')
        os.utime(replacement, (1, 1))
        (self.bin / 'uv').unlink()
        (self.bin / 'uv').symlink_to('uv-two')
        self.source('two')
        self.assertEqual((self.calls('uv'), self.calls('uvx')), (2, 1))
        self.assertNotEqual((self.cache / '_uv').stat().st_ino, old_inode)
        self.generator('uv-two', 'uv', 'longer_version')
        self.source('longer_version')
        self.assertEqual((self.calls('uv'), self.calls('uvx')), (3, 1))
        self.assertEqual({p.name for p in self.cache.iterdir()}, {'_uv', '_uvx'})
        for path in self.cache.iterdir():
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)

    def test_failed_generation_preserves_previous_completions(self):
        self.source()
        previous = (self.cache / '_uv').read_bytes()
        for mode, diagnostic in [('fail', 'generation failed'),
                                 ('syntax', 'invalid syntax')]:
            with self.subTest(mode=mode):
                self.mode.write_text(mode)
                with (self.bin / 'uv-one').open('a') as stream:
                    stream.write(f'# invalidate {mode}\n')
                result = self.source()
                self.assertIn(diagnostic, result.stderr)
                self.assertEqual((self.cache / '_uv').read_bytes(), previous)
                self.assertEqual({p.name for p in self.cache.iterdir()}, {'_uv', '_uvx'})

    def test_insecure_cache_falls_back_without_loading_symlinks(self):
        self.source()
        self.cache.chmod(0o755)
        self.assertIn('insecure cache directory', self.source().stderr)
        self.assertEqual((self.calls('uv'), self.calls('uvx')), (2, 2))
        self.cache.chmod(0o700)
        path = self.cache / '_uv'
        path.chmod(0o644)
        self.assertIn('insecure cache file', self.source().stderr)
        path.unlink()
        hostile = self.root / 'hostile.zsh'
        hostile.write_text('print UNEXPECTED_SOURCE\n')
        hostile.chmod(0o600)
        path.symlink_to(hostile)
        result = self.source()
        self.assertIn('insecure cache file', result.stderr)
        self.assertNotIn('UNEXPECTED_SOURCE', result.stdout)

    def test_missing_tools_get_no_completions_and_no_diagnostics(self):
        (self.bin / 'uv').unlink()
        (self.bin / 'uvx').unlink()
        script = 'compdef() { print -r -- "compdef:$*"; }; source "$1"'
        result = self.zsh(script, ROOT / 'completions.zsh')
        self.assertEqual((result.stdout, result.stderr), ('', ''))
        self.assertFalse(self.cache.exists())

    def test_unusable_cache_path_falls_back(self):
        unusable = self.root / 'not-a-directory'
        unusable.touch()
        result = self.source(XDG_CACHE_HOME=str(unusable))
        self.assertIn('cache unavailable', result.stderr)

    def test_rex_completions_are_cached_and_autoloaded(self):
        rex_bin = self.generator('rex-one', 'rex', 'one')
        (self.bin / 'rex').symlink_to(rex_bin.name)
        script = '''typeset -gA _comps
compdef() { _comps[$2]=$1; }
source "$1"
print -r -- "rex:${_comps[rex]}"
print -r -- "deferred:${${functions[_rex]}[(w)1,(w)3]}"
_rex
'''
        result = self.zsh(script, ROOT / 'completions.zsh')
        self.assertIn('rex:_rex', result.stdout)
        self.assertIn('deferred:builtin autoload -X', result.stdout)
        self.assertIn('completed:rex:one', result.stdout)
        self.assertEqual(result.stderr, '')
        self.assertIn('_rex', {p.name for p in self.cache.iterdir()})


class InitCacheTests(FixtureTest):
    """_shell_cache keys and the top-level semantics of sourcing its output."""

    def setUp(self):
        super().setUp()
        # The output records the setting it saw when generated, like atuin and zoxide.
        self.script('tool', 'tool', '''printf 'typeset TOOL_SEEN=%s\\n' "${TOOL_SETTING-unset}:$*"
echo 'setopt interactive_comments' ''')
        self.depfile = self.root / 'tool.toml'

    def load(self, *args, **env):
        script = '''source "$1"; shift
if _shell_cache -f "$1" -e 'TOOL_*' -x TOOL_RUNTIME tool-init.zsh -- tool "${@:2}"; then
  source "$REPLY"
else
  eval "$REPLY"
fi
print -r -- "seen:$TOOL_SEEN comments:$options[interactivecomments]"
'''
        return self.zsh(script, ROOT / 'cache.zsh', self.depfile, *args, **env).stdout

    def test_output_runs_at_top_level(self):
        # typeset without -g and setopt would be undone if run inside a function.
        self.assertIn('seen:unset:init comments:on', self.load('init'))
        self.assertIn('seen:unset:init comments:on', self.load('init'))
        self.assertEqual(self.calls('tool'), 1)

    def test_arguments_files_and_exported_settings_invalidate(self):
        self.load('init')
        self.assertIn('seen:unset:other', self.load('other'))
        self.assertEqual(self.calls('tool'), 2)
        self.depfile.write_text('a = 1\n')
        self.load('other')
        self.assertEqual(self.calls('tool'), 3)
        self.depfile.write_text('a = 22\n')
        self.load('other')
        self.assertEqual(self.calls('tool'), 4)
        self.assertIn('seen:x:other', self.load('other', TOOL_SETTING='x'))
        self.assertIn('seen:y:other', self.load('other', TOOL_SETTING='y'))
        self.assertEqual(self.calls('tool'), 6)
        # Excluded and unexported names never force regeneration.
        self.load('other', TOOL_SETTING='y', TOOL_RUNTIME='1')
        self.load('other', TOOL_SETTING='y', TOOL_RUNTIME='2')
        script = '''source "$1"; TOOL_LOCAL=unexported
_shell_cache -e 'TOOL_*' -f "$2" tool-init.zsh -- tool other; print -r -- "rc:$?"
'''
        self.zsh(script, ROOT / 'cache.zsh', self.depfile, TOOL_SETTING='y')
        self.assertEqual(self.calls('tool'), 6)

    def test_stat_command_is_not_shadowed(self):
        script = '''source "$1"; _shell_cache -f "$2" tool-init.zsh -- tool init >/dev/null
print -r -- "${(k)builtins[(I)(z|)stat]}"; whence -w stat'''
        result = self.zsh(script, ROOT / 'cache.zsh', self.depfile)
        self.assertEqual(result.stdout, 'zstat\nstat: command\n')

    def test_empty_or_truncated_cache_is_regenerated(self):
        self.load('init')
        cache_file = self.cache / 'tool-init.zsh'
        for content in ['', '# shell-cache tool-init.zsh truncated']:
            with self.subTest(content=content):
                cache_file.write_text(content)
                calls = self.calls('tool')
                result = self.zsh('''source "$1"
_shell_cache -f "$2" -e 'TOOL_*' -x TOOL_RUNTIME tool-init.zsh -- tool init; print -r -- "rc:$?"''',
                                  ROOT / 'cache.zsh', self.depfile)
                self.assertEqual((result.stdout, result.stderr), ('rc:0\n', ''))
                self.assertEqual(self.calls('tool'), calls + 1)
                self.assertIn('seen:unset:init comments:on', self.load('init'))
                self.assertEqual(self.calls('tool'), calls + 1)

    def test_missing_command_reports_without_output(self):
        script = 'source "$1"; _shell_cache missing -- no-such-tool init; print -r -- "rc:$? reply:[$REPLY]"'
        result = self.zsh(script, ROOT / 'cache.zsh')
        self.assertIn('rc:1 reply:[]', result.stdout)
        self.assertIn('no-such-tool is unavailable', result.stderr)


class InteractiveTests(FixtureTest):
    def setUp(self):
        super().setUp()
        self.home = self.root / 'home'
        self.home.mkdir()
        self.env['HOME'] = str(self.home)
        self.script('atuin', 'atuin', '''printf 'typeset ATUIN_FAKE=%s\\n' "${ATUIN_NOBIND-bound}"
echo 'setopt interactive_comments' ''')

    def load(self, **env):
        script = '''source "$1"
print -r -- "atuin:$ATUIN_FAKE comments:$options[interactivecomments]"
print -r -- "nomatch:$options[nomatch]"
print -r -- "path:$PATH"
print -r -- "fpath:${(j.:.)fpath}"
'''
        return self.zsh(script, ROOT / 'interactive.zsh', **env).stdout

    def test_atuin_init_is_cached_per_setting(self):
        self.assertIn('atuin:bound comments:on', self.load())
        self.load(ATUIN_SESSION='a', ATUIN_SHLVL='2', ATUIN_HISTORY_ID='h')
        self.assertEqual(self.calls('atuin'), 1)
        self.assertIn('atuin:true', self.load(ATUIN_NOBIND='true'))
        self.assertEqual(self.calls('atuin'), 2)

    def test_every_atuin_config_location_invalidates(self):
        custom = self.root / 'custom'
        for label, config, env in [
            ('default home', self.home / '.atuin' / 'config.toml', {}),
            ('ATUIN_HOME', self.root / 'atuin-home' / 'config.toml',
             {'ATUIN_HOME': str(self.root / 'atuin-home')}),
            ('XDG', self.root / 'config' / 'atuin' / 'config.toml', {}),
            ('ATUIN_CONFIG_DIR', custom / 'config.toml', {'ATUIN_CONFIG_DIR': str(custom)}),
        ]:
            with self.subTest(label):
                self.load(**env)
                calls = self.calls('atuin')
                config.parent.mkdir(parents=True, exist_ok=True)
                config.write_text('[tmux]\nenabled = true\n')
                self.load(**env)
                self.load(**env)
                self.assertEqual(self.calls('atuin'), calls + 1)

    def test_atuin_dotfiles_generate_init_live(self):
        config = self.home / '.atuin' / 'config.toml'
        config.parent.mkdir(parents=True)
        for label, text, env, live in [
            ('section', '[dotfiles]\nenabled = true\n', {}, True),
            ('indented, later table', 'a = 1\n  [dotfiles]\n  enabled=true\n[ui]\n', {}, True),
            ('dotted key', 'dotfiles.enabled = true\n', {}, True),
            ('inline table', 'dotfiles = { enabled = true }\n', {}, True),
            ('environment', '', {'ATUIN_DOTFILES__ENABLED': 'true'}, True),
            ('commented out', '[dotfiles]\n# enabled = true\n', {}, False),
            ('disabled', '[dotfiles]\nenabled = false\n[tmux]\nenabled = true\n', {}, False),
        ]:
            with self.subTest(label):
                config.write_text(text)
                calls = self.calls('atuin')
                for _ in range(2):
                    self.assertIn('atuin:bound comments:on', self.load(**env))
                self.assertEqual(self.calls('atuin') - calls, 2 if live else 1)

    def test_unmatched_globs_pass_through_only_in_claude_code(self):
        self.assertIn('nomatch:on\n', self.load())
        self.assertIn('nomatch:off\n', self.load(CLAUDECODE='1'))
        result = self.zsh('source "$1"; print -r -- --include=*.no-such-ext',
                          ROOT / 'interactive.zsh', CLAUDECODE='1')
        self.assertEqual(result.stdout.splitlines()[-1], '--include=*.no-such-ext')

    def test_equals_and_aliases_stay_out_of_claude_code_only(self):
        script = '''alias g=git gg='git gui citool'
source "$1"
print -r -- "equals:$options[equals] g:${+aliases[g]} gg:${+aliases[gg]} left:${#aliases}"
(echo ====; echo after) || print aborted
eval 'g() { print -r -- helper; }; g' || print alias-blocked
'''
        terminal = self.zsh(script, ROOT / 'interactive.zsh').stdout
        self.assertIn('equals:on g:1 gg:1 left:', terminal)
        self.assertIn('\naborted\nalias-blocked\n', terminal)
        agent = self.zsh(script, ROOT / 'interactive.zsh', CLAUDECODE='1').stdout
        self.assertIn('equals:off g:0 gg:0 left:0\n====\nafter\nhelper\n', agent)

    def test_agent_shells_skip_atuin_init(self):
        for var in (
            'CLAUDECODE', 'ANTIGRAVITY_AGENT', 'CODEX_THREAD_ID',
            'CODEX_SANDBOX', 'T3CODE_THREAD_ID',
        ):
            with self.subTest(var=var):
                output = self.load(**{var: '1'})
                self.assertIn('atuin: ', output)
                self.assertEqual(self.calls('atuin'), 0)
        self.assertIn('atuin:bound comments:on', self.load())
        self.assertEqual(self.calls('atuin'), 1)

    def test_duplicate_path_entries_keep_first_occurrence(self):
        path = f'{self.bin}:/usr/bin:{self.bin}:/bin:/usr/bin'
        output = self.load(PATH=path, FPATH='/b:/a:/b')
        self.assertIn(f'path:{self.bin}:/usr/bin:/bin\n', output)
        self.assertIn('fpath:/b:/a\n', output)


class InstallerTests(ScratchTest):
    def setUp(self):
        super().setUp()
        self.zsh = self.root / '.zshrc'
        self.bash = self.root / '.bashrc'
        self.write(ZSHRC, BASHRC)
        self.zsh.chmod(0o640)
        self.bash.chmod(0o600)

    def write(self, zshrc, bashrc):
        self.zsh.write_text(zshrc)
        self.bash.write_text(bashrc)

    def install(self, *args, succeeds=True):
        result = subprocess.run([sys.executable,
                                 str(ROOT / 'apply-startup-fixes.py'),
                                 '--target-dir', str(self.root), *args],
                                env=self.env, capture_output=True, text=True,
                                timeout=10)
        self.assertEqual(result.returncode == 0, succeeds, result.stderr)
        return result

    def snapshot(self):
        return {p.name: p.read_bytes() for p in self.root.iterdir()
                if p.is_file()}

    def test_dry_run_apply_backups_and_idempotence(self):
        original = self.snapshot()
        self.assertIn('Dry run', self.install().stdout)
        self.assertEqual(self.snapshot(), original)
        self.install('--apply')
        self.assertEqual(self.zsh.read_text(), ZSHRC_INSTALLED)
        self.assertEqual(self.bash.read_text(),
                         '# preserve me\nsource "$HOME/.atuin/bin/env"\n'
                         'eval "$(atuin init bash)"\n')
        self.assertEqual(stat.S_IMODE(self.zsh.stat().st_mode), 0o640)
        self.assertEqual(stat.S_IMODE(self.bash.stat().st_mode), 0o600)
        backups = list(self.root.glob('*.startup-backup-*'))
        self.assertEqual(len(backups), 2)
        for backup in backups:
            self.assertEqual(stat.S_IMODE(backup.stat().st_mode), 0o600)
            name = backup.name.split('.startup-backup-')[0]
            self.assertEqual(backup.read_bytes(), original[name])
        installed = self.snapshot()
        self.assertIn('already installed', self.install('--apply').stdout)
        self.assertEqual(self.snapshot(), installed)

    def test_earlier_install_gets_only_the_interactive_setup(self):
        self.write(ZSHRC_INSTALLED.replace(
            'source "$HOME/.config/shell/interactive.zsh"\n', 'eval "$(atuin init zsh)"\n'),
            '# preserve me\nsource "$HOME/.atuin/bin/env"\neval "$(atuin init bash)"\n')
        bash = self.bash.read_bytes()
        self.install('--apply')
        self.assertEqual(self.zsh.read_text(), ZSHRC_INSTALLED)
        self.assertEqual(self.bash.read_bytes(), bash)
        self.assertEqual(len(list(self.root.glob('*.startup-backup-*'))), 1)

    def test_layout_without_uv_completions_or_atuin_path(self):
        self.write(PLAIN_ZSHRC, PLAIN_BASHRC)
        self.install('--apply')
        self.assertEqual(self.zsh.read_text(), PLAIN_ZSHRC_INSTALLED)
        self.assertEqual(self.bash.read_text(), 'source "$HOME/.atuin/bin/env"\n' + PLAIN_BASHRC)
        installed = self.snapshot()
        self.assertIn('already installed', self.install('--apply').stdout)
        self.assertEqual(self.snapshot(), installed)

    def test_commented_lines_are_ignored(self):
        comments = '# source $ZSH/oh-my-zsh.sh\n# fnm env --use-on-cd sets PATH\n'
        self.write(comments + PLAIN_ZSHRC, PLAIN_BASHRC)
        self.install('--apply')
        self.assertEqual(self.zsh.read_text(), comments + PLAIN_ZSHRC_INSTALLED)

    def assert_refused_without_changes(self, diagnostic):
        original = self.snapshot()
        result = self.install('--apply', succeeds=False)
        self.assertIn(diagnostic, result.stderr)
        self.assertEqual(self.snapshot(), original)

    def test_drift_refuses_all_writes(self):
        self.bash.write_text(BASHRC + BASHRC)
        self.assert_refused_without_changes('drift')

    def test_zsh_drift_refuses_all_writes(self):
        for label, zshrc in [
            ('repeated Atuin', PLAIN_ZSHRC + 'eval "$(atuin init zsh)"\n'),
            ('no Atuin', PLAIN_ZSHRC.replace('eval "$(atuin init zsh)"\n', '')),
            ('mixed uv', PLAIN_ZSHRC_INSTALLED + 'eval "$(uv generate-shell-completion zsh)"\n'),
            ('no Oh My Zsh', PLAIN_ZSHRC.replace('source $ZSH/oh-my-zsh.sh\n', '')),
            ('unknown fnm', PLAIN_ZSHRC.replace(' --version-file-strategy=recursive --shell zsh', '')),
            ('later compinit', PLAIN_ZSHRC + 'autoload -Uz compinit && compinit\n'),
            ('installed, later compinit', PLAIN_ZSHRC_INSTALLED + 'compinit -C\n'),
            ('quoted Oh My Zsh only', '# source $ZSH/oh-my-zsh.sh\n' + PLAIN_ZSHRC.replace(
                'source $ZSH/oh-my-zsh.sh\n', 'source "$ZSH/oh-my-zsh.sh"\n')),
        ]:
            with self.subTest(label):
                self.write(zshrc, PLAIN_BASHRC)
                self.assert_refused_without_changes('drift')

    def test_syntax_error_refuses_all_writes(self):
        self.zsh.write_text(ZSHRC + '\nif then\n')
        self.assert_refused_without_changes('Syntax validation')

    def test_symlink_target_refuses_all_writes(self):
        actual = self.root / 'real-bash'
        self.bash.rename(actual)
        self.bash.symlink_to(actual.name)
        self.assert_refused_without_changes('non-regular or symlink')
        self.assertEqual(len(list(self.root.iterdir())), 3)

    def test_zshenv_dry_run_apply_backup_and_idempotence(self):
        zshenv = self.root / '.zshenv'
        zshenv.write_text(ZSHENV)
        zshenv.chmod(0o640)
        original = self.snapshot()
        dry = self.install()
        self.assertIn('.zshenv', dry.stdout)
        self.assertEqual(self.snapshot(), original)
        self.install('--apply')
        self.assertEqual(zshenv.read_text(), ZSHENV_INSTALLED)
        self.assertEqual(stat.S_IMODE(zshenv.stat().st_mode), 0o640)
        backups = list(self.root.glob('.zshenv.startup-backup-*'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(stat.S_IMODE(backups[0].stat().st_mode), 0o600)
        self.assertEqual(backups[0].read_bytes(), original['.zshenv'])
        installed = self.snapshot()
        self.assertIn('already installed', self.install('--apply').stdout)
        self.assertEqual(self.snapshot(), installed)

    def test_zshenv_edge_layouts_and_comments(self):
        zshenv = self.root / '.zshenv'
        for label, content, expected in [
            ('no trailing newline', 'export BUN_OPTIONS=--bun',
             'export BUN_OPTIONS=--bun\n\n' + ZSHENV_FNM_BLOCK + '\n' + ZSHENV_BLOOD_BLOCK),
            ('empty file', '', ZSHENV_FNM_BLOCK + '\n' + ZSHENV_BLOOD_BLOCK),
            ('existing fnm block only', ZSHENV + '\n' + ZSHENV_FNM_BLOCK,
             ZSHENV_INSTALLED),
            ('commented fnm and blood lines', '# fnm lives in ~/.zshrc\n# ~/.blood/bin\n' + ZSHENV,
             '# fnm lives in ~/.zshrc\n# ~/.blood/bin\n' + ZSHENV_INSTALLED),
        ]:
            with self.subTest(label):
                self.write(ZSHRC_INSTALLED,
                           '# preserve me\nsource "$HOME/.atuin/bin/env"\neval "$(atuin init bash)"\n')
                zshenv.write_text(content)
                self.install('--apply')
                self.assertEqual(zshenv.read_text(), expected)
                for b in self.root.glob('*.startup-backup-*'):
                    b.unlink()

    def test_zshenv_drift_syntax_and_symlink_refuse_all_writes(self):
        zshenv = self.root / '.zshenv'
        for label, content, diagnostic in [
            ('custom fnm env', ZSHENV + 'eval "$(fnm env --shell zsh)"\n', 'drift'),
            ('custom aliases path', ZSHENV + 'export PATH="$HOME/.local/share/fnm/aliases/default/bin:$PATH"\n', 'drift'),
            ('duplicate fnm block', ZSHENV_INSTALLED + '\n' + ZSHENV_FNM_BLOCK, 'drift'),
            ('installed plus custom fnm', ZSHENV_INSTALLED + 'fnm use default\n', 'drift'),
            ('custom blood PATH', ZSHENV + 'export PATH="$HOME/.blood/bin:$PATH"\n', 'drift'),
            ('duplicate blood block', ZSHENV_INSTALLED + '\n' + ZSHENV_BLOOD_BLOCK, 'drift'),
            ('installed plus custom blood', ZSHENV_INSTALLED + 'path+=("$HOME/.blood/bin")\n', 'drift'),
            ('syntax error', ZSHENV + 'if then\n', 'Syntax validation'),
        ]:
            with self.subTest(label):
                self.write(ZSHRC, BASHRC)
                zshenv.write_text(content)
                self.assert_refused_without_changes(diagnostic)
        zshenv.unlink()
        for label, target in [('valid symlink', 'real-zshenv'), ('broken symlink', 'missing-zshenv')]:
            with self.subTest(label):
                self.write(ZSHRC, BASHRC)
                if label == 'valid symlink':
                    (self.root / target).write_text(ZSHENV)
                zshenv.symlink_to(target)
                result = self.install('--apply', succeeds=False)
                self.assertIn('non-regular or symlink', result.stderr)
                self.assertEqual(self.zsh.read_text(), ZSHRC)
                self.assertEqual(self.bash.read_text(), BASHRC)
                zshenv.unlink()
                if (self.root / target).exists():
                    (self.root / target).unlink()


class ZshenvNodeFallbackTests(ScratchTest):
    """Non-interactive zsh sourcing the installed .zshenv fallback finds fnm's default node."""

    def setUp(self):
        super().setUp()
        self.no_node_bin = make_isolated_bin(self.root / 'no-node-bin', ('sh', 'env'))
        self.home = self.root / 'home'
        self.home.mkdir()
        (self.home / '.zshrc').write_text(ZSHRC_INSTALLED)
        (self.home / '.bashrc').write_text(
            '# preserve me\nsource "$HOME/.atuin/bin/env"\neval "$(atuin init bash)"\n'
        )
        self.zshenv = self.home / '.zshenv'
        self.zshenv.write_text(ZSHENV)
        result = subprocess.run(
            [sys.executable, str(ROOT / 'apply-startup-fixes.py'),
             '--target-dir', str(self.home), '--apply'],
            env=self.env, capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def make_fake_node(self, bin_dir: Path, label: str) -> Path:
        bin_dir.mkdir(parents=True, exist_ok=True)
        node = bin_dir / 'node'
        node.write_text(f'#!/bin/sh\nprintf "node:{label} %s\\n" "$*"\n')
        node.chmod(0o755)
        return node

    def run_noninteractive_zsh(self, script: str, **extra_env: str) -> subprocess.CompletedProcess:
        env = {
            'PATH': str(self.no_node_bin),
            'HOME': str(self.home),
            'ZDOTDIR': str(self.home),
            'TMPDIR': str(self.root),
        }
        env.update(extra_env)
        return subprocess.run(
            ['/bin/zsh', '-c', script],
            env=env, capture_output=True, text=True, timeout=10,
        )

    def test_finds_fnm_default_node_across_locations_and_runs_env_node(self):
        fake_vp = self.root / 'fake-vp'
        fake_vp.write_text('#!/usr/bin/env node\n// fake vp\n')
        fake_vp.chmod(0o755)

        cases = [
            ('FNM_DIR with spaces', lambda h: h / 'my fnm', lambda h: {'FNM_DIR': str(h / 'my fnm')}),
            ('XDG_DATA_HOME', lambda h: h / 'xdg' / 'fnm', lambda h: {'XDG_DATA_HOME': str(h / 'xdg')}),
            ('~/.local/share/fnm', lambda h: h / '.local' / 'share' / 'fnm', lambda _h: {}),
            ('~/Library/Application Support/fnm', lambda h: h / 'Library' / 'Application Support' / 'fnm', lambda _h: {}),
            ('~/.fnm', lambda h: h / '.fnm', lambda _h: {}),
        ]
        for idx, (label, fnm_dir_fn, extra_fn) in enumerate(cases):
            with self.subTest(label):
                case_home = self.root / f'case-{idx}'
                case_home.mkdir()
                (case_home / '.zshenv').write_text(self.zshenv.read_text())
                node_bin = fnm_dir_fn(case_home) / 'aliases' / 'default' / 'bin'
                node_exe = self.make_fake_node(node_bin, label)
                extra = extra_fn(case_home)
                res = self.run_noninteractive_zsh(
                    f'print -r -- "which:$(command -v node)"\n'
                    f'print -r -- "leaked:${{+_fnm_dir}}"\n'
                    f'"{fake_vp}" check\n',
                    HOME=str(case_home),
                    ZDOTDIR=str(case_home),
                    **extra,
                )
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertEqual(res.stderr, '')
                self.assertIn(f'which:{node_exe}\n', res.stdout)
                self.assertIn('leaked:0\n', res.stdout)
                self.assertIn(f'node:{label} {fake_vp} check\n', res.stdout)

    def test_preserves_existing_node_and_stays_silent_when_missing(self):
        # Missing everywhere: clean exit, no stderr, no node.
        missing = self.run_noninteractive_zsh('command -v node || print -r -- "missing"')
        self.assertEqual((missing.returncode, missing.stdout, missing.stderr), (0, 'missing\n', ''))

        # Existing node on PATH wins over fnm default.
        existing_bin = self.root / 'existing-bin'
        existing_node = self.make_fake_node(existing_bin, 'existing')
        fnm_bin = self.home / '.local' / 'share' / 'fnm' / 'aliases' / 'default' / 'bin'
        self.make_fake_node(fnm_bin, 'fnm-default')
        present = self.run_noninteractive_zsh(
            'print -r -- "which:$(command -v node)"; print -r -- "path:$PATH"',
            PATH=f'{existing_bin}:{self.no_node_bin}',
        )
        self.assertEqual(present.returncode, 0, present.stderr)
        self.assertIn(f'which:{existing_node}\n', present.stdout)
        self.assertNotIn(str(fnm_bin), present.stdout)


class ZshenvBloodPathTests(ScratchTest):
    """Non-interactive zsh sourcing the installed .zshenv resolves ~/.blood/bin/blood when present."""

    def setUp(self):
        super().setUp()
        self.home = self.root / 'my home'
        self.home.mkdir()
        (self.home / '.zshrc').write_text(ZSHRC_INSTALLED)
        (self.home / '.bashrc').write_text(
            '# preserve me\nsource "$HOME/.atuin/bin/env"\neval "$(atuin init bash)"\n'
        )
        self.zshenv = self.home / '.zshenv'
        self.zshenv.write_text(ZSHENV)
        result = subprocess.run(
            [sys.executable, str(ROOT / 'apply-startup-fixes.py'),
             '--target-dir', str(self.home), '--apply'],
            env=self.env, capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def make_fake_blood(self, bin_dir: Path, label: str) -> Path:
        bin_dir.mkdir(parents=True, exist_ok=True)
        blood = bin_dir / 'blood'
        blood.write_text(f'#!/bin/sh\nprintf "blood:{label} %s\\n" "$*"\n')
        blood.chmod(0o755)
        return blood

    def run_noninteractive_zsh(self, script: str, **extra_env: str) -> subprocess.CompletedProcess:
        env = {
            'PATH': '/usr/bin:/bin',
            'HOME': str(self.home),
            'ZDOTDIR': str(self.home),
            'TMPDIR': str(self.root),
        }
        env.update(extra_env)
        return subprocess.run(
            ['/bin/zsh', '-c', script],
            env=env, capture_output=True, text=True, timeout=10,
        )

    def test_appends_blood_bin_when_present_without_duplicating(self):
        blood_bin = self.home / '.blood' / 'bin'
        blood_exe = self.make_fake_blood(blood_bin, 'toolchain')
        res = self.run_noninteractive_zsh(
            'print -r -- "which:$(command -v blood)"\n'
            'print -r -- "path:$PATH"\n'
            'blood --version\n'
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(res.stderr, '')
        self.assertIn(f'which:{blood_exe}\n', res.stdout)
        self.assertIn('blood:toolchain --version\n', res.stdout)
        path_line = next(line[5:] for line in res.stdout.splitlines() if line.startswith('path:'))
        self.assertTrue(path_line.endswith(f':{blood_bin}'))
        self.assertEqual(path_line.split(':').count(str(blood_bin)), 1)

        # Already on PATH: not duplicated on subsequent non-interactive shell startup.
        dedup = self.run_noninteractive_zsh(
            'print -r -- "$PATH"',
            PATH=f'/usr/bin:{blood_bin}:/bin',
        )
        self.assertEqual(dedup.returncode, 0, dedup.stderr)
        self.assertEqual(dedup.stdout.strip().split(':').count(str(blood_bin)), 1)

    def test_stays_absent_when_missing_and_preserves_existing_blood_precedence(self):
        missing = self.run_noninteractive_zsh(
            'command -v blood || print -r -- "missing"\n'
            'print -r -- "path:$PATH"\n'
        )
        self.assertEqual(missing.returncode, 0, missing.stderr)
        self.assertEqual(missing.stderr, '')
        self.assertIn('missing\n', missing.stdout)
        self.assertNotIn('.blood/bin', missing.stdout)

        # Existing blood earlier on PATH wins because ~/.blood/bin is appended.
        existing_bin = self.root / 'existing-bin'
        existing_blood = self.make_fake_blood(existing_bin, 'existing')
        self.make_fake_blood(self.home / '.blood' / 'bin', 'toolchain')
        present = self.run_noninteractive_zsh(
            'print -r -- "which:$(command -v blood)"\nblood check\n',
            PATH=f'{existing_bin}:/usr/bin:/bin',
        )
        self.assertEqual(present.returncode, 0, present.stderr)
        self.assertIn(f'which:{existing_blood}\n', present.stdout)
        self.assertIn('blood:existing check\n', present.stdout)


OMARCHY_BASHRC = '''# fleet-env
export BUN_OPTIONS=--bun
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"

# Omarchy environment
[[ -r /usr/share/omarchy/default/bash/env-bootstrap ]] && source /usr/share/omarchy/default/bash/env-bootstrap

# If not running interactively, don't do anything else (leave this above the rc source)
[[ $- != *i* ]] && return

alias v=nvim
'''
LINUX_BASHRC_BLOCK = '''# Fleet toolchains (~/.cargo/bin, ~/.blood/bin) for non-interactive and interactive shells.
for _fleet_bin in "$HOME/.cargo/bin" "$HOME/.blood/bin"; do
  if [ -n "${HOME:-}" ] && [ -d "$_fleet_bin" ]; then
    case ":${PATH:-}:" in
      *":$_fleet_bin:"*) ;;
      *) export PATH="${PATH:+$PATH:}$_fleet_bin" ;;
    esac
  fi
done
unset _fleet_bin
'''
LINUX_ENV_D_EXPECTED = (
    '# Fleet toolchain PATH for systemd --user services and non-interactive Linux sessions.\n'
    'PATH=${PATH:+$PATH:}$HOME/.local/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$HOME/.blood/bin\n'
)


class LinuxEnvInstallerTests(ScratchTest):
    """apply-startup-fixes.py --linux aligns environment.d, .bashrc, and ~/.local/bin links."""

    def setUp(self):
        super().setUp()
        self.home = self.root / 'linux-home'
        self.home.mkdir()
        self.bashrc = self.home / '.bashrc'
        self.bashrc.write_text(OMARCHY_BASHRC)
        self.bashrc.chmod(0o640)

    def make_tool(self, rel_path: str, label: str) -> Path:
        path = self.home / rel_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f'#!/bin/sh\nprintf "{label}:%s\\n" "$*"\n')
        path.chmod(0o755)
        return path

    def install(self, *args, succeeds=True):
        result = subprocess.run(
            [sys.executable, str(ROOT / 'apply-startup-fixes.py'),
             '--linux', '--target-dir', str(self.home), *args],
            env=self.env, capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(result.returncode == 0, succeeds, result.stderr)
        return result

    def test_dry_run_apply_idempotence_and_noninteractive_bash_resolution(self):
        for tool in ('cargo', 'rustc', 'rustup', 'board', 'agentprof', 'cargo-deny'):
            self.make_tool(f'.cargo/bin/{tool}', tool)
        self.make_tool('.blood/bin/blood', 'blood')

        dry = self.install()
        self.assertIn('Dry run', dry.stdout)
        self.assertIn('.config/environment.d/10-fleet-path.conf', dry.stdout)
        self.assertIn('.bashrc', dry.stdout)
        self.assertIn('.local/bin/cargo', dry.stdout)
        self.assertIn('.local/bin/cargo-deny', dry.stdout)
        self.assertFalse((self.home / '.config' / 'environment.d').exists())
        self.assertFalse((self.home / '.local' / 'bin').exists())
        self.assertEqual(self.bashrc.read_text(), OMARCHY_BASHRC)

        applied = self.install('--apply')
        self.assertIn('Created .config/environment.d/10-fleet-path.conf', applied.stdout)
        self.assertIn('Updated .bashrc', applied.stdout)
        self.assertIn('Linked .local/bin/cargo', applied.stdout)
        self.assertIn('Linked .local/bin/cargo-deny', applied.stdout)
        self.assertIn('Linked .local/bin/blood', applied.stdout)

        env_d = self.home / '.config' / 'environment.d' / '10-fleet-path.conf'
        self.assertEqual(env_d.read_text(), LINUX_ENV_D_EXPECTED)
        self.assertEqual(stat.S_IMODE(env_d.stat().st_mode), 0o644)
        self.assertEqual(stat.S_IMODE(self.bashrc.stat().st_mode), 0o640)

        bashrc_text = self.bashrc.read_text()
        self.assertIn(LINUX_BASHRC_BLOCK, bashrc_text)
        self.assertLess(
            bashrc_text.index(LINUX_BASHRC_BLOCK),
            bashrc_text.index('# If not running interactively'),
        )
        backups = list(self.home.glob('.bashrc.startup-backup-*'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_text(), OMARCHY_BASHRC)

        # Second apply is a clean no-op.
        again = self.install('--apply')
        self.assertIn('already installed', again.stdout)
        self.assertEqual(len(list(self.home.glob('.bashrc.startup-backup-*'))), 1)

        # Non-interactive bash -c with PAM-style ~/.local/bin PATH resolves all 6 tools.
        pam_env = {
            'HOME': str(self.home),
            'PATH': f'{self.home / ".local" / "bin"}:/usr/bin:/bin',
            'TMPDIR': str(self.root),
        }
        res = subprocess.run(
            ['/bin/bash', '-c',
             'for t in cargo rustc board agentprof cargo-deny blood; do printf "%s=%s\\n" "$t" "$(command -v "$t")"; done; '
             'cargo --version; rustc --version; board --version; agentprof --version; cargo-deny --version; blood --version'],
            env=pam_env, capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        for tool in ('cargo', 'rustc', 'board', 'agentprof', 'cargo-deny', 'blood'):
            self.assertIn(f'{tool}={self.home / ".local" / "bin" / tool}\n', res.stdout)
            self.assertIn(f'{tool}:--version\n', res.stdout)

        # Non-interactive bash sourcing .bashrc gets ~/.cargo/bin and ~/.blood/bin before early return.
        src_res = subprocess.run(
            ['/bin/bash', '-c',
             'source "$HOME/.bashrc"; printf "path:%s\\n" "$PATH"; '
             'command -v cargo; command -v blood'],
            env={'HOME': str(self.home), 'PATH': '/usr/bin:/bin', 'TMPDIR': str(self.root)},
            capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(src_res.returncode, 0, src_res.stderr)
        path_line = next(line[5:] for line in src_res.stdout.splitlines() if line.startswith('path:'))
        self.assertEqual(path_line.split(':').count(str(self.home / '.cargo' / 'bin')), 1)
        self.assertEqual(path_line.split(':').count(str(self.home / '.blood' / 'bin')), 1)

    def test_edge_layouts_missing_bashrc_and_broken_managed_symlink_repair(self):
        self.make_tool('.cargo/bin/cargo', 'cargo')
        self.make_tool('.blood/bin/blood', 'blood')
        local_bin = self.home / '.local' / 'bin'
        local_bin.mkdir(parents=True)
        # Broken symlink into ~/.cargo/bin is repaired atomically.
        (local_bin / 'cargo').symlink_to(self.home / '.cargo' / 'bin' / 'old-cargo')
        # Missing .bashrc is allowed on Linux; environment.d and links still install.
        self.bashrc.unlink()
        res = self.install('--apply')
        self.assertIn('Linked .local/bin/cargo', res.stdout)
        self.assertEqual(os.readlink(local_bin / 'cargo'), str(self.home / '.cargo' / 'bin' / 'cargo'))
        self.assertEqual(os.readlink(local_bin / 'blood'), str(self.home / '.blood' / 'bin' / 'blood'))
        self.assertFalse((local_bin / 'rustc').exists())

        # .bashrc without interactive guard gets the block appended cleanly.
        self.bashrc.write_text('export FOO=bar\n')
        self.install('--apply')
        self.assertEqual(self.bashrc.read_text(), 'export FOO=bar\n\n' + LINUX_BASHRC_BLOCK)

    def test_conflicts_and_drift_refuse_all_writes(self):
        self.make_tool('.cargo/bin/cargo', 'cargo')
        self.make_tool('.blood/bin/blood', 'blood')

        # Existing regular file in ~/.local/bin/cargo refuses all writes.
        local_bin = self.home / '.local' / 'bin'
        local_bin.mkdir(parents=True)
        (local_bin / 'cargo').write_text('#!/bin/sh\n')
        res = self.install('--apply', succeeds=False)
        self.assertIn('non-symlink', res.stderr)
        self.assertFalse((self.home / '.config' / 'environment.d').exists())
        self.assertEqual(self.bashrc.read_text(), OMARCHY_BASHRC)
        (local_bin / 'cargo').unlink()

        # Existing wrong symlink in ~/.local/bin/blood refuses all writes.
        other = self.root / 'other-blood'
        other.write_text('#!/bin/sh\n')
        (local_bin / 'blood').symlink_to(other)
        res = self.install('--apply', succeeds=False)
        self.assertIn('existing symlink', res.stderr)
        self.assertFalse((self.home / '.config' / 'environment.d').exists())
        (local_bin / 'blood').unlink()

        # Custom .blood/bin line in .bashrc refuses as drift.
        self.bashrc.write_text(OMARCHY_BASHRC + 'export PATH="$HOME/.blood/bin:$PATH"\n')
        res = self.install('--apply', succeeds=False)
        self.assertIn('drift', res.stderr)
        self.assertFalse((self.home / '.config' / 'environment.d').exists())

        # Symlink target for 10-fleet-path.conf refuses all writes.
        self.bashrc.write_text(OMARCHY_BASHRC)
        env_d_dir = self.home / '.config' / 'environment.d'
        env_d_dir.mkdir(parents=True)
        (env_d_dir / '10-fleet-path.conf').symlink_to(self.root / 'real.conf')
        res = self.install('--apply', succeeds=False)
        self.assertIn('non-regular or symlink', res.stderr)
        self.assertEqual(self.bashrc.read_text(), OMARCHY_BASHRC)


if __name__ == '__main__':
    unittest.main()
