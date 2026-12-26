#!/usr/bin/env node
// Pinned replay: one publisher owns each pinned release.
//
// An evening pin step publishes a release and advances its pin row in one pull
// request. The scheduler's catalog pass published the same releases from its
// own tree and writes no pin. This replay runs the real pin step, the real
// channel reader and the real publisher against a local object store, with the
// catalog pass as it was and as it is, and records what the catalog pass did
// to each release between two evenings and how the second evening's upload
// went, expecting the pinned release and expecting the channel's.
//
//   node test/helpers/pin_owner_publication_replay.mjs           check the receipt
//   node test/helpers/pin_owner_publication_replay.mjs --write   rewrite the receipt
//
// Frozen inputs:
//   test/fixtures/held-input-release/active_releases.recorded.json
//       the release each dataset had active, read from the production channel document
//   test/fixtures/pin-owner-publication/production-releases.observed.json
//       what the production data path answered for each dataset, one request each
//   test/fixtures/pin-owner-publication/pins-before.json
//       the owned pin rows before this rule
//   test/fixtures/pin-owner-publication/catalog-pass-commands.json
//       the catalog pass's publisher arguments before and after
// The committed pin files are the fifth input. Every published file is a
// stand-in written here: the replay is about release ids, which the publisher
// derives from the bytes it is given, so it needs different bytes for each
// generation and nothing else from them. No network, no bucket, no clock in
// the receipt.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { readBaseline, replacingTheActiveRelease } from "../../tools/lib/active_release_baseline.mjs";
import { PIN_PUBLISHING_STEPS, pinOwnedReleases } from "../../tools/lib/held_input_release.mjs";
import { createLocalObjectStore, publishDatasetRelease } from "../../tools/publish_data_release.mjs";
import { runRetainedPinPropose } from "../../tools/refresh_retained_pin_generations.mjs";
import { channelKeyFor } from "../../worker/src/lib/data_plane_manifest.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const FIXTURES = "test/fixtures/pin-owner-publication";
const RECEIPT = `${FIXTURES}/replay-receipt.json`;
const ACTIVE = "test/fixtures/held-input-release/active_releases.recorded.json";
const OBSERVED = `${FIXTURES}/production-releases.observed.json`;
const PINS_BEFORE = `${FIXTURES}/pins-before.json`;
const COMMANDS = `${FIXTURES}/catalog-pass-commands.json`;
const PUBLISHER = join(ROOT, "tools/publish_data_release.mjs");
const READER = join(ROOT, "tools/read_active_releases.mjs");
const LAND_OWNER = "tools/refresh_linked_land_generation.mjs";
const CONTROL = { dataset_id: "catalog-pass-control", paths: ["site/data/catalog_pass_control.json"] };
const SEEDED_AT = new Date("2026-12-01T00:00:00.000Z");
const OBSERVED_AT = "2026-12-01T00:00:00.000Z";
const REFUSAL = /active release of [a-z0-9-]+ changed during acquisition/;
const PUBLISHED_ID = /^\d{8}T\d{6}Z-[a-f0-9]{12}$/;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
const fileDigest = (rel) => sha256(readFileSync(join(ROOT, rel)));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function standIn(datasetId, path, generation) {
  return Buffer.from(`${JSON.stringify({ stand_in_for: datasetId, path, generation })}\n`);
}

function writeGeneration(root, datasets, generation) {
  for (const dataset of datasets) {
    for (const path of dataset.paths) {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, standIn(dataset.dataset_id, path, generation));
    }
  }
}

// The pin rows of one tree, holding the stand-in generation that tree has.
function writePins(root, datasets, releaseIds, generation) {
  const documents = new Map();
  for (const dataset of datasets) {
    if (!documents.has(dataset.pin)) documents.set(dataset.pin, { schema: "cityscroll.replay_pin.v1", datasets: [] });
    documents.get(dataset.pin).datasets.push({
      dataset_id: dataset.dataset_id,
      release_id: releaseIds[dataset.dataset_id],
      files: dataset.paths.map((path) => {
        const bytes = standIn(dataset.dataset_id, path, generation);
        return { path, sha256: sha256(bytes), bytes: bytes.length };
      }),
    });
  }
  for (const [rel, document] of documents) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), `${JSON.stringify(document, null, 2)}\n`);
  }
}

function pinnedIds(root, datasets) {
  const out = {};
  for (const dataset of datasets) {
    const document = JSON.parse(readFileSync(join(root, dataset.pin), "utf8"));
    out[dataset.dataset_id] = document.datasets.find((row) => row.dataset_id === dataset.dataset_id).release_id;
  }
  return out;
}

