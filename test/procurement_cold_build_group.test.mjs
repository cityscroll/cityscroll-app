/**
 * A cache-cold App build reads one immutable procurement group.
 *
 * The pair below is synthetic fixture data staged through the publisher
 * library into a temporary store. Nothing here is a live release, and nothing
 * contacts a publisher. The Worker route is the only reader.
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createChannelManifestLoader, handleDataPlaneRequest } from "../worker/src/lib/data_plane_origin.mjs";
import { groupKeyFor } from "../worker/src/lib/data_plane_manifest.mjs";
import {
  createGroupViewLoader,
  handleGroupReadRequest,
} from "../worker/src/lib/data_plane_groups.mjs";
import { createLocalObjectStore } from "../tools/publish_data_release.mjs";
import {
  promoteReleaseGroup,
  rollbackReleaseGroup,
  stageReleaseGroup,
} from "../tools/lib/data_release_group.mjs";
import {
  DataConditionError,
  createStoreTransport,
  hydrateProcurementRelease,
  localStoreBucket,
} from "../tools/hydrate_procurement_release.mjs";

const CHANNEL = "staging";
const APP_COMMIT = "c".repeat(40);
const NOW = new Date("2026-12-10T15:00:00.000Z");
const POLICY = { id: "fixture-policy", vintage_fields: ["generated_at"], hard_maximum_age_hours: 36 };
const MEMBER_FILES = [
  "site/data/money_award_links.json",
  "site/data/shared_procurement_read_model.json",
  "site/data/shared_procurement_read_model/shard-000.json",
  "site/data/shared_procurement_read_model/shard-001.json",
  "site/data/shared_procurement_read_model/shard-002.json",
];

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
    {
      dataset_id: "shared-procurement-read-model",
      tier: "wave2",
      git_commit: true,
      paths: ["site/data/shared_procurement_read_model.json", "site/data/shared_procurement_read_model"],
    },
    { dataset_id: "money-award-links", tier: "wave3", git_commit: true, paths: ["site/data/money_award_links.json"] },
  ],
};

function scratch() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cityscroll-cold-build-group-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** One synthetic cohort. `tag` is in every shard and in the award file. */
function writeRun(root, { tag, vintage, linksVintage }) {
  const shardDir = path.join(root, "site/data/shared_procurement_read_model");
  mkdirSync(shardDir, { recursive: true });
  const shards = ["000", "001", "002"].map((id) => {
    const body = JSON.stringify({
      schema: "cityscroll.shared_procurement_read_model_shard.v1",
      shard_id: id,
      rows: [{ procurement_id: `synthetic-${tag}-${id}` }],
    });
    writeFileSync(path.join(shardDir, `shard-${id}.json`), body);
    return { path: `shared_procurement_read_model/shard-${id}.json`, bytes: Buffer.byteLength(body) };
  });
  writeFileSync(path.join(root, "site/data/shared_procurement_read_model.json"), JSON.stringify({
    schema: "cityscroll.shared_procurement_read_model.v1",
    generated_at: vintage,
    shards,
  }));
  writeFileSync(path.join(root, "site/data/money_award_links.json"), JSON.stringify({
    schema: "cityscroll.money_award_links.v1",
    generated_at: linksVintage,
    count: 1,
    solicitations: [{ request_id: `r-${tag}` }],
  }));
}

function sourceTree(dir, name) {
  const root = path.join(dir, name);
  mkdirSync(path.join(root, "site/data"), { recursive: true });
  mkdirSync(path.join(root, "ops/first-class-refresh"), { recursive: true });
  writeFileSync(path.join(root, "ops/first-class-refresh/r2-data-plane-datasets.json"), JSON.stringify(REGISTRY));
  writeFileSync(path.join(root, "site/data/source_contracts.json"), JSON.stringify({ first_class_artifacts: [POLICY] }));
  writeRun(root, { tag: "TRACKED", vintage: "2026-12-10T08:00:00.000Z", linksVintage: "2026-12-10T08:10:00.000Z" });
  return root;
}

