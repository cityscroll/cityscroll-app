// A City Record meeting listed by the newest published catalog must open even
// when the catalog bundled with the Pages deployment predates it.
import assert from "node:assert/strict";
import test from "node:test";
import edgeWorker, { isMeetingDocumentHtml, loadNewerSharedMeetingCatalog } from "../site/pages_edge.mjs";
import { buildSharedMeetingReadModelShardArtifacts } from "../site/shared_meeting_read_model_shards.mjs";
import { buildSharedMeetingReadModel } from "../site/shared_meeting_read_model.mjs";
import worker from "../worker/src/worker.mjs";
import { CHANNEL_SCHEMA } from "../worker/src/lib/data_plane_manifest.mjs";

const SCHEMA = "cityscroll.shared_meeting_read_model.v1";

function cityRecordRow(requestId, title) {
  const model = buildSharedMeetingReadModel({
    cityRecordRows: [{
      request_id: requestId,
      start_date: "2026-12-01T00:00:00.000",
      event_date: "2026-12-17T11:00:00.000",
      agency_name: "Transportation",
      type_of_notice_description: "Public Hearings",
      section_name: "Public Hearings and Meetings",
      short_title: title,
    }],
    now: "2026-12-01T12:00:00.000Z",
  });
  return model.rows.find((row) => row.meeting_id === `meeting:city_record:${requestId}`);
}

function catalog(generatedAt, rows) {
  return { schema: SCHEMA, version: 1, generated_at: generatedAt, rows, hearings: rows };
}

const OLD_ROW = cityRecordRow("20260922022", "Older published hearing");
const NEW_ROW = cityRecordRow("20261117024", "Dining Out NYC public hearings");
const bundled = catalog("2026-11-29T02:23:41.997Z", [OLD_ROW]);
const released = catalog("2026-12-01T12:50:54.552Z", [OLD_ROW, NEW_ROW]);
const { manifest, shards } = buildSharedMeetingReadModelShardArtifacts(released, { maxShardBytes: 1 << 20 });

function dataPlaneFetch(calls, { manifestDoc = manifest, shardDocs = shards, status = 200 } = {}) {
  return async (url) => {
    const { pathname } = new URL(url);
    calls.push(pathname);
    if (status !== 200) return new Response("unavailable", { status });
    if (pathname === "/data/shared_meeting_read_model.json") return Response.json(manifestDoc);
    const index = manifest.shards.findIndex((shard) => pathname === `/data/${shard.path}`);
    return index >= 0 ? Response.json(shardDocs[index]) : new Response("missing", { status: 404 });
  };
}

function meetingRequest(id) {
  return new Request(`https://cityscroll.org/meetings/${encodeURIComponent(id)}/`);
}

async function withFetch(impl, run) {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try { return await run(); } finally { globalThis.fetch = original; }
}

const env = { ASSETS: { fetch: async () => Response.json(bundled) } };

test("a meeting only in the newer data-plane release opens instead of returning 404", async () => {
  const calls = [];
  const response = await withFetch(dataPlaneFetch(calls), () => edgeWorker.fetch(meetingRequest(NEW_ROW.meeting_id), env));
  assert.equal(response.status, 200);
  assert.equal(isMeetingDocumentHtml(await response.text(), NEW_ROW.meeting_id), true);
  assert.ok(calls.includes("/data/shared_meeting_read_model.json"));
});

test("a meeting the bundled catalog holds never reads the data plane", async () => {
  const calls = [];
  const response = await withFetch(dataPlaneFetch(calls), () => edgeWorker.fetch(meetingRequest(OLD_ROW.meeting_id), env));
  assert.equal(response.status, 200);
  assert.deepEqual(calls, []);
});

test("an id absent from both catalogs stays a 404 and reads only the small index", async () => {
  const calls = [];
  const response = await withFetch(dataPlaneFetch(calls), () => edgeWorker.fetch(meetingRequest("meeting:city_record:20990101001"), env));
  assert.equal(response.status, 404);
  assert.ok(calls.every((path) => path === "/data/shared_meeting_read_model.json" || path.startsWith("/data/shared_meeting_read_model/")));
});

test("an unreachable data plane leaves the not-found result", async () => {
  for (const impl of [dataPlaneFetch([], { status: 503 }), async () => { throw new Error("offline"); }]) {
    const response = await withFetch(impl, () => edgeWorker.fetch(meetingRequest(NEW_ROW.meeting_id), env));
    assert.equal(response.status, 404);
  }
});

test("a release that is not newer than the bundle is not expanded into shards", async () => {
  const calls = [];
  const stale = catalog("2026-11-28T00:00:00.000Z", [OLD_ROW]);
  const staleArtifacts = buildSharedMeetingReadModelShardArtifacts(stale, { maxShardBytes: 1 << 20 });
  const result = await loadNewerSharedMeetingCatalog(bundled, {
    fetchImpl: dataPlaneFetch(calls, { manifestDoc: staleArtifacts.manifest, shardDocs: staleArtifacts.shards }),
  });
  assert.equal(result, null);
  assert.deepEqual(calls, ["/data/shared_meeting_read_model.json"]);
});

test("the API host serves a published release and answers 404 when none is listed", async () => {
  const sha = "b".repeat(64);
  const body = JSON.stringify(manifest);
  const bucket = {
    async get(key) {
      const files = {
        "channels/production.json": JSON.stringify({
          schema: CHANNEL_SCHEMA,
          channel: "production",
          routes: {
            "data/shared_meeting_read_model.json": {
              dataset_id: "shared-meeting-read-model", release_id: "r1", object_key: `objects/${sha}`,
              sha256: sha, bytes: Buffer.byteLength(body), content_type: "application/json; charset=utf-8",
            },
          },
        }),
        [`objects/${sha}`]: body,
      };
      if (!(key in files)) return null;
      return { body: files[key], async json() { return JSON.parse(files[key]); } };
    },
  };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const workerEnv = { DATA_PLANE_ENABLED: "true", DATA_PLANE: bucket };
  const served = await worker.fetch(new Request("https://api.cityscroll.org/data/shared_meeting_read_model.json"), workerEnv, ctx);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("x-cityscroll-data-plane"), "r2");
  assert.equal((await served.json()).generated_at, released.generated_at);
  const unlisted = await worker.fetch(new Request("https://api.cityscroll.org/data/other.json"), workerEnv, ctx);
  assert.equal(unlisted.status, 404);
  const disabled = await worker.fetch(new Request("https://api.cityscroll.org/data/shared_meeting_read_model.json"), {}, ctx);
  assert.equal(disabled.status, 404);
});
