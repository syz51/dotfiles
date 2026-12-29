# Dotfiles

- After testing, review and clean up temporary test files, including session transcripts and folders the test created.
- Keep the test suite in step with every change: add or update tests for the behavior you touch, and when removing or replacing behavior, rewrite its tests to pin the new behavior instead of deleting them. After each change, run the offline suites below.
- Do not read `SETUP.md` wholesale (~88 KB); grep only the section you need if editing it.

## Verification

From the repository root, run the offline suites (run `sh agents/skills/headless-browser/scripts/setup.sh` first if Playwright or headless Chromium is missing for `agents/factory/ui` end-to-end tests):

```sh
sh agents/skills/headless-browser/scripts/setup.sh
nvim --headless -u NONE -l nvim/tests/config.lua
bun test gemini agents/hooks agents/tests agents/factory
bun agents/factory/cli.js setups --check
uv run --no-project --python 3.11 python -B -m unittest discover -s rex/tests -v
uv run --no-project python -B shell/test-startup-fixes.py -v
uv run --no-project python -B shell/test-vp-launcher.py -v
uv run --no-project python -B shell/test-tailscale-launcher.py -v
uv run --no-project --python 3.11 python -B -m unittest discover -s t3code/tests -v
uv run --no-project --python 3.11 python -B -m unittest discover -s disk-alert/tests -v
uv run --no-project --python 3.11 python -B -m unittest discover -s cargo/tests -v
uv run --no-project --python 3.11 python -B -m unittest discover -s kache/tests -v
uv run --no-project --python 3.11 python -B -m unittest discover -s config-sync/tests -v
uv run --no-project --python 3.11 python -B -m unittest discover -s fleet-profiler/tests -v
uv run --no-project --python 3.11 python -B -m unittest discover -s orca/tests -v
uv run --no-project --python 3.11 python -B -m unittest discover -s agent-board/tests -v
```
