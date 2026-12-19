import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createChannelManifestLoader, handleDataPlaneRequest } from "../src/lib/data_plane_origin.mjs";
import {
  PROCUREMENT_DELIVERY_RECEIPT_SCHEMA,
  PRODUCTION_HEAD_SCHEMA,
  SERVED_PART_TARGETS,
  SERVED_PATH_TARGETS,
  productionProofKey,
} from "../src/lib/data_plane_production_head.mjs";
import { CHANNEL_SCHEMA } from "../src/lib/data_plane_manifest.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function makeBucket(entries) {
  const store = new Map(Object.entries(entries).map(([k, v]) => [k, Buffer.isBuffer(v) ? v : Buffer.from(v, "utf8")]));
  return {
    async get(key) {
      const bytes = store.get(key);
      if (!bytes) return null;
      return {
        body: bytes,
        async arrayBuffer() {
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        },
        async json() {
          return JSON.parse(bytes.toString("utf8"));
        },
      };
    },
  };
}

function buildCheckbookFixture() {
  const payload = Buffer.from(JSON.stringify({
    schema: "cityscroll.analytics_payments.v1",
    fact: "payment",
    generated_at: "2026-12-17T01:00:00.000Z",
    rows: [{ agency: "DOE", actual_payment_amount: 100 }],
  }));
  const payloadSha = sha256(payload);

  const manifest = Buffer.from(JSON.stringify({
    dataset_id: "contracts-payments",
    schema: "cityscroll.analytics_payments.v1",
    observed_at: "2026-12-17T01:00:00.000Z",
    inputs: [],
    file: { sha256: payloadSha, bytes: payload.length },
  }));
  const manifestSha = sha256(manifest);
  const releaseId = `20261217T010000Z-${manifestSha.slice(0, 12)}`;

  const descriptor = Buffer.from(JSON.stringify({
    group_name: "checkbook",
    group_id: "checkbook-20261217T010000Z-gen1",
    schema_major: 1,
    producer_commit: "a".repeat(40),
    members: [{
      dataset_id: "contracts-payments",
      observed_at: "2026-12-17T01:00:00.000Z",
      release_id: releaseId,
      manifest_sha256: manifestSha,
    }],
  }));
  const descriptorSha = sha256(descriptor);

  const head = Buffer.from(JSON.stringify({
    schema: PRODUCTION_HEAD_SCHEMA,
    namespace: "production",
    group_name: "checkbook",
    group_id: "checkbook-20261217T010000Z-gen1",
    version: 1,
    generation: 1,
    epoch: 2,
    writer: "dagster/procurement",
    holder: "worker-1",
    operation: "publish",
    base_generation: 0,
    producer_commit: "a".repeat(40),
    descriptor_sha256: descriptorSha,
    members: { "contracts-payments": releaseId },
    observed_at: { "contracts-payments": "2026-12-17T01:00:00.000Z" },
    objects: [
      { sha256: payloadSha, bytes: payload.length },
      { sha256: manifestSha, bytes: manifest.length },
      { sha256: descriptorSha, bytes: descriptor.length },
    ],
    previous: null,
  }));

  return { payload, payloadSha, manifest, manifestSha, descriptor, descriptorSha, releaseId, head };
}

test("falls back to incumbent channel manifest when production/heads/checkbook.json is absent", async () => {
  const incumbent = Buffer.from('{"incumbent":true}\n');
  const incumbentSha = sha256(incumbent);
  const env = {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_CHANNEL: "checkbook-fallback-test",
    DATA_PLANE: makeBucket({
      "channels/checkbook-fallback-test.json": JSON.stringify({
        schema: CHANNEL_SCHEMA,
        channel: "checkbook-fallback-test",
        routes: {
          "data/analytics_payments.json": {
            dataset_id: "analytics-payments",
            release_id: "incumbent-rel",
            object_key: `objects/${incumbentSha}`,
            sha256: incumbentSha,
            bytes: incumbent.length,
            content_type: "application/json; charset=utf-8",
          },
        },
      }),
      [`objects/${incumbentSha}`]: incumbent,
    }),
  };

  const res = await handleDataPlaneRequest(new Request("https://cityscroll.org/data/analytics_payments.json"), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-cityscroll-data-plane"), "r2");
  assert.equal(res.headers.get("etag"), `"${incumbentSha}"`);
  assert.equal(await res.text(), incumbent.toString("utf8"));
});

test("serves data/analytics_payments.json from production/heads/checkbook.json when present", async () => {
  const fx = buildCheckbookFixture();
  const env = {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_GROUP_READS: "true",
    DATA_PLANE_CHANNEL: "production",
    DATA_PLANE: makeBucket({
      "production/heads/checkbook.json": fx.head,
      [`production/objects/${fx.descriptorSha}`]: fx.descriptor,
      [`production/objects/${fx.manifestSha}`]: fx.manifest,
      [`production/objects/${fx.payloadSha}`]: fx.payload,
    }),
  };

  const getRes = await handleDataPlaneRequest(new Request("https://cityscroll.org/data/analytics_payments.json"), env);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get("x-cityscroll-data-plane"), "r2-group-head");
  assert.equal(getRes.headers.get("x-cityscroll-data-release"), `contracts-payments@${fx.releaseId}`);
  assert.equal(getRes.headers.get("x-cityscroll-group-generation"), "1");
  assert.equal(getRes.headers.get("x-cityscroll-group-epoch"), "2");
  assert.equal(getRes.headers.get("etag"), `"${fx.payloadSha}"`);
  assert.equal(getRes.headers.get("content-length"), String(fx.payload.length));
  assert.deepEqual(Buffer.from(await getRes.arrayBuffer()), fx.payload);

  const headRes = await handleDataPlaneRequest(
    new Request("https://cityscroll.org/data/analytics_payments.json", { method: "HEAD" }),
    env,
  );
  assert.equal(headRes.status, 200);
  assert.equal(await headRes.text(), "");

  const notModified = await handleDataPlaneRequest(
    new Request("https://cityscroll.org/data/analytics_payments.json", {
      headers: { "if-none-match": `"${fx.payloadSha}"` },
    }),
    env,
  );
  assert.equal(notModified.status, 304);
});

