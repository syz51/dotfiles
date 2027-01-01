#!/usr/bin/env bun
// Optional shared climb `postRound` hook helper:
// - Filters out `+dirty` trial rows and `error`/`budget` rows
// - Appends non-promoting committed rounds to `${CLIMB_RUN_DIR}/closed-route-candidates.jsonl`
// - Idempotently maintains one rolling board review task + deduplicated plateau Proposal
//   using `--agent script:<repo>-post-round --register` and `board ls --open`
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { childEnv } from "../../tests/lib/process.js";

export const CLOSED_ROUTE_TASK_TITLE = "Review reverted climb rounds and update CLOSED_ROUTES.md";
export const PLATEAU_PROPOSAL_TITLE = "Proposal: Review climb plateau and next-stage strategy";
export const BOARD_SESSION_ENV_VARS = ["BOARD_AGENT", "BOARD_MANAGED", "BOARD_TASK"];

export function stripBoardSessionEnv(env = process.env) {
  const sanitized = childEnv(env);
  for (const name of BOARD_SESSION_ENV_VARS) {
    delete sanitized[name];
  }
  for (const [key, value] of Object.entries(sanitized)) {
    if (value === undefined) delete sanitized[key];
  }
  return sanitized;
}

export const DEAD_END_VERDICTS = new Set(["revert", "inconclusive", "tie", "gate_fail", "physics_fail"]);
export const PROMOTING_VERDICTS = new Set(["keep", "pass"]);
const ACTIVE_STATUSES = new Set(["open", "doing", "blocked", "review"]);

const USAGE = `Usage: bun ~/.config/agents/factory/cli.js climb post-round [options]

Record non-promoting committed climb rounds as closed-route candidates and escalate to the board.

Options:
  --round-json PATH      Path to rounds/round-N.json (default: $CLIMB_ROUND_JSON)
  --run-dir PATH         Climb run directory (default: $CLIMB_RUN_DIR or parent of rounds/)
  --run-id ID            Climb run ID (default: $CLIMB_RUN_ID or "manual")
  --config PATH          Optional climb config path for stalledRounds / name (default: $CLIMB_CONFIG)
  --board SLUG           Board slug (default: $CLIMB_BOARD, config.name, or directory basename)
  --repo SLUG            Repo slug for default script:<repo>-post-round agent (default: --board)
  --agent ID             Board agent ID (default: script:<repo>-post-round)
  --stalled-rounds N     Consecutive non-promoting rounds before filing plateau Proposal
  --task-title TEXT      Override rolling review task title
  --plateau-title TEXT   Override plateau Proposal title
  --board-bin PATH       Override board CLI binary path (default: $BOARD_BIN or ~/.cargo/bin/board)
  --dry-run              Write closed-route-candidates.jsonl only; skip board updates
  --no-board             Alias for --dry-run
  --json                 Print machine-readable JSON summary
  --help, -h             Show this help`;

export function slugify(raw) {
  const slug = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "project";
}

export function defaultScriptAgent(repoSlug) {
  return `script:${slugify(repoSlug)}-post-round`;
}

/**
 * Parse committed optimization verdicts from a climb `decision.tsv` file,
 * excluding `+dirty` trial rows and non-optimization (`error`/`budget`) rows.
 */
export function parseDecisionVerdicts(tsvText) {
  const lines = String(tsvText ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 2) return [];

  const header = lines[0].split("\t");
  const verdictIdx = header.indexOf("verdict");
  const commitIdx = header.indexOf("commit");
  if (verdictIdx < 0) return [];

  const verdicts = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split("\t");
    const commit = commitIdx >= 0 ? (cols[commitIdx]?.trim() ?? "") : "";
    if (commit.endsWith("+dirty")) continue;
    const verdict = cols[verdictIdx]?.trim();
    if (!verdict) continue;
    if (!PROMOTING_VERDICTS.has(verdict) && !DEAD_END_VERDICTS.has(verdict)) continue;
    verdicts.push(verdict);
  }
  return verdicts;
}

/**
 * Count consecutive non-promoting rounds at the tail of the decision ledger.
 */
export function countTrailingStalledRounds(verdicts) {
  let count = 0;
  for (let i = verdicts.length - 1; i >= 0; i--) {
    const v = verdicts[i];
    if (!v || PROMOTING_VERDICTS.has(v)) break;
    count += 1;
  }
  return count;
}

