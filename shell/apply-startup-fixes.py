#!/usr/bin/env python3
"""Review shell startup changes by default; use --apply to install with backups."""

import argparse
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile
import uuid


def replace_exact(text: str, old: str, new: str, label: str) -> str:
    if text.count(old) == 1 and (not new or new not in text):
        return text.replace(old, new, 1)
    if new and text.count(new) == 1 and old not in text:
        return text
    raise ValueError(f"Unexpected or ambiguous {label}; refusing configuration drift")


OMZ_SOURCE = "source $ZSH/oh-my-zsh.sh\n"
COMPLETIONS = 'source "$HOME/.config/shell/completions.zsh"\n'
UV_EVALS = 'eval "$(uv generate-shell-completion zsh)"\neval "$(uvx --generate-shell-completion zsh)"\n'
FNM_OLD = "fnm env --use-on-cd --version-file-strategy=recursive"
FNM_NEW = "fnm env --shell zsh --use-on-cd --version-file-strategy=recursive"
ZSHENV_FNM_NODE = """# Fallback Node.js for non-interactive shells (e.g. vp/tsgolint); interactive shells use fnm env.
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
"""
ZSHENV_FNM_CONFLICT = re.compile(r"^[ \t]*[^#\n]*(?:\bfnm\b|aliases/default/bin)", re.MULTILINE)
ZSHENV_BLOOD_BIN = """# Blood toolchain for non-interactive and interactive shells when installed.
if [[ -n "${HOME:-}" && -d "$HOME/.blood/bin" ]]; then
  case ":${PATH:-}:" in
    *":$HOME/.blood/bin:"*) ;;
    *) export PATH="${PATH:+$PATH:}$HOME/.blood/bin" ;;
  esac
fi
"""
ZSHENV_BLOOD_CONFLICT = re.compile(r"^[ \t]*[^#\n]*\.blood/bin(?:\b|/|$)", re.MULTILINE)
LINUX_ENV_D_REL = Path(".config") / "environment.d" / "10-fleet-path.conf"
LINUX_ENV_D_CONTENT = (
    "# Fleet toolchain PATH for systemd --user services and non-interactive Linux sessions.\n"
    "PATH=${PATH:+$PATH:}$HOME/.local/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$HOME/.blood/bin\n"
)
LINUX_BASHRC_BLOCK = """# Fleet toolchains (~/.cargo/bin, ~/.blood/bin) for non-interactive and interactive shells.
for _fleet_bin in "$HOME/.cargo/bin" "$HOME/.blood/bin"; do
  if [ -n "${HOME:-}" ] && [ -d "$_fleet_bin" ]; then
    case ":${PATH:-}:" in
      *":$_fleet_bin:"*) ;;
      *) export PATH="${PATH:+$PATH:}$_fleet_bin" ;;
    esac
  fi
done
unset _fleet_bin
"""
LINUX_BASHRC_INTERACTIVE_GUARD = re.compile(
    r"^[ \t]*(?:\[\[\s+\$-\s+!=\s+\*i\*\s+\]\]\s*&&\s*return\b"
    r"|\[\s+-z\s+\"\$PS1\"\s+\]\s*&&\s*return\b"
    r"|case\s+\$-\s+in\s+\*i\*\)\s*;;\s*\*\)\s*return\b)",
    re.MULTILINE,
)
LINUX_LOCAL_BIN_TOOLS = (
    ("cargo", Path(".cargo") / "bin" / "cargo"),
    ("rustc", Path(".cargo") / "bin" / "rustc"),
    ("rustup", Path(".cargo") / "bin" / "rustup"),
    ("board", Path(".cargo") / "bin" / "board"),
    ("agentprof", Path(".cargo") / "bin" / "agentprof"),
    ("rustfmt", Path(".cargo") / "bin" / "rustfmt"),
    ("cargo-fmt", Path(".cargo") / "bin" / "cargo-fmt"),
    ("cargo-clippy", Path(".cargo") / "bin" / "cargo-clippy"),
    ("cargo-deny", Path(".cargo") / "bin" / "cargo-deny"),
    ("rustdoc", Path(".cargo") / "bin" / "rustdoc"),
    ("blood", Path(".blood") / "bin" / "blood"),
)


def move_compinit(text: str) -> str:
    """Run compinit once, through Oh My Zsh, after adding ~/.zsh/functions."""
    old_source = OMZ_SOURCE
    new_source = "fpath=(~/.zsh/functions $fpath)\n" + old_source
    old_compinit = "\nfpath=(~/.zsh/functions $fpath)\nautoload -Uz compinit\ncompinit\n"
    early_autoload = "\nautoload -Uz compinit\n\n# fnm\n"
    if old_compinit not in text and early_autoload not in text:
        return text
    # Treat these two moves as one operation so a partial install is rejected.
    if text.count(old_compinit) != 1 or text.count(early_autoload) != 1 or text.count(old_source) != 1 or new_source in text:
        raise ValueError("Unexpected compinit blocks; refusing configuration drift")
    text = text.replace(old_compinit, "\n", 1)
    text = text.replace(early_autoload, "\n# fnm\n", 1)
    return text.replace(old_source, new_source, 1)