// Release ids carry the publisher's clock. The receipt names each id the
// replay mints by the order it was minted for its dataset instead, and keeps
// the ids it was given as they are. A fork numbers on from where it was taken,
// so two continuations of one history number their publications alike.
function labeller(given = [], seen = new Map()) {
  const kept = new Set(given);
  const label = (datasetId, releaseId) => {
    if (releaseId == null) return null;
    if (!PUBLISHED_ID.test(releaseId) || kept.has(releaseId)) return releaseId;
    if (!seen.has(datasetId)) seen.set(datasetId, new Map());
    const ids = seen.get(datasetId);
    if (!ids.has(releaseId)) ids.set(releaseId, ids.size + 1);
    return `publication-${ids.get(releaseId)}-${releaseId.slice(-12)}`;
  };
  label.fork = () => labeller(given, new Map([...seen].map(([datasetId, ids]) => [datasetId, new Map(ids)])));
  return label;
}

/**
 * Stands in for the pin step's process launcher. It starts the real publisher
 * and the real channel reader with the step's own arguments, aimed at the
 * local store, and keeps what the step discards: the expected release it sent
 * and the publisher's refusal.
 */
function localPublisher({ store, lock }) {
  const uploads = new Map();
  const aimed = (args) => {
    const sent = [];
    for (let i = 1; i < args.length; i += 1) {
      if (args[i] === "--r2-api-bucket") {
        sent.push("--store-dir", store);
        i += 1;
      } else {
        sent.push(args[i]);
      }
    }
    return sent;
  };
  function spawn(executable, args) {
    const sent = [...aimed(args), "--lock-dir", lock];
    const datasetId = sent.includes("--dataset") ? sent[sent.indexOf("--dataset") + 1] : null;
    const result = spawnSync(executable, [PUBLISHER, ...sent], { cwd: ROOT, encoding: "utf8" });
    if (datasetId) {
      const at = sent.indexOf("--expected-previous-release");
      uploads.set(datasetId, {
        expected_previous_release: at >= 0 ? sent[at + 1] : null,
        outcome: result.status === 0 ? "accepted" : "refused",
        refusal: result.status === 0 ? null : (REFUSAL.exec(result.stderr || "")?.[0] ?? "the publisher failed for another reason"),
      });
    }
    return result;
  }
  const read = (executable, args) => spawnSync(executable, [READER, ...aimed(args)], { cwd: ROOT, encoding: "utf8" });
  return { spawn, read, uploads };
}

/**
 * One run of the retained pin step. Expecting "active" is the step as it is
 * installed: it reads the channel once and each upload expects that release.
 * Expecting "pinned" is the step when the channel cannot be read, and the step
 * as it was: each upload expects the release its pin row names.
 */
function evening({ worktree, datasets, store, lock, expecting }) {
  const publisher = localPublisher({ store, lock });
  const spawn = expecting === "active"
    ? replacingTheActiveRelease({
      spawn: publisher.spawn,
      datasetIds: datasets.map((row) => row.dataset_id),
      readActive: (options) => readBaseline({ ...options, spawn: publisher.read }),
    })
    : publisher.spawn;
  const decision = runRetainedPinPropose({
    sourceRoot: worktree,
    worktree,
    spawn,
    env: { CITYSCROLL_R2_PUBLISH_BUCKET: "replay-local-store", CITYSCROLL_R2_PUBLISH_CHANNEL: "production" },
    datasets,
    companions: [],
    vintages: Object.fromEntries(datasets.map((row) => [row.artifact_id, OBSERVED_AT])),
  });
  return { decision, uploads: publisher.uploads };
}

