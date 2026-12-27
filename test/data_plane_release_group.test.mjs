/**
 * Release-group staging, activation, readback and rollback for the R2 data
 * plane. Every scenario runs against local object stores and the "staging"
 * channel; nothing here reads or writes the production channel or a remote
 * bucket.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  GROUP_SCHEMA,
  RECEIPT_SCHEMA,
  channelKeyFor,
  groupKeyFor,
  objectKeyForHash,
  releaseKeyFor,
} from "../worker/src/lib/data_plane_manifest.mjs";
import {
  assertProductionWriterAuthority,
  createLocalObjectStore,
  publishDatasetRelease,
  rollbackDatasetRelease,
} from "../tools/publish_data_release.mjs";
import {
  GroupReleaseError,
  promoteReleaseGroup,
  readSourcePolicy,
  resolveGroupDefinition,
  rollbackReleaseGroup,
  stageGroupMemberAdvance,
  stageReleaseGroup,
} from "../tools/lib/data_release_group.mjs";
import {
  WriterBlockedError,
  acquireWriterLock,
  assertLockDirOutsideCheckout,
} from "../tools/lib/data_release_writer_lock.mjs";
import { sha256Hex } from "../tools/lib/data_release_files.mjs";
import { sourceCohortFromBytes } from "../tools/lib/procurement_index_coherence.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHANNEL = "staging";
const APP_COMMIT = "a".repeat(40);
const NOW = new Date("2026-11-30T20:00:00.000Z");
const POLICY = { vintage_fields: ["generated_at"], hard_maximum_age_hours: 36 };

const REGISTRY = {
  schema: "cityscroll.r2_data_plane_datasets.v1",
  release_groups: {
    procurement: {
      schema_major: 1,
      max_vintage_skew_hours: 6,
      members: [
        {
          dataset_id: "shared-procurement-read-model",
          document: "site/data/shared_procurement_read_model.json",
          document_schema: "cityscroll.shared_procurement_read_model.v1",
          vintage_field: "generated_at",
          source_policy_id: "fixture-policy",
          shard_coverage: { field: "shards", path_key: "path", directory: "data/shared_procurement_read_model" },
        },
        {
          dataset_id: "money-award-links",
          document: "site/data/money_award_links.json",
          document_schema: "cityscroll.money_award_links.v1",
          vintage_field: "generated_at",
          source_policy_id: "fixture-policy",
        },
      ],
    },
  },
  datasets: [
    { dataset_id: "shared-procurement-read-model", tier: "wave2", git_commit: true, paths: ["site/data/shared_procurement_read_model.json", "site/data/shared_procurement_read_model"] },
    { dataset_id: "money-award-links", tier: "wave3", git_commit: true, paths: ["site/data/money_award_links.json"] },
  ],
};

function scratch() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cityscroll-release-group-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Write one synthetic warehouse run (a read model with two shards, plus award links). */
function writeRun(root, { tag, vintage = "2026-11-30T19:00:00.000Z", linksVintage = "2026-11-30T19:30:00.000Z", unlisted = false, shardBytesLie = false, sealSourceCohort = false }) {
  const shardDir = path.join(root, "site/data/shared_procurement_read_model");
  mkdirSync(shardDir, { recursive: true });
  rmSync(shardDir, { recursive: true, force: true });
  mkdirSync(shardDir, { recursive: true });
  const shards = [0, 1].map((i) => {
    const body = JSON.stringify({ shard_id: i, rows: [{ procurement_id: `synthetic-contract-${i}`, title: `Fixture ${tag} ${i}` }] });
    writeFileSync(path.join(shardDir, `shard-00${i}.json`), body);
    return { path: `shared_procurement_read_model/shard-00${i}.json`, bytes: Buffer.byteLength(body) + (shardBytesLie && i === 1 ? 1 : 0) };
  });
  if (unlisted) writeFileSync(path.join(shardDir, "shard-009.json"), "{}");
  const model = {
    schema: "cityscroll.shared_procurement_read_model.v1", generated_at: vintage, shards,
  };
  if (sealSourceCohort) {
    const spineBytes = Buffer.from(`{"role":"spine","tag":${JSON.stringify(tag)}}`);
    const awardsBytes = Buffer.from(`{"role":"awards","tag":${JSON.stringify(tag)}}`);
    const mtaBytes = Buffer.from(`{"role":"mta","tag":${JSON.stringify(tag)}}`);
    mkdirSync(path.join(root, "site/data"), { recursive: true });
    writeFileSync(path.join(root, "site/data/procurement_spine_sources.json"), spineBytes);
    writeFileSync(path.join(root, "site/data/ocp_awards_warehouse_lookup.json"), awardsBytes);
    writeFileSync(path.join(root, "site/data/mta_procurement_sources.json"), mtaBytes);
    const cohort = sourceCohortFromBytes({ spineBytes, awardsBytes, mtaBytes });
    model.source_cohort = cohort;
    model.coherence_receipt = { source_model_fingerprint: cohort.source_model_fingerprint };
  }
  writeFileSync(path.join(root, "site/data/shared_procurement_read_model.json"), JSON.stringify(model));
  writeFileSync(path.join(root, "site/data/money_award_links.json"), JSON.stringify({
    schema: "cityscroll.money_award_links.v1", generated_at: linksVintage, count: 1, solicitations: [{ request_id: `r-${tag}` }],
  }));
}

const stage = (store, root, extra = {}) => stageReleaseGroup({
  store, rootDir: root, registry: REGISTRY, groupName: "procurement", producerCommit: APP_COMMIT,
  now: () => NOW, policyFor: () => POLICY, ...extra,
});