# Whole, uncommented lines only: a commented-out copy must never match.
OMZ_LINE = re.compile(r"^" + re.escape(OMZ_SOURCE), re.MULTILINE)
# Any compinit after Oh My Zsh's reloads the dump and drops the uv registrations.
OTHER_COMPINIT = re.compile(r"^[ \t]*[^#\n]*\bcompinit\b", re.MULTILINE)


def install_completions(text: str) -> str:
    """Load the cached uv and uvx completions once Oh My Zsh has run compinit."""
    if OTHER_COMPINIT.search(text):
        raise ValueError("Unexpected compinit outside Oh My Zsh; refusing configuration drift")
    if UV_EVALS in text:
        return replace_exact(text, UV_EVALS, COMPLETIONS, "uv completion initialization")
    if text.count(COMPLETIONS) == 1 and "generate-shell-completion" not in text:
        return text
    if COMPLETIONS in text or "generate-shell-completion" in text or len(OMZ_LINE.findall(text)) != 1:
        raise ValueError("Unexpected uv completion initialization; refusing configuration drift")
    return OMZ_LINE.sub(lambda _: OMZ_SOURCE + COMPLETIONS, text, count=1)


def select_fnm_shell(text: str) -> str:
    """Name zsh explicitly wherever fnm's environment is generated without a shell."""
    lines = text.splitlines(keepends=True)
    for index, line in enumerate(lines):
        if "fnm env" in line and "--shell" not in line and not line.lstrip().startswith("#"):
            if line.count(FNM_OLD) != 1:
                raise ValueError("Unexpected fnm initialization; refusing configuration drift")
            lines[index] = line.replace(FNM_OLD, FNM_NEW)
    return "".join(lines)


def transform_zsh(text: str) -> str:
    text = select_fnm_shell(install_completions(move_compinit(text)))
    return replace_exact(
        text,
        'eval "$(atuin init zsh)"\n',
        'source "$HOME/.config/shell/interactive.zsh"\n',
        "Atuin initialization",
    )


def transform_bash(text: str) -> str:
    old = 'eval "$(atuin init bash)"\n'
    new = 'source "$HOME/.atuin/bin/env"\n' + old
    # The new block contains the old line by design.
    if text.count(new) == 1 and text.count(old) == 1:
        return text
    if text.count(old) != 1 or 'source "$HOME/.atuin/bin/env"' in text:
        raise ValueError("Unexpected Atuin initialization; refusing configuration drift")
    return text.replace(old, new, 1)


def _ensure_zshenv_block(text: str, block: str, conflict: re.Pattern[str], label: str) -> str:
    count = text.count(block)
    if count == 1:
        remainder = text.replace(block, "", 1)
        if conflict.search(remainder):
            raise ValueError(f"Unexpected {label} in .zshenv; refusing configuration drift")
        return text
    if count > 1 or conflict.search(text):
        raise ValueError(f"Unexpected {label} in .zshenv; refusing configuration drift")
    if not text:
        return block
    if text.endswith("\n\n"):
        return text + block
    if text.endswith("\n"):
        return text + "\n" + block
    return text + "\n\n" + block


def transform_zshenv(text: str) -> str:
    text = _ensure_zshenv_block(text, ZSHENV_FNM_NODE, ZSHENV_FNM_CONFLICT, "fnm initialization")
    return _ensure_zshenv_block(text, ZSHENV_BLOOD_BIN, ZSHENV_BLOOD_CONFLICT, "blood PATH initialization")


