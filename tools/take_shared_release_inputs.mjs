#!/usr/bin/env node
/**
 * Take the pinned inputs other jobs acquired, before anything is built from them.
 *
 * The evening refresh works in its own worktree. Some releases it pins are read
 * from their publishers during the day, into the shared checkout. They used to be
 * pinned from there after the rebuild, so every file built from them still came
 * from the previous release and the pull request failed its own checks. This
 * copies each newer one into the worktree first, so that one night is one
 * generation. It contacts nothing and moves no pin.
 *
 *   --take --source-root <shared checkout> --worktree <dir>
 *                        copy each input whose recorded date is newer, keep the
 *                        replaced files under .artifacts, and print one line for
 *                        each file taken
 *   --put-back --worktree <dir>
 *                        restore the replaced files, for a night whose checks fail
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { vintageFrom } from "./first_class_refresh.mjs";
import { RETAINED_PIN_DATASETS, RETAINED_PIN_GIT_COMPANIONS } from "./lib/linked_release_generation.mjs";

/** Releases the retained pin step publishes that no step of the evening refresh acquires or builds. */
export const SHARED_RELEASE_INPUTS = Object.freeze([
  "community-board-budget-register",
  "community-board-geography-lookup",
  "meeting-geography-backfill",
  "official-cfb-influence-lookup",
  "person-hub-lookup",
]);
/** Tracked files read in the same way. The property snapshot is built from this one. */
export const SHARED_TRACKED_INPUTS = Object.freeze(["property-domain"]);

const KEPT = ".artifacts/shared-release-inputs";
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

function sharedInput(worktree, id, artifacts) {
  const companion = RETAINED_PIN_GIT_COMPANIONS.find((row) => row.artifact_id === id);
  if (companion) return { id, artifact: artifacts.get(id), files: [companion.path] };
  const row = RETAINED_PIN_DATASETS.find((entry) => entry.dataset_id === id);
  const pinned = readJson(join(worktree, row.pin)).datasets.find((entry) => entry.dataset_id === id);
  return { id, artifact: artifacts.get(row.artifact_id), files: pinned.files.map((file) => file.path) };
}

function recordedAt(root, artifact) {
  const file = join(root, artifact.public_artifact_path);
  const value = existsSync(file) ? vintageFrom(readJson(file), artifact.vintage_fields) : null;
  return value ? Date.parse(value) : NaN;
}

function copyFile(from, to, file) {
  mkdirSync(dirname(join(to, file)), { recursive: true });
  copyFileSync(join(from, file), join(to, file));
}

function copyInto(from, to, files) {
  for (const file of files) copyFile(from, to, file);
}

function present(root, files) {
  return files.every((file) => existsSync(join(root, file)));
}

// A partial copy, or one with no newer date, would put an older or a mixed release in the build.
function isNewer({ sourceRoot, worktree }, input) {
  if (!present(sourceRoot, input.files) || !present(worktree, input.files)) return false;
  return recordedAt(sourceRoot, input.artifact) > recordedAt(worktree, input.artifact);
}

function take({ sourceRoot, worktree }, input) {
  copyInto(worktree, join(worktree, KEPT), input.files);
  copyInto(sourceRoot, worktree, input.files);
  return { id: input.id, files: input.files };
}

export function takeSharedReleaseInputs({ sourceRoot, worktree }) {
  const roots = { sourceRoot, worktree };
  const artifacts = new Map(readJson(join(worktree, "site/data/source_contracts.json")).first_class_artifacts.map((row) => [row.id, row]));
  const inputs = [...SHARED_RELEASE_INPUTS, ...SHARED_TRACKED_INPUTS].map((id) => sharedInput(worktree, id, artifacts));
  const taken = inputs.filter((input) => isNewer(roots, input)).map((input) => take(roots, input));
  mkdirSync(join(worktree, KEPT), { recursive: true });
  writeFileSync(join(worktree, KEPT, "taken.json"), `${JSON.stringify(taken)}\n`);
  return taken;
}

export function putBackSharedReleaseInputs({ worktree }) {
  const record = join(worktree, KEPT, "taken.json");
  const taken = existsSync(record) ? readJson(record) : [];
  copyInto(join(worktree, KEPT), worktree, taken.flatMap((row) => row.files));
  writeFileSync(record, "[]\n");
  return taken;
}

function linesFor({ id, files }) {
  return files.map((file) => `${id}\t${file}`).join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const value = (flag) => (process.argv.includes(flag) ? resolve(process.argv[process.argv.indexOf(flag) + 1]) : null);
  const [worktree, sourceRoot] = [value("--worktree"), value("--source-root")];
  const taking = process.argv.includes("--take");
  if (!worktree || taking === process.argv.includes("--put-back") || (taking && !sourceRoot)) {
    throw new Error("usage: --take --source-root <dir> --worktree <dir> | --put-back --worktree <dir>");
  }
  const rows = taking ? takeSharedReleaseInputs({ sourceRoot, worktree }) : putBackSharedReleaseInputs({ worktree });
  console.log(rows.map(linesFor).join("\n"));
}
