// Stable, lowercase host identifier for multi-Mac factory state, snapshots and
// board agent identities. Prefers CLAUDE_FACTORY_HOST / FACTORY_HOST, then the
// board client's configured `device` in $BOARD_HOME/config.toml, then os.hostname().
import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";

export function sanitizeHost(raw) {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/\.local$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "local";
}

function boardDevice(env = process.env) {
  const home = env.HOME || homedir();
  const file = join(env.BOARD_HOME ?? join(home, ".local", "share", "agent-board"), "config.toml");
  if (!existsSync(file)) return null;
  try {
    const parsed = Bun.TOML.parse(readFileSync(file, "utf8"));
    return typeof parsed?.device === "string" && parsed.device.trim() ? parsed.device.trim() : null;
  } catch {
    return null;
  }
}

export function hostId(env = process.env) {
  const explicit = env.CLAUDE_FACTORY_HOST || env.FACTORY_HOST;
  if (explicit && explicit.trim()) return sanitizeHost(explicit);
  return sanitizeHost(boardDevice(env) ?? hostname());
}
