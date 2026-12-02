/**
 * The release-group read namespace lives inside the existing /data/ handler of
 * the shared Worker entry. The four Desk admin routes that share that entry
 * keep their gate and response whether or not group reads are on.
 */
import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";

import worker from "../src/worker.mjs";
import { localStoreBucket } from "../../tools/hydrate_procurement_release.mjs";

const ctx = { waitUntil() {}, passThroughOnException() {} };

test("the Desk and admin routes that share the Worker entry are unchanged by the release namespace", async () => {
  const withReadsEnv = { DATA_PLANE_ENABLED: "true", DATA_PLANE_GROUP_READS: "true", DATA_PLANE: localStoreBucket(os.tmpdir()) };
  for (const adminPath of ["/admin/digest-shadow", "/admin/ops-contract", "/admin/performance", "/admin/reliability/ops-health"]) {
    const withReads = await worker.fetch(new Request(`https://api.cityscroll.org${adminPath}`), withReadsEnv, ctx);
    const without = await worker.fetch(new Request(`https://api.cityscroll.org${adminPath}`), {}, ctx);
    assert.equal(withReads.status, without.status, adminPath);
    assert.equal(await withReads.text(), await without.text(), `${adminPath} answers the same body`);
    assert.ok([401, 403, 404, 405, 503].includes(withReads.status), `${adminPath} stays behind its own gate (${withReads.status})`);
  }
});

test("the API host answers the release namespace and never invents a Pages fallback for it", async () => {
  const off = await worker.fetch(new Request("https://api.cityscroll.org/data/releases/procurement/head.json"), { DATA_PLANE_ENABLED: "true", DATA_PLANE: localStoreBucket(os.tmpdir()) }, ctx);
  assert.equal(off.status, 404);
  assert.equal((await off.json()).error, "group_reads_disabled");
  const on = await worker.fetch(new Request("https://api.cityscroll.org/data/releases/procurement/head.json"), { DATA_PLANE_ENABLED: "true", DATA_PLANE_GROUP_READS: "true", DATA_PLANE: localStoreBucket(os.tmpdir()) }, ctx);
  assert.equal(on.status, 404);
  assert.equal((await on.json()).error, "no_active_group");
});
