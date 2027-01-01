---
name: project-bootstrap
description: Bootstrap a new repository, subsystem, or evaluation/hill-climb loop with a Day-0 $0 deterministic oracle, 8-archetype (11-profile) configuration (including sim-distill), SHA-pinned CI, worktree data helpers, and two-tier public-repo hygiene. Use before writing feature code when starting a new repo, subsystem, or climb/research loop.
---

# Project Bootstrap (Day-0 Heuristic System)

Before writing feature code for a new repository, subsystem, or evaluation/climb loop, establish a deterministic `$0` verification floor and archetype configuration so every subsequent iteration compounds safely.

## Day-0 Checklist

1. **Define the `$0` deterministic oracle first.** Every repo must have a fast, offline, zero-LLM command (typecheck, zero-warning static checks, unit/contract tests, physics/schema/invariant checker) that catches regressions before any LLM judge or manual review runs.
   - **Zero-warning static checks (allow or block):** Every enabled lint/static rule must either be off (`allow`) or fail closed as an error (`block`); never leave `warn`-level or non-fatal lint rules that decay into ignored noise:
     - **Rust:** `cargo fmt --all -- --check` and `cargo clippy --workspace --all-targets -- -D warnings`.
     - **JS/TS (`vite-plus` / `oxlint`):** configure `lint: { options: { denyWarnings: true } }` in `vite.config.ts` (rules `"error"` or `"off"`, never `"warn"`) and run `vp check --deny-warnings` (or `oxlint --deny-warnings .`).
     - **Python (`ruff`):** run error-only `ruff check .` (never `--exit-zero`; pass `--exit-non-zero-on-fix` whenever `--fix` is used).
2. **Choose the archetype (and `--profile` for `research`)** from the 8-archetype matrix below.
3. **Run the idempotent scaffolder** to stamp only missing baseline files:
   ```sh
   bun ~/.config/agents/factory/cli.js init <archetype> \
     [--profile <quant|formal-math|philology-ir|owner-paced>] \
     [--public] [--dir <path>] [--lang <rust|bun|python>] \
     [--worktree-data <cow|symlink|none>] [--target <name>] [--dry-run]
   ```
4. **Wire the optimization or research harness:**
   - Climb archetypes (`app-ui`, `game-sim`, `agent-eval`, `sim-distill`, optional metric targets): configure `climb.json` / `climb.<target>.json` (`version: 3`, quota-aware `perRound`/`perRun` uncached-token/call/wall budgets) and keep the harness strictly deterministic (outer agent edits; `climb` never spawns inner coding agents). Use `{sourceRoot}` in `adapter.command` and `hooks.postRound` so newly introduced `climb.<target>.json` adapters and hooks resolve cleanly against pre-merge `origin/<base>`. `app-ui`, `game-sim`, `agent-eval`, and `sim-distill` also stamp `CLOSED_ROUTES.md` + the 3-line check-and-log contract in `AGENTS.md` and can opt in to `climb post-round` via `hooks.postRound`.
   - Research archetypes: use portable `research.toml` with `[lab.loop] home` **unset** (so Air, Pro, and linked worktrees all work without hardcoded paths) and Archive Model 2 (`model = 2`, `seal = "git"`, `write_indexes = false`).
5. **Lock CI, worktree sync, board tracking, and hygiene:**
   - Keep every GitHub Actions `uses:` reference pinned to a full 40-char commit SHA with minimal `permissions: { contents: read }`.
   - Use APFS copy-on-write (`scripts/worktree-data.py`) for heavy binary/dataset repos and symlinks (`scripts/worktree-data.sh`) for text-only repos; never copy `.env*` secrets or `private/`.
   - Pass `--public` for public repositories so Tier-1 generic structural regex hygiene runs in CI while Tier-2 host-local private deny-patterns stay off public Git in `~/.local/state/agents/public-hygiene-deny.json`.

## 8-Archetype Matrix (11 Profiles)

| Archetype (`factory init`) | Default Lang | Worktree Data | Day-0 `$0` Oracle | Harness & Governance |
| --- | --- | --- | --- | --- |
| `app-ui` | `bun` | `symlink` | Typecheck + zero-warning lint (`denyWarnings: true`) + unit tests + Layer-1 UX physics (`minFontPx`, zero console/overflow/CLS defects) | `climb.json` (`visual-pairwise`, `unrestricted-ui`) + `ui-brief.md` + `CLOSED_ROUTES.md` |
| `game-sim` | `python` | `cow` | Layer-0 art fidelity + Layer-1/1B 3D/NavMesh/state-space invariants | `climb.json` (`visual-pairwise`, `reference-faithful`, `layer0`, `zeroLeakScrubber`, `hardReject`) + `docs/art-brief.md` + `tools/leak-patterns.json` + `CLOSED_ROUTES.md` |
| `research --profile quant` | `python` | `cow` | Plane-1 0-LLM incumbents, PIT data checksums, pre-review & leak replay | Non-climb: portable `research.toml` (Archive Model 2, `home` unset) + `CLOSED_ROUTES.md` + `lessons/` |
| `research --profile formal-math` | `python` | `symlink` | Workflow checker, Lean axiom/anti-vacuity audit, ball-arithmetic red-team | Non-climb: portable `research.toml` (Archive Model 2, `home` unset) + `CLOSED_ROUTES.md` + `lessons/` |
| `research --profile philology-ir` | `python` | `cow` | `papers`, `claimcheck --measure`, `prov`, `ireval`, domain checkers | Portable `research.toml` (Archive Model 2, `home` unset) + `lessons/` + optional `climb.metric.json` |
| `research --profile owner-paced` | `bun` | `symlink` | Domain tests + `lab check` | Minimal `research.toml` with `governance.mode = "owner-paced"` (`no_autonomous_proposals = true`) |
| `cli-library-plugin` | `rust` | `symlink` | `fmt`, `clippy -D warnings`, `test`, proptests, public hygiene (if `--public`) | `AGENTS.md` + SHA-pinned CI + optional `climb.metric.json` + `setups.toml` if fleet-shared |
| `service-infra` | `rust` | `symlink` | `fmt`, `clippy -D warnings`, offline boundary & contract suites, host/review guards | `AGENTS.md` + SHA-pinned CI + optional `climb.metric.json` + `fleet-hub` / `setups.toml` |
| `agent-eval` | `bun` | `symlink` | Zero-warning lint (`denyWarnings: true`) + deterministic rubric/entailment/boundary graders + context budget gate | `climb.json` (`metric+text-pairwise`, `behavioral-qa`, `VerbosityBiasReport`, `bad`/`guard`/`control`, `2+1` tie-breaker) + `CLOSED_ROUTES.md` |
| `analytical-workbench` | `python` | `symlink` | Zero-warning lint (`ruff check .`) + schema/boundary tests + deterministic scoring + shrinkage checks | `AGENTS.md` + SHA-pinned CI + `STATUS.md` + optional `climb.metric.json` |
| `sim-distill` | `python` | `cow` | Kernel Layer-1 `$0` artifact gates (isolated two-run SHA-256 reproducibility, byte/latency/0-token/cost caps, external zero-leak, tight `simFidelity`) | `climb.distill.json` (`metric` + `distill` contract) + lean (<100 LOC) adapter + `CLOSED_ROUTES.md` + `climb distill` -> commit -> `climb round [--simplify]` |

