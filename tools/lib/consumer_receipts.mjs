/**
 * Receipts the installed App stores for the data repository's retirement
 * evidence to read. The data repository only reads them; it never writes or
 * fills one in. So each receipt here is written only from an outcome this
 * process actually completed, and only when the installed host names a state
 * directory (`CITYSCROLL_DATA_STATE_DIR`) or an explicit receipts directory.
 *
 *   <state dir>/consumer-receipts/app-hydration-receipt.json
 *     cityscroll.procurement_release_input_receipt.v1, from a completed
 *     procurement release hydration.
 *   <state dir>/consumer-receipts/warehouse-verification-outcome.json
 *     cityscroll.warehouse_verification_outcome.v1, from a warehouse rebuild
 *     whose combined tree passed every verification family.
 *
 * The reader requires `source: "installed"`, `installed: true`, no fixture,
 * synthetic, merge, skipped or dry-run flag, and an `observed_at` instant after
 * its latest handover. A CI run is never an installed consumer, so nothing is
 * written there even when a directory is configured.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

import { SPINE_SOURCE_PATH } from "./procurement_index_coherence.mjs";
import { INPUT_RECEIPT_SCHEMA, GROUP_NAME } from "./procurement_release_input.mjs";

export const CONSUMER_RECEIPTS_DIRNAME = "consumer-receipts";
export const APP_HYDRATION_RECEIPT_FILE = "app-hydration-receipt.json";
export const WAREHOUSE_OUTCOME_FILE = "warehouse-verification-outcome.json";
export const WAREHOUSE_OUTCOME_SCHEMA = "cityscroll.warehouse_verification_outcome.v1";
export const APP_HYDRATION_WRITER = "cityscroll-app-hydration";
export const WAREHOUSE_VERIFICATION_WRITER = "cityscroll-app-warehouse-verification";

// The spine and the Checkbook receipt the warehouse rebuild verifies.
export const SPINE_PATH = SPINE_SOURCE_PATH;
export const CHECKBOOK_RECEIPT_PATH = "warehouse/receipts/proof/checkbook_contracts_population_latest.json";
// The runner files an installed warehouse refresh executes. Their bytes must
// equal the default branch's for the outcome to say the runners match main.
export const WAREHOUSE_RUNNER_FILES = Object.freeze([
  "ops/first-class-refresh/bootstrap-warehouse-refresh.sh",
  "ops/first-class-refresh/preflight.sh",
  "ops/first-class-refresh/rebuild-committed-read-models.mjs",
  "ops/first-class-refresh/run-warehouse-refresh.sh",
]);

const FLAGS = ["fixture", "synthetic", "merge", "skipped", "dry_run"];
const DIGEST = /^[a-f0-9]{64}$/;

const truthy = (value) => value != null && value !== "" && value !== "0" && value !== "false";

/** True when this process runs in CI, which is never an installed consumer. */
export function runningInCi(env = process.env) {
  return truthy(env.CI) || truthy(env.GITHUB_ACTIONS);
}

/**
 * The consumer-receipts directory, or null when none is configured. An
 * explicit directory wins over `CITYSCROLL_CONSUMER_RECEIPTS_DIR`, which wins
 * over `<CITYSCROLL_DATA_STATE_DIR>/consumer-receipts`.
 */
export function consumerReceiptsDir({ env = process.env, explicitDir = null } = {}) {
  const explicit = String(explicitDir || env.CITYSCROLL_CONSUMER_RECEIPTS_DIR || "").trim();
  if (explicit) return path.resolve(explicit);
  const stateDir = String(env.CITYSCROLL_DATA_STATE_DIR || "").trim();
  return stateDir ? path.resolve(stateDir, CONSUMER_RECEIPTS_DIRNAME) : null;
}

/**
 * Write `doc` to `file` atomically: a temporary file in the same directory,
 * flushed, then renamed into place with mode 0600. A reader sees the old file
 * or the new one, never a partial write.
 */
