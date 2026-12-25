#!/usr/bin/env node
/**
 * Replay the delivery of open contracts from frozen inputs, with no publication.
 *
 * The hosted refresh withholds open contracts because the pinned agency
 * constellation is built from them. This replay answers, offline, whether the
 * warehouse data pull request can deliver them instead:
 *
 *   1. which withheld inputs an installed schedule acquires;
 *   2. what the constellation rebuilds to from the committed open contracts
 *      and from a recorded acquisition;
 *   3. what the pull request check says about that acquisition with the old
 *      pin and with the rebuilt release;
 *   4. whether the commit check refuses the acquisition while the pin names
 *      the old bytes, and admits it once the owner command has advanced it.
 *
 * Frozen inputs: the pinned releases this checkout names by content hash, and
 * one recorded open-contracts acquisition under test/fixtures. The publisher
 * is recorded, not run: the replay notes the upload the owner command asks for
 * and answers it as a successful upload would. Nothing is uploaded.
 *
 *   node test/helpers/held_input_release_replay.mjs --disposable-tree            compare with the committed receipt
 *   node test/helpers/held_input_release_replay.mjs --disposable-tree --write    rewrite the receipt
 *   node test/helpers/held_input_release_replay.mjs --schedule-only              part 1 only; reads nothing pinned
 *
 * Parts 2 to 4 rebuild files under site/ in place and put them back, so they
 * need the pinned inputs restored first (tools/hydrate_r2_inputs.mjs
 * --disposable-tree, then tools/build_shared_procurement_read_model.mjs).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { GATED_PIN_INPUTS } from "../../tools/lib/gated_release_outputs.mjs";
import { HELD_INPUT_RELEASES, classifyHeldInputs } from "../../tools/lib/held_input_release.mjs";
import { RETAINED_PIN_DATASETS, sha256Hex } from "../../tools/lib/linked_release_generation.mjs";
import { runRetainedPinPropose } from "../../tools/refresh_retained_pin_generations.mjs";
import { heldInputPinGaps } from "../../tools/release_held_inputs.mjs";

export const REPLAY_SCHEMA = "cityscroll.held_input_release_replay.v1";
export const REPLAY_RECEIPT = "test/fixtures/held-input-release/replay-receipt.json";
export const ACQUIRED_OPEN_CONTRACTS = "test/fixtures/held-input-release/money_default_open.acquired.json";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HELD = HELD_INPUT_RELEASES.find((row) => row.artifact_id === "contracts-open");
const RELEASE = RETAINED_PIN_DATASETS.find((row) => row.dataset_id === HELD.releases[0]);
const SNAPSHOT = "site/data/money_resident_snapshot.json";
const NOTICE_CONTEXT = "site/data/notice_context_lookup.json";
const CONSTELLATION_BUILDER = "tools/build_agency_constellation_documents.mjs";
export const SCHEDULES = [
  "ops/dagster/cityscroll_dagster/assets.py",
  "ops/dagster/warehouse-data-pr.sh",
  "ops/dagster/cityscroll_dagster/definitions.py",
];
// The order the warehouse rebuild runs them in: the snapshot is built from
// open contracts, the notice context from the snapshot.
const BUILDERS = [
  "tools/build_money_resident_snapshot.mjs",
  "tools/build_notice_context_lookup.mjs",
  CONSTELLATION_BUILDER,
];
// Everything those builders write: four files and the agency pages. The
// replay puts each back when it ends.
const REBUILT = [
  HELD.path,
  SNAPSHOT,
  NOTICE_CONTEXT,
  RELEASE.path,
  "site/data/agency_route_identity_report.json",
  "site/agencies",
];
const NEEDED = [
  "site/data/ocp_awards_warehouse_lookup.json",
  "site/data/entity_intelligence_lookup.json",
  "site/data/procurement_browse_rows.json",
  RELEASE.path,
  NOTICE_CONTEXT,
];

function readJson(root, rel) {
  return JSON.parse(readFileSync(path.join(root, rel), "utf8"));
}

function hashOf(root, rel) {
  try {
    const bytes = readFileSync(path.join(root, rel));
    return { sha256: sha256Hex(bytes), bytes: bytes.length };
  } catch {
    return null;
  }
}

function filesUnder(root, rel) {
  const full = path.join(root, rel);
  if (!existsSync(full)) return [];
  if (!statSync(full).isDirectory()) return [rel];
  return readdirSync(full).flatMap((name) => filesUnder(root, path.join(rel, name)));
}

function keepBytes(root, rels) {
  const kept = new Map();
  for (const rel of rels.flatMap((entry) => filesUnder(root, entry))) kept.set(rel, readFileSync(path.join(root, rel)));
  return kept;
}

// Put back every file as it was, and remove any file the builders added.
function putBack(root, rels, kept) {
  for (const rel of rels.flatMap((entry) => filesUnder(root, entry))) {
    if (!kept.has(rel)) rmSync(path.join(root, rel), { force: true });
  }
  for (const [rel, bytes] of kept) {
    const file = path.join(root, rel);
    if (!existsSync(file) || !readFileSync(file).equals(bytes)) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, bytes);
    }
  }
}

/** Part 1. `textOf` returns one schedule file; the default reads this checkout. */
export function replaySchedule({ root = ROOT, textOf = (rel) => readFileSync(path.join(root, rel), "utf8") } = {}) {
  const contracts = readJson(root, "site/data/source_contracts.json");
  const rows = classifyHeldInputs({
    artifacts: contracts.first_class_artifacts,
    heldInputs: GATED_PIN_INPUTS,
    scheduledText: SCHEDULES.map(textOf).join("\n"),
  });
  const orphaned = rows.filter((row) => row.owner === "orphaned").map((row) => row.id).sort();
  return {
    withheld_inputs: rows.length,
    with_an_installed_schedule: rows.length - orphaned.length,
    without_one: orphaned,
  };
}

