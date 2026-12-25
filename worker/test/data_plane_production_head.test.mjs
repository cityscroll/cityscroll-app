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
  receiptNamesProductionHead,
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
  "contracts-procurement-query": "data/procurement_browse_query.json",
  "open-notice-document-listings": "data/open_notice_document_listings.json",
  "open-procurement-documents": "data/procurement_documents.json",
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

  const baseSpecs = [
    ["contracts-award-links", "cityscroll.money_award_links.v1", awardLinks],
    ["contracts-procurement-rows", "cityscroll.shared_procurement_read_model.v1", readModel],
    ["contracts-procurement-query", "cityscroll.procurement_browse_query.v1", Buffer.from(JSON.stringify({ schema: "cityscroll.procurement_browse_query.v1", generated_at: "2026-12-18T12:00:00.000Z" }))],
    ["open-notice-document-listings", "cityscroll.open_notice_document_listings.v1", Buffer.from(JSON.stringify({ schema: "cityscroll.open_notice_document_listings.v1", generated_at: "2026-12-18T12:00:00.000Z", notices: [] }))],
    ["open-procurement-documents", "cityscroll.procurement_documents.v1", Buffer.from(JSON.stringify({ schema: "cityscroll.procurement_documents.v1", generated_at: "2026-12-18T12:00:00.000Z", documents: [] }))],
  ];
  const seenBase = new Set(baseSpecs.map(([datasetId]) => datasetId));
  const specs = [
    ...baseSpecs,
    ...extraMembers
      .filter((datasetId) => !seenBase.has(datasetId))
      .map((datasetId) => [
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

const FACILITY_PATH = "data/facility_history_lookup.json";
const FACILITY_GROUP = "facility_history";
const FACILITY_DATASET = "facility-history-lookup";

function facilityPayload(tag = "first") {
  return Buffer.from(JSON.stringify({
    schema: "cityscroll.facility_history.v1",
    build_commit: tag === "first" ? "a".repeat(40) : "b".repeat(40),
    group: FACILITY_GROUP,
    member: FACILITY_DATASET,
    served_path: FACILITY_PATH,
    statements: [{ speaker: "mayor", measure: "registered", count: 4, site_named: false }],
    sites: [{ site_code: "KBVC", bbl: "3024510008" }, { site_code: "KBME" }],
    release: { fixture: false, tag },
  }));
}

/**
 * A facility_history release staged the way the fenced Data writer stages one:
 * head -> descriptor -> member manifest -> one JSON payload. Every object is
 * stored under its own lowercase SHA-256.
 */
function buildFacilityFixture({
  payload = facilityPayload("first"),
  observedAt = "2026-12-20T12:00:00.000Z",
  generation = 1,
  nextPayload = null,
  rollbackTo = null,
} = {}) {
  const entries = {};
  const stage = (bytes, digest = sha256(bytes)) => {
    entries[`production/objects/${digest}`] = bytes;
    return { sha256: digest, bytes: bytes.length };
  };
  const releaseFor = (body, releaseObservedAt, releaseTag) => {
    const payloadFile = stage(body);
    const manifestDoc = {
      dataset_id: FACILITY_DATASET,
      schema: "cityscroll.facility_history.v1",
      observed_at: releaseObservedAt,
      inputs: [],
      file: payloadFile,
    };
    const manifest = Buffer.from(JSON.stringify(manifestDoc));
    const manifestFile = stage(manifest);
    const releaseId = `${releaseObservedAt.replace(/[-:]/g, "").replace(".000Z", "Z")}-${manifestFile.sha256.slice(0, 12)}`;
    const member = {
      dataset_id: FACILITY_DATASET,
      observed_at: releaseObservedAt,
      release_id: releaseId,
      manifest_sha256: manifestFile.sha256,
    };
    const descriptorDoc = {
      group_name: FACILITY_GROUP,
      group_id: `${FACILITY_GROUP}-${releaseObservedAt.replace(/[-:]/g, "").replace(".000Z", "Z")}-${releaseTag}`,
      schema_major: 1,
      producer_commit: "c".repeat(40),
      members: [member],
    };
    const descriptor = Buffer.from(JSON.stringify(descriptorDoc));
    const descriptorFile = stage(descriptor);
    return {
      payload: body,
      payloadFile,
      manifest,
      manifestFile,
      member,
      descriptor,
      descriptorFile,
      descriptorDoc,
      releaseId,
      groupId: descriptorDoc.group_id,
      observedAt: releaseObservedAt,
    };
  };

  const first = releaseFor(payload, observedAt, "gen1");
  const snapshot = (release, generationNumber) => ({
    group_id: release.groupId,
    version: generationNumber,
    generation: generationNumber,
    producer_commit: "c".repeat(40),
    descriptor_sha256: release.descriptorFile.sha256,
    members: { [FACILITY_DATASET]: release.releaseId },
    observed_at: { [FACILITY_DATASET]: release.observedAt },
    objects: [release.payloadFile, release.manifestFile, release.descriptorFile].sort((a, b) => a.sha256.localeCompare(b.sha256)),
  });
  const helmet = (release, {
    generation: gen = generation,
    operation = "publish",
    previous = null,
  } = {}) => Buffer.from(JSON.stringify({
    schema: PRODUCTION_HEAD_SCHEMA,
    namespace: "production",
    group_name: FACILITY_GROUP,
    group_id: release.groupId,
    version: gen,
    generation: gen,
    epoch: 2,
    writer: "data-facility_history",
    holder: "data-facility_history",
    operation,
    base_generation: gen - 1,
    producer_commit: "c".repeat(40),
    descriptor_sha256: release.descriptorFile.sha256,
    members: { [FACILITY_DATASET]: release.releaseId },
    observed_at: { [FACILITY_DATASET]: release.observedAt },
    objects: [release.payloadFile, release.manifestFile, release.descriptorFile].sort((a, b) => a.sha256.localeCompare(b.sha256)),
    previous,
  }));

  let active = first;
  let head = helmet(first, { generation });
  let headDoc = JSON.parse(head.toString("utf8"));
  if (nextPayload) {
    const second = releaseFor(nextPayload, "2026-12-20T13:00:00.000Z", "gen2");
    headDoc = JSON.parse(helmet(second, {
      generation: generation + 1,
      previous: snapshot(first, generation),
    }).toString("utf8"));
    head = Buffer.from(JSON.stringify(headDoc));
    active = second;
    if (rollbackTo === "first") {
      const rollbackDoc = JSON.parse(helmet(first, {
        generation: generation + 2,
        operation: "rollback",
        previous: snapshot(second, generation + 1),
      }).toString("utf8"));
      head = Buffer.from(JSON.stringify(rollbackDoc));
      active = first;
    }
  }
  entries["production/heads/facility_history.json"] = head;
  return {
    entries, payload, first, active, head, headDoc,
    payloadSha: first.payloadFile.sha256,
  };
}

const facilityEnv = (entries) => ({
  DATA_PLANE_ENABLED: "true",
  DATA_PLANE_CHANNEL: "production",
  DATA_PLANE: makeBucket(entries),
});

test("facility_history maps to its Data contract and serves exact bytes with public readback and rollback", async () => {
  assert.deepEqual(SERVED_PATH_TARGETS[FACILITY_PATH], {
    group: FACILITY_GROUP,
    datasetId: FACILITY_DATASET,
  });

  // Before first publication the path is claimed and explicit; it never falls through to the HTML mirror.
  const emptyEnv = facilityEnv({});
  const unavailable = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${FACILITY_PATH}`), emptyEnv);
  assert.equal(unavailable.status, 503);
  assert.match(unavailable.headers.get("content-type"), /^application\/json/);
  assert.equal(unavailable.headers.get("cache-control"), "no-store");
  const unavailableBody = await unavailable.json();
  assert.equal(unavailableBody.error, "data_plane_release_unavailable");
  assert.equal(unavailableBody.state, "unavailable");
  assert.equal(unavailableBody.group, FACILITY_GROUP);
  assert.equal(unavailableBody.served_path, FACILITY_PATH);

  const missingPublic = await handleDataPlaneRequest(
    new Request(`https://cityscroll.org/data/releases/public/${FACILITY_GROUP}/head.json`),
    emptyEnv,
  );
  assert.equal(missingPublic.status, 404);
  assert.equal((await missingPublic.json()).error, "no_active_group");

  // A claimed path returns a Response (never null), so the apex handler cannot hand it to the HTML mirror.
  assert.ok(unavailable instanceof Response);
  assert.doesNotMatch(unavailableBody && JSON.stringify(unavailableBody), /<html/i);

  const fx = buildFacilityFixture();
  const env = facilityEnv(fx.entries);
  const res = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${FACILITY_PATH}`), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(res.headers.get("cache-control"), "public, max-age=60, stale-while-revalidate=300");
  assert.equal(res.headers.get("etag"), `"${fx.payloadSha}"`);
  assert.equal(res.headers.get("content-length"), String(fx.payload.length));
  assert.equal(res.headers.get("x-cityscroll-data-plane"), "r2-group-head");
  assert.equal(
    res.headers.get("x-cityscroll-data-release"),
    `${FACILITY_DATASET}@${fx.first.releaseId}`,
  );
  assert.equal(res.headers.get("x-cityscroll-group-generation"), "1");
  assert.equal(res.headers.get("x-cityscroll-group-epoch"), "2");
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), fx.payload, "served bytes are the published bytes");

  const headRes = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${FACILITY_PATH}`, { method: "HEAD" }), env);
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("content-length"), String(fx.payload.length));
  assert.equal(await headRes.text(), "");
  const notModified = await handleDataPlaneRequest(
    new Request(`https://cityscroll.org/${FACILITY_PATH}`, { headers: { "if-none-match": `"${fx.payloadSha}"` } }),
    env,
  );
  assert.equal(notModified.status, 304);

  const originHeadRes = await handleDataPlaneRequest(
    new Request(`https://cityscroll.org/data/releases/public/${FACILITY_GROUP}/head.json`),
    env,
  );
  assert.equal(originHeadRes.status, 200);
  assert.equal(originHeadRes.headers.get("cache-control"), "no-store");
  const originHeadBytes = Buffer.from(await originHeadRes.arrayBuffer());
  assert.deepEqual(originHeadBytes, fx.head);
  const originHead = JSON.parse(originHeadBytes.toString("utf8"));
  assert.equal(originHead.group_name, FACILITY_GROUP);
  assert.equal(originHead.members[FACILITY_DATASET], fx.first.releaseId);

  for (const [digest, expected] of [
    [fx.payloadSha, fx.payload],
    [fx.first.manifestFile.sha256, fx.first.manifest],
    [fx.first.descriptorFile.sha256, fx.first.descriptor],
  ]) {
    assert.ok(originHead.objects.some((item) => item.sha256 === digest));
    const objectRes = await handleDataPlaneRequest(
      new Request(`https://cityscroll.org/data/releases/public/${FACILITY_GROUP}/objects/${digest}`),
      env,
    );
    assert.equal(objectRes.status, 200);
    assert.match(objectRes.headers.get("cache-control"), /immutable/);
    const bytes = Buffer.from(await objectRes.arrayBuffer());
    assert.equal(sha256(bytes), digest);
    assert.deepEqual(bytes, expected);
  }

  const blockedObject = await handleDataPlaneRequest(
    new Request(`https://cityscroll.org/data/releases/public/${FACILITY_GROUP}/objects/${"f".repeat(64)}`),
    env,
  );
  assert.equal(blockedObject.status, 404);
  assert.equal((await blockedObject.json()).error, "object_not_in_head");

  // Roll forward, then roll back through the existing fenced head. Both serve their whole generation.
  const secondPayload = facilityPayload("second");
  const rolled = buildFacilityFixture({ nextPayload: secondPayload, rollbackTo: "first" });
  const rolledEnv = facilityEnv(rolled.entries);
  const restored = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${FACILITY_PATH}`), rolledEnv);
  assert.equal(restored.status, 200);
  assert.deepEqual(Buffer.from(await restored.arrayBuffer()), fx.payload, "rollback restores the earlier published bytes");
  const rollbackHeadRes = await handleDataPlaneRequest(
    new Request(`https://cityscroll.org/data/releases/public/${FACILITY_GROUP}/head.json`),
    rolledEnv,
  );
  const rollbackHead = JSON.parse(Buffer.from(await rollbackHeadRes.arrayBuffer()).toString("utf8"));
  assert.equal(rollbackHead.operation, "rollback");
  assert.notEqual(rollbackHead.previous.group_id, rollbackHead.group_id);
  assert.notEqual(rollbackHead.previous.members[FACILITY_DATASET], rollbackHead.members[FACILITY_DATASET]);
  assert.equal(rollbackHead.members[FACILITY_DATASET], fx.first.releaseId);
  assert.ok(rollbackHead.objects.some((item) => item.sha256 === fx.payloadSha));
  assert.ok(rolled.headDoc.previous.objects.length >= 3);
});

