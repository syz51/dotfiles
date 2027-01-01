---
name: ui-climb
description: Hill-climb a web UI with UI Hill-Climb v2, combining a $0 Playwright UX physics floor, scripted multi-step journey filmstrips, per-project binary screen-job assertions (jobChecks[]), and 2-pass order-swapped pairwise A/B judging with Gemini 4 Neon anchored strictly to ui-brief.md. Covers Phase 0 direction setup, Phase 1 physics floor, Phase 2 binary + pairwise rounds, decision.tsv tracking, auto-revert to Champion, --structural rounds, HTML filmstrip reports, and the draft PR owner hand-over. Use when a task asks to climb, polish, or redesign a web UI, or names a ui-climb.json or ui-brief.md.
---

# UI Hill-Climb v2

UI Hill-Climb v2 improves a web UI in fast, grounded rounds with four clean layers:

1. **Layer 1 — `$0` Playwright UX Physics Floor (`checks.js` v2):** WCAG AA contrast, accessible names, image alt text, horizontal overflow, console/page/network errors, unintended text clipping (flags hard-clipped `overflow-x: hidden|clip` lacking effective ellipsis — including `flex`/`inline-flex`/`grid` containers — even with `title`/tooltip; tooltip exemption applies only when effective ellipsis is active), viewport- or ancestor-clipped modals/popovers, overlapping interactive siblings, prose measure (`45–80ch` on `[data-ui-role="prose"]`), `CLS == 0` via `PerformanceObserver`, scroll-anchor stability across journey steps, keyboard Tab focus-ring & `Esc` focus-restore probe, and `>= 40px` mobile tap targets. **Zero LLM judge calls run while deterministic checks or UX physics defects > 0.**
2. **Layer 2 — Scripted Multi-Step Journeys (`journeys[]`) + Screens (`screens[]`):** Captures interactive multi-step flows (before -> mid -> after) in a single browser session with per-step DOM physics telemetry composited into a labeled filmstrip PNG, alongside single-shot screens (viewports up to `3840×2160`, including `2560×1440` QHD). No external marketing URL references or degraded-control calibration.
3. **Layer 3 — Binary Screen-Job Checks + 2-Pass Swapped Pairwise A/B (`council.js` v2):** Evaluates per-project binary (`PASS`/`FAIL`) `jobChecks[]` (requiring concrete element/region citations and actionable fixes on every `FAIL`) plus a blind 2-pass order-swapped pairwise A/B (`Pass 1: [Champion, Candidate]`, `Pass 2: [Candidate, Champion]`, order flip = **Tie**) using Gemini 4 Neon (`--effort high`), anchored strictly to the project's `ui-brief.md`. SHA-256 compares Champion vs Candidate captures to short-circuit 100% pixel-identical rounds to `tie` with 0 judge calls, omit byte-identical captures from partial diffs while carrying forward unchanged screen-scoped Champion `jobChecks[]`, and encode pairwise attachments as WebP q=85 (transparent PNG fallback). Supports per-mode judge effort via `judge.structuralEffort` and CLI `--effort <low|medium|high|xhigh|max>`.
4. **Layer 4 — `decision.tsv`, Champion & Live Multi-Round HTML Observatory:** Logs every round to `decision.tsv` (`id, hypothesis, commit, physics_defects, job_checks_passed, pairwise_verdict, verdict, note`), promotes winners to Champion, auto-reverts committed regressions to Champion while keeping `ui-climb.json` and `ui-brief.md`, supports unrestricted `--structural` rounds, and automatically refreshes a deduplicated multi-round HTML Observatory (`hub/runs/<project>/<run-id>/report.html` + `run-manifest.json` + top-level `hub/index.html`) after every `ui capture` and `ui round` (plus standalone single-file `ui report --out` with single-copy WebP q=82 embedding, `--champions-only`, and `--compact`).

