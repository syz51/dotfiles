// Blind fake judge for UI Hill-Climb v2 tests (run by lib/testing/fake-claude.js).
// Reads the exact system prompt and content blocks sent to the model, records any prompt
// leaks (words revealing baseline/candidate/champion/round/climb), identifies Design A and
// Design B solely by hashing captured PNG bytes against the run directory, and responds
// according to FAKE_UI_PLAN JSON.
import { createHash } from "node:crypto";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PAIRWISE_WEBP_QUALITY } from "../council.js";
import { encodeWebpSync } from "../webp.js";

const LEAKS = /\b(baseline|candidate|champion|control|round|main|origin|target|threshold|climb|bar|newer version|improved)\b/i;
const hash = (data) => createHash("sha256").update(data).digest("hex");

function versionsByHash() {
  const runs = process.env.FAKE_UI_RUNS;
  if (!runs) return new Map();
  const run = join(runs, readdirSync(runs).sort().at(-1), "versions");
  const map = new Map();
  const order = (name) => (name === "baseline" ? -Infinity : /^(round|preview)-/.test(name) ? -Number(name.split("-")[1]) || 0 : 1);
  const names = readdirSync(run).sort((a, b) => order(a) - order(b) || a.localeCompare(b));
  const newest = names.find((name) => /^round-/.test(name));
  for (const name of names) {
    for (const file of readdirSync(join(run, name)).filter((item) => item.endsWith(".png"))) {
      const fullPath = join(run, name, file);
      const version = name === "baseline" ? "baseline" : name === newest || name.startsWith("preview-") ? "candidate" : "champion";
      const pngKey = hash(readFileSync(fullPath).toString("base64"));
      if (!map.has(pngKey)) map.set(pngKey, version);
      const webpBytes = encodeWebpSync(fullPath, { quality: PAIRWISE_WEBP_QUALITY });
      if (webpBytes) {
        const webpKey = hash(webpBytes.toString("base64"));
        if (!map.has(webpKey)) map.set(webpKey, version);
      }
    }
  }
  return map;
}

export default async function ({ stdin, emit, option }) {
  const env = process.env;
  const system = readFileSync(option("--system-prompt-file"), "utf8");
  const { message } = JSON.parse(stdin.trim());
  const texts = [system, ...message.content.filter((b) => b.type === "text").map((b) => b.text)];
  for (const text of texts) {
    const found = text.match(LEAKS);
    if (found && env.FAKE_UI_LEAKS) appendFileSync(env.FAKE_UI_LEAKS, `${found[0]} in: ${text.slice(0, 200)}\n`);
  }

  const known = versionsByHash();
  const designVersions = { A: new Set(), B: new Set() };
  const jobIds = [];
  let current = null;
  for (const block of message.content) {
    if (block.type === "text") {
      const cap = block.text.match(/^Design ([AB]) · .* · \[([^\]]+)\]/);
      if (cap) current = cap[1];
      for (const m of block.text.matchAll(/^- ([a-z0-9-]+) \[[^\]]+\]:/gm)) jobIds.push(m[1]);
    } else if (block.type === "image" && current) {
      designVersions[current].add(known.get(hash(block.source.data)) ?? "unknown");
    }
  }

  const pickVersion = (set) => {
    const arr = [...set];
    return ["candidate", "champion", "baseline"].find((v) => arr.includes(v)) ?? arr[0] ?? "unknown";
  };
  const aVer = pickVersion(designVersions.A);
  const bVer = pickVersion(designVersions.B);

  const plan = JSON.parse(env.FAKE_UI_PLAN || "{}");
  let winner = "tie";
  if (plan.broken) {
    winner = "Z";
  } else if (plan.alwaysPick) {
    // Simulates position bias (always picks "A" -> swapped passes flip -> Tie!).
    winner = plan.alwaysPick;
  } else if (plan.winner === "candidate") {
    winner = aVer === "candidate" ? "A" : bVer === "candidate" ? "B" : "tie";
  } else if (plan.winner === "champion") {
    winner = aVer === "candidate" ? "B" : bVer === "candidate" ? "A" : "tie";
  }

  const evalCheck = (id, ver) => {
    const map = ver === "candidate" ? (plan.candidateChecks ?? {}) : (plan.championChecks ?? {});
    const pass = map[id] !== undefined ? Boolean(map[id]) : true;
    return pass
      ? { pass: true, region: "", reason: "", fix: "" }
      : {
          pass: false,
          region: plan.failRegion ?? `<b>header</b> of ${id}`,
          reason: plan.failReason ?? `Check ${id} not satisfied`,
          fix: plan.failFix ?? `Fix <i>${id}</i> layout`,
        };
  };

  const output = {
    winner,
    confidence: "clear",
    rationale: plan.rationale ?? `Compared A (${aVer}) vs B (${bVer})`,
    improvements: [{ screen: "home.desktop-light", region: "hero", detail: "clearer hierarchy" }],
    regressions: [],
    jobChecks: jobIds.map((id) => ({
      id,
      designA: evalCheck(id, aVer),
      designB: evalCheck(id, bVer),
    })),
  };

  if (env.FAKE_UI_CALLS) {
    appendFileSync(
      env.FAKE_UI_CALLS,
      `${JSON.stringify({ model: option("--model"), effort: option("--effort"), aVer, bVer, winner, settled: system.split("\n").filter((l) => l.startsWith("- [")) })}\n`,
    );
  }

  const usage = env.FAKE_UI_USAGE ? JSON.parse(env.FAKE_UI_USAGE) : null;
  emit({ type: "system", subtype: "init", model: option("--model"), tools: ["StructuredOutput"], mcp_servers: [] });
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    total_cost_usd: Number(env.FAKE_CLAUDE_COST ?? 0.02),
    num_turns: 1,
    result: "",
    structured_output: output,
    ...(usage ? { usage } : {}),
  });
}