test("facility_history rejects an invalid head, wrong digest and missing artifact without HTML fallback", async () => {
  const fx = buildFacilityFixture();
  const withHead = (mutate) => {
    const doc = structuredClone(fx.headDoc);
    mutate(doc);
    return Buffer.from(JSON.stringify(doc));
  };
  const invalidHeads = {
    "not JSON": Buffer.from("{not-json"),
    "invalid UTF-8": Buffer.from([0x7b, 0xff, 0xfe, 0x7d]),
    "JSON array": Buffer.from("[]"),
    "wrong schema": withHead((doc) => { doc.schema = "cityscroll.data_plane_release_group.v1"; }),
    "wrong namespace": withHead((doc) => { doc.namespace = "staging"; }),
    "another group": withHead((doc) => { doc.group_name = "checkbook"; }),
    "empty group id": withHead((doc) => { doc.group_id = ""; }),
    "malformed descriptor digest": withHead((doc) => { doc.descriptor_sha256 = "not-a-digest"; }),
    "generation zero": withHead((doc) => { doc.generation = 0; }),
    "epoch zero": withHead((doc) => { doc.epoch = 0; }),
    "no members": withHead((doc) => { delete doc.members; }),
    "required member absent": withHead((doc) => { delete doc.members[FACILITY_DATASET]; }),
    "empty member release": withHead((doc) => { doc.members[FACILITY_DATASET] = ""; }),
  };
  for (const [label, head] of Object.entries(invalidHeads)) {
    const env = facilityEnv({ ...fx.entries, [`production/heads/${FACILITY_GROUP}.json`]: head });
    const res = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${FACILITY_PATH}`), env);
    assert.equal(res.status, 503, label);
    assert.match(res.headers.get("content-type"), /^application\/json/, label);
    assert.equal(res.headers.get("cache-control"), "no-store", label);
    assert.equal((await res.json()).error, "data_plane_release_unavailable", label);
  }

  const tamperedPayload = Buffer.from(JSON.stringify({ ...JSON.parse(fx.payload.toString("utf8")), tampered: true }));
  const wrongDigests = {
    "descriptor bytes do not match the head digest": {
      overrides: { [`production/objects/${fx.first.descriptorFile.sha256}`]: Buffer.from('{"tampered":true}') },
    },
    "manifest bytes do not match the descriptor digest": {
      overrides: { [`production/objects/${fx.first.manifestFile.sha256}`]: Buffer.from('{"tampered":true}') },
    },
    "payload bytes do not match the manifest digest": {
      overrides: { [`production/objects/${fx.payloadSha}`]: tamperedPayload },
      tampered: tamperedPayload,
    },
    "head names another existing object digest": {
      overrides: {
        [`production/heads/${FACILITY_GROUP}.json`]: withHead((doc) => { doc.descriptor_sha256 = fx.payloadSha; }),
      },
    },
    "descriptor names a wrong manifest digest": {
      overrides: {
        [`production/objects/${fx.first.manifestFile.sha256}`]: Buffer.from(JSON.stringify({
          ...JSON.parse(fx.first.manifest.toString("utf8")),
          file: { sha256: "0".repeat(64), bytes: fx.payload.length },
        })),
      },
    },
  };
  for (const [label, { overrides, tampered }] of Object.entries(wrongDigests)) {
    const env = facilityEnv({ ...fx.entries, ...overrides });
    const res = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${FACILITY_PATH}`), env);
    assert.equal(res.status, 503, label);
    assert.equal(res.headers.get("cache-control"), "no-store", label);
    const raw = Buffer.from(await res.arrayBuffer());
    const body = JSON.parse(raw.toString("utf8"));
    assert.equal(body.error, "data_plane_object_missing", label);
    if (tampered) assert.notDeepEqual(raw, tampered, label);
  }

  const missingArtifacts = {
    "descriptor missing": `production/objects/${fx.first.descriptorFile.sha256}`,
    "manifest missing": `production/objects/${fx.first.manifestFile.sha256}`,
    "payload missing": `production/objects/${fx.payloadSha}`,
  };
  for (const [label, key] of Object.entries(missingArtifacts)) {
    const entries = { ...fx.entries };
    delete entries[key];
    const env = facilityEnv(entries);
    const res = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${FACILITY_PATH}`), env);
    assert.equal(res.status, 503, label);
    assert.equal(res.headers.get("cache-control"), "no-store", label);
    assert.equal((await res.json()).error, "data_plane_object_missing", label);
  }

  // Public object readback still refuses malformed digests and never serves HTML.
  const badDigest = await handleDataPlaneRequest(
    new Request(`https://cityscroll.org/data/releases/public/${FACILITY_GROUP}/objects/${"A".repeat(64)}`),
    facilityEnv(fx.entries),
  );
  assert.equal(badDigest.status, 400);
  const invalidApex = await handleDataPlaneRequest(
    new Request(`https://cityscroll.org/${FACILITY_PATH}`),
    facilityEnv({ ...fx.entries, [`production/heads/${FACILITY_GROUP}.json`]: invalidHeads["not JSON"] }),
  );
  assert.ok(invalidApex instanceof Response);
  assert.equal(invalidApex.status, 503);
  assert.match(invalidApex.headers.get("content-type"), /^application\/json/);
  assert.doesNotMatch(await invalidApex.text(), /<html/i);
});

