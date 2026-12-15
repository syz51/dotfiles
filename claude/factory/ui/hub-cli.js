// Top-level `factory climb-publish` command:
//   - Publish a kb-eval / kb-bench decision.tsv trend page into the Climb Observatory hub
//   - Publish/refresh a UI Hill-Climb v2 run bundle into the hub
//   - Rebuild hub/index.html and incrementally rsync to the configured target (fail-safe offline)
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { ConfigError, loadConfig } from "./config.js";
import { hubDir, HubError, publishTsvRun, publishUiRun, rebuildHubIndex, syncHub } from "./hub.js";
import { readDecisions } from "./ledger.js";
import { capturedShots, decisionPath, findRun, fullRounds, RunError, spent } from "./run.js";

const USAGE = `Usage: bun ~/.config/claude/factory/cli.js climb-publish [options]

Publish a UI climb or kb-eval/kb-bench decision.tsv climb to the Climb Observatory hub
(~/.local/share/claude-factory/hub/) and incrementally rsync to the configured target
(CLIMB_HUB_TARGET or ~/.config/claude/factory/climb-hub.json; warns and exits 0 if offline).

Modes:
  TSV mode      --project <name> --run <id> --kind eval|bench --tsv <path> [--title T]
  UI mode       --config <ui-climb.json> [--run <id>]
  Sync only     --sync-only (rebuilds hub/index.html and rsyncs existing hub)

Options:
  --project NAME      TSV mode: project name
  --run ID            Run identifier (required in TSV mode; optional in UI mode)
  --kind eval|bench   TSV mode: climb kind ("eval" or "bench")
  --tsv PATH          TSV mode: path to decision.tsv
  --title TEXT        TSV mode: custom report title
  --status STATUS     TSV mode: override live status (running|ready|plateaued)
  --metric COL        TSV mode: primary numeric metric column to plot first
  --config PATH       UI mode: path to ui-climb.json (default ui-climb.json)
  --sync-only         Rebuild hub/index.html and sync without publishing a single run
  --no-sync           Skip rsync even when CLIMB_HUB_TARGET / climb-hub.json is set
  --json              Print JSON summary
  -h, --help          Show this help`;

const OPTIONS = {
  project: { type: "string" },
  run: { type: "string" },
  kind: { type: "string" },
  tsv: { type: "string" },
  title: { type: "string" },
  status: { type: "string" },
  metric: { type: "string" },
  config: { type: "string" },
  "sync-only": { type: "boolean", default: false },
  "no-sync": { type: "boolean", default: false },
  json: { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
};

function championOfRun(list, run) {
  let champion = { round: null, sha: run.baseline.sha };
  for (const round of list) {
    if (round.champion?.promoted) champion = { round: round.round, sha: round.sha };
  }
  return champion;
}

export async function run(argv) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true }));
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (positionals.length) {
    console.error(`Unexpected argument: ${positionals.join(" ")}\n\n${USAGE}`);
    return 2;
  }

  const log = (msg) => console.error(msg);
  const sync = !values["no-sync"];

  try {
    // 1. TSV mode (`--tsv` or `--kind`)
    if (values.tsv || values.kind) {
      if (!values.project || !values.run || !values.kind || !values.tsv) {
        console.error(`TSV mode requires --project, --run, --kind <eval|bench>, and --tsv <path>.\n\n${USAGE}`);
        return 2;
      }
      const res = await publishTsvRun({
        project: values.project,
        runId: values.run,
        kind: values.kind,
        tsvPath: values.tsv,
        title: values.title ?? null,
        status: values.status ?? null,
        metricCol: values.metric ?? null,
        sync,
        log,
      });
      if (values.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(res.publicUrl ? `${res.reportFile}\n${res.publicUrl}` : res.reportFile);
      }
      return 0;
    }

    // 2. Sync-only mode (explicit `--sync-only` or no `--config` and no local ui-climb.json)
    const cfgPath = values.config ?? "ui-climb.json";
    if (values["sync-only"] || (!values.config && !existsSync(cfgPath))) {
      const root = hubDir();
      const indexFile = rebuildHubIndex(root);
      const syncResult = sync ? await syncHub(root, { log }) : { synced: false, skipped: true, ok: true };
      if (values.json) {
        console.log(JSON.stringify({ hubRoot: root, indexFile, syncResult }, null, 2));
      } else {
        console.log(indexFile);
      }
      return 0;
    }

    // 3. UI climb publish mode
    const config = loadConfig(cfgPath);
    const uiRun = findRun(config, values.run);
    if (!uiRun) throw new RunError(`no runs yet for ${config.name}: run \`ui capture\` or \`ui round\` first`);
    const list = fullRounds(uiRun);
    const decisions = readDecisions(decisionPath(uiRun));
    const champion = championOfRun(list, uiRun);
    const versions = { baseline: capturedShots(uiRun, "baseline") };
    for (const round of list) {
      const shots = capturedShots(uiRun, round.id ?? `round-${round.round}`);
      if (shots) versions[`round-${round.round}`] = shots;
    }
    const res = await publishUiRun({
      config,
      run: uiRun,
      rounds: list,
      decisions,
      spentUSD: spent(uiRun),
      versions,
      champion,
      decisionFile: decisionPath(uiRun),
      sync,
      log,
    });
    if (values.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(res.publicUrl ? `${res.reportFile}\n${res.publicUrl}` : res.reportFile);
    }
    return 0;
  } catch (error) {
    if (error instanceof HubError || error instanceof ConfigError || error instanceof RunError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }
}