```sh
UI="bun ~/.config/agents/factory/cli.js ui"   # every subcommand takes --config PATH (default ui-climb.json)
$UI capture [--checks] [--only <id[,id...]>] [--baseline <ref>] [--skip-baseline]
                                  # $0 screenshots + journey filmstrips + UX physics floor + refresh Observatory
$UI round [-m "<hypothesis>"] [--baseline <ref>] [--effort <level>]
                                  # Layer 1 physics floor -> Layer 3 jobChecks + swapped A/B -> decision.tsv + Observatory
$UI verify-judge [--effort <level>] # optional quick judge schema & swap-symmetry sanity check
$UI status                        # Champion, decision.tsv table, spending, plateau & --structural guidance
$UI report [--out report.html] [--champions-only] [--compact]
                                  # standalone self-contained HTML multi-round comparison report (WebP q=82)
$UI publish-tsv --project <name> --run <id> --kind eval|bench --tsv <path> [--title <title>]
                                  # publish kb-eval / kb-bench decision.tsv trend charts into the same hub
bun ~/.config/agents/factory/cli.js climb-publish [--config ui-climb.json | --tsv <path> | --sync-only]
```

Use `headless-browser` when you need to inspect an interactive state outside `ui-climb.json`. Do not treat outdated global frontend skill rules or global anti-pattern lists as mandatory — all product taste, visual direction, and anti-patterns live in the project's `ui-brief.md`.

## Phase 0 — Direction Sprint (`ui-brief.md` + `ui-climb.json`)

Write two files in the project (commit them before Round 1):

1. **`ui-brief.md`** — the single source of truth for the judge and climber:
   - Product North Star: who uses it, what job each screen/journey accomplishes, and what "calm, effortless, trustworthy" feels like for this product.
   - Explicit visual taste, hierarchy goals, and project-specific anti-patterns.
   - Explicit permission for **unrestricted design evolution**: themes, color palettes, typography, spacing, layout structure, and components are free to evolve as long as the change serves the North Star and keeps internal coherence across screens, journeys, and light/dark themes.

2. **`ui-climb.json`** (schema `version: 2`, paths relative to its folder):

```json
{
  "version": 2,
  "name": "my-app-web",
  "brief": "ui-brief.md",
  "root": ".",
  "setup": [["bun", "install", "--frozen-lockfile"]],
  "checks": [["bun", "run", "typecheck"], ["bun", "test"], ["bun", "run", "build"]],
  "serve": { "command": ["bun", "dev/server.ts", "--port", "{port}"], "ready": "/healthz" },
  "screens": [
    { "id": "home", "title": "Home", "path": "/", "views": ["desktop-light", "desktop-dark", "phone-light"] },
    { "id": "empty", "title": "Empty state", "path": "/lists/empty", "views": ["desktop-light"] },
    { "id": "menu", "title": "Menu open", "path": "/", "views": ["desktop-light"], "steps": [{ "click": "button[aria-label=Menu]" }] }
  ],
  "journeys": [
    {
      "id": "search-and-read",
      "title": "Search to Reading Pane",
      "path": "/",
      "views": ["desktop-light", "phone-light"],
      "steps": [
        { "id": "initial", "label": "Initial home", "actions": [] },
        { "id": "filtered", "label": "Type query", "actions": [{ "fill": "input[type=search]=graph" }, { "wait": 200 }] },
        { "id": "opened", "label": "Open first result", "actions": [{ "click": ".result-item" }, { "waitFor": "[data-ui-role=prose]" }] }
      ]
    }
  ],
  "jobChecks": [
    { "id": "primary-cta-clear", "screen": "home", "assertion": "The primary action and search input are immediately clear above the fold without competing chrome." },
    { "id": "reading-hierarchy", "screen": "search-and-read", "assertion": "Opening a result transitions cleanly into a scannable reading pane with clear title, metadata, and body hierarchy." }
  ],
  "judge": { "model": "gemini-4-neon", "effort": "high" },
  "budgetUsd": { "call": 2, "round": 15, "run": 100 },
  "baseline": "origin/main"
}
```

