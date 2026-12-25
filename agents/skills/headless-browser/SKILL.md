---
name: headless-browser
description: Screenshot and check web pages in a local headless Chromium. Use it to see a page you built or changed, a dev server, a static HTML file or a public URL; to click, type or press keys first and capture each state; or to collect console errors, page exceptions and failed requests. Use it to verify your own UI changes and for repeatable captures from a script; use the in-app preview only when the user asks for it.
---

# Headless browser

`scripts/browse.ts` opens a page in headless Chromium, runs steps in the order
given, saves PNG screenshots and prints one JSON report. Read each PNG with
`read_file` (or the Read tool) to see it.

## Run

```sh
B=~/.config/agents/skills/headless-browser/scripts/browse.ts
bun $B localhost:5173
bun $B localhost:5173/settings --width 390 --height 844 --full
bun $B https://example.com --scheme dark --element 'main'
bun $B localhost:4173/1 --click '#scene-1' --wait 200 --shot --press ArrowRight --shot
bun $B localhost:3000 --fill 'input[name=q]=tuios' --press Enter --wait-for '.results' --full
bun $B localhost:3000 --eval 'document.querySelectorAll("img:not([alt])").length'
bun $B file:///abs/path/page.html --strict
```

`bun $B --help` lists every option. Steps are `--click`, `--hover`,
`--fill SEL=TEXT`, `--press`, `--scroll`, `--wait MS`, `--wait-for SEL`,
`--goto`, `--eval JS`, `--shot`, `--full` and `--element SEL`. Each screenshot
step takes an optional output `PATH`: omitting `PATH` writes a numbered PNG in
`--dir`, a relative `PATH` is resolved under `--dir`, and an absolute `PATH` is
written as given. Without a screenshot step, one viewport shot is taken at the
end.

The report has `url`, `title`, `status`, `screenshots`, `evals`, `pageErrors`,
`consoleErrors`, `consoleWarnings`, `failedRequests`, `error` and `failedStep`. Check the
error fields even when the screenshot looks right. The exit code is 1 when a
navigation or step failed, or with `--strict` when the page threw or logged an
error. It is 3 when Playwright or its Chromium binary is not installed.

## Setup

When local `node_modules/playwright` is absent (such as in a linked dotfiles
worktree), `browse.ts` first falls back to a version-matching installed skill
directory (the worktree's main checkout, `~/.config/agents/skills/headless-browser`,
or `~/.gemini/config/skills/headless-browser`). Otherwise, `browse.ts`
automatically runs `setup.sh` once before launch if `node_modules/playwright` is
missing, the installed Playwright package drifts from `package.json`, or its
`chromium-headless-shell` binary is missing (set `HEADLESS_BROWSER_NO_AUTO_SETUP=1`
to skip auto-setup and exit 3 instead), and `config-sync` keeps the checkout's
install synced after updates. When the script exits 3 (such as on a fresh checkout
or while offline), run `sh ~/.config/agents/skills/headless-browser/scripts/setup.sh`.
It installs the pinned package from `bun.lock` and the matching
`chromium-headless-shell` into Playwright's cache
(`~/Library/Caches/ms-playwright`), and is safe to repeat. Do not delete that
cache or the skill's `node_modules` during task cleanup: they are this tool's
installation, not task files.

## Habits

- Take a screenshot after a click or key press only once the change has
  settled: add `--wait 150` to `--wait 300` after the step when the page
  animates, or `--wait-for` when it loads something.
- Capture the target element with `--element` when the surrounding page is
  noise. Use `--full` for long pages, and `--width 390` for phone layouts.
- Fixed and sticky elements such as headers and floating buttons appear in
  element and full-page shots at their current viewport position.
- Use `--scheme dark` and `--scheme light` to check both themes, and
  `--reduced-motion` for motion-sensitive pages.
- When the session has a scratchpad directory, pass
  `--dir <scratchpad>/headless-browser` so numbered screenshots and relative
  `PATH`s land there. Otherwise `--dir` defaults to `$TMPDIR/headless-browser/`.
  Delete the ones you made when the task is done, unless the user wants to keep
  them. Save shots meant for the user elsewhere with an absolute path.
- Pages served by a dev server need it running first. Start it in the
  background, and stop it afterwards if you started it.

## Feedback on this skill

Report it with `feedback` and `about` `headless-browser`. To review that feedback, read the
feedback board's items about `headless-browser` and the dotfiles tasks they were routed to,
then change this file and its pins in `agents/tests/config.test.js` through a dotfiles PR.
