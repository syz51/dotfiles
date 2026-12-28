// Stable, lowercase host identifier for multi-Mac factory state, snapshots and
// board agent identities. Prefers CLAUDE_FACTORY_HOST / FACTORY_HOST, then the
// board client's configured `device` in $BOARD_HOME/config.toml, then os.hostname().
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { expandCockpitPath } from "../../lib/cockpit-paths.js";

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
  const file = join(expandCockpitPath("~/.local/share/agent-board", { env }), "config.toml");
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