- Run on deterministic fixtures (never live/flaky data). Mark reading panes with `data-ui-role="prose"` so Layer 1 enforces `45–80ch` prose measure, and scrollable panes with `data-ui-scroll-anchor` so Layer 1 tracks cross-step scroll stability.
- **Native Desktop / Mobile Apps (`capture` driver):** Replace `"serve"` with `"capture": { "command": [...], "timeoutMs": 300000, "env": {}, "maxScale": 1 }` (mutually exclusive with `"serve"`). Native `screens[]` and `journeys[]` use optional `"scene"` (defaults to `id`) and `"params"` instead of `"path"`/`"steps"`/`"actions"`. Before running `capture.command`, `ui-climb` writes `capture-request.json` into the version output directory, substitutes `{request}`, `{outDir}`, and `{manifest}` in `capture.command`, and exports `UI_CLIMB_REQUEST`, `UI_CLIMB_OUT_DIR`, `UI_CLIMB_MANIFEST`, `UI_CLIMB_ROOT`, and `UI_CLIMB_SOURCE_ROOT` (original checkout root so compiled apps can share build caches like `CARGO_TARGET_DIR` across extracted baseline/candidate revisions; `UI_CLIMB_ROOT`, `UI_CLIMB_SOURCE_ROOT`, and `capture.env` are also propagated to `setup[]` and `checks[]`). The command writes PNGs to the requested `out` paths and emits optional `capture-manifest.json` (`{ shots: [{ id, file?, error?, runtimeErrors?, checks?, steps?, focusRing?, escRestore? }] }`); `ui-climb` validates every PNG, downscales oversized Retina captures to logical viewport pixels (`capture.maxScale`, default `1`; set `null` to keep raw pixels), composites multi-step journey filmstrips (packing wide 3-panel strips into a balanced 2×2 grid capped at 3840px content width), evaluates cross-step `scrollAnchor` stability, and enforces Layer 1 physics/runtime-error gates at `$0` before Layer 3 judging. Per-pass judge `durationMs` and `usage` tokens (including `thinking_tokens`) are persisted in `rounds/round-N.json` and `rounds.jsonl` and summarized in `ui round`, `ui status`, and `report.js`.
- **Judge effort & latency tuning:** Default `judge.effort` is `"high"`, which gives deepest critique but can spend ~30k+ `thinking_tokens` (~2m+ wall time per 2-pass round) even on 1× logical PNGs. For faster iterative polish rounds, set `"judge": { "model": "gemini-4-neon", "effort": "medium", "structuralEffort": "high" }` so routine rounds use `medium` while `--structural` rounds automatically use `high`, or override any single round without invalidating run identity via `ui round --effort <low|medium|high|xhigh|max>`.
- Keep `"baseline": "origin/main"` in tracked `ui-climb.json` (never pin a raw 40-char commit SHA, which becomes dangling after squash-merge). When a PR adds a new fixture route (e.g. `/landing`) that does not exist on `origin/main`, commit the pure fixture harness first and pass `--baseline <fixture-sha>` on the CLI to `ui capture` or `ui round` (stored in `run.json` only); during fixture-refresh PRs where no baseline comparison is needed, pass `--skip-baseline` on `ui capture`.
- Run `$UI capture` and inspect the captured PNGs and journey filmstrips before Round 1 to verify every screen and step renders the intended state and theme.
- Run `$UI verify-judge` only if you want an optional quick sanity check on the judge's JSON output and swap symmetry; rounds do not require prior calibration.

## Phase 1 — `$0` UX Physics Floor

Before spending any LLM judge call, drive Layer 1 defects to **0**:

1. Run `$UI capture --checks` (costs `$0`).
2. Fix every reported defect using the exact offending selectors/samples printed:
   - Project `checks` (`typecheck`, tests, build) passing and zero console/page/network errors.
   - WCAG AA text contrast (`4.5:1` normal, `3:1` large), accessible names on all controls, `alt` on all images, zero horizontal overflow.
   - Zero unintended text clipping (flags hard-clipped `overflow-x: hidden|clip` without effective ellipsis — including `flex`/`inline-flex`/`grid` — even with `title`/tooltip; tooltip exemption applies only when effective ellipsis is active).
   - Zero viewport- or ancestor-clipped modals/popovers (`dialog[open]`, `[role=dialog]`, `[role=menu]`, `[popover]:popover-open`, `[data-ui-role=modal|popover]`).
   - Zero overlapping interactive siblings.
   - Prose measure within `45–80ch` on `[data-ui-role="prose"]` (desktop) and `<= 80ch` on narrow viewports.
   - `CLS == 0` via `PerformanceObserver` and zero unexpected scroll-anchor jumps across journey steps.
   - Visible keyboard focus ring on `Tab` and clean overlay dismiss + focus restore on `Escape`.
   - Mobile tap targets `>= 40px` on viewports narrower than `600px` (WCAG 2.5.8 exempts inline `<a>` links and inline `<button>` controls inside `[data-ui-role="prose"]`, while continuing to check regular buttons).