export function writeJsonAtomic(file, doc) {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const bytes = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`);
  let fd = null;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(temp, file);
  } catch (error) {
    if (fd !== null) closeSync(fd);
    rmSync(temp, { force: true });
    throw error;
  }
  return createHash("sha256").update(bytes).digest("hex");
}

function observedInstant(now) {
  const instant = new Date(typeof now === "function" ? now() : now ?? Date.now());
  if (!Number.isFinite(instant.getTime())) throw new Error("consumer receipt needs a valid observation instant");
  return instant.toISOString();
}

function refuseFlags(doc, label) {
  const flagged = FLAGS.filter((flag) => doc?.[flag]);
  if (flagged.length) throw new Error(`refusing to store a ${label} flagged ${flagged.join(", ")}`);
}

/**
 * The installed App hydration receipt built from a completed hydration
 * receipt. Only a `hydrated` procurement receipt qualifies; a data condition
 * or any other status is not a completed hydration. The hydration's own source
 * description moves to `hydration_source` so `source` can name the installed
 * consumer.
 */
export function appHydrationConsumerReceipt(receipt, { now } = {}) {
  if (receipt?.schema !== INPUT_RECEIPT_SCHEMA) throw new Error(`not a ${INPUT_RECEIPT_SCHEMA} receipt`);
  if (receipt.status !== "hydrated") throw new Error(`hydration did not complete (status ${receipt.status ?? "missing"})`);
  if (receipt.group_name !== GROUP_NAME) throw new Error(`not a ${GROUP_NAME} hydration receipt`);
  if (!receipt.group_id || !DIGEST.test(receipt.input_digest || "")) throw new Error("hydration receipt names no group or input digest");
  refuseFlags(receipt, "hydration receipt");
  const { source: hydrationSource, ...rest } = receipt;
  return {
    ...rest,
    hydration_source: hydrationSource ?? null,
    source: "installed",
    installed: true,
    writer: APP_HYDRATION_WRITER,
    observed_at: observedInstant(now),
  };
}

/**
 * Store the installed App hydration receipt when a receipts directory is
 * configured. Returns `{ file, sha256 }`, or null when nothing was written.
 */
export function storeAppHydrationReceipt(receipt, { env = process.env, explicitDir = null, now } = {}) {
  const dir = consumerReceiptsDir({ env, explicitDir });
  if (!dir || runningInCi(env)) return null;
  const doc = appHydrationConsumerReceipt(receipt, { now });
  const file = path.join(dir, APP_HYDRATION_RECEIPT_FILE);
  return { file, sha256: writeJsonAtomic(file, doc) };
}

function git(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * Whether the runner files in `root` are byte-for-byte the default branch's.
 * Measured from Git blob ids: the working file against
 * `origin/<branch>:<path>`. An unresolvable ref or file counts as a mismatch.
 */
export function warehouseRunnersMatchMain(root, { branch = "main", files = WAREHOUSE_RUNNER_FILES, gitRun = git } = {}) {
  const mainRef = `origin/${branch}`;
  const runners = files.map((file) => {
    const installed = existsSync(path.join(root, file)) ? gitRun(root, ["hash-object", "--", file]) : null;
    const main = gitRun(root, ["rev-parse", "--verify", "--quiet", `${mainRef}:${file}`]);
    return { path: file, installed_blob: installed, main_blob: main, matches: Boolean(installed && main && installed === main) };
  });
  return { main_ref: mainRef, match: runners.every((row) => row.matches), runners };
}

/**
 * The measured warehouse digests of a verified tree: the spine's bytes, and
 * the Checkbook graph slice in the spine checked against its population
 * receipt. Throws when the spine or receipt is missing or they disagree, so a
 * disagreement is never stored as verified.
 */
export function measureWarehouseTree(root) {
  const spinePath = path.join(root, SPINE_PATH);
  if (!existsSync(spinePath)) throw new Error(`no spine at ${SPINE_PATH}`);
  const spineBytes = readFileSync(spinePath);
  const spine = JSON.parse(spineBytes);
  const receipt = JSON.parse(readFileSync(path.join(root, CHECKBOOK_RECEIPT_PATH), "utf8"));
  if (receipt?.status !== "complete" || receipt.failure_state != null) throw new Error("the Checkbook population receipt is not complete");
  const rows = spine?.rows?.checkbook_contracts;
  if (!Array.isArray(rows)) throw new Error("the spine carries no Checkbook rows");
  const sliceSha = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
  if (rows.length !== receipt.graph_slice?.row_count) throw new Error("the spine's Checkbook row count does not match its receipt");
  if (sliceSha !== receipt.checksums?.committed_graph_slice_sha256) throw new Error("the spine's Checkbook slice does not match its receipt");
  return {
    spine_sha256: createHash("sha256").update(spineBytes).digest("hex"),
    graph_slice_sha256: sliceSha,
    checkbook_rows: rows.length,
  };
}

/**
 * The installed warehouse verification outcome for a tree the rebuild
 * verified. The caller passes `verified: true` only after every verification
 * family passed on the combined tree.
 */
export function warehouseVerificationOutcome({ root, verified, now, branch = "main", gitRun = git } = {}) {
  if (verified !== true) throw new Error("the warehouse tree was not verified");
  const measured = measureWarehouseTree(root);
  const runners = warehouseRunnersMatchMain(root, { branch, gitRun });
  return {
    schema: WAREHOUSE_OUTCOME_SCHEMA,
    status: "verified",
    source: "installed",
    installed: true,
    writer: WAREHOUSE_VERIFICATION_WRITER,
    observed_at: observedInstant(now),
    app_commit: gitRun(root, ["rev-parse", "HEAD"]),
    ...measured,
    installed_runners_match_main: runners.match,
    runners: { main_ref: runners.main_ref, files: runners.runners },
  };
}

/**
 * Store the installed warehouse verification outcome when a receipts
 * directory is configured. Returns `{ file, sha256 }`, or null when nothing
 * was written.
 */
export function storeWarehouseVerificationOutcome({ root, verified, env = process.env, explicitDir = null, now, branch, gitRun } = {}) {
  const dir = consumerReceiptsDir({ env, explicitDir });
  if (!dir || runningInCi(env)) return null;
  const doc = warehouseVerificationOutcome({
    root, verified, now, branch: branch || env.DEFAULT_BRANCH || "main", ...(gitRun ? { gitRun } : {}),
  });
  const file = path.join(dir, WAREHOUSE_OUTCOME_FILE);
  return { file, sha256: writeJsonAtomic(file, doc) };
}