test("fails closed with 503 when a valid checkbook head points to missing descriptor or payload", async () => {
  const fx = buildCheckbookFixture();
  const env = {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_CHANNEL: "production",
    DATA_PLANE: makeBucket({
      "production/heads/checkbook.json": fx.head,
      [`production/objects/${fx.descriptorSha}`]: fx.descriptor,
      [`production/objects/${fx.manifestSha}`]: fx.manifest,
    }),
  };

  const res = await handleDataPlaneRequest(new Request("https://cityscroll.org/data/analytics_payments.json"), env);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal((await res.json()).error, "data_plane_object_missing");
});

test("exposes public checkbook head and head-referenced objects for independent readback", async () => {
  const fx = buildCheckbookFixture();
  const unreferencedSha = "f".repeat(64);
  const emptyEnv = {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_CHANNEL: "production",
    DATA_PLANE: makeBucket({}),
  };
  const missingHead = await handleDataPlaneRequest(
    new Request("https://cityscroll.org/data/releases/public/checkbook/head.json"),
    emptyEnv,
  );
  assert.equal(missingHead.status, 404);

  const env = {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_CHANNEL: "production",
    DATA_PLANE: makeBucket({
      "production/heads/checkbook.json": fx.head,
      [`production/objects/${fx.descriptorSha}`]: fx.descriptor,
      [`production/objects/${fx.manifestSha}`]: fx.manifest,
      [`production/objects/${fx.payloadSha}`]: fx.payload,
      [`production/objects/${unreferencedSha}`]: Buffer.from("secret-unpromoted"),
    }),
  };

  const headRes = await handleDataPlaneRequest(
    new Request("https://cityscroll.org/data/releases/public/checkbook/head.json"),
    env,
  );
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("cache-control"), "no-store");
  assert.deepEqual(Buffer.from(await headRes.arrayBuffer()), fx.head);

  const objRes = await handleDataPlaneRequest(
    new Request(`https://cityscroll.org/data/releases/public/checkbook/objects/${fx.payloadSha}`),
    env,
  );
  assert.equal(objRes.status, 200);
  assert.match(objRes.headers.get("cache-control"), /immutable/);
  assert.deepEqual(Buffer.from(await objRes.arrayBuffer()), fx.payload);

  const blockedObj = await handleDataPlaneRequest(
    new Request(`https://cityscroll.org/data/releases/public/checkbook/objects/${unreferencedSha}`),
    env,
  );
  assert.equal(blockedObj.status, 404);
  assert.equal((await blockedObj.json()).error, "object_not_in_head");
});

function buildLandFixture() {
  const defaults = Buffer.from(JSON.stringify({
    schema_version: 1,
    delivery_tier: "inline-at-build",
    generated_at: "2026-12-10T22:46:39.021Z",
    rows: [{ project_id: "2025K0001" }],
  }));
  const warehouse = Buffer.from(JSON.stringify({
    schema_version: 1,
    table_name: "zap_projects",
    materialized_at: "2026-12-18T12:00:00.000Z",
    rows: [{ project_id: "2025K0001" }],
  }));
  const catalog = Buffer.from(JSON.stringify({
    schema: "cityscroll.land_project_catalog.v1",
    project_count: 1,
    projects: [{ project_id: "2025K0001" }],
    materialized_at: "2026-12-18T12:00:00.000Z",
  }));

  const specs = [
    ["land-default", "cityscroll.land_default_ulurp.v1", "2026-12-10T22:46:39.021Z", defaults],
    ["zap-projects", "cityscroll.zap_projects_warehouse_lookup.v1", "2026-12-18T12:00:00.000Z", warehouse],
    ["land-project-catalog", "cityscroll.land_project_catalog.v1", "2026-12-18T12:00:00.000Z", catalog],
  ];

  const entries = {};
  const membersList = [];
  const membersMap = {};
  const observedMap = {};
  const objectsList = [];

  for (const [datasetId, schema, observedAt, payload] of specs) {
    const payloadSha = sha256(payload);
    const manifest = Buffer.from(JSON.stringify({
      dataset_id: datasetId,
      schema,
      observed_at: observedAt,
      inputs: [],
      file: { sha256: payloadSha, bytes: payload.length },
    }));
    const manifestSha = sha256(manifest);
    const releaseId = `${observedAt.replace(/[-:]/g, "").replace(".000Z", "Z")}-${manifestSha.slice(0, 12)}`;
    entries[`production/objects/${payloadSha}`] = payload;
    entries[`production/objects/${manifestSha}`] = manifest;
    objectsList.push({ sha256: payloadSha, bytes: payload.length });
    objectsList.push({ sha256: manifestSha, bytes: manifest.length });
    membersMap[datasetId] = releaseId;
    observedMap[datasetId] = observedAt;
    membersList.push({ dataset_id: datasetId, observed_at: observedAt, release_id: releaseId, manifest_sha256: manifestSha });
  }

  const descriptor = Buffer.from(JSON.stringify({
    group_name: "land_catalog",
    group_id: "land_catalog-20261218T120000Z-gen1",
    schema_major: 1,
    producer_commit: "b".repeat(40),
    members: membersList,
  }));
  const descriptorSha = sha256(descriptor);
  entries[`production/objects/${descriptorSha}`] = descriptor;
  objectsList.push({ sha256: descriptorSha, bytes: descriptor.length });

  const head = Buffer.from(JSON.stringify({
    schema: PRODUCTION_HEAD_SCHEMA,
    namespace: "production",
    group_name: "land_catalog",
    group_id: "land_catalog-20261218T120000Z-gen1",
    version: 1,
    generation: 1,
    epoch: 2,
    writer: "dagster/land",
    holder: "data-land",
    operation: "publish",
    base_generation: 0,
    producer_commit: "b".repeat(40),
    descriptor_sha256: descriptorSha,
    members: membersMap,
    observed_at: observedMap,
    objects: objectsList,
    previous: null,
  }));
  entries["production/heads/land_catalog.json"] = head;

  return { defaults, warehouse, catalog, head, membersMap, descriptorSha, entries };
}