function scheduleAt(root, ref) {
  return replaySchedule({
    root,
    textOf: (rel) => {
      const shown = spawnSync("git", ["-C", root, "show", `${ref}:${rel}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      if (shown.status !== 0) throw new Error(`${ref}:${rel} could not be read`);
      return shown.stdout;
    },
  });
}

function build(root) {
  for (const builder of BUILDERS) {
    const ran = spawnSync(process.execPath, [builder], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (ran.status !== 0) throw new Error(`${builder} failed: ${String(ran.stderr || "").trim().split("\n")[0]}`);
  }
}

function pinnedFile(pinRoot, pinPath, datasetId, rel) {
  const row = readJson(pinRoot, pinPath).datasets.find((entry) => entry.dataset_id === datasetId);
  return { release_id: row.release_id, file: row.files.find((file) => file.path === rel) };
}

function rebuiltAgainstPin(root, pinRoot, pinPath, datasetId, rel) {
  const { release_id: releaseId, file } = pinnedFile(pinRoot, pinPath, datasetId, rel);
  const rebuilt = hashOf(root, rel);
  return {
    pinned_release: releaseId,
    rebuilt_sha256: rebuilt?.sha256 || null,
    pin_names_rebuilt_bytes: Boolean(rebuilt && file && rebuilt.sha256 === file.sha256 && rebuilt.bytes === file.bytes),
  };
}

// The check a pull request runs: rebuild the constellation from the committed
// inputs and compare it with the copy the pin restores.
function pullRequestCheck(root) {
  const ran = spawnSync(process.execPath, [CONSTELLATION_BUILDER, "--check"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return ran.status === 0 ? "passes" : "fails";
}

function commitCheck(root, pinRoot) {
  const gaps = heldInputPinGaps({ root, pinRoot, movedPaths: [HELD.path] });
  return {
    releases_not_pinned_at_rebuilt_bytes: gaps.map((gap) => gap.dataset_id).sort(),
    commit: gaps.length ? "refused" : "allowed",
  };
}

// The owner command, as the retained pin step runs it. The publisher is
// answered here; its request is kept for the receipt.
function proposeWithRecordedPublisher(root, pinRoot) {
  const uploads = [];
  const spawn = (_executable, args) => {
    const value = (flag) => args[args.indexOf(flag) + 1];
    const dataset = value("--dataset");
    const paths = args.flatMap((arg, index) => (arg === "--path" ? [args[index + 1]] : []));
    const digest = sha256Hex(paths.map((rel) => hashOf(value("--root-dir"), rel).sha256).join("\n"));
    const previous = args.includes("--expected-previous-release") ? value("--expected-previous-release") : null;
    uploads.push({ dataset_id: dataset, files: paths.length, expected_previous_release: previous, observed_at: value("--observed-at") });
    mkdirSync(path.dirname(value("--receipt-out")), { recursive: true });
    writeFileSync(value("--receipt-out"), JSON.stringify({
      dataset_id: dataset,
      release_id: `replay-${digest.slice(0, 12)}`,
      previous_release_id: previous,
      changed: true,
    }));
    return { status: 0 };
  };
  const decision = runRetainedPinPropose({
    sourceRoot: root,
    worktree: pinRoot,
    spawn,
    env: { CITYSCROLL_R2_PUBLISH_BUCKET: "replay-not-a-bucket" },
    datasets: [RELEASE],
    companions: [],
  });
  return { uploads_requested: uploads, decision: decision.status, gaps: decision.gaps.map((gap) => gap.reason) };
}

function openContracts(root, rel) {
  const body = readJson(root, rel);
  return { open_as_of: body.open_as_of, generated_at: body.generated_at, notices: body.notices.length, ids: new Set(body.notices.map((row) => row.request_id)) };
}

/** Parts 2 to 4. Rebuilds under `root`/site and restores every file it wrote. */
export function replayRelease({ root = ROOT } = {}) {
  const absent = NEEDED.filter((rel) => !existsSync(path.join(root, rel)));
  if (absent.length) {
    throw new Error(`the pinned inputs are not restored (${absent[0]} is absent); run tools/hydrate_r2_inputs.mjs --disposable-tree and tools/build_shared_procurement_read_model.mjs first`);
  }
  const kept = keepBytes(root, REBUILT);
  const pinnedRelease = kept.get(RELEASE.path);
  const pinRoot = mkdtempSync(path.join(tmpdir(), "held-input-replay-"));
  try {
    mkdirSync(path.join(pinRoot, path.dirname(RELEASE.pin)), { recursive: true });
    writeFileSync(path.join(pinRoot, RELEASE.pin), readFileSync(path.join(root, RELEASE.pin)));

    const committed = openContracts(root, HELD.path);
    build(root);
    const fromCommitted = {
      [RELEASE.dataset_id]: rebuiltAgainstPin(root, pinRoot, RELEASE.pin, RELEASE.dataset_id, RELEASE.path),
      // Built from the resident snapshot, which is rebuilt with open contracts.
      // No installed schedule publishes it; it is measured here and not released.
      "notice-context-lookup": rebuiltAgainstPin(root, pinRoot, RELEASE.pin, "notice-context-lookup", NOTICE_CONTEXT),
    };

    writeFileSync(path.join(root, HELD.path), readFileSync(path.join(root, ACQUIRED_OPEN_CONTRACTS)));
    const acquired = openContracts(root, HELD.path);
    build(root);
    const rebuiltRelease = readFileSync(path.join(root, RELEASE.path));
    const fromAcquired = {
      [RELEASE.dataset_id]: rebuiltAgainstPin(root, pinRoot, RELEASE.pin, RELEASE.dataset_id, RELEASE.path),
      resident_snapshot_sha256: hashOf(root, SNAPSHOT).sha256,
    };
    // A pull request restores the release its pin names. With the old pin
    // that is the old constellation; once the pin advances it is this rebuild.
    writeFileSync(path.join(root, RELEASE.path), pinnedRelease);
    const withOldPin = pullRequestCheck(root);
    writeFileSync(path.join(root, RELEASE.path), rebuiltRelease);
    const withRebuiltRelease = pullRequestCheck(root);

    const beforeOwner = commitCheck(root, pinRoot);
    const owner = proposeWithRecordedPublisher(root, pinRoot);
    const afterOwner = commitCheck(root, pinRoot);

    return {
      open_contracts: {
        committed: { open_as_of: committed.open_as_of, generated_at: committed.generated_at, notices: committed.notices },
        acquired: { open_as_of: acquired.open_as_of, generated_at: acquired.generated_at, notices: acquired.notices },
        notices_not_in_the_committed_file: [...acquired.ids].filter((id) => !committed.ids.has(id)).length,
        hours_between_generations: Math.round((Date.parse(acquired.generated_at) - Date.parse(committed.generated_at)) / 360000) / 10,
        hard_maximum_age_hours: readJson(root, "site/data/source_contracts.json").first_class_artifacts.find((row) => row.id === HELD.artifact_id).hard_maximum_age_hours,
      },
      rebuilt_from_committed_open_contracts: fromCommitted,
      rebuilt_from_acquired_open_contracts: fromAcquired,
      pull_request_check_on_acquired_open_contracts: {
        with_the_old_pin: withOldPin,
        with_the_rebuilt_release: withRebuiltRelease,
      },
      commit_check_on_acquired_open_contracts: {
        before_the_owner_command: beforeOwner,
        owner_command: owner,
        after_the_owner_command: afterOwner,
      },
    };
  } finally {
    putBack(root, REBUILT, kept);
    rmSync(pinRoot, { recursive: true, force: true });
  }
}

export function replayInputs(root = ROOT) {
  return {
    acquired_open_contracts: { path: ACQUIRED_OPEN_CONTRACTS, ...hashOf(root, ACQUIRED_OPEN_CONTRACTS) },
    committed_open_contracts: { path: HELD.path, ...hashOf(root, HELD.path) },
    release_pin: { path: RELEASE.pin, ...hashOf(root, RELEASE.pin) },
    pinned_release: { [RELEASE.dataset_id]: pinnedFile(root, RELEASE.pin, RELEASE.dataset_id, RELEASE.path).release_id },
  };
}

function parseArgs(argv) {
  const out = { write: false, scheduleOnly: false, disposable: false, beforeRef: null, print: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--write") out.write = true;
    else if (arg === "--print") out.print = true;
    else if (arg === "--schedule-only") out.scheduleOnly = true;
    else if (arg === "--disposable-tree") out.disposable = true;
    else if (arg === "--before-ref") out.beforeRef = argv[++i];
    else throw new Error(`unexpected argument: ${arg}`);
  }
  if (!out.scheduleOnly && !out.disposable) {
    throw new Error("--disposable-tree is required: the replay rebuilds files under site/ in place before putting them back");
  }
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const recorded = existsSync(path.join(ROOT, REPLAY_RECEIPT)) ? readJson(ROOT, REPLAY_RECEIPT) : null;
    const after = { installed_schedules: replaySchedule() };
    if (args.scheduleOnly) {
      process.stdout.write(`${JSON.stringify(after.installed_schedules, null, 2)}\n`);
    } else {
      Object.assign(after, replayRelease());
      const before = args.beforeRef
        ? { measured_at: spawnSync("git", ["-C", ROOT, "rev-parse", args.beforeRef], { encoding: "utf8" }).stdout.trim(), installed_schedules: scheduleAt(ROOT, args.beforeRef) }
        : recorded?.before;
      const receipt = { schema: REPLAY_SCHEMA, inputs: replayInputs(), before, after };
      const text = `${JSON.stringify(receipt, null, 2)}\n`;
      if (args.print) process.stdout.write(text);
      if (args.write) {
        writeFileSync(path.join(ROOT, REPLAY_RECEIPT), text);
        console.log(`wrote ${REPLAY_RECEIPT}`);
      } else if (!recorded) {
        throw new Error(`${REPLAY_RECEIPT} is absent; record it with --write`);
      } else if (JSON.stringify(recorded.inputs) !== JSON.stringify(receipt.inputs)) {
        throw new Error("the frozen inputs have changed since the receipt was recorded (a pin or the committed open contracts moved); record a new receipt with --write");
      } else if (JSON.stringify(recorded.after) !== JSON.stringify(receipt.after)) {
        throw new Error("the replay no longer matches the committed receipt");
      } else {
        const check = receipt.after.commit_check_on_acquired_open_contracts;
        console.log(`replay matches ${REPLAY_RECEIPT}: commit ${check.before_the_owner_command.commit} before the pin advances, ${check.after_the_owner_command.commit} after`);
      }
    }
  } catch (error) {
    console.error(error?.message || error);
    process.exitCode = 1;
  }
}
