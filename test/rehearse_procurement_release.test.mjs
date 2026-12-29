/**
 * The off-production rehearsal: stage, promote, read back through the Worker
 * route, the Pages document and the contracts API, promote a second group, roll
 * the whole group back and forward. Runs on a synthetic miniature of the
 * materialized files in a local store; nothing reaches a remote bucket.
 */
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { createLocalObjectStore } from "../tools/publish_data_release.mjs";
import { rehearseProcurementRelease } from "../tools/rehearse_procurement_release.mjs";
import { minimalRegisteredContractAnalyticsSummary } from "./helpers/build_registered_contract_analytics_summary.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOW = new Date();
const isoAt = (offsetMinutes) => new Date(NOW.getTime() + offsetMinutes * 60_000).toISOString();
const parity = JSON.parse(readFileSync(path.join(REPO, "test/fixtures/procurement-detail-parity/ct107120258801626.json"), "utf8"));
const PROCUREMENT_ID = parity.object.procurement_id;

function writeSourceRoot(root) {
  mkdirSync(path.join(root, "site/data/shared_procurement_read_model"), { recursive: true });
  mkdirSync(path.join(root, "ops/first-class-refresh"), { recursive: true });
  cpSync(path.join(REPO, "site/data/source_contracts.json"), path.join(root, "site/data/source_contracts.json"));
  cpSync(path.join(REPO, "ops/first-class-refresh/r2-data-plane-datasets.json"), path.join(root, "ops/first-class-refresh/r2-data-plane-datasets.json"));
  const shardBodies = [
    { schema: "cityscroll.shared_procurement_read_model_shard.v1", version: 1, shard_id: "000", rows: [parity.object], observations: parity.observations },
    { schema: "cityscroll.shared_procurement_read_model_shard.v1", version: 1, shard_id: "001", rows: [], observations: [] },
  ];
  const shards = shardBodies.map((body, index) => {
    const text = `${JSON.stringify(body, null, 2)}\n`;
    writeFileSync(path.join(root, `site/data/shared_procurement_read_model/shard-00${index}.json`), text);
    return { path: `shared_procurement_read_model/shard-00${index}.json`, bytes: Buffer.byteLength(text), row_count: body.rows.length };
  });
  writeFileSync(path.join(root, "site/data/shared_procurement_read_model.json"), JSON.stringify({
    schema: "cityscroll.shared_procurement_read_model.v1",
    version: 1,
    generated_at: isoAt(-60),
    sources: [],
    representation: "sharded",
    shards,
    procurement_shard_by_id: { [PROCUREMENT_ID]: shards[0].path },
  }));
  writeFileSync(path.join(root, "site/data/money_award_links.json"), JSON.stringify({
    schema: "cityscroll.money_award_links.v1", generated_at: isoAt(-30), count: 1, solicitations: [{ request_id: "r-1" }],
  }));
  writeFileSync(path.join(root, "site/data/analytics_registered_contracts.json"), JSON.stringify({
    schema: "cityscroll.analytical_projection.v1",
    generated_at: isoAt(-60),
    snapshot_date: isoAt(-60).slice(0, 10),
    population_definition: "fixture",
    source_population: { normalized_unique_contracts: 1, source_tag: "fixture" },
    rows: [{
      prime_contract_id: "CT107120258801626", agency: "Agency A", prime_vendor: "Vendor", registration_fiscal_year: 2027,
      contract_amount_band: "$100,000–$999,999", current_registered_amount: 120000, original_registered_amount: 120000, city_record_match: "exact",
    }],
  }));
  writeFileSync(
    path.join(root, "site/data/registered_contract_analytics_summaries.json"),
    JSON.stringify(minimalRegisteredContractAnalyticsSummary()),
  );
}

test("two groups promote, read back and roll back with every surface naming the same group id", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cityscroll-rehearsal-test-"));
  try {
    const source = path.join(dir, "source");
    writeSourceRoot(source);
    const receipt = await rehearseProcurementRelease({
      sourceRoot: source,
      scratchDir: path.join(dir, "scratch"),
      channel: "staging",
      anchorId: PROCUREMENT_ID,
      producerCommit: "c".repeat(40),
      now: () => new Date(NOW),
    });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.store_kind, "local");
    assert.notEqual(receipt.group_a, receipt.group_b);
    assert.equal(receipt.committed_copy_reads, 0);
    assert.equal(receipt.non_projection_network_reads, 0);
    const readbacks = receipt.steps.filter((step) => step.step.startsWith("readback"));
    assert.deepEqual(readbacks.map((step) => step.group_id), [receipt.group_a, receipt.group_b, receipt.group_a, receipt.group_b]);
    for (const step of readbacks) {
      assert.equal(step.pages_document.group, step.group_id);
      assert.equal(step.contracts_api.group, step.group_id);
      assert.equal(step.route.files_verified, 4, "manifest, two shards and the award links");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the rehearsal refuses the production channel and a scratch directory inside the checkout", async () => {
  await assert.rejects(rehearseProcurementRelease({ scratchDir: "/tmp/x", channel: "production" }), /never runs on the production channel/);
  await assert.rejects(rehearseProcurementRelease({ scratchDir: path.join(REPO, ".artifacts/rehearsal") }), /outside the checkout/);
});

test("a rehearsal against a supplied store leaves the production pointer byte-identical", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cityscroll-rehearsal-store-test-"));
  try {
    const source = path.join(dir, "source");
    writeSourceRoot(source);
    const store = createLocalObjectStore(path.join(dir, "remote-like"));
    const production = Buffer.from(`${JSON.stringify({ schema: "cityscroll.data_plane_channel.v1", channel: "production", datasets: {}, routes: {} })}\n`);
    await store.put("channels/production.json", production);
    const receipt = await rehearseProcurementRelease({
      sourceRoot: source,
      scratchDir: path.join(dir, "scratch"),
      channel: "staging",
      anchorId: PROCUREMENT_ID,
      producerCommit: "c".repeat(40),
      now: () => new Date(NOW),
      store,
      verifyBytes: false,
    });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.production_pointer_unchanged, true);
    assert.deepEqual(await store.getBytes("channels/production.json"), production);
    assert.ok(await store.getBytes("channels/staging.json"), "the staging pointer was written");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