test("falls back when production/heads/land_catalog.json is absent or incomplete and serves all 3 members when valid", async () => {
  const incumbentCatalog = Buffer.from('{"incumbent":"land-catalog"}\n');
  const incumbentSha = sha256(incumbentCatalog);
  const emptyEnv = {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_CHANNEL: "production",
    DATA_PLANE: makeBucket({
      "channels/production.json": JSON.stringify({
        schema: CHANNEL_SCHEMA,
        channel: "production",
        routes: {
          "data/land_project_catalog.json": {
            dataset_id: "land-project-catalog",
            release_id: "incumbent-land-rel",
            object_key: `objects/${incumbentSha}`,
            sha256: incumbentSha,
            bytes: incumbentCatalog.length,
            content_type: "application/json; charset=utf-8",
          },
        },
      }),
      [`objects/${incumbentSha}`]: incumbentCatalog,
    }),
  };

  const fallbackRes = await handleDataPlaneRequest(
    new Request("https://cityscroll.org/data/land_project_catalog.json"),
    emptyEnv,
  );
  assert.equal(fallbackRes.status, 200);
  assert.equal(fallbackRes.headers.get("x-cityscroll-data-plane"), "r2");

  const missingPublic = await handleDataPlaneRequest(
    new Request("https://cityscroll.org/data/releases/public/land_catalog/head.json"),
    emptyEnv,
  );
  assert.equal(missingPublic.status, 404);

  const fx = buildLandFixture();
  const env = {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_GROUP_READS: "true",
    DATA_PLANE_CHANNEL: "production",
    DATA_PLANE: makeBucket(fx.entries),
  };

  for (const [path, datasetId, expectedBytes] of [
    ["land_project_catalog.json", "land-project-catalog", fx.catalog],
    ["zap_projects_warehouse_lookup.json", "zap-projects", fx.warehouse],
    ["land_default_ulurp.json", "land-default", fx.defaults],
  ]) {
    const res = await handleDataPlaneRequest(new Request(`https://cityscroll.org/data/${path}`), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-cityscroll-data-plane"), "r2-group-head");
    assert.equal(res.headers.get("x-cityscroll-data-release"), `${datasetId}@${fx.membersMap[datasetId]}`);
    assert.equal(res.headers.get("x-cityscroll-group-generation"), "1");
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), expectedBytes);
  }

  const headRes = await handleDataPlaneRequest(
    new Request("https://cityscroll.org/data/releases/public/land_catalog/head.json"),
    env,
  );
  assert.equal(headRes.status, 200);
  assert.deepEqual(Buffer.from(await headRes.arrayBuffer()), fx.head);

  const objRes = await handleDataPlaneRequest(
    new Request(`https://cityscroll.org/data/releases/public/land_catalog/objects/${sha256(fx.catalog)}`),
    env,
  );
  assert.equal(objRes.status, 200);
  assert.deepEqual(Buffer.from(await objRes.arrayBuffer()), fx.catalog);
});

const PROCUREMENT_PATHS = Object.freeze({
  "contracts-award-links": "data/money_award_links.json",
  "contracts-procurement-rows": "data/shared_procurement_read_model.json",
});

const PROCUREMENT_MODEL_ID = "contracts-procurement-rows";
const PROCUREMENT_SHARD_DIR = "data/shared_procurement_read_model/";

/**
 * A procurement group as the fenced writer stages it: the read model's shards are
 * extra parts bound in that member's manifest, each stored once by digest.
 * `mutateModelManifest` rewrites the read model manifest before it is hashed.
 */
function buildProcurementFixture({ extraMembers = [], mutateModelManifest = null, withProof = true } = {}) {
  const shards = Object.fromEntries(["000", "001"].map((shardId) => [
    `shared_procurement_read_model/shard-${shardId}.json`,
    Buffer.from(JSON.stringify({
      schema: "cityscroll.shared_procurement_read_model_shard.v1",
      version: 1,
      shard_id: shardId,
      rows: [{ procurement_id: `fixture-procurement-${shardId}` }],
      observations: [],
    })),
  ]));
  const awardLinks = Buffer.from(JSON.stringify({
    schema: "cityscroll.money_award_links.v1",
    generated_at: "2026-12-18T12:00:00.000Z",
    links: [{ procurement_id: "fixture-procurement-1", contract_id: "fixture-contract-1" }],
  }));
  const readModel = Buffer.from(JSON.stringify({
    schema: "cityscroll.shared_procurement_read_model.v1",
    generated_at: "2026-12-18T12:00:00.000Z",
    row_count: 2,
    shards: Object.entries(shards).map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: sha256(bytes) })),
  }));

  const specs = [
    ["contracts-award-links", "cityscroll.money_award_links.v1", awardLinks],
    ["contracts-procurement-rows", "cityscroll.shared_procurement_read_model.v1", readModel],
    ...extraMembers.map((datasetId) => [
      datasetId,
      "cityscroll.fixture_member.v1",
      Buffer.from(JSON.stringify({ fixture_member: datasetId })),
    ]),
  ];

  const observedAt = "2026-12-18T12:00:00.000Z";
  const entries = {};
  const membersList = [];
  const membersMap = {};
  const observedMap = {};
  const objectsList = [];
  const payloads = {};

  for (const [datasetId, schema, payload] of specs) {
    const payloadSha = sha256(payload);
    const manifestDoc = {
      dataset_id: datasetId,
      schema,
      observed_at: observedAt,
      inputs: [],
      file: { sha256: payloadSha, bytes: payload.length },
    };
    if (datasetId === PROCUREMENT_MODEL_ID) {
      manifestDoc.parts = Object.entries(shards).map(([path, bytes]) => {
        const digest = sha256(bytes);
        entries[`production/objects/${digest}`] = bytes;
        objectsList.push({ sha256: digest, bytes: bytes.length });
        return { path, sha256: digest, bytes: bytes.length };
      });
      mutateModelManifest?.(manifestDoc);
    }
    const manifest = Buffer.from(JSON.stringify(manifestDoc));
    const manifestSha = sha256(manifest);
    const releaseId = `20261218T120000Z-${manifestSha.slice(0, 12)}`;
    entries[`production/objects/${payloadSha}`] = payload;
    entries[`production/objects/${manifestSha}`] = manifest;
    objectsList.push({ sha256: payloadSha, bytes: payload.length });
    objectsList.push({ sha256: manifestSha, bytes: manifest.length });
    membersMap[datasetId] = releaseId;
    observedMap[datasetId] = observedAt;
    membersList.push({ dataset_id: datasetId, observed_at: observedAt, release_id: releaseId, manifest_sha256: manifestSha });
    payloads[datasetId] = payload;
  }

  const descriptor = Buffer.from(JSON.stringify({
    group_name: "procurement",
    group_id: "procurement-20261218T120000Z-gen3",
    schema_major: 1,
    producer_commit: "c".repeat(40),
    members: membersList,
  }));
  const descriptorSha = sha256(descriptor);
  entries[`production/objects/${descriptorSha}`] = descriptor;
  objectsList.push({ sha256: descriptorSha, bytes: descriptor.length });

  const headDoc = {
    schema: PRODUCTION_HEAD_SCHEMA,
    namespace: "production",
    group_name: "procurement",
    group_id: "procurement-20261218T120000Z-gen3",
    version: 1,
    generation: 3,
    epoch: 2,
    writer: "dagster/procurement",
    holder: "data-procurement",
    operation: "publish",
    base_generation: 2,
    producer_commit: "c".repeat(40),
    descriptor_sha256: descriptorSha,
    members: membersMap,
    observed_at: observedMap,
    objects: objectsList,
    previous: null,
  };
  const head = Buffer.from(JSON.stringify(headDoc));
  entries["production/heads/procurement.json"] = head;

  const proofDoc = {
    schema: PROCUREMENT_DELIVERY_RECEIPT_SCHEMA,
    source: "installed",
    installed: true,
    observed_at: "2026-12-18T12:05:00.000Z",
    changed_at: "2026-12-18T11:00:00.000Z",
    group: "procurement",
    members: [
      "contracts-award-links",
      "contracts-procurement-query",
      "contracts-procurement-rows",
      "open-notice-document-listings",
      "open-procurement-documents",
    ],
    producer: "c".repeat(40),
    app: "b".repeat(40),
    epoch: headDoc.epoch,
    generation: headDoc.group_id,
    group_id: headDoc.group_id,
    vintage: observedAt,
    publication: descriptorSha,
    descriptor: descriptorSha,
    consumers: { App: "b".repeat(40), Product: "d".repeat(40) },
    fixture: false,
    merge: false,
    skipped: false,
    head: {
      generation: headDoc.generation,
      version: headDoc.version,
      epoch: headDoc.epoch,
      writer: headDoc.writer,
      producer_commit: headDoc.producer_commit,
      descriptor_sha256: headDoc.descriptor_sha256,
      previous_group_id: null,
    },
  };
  const proof = Buffer.from(JSON.stringify(proofDoc));
  if (withProof) entries[productionProofKey("production", "procurement")] = proof;

  return { payloads, shards, head, headDoc, proof, proofDoc, membersMap, descriptorSha, entries };
}