export function classifyPostRound(round, trailingStalled, stalledThreshold) {
  if (round?.dirty) {
    return {
      recordClosedRouteCandidate: false,
      escalatePlateau: false,
      trailingStalled,
      reason: "dirty-trial",
    };
  }

  const verdict = String(round?.verdict ?? "");
  const isDeadEnd = DEAD_END_VERDICTS.has(verdict);
  const escalatePlateau = isDeadEnd && stalledThreshold > 0 && trailingStalled >= stalledThreshold;

  return {
    recordClosedRouteCandidate: isDeadEnd,
    escalatePlateau,
    trailingStalled,
    reason: escalatePlateau
      ? "plateau"
      : isDeadEnd
        ? verdict
        : PROMOTING_VERDICTS.has(verdict)
          ? "promoted"
          : "ignored",
  };
}

function shortSha(sha) {
  return sha ? String(sha).slice(0, 12) : "unknown";
}

function formatDate(iso) {
  if (typeof iso === "string" && iso.length >= 10) return iso.slice(0, 10);
  return new Date().toISOString().slice(0, 10);
}

function formatEvidence(round) {
  const parts = [`\`${round.verdict}\``];
  const m = round.metric;
  if (m && typeof m.before === "number" && typeof m.after === "number") {
    const delta = typeof m.delta === "number" ? Math.round(m.delta * 1000) / 1000 : "n/a";
    parts.push(`${m.name ?? "metric"}: ${m.before} -> ${m.after} (delta ${delta}, band +/-${m.noiseBand ?? "n/a"})`);
  }
  const pw = round.pairwise;
  if (pw) {
    const pwLabel = pw.orderFlip ? "tie(flip)" : (pw.pairwiseVerdict ?? "n/a");
    parts.push(`pairwise=${pwLabel}`);
    if (typeof pw.totalChecks === "number" && pw.totalChecks > 0) {
      parts.push(`jobs=${pw.candidatePassed}/${pw.totalChecks}`);
    }
  }
  if (parts.length === 1 && round.note) {
    parts.push(String(round.note).trim());
  }
  return parts.join(" · ");
}

export function formatClosedRouteNote(runId, round) {
  const date = formatDate(round.at);
  const hypothesis = String(round.hypothesis ?? "untitled hypothesis").trim() || "untitled hypothesis";
  const sha = shortSha(round.sha);
  const evidence = formatEvidence(round);
  const gateFailures = round.gates?.failures?.length
    ? `\n- **Gate failures:** ${round.gates.failures.join("; ")}`
    : "";

  return [
    `Climb dead-end candidate from ${runId} (${round.id}):`,
    "",
    `### ${date} — ${hypothesis}`,
    "",
    `- **Date:** \`${date}\``,
    "- **Status:** `CLOSED`",
    `- **Commit:** \`${sha}\` (\`Run ${runId}\`, \`${round.id}\`${
      round.revertSha ? `, reverted in \`${shortSha(round.revertSha)}\`` : ""
    })`,
    `- **Evidence:** ${evidence}${gateFailures}`,
    "- **Action:** Verify whether this is a true dead end (append to `CLOSED_ROUTES.md` with a concrete Reopen condition) or a ruler/harness blind spot (file a targeted board task).",
  ].join("\n");
}

export function formatPlateauProposal(runId, round, trailingStalled, decisionFile, { configPath = null } = {}) {
  const configLine = configPath ? [`- Climb config: \`${configPath}\``] : [];
  return [
    `Proposal: Climb plateaued after ${trailingStalled} consecutive non-promoting rounds.`,
    "",
    "**Problem:**",
    `Run \`${runId}\` reached ${trailingStalled} consecutive non-promoting committed rounds ending at \`${round.id}\` (\`${shortSha(round.sha)}\`, verdict \`${round.verdict}\`). Current local edits are no longer beating Champion or the evaluator/ruler is blind to the next real bottleneck.`,
    "",
    "**Evidence:**",
    `- Decision ledger: \`${decisionFile}\``,
    ...configLine,
    `- Latest round hypothesis: ${round.hypothesis ?? "untitled"}`,
    `- Latest verdict: \`${round.verdict}\` (${round.note ?? "no note"})`,
    "",
    "**Change:**",
    "1. Audit recent reverted/stalled rounds against `CLOSED_ROUTES.md` and record confirmed dead ends with concrete reopen conditions.",
    "2. Decide whether to attempt a `--structural` / `--tournament` recovery round or upgrade the harness/ruler for the next stage with a fresh `--new-run`.",
    "",
    "**Size:** M",
  ].join("\n");
}

