import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectSession } from "../../agents/bin/session-env.js";
import {
  acquireLock,
  AGY_TIMEOUT_EXIT_CODE,
  buildBoardAgent,
  buildHeadlessSystemPrompt,
  buildPlistXml,
  collectStatus,
  defaultProgramArguments,
  fetchOriginBranchWithRetry,
  formatInspectReport,
  formatScheduleHuman,
  GIT_FETCH_RETRY_BACKOFFS_MS,
  inspectScheduledRun,
  installJobs,
  isTransientGitFetchError,
  listJobRuns,
  loadConfig,
  loadRunArtifact,
  loadState,
  parseCreatedAskId,
  prepareWorktree,
  renderScheduleXml,
  resolveTranscriptPaths,
  runScheduledJob,
  uninstallJobs,
  validateSchedule,
} from "./agent-schedule.js";

const tempDirs = [];
function makeTempDir(prefix = "agent-schedule-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function initGitRepo(dir, { withBareOrigin = false } = {}) {
  const git = (args, cwd = dir) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
  mkdirSync(dir, { recursive: true });
  git(["init", "-b", "main"]);
  writeFileSync(join(dir, "README.md"), "# test\n");
  git(["add", "README.md"]);
  git(["commit", "-m", "initial"]);

  if (withBareOrigin) {
    const bare = `${dir}-origin.git`;
    git(["init", "--bare", bare], tmpdir());
    git(["remote", "add", "origin", bare]);
    git(["push", "-u", "origin", "main"]);
    return { repo: dir, bare };
  }
  return { repo: dir, bare: null };
}

describe("schedule validation and plist generation", () => {
  test("validates daily, single-weekday, multi-weekday, monthly day/days, and interval schedules", () => {
    expect(validateSchedule({ hour: 9, minute: 30 }, "j1")).toEqual({
      type: "calendar",
      hour: 9,
      minute: 30,
      weekdays: null,
      days: null,
    });
    expect(validateSchedule({ hour: 7, minute: 0, weekdays: [2, 3, 4, 5, 6] }, "j2")).toEqual({
      type: "calendar",
      hour: 7,
      minute: 0,
      weekdays: [2, 3, 4, 5, 6],
      days: null,
    });
    expect(validateSchedule({ hour: 10, minute: 0, weekdays: [7, 0] }, "j3").weekdays).toEqual([0]);
    expect(validateSchedule({ hour: 8, day: 1 }, "j-monthly-single")).toEqual({
      type: "calendar",
      hour: 8,
      minute: 0,
      weekdays: null,
      days: [1],
    });
    expect(validateSchedule({ hour: 9, minute: 15, days: [1, 15, 1, 31] }, "j-monthly-multi")).toEqual({
      type: "calendar",
      hour: 9,
      minute: 15,
      weekdays: null,
      days: [1, 15, 31],
    });
    expect(validateSchedule({ every_seconds: 21600 }, "j4")).toEqual({
      type: "interval",
      everySeconds: 21600,
    });

    expect(() => validateSchedule({ every_seconds: 30 }, "bad")).toThrow(/>= 60/);
    expect(() => validateSchedule({ hour: 24, minute: 0 }, "bad")).toThrow(/0..23/);
    expect(() => validateSchedule({ hour: 9, minute: 60 }, "bad")).toThrow(/0..59/);
    expect(() => validateSchedule({ hour: 9, minute: 0, weekdays: [8] }, "bad")).toThrow(/0..7/);
    expect(() => validateSchedule({ every_seconds: 300, hour: 9 }, "bad")).toThrow(/cannot combine/);
    expect(() => validateSchedule({ every_seconds: 300, day: 1 }, "bad")).toThrow(/cannot combine/);
    expect(() => validateSchedule({ every_seconds: 300, days: [1, 15] }, "bad")).toThrow(/cannot combine/);
    expect(() => validateSchedule({ hour: 9, day: 1, days: [15] }, "bad")).toThrow(/cannot combine day and days/);
    expect(() => validateSchedule({ hour: 9, weekdays: [1], day: 1 }, "bad")).toThrow(/cannot combine weekdays/);
    expect(() => validateSchedule({ hour: 9, weekdays: [1], days: [1, 15] }, "bad")).toThrow(/cannot combine weekdays/);
    expect(() => validateSchedule({ day: 1 }, "bad")).toThrow(/schedule\.hour must be an integer/);
    expect(() => validateSchedule({ hour: 9, day: 0 }, "bad")).toThrow(/1..31/);
    expect(() => validateSchedule({ hour: 9, day: 32 }, "bad")).toThrow(/1..31/);
    expect(() => validateSchedule({ hour: 9, day: 1.5 }, "bad")).toThrow(/integer/);
    expect(() => validateSchedule({ hour: 9, days: [] }, "bad")).toThrow(/non-empty array/);
    expect(() => validateSchedule({ hour: 9, days: 1 }, "bad")).toThrow(/non-empty array/);
    expect(() => validateSchedule({ hour: 9, days: [1, 0] }, "bad")).toThrow(/1..31/);
    expect(() => validateSchedule({ hour: 9, days: [32] }, "bad")).toThrow(/1..31/);
  });

  test("formats human schedules and renders valid launchd XML passing plutil -lint", () => {
    const tmp = makeTempDir();
    const cases = [
      {
        id: "daily-job",
        schedule: { type: "calendar", hour: 9, minute: 30, weekdays: null },
        human: "daily 09:30",
        mustContain: ["<key>StartCalendarInterval</key>", "<key>Hour</key>", "<integer>9</integer>"],
      },
      {
        id: "weekly-mon",
        schedule: { type: "calendar", hour: 10, minute: 0, weekdays: [1] },
        human: "Mon 10:00",
        mustContain: ["<key>Weekday</key>", "<integer>1</integer>"],
      },
      {
        id: "tue-sat",
        schedule: { type: "calendar", hour: 7, minute: 0, weekdays: [2, 3, 4, 5, 6] },
        human: "Tue,Wed,Thu,Fri,Sat 07:00",
        mustContain: ["<key>StartCalendarInterval</key>", "<array>", "<integer>2</integer>", "<integer>6</integer>"],
      },
      {
        id: "monthly-first",
        schedule: { type: "calendar", hour: 9, minute: 0, weekdays: null, days: [1] },
        human: "monthly day 1 09:00",
        mustContain: [
          "<key>StartCalendarInterval</key>",
          "<key>Day</key>",
          "<integer>1</integer>",
          "<key>Hour</key>",
          "<integer>9</integer>",
          "<key>Minute</key>",
          "<integer>0</integer>",
        ],
        mustNotContain: ["<key>StartCalendarInterval</key>\n\t<array>", "<key>Weekday</key>"],
      },
      {
        id: "monthly-bimonthly",
        schedule: { type: "calendar", hour: 8, minute: 30, weekdays: null, days: [1, 15] },
        human: "monthly days 1,15 08:30",
        mustContain: [
          "<key>StartCalendarInterval</key>",
          "<array>",
          "<key>Day</key>\n\t\t\t<integer>1</integer>",
          "<key>Day</key>\n\t\t\t<integer>15</integer>",
          "<key>Hour</key>\n\t\t\t<integer>8</integer>",
          "<key>Minute</key>\n\t\t\t<integer>30</integer>",
        ],
        mustNotContain: ["<key>Weekday</key>"],
      },
      {
        id: "every-6h",
        schedule: { type: "interval", everySeconds: 21600 },
        human: "every 6h",
        mustContain: ["<key>StartInterval</key>", "<integer>21600</integer>"],
      },
    ];

    for (const c of cases) {
      expect(formatScheduleHuman(c.schedule)).toBe(c.human);
      const xml = buildPlistXml({
        job: { id: c.id, label: `com.syz51.agent-schedule.${c.id}`, schedule: c.schedule },
        programArguments: ["/opt/bin/bun", "/tmp/agent-schedule.js", "run", c.id, "--config", "/tmp/s.toml"],
        home: tmp,
        stateDir: join(tmp, "state"),
      });
      for (const token of c.mustContain) {
        expect(xml).toContain(token);
      }
      for (const token of c.mustNotContain ?? []) {
        expect(xml).not.toContain(token);
      }
      expect(xml).toContain("<key>RunAtLoad</key>\n\t<false/>");
      const plistFile = join(tmp, `${c.id}.plist`);
      writeFileSync(plistFile, xml);
      if (process.platform === "darwin" && existsSync("/usr/bin/plutil")) {
        const lint = spawnSync("/usr/bin/plutil", ["-lint", plistFile], { encoding: "utf8" });
        expect(lint.status, lint.stderr || lint.stdout).toBe(0);
      }
    }
  });

  test("renderScheduleXml escapes and formats single vs array slots cleanly", () => {
    const single = renderScheduleXml({ type: "calendar", hour: 9, minute: 0, weekdays: [6] });
    expect(single).not.toContain("<array>");
    expect(single).toContain("<integer>6</integer>");

    const singleDay = renderScheduleXml({ type: "calendar", hour: 6, minute: 45, weekdays: null, days: [28] });
    expect(singleDay).not.toContain("<array>");
    expect(singleDay).toContain("<key>Day</key>\n\t\t<integer>28</integer>");

    const multiDay = renderScheduleXml({ type: "calendar", hour: 6, minute: 45, weekdays: null, days: [1, 15] });
    expect(multiDay).toContain("<array>");
    expect(multiDay).toContain("<key>Day</key>\n\t\t\t<integer>1</integer>");
    expect(multiDay).toContain("<key>Day</key>\n\t\t\t<integer>15</integer>");

    expect(() =>
      renderScheduleXml({ type: "calendar", hour: 9, minute: 0, weekdays: [1], days: [1] }),
    ).toThrow(/cannot combine weekdays with days/);
    expect(() =>
      formatScheduleHuman({ type: "calendar", hour: 9, minute: 0, weekdays: [1], days: [1] }),
    ).toThrow(/cannot combine weekdays with days/);
  });
});