def transform_linux_bashrc(text: str) -> str:
    count = text.count(LINUX_BASHRC_BLOCK)
    if count == 1:
        remainder = text.replace(LINUX_BASHRC_BLOCK, "", 1)
        if ZSHENV_BLOOD_CONFLICT.search(remainder):
            raise ValueError("Unexpected blood PATH initialization in .bashrc; refusing configuration drift")
        return text
    if count > 1 or ZSHENV_BLOOD_CONFLICT.search(text):
        raise ValueError("Unexpected blood PATH initialization in .bashrc; refusing configuration drift")
    match = LINUX_BASHRC_INTERACTIVE_GUARD.search(text)
    if match is not None:
        insert_at = match.start()
        lines_before = text[:insert_at].splitlines(keepends=True)
        while lines_before and lines_before[-1].lstrip().startswith("#"):
            insert_at -= len(lines_before.pop())
        prefix = text[:insert_at]
        suffix = text[insert_at:]
        if not prefix:
            return LINUX_BASHRC_BLOCK + "\n" + suffix
        if prefix.endswith("\n\n"):
            return prefix + LINUX_BASHRC_BLOCK + "\n" + suffix
        if prefix.endswith("\n"):
            return prefix + "\n" + LINUX_BASHRC_BLOCK + "\n" + suffix
        return prefix + "\n\n" + LINUX_BASHRC_BLOCK + "\n" + suffix
    if not text:
        return LINUX_BASHRC_BLOCK
    if text.endswith("\n\n"):
        return text + LINUX_BASHRC_BLOCK
    if text.endswith("\n"):
        return text + "\n" + LINUX_BASHRC_BLOCK
    return text + "\n\n" + LINUX_BASHRC_BLOCK


def _resolve_shell(name: str, fallback: str) -> str:
    return shutil.which(name) or fallback


def _validate_shell_syntax(filename: str, proposed: bytes, shell: str) -> None:
    with tempfile.TemporaryDirectory(prefix="shell-startup-check-") as temp_dir:
        candidate = Path(temp_dir) / filename
        candidate.write_bytes(proposed)
        result = subprocess.run([shell, "-n", str(candidate)], capture_output=True)
        if result.returncode:
            raise ValueError(f"Syntax validation failed for {filename}; no files changed")


def _plan_linux_changes(
    target_dir: Path,
) -> tuple[list[tuple[Path, bytes | None, bytes, int]], list[tuple[Path, Path]]]:
    file_changes: list[tuple[Path, bytes | None, bytes, int]] = []
    link_changes: list[tuple[Path, Path]] = []

    env_d_file = target_dir / LINUX_ENV_D_REL
    for parent in (target_dir / ".config", env_d_file.parent):
        if os.path.lexists(parent) and not parent.is_dir():
            raise ValueError(f"Refusing non-directory target: {parent}")
    proposed_env_d = LINUX_ENV_D_CONTENT.encode("utf-8")
    if os.path.lexists(env_d_file):
        info = env_d_file.lstat()
        if not stat.S_ISREG(info.st_mode):
            raise ValueError(f"Refusing non-regular or symlink target: {env_d_file}")
        original_env_d = env_d_file.read_bytes()
        if proposed_env_d != original_env_d:
            file_changes.append((env_d_file, original_env_d, proposed_env_d, stat.S_IMODE(info.st_mode)))
    else:
        file_changes.append((env_d_file, None, proposed_env_d, 0o644))

    for filename, transform, shell_name, fallback_shell in (
        (".bashrc", transform_linux_bashrc, "bash", "/bin/bash"),
        (".zshenv", transform_zshenv, "zsh", "/bin/zsh"),
    ):
        target = target_dir / filename
        if not os.path.lexists(target):
            continue
        info = target.lstat()
        if not stat.S_ISREG(info.st_mode):
            raise ValueError(f"Refusing non-regular or symlink target: {target}")
        original = target.read_bytes()
        proposed = transform(original.decode("utf-8")).encode("utf-8")
        _validate_shell_syntax(filename, proposed, _resolve_shell(shell_name, fallback_shell))
        if proposed != original:
            file_changes.append((target, original, proposed, stat.S_IMODE(info.st_mode)))

    local_bin = target_dir / ".local" / "bin"
    for parent in (target_dir / ".local", local_bin):
        if os.path.lexists(parent) and not parent.is_dir():
            raise ValueError(f"Refusing non-directory target: {parent}")
    real_target_dir = Path(os.path.realpath(str(target_dir)))
    managed_roots = {
        os.path.normpath(str(target_dir / ".cargo" / "bin")),
        os.path.normpath(str(target_dir / ".blood" / "bin")),
        os.path.normpath(str(real_target_dir / ".cargo" / "bin")),
        os.path.normpath(str(real_target_dir / ".blood" / "bin")),
    }
    for name, rel_source in LINUX_LOCAL_BIN_TOOLS:
        source = target_dir / rel_source
        if not (source.is_file() and os.access(source, os.X_OK)):
            continue
        dest = local_bin / name
        if os.path.lexists(dest):
            if dest.is_symlink():
                raw = os.readlink(dest)
                raw_path = Path(raw)
                norm_target = (
                    os.path.normpath(str(raw_path))
                    if raw_path.is_absolute()
                    else os.path.normpath(os.path.join(str(dest.parent), raw))
                )
                expected_targets = {
                    os.path.normpath(str(source)),
                    os.path.normpath(str(real_target_dir / rel_source)),
                }
                if norm_target in expected_targets:
                    continue
                if not dest.exists() and any(
                    norm_target == root or norm_target.startswith(root + os.sep) for root in managed_roots
                ):
                    link_changes.append((dest, source))
                    continue
                raise ValueError(f"Refusing to overwrite existing symlink {dest} -> {raw}; expected {source}")
            raise ValueError(f"Refusing to overwrite non-symlink target: {dest}")
        link_changes.append((dest, source))

    return file_changes, link_changes


