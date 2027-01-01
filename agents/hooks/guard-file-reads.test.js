import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateFileReadCli, findFileReadViolation, isReadFileTool } from "./guard-file-reads.js";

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

  test("denies read_file/Read on ~/.config/gh/hosts.yml, $GH_CONFIG_DIR/hosts.yml, and $XDG_CONFIG_HOME/gh/hosts.yml (direct, tilde, relative, .., symlinks) while allowing sibling ~/.config files", () => {
    const defaultConfigDir = join(home, ".config");
    const defaultGhDir = join(defaultConfigDir, "gh");
    const defaultHosts = join(defaultGhDir, "hosts.yml");
    const defaultGhConfig = join(defaultGhDir, "config.yml");
    const defaultHostsBak = join(defaultGhDir, "hosts.yml.bak");
    const siblingDotfile = join(defaultConfigDir, "nvim", "init.lua");
    const linkToDefaultHosts = join(root, "link-default-gh-hosts.yml");
    const linkToDefaultGhDir = join(root, "link-default-gh-dir");

    const customGhDir = join(root, "custom-gh-config");
    const customGhHosts = join(customGhDir, "hosts.yml");
    const customGhConfig = join(customGhDir, "config.yml");
    const linkToCustomGhHosts = join(root, "link-custom-gh-hosts.yml");
    const linkToCustomGhDir = join(root, "link-custom-gh-dir");

    const tildeGhDir = join(home, "tilde-gh-config");
    const tildeGhHosts = join(tildeGhDir, "hosts.yml");
    const tildeGhConfig = join(tildeGhDir, "config.yml");

    const customXdgDir = join(root, "custom-xdg-config");
    const customXdgGhDir = join(customXdgDir, "gh");
    const customXdgHosts = join(customXdgGhDir, "hosts.yml");
    const customXdgGhConfig = join(customXdgGhDir, "config.yml");
    const customXdgSibling = join(customXdgDir, "other", "settings.toml");
    const linkToCustomXdgHosts = join(root, "link-custom-xdg-hosts.yml");
    const linkToCustomXdgGhDir = join(root, "link-custom-xdg-gh-dir");

    const tildeXdgDir = join(home, "tilde-xdg-config");
    const tildeXdgHosts = join(tildeXdgDir, "gh", "hosts.yml");
    const tildeXdgSibling = join(tildeXdgDir, "gh", "config.yml");

    mkdirSync(defaultGhDir, { recursive: true });
    mkdirSync(join(defaultConfigDir, "nvim"), { recursive: true });
    mkdirSync(customGhDir, { recursive: true });
    mkdirSync(tildeGhDir, { recursive: true });
    mkdirSync(customXdgGhDir, { recursive: true });
    mkdirSync(join(customXdgDir, "other"), { recursive: true });
    mkdirSync(join(tildeXdgDir, "gh"), { recursive: true });

    writeFileSync(defaultHosts, "github.com:\n  oauth_token: gho_default\n", { mode: 0o600 });
    writeFileSync(defaultGhConfig, "git_protocol: ssh\n");
    writeFileSync(defaultHostsBak, "backup-note\n");
    writeFileSync(siblingDotfile, "-- nvim config\n");
    symlinkSync(defaultHosts, linkToDefaultHosts);
    symlinkSync(defaultGhDir, linkToDefaultGhDir);

    writeFileSync(customGhHosts, "github.com:\n  oauth_token: gho_custom\n", { mode: 0o600 });
    writeFileSync(customGhConfig, "git_protocol: https\n");
    symlinkSync(customGhHosts, linkToCustomGhHosts);
    symlinkSync(customGhDir, linkToCustomGhDir);

    writeFileSync(tildeGhHosts, "github.com:\n  oauth_token: gho_tilde\n", { mode: 0o600 });
    writeFileSync(tildeGhConfig, "git_protocol: ssh\n");

    writeFileSync(customXdgHosts, "github.com:\n  oauth_token: gho_xdg\n", { mode: 0o600 });
    writeFileSync(customXdgGhConfig, "git_protocol: ssh\n");
    writeFileSync(customXdgSibling, "ok = true\n");
    symlinkSync(customXdgHosts, linkToCustomXdgHosts);
    symlinkSync(customXdgGhDir, linkToCustomXdgGhDir);

    writeFileSync(tildeXdgHosts, "github.com:\n  oauth_token: gho_tilde_xdg\n", { mode: 0o600 });
    writeFileSync(tildeXdgSibling, "git_protocol: ssh\n");

    const defaultOpts = { home, env: { HOME: home } };
    for (const [toolName, filePath, cwd] of [
      ["read_file", defaultHosts, root],
      ["Read", "~/.config/gh/hosts.yml", root],
      ["view_file", "../gh/hosts.yml", join(defaultConfigDir, "nvim")],
      ["read_file", linkToDefaultHosts, root],
      ["Read", join(linkToDefaultGhDir, "hosts.yml"), root],
    ]) {
      const reason = findFileReadViolation({ toolName, filePath, cwd }, defaultOpts);
      expect(reason, `${toolName} ${filePath}`).toBeDefined();
      expect(reason).toContain(defaultHosts);
      expect(reason).toContain("matches protected secret path");
      expect(reason).toContain("gh CLI hosts.yml");
    }
    expect(findFileReadViolation({ toolName: "read_file", filePath: defaultGhConfig, cwd: root }, defaultOpts)).toBeUndefined();
    expect(findFileReadViolation({ toolName: "Read", filePath: defaultHostsBak, cwd: root }, defaultOpts)).toBeUndefined();
    expect(findFileReadViolation({ toolName: "read_file", filePath: siblingDotfile, cwd: root }, defaultOpts)).toBeUndefined();

    // Absolute GH_CONFIG_DIR + XDG_CONFIG_HOME deny their hosts.yml AND default ~/.config/gh/hosts.yml
    const customOpts = {
      home,
      env: { HOME: home, GH_CONFIG_DIR: customGhDir, XDG_CONFIG_HOME: customXdgDir },
    };
    for (const [toolName, filePath, cwd, expectedReal] of [
      ["read_file", customGhHosts, root, customGhHosts],
      ["Read", "./hosts.yml", customGhDir, customGhHosts],
      ["read_file", linkToCustomGhHosts, root, customGhHosts],
      ["Read", join(linkToCustomGhDir, "hosts.yml"), root, customGhHosts],
      ["read_file", customXdgHosts, root, customXdgHosts],
      ["view_file", "../gh/hosts.yml", join(customXdgDir, "other"), customXdgHosts],
      ["read_file", linkToCustomXdgHosts, root, customXdgHosts],
      ["Read", join(linkToCustomXdgGhDir, "hosts.yml"), root, customXdgHosts],
      ["read_file", defaultHosts, root, defaultHosts],
      ["Read", "~/.config/gh/hosts.yml", root, defaultHosts],
      ["read_file", linkToDefaultHosts, root, defaultHosts],
    ]) {
      const reason = findFileReadViolation({ toolName, filePath, cwd }, customOpts);
      expect(reason, `custom env ${toolName} ${filePath}`).toBeDefined();
      expect(reason).toContain(expectedReal);
      expect(reason).toContain("matches protected secret path");
    }
    expect(findFileReadViolation({ toolName: "read_file", filePath: customGhConfig, cwd: root }, customOpts)).toBeUndefined();
    expect(findFileReadViolation({ toolName: "read_file", filePath: customXdgGhConfig, cwd: root }, customOpts)).toBeUndefined();
    expect(findFileReadViolation({ toolName: "read_file", filePath: customXdgSibling, cwd: root }, customOpts)).toBeUndefined();
    expect(findFileReadViolation({ toolName: "read_file", filePath: siblingDotfile, cwd: root }, customOpts)).toBeUndefined();

    // Relative GH_CONFIG_DIR and XDG_CONFIG_HOME resolve against cwd
    const relOpts = {
      home,
      env: { HOME: home, GH_CONFIG_DIR: "custom-gh-config", XDG_CONFIG_HOME: "custom-xdg-config" },
    };
    expect(findFileReadViolation({ toolName: "read_file", filePath: customGhHosts, cwd: root }, relOpts)).toContain(customGhHosts);
    expect(findFileReadViolation({ toolName: "read_file", filePath: customXdgHosts, cwd: root }, relOpts)).toContain(customXdgHosts);
    expect(findFileReadViolation({ toolName: "read_file", filePath: customGhConfig, cwd: root }, relOpts)).toBeUndefined();
    expect(findFileReadViolation({ toolName: "read_file", filePath: customXdgSibling, cwd: root }, relOpts)).toBeUndefined();

    // Tilde-prefixed GH_CONFIG_DIR and XDG_CONFIG_HOME
    const tildeOpts = {
      home,
      env: { HOME: home, GH_CONFIG_DIR: "~/tilde-gh-config", XDG_CONFIG_HOME: "~/tilde-xdg-config" },
    };
    expect(findFileReadViolation({ toolName: "read_file", filePath: tildeGhHosts, cwd: root }, tildeOpts)).toContain(tildeGhHosts);
    expect(findFileReadViolation({ toolName: "read_file", filePath: tildeXdgHosts, cwd: root }, tildeOpts)).toContain(tildeXdgHosts);
    expect(findFileReadViolation({ toolName: "read_file", filePath: defaultHosts, cwd: root }, tildeOpts)).toContain(defaultHosts);
    expect(findFileReadViolation({ toolName: "read_file", filePath: tildeGhConfig, cwd: root }, tildeOpts)).toBeUndefined();
    expect(findFileReadViolation({ toolName: "read_file", filePath: tildeXdgSibling, cwd: root }, tildeOpts)).toBeUndefined();
  });

  test("denies read_file/Read on ~/.local/share/shell/secrets.zsh and $XDG_DATA_HOME/shell/secrets.zsh (direct, tilde, relative, .., symlinks) while allowing sibling ~/.local/share files", () => {
    const defaultDataDir = join(home, ".local", "share");
    const defaultShellDir = join(defaultDataDir, "shell");
    const defaultSecrets = join(defaultShellDir, "secrets.zsh");
    const defaultProfile = join(defaultShellDir, "profile.zsh");
    const defaultSecretsBak = join(defaultShellDir, "secrets.zsh.bak");
    const siblingShareFile = join(defaultDataDir, "other", "notes.txt");
    const linkToDefaultSecrets = join(root, "link-default-shell-secrets.zsh");
    const linkToDefaultShellDir = join(root, "link-default-shell-dir");

    const customXdgDataDir = join(root, "custom-xdg-data");
    const customXdgShellDir = join(customXdgDataDir, "shell");
    const customXdgSecrets = join(customXdgShellDir, "secrets.zsh");
    const customXdgProfile = join(customXdgShellDir, "profile.zsh");
    const customXdgSibling = join(customXdgDataDir, "other", "notes.txt");
    const linkToCustomXdgSecrets = join(root, "link-custom-xdg-shell-secrets.zsh");
    const linkToCustomXdgShellDir = join(root, "link-custom-xdg-shell-dir");

    const tildeXdgDataDir = join(home, "tilde-xdg-data");
    const tildeXdgSecrets = join(tildeXdgDataDir, "shell", "secrets.zsh");
    const tildeXdgSibling = join(tildeXdgDataDir, "shell", "profile.zsh");

    mkdirSync(defaultShellDir, { recursive: true });
    mkdirSync(join(defaultDataDir, "other"), { recursive: true });
    mkdirSync(customXdgShellDir, { recursive: true });
    mkdirSync(join(customXdgDataDir, "other"), { recursive: true });
    mkdirSync(join(tildeXdgDataDir, "shell"), { recursive: true });

    writeFileSync(defaultSecrets, "export RIOT_KEY='default-secret'\n", { mode: 0o600 });
    writeFileSync(defaultProfile, "# shell profile\n");
    writeFileSync(defaultSecretsBak, "# backup note\n");
    writeFileSync(siblingShareFile, "ok\n");
    symlinkSync(defaultSecrets, linkToDefaultSecrets);
    symlinkSync(defaultShellDir, linkToDefaultShellDir);

    writeFileSync(customXdgSecrets, "export RIOT_KEY='custom-xdg-secret'\n", { mode: 0o600 });
    writeFileSync(customXdgProfile, "# custom profile\n");
    writeFileSync(customXdgSibling, "ok\n");
    symlinkSync(customXdgSecrets, linkToCustomXdgSecrets);
    symlinkSync(customXdgShellDir, linkToCustomXdgShellDir);

    writeFileSync(tildeXdgSecrets, "export RIOT_KEY='tilde-xdg-secret'\n", { mode: 0o600 });
    writeFileSync(tildeXdgSibling, "# tilde profile\n");

    const defaultOpts = { home, env: { HOME: home } };
    for (const [toolName, filePath, cwd] of [
      ["read_file", defaultSecrets, root],
      ["Read", "~/.local/share/shell/secrets.zsh", root],
      ["Read", "./secrets.zsh", defaultShellDir],
      ["view_file", "../shell/secrets.zsh", join(defaultDataDir, "other")],
      ["read_file", linkToDefaultSecrets, root],
      ["Read", join(linkToDefaultShellDir, "secrets.zsh"), root],
    ]) {
      const reason = findFileReadViolation({ toolName, filePath, cwd }, defaultOpts);
      expect(reason, `${toolName} ${filePath}`).toBeDefined();
      expect(reason).toContain(defaultSecrets);
      expect(reason).toContain("matches protected secret path");
      expect(reason).toContain("shell secrets.zsh");
    }
    expect(findFileReadViolation({ toolName: "read_file", filePath: defaultProfile, cwd: root }, defaultOpts)).toBeUndefined();
    expect(findFileReadViolation({ toolName: "Read", filePath: defaultSecretsBak, cwd: root }, defaultOpts)).toBeUndefined();
    expect(findFileReadViolation({ toolName: "read_file", filePath: siblingShareFile, cwd: root }, defaultOpts)).toBeUndefined();

    // Absolute XDG_DATA_HOME denies its shell/secrets.zsh AND default ~/.local/share/shell/secrets.zsh
    const customOpts = {
      home,
      env: { HOME: home, XDG_DATA_HOME: customXdgDataDir },
    };
    for (const [toolName, filePath, cwd, expectedReal] of [
      ["read_file", customXdgSecrets, root, customXdgSecrets],
      ["Read", "./secrets.zsh", customXdgShellDir, customXdgSecrets],
      ["view_file", "../shell/secrets.zsh", join(customXdgDataDir, "other"), customXdgSecrets],
      ["read_file", linkToCustomXdgSecrets, root, customXdgSecrets],
      ["Read", join(linkToCustomXdgShellDir, "secrets.zsh"), root, customXdgSecrets],
      ["read_file", defaultSecrets, root, defaultSecrets],
      ["Read", "~/.local/share/shell/secrets.zsh", root, defaultSecrets],
      ["read_file", linkToDefaultSecrets, root, defaultSecrets],
    ]) {
      const reason = findFileReadViolation({ toolName, filePath, cwd }, customOpts);
      expect(reason, `custom XDG_DATA_HOME ${toolName} ${filePath}`).toBeDefined();
      expect(reason).toContain(expectedReal);
      expect(reason).toContain("matches protected secret path");
    }
    expect(findFileReadViolation({ toolName: "read_file", filePath: customXdgProfile, cwd: root }, customOpts)).toBeUndefined();
    expect(findFileReadViolation({ toolName: "read_file", filePath: customXdgSibling, cwd: root }, customOpts)).toBeUndefined();
    expect(findFileReadViolation({ toolName: "read_file", filePath: siblingShareFile, cwd: root }, customOpts)).toBeUndefined();

    // Relative XDG_DATA_HOME resolves against cwd
    const relOpts = {
      home,
      env: { HOME: home, XDG_DATA_HOME: "custom-xdg-data" },
    };
    expect(findFileReadViolation({ toolName: "read_file", filePath: customXdgSecrets, cwd: root }, relOpts)).toContain(customXdgSecrets);
    expect(findFileReadViolation({ toolName: "read_file", filePath: customXdgProfile, cwd: root }, relOpts)).toBeUndefined();
    expect(findFileReadViolation({ toolName: "read_file", filePath: customXdgSibling, cwd: root }, relOpts)).toBeUndefined();

    // Tilde-prefixed XDG_DATA_HOME
    const tildeOpts = {
      home,
      env: { HOME: home, XDG_DATA_HOME: "~/tilde-xdg-data" },
    };
    expect(findFileReadViolation({ toolName: "read_file", filePath: tildeXdgSecrets, cwd: root }, tildeOpts)).toContain(tildeXdgSecrets);
    expect(findFileReadViolation({ toolName: "read_file", filePath: defaultSecrets, cwd: root }, tildeOpts)).toContain(defaultSecrets);
    expect(findFileReadViolation({ toolName: "read_file", filePath: tildeXdgSibling, cwd: root }, tildeOpts)).toBeUndefined();
  });

  test("CLI fails closed with exit 2 on empty, invalid, or non-object stdin JSON and thrown errors (dotfiles-1218)", () => {
    const script = join(import.meta.dir, "guard-file-reads.js");
    const runCli = (input, env = { ...process.env, HOME: home }) =>
      spawnSync(process.execPath, [script], { input, encoding: "utf8", env });

    for (const badInput of ["", "   \n", "{ not valid json", "null", "[]", '"str"', "42", "true"]) {
      const res = runCli(badInput);
      expect(res.status, JSON.stringify(badInput)).toBe(2);
      expect(res.stderr, JSON.stringify(badInput)).toContain("Blocked by the guard-file-reads hook:");
      expect(res.stderr, JSON.stringify(badInput)).toContain("the guard failed");
    }

    // Valid allowed read still exits 0 with empty stderr
    const allowed = runCli(
      JSON.stringify({ tool_name: "Read", tool_input: { file_path: normalFile }, cwd: root }),
    );
    expect(allowed.status).toBe(0);
    expect(allowed.stderr).toBe("");

    // Valid denied read still exits 2 with a Blocked by the guard-file-reads hook message
    const denied = runCli(
      JSON.stringify({ tool_name: "Read", tool_input: { file_path: guardedFile }, cwd: root }),
    );
    expect(denied.status).toBe(2);
    expect(denied.stderr).toContain("Blocked by the guard-file-reads hook:");
    expect(denied.stderr).toContain(guardedFile);

    // Symlink loop fails closed via CLI with exit 2
    const loopA = join(root, "loop-a");
    const loopB = join(root, "loop-b");
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    const loopRes = runCli(
      JSON.stringify({ tool_name: "Read", tool_input: { file_path: loopA }, cwd: root }),
    );
    expect(loopRes.status).toBe(2);
    expect(loopRes.stderr).toContain("Blocked by the guard-file-reads hook:");

    // Thrown errors inside evaluate / defaultCwd fail closed
    const evalErr = evaluateFileReadCli(
      JSON.stringify({ tool_name: "Read", tool_input: { file_path: normalFile }, cwd: root }),
      {
        evaluate: () => {
          throw new Error("simulated guard crash");
        },
      },
    );
    expect(evalErr).toContain("the guard failed (simulated guard crash)");

    const cwdErr = evaluateFileReadCli(
      JSON.stringify({ tool_name: "Read", tool_input: { file_path: normalFile } }),
      {
        defaultCwd: () => {
          throw new Error("ENOENT cwd");
        },
      },
    );
    expect(cwdErr).toContain("the guard failed (ENOENT cwd)");

    const nonErrorThrow = evaluateFileReadCli(
      JSON.stringify({ tool_name: "Read", tool_input: { file_path: normalFile }, cwd: root }),
      {
        evaluate: () => {
          throw "string failure";
        },
      },
    );
    expect(nonErrorThrow).toContain("the guard failed (string failure)");
  });
});
