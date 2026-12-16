import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function fail(message) {
  throw new Error(message);
}

/** Same bytes `runMissingSnapshotRecovery` stores as the recovery input revision. */
export function snapshotInputRevision(snapshot) {
  return createHash("sha256").update(JSON.stringify(snapshot), "utf8").digest("hex");
}

/**
 * Shared admission check for every production recovery entry.
 * A local unconfirmed-write marker, a missing snapshot, or a different input
 * revision blocks the caller. Ordinary fence states with no recovery flag pass.
 */
export function assessRecoveryGuard({ markerExists = false, state = null, snapshot = null, entry = "read" } = {}) {
  if (markerExists) {
    return { ok: false, reason: "unconfirmed write marker" };
  }
  const recoveryOpen = state?.recovery === true && (state.status === "accepted" || state.status === "claimed");
  if (!recoveryOpen) return { ok: true, reason: null, preserved_snapshot_key: null };
  if (entry === "delta") return { ok: false, reason: "unresolved recovery" };
  if (!snapshot || typeof snapshot !== "object") {
    return { ok: false, reason: "missing snapshot evidence" };
  }
  const scope = state.recovery_scope;
  if (!scope) return { ok: false, reason: "missing recovery proof" };
  if (snapshotInputRevision(snapshot) !== scope.input_revision) {
    return { ok: false, reason: "changed input revision" };
  }
  if (typeof scope.preserved_snapshot_key !== "string" || scope.preserved_snapshot_key.length === 0) {
    return { ok: false, reason: "missing preserved snapshot" };
  }
  if (typeof scope.manifest_fingerprint !== "string" || scope.manifest_fingerprint.length !== 64) {
    return { ok: false, reason: "missing recovery proof" };
  }
  return { ok: true, reason: null, preserved_snapshot_key: scope.preserved_snapshot_key };
}

function readJsonIfPresent(path) {
  if (!path || !existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

export function runRecoveryCleanup({
  markerPath,
  command,
  commandArgs = [],
  ignoreCommandFailure = false,
  statePath = null,
  snapshotPath = null,
  requireEvidence = false,
} = {}) {
  if (!markerPath) fail("markerPath is required");
  if (!command) fail("command is required");
  if (existsSync(markerPath)) {
    console.error("::error::D1 write outcome unknown. Keep the generation fenced for reconciliation.");
    return 1;
  }
  if (requireEvidence) {
    const decision = assessRecoveryGuard({
      markerExists: false,
      state: readJsonIfPresent(statePath),
      snapshot: readJsonIfPresent(snapshotPath),
    });
    if (!decision.ok) {
      console.error(`::error::D1 recovery admission refused: ${decision.reason}.`);
      return 1;
    }
  }
  const result = spawnSync(command, commandArgs, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (ignoreCommandFailure) return 0;
  return result.status ?? 1;
}

export function main(argv = process.argv.slice(2)) {
  const checkOnly = argv.includes("--check-only");
  const separator = argv.indexOf("--");
  if (!checkOnly && (separator < 0 || separator === argv.length - 1)) fail("cleanup command is required after --");
  const options = checkOnly ? argv.filter((arg) => arg !== "--check-only") : argv.slice(0, separator);
  if (checkOnly) {
    const markerIndex = options.indexOf("--marker");
    if (markerIndex < 0 || !options[markerIndex + 1]) fail("--marker is required");
    const stateIndex = options.indexOf("--state");
    const snapshotIndex = options.indexOf("--snapshot");
    const markerPath = resolve(options[markerIndex + 1]);
    if (existsSync(markerPath)) {
      console.error("::error::D1 write outcome unknown. Keep the generation fenced for reconciliation.");
      return 1;
    }
    const decision = assessRecoveryGuard({
      markerExists: false,
      state: stateIndex >= 0 && options[stateIndex + 1] ? readJsonIfPresent(resolve(options[stateIndex + 1])) : null,
      snapshot: snapshotIndex >= 0 && options[snapshotIndex + 1] ? readJsonIfPresent(resolve(options[snapshotIndex + 1])) : null,
      entry: options.includes("--entry-delta") ? "delta" : "read",
    });
    if (!decision.ok) {
      console.error(`::error::D1 recovery admission refused: ${decision.reason}.`);
      return 1;
    }
    return 0;
  }
  const markerIndex = options.indexOf("--marker");
  if (markerIndex < 0 || !options[markerIndex + 1]) fail("--marker is required");
  const stateIndex = options.indexOf("--state");
  const snapshotIndex = options.indexOf("--snapshot");
  return runRecoveryCleanup({
    markerPath: resolve(options[markerIndex + 1]),
    command: argv[separator + 1],
    commandArgs: argv.slice(separator + 2),
    ignoreCommandFailure: options.includes("--ignore-command-failure"),
    requireEvidence: options.includes("--require-evidence"),
    statePath: stateIndex >= 0 && options[stateIndex + 1] ? resolve(options[stateIndex + 1]) : null,
    snapshotPath: snapshotIndex >= 0 && options[snapshotIndex + 1] ? resolve(options[snapshotIndex + 1]) : null,
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === pathToFileURL(fileURLToPath(import.meta.url)).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
