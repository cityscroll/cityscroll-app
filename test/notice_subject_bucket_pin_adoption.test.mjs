// The notice-subject bucket pin row is carried with the cohort the delivery
// tree adopts. The catalog publication that serves the buckets writes no pin
// row, so the row stayed on its first release while the spine and awards rows
// advanced. It is written only when the served release holds exactly the
// buckets the sealed model derives, and adoption never uploads anything.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { NOTICE_SUBJECT_BUCKET_COUNT } from "../capabilities/procurement_lifecycle_spine_read.mjs";
import { namedHostedPinPublishers } from "../tools/lib/gated_release_outputs.mjs";
import {
  noticeSubjectBucketDocuments,
  noticeSubjectBucketPinFiles,
} from "../tools/lib/notice_subject_release_pins.mjs";
import {
  AWARDS_SOURCE_PATH,
  MTA_SOURCE_PATH,
  READ_MODEL_PATH,
  SPINE_SOURCE_PATH,
  sha256Bytes,
  sourceCohortFromBytes,
} from "../tools/lib/procurement_index_coherence.mjs";
import {
  CONTRACTS_AWARDS_PIN,
  LOOKUP_TAIL_PIN,
  NOTICE_SUBJECT_BUCKETS_DATASET,
  PROCUREMENT_INPUT_PIN_TOOL,
} from "../tools/lib/release_input_paths.mjs";
import {
  DERIVED_COHORT_DATASET,
  adoptDerivedBucketPin,
  adoptProcurementInputPins,
} from "../tools/refresh_procurement_input_pins.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLISHER = path.join(REPO, "tools/publish_data_release.mjs");
const DATASET = NOTICE_SUBJECT_BUCKETS_DATASET.dataset_id;
const R2_ENV = { CITYSCROLL_R2_PUBLISH_BUCKET: "fixture-bucket", CITYSCROLL_R2_PUBLISH_CHANNEL: "rehearsal" };
const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(name)));
const fixture = JSON.parse(readFileSync(
  new URL("./fixtures/procurement_index_coherence/index_only_object.json", import.meta.url),
  "utf8",
));

function write(root, relative, text) {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return Buffer.from(text);
}

const row = (datasetId, releaseId, file, bytes) => ({
  dataset_id: datasetId,
  release_id: releaseId,
  files: [{ path: file, sha256: sha256Bytes(bytes), bytes: bytes.byteLength }],
});

function staleBucketRow() {
  const files = [];
  for (let index = 0; index < NOTICE_SUBJECT_BUCKET_COUNT; index += 1) {
    const name = `bucket-${index.toString(16).padStart(2, "0")}.json`;
    const body = Buffer.from(`{"stale":${index}}\n`);
    files.push({ path: `${DERIVED_COHORT_DATASET.path}/${name}`, sha256: sha256Bytes(body), bytes: body.byteLength });
  }
  return { dataset_id: DATASET, release_id: "20260101T000000Z-000000000000", files };
}

/**
 * A tree whose pins name `inputs`. With `generatedAt` it is a producer tree:
 * it holds a model sealed from those inputs and the buckets that model derives.
 */
