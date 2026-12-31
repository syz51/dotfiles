// Layer 2 — Zero-Leak Blind Bundle Scrubber:
// Filters internal debug/mask assets via `skipAssetPatterns`, whitelists telemetry strictly
// to `neutralTelemetryKeys`, and fail-closed scans all remaining metadata/text against
// `forbiddenPatternsFile` (plus optional inline `forbiddenPatterns`) before any judge call.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export class LeakDetectedError extends Error {
  constructor(message, violations = []) {
    super(message);
    this.name = "LeakDetectedError";
    this.violations = violations;
  }
}

function compilePattern(raw, sourceLabel) {
  if (raw instanceof RegExp) return raw;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`${sourceLabel}: pattern must be a non-empty string`);
  }
  const trimmed = raw.trim();
  // Support /regex/flags notation as well as plain regex strings.
  const slashMatch = /^\/(.+)\/([dgimsuvy]*)$/.exec(trimmed);
  try {
    if (slashMatch) return new RegExp(slashMatch[1], slashMatch[2]);
    return new RegExp(trimmed, "i");
  } catch (err) {
    throw new Error(`${sourceLabel}: invalid regex ${JSON.stringify(trimmed)}: ${err.message}`);
  }
}

export function loadForbiddenPatterns(scrubberConfig, configDir = process.cwd()) {
  const patterns = [];
  if (scrubberConfig?.forbiddenPatternsFile) {
    const filePath = resolve(configDir, scrubberConfig.forbiddenPatternsFile);
    if (!existsSync(filePath)) {
      throw new Error(`zeroLeakScrubber.forbiddenPatternsFile does not exist: ${filePath}`);
    }
    const rawText = readFileSync(filePath, "utf8").trim();
    if (rawText) {
      let parsed = null;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
      if (Array.isArray(parsed)) {
        for (const item of parsed) patterns.push(compilePattern(item, filePath));
      } else if (parsed && typeof parsed === "object" && Array.isArray(parsed.patterns)) {
        for (const item of parsed.patterns) patterns.push(compilePattern(item, filePath));
      } else {
        for (const line of rawText.split("\n")) {
          const clean = line.trim();
          if (!clean || clean.startsWith("#")) continue;
          patterns.push(compilePattern(clean, filePath));
        }
      }
    }
  }
  for (const item of scrubberConfig?.forbiddenPatterns ?? []) {
    patterns.push(compilePattern(item, "zeroLeakScrubber.forbiddenPatterns"));
  }
  return patterns;
}

function matchesSkipPattern(asset, skipPatterns) {
  if (!skipPatterns?.length) return false;
  const haystacks = [asset?.id, asset?.path, asset?.file, asset?.label, asset?.role]
    .filter((v) => typeof v === "string" && v.length > 0);
  for (const raw of skipPatterns) {
    const s = String(raw);
    const slashMatch = /^\/(.+)\/([dgimsuvy]*)$/.exec(s);
    if (slashMatch) {
      const re = new RegExp(slashMatch[1], slashMatch[2]);
      if (haystacks.some((h) => re.test(h))) return true;
    } else {
      const needle = s.toLowerCase();
      if (haystacks.some((h) => h.toLowerCase().includes(needle))) return true;
    }
  }
  return false;
}

function collectTelemetryFields(value, path, fields, seen) {
  if (typeof value === "string") {
    fields.push([path, value]);
    return;
  }
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      collectTelemetryFields(value[i], `${path}[${i}]`, fields, seen);
    }
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    fields.push([`${path}.${k}.key`, k]);
    collectTelemetryFields(v, `${path}.${k}`, fields, seen);
  }
}

function scanStrings(fields, patterns) {
  const violations = [];
  for (const [location, value] of fields) {
    if (typeof value !== "string" || !value) continue;
    for (const re of patterns) {
      re.lastIndex = 0;
      const hit = re.exec(value);
      if (hit) {
        violations.push({
          location,
          pattern: re.source,
          matchedLength: hit[0].length,
        });
      }
    }
  }
  return violations;
}

