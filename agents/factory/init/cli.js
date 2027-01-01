// Idempotent project scaffolder:
//   bun ~/.config/agents/factory/cli.js init <archetype> [--profile <...>] [--public] [--dir <path>] [--dry-run]
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  ARCHETYPES,
  archetypeMeta,
  buildPlan,
  LANGUAGES,
  RESEARCH_PROFILES,
  WORKTREE_DATA_MODES,
} from "./templates.js";

const ARCHETYPE_LIST = Object.keys(ARCHETYPES);
const TARGET_RE = /^[a-z0-9][a-z0-9._-]{0,40}$/;

const USAGE = `Usage: bun ~/.config/agents/factory/cli.js init <archetype> [options]

Bootstrap a repository idempotently (stamps only missing files; never overwrites).

Archetypes:
  ${ARCHETYPE_LIST.join(", ")}

Options:
  --profile <name>         Research profile (${RESEARCH_PROFILES.join(" | ")}); required for research
  --public                 Stamp Tier-1 generic zero-private-literal public-hygiene CI script
  --dir <path>             Target directory (default: current directory)
  --dry-run                Print files that would be created/skipped without writing
  --lang <rust|bun|python> Override CI language template (default: auto-detected or archetype default)
  --worktree-data <mode>   Worktree data sync helper: cow | symlink | none
  --target <name>          Named target for climb.<target>.json (non-research archetypes)
  --board <slug>           Board slug for AGENTS.md / research.toml (default: main checkout or directory name)
  --json                   Print machine-readable JSON summary
  --help, -h               Show this help`;

function detectLanguage(dir, fallback) {
  if (existsSync(join(dir, "Cargo.toml"))) return "rust";
  if (existsSync(join(dir, "package.json")) || existsSync(join(dir, "bun.lock"))) return "bun";
  if (existsSync(join(dir, "pyproject.toml")) || existsSync(join(dir, "requirements.txt"))) return "python";
  return fallback;
}

function safeRealpath(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function resolveProjectName(targetDir) {
  const fallback = basename(targetDir) || "project";
  if (!existsSync(targetDir)) return fallback;
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_INDEX_FILE;
  const res = spawnSync(
    "git",
    ["-C", targetDir, "rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"],
    { encoding: "utf8", env },
  );
  if (res.status !== 0) return fallback;
  const lines = res.stdout.trim().split(/\r?\n/);
  if (lines.length < 3) return fallback;
  const [topLevelRaw, gitDirRaw, commonDirRaw] = lines;
  // Remap only when scaffolding the linked worktree root itself, not a nested subsystem dir.
  if (safeRealpath(targetDir) !== safeRealpath(topLevelRaw)) return fallback;
  const gitDirReal = safeRealpath(resolve(targetDir, gitDirRaw));
  const commonDirReal = safeRealpath(resolve(targetDir, commonDirRaw));
  if (gitDirReal === commonDirReal) return fallback;
  if (basename(commonDirReal) === ".git") {
    return basename(dirname(commonDirReal)) || fallback;
  }
  const wt = spawnSync("git", ["-C", targetDir, "worktree", "list", "--porcelain"], { encoding: "utf8", env });
  if (wt.status === 0) {
    const first = wt.stdout.split(/\r?\n/).find((line) => line.startsWith("worktree "));
    if (first) {
      const mainPath = first.slice("worktree ".length).trim();
      const mainName = basename(mainPath).replace(/\.git$/, "");
      if (mainName) return mainName;
    }
  }
  return basename(commonDirReal).replace(/\.git$/, "") || fallback;
}

export function initProject(options) {
  const {
    archetype,
    profile = null,
    isPublic = false,
    dir = process.cwd(),
    dryRun = false,
    lang: explicitLang = null,
    worktreeData: explicitWorktreeData = null,
    target = null,
    board: explicitBoard = null,
  } = options;

  if (!archetype || !Object.hasOwn(ARCHETYPES, archetype)) {
    throw new Error(`Unknown archetype "${archetype ?? ""}". Choose one of: ${ARCHETYPE_LIST.join(", ")}`);
  }
  if (archetype === "research") {
    if (!profile || !RESEARCH_PROFILES.includes(profile)) {
      throw new Error(`Archetype "research" requires --profile (${RESEARCH_PROFILES.join(" | ")})`);
    }
    if (target) {
      throw new Error("--target is only valid for non-research archetypes");
    }
  } else if (profile) {
    throw new Error(`--profile is only valid for archetype "research" (got "${archetype}")`);
  }

  if (target !== null && !TARGET_RE.test(target)) {
    throw new Error(`Invalid --target "${target}". Use lowercase letters, digits, ., _, or -.`);
  }

  const meta = archetypeMeta(archetype, profile);
  const targetDir = resolve(dir);
  const lang = explicitLang ?? detectLanguage(targetDir, meta.defaultLang);
  if (!LANGUAGES.includes(lang)) {
    throw new Error(`Unsupported --lang "${lang}". Choose one of: ${LANGUAGES.join(", ")}`);
  }
  const worktreeData = explicitWorktreeData ?? meta.defaultWorktreeData;
  if (!WORKTREE_DATA_MODES.includes(worktreeData)) {
    throw new Error(`Unsupported --worktree-data "${worktreeData}". Choose one of: ${WORKTREE_DATA_MODES.join(", ")}`);
  }

  const name = resolveProjectName(targetDir);
  const board = explicitBoard || name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "") || "project";

  const plan = buildPlan({ name, board, archetype, profile, lang, worktreeData, isPublic, target });
  const created = [];
  const skipped = [];

  for (const item of plan) {
    const fullPath = join(targetDir, item.path);
    if (existsSync(fullPath)) {
      skipped.push(item.path);
      continue;
    }
    created.push(item.path);
    if (!dryRun) {
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, item.content, "utf8");
      if (item.executable) chmodSync(fullPath, 0o755);
    }
  }

  return {
    dir: targetDir,
    archetype,
    profile,
    public: isPublic,
    lang,
    worktreeData,
    dryRun,
    created,
    skipped,
  };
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
        profile: { type: "string" },
        public: { type: "boolean", default: false },
        dir: { type: "string", default: process.cwd() },
        "dry-run": { type: "boolean", default: false },
        lang: { type: "string" },
        "worktree-data": { type: "string" },
        target: { type: "string" },
        board: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`);
    return 2;
  }

  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  const [archetype, ...extra] = positionals;
  if (!archetype || extra.length > 0) {
    console.error(`${!archetype ? "Missing <archetype>." : `Unexpected extra arguments: ${extra.join(" ")}`}\n\n${USAGE}`);
    return 2;
  }

  let result;
  try {
    result = initProject({
      archetype,
      profile: values.profile ?? null,
      isPublic: values.public,
      dir: values.dir,
      dryRun: values["dry-run"],
      lang: values.lang ?? null,
      worktreeData: values["worktree-data"] ?? null,
      target: values.target ?? null,
      board: values.board ?? null,
    });
  } catch (error) {
    console.error(error.message);
    return 2;
  }

  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }

  const label = result.profile ? `${result.archetype}:${result.profile}` : result.archetype;
  const verb = result.dryRun ? "Would create" : "Created";
  console.log(`factory init (${label}, lang=${result.lang}, worktree-data=${result.worktreeData}${result.public ? ", public" : ""}) in ${result.dir}`);
  for (const path of result.created) console.log(`  + ${verb}: ${path}`);
  for (const path of result.skipped) console.log(`  = Skipped (exists): ${path}`);
  return 0;
}
