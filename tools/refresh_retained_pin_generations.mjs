#!/usr/bin/env node
// Publish retained pin generations from the checkout. Each dataset advances on
// its own. A moved dependency, a missing recorded source age, an upload
// failure, or a mismatched digest keeps that dataset's prior release and
// leaves every other pin row in place. This command does not contact a source.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { vintageFrom } from "./first_class_refresh.mjs";
import { HELD_RELEASE_DATASETS } from "./lib/held_input_release.mjs";
import {
  DISTRICT_ACTIVITY_PIN_DATASET,
  RETAINED_DERIVED_PINNED_INPUTS,
  RETAINED_PIN_DATASETS,
  RETAINED_PIN_GIT_COMPANIONS,
  proposeRetainedPinGenerations,
  sha256Hex,
  splicePinDataset,
} from "./lib/linked_release_generation.mjs";
import { replacingTheActiveRelease } from "./lib/active_release_baseline.mjs";
import { r2ArgsFromEnv } from "./refresh_linked_land_generation.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function defaultSpawn(executable, args, options) {
  const timeout = Number(options.env?.FIRST_CLASS_REFRESH_STEP_TIMEOUT_MS);
  return spawnSync(executable, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    timeout: Number.isFinite(timeout) && timeout > 0 ? timeout : undefined,
    killSignal: "SIGKILL",
  });
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function hashFile(root, rel) {
  const file = join(root, rel);
  if (!existsSync(file)) return null;
  const bytes = readFileSync(file);
  return { path: rel, sha256: sha256Hex(bytes), bytes: bytes.length };
}

function loadPins(worktree, datasets) {
  const pins = {};
  const texts = {};
  for (const dataset of datasets) {
    if (texts[dataset.pin]) continue;
    const text = readFileSync(join(worktree, dataset.pin), "utf8");
    texts[dataset.pin] = text;
    pins[dataset.pin] = JSON.parse(text);
  }
  return { pins, texts };
}

function vintageFor(artifactRoot, artifactId, registry) {
  const artifact = registry.first_class_artifacts.find((row) => row.id === artifactId);
  if (!artifact) return null;
  const file = join(artifactRoot, artifact.public_artifact_path);
  if (!existsSync(file)) return null;
  try {
    return vintageFrom(JSON.parse(readFileSync(file, "utf8")), artifact.vintage_fields);
  } catch {
    return null;
  }
}

