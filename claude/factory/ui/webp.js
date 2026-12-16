// Shared WebP encoding helpers for UI Hill-Climb v2 (judge payloads, standalone reports, and hub assets).
// Prefers `cwebp`, then `ffmpeg`, and falls back cleanly to the original image format when unavailable.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { IMAGE_TYPES } from "./config.js";

export function detectWebpEncoder({ env = process.env, which = (cmd) => Bun.which(cmd) } = {}) {
  const forced = env.CLIMB_HUB_WEBP_ENCODER;
  if (forced === "cwebp" || forced === "ffmpeg" || forced === "none") return forced;
  if (which("cwebp")) return "cwebp";
  if (which("ffmpeg")) return "ffmpeg";
  return "none";
}

export function webpEncodeArgv(encoder, srcFile, outFile, quality = 82) {
  const q = String(Math.round(quality));
  if (encoder === "cwebp") return ["cwebp", "-q", q, "-quiet", srcFile, "-o", outFile];
  if (encoder === "ffmpeg") {
    return ["ffmpeg", "-y", "-loglevel", "error", "-i", srcFile, "-c:v", "libwebp", "-quality", q, "-frames:v", "1", outFile];
  }
  return null;
}

// Synchronously converts a local image file to WebP bytes (returns null on fallback/failure).
// Always removes its temporary output file.
export function encodeWebpSync(srcFile, { quality = 85, encoder, env = process.env, spawn = Bun.spawnSync } = {}) {
  if (!srcFile || !existsSync(srcFile)) return null;
  if (extname(srcFile).toLowerCase() === ".webp") return readFileSync(srcFile);
  const enc = encoder ?? detectWebpEncoder({ env });
  if (enc !== "cwebp" && enc !== "ffmpeg") return null;
  const tmpOut = join(tmpdir(), `.ui-climb-${process.pid}-${Math.random().toString(36).slice(2, 10)}.webp`);
  const argv = webpEncodeArgv(enc, srcFile, tmpOut, quality);
  try {
    const res = spawn(argv, { env, stdout: "ignore", stderr: "ignore" });
    const code = res?.exitCode ?? res?.code ?? 1;
    if (code === 0 && existsSync(tmpOut) && statSync(tmpOut).size > 0) {
      return readFileSync(tmpOut);
    }
    return null;
  } catch {
    return null;
  } finally {
    rmSync(tmpOut, { force: true });
  }
}

// Encodes an image file as WebP at `quality` when an encoder is available, falling back
// transparently to the original file bytes. Deduplicates encoding by original SHA-256 when
// a shared `cache` Map is passed.
export function encodeImageBytes(srcFile, { quality = 85, encoder, env = process.env, spawn = Bun.spawnSync, cache = null } = {}) {
  const rawBytes = readFileSync(srcFile);
  const sha = createHash("sha256").update(rawBytes).digest("hex");
  const enc = encoder ?? detectWebpEncoder({ env });
  const cacheKey = `${sha}:${enc}:${Math.round(quality)}`;
  if (cache?.has(cacheKey)) return cache.get(cacheKey);

  const srcExt = extname(srcFile).toLowerCase();
  const fallbackMime = IMAGE_TYPES[srcExt] ?? "image/png";
  let result;
  if (srcExt === ".webp") {
    result = { sha, media_type: "image/webp", bytes: rawBytes, webp: true };
  } else {
    const webpBytes = encodeWebpSync(srcFile, { quality, encoder: enc, env, spawn });
    result = webpBytes
      ? { sha, media_type: "image/webp", bytes: webpBytes, webp: true }
      : { sha, media_type: fallbackMime, bytes: rawBytes, webp: false };
  }
  cache?.set(cacheKey, result);
  return result;
}