/**
 * The incumbent channel routes for both procurement documents and the read model's shards, as the
 * current writer publishes them. It carries one shard more than the fenced fixture binds.
 */
function buildProcurementIncumbent() {
  const bytes = {
    "data/money_award_links.json": Buffer.from('{"incumbent":"money-award-links"}\n'),
    "data/shared_procurement_read_model.json": Buffer.from('{"incumbent":"shared-procurement-read-model"}\n'),
  };
  const datasetIds = {
    "data/money_award_links.json": "money-award-links",
    "data/shared_procurement_read_model.json": "shared-procurement-read-model",
  };
  for (const shardId of ["000", "001", "002"]) {
    const path = `${PROCUREMENT_SHARD_DIR}shard-${shardId}.json`;
    bytes[path] = Buffer.from(`{"incumbent":"shard-${shardId}"}\n`);
    datasetIds[path] = "shared-procurement-read-model";
  }
  const routes = {};
  const entries = {};
  for (const [path, payload] of Object.entries(bytes)) {
    const digest = sha256(payload);
    routes[path] = {
      dataset_id: datasetIds[path],
      release_id: "incumbent-procurement-rel",
      object_key: `objects/${digest}`,
      sha256: digest,
      bytes: payload.length,
      content_type: "application/json; charset=utf-8",
    };
    entries[`objects/${digest}`] = payload;
  }
  entries["channels/production.json"] = JSON.stringify({ schema: CHANNEL_SCHEMA, channel: "production", routes });
  return { bytes, datasetIds, entries };
}

function procurementEnv(entries) {
  return {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_GROUP_READS: "true",
    DATA_PLANE_CHANNEL: "production",
    DATA_PLANE: makeBucket(entries),
  };
}