function searchTermFromTitle(title) {
  const words = String(title ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0 && w.toLowerCase() !== "proposal");
  return words.slice(0, 5).join(" ") || String(title ?? "").slice(0, 60);
}

function readConfigMeta(configPath) {
  if (!configPath || !existsSync(configPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function parsePositiveInt(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function resolveBoardBin(explicitBin, env = process.env) {
  const explicit = explicitBin ?? env.BOARD_BIN;
  if (explicit !== undefined && explicit !== null && explicit !== "") {
    return existsSync(explicit) ? explicit : null;
  }
  const cargoBin = join(homedir(), ".cargo", "bin", "board");
  if (existsSync(cargoBin)) return cargoBin;
  return typeof Bun !== "undefined" && typeof Bun.which === "function" ? (Bun.which("board") ?? null) : null;
}

function runBoard(bin, args, cwd, env) {
  const proc = spawnSync(bin, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 10_000,
  });
  return {
    ok: proc.status === 0 && !proc.error,
    stdout: String(proc.stdout ?? "").trim(),
    stderr: String(proc.stderr ?? proc.error?.message ?? "").trim(),
  };
}

function agentFlags(agent) {
  return ["--agent", agent, "--register"];
}

function findActiveTaskByTitle(bin, board, exactTitle, cwd, env) {
  const searchTerm = searchTermFromTitle(exactTitle);
  const res = runBoard(
    bin,
    ["ls", "--board", board, "--open", "--search", searchTerm, "--json"],
    cwd,
    env,
  );
  if (!res.ok) {
    return { ok: false, error: res.stderr || "board ls failed" };
  }
  if (!res.stdout) {
    return { ok: true, task: null };
  }
  try {
    const tasks = JSON.parse(res.stdout);
    if (!Array.isArray(tasks)) {
      return { ok: false, error: "board ls did not return a JSON array" };
    }
    const match = tasks.find((t) => ACTIVE_STATUSES.has(t?.status) && t?.title === exactTitle) ?? null;
    return { ok: true, task: match };
  } catch (err) {
    return {
      ok: false,
      error: `invalid JSON from board ls: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function escalateClosedRouteToBoard({ bin, board, agent, taskTitle, noteText, cwd, env, logger }) {
  const lookup = findActiveTaskByTitle(bin, board, taskTitle, cwd, env);
  if (!lookup.ok) {
    const msg = `climb post-round: skipping closed-route board update (${lookup.error})`;
    logger(msg);
    return { action: "error", taskId: null, error: msg };
  }

  if (lookup.task) {
    const noted = runBoard(
      bin,
      ["note", lookup.task.id, ...agentFlags(agent), "--kind", "finding", noteText],
      cwd,
      env,
    );
    if (!noted.ok) {
      const msg = `climb post-round: failed to append note to ${lookup.task.id}: ${noted.stderr}`;
      logger(msg);
      return { action: "error", taskId: lookup.task.id, error: msg };
    }
    return { action: "noted", taskId: lookup.task.id, error: null };
  }

  const created = runBoard(
    bin,
    [
      "add",
      taskTitle,
      ...agentFlags(agent),
      "--board",
      board,
      "--priority",
      "p2",
      "--size",
      "xs",
      "--auto",
      "true",
      "--origin",
      "agent",
      "--no-proposal",
      "--json",
      "--body",
      "Auto-created by `climb post-round` after a non-promoting committed `climb round`. Inspect the attached finding note(s), append confirmed dead ends with concrete reopen conditions to `CLOSED_ROUTES.md` (or file a ruler/harness task if the evaluator was blind), then close this task.",
      "--accept",
      "Every finding note reviewed and either recorded in CLOSED_ROUTES.md or routed to a follow-up board task",
    ],
    cwd,
    env,
  );
  if (!created.ok || !created.stdout) {
    const msg = `climb post-round: failed to create rolling task: ${created.stderr || "empty output"}`;
    logger(msg);
    return { action: "error", taskId: null, error: msg };
  }

  try {
    const task = JSON.parse(created.stdout);
    const taskId = typeof task?.id === "string" ? task.id : null;
    if (taskId) {
      const noted = runBoard(
        bin,
        ["note", taskId, ...agentFlags(agent), "--kind", "finding", noteText],
        cwd,
        env,
      );
      if (!noted.ok) {
        const msg = `climb post-round: failed to attach note to ${taskId}: ${noted.stderr}`;
        logger(msg);
        return { action: "error", taskId, error: msg };
      }
    }
    return { action: "created", taskId, error: null };
  } catch (err) {
    const msg = `climb post-round: invalid JSON from board add: ${err instanceof Error ? err.message : String(err)}`;
    logger(msg);
    return { action: "error", taskId: null, error: msg };
  }
}

function escalatePlateauToBoard({ bin, board, agent, plateauTitle, proposalBody, cwd, env, logger }) {
  const lookup = findActiveTaskByTitle(bin, board, plateauTitle, cwd, env);
  if (!lookup.ok) {
    const msg = `climb post-round: skipping plateau proposal (${lookup.error})`;
    logger(msg);
    return { action: "error", taskId: null, error: msg };
  }
  if (lookup.task) {
    return { action: "deduplicated", taskId: lookup.task.id, error: null };
  }

  const created = runBoard(
    bin,
    [
      "add",
      plateauTitle,
      ...agentFlags(agent),
      "--board",
      board,
      "--priority",
      "p2",
      "--size",
      "m",
      "--proposal",
      "true",
      "--origin",
      "agent",
      "--json",
      "--body",
      proposalBody,
      "--accept",
      "CLOSED_ROUTES.md updated and next-stage ruler/harness upgrade or structural climb plan decided",
    ],
    cwd,
    env,
  );
  if (!created.ok) {
    const msg = `climb post-round: failed to file plateau proposal: ${created.stderr}`;
    logger(msg);
    return { action: "error", taskId: null, error: msg };
  }
  let taskId = null;
  if (created.stdout) {
    try {
      const parsed = JSON.parse(created.stdout);
      if (typeof parsed?.id === "string") taskId = parsed.id;
    } catch {
      // Non-JSON response is still accepted when exit status is 0.
    }
  }
  return { action: "created", taskId, error: null };
}

export function runPostRound(options = {}) {
  const env = options.env ?? process.env;
  const cwd = resolve(options.cwd ?? env.CLIMB_SOURCE_ROOT ?? process.cwd());
  const logger = options.logger ?? ((msg) => console.error(msg));

  const roundJson = options.roundJson ?? env.CLIMB_ROUND_JSON ?? null;
  if (!roundJson || !existsSync(roundJson)) {
    throw new Error(`round JSON not found: ${roundJson ?? "(unset; pass --round-json or set CLIMB_ROUND_JSON)"}`);
  }

  const round = JSON.parse(readFileSync(roundJson, "utf8"));
  const runDir = resolve(
    options.runDir ??
      env.CLIMB_RUN_DIR ??
      (basename(dirname(resolve(roundJson))) === "rounds"
        ? resolve(dirname(resolve(roundJson)), "..")
        : dirname(resolve(roundJson))),
  );
  const runId = options.runId ?? env.CLIMB_RUN_ID ?? (basename(runDir) || "manual");
  const configPath = options.configPath ?? env.CLIMB_CONFIG ?? null;
  const cfgMeta = readConfigMeta(configPath);

  const board = slugify(options.board ?? env.CLIMB_BOARD ?? env.BOARD_SLUG ?? cfgMeta?.name ?? basename(cwd));
  const repoSlug = slugify(options.repo ?? board);
  const agent = options.agent ?? env.CLIMB_POST_ROUND_AGENT ?? defaultScriptAgent(repoSlug);
  const taskTitle = options.taskTitle ?? CLOSED_ROUTE_TASK_TITLE;
  const plateauTitle = options.plateauTitle ?? PLATEAU_PROPOSAL_TITLE;
  const dryRun = Boolean(options.dryRun || env.CLIMB_POST_ROUND_DRY_RUN === "1");

  const stalledThreshold =
    parsePositiveInt(options.stalledRounds) ??
    parsePositiveInt(env.CLIMB_STALLED_ROUNDS) ??
    parsePositiveInt(cfgMeta?.plateau?.stalledRounds) ??
    2;

  const decisionFile = join(runDir, "decision.tsv");
  const fallbackVerdicts =
    !round.dirty && (PROMOTING_VERDICTS.has(round.verdict) || DEAD_END_VERDICTS.has(round.verdict))
      ? [round.verdict]
      : [];
  const verdicts = existsSync(decisionFile)
    ? parseDecisionVerdicts(readFileSync(decisionFile, "utf8"))
    : fallbackVerdicts;
  const trailingStalled = countTrailingStalledRounds(verdicts);
  const decision = classifyPostRound(round, trailingStalled, stalledThreshold);

  const boardState = {
    attempted: false,
    skippedReason: null,
    closedRouteAction: null,
    closedRouteTaskId: null,
    plateauAction: null,
    plateauTaskId: null,
    errors: [],
  };

  if (!decision.recordClosedRouteCandidate) {
    boardState.skippedReason = decision.reason;
    return { recorded: false, candidateLog: null, decision, board: boardState };
  }

  const candidateLog = join(runDir, "closed-route-candidates.jsonl");
  mkdirSync(dirname(candidateLog), { recursive: true });
  appendFileSync(
    candidateLog,
    `${JSON.stringify({
      at: new Date().toISOString(),
      runId,
      roundId: round.id,
      sha: round.sha ?? null,
      verdict: round.verdict,
      hypothesis: round.hypothesis ?? "",
      trailingStalled: decision.trailingStalled,
      escalatePlateau: decision.escalatePlateau,
      metric: round.metric
        ? {
            name: round.metric.name,
            before: round.metric.before,
            after: round.metric.after,
            delta: round.metric.delta,
          }
        : null,
      pairwise: round.pairwise
        ? {
            verdict: round.pairwise.orderFlip ? "tie(flip)" : (round.pairwise.pairwiseVerdict ?? null),
            candidatePassed: round.pairwise.candidatePassed ?? null,
            totalChecks: round.pairwise.totalChecks ?? null,
          }
        : null,
    })}\n`,
    "utf8",
  );

  if (dryRun) {
    boardState.skippedReason = "dry-run";
    return { recorded: true, candidateLog, decision, board: boardState };
  }

  const boardBin = resolveBoardBin(options.boardBin, env);
  if (!boardBin) {
    boardState.skippedReason = "no-board-bin";
    return { recorded: true, candidateLog, decision, board: boardState };
  }

  boardState.attempted = true;
  const boardEnv = stripBoardSessionEnv(env);
  const noteText = formatClosedRouteNote(runId, round);
  const closedRes = escalateClosedRouteToBoard({
    bin: boardBin,
    board,
    agent,
    taskTitle,
    noteText,
    cwd,
    env: boardEnv,
    logger,
  });
  boardState.closedRouteAction = closedRes.action;
  boardState.closedRouteTaskId = closedRes.taskId;
  if (closedRes.error) boardState.errors.push(closedRes.error);

  if (decision.escalatePlateau) {
    const proposalBody = formatPlateauProposal(runId, round, decision.trailingStalled, decisionFile, {
      configPath,
    });
    const plateauRes = escalatePlateauToBoard({
      bin: boardBin,
      board,
      agent,
      plateauTitle,
      proposalBody,
      cwd,
      env: boardEnv,
      logger,
    });
    boardState.plateauAction = plateauRes.action;
    boardState.plateauTaskId = plateauRes.taskId;
    if (plateauRes.error) boardState.errors.push(plateauRes.error);
  }

  return { recorded: true, candidateLog, decision, board: boardState };
}

export async function run(argv) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        "round-json": { type: "string" },
        "run-dir": { type: "string" },
        "run-id": { type: "string" },
        config: { type: "string" },
        board: { type: "string" },
        repo: { type: "string" },
        agent: { type: "string" },
        "stalled-rounds": { type: "string" },
        "task-title": { type: "string" },
        "plateau-title": { type: "string" },
        "board-bin": { type: "string" },
        "dry-run": { type: "boolean", default: false },
        "no-board": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
    return 2;
  }

  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (positionals.length > 0) {
    console.error(`Unexpected extra arguments: ${positionals.join(" ")}\n\n${USAGE}`);
    return 2;
  }
  if (values["stalled-rounds"] !== undefined && parsePositiveInt(values["stalled-rounds"]) === null) {
    console.error(`Invalid --stalled-rounds "${values["stalled-rounds"]}" (expected a positive integer)`);
    return 2;
  }

  try {
    const outcome = runPostRound({
      roundJson: values["round-json"],
      runDir: values["run-dir"],
      runId: values["run-id"],
      configPath: values.config,
      board: values.board,
      repo: values.repo,
      agent: values.agent,
      stalledRounds: values["stalled-rounds"],
      taskTitle: values["task-title"],
      plateauTitle: values["plateau-title"],
      boardBin: values["board-bin"],
      dryRun: values["dry-run"] || values["no-board"],
    });
    if (values.json) {
      console.log(JSON.stringify(outcome, null, 2));
    }
    return outcome.board.errors.length > 0 ? 1 : 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }
}

if (import.meta.main) {
  process.exitCode = await run(process.argv.slice(2));
}
