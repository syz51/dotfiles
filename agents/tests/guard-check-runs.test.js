import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractSedFileOperands,
  findCheckRunCommandViolation,
  findCheckRunFileViolation,
  isGitRestoreStagedOnly,
  mightTouchCheckRuns,
  parseGitCleanArgs,
} from "../hooks/guard-check-runs.js";

const HOOK_SCRIPT = join(import.meta.dir, "..", "hooks", "guard-check-runs.js");
const tempDirs = [];

function makeTempDir(prefix = "guard-check-runs-test-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function runGitChecked(dir, args) {
  const res = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.status}): ${res.stderr}`);
  }
  return res.stdout.trim();
}

function createResearchProject(root, { runFiles = { "run-001.jsonl": '{"ok":true}\n' }, initGit = true } = {}) {
  const checksDir = join(root, ".research", "lab", "checks");
  mkdirSync(checksDir, { recursive: true });
  writeFileSync(join(root, "research.toml"), '[project]\nname = "test"\n');
  for (const [name, content] of Object.entries(runFiles)) {
    writeFileSync(join(checksDir, name), content);
  }
  if (initGit) {
    runGitChecked(root, ["init", "-q", "-b", "main"]);
    runGitChecked(root, ["add", "research.toml"]);
    runGitChecked(root, ["commit", "-q", "-m", "init"]);
  }
  return checksDir;
}

function createRepoWithOrigin({
  originRuns = { "synced.jsonl": '{"v":1}\n', "tracked.jsonl": '{"v":2}\n' },
  branch = "main",
  setOriginHead = true,
} = {}) {
  const base = makeTempDir("guard-check-runs-origin-");
  const bare = join(base, "origin.git");
  const seed = join(base, "seed");
  const work = join(base, "work");
  mkdirSync(bare, { recursive: true });
  mkdirSync(seed, { recursive: true });

  runGitChecked(bare, ["init", "--bare", "-q", "-b", branch]);
  runGitChecked(seed, ["init", "-q", "-b", branch]);
  writeFileSync(join(seed, "research.toml"), '[project]\nname = "test"\n');
  mkdirSync(join(seed, ".research", "lab", "checks"), { recursive: true });
  writeFileSync(join(seed, ".research", "lab", "checks", "tracked.jsonl"), originRuns["tracked.jsonl"] ?? '{"v":2}\n');
  runGitChecked(seed, ["add", "."]);
  runGitChecked(seed, ["commit", "-q", "-m", "initial"]);
  runGitChecked(seed, ["remote", "add", "origin", bare]);
  runGitChecked(seed, ["push", "-q", "-u", "origin", branch]);

  // Clone work checkout BEFORE adding synced.jsonl to origin (simulates shared main checkout
  // that already had untracked synced.jsonl when a worktree PR merged it to origin).
  runGitChecked(base, ["clone", "-q", bare, work]);
  if (!setOriginHead) {
    runGitChecked(work, ["remote", "set-head", "origin", "-d"]);
  }

  // Commit synced.jsonl on origin via seed and fetch in work (without pulling).
  for (const [name, content] of Object.entries(originRuns)) {
    writeFileSync(join(seed, ".research", "lab", "checks", name), content);
  }
  runGitChecked(seed, ["add", "."]);
  runGitChecked(seed, ["commit", "-q", "--allow-empty", "-m", "add origin check runs"]);
  runGitChecked(seed, ["push", "-q", "origin", branch]);
  runGitChecked(work, ["fetch", "-q", "origin"]);

  return { base, bare, work };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("guard-check-runs file write/edit protection", () => {
  test("blocks Antigravity and Claude file write/edit tools targeting .research/lab/checks/*", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    const opts = { tempRoots: [scratch], home: join(root, "home") };

    const targetRel = ".research/lab/checks/run-001.jsonl";
    const targetAbs = join(project, targetRel);
    for (const toolName of [
      "write_file",
      "write_to_file",
      "edit_file",
      "replace_file_content",
      "multi_replace_file_content",
      "sed_file",
      "Write",
      "Edit",
      "MultiEdit",
      "NotebookEdit",
    ]) {
      const hitRel = findCheckRunFileViolation({ toolName, filePath: targetRel, cwd: project }, opts);
      expect(hitRel, `${toolName} relative`).toContain(".research/lab/checks/");
      const hitAbs = findCheckRunFileViolation({ toolName, filePath: targetAbs, cwd: project }, opts);
      expect(hitAbs, `${toolName} absolute`).toContain(".research/lab/checks/");
    }

    // Normal repo files and other .research files remain editable
    expect(findCheckRunFileViolation({ toolName: "edit_file", filePath: "research.toml", cwd: project }, opts)).toBeUndefined();
    expect(findCheckRunFileViolation({ toolName: "write_file", filePath: ".research/notes.md", cwd: project }, opts)).toBeUndefined();
  });

  test("allows file writes inside scratch/$TMPDIR but refuses symlinks from scratch into a real project", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    const opts = { tempRoots: [scratch], home: join(root, "home") };

    // Real file under scratch/$TMPDIR is allowed
    const scratchRun = join(scratch, "copy", ".research", "lab", "checks", "run-001.jsonl");
    expect(findCheckRunFileViolation({ toolName: "write_file", filePath: scratchRun, cwd: scratch }, opts)).toBeUndefined();

    // Symlink under scratch pointing into real project is refused
    const linkDir = join(scratch, "link-to-proj");
    symlinkSync(project, linkDir);
    const viaLink = join(linkDir, ".research", "lab", "checks", "run-001.jsonl");
    expect(findCheckRunFileViolation({ toolName: "edit_file", filePath: viaLink, cwd: scratch }, opts)).toContain(
      "stored check run",
    );

    // Symlink inside real project's checks dir pointing into scratch is refused
    const evilLink = join(project, ".research", "lab", "checks", "evil.jsonl");
    symlinkSync(join(scratch, "target.jsonl"), evilLink);
    expect(findCheckRunFileViolation({ toolName: "write_file", filePath: evilLink, cwd: project }, opts)).toContain(
      "stored check run",
    );
  });

  test("respects CLAUDE_PROJECT_DIR even when the project lives under tempRoots", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    createResearchProject(project);
    const opts = {
      tempRoots: [root],
      env: { TMPDIR: root, CLAUDE_PROJECT_DIR: project },
      home: join(root, "home"),
    };

    // Inside CLAUDE_PROJECT_DIR: refused
    expect(
      findCheckRunFileViolation({ toolName: "edit_file", filePath: ".research/lab/checks/run-001.jsonl", cwd: project }, opts),
    ).toContain("stored check run");

    // Sibling scratch dir under TMPDIR outside CLAUDE_PROJECT_DIR: allowed
    const sibling = join(root, "scratch-copy", ".research", "lab", "checks", "run-001.jsonl");
    expect(findCheckRunFileViolation({ toolName: "write_file", filePath: sibling, cwd: root }, opts)).toBeUndefined();
  });
});

describe("guard-check-runs shell command protection", () => {
  test("refuses direct delete, move, truncate, in-place edit, overwrite, redirect, and git destructive commands", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    const opts = { tempRoots: [scratch], home: join(root, "home") };

    const deniedCommands = [
      "rm .research/lab/checks/run-001.jsonl",
      "rm -f .research/lab/checks/run-001.jsonl",
      "unlink .research/lab/checks/run-001.jsonl",
      "rmdir .research/lab/checks",
      "shred .research/lab/checks/run-001.jsonl",
      "truncate -s 0 .research/lab/checks/run-001.jsonl",
      "mv .research/lab/checks/run-001.jsonl /tmp/elsewhere.jsonl",
      "mv /tmp/fake.jsonl .research/lab/checks/run-001.jsonl",
      "mv .research/lab .research/lab.bak",
      "sed -i '' 's/true/false/' .research/lab/checks/run-001.jsonl",
      "sed -i.bak 's/true/false/' .research/lab/checks/run-001.jsonl",
      "perl -pi -e 's/true/false/' .research/lab/checks/run-001.jsonl",
      "cp /tmp/fake.jsonl .research/lab/checks/run-001.jsonl",
      "cp -t .research/lab/checks /tmp/fake.jsonl",
      "install /tmp/fake.jsonl .research/lab/checks/run-001.jsonl",
      "ln -sf /tmp/fake.jsonl .research/lab/checks/run-001.jsonl",
      "echo '{}' | tee .research/lab/checks/run-001.jsonl",
      "dd if=/dev/zero of=.research/lab/checks/run-001.jsonl count=1",
      "echo '{}' > .research/lab/checks/run-001.jsonl",
      "echo '{}' >> .research/lab/checks/run-001.jsonl",
      "echo '{}' >| .research/lab/checks/run-001.jsonl",
      "echo '{}' &>.research/lab/checks/run-001.jsonl",
      "cd .research/lab && echo '{}' > checks/run-001.jsonl",
      "bash -c 'echo x > .research/lab/checks/run-001.jsonl'",
      "rm -rf .research/lab/checks",
      "rm -rf .research/lab",
      "rm -rf .research",
      `rm -rf ${project}`,
      "rm -rf .research/lab/*",
      "git rm .research/lab/checks/run-001.jsonl",
      "git mv .research/lab/checks/run-001.jsonl /tmp/out.jsonl",
      "git checkout -- .research/lab/checks/run-001.jsonl",
      "git restore .research/lab/checks/run-001.jsonl",
      "git restore --staged --worktree .research/lab/checks/run-001.jsonl",
      "git clean -fd",
      "git clean -fdx",
      "find .research/lab/checks -delete",
      "find . -name '*.jsonl' -delete",
      "find .research -exec rm -f {} +",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs rm -f",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs -I{} rm -f {}",
    ];

    for (const cmd of deniedCommands) {
      const hit = findCheckRunCommandViolation(cmd, project, opts);
      expect(hit, `expected deny for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }
  });

  test("allows read-only commands, staging, dry-run clean, restore --staged, unrelated deletes, and safe find filters", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    writeFileSync(join(project, "temp.log"), "hi\n");
    const opts = { tempRoots: [scratch], home: join(root, "home") };

    const allowedCommands = [
      "cat .research/lab/checks/run-001.jsonl",
      "wc -l .research/lab/checks/run-001.jsonl",
      "cp .research/lab/checks/run-001.jsonl /tmp/backup.jsonl",
      "git status",
      "git add .research/lab/checks/run-001.jsonl",
      "git restore --staged .research/lab/checks/run-001.jsonl",
      "git restore -S .research/lab/checks/run-001.jsonl",
      "git clean -nd",
      "git clean --dry-run -fdx",
      "git checkout main",
      "git checkout -- research.toml",
      "rm temp.log",
      "rm -rf dist",
      "find . -name '*.tmp' -delete",
      "find . -type d -delete",
      "sed 's/true/false/' .research/lab/checks/run-001.jsonl",
      "perl -pe 's/true/false/' .research/lab/checks/run-001.jsonl",
      "echo 'note > .research/lab/checks/run-001.jsonl'",
      "git clean -fd dist",
    ];

    for (const cmd of allowedCommands) {
      expect(findCheckRunCommandViolation(cmd, project, opts), `expected allow for: ${cmd}`).toBeUndefined();
    }
  });

  test("restricts find -type d bypass to pure -delete and blocks destructive -exec, disjunction, negation, and reordering (dotfiles-1136)", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    const scratchCopy = join(scratch, "copy");
    createResearchProject(scratchCopy);
    const opts = {
      tempRoots: [scratch],
      home: join(root, "home"),
      env: { CLAUDE_PROJECT_DIR: project, TMPDIR: scratch },
    };

    const deniedFindCommands = [
      "find . -type d -exec rm -rf {} +",
      "find . -type d -exec rm -rf {} \\;",
      "find . -type d -exec /bin/rm -rf {} +",
      "find . -type d -execdir rm -rf {} \\;",
      "find . -type d -ok rm -rf {} \\;",
      "find . -type d -okdir rm -rf {} \\;",
      "find . -type d -exec mv {} /tmp/elsewhere \\;",
      "find . -type d -delete -exec rm -rf {} +",
      "find . -type d -name '.research' -exec rm -rf {} +",
      "find . -type d -name 'checks' -exec rm -rf {} +",
      "find . -type d -path '*/.research' -exec rm -rf {} +",
      "find . -type d -o -name '*.jsonl' -delete",
      "find . -type d -or -name '*.jsonl' -delete",
      "find . \\( -type d -o -name '*.jsonl' \\) -delete",
      "find . -type d -o -delete",
      "find . -type d , -delete",
      "find . ! -type d -delete",
      "find . -not -type d -delete",
      "find . ! \\( -type d \\) -delete",
      "find . -type d -o ! -name '*.tmp' -delete",
      "find . ! -name '*.tmp' -delete",
      "find . -delete -type d",
      "find . -exec echo -type d \\; -delete",
      "find . \\( -type d -o -name '*.tmp' \\) -exec rm -rf {} +",
      "find . \\( -type f -o -type d \\) -delete",
      "find . -type d -name 'foo' -o -delete",
      "find . \\( -type d -exec rm -rf {} +",
      "find .research -type d -exec rm -rf {} +",
      "find .research/lab/checks -type d -exec rm -rf {} +",
      "find -L . -type d -exec rm -rf {} +",
      // Finding 1: bare `+` not preceded by `{}` does not terminate -exec/-execdir/-ok/-okdir
      "find . -exec echo + -type d \\; -delete",
      "find . -exec echo {} x + -type d \\; -delete",
      "find . -exec echo + -name '*.tmp' \\; -delete",
      "find . -execdir echo + -type d \\; -delete",
      "find . -ok echo + -type d \\; -delete",
      "find . -ok echo {} + -type d \\; -delete",
      "find . -ok echo {} + -delete",
      "find . -okdir echo {} + -type d \\; -delete",
      "find . -okdir echo {} + -delete",
      // Finding 2: GNU -f* primaries must not be misparsed as BSD -f<path>
      "find -false -o -delete",
      "find -follow -delete",
      // Finding 3: trailing slashes on start paths preserved in -path matching
      "find ./ -type d -path './' -exec rm -rf {} +",
      "find .research/ -type d -path '.research/' -exec rm -rf {} +",
      "find .research// -type d -path '.research//lab' -exec rm -rf {} +",
      "find .research// -path '.research//lab/checks/run-001.jsonl' -delete",
      "find .research/lab/checks/ -type d -path '.research/lab/checks/' -exec rm -rf {} +",
      // Review 2 finding 1: quoted literal `\;` does not terminate -exec/-execdir/-ok/-okdir
      "find . -exec echo '\\;' -type d \\; -delete",
      "find . -execdir echo '\\;' -type d \\; -delete",
      "find . -exec echo '\\;' -name '*.tmp' \\; -delete",
      'find . -exec echo "\\;" -type d \\; -delete',
      "find . -ok echo '\\;' -type d \\; -delete",
      // Review 2 finding 2: fnmatch(3) backslash escapes in -name/-iname/-path/-ipath/-wholename
      "find . -type d -name '\\.research' -exec rm -rf {} +",
      "find . -type d -path './\\.research' -exec rm -rf {} +",
      "find . -name 'run\\-001\\.jsonl' -delete",
      "find . -name '*.j\\sonl' -delete",
      "find . -iname '*\\.JSONL' -delete",
      "find . -path './\\.research/lab/checks/run-001\\.jsonl' -delete",
      "find . -ipath './\\.RESEARCH/*' -delete",
      "find . -type d -wholename './\\.research' -exec rm -rf {} +",
      "find . -name '[\\r]un-001.jsonl' -delete",
      "find . -name '[\\]r]un-001.jsonl' -delete",
      "find . -name '[\\!r]un-001.jsonl' -delete",
      "find . -name 'run[\\-]001.jsonl' -delete",
      "find . -name '[\\a-\\z]un-001.jsonl' -delete",
      "find . -name '[r\\]un-001.jsonl' -delete",
      'find . -name "$PAT" -delete',
      'find . -type d -name "$DIR" -exec rm -rf {} +',
      // Review 3 fix: BSD/GNU 1-arg primaries (-xattrname, -mnewer, -files0-from) consume their arg
      "find . -xattrname -exec -o -delete",
      "find . -xattrname -name -o -delete",
      "find . -xattrname -type -o -delete",
      "find . -mnewer -exec -o -delete",
      "find . -files0-from -exec -o -delete",
    ];

    for (const cmd of deniedFindCommands) {
      const hit = findCheckRunCommandViolation(cmd, project, opts);
      expect(hit, `expected deny for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    // Finding 2: repeated `-f <path>`, combined BSD short flags, and attached `-f<path>` from outside project
    const outsideDir = join(root, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const deniedOutsideFindCommands = [
      `find -f "${scratchCopy}" -f "${project}" -- -delete`,
      `find -f "${scratchCopy}" -L -f "${project}" -- -delete`,
      `find -f "${scratchCopy}" "${project}" -delete`,
      `find -Lx "${project}" -type d -exec rm -rf {} +`,
      `find -Lf "${project}" -- -type d -exec rm -rf {} +`,
      `find -f"${scratchCopy}" -f"${project}" -- -delete`,
      `find -Lf"${project}" -- -delete`,
      // Review 2 finding 1: quoted literal `\(`/`\!` (and bare `-`) are path arguments, not expression starts
      `find '\\(' "${project}" -delete`,
      `find '\\!' "${project}" -delete`,
      `find '\\(' "${project}" -type d -exec rm -rf {} +`,
      `find - "${project}" -delete`,
    ];

    for (const cmd of deniedOutsideFindCommands) {
      const hit = findCheckRunCommandViolation(cmd, outsideDir, opts);
      expect(hit, `expected deny from outsideDir for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    const allowedFindCommands = [
      "find . -type d -delete",
      "find . -type d -a -delete",
      "find . -type d -empty -delete",
      "find . -maxdepth 2 -type d -delete",
      "find . -xattrname com.apple.quarantine -type d -delete",
      "find . -type d -name 'dist' -exec rm -rf {} +",
      "find . -name '*.tmp' -delete",
      "find . -name '*.tmp' ! -name 'keep.tmp' -delete",
      "find . \\( -name '*.tmp' -o -name '*.bak' \\) -delete",
      "find . -type d -print",
      "find . -type d -exec ls -ld {} +",
      "find . -exec echo {} + -type d -delete",
      "find . -exec echo + {} + -type d -delete",
      "find . -exec echo '\\;' \\; -type d -delete",
      "find . -ok echo {} + -print",
      "find . -name '\\*.tmp' -delete",
      "find . -name '\\?.tmp' -delete",
      "find . -name '\\*run-001.jsonl' -delete",
      "find . -name 'run-001\\.tmp' -delete",
      "find . -name 'run[\\-]001.tmp' -delete",
      "find . -type d -name '\\.dist' -exec rm -rf {} +",
      `find "${scratchCopy}" -type d -exec rm -rf {} +`,
      `find "${scratchCopy}" -type d -o -name '*.jsonl' -delete`,
      `find -f "${scratchCopy}" -Lx -- -delete`,
    ];

    for (const cmd of allowedFindCommands) {
      expect(findCheckRunCommandViolation(cmd, project, opts), `expected allow for: ${cmd}`).toBeUndefined();
    }
    expect(
      findCheckRunCommandViolation(`find -Lx "${scratchCopy}" -type d -exec rm -rf {} +`, outsideDir, opts),
    ).toBeUndefined();
    expect(
      findCheckRunCommandViolation(`find -f "${scratchCopy}" -f "${project}" -- -type d -delete`, outsideDir, opts),
    ).toBeUndefined();
  });

  test("unwraps command wrappers and inline shells in find -exec/-execdir/-ok/-okdir checks (dotfiles-1141)", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    const scratchCopy = join(scratch, "copy");
    createResearchProject(scratchCopy);
    const opts = {
      tempRoots: [scratch],
      home: join(root, "home"),
      env: { CLAUDE_PROJECT_DIR: project, TMPDIR: scratch },
    };

    const deniedCommands = [
      // Core evidence cases from dotfiles-1141
      "find . -type d -exec env rm -rf {} +",
      "find . -type d -exec sudo rm -rf {} +",
      "find . -type d -exec command rm -rf {} +",
      "find . -type d -exec sh -c 'rm -rf \"$@\"' _ {} +",
      // Wrapper options, assignments, split-string, and chained wrappers
      "find . -type d -exec env -i FOO=bar /bin/rm -rf {} +",
      "find . -type d -exec env -u PATH -- rm -rf {} +",
      "find . -type d -exec env -S 'rm -rf' {} +",
      "find . -type d -exec env --split-string='sh -c \"rm -rf \\$@\" _' {} +",
      "find . -type d -exec env -a myrm rm -rf {} +",
      "find . -type d -exec env -ua rm -rf {} +",
      "find . -type d -exec env -Pa rm -rf {} +",
      "find . -type d -exec env -Ca rm -rf {} +",
      "find . -type d -exec env -aa rm -rf {} +",
      "find . -type d -exec env -a -u rm -rf {} +",
      "find . -type d -exec env -ia -u rm -rf {} +",
      "find . -type d -exec env --argv0 -u rm -rf {} +",
      "find . -type d -exec sudo -u root -- rm -rf {} +",
      "find . -type d -exec sudo --user root rm -rf {} +",
      "find . -type d -exec sudo --user root --group wheel -n rm -rf {} +",
      "find . -type d -exec sudo --prompt -u rm -rf {} +",
      "find . -type d -exec sudo --user -u rm -rf {} +",
      "find . -type d -exec command -p -- rm -rf {} +",
      "find . -type d -exec nice -n 10 rm -rf {} +",
      "find . -type d -exec nice --adjustment 10 rm -rf {} +",
      "find . -type d -exec nice --adjustment -n rm -rf {} +",
      "find . -type d -exec timeout 30 rm -rf {} +",
      "find . -type d -exec timeout -k 5 -s KILL 30 rm -rf {} +",
      "find . -type d -exec gtimeout 30 rm -rf {} +",
      "find . -type d -exec genv rm -rf {} +",
      "find . -type d -exec nohup rm -rf {} +",
      "find . -type d -exec doas -u root rm -rf {} +",
      "find . -type d -exec stdbuf -o0 rm -rf {} +",
      "find . -type d -exec stdbuf --output 0 rm -rf {} +",
      "find . -type d -exec stdbuf --output -i rm -rf {} +",
      "find . -type d -exec time --format '%e' rm -rf {} +",
      "find . -type d -exec time --format -o rm -rf {} +",
      "find . -type d -exec coreutils --coreutils-prog=env -u PATH rm -rf {} +",
      "find . -type d -exec ionice -c 3 rm -rf {} +",
      "find . -type d -exec setsid -w rm -rf {} +",
      "find . -type d -exec busybox rm -rf {} +",
      "find . -type d -exec busybox sh -c 'rm -rf \"$@\"' _ {} +",
      "find . -type d -exec env -u HOME sudo -u root nice -n 5 timeout 30 command rm -rf {} +",
      "find . -type d -exec grm -rf {} +",
      // Inline shells, shell flag variants, eval, pipelines, loops, and redirects
      "find . -type d -exec /bin/bash -lc 'rm -rf \"$1\"' _ {} \\;",
      "find . -type d -exec zsh -c 'unlink \"$1/lab/checks/run-001.jsonl\"' _ {} \\;",
      "find . -type d -exec dash -c 'mv \"$1\" /tmp/gone' _ {} \\;",
      "find . -type d -exec sh -c -- 'rm -rf \"$@\"' _ {} +",
      "find . -type d -exec sh -c -e 'rm -rf \"$@\"' _ {} +",
      "find . -type d -exec bash -euo pipefail -c 'rm -rf \"$@\"' _ {} +",
      "find . -type d -exec ash -c 'rm -rf \"$@\"' _ {} +",
      "find . -type d -exec fish -c 'rm -rf $argv' {} +",
      "find . -type d -exec fish -c 'echo ok' -c 'rm -rf $argv' {} +",
      "find . -type d -exec su root -c 'rm -rf \"$@\"' -- _ {} +",
      "find . -type d -exec runuser -u root -- rm -rf {} +",
      "find . -type d -exec sh -c 'for d in \"$@\"; do env rm -rf \"$d\"; done' _ {} +",
      "find . -type d -exec sh -c 'eval \"rm -rf \\\"\\$@\\\"\"' _ {} +",
      "find . -type d -exec sh -c 'printf \"%s\\n\" \"$@\" | xargs rm -rf' _ {} +",
      "find . -type d -exec sh -c 'echo x > \"$1/run-001.jsonl\"' _ {} \\;",
      "find . -name '*.jsonl' -exec sh -c ': > \"$1\"' _ {} \\;",
      "find . -type d -exec sh -c 'cd \"$1\" && echo x > run-001.jsonl' _ {} \\;",
      "find . -type d -execdir sh -c 'echo x > run-001.jsonl' \\;",
      // Other destructive verbs under find -exec / wrappers
      "find . -type d -exec env mv {} /tmp/gone \\;",
      "find . -name '*.jsonl' -exec sudo truncate -s 0 {} \\;",
      "find . -name '*.jsonl' -exec nice shred {} \\;",
      "find . -name '*.jsonl' -exec env sed -i '' 's/true/false/' {} +",
      "find . -name '*.jsonl' -exec env perl -pi -e 's/true/false/' {} +",
      "find . -name '*.jsonl' -exec cp /tmp/fake.jsonl {} \\;",
      "find . -name '*.jsonl' -exec sh -c 'cp /tmp/fake.jsonl \"$1\"' _ {} \\;",
      "find . -name '*.jsonl' -exec sh -c 'echo x | tee \"$1\"' _ {} \\;",
      "find . -name '*.jsonl' -exec dd if=/dev/zero of={} count=1 \\;",
      "find . -type d -exec git -C {} clean -fd \\;",
      "find . -name '*.jsonl' -exec git rm -f {} +",
      "find . -name '*.jsonl' -exec git restore {} +",
      "find . -name '*.jsonl' -exec git checkout -- {} +",
      "find . -type d -exec find {} -delete \\;",
      "find . -type d -exec sh -c 'find \"$1\" -delete' _ {} \\;",
      // All four find exec primaries: -exec, -execdir, -ok, -okdir
      "find . -type d -execdir env rm -rf {} +",
      "find . -type d -execdir sh -c 'rm -rf \"$@\"' _ {} +",
      "find . -type d -ok sudo rm -rf {} \\;",
      "find . -type d -ok command rm -rf {} \\;",
      "find . -type d -okdir timeout 10 sh -c 'rm -rf \"$1\"' _ {} \\;",
    ];

    for (const cmd of deniedCommands) {
      const hit = findCheckRunCommandViolation(cmd, project, opts);
      expect(hit, `expected deny for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    const allowedCommands = [
      // Benign wrapped and inline-shell -exec commands on protected projects
      "find . -type d -exec env ls -ld {} +",
      "find . -type d -exec env -ua ls -ld {} +",
      "find . -type d -exec env -a -u ls -ld {} +",
      "find . -type d -exec sudo stat {} \\;",
      "find . -type d -exec sudo --user root ls -ld {} +",
      "find . -type d -exec sudo --prompt -u ls -ld {} +",
      "find . -type d -exec command ls -ld {} +",
      "find . -type d -exec command -v rm \\;",
      "find . -type d -exec nice -n 10 ls -ld {} +",
      "find . -type d -exec timeout 10 ls -ld {} +",
      "find . -type d -exec gtimeout 10 ls -ld {} +",
      "find . -type d -exec ionice -c 3 ls -ld {} +",
      "find . -type d -exec busybox ls -ld {} +",
      "find . -type d -exec sh -c 'echo \"$@\"' _ {} +",
      "find . -type d -exec bash -euo pipefail -c 'ls -ld \"$1\" > /dev/null' _ {} \\;",
      "find . -type d -exec sh -c 'wc -l \"$1\" >> \"$TMPDIR/counts.txt\"' _ {} \\;",
      "find . -type d -exec sh -c 'cd \"$1\" && ls > /dev/null' _ {} \\;",
      "find . -type d -execdir sh -c 'ls > /dev/null' \\;",
      "find . -name '*.jsonl' -exec env sed 's/true/false/' {} +",
      "find . -name '*.jsonl' -exec env perl -ne 'print' {} +",
      "find . -name '*.jsonl' -exec cp {} /tmp/backup/ \\;",
      "find . -name '*.jsonl' -exec sh -c 'cp \"$1\" \"$TMPDIR/backup/\"' _ {} \\;",
      "find . -name '*.jsonl' -exec dd if={} of=/dev/null \\;",
      "find . -name '*.jsonl' -exec git add {} +",
      "find . -name '*.jsonl' -exec git restore --staged {} +",
      "find . -type d -exec git -C {} clean -nd \\;",
      "find . -type d -exec find {} -print \\;",
      // Safe non-matching directory filters
      "find . -type d -name 'dist' -exec env rm -rf {} +",
      "find . -type d -name 'dist' -exec sh -c 'rm -rf \"$@\"' _ {} +",
      // Scratch roots remain allowed even for wrapped/shell destructive commands
      `find "${scratchCopy}" -type d -exec env rm -rf {} +`,
      `find "${scratchCopy}" -type d -exec sudo rm -rf {} +`,
      `find "${scratchCopy}" -type d -exec command rm -rf {} +`,
      `find "${scratchCopy}" -type d -exec sh -c 'rm -rf "$@"' _ {} +`,
      `find "${scratchCopy}" -type d -execdir sh -c 'rm -rf "$1"' _ {} \\;`,
    ];

    for (const cmd of allowedCommands) {
      expect(findCheckRunCommandViolation(cmd, project, opts), `expected allow for: ${cmd}`).toBeUndefined();
    }
  });

  test("tracks shell keywords and pushd/popd before cd in extractOutputRedirects (dotfiles-1146)", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    const scratchCopy = join(scratch, "copy");
    createResearchProject(scratchCopy);
    const opts = {
      tempRoots: [scratch],
      home: join(root, "home"),
      env: { CLAUDE_PROJECT_DIR: project, TMPDIR: scratch, HOME: join(root, "home") },
    };

    const deniedCommands = [
      // Core evidence cases from dotfiles-1146
      "pushd .research/lab/checks && echo x > run-001.jsonl",
      'for d in .research/lab/checks; do cd "$d" && echo x > run-001.jsonl; done',
      "if cd .research/lab/checks; then echo x > run-001.jsonl; fi",
      `find . -type d -exec sh -c 'for d in "$@"; do cd "$d" && echo x > run-001.jsonl; done' _ {} +`,
      // pushd/popd flags, redirects, and directory-stack operations
      "pushd -- .research/lab/checks && echo x > run-001.jsonl",
      "pushd -P .research/lab/checks >/dev/null && echo x > run-001.jsonl",
      "pushd -q .research/lab/checks && echo x > run-001.jsonl",
      "pushd .research/lab/checks && pushd /tmp && popd && echo x > run-001.jsonl",
      "pushd .research/lab/checks && pushd /tmp && pushd && echo x > run-001.jsonl",
      "pushd .research/lab/checks && pushd /tmp && pushd +1 && echo x > run-001.jsonl",
      "pushd -n .research/lab/checks && pushd && echo x > run-001.jsonl",
      "cd .research/lab/checks && cd /tmp && cd - && echo x > run-001.jsonl",
      // Compound keywords and transparent builtins before cd / pushd
      "if true; then cd .research/lab/checks && echo x > run-001.jsonl; fi",
      "if false; then true; else cd .research/lab/checks && echo x > run-001.jsonl; fi",
      "if false; then true; elif cd .research/lab/checks; then echo x > run-001.jsonl; fi",
      "if false; then cd /tmp; else cd .research/lab/checks; fi; echo x > run-001.jsonl",
      "if cd .research/lab/checks; then true; else cd /tmp; fi; echo x > run-001.jsonl",
      "if false; then cd /tmp; fi && cd .research/lab/checks && echo x > run-001.jsonl",
      "while cd .research/lab/checks; do echo x > run-001.jsonl; break; done",
      "until ! cd .research/lab/checks; do echo x > run-001.jsonl; break; done",
      "{ cd .research/lab/checks && echo x > run-001.jsonl; }",
      "{ pushd .research/lab/checks >/dev/null && echo x > run-001.jsonl; }",
      "! cd .research/lab/checks || echo x > run-001.jsonl",
      "builtin cd .research/lab/checks && echo x > run-001.jsonl",
      "builtin pushd .research/lab/checks && echo x > run-001.jsonl",
      "command -p cd .research/lab/checks && echo x > run-001.jsonl",
      "CDPATH=.research/lab cd checks && echo x > run-001.jsonl",
      // Dynamic variable / loop cd and pushd targeting check runs
      'for d in .research/lab/checks; do pushd "$d" >/dev/null && echo x > run-001.jsonl; popd >/dev/null; done',
      'for d in .research/lab; do cd "$d" && echo x > checks/run-001.jsonl; done',
      'for d in .research/lab; do cd "$d/checks" && echo x > run-001.jsonl; done',
      'for d in .research; do cd "$d" && echo x > lab/checks/run-001.jsonl; done',
      'cd .research/lab && for d in checks; do cd "$d" && echo x > run-001.jsonl; done',
      'd=.research/lab/checks; cd "$d" && echo x > run-001.jsonl',
      'd=.research/lab; cd "$d" && cd checks && echo x > run-001.jsonl',
      // Nested inline shells, eval, and command substitutions after pushd / compound-keyword cd
      "pushd .research/lab/checks && sh -c 'echo x > run-001.jsonl'",
      "if cd .research/lab/checks; then sh -c 'echo x > run-001.jsonl'; fi",
      "if cd .research/lab/checks; then eval 'echo x > run-001.jsonl'; fi",
      `for d in .research/lab/checks; do cd "$d" && sh -c 'echo x > run-001.jsonl'; done`,
      "pushd .research/lab/checks && echo $(echo x > run-001.jsonl)",
      "pushd .research/lab/checks && (cd /tmp) && echo x > run-001.jsonl",
      "pushd .research/lab/checks && echo hi > >(cd /tmp; cat) && echo x > run-001.jsonl",
      "pushd .research/lab/checks && (cd /tmp) && sh -c 'echo x > run-001.jsonl'",
      "(cd .research/lab/checks; case x in a) echo x > run-001.jsonl ;; esac)",
      // Inside find -exec / -execdir / -ok / -okdir inline shells
      `find . -type d -exec sh -c 'for d in "$@"; do pushd "$d" >/dev/null && echo x > run-001.jsonl; popd >/dev/null; done' _ {} +`,
      `find . -type d -exec sh -c 'cd "$1" && (cd /tmp) && echo x > run-001.jsonl' _ {} \\;`,
      `find . -type d -exec sh -c 'if cd "$1"; then echo x > run-001.jsonl; fi' _ {} \\;`,
      `find . -type d -exec sh -c '{ cd "$1" && echo x > run-001.jsonl; }' _ {} \\;`,
      `find . -type d -exec sh -c 'while cd "$1"; do echo x > run-001.jsonl; break; done' _ {} \\;`,
      `find . -type d -exec sh -c 'pushd .research/lab/checks && echo x > run-001.jsonl' \\;`,
      `find . -type d -execdir sh -c 'cd /tmp && cd - && echo x > run-001.jsonl' \\;`,
      `find . -type d -execdir sh -c 'pushd /tmp && popd && echo x > run-001.jsonl' \\;`,
      `find . -type d -ok sh -c 'for d in "$@"; do cd "$d" && echo x > run-001.jsonl; done' _ {} \\;`,
      // Finding 1: process and command substitutions on cd/pushd do not corrupt cmdTokens or atKeywordPos
      "pushd .research/lab/checks > >(cat) && echo x > run-001.jsonl",
      "cd .research/lab/checks 2> >(cat) && echo x > run-001.jsonl",
      "pushd .research/lab/checks &> >(cat) && echo x > run-001.jsonl",
      "if cd .research/lab/checks > >(cat); then echo x > run-001.jsonl; fi",
      'for d in .research/lab/checks; do cd "$d" > >(cat) && echo x > run-001.jsonl; done',
      `find . -type d -exec sh -c 'for d in "$@"; do cd "$d" > >(cat) && echo x > run-001.jsonl; done' _ {} +`,
      "cd < <(true) .research/lab/checks && echo x > run-001.jsonl",
      "cd < /dev/null .research/lab/checks && echo x > run-001.jsonl",
      "cd .research/lab/checks > >(cd /tmp; cat) && echo x > run-001.jsonl",
      "cd $(echo .research/lab/checks) && echo x > run-001.jsonl",
      "FOO=$(true) cd .research/lab/checks && echo x > run-001.jsonl",
      "cd .research/lab/checks && echo x > $(echo run-001.jsonl)",
      // Finding 2: pipelined (|, |&) and background (&) cd/pushd do not mutate outer dir
      'cd "$TMPDIR" | true; cd .research/lab/checks && echo x > run-001.jsonl',
      'cd "$TMPDIR" |& true; pushd .research/lab/checks && echo x > run-001.jsonl',
      'pushd "$TMPDIR" | true; pushd .research/lab/checks && echo x > run-001.jsonl',
      'cd "$TMPDIR" & cd .research/lab/checks && echo x > run-001.jsonl',
      `pushd "$TMPDIR" & pushd .research/lab/checks && sh -c 'echo x > run-001.jsonl'`,
      `cd "$TMPDIR" | true; cd .research/lab/checks && eval 'echo x > run-001.jsonl'`,
      'true | cd "$TMPDIR"; cd .research/lab/checks && echo x > run-001.jsonl',
      "true | cd .research/lab/checks; echo x > run-001.jsonl",
      'cd "$TMPDIR" && true & cd .research/lab/checks && echo x > run-001.jsonl',
      '{ cd "$TMPDIR"; } | true; cd .research/lab/checks && echo x > run-001.jsonl',
      'if true; then cd "$TMPDIR"; fi | true; cd .research/lab/checks && echo x > run-001.jsonl',
      'while cd "$TMPDIR"; do break; done | true; cd .research/lab/checks && echo x > run-001.jsonl',
      `{ pushd "$TMPDIR"; } & pushd .research/lab/checks && sh -c 'echo x > run-001.jsonl'`,
      // Finding 3 (from project root via .research/lab/checks steps)
      'for d in .research; do cd "$d" && cd lab && echo x > checks/run-001.jsonl; done',
      'cd .research && for d in lab/checks; do cd "$d" && echo x > run-001.jsonl; done',
      'cd .research && for d in lab; do cd "$d" && echo x > checks/run-001.jsonl; done',
    ];

    for (const cmd of deniedCommands) {
      const hit = findCheckRunCommandViolation(cmd, project, opts);
      expect(hit, `expected deny for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    // Running from inside `.research` and `.research/lab/checks` (Finding 3)
    const deniedFromResearch = [
      "pushd lab/checks && echo x > run-001.jsonl",
      'for d in lab/checks; do cd "$d" && echo x > run-001.jsonl; done',
      'for d in lab; do cd "$d" && echo x > checks/run-001.jsonl; done',
      'd=lab; cd "$d" && echo "$TMPDIR/copy/.research/lab/checks" > checks/run-001.jsonl',
      "printf 'lab/checks/run-001.jsonl\\n' | xargs rm -f",
    ];
    for (const cmd of deniedFromResearch) {
      const hit = findCheckRunCommandViolation(cmd, join(project, ".research"), opts);
      expect(hit, `expected deny from .research for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    expect(
      findCheckRunCommandViolation(
        'd=.; cd "$d" && echo "$TMPDIR/copy/.research/lab/checks" > run-001.jsonl',
        join(project, ".research", "lab", "checks"),
        opts,
      ),
    ).toContain("stored check run");
    expect(
      findCheckRunCommandViolation(
        'd=.; cd "$d" && echo "$TMPDIR/copy/.research/lab/checks" > checks/run-001.jsonl',
        join(project, ".research", "lab"),
        opts,
      ),
    ).toContain("stored check run");
    // Starting in scratch and cd'ing into the real project before a dynamic .research/lab loop
    expect(
      findCheckRunCommandViolation(
        `cd "${project}" && for d in .research/lab; do cd "$d" && echo x > checks/run-001.jsonl; done`,
        scratchCopy,
        opts,
      ),
    ).toContain("stored check run");
    expect(
      findCheckRunCommandViolation(
        `cd "${project}" && for d in .research; do cd "$d" && echo x > lab/checks/run-001.jsonl; done`,
        scratchCopy,
        opts,
      ),
    ).toContain("stored check run");

    const allowedCommands = [
      // Benign redirects after popd, bare cd, unrelated loops, and absolute safe destinations
      "pushd .research/lab/checks && cat run-001.jsonl && popd && echo ok > status.log",
      "pushd .research/lab/checks && echo ok > /dev/null && popd && echo ok > status.log",
      "(cd .research/lab/checks && cat run-001.jsonl) && echo ok > status.log",
      "cd .research/lab/checks && cd && echo ok > status.log",
      "cd .research/lab/checks | true; echo ok > status.log",
      "pushd .research/lab/checks & echo ok > status.log",
      'for d in src tests; do cd "$d" && echo ok > status.log; done',
      'for d in .research/lab/checks; do cd "$d" && echo ok > /dev/null; done',
      'for d in .research/lab/checks; do cd "$d" && echo ok > "$TMPDIR/out.txt"; done',
      "if cd .research/lab/checks; then echo ok > /dev/null; fi",
      "if [ -d .research/lab/checks ]; then cat .research/lab/checks/run-001.jsonl; else echo ok > status.log; fi",
      "command -v cd && echo ok > status.log",
      `find . -type d -exec sh -c 'for d in "$@"; do cd "$d" && echo ok > /dev/null; done' _ {} +`,
      `find . -type d -exec sh -c 'for d in "$@"; do cd "$d" && echo ok > "$TMPDIR/out.txt"; done' _ {} +`,
      `find . -type d -exec sh -c 'if cd "$1"; then ls > /dev/null; fi' _ {} \\;`,
      `find . -type d -exec sh -c 'pushd "$1" >/dev/null && ls > /dev/null && popd >/dev/null' _ {} \\;`,
      // Scratch roots remain allowed for pushd, compound-keyword cd, process substitutions, pipelines, and find -exec loops
      `pushd "${scratchCopy}/.research/lab/checks" && echo x > run-001.jsonl`,
      'pushd "$TMPDIR/copy/.research/lab/checks" > >(cat) && echo x > run-001.jsonl',
      'pushd "$TMPDIR/copy/.research/lab/checks" && echo x > run-001.jsonl',
      `for d in "${scratchCopy}/.research/lab/checks"; do cd "$d" && echo x > run-001.jsonl; done`,
      'for d in "$TMPDIR/copy/.research/lab/checks"; do cd "$d" && echo x > run-001.jsonl; done',
      'for d in "$TMPDIR/copy/.research/lab"; do cd "$d" && echo x > checks/run-001.jsonl; done',
      'for d in "$TMPDIR/copy/.research/lab"; do cd "$d/checks" && echo x > run-001.jsonl; done',
      'for d in "$TMPDIR/copy/.research"; do cd "$d" && cd lab && echo x > checks/run-001.jsonl; done',
      'd="$TMPDIR/copy/.research/lab/checks"; cd "$d" && echo x > run-001.jsonl',
      `if cd "${scratchCopy}/.research/lab/checks"; then echo x > run-001.jsonl; fi`,
      `find "${scratchCopy}" -type d -exec sh -c 'for d in "$@"; do cd "$d" && echo x > run-001.jsonl; done' _ {} +`,
    ];

    for (const cmd of allowedCommands) {
      expect(findCheckRunCommandViolation(cmd, project, opts), `expected allow for: ${cmd}`).toBeUndefined();
    }

    // Benign and scratch-cwd commands inside `.research`
    expect(
      findCheckRunCommandViolation('for d in notes; do cd "$d" && echo ok > out.log; done', join(project, ".research"), opts),
    ).toBeUndefined();
    expect(
      findCheckRunCommandViolation('for d in lab; do cd "$d" && echo ok > notes.md; done', join(project, ".research"), opts),
    ).toBeUndefined();
    expect(
      findCheckRunCommandViolation(
        'for d in lab/checks; do cd "$d" && echo x > run-001.jsonl; done',
        join(scratchCopy, ".research"),
        opts,
      ),
    ).toBeUndefined();
    expect(
      findCheckRunCommandViolation(
        'd=.; cd "$d" && echo "$TMPDIR/copy/.research/lab/checks" > run-001.jsonl',
        join(scratchCopy, ".research", "lab", "checks"),
        opts,
      ),
    ).toBeUndefined();
  });

  test("unwraps command wrappers (env -C, sudo -D, nice, timeout, etc.) before nested inline shells in extractOutputRedirects (dotfiles-1151)", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    const scratchCopy = join(scratch, "copy");
    createResearchProject(scratchCopy);
    const opts = {
      tempRoots: [scratch],
      home: join(root, "home"),
      env: { CLAUDE_PROJECT_DIR: project, TMPDIR: scratch, HOME: join(root, "home") },
    };

    const deniedCommands = [
      // Core evidence cases from dotfiles-1151
      "env -C .research/lab/checks sh -c 'echo x > run-001.jsonl'",
      "sudo -D .research/lab/checks sh -c 'echo x > run-001.jsonl'",
      // Long/attached/combined chdir flags and multiple -C/-D (last wins from wrapper start dir)
      "env --chdir .research/lab/checks sh -c 'echo x > run-001.jsonl'",
      "env --chdir=.research/lab/checks bash -c 'echo x > run-001.jsonl'",
      "env -iC .research/lab/checks sh -c 'echo x > run-001.jsonl'",
      "env -C.research/lab/checks sh -c 'echo x > run-001.jsonl'",
      "/usr/bin/env -C .research/lab/checks /bin/sh -c 'echo x > run-001.jsonl'",
      "\\env -C .research/lab/checks sh -c 'echo x > run-001.jsonl'",
      "env - /usr/bin/env -C .research/lab/checks sh -c 'echo x > run-001.jsonl'",
      "env -C /tmp -C .research/lab/checks sh -c 'echo x > run-001.jsonl'",
      "env -C .research/lab/checks -- sh -c 'echo x > run-001.jsonl'",
      "sudo --chdir .research/lab/checks sh -c 'echo x > run-001.jsonl'",
      "sudo --chdir=.research/lab/checks bash -lc 'echo x > run-001.jsonl'",
      "sudo -nD .research/lab/checks sh -c 'echo x > run-001.jsonl'",
      "sudo -D.research/lab/checks sh -c 'echo x > run-001.jsonl'",
      "sudo -C 3 -u root -D /tmp -D .research/lab/checks -- sh -c 'echo x > run-001.jsonl'",
      "sudo -C 3 sh -c 'echo x > .research/lab/checks/run-001.jsonl'",
      // Chained chdir and non-chdir wrappers, assignments, and env -S split-string
      "env -C .research/lab sudo -D checks sh -c 'echo x > run-001.jsonl'",
      "env -C .research/lab/checks -u PATH FOO=bar nice -n 10 timeout 30 bash -euo pipefail -c 'echo x > run-001.jsonl'",
      "FOO=1 env -C .research/lab/checks BAR=2 zsh -c 'echo x > run-001.jsonl'",
      "env -S 'sh -c \"echo x > .research/lab/checks/run-001.jsonl\"'",
      "env -iS '-C .research/lab/checks sh -c \"echo x > run-001.jsonl\"'",
      "env -C .research/lab/checks -S 'sh -c \"echo x > run-001.jsonl\"'",
      "env -S '-C .research/lab/checks sh -c \"echo x > run-001.jsonl\"'",
      "env -C /tmp -S '-C .research/lab/checks sh -c \"echo x > run-001.jsonl\"'",
      "env -C .research/lab -S 'env -C checks sh -c \"echo x > run-001.jsonl\"'",
      "env -S '-C .research/lab/checks sh -c' 'echo x > run-001.jsonl'",
      "env -a -C sh -c 'echo x > .research/lab/checks/run-001.jsonl'",
      "sudo -u -D sh -c 'echo x > .research/lab/checks/run-001.jsonl'",
      // Non-chdir wrappers around inline shells and eval
      "nice -n 10 sh -c 'echo x > .research/lab/checks/run-001.jsonl'",
      "nice -10 sh -c 'echo x > .research/lab/checks/run-001.jsonl'",
      "nice --adjustment -5 bash -c 'echo x > .research/lab/checks/run-001.jsonl'",
      "timeout 30 sh -c 'echo x > .research/lab/checks/run-001.jsonl'",
      "timeout -k 5 -s KILL 30s bash -c 'echo x > .research/lab/checks/run-001.jsonl'",
      "gtimeout 10 sh -c 'echo x > .research/lab/checks/run-001.jsonl'",
      "genv -C .research/lab/checks sh -c 'echo x > run-001.jsonl'",
      "nohup sh -c 'echo x > .research/lab/checks/run-001.jsonl'",
      "doas -u root sh -c 'echo x > .research/lab/checks/run-001.jsonl'",
      "stdbuf -o0 sh -c 'echo x > .research/lab/checks/run-001.jsonl'",
      "arch -arch arm64 sh -c 'echo x > .research/lab/checks/run-001.jsonl'",
      "arch -arm64e sh -c 'echo x > .research/lab/checks/run-001.jsonl'",
      "caffeinate -t 5 sh -c 'echo x > .research/lab/checks/run-001.jsonl'",
      "ionice -c 3 sh -c 'echo x > .research/lab/checks/run-001.jsonl'",
      "setsid sh -c 'echo x > .research/lab/checks/run-001.jsonl'",
      "busybox env -C .research/lab/checks sh -c 'echo x > run-001.jsonl'",
      "coreutils --coreutils-prog=env -C .research/lab/checks sh -c 'echo x > run-001.jsonl'",
      "watch 'echo x > .research/lab/checks/run-001.jsonl'",
      "watch -x env -C .research/lab/checks sh -c 'echo x > run-001.jsonl'",
      "su root -c 'echo x > .research/lab/checks/run-001.jsonl'",
      "runuser -u root -- env -C .research/lab/checks sh -c 'echo x > run-001.jsonl'",
      "flock /tmp/test.lock -c 'echo x > .research/lab/checks/run-001.jsonl'",
      "flock /tmp/test.lock env -C .research/lab/checks sh -c 'echo x > run-001.jsonl'",
      "env -C .research/lab/checks fish -c 'echo x > run-001.jsonl'",
      "env -C .research/lab/checks eval 'echo x > run-001.jsonl'",
      "nice -n 5 eval 'echo x > .research/lab/checks/run-001.jsonl'",
      // Heredoc and here-string into wrapped shell / sudo -s
      "env -C .research/lab/checks sh <<'EOF'\necho x > run-001.jsonl\nEOF",
      "sudo -D .research/lab/checks bash <<< 'echo x > run-001.jsonl'",
      "sudo -D .research/lab/checks -s <<'EOF'\necho x > run-001.jsonl\nEOF",
      // Combined with outer dir tracking (pushd/if/for) and dynamic wrapper chdir
      "pushd .research/lab && env -C checks sh -c 'echo x > run-001.jsonl'",
      "if cd .research/lab; then sudo -D checks sh -c 'echo x > run-001.jsonl'; fi",
      "if false; then cd /tmp; else cd .research/lab; fi; env -C checks sh -c 'echo x > run-001.jsonl'",
      'for d in .research/lab/checks; do env -C "$d" sh -c \'echo x > run-001.jsonl\'; done',
      'd=.research/lab/checks; sudo -D "$d" sh -c \'echo x > run-001.jsonl\'',
      'd=checks; env -C .research/lab env -C "$d" sh -c \'echo x > run-001.jsonl\'',
      "env -C .research/lab bash -c 'sudo -D checks sh -c \"echo x > run-001.jsonl\"'",
      // xargs and find -exec with chdir wrappers before inline shells
      "printf '.research/lab/checks\\n' | xargs -I{} env -C {} sh -c 'echo x > run-001.jsonl'",
      "find . -type d -exec env -C {} sh -c 'echo x > run-001.jsonl' \\;",
      "find . -type d -exec sudo -D {} sh -c 'echo x > run-001.jsonl' \\;",
      `find . -type d -exec sh -c 'env -C "$1" sh -c "echo x > run-001.jsonl"' _ {} \\;`,
    ];

    for (const cmd of deniedCommands) {
      const hit = findCheckRunCommandViolation(cmd, project, opts);
      expect(hit, `expected deny for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    const allowedCommands = [
      // Benign redirects inside wrapped inline shells
      "env -C .research/lab/checks sh -c 'echo ok > /dev/null'",
      'env -C .research/lab/checks sh -c \'echo ok > "$TMPDIR/out.txt"\'',
      "sudo -D .research/lab/checks sh -c 'echo ok > /dev/null'",
      "env -C .research/lab/checks bash -c 'cd /tmp && echo ok > run-001.jsonl'",
      "env -C .research/lab/checks bash -c 'env -C /tmp sh -c \"echo ok > run-001.jsonl\"'",
      // Last -C/-D wins when pointing outside protected checks dir
      "env -C .research/lab/checks -C /tmp sh -c 'echo ok > run-001.jsonl'",
      "env -C .research/lab/checks -S '-C /tmp sh -c \"echo ok > run-001.jsonl\"'",
      "sudo -D .research/lab/checks -D /tmp sh -c 'echo ok > run-001.jsonl'",
      // Wrapper chdir does not leak to outer redirects or subsequent commands
      "env -C .research/lab/checks echo ok > status.log",
      "env -C .research/lab/checks sh -c 'echo ok > /dev/null' && echo ok > status.log",
      "sudo -D .research/lab/checks sh -c 'echo ok > /dev/null' && echo ok > status.log",
      "cd .research/lab/checks && env -C ../../.. sh -c 'echo ok > status.log'",
      'cd .research/lab/checks && env -C "$TMPDIR/copy" sh -c \'echo ok > run-001.jsonl\'',
      // Lookup-only command -v and remote ssh commands stay allowed
      "command -v env -C .research/lab/checks sh -c 'echo x > run-001.jsonl'",
      "env -a -C sh -c 'echo ok > status.log'",
      "ssh remote-host \"env -C .research/lab/checks sh -c 'echo x > run-001.jsonl'\"",
      "find . -type d -exec env -C {} sh -c 'echo ok > /dev/null' \\;",
      // Scratch roots remain allowed for wrapped inline shells
      `env -C "${scratchCopy}/.research/lab/checks" sh -c 'echo x > run-001.jsonl'`,
      `sudo -D "${scratchCopy}/.research/lab/checks" sh -c 'echo x > run-001.jsonl'`,
      'env -C "$TMPDIR/copy/.research/lab/checks" sh -c \'echo x > run-001.jsonl\'',
      'sudo -D "$TMPDIR/copy/.research/lab/checks" sh -c \'echo x > run-001.jsonl\'',
      'for d in "$TMPDIR/copy/.research/lab/checks"; do env -C "$d" sh -c \'echo x > run-001.jsonl\'; done',
      'printf \'%s\\n\' "$TMPDIR/copy/.research/lab/checks" | xargs -I{} env -C {} sh -c \'echo x > run-001.jsonl\'',
      `find "${scratchCopy}" -type d -exec env -C {} sh -c 'echo x > run-001.jsonl' \\;`,
    ];

    for (const cmd of allowedCommands) {
      expect(findCheckRunCommandViolation(cmd, project, opts), `expected allow for: ${cmd}`).toBeUndefined();
    }
  });

  test("handles backticks, nested double-quoted substitutions, ANSI-C quotes, and backgrounded compound lists in extractOutputRedirects (dotfiles-1153)", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    const scratchCopy = join(scratch, "copy");
    createResearchProject(scratchCopy);
    const opts = {
      tempRoots: [scratch],
      home: join(root, "home"),
      env: { CLAUDE_PROJECT_DIR: project, TMPDIR: scratch, HOME: join(root, "home") },
    };

    const deniedCommands = [
      // Core evidence cases from dotfiles-1153
      "cd .research/lab/checks && echo `true; cd /tmp; true` && echo x > run-001.jsonl",
      'cd .research/lab/checks && echo "$(echo "; cd /tmp; ")" && echo x > run-001.jsonl',
      "cd .research/lab/checks && echo $'\\'; cd /tmp; ' \\' && echo x > run-001.jsonl",
      '{ cd "$TMPDIR"; } && true & cd .research/lab/checks && echo x > run-001.jsonl',
      // Backtick variations: inside double quotes, escaped nested backticks, redirects inside/targeting backticks
      'cd .research/lab/checks && echo "`true; cd /tmp; true`" && echo x > run-001.jsonl',
      'cd .research/lab/checks && echo "`echo "; cd /tmp; "`" && echo x > run-001.jsonl',
      "cd .research/lab/checks && echo `echo \\`cd /tmp\\`` && echo x > run-001.jsonl",
      "cd .research/lab/checks && echo `echo x > run-001.jsonl`",
      "cd `echo .research/lab/checks` && echo x > run-001.jsonl",
      "cd .research/lab/checks && echo x > `echo run-001.jsonl`",
      "cd .research/lab/checks && echo $(echo `true; cd /tmp; true`) && echo x > run-001.jsonl",
      // Nested double-quoted substitutions, parameter expansions, and arithmetic shifts
      'cd .research/lab/checks && echo "$(echo "$(echo "; cd /tmp; ")")" && echo x > run-001.jsonl',
      'cd .research/lab/checks && echo "$(echo ")"; cd /tmp)" && echo x > run-001.jsonl',
      'cd .research/lab/checks && echo "$(echo "x" > run-001.jsonl)"',
      'cd .research/lab/checks && echo "${foo:-"; cd /tmp; "}" && echo x > run-001.jsonl',
      "cd .research/lab/checks && echo ${foo:-; cd /tmp; } && echo x > run-001.jsonl",
      'cd "$(echo ".research/lab/checks")" && echo x > run-001.jsonl',
      'cd .research/lab/checks && echo x > "$(echo "run-001.jsonl")"',
      'cd .research/lab/checks && echo $(echo "$(echo "; cd /tmp; ")") && echo x > run-001.jsonl',
      "cd .research/lab/checks && echo $((1 << 2))\necho x > run-001.jsonl",
      "cd .research/lab/checks && echo $(( $(echo x > run-001.jsonl) + 1 ))",
      // ANSI-C quoting variations
      "cd .research/lab/checks && echo $'\\\\\\'; cd /tmp; ' \\' && echo x > run-001.jsonl",
      "cd .research/lab/checks && echo $'\\\\' && echo x > run-001.jsonl",
      "cd $'.research/lab/checks' && echo x > run-001.jsonl",
      "echo x > $'.research/lab/checks/run-001.jsonl'",
      "cd .research/lab/checks && echo $(echo $'\\'; cd /tmp; ' \\') && echo x > run-001.jsonl",
      // Compound blocks starting backgrounded &&/|| lists
      '{ cd "$TMPDIR"; } || true & cd .research/lab/checks && echo x > run-001.jsonl',
      'if true; then cd "$TMPDIR"; fi && true & cd .research/lab/checks && echo x > run-001.jsonl',
      'for x in 1; do cd "$TMPDIR"; done && true & cd .research/lab/checks && echo x > run-001.jsonl',
      'while cd "$TMPDIR"; do break; done && true & cd .research/lab/checks && echo x > run-001.jsonl',
      'case x in x) cd "$TMPDIR";; esac && true & cd .research/lab/checks && echo x > run-001.jsonl',
      '{ cd "$TMPDIR"; } && true && true & cd .research/lab/checks && echo x > run-001.jsonl',
      '{ { cd "$TMPDIR"; }; } && true & cd .research/lab/checks && echo x > run-001.jsonl',
      '{ cd "$TMPDIR"; } > /dev/null && true & cd .research/lab/checks && echo x > run-001.jsonl',
      '{ cd "$TMPDIR"; } > >(cat) && true & cd .research/lab/checks && echo x > run-001.jsonl',
      'true | { cd "$TMPDIR"; } && true & cd .research/lab/checks && echo x > run-001.jsonl',
      'cd .research/lab/checks; { cd "$TMPDIR"; } && true & echo x > run-001.jsonl',
      `{ pushd "$TMPDIR"; } && true & pushd .research/lab/checks && sh -c 'echo x > run-001.jsonl'`,
      "{ cd .research/lab/checks; } && echo x > run-001.jsonl &",
      "{ cd .research/lab/checks; } && true & echo x > run-001.jsonl",
      "cd .research/lab/checks && echo \"$(cat <<'EOF'\n\"\n)\nEOF\n; cd /tmp)\" && echo x > run-001.jsonl",
    ];

    for (const cmd of deniedCommands) {
      const hit = findCheckRunCommandViolation(cmd, project, opts);
      expect(hit, `expected deny for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    const allowedCommands = [
      // Benign commands where cd stays scoped to substitution, quote, or safe targets
      "echo `true; cd .research/lab/checks; true` && echo x > out.log",
      'echo "$(echo "; cd .research/lab/checks; ")" && echo x > out.log',
      "echo $'\\'; cd .research/lab/checks; ' \\' && echo x > out.log",
      '{ cd "$TMPDIR"; } && true & echo x > out.log',
      "{ cd .research/lab/checks; } && true & echo x > /dev/null",
      "if true; then cd .research/lab/checks; fi && true & echo x > /dev/null",
      "cd .research/lab/checks && echo `true` && echo x > /dev/null",
      'cd .research/lab/checks && echo "$(echo "hi")" && echo x > /dev/null',
      "cd .research/lab/checks && echo $'\\\\'; cd /tmp; echo x > run-001.jsonl",
      // Foreground compound list (not backgrounded) actually changes dir to scratch copy
      '{ cd "$TMPDIR/copy"; } && cd .research/lab/checks && echo x > run-001.jsonl',
      // Scratch-root commands remain allowed across all four forms
      'cd "$TMPDIR/copy/.research/lab/checks" && echo `true; cd /var; true` && echo x > run-001.jsonl',
      'cd "$TMPDIR/copy/.research/lab/checks" && echo "$(echo "; cd /var; ")" && echo x > run-001.jsonl',
      `cd "$TMPDIR/copy/.research/lab/checks" && echo $'\\'; cd /var; ' \\' && echo x > run-001.jsonl`,
      `{ cd "${project}"; } && true & cd "$TMPDIR/copy/.research/lab/checks" && echo x > run-001.jsonl`,
    ];

    for (const cmd of allowedCommands) {
      expect(findCheckRunCommandViolation(cmd, project, opts), `expected allow for: ${cmd}`).toBeUndefined();
    }
  });

  test("keeps prior candidate dir across conditional &&/|| and case branches for commands and redirects (dotfiles-1152)", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    const scratchCopy = join(scratch, "copy");
    createResearchProject(scratchCopy);
    const opts = {
      tempRoots: [scratch],
      home: join(root, "home"),
      env: { CLAUDE_PROJECT_DIR: project, TMPDIR: scratch, HOME: join(root, "home") },
    };

    const deniedCommands = [
      // Core evidence cases from dotfiles-1152 (both $TMPDIR and literal scratch path)
      'false && cd "$TMPDIR" || cd .research/lab/checks && rm run-001.jsonl',
      'false && cd "$TMPDIR" || cd .research/lab/checks && echo x > run-001.jsonl',
      'case x in a) cd "$TMPDIR" ;; esac; cd .research/lab/checks && rm run-001.jsonl',
      'case x in a) cd "$TMPDIR" ;; esac; cd .research/lab/checks && echo x > run-001.jsonl',
      `false && cd "${scratch}" || cd .research/lab/checks && rm run-001.jsonl`,
      `false && cd "${scratch}" || cd .research/lab/checks && echo x > run-001.jsonl`,
      `case x in a) cd "${scratch}" ;; esac; cd .research/lab/checks && rm run-001.jsonl`,
      `case x in a) cd "${scratch}" ;; esac; cd .research/lab/checks && echo x > run-001.jsonl`,
      // Conditional &&/|| chains across rm, redirects, pushd/popd, negation, brace groups, and nested shells
      'false && cd "$TMPDIR"; cd .research/lab/checks && rm run-001.jsonl',
      'false && cd "$TMPDIR"; cd .research/lab/checks && echo x > run-001.jsonl',
      'true || cd "$TMPDIR"; cd .research/lab/checks && rm run-001.jsonl',
      'true || cd "$TMPDIR"; cd .research/lab/checks && echo x > run-001.jsonl',
      'true || cd "$TMPDIR" && cd .research/lab/checks && rm run-001.jsonl',
      'true || cd "$TMPDIR" && cd .research/lab/checks && echo x > run-001.jsonl',
      'false && pushd "$TMPDIR" || pushd .research/lab/checks && rm run-001.jsonl',
      'false && pushd "$TMPDIR" || pushd .research/lab/checks && echo x > run-001.jsonl',
      "pushd .research/lab/checks && false && popd || rm run-001.jsonl",
      "pushd .research/lab/checks && false && popd || echo x > run-001.jsonl",
      "pushd .research/lab/checks && false && popd; rm run-001.jsonl",
      "pushd .research/lab/checks && false && popd; echo x > run-001.jsonl",
      'cd "$TMPDIR/nonexistent" || rm .research/lab/checks/run-001.jsonl',
      'cd "$TMPDIR/nonexistent" || echo x > .research/lab/checks/run-001.jsonl',
      'cd "$TMPDIR/nonexistent" && false || rm .research/lab/checks/run-001.jsonl',
      'cd "$TMPDIR/nonexistent" && false || echo x > .research/lab/checks/run-001.jsonl',
      '! cd "$TMPDIR/nonexistent" && rm .research/lab/checks/run-001.jsonl',
      '! cd "$TMPDIR/nonexistent" && echo x > .research/lab/checks/run-001.jsonl',
      'false && { cd "$TMPDIR"; } || cd .research/lab/checks && rm run-001.jsonl',
      'false && { cd "$TMPDIR"; } || cd .research/lab/checks && echo x > run-001.jsonl',
      `false && cd "$TMPDIR" || cd .research/lab/checks && sh -c 'echo x > run-001.jsonl'`,
      `false && cd "$TMPDIR" || cd .research/lab/checks && eval 'echo x > run-001.jsonl'`,
      // Case arms: pushd/popd, sibling arm isolation, multiline, no-;;, quoted '*', fallthroughs, nested shells
      'case x in a) pushd "$TMPDIR" ;; esac; pushd .research/lab/checks && rm run-001.jsonl',
      'case x in a) pushd "$TMPDIR" ;; esac; pushd .research/lab/checks && echo x > run-001.jsonl',
      'case b in a) cd "$TMPDIR" ;; b) cd .research/lab/checks && rm run-001.jsonl ;; esac',
      'case b in a) cd "$TMPDIR" ;; b) cd .research/lab/checks && echo x > run-001.jsonl ;; esac',
      'case x in a) cd "$TMPDIR"\nesac; cd .research/lab/checks && rm run-001.jsonl',
      'case x in a) cd "$TMPDIR"\nesac; cd .research/lab/checks && echo x > run-001.jsonl',
      'case x in\n  a)\n    cd "$TMPDIR"\n    ;;\nesac\ncd .research/lab/checks && rm run-001.jsonl',
      'case x in\n  a)\n    cd "$TMPDIR"\n    ;;\nesac\ncd .research/lab/checks && echo x > run-001.jsonl',
      'case x\nin\n  a) cd "$TMPDIR" ;;\nesac\ncd .research/lab/checks && rm run-001.jsonl',
      'case x\nin\n  a) cd "$TMPDIR" ;;\nesac\ncd .research/lab/checks && echo x > run-001.jsonl',
      "case x in '*') cd \"$TMPDIR\" ;; esac; cd .research/lab/checks && rm run-001.jsonl",
      "case x in '*') cd \"$TMPDIR\" ;; esac; cd .research/lab/checks && echo x > run-001.jsonl",
      'case x in a) cd "$TMPDIR" ;; *) ;; esac; cd .research/lab/checks && rm run-001.jsonl',
      'case x in a) cd "$TMPDIR" ;; *) ;; esac; cd .research/lab/checks && echo x > run-001.jsonl',
      "case x in a) cd .research/lab/checks ;& b) rm run-001.jsonl ;; esac",
      "case x in a) cd .research/lab/checks ;& b) echo x > run-001.jsonl ;; esac",
      "case x in a) cd .research/lab/checks ;| b) true ;; c) rm run-001.jsonl ;; esac",
      "case x in a) cd .research/lab/checks ;| b) true ;; c) echo x > run-001.jsonl ;; esac",
      "case x in a) cd .research/lab/checks ;;& b) true ;; c) rm run-001.jsonl ;; esac",
      "case x in a) cd .research/lab/checks ;;& b) true ;; c) echo x > run-001.jsonl ;; esac",
      'case x in *) false && cd "$TMPDIR" ;; esac; cd .research/lab/checks && rm run-001.jsonl',
      'case x in *) false && cd "$TMPDIR" ;; esac; cd .research/lab/checks && echo x > run-001.jsonl',
      'false && case x in *) cd "$TMPDIR" ;; esac || cd .research/lab/checks && rm run-001.jsonl',
      'false && case x in *) cd "$TMPDIR" ;; esac || cd .research/lab/checks && echo x > run-001.jsonl',
      `case x in a) cd "$TMPDIR" ;; esac; cd .research/lab/checks && sh -c 'echo x > run-001.jsonl'`,
      "pushd .research/lab/checks; case x in a) popd ;; esac; rm run-001.jsonl",
      "pushd .research/lab/checks; case x in a) popd ;; esac; echo x > run-001.jsonl",
      'case x in *) cd "$TMPDIR" ;; esac > .research/lab/checks/run-001.jsonl',
      // Case subjects starting with unquoted $(...) / =(...) / <(...)
      "case $(echo x) in a) cd .research/lab/checks\nesac; rm run-001.jsonl",
      "case $(echo x) in a) cd .research/lab/checks\nesac; echo x > run-001.jsonl",
      "case $(echo x)y in a) cd .research/lab/checks\nesac; echo x > run-001.jsonl",
      'case $(echo x) in a) cd "$TMPDIR" ;; esac; cd .research/lab/checks && echo x > run-001.jsonl',
      "case =(echo x) in a) cd .research/lab/checks\nesac; echo x > run-001.jsonl",
      "case <(echo x) in a) cd .research/lab/checks\nesac; echo x > run-001.jsonl",
      // Compound-command failure paths across || and ! && keep pre-compound and pre-cd dirs
      `{ cd "${scratch}/nonexistent"; } || rm .research/lab/checks/run-001.jsonl`,
      '{ cd "$TMPDIR/nonexistent"; } || echo x > .research/lab/checks/run-001.jsonl',
      '{ cd .research/lab/checks; cd "$TMPDIR/nonexistent"; } || rm run-001.jsonl',
      '{ cd .research/lab/checks; cd "$TMPDIR/nonexistent"; } || echo x > run-001.jsonl',
      `! { cd "${scratch}/nonexistent"; } && rm .research/lab/checks/run-001.jsonl`,
      '! { cd "$TMPDIR/nonexistent"; } && echo x > .research/lab/checks/run-001.jsonl',
      `case x in *) cd "${scratch}/nonexistent" ;; esac || rm .research/lab/checks/run-001.jsonl`,
      'case x in *) cd "$TMPDIR/nonexistent" ;; esac || echo x > .research/lab/checks/run-001.jsonl',
      `! case x in *) cd "${scratch}/nonexistent" ;; esac && rm .research/lab/checks/run-001.jsonl`,
      '! case x in *) cd "$TMPDIR/nonexistent" ;; esac && echo x > .research/lab/checks/run-001.jsonl',
      'case x in *) cd .research/lab/checks; cd "$TMPDIR/nonexistent" ;; esac || rm run-001.jsonl',
      'case x in *) cd .research/lab/checks; cd "$TMPDIR/nonexistent" ;; esac || echo x > run-001.jsonl',
      `{ cd "$TMPDIR/nonexistent"; } || sh -c 'echo x > .research/lab/checks/run-001.jsonl'`,
    ];

    for (const cmd of deniedCommands) {
      const hit = findCheckRunCommandViolation(cmd, project, opts);
      expect(hit, `expected deny for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    const allowedCommands = [
      // Benign && chains where cd into scratch must have succeeded before rm/redirect runs
      `cd "${scratchCopy}" && cd .research/lab/checks && rm run-001.jsonl`,
      'cd "$TMPDIR/copy" && cd .research/lab/checks && echo x > run-001.jsonl',
      `test -d "${scratchCopy}" && cd "${scratchCopy}" && cd .research/lab/checks && rm run-001.jsonl`,
      'test -d "$TMPDIR/copy" && cd "$TMPDIR/copy" && cd .research/lab/checks && echo x > run-001.jsonl',
      `mkdir -p "${scratchCopy}" && cd "${scratchCopy}" && rm -rf .research/lab/checks`,
      'mkdir -p "$TMPDIR/copy" && cd "$TMPDIR/copy" && echo x > .research/lab/checks/run-001.jsonl',
      'if test -d "$TMPDIR/copy" && cd "$TMPDIR/copy"; then echo x > .research/lab/checks/run-001.jsonl; fi',
      `{ cd "${scratchCopy}"; } && rm .research/lab/checks/run-001.jsonl`,
      '{ cd "$TMPDIR/copy"; } && echo x > .research/lab/checks/run-001.jsonl',
      // Exhaustive wildcard case arms moving into scratch stay allowed (including $(...)/=(...) subjects)
      `case x in *) cd "${scratchCopy}" ;; esac; cd .research/lab/checks && rm run-001.jsonl`,
      `case x in *) cd "${scratchCopy}" ;; esac; rm -rf .research/lab/checks`,
      `case x in *) cd "${scratchCopy}" ;; esac && rm .research/lab/checks/run-001.jsonl`,
      'case x in *) cd "$TMPDIR/copy" ;; esac && echo x > .research/lab/checks/run-001.jsonl',
      'case x in *) cd "$TMPDIR/copy" ;; esac; cd .research/lab/checks && echo x > run-001.jsonl',
      `case $(echo x) in *) cd "${scratchCopy}" ;; esac; rm .research/lab/checks/run-001.jsonl`,
      'case $(echo x) in *) cd "$TMPDIR/copy" ;; esac; echo x > .research/lab/checks/run-001.jsonl',
      'case $(echo x)y in *) cd "$TMPDIR/copy" ;; esac; echo x > .research/lab/checks/run-001.jsonl',
      'case $(echo x)in in *) cd "$TMPDIR/copy" ;; esac; echo x > .research/lab/checks/run-001.jsonl',
      'case =(echo x) in *) cd "$TMPDIR/copy" ;; esac; echo x > .research/lab/checks/run-001.jsonl',
      `case "$x" in a) cd "${scratchCopy}" ;; *) cd "${scratchCopy}" ;; esac; rm -rf .research/lab/checks`,
      'case "$x" in a) cd "$TMPDIR/copy" ;; *) cd "$TMPDIR/copy" ;; esac; cd .research/lab/checks && echo x > run-001.jsonl',
      // Non-check-run targets after conditional &&/|| and case arms stay allowed
      'false && cd "$TMPDIR" || echo ok > status.log',
      'case x in a) cd "$TMPDIR" ;; esac; echo ok > status.log',
      "case x in a) cd .research/lab/checks ;; esac; echo ok > /dev/null",
    ];

    for (const cmd of allowedCommands) {
      expect(findCheckRunCommandViolation(cmd, project, opts), `expected allow for: ${cmd}`).toBeUndefined();
    }
  });

  test("keeps prior candidate dir across if/elif/else branches and zero-iteration while/until/for loops for commands and redirects (dotfiles-1158)", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    const scratchCopy = join(scratch, "copy");
    createResearchProject(scratchCopy);
    const opts = {
      tempRoots: [scratch],
      home: join(root, "home"),
      env: { CLAUDE_PROJECT_DIR: project, TMPDIR: scratch, HOME: join(root, "home") },
    };

    const deniedCommands = [
      // Core evidence cases from dotfiles-1158 (both $TMPDIR and literal scratch path)
      'if false; then cd "$TMPDIR"; fi; cd .research/lab/checks && rm run-001.jsonl',
      'if false; then cd "$TMPDIR"; fi; cd .research/lab/checks && echo x > run-001.jsonl',
      'while false; do cd "$TMPDIR"; done; cd .research/lab/checks && rm run-001.jsonl',
      'while false; do cd "$TMPDIR"; done; cd .research/lab/checks && echo x > run-001.jsonl',
      'until true; do cd "$TMPDIR"; done; cd .research/lab/checks && rm run-001.jsonl',
      'until true; do cd "$TMPDIR"; done; cd .research/lab/checks && echo x > run-001.jsonl',
      'for x in; do cd "$TMPDIR"; done; cd .research/lab/checks && rm run-001.jsonl',
      'for x in; do cd "$TMPDIR"; done; cd .research/lab/checks && echo x > run-001.jsonl',
      `if false; then cd "${scratch}"; fi; cd .research/lab/checks && rm run-001.jsonl`,
      `if false; then cd "${scratch}"; fi; cd .research/lab/checks && echo x > run-001.jsonl`,
      `while false; do cd "${scratch}"; done; cd .research/lab/checks && rm run-001.jsonl`,
      `while false; do cd "${scratch}"; done; cd .research/lab/checks && echo x > run-001.jsonl`,
      `until true; do cd "${scratch}"; done; cd .research/lab/checks && rm run-001.jsonl`,
      `until true; do cd "${scratch}"; done; cd .research/lab/checks && echo x > run-001.jsonl`,
      `for x in; do cd "${scratch}"; done; cd .research/lab/checks && rm run-001.jsonl`,
      `for x in; do cd "${scratch}"; done; cd .research/lab/checks && echo x > run-001.jsonl`,
      // && chaining after untaken if or zero-iteration loops (exit status 0 in POSIX shell)
      'if false; then cd "$TMPDIR"; fi && cd .research/lab/checks && rm run-001.jsonl',
      'if false; then cd "$TMPDIR"; fi && cd .research/lab/checks && echo x > run-001.jsonl',
      'while false; do cd "$TMPDIR"; done && cd .research/lab/checks && rm run-001.jsonl',
      'while false; do cd "$TMPDIR"; done && cd .research/lab/checks && echo x > run-001.jsonl',
      'until true; do cd "$TMPDIR"; done && cd .research/lab/checks && rm run-001.jsonl',
      'until true; do cd "$TMPDIR"; done && cd .research/lab/checks && echo x > run-001.jsonl',
      'for x in; do cd "$TMPDIR"; done && cd .research/lab/checks && rm run-001.jsonl',
      'for x in; do cd "$TMPDIR"; done && cd .research/lab/checks && echo x > run-001.jsonl',
      // elif, else isolation, multiline, arithmetic for, select, condition-exit cd, pushd/popd, and failure paths
      'if false; then cd "$TMPDIR"; elif false; then cd "$TMPDIR"; fi; cd .research/lab/checks && rm run-001.jsonl',
      'if false; then cd "$TMPDIR"; elif false; then cd "$TMPDIR"; fi; cd .research/lab/checks && echo x > run-001.jsonl',
      'if false; then cd "$TMPDIR"; elif true; then cd .research/lab/checks && rm run-001.jsonl; fi',
      'if false; then cd "$TMPDIR"; elif true; then cd .research/lab/checks && echo x > run-001.jsonl; fi',
      'if false; then cd "$TMPDIR"; else cd .research/lab/checks && rm run-001.jsonl; fi',
      'if false; then cd "$TMPDIR"; else cd .research/lab/checks && echo x > run-001.jsonl; fi',
      'if true; then cd "$TMPDIR"; else true; fi; cd .research/lab/checks && rm run-001.jsonl',
      'if true; then cd "$TMPDIR"; else true; fi; cd .research/lab/checks && echo x > run-001.jsonl',
      'if false\nthen\n  cd "$TMPDIR"\nfi\ncd .research/lab/checks && rm run-001.jsonl',
      'if false\nthen\n  cd "$TMPDIR"\nfi\ncd .research/lab/checks && echo x > run-001.jsonl',
      'while false\ndo\n  cd "$TMPDIR"\ndone\ncd .research/lab/checks && rm run-001.jsonl',
      'while false\ndo\n  cd "$TMPDIR"\ndone\ncd .research/lab/checks && echo x > run-001.jsonl',
      'for ((i=0; i<0; i++)); do cd "$TMPDIR"; done; cd .research/lab/checks && rm run-001.jsonl',
      'for ((i=0; i<0; i++)); do cd "$TMPDIR"; done; cd .research/lab/checks && echo x > run-001.jsonl',
      'select x in; do cd "$TMPDIR"; done; cd .research/lab/checks && rm run-001.jsonl',
      'select x in; do cd "$TMPDIR"; done; cd .research/lab/checks && echo x > run-001.jsonl',
      'if cd .research/lab/checks; false; then cd "$TMPDIR"; fi; rm run-001.jsonl',
      'if cd .research/lab/checks; false; then cd "$TMPDIR"; fi; echo x > run-001.jsonl',
      'while cd .research/lab/checks; false; do cd "$TMPDIR"; done; rm run-001.jsonl',
      'while cd .research/lab/checks; false; do cd "$TMPDIR"; done; echo x > run-001.jsonl',
      'until cd .research/lab/checks; true; do cd "$TMPDIR"; done; rm run-001.jsonl',
      'until cd .research/lab/checks; true; do cd "$TMPDIR"; done; echo x > run-001.jsonl',
      'if ! cd "$TMPDIR/nonexistent"; then rm .research/lab/checks/run-001.jsonl; fi',
      'if ! cd "$TMPDIR/nonexistent"; then echo x > .research/lab/checks/run-001.jsonl; fi',
      'if true; then cd "$TMPDIR/nonexistent"; else cd "$TMPDIR/nonexistent"; fi || rm .research/lab/checks/run-001.jsonl',
      'if true; then cd "$TMPDIR/nonexistent"; else cd "$TMPDIR/nonexistent"; fi || echo x > .research/lab/checks/run-001.jsonl',
      '! if true; then cd "$TMPDIR/nonexistent"; else cd "$TMPDIR/nonexistent"; fi && rm .research/lab/checks/run-001.jsonl',
      '! if true; then cd "$TMPDIR/nonexistent"; else cd "$TMPDIR/nonexistent"; fi && echo x > .research/lab/checks/run-001.jsonl',
      "pushd .research/lab/checks; if false; then popd; fi; rm run-001.jsonl",
      "pushd .research/lab/checks; if false; then popd; fi; echo x > run-001.jsonl",
      "pushd .research/lab/checks; while false; do popd; done; rm run-001.jsonl",
      "pushd .research/lab/checks; while false; do popd; done; echo x > run-001.jsonl",
      `if false; then cd "$TMPDIR"; fi; cd .research/lab/checks && sh -c 'echo x > run-001.jsonl'`,
      `while false; do cd "$TMPDIR"; done; cd .research/lab/checks && sh -c 'echo x > run-001.jsonl'`,
    ];

    for (const cmd of deniedCommands) {
      const hit = findCheckRunCommandViolation(cmd, project, opts);
      expect(hit, `expected deny for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    const allowedCommands = [
      // Exhaustive if/else and if/elif/else moving into scratch copy remain allowed
      `if true; then cd "${scratchCopy}"; else cd "${scratchCopy}"; fi; rm .research/lab/checks/run-001.jsonl`,
      'if true; then cd "$TMPDIR/copy"; else cd "$TMPDIR/copy"; fi; echo x > .research/lab/checks/run-001.jsonl',
      `if true; then cd "${scratchCopy}"; elif false; then cd "${scratchCopy}"; else cd "${scratchCopy}"; fi; rm .research/lab/checks/run-001.jsonl`,
      'if true; then cd "$TMPDIR/copy"; elif false; then cd "$TMPDIR/copy"; else cd "$TMPDIR/copy"; fi; echo x > .research/lab/checks/run-001.jsonl',
      // Succeeded condition cd into scratch copy inside then/do remains allowed
      `if test -d "${scratchCopy}" && cd "${scratchCopy}"; then rm .research/lab/checks/run-001.jsonl; fi`,
      'if test -d "$TMPDIR/copy" && cd "$TMPDIR/copy"; then echo x > .research/lab/checks/run-001.jsonl; fi',
      `while test -d "${scratchCopy}" && cd "${scratchCopy}"; do rm .research/lab/checks/run-001.jsonl; break; done`,
      'while test -d "$TMPDIR/copy" && cd "$TMPDIR/copy"; do echo x > .research/lab/checks/run-001.jsonl; break; done',
      `for x in a; do cd "${scratchCopy}" && rm .research/lab/checks/run-001.jsonl; done`,
      'for x in a; do cd "$TMPDIR/copy" && echo x > .research/lab/checks/run-001.jsonl; done',
      // Benign non-check-run targets after untaken if and zero-iteration loops remain allowed
      'if false; then cd "$TMPDIR"; fi; echo ok > status.log',
      'while false; do cd "$TMPDIR"; done; echo ok > status.log',
      'until true; do cd "$TMPDIR"; done; echo ok > status.log',
      'for x in; do cd "$TMPDIR"; done; echo ok > status.log',
      'if false; then cd "$TMPDIR"; fi; rm -f status.log',
      'while false; do cd "$TMPDIR"; done; rm -f status.log',
    ];

    for (const cmd of allowedCommands) {
      expect(findCheckRunCommandViolation(cmd, project, opts), `expected allow for: ${cmd}`).toBeUndefined();
    }
  });

  test("unescapes POSIX backtick substitution bodies to deny escaped double-quote and nested-backtick bypasses (dotfiles-1157)", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    const scratchCopy = join(scratch, "copy");
    createResearchProject(scratchCopy);
    const opts = {
      tempRoots: [scratch],
      home: join(root, "home"),
      env: { CLAUDE_PROJECT_DIR: project, TMPDIR: scratch, HOME: join(root, "home") },
    };

    const deniedCommands = [
      // Core evidence cases from dotfiles-1157
      'cd .research/lab/checks && echo "`echo \\"; cd /tmp; \\" && rm run-001.jsonl`"',
      'cd .research/lab/checks && echo "`echo \\"; cd /tmp; \\" && echo x > run-001.jsonl`"',
      // Doubly-nested double-quoted backticks
      'cd .research/lab/checks && echo "`echo \\"\\`echo \\\\\\"; cd /tmp; \\\\\\" && rm run-001.jsonl\\`\\"`"',
      'cd .research/lab/checks && echo "`echo \\"\\`echo \\\\\\"; cd /tmp; \\\\\\" && echo x > run-001.jsonl\\`\\"`"',
      // Escaped nested backticks and escaped $(...) inside backticks
      "cd .research/lab/checks && echo `echo \\`rm run-001.jsonl\\``",
      "cd .research/lab/checks && echo `echo \\`echo x > run-001.jsonl\\``",
      'cd .research/lab/checks && echo "`echo \\`rm run-001.jsonl\\``"',
      'cd .research/lab/checks && echo "`echo \\`echo x > run-001.jsonl\\``"',
      "cd .research/lab/checks && echo `echo \\$(rm run-001.jsonl)`",
      "cd .research/lab/checks && echo `echo \\$(echo x > run-001.jsonl)`",
      'cd .research/lab/checks && echo "`echo \\$(rm run-001.jsonl)`"',
      'cd .research/lab/checks && echo "`echo \\$(echo x > run-001.jsonl)`"',
      // Double-quoted parameter expansion containing escaped-quote backtick (zsh & bash dialects)
      'cd .research/lab/checks && echo "${UNSET:-`echo \\"; cd /tmp; \\" && rm run-001.jsonl`}"',
      'cd .research/lab/checks && echo "${UNSET:-`echo \\"; cd /tmp; \\" && echo x > run-001.jsonl`}"',
      'echo "${UNSET:-`echo \\"; cd .research/lab/checks; \\"; rm run-001.jsonl`}"',
      'echo "${UNSET:-`echo \\"; cd .research/lab/checks; \\"; echo x > run-001.jsonl`}"',
      'echo "${UNSET:-"`echo \\"; cd .research/lab/checks; \\"; rm run-001.jsonl`"}"',
      // Arithmetic expansion keeps \" literal in zsh, bash, and /bin/sh
      'echo "$(( `echo \\"; cd .research/lab/checks; \\"; rm run-001.jsonl; echo 1` + 0 ))"',
      'echo "$(( `echo \\"; cd .research/lab/checks; \\"; echo x > run-001.jsonl; echo 1` + 0 ))"',
      // Unquoted backtick keeps \" literal so inner cd into .research/lab/checks executes
      'echo `echo \\"; cd .research/lab/checks; \\" && rm run-001.jsonl`',
      'echo `echo \\"; cd .research/lab/checks; \\" && echo x > run-001.jsonl`',
    ];

    for (const cmd of deniedCommands) {
      const hit = findCheckRunCommandViolation(cmd, project, opts);
      expect(hit, `expected deny for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    const allowedCommands = [
      // Quoted cd inside double-quoted backtick does not enter .research/lab/checks
      'echo "`echo \\"; cd .research/lab/checks; \\" && rm out.log`"',
      'echo "`echo \\"; cd .research/lab/checks; \\" && echo x > out.log`"',
      // Escaped backslash + escaped quote lets inner cd /tmp run so later redirect stays outside checks
      'cd .research/lab/checks && echo "`echo \\\\\\"; cd /tmp; \\\\\\" && echo x > run-001.jsonl`"',
      // Scratch copies remain allowed
      'cd "$TMPDIR/copy/.research/lab/checks" && echo "`echo \\"; cd /var; \\" && rm run-001.jsonl`"',
      'cd "$TMPDIR/copy/.research/lab/checks" && echo "`echo \\"; cd /var; \\" && echo x > run-001.jsonl`"',
    ];

    for (const cmd of allowedCommands) {
      expect(findCheckRunCommandViolation(cmd, project, opts), `expected allow for: ${cmd}`).toBeUndefined();
    }
  });

  test("tracks backgrounded &&/|| list directory state across bash and zsh for commands (dotfiles-1156)", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    const scratchCopy = join(scratch, "copy");
    createResearchProject(scratchCopy);
    const opts = {
      tempRoots: [scratch],
      home: join(root, "home"),
      env: { CLAUDE_PROJECT_DIR: project, TMPDIR: scratch, HOME: join(root, "home") },
    };

    const deniedCommands = [
      // Core evidence cases from dotfiles-1156
      'cd "$TMPDIR" && true & cd .research/lab/checks && rm run-001.jsonl',
      '{ cd "$TMPDIR"; } && true & cd .research/lab/checks && rm run-001.jsonl',
      // Compound blocks (including wildcard case), || lists, nested braces, pipelines, and pushd/popd
      'cd "$TMPDIR" || true & cd .research/lab/checks && rm run-001.jsonl',
      '{ cd "$TMPDIR"; } || true & cd .research/lab/checks && rm run-001.jsonl',
      'if true; then cd "$TMPDIR"; fi && true & cd .research/lab/checks && rm run-001.jsonl',
      'for x in 1; do cd "$TMPDIR"; done && true & cd .research/lab/checks && rm run-001.jsonl',
      'while cd "$TMPDIR"; do break; done && true & cd .research/lab/checks && rm run-001.jsonl',
      'case x in x) cd "$TMPDIR";; esac && true & cd .research/lab/checks && rm run-001.jsonl',
      'case x in *) cd "$TMPDIR";; esac && true & cd .research/lab/checks && rm run-001.jsonl',
      '{ { cd "$TMPDIR"; }; } && true & cd .research/lab/checks && rm run-001.jsonl',
      'true | { cd "$TMPDIR"; } && true & cd .research/lab/checks && rm run-001.jsonl',
      'cd .research/lab/checks; { cd "$TMPDIR"; } && true & rm run-001.jsonl',
      'pushd "$TMPDIR" && true & popd && rm .research/lab/checks/run-001.jsonl',
      // Zsh outcome (earlier cd stays active after final command is backgrounded) remains denied
      "cd .research/lab/checks && true & rm run-001.jsonl",
      "{ cd .research/lab/checks; } && true & rm run-001.jsonl",
    ];

    for (const cmd of deniedCommands) {
      const hit = findCheckRunCommandViolation(cmd, project, opts);
      expect(hit, `expected deny for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    const allowedCommands = [
      // Benign targets after backgrounded &&/|| lists
      'cd "$TMPDIR" && true & rm out.log',
      '{ cd "$TMPDIR"; } && true & rm out.log',
      // Foreground cd into scratch copy actually moves away from the project
      `cd "${scratchCopy}" && cd .research/lab/checks && rm run-001.jsonl`,
      `{ cd "${scratchCopy}"; } && cd .research/lab/checks && rm run-001.jsonl`,
      // Explicit absolute cd into scratch copy after backgrounded list resets candidate dirs
      `{ cd "${project}"; } && true & cd "${scratchCopy}/.research/lab/checks" && rm run-001.jsonl`,
    ];

    for (const cmd of allowedCommands) {
      expect(findCheckRunCommandViolation(cmd, project, opts), `expected allow for: ${cmd}`).toBeUndefined();
    }
  });

  test("scans echo/printf scripts piped into bare and wrapped shells in extractOutputRedirects (dotfiles-1155)", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    const scratchCopy = join(scratch, "copy");
    createResearchProject(scratchCopy);
    const opts = {
      tempRoots: [scratch],
      home: join(root, "home"),
      env: { CLAUDE_PROJECT_DIR: project, TMPDIR: scratch, HOME: join(root, "home") },
    };

    const deniedCommands = [
      // Core evidence cases from dotfiles-1155
      'echo "echo x > .research/lab/checks/run-001.jsonl" | sh',
      'echo "echo x > run-001.jsonl" | env -C .research/lab/checks sh',
      // Bare shells, flags, /dev/stdin, |&, and source /dev/stdin
      'echo "echo x > .research/lab/checks/run-001.jsonl" | bash',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | /bin/sh -e',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | bash -euo pipefail',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | zsh -oerrexit',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | dash',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | fish',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | sh -s -- foo',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | sh -',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | sh /dev/stdin',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | bash /dev/fd/0',
      'echo "echo x > .research/lab/checks/run-001.jsonl" |& sh',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | source /dev/stdin',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | . /dev/stdin',
      // Wrapped receiving shells (env -C/--chdir/-S, sudo -D/--chdir/-s, nice, timeout, chroot, etc.)
      'echo "echo x > run-001.jsonl" | env --chdir=.research/lab/checks bash',
      'echo "echo x > run-001.jsonl" | env -iC .research/lab/checks /bin/sh -e',
      'echo "echo x > run-001.jsonl" | env -C /tmp -C .research/lab/checks sh',
      "echo 'echo x > run-001.jsonl' | env -S '-C .research/lab/checks sh'",
      'echo "echo x > run-001.jsonl" | sudo -D .research/lab/checks sh',
      'echo "echo x > run-001.jsonl" | sudo --chdir=.research/lab/checks bash -s',
      'echo "echo x > run-001.jsonl" | sudo -D .research/lab/checks -s',
      'echo "echo x > run-001.jsonl" | sudo -D /tmp -D .research/lab/checks sh',
      'echo "echo x > run-001.jsonl" | env -C .research/lab sudo -D checks sh',
      'echo "echo x > run-001.jsonl" | env -C .research/lab/checks nice -n 10 timeout 30 sh',
      'echo "echo x > run-001.jsonl" | genv -C .research/lab/checks sh',
      'echo "echo x > run-001.jsonl" | busybox env -C .research/lab/checks sh',
      'echo "echo x > run-001.jsonl" | chroot .research/lab/checks sh',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | nice -n 10 sh',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | timeout 10 bash',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | nohup sh',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | exec sh',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | su -',
      // Wrapped upstream echo/printf and echo options/escapes/dialect handling
      'env echo "echo x > .research/lab/checks/run-001.jsonl" | sh',
      '/bin/echo "echo x > .research/lab/checks/run-001.jsonl" | sh',
      'command echo "echo x > .research/lab/checks/run-001.jsonl" | sh',
      'builtin echo -n "echo x > run-001.jsonl" | env -C .research/lab/checks sh',
      "echo -e 'cd .research/lab/checks\\necho x > run-001.jsonl' | sh",
      "echo 'cd .research/lab/checks\\necho x > run-001.jsonl' | sh",
      "echo -e 'echo x \\076 .research/lab/checks/run-001.jsonl' | sh",
      "echo 'echo x \\\\> .research/lab/checks/run-001.jsonl' | sh",
      "echo -E 'echo x \\\\> .research/lab/checks/run-001.jsonl' | sh",
      'env -C /tmp echo "echo x > .research/lab/checks/run-001.jsonl" | sh',
      // printf variants: literal, format specifiers, format reuse, %b, %q, positional, --, escapes
      "printf 'echo x > .research/lab/checks/run-001.jsonl\\n' | sh",
      "printf 'echo x > run-001.jsonl\\n' | env -C .research/lab/checks sh",
      "printf 'echo x > run-001.jsonl\\n' | sudo -D .research/lab/checks bash",
      "printf '%s\\n' 'echo x > .research/lab/checks/run-001.jsonl' | sh",
      "printf 'echo x > %s\\n' .research/lab/checks/run-001.jsonl | sh",
      "printf 'cd %s && echo x > %s\\n' .research/lab/checks run-001.jsonl | sh",
      "printf '%s\\n' 'cd .research/lab/checks' 'echo x > run-001.jsonl' | sh",
      "printf 'echo x > %s\\n' out.log .research/lab/checks/run-001.jsonl | sh",
      "printf -- 'echo x > .research/lab/checks/run-001.jsonl\\n' | sh",
      "printf 'echo x > %b\\n' '.research/lab/checks/run-001.jsonl' | sh",
      "printf 'echo x > %q\\n' '.research/lab/checks/run-001.jsonl' | sh",
      "printf '%2$s > %1$s\\n' .research/lab/checks/run-001.jsonl 'echo x' | sh",
      "printf 'echo x \\076 .research/lab/checks/run-001.jsonl\\n' | sh",
      "printf 'echo x \\x3e .research/lab/checks/run-001.jsonl\\n' | sh",
      "printf 'echo x \\\\\\%s\\n' '> .research/lab/checks/run-001.jsonl' | sh",
      // Substitutions inside echo/printf arguments (both double-quoted and single-quoted)
      'echo "$(echo \'echo x > .research/lab/checks/run-001.jsonl\')" | sh',
      'echo "$(printf \'echo x > %s\\n\' .research/lab/checks/run-001.jsonl)" | sh',
      'echo "echo x > $(echo .research/lab/checks/run-001.jsonl)" | sh',
      "echo '$(echo x > .research/lab/checks/run-001.jsonl)' | sh",
      'echo "`echo \'echo x > .research/lab/checks/run-001.jsonl\'`" | sh',
      // Pass-through intermediate pipeline stages and heredoc/here-string piped via cat
      'echo "echo x > .research/lab/checks/run-001.jsonl" | cat | sh',
      'echo "echo x > run-001.jsonl" | tee /dev/null | env -C .research/lab/checks sh',
      "cat <<'EOF' | env -C .research/lab/checks sh\necho x > run-001.jsonl\nEOF",
      "cat <<< 'echo x > run-001.jsonl' | sudo -D .research/lab/checks bash",
      // Grouped / subshell / compound producers and downstream grouped / subshell shells
      "{ echo 'cd .research/lab/checks'; echo 'echo x > run-001.jsonl'; } | sh",
      "( echo 'cd .research/lab/checks'; echo 'echo x > run-001.jsonl' ) | bash",
      "{ echo -n 'echo x > '; echo '.research/lab/checks/run-001.jsonl'; } | sh",
      "( printf 'echo x > '; printf 'run-001.jsonl\\n' ) | env -C .research/lab/checks sh",
      "{ if true; then echo 'cd .research/lab/checks'; else echo 'cd /tmp'; fi; echo 'echo x > run-001.jsonl'; } | sh",
      "{ if false; then echo 'cd /tmp'; fi; echo 'echo x > run-001.jsonl'; } | env -C .research/lab/checks sh",
      "{ case x in a) echo 'cd /tmp' ;; esac; echo 'echo x > run-001.jsonl'; } | env -C .research/lab/checks sh",
      "{ for x in ; do echo 'cd /tmp'; done; echo 'echo x > run-001.jsonl'; } | env -C .research/lab/checks sh",
      "if true; then echo 'echo x > .research/lab/checks/run-001.jsonl'; fi | sh",
      "case x in a) echo 'echo x > .research/lab/checks/run-001.jsonl' ;; esac | sh",
      "case x in a) echo 'cd .research/lab/checks' ;& b) echo 'echo x > run-001.jsonl' ;; esac | sh",
      "for i in 1; do echo 'echo x > .research/lab/checks/run-001.jsonl'; done | sh",
      "echo 'echo x > run-001.jsonl' | ( cd .research/lab/checks && sh )",
      "echo 'echo x > run-001.jsonl' | { cd .research/lab/checks && bash; }",
      "echo 'cd .research/lab/checks' | { cat; echo 'echo x > run-001.jsonl'; } | sh",
      // Non-stdin fd here-strings/heredocs (3<<<, 3<<EOF) must not drop piped stdin (Finding 1)
      'echo "echo x > .research/lab/checks/run-001.jsonl" | sh 3<<< "echo ok"',
      "echo \"echo x > .research/lab/checks/run-001.jsonl\" | sh 3<<'EOF'\necho ok\nEOF",
      'echo "echo x > .research/lab/checks/run-001.jsonl" | cat 3<<< "echo ok" | sh',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | { cat 3<<< "echo ok"; } | sh',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | ( cat ) 3<<< "echo ok" | sh',
      '( echo "echo x > .research/lab/checks/run-001.jsonl" ) 3<<< "echo ok" | sh',
      'echo "echo x > run-001.jsonl" | env -C .research/lab/checks sh 3<<< "echo ok"',
      // Conditional &&/|| pipelines in piped groups, subshells, and <(...) must not mask redirects (Finding 2)
      '{ echo "cd .research/lab/checks" || echo "cd /tmp"; echo "echo x > run-001.jsonl"; } | sh',
      '{ echo "cd .research/lab/checks"; false && echo "cd /tmp"; echo "echo x > run-001.jsonl"; } | sh',
      '{ false && echo "cd /tmp"; echo "echo x > run-001.jsonl"; } | env -C .research/lab/checks sh',
      '( false && echo "cd /tmp"; echo "echo x > run-001.jsonl" ) | env -C .research/lab/checks sh',
      '{ false && echo "cd /d1"; false && echo "cd /d2"; false && echo "cd /d3"; false && echo "cd /d4"; false && echo "cd /d5"; echo "echo x > run-001.jsonl"; } | env -C .research/lab/checks sh',
      '{ echo "cd .research/lab/checks"; false && echo "cd /d1"; false && echo "cd /d2"; false && echo "cd /d3"; false && echo "cd /d4"; false && echo "cd /d5"; echo "echo x > run-001.jsonl"; } | sh',
      'env -C .research/lab/checks bash <(false && echo "cd /tmp"; echo "echo x > run-001.jsonl")',
      'env -C .research/lab/checks bash <(if false; then echo "cd /tmp"; fi; echo "echo x > run-001.jsonl")',
      'env -C .research/lab/checks sh < <(false && echo "cd /tmp"; echo "echo x > run-001.jsonl")',
      'env -C .research/lab/checks bash <(for x in; do echo "cd /tmp"; done; echo "echo x > run-001.jsonl")',
      'env -C .research/lab/checks bash <(case x in a) echo "cd /tmp" ;; esac; echo "echo x > run-001.jsonl")',
      'bash <(echo "cd .research/lab/checks" || echo "cd /tmp"; echo "echo x > run-001.jsonl")',
      'echo "$(false && echo "cd /tmp"; echo "echo x > run-001.jsonl")" | env -C .research/lab/checks sh',
      // Unicode escapes (\uXXXX / \UXXXXXXXX) in printf, printf %b, echo -e, and zsh default echo (Finding 3)
      'printf "echo x \\u003e .research/lab/checks/run-001.jsonl\\n" | sh',
      'printf "echo x \\U0000003e .research/lab/checks/run-001.jsonl\\n" | sh',
      'printf "echo x \\u3e .research/lab/checks/run-001.jsonl\\n" | sh',
      'printf "echo x \\U3e .research/lab/checks/run-001.jsonl\\n" | sh',
      'echo -e "echo x \\u003e .research/lab/checks/run-001.jsonl" | sh',
      'echo "echo x \\u003e .research/lab/checks/run-001.jsonl" | sh',
      'echo "echo x \\U0000003E run-001.jsonl" | env -C .research/lab/checks sh',
      'printf "%b\\n" "echo x \\u003e .research/lab/checks/run-001.jsonl" | sh',
      'printf "%b\\n" "echo x \\U0000003e run-001.jsonl" | sudo -D .research/lab/checks bash',
      'sh < <(printf "echo x \\u003e .research/lab/checks/run-001.jsonl\\n")',
      // printf %b octal without leading 0, precision truncation, %.0s cd decoys, positional repeat, numeric formatting (Finding 4)
      'printf "%b\\n" "echo x \\76 .research/lab/checks/run-001.jsonl" | sh',
      'printf "%b\\n" "echo x \\76 run-001.jsonl" | env -C .research/lab/checks sh',
      'printf "echo x > %.20s/run-001.jsonl\\n" ".research/lab/checks.bak" | sh',
      'printf "echo x > %.*s/run-001.jsonl\\n" 20 ".research/lab/checks.bak" | sh',
      'printf "%.0s\\necho x > run-001.jsonl\\n" "cd /tmp" | env -C .research/lab/checks sh',
      'printf "%.s\\necho x > run-001.jsonl\\n" "cd /tmp" | env -C .research/lab/checks sh',
      'printf "%1\\$s\\n" "echo ok" "echo x > .research/lab/checks/run-001.jsonl" | sh',
      'printf "echo x > .research/lab/checks/run-%03d.jsonl\\n" 1 | sh',
      // Process substitution script operands on shells and source/.
      "bash <(printf 'echo x > %s\\n' .research/lab/checks/run-001.jsonl)",
      "source <(echo 'echo x > .research/lab/checks/run-001.jsonl')",
      // Outer dir tracking + dynamic wrapper chdir + nested pipes + find -exec
      'cd .research/lab/checks && echo "echo x > run-001.jsonl" | sh',
      'pushd .research/lab && printf "echo x > run-001.jsonl\\n" | env -C checks sh',
      'for d in .research/lab/checks; do echo "echo x > run-001.jsonl" | env -C "$d" sh; done',
      'd=.research/lab/checks; printf "echo x > run-001.jsonl\\n" | sudo -D "$d" sh',
      'sh -c \'echo "echo x > run-001.jsonl" | env -C .research/lab/checks sh\'',
      'echo "echo \'echo x > run-001.jsonl\' | env -C .research/lab/checks sh" | sh',
      `find . -type d -exec sh -c 'echo "echo x > run-001.jsonl" | env -C "$1" sh' _ {} \\;`,
    ];

    for (const cmd of deniedCommands) {
      const hit = findCheckRunCommandViolation(cmd, project, opts);
      expect(hit, `expected deny for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    const allowedCommands = [
      // Benign redirects inside piped echo/printf scripts
      'echo "echo ok > /dev/null" | sh',
      'echo "echo ok > status.log" | sh',
      'echo "echo ok > /dev/null" | env -C .research/lab/checks sh',
      'echo "echo ok > /dev/null" | sudo -D .research/lab/checks bash',
      'printf "echo ok > %s\\n" "$TMPDIR/out.log" | env -C .research/lab/checks sh',
      "printf 'echo %s > /dev/null\\n' '.research/lab/checks/run-001.jsonl' | sh",
      // Last -C/-D moves outside protected checks dir
      'echo "echo x > run-001.jsonl" | env -C .research/lab/checks -C /tmp sh',
      'echo "echo x > run-001.jsonl" | sudo -D .research/lab/checks -D /tmp sh',
      'cd .research/lab/checks && echo "echo x > run-001.jsonl" | env -C /tmp sh',
      // Not piped into a stdin-reading shell
      'echo "echo x > .research/lab/checks/run-001.jsonl"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | grep run-001',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | wc -l',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | sh -c \'cat > /dev/null\'',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | bash script.sh',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | command -v sh',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | ssh remote-host sh',
      'echo "echo x > .research/lab/checks/run-001.jsonl"; sh -c \'echo ok > status.log\'',
      // Escaped/quoted redirect or printf -v / %q without redirect operator
      "echo 'echo x \\> .research/lab/checks/run-001.jsonl' | sh",
      "printf 'echo x \\\\> .research/lab/checks/run-001.jsonl\\n' | sh",
      "printf '%q\\n' 'echo x > .research/lab/checks/run-001.jsonl' | sh",
      "printf -v msg 'echo x > .research/lab/checks/run-001.jsonl' | sh",
      "printf -vmsg 'echo x > .research/lab/checks/run-001.jsonl' | sh",
      'printf "%b\\n" "echo ok \\76 /dev/null" | env -C .research/lab/checks sh',
      'printf "echo ok > %.9s\\n" "/dev/null/.research/lab/checks/run-001.jsonl" | sh',
      // Escaped/disabled/benign/invalid Unicode escapes and benign conditional/fd-redirect pipes
      'echo -E "echo x \\u003e .research/lab/checks/run-001.jsonl" | sh',
      "printf 'echo x \\\\u003e .research/lab/checks/run-001.jsonl\\n' | sh",
      'printf "echo ok \\u003e /dev/null\\n" | env -C .research/lab/checks sh',
      'printf "echo ok \\ud800 \\udfff \\U00110000 \\uZZZ > /dev/null\\n" | sh',
      'echo "echo ok > /dev/null" | sh 3<<< "echo ok"',
      '{ false && echo "cd .research/lab/checks"; echo "echo ok > /dev/null"; } | sh',
      'env -C .research/lab/checks bash <(false && echo "cd /tmp"; echo "echo ok > /dev/null")',
      // Scratch copies remain allowed (bare, wrapped, dynamic, and find -exec)
      `echo "echo x > ${scratchCopy}/.research/lab/checks/run-001.jsonl" | sh`,
      `echo "echo x > run-001.jsonl" | env -C "${scratchCopy}/.research/lab/checks" sh`,
      `printf "echo x > run-001.jsonl\\n" | sudo -D "${scratchCopy}/.research/lab/checks" bash`,
      'echo "echo x > run-001.jsonl" | env -C "$TMPDIR/copy/.research/lab/checks" sh',
      'printf "echo x > %s\\n" "$TMPDIR/copy/.research/lab/checks/run-001.jsonl" | sh',
      'for d in "$TMPDIR/copy/.research/lab/checks"; do echo "echo x > run-001.jsonl" | env -C "$d" sh; done',
      `find "${scratchCopy}" -type d -exec sh -c 'echo "echo x > run-001.jsonl" | env -C "$1" sh' _ {} \\;`,
      `find . -type d -exec sh -c 'echo "echo ok > /dev/null" | env -C "$1" sh' _ {} \\;`,
    ];

    for (const cmd of allowedCommands) {
      expect(findCheckRunCommandViolation(cmd, project, opts), `expected allow for: ${cmd}`).toBeUndefined();
    }
  });

  test("blocks git checkout pathspecs without -- while allowing branch switches (dotfiles-1133)", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    const scratchCopy = join(scratch, "copy");
    createResearchProject(scratchCopy);
    const opts = {
      tempRoots: [scratch],
      home: join(root, "home"),
      env: { CLAUDE_PROJECT_DIR: project, TMPDIR: scratch },
    };

    const deniedCheckoutCommands = [
      "git checkout .",
      "git checkout ./",
      "git checkout ./.research",
      "git checkout HEAD .",
      "git checkout HEAD .research",
      "git checkout HEAD .research/lab",
      "git checkout .research",
      "git checkout .research/lab",
      "git checkout .research research.toml",
      "git checkout .research/*",
      "git checkout -f .",
      "git checkout --ours .research",
      "git checkout -- .",
      "git checkout HEAD -- .research",
      "cd .research && git checkout .",
      "cd .research && git checkout ..",
      "cd .research && git checkout lab",
      "cd .research/lab && git checkout .",
      "cd .research/lab && git checkout ..",
      `git checkout "${project}"`,
    ];

    for (const cmd of deniedCheckoutCommands) {
      const hit = findCheckRunCommandViolation(cmd, project, opts);
      expect(hit, `expected deny for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    const allowedCheckoutCommands = [
      "git checkout main",
      "git checkout -b feat main",
      "git checkout -B feat main",
      "git checkout -fb feat main",
      "git checkout --orphan gh-pages",
      "git checkout --orphan=gh-pages main",
      "git checkout -",
      "git checkout -f main",
      "git checkout --detach HEAD",
      "git checkout -- research.toml",
      "git checkout main -- research.toml",
      "git checkout HEAD research.toml",
      `git -C "${scratchCopy}" checkout .`,
    ];

    for (const cmd of allowedCheckoutCommands) {
      expect(findCheckRunCommandViolation(cmd, project, opts), `expected allow for: ${cmd}`).toBeUndefined();
    }

    // Even if a nested subdir shares a branch name and holds runs, `-b`/`--orphan` start-points
    // and pre-`--` tree-ish operands stay allowed.
    createResearchProject(join(project, "main"), { initGit: false });
    expect(findCheckRunCommandViolation("git checkout -b feat main", project, opts)).toBeUndefined();
    expect(findCheckRunCommandViolation("git checkout --orphan gh-pages main", project, opts)).toBeUndefined();
    expect(findCheckRunCommandViolation("git checkout main -- research.toml", project, opts)).toBeUndefined();
  });

  test("blocks git restore -s<REF> containing uppercase S across direct and xargs forms while allowing staged-only restores (dotfiles-1135)", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    const opts = { tempRoots: [scratch], home: join(root, "home") };

    const deniedRestoreCommands = [
      "git restore -sSTABLE .research/lab/checks/run.jsonl",
      "git restore -sORIG_HEAD_S .research/lab/checks/run.jsonl",
      "git restore -qsSTABLE .research/lab/checks/run.jsonl",
      "git restore -sSTABLE .research/lab/checks/run-001.jsonl",
      "git restore -sORIG_HEAD_S .research/lab/checks/run-001.jsonl",
      "git restore -qsSTABLE .research/lab/checks/run-001.jsonl",
      "git restore -s -S .research/lab/checks/run-001.jsonl",
      "git restore -qs -S .research/lab/checks/run-001.jsonl",
      "git restore --source -S .research/lab/checks/run-001.jsonl",
      "git restore --conflict -S .research/lab/checks/run-001.jsonl",
      "git restore --pathspec-from-file -S .research/lab/checks/run-001.jsonl",
      "git restore -SWsSTABLE .research/lab/checks/run-001.jsonl",
      "git restore -qSW .research/lab/checks/run-001.jsonl",
      "git restore --staged --no-staged .research/lab/checks/run-001.jsonl",
      "git restore -- -S .research/lab/checks/run-001.jsonl",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs git restore -sSTABLE",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs git restore -sORIG_HEAD_S",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs git restore -qsSTABLE",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs git restore -s -S",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs git restore --source -S",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs git restore -S -qW",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs git restore -qSW",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs git restore --staged --no-staged",
    ];

    for (const cmd of deniedRestoreCommands) {
      const hit = findCheckRunCommandViolation(cmd, project, opts);
      expect(hit, `expected deny for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    const allowedRestoreCommands = [
      "git restore -S .research/lab/checks/run.jsonl",
      "git restore --staged .research/lab/checks/run.jsonl",
      "git restore -qS .research/lab/checks/run.jsonl",
      "git restore -s HEAD -S .research/lab/checks/run.jsonl",
      "git restore -sSTABLE -S .research/lab/checks/run-001.jsonl",
      "git restore -SsSTABLE .research/lab/checks/run-001.jsonl",
      "git restore --source=STABLE --staged .research/lab/checks/run-001.jsonl",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs git restore -S",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs git restore --staged",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs git restore -qS",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs git restore -s HEAD -S",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs git restore -SsSTABLE",
    ];

    for (const cmd of allowedRestoreCommands) {
      expect(findCheckRunCommandViolation(cmd, project, opts), `expected allow for: ${cmd}`).toBeUndefined();
    }

    expect(isGitRestoreStagedOnly(["-sSTABLE", "file"])).toBe(false);
    expect(isGitRestoreStagedOnly(["-qsSTABLE", "file"])).toBe(false);
    expect(isGitRestoreStagedOnly(["-s", "-S", "file"])).toBe(false);
    expect(isGitRestoreStagedOnly(["--source", "-S", "file"])).toBe(false);
    expect(isGitRestoreStagedOnly(["--", "-S", "file"])).toBe(false);
    expect(isGitRestoreStagedOnly(["-S", "file"])).toBe(true);
    expect(isGitRestoreStagedOnly(["-qS", "file"])).toBe(true);
    expect(isGitRestoreStagedOnly(["-s", "HEAD", "-S", "file"])).toBe(true);
  });

  test("does not skip leading dot-paths with slashes as BSD sed -i backup suffixes (dotfiles-1137)", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    mkdirSync(join(project, "sub"), { recursive: true });
    const opts = { tempRoots: [scratch], home: join(root, "home") };

    const deniedSedCommands = [
      "sed -i -e '1d' .research/lab/checks/run-001.jsonl other.txt",
      "sed -i -e '1d' ./.research/lab/checks/run-001.jsonl other.txt",
      "cd sub && sed -i -e '1d' ../.research/lab/checks/run-001.jsonl other.txt",
      "sed -I -e '1d' .research/lab/checks/run-001.jsonl other.txt",
      "sed -i -f script.sed .research/lab/checks/run-001.jsonl other.txt",
      "sed -i --expression='1d' .research/lab/checks/run-001.jsonl other.txt",
      "sed -i --file=script.sed ./.research/lab/checks/run-001.jsonl other.txt",
      "sed -e '1d' -i .research/lab/checks/run-001.jsonl other.txt",
      "sed -e '1d' -i ./.research/lab/checks/run-001.jsonl other.txt",
      "sed -i -e '1d' -- .research/lab/checks/run-001.jsonl other.txt",
      "sed -e '1d' -i.e .research/lab/checks/run-001.jsonl",
      "sed -e '1d' -i.f .research/lab/checks/run-001.jsonl",
      "cd .research/lab/checks && sed -i -e '1d' .run-001.jsonl other.txt",
      "cd .research/lab/checks && sed -e '1d' -i .run-001.jsonl other.txt",
    ];

    for (const cmd of deniedSedCommands) {
      const hit = findCheckRunCommandViolation(cmd, project, opts);
      expect(hit, `expected deny for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    const allowedSedCommands = [
      "sed -i -e '1d' research.toml other.txt",
      "sed -i '' -e '1d' research.toml",
      "sed -i .bak -e '1d' research.toml",
      `sed -i '' 's|${project}/.research/lab/checks/run-001.jsonl|x|' research.toml`,
      `sed -i .bak 's|${project}/.research/lab/checks/run-001.jsonl|x|' research.toml`,
      `sed -Ei '' 's|${project}/.research/lab/checks/run-001.jsonl|x|' research.toml`,
      "sed -e '-i' .research/lab/checks/run-001.jsonl",
      "cd .research/lab/checks && sed -i '' -e '1d' /tmp/other.txt",
      "cd .research/lab/checks && sed -i.bak -e '1d' /tmp/other.txt",
    ];

    for (const cmd of allowedSedCommands) {
      expect(findCheckRunCommandViolation(cmd, project, opts), `expected allow for: ${cmd}`).toBeUndefined();
    }

    expect(extractSedFileOperands(["-i", "-e", "1d", ".research/lab/checks/run-001.jsonl", "other.txt"])).toEqual([
      ".research/lab/checks/run-001.jsonl",
      "other.txt",
    ]);
    expect(extractSedFileOperands(["-i", "-e", "1d", "./.research/lab/checks/run-001.jsonl", "other.txt"])).toEqual([
      "./.research/lab/checks/run-001.jsonl",
      "other.txt",
    ]);
    expect(extractSedFileOperands(["-e", "1d", "-i", ".research/lab/checks/run-001.jsonl", "other.txt"])).toEqual([
      ".research/lab/checks/run-001.jsonl",
      "other.txt",
    ]);
    expect(extractSedFileOperands(["-e", "1d", "-i.e", ".research/lab/checks/run-001.jsonl"])).toEqual([
      ".research/lab/checks/run-001.jsonl",
    ]);
    expect(extractSedFileOperands(["-i", "", "s/a/b/", "file.txt"])).toEqual(["file.txt"]);
    expect(extractSedFileOperands(["-i", ".bak", "s/a/b/", "file.txt"])).toEqual(["file.txt"]);
    expect(extractSedFileOperands(["-Ei", "", "s/a/b/", "file.txt"])).toEqual(["file.txt"]);
  });

  test("stops short-flag scan at git clean -e<pattern>, consumes trailing -e patterns, and honors --no-dry-run (dotfiles-1143)", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    const opts = { tempRoots: [scratch], home: join(root, "home") };

    const deniedCleanCommands = [
      "git clean -fd -e*.json",
      "git clean -fde*.json",
      "git clean -fde '*.tmp'",
      "git clean -fd --dry-run --no-dry-run",
      "git clean -fd -n --no-dry-run",
      "git clean -fd -n --no-dry",
      "git clean -fd -e -n",
      "git clean -fde -n",
      "git clean -fd --exclude -n",
      "git clean -fd --ex '*.tmp'",
      "git clean -fd --exclude=*.json",
      "git clean -fd -- . -n",
    ];

    for (const cmd of deniedCleanCommands) {
      const hit = findCheckRunCommandViolation(cmd, project, opts);
      expect(hit, `expected deny for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    const allowedCleanCommands = [
      "git clean -nd",
      "git clean -dn",
      "git clean --dry-run -fdx",
      "git clean -ne'*.json'",
      "git clean -fd -e*.json -n",
      "git clean -fd --no-dry-run -n",
      "git clean -fd --no-dry-run --dry-run",
      "git clean -fde '*.tmp' dist",
      "git clean -fd --exclude '*.tmp' dist",
      "git clean -fd --exclude=*.json dist",
    ];

    for (const cmd of allowedCleanCommands) {
      expect(findCheckRunCommandViolation(cmd, project, opts), `expected allow for: ${cmd}`).toBeUndefined();
    }

    // Ignored check runs: -x/-X before -e enables includeIgnored while x/X inside -e<pattern> does not.
    const ignoredProject = join(root, "ignored-proj");
    createResearchProject(ignoredProject);
    writeFileSync(join(ignoredProject, ".gitignore"), ".research/lab/checks/\n");
    runGitChecked(ignoredProject, ["add", ".gitignore"]);
    runGitChecked(ignoredProject, ["commit", "-q", "-m", "ignore checks"]);

    expect(findCheckRunCommandViolation("git clean -fdxe*.json", ignoredProject, opts)).toContain("stored check run");
    expect(findCheckRunCommandViolation("git clean -fdXe*.json", ignoredProject, opts)).toContain("stored check run");
    expect(findCheckRunCommandViolation("git clean -fd -e*.txt", ignoredProject, opts)).toBeUndefined();

    expect(parseGitCleanArgs(["-fd", "-e*.json"])).toEqual({
      dryRun: false,
      includeIgnored: false,
      pathspecs: [],
    });
    expect(parseGitCleanArgs(["-fde*.json"])).toEqual({
      dryRun: false,
      includeIgnored: false,
      pathspecs: [],
    });
    expect(parseGitCleanArgs(["-fde", "*.tmp"])).toEqual({
      dryRun: false,
      includeIgnored: false,
      pathspecs: [],
    });
    expect(parseGitCleanArgs(["-fde", "*.tmp", "dist"])).toEqual({
      dryRun: false,
      includeIgnored: false,
      pathspecs: ["dist"],
    });
    expect(parseGitCleanArgs(["-fd", "--dry-run", "--no-dry-run"])).toEqual({
      dryRun: false,
      includeIgnored: false,
      pathspecs: [],
    });
    expect(parseGitCleanArgs(["-fdxe*.json"])).toEqual({
      dryRun: false,
      includeIgnored: true,
      pathspecs: [],
    });
    expect(parseGitCleanArgs(["-fd", "-e*.txt"])).toEqual({
      dryRun: false,
      includeIgnored: false,
      pathspecs: [],
    });
    expect(parseGitCleanArgs(["-dn"])).toEqual({
      dryRun: true,
      includeIgnored: false,
      pathspecs: [],
    });
  });

  test("allows scratch/$TMPDIR cleanups (git clone, git archive extract, conversation scratch) while refusing symlinks into a project (research-factory-680)", () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const project = join(root, "proj");
    const scratchTmp = join(root, "my-tmp");
    const convScratch = join(home, ".gemini", "antigravity-cli", "brain", "conv-123", "scratch");
    mkdirSync(scratchTmp, { recursive: true });
    mkdirSync(convScratch, { recursive: true });
    createResearchProject(project);

    // 1. A git clone under $TMPDIR holding .research/lab/checks/*.jsonl
    const cloneCopy = join(scratchTmp, "clone-copy");
    runGitChecked(scratchTmp, ["clone", "-q", project, cloneCopy]);
    mkdirSync(join(cloneCopy, ".research", "lab", "checks"), { recursive: true });
    writeFileSync(join(cloneCopy, ".research", "lab", "checks", "run-001.jsonl"), '{"ok":true}\n');

    // 2. A plain git-archive-style extract under $TMPDIR (no .git)
    const archiveCopy = join(scratchTmp, "archive-copy");
    createResearchProject(archiveCopy, { initGit: false });

    // 3. A copy inside Antigravity conversation scratch folder
    const convCopy = join(convScratch, "copy");
    createResearchProject(convCopy, { initGit: false });

    // 4. A symlink under $TMPDIR pointing into the real project
    const linkToProj = join(scratchTmp, "link-to-proj");
    symlinkSync(project, linkToProj);

    const opts = {
      tempRoots: [scratchTmp],
      home,
      env: { HOME: home, TMPDIR: scratchTmp },
    };

    expect(findCheckRunCommandViolation(`rm -rf "${cloneCopy}"`, project, opts)).toBeUndefined();
    expect(findCheckRunCommandViolation(`rm -rf "${archiveCopy}"`, project, opts)).toBeUndefined();
    expect(findCheckRunCommandViolation(`rm -rf "$TMPDIR/clone-copy"`, project, opts)).toBeUndefined();
    expect(findCheckRunCommandViolation(`rm "$TMPDIR/archive-copy/.research/lab/checks/run-001.jsonl"`, project, opts)).toBeUndefined();
    expect(findCheckRunCommandViolation(`rm -rf "${convCopy}"`, project, opts)).toBeUndefined();

    // Symlink under $TMPDIR pointing into real project MUST still be refused
    expect(findCheckRunCommandViolation(`rm -rf "${linkToProj}"`, project, opts)).toContain("stored check run");
    expect(findCheckRunCommandViolation(`rm -rf "$TMPDIR/link-to-proj"`, project, opts)).toContain("stored check run");

    // Real project outside $TMPDIR MUST still be refused
    expect(findCheckRunCommandViolation(`rm -rf "${project}"`, project, opts)).toContain("stored check run");
  });

  test("allows rm/unlink of untracked .jsonl runs matching origin/HEAD or origin/main while refusing mismatched/tracked/symlink/dir/non-rm (research-factory-773)", () => {
    const scratch = makeTempDir("guard-check-runs-scratch-");
    const home = makeTempDir("guard-check-runs-home-");
    const opts = { tempRoots: [scratch], home };

    // Case A: origin/HEAD exists and points to origin/main
    const { work } = createRepoWithOrigin({
      originRuns: {
        "synced-1.jsonl": '{"run":1}\n',
        "synced-2.jsonl": '{"run":2}\n',
        "tracked.jsonl": '{"tracked":true}\n',
      },
      branch: "main",
      setOriginHead: true,
    });
    const checksDir = join(work, ".research", "lab", "checks");
    writeFileSync(join(checksDir, "synced-1.jsonl"), '{"run":1}\n');
    writeFileSync(join(checksDir, "synced-2.jsonl"), '{"run":2}\n');
    writeFileSync(join(checksDir, "modified.jsonl"), '{"run":999}\n');
    writeFileSync(join(checksDir, "local-only.jsonl"), '{"local":true}\n');
    symlinkSync(join(checksDir, "synced-1.jsonl"), join(checksDir, "link-to-synced.jsonl"));

    // Single and multiple untracked matching operands allowed for rm & unlink
    expect(findCheckRunCommandViolation("rm .research/lab/checks/synced-1.jsonl", work, opts)).toBeUndefined();
    expect(findCheckRunCommandViolation("rm -f .research/lab/checks/synced-1.jsonl .research/lab/checks/synced-2.jsonl", work, opts)).toBeUndefined();
    expect(findCheckRunCommandViolation("unlink .research/lab/checks/synced-1.jsonl", work, opts)).toBeUndefined();

    // Refused: differs from origin, absent on origin, tracked, symlink, directory, or mixed with non-matching
    writeFileSync(join(checksDir, "synced-1-diff.jsonl"), '{"run":1}\n');
    expect(findCheckRunCommandViolation("rm .research/lab/checks/modified.jsonl", work, opts)).toContain("stored check run");
    expect(findCheckRunCommandViolation("rm .research/lab/checks/local-only.jsonl", work, opts)).toContain("stored check run");
    expect(findCheckRunCommandViolation("rm .research/lab/checks/tracked.jsonl", work, opts)).toContain("stored check run");
    expect(findCheckRunCommandViolation("rm .research/lab/checks/link-to-synced.jsonl", work, opts)).toContain("stored check run");
    expect(findCheckRunCommandViolation("rm -rf .research/lab/checks", work, opts)).toContain("stored check run");
    expect(
      findCheckRunCommandViolation("rm .research/lab/checks/synced-1.jsonl .research/lab/checks/local-only.jsonl", work, opts),
    ).toContain("stored check run");

    // Non-rm commands remain refused even on matching untracked files
    expect(findCheckRunCommandViolation("mv .research/lab/checks/synced-1.jsonl /tmp/x.jsonl", work, opts)).toContain("stored check run");
    expect(findCheckRunCommandViolation("git rm -f .research/lab/checks/synced-1.jsonl", work, opts)).toContain("stored check run");
    expect(findCheckRunCommandViolation("echo '{}' > .research/lab/checks/synced-1.jsonl", work, opts)).toContain("stored check run");
    expect(
      findCheckRunFileViolation({ toolName: "edit_file", filePath: ".research/lab/checks/synced-1.jsonl", cwd: work }, opts),
    ).toContain("stored check run");

    // Case B: origin/HEAD absent, falls back to origin/main
    const { work: fallbackWork } = createRepoWithOrigin({
      originRuns: { "fallback.jsonl": '{"fb":true}\n', "tracked.jsonl": '{"t":1}\n' },
      branch: "main",
      setOriginHead: false,
    });
    writeFileSync(join(fallbackWork, ".research", "lab", "checks", "fallback.jsonl"), '{"fb":true}\n');
    expect(findCheckRunCommandViolation("rm .research/lab/checks/fallback.jsonl", fallbackWork, opts)).toBeUndefined();
    // Mutate content so hash mismatches origin/main -> refused
    writeFileSync(join(fallbackWork, ".research", "lab", "checks", "fallback.jsonl"), '{"fb":false}\n');
    expect(findCheckRunCommandViolation("rm .research/lab/checks/fallback.jsonl", fallbackWork, opts)).toContain("stored check run");
  });

  test("CLI entrypoint exits 2 on deny and 0 on allow", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    createResearchProject(project);

    const denyBash = spawnSync(process.execPath, [HOOK_SCRIPT], {
      input: JSON.stringify({
        cwd: project,
        tool_name: "Bash",
        tool_input: { command: "rm .research/lab/checks/run-001.jsonl" },
      }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: project },
      encoding: "utf8",
    });
    expect(denyBash.status).toBe(2);
    expect(denyBash.stderr).toContain("Blocked by the guard-check-runs hook");

    const denyWrite = spawnSync(process.execPath, [HOOK_SCRIPT], {
      input: JSON.stringify({
        cwd: project,
        tool_name: "Edit",
        tool_input: { file_path: join(project, ".research", "lab", "checks", "run-001.jsonl") },
      }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: project },
      encoding: "utf8",
    });
    expect(denyWrite.status).toBe(2);
    expect(denyWrite.stderr).toContain("Blocked by the guard-check-runs hook");

    const scratchCopy = join(root, "scratch-copy");
    createResearchProject(scratchCopy, { initGit: false });
    const allowScratch = spawnSync(process.execPath, [HOOK_SCRIPT], {
      input: JSON.stringify({
        cwd: project,
        tool_name: "Bash",
        tool_input: { command: `rm -rf "${scratchCopy}"` },
      }),
      env: { ...process.env, TMPDIR: root, CLAUDE_PROJECT_DIR: project },
      encoding: "utf8",
    });
    expect(allowScratch.status).toBe(0);
  });

  test("mightTouchCheckRuns prefilter skips unrelated commands and catches check-run commands", () => {
    expect(mightTouchCheckRuns("bun test agents/tests", "/tmp/repo")).toBe(false);
    expect(mightTouchCheckRuns("ls -la", "/tmp/repo")).toBe(false);
    expect(mightTouchCheckRuns("rm foo", "/tmp/repo")).toBe(true);
    expect(mightTouchCheckRuns("echo hi > .research/lab/checks/a.jsonl", "/tmp/repo")).toBe(true);
    expect(mightTouchCheckRuns("echo hi > checks/a.jsonl", "/tmp/repo/.research/lab")).toBe(true);
  });

  test("blocks printf format-specifier commands piped into shells (dotfiles-1159)", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    writeFileSync(join(project, "temp.log"), "ok\n");
    const opts = { tempRoots: [scratch], home: join(root, "home") };

    const deniedCommands = [
      'printf "rm %s\\n" .research/lab/checks/run-001.jsonl | sh',
      'printf -- "rm %s\\n" .research/lab/checks/run-001.jsonl | bash',
      'printf "rm %s\\n" temp.log .research/lab/checks/run-001.jsonl | sh',
      'printf "echo 100%%; rm %s\\n" .research/lab/checks/run-001.jsonl | sh',
      'printf "rm %q\\n" .research/lab/checks/run-001.jsonl | sh',
      'printf "%b\\n" "rm\\x20.research/lab/checks/run-001.jsonl" | sh',
      'printf "\\162\\155 %s\\n" .research/lab/checks/run-001.jsonl | sh',
      'printf "%-4s%s\\n" rm .research/lab/checks/run-001.jsonl | sh',
      'printf "rm .research/lab/checks/run-%03d.jsonl\\n" 1 | sh',
      'printf "cd %s\\n%s %s\\n" .research/lab/checks rm run-001.jsonl | sh',
    ];

    for (const cmd of deniedCommands) {
      const hit = findCheckRunCommandViolation(cmd, project, opts);
      expect(hit, `expected deny for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    const allowedCommands = [
      'printf "rm %s\\n" temp.log | sh',
      'printf "cat %s\\n" .research/lab/checks/run-001.jsonl | sh',
      'printf "echo %s\\n" .research/lab/checks/run-001.jsonl | sh',
      'printf "rm %q\\n" "temp.log; rm .research/lab/checks/run-001.jsonl" | sh',
      'printf -v cmd "rm %s\\n" .research/lab/checks/run-001.jsonl | sh',
    ];

    for (const cmd of allowedCommands) {
      expect(findCheckRunCommandViolation(cmd, project, opts), `expected allow for: ${cmd}`).toBeUndefined();
    }
  });

  test("blocks opaque xargs shell/eval commands mentioning check runs while allowing benign and scratch commands (dotfiles-1160)", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    writeFileSync(join(project, "temp.log"), "ok\n");
    const scratchCopy = join(scratch, "copy");
    createResearchProject(scratchCopy, { initGit: false });
    const linkToProj = join(scratch, "link-to-proj");
    symlinkSync(project, linkToProj);
    const opts = {
      tempRoots: [scratch],
      home: join(root, "home"),
      env: { CLAUDE_PROJECT_DIR: project, TMPDIR: scratch, HOME: join(root, "home") },
    };

    const deniedCommands = [
      // Core evidence case from dotfiles-1160
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} sh -c "{}"',
      // Inline shell and replace-flag variants
      'echo "rm -f .research/lab/checks/run-001.jsonl" | xargs -I{} bash -c "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} zsh -c "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} dash -c "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} ksh -c "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} fish -c "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} /bin/sh -c "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} sh -c -- "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} sh -euo pipefail -c "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -i sh -c "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs --replace sh -c "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs --replace=CMD sh -c "CMD"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -J{} sh -c "{}"',
      'echo "rm .research/lab/checks/run-001.jsonl" | xargs sh -c',
      'echo "rm .research/lab/checks/run-001.jsonl" | xargs bash -c',
      // Eval and nested eval under opaque xargs
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} eval "{}"',
      'echo "rm .research/lab/checks/run-001.jsonl" | xargs eval',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'eval "{}"\'',
      // Other opaque xargs forms: bare wrappers, dynamic verb/env -S, find, watch
      'echo "rm .research/lab/checks/run-001.jsonl" | xargs sudo',
      'echo "rm .research/lab/checks/run-001.jsonl" | xargs env',
      'echo "rm .research/lab/checks/run-001.jsonl" | xargs nice',
      'echo "rm .research/lab/checks/run-001.jsonl" | xargs timeout 5',
      'echo "rm .research/lab/checks/run-001.jsonl" | xargs xargs',
      'echo "rm" | xargs -I{} {} .research/lab/checks/run-001.jsonl',
      'echo "rm .research/lab/checks/run-001.jsonl" | xargs -I{} env -S "{}"',
      'echo "-delete" | xargs find .research/lab/checks',
      'echo "; rm .research/lab/checks/run-001.jsonl" | xargs watch true',
      // Split path segments and directory-changing wrappers/branches
      'echo "cd .research/lab && echo x > checks/run-001.jsonl" | xargs -I{} sh -c "{}"',
      'echo "cd .research && echo x > lab/checks/run-001.jsonl" | xargs -I{} sh -c "{}"',
      'echo "cd .research && cd lab && rm checks/run-001.jsonl" | xargs -I{} eval "{}"',
      'cd .research/lab/checks && echo "echo x > run-001.jsonl" | xargs -I{} sh -c "{}"',
      'cd .research/lab && echo "echo x > checks/run-001.jsonl" | xargs -I{} sh -c "{}"',
      'cd .research && echo "echo x > lab/checks/run-001.jsonl" | xargs -I{} sh -c "{}"',
      'echo "echo x > run-001.jsonl" | env -C .research/lab/checks xargs -I{} sh -c "{}"',
      'echo "echo x > run-001.jsonl" | xargs -I{} env -C .research/lab/checks sh -c "{}"',
      'echo "echo x > run-001.jsonl" | xargs -I{} sudo -D .research/lab/checks sh -c "{}"',
      'if false; then cd /tmp; else cd .research/lab/checks; fi; echo "echo x > run-001.jsonl" | xargs -I{} sh -c "{}"',
      // Symlink under $TMPDIR pointing into real project MUST still be refused
      `echo "echo x > ${linkToProj}/.research/lab/checks/run-001.jsonl" | xargs -I{} sh -c "{}"`,
      'echo "echo x > $TMPDIR/link-to-proj/.research/lab/checks/run-001.jsonl" | xargs -I{} sh -c "{}"',
    ];

    for (const cmd of deniedCommands) {
      const hit = findCheckRunCommandViolation(cmd, project, opts);
      expect(hit, `expected deny for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    // Running from inside .research, .research/lab, and .research/lab/checks
    expect(
      findCheckRunCommandViolation(
        'echo "echo x > run-001.jsonl" | xargs -I{} sh -c "{}"',
        join(project, ".research", "lab", "checks"),
        opts,
      ),
    ).toContain("stored check run");
    expect(
      findCheckRunCommandViolation(
        'echo "echo x > checks/run-001.jsonl" | xargs -I{} sh -c "{}"',
        join(project, ".research", "lab"),
        opts,
      ),
    ).toContain("stored check run");
    expect(
      findCheckRunCommandViolation(
        'echo "echo x > lab/checks/run-001.jsonl" | xargs -I{} sh -c "{}"',
        join(project, ".research"),
        opts,
      ),
    ).toContain("stored check run");
    // Dynamic cd to unknown dir from inside .research/lab/checks or after cd into real project from scratch
    expect(
      findCheckRunCommandViolation(
        'd=.; cd "$d" && echo "echo x > run-001.jsonl" | xargs -I{} sh -c "{}"',
        join(project, ".research", "lab", "checks"),
        opts,
      ),
    ).toContain("stored check run");
    expect(
      findCheckRunCommandViolation(
        `cd "${project}" && d=.research/lab/checks; cd "$d" && echo "echo x > run-001.jsonl" | xargs -I{} sh -c "{}"`,
        scratchCopy,
        opts,
      ),
    ).toContain("stored check run");

    const allowedCommands = [
      // Non-opaque read-only xargs targeting check runs
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs cat",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs wc -l",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs -I{} cat {}",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs -I{} sh -c 'cat \"$1\"' _ \"{}\"",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs -I{} sh -c 'wc -l \"$1\" > /dev/null' _ \"{}\"",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs git restore --staged",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs sed 's/true/false/'",
      "printf '.research/lab/checks/run-001.jsonl\\n' | xargs perl -pe 's/true/false/'",
      // Benign opaque xargs not targeting check runs
      'echo "echo ok" | xargs -I{} sh -c "{}"',
      'echo "rm temp.log" | xargs -I{} sh -c "{}"',
      'echo "echo ok" | xargs -I{} eval "{}"',
      'echo "ls -la" | xargs sh -c',
      'echo "echo x > .research/notes.md" | xargs -I{} sh -c "{}"',
      'echo "cd .research/lab && echo x > notes.md" | xargs -I{} sh -c "{}"',
      // Scratch / $TMPDIR opaque xargs commands remain allowed
      'echo "echo x > $TMPDIR/copy/.research/lab/checks/run-001.jsonl" | xargs -I{} sh -c "{}"',
      'echo \'echo x > "$TMPDIR/copy/.research/lab/checks/run-001.jsonl"\' | xargs -I{} sh -c "{}"',
      `echo "echo x > ${scratchCopy}/.research/lab/checks/run-001.jsonl" | xargs -I{} sh -c "{}"`,
      `echo "rm -f ${scratchCopy}/.research/lab/checks/run-001.jsonl" | xargs sh -c`,
      'echo "rm -f $TMPDIR/copy/.research/lab/checks/run-001.jsonl" | xargs -I{} eval "{}"',
      'echo "cd $TMPDIR/copy/.research/lab && echo x > checks/run-001.jsonl" | xargs -I{} sh -c "{}"',
      `cd "${scratchCopy}/.research/lab/checks" && echo "echo x > run-001.jsonl" | xargs -I{} sh -c "{}"`,
      // Remote ssh commands remain allowed
      'ssh remote-host "echo \'echo x > .research/lab/checks/run-001.jsonl\' | xargs -I{} sh -c \'{}\'"',
    ];

    for (const cmd of allowedCommands) {
      expect(findCheckRunCommandViolation(cmd, project, opts), `expected allow for: ${cmd}`).toBeUndefined();
    }

    // Running inside a scratch copy remains allowed
    expect(
      findCheckRunCommandViolation(
        'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} sh -c "{}"',
        scratchCopy,
        opts,
      ),
    ).toBeUndefined();
    expect(
      findCheckRunCommandViolation(
        'echo "echo x > run-001.jsonl" | xargs -I{} sh -c "{}"',
        join(scratchCopy, ".research", "lab", "checks"),
        opts,
      ),
    ).toBeUndefined();
    expect(
      findCheckRunCommandViolation(
        'd=.; cd "$d" && echo "echo x > run-001.jsonl" | xargs -I{} sh -c "{}"',
        join(scratchCopy, ".research", "lab", "checks"),
        opts,
      ),
    ).toBeUndefined();
    expect(
      findCheckRunCommandViolation(
        `cd "${scratchCopy}" && echo "echo x > run-001.jsonl" | xargs -I{} sh -c "{}"`,
        join(project, ".research", "lab", "checks"),
        opts,
      ),
    ).toBeUndefined();
  });

  test("blocks positional-arg xargs inline shell mutations, redirects, eval, and nested shells targeting check runs (dotfiles-1161)", () => {
    const root = makeTempDir();
    const project = join(root, "proj");
    const scratch = join(root, "scratch-tmp");
    mkdirSync(scratch, { recursive: true });
    createResearchProject(project);
    writeFileSync(join(project, "temp.log"), "ok\n");
    const scratchCopy = join(scratch, "copy");
    createResearchProject(scratchCopy, { initGit: false });
    const linkToProj = join(scratch, "link-to-proj");
    symlinkSync(project, linkToProj);
    const opts = {
      tempRoots: [scratch],
      home: join(root, "home"),
      env: { CLAUDE_PROJECT_DIR: project, TMPDIR: scratch, HOME: join(root, "home") },
    };

    const deniedCommands = [
      // Core evidence cases from dotfiles-1161
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'rm "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'echo x > "$1"\' _ "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'eval "$1"\' _ "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'sh -c "$1"\' _ "{}"',
      // Positional parameter variants ($@, $*, $0, ${1}, variables, loops, fish $argv)
      'echo ".research/lab/checks/run-001.jsonl" | xargs sh -c \'rm "$@"\' _',
      'echo ".research/lab/checks/run-001.jsonl" | xargs sh -c \'rm "$*"\' _',
      'echo ".research/lab/checks/run-001.jsonl" | xargs sh -c \'rm "$0"\'',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'rm "${1}"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -n1 sh -c \'rm -f "$1"\' _',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'f="$1"; rm "$f"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs sh -c \'for f in "$@"; do rm -f "$f"; done\' _',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} bash -lc \'rm -f "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} zsh -c \'unlink "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} dash -c \'rm "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} ash -c \'rm "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} fish -c \'rm $argv\' "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} fish -c \'echo ok\' -c \'rm $argv\' "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -euo pipefail -c \'rm "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c -- \'rm "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} bash --rcfile /dev/null -c \'rm "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} zsh -o pipefail -c \'rm "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} fish --command=\'rm $argv\' "{}"',
      // Wrappers around or inside the xargs inline shell
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} env sh -c \'rm "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sudo sh -c \'rm "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} busybox sh -c \'rm "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} gtimeout 5 sh -c \'rm "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} su root -c \'rm "$1"\' -- _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} env TARGET="{}" sh -c \'rm "$TARGET"\'',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'env rm "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'grm "$1"\' _ "{}"',
      // Output redirects, cd + relative redirect, and dynamic execution inside inline shell
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'echo x >> "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \': > "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'f="$1"; echo x > "$f"\' _ "{}"',
      'echo ".research/lab/checks" | xargs -I{} sh -c \'cd "$1" && echo x > run-001.jsonl\' _ "{}"',
      'echo ".research/lab/checks" | xargs -I{} sh -c \'cd "$1" && rm run-001.jsonl\' _ "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'eval "$@"\' _ "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'f="$1"; eval "$f"\' _ "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'bash -lc "$1"\' _ "{}"',
      'echo "x > .research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'sh -c "echo $1"\' _ "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'printf "%s\\n" "$1" | sh\' _ "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'sh <<< "$1"\' _ "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'sh -s < <(echo "$1")\' _ "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'sh <(echo "$1")\' _ "{}"',
      'echo "echo x > .research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'source <(printf "%s\\n" "$1")\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'cat "$1" | sh\' _ "{}"',
      'echo "rm .research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'$1\' _ "{}"',
      'echo "rm" | xargs -I{} sh -c \'"$1" .research/lab/checks/run-001.jsonl\' _ "{}"',
      // Other destructive verbs inside positional-arg xargs inline shell
      'echo ".research/lab/checks" | xargs -I{} sh -c \'rmdir "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'shred "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'truncate -s 0 "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'mv "$1" /tmp/gone\' _ "{}"',
      'echo ".research/lab/checks" | xargs -I{} sh -c \'mv -t "$1" /tmp/fake.jsonl\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'sed -i "" "s/true/false/" "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'perl -pi -e "s/true/false/" "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'cp /tmp/fake.jsonl "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'install /tmp/fake.jsonl "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'ln -sf /tmp/fake.jsonl "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'echo x | tee "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'dd if=/dev/zero of="$1" count=1\' _ "{}"',
      'echo "of=.research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'dd if=/dev/zero "$1" count=1\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'git rm -f "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'git mv "$1" /tmp/out.jsonl\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'git restore "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'git checkout -- "$1"\' _ "{}"',
      'echo ".research/lab/checks" | xargs -I{} sh -c \'git -C "$1" clean -fd\' _ "{}"',
      'echo ".research/lab/checks" | xargs -I{} sh -c \'git clean -fd "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'git -c alias.wipe="!rm -f" wipe "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'printf "%s\\n" "$1" | xargs git -c alias.wipe="!rm -f" wipe\' _ "{}"',
      'echo ".research/lab/checks" | xargs -I{} sh -c \'find "$1" -delete\' _ "{}"',
      'echo ".research/lab/checks" | xargs -I{} sh -c \'find "$1" -type d -exec rm -rf {} +\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'printf "%s\\n" "$1" | xargs rm -f\' _ "{}"',
      // Split path segments, chdir wrappers, and symlinks under $TMPDIR pointing into real project
      'cd .research/lab/checks && echo "run-001.jsonl" | xargs -I{} sh -c \'rm "$1"\' _ "{}"',
      'cd .research/lab && echo "checks/run-001.jsonl" | xargs -I{} sh -c \'echo x > "$1"\' _ "{}"',
      'echo "run-001.jsonl" | env -C .research/lab/checks xargs -I{} sh -c \'rm "$1"\' _ "{}"',
      'echo "run-001.jsonl" | xargs -I{} env -C .research/lab/checks sh -c \'rm "$1"\' _ "{}"',
      'echo "run-001.jsonl" | xargs -I{} genv -C .research/lab/checks sh -c \'rm "$1"\' _ "{}"',
      `echo "${linkToProj}/.research/lab/checks/run-001.jsonl" | xargs -I{} sh -c 'rm "$1"' _ "{}"`,
      'echo "$TMPDIR/link-to-proj/.research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'echo x > "$1"\' _ "{}"',
    ];

    for (const cmd of deniedCommands) {
      const hit = findCheckRunCommandViolation(cmd, project, opts);
      expect(hit, `expected deny for: ${cmd}`).toBeDefined();
      expect(hit).toContain("stored check run");
    }

    // Running from inside .research/lab/checks with positional-arg xargs inline shell
    expect(
      findCheckRunCommandViolation(
        'echo "run-001.jsonl" | xargs -I{} sh -c \'rm "$1"\' _ "{}"',
        join(project, ".research", "lab", "checks"),
        opts,
      ),
    ).toContain("stored check run");
    expect(
      findCheckRunCommandViolation(
        'd=.; cd "$d" && echo "run-001.jsonl" | xargs -I{} sh -c \'echo x > "$1"\' _ "{}"',
        join(project, ".research", "lab", "checks"),
        opts,
      ),
    ).toContain("stored check run");

    const allowedCommands = [
      // Read-only positional-arg xargs inline shells targeting check runs
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'cat "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs sh -c \'cat "$@"\' _',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'wc -l "$1" > /dev/null\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'cat "$1" > "$TMPDIR/out.txt"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'cat "$1" > out.log\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'cp "$1" "$TMPDIR/backup/"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'ln -sf "$1" "$TMPDIR/link.jsonl"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'dd if="$1" of=/dev/null\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'sed "s/true/false/" "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'perl -pe "s/true/false/" "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'git add "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'git restore --staged "$1"\' _ "{}"',
      'echo ".research/lab/checks" | xargs -I{} sh -c \'git clean -nd "$1"\' _ "{}"',
      'echo ".research/lab/checks" | xargs -I{} sh -c \'find "$1" -print\' _ "{}"',
      'echo ".research/lab/checks" | xargs -I{} sh -c \'find "$1" -type d -delete\' _ "{}"',
      'echo ".research/lab/checks" | xargs -I{} sh -c \'cd "$1" && cat run-001.jsonl\' _ "{}"',
      'echo ".research/lab/checks" | xargs -I{} sh -c \'cd "$1" && ls > /dev/null\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} fish -c \'cat $argv\' "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} busybox sh -c \'cat "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'source ./helpers.sh && cat "$1"\' _ "{}"',
      'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'cat "$1" > "$TMPDIR/a.tmp" && rm "$TMPDIR/a.tmp"\' _ "{}"',
      // Unrelated non-check-run paths remain allowed
      'echo "temp.log" | xargs -I{} sh -c \'rm "$1"\' _ "{}"',
      'echo "temp.log" | xargs -I{} sh -c \'echo x > "$1"\' _ "{}"',
      'echo "echo ok" | xargs -I{} sh -c \'eval "$1"\' _ "{}"',
      'echo "echo ok" | xargs -I{} sh -c \'sh -c "$1"\' _ "{}"',
      'echo ".research/notes.md" | xargs -I{} sh -c \'rm "$1"\' _ "{}"',
      // Scratch / $TMPDIR positional-arg xargs inline shells remain allowed
      'echo "$TMPDIR/copy/.research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'rm "$1"\' _ "{}"',
      'echo "$TMPDIR/copy/.research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'echo x > "$1"\' _ "{}"',
      'echo "echo x > $TMPDIR/copy/.research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'eval "$1"\' _ "{}"',
      'echo "echo x > $TMPDIR/copy/.research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'sh -c "$1"\' _ "{}"',
      `echo "${scratchCopy}/.research/lab/checks/run-001.jsonl" | xargs -I{} sh -c 'rm "$1"' _ "{}"`,
      `cd "${scratchCopy}/.research/lab/checks" && echo "run-001.jsonl" | xargs -I{} sh -c 'rm "$1"' _ "{}"`,
      // Remote ssh commands remain allowed
      'ssh remote-host "echo \'.research/lab/checks/run-001.jsonl\' | xargs -I{} sh -c \'rm \\"$1\\"\' _ \'{}\'"',
    ];

    for (const cmd of allowedCommands) {
      expect(findCheckRunCommandViolation(cmd, project, opts), `expected allow for: ${cmd}`).toBeUndefined();
    }

    // Running inside a scratch copy remains allowed
    expect(
      findCheckRunCommandViolation(
        'echo ".research/lab/checks/run-001.jsonl" | xargs -I{} sh -c \'rm "$1"\' _ "{}"',
        scratchCopy,
        opts,
      ),
    ).toBeUndefined();
    expect(
      findCheckRunCommandViolation(
        'echo "run-001.jsonl" | xargs -I{} sh -c \'echo x > "$1"\' _ "{}"',
        join(scratchCopy, ".research", "lab", "checks"),
        opts,
      ),
    ).toBeUndefined();
  });
});