## Closed Routes & `postRound` Dead-End / Plateau Automation

- **Stamped dead-end log (`CLOSED_ROUTES.md`):** `factory init` stamps a structured `CLOSED_ROUTES.md` (with `Date`, `Status`, `Commit`, `Evidence`, and `Reopen condition` entry template) and a 3-line check-and-log contract in `AGENTS.md` for `app-ui`, `game-sim`, `agent-eval`, and `sim-distill` (alongside `research --profile quant|formal-math`).
- **Optional `hooks.postRound` automation:** `climb round` expands `{sourceRoot}` in `hooks.postRound` (matching `adapter.command`) and warns on non-zero exits. Wire `hooks.postRound` to the shared helper (`["sh", "-c", "exec bun \"$HOME/.config/agents/factory/cli.js\" climb post-round --board <slug>"]`) or a repo-local `{sourceRoot}/...` script to:
  1. Append non-promoting committed rounds (ignoring `+dirty` trials and `error`/`budget` rows) to `${CLIMB_RUN_DIR}/closed-route-candidates.jsonl` without dirtying git.
  2. Idempotently create or append finding notes to one rolling `"Review reverted climb rounds and update CLOSED_ROUTES.md"` board task and file a deduplicated plateau `Proposal:` once trailing stalled rounds hit `plateau.stalledRounds`, using `--agent script:<repo>-post-round --register` and `board ls --open`.

## Closed-Loop `sim-distill` Storage Hygiene & Hot-Path Guidance

- **Evaluator-only `climb round`:** Materialize distilled tables pre-commit with `bun ~/.config/agents/factory/cli.js climb distill --config climb.distill.json`, commit them, then evaluate via `climb round` (which runs isolated two-run SHA-256 reproducibility verification without mutating the working tree) and compress via `climb round --simplify` (canonicalized byte/entry shrinkage; rejects whitespace-only JSON minification).
- **`< 1 MiB` Git vs. `> 1 MiB` `storagectl`:** Commit `< 1 MiB` deterministic tables in Git in canonical compact form (sorted keys, zero volatile telemetry). Keep `> 1 MiB` binary tables out of Git via hash-pinned `artifact-manifest.json` + `storagectl` (`pro:`, `sai:`, or `cloud:archive/`).
- **Strict artifact vs. manifest separation:** Volatile telemetry (`p99_inference_us`, `distiller_commit`, `sim_calib_score`, timestamps) MUST live strictly in `artifact-manifest.json`; `artifact_sha256` hashes ONLY canonical runtime artifact bytes.
- **Hot-path targeting & CI ignores:** Target shared hot-path components (query routing, fusion weights, abstention gates, controllers) rather than offline-only fallbacks whenever feasible. Exclude `climb.<target>.json` and canonical compact artifacts from repo formatters/linters (and add CI `paths-ignore` where appropriate) so auto-formatters never break canonical byte hashes.

## Two-Tier Public-Repo Hygiene Split

- **Tier 1 (Committed to `--public` repos for CI):** `scripts/check_public_hygiene.py` uses **only generic structural regexes** (`*.tail*.ts.net`, RFC 6598 CGNAT `100.64/10`, `/Users/...`, `/home/...`, PEM private keys, `ghp_`/`gho_`/`sk-`/`AKIA`/`AKID` prefixes). Never commit personal domains, hostnames, usernames, or private repo names into a public repo's hygiene script.
- **Tier 2 (Host-local pre-push guard in `dotfiles`):** `guard-git-push.js` and `agents/bin/check-public-hygiene` read private host/domain/repo deny-patterns from `~/.local/state/agents/public-hygiene-deny.json` (never committed) and block matching additions before pushing to public remotes while allowing pushes to private remotes.

## Feedback on this skill

Report it with `feedback` and `about` `project-bootstrap`. To review that feedback, read the
feedback board's items about `project-bootstrap` and the dotfiles tasks they were routed to,
then update this file and `agents/factory/init/` through a dotfiles PR.
