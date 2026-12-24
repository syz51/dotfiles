#!/bin/sh
# Install the pinned Playwright package and its headless Chromium.
# Safe to run again; it only downloads what is missing.
set -eu
if ! command -v bun >/dev/null 2>&1 && [ -x "${HOME:-}/.bun/bin/bun" ]; then
  PATH="$HOME/.bun/bin:$PATH"
  export PATH
fi
cd "$(dirname "$0")/.."
bun install --frozen-lockfile
bunx playwright install chromium-headless-shell
