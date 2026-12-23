import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  measureCheckbookOverlap,
  normalizeCheckbookContractRows,
  selectCheckbookContractsForGraph,
  sha256Json,
} from "../warehouse/lib/checkbook_contracts.mjs";
import { parseContractTransactions } from "../worker/src/lib/checkbook_lifecycle.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";
import {
  loadSourceContracts,
  readRetainedVintage,
} from "../tools/source_contracts.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const FIXTURE = join(ROOT, "warehouse/fixtures/checkbook-contracts/collector.json");
const PUBLIC_RECEIPT = join(ROOT, "warehouse/receipts/proof/checkbook_contracts_population_latest.json");
const PROCUREMENT_SPINE = join(ROOT, "site/data/procurement_spine_sources.json");

function fixtureRows() {
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8"));
  return Object.entries(fixture.pages).flatMap(([key, xml]) => {
    const year = key.split(":")[0];
    return parseContractTransactions(xml).map((row) => ({ ...row, sourceFiscalYears: [year] }));
  });
}

describe("Checkbook Contracts normalization", () => {
  it("reads current live field names and collapses prime/subvendor slices by exact contract id", () => {
    const parsed = fixtureRows();
    assert.equal(parsed[0].agency, "Department of Alpha");
    assert.equal(parsed[0].pin, "10026P0001001");
    assert.equal(parsed[0].vendor, "Alpha & Prime LLC");
    assert.equal(parsed[1].subVendor, "Alpha Subcontractor Inc");

    const normalized = normalizeCheckbookContractRows(parsed);
    assert.equal(normalized.counts.input_slices, 3);
    assert.equal(normalized.counts.unique_contracts, 2);
    assert.equal(normalized.counts.duplicate_slices_collapsed, 1);
    assert.equal(normalized.counts.prime_slices, 2);
    assert.equal(normalized.counts.subvendor_slices, 1);
    assert.equal(normalized.rows[0].contract_id, "CT-ALPHA");
    assert.equal(normalized.rows[0].subvendor_count, 1);
    assert.equal(normalized.rows[0].prime_vendor, "Alpha & Prime LLC");
  });

  it("measures only exact contract/PIN overlap and keeps names out of identity", () => {
    const rows = normalizeCheckbookContractRows(fixtureRows()).rows;
    const passport = [
      { contract_id: "CT-ALPHA", epin: "10026P0001001", vendor: "Completely Different Name" },
    ];
    const cityRecord = [
      { request_id: "award-alpha", start_date: "2026-05-02", pin: "10026P0001001", vendor_name: "Another Name" },
      { request_id: "award-other", start_date: "2026-05-02", pin: "99999", vendor_name: "Alpha Prime LLC" },
    ];
    const measurement = measureCheckbookOverlap(rows, passport, cityRecord);
    assert.equal(measurement.exact_overlap_buckets.passport_and_city_record, 1);
    assert.equal(measurement.exact_overlap_buckets.new_unique, 1);
    assert.equal(measurement.passport.by_contract_id, 1);
    assert.equal(measurement.city_record.matched_modern_awards, 1);
    assert.equal(measurement.new_unique_contract_ids, 1);

    const selection = selectCheckbookContractsForGraph(rows, passport, cityRecord, { cap: 2 });
    assert.equal(selection.selected_rows, 2);
    assert.deepEqual(selection.selected_buckets, {
      passport_and_city_record: 1,
      passport_only: 0,
      city_record_only: 0,
      new_unique: 1,
    });
  });
});