test("receiptNamesProductionHead accepts installed operator_verified functional receipts and still rejects invalid ones", () => {
  const head = {
    schema: PRODUCTION_HEAD_SCHEMA,
    namespace: "production",
    group_name: "procurement",
    group_id: "20261221T140000Z-abcdef012345",
    generation: 2,
    epoch: 3,
    producer_commit: "a".repeat(40),
    descriptor_sha256: "b".repeat(64),
    members: Object.fromEntries([
      "contracts-award-links",
      "contracts-procurement-rows",
      "contracts-procurement-query",
      "open-notice-document-listings",
      "open-procurement-documents",
    ].map((m) => [m, "r1"])),
  };
  const baseReceipt = {
    schema: PROCUREMENT_DELIVERY_RECEIPT_SCHEMA,
    source: "installed",
    installed: true,
    group: "procurement",
    group_id: head.group_id,
    generation: head.group_id,
    producer: head.producer_commit,
    app: "c".repeat(40),
    descriptor: head.descriptor_sha256,
    publication: head.descriptor_sha256,
    members: Object.keys(head.members),
    epoch: 3,
    admission: "operator_verified",
    proof_mode: "functional",
    scheduled_soak: "pending",
    fixture: false,
    merge: false,
    skipped: false,
  };
  assert.equal(receiptNamesProductionHead(baseReceipt, head, "procurement"), true);
  assert.equal(receiptNamesProductionHead({ ...baseReceipt, fixture: true }, head, "procurement"), false);
  assert.equal(receiptNamesProductionHead({ ...baseReceipt, merge: true }, head, "procurement"), false);
  assert.equal(receiptNamesProductionHead({ ...baseReceipt, skipped: true }, head, "procurement"), false);
  assert.equal(receiptNamesProductionHead({ ...baseReceipt, epoch: 1 }, head, "procurement"), false);
});