async function pair(dir) {
  const storeDir = path.join(dir, "store");
  const store = createLocalObjectStore(storeDir);
  const locks = path.join(dir, "locks");
  const rootA = path.join(dir, "run-a");
  const rootB = path.join(dir, "run-b");
  writeRun(rootA, { tag: "A", vintage: "2026-12-10T12:00:00.000Z", linksVintage: "2026-12-10T12:20:00.000Z" });
  writeRun(rootB, { tag: "B", vintage: "2026-12-10T13:00:00.000Z", linksVintage: "2026-12-10T13:20:00.000Z" });
  const stage = (root) => stageReleaseGroup({
    store,
    rootDir: root,
    registry: REGISTRY,
    groupName: "procurement",
    producerCommit: APP_COMMIT,
    runId: "synthetic-run",
    now: () => NOW,
    policyFor: () => POLICY,
  });
  const promote = (groupId) => promoteReleaseGroup({
    store,
    groupName: "procurement",
    groupId,
    channel: CHANNEL,
    lockDir: locks,
    now: () => NOW,
    appCommit: APP_COMMIT,
    writer: "test",
  });
  const stagedA = await stage(rootA);
  const stagedB = await stage(rootB);
  await promote(stagedA.group_id);
  await promote(stagedB.group_id);
  const rollback = () => rollbackReleaseGroup({
    store,
    groupName: "procurement",
    channel: CHANNEL,
    lockDir: locks,
    now: () => NOW,
    appCommit: APP_COMMIT,
    writer: "test",
  });
  return { storeDir, rootA, rootB, stagedA, stagedB, promote, rollback };
}

function groupEnv(storeDir) {
  return {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_GROUP_READS: "true",
    DATA_PLANE_CHANNEL: CHANNEL,
    DATA_PLANE: localStoreBucket(storeDir),
  };
}

const routeFetch = (env, requestPath, init) => handleDataPlaneRequest(
  new Request(`https://api.cityscroll.org${requestPath}`, init),
  env,
);
const groupPath = (groupId, rest) => `/data/releases/procurement/${groupId}/${rest}`;
const nowAt = () => NOW.getTime();

function assertMatchesRun(tree, runRoot) {
  for (const file of MEMBER_FILES) {
    assert.deepEqual(readFileSync(path.join(tree, file)), readFileSync(path.join(runRoot, file)), file);
  }
}

function hydrate(sourceDir, transport, groupId) {
  return hydrateProcurementRelease({
    sourceDir,
    groupId,
    transport,
    sourceKind: "store",
    appCommit: APP_COMMIT,
    now: nowAt,
    policyFor: () => POLICY,
  });
}

test("a cache-cold build keeps both members and every shard when the head changes midway", async () => {
  const s = scratch();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("a cold build must not contact a publisher");
  };
  try {
    const { storeDir, rootB, stagedA, stagedB, rollback } = await pair(s.dir);
    const env = groupEnv(storeDir);

    const head = await (await routeFetch(env, "/data/releases/procurement/head.json")).json();
    assert.equal(head.group_id, stagedB.group_id);
    assert.equal(head.previous_group_id, stagedA.group_id);
    const descriptor = await (await routeFetch(env, groupPath(stagedB.group_id, "descriptor.json"))).json();
    const listed = descriptor.members.flatMap((member) => member.files.map((file) => file.path)).sort();
    assert.deepEqual(listed, [
      "money_award_links.json",
      "shared_procurement_read_model.json",
      "shared_procurement_read_model/shard-000.json",
      "shared_procurement_read_model/shard-001.json",
      "shared_procurement_read_model/shard-002.json",
    ]);
    assert.deepEqual(descriptor.members.map((member) => member.dataset_id).sort(), [
      "money-award-links",
      "shared-procurement-read-model",
    ]);

    for (const memberPath of listed) {
      const cold = await routeFetch(env, groupPath(stagedB.group_id, memberPath));
      assert.equal(cold.status, 200, memberPath);
      assert.match(cold.headers.get("cache-control"), /immutable/);
      assert.equal(cold.headers.get("x-cityscroll-data-group"), stagedB.group_id);
      const bytes = Buffer.from(await cold.arrayBuffer());
      assert.equal(bytes.length, descriptor.members.flatMap((member) => member.files).find((file) => file.path === memberPath).bytes);
      const replay = await routeFetch(env, groupPath(stagedB.group_id, memberPath), {
        headers: { "if-none-match": cold.headers.get("etag") },
      });
      assert.equal(replay.status, 304, memberPath);
      assert.equal(replay.headers.get("x-cityscroll-data-group"), stagedB.group_id);
    }

    const inner = createStoreTransport(storeDir, { channel: CHANNEL });
    const requested = [];
    let flipped = false;
    const transport = async (requestPath, options) => {
      requested.push(requestPath);
      const response = await inner(requestPath, options);
      if (!flipped && requestPath.endsWith("/money_award_links.json")) {
        flipped = true;
        await rollback();
      }
      return response;
    };
    const tree = sourceTree(s.dir, "cold-build");
    const receipt = await hydrate(tree, transport, "head");
    assert.equal(flipped, true);
    assert.equal(receipt.group_id, stagedB.group_id);
    assert.equal(receipt.network.publisher_acquisition_requests, 0);
    assert.equal(receipt.network.release_origin_requests > 0, true);
    assert.deepEqual(receipt.members.map((member) => member.dataset_id).sort(), [
      "money-award-links",
      "shared-procurement-read-model",
    ]);
    assert.equal(receipt.members.find((member) => member.dataset_id === "money-award-links").files, 1);
    assert.equal(receipt.members.find((member) => member.dataset_id === "shared-procurement-read-model").files, 4);
    assert.equal(requested.filter((requestPath) => requestPath.endsWith("/head.json")).length, 1);
    assert.ok(requested.slice(1).every((requestPath) => requestPath.includes(stagedB.group_id)));
    assert.equal(requested.some((requestPath) => requestPath.includes(stagedA.group_id)), false);
    assertMatchesRun(tree, rootB);
    assert.equal((await (await routeFetch(env, "/data/releases/procurement/head.json")).json()).group_id, stagedA.group_id);

    const historical = await hydrate(
      sourceTree(s.dir, "replay-b"),
      createStoreTransport(storeDir, { channel: CHANNEL }),
      stagedB.group_id,
    );
    assert.equal(historical.group_id, stagedB.group_id);
    assert.equal(historical.source.pinned, true);
    assert.equal(historical.network.publisher_acquisition_requests, 0);
    assertMatchesRun(path.join(s.dir, "replay-b"), rootB);

    const active = await hydrate(
      sourceTree(s.dir, "replay-a"),
      createStoreTransport(storeDir, { channel: CHANNEL }),
      "head",
    );
    assert.equal(active.group_id, stagedA.group_id);
    assert.equal(active.network.publisher_acquisition_requests, 0);
    assertMatchesRun(path.join(s.dir, "replay-a"), path.join(s.dir, "run-a"));
  } finally {
    globalThis.fetch = originalFetch;
    s.done();
  }
});