async function assertServesProcurementIncumbent(env, incumbent, label) {
  // The default channel loader memoizes one manifest per isolate, so each read here resolves the channel itself.
  const loadChannel = createChannelManifestLoader({ ttlMs: 0 });
  for (const [path, payload] of Object.entries(incumbent.bytes)) {
    const res = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${path}`), env, { loadChannel });
    assert.equal(res.status, 200, `${label}: ${path}`);
    assert.equal(res.headers.get("x-cityscroll-data-plane"), "r2", `${label}: ${path}`);
    assert.equal(
      res.headers.get("x-cityscroll-data-release"),
      `${incumbent.datasetIds[path]}@incumbent-procurement-rel`,
      `${label}: ${path}`,
    );
    assert.equal(res.headers.get("x-cityscroll-group-generation"), null, `${label}: ${path}`);
    assert.equal(res.headers.get("etag"), `"${sha256(payload)}"`, `${label}: ${path}`);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), payload, `${label}: ${path}`);
  }
}

test("procurement documents and shards keep the incumbent channel route while production/heads/procurement.json is absent", async () => {
  const incumbent = buildProcurementIncumbent();
  const env = procurementEnv(incumbent.entries);

  const shardPaths = Object.keys(incumbent.bytes).filter((path) => path.startsWith(PROCUREMENT_SHARD_DIR));
  assert.equal(shardPaths.length, 3);
  await assertServesProcurementIncumbent(env, incumbent, "no head");

  const missingPublic = await handleDataPlaneRequest(
    new Request("https://cityscroll.org/data/releases/public/procurement/head.json"),
    env,
  );
  assert.equal(missingPublic.status, 404);
  assert.equal((await missingPublic.json()).error, "no_active_group");
});

test("procurement head keeps the incumbent route until its stored delivery receipt names it", async () => {
  const incumbent = buildProcurementIncumbent();
  const fx = buildProcurementFixture({ withProof: false });
  const proofKey = productionProofKey("production", "procurement");
  assert.equal(fx.entries[proofKey], undefined);

  const noProofEnv = procurementEnv({ ...incumbent.entries, ...fx.entries });
  await assertServesProcurementIncumbent(noProofEnv, incumbent, "head without proof");
  const publicHead = await handleDataPlaneRequest(
    new Request("https://cityscroll.org/data/releases/public/procurement/head.json"),
    noProofEnv,
  );
  assert.equal(publicHead.status, 200);
  assert.deepEqual(Buffer.from(await publicHead.arrayBuffer()), fx.head);

  const proofDoc = fx.proofDoc;
  const moved = { ...proofDoc, generation: "20261218T110000Z-000000000000", group_id: "20261218T110000Z-000000000000" };
  const mismatches = {
    "wrong schema": { ...proofDoc, schema: "cityscroll.procurement_delivery_proof.v1" },
    "not installed": { ...proofDoc, source: "shadow", installed: false },
    "fixture receipt": { ...proofDoc, fixture: true },
    "merge receipt": { ...proofDoc, merge: true },
    "skipped receipt": { ...proofDoc, skipped: true },
    "another group": { ...proofDoc, group: "checkbook" },
    "another generation": moved,
    "another producer": { ...proofDoc, producer: "d".repeat(40) },
    "producer equals app": { ...proofDoc, producer: proofDoc.app },
    "another descriptor": { ...proofDoc, descriptor: "e".repeat(64) },
    "another publication": { ...proofDoc, publication: "e".repeat(64) },
    "epoch above the head": { ...proofDoc, epoch: proofDoc.epoch + 1 },
    "missing required member": { ...proofDoc, members: proofDoc.members.filter((id) => id !== "contracts-award-links") },
    unreadable: Buffer.from("{not-json"),
  };
  for (const [label, proof] of Object.entries(mismatches)) {
    const bytes = Buffer.isBuffer(proof) ? proof : Buffer.from(JSON.stringify(proof));
    const env = procurementEnv({ ...incumbent.entries, ...fx.entries, [proofKey]: bytes });
    await assertServesProcurementIncumbent(env, incumbent, label);
  }

  const provedEnv = procurementEnv({ ...incumbent.entries, ...fx.entries, [proofKey]: fx.proof });
  for (const [datasetId, path] of Object.entries(PROCUREMENT_PATHS)) {
    const res = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${path}`), provedEnv);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get("x-cityscroll-data-plane"), "r2-group-head", path);
    assert.equal(res.headers.get("x-cityscroll-data-release"), `${datasetId}@${fx.membersMap[datasetId]}`, path);
    assert.equal(res.headers.get("x-cityscroll-group-generation"), "3", path);
    assert.equal(res.headers.get("x-cityscroll-group-epoch"), "2", path);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), fx.payloads[datasetId], path);
  }
});

test("procurement documents serve from a verified production/heads/procurement.json and match the origin by SHA-256", async () => {
  const incumbent = buildProcurementIncumbent();
  // The head may carry the rest of the procurement closure; the Worker requires only the members it serves.
  const fx = buildProcurementFixture({ extraMembers: ["contracts-procurement-query"] });
  const env = procurementEnv({ ...incumbent.entries, ...fx.entries });

  const headRes = await handleDataPlaneRequest(
    new Request("https://cityscroll.org/data/releases/public/procurement/head.json"),
    env,
  );
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("cache-control"), "no-store");
  const originHeadBytes = Buffer.from(await headRes.arrayBuffer());
  assert.deepEqual(originHeadBytes, fx.head);
  const originHead = JSON.parse(originHeadBytes.toString("utf8"));

  for (const [datasetId, path] of Object.entries(PROCUREMENT_PATHS)) {
    const expected = fx.payloads[datasetId];
    const expectedSha = sha256(expected);
    const res = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${path}`), env);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get("x-cityscroll-data-plane"), "r2-group-head", path);
    assert.equal(res.headers.get("x-cityscroll-data-release"), `${datasetId}@${fx.membersMap[datasetId]}`, path);
    assert.equal(res.headers.get("x-cityscroll-group-generation"), "3", path);
    assert.equal(res.headers.get("x-cityscroll-group-epoch"), "2", path);
    assert.equal(res.headers.get("etag"), `"${expectedSha}"`, path);
    assert.equal(res.headers.get("content-length"), String(expected.length), path);
    const served = Buffer.from(await res.arrayBuffer());
    assert.equal(sha256(served), expectedSha, path);
    assert.notDeepEqual(served, incumbent.bytes[path], path);

    // Independent readback: the same digest is listed by the public head and its object matches the served bytes.
    assert.ok(originHead.objects.some((item) => item.sha256 === expectedSha), path);
    const objRes = await handleDataPlaneRequest(
      new Request(`https://cityscroll.org/data/releases/public/procurement/objects/${expectedSha}`),
      env,
    );
    assert.equal(objRes.status, 200, path);
    assert.match(objRes.headers.get("cache-control"), /immutable/);
    assert.equal(sha256(Buffer.from(await objRes.arrayBuffer())), sha256(served), path);

    const headMethod = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${path}`, { method: "HEAD" }), env);
    assert.equal(headMethod.status, 200, path);
    assert.equal(headMethod.headers.get("x-cityscroll-data-plane"), "r2-group-head", path);
    assert.equal(await headMethod.text(), "");

    const notModified = await handleDataPlaneRequest(
      new Request(`https://cityscroll.org/${path}`, { headers: { "if-none-match": `"${expectedSha}"` } }),
      env,
    );
    assert.equal(notModified.status, 304, path);
  }

  // An incumbent object the head does not list is not readable through the procurement readback route.
  const incumbentSha = sha256(incumbent.bytes["data/money_award_links.json"]);
  const blocked = await handleDataPlaneRequest(
    new Request(`https://cityscroll.org/data/releases/public/procurement/objects/${incumbentSha}`),
    env,
  );
  assert.equal(blocked.status, 404);
  assert.equal((await blocked.json()).error, "object_not_in_head");

});

