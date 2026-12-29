import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { handleDataPlaneRequest } from "../src/lib/data_plane_origin.mjs";
import { vendorPaymentKey, vendorPaymentSlug } from "../src/lib/vendor_payments.mjs";

const COMMIT = "c".repeat(40);
const sha = (value) => createHash("sha256").update(value).digest("hex");
const AECOM = {
  slug: "aecom-usa-inc", name: "AECOM USA INC", names: [{ name: "AECOM USA INC", payments: 11834 }, { name: "AECOM USA, INC.", payments: 1 }],
  by_year: [{ fiscal_year: 2026, complete: true, payments: 11835, amount_usd: "108535490.43" }], lines: [], related: [],
};

/** A published release whose shard for AECOM is the only one with a payee. */
function published(payees = { AECOMUSAINC: AECOM }) {
  const files = { "index.json": { schema: "cityscroll.vendor_payments_index.v1" } };
  for (const [key, payee] of Object.entries(payees)) {
    files[`shards/${sha(key).slice(0, 2)}.json`] = { schema: "cityscroll.vendor_payments_shard.v1", build_commit: COMMIT, measure: "money_paid", payees: { [key]: payee } };
  }
  const objects = new Map();
  const routes = {};
  for (const [name, document] of Object.entries(files)) {
    const text = `${JSON.stringify(document)}\n`;
    objects.set(`objects/${sha(text)}`, text);
    routes[`data/vendor-payments/${name}`] = {
      dataset_id: "vendor-payments", release_id: "vendor-payments-1", object_key: `objects/${sha(text)}`, sha256: sha(text),
      bytes: Buffer.byteLength(text), content_type: "application/json",
    };
  }
  const reads = [];
  return {
    reads,
    manifest: { schema: "cityscroll.data_channel.v1", routes },
    env: {
      DATA_PLANE_ENABLED: "true",
      DATA_PLANE: { get: async (key) => { reads.push(key); return objects.has(key) ? { body: objects.get(key), json: async () => JSON.parse(objects.get(key)) } : null; } },
    },
  };
}

const ask = ({ env, manifest }, path, init) => handleDataPlaneRequest(new Request(`https://api.cityscroll.org${path}`, init), env, { loadChannel: async () => manifest });

test("one company's payments are served at its own address from one shard", async () => {
  const release = published();
  const response = await ask(release, "/data/vendor-payments/aecom-usa-inc.json");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /json/);
  const text = await response.text();
  assert.equal(response.headers.get("etag"), `"${sha(text)}"`);
  const document = JSON.parse(text);
  assert.equal(document.build_commit, COMMIT);
  assert.equal(document.schema, "cityscroll.vendor_payments.v1");
  assert.deepEqual([document.by_year[0].fiscal_year, document.by_year[0].payments, document.by_year[0].amount_usd], [2026, 11835, "108535490.43"]);
  assert.equal(document.payees, undefined);
  assert.equal(release.reads.length, 1);

  const again = await ask(release, "/data/vendor-payments/aecom-usa-inc.json", { headers: { "if-none-match": response.headers.get("etag") } });
  assert.equal(again.status, 304);
  const head = await ask(release, "/data/vendor-payments/aecom-usa-inc.json", { method: "HEAD" });
  assert.deepEqual([head.status, await head.text()], [200, ""]);
});

test("a name with no payment is not found, and the release's own files keep their addresses", async () => {
  const release = published();
  assert.equal((await ask(release, "/data/vendor-payments/no-such-company.json")).status, 404);
  assert.equal((await (await ask(release, "/data/vendor-payments/index.json")).json()).schema, "cityscroll.vendor_payments_index.v1");
  assert.equal(await ask({ ...release, manifest: { ...release.manifest, routes: {} } }, "/data/vendor-payments/aecom-usa-inc.json"), null);
  assert.equal(await ask(release, "/data/other/aecom-usa-inc.json"), null);
});

test("every spelling of a payee reaches the same key", () => {
  for (const spelling of ["AECOM USA INC", "AECOM USA, INC.", "Aecom  Usa Inc", "aecom-usa-inc"]) assert.equal(vendorPaymentKey(spelling), "AECOMUSAINC");
  assert.equal(vendorPaymentSlug("SHULMAN & HILL PLLC"), "shulman-and-hill-pllc");
  assert.equal(vendorPaymentKey(vendorPaymentSlug("SHULMAN & HILL PLLC")), vendorPaymentKey("SHULMAN AND HILL PLLC"));
});
