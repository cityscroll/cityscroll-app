/**
 * Immutable data inputs for builds and live readers.
 *
 * Every scenario runs against a local content-addressed store on the "staging"
 * channel and the Worker's own route handler; nothing reads the production
 * channel, a remote bucket, or a publisher. The same store feeds the three
 * consumers a release group has: the Worker route, the live readers (the Pages
 * procurement document and the contracts API) and the build hydrator.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import edgeWorker from "../site/pages_edge.mjs";
import {
  PROCUREMENT_GROUP_MAX_AGE_HOURS,
  ProcurementGroupError,
  readProcurementObject,
  resolveGroupCandidates,
  withProcurementGroup,
} from "../site/procurement_release_reader.mjs";
import {
  DataConditionError,
  createStoreTransport,
  hydrateProcurementRelease,
  localStoreBucket,
} from "../tools/hydrate_procurement_release.mjs";
import { handleDataPlaneRequest } from "../worker/src/lib/data_plane_origin.mjs";
import {
  GROUP_SCHEMA,
  PUBLIC_GROUP_ID_RE,
  RELEASE_SCHEMA,
  channelKeyFor,
  groupKeyFor,
  validateReleaseManifest,
} from "../worker/src/lib/data_plane_manifest.mjs";
import { handleContractsAnalysis } from "../worker/src/contracts.mjs";
import { createLocalObjectStore } from "../tools/publish_data_release.mjs";
import {
  AWARDS_SOURCE_PATH,
  MTA_SOURCE_PATH,
  SPINE_SOURCE_PATH,
  sourceCohortFromBytes,
} from "../tools/lib/procurement_index_coherence.mjs";
import { hydratedGroupReproducibility } from "../tools/lib/procurement_release_input.mjs";
import {
  promoteReleaseGroup,
  readSourcePolicy,
  rollbackReleaseGroup,
  stageReleaseGroup,
} from "../tools/lib/data_release_group.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHANNEL = "staging";
const APP_COMMIT = "b".repeat(40);
const NOW = new Date();
const isoAt = (offsetMinutes) => new Date(NOW.getTime() + offsetMinutes * 60_000).toISOString();
const POLICY = { id: "fixture-policy", vintage_fields: ["generated_at"], hard_maximum_age_hours: 36 };
const parity = JSON.parse(readFileSync(path.join(REPO, "test/fixtures/procurement-detail-parity/ct107120258801626.json"), "utf8"));
const PROCUREMENT_ID = parity.object.procurement_id;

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
  const dir = mkdtempSync(path.join(os.tmpdir(), "cityscroll-release-reads-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * One synthetic warehouse run. The specimen procurement record lives in shard
 * 0 and carries `tag` in its notice title, so a reader's answer names the
 * cohort it came from.
 */
function writeRun(root, { tag, vintage = isoAt(-60), linksVintage = isoAt(-30), sourceCohort = null }) {
  const shardDir = path.join(root, "site/data/shared_procurement_read_model");
  rmSync(shardDir, { recursive: true, force: true });
  mkdirSync(shardDir, { recursive: true });
  const observations = parity.observations.map((observation) => (
    observation.source_system === "city_record"
      ? { ...observation, snapshot: { ...observation.snapshot, short_title: `Fixture ${tag} specimen` } }
      : observation
  ));
  const shardBodies = [
    { schema: "cityscroll.shared_procurement_read_model_shard.v1", version: 1, shard_id: "000", rows: [parity.object], observations },
    { schema: "cityscroll.shared_procurement_read_model_shard.v1", version: 1, shard_id: "001", rows: [], observations: [] },
  ];
  const shards = shardBodies.map((body, index) => {
    const text = `${JSON.stringify(body, null, 2)}\n`;
    writeFileSync(path.join(shardDir, `shard-00${index}.json`), text);
    return { path: `shared_procurement_read_model/shard-00${index}.json`, bytes: Buffer.byteLength(text), row_count: body.rows.length };
  });
  const model = {
    schema: "cityscroll.shared_procurement_read_model.v1",
    version: 1,
    generated_at: vintage,
    sources: [],
    representation: "sharded",
    shards,
    procurement_shard_by_id: { [PROCUREMENT_ID]: shards[0].path },
  };
  if (sourceCohort) model.source_cohort = sourceCohort;
  writeFileSync(path.join(root, "site/data/shared_procurement_read_model.json"), JSON.stringify(model));
  writeFileSync(path.join(root, "site/data/money_award_links.json"), JSON.stringify({
    schema: "cityscroll.money_award_links.v1", generated_at: linksVintage, count: 1, solicitations: [{ request_id: `r-${tag}` }],
  }));
}

function checkoutInputs(label) {
  return {
    spineBytes: Buffer.from(`spine ${label}`),
    awardsBytes: Buffer.from(`awards ${label}`),
    mtaBytes: Buffer.from("mta"),
  };
}

function writeCheckoutInputs(root, inputs) {
  mkdirSync(path.join(root, "site/data"), { recursive: true });
  writeFileSync(path.join(root, SPINE_SOURCE_PATH), inputs.spineBytes);
  writeFileSync(path.join(root, AWARDS_SOURCE_PATH), inputs.awardsBytes);
  writeFileSync(path.join(root, MTA_SOURCE_PATH), inputs.mtaBytes);
}

const policyFor = () => POLICY;

/** A store holding two promoted cohorts, A then B (B active, A its predecessor). */
async function twoCohortStore(dir, { promoteB = true } = {}) {
  const storeDir = path.join(dir, "store");
  const store = createLocalObjectStore(storeDir);
  const locks = path.join(dir, "locks");
  const rootA = path.join(dir, "run-a");
  const rootB = path.join(dir, "run-b");
  writeRun(rootA, { tag: "A" });
  writeRun(rootB, { tag: "B", vintage: isoAt(-50), linksVintage: isoAt(-20) });
  const stage = (root) => stageReleaseGroup({
    store, rootDir: root, registry: REGISTRY, groupName: "procurement", producerCommit: APP_COMMIT,
    runId: "internal-run-id", now: () => NOW, policyFor,
  });
  const promote = (groupId) => promoteReleaseGroup({
    store, groupName: "procurement", groupId, channel: CHANNEL, lockDir: locks, now: () => NOW, appCommit: APP_COMMIT, writer: "test",
  });
  const stagedA = await stage(rootA);
  const stagedB = await stage(rootB);
  await promote(stagedA.group_id);
  if (promoteB) await promote(stagedB.group_id);
  return { store, storeDir, locks, stagedA, stagedB, promote, rollback: () => rollbackReleaseGroup({
    store, groupName: "procurement", channel: CHANNEL, lockDir: locks, now: () => NOW,
  }) };
}

