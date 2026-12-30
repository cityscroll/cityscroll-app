#!/usr/bin/env node
/**
 * Replay the delivery of every held input from frozen inputs, with no publication.
 *
 * The hosted refresh withholds a Git input when a pinned release is built from
 * it. This replay answers, offline, whether the warehouse data pull request
 * can deliver each of those inputs instead:
 *
 *   1. which withheld inputs an installed schedule acquires;
 *   2. what each release rebuilds to from the committed inputs alone, from
 *      a recorded acquisition of one input, and from a recorded generation
 *      of a tracked file the rebuild writes;
 *   3. what the pull request checks say about that rebuild with the old pins,
 *      and with the pins the owner commands advanced: every release they did
 *      not publish is put back to the bytes its pin names first, as a pull
 *      request restores it;
 *   4. whether the commit check refuses the rebuild while a pin names the old
 *      bytes, and admits it once the owner commands have advanced the pins.
 *
 * Frozen inputs: the pinned releases this checkout names by content hash, and
 * one recorded acquisition of each input, and one recorded generation of each
 * rebuilt file, under test/fixtures. The publisher
 * is recorded, not run: the replay notes each upload the owner commands ask
 * for and answers it as a successful upload would. Nothing is uploaded.
 *
 *   node test/helpers/held_input_release_replay.mjs --disposable-tree            compare with the committed receipt
 *   node test/helpers/held_input_release_replay.mjs --disposable-tree --write    rewrite the receipt
 *   node test/helpers/held_input_release_replay.mjs --schedule-only              part 1 only; reads nothing pinned
 *
 * Parts 2 to 4 rebuild files under site/, worker/, warehouse/ and docs/ in
 * place and put them back, so they need the pinned inputs restored first
 * (tools/hydrate_r2_inputs.mjs --disposable-tree, then
 * tools/build_shared_procurement_read_model.mjs). Tracked files and pinned
 * releases are restored to what they were when the replay started, so a file
 * edited under those four directories while it runs loses the edit. Generated
 * pages that Git ignores are left as last built; the next site build rewrites
 * them.
 */
import { spawnSync } from "node:child_process";
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { vintageFrom } from "../../tools/first_class_refresh.mjs";
import { GATED_PIN_INPUTS, deriveRebuildPinnedInputs } from "../../tools/lib/gated_release_outputs.mjs";
import {
  COMMIT_CHECK_ROWS,
  HELD_RELEASE_DATASETS,
  classifyHeldInputs,
  classifyRebuiltReleases,
} from "../../tools/lib/held_input_release.mjs";
import { RETAINED_DERIVED_PINNED_INPUTS, RETAINED_PIN_DATASETS, sha256Hex } from "../../tools/lib/linked_release_generation.mjs";
import { replacingTheActiveRelease } from "../../tools/lib/active_release_baseline.mjs";
import { driftedRetainedPinnedInputs, runRetainedPinPropose, vintageOverrides } from "../../tools/refresh_retained_pin_generations.mjs";
import { heldInputPinGaps, releasesOwed } from "../../tools/release_held_inputs.mjs";

export const REPLAY_SCHEMA = "cityscroll.held_input_release_replay.v2";
export const REPLAY_RECEIPT = "test/fixtures/held-input-release/replay-receipt.json";
const FIXTURES = "test/fixtures/held-input-release";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const SCHEDULES = [
  "ops/dagster/cityscroll_dagster/assets.py",
  "ops/dagster/warehouse-data-pr.sh",
  "ops/dagster/cityscroll_dagster/definitions.py",
];

