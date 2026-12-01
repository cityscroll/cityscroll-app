// The API host serves data-plane releases so the Pages edge can read a release
// newer than its bundled static catalog (see test/meeting_route_data_plane_release.test.mjs).
import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/worker.mjs";
import { CHANNEL_SCHEMA } from "../src/lib/data_plane_manifest.mjs";

const GENERATED_AT = "2026-12-01T12:50:54.552Z";
const manifest = {
  schema: "cityscroll.shared_meeting_read_model.v1",
  version: 1,
  generated_at: GENERATED_AT,
  representation: "sharded",
  shards: [],
};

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
  assert.equal((await served.json()).generated_at, GENERATED_AT);
  const unlisted = await worker.fetch(new Request("https://api.cityscroll.org/data/other.json"), workerEnv, ctx);
  assert.equal(unlisted.status, 404);
  const disabled = await worker.fetch(new Request("https://api.cityscroll.org/data/shared_meeting_read_model.json"), {}, ctx);
  assert.equal(disabled.status, 404);
});
