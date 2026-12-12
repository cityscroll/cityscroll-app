import assert from "node:assert/strict";
import test from "node:test";

import { handleDataPlaneRequest } from "../src/lib/data_plane_origin.mjs";

const SHA = "a".repeat(64);

function bucket(objects) {
  return {
    async get(key) {
      const val = objects.get(key);
      if (val == null) return null;
      return { body: val };
    },
  };
}

function enabled(objects) {
  return { DATA_PLANE_ENABLED: "true", DATA_PLANE: bucket(objects) };
}

test("serves a content-addressed object when the data plane is on", async () => {
  const env = enabled(new Map([[`objects/${SHA}`, "pinned-bytes"]]));
  const hit = await handleDataPlaneRequest(new Request(`https://cityscroll.org/data/objects/${SHA}`), env);
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get("x-cityscroll-data-plane"), "r2");
  assert.equal(hit.headers.get("etag"), `"${SHA}"`);
  assert.match(hit.headers.get("cache-control"), /immutable/);
  assert.equal(await hit.text(), "pinned-bytes");

  const head = await handleDataPlaneRequest(new Request(`https://cityscroll.org/data/objects/${SHA}`, { method: "HEAD" }), env);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("x-cityscroll-data-plane"), "r2");
  assert.equal(await head.text(), "");
});

test("a missing object is a 404 and a non-digest is rejected", async () => {
  const env = enabled(new Map());
  const missing = await handleDataPlaneRequest(new Request(`https://cityscroll.org/data/objects/${SHA}`), env);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, "data_plane_object_missing");

  const bad = await handleDataPlaneRequest(new Request("https://cityscroll.org/data/objects/not-a-digest"), env);
  assert.equal(bad.status, 400);

  const upper = await handleDataPlaneRequest(new Request(`https://cityscroll.org/data/objects/${"A".repeat(64)}`), env);
  assert.equal(upper.status, 400);
});

test("object reads stay off until the data plane is enabled", async () => {
  const disabled = await handleDataPlaneRequest(
    new Request(`https://cityscroll.org/data/objects/${SHA}`),
    { DATA_PLANE: bucket(new Map([[`objects/${SHA}`, "pinned-bytes"]])) },
  );
  assert.equal(disabled, null);
});
