import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "../../tests/lib/process.js";
import { CaptureError, prepareRevision, runChecks, runSetup, serve, stepEnv } from "./capture.js";
import { withSource } from "./run.js";

const CLI = join(import.meta.dir, "..", "cli.js");
const FAKE = join(import.meta.dir, "..", "lib", "testing", "fake-claude.js");
const FAKE_JUDGE = join(import.meta.dir, "testing", "fake-judge.js");
const FILMSTRIP = join(import.meta.dir, "filmstrip.js");

let scratch;
beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "claude-factory-ui-source-reuse-"));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

async function initRepo(prefix) {
  const repo = mkdtempSync(join(scratch, prefix));
  const git = async (args) => {
    const res = await runProcess(["git", "-C", repo, ...args], { cwd: repo, env: process.env });
    if (res.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  await git(["init", "-b", "main"]);
  await git(["config", "user.email", "test@example.com"]);
  await git(["config", "user.name", "Test"]);
  await git(["config", "commit.gpgsign", "false"]);
  return { repo, git };
}

describe("prepareRevision clean-HEAD checkout reuse", () => {
  test("reuses clean HEAD checkout (preserving ignored Cargo target/ artifacts) and no-ops dispose", async () => {
    const { repo, git } = await initRepo("clean-head-");
    writeFileSync(join(repo, ".gitignore"), "target/\n");
    writeFileSync(join(repo, "app.txt"), "v1\n");
    await git(["add", "."]);
    await git(["commit", "-m", "initial"]);
    const headSha = await git(["rev-parse", "HEAD"]);

    // Ignored build cache (simulating Cargo target/) must remain clean and preserved in place.
    mkdirSync(join(repo, "target", "debug"), { recursive: true });
    writeFileSync(join(repo, "target", "debug", "fingerprint"), "cached-build\n");

    const setupLog = join(scratch, "clean-head-setup.log");
    const config = {
      rootDir: repo,
      setup: [["bun", "-e", `require("node:fs").writeFileSync(${JSON.stringify(setupLog)}, process.cwd())`]],
    };

    const source = await prepareRevision(config, headSha);
    try {
      expect(source.reused).toBe(true);
      expect(source.root).toBe(repo);
      expect(existsSync(join(source.root, "target", "debug", "fingerprint"))).toBe(true);
      expect(realpathSync(readFileSync(setupLog, "utf8"))).toBe(realpathSync(repo));
    } finally {
      source.dispose();
    }

    // dispose() must never remove the reused checkout or its ignored build cache.
    expect(existsSync(join(repo, "app.txt"))).toBe(true);
    expect(existsSync(join(repo, "target", "debug", "fingerprint"))).toBe(true);

    // Also works when passed a ref name ("HEAD") or short SHA.
    const byRef = await prepareRevision({ rootDir: repo, setup: [] }, "HEAD");
    expect(byRef.reused).toBe(true);
    expect(byRef.root).toBe(repo);
    byRef.dispose();

    const byShort = await prepareRevision({ rootDir: repo, setup: [] }, headSha.slice(0, 10));
    expect(byShort.reused).toBe(true);
    expect(byShort.root).toBe(repo);
    byShort.dispose();
  });

  test("preserves checkout if setup fails on reused clean HEAD", async () => {
    const { repo, git } = await initRepo("setup-fail-");
    writeFileSync(join(repo, "app.txt"), "v1\n");
    await git(["add", "."]);
    await git(["commit", "-m", "initial"]);
    const headSha = await git(["rev-parse", "HEAD"]);

    await expect(
      prepareRevision({ rootDir: repo, setup: [["bun", "-e", "process.exit(1)"]] }, headSha),
    ).rejects.toThrow(CaptureError);
    expect(existsSync(join(repo, "app.txt"))).toBe(true);
  });

  test("extracts into isolated temp dir when working tree is dirty (modified, staged, or untracked)", async () => {
    const { repo, git } = await initRepo("dirty-isolation-");
    writeFileSync(join(repo, "app.txt"), "committed\n");
    await git(["add", "."]);
    await git(["commit", "-m", "initial"]);
    const headSha = await git(["rev-parse", "HEAD"]);

    // 1. Unstaged tracked modification
    writeFileSync(join(repo, "app.txt"), "uncommitted-edit\n");
    let source = await prepareRevision({ rootDir: repo, setup: [] }, headSha);
    const modRoot = source.root;
    try {
      expect(source.reused).toBe(false);
      expect(realpathSync(source.root)).not.toBe(realpathSync(repo));
      expect(readFileSync(join(source.root, "app.txt"), "utf8")).toBe("committed\n");
    } finally {
      source.dispose();
    }
    expect(existsSync(modRoot)).toBe(false);

    // 2. Staged modification
    await git(["add", "app.txt"]);
    source = await prepareRevision({ rootDir: repo, setup: [] }, headSha);
    const stagedRoot = source.root;
    try {
      expect(source.reused).toBe(false);
      expect(readFileSync(join(source.root, "app.txt"), "utf8")).toBe("committed\n");
    } finally {
      source.dispose();
    }
    expect(existsSync(stagedRoot)).toBe(false);

    // 3. Untracked file — even when repo sets status.showUntrackedFiles=no
    await git(["reset", "--hard", "HEAD"]);
    await git(["config", "status.showUntrackedFiles", "no"]);
    writeFileSync(join(repo, "stray.txt"), "untracked\n");
    source = await prepareRevision({ rootDir: repo, setup: [] }, headSha);
    const untrackedRoot = source.root;
    try {
      expect(source.reused).toBe(false);
      expect(existsSync(join(source.root, "stray.txt"))).toBe(false);
    } finally {
      source.dispose();
    }
    expect(existsSync(untrackedRoot)).toBe(false);
  });

  test("extracts into isolated temp dir for non-HEAD ref even when HEAD is clean", async () => {
    const { repo, git } = await initRepo("non-head-");
    writeFileSync(join(repo, "app.txt"), "baseline\n");
    await git(["add", "."]);
    await git(["commit", "-m", "baseline"]);
    const baseSha = await git(["rev-parse", "HEAD"]);

    writeFileSync(join(repo, "app.txt"), "candidate\n");
    await git(["add", "."]);
    await git(["commit", "-m", "candidate"]);

    const source = await prepareRevision({ rootDir: repo, setup: [] }, baseSha);
    const extractedRoot = source.root;
    try {
      expect(source.reused).toBe(false);
      expect(realpathSync(source.root)).not.toBe(realpathSync(repo));
      expect(readFileSync(join(source.root, "app.txt"), "utf8")).toBe("baseline\n");
    } finally {
      source.dispose();
    }
    expect(existsSync(extractedRoot)).toBe(false);
  });

  test("handles subdirectory config.root cleanly and isolates when files outside rootDir are dirty", async () => {
    const { repo, git } = await initRepo("subdir-");
    mkdirSync(join(repo, "apps", "desktop"), { recursive: true });
    mkdirSync(join(repo, "crates", "core"), { recursive: true });
    writeFileSync(join(repo, "apps", "desktop", "main.txt"), "desktop-v1\n");
    writeFileSync(join(repo, "crates", "core", "lib.txt"), "core-v1\n");
    await git(["add", "."]);
    await git(["commit", "-m", "initial"]);
    const headSha = await git(["rev-parse", "HEAD"]);

    const subRoot = join(repo, "apps", "desktop");

    // Clean HEAD -> reuses subRoot directly
    const clean = await prepareRevision({ rootDir: subRoot, setup: [] }, headSha);
    expect(clean.reused).toBe(true);
    expect(clean.root).toBe(subRoot);
    clean.dispose();

    // Dirty file in sibling crate -> must NOT reuse; must extract cleanly
    writeFileSync(join(repo, "crates", "core", "lib.txt"), "core-dirty\n");
    const dirty = await prepareRevision({ rootDir: subRoot, setup: [] }, headSha);
    const extractedRoot = dirty.root;
    try {
      expect(dirty.reused).toBe(false);
      expect(realpathSync(dirty.root)).not.toBe(realpathSync(subRoot));
      expect(readFileSync(join(dirty.root, "..", "..", "crates", "core", "lib.txt"), "utf8")).toBe("core-v1\n");
    } finally {
      dirty.dispose();
    }
    expect(existsSync(extractedRoot)).toBe(false);
  });

  test("falls back to git archive when core.sparseCheckout is true or HEAD is unborn", async () => {
    const { repo, git } = await initRepo("edge-cases-");
    writeFileSync(join(repo, "app.txt"), "main-v1\n");
    await git(["add", "."]);
    await git(["commit", "-m", "initial"]);
    const mainSha = await git(["rev-parse", "HEAD"]);

    // Sparse checkout -> fall back to git archive
    await git(["config", "core.sparseCheckout", "true"]);
    const sparse = await prepareRevision({ rootDir: repo, setup: [] }, mainSha);
    try {
      expect(sparse.reused).toBe(false);
      expect(realpathSync(sparse.root)).not.toBe(realpathSync(repo));
    } finally {
      sparse.dispose();
    }
    await git(["config", "--unset", "core.sparseCheckout"]);

    // Unborn HEAD (orphan branch) requesting mainSha -> fall back cleanly to git archive
    await git(["checkout", "--orphan", "empty"]);
    await git(["rm", "-rf", "."]);
    const unborn = await prepareRevision({ rootDir: repo, setup: [] }, mainSha);
    try {
      expect(unborn.reused).toBe(false);
      expect(readFileSync(join(unborn.root, "app.txt"), "utf8")).toBe("main-v1\n");
    } finally {
      unborn.dispose();
    }
  });

  test("reuses clean linked git worktree on its HEAD while isolating main checkout commits", async () => {
    const { repo, git } = await initRepo("worktree-main-");
    writeFileSync(join(repo, ".gitignore"), "target/\n");
    writeFileSync(join(repo, "app.txt"), "main-v1\n");
    await git(["add", "."]);
    await git(["commit", "-m", "main"]);
    const mainSha = await git(["rev-parse", "HEAD"]);

    const wt = join(scratch, "worktree-linked");
    await git(["worktree", "add", "-b", "climb", wt]);
    try {
      writeFileSync(join(wt, "app.txt"), "climb-v2\n");
      const wtGit = async (args) => {
        const res = await runProcess(["git", "-C", wt, ...args], { cwd: wt, env: process.env });
        if (res.code !== 0) throw new Error(res.stderr);
        return res.stdout.trim();
      };
      await wtGit(["add", "app.txt"]);
      await wtGit(["commit", "-m", "climb commit"]);
      const climbSha = await wtGit(["rev-parse", "HEAD"]);

      // Clean linked worktree targeting its own HEAD -> reuses wt directly
      const clean = await prepareRevision({ rootDir: wt, setup: [] }, climbSha);
      expect(clean.reused).toBe(true);
      expect(clean.root).toBe(wt);
      clean.dispose();

      // Same linked worktree targeting mainSha (!= wt HEAD) -> extracts isolated temp dir
      const base = await prepareRevision({ rootDir: wt, setup: [] }, mainSha);
      const baseRoot = base.root;
      try {
        expect(base.reused).toBe(false);
        expect(readFileSync(join(base.root, "app.txt"), "utf8")).toBe("main-v1\n");
      } finally {
        base.dispose();
      }
      expect(existsSync(baseRoot)).toBe(false);
    } finally {
      await git(["worktree", "remove", "--force", wt]).catch(() => {});
    }
  });

  test("withSource reuses clean HEAD without creating temp dir and still disposes non-HEAD extractions", async () => {
    const { repo, git } = await initRepo("with-source-");
    writeFileSync(join(repo, "app.txt"), "v1\n");
    await git(["add", "."]);
    await git(["commit", "-m", "v1"]);
    const v1 = await git(["rev-parse", "HEAD"]);

    writeFileSync(join(repo, "app.txt"), "v2\n");
    await git(["add", "."]);
    await git(["commit", "-m", "v2"]);
    const v2 = await git(["rev-parse", "HEAD"]);

    const cleanRoot = await withSource({ rootDir: repo, setup: [] }, { sha: v2 }, (r) => r);
    expect(cleanRoot).toBe(repo);

    let extractedDuringFn = null;
    await withSource({ rootDir: repo, setup: [] }, { sha: v1 }, (r) => {
      extractedDuringFn = r;
      expect(realpathSync(r)).not.toBe(realpathSync(repo));
      expect(readFileSync(join(r, "app.txt"), "utf8")).toBe("v1\n");
    });
    expect(existsSync(extractedDuringFn)).toBe(false);
  });

  test("runSetup and runChecks export UI_CLIMB_SOURCE_ROOT, UI_CLIMB_ROOT, and capture.env across reused and /tmp-extracted revisions", async () => {
    const { repo, git } = await initRepo("step-env-");
    writeFileSync(join(repo, "app.txt"), "v1\n");
    await git(["add", "."]);
    await git(["commit", "-m", "v1"]);
    const baseSha = await git(["rev-parse", "HEAD"]);

    writeFileSync(join(repo, "app.txt"), "v2\n");
    await git(["add", "."]);
    await git(["commit", "-m", "v2"]);
    const headSha = await git(["rev-parse", "HEAD"]);

    const envLog = join(scratch, "step-env-log.jsonl");
    const sharedTarget = join(repo, "target-shared");
    const dumpEnv = (kind) => [
      "bun",
      "-e",
      `require("node:fs").appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({
        kind: ${JSON.stringify(kind)},
        cwd: process.cwd(),
        sourceRoot: process.env.UI_CLIMB_SOURCE_ROOT,
        root: process.env.UI_CLIMB_ROOT,
        cargoTarget: process.env.CARGO_TARGET_DIR,
        customFlag: process.env.CUSTOM_NATIVE_FLAG,
      }) + "\\n")`,
    ];

    const config = {
      rootDir: repo,
      setup: [dumpEnv("setup")],
      checks: [dumpEnv("check")],
      capture: {
        env: {
          CARGO_TARGET_DIR: sharedTarget,
          CUSTOM_NATIVE_FLAG: "enabled",
          // UI_CLIMB_SOURCE_ROOT / UI_CLIMB_ROOT always win over stale overrides in capture.env.
          UI_CLIMB_SOURCE_ROOT: "/stale/override",
        },
      },
    };

    // Direct stepEnv check for native and web configs.
    const computed = stepEnv(config, "/tmp/extracted-dir");
    expect(computed.UI_CLIMB_SOURCE_ROOT).toBe(repo);
    expect(computed.UI_CLIMB_ROOT).toBe("/tmp/extracted-dir");
    expect(computed.CARGO_TARGET_DIR).toBe(sharedTarget);
    expect(computed.CUSTOM_NATIVE_FLAG).toBe("enabled");

    const webComputed = stepEnv({ rootDir: repo, capture: null }, "/tmp/web-dir");
    expect(webComputed.UI_CLIMB_SOURCE_ROOT).toBe(repo);
    expect(webComputed.UI_CLIMB_ROOT).toBe("/tmp/web-dir");

    // 1. Non-HEAD revision extracted to /tmp: setup & checks still receive UI_CLIMB_SOURCE_ROOT === repo & capture.env.
    const extracted = await prepareRevision(config, baseSha);
    try {
      expect(extracted.reused).toBe(false);
      const checkRes = await runChecks(config, extracted.root);
      expect(checkRes.ok).toBe(true);
    } finally {
      extracted.dispose();
    }

    // 2. Clean HEAD revision reused in place: setup & checks receive UI_CLIMB_SOURCE_ROOT === UI_CLIMB_ROOT === repo & capture.env.
    const reused = await prepareRevision(config, headSha);
    try {
      expect(reused.reused).toBe(true);
      const checkRes = await runChecks(config, reused.root);
      expect(checkRes.ok).toBe(true);
    } finally {
      reused.dispose();
    }

    // 3. Direct runSetup without prepareRevision.
    const directSetup = await runSetup(config, repo);
    expect(directSetup.ok).toBe(true);

    const rows = readFileSync(envLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows).toHaveLength(5);

    const [extSetup, extCheck, reusedSetup, reusedCheck, directRow] = rows;
    for (const row of rows) {
      expect(realpathSync(row.sourceRoot)).toBe(realpathSync(repo));
      expect(row.cargoTarget).toBe(sharedTarget);
      expect(row.customFlag).toBe("enabled");
    }
    expect(extSetup.kind).toBe("setup");
    expect(extCheck.kind).toBe("check");
    expect(extSetup.root).toBe(extCheck.root);
    expect(extSetup.root).toContain("claude-factory-ui-");
    expect(reusedSetup.kind).toBe("setup");
    expect(reusedCheck.kind).toBe("check");
    expect(realpathSync(reusedSetup.root)).toBe(realpathSync(repo));
    expect(realpathSync(reusedCheck.root)).toBe(realpathSync(repo));
    expect(directRow.kind).toBe("setup");
  });

  test("runChecks and serve expand {sourceRoot} and propagate stepEnv across reused HEAD and /tmp-extracted revisions", async () => {
    const { repo, git } = await initRepo("source-root-serve-check-");
    writeFileSync(join(repo, "version.txt"), "v1\n");
    await git(["add", "."]);
    await git(["commit", "-m", "v1"]);
    const baseSha = await git(["rev-parse", "HEAD"]);

    mkdirSync(join(repo, "scripts"), { recursive: true });
    writeFileSync(join(repo, "version.txt"), "v2\n");
    writeFileSync(
      join(repo, "scripts", "check.js"),
      `import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(process.argv[2], JSON.stringify({
  cwd: process.cwd(),
  version: readFileSync(join(process.cwd(), "version.txt"), "utf8").trim(),
  argSourceRoot: process.argv[3],
  uiSourceRoot: process.env.UI_CLIMB_SOURCE_ROOT,
  climbSourceRoot: process.env.CLIMB_SOURCE_ROOT,
  uiRoot: process.env.UI_CLIMB_ROOT,
  climbRoot: process.env.CLIMB_ROOT,
  custom: process.env.SERVE_CHECK_FLAG,
}));
`,
    );
    writeFileSync(
      join(repo, "scripts", "serve.js"),
      `import { readFileSync } from "node:fs";
import { join } from "node:path";
const port = Number(process.argv[2]);
const argSourceRoot = process.argv[3];
const version = readFileSync(join(process.cwd(), "version.txt"), "utf8").trim();
Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch() {
    return Response.json({
      cwd: process.cwd(),
      version,
      argSourceRoot,
      uiSourceRoot: process.env.UI_CLIMB_SOURCE_ROOT,
      climbSourceRoot: process.env.CLIMB_SOURCE_ROOT,
      uiRoot: process.env.UI_CLIMB_ROOT,
      climbRoot: process.env.CLIMB_ROOT,
      custom: process.env.SERVE_CHECK_FLAG,
    });
  },
});
`,
    );
    await git(["add", "."]);
    await git(["commit", "-m", "v2 with sourceRoot scripts"]);
    const headSha = await git(["rev-parse", "HEAD"]);

    const checkOut = join(scratch, "ui-source-root-check.json");
    const config = {
      rootDir: repo,
      setup: [],
      checks: [["bun", "{sourceRoot}/scripts/check.js", checkOut, "{sourceRoot}"]],
      serve: {
        command: ["bun", "{sourceRoot}/scripts/serve.js", "{port}", "{sourceRoot}"],
        ready: "/",
        timeoutMs: 10_000,
      },
      capture: { env: { SERVE_CHECK_FLAG: "yes" } },
    };

    for (const [sha, expectedReused, expectedVersion] of [
      [baseSha, false, "v1"],
      [headSha, true, "v2"],
    ]) {
      const source = await prepareRevision(config, sha);
      try {
        expect(source.reused).toBe(expectedReused);
        const checkRes = await runChecks(config, source.root);
        expect(checkRes.ok, checkRes.failed).toBe(true);
        const checkData = JSON.parse(readFileSync(checkOut, "utf8"));
        expect(realpathSync(checkData.cwd)).toBe(realpathSync(source.root));
        expect(checkData.version).toBe(expectedVersion);
        expect(checkData.argSourceRoot).toBe(repo);
        expect(checkData.uiSourceRoot).toBe(repo);
        expect(checkData.climbSourceRoot).toBe(repo);
        expect(checkData.uiRoot).toBe(source.root);
        expect(checkData.climbRoot).toBe(source.root);
        expect(checkData.custom).toBe("yes");

        const server = await serve(config, source.root, join(scratch, `serve-${expectedVersion}.log`));
        try {
          const res = await fetch(`${server.origin}/`);
          expect(res.ok).toBe(true);
          const serveData = await res.json();
          expect(realpathSync(serveData.cwd)).toBe(realpathSync(source.root));
          expect(serveData.version).toBe(expectedVersion);
          expect(serveData.argSourceRoot).toBe(repo);
          expect(serveData.uiSourceRoot).toBe(repo);
          expect(serveData.climbSourceRoot).toBe(repo);
          expect(serveData.uiRoot).toBe(source.root);
          expect(serveData.climbRoot).toBe(source.root);
          expect(serveData.custom).toBe("yes");
        } finally {
          await server.stop();
        }
      } finally {
        source.dispose();
      }
    }
  });
});

describe("ui round and ui capture end-to-end source reuse", () => {
  test("ui round reuses clean HEAD checkout for checks and native capture while isolating non-HEAD baseline and dirty --rev HEAD", async () => {
    const { repo, git } = await initRepo("native-round-reuse-");
    const xdg = mkdtempSync(join(scratch, "native-round-xdg-"));
    const traceFile = join(xdg, "trace.jsonl");

    writeFileSync(join(repo, ".gitignore"), "target/\n");
    writeFileSync(join(repo, "ui-brief.md"), "# Native Brief\nCrisp local desktop UI.\n");
    writeFileSync(join(repo, "theme.json"), JSON.stringify({ bg: [40, 40, 46] }));
    writeFileSync(
      join(repo, "capture-native.js"),
      `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePng } from ${JSON.stringify(FILMSTRIP)};
const req = JSON.parse(readFileSync(process.env.UI_CLIMB_REQUEST, "utf8"));
const theme = JSON.parse(readFileSync(join(req.root, "theme.json"), "utf8"));
appendFileSync(process.env.TRACE_FILE, JSON.stringify({
  kind: "capture",
  cwd: process.cwd(),
  root: req.root,
  sourceRoot: req.sourceRoot,
  envRoot: process.env.UI_CLIMB_ROOT,
  envSourceRoot: process.env.UI_CLIMB_SOURCE_ROOT,
  hasCargoTarget: existsSync(join(req.root, "target", "debug", "kb-desktop-app")),
  bg: theme.bg,
}) + "\\n");
const data = new Uint8Array(120 * 80 * 4);
for (let i = 0; i < 120 * 80; i++) {
  data[i * 4] = theme.bg[0]; data[i * 4 + 1] = theme.bg[1]; data[i * 4 + 2] = theme.bg[2]; data[i * 4 + 3] = 255;
}
const png = encodePng({ width: 120, height: 80, data });
const shots = req.shots.map((shot) => {
  writeFileSync(shot.out, png);
  return { id: shot.id, file: shot.out, checks: { overflowX: false }, runtimeErrors: [] };
});
writeFileSync(process.env.UI_CLIMB_MANIFEST, JSON.stringify({ version: 1, shots }, null, 2));
`,
    );
    writeFileSync(
      join(repo, "ui-climb.json"),
      JSON.stringify(
        {
          version: 2,
          name: "native-reuse-app",
          brief: "ui-brief.md",
          root: ".",
          setup: [
            [
              "bun",
              "-e",
              `require("node:fs").appendFileSync(process.env.TRACE_FILE, JSON.stringify({ kind: "setup", cwd: process.cwd(), envRoot: process.env.UI_CLIMB_ROOT, envSourceRoot: process.env.UI_CLIMB_SOURCE_ROOT, cargoTarget: process.env.CARGO_TARGET_DIR }) + "\\n")`,
            ],
          ],
          checks: [
            [
              "bun",
              "-e",
              `require("node:fs").appendFileSync(process.env.TRACE_FILE, JSON.stringify({ kind: "check", cwd: process.cwd(), envRoot: process.env.UI_CLIMB_ROOT, envSourceRoot: process.env.UI_CLIMB_SOURCE_ROOT, cargoTarget: process.env.CARGO_TARGET_DIR }) + "\\n")`,
            ],
          ],
          capture: {
            command: ["bun", "capture-native.js", "--request", "{request}", "--manifest", "{manifest}"],
            env: { CARGO_TARGET_DIR: "/shared/cargo-target-cache" },
          },
          viewports: { desktop: { width: 1280, height: 800 } },
          screens: [{ id: "home", title: "Home", scene: "home", views: ["desktop-dark"] }],
          jobChecks: [{ id: "calm", screen: "all", assertion: "Calm native desktop layout." }],
          judge: { model: "gemini-4-neon", effort: "high" },
          budgetUsd: { call: 1, round: 5, run: 20 },
          baseline: "main",
        },
        null,
        2,
      ),
    );
    await git(["add", "."]);
    await git(["commit", "-m", "Baseline"]);

    // Branch off main and commit candidate change.
    await git(["checkout", "-b", "climb"]);
    writeFileSync(join(repo, "theme.json"), JSON.stringify({ bg: [24, 34, 48] }));
    await git(["add", "theme.json"]);
    await git(["commit", "-m", "Refine dark surface"]);

    // Populate ignored Cargo target/ artifact in the checkout.
    mkdirSync(join(repo, "target", "debug"), { recursive: true });
    writeFileSync(join(repo, "target", "debug", "kb-desktop-app"), "compiled-binary\n");

    const env = {
      ...process.env,
      TRACE_FILE: traceFile,
      XDG_DATA_HOME: xdg,
      CLAUDE_FACTORY_STATE: "",
      CLIMB_HUB_CONFIG: join(xdg, "no-climb-hub.json"),
      CLIMB_HUB_TARGET: "",
      CLIMB_HUB_URL: "",
      CLIMB_HUB_SYNC: "",
      CLAUDE_FACTORY_BIN: FAKE,
      FAKE_CLAUDE_MODE: "script",
      FAKE_CLAUDE_SCRIPT: FAKE_JUDGE,
      FAKE_UI_RUNS: join(xdg, "agent-factory", "ui", "native-reuse-app", "runs"),
      FAKE_CLAUDE_COST: "0.02",
    };
    const runUi = (args, extraEnv = {}) =>
      runProcess(["bun", CLI, "ui", ...args, "--config", join(repo, "ui-climb.json"), "--no-sync"], {
        cwd: repo,
        env: { ...env, ...extraEnv },
      });

    // 1. Clean HEAD ui round: baseline (non-HEAD main) extracts isolated; candidate checks + capture reuse repo directly!
    const roundRes = await runUi(["round", "-m", "refine dark surface"], {
      FAKE_UI_PLAN: JSON.stringify({ winner: "candidate" }),
    });
    expect(roundRes.code).toBe(0);
    expect(roundRes.stdout).toContain("Champion updated: round-1");

    const entries = readFileSync(traceFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(entries).toHaveLength(5);

    const [baselineSetup, baselineCap, candidateSetup, candidateCheck, candidateCap] = entries;
    // Baseline setup & capture (main != HEAD) run in isolated temp dir, while still receiving UI_CLIMB_SOURCE_ROOT and capture.env!
    expect(baselineSetup.kind).toBe("setup");
    expect(baselineSetup.cwd).toContain("claude-factory-ui-");
    expect(realpathSync(baselineSetup.envSourceRoot)).toBe(realpathSync(repo));
    expect(baselineSetup.cargoTarget).toBe("/shared/cargo-target-cache");

    expect(baselineCap.kind).toBe("capture");
    expect(baselineCap.root).not.toBe(repo);
    expect(baselineCap.root).not.toBe(realpathSync(repo));
    expect(existsSync(baselineCap.root)).toBe(false);
    expect(baselineCap.hasCargoTarget).toBe(false);
    expect(baselineCap.bg).toEqual([40, 40, 46]);

    // Candidate setup, checks + capture (clean HEAD) MUST run directly in repo with target/ intact and env exported.
    expect(candidateSetup.kind).toBe("setup");
    expect(realpathSync(candidateSetup.cwd)).toBe(realpathSync(repo));
    expect(realpathSync(candidateSetup.envSourceRoot)).toBe(realpathSync(repo));
    expect(candidateSetup.cargoTarget).toBe("/shared/cargo-target-cache");

    expect(candidateCheck.kind).toBe("check");
    expect(realpathSync(candidateCheck.cwd)).toBe(realpathSync(repo));
    expect(realpathSync(candidateCheck.envSourceRoot)).toBe(realpathSync(repo));
    expect(candidateCheck.cargoTarget).toBe("/shared/cargo-target-cache");

    expect(candidateCap.kind).toBe("capture");
    expect(realpathSync(candidateCap.cwd)).toBe(realpathSync(repo));
    expect(realpathSync(candidateCap.root)).toBe(realpathSync(repo));
    expect(candidateCap.root).toBe(candidateCap.sourceRoot);
    expect(candidateCap.envRoot).toBe(candidateCap.envSourceRoot);
    expect(candidateCap.hasCargoTarget).toBe(true);
    expect(candidateCap.bg).toEqual([24, 34, 48]);

    // Ignored Cargo build cache must survive the round intact.
    expect(existsSync(join(repo, "target", "debug", "kb-desktop-app"))).toBe(true);

    // 2. Dirty working tree + `ui capture --rev HEAD --checks`: extracts to /tmp while checks[] still gets UI_CLIMB_SOURCE_ROOT & capture.env!
    writeFileSync(join(repo, "theme.json"), JSON.stringify({ bg: [250, 0, 0] }));
    const revRes = await runUi(["capture", "--skip-baseline", "--rev", "HEAD", "--checks"]);
    expect(revRes.code).toBe(0);

    const allEntries = readFileSync(traceFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const [dirtyRevSetup, dirtyRevCheck, dirtyRevCap] = allEntries.slice(-3);
    expect(dirtyRevSetup.kind).toBe("setup");
    expect(dirtyRevSetup.cwd).toContain("claude-factory-ui-");
    expect(realpathSync(dirtyRevSetup.envSourceRoot)).toBe(realpathSync(repo));
    expect(dirtyRevSetup.cargoTarget).toBe("/shared/cargo-target-cache");
    expect(dirtyRevCheck.kind).toBe("check");
    expect(dirtyRevCheck.cwd).toContain("claude-factory-ui-");
    expect(realpathSync(dirtyRevCheck.envSourceRoot)).toBe(realpathSync(repo));
    expect(dirtyRevCheck.cargoTarget).toBe("/shared/cargo-target-cache");
    expect(dirtyRevCap.kind).toBe("capture");
    expect(dirtyRevCap.root).not.toBe(repo);
    expect(dirtyRevCap.root).not.toBe(realpathSync(repo));
    expect(existsSync(dirtyRevCap.root)).toBe(false);
    expect(dirtyRevCap.hasCargoTarget).toBe(false);
    expect(dirtyRevCap.bg).toEqual([24, 34, 48]);
  });
});
