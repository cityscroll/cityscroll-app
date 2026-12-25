#!/usr/bin/env node
/**
 * Owning builder for the spine and awards rows of the contracts and awards
 * release pin, and the promotion gate that depends on them.
 *
 * A procurement release group seals the digests of the spine, awards and MTA
 * inputs its model was built from. Every reader that rebuilds the model from a
 * checkout reads the spine and awards through the committed pin and the MTA
 * file from Git. A group is reproducible only when that pin set names the
 * sealed bytes. The producer observes a new spine and new awards on every run,
 * so the pin has to advance with the group or no promoted group ever matches.
 *
 *   --propose   publish the sealed spine and awards bytes of the producer tree
 *               as immutable dataset releases and write their rows into the
 *               pin of --worktree. A row whose bytes already match is kept.
 *   --check     exit non-zero unless the pin of --worktree, and the committed
 *               MTA file, name exactly the cohort the model in --source-root
 *               seals. Run between staging and promotion: a group that cannot
 *               be reproduced from the pin set is never activated.
 *   --adopt     copy the spine and awards rows from the pin of --source-root
 *               into the pin of --worktree, only when the source pin passes
 *               the check against its own sealed model. The Git delivery tail
 *               uses this to carry the producer's pin into its pull request.
 *               The notice-subject bucket row is carried with them: the
 *               buckets are derived from the same sealed model, and the
 *               catalog publication that serves them writes no pin row.
 *
 * No mode contacts a publisher. Only --propose writes to the release store.
 * --adopt reads the served bucket release through a publisher dry run.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { splicePinDataset } from "./lib/linked_release_generation.mjs";
import { noticeSubjectBucketPinFiles } from "./lib/notice_subject_release_pins.mjs";
import { MTA_SOURCE_PATH, READ_MODEL_PATH, sha256Bytes } from "./lib/procurement_index_coherence.mjs";
import {
  assertProcurementSourceCohort,
  sealedProcurementSourceCohort,
} from "./lib/procurement_release_input.mjs";
import { CONTRACTS_AWARDS_PIN, NOTICE_SUBJECT_BUCKETS_DATASET } from "./lib/release_input_paths.mjs";
import { r2ArgsFromEnv } from "./refresh_linked_land_generation.mjs";

export const PROCUREMENT_INPUT_PIN_RECEIPT_SCHEMA = "cityscroll.procurement_input_pin_receipt.v1";
export const PROCUREMENT_INPUT_PIN_RECEIPT_PATH = ".artifacts/procurement-input-pin-receipt.json";
/** The sealed roles a pin row delivers. The MTA role is a tracked file. */
export const PINNED_COHORT_DATASETS = Object.freeze({
  spine: "procurement-spine-sources",
  awards: "ocp-awards-warehouse-lookup",
});

/**
 * Derived from the sealed model, so its pin row follows the spine and awards
 * rows. The row lives in the lookup-tail pin.
 */