function makeTree({ inputs, generatedAt = null }) {
  const root = mkdtempSync(path.join(os.tmpdir(), "notice-subject-bucket-pin-"));
  const mtaBytes = write(root, MTA_SOURCE_PATH, '{"mta":1}\n');
  const spineBytes = Buffer.from(inputs.spine);
  const awardsBytes = Buffer.from(inputs.awards);
  write(root, CONTRACTS_AWARDS_PIN, `${JSON.stringify({
    schema: "cityscroll.contracts_awards_release_pin.v1",
    origin: "https://example.invalid",
    datasets: [
      row("procurement-spine-sources", `objects-${sha256Bytes(spineBytes).slice(0, 12)}`, SPINE_SOURCE_PATH, spineBytes),
      row("ocp-awards-warehouse-lookup", `objects-${sha256Bytes(awardsBytes).slice(0, 12)}`, AWARDS_SOURCE_PATH, awardsBytes),
    ],
  }, null, 2)}\n`);
  const sibling = Buffer.from('{"sibling":1}\n');
  write(root, LOOKUP_TAIL_PIN, `${JSON.stringify({
    schema: "cityscroll.lookup_tail_release_pin.v1",
    origin: "https://example.invalid",
    datasets: [
      row("notice-context-lookup", "20260101T000000Z-111111111111", "site/data/notice_context_lookup.json", sibling),
      staleBucketRow(),
      row("oath-trial-calendar", "20260101T000000Z-222222222222", "site/data/oath_trial_calendar.json", sibling),
    ],
  }, null, 2)}\n`);
  execFileSync("git", ["init", "--quiet"], { cwd: root, env: GIT_ENV });
  execFileSync("git", ["add", "-A"], { cwd: root, env: GIT_ENV });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "base"], { cwd: root, env: GIT_ENV });
  if (generatedAt) {
    write(root, SPINE_SOURCE_PATH, inputs.spine);
    write(root, AWARDS_SOURCE_PATH, inputs.awards);
    const cohort = sourceCohortFromBytes({ spineBytes, awardsBytes, mtaBytes });
    const model = {
      ...fixture.read_model,
      generated_at: generatedAt,
      source_cohort: cohort,
      coherence_receipt: { source_model_fingerprint: cohort.source_model_fingerprint },
    };
    write(root, READ_MODEL_PATH, JSON.stringify(model));
    for (const document of noticeSubjectBucketDocuments(model)) write(root, document.path, document.body);
  }
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}

