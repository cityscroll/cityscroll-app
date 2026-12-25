#!/usr/bin/env node
/**
 * A held input is committed only with the releases built from it.
 *
 * The hosted refresh withholds a Git input when a pinned release is built from
 * it, because pull request checks rebuild that release from the committed
 * input and compare it with the pin. The warehouse data pull request acquires
 * such an input instead, and its retained pin step publishes the release.
 * This command is the last check before that pull request commits:
 *
 *   --check --worktree <dir>   exit non-zero unless, for every held input
 *                              staged in <dir>, each release built from it is
 *                              pinned at the bytes present in <dir>.
 *
 * It reads the index, the pin files and the release files. It publishes
 * nothing and contacts nothing.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { HELD_INPUT_RELEASES } from "./lib/held_input_release.mjs";
import { RETAINED_PIN_DATASETS, sha256Hex } from "./lib/linked_release_generation.mjs";

export const HELD_INPUT_RELEASE_SCHEMA = "cityscroll.held_input_release_check.v1";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function pinOf(datasetId) {
  return RETAINED_PIN_DATASETS.find((row) => row.dataset_id === datasetId)?.pin || null;
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** The releases that must be pinned at this tree's bytes, given the held inputs about to be committed. */
export function releasesOwed(movedPaths, rows = HELD_INPUT_RELEASES) {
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
export function heldInputPinGaps({ root, movedPaths, rows = HELD_INPUT_RELEASES, pinFor = pinOf, pinRoot = root }) {
  return releasesOwed(movedPaths, rows).flatMap((datasetId) => releaseGaps(root, pinRoot, pinFor(datasetId), datasetId));
}

/** Held input paths staged in the index of `root`. */
export function stagedHeldInputs(root, rows = HELD_INPUT_RELEASES, spawn = spawnSync) {
  const result = spawn("git", ["-C", root, "diff", "--cached", "--name-only", "--", ...rows.map((row) => row.path)], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`the staged paths could not be read: ${String(result.stderr || "").trim()}`);
  return result.stdout.split("\n").filter(Boolean);
}

export function checkHeldInputRelease({ root, spawn = spawnSync } = {}) {
  const movedPaths = stagedHeldInputs(root, HELD_INPUT_RELEASES, spawn);
  const gaps = heldInputPinGaps({ root, movedPaths });
  return {
    schema: HELD_INPUT_RELEASE_SCHEMA,
    ok: gaps.length === 0,
    moved_inputs: movedPaths,
    releases_checked: releasesOwed(movedPaths),
    gaps,
  };
}

function parseArgs(argv) {
  const out = { check: false, worktree: ROOT };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") out.check = true;
    else if (arg === "--worktree") out.worktree = path.resolve(argv[++i]);
    else throw new Error(`unexpected argument: ${arg}`);
  }
  if (!out.check) throw new Error("specify --check");
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const result = checkHeldInputRelease({ root: args.worktree });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error(error?.message || error);
    process.exitCode = 1;
  }
}