describe("config loading and board agent naming", () => {
  test("loads example config cleanly and rejects invalid configs", () => {
    const examplePath = join(import.meta.dir, "..", "agent-schedules.example.toml");
    const cfg = loadConfig(examplePath);
    expect(cfg.defaults.model).toBe("gemini-4-neon");
    expect(cfg.defaults.effort).toBe("high");
    expect(cfg.jobs.length).toBeGreaterThanOrEqual(3);
    expect(cfg.jobs[0].id).toBe("daily-dependabot-sweep");
    const monthlyExample = cfg.jobs.find((j) => j.id === "monthly-review-example");
    expect(monthlyExample?.schedule).toEqual({
      type: "calendar",
      hour: 9,
      minute: 0,
      weekdays: null,
      days: [1],
    });

    const tmp = makeTempDir();
    const badDup = join(tmp, "dup.toml");
    writeFileSync(
      badDup,
      `
[[job]]
id = "same"
repo = "${tmp}"
prompt = "hi"
[job.schedule]
hour = 9
minute = 0

[[job]]
id = "same"
repo = "${tmp}"
prompt = "hi"
[job.schedule]
hour = 10
minute = 0
`,
    );
    expect(() => loadConfig(badDup)).toThrow(/Duplicate job id/);

    const badBothPrompts = join(tmp, "both.toml");
    writeFileSync(
      badBothPrompts,
      `
[[job]]
id = "both"
repo = "${tmp}"
prompt = "inline"
prompt_file = "${tmp}/p.md"
[job.schedule]
hour = 9
`,
    );
    expect(() => loadConfig(badBothPrompts)).toThrow(/either prompt or prompt_file/);
  });

  test("buildBoardAgent keeps native id <= 40 chars and host-qualified", () => {
    const shortAgent = buildBoardAgent("daily-vps-review", { FACTORY_HOST: "air" });
    expect(shortAgent).toBe("script:sched-daily-vps-review-air");
    expect(shortAgent.slice("script:".length).length).toBeLessThanOrEqual(40);

    const longAgent = buildBoardAgent("very-long-scheduled-job-identifier", {
      FACTORY_HOST: "primary-macbook-host",
    });
    expect(longAgent.startsWith("script:sched-")).toBe(true);
    expect(longAgent.slice("script:".length).length).toBeLessThanOrEqual(40);
  });

  test("parseCreatedAskId extracts ask id from board ask --json output", () => {
    expect(parseCreatedAskId('notice\n{"id": 42, "status": "open"}\n')).toBe(42);
    expect(parseCreatedAskId('{"ask":{"id":77}}')).toBe(77);
    expect(parseCreatedAskId("not json")).toBeNull();
  });
});