export const DERIVED_COHORT_DATASET = Object.freeze({
  ...NOTICE_SUBJECT_BUCKETS_DATASET,
  path: "site/data/notice_procurement_subjects",
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function defaultSpawn(executable, args, options) {
  return spawnSync(executable, args, { cwd: options.cwd, env: options.env, encoding: "utf8" });
}

function readPin(root) {
  const text = readFileSync(path.join(root, CONTRACTS_AWARDS_PIN), "utf8");
  return { text, pin: JSON.parse(text) };
}

/** The committed MTA bytes when the tree is a Git checkout, else the file on disk. */
function committedMtaDigest(root, spawn) {
  const shown = spawn("git", ["show", `HEAD:${MTA_SOURCE_PATH}`], { cwd: root, env: process.env, encoding: "buffer" });
  if (shown?.status === 0 && shown.stdout?.length) return sha256Bytes(Buffer.from(shown.stdout));
  const file = path.join(root, MTA_SOURCE_PATH);
  return existsSync(file) ? sha256Bytes(readFileSync(file)) : null;
}

/** Read from the tree named by `cwd`, never from a repository a caller's Git environment names. */
function gitShowBytes(executable, args, options) {
  const env = Object.fromEntries(Object.entries(options.env || {}).filter(([name]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(name)));
  return spawnSync(executable, args, { cwd: options.cwd, env, maxBuffer: 1 << 30 });
}

/**
 * Compare a sealed source cohort with a pin set: the pin rows for the spine
 * and awards, and the committed MTA file.
 */
export function pinSetCoverage(sealed, { pin, mtaSha256 }) {
  const mismatched = [];
  for (const source of sealed?.sources || []) {
    if (source.role === "mta") {
      if (source.sha256 !== mtaSha256) {
        mismatched.push({ role: "mta", path: source.path, group_sha256: source.sha256, pinned_sha256: mtaSha256 ?? null });
      }
      continue;
    }
    const datasetId = PINNED_COHORT_DATASETS[source.role];
    const row = pin?.datasets?.find((entry) => entry.dataset_id === datasetId);
    const file = row?.files?.length === 1 && row.files[0].path === source.path ? row.files[0] : null;
    if (!datasetId || !file || file.sha256 !== source.sha256 || file.bytes !== source.bytes) {
      mismatched.push({ role: source.role, path: source.path, group_sha256: source.sha256, pinned_sha256: file?.sha256 ?? null });
    }
  }
  const complete = ["spine", "awards", "mta"].every((role) => (sealed?.sources || []).some((source) => source.role === role));
  return { reproducible: complete && mismatched.length === 0, mismatched, ...(complete ? {} : { reason: "the model does not seal a spine, awards and MTA cohort" }) };
}

export function describePinSetCoverage(coverage) {
  if (coverage.reproducible) return [];
  const lines = ["the procurement release group cannot be reproduced from the pinned inputs; refusing to promote"];
  if (coverage.reason) lines.push(coverage.reason);
  for (const row of coverage.mismatched) {
    lines.push(`${row.role} input ${row.path}: group sealed ${row.group_sha256}, pin set holds ${row.pinned_sha256 ?? "nothing"}`);
  }
  return lines;
}

function checkSealedCohortAgainstPin(sealed, { worktree, spawn }) {
  let pin;
  try {
    ({ pin } = readPin(worktree));
  } catch (error) {
    return { reproducible: false, mismatched: [], reason: `the contracts and awards pin is unreadable: ${error.message}` };
  }
  return { ...pinSetCoverage(sealed, { pin, mtaSha256: committedMtaDigest(worktree, spawn) }), source_cohort: sealed };
}

/**
 * Check the pin of `worktree` against the cohort the model in `sourceRoot`
 * seals, and require the source tree's spine, awards, and MTA bytes to still
 * be that cohort. This is the promotion gate.
 */
export function checkProcurementInputPins({ sourceRoot = ROOT, worktree = sourceRoot, spawn = gitShowBytes } = {}) {
  let sealed;
  try {
    sealed = assertProcurementSourceCohort(sourceRoot);
  } catch (error) {
    return { reproducible: false, mismatched: [], reason: error.message };
  }
  return checkSealedCohortAgainstPin(sealed, { worktree, spawn });
}

/**
 * Check the pin of `worktree` against the cohort the model in `sourceRoot`
 * seals, without requiring the source tree's input files on disk to still be
 * that cohort. A producer run shares its worktree with later cohorts, whose
 * builders advance the spine and awards lookup after this group is promoted.
 * The sealed model and the pin rows it wrote still describe the promoted
 * cohort, and adopting those rows restores its bytes in the delivery tree.
 */
export function checkProcurementModelPins({ sourceRoot = ROOT, worktree = sourceRoot, spawn = gitShowBytes } = {}) {
  let sealed;
  try {
    sealed = sealedProcurementSourceCohort(sourceRoot);
  } catch (error) {
    return { reproducible: false, mismatched: [], reason: error.message };
  }
  return checkSealedCohortAgainstPin(sealed, { worktree, spawn });
}

/**
 * Publish the sealed spine and awards bytes and write their pin rows. Each
 * row advances only after its release is confirmed. A failed publication keeps
 * the prior row, and the check that follows then refuses the promotion.
 */
export function proposeProcurementInputPins({
  sourceRoot = ROOT,
  worktree = sourceRoot,
  spawn = defaultSpawn,
  env = process.env,
  receiptPath = null,
} = {}) {
  const sealed = assertProcurementSourceCohort(sourceRoot);
  const observedAt = JSON.parse(readFileSync(path.join(sourceRoot, READ_MODEL_PATH), "utf8")).generated_at || null;
  let { text, pin } = readPin(worktree);
  const r2 = r2ArgsFromEnv(env);
  const rows = [];
  for (const [role, datasetId] of Object.entries(PINNED_COHORT_DATASETS)) {
    const source = sealed.sources.find((entry) => entry.role === role);
    const prior = pin.datasets.find((entry) => entry.dataset_id === datasetId);
    const file = { path: source.path, sha256: source.sha256, bytes: source.bytes };
    const unchanged = prior?.files?.length === 1 && prior.files[0].path === file.path
      && prior.files[0].sha256 === file.sha256 && prior.files[0].bytes === file.bytes;
    if (unchanged) {
      rows.push({ dataset_id: datasetId, role, status: "unchanged", release_id: prior.release_id });
      continue;
    }
    if (!prior) {
      rows.push({ dataset_id: datasetId, role, status: "gap", reason: "the pin has no row for this dataset" });
      continue;
    }
    if (!r2 || !observedAt) {
      rows.push({ dataset_id: datasetId, role, status: "gap", reason: r2 ? "the model carries no vintage" : "no release store is configured" });
      continue;
    }
    const releaseReceipt = path.join(worktree, ".artifacts", `procurement-input-pin-${datasetId}.json`);
    mkdirSync(path.dirname(releaseReceipt), { recursive: true });
    const result = spawn(process.execPath, [
      path.join(worktree, "tools/publish_data_release.mjs"),
      ...r2,
      "--dataset", datasetId,
      "--path", file.path,
      "--root-dir", sourceRoot,
      "--observed-at", observedAt,
      "--receipt-out", releaseReceipt,
    ], { cwd: worktree, env });
    let body = null;
    if ((result?.status ?? 1) === 0) {
      try {
        body = JSON.parse(readFileSync(releaseReceipt, "utf8"));
      } catch {
        body = null;
      }
    }
    if (!body || body.dataset_id !== datasetId || !body.release_id) {
      rows.push({ dataset_id: datasetId, role, status: "gap", reason: "the release was not confirmed" });
      continue;
    }
    // The tree must still hold the sealed bytes after the upload.
    const after = sha256Bytes(readFileSync(path.join(sourceRoot, file.path)));
    if (after !== file.sha256) {
      rows.push({ dataset_id: datasetId, role, status: "gap", reason: "the input changed while it was being published" });
      continue;
    }
    const updated = splicePinDataset(text, datasetId, { dataset_id: datasetId, release_id: body.release_id, files: [file] });
    if (updated == null) {
      rows.push({ dataset_id: datasetId, role, status: "gap", reason: "the pin row could not be located" });
      continue;
    }
    text = updated;
    pin = JSON.parse(text);
    rows.push({ dataset_id: datasetId, role, status: "advanced", release_id: body.release_id, previous_release_id: prior.release_id });
  }
  if (rows.some((row) => row.status === "advanced")) {
    // determinism-lint: allow write the owning builder advances its own pin rows
    writeFileSync(path.join(worktree, CONTRACTS_AWARDS_PIN), text);
  }
  const receipt = {
    schema: PROCUREMENT_INPUT_PIN_RECEIPT_SCHEMA,
    status: rows.some((row) => row.status === "gap") ? "gap" : "pinned",
    source_cohort: sealed,
    datasets: rows,
  };
  writeReceipt(receiptPath, receipt);
  return receipt;
}

function samePinFiles(prior, files) {
  return prior?.length === files.length && files.every((file, index) => (
    prior[index].path === file.path && prior[index].sha256 === file.sha256 && prior[index].bytes === file.bytes
  ));
}

function treeHoldsFiles(root, files) {
  return files.every((file) => {
    const local = path.join(root, file.path);
    return existsSync(local) && sha256Bytes(readFileSync(local)) === file.sha256;
  });
}

/**
 * Carry the notice-subject bucket row with the cohort the delivery tree
 * adopts. The row is written only when the release production serves holds
 * exactly the buckets the producer's sealed model derives: a publisher dry run
 * reads the channel and reports that release. Nothing is uploaded, and the
 * channel is not moved. Any other outcome keeps the prior row and says why.
 */
export function adoptDerivedBucketPin({
  sourceRoot,
  worktree,
  spawn = defaultSpawn,
  env = process.env,
  deriveFiles = noticeSubjectBucketPinFiles,
} = {}) {
  const { dataset_id: datasetId, pin: pinPath, path: bucketDir } = DERIVED_COHORT_DATASET;
  const kept = (reason) => ({ dataset_id: datasetId, status: "kept", reason });
  let files;
  let text;
  let prior;
  try {
    files = deriveFiles(sourceRoot);
    text = readFileSync(path.join(worktree, pinPath), "utf8");
    prior = JSON.parse(text).datasets?.find((entry) => entry.dataset_id === datasetId);
  } catch (error) {
    return kept(`the buckets of the sealed model could not be compared with the pin: ${error.message}`);
  }
  if (!prior) return kept("the pin has no row for this dataset");
  if (samePinFiles(prior.files, files)) return { dataset_id: datasetId, status: "unchanged", release_id: prior.release_id };
  if (!treeHoldsFiles(sourceRoot, files)) return kept("the producer tree does not hold the buckets its sealed model derives");
  const r2 = r2ArgsFromEnv(env);
  if (!r2) return kept("no release store is configured");
  const receiptFile = path.join(worktree, ".artifacts", `procurement-derived-pin-${datasetId}.json`);
  // determinism-lint: allow write the owning builder clears its own receipt before reading the served release
  mkdirSync(path.dirname(receiptFile), { recursive: true });
  // determinism-lint: allow write the owning builder clears its own receipt before reading the served release
  rmSync(receiptFile, { force: true });
  const result = spawn(process.execPath, [
    path.join(ROOT, "tools/publish_data_release.mjs"),
    ...r2,
    "--dataset", datasetId,
    "--path", bucketDir,
    "--root-dir", sourceRoot,
    "--dry-run",
    "--receipt-out", receiptFile,
  ], { cwd: ROOT, env });
  let body = null;
  if ((result?.status ?? 1) === 0) {
    try {
      body = JSON.parse(readFileSync(receiptFile, "utf8"));
    } catch {
      body = null;
    }
  }
  if (!body || body.dataset_id !== datasetId || body.dry_run !== true || !body.release_id || body.file_count !== files.length) {
    return kept("the served release could not be read");
  }
  if (body.changed !== false) return kept("production serves other buckets than this cohort derives");
  const updated = splicePinDataset(text, datasetId, { dataset_id: datasetId, release_id: body.release_id, files });
  if (updated == null) return kept("the pin row could not be located");
  // determinism-lint: allow write the owning builder carries its derived pin row into the delivery tree
  writeFileSync(path.join(worktree, pinPath), updated);
  return { dataset_id: datasetId, status: "advanced", release_id: body.release_id, previous_release_id: prior.release_id };
}

/**
 * Carry the producer tree's spine and awards rows into another tree's pin.
 * Nothing is copied unless the producer's pin reproduces its own sealed model.
 */
export function adoptProcurementInputPins({
  sourceRoot,
  worktree,
  spawn = gitShowBytes,
  receiptPath = null,
  publishSpawn = defaultSpawn,
  env = process.env,
  deriveFiles = noticeSubjectBucketPinFiles,
} = {}) {
  const coverage = checkProcurementModelPins({ sourceRoot, worktree: sourceRoot, spawn });
  if (!coverage.reproducible) {
    const receipt = { schema: PROCUREMENT_INPUT_PIN_RECEIPT_SCHEMA, status: "kept", reason: describePinSetCoverage(coverage).join("; "), datasets: [] };
    writeReceipt(receiptPath, receipt);
    return receipt;
  }
  const { pin: producerPin } = readPin(sourceRoot);
  let { text, pin } = readPin(worktree);
  const rows = [];
  for (const datasetId of Object.values(PINNED_COHORT_DATASETS)) {
    const next = producerPin.datasets.find((entry) => entry.dataset_id === datasetId);
    const prior = pin.datasets.find((entry) => entry.dataset_id === datasetId);
    if (prior && JSON.stringify(prior) === JSON.stringify(next)) {
      rows.push({ dataset_id: datasetId, status: "unchanged", release_id: prior.release_id });
      continue;
    }
    const updated = prior ? splicePinDataset(text, datasetId, next) : null;
    if (updated == null) {
      const receipt = { schema: PROCUREMENT_INPUT_PIN_RECEIPT_SCHEMA, status: "kept", reason: `the pin row for ${datasetId} could not be located`, datasets: [] };
      writeReceipt(receiptPath, receipt);
      return receipt;
    }
    text = updated;
    rows.push({ dataset_id: datasetId, status: "advanced", release_id: next.release_id, previous_release_id: prior.release_id });
  }
  const advanced = rows.some((row) => row.status === "advanced");
  if (advanced) {
    // determinism-lint: allow write the owning builder carries its own pin rows into the delivery tree
    writeFileSync(path.join(worktree, CONTRACTS_AWARDS_PIN), text);
  }
  // The buckets follow the cohort just adopted. A row that cannot be carried
  // keeps its prior release and never withholds the spine and awards rows.
  let derived;
  try {
    derived = adoptDerivedBucketPin({ sourceRoot, worktree, spawn: publishSpawn, env, deriveFiles });
  } catch (error) {
    derived = { dataset_id: DERIVED_COHORT_DATASET.dataset_id, status: "kept", reason: `the bucket row was not carried: ${error.message}` };
  }
  const receipt = {
    schema: PROCUREMENT_INPUT_PIN_RECEIPT_SCHEMA,
    status: advanced || derived.status === "advanced" ? "adopted" : "unchanged",
    source_cohort: coverage.source_cohort,
    datasets: rows,
    derived_datasets: [derived],
  };
  writeReceipt(receiptPath, receipt);
  return receipt;
}

function writeReceipt(file, receipt) {
  if (!file) return;
  // determinism-lint: allow write the owning builder writes its own receipt
  mkdirSync(path.dirname(file), { recursive: true });
  // determinism-lint: allow write the owning builder writes its own receipt
  writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`);
}

function parseArgs(argv) {
  const out = { mode: null, sourceRoot: ROOT, worktree: null, receiptPath: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--propose" || arg === "--check" || arg === "--adopt") {
      if (out.mode) throw new Error("specify one of --propose, --check or --adopt");
      out.mode = arg.slice(2);
    } else if (arg === "--source-root") out.sourceRoot = path.resolve(argv[++i]);
    else if (arg === "--worktree") out.worktree = path.resolve(argv[++i]);
    else if (arg === "--receipt-out") out.receiptPath = path.resolve(argv[++i]);
    else throw new Error(`unexpected argument: ${arg}`);
  }
  if (!out.mode) throw new Error("specify one of --propose, --check or --adopt");
  out.worktree ||= out.sourceRoot;
  return out;
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.mode === "check") {
    const coverage = checkProcurementInputPins(args);
    for (const line of describePinSetCoverage(coverage)) console.error(`procurement input pins: ${line}`);
    if (coverage.reproducible) console.log("procurement input pins name the sealed source cohort");
    else process.exitCode = 1;
    return;
  }
  if (args.mode === "adopt") {
    if (args.worktree === args.sourceRoot) throw new Error("--adopt needs a --worktree other than --source-root");
    const receipt = adoptProcurementInputPins({ ...args, receiptPath: args.receiptPath || path.join(args.worktree, PROCUREMENT_INPUT_PIN_RECEIPT_PATH) });
    console.log(JSON.stringify({
      status: receipt.status,
      ...(receipt.reason ? { reason: receipt.reason } : {}),
      ...(receipt.derived_datasets ? { derived_datasets: receipt.derived_datasets } : {}),
    }));
    return;
  }
  const receipt = proposeProcurementInputPins({ ...args, receiptPath: args.receiptPath || path.join(args.worktree, PROCUREMENT_INPUT_PIN_RECEIPT_PATH) });
  console.log(JSON.stringify({ status: receipt.status, datasets: receipt.datasets }));
  if (receipt.status !== "pinned") process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error?.stack || error);
    process.exitCode = 1;
  }
}