const groupEnv = (storeDir, extra = {}) => ({
  DATA_PLANE_ENABLED: "true",
  DATA_PLANE_GROUP_READS: "true",
  DATA_PLANE_CHANNEL: CHANNEL,
  DATA_PLANE: localStoreBucket(storeDir),
  ...extra,
});

const routeFetch = (env, requestPath, init) => handleDataPlaneRequest(new Request(`https://api.cityscroll.org${requestPath}`, init), env);
const nowAt = () => NOW.getTime() + 3_600_000;
const GROUP_PATH = (groupId, rest) => `/data/releases/procurement/${groupId}/${rest}`;

// ── the Worker route ────────────────────────────────────────────────────────

test("the head, the descriptor view and member files are served from one verified group, with no staging metadata", async () => {
  const s = scratch();
  try {
    const { storeDir, stagedA, stagedB } = await twoCohortStore(s.dir);
    const env = groupEnv(storeDir);

    const headResponse = await routeFetch(env, "/data/releases/procurement/head.json");
    assert.equal(headResponse.status, 200);
    assert.match(headResponse.headers.get("cache-control"), /must-revalidate/);
    assert.doesNotMatch(headResponse.headers.get("cache-control"), /immutable/);
    const head = await headResponse.json();
    assert.equal(head.group_id, stagedB.group_id);
    assert.equal(head.previous_group_id, stagedA.group_id);
    assert.equal(head.descriptor_path, GROUP_PATH(stagedB.group_id, "descriptor.json"));
    assert.ok(PUBLIC_GROUP_ID_RE.test(head.group_id));

    const descriptorResponse = await routeFetch(env, GROUP_PATH(stagedB.group_id, "descriptor.json"));
    assert.equal(descriptorResponse.status, 200);
    assert.match(descriptorResponse.headers.get("cache-control"), /immutable/);
    const text = await descriptorResponse.text();
    const view = JSON.parse(text);
    assert.equal(view.group_id, stagedB.group_id);
    assert.equal(view.producer_commit, APP_COMMIT);
    assert.deepEqual(view.members.map((m) => m.dataset_id), ["money-award-links", "shared-procurement-read-model"]);
    assert.ok(view.members[1].files.some((f) => f.path === "shared_procurement_read_model/shard-000.json"));
    assert.doesNotMatch(text, /internal-run-id|objects\/|object_key|receipts\//, "staging metadata and storage keys are not public");

    const member = await routeFetch(env, GROUP_PATH(stagedB.group_id, "shared_procurement_read_model/shard-000.json"));
    assert.equal(member.status, 200);
    assert.equal(member.headers.get("x-cityscroll-data-group"), stagedB.group_id);
    assert.match(member.headers.get("cache-control"), /immutable/);
    const listed = view.members[1].files.find((f) => f.path === "shared_procurement_read_model/shard-000.json");
    assert.equal(member.headers.get("x-cityscroll-data-sha256"), listed.sha256);
    assert.equal(member.headers.get("etag"), `"${listed.sha256}"`);
    const body = Buffer.from(await member.arrayBuffer());
    assert.equal(body.byteLength, listed.bytes);

    const revalidated = await routeFetch(env, GROUP_PATH(stagedB.group_id, "shared_procurement_read_model/shard-000.json"), { headers: { "if-none-match": `"${listed.sha256}"` } });
    assert.equal(revalidated.status, 304);
    const headOnly = await routeFetch(env, GROUP_PATH(stagedB.group_id, "money_award_links.json"), { method: "HEAD" });
    assert.equal(headOnly.status, 200);
    assert.equal(await headOnly.text(), "");
  } finally { s.done(); }
});

test("only promoted groups of the published id shape resolve, and only registered member paths", async () => {
  const s = scratch();
  try {
    const { storeDir, stagedA, stagedB, store, promote } = await twoCohortStore(s.dir, { promoteB: false });
    const env = groupEnv(storeDir);

    // Staged but never promoted: inert, not public.
    const unpromoted = await routeFetch(env, GROUP_PATH(stagedB.group_id, "descriptor.json"));
    assert.equal(unpromoted.status, 404);
    assert.equal((await unpromoted.json()).error, "group_not_promoted");

    for (const bad of [
      GROUP_PATH("not-a-group", "descriptor.json"),
      GROUP_PATH(stagedA.group_id, "objects/anything"),
      GROUP_PATH(stagedA.group_id, "../../channels/staging.json"),
      GROUP_PATH(stagedA.group_id, "shared_procurement_read_model/shard-099.json"),
      "/data/releases/procurement/",
      "/data/releases/other/head.json",
    ]) {
      const response = await routeFetch(env, bad);
      assert.ok([400, 404].includes(response.status), `${bad} -> ${response.status}`);
    }
    // The R2 key is never taken from the request: an object key is not a route.
    const sha = (await (await routeFetch(env, GROUP_PATH(stagedA.group_id, "descriptor.json"))).json()).members[0].files[0].sha256;
    assert.equal((await routeFetch(env, GROUP_PATH(stagedA.group_id, `objects/${sha}`))).status, 404);

    // A group the channel moved on from stays readable by id, via its promotion receipt.
    await promote(stagedB.group_id);
    const writerRoot = path.join(s.dir, "run-c");
    writeRun(writerRoot, { tag: "C", vintage: isoAt(-40), linksVintage: isoAt(-10) });
    const stagedC = await stageReleaseGroup({ store, rootDir: writerRoot, registry: REGISTRY, groupName: "procurement", producerCommit: APP_COMMIT, now: () => NOW, policyFor });
    await promote(stagedC.group_id);
    const head = await (await routeFetch(env, "/data/releases/procurement/head.json")).json();
    assert.equal(head.group_id, stagedC.group_id);
    assert.notEqual(head.previous_group_id, stagedA.group_id);
    assert.equal((await routeFetch(env, GROUP_PATH(stagedA.group_id, "descriptor.json"))).status, 200, "an earlier promoted group is retained");
  } finally { s.done(); }
});

test("a group promoted only on a rehearsal channel is not readable on the production route", async () => {
  const s = scratch();
  try {
    const { storeDir, store, locks, stagedA, stagedB } = await twoCohortStore(s.dir);
    const productionEnv = groupEnv(storeDir, { DATA_PLANE_CHANNEL: undefined });
    const stagingEnv = groupEnv(storeDir);
    const memberPath = GROUP_PATH(stagedA.group_id, "shared_procurement_read_model/shard-000.json");

    // Both groups are promoted on the staging channel and resolve there.
    assert.equal((await routeFetch(stagingEnv, GROUP_PATH(stagedB.group_id, "descriptor.json"))).status, 200);
    assert.equal((await routeFetch(stagingEnv, GROUP_PATH(stagedA.group_id, "descriptor.json"))).status, 200);

    // Production has no head, and neither staging group resolves there: not the descriptor, not a member.
    const noHead = await routeFetch(productionEnv, "/data/releases/procurement/head.json");
    assert.equal(noHead.status, 404);
    for (const requestPath of [GROUP_PATH(stagedA.group_id, "descriptor.json"), GROUP_PATH(stagedB.group_id, "descriptor.json"), memberPath]) {
      const response = await routeFetch(productionEnv, requestPath);
      assert.equal(response.status, 404, requestPath);
      assert.equal((await response.json()).error, "group_not_promoted", requestPath);
    }

    // Promoting A on production makes exactly A public there; B stays rehearsal-only.
    await promoteReleaseGroup({
      store, groupName: "procurement", groupId: stagedA.group_id, channel: "production", lockDir: locks, now: () => NOW, appCommit: APP_COMMIT, writer: "test",
    });
    assert.equal((await routeFetch(productionEnv, GROUP_PATH(stagedA.group_id, "descriptor.json"))).status, 200);
    assert.equal((await routeFetch(productionEnv, memberPath)).status, 200);
    assert.equal((await routeFetch(productionEnv, GROUP_PATH(stagedB.group_id, "descriptor.json"))).status, 404);
    assert.equal((await (await routeFetch(productionEnv, "/data/releases/procurement/head.json")).json()).group_id, stagedA.group_id);
  } finally { s.done(); }
});

test("the route reads the receipt: only a promote receipt of the route's own channel makes a group public", async () => {
  // The receipt shape the real-bucket rehearsal wrote for its two staging groups.
  const GROUP_A = "20261201T180552Z-51c3a18c7fe3";
  const GROUP_B = "20261202T025227Z-9dd6e0cfff4a";
  const receipt = (groupId, overrides = {}) => ({
    schema: "cityscroll.data_plane_group_receipt.v1", kind: "promote", status: "promoted", activated: true, resolution: "applied",
    group_name: "procurement", group_id: groupId, previous_group_id: null, channel: "staging", schema_major: 1,
    at: "2026-12-02T02:51:46.923Z", ...overrides,
  });
  const objects = new Map([
    [`receipts/procurement/${GROUP_A}-promoted-20261202T025146Z.json`, receipt(GROUP_A)],
    [`receipts/procurement/${GROUP_B}-promoted-20261202T025227Z.json`, receipt(GROUP_B)],
    [`channels/production.json`, { schema: "cityscroll.data_plane_channel.v1", channel: "production", datasets: {}, routes: {} }],
  ]);
  const bucket = {
    async get(key) {
      if (!objects.has(key)) return null;
      const value = objects.get(key);
      return { async json() { return value; }, async arrayBuffer() { return new TextEncoder().encode(JSON.stringify(value)).buffer; }, body: null };
    },
    async list({ prefix = "", limit = 1000 } = {}) {
      return { objects: [...objects.keys()].filter((key) => key.startsWith(prefix)).slice(0, limit).map((key) => ({ key })) };
    },
  };
  const env = { DATA_PLANE_ENABLED: "true", DATA_PLANE_GROUP_READS: "true", DATA_PLANE: bucket };
  for (const groupId of [GROUP_A, GROUP_B]) {
    const onProduction = await routeFetch(env, GROUP_PATH(groupId, "descriptor.json"));
    assert.equal(onProduction.status, 404, groupId);
    assert.equal((await onProduction.json()).error, "group_not_promoted");
    // The same receipt does make the group public on the channel it was written for.
    const onStaging = await routeFetch({ ...env, DATA_PLANE_CHANNEL: "staging" }, GROUP_PATH(groupId, "descriptor.json"));
    assert.equal((await onStaging.json()).error, "group_unavailable", "promoted there; the fixture bucket holds no descriptor");
  }
  // A receipt that is not a successful promotion, or is malformed, never counts.
  objects.set(`receipts/procurement/${GROUP_A}-promoted-20261202T030000Z.json`, receipt(GROUP_A, { channel: "production", status: "failed" }));
  objects.set(`receipts/procurement/${GROUP_B}-promoted-20261202T030000Z.json`, receipt(GROUP_B, { channel: "production", group_id: GROUP_A }));
  for (const groupId of [GROUP_A, GROUP_B]) {
    assert.equal((await routeFetch(env, GROUP_PATH(groupId, "descriptor.json"))).status, 404, groupId);
  }
  // A genuine production promotion receipt does.
  objects.set(`receipts/procurement/${GROUP_A}-promoted-20261202T031500Z.json`, receipt(GROUP_A, { channel: "production" }));
  assert.equal((await (await routeFetch(env, GROUP_PATH(GROUP_A, "descriptor.json"))).json()).error, "group_unavailable");
  assert.equal((await routeFetch(env, GROUP_PATH(GROUP_B, "descriptor.json"))).status, 404);
});

test("a tampered descriptor, a missing release and a missing object are never served as data", async () => {
  const s = scratch();
  try {
    const { storeDir, stagedA, stagedB } = await twoCohortStore(s.dir);
    const env = groupEnv(storeDir);
    const descriptorFile = path.join(storeDir, groupKeyFor("procurement", stagedB.group_id));
    const original = readFileSync(descriptorFile, "utf8");

    writeFileSync(descriptorFile, original.replace(/"schema_major": 1/, '"schema_major": 2'));
    const tampered = await routeFetch(groupEnv(storeDir), GROUP_PATH(stagedB.group_id, "descriptor.json"));
    assert.equal(tampered.status, 404);
    assert.equal((await tampered.json()).error, "group_unavailable");
    writeFileSync(descriptorFile, original);

    // An object that vanished after promotion answers 503, never an empty 200.
    const view = await (await routeFetch(env, GROUP_PATH(stagedB.group_id, "descriptor.json"))).json();
    const shard = view.members[1].files.find((f) => f.path === "shared_procurement_read_model/shard-000.json");
    rmSync(path.join(storeDir, `objects/${shard.sha256}`));
    const gone = await routeFetch(env, GROUP_PATH(stagedB.group_id, "shared_procurement_read_model/shard-000.json"));
    assert.equal(gone.status, 503);
    assert.equal((await gone.json()).error, "data_plane_object_missing");
    assert.ok(stagedA.group_id);
  } finally { s.done(); }
});

test("group reads are off by default and the release namespace never falls through to the static mirror", async () => {
  const s = scratch();
  try {
    const { storeDir, stagedB } = await twoCohortStore(s.dir);
    const off = await routeFetch(groupEnv(storeDir, { DATA_PLANE_GROUP_READS: undefined }), GROUP_PATH(stagedB.group_id, "descriptor.json"));
    assert.equal(off.status, 404);
    assert.equal((await off.json()).error, "group_reads_disabled");
    // Ordinary channel routes behave as before with group reads on or off.
    const channelRoute = await routeFetch(groupEnv(storeDir), "/data/money_award_links.json");
    assert.equal(channelRoute.status, 200);
    assert.equal(await handleDataPlaneRequest(new Request("https://api.cityscroll.org/data/unlisted.json"), groupEnv(storeDir)), null);
  } finally { s.done(); }
});

test("a release file cannot claim a route inside the reserved release namespace", () => {
  assert.throws(() => validateReleaseManifest({
    schema: RELEASE_SCHEMA,
    dataset_id: "intruder",
    release_id: "20261130T000000Z-aaaaaaaaaaaa",
    files: [{ served_path: "data/releases/procurement/head.json", sha256: "a".repeat(64), object_key: `objects/${"a".repeat(64)}`, bytes: 2 }],
  }), /reserved release namespace/);
  assert.equal(GROUP_SCHEMA, "cityscroll.data_plane_release_group.v1");
});

// ── the reader ──────────────────────────────────────────────────────────────

test("a request selects one group and keeps reading it when the channel flips between the manifest and the shard", async () => {
  const s = scratch();
  try {
    const { storeDir, stagedA, stagedB, promote, rollback } = await twoCohortStore(s.dir);
    const env = groupEnv(storeDir);
    const inner = createStoreTransport(storeDir, { channel: CHANNEL });
    let flipped = false;
    const requested = [];
    const transport = async (requestPath, options) => {
      requested.push(requestPath);
      const response = await inner(requestPath, options);
      if (!flipped && requestPath.endsWith("shared_procurement_read_model.json")) {
        flipped = true;
        await rollback(); // the channel now serves A while this request is mid-flight
      }
      return response;
    };
    const { group_id: groupId, value } = await withProcurementGroup({ transport, now: nowAt }, (group) => readProcurementObject(group, PROCUREMENT_ID));
    assert.equal(flipped, true);
    assert.equal(groupId, stagedB.group_id, "the head resolved once, at the start");
    assert.match(JSON.stringify(value.observations), /Fixture B specimen/);
    assert.equal(requested.filter((p) => p.endsWith("head.json")).length, 1);
    assert.ok(requested.slice(2).every((p) => p.includes(stagedB.group_id)), "every later read names the selected group");
    assert.equal((await (await routeFetch(env, "/data/releases/procurement/head.json")).json()).group_id, stagedA.group_id);
    await promote(stagedB.group_id);
  } finally { s.done(); }
});

test("a corrupt or missing shard moves the request to the whole previous group, never to a mix", async () => {
  const s = scratch();
  try {
    const { storeDir, stagedA, stagedB } = await twoCohortStore(s.dir);
    const transport = createStoreTransport(storeDir, { channel: CHANNEL });
    const view = await (await transport(GROUP_PATH(stagedB.group_id, "descriptor.json"))).json();
    const shard = view.members[1].files.find((f) => f.path === "shared_procurement_read_model/shard-000.json");

    // Same length, different bytes: the listed digest is what exposes it, so only a byte-verifying reader sees it.
    writeFileSync(path.join(storeDir, `objects/${shard.sha256}`), Buffer.alloc(shard.bytes, 0x20));
    const hydrated = await withProcurementGroup({ transport, now: nowAt, verifyBytes: true }, (group) => readProcurementObject(group, PROCUREMENT_ID));
    assert.equal(hydrated.group_id, stagedA.group_id);
    assert.match(JSON.stringify(hydrated.value.observations), /Fixture A specimen/);

    // Truncated: the declared length catches it on the request path too.
    writeFileSync(path.join(storeDir, `objects/${shard.sha256}`), "{");
    const truncated = await withProcurementGroup({ transport, now: nowAt }, (group) => readProcurementObject(group, PROCUREMENT_ID));
    assert.equal(truncated.group_id, stagedA.group_id);

    // Missing everywhere: an explicit failure, not an empty success.
    const viewA = await (await transport(GROUP_PATH(stagedA.group_id, "descriptor.json"))).json();
    const shardA = viewA.members[1].files.find((f) => f.path === "shared_procurement_read_model/shard-000.json");
    rmSync(path.join(storeDir, `objects/${shardA.sha256}`));
    await assert.rejects(
      withProcurementGroup({ transport, now: nowAt }, (group) => readProcurementObject(group, PROCUREMENT_ID)),
      (error) => error instanceof ProcurementGroupError && error.code === "no_eligible_group" && error.details.reasons.length === 2,
    );
  } finally { s.done(); }
});

test("a stale group and an unsupported schema are not eligible; an absent record is an honest not-found", async () => {
  const s = scratch();
  try {
    const { storeDir, stagedA, stagedB } = await twoCohortStore(s.dir);
    const transport = createStoreTransport(storeDir, { channel: CHANNEL });
    const farFuture = () => Date.parse("2027-02-01T00:00:00.000Z");
    await assert.rejects(
      withProcurementGroup({ transport, now: farFuture, maxAgeHours: { "shared-procurement-read-model": 36 } }, (group) => readProcurementObject(group, PROCUREMENT_ID)),
      (error) => error.code === "no_eligible_group" && /stale_group/.test(error.message),
    );
    // The same group inside its limit answers; an id the manifest does not know is simply absent.
    const absent = await withProcurementGroup({ transport, now: nowAt }, (group) => readProcurementObject(group, "procurement:contract:CTNOPE"));
    assert.equal(absent.value, null);
    assert.equal(absent.group_id, stagedB.group_id);

    const major2 = await resolveGroupCandidates({ transport, now: nowAt, supportedMajors: [2] });
    await assert.rejects(major2[0].open(), (error) => error.code === "incompatible_schema");
    assert.ok(stagedA.group_id);
  } finally { s.done(); }
});

test("a head that cannot be read leaves the caller its existing unavailable state", async () => {
  await assert.rejects(
    withProcurementGroup({ transport: async () => new Response("down", { status: 503 }), now: nowAt }, async () => "never"),
    (error) => error.code === "no_eligible_group",
  );
  await assert.rejects(
    withProcurementGroup({ transport: async () => { throw new Error("offline"); }, now: nowAt }, async () => "never"),
    (error) => error.code === "no_eligible_group",
  );
});

test("the reader's freshness limits equal the reviewed source policy the registry names", () => {
  const registry = JSON.parse(readFileSync(path.join(REPO, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
  for (const member of registry.release_groups.procurement.members) {
    const policy = readSourcePolicy(REPO, member.source_policy_id);
    assert.equal(PROCUREMENT_GROUP_MAX_AGE_HOURS[member.dataset_id], policy.hard_maximum_age_hours, member.dataset_id);
  }
});

test("the promoted history lists this channel's groups newest first and selects a matching cohort behind the head and its predecessor", async () => {
  const s = scratch();
  try {
    const storeDir = path.join(s.dir, "store");
    const store = createLocalObjectStore(storeDir);
    const locks = path.join(s.dir, "locks");
    const stageAndPromote = async (name, vintage, inputs, channel = CHANNEL) => {
      const root = path.join(s.dir, name);
      writeRun(root, { tag: name, vintage, linksVintage: vintage, sourceCohort: sourceCohortFromBytes(inputs) });
      const staged = await stageReleaseGroup({
        store, rootDir: root, registry: REGISTRY, groupName: "procurement", producerCommit: APP_COMMIT,
        runId: `fixture-${name}`, now: () => NOW, policyFor,
      });
      await promoteReleaseGroup({
        store, groupName: "procurement", groupId: staged.group_id, channel, lockDir: locks,
        now: () => NOW, appCommit: APP_COMMIT, writer: "test",
      });
      return { root, groupId: staged.group_id };
    };
    const matching = checkoutInputs("pinned");
    const oldMatch = await stageAndPromote("old-match", isoAt(-120), matching);
    const newMatch = await stageAndPromote("new-match", isoAt(-90), matching);
    const olderMismatch = await stageAndPromote("older-mismatch", isoAt(-70), checkoutInputs("later-a"));
    const headMismatch = await stageAndPromote("head-mismatch", isoAt(-50), checkoutInputs("later-b"));
    // A group promoted only on another channel is not part of this channel's history.
    const rehearsal = await stageAndPromote("rehearsal", isoAt(-80), matching, "staging-rehearsal");

    const env = groupEnv(storeDir);
    const historyResponse = await routeFetch(env, "/data/releases/procurement/history.json");
    assert.equal(historyResponse.status, 200);
    assert.match(historyResponse.headers.get("cache-control"), /no-store/);
    const history = await historyResponse.json();
    assert.equal(history.schema, "cityscroll.procurement_group_history.v1");
    assert.deepEqual(history.group_ids, [
      headMismatch.groupId, olderMismatch.groupId, newMatch.groupId, oldMatch.groupId,
    ]);
    assert.equal(history.group_ids.includes(rehearsal.groupId), false);

    const tree = path.join(s.dir, "checkout");
    mkdirSync(path.join(tree, "ops/first-class-refresh"), { recursive: true });
    mkdirSync(path.join(tree, "site/data"), { recursive: true });
    writeFileSync(path.join(tree, "ops/first-class-refresh/r2-data-plane-datasets.json"), JSON.stringify(REGISTRY));
    writeFileSync(path.join(tree, "site/data/source_contracts.json"), JSON.stringify({ first_class_artifacts: [POLICY] }));
    writeCheckoutInputs(tree, matching);
    const receipt = await hydrateProcurementRelease({
      sourceDir: tree,
      groupId: "head",
      transport: createStoreTransport(storeDir, { channel: CHANNEL }),
      sourceKind: "store",
      appCommit: APP_COMMIT,
      now: nowAt,
      policyFor: () => POLICY,
      matchCheckoutInputs: true,
    });
    assert.equal(receipt.group_id, newMatch.groupId, "the newest matching group, not the head or its predecessor");
    assert.equal(receipt.source.selection, "newest_group_matching_checkout_inputs");
    assert.deepEqual(
      readFileSync(path.join(tree, "site/data/shared_procurement_read_model.json")),
      readFileSync(path.join(newMatch.root, "site/data/shared_procurement_read_model.json")),
    );
    assert.equal(hydratedGroupReproducibility(tree).reproducible, true);
    assert.ok(oldMatch.groupId);
  } finally { s.done(); }
});

test("with no group matching the checkout inputs hydration reports a clean data condition and writes nothing", async () => {
  const s = scratch();
  try {
    const storeDir = path.join(s.dir, "store");
    const store = createLocalObjectStore(storeDir);
    const locks = path.join(s.dir, "locks");
    const root = path.join(s.dir, "group");
    writeRun(root, {
      tag: "later", vintage: isoAt(-50), linksVintage: isoAt(-50),
      sourceCohort: sourceCohortFromBytes(checkoutInputs("later")),
    });
    const staged = await stageReleaseGroup({
      store, rootDir: root, registry: REGISTRY, groupName: "procurement", producerCommit: APP_COMMIT,
      runId: "fixture-later", now: () => NOW, policyFor,
    });
    await promoteReleaseGroup({
      store, groupName: "procurement", groupId: staged.group_id, channel: CHANNEL, lockDir: locks,
      now: () => NOW, appCommit: APP_COMMIT, writer: "test",
    });
    const tree = path.join(s.dir, "checkout");
    mkdirSync(path.join(tree, "ops/first-class-refresh"), { recursive: true });
    mkdirSync(path.join(tree, "site/data"), { recursive: true });
    writeFileSync(path.join(tree, "ops/first-class-refresh/r2-data-plane-datasets.json"), JSON.stringify(REGISTRY));
    writeFileSync(path.join(tree, "site/data/source_contracts.json"), JSON.stringify({ first_class_artifacts: [POLICY] }));
    writeCheckoutInputs(tree, checkoutInputs("pinned"));
    const beforeSpine = readFileSync(path.join(tree, SPINE_SOURCE_PATH));
    const receiptPath = path.join(tree, ".artifacts/no-match.json");
    const run = spawnSync(process.execPath, [
      "tools/hydrate_procurement_release.mjs",
      "--source-dir", tree,
      "--store-dir", storeDir,
      "--channel", CHANNEL,
      "--group-id", "head",
      "--disposable-tree",
      "--match-checkout-inputs",
      "--receipt-out", receiptPath,
    ], { cwd: REPO, encoding: "utf8" });
    assert.equal(run.status, 3, run.stderr);
    assert.match(run.stderr, /procurement data condition \(no_matching_group\): no promoted procurement release group matches this checkout's pinned inputs/);
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    assert.equal(receipt.status, "data_condition");
    assert.equal(receipt.data_condition, "no_matching_group");
    assert.equal(readFileSync(path.join(tree, SPINE_SOURCE_PATH)).equals(beforeSpine), true);
  } finally { s.done(); }
});

// ── the live readers ────────────────────────────────────────────────────────

test("the Pages procurement document and the contracts API read the same published group, and a new group needs no deploy", async (t) => {
  const s = scratch();
  try {
    const { storeDir, stagedA, stagedB, rollback, promote } = await twoCohortStore(s.dir, { promoteB: false });
    const transport = createStoreTransport(storeDir, { channel: CHANNEL });
    const assetsServed = [];
    const pagesEnv = {
      PROCUREMENT_GROUP_READS: "true",
      PROCUREMENT_GROUP_TRANSPORT: transport,
      ASSETS: { async fetch(request) { assetsServed.push(new URL(request.url).pathname); return new Response("missing", { status: 404 }); } },
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error("unexpected network request"); };
    try {
      const page = async () => edgeWorker.fetch(new Request(`https://cityscroll.org/procurements/${encodeURIComponent(PROCUREMENT_ID)}/`), pagesEnv);

      const first = await page();
      assert.equal(first.status, 200);
      assert.equal(first.headers.get("x-procurement-data-group"), stagedA.group_id);
      assert.match(first.headers.get("cache-control"), /s-maxage=300/);
      assert.match(await first.text(), /Fixture A specimen/);

      // Promote a new compatible group: the very same code reads it on the next request.
      await promote(stagedB.group_id);
      const second = await page();
      assert.equal(second.headers.get("x-procurement-data-group"), stagedB.group_id);
      assert.match(await second.text(), /Fixture B specimen/);

      // The contracts API names the same group for the same moment.
      const apiEnv = groupEnv(storeDir, { PROCUREMENT_GROUP_READS: "true" });
      const projection = { schema: "cityscroll.analytical_projection.v1", generated_at: isoAt(-60), snapshot_date: isoAt(-60).slice(0, 10),
        population_definition: "fixture", source_population: { normalized_unique_contracts: 1, source_tag: "fixture" },
        rows: [{ prime_contract_id: "CT107120258801626", agency: "Agency A", prime_vendor: "Vendor", registration_fiscal_year: 2027, contract_amount_band: "$100,000–$999,999", current_registered_amount: 120000, original_registered_amount: 120000, city_record_match: "exact" }] };
      // The projection is a published file too, so the store answers for it; the site is never asked.
      const bucket = apiEnv.DATA_PLANE;
      const body = Buffer.from(JSON.stringify(projection));
      apiEnv.DATA_PLANE = { ...bucket, async get(key) {
        if (key === "objects/fixture-projection") return { body };
        const object = await bucket.get(key);
        if (key !== channelKeyFor(CHANNEL)) return object;
        const channel = await object.json();
        const routes = { ...channel.routes, "data/analytics_registered_contracts.json": { dataset_id: "analytics-registered-contracts", release_id: "fixture",
          object_key: "objects/fixture-projection", sha256: "a".repeat(64), bytes: body.length, content_type: "application/json" } };
        return { json: async () => ({ ...channel, routes }) };
      } };
      // An earlier test's list of files is kept for a minute.
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
      const api = await handleContractsAnalysis(new Request("https://api.cityscroll.org/contracts/analysis?group_by=agency&limit=5"), apiEnv);
      t.mock.timers.reset();
      assert.equal(api.status, 200);
      assert.equal(api.headers.get("x-procurement-data-group"), stagedB.group_id);
      const analysis = await api.json();
      assert.equal(JSON.stringify(analysis).includes(PROCUREMENT_ID), true, "the group's manifest resolved the contract to its canonical id");

      // Data rolls back with the app revision unchanged.
      await rollback();
      const rolledBack = await page();
      assert.equal(rolledBack.headers.get("x-procurement-data-group"), stagedA.group_id);
      assert.match(await rolledBack.text(), /Fixture A specimen/);
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.deepEqual(assetsServed, [], "no committed copy was consulted while a group answered");
  } finally { s.done(); }
});

test("with reads off, or no eligible group, the Pages route keeps its existing committed-copy behavior", async () => {
  const s = scratch();
  try {
    const { storeDir } = await twoCohortStore(s.dir);
    const shardPath = "shared_procurement_read_model/shard-000.json";
    const committedManifest = { schema: "cityscroll.shared_procurement_read_model.v1", generated_at: isoAt(-1200), sources: [], procurement_shard_by_id: { [PROCUREMENT_ID]: shardPath } };
    const committedShard = { rows: [parity.object], observations: parity.observations.map((o) => (o.source_system === "city_record" ? { ...o, snapshot: { ...o.snapshot, short_title: "Fixture committed specimen" } } : o)) };
    const assetsServed = [];
    const assets = { async fetch(request) {
      const pathname = new URL(request.url).pathname;
      assetsServed.push(pathname);
      if (pathname === "/data/shared_procurement_read_model.json") return new Response(JSON.stringify(committedManifest));
      if (pathname === `/data/${shardPath}`) return new Response(JSON.stringify(committedShard));
      return new Response("missing", { status: 404 });
    } };
    const url = `https://cityscroll.org/procurements/${encodeURIComponent(PROCUREMENT_ID)}/`;

    const off = await edgeWorker.fetch(new Request(url), { ASSETS: assets, PROCUREMENT_GROUP_TRANSPORT: createStoreTransport(storeDir, { channel: CHANNEL }) });
    assert.equal(off.headers.get("x-procurement-data-group"), null);
    assert.match(await off.text(), /Fixture committed specimen/);

    const down = await edgeWorker.fetch(new Request(url), { PROCUREMENT_GROUP_READS: "true", ASSETS: assets, PROCUREMENT_GROUP_TRANSPORT: async () => new Response("down", { status: 503 }) });
    assert.equal(down.status, 200);
    assert.equal(down.headers.get("x-procurement-data-group"), null);
    assert.match(await down.text(), /Fixture committed specimen/);
  } finally { s.done(); }
});

// ── the build hydrator ──────────────────────────────────────────────────────

function sourceTree(dir, name, { withTrackedCopy = true } = {}) {
  const root = path.join(dir, name);
  mkdirSync(path.join(root, "site/data"), { recursive: true });
  mkdirSync(path.join(root, "ops/first-class-refresh"), { recursive: true });
  writeFileSync(path.join(root, "ops/first-class-refresh/r2-data-plane-datasets.json"), JSON.stringify(REGISTRY));
  writeFileSync(path.join(root, "site/data/source_contracts.json"), JSON.stringify({ first_class_artifacts: [POLICY] }));
  if (withTrackedCopy) writeRun(root, { tag: "TRACKED", vintage: "2026-11-01T00:00:00.000Z", linksVintage: "2026-11-01T00:00:00.000Z" });
  return root;
}

const hydrate = (sourceDir, storeDir, groupId, extra = {}) => hydrateProcurementRelease({
  sourceDir,
  groupId,
  transport: createStoreTransport(storeDir, { channel: CHANNEL }),
  sourceKind: "store",
  appCommit: APP_COMMIT,
  now: nowAt,
  policyFor,
  ...extra,
});

test("a clean build hydrates one pinned group with publishers disabled, and two builds agree byte for byte", async () => {
  const s = scratch();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("a build must not contact a publisher or any network"); };
  try {
    const { storeDir, stagedA, stagedB } = await twoCohortStore(s.dir);
    const one = sourceTree(s.dir, "build-1", { withTrackedCopy: false });
    const two = sourceTree(s.dir, "build-2");

    const receiptOne = await hydrate(one, storeDir, stagedA.group_id);
    const receiptTwo = await hydrate(two, storeDir, stagedA.group_id);
    assert.deepEqual(receiptOne, receiptTwo, "one code commit and one group give one receipt");
    assert.equal(receiptOne.status, "hydrated");
    assert.equal(receiptOne.group_id, stagedA.group_id, "the named group, not the head");
    assert.equal(receiptOne.app_commit, APP_COMMIT);
    assert.equal(receiptOne.producer_commit, APP_COMMIT);
    assert.equal(receiptOne.derivation_hash, stagedA.derivation_hash);
    assert.equal(receiptOne.source.pinned, true);
    assert.equal(receiptOne.network.publisher_acquisition_requests, 0);
    assert.doesNotMatch(JSON.stringify(receiptOne), /internal-run-id/);
    for (const file of ["site/data/shared_procurement_read_model.json", "site/data/money_award_links.json", "site/data/shared_procurement_read_model/shard-000.json"]) {
      assert.deepEqual(readFileSync(path.join(one, file)), readFileSync(path.join(two, file)), file);
    }
    // The tracked fallback copy in the second tree was replaced, not merged.
    assert.doesNotMatch(readFileSync(path.join(two, "site/data/shared_procurement_read_model/shard-000.json"), "utf8"), /TRACKED/);
    assert.match(readFileSync(path.join(two, "site/data/shared_procurement_read_model/shard-000.json"), "utf8"), /Fixture A specimen/);

    // `head` resolves the active group once.
    const headReceipt = await hydrate(sourceTree(s.dir, "build-3", { withTrackedCopy: false }), storeDir, "head");
    assert.equal(headReceipt.group_id, stagedB.group_id);
    assert.equal(headReceipt.source.pinned, false);
    assert.notEqual(headReceipt.input_digest, receiptOne.input_digest);
  } finally {
    globalThis.fetch = originalFetch;
    s.done();
  }
});

test("hydration reports data conditions distinctly and leaves the tracked copy alone", async () => {
  const s = scratch();
  try {
    const { storeDir, stagedA, stagedB } = await twoCohortStore(s.dir, { promoteB: false });
    const tree = sourceTree(s.dir, "build");
    const before = readFileSync(path.join(tree, "site/data/shared_procurement_read_model/shard-000.json"));
    const condition = async (promise) => promise.then(() => null, (error) => (error instanceof DataConditionError ? error.condition : `unexpected: ${error}`));

    assert.equal(await condition(hydrate(tree, storeDir, stagedB.group_id)), "unreadable", "a staged-only group is not a promoted input");
    assert.equal(await condition(hydrate(tree, storeDir, "20261130T000000Z-000000000000")), "unreadable");
    assert.equal(await condition(hydrate(tree, storeDir, stagedA.group_id, { now: () => Date.parse("2027-03-01T00:00:00.000Z") })), "expired");
    assert.equal(await condition(hydrate(tree, storeDir, stagedA.group_id, {
      policyFor: () => ({ ...POLICY, vintage_fields: ["as_of"] }),
    })), "invalid_members");

    // A group file outside the registry's paths for its dataset is refused.
    const narrow = JSON.parse(JSON.stringify(REGISTRY));
    narrow.datasets[0].paths = ["site/data/shared_procurement_read_model.json"];
    writeFileSync(path.join(tree, "ops/first-class-refresh/r2-data-plane-datasets.json"), JSON.stringify(narrow));
    assert.equal(await condition(hydrate(tree, storeDir, stagedA.group_id)), "unregistered_path");
    writeFileSync(path.join(tree, "ops/first-class-refresh/r2-data-plane-datasets.json"), JSON.stringify(REGISTRY));

    // Same-length corruption is caught by the digest, which a build always verifies.
    const view = await (await createStoreTransport(storeDir, { channel: CHANNEL })(GROUP_PATH(stagedA.group_id, "descriptor.json"))).json();
    const shard = view.members[1].files.find((f) => f.path === "shared_procurement_read_model/shard-001.json");
    writeFileSync(path.join(storeDir, `objects/${shard.sha256}`), Buffer.alloc(shard.bytes, 0x20));
    assert.equal(await condition(hydrate(tree, storeDir, stagedA.group_id)), "corrupt");

    assert.deepEqual(readFileSync(path.join(tree, "site/data/shared_procurement_read_model/shard-000.json")), before, "no failed hydration touches the tree");
  } finally { s.done(); }
});

test("the hydrator CLI requires the disposable-tree acknowledgement and exits 3 for a data condition", async () => {
  const s = scratch();
  try {
    const { storeDir, stagedA } = await twoCohortStore(s.dir);
    const tree = sourceTree(s.dir, "build", { withTrackedCopy: false });
    const run = (args) => spawnSync(process.execPath, [path.join(REPO, "tools/hydrate_procurement_release.mjs"), ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const common = ["--store-dir", storeDir, "--channel", CHANNEL, "--source-dir", tree, "--app-commit", APP_COMMIT];

    const refused = run([...common, "--group-id", stagedA.group_id, "--now", isoAt(60)]);
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /--disposable-tree is required/);

    const ok = run([...common, "--group-id", stagedA.group_id, "--now", isoAt(60), "--disposable-tree"]);
    assert.equal(ok.status, 0, ok.stderr);
    const receipt = JSON.parse(readFileSync(path.join(tree, ".artifacts/procurement-release-input-receipt.json"), "utf8"));
    assert.equal(receipt.group_id, stagedA.group_id);
    assert.ok(readdirSync(path.join(tree, "site/data/shared_procurement_read_model")).length >= 2);

    const expired = run([...common, "--group-id", stagedA.group_id, "--now", "2027-06-01T00:00:00.000Z", "--disposable-tree"]);
    assert.equal(expired.status, 3);
    const conditionReceipt = JSON.parse(readFileSync(path.join(tree, ".artifacts/procurement-release-input-receipt.json"), "utf8"));
    assert.equal(conditionReceipt.status, "data_condition");
    assert.equal(conditionReceipt.data_condition, "expired");
    assert.equal(conditionReceipt.network.publisher_acquisition_requests, 0);
  } finally { s.done(); }
});

test("the channel document and group pointer stay what the publisher wrote", async () => {
  const s = scratch();
  try {
    const { store, stagedB } = await twoCohortStore(s.dir);
    const channel = await store.getJson(channelKeyFor(CHANNEL));
    assert.equal(channel.groups.procurement.group_id, stagedB.group_id);
  } finally { s.done(); }
});

test("modeled traces: a missing member falls back to the whole predecessor, and a valid no-record does not", async () => {
  const s = scratch();
  try {
    const { storeDir, stagedA, stagedB } = await twoCohortStore(s.dir);
    const inner = createStoreTransport(storeDir, { channel: CHANNEL });
    const requested = [];
    const transport = async (requestPath, options) => {
      requested.push(requestPath);
      return inner(requestPath, options);
    };

    // trace:no-record-final — the active group can answer, so an unknown id is final.
    const absent = await withProcurementGroup({ transport, now: nowAt }, (group) => readProcurementObject(group, "procurement:contract:CTNOPE"));
    assert.equal(absent.value, null);
    assert.equal(absent.group_id, stagedB.group_id);
    assert.equal(requested.some((entry) => entry.includes(stagedA.group_id)), false);

    // trace:missing-member-predecessor — one broken member moves the request to the whole previous group.
    requested.length = 0;
    const view = await (await inner(GROUP_PATH(stagedB.group_id, "descriptor.json"))).json();
    const shard = view.members.flatMap((member) => member.files).find((file) => file.path.endsWith("shard-000.json"));
    rmSync(path.join(storeDir, `objects/${shard.sha256}`));
    const fallback = await withProcurementGroup({ transport, now: nowAt }, (group) => readProcurementObject(group, PROCUREMENT_ID));
    assert.equal(fallback.group_id, stagedA.group_id);
    assert.match(JSON.stringify(fallback.value.observations), /Fixture A specimen/);
    assert.doesNotMatch(JSON.stringify(fallback.value), /Fixture B specimen/);
    const memberReads = requested.filter((entry) => entry.includes("/shared_procurement") || entry.endsWith("descriptor.json"));
    const serving = memberReads.filter((entry) => entry.includes(stagedA.group_id) || entry.includes(stagedB.group_id));
    assert.ok(serving.some((entry) => entry.includes(stagedB.group_id)), "the broken group is tried");
    assert.ok(serving.some((entry) => entry.includes(stagedA.group_id)), "the predecessor is read as a group");
    const afterSwitch = serving.slice(serving.findIndex((entry) => entry.includes(stagedA.group_id)));
    assert.ok(afterSwitch.every((entry) => entry.includes(stagedA.group_id)), "later reads stay on the predecessor");
  } finally { s.done(); }
});