3. For rapid inner-loop fixes on one or a few targets, run `$UI capture --only <id[,id...]>` (matches `targetId` or `<id>.<view>`) to verify Layer 1 in seconds without touching full-run baseline or Champion state. Then re-run full `$UI capture --checks` until `physics_defects = 0`, and commit.

## Phase 2 — Binary Job Checks + Swapped Pairwise Polish

Repeat until every `jobCheck` passes and the Champion beats baseline cleanly, or the climb plateaus / budget is reached:

1. Commit one cohesive hypothesis (fix shared tokens, layout primitives, and components rather than per-screen hacks).
2. Run `$UI round -m "<hypothesis>"`.
   - If Layer 1 fails (`physics_defects > 0`), `ui round` exits `1` with `$0` spent and prints exact offending selectors.
   - Once Layer 1 is clean, Layer 3 runs the 2-pass order-swapped pairwise A/B (`[Champion, Candidate]` and `[Candidate, Champion]`) + binary `jobChecks[]` in parallel.
   - Every round is appended to `decision.tsv` (`id, hypothesis, commit, physics_defects, job_checks_passed, pairwise_verdict, verdict, note`).
3. Record the round on the task with `task_note` using the printed `score:` line, and update your handoff.
4. Act on the verdict:
   - **`pass` (exit 0):** All binary `jobChecks` passed in both passes and Candidate beat/matched Champion cleanly — Candidate is the new Champion. Proceed to Phase 3 (or polish further if the brief calls for it).
   - **`keep` (exit 0 when promoted; exit 1 with `--allow-dirty`):** Candidate promoted to Champion (better pairwise or more `jobChecks` passed), with remaining `FAIL` jobChecks. Fix every failing `jobCheck` using its concrete `region` citation and `fix`.
   - **`tie` (exit 1):** Order flip (`tie(flip)`) or equal quality with no new jobChecks fixed. Champion stays — try a stronger, cleaner change rather than micro-tweaks.
   - **`revert` (exit 1):** Regression vs Champion. By default, committed rounds **auto-revert** non-destructively to Champion (keeping `ui-climb.json` and `ui-brief.md` intact) and record the revert SHA in `decision.tsv`. Pass `--no-auto-revert` if you want only the printed restore command.
5. **Unrestricted `--structural` rounds on plateau:** When `$UI status` reports a plateau (2 consecutive judged rounds with no new Champion), try one bold `--structural` round (`$UI round --structural -m "<structural hypothesis>"`) that rethinks layout architecture, visual hierarchy, typography, palette, or component composition against `ui-brief.md`, followed by one fix round on a new commit to resolve any remaining `jobChecks` it surfaced. Stop if that pair does not promote a new Champion.

Rules:
- Never weaken `ui-climb.json`, `jobChecks`, fixtures, or special-case the headless browser environment to pass.
- Do not change `ui-brief.md` mid-run without `--new-run`; runs are keyed to `(ui-climb.json, ui-brief.md, councilVersion)` and never invalidated by optional `frontend-avoid.md`.
- Fix shared causes and verify every failing `jobCheck`'s cited element/region on the captured screenshots/filmstrips before re-running.
- **Dead-end memory (`CLOSED_ROUTES.md`):** Check `CLOSED_ROUTES.md` (when present) before proposing a hypothesis — never retry a `CLOSED` route unless its **Reopen condition** is met. After any reverted round, append a dated entry with commit/run evidence and a concrete reopen condition (or file a board task if a ruler/harness blind spot caused the failure).
- **Optional `hooks.postRound` (`climb post-round`):** For v3 `climb.json` runs (`factory climb round`), wire `hooks.postRound` to `["sh", "-c", "exec bun \"$HOME/.config/agents/factory/cli.js\" climb post-round --board <slug>"]` (or a repo-local `{sourceRoot}/...` script) to append non-promoting committed rounds to `${CLIMB_RUN_DIR}/closed-route-candidates.jsonl` and maintain one rolling board review task + deduplicated plateau `Proposal:` without dirtying git.
- Report process friction (flaky physics checks, judge failures, or tool bugs) with `board feedback --about ui-climb`, then carry on.