export function scrubBlindBundle(blindBundle, scrubberConfig, { configDir = process.cwd() } = {}) {
  if (!blindBundle || typeof blindBundle !== "object") {
    return { bundle: blindBundle, skippedAssets: [], strippedTelemetryKeys: [] };
  }
  if (!scrubberConfig?.enabled) {
    return { bundle: blindBundle, skippedAssets: [], strippedTelemetryKeys: [] };
  }

  const skipAssetPatterns = scrubberConfig.skipAssetPatterns ?? [];
  const neutralKeys = new Set(scrubberConfig.neutralTelemetryKeys ?? []);
  const forbidden = loadForbiddenPatterns(scrubberConfig, configDir);

  const skippedAssets = [];
  const keptAssets = [];
  for (const asset of blindBundle.assets ?? []) {
    if (matchesSkipPattern(asset, skipAssetPatterns)) {
      skippedAssets.push(asset.id ?? asset.path ?? "unknown");
    } else {
      keptAssets.push(asset);
    }
  }

  const strippedTelemetryKeys = [];
  const cleanTelemetry = {};
  if (blindBundle.telemetry && typeof blindBundle.telemetry === "object") {
    for (const [key, val] of Object.entries(blindBundle.telemetry)) {
      if (neutralKeys.has(key)) {
        cleanTelemetry[key] = val;
      } else {
        strippedTelemetryKeys.push(key);
      }
    }
  }

  const sanitized = {
    ...blindBundle,
    assets: keptAssets,
    telemetry: cleanTelemetry,
  };

  if (forbidden.length) {
    const fields = [];
    for (const asset of sanitized.assets ?? []) {
      fields.push([`assets[${asset.id}].id`, asset.id]);
      fields.push([`assets[${asset.id}].title`, asset.title]);
      fields.push([`assets[${asset.id}].label`, asset.label]);
      fields.push([`assets[${asset.id}].role`, asset.role]);
      if (Array.isArray(asset.steps)) {
        for (let i = 0; i < asset.steps.length; i++) {
          fields.push([`assets[${asset.id}].steps[${i}].label`, asset.steps[i]?.label]);
        }
      }
    }
    for (const ref of sanitized.referenceAssets ?? []) {
      fields.push([`referenceAssets[${ref.id}].id`, ref.id]);
      fields.push([`referenceAssets[${ref.id}].title`, ref.title]);
      fields.push([`referenceAssets[${ref.id}].label`, ref.label]);
    }
    const telemetrySeen = new Set();
    if (sanitized.telemetry && typeof sanitized.telemetry === "object") {
      telemetrySeen.add(sanitized.telemetry);
    }
    for (const [k, v] of Object.entries(sanitized.telemetry ?? {})) {
      fields.push([`telemetry.${k}.key`, k]);
      collectTelemetryFields(v, `telemetry.${k}`, fields, telemetrySeen);
    }
    for (const tc of sanitized.textCases ?? []) {
      fields.push([`textCases[${tc.caseId}].caseId`, tc.caseId]);
      fields.push([`textCases[${tc.caseId}].prompt`, tc.prompt]);
      fields.push([`textCases[${tc.caseId}].output`, tc.output]);
      for (let i = 0; i < (tc.deterministicNotes ?? []).length; i++) {
        fields.push([`textCases[${tc.caseId}].deterministicNotes[${i}]`, tc.deterministicNotes[i]]);
      }
    }

    const violations = scanStrings(fields, forbidden);
    if (violations.length) {
      const summary = violations
        .slice(0, 5)
        .map((v) => `${v.location} matched /${v.pattern}/`)
        .join("; ");
      throw new LeakDetectedError(
        `zeroLeakScrubber blocked blind bundle (${violations.length} forbidden pattern match${violations.length === 1 ? "" : "es"}): ${summary}`,
        violations,
      );
    }
  }

  return { bundle: sanitized, skippedAssets, strippedTelemetryKeys };
}
