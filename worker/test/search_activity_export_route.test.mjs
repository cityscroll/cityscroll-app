// The search-activity export must be reachable through the Worker entry point,
// not only by calling its handler directly.
import assert from "node:assert/strict";
import { test } from "node:test";

import worker from "../src/worker.mjs";
import { SEARCH_ACTIVITY_EXPORT_PATH } from "../src/admin.mjs";

const url = (query = "") => `https://api.cityscroll.org${SEARCH_ACTIVITY_EXPORT_PATH}${query}`;
const bearer = (key) => ({ headers: { Authorization: `Bearer ${key}` } });

test("worker dispatch reaches the search-activity export with a valid admin key", async () => {
  const response = await worker.fetch(new Request(url("?limit=1"), bearer("secret")), { ADMIN_KEY: "secret" }, {});
  // No durable store is bound in this test, so the export handler itself answers 503.
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "no-durable-store" });
});

test("the routed export still fails closed", async () => {
  const wrong = await worker.fetch(new Request(url(), bearer("wrong")), { ADMIN_KEY: "secret" }, {});
  assert.equal(wrong.status, 401);
  const missing = await worker.fetch(new Request(url()), { ADMIN_KEY: "secret" }, {});
  assert.equal(missing.status, 401);
  const unset = await worker.fetch(new Request(url(), bearer("secret")), {}, {});
  assert.equal(unset.status, 404);
  const post = await worker.fetch(new Request(url(), { method: "POST", ...bearer("secret") }), { ADMIN_KEY: "secret" }, {});
  assert.equal(post.status, 405);
});
