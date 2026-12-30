import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandHome, resolveRealPath } from "../lib/realpath.js";
import { resolveRealPath as guardResolveRealPath } from "../hooks/guard-file-writes.js";
import { resolveRealPath as policyResolveRealPath } from "../../gemini/bin/agy-run-policy.js";

let scratch;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "realpath-test-")));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("shared agents/lib/realpath.js", () => {
  test("guard-file-writes and agy-run-policy re-export the single shared resolveRealPath", () => {
    expect(guardResolveRealPath).toBe(resolveRealPath);
    expect(policyResolveRealPath).toBe(resolveRealPath);
  });

  test("expands ~ against custom home and preserves other paths", () => {
    expect(expandHome("~", "/Users/alice")).toBe("/Users/alice");
    expect(expandHome("~/work/a", "/Users/alice")).toBe("/Users/alice/work/a");
    expect(expandHome("/abs/path", "/Users/alice")).toBe("/abs/path");
  });

  test("resolves symlinks in POSIX order before collapsing .. even for non-existent leaves", () => {
    const targetParent = join(scratch, "real-parent");
    const targetDir = join(targetParent, "sub");
    const sibling = join(targetParent, "secret.txt");
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(sibling, "secret\n");
    const linkDir = join(scratch, "link-sub");
    symlinkSync(targetDir, linkDir);

    // POSIX traversal: link-sub -> real-parent/sub, then .. -> real-parent, then secret.txt
    expect(resolveRealPath(`${linkDir}/../secret.txt`)).toBe(sibling);
    // Non-existent leaf through symlink + ..
    expect(resolveRealPath(`${linkDir}/../new-dir/new-file.txt`)).toBe(join(targetParent, "new-dir", "new-file.txt"));
    // Relative path with baseDir
    expect(resolveRealPath("../secret.txt", linkDir)).toBe(sibling);
  });

  test("throws on symlink loops to fail closed", () => {
    const a = join(scratch, "loop-a");
    const b = join(scratch, "loop-b");
    symlinkSync(b, a);
    symlinkSync(a, b);
    expect(() => resolveRealPath(a)).toThrow(/Too many symlink levels/);
  });
});
