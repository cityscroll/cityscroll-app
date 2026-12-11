import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  isAgencyRelationshipsDataPath,
  normalizeServedDataPath,
} from "../src/lib/data_plane_manifest.mjs";
import {
  createChannelManifestLoader,
  handleDataPlaneRequest,
} from "../src/lib/data_plane_origin.mjs";

test("normalizes valid /agencies/<slug>/relationships-data.json paths and rejects traversal or HTML", () => {
  assert.equal(isAgencyRelationshipsDataPath("/agencies/education/relationships-data.json"), true);
  assert.equal(
    normalizeServedDataPath("/agencies/education/relationships-data.json"),
    "agencies/education/relationships-data.json",
  );
  assert.equal(isAgencyRelationshipsDataPath("/agencies/education/index.html"), false);
  assert.equal(isAgencyRelationshipsDataPath("/agencies/../secrets/relationships-data.json"), false);
  assert.equal(normalizeServedDataPath("/agencies/education/index.html"), null);
});

test("serves /agencies/<slug>/relationships-data.json from R2 when migrated and falls back otherwise", async () => {
  const payload = JSON.stringify({
    schema: "cityscroll.agency_relationships_data.v1",
    view: { id: "education" },
  });
  const digest = createHash("sha256").update(payload).digest("hex");
  const channel = {
    schema: "cityscroll.data_plane_channel.v1",
    channel: "production",
    routes: {
      "agencies/education/relationships-data.json": {
        dataset_id: "agency-relationships-data",
        release_id: "2026-12-11T000000Z",
        sha256: digest,
        object_key: `objects/${digest}`,
        content_type: "application/json; charset=utf-8",
        bytes: Buffer.byteLength(payload),
      },
    },
  };
  const objects = new Map([
    ["channels/production.json", JSON.stringify(channel)],
    [`objects/${digest}`, payload],
  ]);
  const env = {
    DATA_PLANE_R2_ENABLED: "true",
    DATA_PLANE: {
      async get(key) {
        const val = objects.get(key);
        if (val == null) return null;
        return {
          body: val,
          async json() { return JSON.parse(val); },
          async text() { return val; },
        };
      },
    },
  };
  const hit = await handleDataPlaneRequest(
    new Request("https://cityscroll.org/agencies/education/relationships-data.json"),
    env,
    { loadChannel: createChannelManifestLoader({ ttlMs: 0 }) },
  );
  assert.ok(hit);
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get("x-cityscroll-data-plane"), "r2");
  assert.equal(await hit.text(), payload);

  const miss = await handleDataPlaneRequest(
    new Request("https://cityscroll.org/agencies/parks/relationships-data.json"),
    env,
    { loadChannel: createChannelManifestLoader({ ttlMs: 0 }) },
  );
  assert.equal(miss, null);

  const htmlRoute = await handleDataPlaneRequest(
    new Request("https://cityscroll.org/agencies/education/"),
    env,
    { loadChannel: createChannelManifestLoader({ ttlMs: 0 }) },
  );
  assert.equal(htmlRoute, null);
});