test("a warm group memo does not answer a cache-cold read of a damaged descriptor", async () => {
  const s = scratch();
  try {
    const { storeDir, stagedB } = await pair(s.dir);
    const env = groupEnv(storeDir);
    const servedPath = `data/releases/procurement/${stagedB.group_id}/descriptor.json`;
    const request = () => new Request(`https://api.cityscroll.org/${servedPath}`);
    const loadChannel = createChannelManifestLoader({ ttlMs: 0, now: nowAt });
    const warm = createGroupViewLoader();
    const cold = createGroupViewLoader();
    const first = await handleGroupReadRequest(request(), env, servedPath, { loadChannel, loadView: warm });
    assert.equal(first.status, 200);
    const original = await first.json();
    writeFileSync(path.join(storeDir, groupKeyFor("procurement", stagedB.group_id)), "{");
    const cached = await handleGroupReadRequest(request(), env, servedPath, { loadChannel, loadView: warm });
    assert.equal(cached.status, 200);
    assert.equal((await cached.json()).group_id, original.group_id);
    const fresh = await handleGroupReadRequest(request(), env, servedPath, { loadChannel, loadView: cold });
    assert.equal(fresh.status, 404);
  } finally {
    s.done();
  }
});

test("a cold build rejects an unpromoted group, a foreign shard, and a mixed member", async () => {
  const s = scratch();
  try {
    const { storeDir, stagedA, stagedB } = await pair(s.dir);
    const rootC = path.join(s.dir, "run-c");
    writeRun(rootC, { tag: "C", vintage: "2026-12-10T14:00:00.000Z", linksVintage: "2026-12-10T14:10:00.000Z" });
    const stagedC = await stageReleaseGroup({
      store: createLocalObjectStore(storeDir),
      rootDir: rootC,
      registry: REGISTRY,
      groupName: "procurement",
      producerCommit: APP_COMMIT,
      now: () => NOW,
      policyFor: () => POLICY,
    });
    const tree = sourceTree(s.dir, "reject");
    const before = readFileSync(path.join(tree, "site/data/shared_procurement_read_model/shard-000.json"));
    const transport = createStoreTransport(storeDir, { channel: CHANNEL });
    const condition = async (groupId, customTransport = transport) => {
      try {
        await hydrate(tree, customTransport, groupId);
        return "hydrated";
      } catch (error) {
        return error instanceof DataConditionError ? error.condition : `unexpected: ${error}`;
      }
    };

    assert.equal(await condition(stagedC.group_id), "unreadable");
    const missing = await routeFetch(groupEnv(storeDir), groupPath(stagedB.group_id, "shared_procurement_read_model/shard-099.json"));
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error, "path_not_in_group");

    const inner = createStoreTransport(storeDir, { channel: CHANNEL });
    const mixed = (requestPath, options) => inner(
      requestPath.includes("/shard-") ? requestPath.replace(stagedB.group_id, stagedA.group_id) : requestPath,
      options,
    );
    assert.equal(await condition(stagedB.group_id, mixed), "corrupt");
    assert.deepEqual(readFileSync(path.join(tree, "site/data/shared_procurement_read_model/shard-000.json")), before);
  } finally {
    s.done();
  }
});
