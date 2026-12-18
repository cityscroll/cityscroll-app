import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { handleDataPlaneRequest } from "../src/lib/data_plane_origin.mjs";
import { PRODUCTION_HEAD_SCHEMA } from "../src/lib/data_plane_production_head.mjs";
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
