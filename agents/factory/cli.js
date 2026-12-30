#!/usr/bin/env bun
// Entry point: bun ~/.config/agents/factory/cli.js <command> [options]. Each command lives in its
// own folder and exports run(argv), which returns the process exit code.
const COMMANDS = {
  init: ["./init/cli.js", "Bootstrap a repo with Day-0 $0 oracle, SHA-pinned CI, archetype config, and worktree helpers"],
  metrics: ["./metrics/cli.js", "Outcome metrics per session and PR, with trends"],
  score: ["./scoring/score.js", "Score recent sessions against the rubric"],
  propose: ["./scoring/propose.js", "Propose configuration fixes for repeated failures"],
  bench: ["./bench/cli.js", "Benchmark model and effort configurations on real tasks"],
  audit: ["./audit/cli.js", "Audit the security posture of this setup"],
  board: ["./board/cli.js", "Collect the work board's stats and feedback for the weekly review"],
  evolve: ["./evolve/cli.js", "Report the feedback loop per setup: intake, triage, owner tasks and fixes"],
  setups: ["./setups/cli.js", "List and check the setup registry agents report friction about"],
  friction: ["./friction/cli.js", "File friction found in recent sessions as board feedback, and schedule it hourly"],
  review: ["./review/cli.js", "Review the last week of main per board repository and file confirmed findings"],
  weekly: ["./weekly/cli.js", "Run the whole loop weekly, and schedule it"],
  climb: ["./climb/cli.js", "Unified domain-agnostic hill-climb kernel: metric, visual-pairwise, text-pairwise, hybrid, tournament, reports"],
  ui: ["./ui/cli.js", "UI Hill-Climb v2 (backwards-compatible alias for climb): UX physics floor, journey filmstrips, binary job checks, swapped pairwise A/B, reports"],
  "climb-publish": ["./climb/hub-cli.js", "Publish climb (ui/game/eval/bench) or decision.tsv bundles to the Climb Observatory hub"],
};

function usage() {
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length));
  return ["Usage: bun ~/.config/agents/factory/cli.js <command> [options]", "",
    ...Object.entries(COMMANDS).map(([name, [, summary]]) => `  ${name.padEnd(width)}  ${summary}`),
    "", "Run a command with --help for its options."].join("\n");
}

export async function main(argv) {
  const [name, ...rest] = argv;
  if (!name || name === "--help" || name === "-h") {
    console.log(usage());
    return name ? 0 : 2;
  }
  const command = COMMANDS[name];
  if (!command) {
    console.error(`Unknown command: ${name}\n\n${usage()}`);
    return 2;
  }
  const module = await import(command[0]);
  return (await module.run(rest)) ?? 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