const AGENCY_LOBBYING_PATH = "data/agency_lobbying_funding_by_agency.json";
const AGENCY_LOBBYING_GROUP = "agency_lobbying_funding";
const AGENCY_LOBBYING_DATASET = "agency-lobbying-funding";

function buildAgencyLobbyingFundingFixture() {
  const payload = Buffer.from(`${JSON.stringify({
    schema_version: 1,
    schema: "cityscroll.agency_lobbying_funding.v1",
    agencies: {
      "youth-and-community-development": {
        as_of: { lobbying: "2026-12-22", council_funding: "2026-12-20", awards: "2026-12-18" },
        lobbying: {
          window: { from_year: 2024, to_year: 2026 },
          organizations_naming_agency: 2,
          of_those_with_award_from_agency: 1,
          award_recipients: 3,
          award_recipients_filing_lobbying_reports: 2,
          subjects: { budget: 2, procurement: 1 },
        },
        council_funding: [{
          fiscal_year: 2026,
          awards: 10,
          amount: 1000,
          organizations: 4,
          median_amount: 250,
          top_programs: [{ name: "Meals", awards: 3, amount: 600 }],
        }],
      },
    },
  })}\n`);
  const payloadSha = sha256(payload);
  const manifest = Buffer.from(JSON.stringify({
    dataset_id: AGENCY_LOBBYING_DATASET,
    schema: "cityscroll.agency_lobbying_funding.v1",
    observed_at: "2026-12-25T01:00:00.000Z",
    inputs: [],
    file: { sha256: payloadSha, bytes: payload.length },
  }));
  const manifestSha = sha256(manifest);
  const releaseId = `20261225T010000Z-${manifestSha.slice(0, 12)}`;
  const descriptor = Buffer.from(JSON.stringify({
    group_name: AGENCY_LOBBYING_GROUP,
    group_id: `${AGENCY_LOBBYING_GROUP}-20261225T010000Z-gen1`,
    schema_major: 1,
    producer_commit: "a".repeat(40),
    members: [{
      dataset_id: AGENCY_LOBBYING_DATASET,
      observed_at: "2026-12-25T01:00:00.000Z",
      release_id: releaseId,
      manifest_sha256: manifestSha,
    }],
  }));
  const descriptorSha = sha256(descriptor);
  const head = Buffer.from(JSON.stringify({
    schema: PRODUCTION_HEAD_SCHEMA,
    namespace: "production",
    group_name: AGENCY_LOBBYING_GROUP,
    group_id: `${AGENCY_LOBBYING_GROUP}-20261225T010000Z-gen1`,
    version: 1,
    generation: 1,
    epoch: 2,
    writer: "dagster/civic",
    holder: "worker-1",
    operation: "publish",
    base_generation: 0,
    producer_commit: "a".repeat(40),
    descriptor_sha256: descriptorSha,
    members: { [AGENCY_LOBBYING_DATASET]: releaseId },
    observed_at: { [AGENCY_LOBBYING_DATASET]: "2026-12-25T01:00:00.000Z" },
    objects: [
      { sha256: payloadSha, bytes: payload.length },
      { sha256: manifestSha, bytes: manifest.length },
      { sha256: descriptorSha, bytes: descriptor.length },
    ],
    previous: null,
  }));
  return { payload, payloadSha, manifest, manifestSha, descriptor, descriptorSha, releaseId, head };
}

