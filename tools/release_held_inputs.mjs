#!/usr/bin/env node
/**
 * A held input is committed only with the releases built from it.
 *
 * The hosted refresh withholds a Git input when a pinned release is built from
 * it, because pull request checks rebuild that release from the committed
 * input and compare it with the pin. The warehouse data pull request acquires
 * such an input instead, and its rebuild rewrites a few tracked files that
 * pinned releases are built from as well. Its retained pin step publishes some
 * of those releases, and this command publishes the rest and then guards the
 * commit:
 *
 *   --propose --worktree <dir>   publish each release in HELD_RELEASE_DATASETS
 *                                whose rebuilt bytes in <dir> differ from its
 *                                pin, and advance that pin row. One release
 *                                that cannot be published keeps its prior
 *                                generation and leaves the other rows alone.
 *   --check --worktree <dir>     exit non-zero unless, for every path in
 *                                COMMIT_CHECK_ROWS staged in <dir>, each
 *                                release built from it is pinned at the bytes
 *                                present in <dir>.
 *   --check --held-releases      the same, reading only the releases
 *                                `--propose` publishes. The publisher asks
 *                                this straight after `--propose`, before it
 *                                restores the entity intelligence inputs
 *                                from their pins: after that the tree agrees
 *                                with those pins whatever was published.
 *
 *   --put-back --worktree <dir>  put district activity back when the checks
 *                                fail and the publisher puts the held inputs
 *                                back. It is the one release published before
 *                                the rebuild, with the rules snapshot. If its
 *                                pin row in <dir> is not the committed one,
 *                                the store is rolled back to the release the
 *                                committed row names and the row is restored.
 *                                Exits non-zero when the store could not be
 *                                rolled back; the pin row is then left alone.
 *
 * `--check` reads the index, the pin files and the release files. It publishes
 * nothing and contacts nothing. `--propose` and `--put-back` contact the
 * release store only.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { COMMIT_CHECK_ROWS, HELD_RELEASE_DATASETS } from "./lib/held_input_release.mjs";
import {
  DISTRICT_ACTIVITY_PIN_DATASET,
  RETAINED_PIN_DATASETS,
  RETAINED_PIN_OWNER,
  restorePinDataset,
  sha256Hex,
} from "./lib/linked_release_generation.mjs";
import { r2ArgsFromEnv } from "./refresh_linked_land_generation.mjs";

export const HELD_INPUT_RELEASE_SCHEMA = "cityscroll.held_input_release_check.v1";
export const HELD_INPUT_PUT_BACK_SCHEMA = "cityscroll.held_input_put_back.v1";
const PUBLISHER = "tools/publish_data_release.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function pinOf(datasetId) {
  const row = RETAINED_PIN_DATASETS.find((entry) => entry.dataset_id === datasetId)
    || HELD_RELEASE_DATASETS.find((entry) => entry.dataset_id === datasetId);
  return row?.pin || null;
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** The releases that must be pinned at this tree's bytes, given the held inputs about to be committed. */
export function releasesOwed(movedPaths, rows = COMMIT_CHECK_ROWS) {
  const moved = rows.filter((row) => movedPaths.includes(row.path));
  return [...new Set(moved.flatMap((row) => row.releases))];
}

function fileGap(root, datasetId, releaseId, file) {
  let bytes = null;
  try {
    bytes = readFileSync(path.join(root, file.path));
  } catch {
    bytes = null;
  }
  if (!bytes) return { dataset_id: datasetId, path: file.path, reason: "release_not_built" };
  if (sha256Hex(bytes) === file.sha256 && bytes.length === file.bytes) return null;
  return { dataset_id: datasetId, path: file.path, reason: "pin_names_other_bytes", pinned_release: releaseId };
}

function releaseGaps(root, pinRoot, pinPath, datasetId) {
  const pin = pinPath ? readJson(path.join(pinRoot, pinPath)) : null;
  const row = pin?.datasets?.find((entry) => entry.dataset_id === datasetId);
  if (!row?.files?.length) return [{ dataset_id: datasetId, reason: "no_pin_row" }];
  return row.files.map((file) => fileGap(root, datasetId, row.release_id, file)).filter(Boolean);
}

/**
 * One gap per release file whose pin does not name the bytes in `root`. An
 * empty list means every moved input and the pins beside it are one
 * generation. `pinRoot` is where the pin files are read from.
 */
export function heldInputPinGaps({ root, movedPaths, rows = COMMIT_CHECK_ROWS, pinFor = pinOf, pinRoot = root }) {
  return releasesOwed(movedPaths, rows).flatMap((datasetId) => releaseGaps(root, pinRoot, pinFor(datasetId), datasetId));
}

/** Held input paths staged in the index of `root`. */
export function stagedHeldInputs(root, rows = COMMIT_CHECK_ROWS, spawn = spawnSync) {
  const paths = [...new Set(rows.map((row) => row.path))];
  const result = spawn("git", ["-C", root, "diff", "--cached", "--name-only", "--", ...paths], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`the staged paths could not be read: ${String(result.stderr || "").trim()}`);
  return result.stdout.split("\n").filter(Boolean);
}

// The commit check rows, keeping only the releases the held release step publishes.
function keepingReleases(row, published) {
  return { ...row, releases: row.releases.filter((datasetId) => published.has(datasetId)) };
}

export function heldReleaseRows(rows = COMMIT_CHECK_ROWS, held = HELD_RELEASE_DATASETS) {
  const published = new Set(held.map((row) => row.dataset_id));
  return rows.map((row) => keepingReleases(row, published));
}