// One acquisition the evening publisher makes for held inputs. `delivers` are
// the held inputs it stages; `recorded` are the files a real run of the
// acquisition command wrote, kept as fixtures. The resident money snapshot is
// rebuilt from open contracts, so it has no recording of its own: the replay
// builds it from the recorded open contracts, as the publisher does.
export const ACQUISITIONS = Object.freeze([
  Object.freeze({
    id: "contracts-open",
    delivers: Object.freeze(["contracts-open", "contracts-resident-snapshot"]),
    recorded: Object.freeze({ "site/data/money_default_open.json": `${FIXTURES}/money_default_open.acquired.json` }),
  }),
  Object.freeze({
    id: "meetings-domain",
    delivers: Object.freeze(["meetings-domain", "rules-domain"]),
    recorded: Object.freeze({
      "site/data/meetings_domain_observations.json": `${FIXTURES}/meetings_domain_observations.acquired.json`,
      "site/data/rules_domain_observations.json": `${FIXTURES}/rules_domain_observations.acquired.json`,
    }),
  }),
  Object.freeze({
    id: "staffing-hires",
    delivers: Object.freeze(["staffing-hires"]),
    recorded: Object.freeze({ "site/data/staffing_default_hires.json": `${FIXTURES}/staffing_default_hires.acquired.json` }),
  }),
  Object.freeze({
    id: "community-board-people",
    delivers: Object.freeze(["community-board-people"]),
    recorded: Object.freeze({ "site/data/community_board_people.json": `${FIXTURES}/community_board_people.acquired.json` }),
  }),
  Object.freeze({
    id: "community-board-committees",
    delivers: Object.freeze(["community-board-committees"]),
    recorded: Object.freeze({
      "site/data/non_council_outcome_sources/community_board_committees.json": `${FIXTURES}/community_board_committees.acquired.json`,
    }),
  }),
]);

// A tracked file the rebuild writes that a pinned release is built from, with
// a generation of it other than the committed one. `recorded` is the file as
// a refresh committed it on 2026-12-16; the committed file is later. Either
// direction moves the path, and a moved path is all the commit check reads.
// `summarize` names the generation in the receipt.
export const REBUILT_INPUT_MOVEMENTS = Object.freeze([
  Object.freeze({
    id: "community-board-land-positions",
    path: "site/data/community_board_land_positions.json",
    recorded: `${FIXTURES}/community_board_land_positions.recorded.json`,
    summarize: (document) => ({
      generated_at: document.generated_at,
      recorded_positions: document.counts.board_positions,
    }),
  }),
]);

// The builders of every release the commit check reads, and of the search
// index built from those releases, in the order the read-model rebuild runs
// them. Every acquisition is followed by all of them, so no build reads a
// file a previous acquisition left behind.
export const BUILDERS = Object.freeze([
  "tools/build_money_resident_snapshot.mjs",
  "tools/build_notice_context_lookup.mjs",
  "tools/build_process_conformance.mjs",
  "tools/build_agency_constellation_documents.mjs",
  "tools/build_community_board_constellation_documents.mjs",
  "tools/build_community_board_activity_lookup.mjs",
  "tools/build_primary_documents.mjs",
  "tools/build_district_activity.mjs",
  "tools/build_keyword_search_index.mjs",
  "tools/build_agency_entity_publication.mjs",
  "tools/build_legislative_matter_documents.mjs",
]);

export const BOARD_ACTIVITY_CHECK = "test/near_you_board_activity_evidence.test.mjs";

// The checks a pull request runs that rebuild from the committed inputs and
// compare with the releases its pins restore. A pull request rebuilds the
// board activity lookup before it runs the last one, so there that check
// cannot see a pin left behind. The replay runs it on the bytes the pin
// restores, where it can.
export const PULL_REQUEST_CHECKS = Object.freeze([
  Object.freeze(["tools/build_agency_constellation_documents.mjs", "--check"]),
  Object.freeze(["tools/build_agency_entity_publication.mjs", "--check"]),
  Object.freeze(["tools/build_keyword_search_index.mjs", "--check"]),
  Object.freeze(["--test", "test/process_conformance.test.mjs"]),
  Object.freeze(["--test", "test/map_exploration.test.mjs"]),
  Object.freeze(["--test", "test/notice_context_lookup.test.mjs"]),
  Object.freeze(["--test", BOARD_ACTIVITY_CHECK]),
  Object.freeze(["--test", "test/civic_law_receipts_matter_document.test.mjs"]),
]);

// The entity intelligence lookup carries the time it was built, and the agency
// constellation and process conformance stamp themselves with their sources'
// build times, that lookup's among them. Their bytes and recorded ages differ
// on every run, so the receipt keeps neither.
export const BUILT_AT_THE_CLOCK = new Set([
  "agency-constellation-lookup",
  "entity-intelligence-lookup",
  "process-conformance-lookup",
]);

