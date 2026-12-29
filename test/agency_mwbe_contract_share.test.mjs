import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { normalizeCheckbookContractRows } from "../warehouse/lib/checkbook_contracts.mjs";
import { normalizeAnalyticalContractRow } from "../tools/lib/registered_contract_cohort.mjs";
import { buildShare } from "../tools/build_agency_mwbe_contract_share.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/agency_mwbe_contract_share.json", import.meta.url)));
function population(extra) {
  const slices = fixture.concat(Array.from({ length: extra }, (_, i) => ({
    ...fixture[7], id: "other-" + i, industry: "Goods", registered: "2025-07-01",
  })));
  const { rows, blocked } = normalizeCheckbookContractRows(slices.map(row => ({
    vendorRecordType: "Prime Vendor", agency: "Office", industry: "Services", registered: "2025-01-01", ...row,
  })));
  return {
    snapshot_date: "2026-01-01",
    source_population: { source_fiscal_years: [2025, 2026], normalized_unique_contracts: rows.length,
      ambiguous_mwbe_category_contracts: blocked.ambiguous_mwbe_category_contracts },
    rows: rows.map(normalizeAnalyticalContractRow),
  };
}

test("prime categories reconcile after conflicts, with separate count and dollar shares", () => {
  const result = buildShare(population(12));
  assert.equal(result.excluded.ambiguous, 1);
  const { all_years: total, by_fiscal_year: years } = result.agencies[0];
  assert.equal(total.contracts, 20);
  assert.equal(total.mwbe_contracts, 5);
  assert.equal(total.count_share, 5 / 20);
  assert.equal(total.amount_share, 600 / 2100);
  assert.equal(Object.values(total.by_category).reduce((a, b) => a + b), total.contracts);
  for (const row of fixture.slice(0, 5)) assert.ok(result.categories.mwbe.includes(row.mwbe));
  for (const row of fixture.slice(5, 8)) assert.ok(result.categories.other.includes(row.mwbe));
  assert.equal(years[2025].by_industry.Services.mwbe_contracts, 5);
  assert.equal(years[2026].contracts, 12);
  for (const cell of [years[2025], total.by_industry.Goods, buildShare(population(11)).agencies[0].all_years]) {
    assert.ok(cell.contracts < 20);
    assert.equal(cell.count_share, undefined);
    assert.equal(cell.amount_share, undefined);
  }
});

test("coverage guard allows exactly ten percent and fails closed on new categories", () => {
  assert.throws(() => buildShare(population(0)), /10%/);
  const input = population(1);
  assert.equal(buildShare(input).citywide.contracts, 9);
  input.rows[0].prime_vendor_mwbe_category = "Unreviewed";
  assert.throws(() => buildShare(input), /Unreviewed/);
});

test("bands do not stand in for original amounts, and absent categories stay distinct from conflicts", () => {
  const input = population(13);
  input.rows.find(row => row.prime_contract_id === "A").prime_vendor_mwbe_category = null;
  for (const row of input.rows) delete row.original_registered_amount;
  const result = buildShare(input);
  assert.deepEqual(result.excluded, { ambiguous_or_missing: 2, ambiguous: 1 });
  assert.equal(result.citywide.count_share, 4 / 20);
  assert.equal(result.citywide.amount_share, undefined);
});
