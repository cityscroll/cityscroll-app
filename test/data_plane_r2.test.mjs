import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  applyReleaseToChannel,
  isAgencyRelationshipsDataPath,
  normalizeServedDataPath,
} from "../worker/src/lib/data_plane_manifest.mjs";
import {
  createChannelManifestLoader,
  handleDataPlaneRequest,
} from "../worker/src/lib/data_plane_origin.mjs";
import {
  createCloudflareR2ApiStore,
  createLocalObjectStore,
  documentReadAt,
  duplicatePublishedRoutes,
  publishDatasetRelease,
  registryDatasetSkipReason,
  rollbackDatasetRelease,
} from "../tools/publish_data_release.mjs";
import { buildAgencyLobbyingFunding } from "../tools/build_agency_lobbying_funding.mjs";

/** Wrap a local object store as a Workers R2Bucket double for origin tests. */
function asR2Bucket(localStore) {
  return {
    async get(key) {
      const bytes = await localStore.getBytes(key);
      if (!bytes) return null;
      return {
        body: bytes,
        async json() {
          return JSON.parse(bytes.toString("utf8"));
        },
      };
    },
  };
}

test("normalizeServedDataPath accepts data/ paths and blocks traversal", () => {
  assert.equal(normalizeServedDataPath("/data/open_notice_document_listings.json"), "data/open_notice_document_listings.json");
  assert.equal(normalizeServedDataPath("data/shards/procurements.json.br"), "data/shards/procurements.json.br");
  assert.equal(normalizeServedDataPath("/data/../secrets.json"), null);
  assert.equal(normalizeServedDataPath("/index.html"), null);
  assert.equal(normalizeServedDataPath("/data/"), null);
});

