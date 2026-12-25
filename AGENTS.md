# Dotfiles

- After testing, review and clean up temporary test files, including session transcripts and folders the test created.
- Keep the test suite in step with every change: add or update tests for the behavior you touch, and when removing or replacing behavior, rewrite its tests to pin the new behavior instead of deleting them.
- Do not read `SETUP.md` wholesale (~88 KB); grep only the section you need if editing it.

## Verification

Run the focused suites for the area you changed (and the full JS suite before finishing):

```sh
bun test gemini agents/hooks agents/tests agents/factory
bun agents/factory/cli.js setups --check
nvim --headless -u NONE -l nvim/tests/config.lua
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
```

For `agents/factory/ui` Playwright end-to-end tests, run `sh agents/skills/headless-browser/scripts/setup.sh` first if Chromium is missing.