test("serves data/agency_lobbying_funding_by_agency.json from its production head and falls back to the production channel", async () => {
  assert.deepEqual(SERVED_PATH_TARGETS[AGENCY_LOBBYING_PATH], {
    group: AGENCY_LOBBYING_GROUP,
    datasetId: AGENCY_LOBBYING_DATASET,
  });

  const fx = buildAgencyLobbyingFundingFixture();
  assert.ok(fx.payload.length < 1024 * 1024);

  const channelEnv = {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_CHANNEL: "production",
    DATA_PLANE: makeBucket({
      "channels/production.json": JSON.stringify({
        schema: CHANNEL_SCHEMA,
        channel: "production",
        routes: {
          [AGENCY_LOBBYING_PATH]: {
            dataset_id: AGENCY_LOBBYING_DATASET,
            release_id: "channel-rel-1",
            object_key: `objects/${fx.payloadSha}`,
            sha256: fx.payloadSha,
            bytes: fx.payload.length,
            content_type: "application/json; charset=utf-8",
          },
        },
      }),
      [`objects/${fx.payloadSha}`]: fx.payload,
    }),
  };

  const loadChannel = createChannelManifestLoader({ ttlMs: 0 });
  for (const origin of ["https://cityscroll.org", "https://api.cityscroll.org"]) {
    const channelRes = await handleDataPlaneRequest(
      new Request(`${origin}/${AGENCY_LOBBYING_PATH}`),
      channelEnv,
      { loadChannel },
    );
    assert.equal(channelRes.status, 200, origin);
    assert.equal(channelRes.headers.get("x-cityscroll-data-plane"), "r2", origin);
    assert.equal(channelRes.headers.get("etag"), `"${fx.payloadSha}"`, origin);
    const body = await channelRes.json();
    assert.equal(body.schema_version, 1);
    assert.equal(body.schema, "cityscroll.agency_lobbying_funding.v1");
    assert.equal(body.agencies["youth-and-community-development"].lobbying.organizations_naming_agency, 2);
  }

  const headEnv = {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_CHANNEL: "production",
    DATA_PLANE: makeBucket({
      [`production/heads/${AGENCY_LOBBYING_GROUP}.json`]: fx.head,
      [`production/objects/${fx.descriptorSha}`]: fx.descriptor,
      [`production/objects/${fx.manifestSha}`]: fx.manifest,
      [`production/objects/${fx.payloadSha}`]: fx.payload,
    }),
  };

  const getRes = await handleDataPlaneRequest(new Request(`https://cityscroll.org/${AGENCY_LOBBYING_PATH}`), headEnv);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get("x-cityscroll-data-plane"), "r2-group-head");
  assert.equal(getRes.headers.get("x-cityscroll-data-release"), `${AGENCY_LOBBYING_DATASET}@${fx.releaseId}`);
  assert.equal(getRes.headers.get("etag"), `"${fx.payloadSha}"`);
  assert.deepEqual(Buffer.from(await getRes.arrayBuffer()), fx.payload);

  const headRes = await handleDataPlaneRequest(
    new Request(`https://api.cityscroll.org/${AGENCY_LOBBYING_PATH}`, { method: "HEAD" }),
    headEnv,
  );
  assert.equal(headRes.status, 200);
  assert.equal(await headRes.text(), "");

  const notModified = await handleDataPlaneRequest(
    new Request(`https://cityscroll.org/${AGENCY_LOBBYING_PATH}`, {
      headers: { "if-none-match": `"${fx.payloadSha}"` },
    }),
    headEnv,
  );
  assert.equal(notModified.status, 304);

  const publicHead = await handleDataPlaneRequest(
    new Request(`https://cityscroll.org/data/releases/public/${AGENCY_LOBBYING_GROUP}/head.json`),
    headEnv,
  );
  assert.equal(publicHead.status, 200);
  assert.deepEqual(Buffer.from(await publicHead.arrayBuffer()), fx.head);

  const publicObj = await handleDataPlaneRequest(
    new Request(`https://cityscroll.org/data/releases/public/${AGENCY_LOBBYING_GROUP}/objects/${fx.payloadSha}`),
    headEnv,
  );
  assert.equal(publicObj.status, 200);
  assert.deepEqual(Buffer.from(await publicObj.arrayBuffer()), fx.payload);
});