describe("Checkbook Contracts fixture collector", () => {
  it("checkpoints pages, records the denominator, and resumes without refetching", async () => {
    await withTempDir("checkbook-contracts-test", async (stage) => {
      const receipt = join(stage, "receipt.json");
      const snapshot = join(stage, "normalized.json");
      const command = [
        "warehouse/scripts/checkbook_contracts.mjs",
        "--from-fixture",
        "--fiscal-years", "2026",
        "--page-size", "2",
        "--graph-cap", "2",
        "--stage-dir", stage,
        "--receipt", receipt,
        "--snapshot", snapshot,
      ];
      const first = spawnSync(process.execPath, command, { cwd: ROOT, encoding: "utf8" });
      assert.equal(first.status, 0, first.stderr);
      const firstReceipt = JSON.parse(readFileSync(receipt, "utf8"));
      assert.equal(firstReceipt.status, "complete");
      assert.equal(firstReceipt.population.api_transaction_rows, 3);
      assert.equal(firstReceipt.population.normalized_unique_contracts, 2);
      assert.equal(firstReceipt.population.duplicate_slices_collapsed, 1);
      assert.equal(firstReceipt.graph_slice.row_count, 2);
      assert.equal(firstReceipt.paging.fetched_pages, 2);
      assert.equal(firstReceipt.paging.checkpoint_hits, 0);

      const implicitReuse = spawnSync(process.execPath, command, { cwd: ROOT, encoding: "utf8" });
      assert.notEqual(implicitReuse.status, 0);
      assert.match(implicitReuse.stderr, /use --resume .* or --refresh/i);

      const second = spawnSync(process.execPath, [...command, "--resume"], { cwd: ROOT, encoding: "utf8" });
      assert.equal(second.status, 0, second.stderr);
      const resumed = JSON.parse(readFileSync(receipt, "utf8"));
      assert.equal(resumed.paging.fetched_pages, 0);
      assert.equal(resumed.paging.checkpoint_hits, 2);
      assert.equal(resumed.checksums.normalized_contracts_sha256, firstReceipt.checksums.normalized_contracts_sha256);
    });
  });

  it("retries transient HTTP 403/429/503 responses and fails closed on persistent or anti-bot 403", async () => {
    await withTempDir("checkbook-contracts-http-retry", async (stage) => {
      const mockPublisher = join(stage, "mock-contracts.mjs");
      writeFileSync(mockPublisher, `
        import { readFileSync } from "node:fs";
        const fixture = JSON.parse(readFileSync(process.env.MOCK_CONTRACTS_FIXTURE, "utf8"));
        const calls = new Map();
        globalThis.fetch = async (_url, init) => {
          const body = String(init.body);
          const year = body.match(/<name>fiscal_year<\\/name>[\\s\\S]*?<value>(\\d+)<\\/value>/)[1];
          const from = Number(body.match(/<records_from>(\\d+)<\\/records_from>/)[1]);
          const key = \`\${year}:\${from}\`;
          const n = (calls.get(key) || 0) + 1;
          calls.set(key, n);
          const failOffset = Number(process.env.MOCK_HTTP_OFFSET || 0);
          const failAttempts = Number(process.env.MOCK_HTTP_ATTEMPTS || 0);
          if (from === failOffset && n <= failAttempts) {
            return {
              ok: false,
              status: Number(process.env.MOCK_HTTP_STATUS),
              headers: new Headers(),
              text: async () => process.env.MOCK_HTTP_BODY || "",
            };
          }
          const xml = fixture.pages[key];
          if (!xml) throw new Error("missing fixture page " + key);
          return { ok: true, status: 200, headers: new Headers(), text: async () => xml };
        };
      `);
      const runCase = (name, envOverrides) => {
        const dir = join(stage, name);
        const receipt = join(dir, "receipt.json");
        const snapshot = join(dir, "normalized.json");
        const result = spawnSync(process.execPath, [
          "--import", mockPublisher,
          "warehouse/scripts/checkbook_contracts.mjs",
          "--refresh",
          "--fiscal-years", "2026",
          "--page-size", "2",
          "--delay-ms", "1200",
          "--graph-cap", "2",
          "--stage-dir", dir,
          "--receipt", receipt,
          "--snapshot", snapshot,
        ], {
          cwd: ROOT,
          encoding: "utf8",
          env: {
            ...process.env,
            MOCK_CONTRACTS_FIXTURE: FIXTURE,
            ...envOverrides,
          },
        });
        return { result, receipt: JSON.parse(readFileSync(receipt, "utf8")) };
      };

      const transient403Offset3 = runCase("transient-403-offset3", {
        MOCK_HTTP_OFFSET: "3",
        MOCK_HTTP_STATUS: "403",
        MOCK_HTTP_ATTEMPTS: "1",
      });
      assert.equal(transient403Offset3.result.status, 0, transient403Offset3.result.stderr);
      assert.match(transient403Offset3.result.stderr, /Checkbook HTTP 403 for FY2026 offset 3 \(attempt 1\/3\)/);
      assert.equal(transient403Offset3.receipt.status, "complete");
      assert.equal(transient403Offset3.receipt.paging.fetched_pages, 2);

      for (const status of ["429", "503"]) {
        const transient = runCase(`transient-${status}`, {
          MOCK_HTTP_OFFSET: "1",
          MOCK_HTTP_STATUS: status,
          MOCK_HTTP_ATTEMPTS: "1",
        });
        assert.equal(transient.result.status, 0, transient.result.stderr);
        assert.match(transient.result.stderr, new RegExp(`Checkbook HTTP ${status} for FY2026 offset 1 \\(attempt 1/3\\)`));
        assert.equal(transient.receipt.status, "complete");
      }

      const persistent403 = runCase("persistent-403", {
        MOCK_HTTP_OFFSET: "1",
        MOCK_HTTP_STATUS: "403",
        MOCK_HTTP_ATTEMPTS: "3",
      });
      assert.notEqual(persistent403.result.status, 0);
      assert.match(persistent403.result.stderr, /Checkbook HTTP 403 for FY2026 offset 1/);
      assert.equal(persistent403.receipt.status, "failed");

      const badRequest400 = runCase("bad-request-400", {
        MOCK_HTTP_OFFSET: "1",
        MOCK_HTTP_STATUS: "400",
        MOCK_HTTP_ATTEMPTS: "1",
      });
      assert.notEqual(badRequest400.result.status, 0);
      assert.match(badRequest400.result.stderr, /Checkbook HTTP 400 for FY2026 offset 1/);
      assert.doesNotMatch(badRequest400.result.stderr, /retrying the same page/);
      assert.equal(badRequest400.receipt.status, "failed");

      const antiBot403 = runCase("antibot-403", {
        MOCK_HTTP_OFFSET: "1",
        MOCK_HTTP_STATUS: "403",
        MOCK_HTTP_ATTEMPTS: "3",
        MOCK_HTTP_BODY: "<html>Incapsula incident ID: 999</html>",
      });
      assert.notEqual(antiBot403.result.status, 0);
      assert.match(antiBot403.result.stderr, /anti-bot challenge; refusing to retry/);
      assert.doesNotMatch(antiBot403.result.stderr, /retrying the same page/);
      assert.equal(antiBot403.receipt.status, "failed");
    });
  });
});

