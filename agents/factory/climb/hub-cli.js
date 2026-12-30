// Top-level `factory climb-publish` command:
//   - Publish a kb-eval / kb-bench / game decision.tsv trend page into the Climb Observatory hub
//   - Publish/refresh a UI or Climb run bundle into the hub
//   - Rebuild hub/index.html and incrementally rsync to the configured target (fail-safe offline)
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { warnLegacyStateEnv } from "../lib/state.js";
import { refreshObservatory } from "./cli.js";
import { ConfigError, loadConfig, resolveDefaultConfigPath } from "./config.js";
import { hubDir, HubError, publishTsvRun, rebuildHubIndex, syncHub } from "./hub.js";
import { findRun, RunError } from "./run.js";

const USAGE = `Usage: bun ~/.config/agents/factory/cli.js climb-publish [options]

Publish a climb (ui/game/eval/bench) or decision.tsv bundle to the Climb Observatory hub
(~/.local/share/agent-factory/hub/) and incrementally rsync to the configured target,
awaiting sync completion (CLIMB_HUB_TARGET or ~/.config/agents/factory/climb-hub.json;
warns and exits 0 if offline).

Modes:
  TSV mode      --project <name> --run <id> --kind eval|bench|game --tsv <path> [--direction higher|lower] [--title T]
  Config mode   --config <climb.json|ui-climb.json> [--run <id>]
  Sync only     --sync-only (rebuilds hub/index.html and rsyncs existing hub)

Options:
  --project NAME           TSV mode: project name
  --run ID                 Run identifier (required in TSV mode; optional in config mode)
  --kind eval|bench|game   TSV mode: climb kind ("eval", "bench", or "game")
  --tsv PATH               TSV mode: path to decision.tsv
  --direction higher|lower TSV mode: metric optimization direction (default higher)
  --title TEXT             TSV mode: custom report title
  --status STATUS          TSV mode: override live status (running|ready|plateaued)
  --metric COL             TSV mode: primary numeric metric column to plot first
  --config PATH            Config mode: path to climb.json / ui-climb.json
  --sync-only              Rebuild hub/index.html and sync without publishing a single run
  --no-sync                Skip rsync even when CLIMB_HUB_TARGET / climb-hub.json is set
  --json                   Print JSON summary
  -h, --help               Show this help`;

const OPTIONS = {
  project: { type: "string" },
  run: { type: "string" },
  kind: { type: "string" },
  tsv: { type: "string" },
  direction: { type: "string" },
  title: { type: "string" },
  status: { type: "string" },
  metric: { type: "string" },
  config: { type: "string" },
  "sync-only": { type: "boolean", default: false },
  "no-sync": { type: "boolean", default: false },
  json: { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
};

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
  warnLegacyStateEnv(process.env, log);
  const sync = !values["no-sync"];

  try {
    const hasTsvFlag = Boolean(values.tsv || values.kind || values.project || values.title || values.status || values.metric || values.direction);
    if (hasTsvFlag) {
      if (!values.project || !values.run || !values.kind || !values.tsv) {
        console.error(`TSV mode requires --project, --run, --kind <eval|bench|game>, and --tsv <path>.\n\n${USAGE}`);
        return 2;
      }
      const res = await publishTsvRun({
        project: values.project,
        runId: values.run,
        kind: values.kind,
        tsvPath: values.tsv,
        direction: values.direction ?? "higher",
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

    let cfgPath = values.config;
    if (!cfgPath) {
      try {
        cfgPath = resolveDefaultConfigPath(process.cwd());
      } catch {
        cfgPath = "ui-climb.json";
      }
    }
    if (values["sync-only"] || (!values.config && !values.run && !existsSync(cfgPath))) {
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

    const config = loadConfig(cfgPath);
    const climbRun = findRun(config, values.run);
    if (!climbRun) throw new RunError(`no runs yet for ${config.name}: run \`climb capture\` or \`climb round\` first`);
    const res = await refreshObservatory(config, climbRun, { sync, logger: log });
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