function recordingStore(inner, { onPut = null } = {}) {
  const calls = [];
  const wrapper = {
    ...inner,
    identity: inner.identity,
    calls,
    async has(key) { calls.push(["has", key]); return inner.has(key); },
    async getBytes(key) { calls.push(["get", key]); return inner.getBytes(key); },
    async getJson(key) { calls.push(["getJson", key]); return inner.getJson(key); },
    async put(key, bytes, meta) {
      calls.push(["put", key]);
      if (onPut) return onPut(key, bytes, meta, inner);
      return inner.put(key, bytes, meta);
    },
  };
  return wrapper;
}

const channelTouched = (store) => store.calls.some(([, key]) => key === channelKeyFor(CHANNEL));
const promote = (store, groupId, lockDir, extra = {}) => promoteReleaseGroup({
  store, groupName: "procurement", groupId, channel: CHANNEL, lockDir, now: () => NOW, appCommit: APP_COMMIT, writer: "test", ...extra,
});

async function seedUnrelated(store) {
  const root = mkdtempSync(path.join(os.tmpdir(), "cityscroll-unrelated-"));
  try {
    mkdirSync(path.join(root, "site/data"), { recursive: true });
    writeFileSync(path.join(root, "site/data/unrelated.json"), '{"keep":true}\n');
    await publishDatasetRelease({ datasetId: "unrelated-dataset", paths: ["site/data/unrelated.json"], rootDir: root, store, channel: CHANNEL, now: () => new Date("2026-11-29T00:00:00Z") });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("two staged cohorts at one app commit are distinguishable, activate as a group, and roll back as a group", async () => {
  const s = scratch();
  try {
    const store = createLocalObjectStore(path.join(s.dir, "store"));
    const locks = path.join(s.dir, "locks");
    await seedUnrelated(store);
    const unrelatedBefore = (await store.getJson(channelKeyFor(CHANNEL))).routes["data/unrelated.json"];

    const rootA = path.join(s.dir, "run-a");
    const rootB = path.join(s.dir, "run-b");
    writeRun(rootA, { tag: "A" });
    writeRun(rootB, { tag: "B", vintage: "2026-11-30T19:10:00.000Z", linksVintage: "2026-11-30T19:40:00.000Z" });
    const stagedA = await stage(store, rootA);
    const stagedB = await stage(store, rootB);

    assert.equal(stagedA.status, "staged");
    assert.equal(stagedA.activated, false);
    assert.notEqual(stagedA.group_id, stagedB.group_id);
    assert.equal(stagedA.producer.commit, stagedB.producer.commit);
    assert.notEqual(stagedA.derivation_hash, stagedB.derivation_hash);
    // Staging is inert: the pointer still lists no group.
    assert.equal((await store.getJson(channelKeyFor(CHANNEL))).groups, undefined);

    const promotedA = await promote(store, stagedA.group_id, locks);
    assert.equal(promotedA.status, "promoted");
    assert.equal(promotedA.previous_group_id, null);
    assert.equal(promotedA.provenance.app_commit, APP_COMMIT);
    assert.equal(promotedA.receipt_persisted, true);
    const promotedB = await promote(store, stagedB.group_id, locks);
    assert.equal(promotedB.previous_group_id, stagedA.group_id);
    assert.equal(promotedB.provenance.app_commit, promotedA.provenance.app_commit, "two group ids recorded at one app commit");
    assert.notEqual(promotedA.group_id, promotedB.group_id);

    let channel = await store.getJson(channelKeyFor(CHANNEL));
    assert.equal(channel.groups.procurement.group_id, stagedB.group_id);
    assert.deepEqual(channel.groups.procurement.members, Object.fromEntries(stagedB.members.map((m) => [m.dataset_id, m.release_id])));
    assert.equal(channel.routes["data/money_award_links.json"].release_id, channel.groups.procurement.members["money-award-links"]);
    assert.deepEqual(channel.routes["data/unrelated.json"], unrelatedBefore, "unrelated routes are untouched");
    const savedReceipt = await store.getJson(promotedB.receipt_key);
    assert.equal(savedReceipt.schema, RECEIPT_SCHEMA);
    assert.equal(savedReceipt.status, "promoted");

    // Group rollback restores the one complete earlier cohort.
    const rolled = await rollbackReleaseGroup({ store, groupName: "procurement", channel: CHANNEL, lockDir: locks, now: () => NOW });
    assert.equal(rolled.status, "rolled_back");
    assert.equal(rolled.group_id, stagedA.group_id);
    assert.equal(rolled.previous_group_id, stagedB.group_id);
    channel = await store.getJson(channelKeyFor(CHANNEL));
    assert.equal(channel.groups.procurement.group_id, stagedA.group_id);
    assert.equal(channel.routes["data/money_award_links.json"].release_id, stagedA.members.find((m) => m.dataset_id === "money-award-links").release_id);
    assert.equal(channel.routes["data/shared_procurement_read_model/shard-001.json"].release_id, stagedA.members.find((m) => m.dataset_id === "shared-procurement-read-model").release_id);
    assert.deepEqual(channel.routes["data/unrelated.json"], unrelatedBefore);
    // The cohort that was rolled back from is retained.
    assert.ok(await store.getJson(groupKeyFor("procurement", stagedB.group_id)));
  } finally { s.done(); }
});

test("restaging identical inputs is idempotent and keeps the same group id", async () => {
  const s = scratch();
  try {
    const store = createLocalObjectStore(path.join(s.dir, "store"));
    const root = path.join(s.dir, "run");
    writeRun(root, { tag: "A" });
    const first = await stageReleaseGroup({ store, rootDir: root, registry: REGISTRY, groupName: "procurement", producerCommit: APP_COMMIT, now: () => NOW, policyFor: () => POLICY });
    const again = await stageReleaseGroup({ store, rootDir: root, registry: REGISTRY, groupName: "procurement", producerCommit: APP_COMMIT, now: () => new Date(NOW.getTime() + 60_000), policyFor: () => POLICY });
    assert.equal(again.group_id, first.group_id);
    assert.equal(again.already_staged, true);
  } finally { s.done(); }
});

test("a later run that restages the same group keeps the published descriptor", async () => {
  const s = scratch();
  try {
    const store = createLocalObjectStore(path.join(s.dir, "store"));
    const locks = path.join(s.dir, "locks");
    const root = path.join(s.dir, "run");
    writeRun(root, { tag: "A" });
    const first = await stage(store, root, { runId: "run-one" });
    await promote(store, first.group_id, locks);
    const published = await store.getBytes(first.descriptor_key);

    // A catch-up run restores the finished build of the run before it, on the same commit.
    const again = await stage(store, root, { runId: "run-two", now: () => new Date(NOW.getTime() + 60_000) });
    assert.equal(again.group_id, first.group_id);
    assert.equal(again.already_staged, true);
    assert.equal(again.descriptor_sha256, first.descriptor_sha256);
    assert.equal(again.producer.run_id, "run-one", "the descriptor names the run that first staged the group");
    assert.equal(again.run_id, "run-two", "the receipt names the run that asked");
    assert.deepEqual(await store.getBytes(first.descriptor_key), published);
    assert.equal((await promote(store, again.group_id, locks)).status, "already_active");
  } finally { s.done(); }
});

test("a published descriptor that differs in anything but its run id is never overwritten or accepted", async () => {
  const s = scratch();
  try {
    const store = createLocalObjectStore(path.join(s.dir, "store"));
    const root = path.join(s.dir, "run");
    writeRun(root, { tag: "A" });
    const first = await stage(store, root, { runId: "run-one" });
    const published = await store.getJson(first.descriptor_key);
    const altered = [
      ["member field outside the id", { ...published, members: published.members.map((m, i) => (i ? m : { ...m, file_count: m.file_count + 1 })) }],
      ["extra field", { ...published, note: "x" }],
      ["extra producer field", { ...published, producer: { ...published.producer, host: "x" } }],
      ["run id that is not text", { ...published, producer: { ...published.producer, run_id: { id: "run-one" } } }],
      ["no producer", { ...published, producer: null }],
    ].map(([label, value]) => [label, Buffer.from(`${JSON.stringify(value, null, 2)}\n`)]);
    altered.push(["unreadable", Buffer.from("not json")], ["json null", Buffer.from("null\n")]);
    for (const [label, bytes] of altered) {
      await store.put(first.descriptor_key, bytes);
      await assert.rejects(() => stage(store, root, { runId: "run-two" }),
        (error) => error instanceof GroupReleaseError && error.code === "hash_mismatch" && /already exists with different bytes/.test(error.message), label);
      assert.deepEqual(await store.getBytes(first.descriptor_key), bytes, `${label}: left as it was`);
    }
  } finally { s.done(); }
});

test("a partial upload leaves no descriptor and no pointer I/O, and a retry completes", async () => {
  const s = scratch();
  try {
    const inner = createLocalObjectStore(path.join(s.dir, "store"));
    const root = path.join(s.dir, "run");
    writeRun(root, { tag: "A" });
    let puts = 0;
    const flaky = recordingStore(inner, {
      onPut: async (key, bytes, meta, real) => {
        if (key.startsWith("objects/")) {
          puts += 1;
          if (puts === 2) throw new Error("connection reset");
        }
        return real.put(key, bytes, meta);
      },
    });
    await assert.rejects(() => stage(flaky, root), (error) => error instanceof GroupReleaseError && error.code === "partial_upload" && error.receipt.status === "failed");
    assert.equal(flaky.calls.some(([, key]) => key.startsWith("groups/")), false, "no descriptor is written for a partial group");
    assert.equal(channelTouched(flaky), false);

    const staged = await stage(inner, root);
    assert.equal(staged.status, "staged");
    assert.ok(await inner.getJson(staged.descriptor_key));
  } finally { s.done(); }
});

test("staging proves object bytes, including blobs skipped as already present", async () => {
  const s = scratch();
  try {
    const store = createLocalObjectStore(path.join(s.dir, "store"));
    const root = path.join(s.dir, "run");
    writeRun(root, { tag: "A" });
    const linksBytes = readFileSync(path.join(root, "site/data/money_award_links.json"));
    // A corrupt earlier blob sits at the key this release would deduplicate against.
    await store.put(objectKeyForHash(sha256Hex(linksBytes)), Buffer.from("corrupt"));
    await assert.rejects(() => stage(store, root), (error) => error.code === "object_verification_failed" && /digest_mismatch/.test(error.message));

    // A blob that reports present but cannot be read back.
    const inner = createLocalObjectStore(path.join(s.dir, "store2"));
    const vanishing = { ...inner, identity: inner.identity, async getBytes(key) { return key === objectKeyForHash(sha256Hex(linksBytes)) ? null : inner.getBytes(key); } };
    await assert.rejects(() => stage(vanishing, root), (error) => error.code === "object_verification_failed" && /missing/.test(error.message));
  } finally { s.done(); }
});

test("inputs that fail identity, freshness, coverage or one-run checks are refused before any upload", async () => {
  const s = scratch();
  try {
    const store = recordingStore(createLocalObjectStore(path.join(s.dir, "store")));
    const cases = [
      [{ tag: "stale", vintage: "2026-11-01T00:00:00.000Z", linksVintage: "2026-11-01T00:10:00.000Z" }, /hard maximum/],
      [{ tag: "future", vintage: "2026-12-05T00:00:00.000Z", linksVintage: "2026-12-05T00:10:00.000Z" }, /in the future/],
      [{ tag: "skew", linksVintage: "2026-11-30T05:00:00.000Z" }, /not produced by one warehouse run/],
      [{ tag: "unlisted", unlisted: true }, /not listed by the manifest/],
      [{ tag: "bytes", shardBytesLie: true }, /manifest says/],
    ];
    for (const [options, pattern] of cases) {
      const root = path.join(s.dir, `run-${options.tag}`);
      writeRun(root, options);
      await assert.rejects(() => stage(store, root), (error) => error.code === "invalid_inputs" && pattern.test(error.message), options.tag);
    }
    assert.equal(store.calls.some(([op, key]) => op === "put" && (key.startsWith("objects/") || key.startsWith("groups/"))), false);

    const root = path.join(s.dir, "run-schema");
    writeRun(root, { tag: "schema" });
    writeFileSync(path.join(root, "site/data/money_award_links.json"), JSON.stringify({ schema: "something.else", generated_at: "2026-11-30T19:30:00.000Z" }));
    await assert.rejects(() => stage(store, root), (error) => /document schema/.test(error.message));
  } finally { s.done(); }
});

test("a refused group rollback through the publisher CLI writes the failure receipt and exits 1", () => {
  const s = scratch();
  try {
    const receiptOut = path.join(s.dir, "receipt.json");
    const result = spawnSync(process.execPath, [
      path.join(REPO, "tools/publish_data_release.mjs"),
      "--store-dir", path.join(s.dir, "store"),
      "--channel", "staging",
      "--rollback-group", "procurement",
      "--receipt-out", receiptOut,
      "--lock-dir", path.join(s.dir, "locks"),
    ], { encoding: "utf8", cwd: REPO });
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotMatch(result.stderr, /GroupReleaseError/);
    const receipt = JSON.parse(readFileSync(receiptOut, "utf8"));
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.failure_code, "no_target");
    assert.equal(receipt.active_group_id_unchanged, null);
    assert.match(result.stdout, /"status": "failed"/);
  } finally { s.done(); }
});

test("a refused promotion keeps the active group and records a failure receipt", async () => {
  const s = scratch();
  try {
    const store = createLocalObjectStore(path.join(s.dir, "store"));
    const locks = path.join(s.dir, "locks");
    await seedUnrelated(store);
    const rootA = path.join(s.dir, "a");
    writeRun(rootA, { tag: "A" });
    const stagedA = await stage(store, rootA);
    await promote(store, stagedA.group_id, locks);
    const pointerBefore = readFileSync(path.join(store.root, channelKeyFor(CHANNEL)));
    const expectRefused = async (groupId, code, extra = {}) => {
      await assert.rejects(() => promote(store, groupId, locks, extra), (error) => {
        assert.equal(error.code, code);
        assert.equal(error.receipt.status, "failed");
        assert.equal(error.receipt.active_group_id_unchanged, stagedA.group_id);
        return true;
      });
      assert.deepEqual(readFileSync(path.join(store.root, channelKeyFor(CHANNEL))), pointerBefore, `${code}: pointer unchanged`);
    };

    // Older observation than the active group.
    const rootOld = path.join(s.dir, "old");
    writeRun(rootOld, { tag: "old", vintage: "2026-11-30T18:00:00.000Z", linksVintage: "2026-11-30T18:30:00.000Z" });
    const stagedOld = await stage(store, rootOld);
    await expectRefused(stagedOld.group_id, "stale_observation");

    // A newer cohort that later loses an object, a member release, or matches no descriptor.
    const rootNew = path.join(s.dir, "new");
    writeRun(rootNew, { tag: "new", vintage: "2026-11-30T19:20:00.000Z", linksVintage: "2026-11-30T19:50:00.000Z" });
    const stagedNew = await stage(store, rootNew);
    const linksFile = stagedNew.members.find((m) => m.dataset_id === "money-award-links");
    const release = await store.getJson(linksFile.release_key);
    const objectPath = path.join(store.root, release.files[0].object_key);
    const objectBytes = readFileSync(objectPath);
    rmSync(objectPath);
    await expectRefused(stagedNew.group_id, "missing_object");
    writeFileSync(objectPath, objectBytes);

    const releasePath = path.join(store.root, linksFile.release_key);
    const releaseBytes = readFileSync(releasePath);
    writeFileSync(releasePath, Buffer.concat([releaseBytes, Buffer.from(" ")]));
    await expectRefused(stagedNew.group_id, "hash_mismatch");
    rmSync(releasePath);
    await expectRefused(stagedNew.group_id, "partial_group");
    writeFileSync(releasePath, releaseBytes);

    await expectRefused("20261130T000000Z-000000000000", "not_staged");

    // Corrupt bytes are caught when full verification is requested.
    writeFileSync(objectPath, "corrupt");
    await expectRefused(stagedNew.group_id, "missing_object", { verifyBytes: true });
    writeFileSync(objectPath, objectBytes);

    // The fully repaired cohort promotes.
    const ok = await promote(store, stagedNew.group_id, locks, { verifyBytes: true });
    assert.equal(ok.status, "promoted");
    assert.equal(ok.object_verification.mode, "bytes");
  } finally { s.done(); }
});

test("an incompatible schema major is staged alongside but never promoted over the active group", async () => {
  const s = scratch();
  try {
    const store = createLocalObjectStore(path.join(s.dir, "store"));
    const locks = path.join(s.dir, "locks");
    const root = path.join(s.dir, "run");
    writeRun(root, { tag: "A" });
    const v1 = await stage(store, root);
    await promote(store, v1.group_id, locks);
    const v2Registry = structuredClone(REGISTRY);
    v2Registry.release_groups.procurement.schema_major = 2;
    const v2 = await stageReleaseGroup({ store, rootDir: root, registry: v2Registry, groupName: "procurement", producerCommit: APP_COMMIT, now: () => NOW, policyFor: () => POLICY });
    assert.notEqual(v2.group_id, v1.group_id);
    await assert.rejects(() => promote(store, v2.group_id, locks), (error) => error.code === "schema_incompatible");
    assert.equal((await store.getJson(channelKeyFor(CHANNEL))).groups.procurement.group_id, v1.group_id);
  } finally { s.done(); }
});

test("a lost acknowledgement is resolved by reading the pointer back, and a retry applies nothing twice", async () => {
  const s = scratch();
  try {
    const inner = createLocalObjectStore(path.join(s.dir, "store"));
    const locks = path.join(s.dir, "locks");
    const root = path.join(s.dir, "run");
    writeRun(root, { tag: "A" });
    const staged = await stage(inner, root);

    // The write lands, the acknowledgement is lost.
    const lostAck = recordingStore(inner, {
      onPut: async (key, bytes, meta, real) => {
        await real.put(key, bytes, meta);
        if (key === channelKeyFor(CHANNEL)) throw new Error("socket hang up");
      },
    });
    const receipt = await promote(lostAck, staged.group_id, locks);
    assert.equal(receipt.status, "promoted");
    assert.equal(receipt.resolution, "applied_after_uncertain_put");

    // A retry reads the pointer first and recognizes the applied group without writing it again.
    const retry = recordingStore(inner);
    const again = await promote(retry, staged.group_id, locks);
    assert.equal(again.status, "already_active");
    assert.equal(retry.calls.some(([op, key]) => op === "put" && key === channelKeyFor(CHANNEL)), false);

    // The write is lost entirely: no success is recorded and the pointer is unchanged.
    const inner2 = createLocalObjectStore(path.join(s.dir, "store2"));
    const staged2 = await stage(inner2, root);
    const dropped = recordingStore(inner2, {
      onPut: async (key, bytes, meta, real) => {
        if (key === channelKeyFor(CHANNEL)) throw new Error("ECONNRESET");
        return real.put(key, bytes, meta);
      },
    });
    await assert.rejects(() => promote(dropped, staged2.group_id, locks), (error) => error.code === "not_applied" && error.receipt.status === "failed");
    assert.equal(await inner2.getJson(channelKeyFor(CHANNEL)), null);
    const receipts = dropped.calls.filter(([op, key]) => op === "put" && key.startsWith("receipts/")).map(([, key]) => key);
    assert.ok(receipts.length === 1 && /-failed-/.test(receipts[0]), "only a failure receipt exists");
  } finally { s.done(); }
});

test("a pointer that cannot be read back never reports success", async () => {
  const s = scratch();
  try {
    const inner = createLocalObjectStore(path.join(s.dir, "store"));
    const root = path.join(s.dir, "run");
    writeRun(root, { tag: "A" });
    const staged = await stage(inner, root);
    let wrote = false;
    const blind = recordingStore(inner, { onPut: async (key, bytes, meta, real) => { if (key === channelKeyFor(CHANNEL)) wrote = true; return real.put(key, bytes, meta); } });
    const getBytes = blind.getBytes;
    blind.getBytes = async (key) => {
      if (wrote && key === channelKeyFor(CHANNEL)) throw new Error("R2 GET failed with HTTP 503");
      return getBytes(key);
    };
    await assert.rejects(() => promote(blind, staged.group_id, path.join(s.dir, "locks")), (error) => error.code === "readback_failed");
    assert.equal(blind.calls.some(([op, key]) => op === "put" && key.startsWith("receipts/")), false, "no receipt before activation is confirmed");
  } finally { s.done(); }
});

test("an out-of-band change to the pointer while preparing aborts the write", async () => {
  const s = scratch();
  try {
    const inner = createLocalObjectStore(path.join(s.dir, "store"));
    const root = path.join(s.dir, "run");
    writeRun(root, { tag: "A" });
    const staged = await stage(inner, root);
    await seedUnrelated(inner);
    let reads = 0;
    const racing = recordingStore(inner);
    const getBytes = racing.getBytes;
    racing.getBytes = async (key) => {
      const bytes = await getBytes(key);
      if (key === channelKeyFor(CHANNEL) && (reads += 1) === 1) {
        const other = await inner.getJson(key);
        other.updated_at = "2026-11-30T20:00:01.000Z";
        await inner.put(key, Buffer.from(JSON.stringify(other)));
      }
      return bytes;
    };
    await assert.rejects(() => promote(racing, staged.group_id, path.join(s.dir, "locks")), (error) => error.code === "channel_changed");
    assert.equal((await inner.getJson(channelKeyFor(CHANNEL))).groups, undefined);
  } finally { s.done(); }
});

test("two production writers from one baseline cannot overwrite each other", async () => {
  const s = scratch();
  try {
    const inner = createLocalObjectStore(path.join(s.dir, "store"));
    const locks = path.join(s.dir, "locks");
    await seedUnrelated(inner);
    const rootA = path.join(s.dir, "a");
    const rootB = path.join(s.dir, "b");
    writeRun(rootA, { tag: "A" });
    writeRun(rootB, { tag: "B", vintage: "2026-11-30T19:10:00.000Z", linksVintage: "2026-11-30T19:40:00.000Z" });
    const stagedA = await stage(inner, rootA);
    const stagedB = await stage(inner, rootB);
    const unrelatedBefore = (await inner.getJson(channelKeyFor(CHANNEL))).routes["data/unrelated.json"];

    // Both writers are held at their first pointer read until both have arrived.
    const writerA = recordingStore(inner);
    const writerB = recordingStore(inner);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let arrived = 0;
    for (const writer of [writerA, writerB]) {
      const getBytes = writer.getBytes;
      writer.getBytes = async (key) => {
        const bytes = await getBytes(key);
        if (key === channelKeyFor(CHANNEL)) {
          arrived += 1;
          if (arrived === 1) setTimeout(release, 150);
          await gate;
        }
        return bytes;
      };
    }
    const results = await Promise.allSettled([
      promote(writerA, stagedA.group_id, locks),
      promote(writerB, stagedB.group_id, locks),
    ]);
    const winners = results.filter((r) => r.status === "fulfilled");
    const blocked = results.filter((r) => r.status === "rejected");
    assert.equal(winners.length, 1);
    assert.equal(blocked.length, 1);
    assert.ok(blocked[0].reason instanceof WriterBlockedError);
    assert.equal(blocked[0].reason.code, "WRITER_BLOCKED");
    const loser = results[0].status === "rejected" ? writerA : writerB;
    assert.equal(channelTouched(loser), false, "the blocked writer did no pointer I/O");
    assert.equal(loser.calls.some(([op]) => op === "put"), false, "the blocked writer wrote nothing");

    const channel = await inner.getJson(channelKeyFor(CHANNEL));
    assert.equal(channel.groups.procurement.group_id, winners[0].value.group_id);
    assert.deepEqual(channel.routes["data/unrelated.json"], unrelatedBefore);
    assert.equal(Object.keys(channel.datasets).sort().join(), "money-award-links,shared-procurement-read-model,unrelated-dataset");

    // Staged work of the blocked writer is retained and promotes once the lock is free.
    const lostId = results[0].status === "rejected" ? stagedA.group_id : stagedB.group_id;
    assert.ok(await inner.getJson(groupKeyFor("procurement", lostId)));
  } finally { s.done(); }
});

test("the writer lock is process-owned: a dead holder is taken over, a live one blocks, and the checkout is refused", async () => {
  const s = scratch();
  try {
    const locks = path.join(s.dir, "locks");
    const identity = "local:/fixture-store";
    const holder = spawn(process.execPath, ["--input-type=module", "-e", `
      import { acquireWriterLock } from ${JSON.stringify(new URL("../tools/lib/data_release_writer_lock.mjs", import.meta.url).href)};
      await acquireWriterLock({ storeIdentity: ${JSON.stringify(identity)}, channel: "production", lockDir: ${JSON.stringify(locks)} });
      process.stdout.write("held\\n");
      setInterval(() => {}, 1000);
    `], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((resolve, reject) => {
      holder.stdout.once("data", resolve);
      holder.once("error", reject);
      holder.once("exit", () => reject(new Error("holder exited early")));
    });
    await assert.rejects(() => acquireWriterLock({ storeIdentity: identity, channel: "production", lockDir: locks }), WriterBlockedError);
    // A different channel or bucket is a different lock.
    const other = await acquireWriterLock({ storeIdentity: identity, channel: "staging", lockDir: locks });
    other.release();
    holder.kill("SIGKILL");
    await new Promise((resolve) => holder.once("exit", resolve));
    const taken = await acquireWriterLock({ storeIdentity: identity, channel: "production", lockDir: locks });
    taken.assertHeld();
    taken.release();
    assert.throws(() => taken.assertHeld(), /no longer held/);

    assert.throws(() => assertLockDirOutsideCheckout(path.join(REPO, ".locks"), REPO), /outside the checkout/);
    assert.doesNotThrow(() => assertLockDirOutsideCheckout(locks, REPO));
    await assert.rejects(() => acquireWriterLock({ storeIdentity: identity, channel: "production", lockDir: path.join(REPO, ".locks"), repoRoot: REPO }), /outside the checkout/);
  } finally { s.done(); }
});

test("a dataset in an active group cannot be published or rolled back alone", async () => {
  const s = scratch();
  try {
    const store = createLocalObjectStore(path.join(s.dir, "store"));
    const root = path.join(s.dir, "run");
    writeRun(root, { tag: "A" });
    const staged = await stage(store, root);
    await promote(store, staged.group_id, path.join(s.dir, "locks"));
    await assert.rejects(() => publishDatasetRelease({
      datasetId: "money-award-links", paths: ["site/data/money_award_links.json"], rootDir: root, store, channel: CHANNEL,
    }), /member of active release group procurement/);
    await assert.rejects(() => rollbackDatasetRelease({ datasetId: "money-award-links", store, channel: CHANNEL }), /member of active release group/);
    // An unrelated dataset still publishes alone, and keeps the group pointer.
    await seedUnrelated(store);
    const channel = await store.getJson(channelKeyFor(CHANNEL));
    assert.equal(channel.groups.procurement.group_id, staged.group_id);
  } finally { s.done(); }
});

test("an acquired group member advances inside the group and cannot move backwards", async () => {
  const s = scratch();
  try {
    const store = createLocalObjectStore(path.join(s.dir, "store"));
    const root = path.join(s.dir, "run");
    writeRun(root, { tag: "A" });
    const staged = await stage(store, root);
    await promote(store, staged.group_id, path.join(s.dir, "locks"));
    const before = await store.getJson(channelKeyFor(CHANNEL));
    const kept = before.groups.procurement.members["shared-procurement-read-model"];
    writeRun(root, { tag: "B", linksVintage: "2026-11-30T21:00:00.000Z" });
    await assert.rejects(() => stageGroupMemberAdvance({
      store, rootDir: root, channel: CHANNEL, datasetId: "money-award-links",
      paths: ["site/data/money_award_links.json"],
      observedAt: "2026-11-30T18:00:00.000Z",
      expectedPreviousRelease: before.groups.procurement.members["money-award-links"],
      producerCommit: APP_COMMIT,
    }), /backwards/);
    const advanced = await stageGroupMemberAdvance({
      store, rootDir: root, channel: CHANNEL, datasetId: "money-award-links",
      paths: ["site/data/money_award_links.json"],
      observedAt: "2026-11-30T21:00:00.000Z",
      expectedPreviousRelease: before.groups.procurement.members["money-award-links"],
      producerCommit: APP_COMMIT,
      now: () => new Date("2026-11-30T21:00:00.000Z"),
    });
    assert.equal(advanced.changed, true);
    assert.equal(advanced.group_name, "procurement");
    // Another run repeating the advance before it is promoted finds the same group.
    const repeated = await stageGroupMemberAdvance({
      store, rootDir: root, channel: CHANNEL, datasetId: "money-award-links",
      paths: ["site/data/money_award_links.json"],
      observedAt: "2026-11-30T21:00:00.000Z",
      producerCommit: APP_COMMIT,
      runId: "run-two",
    });
    assert.equal(repeated.group_id, advanced.group_id);
    const promoted = await promote(store, advanced.group_id, path.join(s.dir, "locks-2"), {
      now: () => new Date("2026-11-30T21:00:00.000Z"),
    });
    assert.equal(promoted.status, "promoted");
    const after = await store.getJson(channelKeyFor(CHANNEL));
    assert.equal(after.groups.procurement.members["shared-procurement-read-model"], kept);
    assert.notEqual(after.groups.procurement.members["money-award-links"], before.groups.procurement.members["money-award-links"]);
    assert.equal(after.groups.procurement.previous_group_id, staged.group_id);
  } finally { s.done(); }
});

test("production writes through a remote store need the refresh host's writer identity", () => {
  const remote = { kind: "r2-api" };
  assert.throws(() => assertProductionWriterAuthority({ channel: "production", store: remote, env: {} }), /CITYSCROLL_R2_PRODUCTION_WRITER/);
  assert.throws(() => assertProductionWriterAuthority({ channel: "production", store: remote, env: { CITYSCROLL_R2_PRODUCTION_WRITER: "x", GITHUB_ACTIONS: "true" } }), /hosted CI/);
  assert.equal(assertProductionWriterAuthority({ channel: "production", store: remote, env: { CITYSCROLL_R2_PRODUCTION_WRITER: "mini" } }), "mini");
  assert.equal(assertProductionWriterAuthority({ channel: "staging", store: remote, env: {} }), null);
  assert.equal(assertProductionWriterAuthority({ channel: "production", store: { kind: "local" }, env: {} }), null);
});

test("the CLI stages, promotes and rolls back a group under the writer lock, and refuses an unauthorized production write", async () => {
  const s = scratch();
  try {
    const lockDir = path.join(s.dir, "locks");
    const storeDir = path.join(s.dir, "store");
    const registryPath = path.join(s.dir, "registry.json");
    writeFileSync(registryPath, JSON.stringify(REGISTRY));
    const env = { ...process.env, CITYSCROLL_R2_WRITER_LOCK_DIR: lockDir };
    const cli = (...args) => spawnSync(process.execPath, [path.join(REPO, "tools/publish_data_release.mjs"), "--store-dir", storeDir, "--channel", CHANNEL, ...args], { encoding: "utf8", env });
    const runAt = (name, tag, minutesAgo) => {
      const root = path.join(s.dir, name);
      const at = (offset) => new Date(Date.now() - (minutesAgo - offset) * 60_000).toISOString();
      writeRun(root, { tag, vintage: at(0), linksVintage: at(10), sealSourceCohort: true });
      mkdirSync(path.join(root, "site/data"), { recursive: true });
      writeFileSync(path.join(root, "site/data/source_contracts.json"), JSON.stringify({
        first_class_artifacts: [{ id: "fixture-policy", vintage_fields: ["generated_at"], hard_maximum_age_hours: 36 }],
      }));
      return root;
    };
    const stageCli = (root) => {
      const run = cli("--registry", registryPath, "--root-dir", root, "--stage-group", "procurement", "--producer-commit", APP_COMMIT);
      assert.equal(run.status, 0, run.stderr);
      return JSON.parse(run.stdout);
    };
    const first = stageCli(runAt("run-a", "A", 120));
    const second = stageCli(runAt("run-b", "B", 60));
    assert.notEqual(first.group_id, second.group_id);

    const promoted = cli("--promote-group", "procurement", "--group-id", first.group_id, "--app-commit", APP_COMMIT);
    assert.equal(promoted.status, 0, promoted.stderr);
    assert.equal(JSON.parse(promoted.stdout).status, "promoted");

    // A held lock blocks the CLI before it reads any pointer, with a distinct exit status.
    const held = await acquireWriterLock({ storeIdentity: createLocalObjectStore(storeDir).identity, channel: CHANNEL, lockDir });
    const blocked = cli("--promote-group", "procurement", "--group-id", second.group_id);
    held.release();
    assert.equal(blocked.status, 75);
    assert.match(blocked.stderr, /another writer holds/);
    assert.equal(JSON.parse(readFileSync(path.join(storeDir, channelKeyFor(CHANNEL)), "utf8")).groups.procurement.group_id, first.group_id);

    const receiptOut = path.join(s.dir, "receipt.json");
    const promotedSecond = cli("--promote-group", "procurement", "--group-id", second.group_id, "--receipt-out", receiptOut);
    assert.equal(promotedSecond.status, 0, promotedSecond.stderr);
    assert.equal(JSON.parse(readFileSync(receiptOut, "utf8")).group_id, second.group_id);
    const rolled = cli("--rollback-group", "procurement");
    assert.equal(rolled.status, 0, rolled.stderr);
    assert.equal(JSON.parse(rolled.stdout).group_id, first.group_id);

    // The registry pass leaves an active group's members to the group.
    const registryRun = cli("--registry", registryPath, "--root-dir", path.join(s.dir, "run-b"));
    assert.equal(registryRun.status, 0, registryRun.stderr);
    assert.deepEqual(JSON.parse(registryRun.stdout).datasets.map((d) => d.skipped), ["release_group_member", "release_group_member"]);

    const remote = (extraEnv) => spawnSync(process.execPath, [path.join(REPO, "tools/publish_data_release.mjs"), "--r2-api-bucket", "x", "--account-id", "y", "--promote-group", "procurement", "--group-id", "z"], {
      encoding: "utf8", env: { ...env, CLOUDFLARE_API_TOKEN: "unused", GITHUB_ACTIONS: "", CITYSCROLL_R2_PRODUCTION_WRITER: "", ...extraEnv },
    });
    const unauthorized = remote({});
    assert.notEqual(unauthorized.status, 0);
    assert.match(unauthorized.stderr, /CITYSCROLL_R2_PRODUCTION_WRITER/);
    const hosted = remote({ GITHUB_ACTIONS: "true", CITYSCROLL_R2_PRODUCTION_WRITER: "someone" });
    assert.notEqual(hosted.status, 0);
    assert.match(hosted.stderr, /hosted CI is not a production data-plane writer/);
  } finally { s.done(); }
});

test("the shipped procurement group resolves against the registry and the reviewed source policy", () => {
  const registry = JSON.parse(readFileSync(path.join(REPO, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
  const definition = resolveGroupDefinition(registry, "procurement");
  assert.deepEqual(definition.members.map((m) => m.dataset_id).sort(), ["money-award-links", "shared-procurement-read-model"]);
  for (const member of definition.members) {
    const policy = readSourcePolicy(REPO, member.source_policy_id);
    assert.ok(policy.vintage_fields.includes(member.vintage_field), `${member.dataset_id} vintage field is a reviewed vintage field`);
    assert.ok(policy.hard_maximum_age_hours > 0);
    assert.ok(member.paths.length > 0);
    const docPath = path.join(REPO, member.document);
    const datasetEntry = registry.datasets.find((d) => d.dataset_id === member.dataset_id);
    if (datasetEntry?.git_commit !== false || existsSync(docPath)) {
      const document = JSON.parse(readFileSync(docPath, "utf8"));
      assert.equal(document.schema, member.document_schema);
    }
  }
  const owned = registry.datasets.filter((entry) => definition.members.some((m) => m.dataset_id === entry.dataset_id));
  assert.equal(owned.length, 2);
  assert.equal(GROUP_SCHEMA, "cityscroll.data_plane_release_group.v1");
  assert.ok(releaseKeyFor("money-award-links", "20261130T193000Z-abcdef123456"));
});

test("modeled traces: failure-before-apply, lost acknowledgement, sentinel preservation, and explicit rollback", async () => {
  const s = scratch();
  try {
    const inner = createLocalObjectStore(path.join(s.dir, "store"));
    const locks = path.join(s.dir, "locks");
    await seedUnrelated(inner);
    const sentinel = (await inner.getJson(channelKeyFor(CHANNEL))).routes["data/unrelated.json"];
    const rootA = path.join(s.dir, "run-a");
    const rootB = path.join(s.dir, "run-b");
    writeRun(rootA, { tag: "A" });
    writeRun(rootB, { tag: "B", vintage: "2026-11-30T19:10:00.000Z", linksVintage: "2026-11-30T19:40:00.000Z" });
    const stagedA = await stage(inner, rootA);
    const stagedB = await stage(inner, rootB);

    // trace:failure-before-apply — the PUT never lands, so readback refuses a success receipt.
    const dropped = recordingStore(inner, {
      onPut: async (key, bytes, meta, real) => {
        if (key === channelKeyFor(CHANNEL)) throw new Error("ECONNRESET");
        return real.put(key, bytes, meta);
      },
    });
    await assert.rejects(
      () => promote(dropped, stagedA.group_id, locks),
      (error) => error.code === "not_applied" && error.receipt.status === "failed",
    );
    assert.equal((await inner.getJson(channelKeyFor(CHANNEL))).groups, undefined);
    assert.deepEqual((await inner.getJson(channelKeyFor(CHANNEL))).routes["data/unrelated.json"], sentinel);

    // trace:lost-put-ack — the bytes land and the acknowledgement is lost. Readback, not the ack, decides.
    const lostAck = recordingStore(inner, {
      onPut: async (key, bytes, meta, real) => {
        await real.put(key, bytes, meta);
        if (key === channelKeyFor(CHANNEL)) throw new Error("socket hang up");
        return undefined;
      },
    });
    const promotedA = await promote(lostAck, stagedA.group_id, locks);
    assert.equal(promotedA.status, "promoted");
    assert.equal(promotedA.resolution, "applied_after_uncertain_put");
    assert.equal(promotedA.activated, true);

    const promotedB = await promote(inner, stagedB.group_id, locks);
    assert.equal(promotedB.status, "promoted");
    assert.equal(promotedB.previous_group_id, stagedA.group_id);

    // trace:explicit-rollback — the whole previous cohort comes back, and the sentinel stays.
    const rolled = await rollbackReleaseGroup({
      store: inner, groupName: "procurement", channel: CHANNEL, lockDir: locks, now: () => NOW,
    });
    assert.equal(rolled.status, "rolled_back");
    assert.equal(rolled.group_id, stagedA.group_id);
    const channel = await inner.getJson(channelKeyFor(CHANNEL));
    assert.equal(channel.groups.procurement.group_id, stagedA.group_id);
    assert.equal(
      channel.routes["data/money_award_links.json"].release_id,
      stagedA.members.find((member) => member.dataset_id === "money-award-links").release_id,
    );
    assert.equal(
      channel.routes["data/shared_procurement_read_model/shard-001.json"].release_id,
      stagedA.members.find((member) => member.dataset_id === "shared-procurement-read-model").release_id,
    );
    assert.deepEqual(channel.routes["data/unrelated.json"], sentinel);
  } finally { s.done(); }
});