describe("Checkbook Contracts published graph", () => {
  it("exceeds the historical cap with an exact-key population receipt", () => {
    const receipt = JSON.parse(readFileSync(PUBLIC_RECEIPT, "utf8"));
    const spine = JSON.parse(readFileSync(PROCUREMENT_SPINE, "utf8"));
    const rows = spine.rows?.checkbook_contracts || [];

    assert.ok(rows.length > 500, `expected more than 500 graph rows, got ${rows.length}`);
    assert.equal(rows.length, receipt.graph_slice.row_count);
    assert.equal(rows.length, spine.materialization.checkbook_contracts.graph_rows);
    assert.equal(sha256Json(rows), receipt.checksums.committed_graph_slice_sha256);
    assert.equal(new Set(rows.map((row) => row.contract_id)).size, rows.length);
    assert.ok(rows.every((row) => row.exact_key_status?.contract_id === "exact"));
    assert.equal(receipt.identity_policy.authority_keys, "exact contract_id and exact PIN/EPIN only");
  });
});

describe("Checkbook Contracts source-contract vintage", () => {
  it("declares retained vintage that resolves under the 45-day registration-driven contract", () => {
    const registry = loadSourceContracts();
    const contract = registry.contracts.find((entry) => entry.id === "checkbook-contracts");
    assert.equal(contract.max_stale_days, 45);
    assert.equal(contract.freshness_contract.max_stale_days, 45);
    assert.equal(contract.freshness_contract.serving_max_age_days, 45);
    assert.match(
      contract.publisher_cadence,
      /Registration-driven ongoing updates; no fixed daily publication promise \(Checkbook API\)/,
    );
    const vintage = readRetainedVintage(contract.freshness_contract.retained_vintage);
    assert.equal(vintage.field, "snapshot_date");
    assert.ok(vintage.at, "retained vintage must resolve against the analytics snapshot");
    assert.match(String(vintage.at), /^\d{4}-\d{2}-\d{2}/);
  });
});
