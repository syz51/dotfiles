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
    expect(findFileReadViolation({ toolName: "read_file", filePath: vaultFile, cwd: root }, opts)).toBeDefined();
  });
});