function catalogPass({ tree, registry, store, lock, args, receipt }) {
  const result = spawnSync(process.execPath, [
    PUBLISHER,
    "--registry", registry,
    "--tier", "all",
    "--store-dir", store,
    "--channel", "production",
    ...args,
    "--root-dir", tree,
    "--lock-dir", lock,
    "--observed-at", OBSERVED_AT,
    "--receipt-out", receipt,
  ], { cwd: ROOT, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`the catalog pass failed: ${result.stderr}`);
  return new Map(JSON.parse(readFileSync(receipt, "utf8")).datasets.map((row) => [row.dataset_id, row]));
}

async function activeIds(store) {
  const channel = await createLocalObjectStore(store).getJson(channelKeyFor("production"));
  return Object.fromEntries(Object.entries(channel?.datasets || {}).map(([id, row]) => [id, row.release_id]));
}

async function seed({ tree, datasets, store }) {
  const ids = {};
  for (const dataset of datasets) {
    const receipt = await publishDatasetRelease({
      datasetId: dataset.dataset_id,
      paths: dataset.paths,
      rootDir: tree,
      store: createLocalObjectStore(store),
      observedAt: OBSERVED_AT,
      now: () => SEEDED_AT,
    });
    ids[dataset.dataset_id] = receipt.release_id;
  }
  return ids;
}

function describeCatalog(row, label) {
  if (!row) return "not in the catalog";
  if (row.skipped) return `skipped: ${row.skipped}`;
  return row.changed ? `published ${label(row.dataset_id, row.release_id)}` : "left as it was: same bytes as the active release";
}

const sameBytes = (left, right) => Boolean(left && right) && left.slice(-12) === right.slice(-12);

/**
 * Two evenings with two catalog passes between them. The first evening
 * publishes a new generation and advances its pin rows on a branch. The
 * catalog pass then runs from the scheduler's tree, once while that tree still
 * holds the generation before and once after it has taken the branch. The
 * second evening then uploads the next generation, replayed twice from that
 * same point: expecting the pinned release, and expecting the channel's.
 */
async function cycle({ work, stepDatasets, allDatasets, catalogArgs }) {
  const store = join(work, "store");
  const lock = join(work, "lock");
  const staging = join(work, "staging");
  const worktree = join(work, "evening");
  const registry = join(work, "registry.json");
  const catalog = [...allDatasets, CONTROL];
  writeFileSync(registry, `${JSON.stringify({
    datasets: catalog.map((row) => ({ dataset_id: row.dataset_id, tier: "wave4", git_commit: false, paths: row.paths })),
  }, null, 2)}\n`);

  writeGeneration(staging, catalog, 0);
  const seeded = await seed({ tree: staging, datasets: catalog, store });
  const label = labeller(Object.values(seeded));
  writePins(staging, allDatasets, seeded, 0);
  writePins(worktree, allDatasets, seeded, 0);

  writeGeneration(worktree, stepDatasets, 1);
  const first = evening({ worktree, datasets: stepDatasets, store, lock, expecting: "active" });
  const pinnedByFirst = pinnedIds(worktree, stepDatasets);

  // The publisher stamps an id to the second, so each pass gets a later one.
  await sleep(1100);
  const beforeMerge = catalogPass({ tree: staging, registry, store, lock, args: catalogArgs, receipt: join(work, "catalog-1.json") });
  const activeBeforeMerge = await activeIds(store);
  cpSync(join(worktree, "site"), join(staging, "site"), { recursive: true });
  cpSync(join(worktree, "ops"), join(staging, "ops"), { recursive: true });
  await sleep(1100);
  const afterMerge = catalogPass({ tree: staging, registry, store, lock, args: catalogArgs, receipt: join(work, "catalog-2.json") });
  const activeBeforeSecond = await activeIds(store);

  writeGeneration(worktree, stepDatasets, 2);
  const second = {};
  for (const expecting of ["pinned", "active"]) {
    const fork = join(work, `second-evening-expecting-${expecting}`);
    cpSync(store, join(fork, "store"), { recursive: true });
    cpSync(worktree, join(fork, "evening"), { recursive: true });
    const run = evening({ worktree: join(fork, "evening"), datasets: stepDatasets, store: join(fork, "store"), lock: join(fork, "lock"), expecting });
    second[expecting] = {
      run,
      pinned: pinnedIds(join(fork, "evening"), stepDatasets),
      active: await activeIds(join(fork, "store")),
    };
  }

  const stepIds = new Set(stepDatasets.map((row) => row.dataset_id));
  // Each continuation numbers on from the history the two share.
  const secondEvening = (id, { run, pinned, active }) => {
    const name = label.fork();
    const upload = run.uploads.get(id);
    return {
      expected_previous_release: name(id, upload.expected_previous_release),
      outcome: upload.outcome,
      refusal: upload.refusal,
      pin_after: name(id, pinned[id]),
      pin_names_the_active_release: pinned[id] === active[id],
    };
  };
  const datasets = allDatasets.map((row) => {
    const id = row.dataset_id;
    const replayed = stepIds.has(id);
    const firstUpload = first.uploads.get(id);
    // In the order it happened, so the receipt numbers publications that way.
    const firstEvening = replayed && {
      expected_previous_release: label(id, firstUpload.expected_previous_release),
      outcome: firstUpload.outcome,
      pin_after: label(id, pinnedByFirst[id]),
    };
    const out = {
      dataset_id: id,
      owner: row.owner,
      ...(replayed ? { first_evening: firstEvening } : {}),
      catalog_pass_before_the_branch_merges: describeCatalog(beforeMerge.get(id), label),
      // The scheduler's tree still held the generation the first evening replaced.
      earlier_generation_put_back: Boolean(beforeMerge.get(id)?.changed) && sameBytes(beforeMerge.get(id).release_id, seeded[id]),
      catalog_pass_after_the_branch_merges: describeCatalog(afterMerge.get(id), label),
    };
    if (!replayed) return { ...out, evening_uploads: "not replayed: this step needs the land build" };
    const activeBefore = label(id, activeBeforeSecond[id]);
    return {
      ...out,
      // What production serves from the first catalog pass until the branch merges.
      serves_the_first_evenings_release_until_the_merge: activeBeforeMerge[id] === pinnedByFirst[id],
      active_before_the_second_evening: activeBefore,
      pin_names_the_active_release: pinnedByFirst[id] === activeBeforeSecond[id],
      second_evening_expecting_the_pinned_release: secondEvening(id, second.pinned),
      second_evening_expecting_the_active_release: secondEvening(id, second.active),
    };
  });
  const replayed = datasets.filter((row) => row.first_evening);
  const refused = (key) => replayed.filter((row) => row[key].outcome === "refused").map((row) => row.dataset_id);
  return {
    catalog_pass_arguments: catalogArgs,
    control_dataset: {
      catalog_pass_before_the_branch_merges: describeCatalog(beforeMerge.get(CONTROL.dataset_id), label),
      catalog_pass_after_the_branch_merges: describeCatalog(afterMerge.get(CONTROL.dataset_id), label),
    },
    first_evening_decision: { status: first.decision.status, gaps: first.decision.gaps },
    earlier_generation_put_back: datasets.filter((row) => row.earlier_generation_put_back).map((row) => row.dataset_id),
    pin_does_not_name_the_active_release: replayed.filter((row) => !row.pin_names_the_active_release).map((row) => row.dataset_id),
    second_evening_refused: {
      expecting_the_pinned_release: refused("second_evening_expecting_the_pinned_release"),
      expecting_the_active_release: refused("second_evening_expecting_the_active_release"),
    },
    datasets,
  };
}

const digestOf = (releaseId) => String(releaseId || "").slice(-12);

export async function replay() {
  const recorded = readJson(ACTIVE);
  const observedDoc = readJson(OBSERVED);
  const before = readJson(PINS_BEFORE);
  const commands = readJson(COMMANDS);
  const owners = pinOwnedReleases();
  const observations = new Map(observedDoc.observations.map((row) => [row.dataset_id, row]));
  const beforeRows = new Map(before.rows.map((row) => [row.dataset_id, row]));
  const pinDocuments = new Map();
  const allDatasets = [];
  const state = [];
  for (const step of PIN_PUBLISHING_STEPS) {
    for (const row of step.datasets) {
      if (owners.get(row.dataset_id) !== step.owner || allDatasets.some((entry) => entry.dataset_id === row.dataset_id)) continue;
      if (!pinDocuments.has(row.pin)) pinDocuments.set(row.pin, readJson(row.pin));
      const pinned = pinDocuments.get(row.pin).datasets.find((entry) => entry.dataset_id === row.dataset_id);
      const was = beforeRows.get(row.dataset_id);
      const seen = observations.get(row.dataset_id);
      if (!pinned || !was || !seen) throw new Error(`no pin row, earlier pin row or observation for ${row.dataset_id}`);
      if (!isDeepStrictEqual(pinned.files, was.files)) {
        throw new Error(`the pinned files of ${row.dataset_id} moved since the earlier rows were frozen: freeze them again`);
      }
      const active = Object.hasOwn(recorded.datasets, row.dataset_id) ? recorded.datasets[row.dataset_id] : null;
      // Where the channel answers the data path itself, its header names the
      // same release the channel document does, and the bytes it served say
      // whether that release is the pinned one under another id.
      const channelAnswered = seen.plane === "r2";
      if (channelAnswered && active && seen.release_id !== active) {
        throw new Error(`the two readings of ${row.dataset_id} disagree: ${seen.release_id} and ${active}`);
      }
      const servedBytesEqualPin = channelAnswered ? pinned.files.find((file) => file.path === seen.path)?.sha256 === seen.sha256 : null;
      // A publisher id ends in the digest of what it published.
      const sameBytes = active === null ? null : (servedBytesEqualPin ?? digestOf(active) === digestOf(was.release_id));
      let group = "active_release_not_recorded";
      if (active !== null) {
        if (was.release_id === active) group = "in_step";
        else group = sameBytes ? "same_bytes_pin_takes_the_active_id" : "other_bytes_needs_a_publication";
      }
      allDatasets.push({ ...row, owner: step.owner, paths: pinned.files.map((file) => file.path) });
      state.push({
        dataset_id: row.dataset_id,
        owner: step.owner,
        pin_file: row.pin,
        pin_before: was.release_id,
        active_release: active,
        data_path_answered_by: seen.plane,
        same_bytes_as_the_pin: sameBytes,
        group,
        pin_after: pinned.release_id,
      });
    }
  }
  const stepDatasets = allDatasets.filter((row) => row.owner !== LAND_OWNER);
  const inGroup = (group) => state.filter((row) => row.group === group).map((row) => row.dataset_id);

  const work = mkdtempSync(join(tmpdir(), "pin-owner-publication-"));
  try {
    const part = (name) => {
      const dir = join(work, name);
      mkdirSync(dir, { recursive: true });
      return dir;
    };
    const cycleBefore = await cycle({ work: part("cycle-before"), stepDatasets, allDatasets, catalogArgs: commands.before });
    const cycleAfter = await cycle({ work: part("cycle-after"), stepDatasets, allDatasets, catalogArgs: commands.after });
    const both = (pick) => ({ before: pick(cycleBefore), after: pick(cycleAfter) });
    return {
      schema: "cityscroll.pin_owner_publication_replay.v2",
      command: "node test/helpers/pin_owner_publication_replay.mjs",
      inputs: {
        recorded_active_releases: { path: ACTIVE, sha256: fileDigest(ACTIVE), recorded_on: recorded.recorded_on },
        observed_data_path: { path: OBSERVED, sha256: fileDigest(OBSERVED), measured_at: observedDoc.measured_at },
        pin_rows_before: { path: PINS_BEFORE, sha256: fileDigest(PINS_BEFORE) },
        catalog_pass_commands: { path: COMMANDS, sha256: fileDigest(COMMANDS) },
        release_pins: Object.fromEntries([...pinDocuments.keys()].sort().map((rel) => [rel, fileDigest(rel)])),
        published_bytes: "Stand-ins written by the replay. Release ids are the publisher's own, minted from those bytes.",
      },
      summary: {
        pin_owned_releases: state.length,
        active_release_recorded: state.filter((row) => row.active_release !== null).length,
        in_step_before: inGroup("in_step"),
        same_bytes_pin_takes_the_active_id: inGroup("same_bytes_pin_takes_the_active_id"),
        other_bytes_needs_a_publication: inGroup("other_bytes_needs_a_publication"),
        active_release_not_recorded: inGroup("active_release_not_recorded"),
        evening_after_the_catalog_pass: {
          uploads_replayed: stepDatasets.length,
          earlier_generation_put_back: both((run) => run.earlier_generation_put_back),
          pin_does_not_name_the_active_release: both((run) => run.pin_does_not_name_the_active_release),
          refused_expecting_the_pinned_release: both((run) => run.second_evening_refused.expecting_the_pinned_release),
          refused_expecting_the_active_release: both((run) => run.second_evening_refused.expecting_the_active_release),
        },
      },
      state,
      evening_after_the_catalog_pass: { before: cycleBefore, after: cycleAfter },
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  const write = process.argv.includes("--write");
  const receipt = await replay();
  const text = `${JSON.stringify(receipt, null, 2)}\n`;
  if (write) {
    writeFileSync(join(ROOT, RECEIPT), text);
    console.log(`wrote ${RECEIPT}`);
  } else if (readFileSync(join(ROOT, RECEIPT), "utf8") !== text) {
    console.error(`${RECEIPT} does not match this replay. Run with --write and review the difference.`);
    process.exitCode = 1;
    return;
  }
  const { evening_after_the_catalog_pass: evening } = receipt.summary;
  const count = (pair) => `before ${pair.before.length}, after ${pair.after.length}`;
  console.log(`of ${evening.uploads_replayed} releases, with the catalog pass as it was and as it is:`);
  console.log(`  earlier generation put back: ${count(evening.earlier_generation_put_back)}`);
  console.log(`  pin does not name the active release: ${count(evening.pin_does_not_name_the_active_release)}`);
  console.log(`  next upload refused, expecting the pinned release: ${count(evening.refused_expecting_the_pinned_release)}`);
  console.log(`  next upload refused, expecting the active release: ${count(evening.refused_expecting_the_active_release)}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
