import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPath, loadSetups, problems, REQUIRED, run } from "./cli.js";

let scratch;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "claude-factory-setups-"));
  spyOn(console, "log").mockImplementation(() => {});
  spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  console.log.mockRestore();
  console.error.mockRestore();
  rmSync(scratch, { recursive: true, force: true });
});

// Tracked top-level directories that no setup owns on purpose.
const UNOWNED = new Set([
  ".github", // CI workflows: friction with them goes to the `ci` setup, which covers it by phrase.
  "LICENSES", // License texts, not a tool an agent uses.
]);

// Components that no setup's path covers. A component is a tracked top-level directory, or
// a directory under agents/skills, since each skill there is its own setup. A top-level
// directory counts as covered when a covers path is it or lies inside it, because setups
// split agents/ and codex/ by part; a skill needs a covers path that is it or contains it.
function uncovered(tracked, setups) {
  const paths = setups.flatMap((entry) => entry.covers.filter(isPath)).map((entry) => entry.replace(/\/+$/, ""));
  const within = (path, dir) => path === dir || path.startsWith(`${dir}/`);
  const tops = new Set(tracked.filter((file) => file.includes("/")).map((file) => file.split("/")[0]));
  const skills = new Set(tracked.filter((file) => /^agents\/skills\/[^/]+\//.test(file)).map((file) => file.split("/").slice(0, 3).join("/")));
  return [
    ...[...tops].filter((dir) => !UNOWNED.has(dir) && !paths.some((path) => within(path, dir))),
    ...[...skills].filter((dir) => !paths.some((path) => within(dir, path))),
  ].sort();
}

const setup = (id, extra = {}) => ({ id, title: `The ${id}`, covers: ["a phrase with spaces"], owner: { repo: "github.com/o/r", board: "dotfiles" }, channel: "board", change: "A PR", verify: ["true"], ...extra });
const valid = () => ({ setup: REQUIRED.map((id) => setup(id)) });

describe("setups", () => {
  test("the real registry is valid, and --check exits 0 on it", async () => {
    expect(problems(Bun.TOML.parse(await Bun.file(join(import.meta.dir, "..", "..", "..", "setups.toml")).text()))).toEqual([]);
    expect(await run(["--check"])).toBe(0);
    const ids = loadSetups().map((entry) => entry.id);
    for (const id of REQUIRED) expect(ids).toContain(id);
    expect(loadSetups().find((entry) => entry.id === "storage").owner).toEqual({ repo: "github.com/syz51/vps", board: "vps", parent: "vps-44" });
    expect(loadSetups().find((entry) => entry.id === "skills")).toBeUndefined();
    console.log.mockClear();
    expect(await run([])).toBe(0);
    const listed = console.log.mock.calls.flat();
    expect(listed.find((line) => line.startsWith("factory "))).toContain("(dotfiles)");
    // CI friction goes to the board of the repository whose workflows or branch rules got in the way.
    expect(loadSetups().find((entry) => entry.id === "ci").owner).toEqual({ repo: "<project>", board: "<project>" });
    // In-repo skills route to the dotfiles board.
    expect(loadSetups().find((entry) => entry.id === "cheat-sheets")).toMatchObject({
      covers: expect.arrayContaining(["agents/skills/cheat-sheets"]),
      owner: { repo: "github.com/syz51/dotfiles", board: "dotfiles" },
      channel: "board",
      verify: expect.arrayContaining(["bun test agents/tests/cheatsheets.test.js"]),
    });
    // Research-factory CLIs route to research-factory; masters routes to its own repo and board.
    const rf = loadSetups().find((entry) => entry.id === "research-factory");
    expect(rf).toMatchObject({ owner: { board: "research-factory" }, channel: "board" });
    expect(rf.covers.filter(isPath)).toEqual([]);
    for (const tool of ["lab", "papers", "claimcheck", "prov", "ireval", "agentprof"])
      expect(rf.covers.join(" ")).toContain(tool);
    const masters = loadSetups().find((entry) => entry.id === "masters");
    expect(masters).toMatchObject({
      owner: { repo: "github.com/syz51/masters", board: "masters" },
      channel: "board",
    });
    expect(masters.covers.filter(isPath)).toEqual([]);
    const kbRag = loadSetups().find((entry) => entry.id === "kb-rag");
    expect(kbRag).toMatchObject({
      owner: { repo: "github.com/knowledge-base-rag/kb-rag", board: "kb-rag" },
      channel: "board",
      change: expect.stringContaining("knowledge-base-rag/kb-rag"),
    });
    expect(kbRag.covers.filter(isPath)).toEqual([]);
    const fleetHub = loadSetups().find((entry) => entry.id === "fleet-hub");
    expect(fleetHub).toMatchObject({
      owner: { repo: "github.com/syz51/fleet-hub", board: "fleet-hub" },
      channel: "board",
      change: expect.stringContaining("syz51/fleet-hub"),
    });
    expect(fleetHub.covers.filter(isPath)).toEqual([]);
  });

  test("every tracked top-level directory and agents/skills directory has a setup", () => {
    const root = join(import.meta.dir, "..", "..", "..");
    const listed = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root });
    expect(listed.exitCode).toBe(0);
    const tracked = listed.stdout.toString().split("\0").filter(Boolean);
    expect(tracked).toContain("agents/skills/work-stages/SKILL.md");
    expect(uncovered(tracked, loadSetups())).toEqual([]);
  });

  test("coverage: a new skill or top-level directory without a setup is reported", () => {
    const setups = [setup("factory", { covers: ["agents/factory", "a phrase"] }), setup("cheat", { covers: ["agents/skills/cheat-sheets/"] }), setup("whole", { covers: ["tool"] })];
    const tracked = ["README.md", ".github/workflows/ci.yml", "LICENSES/MIT.txt", "agents/factory/cli.js", "agents/skills/cheat-sheets/SKILL.md", "tool/a/b.sh"];
    expect(uncovered(tracked, setups)).toEqual([]);
    // A skill is not covered by a setup covering only a file inside it, nor by a sibling.
    setups.push(setup("part", { covers: ["agents/skills/new-skill/scripts"] }));
    expect(uncovered([...tracked, "agents/skills/new-skill/SKILL.md", "agents/skills/cheat-sheets-two/SKILL.md", "fresh/x"], setups))
      .toEqual(["agents/skills/cheat-sheets-two", "agents/skills/new-skill", "fresh"]);
    // A setup covering agents/skills covers every skill; files at the top level are not components.
    setups.push(setup("all", { covers: ["agents/skills"] }));
    expect(uncovered([...tracked, "agents/skills/new-skill/SKILL.md", "agents/skills/README.md"], setups)).toEqual([]);
  });

  test("--check exits 1 on a broken registry and names each problem", async () => {
    const file = join(scratch, "setups.toml");
    writeFileSync(file, `[[setup]]
id = "board"
title = "Board"
covers = ["missing/path"]
owner = { repo = "r", board = "agent-board" }
channel = "email"
change = "x"
verify = ["y"]
colour = "red"

[[setup]]
id = "board"
title = ""
covers = []
owner = { repo = "r", board = "Not A Board", parent = "vps" }
channel = "board"
change = "x"
verify = []

[[setup]]
id = "Bad Id"
title = "t"
covers = ["../outside"]
channel = "board"
change = "x"
verify = ["y"]
`);
    expect(await run(["--check", "--file", file])).toBe(1);
    const message = console.error.mock.calls.flat().join("\n");
    for (const expected of ["board: unknown field colour", "board: channel must be one of board, skill-notes", "board: covers path missing/path does not exist",
      "board: duplicate id", "board: title must be a non-empty string", "board: covers must be a non-empty list", "board: verify must be a non-empty list",
      "board: owner.board must be a board slug or <project>", "board: owner.parent must be a task id", "Bad Id: id must be 1-40 characters",
      "Bad Id: covers path ../outside must stay inside the repository", "Bad Id: owner must be a table", "missing required setup instructions"])
      expect(message).toContain(expected);
    writeFileSync(file, "not = [toml");
    expect(await run(["--check", "--file", file])).toBe(1);
  });

  test("paths in covers must exist; phrases are not checked", () => {
    mkdirSync(join(scratch, "tool"));
    const registry = valid();
    registry.setup[0].covers = ["tool", "anything at all, described"];
    expect(problems(registry, { root: scratch })).toEqual([]);
    registry.setup[0].covers.push("gone");
    expect(problems(registry, { root: scratch })).toEqual([`${REQUIRED[0]}: covers path gone does not exist`]);
    // A run reading the registry checks the schema only; whether paths exist is --check's.
    expect(problems(registry, { root: scratch, paths: false })).toEqual([]);
    const file = join(scratch, "setups.toml");
    writeFileSync(file, registry.setup.map((entry) => `[[setup]]\n${Object.entries(entry).map(([key, value]) => `${key} = ${JSON.stringify(value).replace(/"(\w+)":/g, "$1 = ").replace(/^\{/, "{ ").replace(/\}$/, " }")}`).join("\n")}\n`).join("\n"));
    expect(loadSetups(file, { root: scratch, paths: false })).toHaveLength(REQUIRED.length);
    expect(() => loadSetups(file, { root: scratch })).toThrow("covers path gone does not exist");
    expect([isPath("claude/factory"), isPath("the board server")]).toEqual([true, false]);
  });

  test("owners: <project>, skill-notes with or without a board, and phrase/local-path owner.repo are valid; ids are bounded", () => {
    const registry = valid();
    registry.setup.find((entry) => entry.id === "project").owner = { repo: "<project>", board: "<project>" };
    registry.setup.push(
      setup("a:b_c-1", { owner: { repo: "local masters repository (no git remote)", board: "research-factory" } }),
      setup("local-path", { owner: { repo: "~/Documents/project", board: "research-factory" } }),
      setup("custom-skill", { channel: "skill-notes", owner: { repo: "external-skills" } }),
      setup("skill-with-board", { channel: "skill-notes", owner: { repo: "github.com/o/skills", board: "dotfiles" } }),
      setup("x".repeat(41)),
    );
    expect(problems(registry)).toEqual([`${"x".repeat(41)}: id must be 1-40 characters of [a-z0-9:_-]`]);
    registry.setup.pop();
    registry.setup.find((entry) => entry.id === "custom-skill").owner = { repo: "external-skills", board: "Not A Board" };
    expect(problems(registry)).toEqual(["custom-skill: owner.board must be a board slug or <project>"]);
    registry.setup.find((entry) => entry.id === "custom-skill").owner = { repo: "external-skills" };
    registry.setup.find((entry) => entry.id === "other").owner = { repo: "r" };
    expect(problems(registry)).toEqual(["other: owner.board must be a board slug or <project>"]);
  });

  test("t3 setup is optional rather than REQUIRED while remaining valid when registered", () => {
    expect(REQUIRED).not.toContain("t3");
    const withoutT3 = valid();
    expect(withoutT3.setup.some((entry) => entry.id === "t3")).toBe(false);
    expect(problems(withoutT3)).toEqual([]);

    const withT3 = { setup: [...withoutT3.setup, setup("t3", { owner: { repo: "github.com/syz51/t3code", board: "t3code" } })] };
    expect(problems(withT3)).toEqual([]);

    const missingBoard = { setup: withoutT3.setup.filter((entry) => entry.id !== "board") };
    expect(problems(missingBoard)).toEqual(["missing required setup board"]);
  });
});