export function checkHeldInputRelease({ root, heldReleasesOnly = false, spawn = spawnSync } = {}) {
  const rows = heldReleasesOnly ? heldReleaseRows() : COMMIT_CHECK_ROWS;
  const movedPaths = stagedHeldInputs(root, COMMIT_CHECK_ROWS, spawn);
  const gaps = heldInputPinGaps({ root, movedPaths, rows });
  return {
    schema: HELD_INPUT_RELEASE_SCHEMA,
    ok: gaps.length === 0,
    moved_inputs: movedPaths,
    releases_checked: releasesOwed(movedPaths, rows),
    gaps,
  };
}

/**
 * Publish the releases built from held inputs that the retained pin step does
 * not own, by running that step's command for exactly those datasets. Each
 * release advances on its own: an unreadable source age, an upload failure or
 * a mismatched digest keeps that release's prior generation. Returns the
 * command's exit status, which is non-zero when any release was kept.
 */
export function proposeHeldReleases({ worktree, receiptPath, rows = HELD_RELEASE_DATASETS, spawn = spawnSync } = {}) {
  const ran = spawn(process.execPath, [
    path.join(worktree, RETAINED_PIN_OWNER),
    "--propose",
    "--source-root", worktree,
    "--worktree", worktree,
    "--only", rows.map((row) => row.dataset_id).join(","),
    "--receipt-out", receiptPath,
  ], { cwd: worktree, stdio: "inherit" });
  return ran.status ?? 1;
}

function pinRowOf(text, datasetId) {
  try {
    return JSON.parse(text).datasets.find((entry) => entry.dataset_id === datasetId) || null;
  } catch {
    return null;
  }
}

/**
 * Put back a release that was published before the rebuild from an input the
 * publisher is now putting back. Publishing moved two things: the store's
 * channel, which is what production reads, and the pin row in the worktree.
 * Both go back to the release the committed pin names, in that order, so a
 * store that cannot be rolled back leaves the pin row naming what the store
 * still serves.
 *
 * `status` is `not_published` when the row is already the committed one,
 * `put_back` when both were restored, and `kept` with a `reason` otherwise.
 */
export function putBackPublishedRelease({
  worktree,
  dataset = DISTRICT_ACTIVITY_PIN_DATASET,
  env = process.env,
  spawn = spawnSync,
} = {}) {
  const result = { schema: HELD_INPUT_PUT_BACK_SCHEMA, dataset_id: dataset.dataset_id, pin: dataset.pin };
  const pinFile = path.join(worktree, dataset.pin);
  const text = readFileSync(pinFile, "utf8");
  const shown = spawn("git", ["-C", worktree, "show", `HEAD:${dataset.pin}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (shown.status !== 0) return { ...result, status: "kept", reason: "committed_pin_unreadable" };
  const current = pinRowOf(text, dataset.dataset_id);
  const committed = pinRowOf(shown.stdout, dataset.dataset_id);
  if (!current?.release_id || !committed?.release_id) return { ...result, status: "kept", reason: "no_pin_row" };
  if (current.release_id === committed.release_id) {
    return { ...result, status: "not_published", release_id: committed.release_id };
  }
  const moved = { published_release_id: current.release_id, committed_release_id: committed.release_id };
  const restored = restorePinDataset(text, dataset.dataset_id, shown.stdout);
  if (restored == null) return { ...result, ...moved, status: "kept", reason: "pin_row_not_found" };
  const r2 = r2ArgsFromEnv(env);
  if (!r2) return { ...result, ...moved, status: "kept", reason: "no_release_store" };
  const rolledBack = spawn(process.execPath, [
    path.join(worktree, PUBLISHER),
    ...r2,
    "--rollback", dataset.dataset_id,
    "--to-release", committed.release_id,
  ], { cwd: worktree, env, encoding: "utf8" });
  if ((rolledBack.status ?? 1) !== 0) {
    return { ...result, ...moved, status: "kept", reason: "store_rollback_failed" };
  }
  writeFileSync(pinFile, restored);
  return { ...result, ...moved, status: "put_back" };
}

function parseArgs(argv) {
  const out = { check: false, propose: false, putBack: false, heldReleasesOnly: false, worktree: ROOT, receiptPath: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") out.check = true;
    else if (arg === "--propose") out.propose = true;
    else if (arg === "--put-back") out.putBack = true;
    else if (arg === "--held-releases") out.heldReleasesOnly = true;
    else if (arg === "--worktree") out.worktree = path.resolve(argv[++i]);
    else if (arg === "--receipt-out") out.receiptPath = path.resolve(argv[++i]);
    else throw new Error(`unexpected argument: ${arg}`);
  }
  if ([out.check, out.propose, out.putBack].filter(Boolean).length !== 1) {
    throw new Error("specify one of --propose, --check or --put-back");
  }
  if (out.heldReleasesOnly && !out.check) throw new Error("--held-releases narrows --check");
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.propose) {
      process.exitCode = proposeHeldReleases({
        worktree: args.worktree,
        receiptPath: args.receiptPath || path.join(args.worktree, ".artifacts/held-input-releases.json"),
      });
    } else if (args.putBack) {
      const result = putBackPublishedRelease({ worktree: args.worktree });
      const text = `${JSON.stringify(result)}\n`;
      if (args.receiptPath) {
        mkdirSync(path.dirname(args.receiptPath), { recursive: true });
        writeFileSync(args.receiptPath, text);
      }
      process.stdout.write(text);
      if (result.status === "kept") process.exitCode = 1;
    } else {
      const result = checkHeldInputRelease({ root: args.worktree, heldReleasesOnly: args.heldReleasesOnly });
      process.stdout.write(`${JSON.stringify(result)}\n`);
      if (!result.ok) process.exitCode = 1;
    }
  } catch (error) {
    console.error(error?.message || error);
    process.exitCode = 1;
  }
}
