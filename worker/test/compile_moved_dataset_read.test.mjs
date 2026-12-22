import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { CHANNEL_SCHEMA } from "../src/lib/data_plane_manifest.mjs";
import { compileSub, rowsForCompiledQuery } from "../src/lib/compile.mjs";

function envFor(path, body, channel) {
  const bytes = Buffer.from(JSON.stringify(body));
  const sha = createHash("sha256").update(bytes).digest("hex");
  const manifest = JSON.stringify({
    schema: CHANNEL_SCHEMA,
    channel,
    routes: {
      [path]: {
        dataset_id: path,
        release_id: "20261222T000000Z-compiletest1",
        object_key: `objects/${sha}`,
        sha256: sha,
        bytes: bytes.length,
        content_type: "application/json; charset=utf-8",
      },
    },
  });
  const entries = new Map([
    [`channels/${channel}.json`, Buffer.from(manifest)],
    [`objects/${sha}`, bytes],
  ]);
  return {
    DATA_PLANE_ENABLED: "true",
    DATA_PLANE_CHANNEL: channel,
    DATA_PLANE: {
      async get(key) {
        const value = entries.get(key);
        if (!value) return null;
        return { body: value, async json() { return JSON.parse(value.toString("utf8")); } };
      },
    },
  };
}

test("mandate watches read agency obligations from the data store, not the public address", async () => {
  const compiled = compileSub({ lens: "mandates", filter: { agency_id: "agency:buildings" } }, "2026-12-22");
  assert.equal(compiled.url, "https://cityscroll.org/data/agency_obligations_lookup.json");
  assert.equal(compiled.readRows, undefined);
  assert.equal(compiled.routeReadModel, undefined);
  let publicFetches = 0;
  const fetchImpl = async () => {
    publicFetches += 1;
    return new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } });
  };
  const rows = await rowsForCompiledQuery(
    compiled,
    envFor("data/agency_obligations_lookup.json", { by_agency: {} }, "obligations-read"),
    fetchImpl,
  );
  assert.deepEqual(rows, []);
  assert.equal(publicFetches, 0);
});

test("a district activity query with no in-process reader uses the data store", async () => {
  const compiled = compileSub(
    { lens: "property", filter: { geography: "geography:community_district:M05" } },
    "2026-12-22",
  );
  assert.equal(compiled.routeReadModel.kind, "near-you");
  const bare = {
    url: compiled.url,
    params: {},
    idField: compiled.idField,
    transformRows: (payload) => (payload.marker === "district" ? [{ geography_item_id: "property:1" }] : []),
  };
  let publicFetches = 0;
  const rows = await rowsForCompiledQuery(
    bare,
    envFor("data/district_activity.json", { marker: "district" }, "district-activity-read"),
    async () => {
      publicFetches += 1;
      return new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } });
    },
  );
  assert.deepEqual(rows, [{ geography_item_id: "property:1" }]);
  assert.equal(publicFetches, 0);
});

test("district geography watches keep their in-process reader and do not fetch the public file", () => {
  const board = compileSub(
    { lens: "meetings", filter: { communityBoard: "community-board:manhattan-cb-05" } },
    "2026-12-22",
  );
  assert.equal(typeof board?.readRows, "function");
  assert.equal(board.routeReadModel.kind, "meetings");
  const place = compileSub(
    { lens: "property", filter: { geography: "geography:community_district:M05" } },
    "2026-12-22",
  );
  assert.equal(place.routeReadModel.kind, "near-you");
  assert.equal(place.readRows, undefined);
});