test("every read-model shard serves from a verified procurement head and matches the member's parts by SHA-256", async () => {
  const incumbent = buildProcurementIncumbent();
  const fx = buildProcurementFixture({ extraMembers: ["contracts-procurement-query"] });
  const env = procurementEnv({ ...incumbent.entries, ...fx.entries });
  const readback = async (digest) => {
    const res = await handleDataPlaneRequest(
      new Request(`https://cityscroll.org/data/releases/public/procurement/objects/${digest}`),
      env,
    );
    assert.equal(res.status, 200, digest);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(sha256(bytes), digest);
    return bytes;
  };

  // Walk the origin the way an independent reader does: head, descriptor, then the read model's manifest.
  const originHead = JSON.parse(Buffer.from(await (await handleDataPlaneRequest(
    new Request("https://cityscroll.org/data/releases/public/procurement/head.json"),
    env,
  )).arrayBuffer()).toString("utf8"));
  const descriptor = JSON.parse((await readback(originHead.descriptor_sha256)).toString("utf8"));
  const member = descriptor.members.find((row) => row.dataset_id === PROCUREMENT_MODEL_ID);
  assert.equal(member.release_id, originHead.members[PROCUREMENT_MODEL_ID]);
  const manifest = JSON.parse((await readback(member.manifest_sha256)).toString("utf8"));

  // The index the head serves and the parts its manifest binds name the same shards.
  const index = JSON.parse(await (await handleDataPlaneRequest(
    new Request("https://cityscroll.org/data/shared_procurement_read_model.json"),
    env,
  )).text());
  assert.deepEqual(index.shards.map((shard) => shard.path).sort(), manifest.parts.map((part) => part.path).sort());
  assert.equal(manifest.parts.length, Object.keys(fx.shards).length);
  assert.ok(manifest.parts.length >= 2);

  for (const part of manifest.parts) {
    const path = `data/${part.path}`;
    assert.ok(path.startsWith(PROCUREMENT_SHARD_DIR), path);
    const res = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${path}`), env);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get("x-cityscroll-data-plane"), "r2-group-head", path);
    assert.equal(
      res.headers.get("x-cityscroll-data-release"),
      `${PROCUREMENT_MODEL_ID}@${fx.membersMap[PROCUREMENT_MODEL_ID]}`,
      path,
    );
    assert.equal(res.headers.get("x-cityscroll-group-generation"), "3", path);
    assert.equal(res.headers.get("x-cityscroll-group-epoch"), "2", path);
    assert.equal(res.headers.get("etag"), `"${part.sha256}"`, path);
    assert.equal(res.headers.get("content-length"), String(part.bytes), path);
    const served = Buffer.from(await res.arrayBuffer());
    assert.equal(sha256(served), part.sha256, path);
    assert.deepEqual(served, fx.shards[part.path], path);
    assert.notDeepEqual(served, incumbent.bytes[path], path);

    // The same digest is listed by the public head and its object matches the served bytes.
    assert.ok(originHead.objects.some((item) => item.sha256 === part.sha256), path);
    assert.deepEqual(await readback(part.sha256), served, path);

    const headMethod = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${path}`, { method: "HEAD" }), env);
    assert.equal(headMethod.status, 200, path);
    assert.equal(headMethod.headers.get("x-cityscroll-data-plane"), "r2-group-head", path);
    assert.equal(headMethod.headers.get("etag"), `"${part.sha256}"`, path);
    assert.equal(await headMethod.text(), "");

    const notModified = await handleDataPlaneRequest(
      new Request(`https://cityscroll.org/${path}`, { headers: { "if-none-match": `"${part.sha256}"` } }),
      env,
    );
    assert.equal(notModified.status, 304, path);
  }
});

test("a shard path the verified procurement head does not bind is not answered from the channel", async () => {
  const incumbent = buildProcurementIncumbent();
  const stalePath = `${PROCUREMENT_SHARD_DIR}shard-002.json`;
  assert.ok(incumbent.bytes[stalePath], "the incumbent channel still routes the shard the head dropped");

  const unbound = {
    "the head binds fewer shards": buildProcurementFixture(),
    "the manifest binds no parts": buildProcurementFixture({ mutateModelManifest: (doc) => { delete doc.parts; } }),
    "the manifest binds an empty list": buildProcurementFixture({ mutateModelManifest: (doc) => { doc.parts = []; } }),
  };
  for (const [label, fx] of Object.entries(unbound)) {
    const env = procurementEnv({ ...incumbent.entries, ...fx.entries });
    const res = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${stalePath}`), env);
    assert.equal(res.status, 404, label);
    assert.equal(res.headers.get("cache-control"), "no-store", label);
    assert.equal(res.headers.get("x-cityscroll-data-plane"), null, label);
    const body = await res.json();
    assert.equal(body.error, "data_plane_part_not_in_head", label);
    assert.equal(body.group, "procurement", label);
    assert.equal(body.generation, 3, label);
  }

  // Only the shard directory is claimed: a sibling path keeps its own route resolution.
  const env = procurementEnv({ ...incumbent.entries, ...unbound["the head binds fewer shards"].entries });
  for (const sibling of ["data/shared_procurement_read_model_other.json", "data/shared_procurement_read_modelx/shard-000.json"]) {
    assert.equal(await handleDataPlaneRequest(new Request(`https://cityscroll.org/${sibling}`), env), null, sibling);
  }
});

test("procurement documents and shards fall back to the incumbent channel route when the head cannot be verified", async () => {
  const incumbent = buildProcurementIncumbent();
  const fx = buildProcurementFixture();
  const withHead = (mutate) => {
    const doc = structuredClone(fx.headDoc);
    mutate(doc);
    return Buffer.from(JSON.stringify(doc));
  };

  const unverifiable = {
    "not JSON": Buffer.from("{not-json"),
    "invalid UTF-8": Buffer.from([0x7b, 0xff, 0xfe, 0x7d]),
    "JSON array": Buffer.from("[]"),
    "wrong schema": withHead((doc) => { doc.schema = "cityscroll.procurement_group_head.v1"; }),
    "wrong namespace": withHead((doc) => { doc.namespace = "staging"; }),
    "another group's head": withHead((doc) => { doc.group_name = "checkbook"; }),
    "missing group id": withHead((doc) => { doc.group_id = ""; }),
    "malformed descriptor digest": withHead((doc) => { doc.descriptor_sha256 = "not-a-digest"; }),
    "generation zero": withHead((doc) => { doc.generation = 0; }),
    "epoch zero": withHead((doc) => { doc.epoch = 0; }),
    "no members": withHead((doc) => { delete doc.members; }),
    "award links member absent": withHead((doc) => { delete doc.members["contracts-award-links"]; }),
    "read model member absent": withHead((doc) => { delete doc.members["contracts-procurement-rows"]; }),
    "empty member release": withHead((doc) => { doc.members["contracts-procurement-rows"] = ""; }),
  };

  for (const [label, headBytes] of Object.entries(unverifiable)) {
    const env = procurementEnv({
      ...incumbent.entries,
      ...fx.entries,
      "production/heads/procurement.json": headBytes,
    });
    // Both documents and every shard fall back together: a head missing one member never serves the
    // other, or a shard, from the head.
    await assertServesProcurementIncumbent(env, incumbent, label);
  }
});

