// Backwards-compatible alias for `agents/factory/climb/cli.js` (`factory cli.js ui ...`).
import { run as runClimb } from "../climb/cli.js";

export {
  applyAutoRevert,
  championJobChecksOf,
  championOf,
  loadRunVersions,
  plateau,
  printVerifyJudge,
  refreshObservatory,
  resolveRoundJudge,
  restoreCommand,
  scoreLine,
  structuralTried,
  verifyCleanTree,
} from "../climb/cli.js";

export function run(argv, options = {}) {
  return runClimb(argv, { ...options, alias: "ui" });
}
