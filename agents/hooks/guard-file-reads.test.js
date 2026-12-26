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
});
