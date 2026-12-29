import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findFileReadViolation, isReadFileTool } from "./guard-file-reads.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "guard-file-reads-test-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("guard-file-reads", () => {
  const home = join(root, "home");
  const secretsDir = join(home, ".local", "state", "agent-board", "secrets");
  const guardedFile = join(secretsDir, "sudo.pass");
  const normalFile = join(home, ".local", "state", "agent-board", "notes.txt");
  const linkToGuarded = join(root, "innocent-link.txt");
  mkdirSync(secretsDir, { recursive: true });
  writeFileSync(guardedFile, "placeholder\n", { mode: 0o600 });
  writeFileSync(normalFile, "ok\n");
  symlinkSync(guardedFile, linkToGuarded);

  test("identifies Antigravity and Claude Code read tools", () => {
    for (const tool of ["Read", "read_file", "view_file", "view_file_outline", "view_code_item"]) {
      expect(isReadFileTool(tool)).toBe(true);
    }
    for (const tool of ["write_file", "edit_file", "run_command", "Bash", ""]) {
      expect(isReadFileTool(tool)).toBe(false);
    }
  });

  test("denies direct, tilde, relative, and symlink reads into ~/.local/state/agent-board/secrets/", () => {
    const opts = { home, env: { HOME: home } };
    expect(findFileReadViolation({ toolName: "read_file", filePath: guardedFile, cwd: root }, opts)).toContain(
      "Never read secret bytes into LLM context",
    );
    expect(
      findFileReadViolation({ toolName: "view_file", filePath: "~/.local/state/agent-board/secrets/sudo.pass", cwd: root }, opts),
    ).toContain("0600 request_secret");
    expect(
      findFileReadViolation({ toolName: "Read", filePath: "./secrets/sudo.pass", cwd: join(home, ".local", "state", "agent-board") }, opts),
    ).toBeDefined();
    expect(
      findFileReadViolation({ toolName: "read_file", filePath: linkToGuarded, cwd: root }, opts),
    ).toContain(guardedFile);
  });

  test("denies reads into XDG_STATE_HOME/agent-board/secrets/ and allows sibling non-secret files", () => {
    const customState = join(root, "xdg-state");
    const customSecret = join(customState, "agent-board", "secrets", "tok.secret");
    mkdirSync(join(customState, "agent-board", "secrets"), { recursive: true });
    writeFileSync(customSecret, "secret\n", { mode: 0o600 });

    const opts = { home, env: { HOME: home, XDG_STATE_HOME: customState } };
    expect(findFileReadViolation({ toolName: "read_file", filePath: customSecret, cwd: root }, opts)).toBeDefined();
    expect(findFileReadViolation({ toolName: "read_file", filePath: normalFile, cwd: root }, opts)).toBeUndefined();
  });

  test("denies reads into Orca antigravity-accounts/vault", () => {
    const vaultDir = join(home, "Library", "Application Support", "orca", "antigravity-accounts", "vault");
    const vaultFile = join(vaultDir, "oauth.enc");
    mkdirSync(vaultDir, { recursive: true });
    writeFileSync(vaultFile, "ciphertext\n", { mode: 0o600 });

    const opts = { home, env: { HOME: home } };
    const reason = findFileReadViolation({ toolName: "read_file", filePath: vaultFile, cwd: root }, opts);
    expect(reason).toContain("lies inside protected secret path");
    expect(reason).toContain("Orca vault/keys");
  });

  test("denies read_file and Read (direct, tilde, .. traversal, symlink) on Orca private key files while allowing sibling metadata", () => {
    const orcaDir = join(home, "Library", "Application Support", "orca");
    const subDir = join(orcaDir, "profiles");
    const e2eeKey = join(orcaDir, "orca-e2ee-keypair.json");
    const authKey = join(orcaDir, "agent-session-authority.key");
    const siblingMeta = join(orcaDir, "orca-profile-index.json");
    const prefixSibling = join(orcaDir, "orca-e2ee-keypair.json.bak");
    const linkToE2ee = join(root, "link-e2ee.json");
    const linkToAuth = join(root, "link-auth.key");
    const linkToOrcaDir = join(root, "link-orca-dir");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(e2eeKey, "{}\n", { mode: 0o600 });
    writeFileSync(authKey, "key\n", { mode: 0o600 });
    writeFileSync(siblingMeta, "{}\n");
    writeFileSync(prefixSibling, "{}\n");
    symlinkSync(e2eeKey, linkToE2ee);
    symlinkSync(authKey, linkToAuth);
    symlinkSync(orcaDir, linkToOrcaDir);

    const opts = { home, env: { HOME: home } };
    for (const [toolName, filePath, cwd, expectedReal] of [
      ["read_file", e2eeKey, root, e2eeKey],
      ["Read", "~/Library/Application Support/orca/orca-e2ee-keypair.json", root, e2eeKey],
      ["read_file", "../orca-e2ee-keypair.json", subDir, e2eeKey],
      ["Read", linkToE2ee, root, e2eeKey],
      ["read_file", join(linkToOrcaDir, "orca-e2ee-keypair.json"), root, e2eeKey],
      ["read_file", authKey, root, authKey],
      ["Read", "~/Library/Application Support/orca/agent-session-authority.key", root, authKey],
      ["read_file", "../agent-session-authority.key", subDir, authKey],
      ["Read", linkToAuth, root, authKey],
      ["read_file", join(linkToOrcaDir, "agent-session-authority.key"), root, authKey],
    ]) {
      const reason = findFileReadViolation({ toolName, filePath, cwd }, opts);
      expect(reason, `${toolName} ${filePath}`).toBeDefined();
      expect(reason).toContain(expectedReal);
      expect(reason).toContain("matches protected secret path");
      expect(reason).toContain("Orca vault/keys");
      expect(reason).toContain("Never read secret bytes into LLM context");
    }

    expect(findFileReadViolation({ toolName: "read_file", filePath: siblingMeta, cwd: root }, opts)).toBeUndefined();
    expect(findFileReadViolation({ toolName: "Read", filePath: prefixSibling, cwd: root }, opts)).toBeUndefined();
  });

  test("denies read_file/Read on ~/.local/share/agent-board/token and $BOARD_HOME/token (direct, tilde, .., symlinks) while allowing worktrees and transcripts", () => {
    const defaultBoardDir = join(home, ".local", "share", "agent-board");
    const defaultWorktreeFile = join(defaultBoardDir, "worktrees", "repo", "run-1", "README.md");
    const defaultTranscriptFile = join(defaultBoardDir, "state", "transcripts", "session.jsonl");
    const defaultToken = join(defaultBoardDir, "token");
    const defaultTokenBak = join(defaultBoardDir, "token.bak");
    const linkToDefaultToken = join(root, "link-default-board-token");
    const linkToDefaultBoardDir = join(root, "link-default-board-dir");

    const customBoardDir = join(root, "custom-board-home");
    const customWorktreeFile = join(customBoardDir, "worktrees", "repo", "run-2", "README.md");
    const customTranscriptFile = join(customBoardDir, "state", "transcripts", "session.jsonl");
    const customToken = join(customBoardDir, "token");
    const customTokenBak = join(customBoardDir, "token.bak");
    const linkToCustomToken = join(root, "link-custom-board-token");
    const linkToCustomBoardDir = join(root, "link-custom-board-dir");

    const tildeBoardDir = join(home, "tilde-board-home");
    const tildeWorktreeFile = join(tildeBoardDir, "worktrees", "repo", "run-3", "README.md");
    const tildeToken = join(tildeBoardDir, "token");

    mkdirSync(join(defaultBoardDir, "worktrees", "repo", "run-1"), { recursive: true });
    mkdirSync(join(defaultBoardDir, "state", "transcripts"), { recursive: true });
    mkdirSync(join(customBoardDir, "worktrees", "repo", "run-2"), { recursive: true });
    mkdirSync(join(customBoardDir, "state", "transcripts"), { recursive: true });
    mkdirSync(join(tildeBoardDir, "worktrees", "repo", "run-3"), { recursive: true });

    writeFileSync(defaultToken, "default-bearer-token\n", { mode: 0o600 });
    writeFileSync(defaultTokenBak, "not-a-secret\n");
    writeFileSync(defaultWorktreeFile, "# worktree ok\n");
    writeFileSync(defaultTranscriptFile, "{}\n");
    symlinkSync(defaultToken, linkToDefaultToken);
    symlinkSync(defaultBoardDir, linkToDefaultBoardDir);

    writeFileSync(customToken, "custom-bearer-token\n", { mode: 0o600 });
    writeFileSync(customTokenBak, "not-a-secret\n");
    writeFileSync(customWorktreeFile, "# custom worktree ok\n");
    writeFileSync(customTranscriptFile, "{}\n");
    symlinkSync(customToken, linkToCustomToken);
    symlinkSync(customBoardDir, linkToCustomBoardDir);

    writeFileSync(tildeToken, "tilde-bearer-token\n", { mode: 0o600 });
    writeFileSync(tildeWorktreeFile, "# tilde worktree ok\n");

    const defaultOpts = { home, env: { HOME: home } };
    for (const [toolName, filePath, cwd] of [
      ["read_file", defaultToken, root],
      ["Read", "~/.local/share/agent-board/token", root],
      ["view_file", "../token", join(defaultBoardDir, "state")],
      ["read_file", linkToDefaultToken, root],
      ["Read", join(linkToDefaultBoardDir, "token"), root],
    ]) {
      const reason = findFileReadViolation({ toolName, filePath, cwd }, defaultOpts);
      expect(reason, `${toolName} ${filePath}`).toBeDefined();
      expect(reason).toContain(defaultToken);
      expect(reason).toContain("matches protected secret path");
      expect(reason).toContain("agent-board device token");
    }
    expect(findFileReadViolation({ toolName: "read_file", filePath: defaultWorktreeFile, cwd: root }, defaultOpts)).toBeUndefined();
    expect(findFileReadViolation({ toolName: "read_file", filePath: defaultTranscriptFile, cwd: root }, defaultOpts)).toBeUndefined();
    expect(findFileReadViolation({ toolName: "Read", filePath: defaultTokenBak, cwd: root }, defaultOpts)).toBeUndefined();

    // When BOARD_HOME is set, both $BOARD_HOME/token and default ~/.local/share/agent-board/token are denied
    const customOpts = { home, env: { HOME: home, BOARD_HOME: customBoardDir } };
    for (const [toolName, filePath, cwd, expectedReal] of [
      ["read_file", customToken, root, customToken],
      ["Read", "../token", join(customBoardDir, "state"), customToken],
      ["read_file", linkToCustomToken, root, customToken],
      ["Read", join(linkToCustomBoardDir, "token"), root, customToken],
      ["read_file", defaultToken, root, defaultToken],
      ["Read", "~/.local/share/agent-board/token", root, defaultToken],
      ["read_file", linkToDefaultToken, root, defaultToken],
    ]) {
      const reason = findFileReadViolation({ toolName, filePath, cwd }, customOpts);
      expect(reason, `custom BOARD_HOME ${toolName} ${filePath}`).toBeDefined();
      expect(reason).toContain(expectedReal);
      expect(reason).toContain("matches protected secret path");
    }
    expect(findFileReadViolation({ toolName: "read_file", filePath: customWorktreeFile, cwd: root }, customOpts)).toBeUndefined();
    expect(findFileReadViolation({ toolName: "read_file", filePath: customTranscriptFile, cwd: root }, customOpts)).toBeUndefined();
    expect(findFileReadViolation({ toolName: "Read", filePath: customTokenBak, cwd: root }, customOpts)).toBeUndefined();
    expect(findFileReadViolation({ toolName: "read_file", filePath: defaultWorktreeFile, cwd: root }, customOpts)).toBeUndefined();

    // Tilde-prefixed BOARD_HOME also denies ~/tilde-board-home/token and default token while allowing worktrees
    const tildeOpts = { home, env: { HOME: home, BOARD_HOME: "~/tilde-board-home" } };
    expect(findFileReadViolation({ toolName: "read_file", filePath: tildeToken, cwd: root }, tildeOpts)).toContain(tildeToken);
    expect(findFileReadViolation({ toolName: "read_file", filePath: defaultToken, cwd: root }, tildeOpts)).toContain(defaultToken);
    expect(findFileReadViolation({ toolName: "read_file", filePath: tildeWorktreeFile, cwd: root }, tildeOpts)).toBeUndefined();
  });
});