def _install_symlink(dest: Path, source: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    staged = dest.parent / f".{dest.name}.startup-link-{os.getpid()}-{uuid.uuid4().hex[:8]}"
    try:
        os.symlink(str(source), staged)
        os.replace(staged, dest)
    finally:
        if os.path.lexists(staged):
            os.unlink(staged)


def _apply_linux(target_dir: Path, apply: bool) -> None:
    file_changes, link_changes = _plan_linux_changes(target_dir)
    if not file_changes and not link_changes:
        print("Linux shell environment fixes are already installed; no changes needed.")
        return
    labels = [str(target.relative_to(target_dir)) for target, _, _, _ in file_changes] + [
        str(dest.relative_to(target_dir)) for dest, _ in link_changes
    ]
    if not apply:
        print(
            "Dry run: validated changes for "
            + ", ".join(labels)
            + ". Use --apply to install with private backups."
        )
        return
    for target, original, _, _ in file_changes:
        if original is None:
            continue
        fd, backup = tempfile.mkstemp(prefix=target.name + ".startup-backup-", dir=target.parent)
        with os.fdopen(fd, "wb") as stream:
            stream.write(original)
        print(f"Private backup: {backup}")
    env_d_updated = False
    for target, original, proposed, mode in file_changes:
        target.parent.mkdir(parents=True, exist_ok=True)
        fd, staged = tempfile.mkstemp(prefix=target.name + ".startup-new-", dir=target.parent)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(proposed)
                os.fchmod(stream.fileno(), mode)
            os.replace(staged, target)
        finally:
            if os.path.exists(staged):
                os.unlink(staged)
        rel = target.relative_to(target_dir)
        action = "Created" if original is None else "Updated"
        print(f"{action} {rel}")
        if rel == LINUX_ENV_D_REL:
            env_d_updated = True
    for dest, source in link_changes:
        _install_symlink(dest, source)
        print(f"Linked {dest.relative_to(target_dir)} -> {source}")
    if env_d_updated:
        print("Reload systemd --user environment (or log back in) for running user services to pick up environment.d changes.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target-dir", type=Path, default=Path.home())
    parser.add_argument("--apply", action="store_true", help="write validated changes and private backups")
    parser.add_argument(
        "--linux",
        action="store_true",
        help="align Linux non-interactive PATH (environment.d, .bashrc, and ~/.local/bin toolchain links)",
    )
    args = parser.parse_args()
    if args.linux:
        _apply_linux(args.target_dir, args.apply)
        return
    changes = []
    for filename, transform, shell, required in (
        (".zshrc", transform_zsh, _resolve_shell("zsh", "/bin/zsh"), True),
        (".bashrc", transform_bash, _resolve_shell("bash", "/bin/bash"), True),
        (".zshenv", transform_zshenv, _resolve_shell("zsh", "/bin/zsh"), False),
    ):
        target = args.target_dir / filename
        if not required and not os.path.lexists(target):
            continue
        info = target.lstat()
        if not stat.S_ISREG(info.st_mode):
            raise ValueError(f"Refusing non-regular or symlink target: {target}")
        original = target.read_bytes()
        proposed = transform(original.decode("utf-8")).encode("utf-8")
        _validate_shell_syntax(filename, proposed, shell)
        if proposed != original:
            changes.append((target, original, proposed, stat.S_IMODE(info.st_mode)))
    if not changes:
        print("Shell startup fixes are already installed; no changes needed.")
        return
    if not args.apply:
        print("Dry run: validated changes for " + ", ".join(item[0].name for item in changes) + ". Use --apply to install with private backups.")
        return
    # Validate every input and candidate before creating backups or changing files.
    for target, original, _, _ in changes:
        fd, backup = tempfile.mkstemp(prefix=target.name + ".startup-backup-", dir=target.parent)
        with os.fdopen(fd, "wb") as stream:
            stream.write(original)
        print(f"Private backup: {backup}")
    for target, _, proposed, mode in changes:
        fd, staged = tempfile.mkstemp(prefix=target.name + ".startup-new-", dir=target.parent)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(proposed)
                os.fchmod(stream.fileno(), mode)
            os.replace(staged, target)
        finally:
            if os.path.exists(staged):
                os.unlink(staged)
        print(f"Updated {target.name}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError) as error:
        raise SystemExit(str(error)) from error