## Phase 3 — Hand Over (Draft PR + HTML Report for Owner Merge)

Hand over the **Champion**, never a regressed round:

1. Run `$UI status` and confirm HEAD matches the Champion. If HEAD differs, run the restore command printed by `$UI status`. If Champion is still baseline (no round promoted), record that in a task note and open no PR.
2. Generate the self-contained HTML filmstrip comparison report (deduplicates inline WebP q=82 assets once per file with PNG fallback; pass `--champions-only` to include only Baseline + Champion-promoting rounds and omit `physics_fail`/`revert` clutter and redundant step frames, or `--compact` to omit redundant raw step-frame images alongside embedded composited journey filmstrips in full multi-round reports):
   `$UI report --out <file> [--champions-only] [--compact]`
   - In Antigravity / T3 Code, render it inline with `html_preview` and `html_render` (or link the file path if it exceeds the inline limit).
3. Push the branch and open a PR held as a draft as the `full-stop` skill says, so nothing merges it before the owner answers. Include the Champion round, final `score:` line, `decision.tsv` table from `$UI status`, summary of design changes, and the report link.
4. Send `ask_user` on the task (`Reason: design`) with a concise summary, PR URL, report link, and these options (each <= 60 characters):
   1. `Merge`
   2. `Keep climbing (with notes)`
   3. `Discard`
   Set the task `blocked` until the owner answers. This ask replaces the `full-stop` hand-over. A design change merges only on the owner's word; on Merge, release the PR as the `full-stop` skill says.

## Costs, Exit Codes, and State

- Exit codes: `0` pass or promoted `keep`, `1` fail/unpromoted (physics fail, tie, revert, or `--allow-dirty` trial), `2` usage/setup/judge error, `3` budget spent.
- State lives in `${XDG_DATA_HOME:-~/.local/share}/agent-factory/ui/<name>/runs/<id>/` (with automatic read-fallback from legacy `claude-factory`):
  - `run.json`, `decision.tsv`, `rounds.jsonl`, `ledger.jsonl`, `report.html`
  - `versions/baseline/` and `versions/round-N/` (screens, `<journey>.<view>.steps/*.png`, composited filmstrip PNGs, `capture.json`, `server.log` or `capture.log`)
  - `rounds/round-N.json` (full physics telemetry, binary jobCheck citations, Pass 1/Pass 2 pairwise rationale)
- Live Observatory Hub lives in `${XDG_DATA_HOME:-~/.local/share}/agent-factory/hub/` (with automatic read-fallback from legacy `claude-factory`):
  - `index.html` (unified run index across UI, `eval`, and `bench` climbs with live `RUNNING` / `CHAMPION READY` / `PLATEAUED` status)
  - `assets/<sha256>.webp` (SHA-256 deduplicated WebP q=82 via `cwebp`/`ffmpeg`, falling back to `.png`)
  - `runs/<project>/<run-id>/{report.html,run-manifest.json,decision.tsv}` (`run-manifest.json` separates `keep_assets` for Baseline + Champion from `intermediate_assets` for safe pruning)
  - Optional incremental `rsync -az --timeout=15` auto-sync configured via `CLIMB_HUB_TARGET` or `~/.config/agents/factory/climb-hub.json` (`{ "target": "<host>:/var/lib/climb-hub", "url": "https://..." }`); warns and continues cleanly when offline (`--no-sync` skips sync).

## Feedback on this skill

Report it with `feedback` and `about` `ui-climb`. To review that feedback, read the
feedback board's items about `ui-climb` and the dotfiles tasks they were routed to, then
change this file and its pins in `agents/tests/config.test.js` through a dotfiles PR.