test("a verified procurement head naming a missing object fails closed instead of mixing generations", async () => {
  const incumbent = buildProcurementIncumbent();
  const fx = buildProcurementFixture();
  const readModelSha = sha256(fx.payloads["contracts-procurement-rows"]);
  const entries = { ...incumbent.entries, ...fx.entries };
  delete entries[`production/objects/${readModelSha}`];
  const env = procurementEnv(entries);

  const missing = await handleDataPlaneRequest(
    new Request("https://cityscroll.org/data/shared_procurement_read_model.json"),
    env,
  );
  assert.equal(missing.status, 503);
  assert.equal(missing.headers.get("cache-control"), "no-store");
  assert.equal(missing.headers.get("x-cityscroll-data-plane"), null);
  const body = await missing.json();
  assert.equal(body.error, "data_plane_object_missing");
  assert.equal(body.group, "procurement");

  const intact = await handleDataPlaneRequest(new Request("https://cityscroll.org/data/money_award_links.json"), env);
  assert.equal(intact.status, 200);
  assert.equal(intact.headers.get("x-cityscroll-data-plane"), "r2-group-head");
});

test("a verified procurement head naming a missing shard part answers 503 no-store instead of the channel shard", async () => {
  const incumbent = buildProcurementIncumbent();
  const fx = buildProcurementFixture();
  const [missingPart, intactPart] = Object.keys(fx.shards);
  const entries = { ...incumbent.entries, ...fx.entries };
  delete entries[`production/objects/${sha256(fx.shards[missingPart])}`];
  const env = procurementEnv(entries);

  const missing = await handleDataPlaneRequest(new Request(`https://cityscroll.org/data/${missingPart}`), env);
  assert.equal(missing.status, 503);
  assert.equal(missing.headers.get("cache-control"), "no-store");
  assert.equal(missing.headers.get("x-cityscroll-data-plane"), null);
  const body = await missing.json();
  assert.equal(body.error, "data_plane_object_missing");
  assert.equal(body.group, "procurement");
  assert.equal(body.served_path, `data/${missingPart}`);
  assert.notEqual(JSON.stringify(body), incumbent.bytes[`data/${missingPart}`].toString("utf8"));

  // The rest of the generation is still served from the head.
  for (const path of [`data/${intactPart}`, "data/shared_procurement_read_model.json"]) {
    const intact = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${path}`), env);
    assert.equal(intact.status, 200, path);
    assert.equal(intact.headers.get("x-cityscroll-data-plane"), "r2-group-head", path);
  }
});

test("a verified procurement head whose shard binding cannot be read answers 503 no-store", async () => {
  const incumbent = buildProcurementIncumbent();
  const shardPath = "shared_procurement_read_model/shard-000.json";
  const withManifest = (mutateModelManifest) => ({
    ...incumbent.entries,
    ...buildProcurementFixture({ mutateModelManifest }).entries,
  });
  const intact = buildProcurementFixture();
  const withoutObject = (digest) => {
    const entries = { ...incumbent.entries, ...intact.entries };
    assert.ok(entries[`production/objects/${digest}`]);
    delete entries[`production/objects/${digest}`];
    return entries;
  };
  const intactDescriptor = JSON.parse(intact.entries[`production/objects/${intact.descriptorSha}`].toString("utf8"));
  const modelManifestSha = intactDescriptor.members.find((row) => row.dataset_id === PROCUREMENT_MODEL_ID).manifest_sha256;

  const broken = {
    "parts is not a list": withManifest((doc) => { doc.parts = { [shardPath]: doc.parts[0] }; }),
    "part digest is malformed": withManifest((doc) => { doc.parts[0].sha256 = "not-a-digest"; }),
    "part size is missing": withManifest((doc) => { delete doc.parts[0].bytes; }),
    "part size is negative": withManifest((doc) => { doc.parts[0].bytes = -1; }),
    "one path is bound twice": withManifest((doc) => { doc.parts.push({ ...doc.parts[1], path: shardPath }); }),
    "manifest names another dataset": withManifest((doc) => { doc.dataset_id = "contracts-award-links"; }),
    "descriptor object is absent": withoutObject(intact.descriptorSha),
    "member manifest object is absent": withoutObject(modelManifestSha),
  };

  for (const [label, entries] of Object.entries(broken)) {
    const res = await handleDataPlaneRequest(
      new Request(`https://cityscroll.org/data/${shardPath}`),
      procurementEnv(entries),
    );
    assert.equal(res.status, 503, label);
    assert.equal(res.headers.get("cache-control"), "no-store", label);
    assert.equal(res.headers.get("x-cityscroll-data-plane"), null, label);
    assert.equal((await res.json()).error, "data_plane_object_missing", label);
  }
});

const COHORT_GROUPS = ["meetings", "entity_geo", "land_use", "civic", "procurement_catalog"];