/** A release store on disk, and the real publisher pointed at it in place of the remote bucket. */
function localStore() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "notice-subject-bucket-store-"));
  const calls = [];
  const spawn = (executable, args, options) => {
    calls.push(args);
    const at = args.indexOf("--r2-api-bucket");
    const local = [...args.slice(0, at), "--store-dir", dir, ...args.slice(at + 2)];
    return spawnSync(executable, local, { cwd: options.cwd, env: { ...process.env, ...options.env }, encoding: "utf8" });
  };
  const serve = (root) => {
    const receipt = path.join(dir, "published.json");
    execFileSync(process.execPath, [
      PUBLISHER, "--store-dir", dir, "--channel", "rehearsal",
      "--dataset", DATASET, "--path", DERIVED_COHORT_DATASET.path,
      "--root-dir", root, "--receipt-out", receipt,
    ], { encoding: "utf8" });
    return JSON.parse(readFileSync(receipt, "utf8")).release_id;
  };
  const channel = () => readFileSync(path.join(dir, "channels/rehearsal.json"), "utf8");
  return { dir, spawn, calls, serve, channel, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const pinText = (tree) => readFileSync(path.join(tree.root, LOOKUP_TAIL_PIN), "utf8");
const bucketRow = (tree) => JSON.parse(pinText(tree)).datasets.find((entry) => entry.dataset_id === DATASET);
const OLD = { spine: '{"spine":"old"}\n', awards: '{"awards":"old"}\n' };
const NEW = { spine: '{"spine":"new"}\n', awards: '{"awards":"new"}\n' };

test("the bucket row is derived from the model on disk, one entry per bucket in pin order", () => {
  const producer = makeTree({ inputs: NEW, generatedAt: "2026-01-02T03:04:05.000Z" });
  try {
    const files = noticeSubjectBucketPinFiles(producer.root);
    assert.equal(files.length, NOTICE_SUBJECT_BUCKET_COUNT);
    assert.equal(files[0].path, `${DERIVED_COHORT_DATASET.path}/bucket-00.json`);
    for (const file of files) {
      const body = readFileSync(path.join(producer.root, file.path));
      assert.equal(file.sha256, sha256Bytes(body));
      assert.equal(file.bytes, body.byteLength);
    }
    assert.match(readFileSync(path.join(producer.root, files[0].path), "utf8"), /"generated_at":"2026-01-02T03:04:05.000Z"/);
  } finally { producer.done(); }
});

test("adopting a cohort carries the bucket row to the release production serves, without publishing", () => {
  const producer = makeTree({ inputs: NEW, generatedAt: "2026-01-02T03:04:05.000Z" });
  const delivery = makeTree({ inputs: OLD });
  const store = localStore();
  try {
    const served = store.serve(producer.root);
    const channelBefore = store.channel();
    const before = JSON.parse(pinText(delivery));

    const receipt = adoptProcurementInputPins({
      sourceRoot: producer.root, worktree: delivery.root, publishSpawn: store.spawn, env: R2_ENV,
    });
    assert.equal(receipt.status, "adopted");
    assert.deepEqual(receipt.derived_datasets, [{
      dataset_id: DATASET, status: "advanced", release_id: served, previous_release_id: "20260101T000000Z-000000000000",
    }]);

    // The spine and awards rows and the bucket row now name one cohort.
    assert.deepEqual(
      JSON.parse(readFileSync(path.join(delivery.root, CONTRACTS_AWARDS_PIN), "utf8")),
      JSON.parse(readFileSync(path.join(producer.root, CONTRACTS_AWARDS_PIN), "utf8")),
    );
    assert.deepEqual(bucketRow(delivery), { dataset_id: DATASET, release_id: served, files: noticeSubjectBucketPinFiles(producer.root) });
    // Sibling rows are untouched.
    const after = JSON.parse(pinText(delivery));
    assert.deepEqual(after.datasets.filter((entry) => entry.dataset_id !== DATASET), before.datasets.filter((entry) => entry.dataset_id !== DATASET));

    // One dry run read the channel. Nothing was uploaded and the channel did not move.
    assert.equal(store.calls.length, 1);
    assert.ok(store.calls[0].includes("--dry-run"));
    assert.equal(store.channel(), channelBefore);

    // A second delivery of the same cohort has nothing to do and asks nobody.
    const again = adoptProcurementInputPins({
      sourceRoot: producer.root, worktree: delivery.root, publishSpawn: store.spawn, env: R2_ENV,
    });
    assert.equal(again.status, "unchanged");
    assert.equal(again.derived_datasets[0].status, "unchanged");
    assert.equal(store.calls.length, 1);
  } finally { producer.done(); delivery.done(); store.done(); }
});

test("the bucket row keeps its prior release when production serves other buckets, and the cohort is still adopted", () => {
  const producer = makeTree({ inputs: NEW, generatedAt: "2026-01-02T03:04:05.000Z" });
  const later = makeTree({ inputs: NEW, generatedAt: "2026-01-03T03:04:05.000Z" });
  const delivery = makeTree({ inputs: OLD });
  const store = localStore();
  try {
    store.serve(later.root);
    const channelBefore = store.channel();
    const before = pinText(delivery);
    const receipt = adoptProcurementInputPins({
      sourceRoot: producer.root, worktree: delivery.root, publishSpawn: store.spawn, env: R2_ENV,
    });
    assert.equal(receipt.status, "adopted");
    assert.equal(receipt.derived_datasets[0].status, "kept");
    assert.match(receipt.derived_datasets[0].reason, /production serves other buckets/);
    assert.equal(pinText(delivery), before);
    assert.equal(store.channel(), channelBefore);
  } finally { producer.done(); later.done(); delivery.done(); store.done(); }
});

test("the bucket row is never written from the tree alone", () => {
  const producer = makeTree({ inputs: NEW, generatedAt: "2026-01-02T03:04:05.000Z" });
  const later = makeTree({ inputs: NEW, generatedAt: "2026-01-03T03:04:05.000Z" });
  const delivery = makeTree({ inputs: OLD });
  const store = localStore();
  try {
    const before = pinText(delivery);
    const refused = () => { throw new Error("the publisher must not be asked"); };

    // No release store: the row cannot be tied to a release.
    const unconfigured = adoptDerivedBucketPin({ sourceRoot: producer.root, worktree: delivery.root, spawn: refused, env: {} });
    assert.deepEqual(unconfigured, { dataset_id: DATASET, status: "kept", reason: "no release store is configured" });

    // An empty store has no release of these buckets.
    const unserved = adoptDerivedBucketPin({ sourceRoot: producer.root, worktree: delivery.root, spawn: store.spawn, env: R2_ENV });
    assert.equal(unserved.status, "kept");
    assert.match(unserved.reason, /production serves other buckets/);

    // A publisher that fails leaves no receipt to read.
    const failed = adoptDerivedBucketPin({ sourceRoot: producer.root, worktree: delivery.root, spawn: () => ({ status: 1 }), env: R2_ENV });
    assert.deepEqual(failed, { dataset_id: DATASET, status: "kept", reason: "the served release could not be read" });

    // A producer tree whose buckets a later builder rewrote is not the cohort's.
    store.serve(producer.root);
    write(producer.root, `${DERIVED_COHORT_DATASET.path}/bucket-00.json`, '{"rewritten":true}\n');
    const rewritten = adoptDerivedBucketPin({ sourceRoot: producer.root, worktree: delivery.root, spawn: refused, env: R2_ENV });
    assert.equal(rewritten.status, "kept");
    assert.match(rewritten.reason, /does not hold the buckets its sealed model derives/);

    assert.equal(pinText(delivery), before);

    // A publisher that cannot be started withholds only this row, never the cohort.
    const unstarted = () => { throw new Error("spawn failed"); };
    const receipt = adoptProcurementInputPins({
      sourceRoot: later.root, worktree: delivery.root, publishSpawn: unstarted, env: R2_ENV,
    });
    assert.equal(receipt.status, "adopted");
    assert.deepEqual(receipt.derived_datasets, [{
      dataset_id: DATASET, status: "kept", reason: "the bucket row was not carried: spawn failed",
    }]);
    assert.equal(pinText(delivery), before);
  } finally { producer.done(); later.done(); delivery.done(); store.done(); }
});

test("the bucket row has a named owner, and the delivery tail stages the pin that owner writes", () => {
  assert.equal(DERIVED_COHORT_DATASET.dataset_id, NOTICE_SUBJECT_BUCKETS_DATASET.dataset_id);
  assert.equal(DERIVED_COHORT_DATASET.pin, LOOKUP_TAIL_PIN);
  const registry = JSON.parse(readFileSync(path.join(REPO, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
  const entry = registry.datasets.find((dataset) => dataset.dataset_id === DATASET);
  assert.deepEqual(entry.paths, [DERIVED_COHORT_DATASET.path]);
  assert.ok(entry.owner_files.includes(PROCUREMENT_INPUT_PIN_TOOL));
  assert.equal(namedHostedPinPublishers(REPO).get(DATASET), PROCUREMENT_INPUT_PIN_TOOL);
  const committed = JSON.parse(readFileSync(path.join(REPO, LOOKUP_TAIL_PIN), "utf8"))
    .datasets.find((entry) => entry.dataset_id === DATASET);
  assert.equal(committed.files.length, NOTICE_SUBJECT_BUCKET_COUNT);
  assert.ok(committed.files.every((file) => file.path.startsWith(`${DERIVED_COHORT_DATASET.path}/`)));

  const tail = readFileSync(path.join(REPO, "ops/dagster/warehouse-data-pr.sh"), "utf8");
  assert.match(tail, new RegExp(`notice_subject_pin=${LOOKUP_TAIL_PIN.replaceAll(".", "\\.")}`));
  const adopt = tail.indexOf('refresh_procurement_input_pins.mjs" --adopt');
  const staged = tail.indexOf('git add -u -- "$notice_subject_pin"');
  assert.ok(adopt > 0 && adopt < staged, "the row is staged after the adoption that writes it");
  assert.ok(staged < tail.indexOf("rebuild-committed-read-models.mjs"), "and before the read models are rebuilt");
  assert.match(tail, /git checkout --quiet -- "\$notice_subject_pin"/);
});
