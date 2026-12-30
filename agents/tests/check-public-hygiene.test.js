import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkOutgoingPush,
  classifyRemoteVisibility,
  normalizeRemoteSlug,
  scanDiffText,
} from "../bin/check-public-hygiene.js";

const REPO = join(import.meta.dir, "..", "..");
const BIN = join(REPO, "agents", "bin", "check-public-hygiene");
const HOOK = join(REPO, "agents", "hooks", "guard-git-push.js");

const tempDirs = [];
function makeTempDir(prefix = "public-hygiene-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("agents/bin/check-public-hygiene", () => {
  test("normalizes SSH and HTTPS remote URLs cleanly", () => {
    expect(normalizeRemoteSlug("git@github.com:Acme/MyRepo.git")).toEqual({
      host: "github.com",
      owner: "acme",
      repo: "myrepo",
      slug: "github.com/acme/myrepo",
      shortSlug: "acme/myrepo",
    });
    expect(normalizeRemoteSlug("https://github.com/acme/myrepo.git")).toEqual({
      host: "github.com",
      owner: "acme",
      repo: "myrepo",
      slug: "github.com/acme/myrepo",
      shortSlug: "acme/myrepo",
    });
    expect(normalizeRemoteSlug("/tmp/local-bare.git")).toBeNull();
  });

  test("classifies public vs private remotes with privateRemotes taking precedence and gh fallback", () => {
    const cfg = {
      publicRemotes: new Set(["github.com/acme/pub"]),
      privateRemotes: new Set(["github.com/acme/priv", "github.com/acme/pub"]),
      publicOwners: new Set(["public-org"]),
      literals: ["x"],
      patterns: [],
      skipPaths: [],
      detectViaGh: true,
    };
    // privateRemotes overrides publicRemotes when both match
    expect(classifyRemoteVisibility("git@github.com:acme/pub.git", cfg, { queryGh: () => "public" })).toBe("private");
    expect(classifyRemoteVisibility("https://github.com/public-org/tool.git", cfg, { queryGh: () => "private" })).toBe("public");
    expect(classifyRemoteVisibility("https://github.com/other/repo.git", cfg, { queryGh: () => "public" })).toBe("public");
    expect(classifyRemoteVisibility("https://github.com/other/secret.git", cfg, { queryGh: () => "private" })).toBe("private");
  });

  test("scanDiffText flags only added lines matching configured literals/patterns", () => {
    const cfg = {
      literals: ["private-host.invalid"],
      patterns: [{ label: "corp-code", regex: /\bCORP-\d{4}\b/ }],
      skipPaths: ["fixtures/ignored/"],
    };
    const diff = [
      "commit aabbccdd11223344556677889900aabbccdd1122",
      "diff --git a/docs/guide.md b/docs/guide.md",
      "+++ b/docs/guide.md",
      "@@ -1,2 +1,3 @@",
      "-removed private-host.invalid line",
      "+safe line",
      "+leak to PRIVATE-HOST.INVALID and CORP-9999",
      "diff --git a/fixtures/ignored/test.txt b/fixtures/ignored/test.txt",
      "+++ b/fixtures/ignored/test.txt",
      "@@ -0,0 +1,1 @@",
      "+private-host.invalid",
    ].join("\n");

    const findings = scanDiffText(diff, cfg);
    expect(findings).toEqual([
      { commit: "aabbccdd1122", file: "docs/guide.md", line: 2, rule: "private-literal#1" },
      { commit: "aabbccdd1122", file: "docs/guide.md", line: 2, rule: "corp-code" },
    ]);
  });

  test("end-to-end CLI and guard-git-push hook block private literals on public remote and allow private remote", () => {
    chmodSync(BIN, 0o755);
    const root = makeTempDir();
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    const git = (cwd, ...args) => {
      const r = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
      return r.stdout.trim();
    };

    const pubRemote = join(root, "public.git");
    const privRemote = join(root, "private.git");
    const work = join(root, "work");
    git(root, "init", "-q", "--bare", "-b", "main", pubRemote);
    git(root, "init", "-q", "--bare", "-b", "main", privRemote);
    git(root, "init", "-q", "-b", "main", work);
    writeFileSync(join(work, "README.md"), "# Demo\n", "utf8");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "initial");
    git(work, "remote", "add", "origin", pubRemote);
    git(work, "remote", "add", "private", privRemote);
    git(work, "push", "-q", "-u", "origin", "main");
    git(work, "push", "-q", "private", "main");

    // Add a commit containing a configured private literal
    git(work, "switch", "-q", "-c", "feature");
    writeFileSync(join(work, "notes.txt"), "internal host: acme-private-node.invalid\n", "utf8");
    git(work, "add", "notes.txt");
    git(work, "commit", "-q", "-m", "add note");

    const denyFile = join(root, "public-hygiene-deny.json");
    writeFileSync(
      denyFile,
      JSON.stringify({
        publicRemotes: [pubRemote],
        privateRemotes: [privRemote],
        literals: ["acme-private-node.invalid"],
        detectViaGh: false,
      }),
      "utf8",
    );

    // Direct function check
    const pubCheck = checkOutgoingPush({ dir: work, remote: "origin", refs: ["feature"], denyFile });
    expect(pubCheck.blocked).toBe(true);
    expect(pubCheck.findings).toHaveLength(1);

    const privCheck = checkOutgoingPush({ dir: work, remote: "private", refs: ["feature"], denyFile });
    expect(privCheck.blocked).toBe(false);

    // CLI wrapper check
    const cliBlocked = spawnSync(BIN, ["--dir", work, "--remote", "origin", "--ref", "feature", "--deny-file", denyFile], {
      encoding: "utf8",
      env: gitEnv,
    });
    expect(cliBlocked.status).toBe(2);
    expect(cliBlocked.stderr).toContain("public-hygiene deny pattern");

    const cliAllowed = spawnSync(BIN, ["--dir", work, "--remote", "private", "--ref", "feature", "--deny-file", denyFile], {
      encoding: "utf8",
      env: gitEnv,
    });
    expect(cliAllowed.status).toBe(0);

    // guard-git-push hook process check
    const hookEnv = { ...gitEnv, PUBLIC_HYGIENE_DENY_FILE: denyFile };
    const hookBlocked = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "git push origin feature" },
        cwd: work,
      }),
      encoding: "utf8",
      env: hookEnv,
    });
    expect(hookBlocked.status).toBe(2);
    expect(hookBlocked.stderr).toContain("Blocked by the guard-git-push hook:");
    expect(hookBlocked.stderr).toContain("public-hygiene deny pattern");

    const hookPrivateAllowed = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "git push private feature" },
        cwd: work,
      }),
      encoding: "utf8",
      env: hookEnv,
    });
    expect(hookPrivateAllowed.status).toBe(0);
    expect(hookPrivateAllowed.stderr).toBe("");
  });
});