function buildCohortFixture(group, { dropMember = null, mutateManifestParts = null } = {}) {
  const paths = Object.entries(SERVED_PATH_TARGETS).filter(([, t]) => t.group === group);
  const partPrefixes = SERVED_PART_TARGETS.filter((p) => p.group === group);
  const entries = {};
  const payloads = {};
  const partPayloads = {};
  const objectsList = [];
  const membersList = [];
  const membersMap = {};
  const observedMap = {};

  for (const [servedPath, { datasetId }] of paths) {
    const payload = Buffer.from(JSON.stringify({ dataset: datasetId, group }));
    const payloadSha = sha256(payload);
    payloads[servedPath] = payload;
    entries[`production/objects/${payloadSha}`] = payload;
    objectsList.push({ sha256: payloadSha, bytes: payload.length });

    const manifestDoc = {
      dataset_id: datasetId,
      schema: `cityscroll.${datasetId.replace(/-/g, "_")}.v1`,
      observed_at: "2026-12-18T12:00:00.000Z",
      inputs: [],
      file: { sha256: payloadSha, bytes: payload.length },
    };
    const partTarget = partPrefixes.find((p) => p.datasetId === datasetId);
    if (partTarget) {
      const partRel = `${partTarget.prefix.slice("data/".length)}shard-000.json`;
      const partBytes = Buffer.from(JSON.stringify({ shard: "000", dataset: datasetId }));
      const partSha = sha256(partBytes);
      partPayloads[`data/${partRel}`] = partBytes;
      entries[`production/objects/${partSha}`] = partBytes;
      objectsList.push({ sha256: partSha, bytes: partBytes.length });
      manifestDoc.parts = [{ path: partRel, sha256: partSha, bytes: partBytes.length }];
      mutateManifestParts?.(manifestDoc, datasetId);
    }

    const manifest = Buffer.from(JSON.stringify(manifestDoc));
    const manifestSha = sha256(manifest);
    const releaseId = `20261218T120000Z-${manifestSha.slice(0, 12)}`;
    entries[`production/objects/${manifestSha}`] = manifest;
    objectsList.push({ sha256: manifestSha, bytes: manifest.length });

    if (datasetId !== dropMember) {
      membersList.push({ dataset_id: datasetId, release_id: releaseId, manifest_sha256: manifestSha, observed_at: manifestDoc.observed_at });
      membersMap[datasetId] = releaseId;
      observedMap[datasetId] = manifestDoc.observed_at;
    }
  }

  const descriptor = Buffer.from(JSON.stringify({
    group_name: group,
    group_id: `20261218T120000Z-${group}`,
    schema_major: 1,
    producer_commit: "a".repeat(40),
    members: membersList,
  }));
  const descriptorSha = sha256(descriptor);
  entries[`production/objects/${descriptorSha}`] = descriptor;

  const headDoc = {
    schema: PRODUCTION_HEAD_SCHEMA,
    namespace: "production",
    group_name: group,
    group_id: `20261218T120000Z-${group}`,
    generation: 1,
    epoch: 2,
    descriptor_sha256: descriptorSha,
    members: membersMap,
    observed_at: observedMap,
    objects: objectsList,
  };
  const head = Buffer.from(JSON.stringify(headDoc));
  entries[`production/heads/${group}.json`] = head;

  return { entries, payloads, partPayloads, head, membersMap, paths, partPrefixes };
}

test("all five remaining cohort groups serve top-level documents, bound companion parts, and public readback routes", async () => {
  let totalPaths = 0;
  let totalParts = 0;
  for (const group of COHORT_GROUPS) {
    const fx = buildCohortFixture(group);
    totalPaths += fx.paths.length;
    totalParts += fx.partPrefixes.length;

    const routes = {};
    const incumbentEntries = {};
    for (const [servedPath] of fx.paths) {
      const inc = Buffer.from(JSON.stringify({ incumbent: servedPath }));
      const digest = sha256(inc);
      incumbentEntries[`objects/${digest}`] = inc;
      routes[servedPath] = { dataset_id: "incumbent", release_id: "inc", object_key: `objects/${digest}`, sha256: digest, bytes: inc.length, content_type: "application/json; charset=utf-8" };
    }
    incumbentEntries["channels/production.json"] = JSON.stringify({ schema: CHANNEL_SCHEMA, channel: "production", routes });

    // 1. Absent head falls back to incumbent channel.
    const absentEnv = procurementEnv(incumbentEntries);
    const loadChannel = createChannelManifestLoader({ ttlMs: 0 });
    const firstPath = fx.paths[0][0];
    const fallbackRes = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${firstPath}`), absentEnv, { loadChannel });
    assert.equal(fallbackRes.headers.get("x-cityscroll-data-plane"), "r2", group);
    const absentPublic = await handleDataPlaneRequest(new Request(`https://cityscroll.org/data/releases/public/${group}/head.json`), absentEnv);
    assert.equal(absentPublic.status, 404, group);

    // 2. Partial head missing one required member falls back to incumbent.
    const partialFx = buildCohortFixture(group, { dropMember: fx.paths[0][1].datasetId });
    const partialRes = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${firstPath}`), procurementEnv({ ...incumbentEntries, ...partialFx.entries }), { loadChannel });
    assert.equal(partialRes.headers.get("x-cityscroll-data-plane"), "r2", `partial ${group}`);

    // 3. Verified head serves every primary file, companion part, and public readback object.
    const env = procurementEnv({ ...incumbentEntries, ...fx.entries });
    const pubHead = await handleDataPlaneRequest(new Request(`https://cityscroll.org/data/releases/public/${group}/head.json`), env);
    assert.equal(pubHead.status, 200, group);
    assert.deepEqual(Buffer.from(await pubHead.arrayBuffer()), fx.head, group);

    for (const [servedPath, expected] of Object.entries(fx.payloads)) {
      const res = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${servedPath}`), env);
      assert.equal(res.status, 200, `${group}:${servedPath}`);
      assert.equal(res.headers.get("x-cityscroll-data-plane"), "r2-group-head", `${group}:${servedPath}`);
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), expected, `${group}:${servedPath}`);
      const objRes = await handleDataPlaneRequest(new Request(`https://cityscroll.org/data/releases/public/${group}/objects/${sha256(expected)}`), env);
      assert.equal(objRes.status, 200, `${group}:obj:${servedPath}`);
    }

    for (const [partUrlPath, expectedPart] of Object.entries(fx.partPayloads)) {
      const res = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${partUrlPath}`), env);
      assert.equal(res.status, 200, `${group}:${partUrlPath}`);
      assert.equal(res.headers.get("x-cityscroll-data-plane"), "r2-group-head", `${group}:${partUrlPath}`);
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), expectedPart, `${group}:${partUrlPath}`);
    }

    // 4. Unlisted part returns 404 data_plane_part_not_in_head.
    const partPrefix = fx.partPrefixes[0].prefix;
    const missingPart = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${partPrefix}missing.json`), env);
    assert.equal(missingPart.status, 404, `${group}:missingPart`);
    assert.equal((await missingPart.json()).error, "data_plane_part_not_in_head");

    // 5. Corrupt manifest.parts returns 503 data_plane_object_missing.
    const corruptFx = buildCohortFixture(group, { mutateManifestParts: (doc) => { doc.parts = "bad"; } });
    const corruptRes = await handleDataPlaneRequest(
      new Request(`https://cityscroll.org/${partPrefix}shard-000.json`),
      procurementEnv({ ...incumbentEntries, ...corruptFx.entries }),
    );
    assert.equal(corruptRes.status, 503, `${group}:corruptPart`);
    assert.equal((await corruptRes.json()).error, "data_plane_object_missing");
  }
  assert.equal(totalPaths, 52);
  assert.equal(totalParts, 10);
});