const PIN_FILES = [...new Set([...RETAINED_PIN_DATASETS, ...HELD_RELEASE_DATASETS].map((row) => row.pin))].sort();
const RELEASE_ROWS = new Map([...RETAINED_PIN_DATASETS, ...HELD_RELEASE_DATASETS].map((row) => [row.dataset_id, row]));
const OWED = [...new Set(COMMIT_CHECK_ROWS.flatMap((row) => row.releases))].sort();
// The release production had active for each release on the day of the
// recording, where it could be read. Three held releases were no longer the
// ones their pins name: the catalog publication had replaced them.
export const RECORDED_ACTIVE_RELEASES = "test/fixtures/held-input-release/active_releases.recorded.json";
const CHECKED_PATHS = [...new Set(COMMIT_CHECK_ROWS.map((row) => row.path))].sort();
const NEEDED = [
  "site/data/ocp_awards_warehouse_lookup.json",
  "site/data/entity_intelligence_lookup.json",
  "site/data/procurement_browse_rows.json",
  ...OWED.map((id) => RELEASE_ROWS.get(id).path),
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

function git(root, args) {
  const ran = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (ran.status !== 0) throw new Error(`git ${args[0]} failed: ${String(ran.stderr || "").trim().split("\n")[0]}`);
  return ran.stdout;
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

/**
 * Part 1, for releases: every pinned release built from a tracked file, and
 * whether an installed step publishes it and advances its pin.
 */
export function replayPublishers({ root = ROOT, textOf = (rel) => readFileSync(path.join(root, rel), "utf8") } = {}) {
  const rows = classifyRebuiltReleases({
    inputs: [
      ...GATED_PIN_INPUTS,
      ...deriveRebuildPinnedInputs(root),
      ...COMMIT_CHECK_ROWS.map((row) => ({ path: row.path, feeds: row.releases })),
    ],
    scheduledText: SCHEDULES.map(textOf).join("\n"),
  });
  const unpublished = rows.filter((row) => !row.publisher).map((row) => row.dataset_id).sort();
  return {
    releases_built_from_a_tracked_file: rows.length,
    with_an_installed_publisher: rows.length - unpublished.length,
    without_one: unpublished,
  };
}

// The bytes of one file as a commit holds them, whatever the working tree holds.
function committedHash(root, ref, rel) {
  const ran = spawnSync("git", ["-C", root, "show", `${ref}:${rel}`], { maxBuffer: 256 * 1024 * 1024 });
  if (ran.status !== 0) throw new Error(`git show ${ref}:${rel} failed`);
  return { sha256: sha256Hex(ran.stdout), bytes: ran.stdout.length };
}

/**
 * Part 1 as it stood at `ref`, with the schedule files it was read from named
 * by content hash, so the comparison stays frozen after the ref moves.
 */
export function replayBefore(root, ref) {
  return {
    measured_at: ref,
    schedules: Object.fromEntries(SCHEDULES.map((rel) => [rel, committedHash(root, ref, rel).sha256])),
    installed_schedules: replaySchedule({ root, textOf: (rel) => git(root, ["show", `${ref}:${rel}`]) }),
  };
}

// ---- The tree as it was, and how it is put back -----------------------------

function pinnedFiles(root) {
  const files = new Map();
  for (const pin of PIN_FILES) {
    for (const dataset of readJson(root, pin).datasets) {
      for (const file of dataset.files) files.set(file.path, dataset.dataset_id);
    }
  }
  return files;
}

function stamp(file) {
  try {
    const stat = statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

function copyInto(from, to) {
  mkdirSync(path.dirname(to), { recursive: true });
  copyFileSync(from, to, constants.COPYFILE_FICLONE);
}

// Where the builders write. Nothing outside these is read back or restored,
// so an edit elsewhere in the checkout is never touched.
const BUILT_UNDER = ["site", "worker", "warehouse", "docs"];

// Paths Git reports as changed or untracked there, with rename pairs flattened.
function dirtyPaths(root) {
  const out = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...BUILT_UNDER]);
  const paths = new Map();
  const fields = out.split("\0").filter(Boolean);
  for (let index = 0; index < fields.length; index += 1) {
    const code = fields[index].slice(0, 2);
    paths.set(fields[index].slice(3), code);
    if (code.includes("R") || code.includes("C")) index += 1;
  }
  return paths;
}

/**
 * Remember the tree: a copy of every pinned release file, and the bytes of
 * every file that already differs from the commit. `restore` puts back every
 * pinned file that was written since, every tracked file a builder changed,
 * and removes every file a builder added.
 */
function rememberTree(root, scratch) {
  const pinned = pinnedFiles(root);
  const stamps = new Map();
  for (const rel of pinned.keys()) {
    const file = path.join(root, rel);
    if (!existsSync(file)) continue;
    copyInto(file, path.join(scratch, "pinned", rel));
    stamps.set(rel, stamp(file));
  }
  const already = new Map();
  for (const rel of dirtyPaths(root).keys()) {
    const file = path.join(root, rel);
    already.set(rel, existsSync(file) && statSync(file).isFile() ? readFileSync(file) : null);
  }

  function restorePinned() {
    for (const rel of pinned.keys()) {
      const file = path.join(root, rel);
      if (!stamps.has(rel)) {
        rmSync(file, { force: true });
      } else if (stamp(file) !== stamps.get(rel)) {
        copyInto(path.join(scratch, "pinned", rel), file);
        stamps.set(rel, stamp(file));
      }
    }
  }

  function restore() {
    restorePinned();
    const changed = [];
    for (const [rel, code] of dirtyPaths(root)) {
      if (pinned.has(rel)) continue;
      if (already.has(rel)) {
        const bytes = already.get(rel);
        if (bytes && !(existsSync(path.join(root, rel)) && readFileSync(path.join(root, rel)).equals(bytes))) {
          writeFileSync(path.join(root, rel), bytes);
        }
      } else if (code === "??") {
        rmSync(path.join(root, rel), { force: true });
      } else {
        changed.push(rel);
      }
    }
    for (let index = 0; index < changed.length; index += 200) {
      git(root, ["checkout", "--quiet", "--", ...changed.slice(index, index + 200)]);
    }
  }

  /**
   * Set aside the rebuilt copy of every pinned file a builder wrote, and put
   * the pinned bytes back. Files of the releases in `published` keep their
   * rebuilt bytes: their pins have advanced to them.
   */
  function toPinnedBytes(published = new Set()) {
    const rebuilt = [];
    for (const [rel, datasetId] of pinned) {
      if (published.has(datasetId)) continue;
      const file = path.join(root, rel);
      if (!stamps.has(rel) || stamp(file) === stamps.get(rel)) continue;
      copyInto(file, path.join(scratch, "rebuilt", rel));
      rebuilt.push(rel);
    }
    for (const rel of rebuilt) {
      copyInto(path.join(scratch, "pinned", rel), path.join(root, rel));
      stamps.set(rel, stamp(path.join(root, rel)));
    }
    return () => {
      for (const rel of rebuilt) copyInto(path.join(scratch, "rebuilt", rel), path.join(root, rel));
    };
  }

  return { restore, toPinnedBytes };
}

// ---- Building, checking, publishing ----------------------------------------

function build(root) {
  for (const builder of BUILDERS) {
    const ran = spawnSync(process.execPath, [builder], { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    if (ran.status !== 0) throw new Error(`${builder} failed: ${String(ran.stderr || "").trim().split("\n").at(-1)}`);
  }
}

function pinRow(pinRoot, datasetId) {
  const row = RELEASE_ROWS.get(datasetId);
  return readJson(pinRoot, row.pin).datasets.find((entry) => entry.dataset_id === datasetId);
}

// Whether the pin row names the bytes of every file of the release in `root`.
function releaseAgainstPin(root, pinRoot, datasetId) {
  const row = pinRow(pinRoot, datasetId);
  const rebuilt = row.files.map((file) => ({ file, now: hashOf(root, file.path) }));
  const primary = rebuilt.find(({ file }) => file.path === RELEASE_ROWS.get(datasetId).path) || rebuilt[0];
  return {
    pinned_release: row.release_id,
    ...(BUILT_AT_THE_CLOCK.has(datasetId) ? {} : { rebuilt_sha256: primary.now?.sha256 || null }),
    pin_names_rebuilt_bytes: rebuilt.every(({ file, now }) => Boolean(now) && now.sha256 === file.sha256 && now.bytes === file.bytes),
  };
}

function releasesAgainstPins(root, pinRoot, datasetIds) {
  return Object.fromEntries(datasetIds.map((id) => [id, releaseAgainstPin(root, pinRoot, id)]));
}

function failingChecks(root) {
  const env = { ...process.env, CS10_SKIP_LIVE_CANARY: "true" };
  delete env.CITYSCROLL_WAREHOUSE_ROOT;
  return PULL_REQUEST_CHECKS
    .filter((check) => spawnSync(process.execPath, [...check], { cwd: root, env, stdio: "ignore" }).status !== 0)
    .map((check) => check.filter((part) => part !== "--test").join(" "));
}

function commitCheck(root, pinRoot, movedPaths) {
  const gaps = heldInputPinGaps({ root, pinRoot, movedPaths });
  return {
    releases_not_pinned_at_rebuilt_bytes: [...new Set(gaps.map((gap) => gap.dataset_id))].sort(),
    commit: gaps.length ? "refused" : "allowed",
  };
}

// Derived lookups the retained pin step refuses to upload because an input
// they were built from is not the bytes its pin names, with those inputs.
function unpinnedInputs(root, pinRoot) {
  const pins = Object.fromEntries(PIN_FILES.map((pin) => [pin, readJson(pinRoot, pin)]));
  return Object.keys(RETAINED_DERIVED_PINNED_INPUTS).sort().flatMap((datasetId) =>
    driftedRetainedPinnedInputs(root, datasetId, pins).map((input) => `${datasetId}: ${input.path}`));
}

// The two owner commands, as the publisher runs them after the rebuild: the
// held release step over its datasets, then the retained pin step over its
// own. The entity intelligence lookup and its passport graph are held
// releases, so the first step pins the inputs the agency constellation was
// built from, and the second, which refuses a derived lookup whose inputs are
// not pinned, then uploads it. The publisher is answered here; its requests
// are kept for the receipt.
// The channel as the recording found it: the recorded release where one was
// read, and otherwise the release the pin names.
function recordedChannel(root) {
  const recorded = readJson(root, RECORDED_ACTIVE_RELEASES).datasets;
  return new Map([...RELEASE_ROWS.keys()].map((id) => [id, recorded[id] || pinRow(root, id).release_id]));
}

function proposeWithRecordedPublisher(root, pinRoot, { readChannel = true } = {}) {
  const uploads = [];
  const refusals = [];
  const channel = recordedChannel(root);
  // Refuses as tools/publish_data_release.mjs does: the release an upload
  // expects to replace must be the one the channel has active.
  const spawn = (_executable, args) => {
    const value = (flag) => args[args.indexOf(flag) + 1];
    const dataset = value("--dataset");
    const paths = args.flatMap((arg, index) => (arg === "--path" ? [args[index + 1]] : []));
    const digest = sha256Hex(paths.map((rel) => hashOf(value("--root-dir"), rel).sha256).join("\n"));
    const previous = args.includes("--expected-previous-release") ? value("--expected-previous-release") : null;
    if (previous && previous !== channel.get(dataset)) {
      refusals.push(dataset);
      return { status: 1 };
    }
    uploads.push({
      dataset_id: dataset,
      files: paths.length,
      expected_previous_release: previous,
      ...(BUILT_AT_THE_CLOCK.has(dataset) ? {} : { observed_at: value("--observed-at") }),
    });
    mkdirSync(path.dirname(value("--receipt-out")), { recursive: true });
    writeFileSync(value("--receipt-out"), JSON.stringify({
      dataset_id: dataset,
      release_id: `replay-${digest.slice(0, 12)}`,
      previous_release_id: previous,
      changed: true,
    }));
    channel.set(dataset, `replay-${digest.slice(0, 12)}`);
    return { status: 0 };
  };
  // Each step reads the channel as its installed command does, through
  // tools/lib/active_release_baseline.mjs; the answer is what
  // tools/read_active_releases.mjs would write from the same channel.
  const readActive = ({ datasetIds }) => Object.fromEntries(datasetIds.map((id) => [id, channel.get(id) ?? null]));
  const publisher = (rows) => (readChannel
    ? replacingTheActiveRelease({ spawn, datasetIds: rows.map((row) => row.dataset_id), readActive })
    : spawn);
  const env = { CITYSCROLL_R2_PUBLISH_BUCKET: "replay-not-a-bucket" };
  const unpinnedBefore = unpinnedInputs(root, pinRoot);
  const held = runRetainedPinPropose({
    sourceRoot: root,
    worktree: pinRoot,
    spawn: publisher(HELD_RELEASE_DATASETS),
    env,
    datasets: HELD_RELEASE_DATASETS,
    companions: [],
    vintages: vintageOverrides(HELD_RELEASE_DATASETS, root, root) || undefined,
  });
  const unpinnedAfter = unpinnedInputs(root, pinRoot);
  const refused = new Set(unpinnedAfter.map((row) => row.split(": ")[0]));
  const retained = runRetainedPinPropose({
    sourceRoot: root,
    worktree: pinRoot,
    spawn: publisher(RETAINED_PIN_DATASETS),
    env,
    datasets: RETAINED_PIN_DATASETS.filter((row) => !refused.has(row.dataset_id)),
    companions: [],
  });
  return {
    uploads_requested: uploads,
    uploads_refused: [...new Set(refusals)].sort(),
    held_release_step: held.status,
    unpinned_inputs_of_derived_lookups: {
      before_the_held_release_step: unpinnedBefore,
      after_it: unpinnedAfter,
    },
    retained_pin_step: retained.status,
    gaps: [
      ...held.gaps.map((gap) => `${gap.dataset_id}: ${gap.reason}`),
      ...retained.gaps.map((gap) => `${gap.dataset_id}: ${gap.reason}`),
      ...[...refused].map((datasetId) => `${datasetId}: unpinned_input`),
    ],
  };
}

function freshPins(root, scratch, name) {
  const pinRoot = path.join(scratch, name);
  for (const pin of PIN_FILES) copyInto(path.join(root, pin), path.join(pinRoot, pin));
  return pinRoot;
}

function vintageOf(root, artifact, rel) {
  try {
    return vintageFrom(readJson(root, rel), artifact.vintage_fields);
  } catch {
    return null;
  }
}

// Paths the commit check reads that this rebuild left different from the
// commit. The publisher stages every such file, so these are what it checks.
function movedPaths(root) {
  return git(root, ["diff", "--name-only", "--", ...CHECKED_PATHS]).split("\n").filter(Boolean).sort();
}

// One rebuild as the publisher runs it: build, then the commit check, the
// owner commands and the commit check again, with the pull request checks run
// against the old pins and against the pins the owner commands advanced.
function replayRebuild(root, scratch, tree, name, releaseIds = null) {
  const pinRoot = freshPins(root, scratch, `pins-${name}`);
  build(root);
  const moved = movedPaths(root);
  const releases = releasesAgainstPins(root, pinRoot, releaseIds || releasesOwed(moved).sort());

  // A pull request restores the releases its pins name. With the old pins
  // those are the old releases.
  const toRebuilt = tree.toPinnedBytes();
  const withOldPins = failingChecks(root);
  toRebuilt();

  const before = commitCheck(root, pinRoot, moved);
  // The same owner commands as they ran before they read the channel, each
  // upload expecting the release its pin names, on pins of their own.
  const byPinRoot = freshPins(root, scratch, `pins-${name}-compared-with-the-pins`);
  const byPin = proposeWithRecordedPublisher(root, byPinRoot, { readChannel: false });
  const afterByPin = commitCheck(root, byPinRoot, moved);
  const owner = proposeWithRecordedPublisher(root, pinRoot);
  const after = commitCheck(root, pinRoot, moved);

  // Once the pins advance, a pull request restores this rebuild for every
  // release the owner commands published, and the old bytes for the rest.
  tree.toPinnedBytes(new Set(owner.uploads_requested.map((upload) => upload.dataset_id)));
  const withAdvancedPins = failingChecks(root);
  return {
    releases,
    pull_request_checks: {
      failing_with_the_old_pins: withOldPins,
      failing_with_the_pins_the_owner_commands_advanced: withAdvancedPins,
    },
    commit_check: {
      paths_the_check_reads_that_moved: moved,
      before_the_owner_commands: before,
      owner_commands_comparing_with_the_pins: {
        uploads_requested: byPin.uploads_requested.length,
        uploads_refused: byPin.uploads_refused,
        ...afterByPin,
      },
      owner_commands: owner,
      after_the_owner_commands: after,
    },
  };
}

function replayAcquisition(root, scratch, tree, acquisition, artifacts) {
  try {
    const input = artifacts.find((row) => row.id === acquisition.id);
    const [inputPath] = Object.keys(acquisition.recorded);
    const committedVintage = vintageOf(root, input, inputPath);
    for (const [rel, fixture] of Object.entries(acquisition.recorded)) {
      writeFileSync(path.join(root, rel), readFileSync(path.join(root, fixture)));
    }
    const acquiredVintage = vintageOf(root, input, inputPath);
    const { releases, ...rebuild } = replayRebuild(root, scratch, tree, acquisition.id);
    return {
      delivers: [...acquisition.delivers],
      input: {
        committed: committedVintage,
        acquired: acquiredVintage,
        hours_between: Math.round((Date.parse(acquiredVintage) - Date.parse(committedVintage)) / 360000) / 10,
        hard_maximum_age_hours: input.hard_maximum_age_hours,
      },
      releases_rebuilt_from_the_acquisition: releases,
      ...rebuild,
    };
  } finally {
    tree.restore();
  }
}

function replayMovement(root, scratch, tree, movement) {
  try {
    const committed = movement.summarize(readJson(root, movement.path));
    writeFileSync(path.join(root, movement.path), readFileSync(path.join(root, movement.recorded)));
    const recorded = movement.summarize(readJson(root, movement.path));
    const { releases, ...rebuild } = replayRebuild(root, scratch, tree, movement.id);
    return {
      path: movement.path,
      generation: { committed, recorded },
      releases_rebuilt_from_the_recorded_generation: releases,
      ...rebuild,
    };
  } finally {
    tree.restore();
  }
}

const BOARD_ACTIVITY_PATH = RELEASE_ROWS.get("community-board-activity-lookup").path;

// What the board activity lookup in the tree says, in the counts a board page shows.
function boardActivity(root) {
  const boards = Object.values(readJson(root, BOARD_ACTIVITY_PATH).by_board);
  return {
    ...hashOf(root, BOARD_ACTIVITY_PATH),
    boards: boards.length,
    actions: boards.reduce((sum, board) => sum + board.total_count, 0),
    actions_by_board: Object.fromEntries(boards.map((board) => [board.board_id, board.total_count])),
  };
}

// The lookup the pin restores beside the one the committed files rebuild to.
function boardActivityComparison(pinned, rebuilt) {
  const differing = Object.keys(rebuilt.actions_by_board)
    .filter((boardId) => rebuilt.actions_by_board[boardId] !== pinned.actions_by_board[boardId]);
  const counts = ({ actions_by_board: _perBoard, ...rest }) => rest;
  return {
    pinned: counts(pinned),
    rebuilt_from_committed_inputs: counts(rebuilt),
    boards_with_a_different_count: differing.length,
  };
}

/** Parts 2 to 4. Rebuilds under `root` and restores every file it wrote. */
export function replayRelease({ root = ROOT, only = null } = {}) {
  const absent = NEEDED.filter((rel) => !existsSync(path.join(root, rel)));
  if (absent.length) {
    throw new Error(`the pinned inputs are not restored (${absent[0]} is absent); run tools/hydrate_r2_inputs.mjs --disposable-tree and tools/build_shared_procurement_read_model.mjs first`);
  }
  const scratch = mkdtempSync(path.join(tmpdir(), "held-input-replay-"));
  const tree = rememberTree(root, scratch);
  const artifacts = readJson(root, "site/data/source_contracts.json").first_class_artifacts;
  try {
    const out = {
      pull_request_checks_failing_before_any_acquisition: failingChecks(root),
    };
    const pinnedBoardActivity = boardActivity(root);
    // The rebuild alone, with nothing acquired: what the read-model rebuild
    // moves from the inputs already committed.
    out.rebuilt_from_committed_inputs = replayRebuild(root, scratch, tree, "committed", OWED);
    // The owner commands published the lookup if it had moved, so the tree
    // still holds what the committed files rebuild to.
    out.board_activity_lookup = boardActivityComparison(pinnedBoardActivity, boardActivity(root));
    tree.restore();
    out.acquisitions = {};
    for (const acquisition of ACQUISITIONS) {
      if (only && !only.includes(acquisition.id)) continue;
      out.acquisitions[acquisition.id] = replayAcquisition(root, scratch, tree, acquisition, artifacts);
    }
    out.rebuilt_inputs = {};
    for (const movement of REBUILT_INPUT_MOVEMENTS) {
      if (only && !only.includes(movement.id)) continue;
      out.rebuilt_inputs[movement.id] = replayMovement(root, scratch, tree, movement);
    }
    return out;
  } finally {
    tree.restore();
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function replayInputs(root = ROOT) {
  const recorded = {};
  const committed = {};
  for (const acquisition of ACQUISITIONS) {
    for (const [rel, fixture] of Object.entries(acquisition.recorded)) {
      recorded[rel] = { path: fixture, ...hashOf(root, fixture) };
      committed[rel] = committedHash(root, "HEAD", rel);
    }
  }
  const generations = {};
  for (const movement of REBUILT_INPUT_MOVEMENTS) {
    generations[movement.path] = { path: movement.recorded, ...hashOf(root, movement.recorded) };
    committed[movement.path] = committedHash(root, "HEAD", movement.path);
  }
  return {
    recorded_acquisitions: recorded,
    recorded_generations: generations,
    // Each input as HEAD holds it, so the receipt names it whatever the working tree holds.
    committed_inputs: committed,
    release_pins: Object.fromEntries(PIN_FILES.map((pin) => [pin, hashOf(root, pin)])),
    pinned_releases: Object.fromEntries(OWED.map((id) => [id, pinRow(root, id).release_id])),
    recorded_active_releases: { path: RECORDED_ACTIVE_RELEASES, ...hashOf(root, RECORDED_ACTIVE_RELEASES) },
    active_releases: Object.fromEntries(OWED.map((id) => [id, recordedChannel(root).get(id)])),
  };
}

function parseArgs(argv) {
  const out = { write: false, scheduleOnly: false, disposable: false, beforeRef: null, print: false, only: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--write") out.write = true;
    else if (arg === "--print") out.print = true;
    else if (arg === "--schedule-only") out.scheduleOnly = true;
    else if (arg === "--disposable-tree") out.disposable = true;
    else if (arg === "--before-ref") out.beforeRef = argv[++i];
    else if (arg === "--only") out.only = argv[++i].split(",");
    else throw new Error(`unexpected argument: ${arg}`);
  }
  if (!out.scheduleOnly && !out.disposable) {
    throw new Error("--disposable-tree is required: the replay rebuilds files under site/, worker/, warehouse/ and docs/ in place before putting them back");
  }
  if (out.only && out.write) throw new Error("--only replays part of the receipt and cannot rewrite it");
  return out;
}

function summary(after) {
  return Object.entries({ ...after.acquisitions, ...after.rebuilt_inputs }).map(([id, row]) => {
    const check = row.commit_check;
    const byPin = check.owner_commands_comparing_with_the_pins;
    return `${id}: commit ${check.before_the_owner_commands.commit} before the pins advance, ${check.after_the_owner_commands.commit} after`
      + ` (${byPin.commit} with ${byPin.uploads_refused.length} uploads refused when they expect the pinned release)`;
  }).join("\n");
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const recorded = existsSync(path.join(ROOT, REPLAY_RECEIPT)) ? readJson(ROOT, REPLAY_RECEIPT) : null;
    const after = { installed_schedules: replaySchedule(), installed_publishers: replayPublishers() };
    if (args.scheduleOnly) {
      process.stdout.write(`${JSON.stringify(after, null, 2)}\n`);
    } else {
      Object.assign(after, replayRelease({ only: args.only }));
      const before = args.beforeRef
        ? replayBefore(ROOT, args.beforeRef)
        : recorded?.before;
      const receipt = { schema: REPLAY_SCHEMA, inputs: replayInputs(), before, after };
      const text = `${JSON.stringify(receipt, null, 2)}\n`;
      if (args.print || args.only) process.stdout.write(text);
      if (args.write) {
        writeFileSync(path.join(ROOT, REPLAY_RECEIPT), text);
        console.log(`wrote ${REPLAY_RECEIPT}`);
      } else if (args.only) {
        console.log(summary(after));
      } else if (!recorded) {
        throw new Error(`${REPLAY_RECEIPT} is absent; record it with --write`);
      } else if (JSON.stringify(recorded.inputs) !== JSON.stringify(receipt.inputs)) {
        throw new Error("the frozen inputs have changed since the receipt was recorded (a pin or a committed input moved); record a new receipt with --write");
      } else if (JSON.stringify(recorded.after) !== JSON.stringify(receipt.after)) {
        throw new Error("the replay no longer matches the committed receipt");
      } else {
        console.log(`replay matches ${REPLAY_RECEIPT}\n${summary(after)}`);
      }
    }
  } catch (error) {
    console.error(error?.message || error);
    process.exitCode = 1;
  }
}
