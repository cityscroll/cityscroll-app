import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";
import { stagePaymentPopulationFixture } from "./helpers/payment_population_fixture.mjs";

import {
  groupPaymentsByAgency,
  normalizeCheckbookPaymentRows,
  parseCheckbookPaymentTransactions,
  paymentTransactionId,
  reconcilePaymentPartition,
} from "../warehouse/lib/checkbook_payment_population.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const FIXTURE = join(ROOT, "warehouse/fixtures/checkbook-payment-population/collector.json");

function fixtureRows() {
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8"));
  return Object.values(fixture.pages).flatMap(parseCheckbookPaymentTransactions);
}

describe("independent Checkbook payment population", () => {
  it("preserves source fields and negative reversal rows", () => {
    const rows = fixtureRows();
    assert.equal(rows.length, 4);
    assert.equal(rows[0].payee_name, "Alpha & Sons");
    assert.equal(rows[1].check_amount, "-25.50");
    assert.equal(rows[1].document_id, "20260000002-1-DSB-AD");
    const normalized = normalizeCheckbookPaymentRows(rows);
    assert.equal(normalized.counts.normalized_rows, 4);
    assert.equal(normalized.counts.reversal_rows, 1);
    assert.equal(normalized.rows.find((row) => row.is_reversal).check_amount, -25.5);
    assert.equal(normalized.rows[0].source_system, "checkbook_payment_population");
    assert.ok(JSON.parse(normalized.rows[0].source_fields_json).budget_code);
  });

  it("creates deterministic identities and measures duplicates without dropping evidence", () => {
    const [first] = fixtureRows();
    const reordered = Object.fromEntries(Object.entries(first).reverse());
    assert.equal(paymentTransactionId(first), paymentTransactionId(reordered));
    const normalized = normalizeCheckbookPaymentRows([first, reordered]);
    assert.equal(normalized.rows.length, 2);
    assert.equal(normalized.counts.unique_transaction_ids, 1);
    assert.equal(normalized.counts.duplicate_transaction_rows, 2);
  });

  it("reconciles source row count and net amount, including reversals", () => {
    const source = fixtureRows();
    const normalized = normalizeCheckbookPaymentRows(source).rows;
    const reconciliation = reconcilePaymentPartition({ sourceRecordCount: 4, sourceRows: source, normalizedRows: normalized });
    assert.equal(reconciliation.source_net_check_amount, 500);
    assert.equal(reconciliation.normalized_net_check_amount, 500);
    assert.equal(reconciliation.reconciled, true);
    const groups = groupPaymentsByAgency(normalized);
    assert.deepEqual(groups.map((group) => group.agency), ["Department of Beta", "Unknown / not published", "Department of Alpha"]);
  });
});