test("procurement evidence keeps the preceding agency pages across clean publications", async () => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "cityscroll-r2-evidence-"));
  try {
    const store = createLocalObjectStore(path.join(rootDir, "store"));
    const datasetId = "procurement-evidence";
    const evidencePath = "site/data/procurement_evidence";
    const agencyId = "environmental-protection";
    const agencyPath = path.join(rootDir, evidencePath, agencyId);
    const options = { rootDir, datasetId, paths: [evidencePath], store, channel: "staging" };
    function materialize(version) {
      rmSync(agencyPath, { recursive: true, force: true });
      const pagePath = `${version}/signals-0.json`;
      const body = Buffer.from(JSON.stringify({ version }));
      mkdirSync(path.join(agencyPath, version), { recursive: true });
      writeFileSync(path.join(agencyPath, pagePath), body);
      const route = `data/procurement_evidence/${agencyId}/${pagePath}`;
      writeFileSync(path.join(agencyPath, "manifest.json"), JSON.stringify({
        schema: "cityscroll.procurement_evidence_manifest.v1",
        agency_id: agencyId,
        version,
        families: { signals: { pages: [{
          path: `/${route}`,
          sha256: createHash("sha256").update(body).digest("hex"),
        }] } },
      }));
      return route;
    }
    const first = materialize("a".repeat(64));
    await publishDatasetRelease(options);
    const second = materialize("b".repeat(64));
    const published = await publishDatasetRelease(options);
    const unchanged = await publishDatasetRelease(options);
    assert.equal(unchanged.release_id, published.release_id);
    assert.equal(unchanged.changed, false);
    const active = await store.getJson("channels/staging.json");
    assert.ok(active.routes[first]);
    assert.ok(active.routes[second]);

    const third = materialize("c".repeat(64));
    const secondObject = active.routes[second].object_key;
    const secondBytes = await store.getBytes(secondObject);
    rmSync(path.join(store.root, secondObject));
    await assert.rejects(publishDatasetRelease(options), /cannot retain missing procurement evidence page/);
    assert.deepEqual(await store.getJson("channels/staging.json"), active);
    await store.put(secondObject, secondBytes);
    await publishDatasetRelease(options);
    const advanced = await store.getJson("channels/staging.json");
    assert.equal(advanced.routes[first], undefined);
    assert.ok(advanced.routes[second]);
    assert.ok(advanced.routes[third]);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("a refreshed dataset retains a named historical route and refuses a missing retained object", async () => {
  const work = mkdtempSync(path.join(os.tmpdir(), "cityscroll-r2-retained-route-"));
  try {
    const store = createLocalObjectStore(path.join(work, "store"));
    const active = "site/agencies/current/relationships-data.json";
    const historical = "site/agencies/historical/relationships-data.json";
    for (const file of [active, historical]) {
      mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
      writeFileSync(path.join(work, file), JSON.stringify({ path: file }));
    }
    const options = { datasetId: "agency-relationships-data", paths: [active, historical], rootDir: work, store };
    const seeded = await publishDatasetRelease(options);
    const channelKey = "channels/production.json";
    const route = historical.slice("site/".length);
    const original = (await store.getJson(channelKey)).routes[route];
    rmSync(path.join(work, historical));

    const retain = { ...options, retainedPaths: [historical] };
    const unchanged = await publishDatasetRelease(retain);
    assert.equal(unchanged.release_id, seeded.release_id);
    assert.equal(unchanged.changed, false);
    writeFileSync(path.join(work, active), '{"fresh":true}');
    const refreshed = await publishDatasetRelease(retain);
    assert.equal(refreshed.changed, true);
    assert.equal(refreshed.file_count, 2);
    assert.equal(refreshed.deduplicated_objects, 1);
    const channel = await store.getJson(channelKey);
    assert.equal(channel.routes[route].release_id, refreshed.release_id);
    assert.equal(channel.routes[route].sha256, original.sha256);
    rmSync(path.join(store.root, original.object_key));
    await assert.rejects(publishDatasetRelease(retain), /cannot retain/);
    assert.deepEqual(await store.getJson(channelKey), channel);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("publishDatasetRelease deduplicates unchanged blobs, isolates datasets, and rolls back atomically", async () => {
  const work = mkdtempSync(path.join(os.tmpdir(), "cityscroll-r2-data-plane-"));
  const repoDir = path.join(work, "repo");
  const storeDir = path.join(work, "store");
  try {
    mkdirSync(path.join(repoDir, "site/data/listings"), { recursive: true });
    mkdirSync(path.join(repoDir, "site/data/zap"), { recursive: true });
    writeFileSync(path.join(repoDir, "site/data/listings/index.json"), '{"v":1}\n');
    writeFileSync(path.join(repoDir, "site/data/listings/shard-0.json.br"), Buffer.from([1, 2, 3, 4]));
    writeFileSync(path.join(repoDir, "site/data/zap/lookup.json"), '{"zap":1}\n');

    const store = createLocalObjectStore(storeDir);

    // 1. First publish uploads both blobs for listings.
    const pub1 = await publishDatasetRelease({
      datasetId: "open-notice-listings",
      paths: ["site/data/listings"],
      rootDir: repoDir,
      store,
      now: () => new Date("2026-11-28T10:00:00Z"),
    });
    assert.equal(pub1.changed, true);
    assert.equal(pub1.uploaded_objects, 2);
    assert.equal(pub1.deduplicated_objects, 0);
    assert.ok(pub1.event_key, "publish emits an immutable append-only event record");
    const pub1Event = await store.getJson(pub1.event_key);
    assert.equal(pub1Event.event_type, "dataset_release_published");
    assert.equal(pub1Event.release_id, pub1.release_id);

    // 2. Second identical publish is a zero-upload no-op.
    const pubNoop = await publishDatasetRelease({
      datasetId: "open-notice-listings",
      paths: ["site/data/listings"],
      rootDir: repoDir,
      store,
      now: () => new Date("2026-11-28T11:00:00Z"),
    });
    assert.equal(pubNoop.changed, false);
    assert.equal(pubNoop.uploaded_objects, 0);
    assert.equal(pubNoop.deduplicated_objects, 2);
    assert.equal(pubNoop.release_id, pub1.release_id);

    // 3. Publish a second independent dataset without disturbing the first.
    const zapPub = await publishDatasetRelease({
      datasetId: "zap-projects",
      paths: ["site/data/zap/lookup.json"],
      rootDir: repoDir,
      store,
      now: () => new Date("2026-11-28T12:00:00Z"),
    });
    assert.equal(zapPub.changed, true);
    assert.equal(zapPub.uploaded_objects, 1);

    // 4. Modify only index.json -> uploads 1 new blob, deduplicates shard-0.json.br.
    writeFileSync(path.join(repoDir, "site/data/listings/index.json"), '{"v":2}\n');
    const pub2 = await publishDatasetRelease({
      datasetId: "open-notice-listings",
      paths: ["site/data/listings"],
      rootDir: repoDir,
      store,
      now: () => new Date("2026-11-28T13:00:00Z"),
    });
    assert.equal(pub2.changed, true);
    assert.equal(pub2.uploaded_objects, 1);
    assert.equal(pub2.deduplicated_objects, 1);
    assert.equal(pub2.previous_release_id, pub1.release_id);

    // 5. Worker origin seam serves migrated paths with ETag/304/HEAD/Content-Encoding and falls through on unmigrated paths.
    const bucket = asR2Bucket(store);
    const loadChannel = createChannelManifestLoader({ ttlMs: 0 });
    const env = { DATA_PLANE_R2_ENABLED: "true", DATA_PLANE: bucket };

    // Disabled flag returns null (zero-downtime kill switch).
    assert.equal(
      await handleDataPlaneRequest(new Request("https://cityscroll.org/data/listings/index.json"), {
        DATA_PLANE_R2_ENABLED: "false",
        DATA_PLANE: bucket,
      }, { loadChannel }),
      null,
    );

    // Migrated JSON serves v2 with ETag and release header.
    const resV2 = await handleDataPlaneRequest(
      new Request("https://cityscroll.org/data/listings/index.json"),
      env,
      { loadChannel },
    );
    assert.equal(resV2.status, 200);
    assert.equal(await resV2.text(), '{"v":2}\n');
    assert.equal(resV2.headers.get("x-cityscroll-data-plane"), "r2");
    assert.equal(resV2.headers.get("x-cityscroll-data-release"), `open-notice-listings@${pub2.release_id}`);
    const etag = resV2.headers.get("etag");
    assert.ok(etag);

    // If-None-Match returns 304 Not Modified.
    const res304 = await handleDataPlaneRequest(
      new Request("https://cityscroll.org/data/listings/index.json", { headers: { "if-none-match": etag } }),
      env,
      { loadChannel },
    );
    assert.equal(res304.status, 304);

    // Brotli shard preserves content-encoding: br and supports HEAD.
    const resBrHead = await handleDataPlaneRequest(
      new Request("https://cityscroll.org/data/listings/shard-0.json.br", { method: "HEAD" }),
      env,
      { loadChannel },
    );
    assert.equal(resBrHead.status, 200);
    assert.equal(resBrHead.headers.get("content-encoding"), "br");

    // Unmigrated path returns null so Worker falls back to Cloudflare Pages static assets.
    const unmigrated = await handleDataPlaneRequest(
      new Request("https://cityscroll.org/data/not_migrated_yet.json"),
      env,
      { loadChannel },
    );
    assert.equal(unmigrated, null);

    // 6. Atomic rollback restores v1 for listings while keeping zap-projects untouched.
    const rb = await rollbackDatasetRelease({
      datasetId: "open-notice-listings",
      store,
      now: () => new Date("2026-11-28T14:00:00Z"),
    });
    assert.equal(rb.rolled_back_from, pub2.release_id);
    assert.equal(rb.rolled_back_to, pub1.release_id);

    const resV1 = await handleDataPlaneRequest(
      new Request("https://cityscroll.org/data/listings/index.json"),
      env,
      { loadChannel },
    );
    assert.equal(resV1.status, 200);
    assert.equal(await resV1.text(), '{"v":1}\n');

    const resZap = await handleDataPlaneRequest(
      new Request("https://cityscroll.org/data/zap/lookup.json"),
      env,
      { loadChannel },
    );
    assert.equal(resZap.status, 200);
    assert.equal(await resZap.text(), '{"zap":1}\n');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("applyReleaseToChannel rejects cross-dataset route ownership collisions", () => {
  const relA = {
    schema: "cityscroll.data_plane_dataset_release.v1",
    dataset_id: "dataset-a",
    release_id: "r1-abcd",
    files: [{
      served_path: "data/shared.json",
      object_key: `objects/${"a".repeat(64)}`,
      sha256: "a".repeat(64),
      bytes: 2,
      content_type: "application/json; charset=utf-8",
    }],
  };
  const relB = {
    ...relA,
    dataset_id: "dataset-b",
  };
  const ch = applyReleaseToChannel(null, relA);
  assert.throws(() => applyReleaseToChannel(ch, relB), /route collision/);
});

test("publishDatasetRelease refuses channel flip if an uploaded object fails verification", async () => {
  const work = mkdtempSync(path.join(os.tmpdir(), "cityscroll-r2-atomic-guard-"));
  try {
    mkdirSync(path.join(work, "site/data"), { recursive: true });
    writeFileSync(path.join(work, "site/data/test.json"), '{"ok":true}\n');
    const brokenStore = {
      async has() { return false; },
      async getJson() { return null; },
      async put() { /* simulates silent drop */ },
    };
    await assert.rejects(
      publishDatasetRelease({
        datasetId: "broken-test",
        paths: ["site/data/test.json"],
        rootDir: work,
        store: brokenStore,
      }),
      /refusing channel flip: missing object/,
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("a changed release asks the store only about files the live release does not hold", async () => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "cityscroll-r2-asked-"));
  try {
    const store = createLocalObjectStore(path.join(rootDir, "store"));
    const asked = [];
    const counting = { ...store, has: (key) => { asked.push(key); return store.has(key); } };
    const folder = path.join(rootDir, "site/data/leads");
    mkdirSync(folder, { recursive: true });
    for (let n = 0; n < 40; n += 1) writeFileSync(path.join(folder, `${n}.json`), `{"n":${n}}\n`);
    const publish = () => publishDatasetRelease({ datasetId: "lead-cases", paths: ["site/data/leads"], rootDir, store: counting });
    // The first release asks about every file, and again after each upload.
    assert.equal((await publish()).uploaded_objects, 40);
    assert.equal(asked.length, 80);

    asked.length = 0;
    writeFileSync(path.join(folder, "0.json"), "{\"n\":\"changed\"}\n");
    const second = await publish();
    assert.deepEqual([second.uploaded_objects, second.deduplicated_objects, second.file_count], [1, 39, 40]);
    assert.equal(asked.length, 2);

    // A file another dataset holds is not this dataset's to vouch for.
    asked.length = 0;
    mkdirSync(path.join(rootDir, "site/data/other"), { recursive: true });
    writeFileSync(path.join(rootDir, "site/data/other/1.json"), "{\"n\":1}\n");
    const other = await publishDatasetRelease({ datasetId: "other", paths: ["site/data/other"], rootDir, store: counting });
    assert.deepEqual([other.uploaded_objects, other.deduplicated_objects, asked.length], [0, 1, 1]);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("createCloudflareR2ApiStore performs authenticated ranged-GET/GET/PUT against the R2 REST API", async () => {
  const objects = new Map();
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET";
    seen.push([method, url, init.headers?.Authorization, init.headers?.Range || null]);
    const key = decodeURIComponent(url.split("/objects/")[1]);
    if (method === "PUT") {
      objects.set(key, Buffer.from(init.body));
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (method === "GET") {
      if (!objects.has(key)) return new Response("not found", { status: 404 });
      if (init.headers?.Range === "bytes=0-0") {
        return new Response(objects.get(key).subarray(0, 1), { status: 206 });
      }
      return new Response(objects.get(key), { status: 200 });
    }
    return new Response("bad method", { status: 405 });
  };

  const store = createCloudflareR2ApiStore({
    accountId: "acct-test",
    bucketName: "cityscroll-data",
    apiToken: "tok-secret-never-logged",
    fetchImpl,
  });
  assert.equal(await store.has("objects/abc"), false);
  await store.put("objects/abc", Buffer.from('{"ok":true}'), { contentType: "application/json" });
  assert.equal(await store.has("objects/abc"), true);
  assert.deepEqual(await store.getJson("objects/abc"), { ok: true });
  assert.ok(seen.every(([, , auth]) => auth === "Bearer tok-secret-never-logged"));
});

test("createCloudflareR2ApiStore retries HTTP 429 (honoring Retry-After) and 503, and fails fast on 403", async () => {
  const sleeps = [];
  const attempts = { has: 0, put: 0, get: 0, forbidden: 0 };
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET";
    const key = decodeURIComponent(url.split("/objects/")[1]);
    if (key === "objects/forbidden") {
      attempts.forbidden += 1;
      return new Response("forbidden", { status: 403 });
    }
    if (method === "PUT") {
      attempts.put += 1;
      if (attempts.put === 1) {
        return new Response("rate limited", { status: 429, headers: { "Retry-After": "2" } });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (init.headers?.Range === "bytes=0-0") {
      attempts.has += 1;
      if (attempts.has === 1) {
        return new Response("rate limited", { status: 429, headers: { "Retry-After": "3" } });
      }
      if (attempts.has === 2) {
        return new Response("unavailable", { status: 503 });
      }
      return new Response(Buffer.from("{"), { status: 206 });
    }
    attempts.get += 1;
    if (attempts.get === 1) {
      return new Response("bad gateway", { status: 502 });
    }
    return new Response(Buffer.from('{"retried":true}'), { status: 200 });
  };

  const store = createCloudflareR2ApiStore({
    accountId: "acct-test",
    bucketName: "cityscroll-data",
    apiToken: "tok-retry-test",
    fetchImpl,
    baseDelayMs: 100,
    maxDelayMs: 5000,
    maxRetries: 4,
    sleepImpl: async (ms) => { sleeps.push(ms); },
  });

  assert.equal(await store.has("objects/rate-limited"), true);
  assert.equal(attempts.has, 3);
  assert.deepEqual(sleeps.slice(0, 2), [3000, 200]);

  await store.put("objects/rate-limited", Buffer.from('{"retried":true}'));
  assert.equal(attempts.put, 2);
  assert.equal(sleeps[2], 2000);

  assert.deepEqual(await store.getJson("objects/rate-limited"), { retried: true });
  assert.equal(attempts.get, 2);
  assert.equal(sleeps[3], 100);

  await assert.rejects(() => store.has("objects/forbidden"), /HTTP 403/);
  assert.equal(attempts.forbidden, 1);
});

test("r2-data-plane-datasets.json git_commit entries match disk state, declare unique dataset_ids, and never overlap routes", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const registryPath = path.join(repoRoot, "ops/first-class-refresh/r2-data-plane-datasets.json");
  const registry = JSON.parse(readFileSync(registryPath, "utf8"));
  assert.equal(registry.schema, "cityscroll.r2_data_plane_datasets.v1");
  assert.ok(Array.isArray(registry.datasets) && registry.datasets.length >= 43);
  const tiers = new Set(registry.datasets.map((entry) => entry.tier));
  for (const expectedTier of ["pilot", "wave2", "wave2b", "wave3"]) {
    assert.ok(tiers.has(expectedTier), `expected tier ${expectedTier} in r2-data-plane-datasets.json`);
  }
  const seenIds = new Set();
  const seenPaths = new Map();
  for (const entry of registry.datasets) {
    assert.ok(entry.dataset_id && !seenIds.has(entry.dataset_id), `duplicate dataset_id: ${entry.dataset_id}`);
    seenIds.add(entry.dataset_id);
    assert.equal(typeof entry.git_commit, "boolean", `dataset ${entry.dataset_id} must explicitly set boolean git_commit`);
    assert.ok(Array.isArray(entry.paths) && entry.paths.length > 0, `dataset ${entry.dataset_id} must declare paths`);
    for (const rel of entry.paths) {
      assert.ok(
        rel.startsWith("site/data/") || (rel.startsWith("site/") && isAgencyRelationshipsDataPath(rel.slice("site/".length))),
        `dataset ${entry.dataset_id} path is outside the registered data routes: ${rel}`,
      );
      if (entry.git_commit) {
        assert.ok(existsSync(path.join(repoRoot, rel)), `dataset ${entry.dataset_id} path missing on disk: ${rel}`);
      }
      const clean = rel.replace(/\/+$/, "");
      for (const [otherPath, otherId] of seenPaths.entries()) {
        assert.ok(
          clean !== otherPath && !clean.startsWith(`${otherPath}/`) && !otherPath.startsWith(`${clean}/`),
          `overlapping R2 dataset paths: ${entry.dataset_id} (${clean}) vs ${otherId} (${otherPath})`,
        );
      }
      seenPaths.set(clean, entry.dataset_id);
    }
  }
});

test("the legal-code release exclusively owns its manifest route", () => {
  const registry = JSON.parse(readFileSync(new URL("../ops/first-class-refresh/r2-data-plane-datasets.json", import.meta.url)));
  const manifest = "site/data/legal_code/manifest.json";
  const owners = registry.datasets.filter(({ paths }) => paths.includes(manifest));
  assert.deepEqual(owners.map(({ dataset_id }) => dataset_id), ["legal-code"]);
  assert.deepEqual(duplicatePublishedRoutes(registry), []);
  assert.ok(duplicatePublishedRoutes({ datasets: [
    ...owners,
    { dataset_id: "other", paths: ["site/data/legal_code"] },
  ] }).some(({ datasets }) => datasets.includes("legal-code") && datasets.includes("other")));
});

test("Land publication pins the served predecessor across fresh workspaces and rollback", async (t) => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "cityscroll-r2-land-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const datasetId = "land-place-generations";
  const output = `site/data/${datasetId}`;
  const publishedDir = path.join(rootDir, output);
  const store = createLocalObjectStore(path.join(rootDir, "store"));
  const channel = "staging";
  const options = { rootDir, datasetId, paths: [output], store, channel };
  const activeRoute = `data/${datasetId}/ACTIVE`;
  function materialize(id) {
    rmSync(publishedDir, { recursive: true, force: true });
    const generation = path.join(publishedDir, id);
    const evidence = path.join(generation, "land-place-evidence");
    mkdirSync(evidence, { recursive: true });
    writeFileSync(path.join(publishedDir, "ACTIVE"), JSON.stringify({ active_generation: id, previous_generation: null }));
    for (const name of ["manifest.json", "index.json", "reverse.json", "evidence.json"]) {
      writeFileSync(path.join(generation, name), JSON.stringify({ generation_id: id }));
    }
    for (let index = 0; index < 256; index++) {
      writeFileSync(path.join(evidence, `${index.toString(16).padStart(2, "0")}.json`), JSON.stringify({ generation_id: id, index }));
    }
  }
  const first = "a".repeat(64);
  const second = "b".repeat(64);
  materialize(first);
  await publishDatasetRelease(options);
  materialize(second);
  const incomplete = path.join(publishedDir, second, "land-place-evidence", "ff.json");
  rmSync(incomplete);
  await assert.rejects(publishDatasetRelease(options), /missing land-place-evidence\/ff.json/);
  materialize(second);
  await publishDatasetRelease(options);

  const active = await store.getJson("channels/staging.json");
  const pointer = await store.getJson(active.routes[activeRoute].object_key);
  assert.equal(pointer.active_generation, second);
  assert.equal(pointer.previous_generation, first);
  assert.ok(active.routes[`data/${datasetId}/${first}/land-place-evidence/ff.json`]);
  assert.equal((await publishDatasetRelease(options)).changed, false);

  await rollbackDatasetRelease({ datasetId, store, channel });
  const restored = await store.getJson("channels/staging.json");
  const restoredPointer = await store.getJson(restored.routes[activeRoute].object_key);
  assert.equal(restoredPointer.active_generation, first);
});

test("agency-lobbying-funding is promoted for R2 publication while the three name-bearing staged datasets stay internal", async (t) => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const registry = JSON.parse(readFileSync(path.join(repoRoot, "ops/first-class-refresh/r2-data-plane-datasets.json"), "utf8"));
  const byId = Object.fromEntries(registry.datasets.map((entry) => [entry.dataset_id, entry]));

  const promoted = byId["agency-lobbying-funding"];
  assert.ok(promoted, "agency-lobbying-funding entry exists");
  // wave4 is the verified lookup-tail release pin. This summary is published
  // by the warehouse writer and has no pin entry yet, so it uses wave3, the
  // same tier as the other civic-catalog exclusion (agency-mwbe-contract-share).
  assert.equal(promoted.tier, "wave3");
  assert.equal(promoted.git_commit, false);
  assert.notEqual(promoted.publish, false);
  const pin = JSON.parse(readFileSync(path.join(repoRoot, "ops/first-class-refresh/lookup-tail-release-pin.json"), "utf8"));
  assert.equal(pin.datasets.some((dataset) => dataset.dataset_id === "agency-lobbying-funding"), false);
  assert.deepEqual(promoted.paths, ["site/data/agency_lobbying_funding_by_agency.json"]);
  assert.ok((promoted.owner_files || []).includes("worker/src/lib/data_plane_production_head.mjs"));
  assert.notEqual(registryDatasetSkipReason(promoted, { rootDir: repoRoot }), "publish_disabled");

  for (const internalId of ["council-expense-funding", "lobbying-filings", "lobbying-awards-index"]) {
    const entry = byId[internalId];
    assert.ok(entry, `${internalId} exists`);
    assert.equal(entry.tier, "staged", internalId);
    assert.equal(entry.git_commit, false, internalId);
    assert.equal(entry.publish, false, internalId);
    assert.equal(registryDatasetSkipReason(entry, { rootDir: repoRoot }), "publish_disabled", internalId);
  }

  const work = mkdtempSync(path.join(os.tmpdir(), "cityscroll-r2-agency-lobbying-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const built = buildAgencyLobbyingFunding({
    organizations: {
      "org-1": [{
        report_year: "2026",
        lobbyist_typed_targets: [{ kind: "agency", agency: { canonical_id: "parks" } }],
        periodic_typed_targets: [],
        lobbyist_subjects: [{ key: "procurement" }],
        periodic_subjects: [],
      }],
    },
    links: [],
    awards: [],
    councilRows: [{
      agency_id: "parks",
      fiscal_year: 2026,
      awards: 5,
      dollars: 5000,
      organizations: 2,
      median_award: 1000,
      largest_programs: [{ program_name: "Parks", awards: 5, dollars: 5000 }],
    }],
    asOf: { lobbying: "2026-12-22", council_funding: "2026-12-20", awards: "2026-12-18" },
  });
  assert.ok(built.bytes.length < 1024 * 1024);

  const outFile = path.join(work, promoted.paths[0]);
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, built.bytes);

  const store = createLocalObjectStore(path.join(work, "store"));
  const pub = await publishDatasetRelease({
    datasetId: promoted.dataset_id,
    paths: promoted.paths,
    rootDir: work,
    store,
    channel: "staging",
  });
  assert.equal(pub.changed, true);

  const env = {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_CHANNEL: "staging",
    DATA_PLANE: asR2Bucket(store),
  };
  const loadChannel = createChannelManifestLoader({ ttlMs: 0 });
  const res = await handleDataPlaneRequest(
    new Request("https://cityscroll.org/data/agency_lobbying_funding_by_agency.json"),
    env,
    { loadChannel },
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-cityscroll-data-plane"), "r2");
  const served = await res.json();
  assert.equal(served.schema_version, 1);
  assert.equal(served.schema, "cityscroll.agency_lobbying_funding.v1");
  assert.equal(served.agencies.parks.lobbying.organizations_naming_agency, 1);
  assert.equal(served.agencies.parks.council_funding[0].awards, 5);
});

// 2026-12-30 00:48 UTC: a registry pass published housing areas read on August 5
// and Data health showed them as read that night.
test("a registry pass dates a release by when the file says its source was read", () => {
  const registry = JSON.parse(readFileSync(new URL("../ops/first-class-refresh/r2-data-plane-datasets.json", import.meta.url)));
  const entry = (id) => registry.datasets.find((row) => row.dataset_id === id);
  const said = (id, document) => documentReadAt(entry(id), "/checkout", (file) => {
    assert.equal(file, `/checkout/${entry(id).read_date.document}`);
    return JSON.stringify(document);
  });
  assert.equal(said("mih-project-lookup", { materialized_at: "2026-08-05T00:00:00.000Z" }), "2026-08-05T00:00:00.000Z");
  assert.equal(said("legal-code", { source: { observed_at: "2026-12-30T00:39:28.000Z" } }), "2026-12-30T00:39:28.000Z");
  assert.equal(said("agency-lobbying-funding", { agencies: { parks: { as_of: { lobbying: "2026-12-24" } } } }), "2026-12-24T00:00:00.000Z");
  assert.equal(said("official-committee-memberships-lookup", { vintage: "2026-08-05" }), "2026-08-05T00:00:00.000Z");
  assert.throws(() => said("dob-cofo-lookup", { rows: 1 }), /dob-cofo-lookup does not say when it was read/);
  assert.equal(documentReadAt({ dataset_id: "address-index" }), null);
  for (const row of registry.datasets.filter((item) => item.read_date)) {
    assert.ok(row.paths.some((file) => row.read_date.document === file || row.read_date.document.startsWith(`${file}/`)), row.dataset_id);
  }
});