describe("worktree lifecycle and locking", () => {
  test("creates detached worktree from origin/main, runs init_script, and cleans up completely", () => {
    const tmp = makeTempDir();
    const { repo } = initGitRepo(join(tmp, "repo"), { withBareOrigin: true });
    const stateDir = join(tmp, "state");

    const wt = prepareWorktree({
      job: {
        id: "wt-test",
        repo,
        worktree: true,
        baseRef: "origin/main",
        startFromOrigin: true,
        initScript: "echo seeded > .seeded-marker",
        keepWorktreeOnFailure: false,
      },
      runId: "20261226T000000Z-abc123",
      stateDir,
      env: process.env,
    });

    expect(wt.createdWorktree).toBe(true);
    expect(wt.resolvedCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(join(wt.workDir, ".seeded-marker"))).toBe(true);

    wt.cleanup();
    expect(existsSync(wt.workDir)).toBe(false);
    const listOut = execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
    });
    expect(listOut).not.toContain("wt-test");
  });

  test("supports local-only repo without origin when base_ref is main", () => {
    const tmp = makeTempDir();
    const { repo } = initGitRepo(join(tmp, "local-repo"), { withBareOrigin: false });
    const stateDir = join(tmp, "state");

    const wt = prepareWorktree({
      job: {
        id: "local-only",
        repo,
        worktree: true,
        baseRef: "main",
        startFromOrigin: true,
        initScript: null,
        keepWorktreeOnFailure: false,
      },
      runId: "20261226T000000Z-def456",
      stateDir,
      env: process.env,
    });
    expect(existsSync(join(wt.workDir, "README.md"))).toBe(true);
    wt.cleanup();
    expect(existsSync(wt.workDir)).toBe(false);
  });

  test("acquireLock rejects active PID overlap and recovers stale dead PID lock", () => {
    const tmp = makeTempDir();
    const lock1 = acquireLock(tmp, "job-a", { pid: process.pid });
    expect(lock1.acquired).toBe(true);

    const lock2 = acquireLock(tmp, "job-a", { pid: process.pid });
    expect(lock2.acquired).toBe(false);
    expect(lock2.holder?.pid).toBe(process.pid);
    lock1.release();

    // Write a stale lock for an impossible dead PID and confirm recovery.
    writeFileSync(
      join(tmp, "locks", "job-a.lock"),
      JSON.stringify({ pid: 99999999, job_id: "job-a", acquired_at: "2026-01-01T00:00:00Z" }),
    );
    const lock3 = acquireLock(tmp, "job-a", { pid: process.pid });
    expect(lock3.acquired).toBe(true);
    lock3.release();
  });

  test("isTransientGitFetchError matches transient DNS/network/TLS errors and rejects permanent errors", () => {
    expect(
      isTransientGitFetchError({
        status: 128,
        stdout: "",
        stderr:
          "ssh: Could not resolve hostname github.com: nodename nor servname provided, or not known\nfatal: Could not read from remote repository.",
      }),
    ).toBe(true);
    expect(
      isTransientGitFetchError({
        status: 128,
        stdout: "",
        stderr: "fatal: unable to access 'https://github.com/org/repo.git/': Could not resolve host: github.com",
      }),
    ).toBe(true);
    expect(
      isTransientGitFetchError({
        status: 128,
        stdout: "",
        stderr: "kex_exchange_identification: read: Connection reset by peer",
      }),
    ).toBe(true);
    expect(
      isTransientGitFetchError({
        status: 128,
        stdout: "",
        stderr: "fatal: unable to access 'https://github.com/org/repo.git/': LibreSSL SSL_connect: SSL_ERROR_SYSCALL",
      }),
    ).toBe(true);
    expect(
      isTransientGitFetchError({
        status: 128,
        stdout: "",
        stderr: "fatal: unable to access 'https://github.com/org/repo.git/': The requested URL returned error: 503",
      }),
    ).toBe(true);

    // Non-transient / success / hard spawnSync timeout should not retry.
    expect(isTransientGitFetchError({ status: 0, stdout: "", stderr: "" })).toBe(false);
    expect(
      isTransientGitFetchError({
        status: null,
        stdout: "",
        stderr: "ssh: Could not resolve hostname github.com",
        error: { code: "ETIMEDOUT", message: "spawnSync git ETIMEDOUT" },
      }),
    ).toBe(false);
    expect(
      isTransientGitFetchError({
        status: 128,
        stdout: "",
        stderr: "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
      }),
    ).toBe(false);
    expect(
      isTransientGitFetchError({
        status: 128,
        stdout: "",
        stderr: "fatal: couldn't find remote ref nonexistent-branch",
      }),
    ).toBe(false);
  });

  test("prepareWorktree retries transient git fetch DNS failures with bounded backoff and succeeds", () => {
    const tmp = makeTempDir();
    const { repo } = initGitRepo(join(tmp, "repo"), { withBareOrigin: true });
    const stateDir = join(tmp, "state");

    let fetchCalls = 0;
    const sleeps = [];
    const stderrLines = [];
    const dnsStderr =
      "ssh: Could not resolve hostname github.com: nodename nor servname provided, or not known\n" +
      "fatal: Could not read from remote repository.\n";

    const wt = prepareWorktree({
      job: {
        id: "retry-ok",
        repo,
        worktree: true,
        baseRef: "origin/main",
        startFromOrigin: true,
        initScript: null,
        keepWorktreeOnFailure: false,
      },
      runId: "20261229T010000Z-abc123",
      stateDir,
      env: process.env,
      sleepSyncImpl: (ms) => sleeps.push(ms),
      logStderr: (line) => stderrLines.push(line),
      execSyncImpl: (cmd, args, opts) => {
        if (cmd === "git" && args.includes("fetch")) {
          fetchCalls += 1;
          if (fetchCalls <= 2) {
            return { status: 128, stdout: "", stderr: dnsStderr };
          }
        }
        return spawnSync(cmd, args, { encoding: "utf8", ...opts });
      },
    });

    try {
      expect(wt.createdWorktree).toBe(true);
      expect(wt.resolvedCommit).toMatch(/^[0-9a-f]{40}$/);
      expect(fetchCalls).toBe(3);
      expect(sleeps).toEqual(GIT_FETCH_RETRY_BACKOFFS_MS.slice(0, 2));
      expect(wt.fetchAttempts).toBe(3);
      expect(wt.fetchRetries).toHaveLength(2);
      expect(wt.fetchRetries[0]).toMatchObject({
        attempt: 1,
        exit_code: 128,
        delay_ms: GIT_FETCH_RETRY_BACKOFFS_MS[0],
      });
      expect(wt.fetchRetries[0].error).toContain("Could not resolve hostname github.com");
      expect(wt.fetchRetries[1]).toMatchObject({
        attempt: 2,
        exit_code: 128,
        delay_ms: GIT_FETCH_RETRY_BACKOFFS_MS[1],
      });
      expect(stderrLines).toHaveLength(2);
      expect(stderrLines[0]).toContain("attempt 1/4, transient");
      expect(stderrLines[0]).toContain("retrying in 5s");
      expect(stderrLines[1]).toContain("attempt 2/4, transient");
      expect(stderrLines[1]).toContain("retrying in 15s");
    } finally {
      wt.cleanup();
    }
  });

  test("prepareWorktree throws with attempt metadata when transient git fetch retries are exhausted", () => {
    const tmp = makeTempDir();
    const { repo } = initGitRepo(join(tmp, "repo"), { withBareOrigin: true });
    const stateDir = join(tmp, "state");

    let fetchCalls = 0;
    const sleeps = [];
    const stderrLines = [];
    const dnsStderr =
      "ssh: Could not resolve hostname github.com: nodename nor servname provided, or not known\n";

    let caught = null;
    try {
      prepareWorktree({
        job: {
          id: "retry-exhaust",
          repo,
          worktree: true,
          baseRef: "origin/main",
          startFromOrigin: true,
          initScript: null,
          keepWorktreeOnFailure: false,
        },
        runId: "20261229T020000Z-def456",
        stateDir,
        env: process.env,
        sleepSyncImpl: (ms) => sleeps.push(ms),
        logStderr: (line) => stderrLines.push(line),
        execSyncImpl: (cmd, args, opts) => {
          if (cmd === "git" && args.includes("fetch")) {
            fetchCalls += 1;
            return { status: 128, stdout: "", stderr: dnsStderr };
          }
          return spawnSync(cmd, args, { encoding: "utf8", ...opts });
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).not.toBeNull();
    expect(caught.message).toContain(`git fetch origin main failed in ${repo} after 4 attempts`);
    expect(caught.message).toContain("Could not resolve hostname github.com");
    expect(caught.fetchAttempts).toBe(4);
    expect(caught.fetchRetries).toHaveLength(3);
    expect(fetchCalls).toBe(4);
    expect(sleeps).toEqual([...GIT_FETCH_RETRY_BACKOFFS_MS]);
    expect(stderrLines).toHaveLength(3);
    expect(stderrLines[2]).toContain("attempt 3/4, transient");
    expect(stderrLines[2]).toContain("retrying in 30s");
  });

  test("prepareWorktree fails fast without retrying non-transient git fetch errors", () => {
    const tmp = makeTempDir();
    const { repo } = initGitRepo(join(tmp, "repo"), { withBareOrigin: true });
    const stateDir = join(tmp, "state");

    let fetchCalls = 0;
    const sleeps = [];
    const stderrLines = [];

    let caught = null;
    try {
      prepareWorktree({
        job: {
          id: "perm-fail",
          repo,
          worktree: true,
          baseRef: "origin/main",
          startFromOrigin: true,
          initScript: null,
          keepWorktreeOnFailure: false,
        },
        runId: "20261229T030000Z-999999",
        stateDir,
        env: process.env,
        sleepSyncImpl: (ms) => sleeps.push(ms),
        logStderr: (line) => stderrLines.push(line),
        execSyncImpl: (cmd, args, opts) => {
          if (cmd === "git" && args.includes("fetch")) {
            fetchCalls += 1;
            return {
              status: 128,
              stdout: "",
              stderr: "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
            };
          }
          return spawnSync(cmd, args, { encoding: "utf8", ...opts });
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).not.toBeNull();
    expect(caught.message).toContain(`git fetch origin main failed in ${repo}:`);
    expect(caught.message).not.toContain("after");
    expect(caught.fetchAttempts).toBe(1);
    expect(caught.fetchRetries).toEqual([]);
    expect(fetchCalls).toBe(1);
    expect(sleeps).toEqual([]);
    expect(stderrLines).toEqual([]);
  });

  test("fetchOriginBranchWithRetry stops immediately if a transient error transitions to a permanent error", () => {
    const responses = [
      { status: 128, stdout: "", stderr: "kex_exchange_identification: Connection closed by remote host" },
      { status: 128, stdout: "", stderr: "fatal: couldn't find remote ref main" },
    ];
    let idx = 0;
    const sleeps = [];
    const logs = [];
    const res = fetchOriginBranchWithRetry({
      git: () => responses[idx++],
      repo: "/tmp/repo",
      branchName: "main",
      retryBackoffsMs: [1000, 2000, 4000],
      sleepSyncImpl: (ms) => sleeps.push(ms),
      logStderr: (line) => logs.push(line),
    });
    expect(res.attempts).toBe(2);
    expect(res.retries).toHaveLength(1);
    expect(sleeps).toEqual([1000]);
    expect(logs).toHaveLength(1);
    expect(res.fetchRes.stderr).toContain("couldn't find remote ref");

    // Also exercise the real defaultSleepSync path with a tiny 1ms backoff.
    let calls = 0;
    const realSleepRes = fetchOriginBranchWithRetry({
      git: () => {
        calls += 1;
        return calls === 1
          ? { status: 128, stdout: "", stderr: "ssh: connect to host github.com port 22: Operation timed out" }
          : { status: 0, stdout: "", stderr: "" };
      },
      repo: "/tmp/repo",
      branchName: "main",
      retryBackoffsMs: [1],
      logStderr: () => {},
    });
    expect(realSleepRes.attempts).toBe(2);
    expect(realSleepRes.fetchRes.status).toBe(0);
    expect(realSleepRes.retries).toHaveLength(1);
  });
});

describe("end-to-end execution, Trail Rule records, and failure/recovery alerting", () => {
  function setupConfig(tmp, repo, overrides = {}) {
    const configPath = join(tmp, "schedules.toml");
    writeFileSync(
      configPath,
      `
[defaults]
model = "gemini-4-neon"
effort = "high"
timeout_ms = 60000
alert_board = "dotfiles"
retention_runs = 2

[[job]]
id = "demo-job"
title = "Demo Scheduled Job"
enabled = true
repo = "${repo}"
worktree = true
base_ref = "origin/main"
start_from_origin = true
prompt = "Inspect the repo and report status."
${overrides.extraJobToml || ""}

[job.schedule]
hour = 9
minute = 30
`,
    );
    return loadConfig(configPath, { home: tmp });
  }

  test("success run preserves gemini-4-neon high, writes Trail Rule artifacts, and strips cockpit/board session env", async () => {
    const tmp = makeTempDir();
    const { repo } = initGitRepo(join(tmp, "repo"), { withBareOrigin: true });
    const stateDir = join(tmp, "state");
    const boardHome = join(tmp, "board-home");
    const config = setupConfig(tmp, repo);

    const capturedCalls = [];
    const boardCalls = [];
    const boardCallEnvs = [];

    const strippedVars = [
      "T3CODE_THREAD_ID",
      "T3_CUSTOM_VAR",
      "CLAUDE_SESSION_ID",
      "ORCA_AGENT_SESSION_ID",
      "ORCA_STRUCTURED_SESSION",
      "ORCA_ENVIRONMENT",
      "ORCA_PAIRING_CODE",
      "HERDR_SESSION_ID",
      "HERDR_THREAD_ID",
      "ANTIGRAVITY_CONVERSATION_ID",
      "BOARD_RUN_ID",
      "BOARD_SESSION_ID",
      "AGY_RUN_ACTIVE",
      "AGY_RUN_POLICY_FILE",
      "AGY_ACP_PORT",
      "GEMINI_API_KEY",
      "AGENT_BOARD_HOOKS",
    ];

    const res = await runScheduledJob({
      config,
      jobId: "demo-job",
      home: tmp,
      stateDir,
      env: {
        ...process.env,
        FACTORY_HOST: "air",
        BOARD_HOME: boardHome,
        T3CODE_THREAD_ID: "t3-leaked",
        T3_CUSTOM_VAR: "t3-prefix-leaked",
        CLAUDE_SESSION_ID: "claude-leaked",
        ORCA_AGENT_SESSION_ID: "orca-sess-leaked",
        ORCA_STRUCTURED_SESSION: "1",
        ORCA_ENVIRONMENT: "orca-env-leaked",
        ORCA_PAIRING_CODE: "orca-pair-leaked",
        HERDR_SESSION_ID: "herdr-sess-leaked",
        HERDR_THREAD_ID: "herdr-thread-leaked",
        ANTIGRAVITY_CONVERSATION_ID: "agy-conv-leaked",
        BOARD_RUN_ID: "board-run-leaked",
        BOARD_SESSION_ID: "board-sess-leaked",
        AGY_RUN_ACTIVE: "1",
        AGY_RUN_POLICY_FILE: "/tmp/policy.json",
        AGY_ACP_PORT: "12345",
        GEMINI_API_KEY: "secret-key",
        AGENT_BOARD_HOOKS: "1",
      },
      agyRunOverride: "/fake/agy-run",
      boardBinOverride: "/fake/board",
      osascriptBin: null,
      execSyncImpl: (cmd, args, opts) => {
        if (cmd === "/fake/board") {
          boardCalls.push(args);
          boardCallEnvs.push(opts?.env);
          return { status: 0, stdout: "{}", stderr: "" };
        }
        return spawnSync(cmd, args, { encoding: "utf8", ...opts });
      },
      spawnAgyImpl: async (call) => {
        capturedCalls.push(call);
        return {
          code: 0,
          signal: null,
          timedOut: false,
          stderr: "",
          stdout: JSON.stringify({
            is_error: false,
            text: "All green.\nOpen items: none",
            model: "gemini-4-neon",
            observed_model: "gemini-4-neon-high",
            effort: "high",
            efforts: { high: 2 },
            num_turns: 1,
            duration_ms: 4200,
            session_id: "sess-123",
          }),
        };
      },
    });

    expect(res.status).toBe("ok");
    expect(res.exitCode).toBe(0);
    expect(capturedCalls).toHaveLength(1);
    expect(boardCallEnvs.length).toBeGreaterThan(0);
    expect(capturedCalls[0].args).toContain("--model");
    expect(capturedCalls[0].args).toContain("gemini-4-neon");
    expect(capturedCalls[0].args).toContain("--effort");
    expect(capturedCalls[0].args).toContain("high");
    expect(capturedCalls[0].args).toContain("--full-access");
    for (const childEnv of [capturedCalls[0].env, ...boardCallEnvs]) {
      expect(childEnv.BOARD_AGENT).toBe("script:sched-demo-job-air");
      expect(childEnv.BOARD_HOME).toBe(boardHome);
      for (const key of strippedVars) {
        expect(childEnv[key]).toBeUndefined();
      }
      expect(detectSession(childEnv).hasSession).toBe(false);
    }
    expect(boardCalls.some((a) => a.includes("--register") && a.includes("status"))).toBe(true);

    const events = readFileSync(join(stateDir, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe("run_succeeded");
    expect(events[0].observed_model).toBe("gemini-4-neon-high");
    expect(events[0].efforts).toEqual({ high: 2 });

    const state = loadState(stateDir);
    expect(state.jobs["demo-job"].last_status).toBe("ok");
    expect(state.jobs["demo-job"].last_observed_model).toBe("gemini-4-neon-high");
    expect(existsSync(join(stateDir, "runs", "demo-job", "latest.json"))).toBe(true);
    expect(existsSync(join(stateDir, "runs", "demo-job", "latest.md"))).toBe(true);
  });

  test("failure -> consecutive failure -> recovery opens ask, replaces without duplicate, then auto-withdraws", async () => {
    const tmp = makeTempDir();
    const { repo } = initGitRepo(join(tmp, "repo"), { withBareOrigin: true });
    const stateDir = join(tmp, "state");
    const config = setupConfig(tmp, repo);

    let nextAskId = 100;
    const boardOps = [];
    const osascriptCalls = [];

    const fakeExec = (cmd, args, opts) => {
      if (cmd === "/fake/board") {
        boardOps.push(args);
        if (args.includes("ask")) {
          const id = ++nextAskId;
          return { status: 0, stdout: JSON.stringify({ id }), stderr: "" };
        }
        return { status: 0, stdout: "{}", stderr: "" };
      }
      if (cmd === "/fake/osascript") {
        osascriptCalls.push(args);
        return { status: 0, stdout: "", stderr: "" };
      }
      return spawnSync(cmd, args, { encoding: "utf8", ...opts });
    };

    // Pass fake osascript file so existsSync passes.
    const fakeOsa = join(tmp, "osascript");
    writeFileSync(fakeOsa, "#!/bin/sh\nexit 0\n");

    // 1. First failure -> opens ask #101
    const fail1 = await runScheduledJob({
      config,
      jobId: "demo-job",
      home: tmp,
      stateDir,
      env: { ...process.env, FACTORY_HOST: "air" },
      agyRunOverride: "/fake/agy-run",
      boardBinOverride: "/fake/board",
      osascriptBin: fakeOsa,
      execSyncImpl: (cmd, args, opts) =>
        cmd === fakeOsa
          ? (osascriptCalls.push(args), { status: 0, stdout: "", stderr: "" })
          : fakeExec(cmd, args, opts),
      spawnAgyImpl: async () => ({
        code: 1,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "agy auth error",
      }),
    });
    expect(fail1.status).toBe("failed");
    expect(fail1.exitCode).toBe(1);
    expect(fail1.record.alert_ask_id).toBe(101);
    expect(fail1.record.consecutive_failures).toBe(1);
    expect(osascriptCalls).toHaveLength(1);

    // 2. Second failure (timeout) -> withdraws #101 and opens #102
    const fail2 = await runScheduledJob({
      config,
      jobId: "demo-job",
      home: tmp,
      stateDir,
      env: { ...process.env, FACTORY_HOST: "air" },
      agyRunOverride: "/fake/agy-run",
      boardBinOverride: "/fake/board",
      osascriptBin: fakeOsa,
      execSyncImpl: (cmd, args, opts) =>
        cmd === fakeOsa
          ? (osascriptCalls.push(args), { status: 0, stdout: "", stderr: "" })
          : fakeExec(cmd, args, opts),
      spawnAgyImpl: async () => ({
        code: AGY_TIMEOUT_EXIT_CODE,
        signal: null,
        timedOut: true,
        stdout: "",
        stderr: "timed out",
      }),
    });
    expect(fail2.status).toBe("timeout");
    expect(fail2.exitCode).toBe(AGY_TIMEOUT_EXIT_CODE);
    expect(fail2.record.alert_ask_id).toBe(102);
    expect(fail2.record.consecutive_failures).toBe(2);
    expect(boardOps.some((a) => a.includes("withdraw") && a.includes("101"))).toBe(true);

    // 3. Recovery -> auto-withdraws #102 and clears consecutive_failures; retention prunes oldest artifact
    const ok = await runScheduledJob({
      config,
      jobId: "demo-job",
      home: tmp,
      stateDir,
      env: { ...process.env, FACTORY_HOST: "air" },
      agyRunOverride: "/fake/agy-run",
      boardBinOverride: "/fake/board",
      osascriptBin: fakeOsa,
      execSyncImpl: fakeExec,
      spawnAgyImpl: async () => ({
        code: 0,
        signal: null,
        timedOut: false,
        stderr: "",
        stdout: JSON.stringify({
          is_error: false,
          text: "Recovered",
          model: "gemini-4-neon",
          observed_model: "gemini-4-neon-high",
          effort: "high",
          efforts: { high: 1 },
        }),
      }),
    });
    expect(ok.status).toBe("ok");
    expect(ok.record.alert_ask_id).toBeNull();
    expect(ok.record.alert_withdrawn).toBe(true);
    expect(ok.record.consecutive_failures).toBe(0);
    expect(boardOps.some((a) => a.includes("withdraw") && a.includes("102"))).toBe(true);

    const runFiles = readdirSync(join(stateDir, "runs", "demo-job")).filter(
      (f) => f.endsWith(".json") && f !== "latest.json",
    );
    expect(runFiles).toHaveLength(2); // retention_runs = 2
  });

  test("overlap skip writes Trail Rule skipped_overlap event and exits 0", async () => {
    const tmp = makeTempDir();
    const { repo } = initGitRepo(join(tmp, "repo"), { withBareOrigin: true });
    const stateDir = join(tmp, "state");
    const config = setupConfig(tmp, repo);
    const held = acquireLock(stateDir, "demo-job", { pid: process.pid });

    try {
      const res = await runScheduledJob({
        config,
        jobId: "demo-job",
        home: tmp,
        stateDir,
        env: { ...process.env, FACTORY_HOST: "air" },
      });
      expect(res.status).toBe("skipped_overlap");
      expect(res.exitCode).toBe(0);
      const events = readFileSync(join(stateDir, "events.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      expect(events[0].event).toBe("skipped_overlap");
      expect(events[0].holder_pid).toBe(process.pid);
    } finally {
      held.release();
    }
  });

  test("releases lock without writing artifacts when post-lock mkdirSync or runBoardCommand throws", async () => {
    // 1. mkdirSync(runDir) fails because <stateDir>/runs is a regular file.
    const tmp1 = makeTempDir();
    const { repo: repo1 } = initGitRepo(join(tmp1, "repo"), { withBareOrigin: true });
    const stateDir1 = join(tmp1, "state");
    mkdirSync(stateDir1, { recursive: true });
    writeFileSync(join(stateDir1, "runs"), "not-a-directory");
    const config1 = setupConfig(tmp1, repo1);
    const lockPath1 = join(stateDir1, "locks", "demo-job.lock");

    let spawnCalled1 = false;
    await expect(
      runScheduledJob({
        config: config1,
        jobId: "demo-job",
        home: tmp1,
        stateDir: stateDir1,
        env: { ...process.env, FACTORY_HOST: "air" },
        boardBinOverride: null,
        osascriptBin: null,
        spawnAgyImpl: async () => {
          spawnCalled1 = true;
          return { code: 0, signal: null, timedOut: false, stdout: "{}", stderr: "" };
        },
      }),
    ).rejects.toThrow();

    expect(spawnCalled1).toBe(false);
    expect(existsSync(lockPath1)).toBe(false);
    expect(existsSync(join(stateDir1, "events.jsonl"))).toBe(false);
    expect(existsSync(join(stateDir1, "state.json"))).toBe(false);
    const reacquired1 = acquireLock(stateDir1, "demo-job", { pid: process.pid });
    expect(reacquired1.acquired).toBe(true);
    reacquired1.release();

    // 2. runBoardCommand throws during pre-registration after acquireLock succeeds.
    const tmp2 = makeTempDir();
    const { repo: repo2 } = initGitRepo(join(tmp2, "repo"), { withBareOrigin: true });
    const stateDir2 = join(tmp2, "state");
    const config2 = setupConfig(tmp2, repo2);
    const lockPath2 = join(stateDir2, "locks", "demo-job.lock");

    let spawnCalled2 = false;
    await expect(
      runScheduledJob({
        config: config2,
        jobId: "demo-job",
        home: tmp2,
        stateDir: stateDir2,
        env: { ...process.env, FACTORY_HOST: "air" },
        boardBinOverride: "/fake/board",
        osascriptBin: null,
        execSyncImpl: (cmd, args, opts) => {
          if (cmd === "/fake/board") {
            expect(existsSync(lockPath2)).toBe(true);
            throw new Error("board pre-registration boom");
          }
          return spawnSync(cmd, args, { encoding: "utf8", ...opts });
        },
        spawnAgyImpl: async () => {
          spawnCalled2 = true;
          return { code: 0, signal: null, timedOut: false, stdout: "{}", stderr: "" };
        },
      }),
    ).rejects.toThrow(/board pre-registration boom/);

    expect(spawnCalled2).toBe(false);
    expect(existsSync(lockPath2)).toBe(false);
    expect(existsSync(join(stateDir2, "runs", "demo-job", "latest.json"))).toBe(false);
    expect(existsSync(join(stateDir2, "events.jsonl"))).toBe(false);
    expect(existsSync(join(stateDir2, "state.json"))).toBe(false);
    const reacquired2 = acquireLock(stateDir2, "demo-job", { pid: process.pid });
    expect(reacquired2.acquired).toBe(true);
    reacquired2.release();
  });

  test("runScheduledJob records git fetch retry metadata on retry-then-succeed and exhaustion paths", async () => {
    const tmp = makeTempDir();
    const { repo } = initGitRepo(join(tmp, "repo"), { withBareOrigin: true });
    const stateDir = join(tmp, "state");
    const config = setupConfig(tmp, repo);
    const dnsStderr =
      "ssh: Could not resolve hostname github.com: nodename nor servname provided, or not known\n";

    // 1. Transient failure on attempt 1 -> succeeds on attempt 2.
    let fetchAttempt1 = 0;
    const sleeps1 = [];
    const stderr1 = [];
    const okRes = await runScheduledJob({
      config,
      jobId: "demo-job",
      home: tmp,
      stateDir,
      noAlert: true,
      env: { ...process.env, FACTORY_HOST: "air" },
      agyRunOverride: "/fake/agy-run",
      boardBinOverride: null,
      osascriptBin: null,
      fetchRetryBackoffsMs: [5_000, 15_000],
      sleepSyncImpl: (ms) => sleeps1.push(ms),
      logStderr: (line) => stderr1.push(line),
      execSyncImpl: (cmd, args, opts) => {
        if (cmd === "git" && args.includes("fetch")) {
          fetchAttempt1 += 1;
          if (fetchAttempt1 === 1) {
            return { status: 128, stdout: "", stderr: dnsStderr };
          }
        }
        return spawnSync(cmd, args, { encoding: "utf8", ...opts });
      },
      spawnAgyImpl: async () => ({
        code: 0,
        signal: null,
        timedOut: false,
        stderr: "",
        stdout: JSON.stringify({
          is_error: false,
          text: "Recovered after DNS blip.",
          model: "gemini-4-neon",
          observed_model: "gemini-4-neon-high",
          effort: "high",
          efforts: { high: 1 },
        }),
      }),
    });

    expect(okRes.status).toBe("ok");
    expect(sleeps1).toEqual([5_000]);
    expect(stderr1).toHaveLength(1);
    expect(okRes.record.git_fetch_attempts).toBe(2);
    expect(okRes.record.git_fetch_retries).toHaveLength(1);
    expect(okRes.record.git_fetch_retries[0].error).toContain("Could not resolve hostname github.com");

    const okMd = readFileSync(join(stateDir, "runs", "demo-job", "latest.md"), "utf8");
    expect(okMd).toContain("**Git Fetch Retries:** `1` (attempts: `2`)");
    const okInspect = formatInspectReport(inspectScheduledRun({ jobId: "demo-job", home: tmp, stateDir }));
    expect(okInspect).toContain("**Git Fetch Retries:** `1` (attempts: `2`)");

    // 2. All attempts fail with transient DNS error -> run fails without invoking agy-run and persists retry metadata.
    let spawnCalled = false;
    const sleeps2 = [];
    const stderr2 = [];
    const failRes = await runScheduledJob({
      config,
      jobId: "demo-job",
      home: tmp,
      stateDir,
      noAlert: true,
      env: { ...process.env, FACTORY_HOST: "air" },
      agyRunOverride: "/fake/agy-run",
      boardBinOverride: null,
      osascriptBin: null,
      fetchRetryBackoffsMs: [5_000, 15_000, 30_000],
      sleepSyncImpl: (ms) => sleeps2.push(ms),
      logStderr: (line) => stderr2.push(line),
      execSyncImpl: (cmd, args, opts) => {
        if (cmd === "git" && args.includes("fetch")) {
          return { status: 128, stdout: "", stderr: dnsStderr };
        }
        return spawnSync(cmd, args, { encoding: "utf8", ...opts });
      },
      spawnAgyImpl: async () => {
        spawnCalled = true;
        return { code: 0, signal: null, timedOut: false, stdout: "{}", stderr: "" };
      },
    });

    expect(spawnCalled).toBe(false);
    expect(failRes.status).toBe("failed");
    expect(failRes.exitCode).toBe(1);
    expect(sleeps2).toEqual([5_000, 15_000, 30_000]);
    expect(stderr2).toHaveLength(3);
    expect(failRes.record.error).toContain("after 4 attempts");
    expect(failRes.record.git_fetch_attempts).toBe(4);
    expect(failRes.record.git_fetch_retries).toHaveLength(3);

    const events = readFileSync(join(stateDir, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(events[0].git_fetch_attempts).toBe(2);
    expect(events[0].git_fetch_retry_count).toBe(1);
    expect(events[1].event).toBe("run_failed");
    expect(events[1].git_fetch_attempts).toBe(4);
    expect(events[1].git_fetch_retry_count).toBe(3);
  });
});

describe("LaunchAgent install, status, and uninstall", () => {
  test("installs enabled jobs, prunes disabled jobs, reports status, and uninstalls cleanly", () => {
    const tmp = makeTempDir();
    const configPath = join(tmp, "schedules.toml");
    writeFileSync(
      configPath,
      `
[[job]]
id = "enabled-job"
title = "Enabled Job"
enabled = true
repo = "${tmp}"
prompt = "Do enabled work"
[job.schedule]
hour = 8
minute = 15

[[job]]
id = "disabled-job"
title = "Disabled Job"
enabled = false
repo = "${tmp}"
prompt = "Do disabled work"
[job.schedule]
hour = 9
minute = 0
`,
    );
    const config = loadConfig(configPath, { home: tmp });
    const launchAgentsDir = join(tmp, "LaunchAgents");
    const stateDir = join(tmp, "state");
    const env = { ...process.env, AGENT_SCHEDULE_LAUNCH_AGENTS: launchAgentsDir };

    const loadedLabels = new Set();
    const launchctlCalls = [];
    const fakeExec = (_cmd, args) => {
      launchctlCalls.push(args);
      if (args[0] === "bootstrap") {
        const label = args[2].split("/").pop().replace(/\.plist$/, "");
        loadedLabels.add(label);
        return { status: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "bootout") {
        const label = args[1].split("/").pop();
        loadedLabels.delete(label);
        return { status: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "print") {
        const label = args[1].split("/").pop();
        return { status: loadedLabels.has(label) ? 0 : 113, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };

    const installed = installJobs({
      config,
      prune: true,
      home: tmp,
      env,
      stateDir,
      execSyncImpl: fakeExec,
    });
    expect(installed.find((r) => r.jobId === "enabled-job")?.action).toBe("installed");
    expect(installed.find((r) => r.jobId === "disabled-job")?.action).toBe("uninstalled_disabled");
    expect(existsSync(join(launchAgentsDir, "com.syz51.agent-schedule.enabled-job.plist"))).toBe(true);

    const status = collectStatus({ config, home: tmp, env, stateDir, execSyncImpl: fakeExec });
    expect(status.find((s) => s.id === "enabled-job")?.loaded).toBe(true);
    expect(status.find((s) => s.id === "disabled-job")?.loaded).toBe(false);

    uninstallJobs({ config, jobIds: ["enabled-job"], home: tmp, env, execSyncImpl: fakeExec });
    expect(existsSync(join(launchAgentsDir, "com.syz51.agent-schedule.enabled-job.plist"))).toBe(false);
    expect(loadedLabels.size).toBe(0);
  });

  test("CLI validate, install, and status support monthly day and days schedules end-to-end", () => {
    const tmp = makeTempDir();
    const configPath = join(tmp, "schedules.toml");
    const launchAgentsDir = join(tmp, "LaunchAgents");
    const stateDir = join(tmp, "state");
    const fakeLaunchctl = join(tmp, "fake-launchctl");
    writeFileSync(
      fakeLaunchctl,
      `#!/bin/sh
if [ "$1" = "print" ]; then
  label="\${2##*/}"
  [ -f "${launchAgentsDir}/\${label}.plist" ] && exit 0 || exit 113
fi
exit 0
`,
      { mode: 0o755 },
    );
    writeFileSync(
      configPath,
      `
[[job]]
id = "monthly-horizon"
title = "Monthly Horizon Scan"
enabled = true
repo = "${tmp}"
prompt = "Run monthly horizon scan."
[job.schedule]
hour = 9
minute = 0
day = 1

[[job]]
id = "semimonthly-check"
title = "Semimonthly Check"
enabled = true
repo = "${tmp}"
prompt = "Run semimonthly check."
[job.schedule]
hour = 8
minute = 30
days = [1, 15]
`,
    );

    const scriptPath = join(import.meta.dir, "agent-schedule.js");
    const cliEnv = {
      ...process.env,
      HOME: tmp,
      AGENT_SCHEDULE_LAUNCH_AGENTS: launchAgentsDir,
      AGENT_SCHEDULE_LAUNCHCTL: fakeLaunchctl,
    };

    const valRes = spawnSync(
      process.execPath,
      [scriptPath, "validate", "--config", configPath, "--json"],
      { encoding: "utf8", env: cliEnv },
    );
    expect(valRes.status, valRes.stderr).toBe(0);
    expect(JSON.parse(valRes.stdout).ok).toBe(true);

    const instRes = spawnSync(
      process.execPath,
      [scriptPath, "install", "--config", configPath, "--state-dir", stateDir, "--json"],
      { encoding: "utf8", env: cliEnv },
    );
    expect(instRes.status, instRes.stderr).toBe(0);
    const installed = JSON.parse(instRes.stdout);
    expect(installed.find((r) => r.jobId === "monthly-horizon")?.schedule).toBe("monthly day 1 09:00");
    expect(installed.find((r) => r.jobId === "semimonthly-check")?.schedule).toBe("monthly days 1,15 08:30");

    const singlePlistPath = join(launchAgentsDir, "com.syz51.agent-schedule.monthly-horizon.plist");
    const multiPlistPath = join(launchAgentsDir, "com.syz51.agent-schedule.semimonthly-check.plist");
    const singleXml = readFileSync(singlePlistPath, "utf8");
    const multiXml = readFileSync(multiPlistPath, "utf8");
    expect(singleXml).toContain("<key>StartCalendarInterval</key>\n\t<dict>");
    expect(singleXml).toContain("<key>Day</key>\n\t\t<integer>1</integer>");
    expect(singleXml).not.toContain("<key>StartCalendarInterval</key>\n\t<array>");
    expect(multiXml).toContain("<key>StartCalendarInterval</key>\n\t<array>");
    expect(multiXml).toContain("<key>Day</key>\n\t\t\t<integer>1</integer>");
    expect(multiXml).toContain("<key>Day</key>\n\t\t\t<integer>15</integer>");

    if (process.platform === "darwin" && existsSync("/usr/bin/plutil")) {
      for (const p of [singlePlistPath, multiPlistPath]) {
        const lint = spawnSync("/usr/bin/plutil", ["-lint", p], { encoding: "utf8" });
        expect(lint.status, lint.stderr || lint.stdout).toBe(0);
      }
    }

    const statusRes = spawnSync(
      process.execPath,
      [scriptPath, "status", "--config", configPath, "--state-dir", stateDir, "--json"],
      { encoding: "utf8", env: cliEnv },
    );
    expect(statusRes.status, statusRes.stderr).toBe(0);
    const statusRows = JSON.parse(statusRes.stdout);
    expect(statusRows.find((r) => r.id === "monthly-horizon")).toMatchObject({
      schedule: "monthly day 1 09:00",
      plistExists: true,
      loaded: true,
    });
    expect(statusRows.find((r) => r.id === "semimonthly-check")).toMatchObject({
      schedule: "monthly days 1,15 08:30",
      plistExists: true,
      loaded: true,
    });
  });

  test("defaultProgramArguments supports both direct bun script and custom launcher", () => {
    expect(
      defaultProgramArguments({
        jobId: "j1",
        configPath: "/etc/s.toml",
        launcher: "/opt/bin/run-schedule.sh",
      }),
    ).toEqual(["/opt/bin/run-schedule.sh", "run", "j1", "--config", "/etc/s.toml"]);

    const sys = buildHeadlessSystemPrompt({
      job: {
        id: "j1",
        label: "com.syz51.agent-schedule.j1",
        model: "gemini-4-neon",
        effort: "high",
        systemAppend: "Extra rule.",
      },
      boardAgent: "script:sched-j1-air",
      workDir: "/tmp/wt",
    });
    expect(sys).toContain("t3_thread_organize");
    expect(sys).toContain("Extra rule.");
  });
});

describe("lossless conversation_id/transcript_path persistence and agent-schedule inspect", () => {
  function writeBrainTranscript(home, convId, { fullEntries = null, compactEntries = null } = {}) {
    const logsDir = join(home, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    let fullPath = null;
    let compactPath = null;
    if (fullEntries) {
      fullPath = join(logsDir, "transcript_full.jsonl");
      writeFileSync(fullPath, fullEntries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    }
    if (compactEntries) {
      compactPath = join(logsDir, "transcript.jsonl");
      writeFileSync(compactPath, compactEntries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    }
    return { logsDir, fullPath, compactPath };
  }

  test("runScheduledJob persists lossless conversation_id and transcript_path across latest.json, events.jsonl, and state.json", async () => {
    const tmp = makeTempDir();
    const { repo } = initGitRepo(join(tmp, "repo"), { withBareOrigin: true });
    const stateDir = join(tmp, "state");
    const configPath = join(tmp, "schedules.toml");
    writeFileSync(
      configPath,
      `
[[job]]
id = "audit-job"
title = "Lossless Audit Job"
enabled = true
repo = "${repo}"
worktree = true
base_ref = "origin/main"
start_from_origin = true
prompt = "Audit everything."
[job.schedule]
hour = 8
minute = 0
`,
    );
    const config = loadConfig(configPath, { home: tmp });
    const convId = "conv-lossless-1234";
    const fullEntries = [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-26T00:00:00Z", content: "Audit everything." },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-26T00:00:02Z",
        model: "gemini-4-neon-high",
        input_tokens: 1200,
        output_tokens: 300,
        cache_read_tokens: 500,
        thinking: "Checking git log and full untruncated diff details.",
        tool_calls: [{ name: "run_command", args: { CommandLine: "git status -sb" } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-26T00:00:03Z",
        exit_code: 0,
        content: "FULL_UNTRUNCATED_TOOL_OUTPUT_TOKEN_XYZ",
      },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-26T00:00:05Z",
        model: "gemini-4-neon-high",
        content: "Final lossless summary.\nOpen items: none",
      },
    ];
    const compactEntries = [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "Audit everything." },
      { step_index: 2, type: "GENERIC", status: "DONE", content: "TRUNCATED...", truncated_fields: ["content"] },
    ];
    const { fullPath, compactPath } = writeBrainTranscript(tmp, convId, { fullEntries, compactEntries });

    const res = await runScheduledJob({
      config,
      jobId: "audit-job",
      home: tmp,
      stateDir,
      env: { ...process.env, FACTORY_HOST: "air" },
      agyRunOverride: "/fake/agy-run",
      boardBinOverride: null,
      osascriptBin: null,
      spawnAgyImpl: async () => ({
        code: 0,
        signal: null,
        timedOut: false,
        stderr: "",
        stdout: JSON.stringify({
          is_error: false,
          text: "Final lossless summary.\nOpen items: none",
          model: "gemini-4-neon",
          observed_model: "gemini-4-neon-high",
          effort: "high",
          efforts: { high: 2 },
          num_turns: 1,
          session_id: convId,
          conversation_id: convId,
        }),
      }),
    });

    expect(res.status).toBe("ok");
    expect(res.record.conversation_id).toBe(convId);
    expect(res.record.transcript_path).toBe(fullPath);
    expect(res.record.transcript_full_path).toBe(fullPath);
    expect(res.record.transcript_compact_path).toBe(compactPath);

    // Verified in latest.json
    const latest = JSON.parse(readFileSync(join(stateDir, "runs", "audit-job", "latest.json"), "utf8"));
    expect(latest.conversation_id).toBe(convId);
    expect(latest.transcript_path).toBe(fullPath);

    // Verified in latest.md
    const latestMd = readFileSync(join(stateDir, "runs", "audit-job", "latest.md"), "utf8");
    expect(latestMd).toContain(convId);
    expect(latestMd).toContain(fullPath);

    // Verified in events.jsonl
    const events = readFileSync(join(stateDir, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(events[0].conversation_id).toBe(convId);
    expect(events[0].transcript_path).toBe(fullPath);
    expect(events[0].transcript_full_path).toBe(fullPath);

    // Verified in state.json and collectStatus
    const state = loadState(stateDir);
    expect(state.jobs["audit-job"].last_conversation_id).toBe(convId);
    expect(state.jobs["audit-job"].last_transcript_path).toBe(fullPath);
    const status = collectStatus({
      config,
      home: tmp,
      stateDir,
      execSyncImpl: () => ({ status: 113, stdout: "", stderr: "" }),
    });
    expect(status[0].lastConversationId).toBe(convId);
    expect(status[0].lastTranscriptPath).toBe(fullPath);

    // inspectScheduledRun reads lossless transcript_full.jsonl by default
    const audit = inspectScheduledRun({ jobId: "audit-job", home: tmp, stateDir });
    expect(audit.conversation_id).toBe(convId);
    expect(audit.transcript_exists).toBe(true);
    expect(audit.transcript_lossless).toBe(true);
    expect(audit.selected_transcript_path).toBe(fullPath);
    expect(audit.transcript_summary.total_steps).toBe(4);
    expect(audit.transcript_summary.tool_calls).toBe(1);

    const rendered = formatInspectReport(audit);
    expect(rendered).toContain(convId);
    expect(rendered).toContain("FULL_UNTRUNCATED_TOOL_OUTPUT_TOKEN_XYZ");
    expect(rendered).toContain("Checking git log and full untruncated diff details.");
    expect(rendered).toContain("git status -sb");

    // --no-thinking omits thinking block while keeping tool calls and output
    const noThinking = formatInspectReport(audit, { includeThinking: false });
    expect(noThinking).not.toContain("Checking git log and full untruncated diff details.");
    expect(noThinking).toContain("FULL_UNTRUNCATED_TOOL_OUTPUT_TOKEN_XYZ");

    // --compact reads transcript.jsonl and marks truncated step count
    const compactAudit = inspectScheduledRun({ jobId: "audit-job", home: tmp, stateDir, preferCompact: true });
    expect(compactAudit.selected_transcript_path).toBe(compactPath);
    expect(compactAudit.transcript_lossless).toBe(false);
    expect(compactAudit.transcript_summary.truncated_steps).toBe(1);

    // CLI `agent-schedule inspect <job> [--run <id>]` works WITHOUT schedules.toml!
    const scriptPath = join(import.meta.dir, "agent-schedule.js");
    const cliRun = spawnSync(
      process.execPath,
      [scriptPath, "inspect", "audit-job", "--run", res.record.run_id.slice(0, 15), "--state-dir", stateDir, "--json"],
      { encoding: "utf8", env: { ...process.env, HOME: tmp, AGENT_SCHEDULE_CONFIG: join(tmp, "nonexistent.toml") } },
    );
    expect(cliRun.status, cliRun.stderr).toBe(0);
    const parsedCli = JSON.parse(cliRun.stdout);
    expect(parsedCli.run_id).toBe(res.record.run_id);
    expect(parsedCli.conversation_id).toBe(convId);
    expect(parsedCli.transcript_lossless).toBe(true);
    expect(parsedCli.transcript_entries).toHaveLength(4);
  });

  test("failed/timed-out runs still preserve conversation_id and transcript_path, and inspect handles legacy artifacts", async () => {
    const tmp = makeTempDir();
    const { repo } = initGitRepo(join(tmp, "repo"), { withBareOrigin: true });
    const stateDir = join(tmp, "state");
    const configPath = join(tmp, "schedules.toml");
    writeFileSync(
      configPath,
      `
[[job]]
id = "fail-job"
title = "Failing Job"
enabled = true
repo = "${repo}"
worktree = true
base_ref = "origin/main"
start_from_origin = true
prompt = "Try something."
[job.schedule]
hour = 9
minute = 0
`,
    );
    const config = loadConfig(configPath, { home: tmp });
    const convId = "conv-failed-9999";
    const { compactPath } = writeBrainTranscript(tmp, convId, {
      compactEntries: [{ step_index: 0, type: "USER_INPUT", content: "Try something." }],
    });

    const failed = await runScheduledJob({
      config,
      jobId: "fail-job",
      home: tmp,
      stateDir,
      noAlert: true,
      agyRunOverride: "/fake/agy-run",
      boardBinOverride: null,
      osascriptBin: null,
      spawnAgyImpl: async () => ({
        code: AGY_TIMEOUT_EXIT_CODE,
        signal: null,
        timedOut: true,
        stderr: `agy-run error: agy-run timed out after 60000ms (conversation_id=${convId})`,
        stdout: "",
      }),
    });
    expect(failed.status).toBe("timeout");
    expect(failed.record.conversation_id).toBe(convId);
    expect(failed.record.transcript_path).toBe(compactPath);

    // Legacy artifact with only session_id (no conversation_id/transcript_path fields) still resolves live on inspect!
    const legacyConv = "conv-legacy-42";
    const { fullPath: legacyFull } = writeBrainTranscript(tmp, legacyConv, {
      fullEntries: [{ step_index: 0, type: "USER_INPUT", content: "Legacy run prompt" }],
    });
    const legacyDir = join(stateDir, "runs", "legacy-job");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(
      join(legacyDir, "20261225T183831Z-fa6468.json"),
      JSON.stringify({ run_id: "20261225T183831Z-fa6468", job_id: "legacy-job", status: "ok", session_id: legacyConv }),
    );
    const legacyAudit = inspectScheduledRun({ jobId: "legacy-job", home: tmp, stateDir });
    expect(legacyAudit.conversation_id).toBe(legacyConv);
    expect(legacyAudit.selected_transcript_path).toBe(legacyFull);
    expect(legacyAudit.transcript_lossless).toBe(true);
    expect(listJobRuns(stateDir, "legacy-job")).toEqual(["20261225T183831Z-fa6468"]);

    // Reject path traversal in job id, run id, and conversation_id
    expect(() => loadRunArtifact(stateDir, "../evil")).toThrow(/Invalid job id/);
    expect(() => loadRunArtifact(stateDir, "legacy-job", "../evil")).toThrow(/Invalid run id/);
    expect(resolveTranscriptPaths(tmp, "../escape").transcriptPath).toBeNull();
  });
});