describe("payment population analytical projection", () => {
  it("marks a single-contract aggregate incomplete when any payment lacks a contract ID", async () => {
    await withTempDir("checkbook-payment-contract-completeness", async (stage) => {
      const input = join(stage, "payments.csv");
      const receipt = join(stage, "receipt.json");
      const output = join(stage, "projection.json");
      const rows = [
        "agency,payee_name,fiscal_year,check_amount,contract_id",
        "Parks,North Coast LLC,2026,25.50,CT-1",
        "Parks,North Coast LLC,2026,-5.50,",
        "Health,North Coast LLC,2026,13,CT-2",
      ];
      const csv = `${rows.join("\n")}\n`;
      writeFileSync(input, csv);
      writeFileSync(receipt, JSON.stringify({
        status: "complete",
        source: { acquisition_mode: "fixture", pulled_at: "2026-08-26T12:00:00.000Z" },
        conversion: { csv: { row_count: 3 } },
        population: { normalized_rows: 3 },
        reconciliation: { reconciled: true, normalized_rows: 3 },
        checksums: { normalized_csv_sha256: createHash("sha256").update(csv).digest("hex") },
      }));
      const run = spawnSync(process.execPath, [
        "tools/build_analytical_payments.mjs", "--input", input, "--receipt", receipt, "--output", output,
      ], { cwd: ROOT, encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      const projected = JSON.parse(readFileSync(output, "utf8"));
      assert.deepEqual(projected.rows.map((row) => [
        row.agency, row.contract_id, row.contract_id_complete, row.actual_payment_amount,
      ]), [["Health", "CT-2", true, 13], ["Parks", "CT-1", false, 20]]);
    });
  });

  it("projects a staged fixture population and rejects tampered or undated inputs", async () => {
    await withTempDir("checkbook-payment-population-test", async (stage) => {
      const receipt = join(stage, "receipt.json");
      const output = join(stage, "payments.csv");
      const { receipt: body } = stagePaymentPopulationFixture({
        fixturePath: FIXTURE,
        fiscalYears: [2026],
        pageSize: 2,
        outputPath: output,
        receiptPath: receipt,
        pulledAt: "2026-08-26T12:00:00.000Z",
      });
      assert.equal(body.status, "complete");
      assert.equal(body.population_contract.id, "cityscroll.checkbook.payments.fiscal_year.v1");
      assert.equal(body.population.publisher_record_count, 4);
      assert.equal(body.reconciliation.reconciled, true);
      assert.equal(body.population.reversal_rows, 1);
      assert.equal(body.reconciliation.source_net_check_amount, 500);
      assert.equal(body.source.acquisition_mode, "fixture");
      assert.ok(existsSync(output));
      assert.equal(readFileSync(output, "utf8").trim().split("\n").length, 5);
      assert.equal(body.source.pulled_at, "2026-08-26T12:00:00.000Z");
      const publicProjection = join(ROOT, "site/data/analytics_payments.json");
      const lastGoodPublicProjection = readFileSync(publicProjection, "utf8");
      const publicResult = spawnSync(process.execPath, [
        "tools/build_analytical_payments.mjs", "--input", output, "--receipt", receipt,
      ], { cwd: ROOT, encoding: "utf8" });
      assert.notEqual(publicResult.status, 0);
      assert.match(publicResult.stderr, /public .* requires live-publisher .* provenance/i);
      assert.equal(readFileSync(publicProjection, "utf8"), lastGoodPublicProjection);
      const projection = join(stage, "projection.json");
      const project = () => spawnSync(process.execPath, [
        "tools/build_analytical_payments.mjs", "--input", output,
        "--receipt", receipt, "--output", projection,
      ], { cwd: ROOT, encoding: "utf8" });
      assert.equal(project().status, 0);
      const projected = readFileSync(projection, "utf8");
      const completeCsv = readFileSync(output, "utf8");
      const payload = JSON.parse(projected);
      assert.equal(payload.snapshot_date, body.source.pulled_at);
      assert.equal(payload.generated_at, body.source.pulled_at);
      assert.equal(payload.population.source_rows, 4);
      // Rebuilding a retained population must not make its source date newer.
      assert.equal(project().status, 0);
      assert.equal(readFileSync(projection, "utf8"), projected);
      const truncated = `${completeCsv.trimEnd().split("\n").slice(0, -1).join("\n")}\n`;
      const tampered = completeCsv.replace("Department of Alpha", "Department of Omega");
      assert.notEqual(tampered, completeCsv);
      for (const [invalidCsv, expectedError] of [
        [truncated, /row count/i],
        [tampered, /checksum/i],
      ]) {
        writeFileSync(output, invalidCsv);
        const rejected = project();
        assert.notEqual(rejected.status, 0);
        assert.match(rejected.stderr, expectedError);
        assert.equal(readFileSync(projection, "utf8"), projected);
      }
      writeFileSync(output, completeCsv);
      for (const invalid of [
        { ...body, status: "failed" },
        { ...body, source: { ...body.source, pulled_at: null } },
      ]) {
        writeFileSync(receipt, JSON.stringify(invalid));
        assert.notEqual(project().status, 0);
        assert.equal(readFileSync(projection, "utf8"), projected);
      }
    });
  });
});