function writeReceipt(path, decision) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(decision, null, 2)}\n`);
}

export function runRetainedPinPropose({
  sourceRoot,
  worktree,
  spawn = defaultSpawn,
  env = process.env,
  receiptPath = null,
  datasets = RETAINED_PIN_DATASETS,
  companions = RETAINED_PIN_GIT_COMPANIONS,
  vintages = null,
}) {
  const { pins, texts } = loadPins(worktree, datasets);
  const registry = vintages ? null : readJson(join(sourceRoot, "site/data/source_contracts.json"));
  const attempts = [];
  function hashDatasetFiles(root, files) {
    const present = [];
    let absent = 0;
    let drifted = false;
    for (const entry of files) {
      const hashed = hashFile(root, entry.path);
      if (!hashed) {
        absent += 1;
        continue;
      }
      present.push(hashed);
      if (hashed.sha256 !== entry.sha256 || hashed.bytes !== entry.bytes) drifted = true;
    }
    return { present, absent, drifted };
  }

  for (const dataset of datasets) {
    const row = pins[dataset.pin]?.datasets?.find((entry) => entry.dataset_id === dataset.dataset_id);
    if (!row?.files?.length) {
      const observedAt = vintages
        ? vintages[dataset.artifact_id] ?? null
        : vintageFor(sourceRoot, dataset.artifact_id, registry);
      attempts.push({ dataset_id: dataset.dataset_id, pin: dataset.pin, missing: true, files: [], observed_at: observedAt });
      continue;
    }
    let selectedRoot = sourceRoot;
    let hashed = hashDatasetFiles(sourceRoot, row.files);
    if (sourceRoot !== worktree) {
      const fromWorktree = hashDatasetFiles(worktree, row.files);
      const worktreeComplete = fromWorktree.absent === 0 && fromWorktree.present.length === row.files.length;
      const sourceComplete = hashed.absent === 0 && hashed.present.length === row.files.length;
      // The dated data PR refreshes some artifacts in its own worktree while
      // other cohorts write into the shared source checkout. Prefer the
      // worktree copy when it is a complete, advanced copy; otherwise keep the
      // source checkout and fall back to a complete worktree copy when the
      // source has none.
      if (worktreeComplete && (fromWorktree.drifted || !sourceComplete)) {
        selectedRoot = worktree;
        hashed = fromWorktree;
      }
    }
    if (dataset.path) {
      hashed.primaryMissing = !hashed.present.some((file) => file.path === dataset.path);
    }
    const observedAt = vintages
      ? vintages[dataset.artifact_id] ?? null
      : vintageFor(selectedRoot, dataset.artifact_id, registry);
    const { present, absent, drifted, primaryMissing } = hashed;
    // A partial tree must not be published over a release that still lists the
    // absent files. When every file that is present still matches, keep the
    // prior generation instead of calling that absence a new upload.
    const keepPrior = !drifted || (absent > 0 && !primaryMissing);
    const missing = primaryMissing || !present.length;
    attempts.push({
      dataset_id: dataset.dataset_id,
      artifact_id: dataset.artifact_id,
      pin: dataset.pin,
      missing,
      files: missing || keepPrior ? row.files : present,
      observed_at: observedAt,
      source_root: selectedRoot,
    });
  }
  for (const companion of companions) {
    const present = [sourceRoot, worktree].some((root) => existsSync(join(root, companion.path)));
    if (!present) {
      attempts.push({
        dataset_id: companion.artifact_id,
        pin: datasets.find((row) => row.dataset_id === companion.dataset_id)?.pin,
        missing: true,
        files: [],
      });
    }
  }

  const r2 = r2ArgsFromEnv(env);
  for (const attempt of attempts) {
    if (attempt.missing || !attempt.files?.length) continue;
    const prior = pins[attempt.pin]?.datasets?.find((entry) => entry.dataset_id === attempt.dataset_id);
    const unchanged = prior && prior.files.length === attempt.files.length && prior.files.every((file, index) => {
      const local = attempt.files[index];
      return local.path === file.path && local.sha256 === file.sha256 && local.bytes === file.bytes;
    });
    if (unchanged) continue;
    if (!attempt.observed_at) continue;
    if (!r2) {
      attempt.publication = { ok: false, reason: "upload_failure", changed: false };
      continue;
    }
    const receiptFile = join(worktree, ".artifacts", `retained-pin-${attempt.dataset_id}.json`);
    mkdirSync(dirname(receiptFile), { recursive: true });
    const args = [
      join(worktree, "tools/publish_data_release.mjs"),
      ...r2,
      "--dataset", attempt.dataset_id,
      ...attempt.files.flatMap((file) => ["--path", file.path]),
      "--root-dir", attempt.source_root || sourceRoot,
      "--observed-at", attempt.observed_at,
      "--receipt-out", receiptFile,
    ];
    if (prior?.release_id) args.push("--expected-previous-release", prior.release_id);
    const result = spawn(process.execPath, args, { cwd: worktree, env });
    if ((result.status ?? 1) !== 0) {
      attempt.publication = { ok: false, reason: "upload_failure", changed: false };
      continue;
    }
    let body;
    try {
      body = JSON.parse(readFileSync(receiptFile, "utf8"));
    } catch {
      attempt.publication = { ok: false, reason: "upload_failure", changed: false };
      continue;
    }
    attempt.publication = {
      ok: body.dataset_id === attempt.dataset_id && Boolean(body.release_id),
      changed: body.changed !== false && body.release_id !== prior?.release_id,
      release_id: body.release_id,
      previous_release_id: body.previous_release_id || prior?.release_id,
      files: attempt.files,
      reason: body.dataset_id === attempt.dataset_id && body.release_id ? null : "mismatched_digest",
    };
    if (!attempt.publication.ok) attempt.publication.reason = "mismatched_digest";
  }

  const decision = proposeRetainedPinGenerations({ pins, attempts });
  if (decision.rollbacks.length && r2) {
    for (const item of decision.rollbacks) {
      spawn(process.execPath, [
        join(worktree, "tools/publish_data_release.mjs"),
        ...r2,
        "--rollback", item.dataset_id,
        "--to-release", item.release_id,
      ], { cwd: worktree, env });
    }
  }
  let pinText = { ...texts };
  for (const rel of decision.stage_paths) {
    const pin = decision.pins[rel];
    let text = pinText[rel];
    for (const row of pin.datasets) {
      const prior = pins[rel].datasets.find((entry) => entry.dataset_id === row.dataset_id);
      if (!prior || prior.release_id === row.release_id) continue;
      const updated = splicePinDataset(text, row.dataset_id, row);
      if (updated == null) {
        decision.gaps.push({ dataset_id: row.dataset_id, reason: "moved_dependency" });
        decision.status = "gap";
        decision.propose = false;
        continue;
      }
      text = updated;
    }
    pinText[rel] = text;
    writeFileSync(join(worktree, rel), text);
  }
  writeReceipt(receiptPath, decision);
  return decision;
}

// The publisher explains a refusal on stderr (an active release that moved, a
// missing writer authority, a store error). Keep the end of it with the gap so
// the receipt and the scheduler log name the cause instead of upload_failure
// alone. Only the tail is kept; a token file is passed by path, never by value.
export const PUBLISH_STDERR_TAIL_CHARS = 2000;

export function publishFailure(datasetId, result) {
  const stderr = String(result?.stderr ?? "").trimEnd();
  const failure = { dataset_id: datasetId, exit_status: result?.status ?? null };
  if (result?.signal) failure.signal = result.signal;
  if (result?.error) failure.error = String(result.error.message || result.error);
  failure.stderr_tail = stderr.length > PUBLISH_STDERR_TAIL_CHARS
    ? stderr.slice(-PUBLISH_STDERR_TAIL_CHARS)
    : stderr;
  return failure;
}

function failureCause(failure) {
  if (failure.stderr_tail) return failure.stderr_tail;
  if (failure.error) return failure.error;
  return failure.signal ? `killed by ${failure.signal}` : `exit status ${failure.exit_status}`;
}

function flagValue(args, flag) {
  const at = args.indexOf(flag);
  return at === -1 ? null : args[at + 1];
}

function unreadableReceipt(path) {
  if (!path) return null;
  try {
    JSON.parse(readFileSync(path, "utf8"));
    return null;
  } catch (error) {
    return `publisher receipt unreadable: ${error.message}`;
  }
}

// The failure a publisher call left, or null when it succeeded.
function callFailure(args, result) {
  const rollbackOf = flagValue(args, "--rollback");
  const datasetId = rollbackOf || flagValue(args, "--dataset");
  if (!datasetId) return null;
  if ((result?.status ?? 1) !== 0) {
    const failure = publishFailure(datasetId, result);
    if (rollbackOf) failure.rollback_to = flagValue(args, "--to-release");
    return failure;
  }
  const unreadable = rollbackOf ? null : unreadableReceipt(flagValue(args, "--receipt-out"));
  return unreadable ? { ...publishFailure(datasetId, result), error: unreadable } : null;
}

/**
 * Retained pin propose that keeps what each failed publisher call said. The
 * receipt gains publication_failures, and each failure is written to stderr
 * as it happens. Without a store no publisher runs; an upload gap then says so.
 */
export function runRetainedPinProposeReportingFailures({ log = (line) => console.error(line), ...options }) {
  const spawn = options.spawn || defaultSpawn;
  const failures = [];
  const decision = runRetainedPinPropose({
    ...options,
    receiptPath: null,
    spawn(executable, args, spawnOptions) {
      const result = spawn(executable, args, spawnOptions);
      const failure = callFailure(args, result);
      if (failure) {
        failures.push(failure);
        log(`publish ${failure.dataset_id} failed:\n${failureCause(failure)}`);
      }
      return result;
    },
  });
  if (!r2ArgsFromEnv(options.env || process.env)) {
    for (const gap of decision.gaps.filter((row) => row.reason === "upload_failure")) {
      const failure = { dataset_id: gap.dataset_id, exit_status: null, error: "CITYSCROLL_R2_PUBLISH_BUCKET is not set", stderr_tail: "" };
      failures.push(failure);
      log(`publish ${failure.dataset_id} failed:\n${failure.error}`);
    }
  }
  if (failures.length) decision.publication_failures = failures;
  writeReceipt(options.receiptPath ?? null, decision);
  return decision;
}

function readPinIfPresent(worktree, rel) {
  const file = join(worktree, rel);
  return existsSync(file) ? readJson(file) : null;
}

function pinnedInputDrift(worktree, input, pin) {
  const row = pin?.datasets?.find((entry) => entry.dataset_id === input.dataset_id);
  const expected = row?.files?.find((file) => file.path === input.path);
  if (!expected?.sha256 || !Number.isInteger(expected.bytes)) return { ...input, reason: "missing_pin_row" };
  const local = hashFile(worktree, input.path);
  if (local && local.sha256 === expected.sha256 && local.bytes === expected.bytes) return null;
  return { ...input, reason: "mismatched_digest", expected_sha256: expected.sha256, actual_sha256: local?.sha256 || null };
}

/** Pin rows that a derived retained lookup must already match before upload. */
export function driftedRetainedPinnedInputs(worktree, datasetId, pins = {}) {
  const drifted = [];
  for (const input of RETAINED_DERIVED_PINNED_INPUTS[datasetId] || []) {
    const problem = pinnedInputDrift(worktree, input, pins[input.pin] ?? readPinIfPresent(worktree, input.pin));
    if (problem) drifted.push(problem);
  }
  return drifted;
}

function unpinnedDerivedDatasets(worktree, datasets) {
  const entries = [];
  for (const dataset of datasets) {
    const drifted = driftedRetainedPinnedInputs(worktree, dataset.dataset_id);
    if (drifted.length) entries.push([dataset.dataset_id, drifted]);
  }
  return entries;
}

function datasetArgument(args) {
  const index = args.indexOf("--dataset");
  return index >= 0 ? args[index + 1] : null;
}

/**
 * Retained pin propose that refuses to upload a derived lookup while its pinned
 * inputs drift. The worktree may have rebuilt that lookup from locally
 * restamped inputs the pins do not name; publishing it would make pull request
 * checks that hydrate those pins fail their freshness gate. The refused dataset
 * keeps its prior release and reports an unpinned_input gap.
 */
export function runPinnedInputGatedPropose(options) {
  const refused = new Map(unpinnedDerivedDatasets(options.worktree, options.datasets || RETAINED_PIN_DATASETS));
  if (!refused.size) return runRetainedPinProposeReportingFailures(options);
  const spawn = options.spawn || defaultSpawn;
  const decision = runRetainedPinProposeReportingFailures({
    ...options,
    receiptPath: null,
    spawn(executable, args, spawnOptions) {
      const datasetId = datasetArgument(args);
      if (!refused.has(datasetId)) return spawn(executable, args, spawnOptions);
      const paths = refused.get(datasetId).map((row) => row.path).join(", ");
      return { status: 1, stderr: `skipping ${datasetId}: pinned inputs drifted (${paths})` };
    },
  });
  for (const gap of decision.gaps) {
    if (refused.has(gap.dataset_id) && gap.reason === "upload_failure") gap.reason = "unpinned_input";
  }
  writeReceipt(options.receiptPath ?? null, decision);
  return decision;
}

function parseArgs(argv) {
  const out = { propose: false, sourceRoot: ROOT, worktree: ROOT, receiptPath: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--propose") out.propose = true;
    else if (arg === "--source-root") out.sourceRoot = resolve(argv[++i]);
    else if (arg === "--worktree") out.worktree = resolve(argv[++i]);
    else if (arg === "--receipt-out") out.receiptPath = resolve(argv[++i]);
    else throw new Error(`unexpected argument: ${arg}`);
  }
  if (!out.propose) throw new Error("specify --propose");
  return out;
}

function splitDatasetIds(raw) {
  const ids = [];
  for (const part of String(raw || "").split(",")) {
    if (part) ids.push(part);
  }
  return ids;
}

function withoutOnlyFlag(argv) {
  const rest = [];
  let only = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--only") {
      only = new Set(splitDatasetIds(argv[i + 1]));
      i += 1;
    } else {
      rest.push(argv[i]);
    }
  }
  return { only, rest };
}

// A release built from a held input is selectable by id too. Its row says
// where its recorded age is read; district activity is one of them.
function selectPinDatasets(only) {
  const selected = [];
  const seen = new Set();
  for (const row of [...HELD_RELEASE_DATASETS, DISTRICT_ACTIVITY_PIN_DATASET, ...RETAINED_PIN_DATASETS]) {
    if (!only.has(row.dataset_id) || seen.has(row.dataset_id)) continue;
    seen.add(row.dataset_id);
    selected.push(row);
  }
  return selected;
}

function readVintageField(root, rel, field) {
  if (!field || !rel) return null;
  try {
    const value = JSON.parse(readFileSync(join(root, rel), "utf8"))?.[field];
    return typeof value === "string" && value ? value : null;
  } catch {
    return null;
  }
}

// District activity has no first-class artifact row, so its recorded age is the
// built_at on the file the warehouse just rebuilt. A release built from a held
// input names the file and field its age is read from. Pass that age in only
// when every selected dataset carries one. The two roots are the same checkout
// in the data pull request; prefer the worktree copy when they differ.
export function vintageOverrides(datasets, sourceRoot, worktree) {
  const pairs = [];
  for (const dataset of datasets) {
    if (!dataset.vintage_field || !dataset.artifact_id) return null;
    const rel = dataset.vintage_path || dataset.path;
    const value = readVintageField(worktree, rel, dataset.vintage_field)
      || readVintageField(sourceRoot, rel, dataset.vintage_field);
    if (!value) return null;
    pairs.push([dataset.artifact_id, value]);
  }
  return Object.fromEntries(pairs);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { only, rest } = withoutOnlyFlag(process.argv.slice(2));
    const args = parseArgs(rest);
    const selected = only ? selectPinDatasets(only) : null;
    if (only && !selected.length) throw new Error(`unknown retained dataset: ${[...only].join(",")}`);
    const vintages = selected ? vintageOverrides(selected, args.sourceRoot, args.worktree) : null;
    const decision = runPinnedInputGatedPropose({
      sourceRoot: args.sourceRoot,
      worktree: args.worktree,
      receiptPath: args.receiptPath || join(args.worktree, ".artifacts/retained-pin-generations.json"),
      // An upload replaces the release the channel has active, not the one a pin names.
      spawn: replacingTheActiveRelease({
        spawn: defaultSpawn,
        datasetIds: (selected || RETAINED_PIN_DATASETS).map((row) => row.dataset_id),
      }),
      ...(selected ? { datasets: selected, companions: [] } : {}),
      ...(vintages ? { vintages } : {}),
    });
    process.stdout.write(`${JSON.stringify({ status: decision.status, gaps: decision.gaps })}\n`);
    if (decision.status === "gap" || decision.status === "partial") process.exitCode = 1;
  } catch (error) {
    console.error(error?.stack || error);
    process.exitCode = 1;
  }
}
