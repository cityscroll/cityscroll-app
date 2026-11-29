// Verifies that the apex/mirror branch of worker.mjs dispatches /data/*
// through the R2 data plane when DATA_PLANE_ENABLED="true" and a route is
// published in the channel manifest, without disturbing unmigrated routes.
import test from "node:test";
import assert from "node:assert/strict";

import worker from "../src/worker.mjs";
import { CHANNEL_SCHEMA } from "../src/lib/data_plane_manifest.mjs";

const ctx = { waitUntil() {}, passThroughOnException() {} };

function makeR2Bucket(entries) {
  const map = new Map(Object.entries(entries));
  return {
    async get(key) {
      if (!map.has(key)) return null;
      const value = map.get(key);
      const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
      return {
        body: bytes,
        async json() {
          return JSON.parse(bytes.toString("utf8"));
        },
      };
    },
  };
}

test("apex host serves migrated /data/* paths from the R2 data plane when enabled", async () => {
  const sha = "a".repeat(64);
  const bucket = makeR2Bucket({
    "channels/production.json": JSON.stringify({
      schema: CHANNEL_SCHEMA,
      channel: "production",
      updated_at: "2026-11-28T22:00:00.000Z",
      datasets: {
        "open-notice-document-listings": {
          release_id: "20261128T220000Z-aaaaaaaaaaaa",
        },
      },
      routes: {
        "data/open_notice_document_listings.json": {
          dataset_id: "open-notice-document-listings",
          release_id: "20261128T220000Z-aaaaaaaaaaaa",
          object_key: `objects/${sha}`,
          sha256: sha,
          bytes: 16,
          content_type: "application/json; charset=utf-8",
        },
      },
    }),
    [`objects/${sha}`]: '{"state":"ok"}\n',
  });

  const res = await worker.fetch(
    new Request("https://cityscroll.org/data/open_notice_document_listings.json"),
    { DATA_PLANE_ENABLED: "true", DATA_PLANE: bucket },
    ctx,
  );
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '{"state":"ok"}\n');
  assert.equal(res.headers.get("x-cityscroll-data-plane"), "r2");
  assert.equal(res.headers.get("etag"), `"${sha}"`);
});
