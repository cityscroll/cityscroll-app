// Three further DCAS 2026 class tabulations, plus the two retained controls.
//
//   node --require ./tools/test_network.cjs --test test/bid_class_batch.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BATCH_OPENING_IDS,
  extractColumnClasses,
  reconcileBidClassBatch,
} from "../worker/src/lib/bid_class_batch.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RECORDED_AT = "2026-12-21T16:00:00.000Z";
const INDEX_SHA = "9e1aa8c1e1c7fcb81f3b22d077f901dd1665e54fb93b78c2c8970327a0a155fc";

function load(name) {
  return JSON.parse(readFileSync(join(ROOT, "test/fixtures/bid_tabulations", name), "utf8"));
}

function packet() {
  return { ...load("class_batch.json"), pilot: load("class_coverage.json") };
}

function opening(batch, id) {
  return batch.openings.find((item) => item.opening_id === id);
}

function covered(batch = packet()) {
  return reconcileBidClassBatch(batch, { enabled: true, recordedAt: RECORDED_AT });
}

test("the batch stays opt-in and keeps the two-opening reader on a mismatch", () => {
  const idle = reconcileBidClassBatch(packet());
  assert.equal(idle.status, "withheld");
  assert.equal(idle.reason, "opt_in_required");
  assert.equal(idle.use_source_records, true);
  assert.equal(idle.publishable, false);
  assert.equal(idle.openings, null);
  assert.equal(idle.accusation, null);
  assert.equal(idle.comparison_supported, false);

  const mismatched = packet();
  mismatched.observed_index_sha256 = "0".repeat(64);
  assert.equal(covered(mismatched).reason, "release_mismatch");

  const adjacent = packet();
  opening(adjacent, "85726B0014").opening_id = "85726B0015";
  assert.equal(covered(adjacent).reason, "unreconciled_population");
  assert.equal(covered(adjacent).openings, null);

  const otherSeries = packet();
  opening(otherSeries, "85726B0004").opening_id = "85727B0001";
  assert.equal(covered(otherSeries).reason, "unreconciled_population");

  const noPilot = packet();
  delete noPilot.pilot;
  assert.equal(covered(noPilot).reason, "pilot_required");
});

test("retained controls and the three added openings each census once", () => {
  const result = covered();
  assert.equal(result.status, "covered");
  assert.equal(result.publishable, true);
  assert.equal(result.use_source_records, false);
  assert.equal(result.accusation, null);
  assert.equal(result.comparison_supported, false);
  assert.equal(result.comparison.supported, false);
  assert.equal(result.comparison.covered_openings, 3);
  assert.equal(result.comparison.pilot_openings, 2);
  assert.equal(result.comparison.reason, "trend_award_and_responsiveness_withheld");
  assert.equal(result.recorded_at, RECORDED_AT);
  assert.equal(result.release.index_sha256, INDEX_SHA);
  assert.deepEqual(result.openings.map((item) => item.opening_id), [...BATCH_OPENING_IDS].sort());

  const controls = result.pilot_controls.openings;
  const paper = controls.find((item) => item.opening_id === "85726B0012");
  const falcon = controls.find((item) => item.opening_id === "85725B0111");
  assert.equal(paper.classes[0].priced, 5);
  assert.equal(paper.classes[0].received, 7);
  assert.equal(paper.classes[1].priced, 7);
  assert.equal(paper.classes[1].received, 7);
  assert.deepEqual(falcon.classes[0].priced_firms, ["MCGRATH MUNICIPAL EQUIPMENT LLC"]);
  assert.equal(falcon.classes[0].priced, 1);
  assert.equal(falcon.classes[0].received, 1);

  const trucks = result.openings.find((item) => item.opening_id === "85726B0004");
  assert.equal(trucks.join.method, "exact");
  assert.equal(trucks.pdf.sha256, "983f6721835bd9cca431e7f4049f618f653a9f84b3d7dcf7439ce96c61a20235");
  assert.equal(trucks.pdf.bytes, 73229);
  assert.equal(trucks.classes.length, 2);
  assert.equal(trucks.classes[0].priced, 2);
  assert.equal(trucks.classes[0].received, 2);
  assert.equal(trucks.classes[1].priced, 1);
  assert.equal(trucks.classes[1].received, 2);
  assert.deepEqual(trucks.classes[1].excluded_firms, [{ firm: "DIEHL & SONS INC", response_kind: "no_bid" }]);
  assert.equal(trucks.classes[0].awarded, null);
  assert.equal(trucks.classes[0].responsive, null);
  assert.equal(trucks.unresolved_classes, 0);
  for (const entry of trucks.classes) {
    for (const row of entry.rows) {
      assert.equal(row.page, 1);
      assert.equal(row.index_href, trucks.index.href);
      assert.equal(row.source_url, "https://www1.nyc.gov/assets/dcas/downloads/pdf/business/bidtabs/2026/85726B0004.pdf");
      assert.equal(row.index_url, result.release.index_url);
    }
  }
  assert.equal(trucks.classes[0].rows[0].price_text, "$4,565,623.00");
  assert.equal(trucks.classes[1].rows[1].price_text, "$5,026,940.00");

  const lab = result.openings.find((item) => item.opening_id === "85726B0009");
  assert.equal(lab.classes.length, 1);
  assert.equal(lab.classes[0].received, 4);
  assert.equal(lab.classes[0].priced, 4);
  assert.equal(lab.classes[0].rows[0].price_text, "$81,600.00");
  assert.equal(lab.unresolved_classes, 0);

  const stryker = result.openings.find((item) => item.opening_id === "85726B0014");
  assert.equal(stryker.classes.length, 1);
  assert.equal(stryker.classes[0].priced, 2);
  assert.deepEqual(stryker.classes[0].priced_firms, ["CVS TRADING CORP", "PHYSIO CONTROL INC"]);
  assert.equal(stryker.classes[0].rows[1].price_text, "$106,261,776.00");
  assert.equal(stryker.classes[0].awarded, null);
  assert.equal(stryker.classes[0].responsive, null);
});

test("a changed price, a missing class, a duplicate firm, and a missing page are held", () => {
  const changed = packet();
  const trucks = opening(changed, "85726B0004");
  trucks.pages[0] = trucks.pages[0].replace("$ 4,565,623.00", "$ 4,565,624.00");
  assert.equal(covered(changed).reason, "tally_mismatch");
  assert.equal(covered(changed).publishable, false);
  assert.equal(covered(changed).use_source_records, true);

  const missingClass = packet();
  const sheet = opening(missingClass, "85726B0004");
  sheet.pages[0] = sheet.pages[0]
    .replace("     CLASS 2, Response Price in dollars ($)", "")
    .replace("                                 NO BID", "")
    .replace("                              $5,026,940.00", "");
  const missing = covered(missingClass);
  assert.equal(missing.reason, "missing_class");
  const held = missing.openings.find((item) => item.opening_id === "85726B0004");
  assert.equal(held.classes.length, 1);
  assert.equal(held.classes[0].priced, 2);

  const duplicate = packet();
  const lines = opening(duplicate, "85726B0009");
  lines.pages[0] = lines.pages[0].replace(
    "JCD DISTRIBUTION INC",
    "JCD DISTRIBUTION INC\nJCD DISTRIBUTION INC",
  );
  assert.equal(covered(duplicate).reason, "duplicate_firm");

  const missingPage = packet();
  opening(missingPage, "85726B0014").pdf.page_count = 2;
  assert.equal(covered(missingPage).reason, "missing_page");

  const merged = extractColumnClasses([
    "EPIN 85726B0004\nVendors CLASS 1 AND 2 Response Price\nNORTH FIRM LLC  10.00\n",
  ]);
  assert.equal(merged.errors[0].code, "merged_classes");
});

test("fresh column text keeps a blank cell and a corrected cell out of the priced count", () => {
  const extracted = extractColumnClasses([
    [
      "EPIN 85726B0004",
      "Vendors                       CLASS 1 Totals          CLASS 2 Totals",
      "NORTH FIRM LLC                $ 100.00                NO BID",
      "SOUTH FIRM LLC                BLANK                   CORRECTED",
    ].join("\n"),
    "\f",
  ]);
  assert.deepEqual(extracted.blankPages, [2]);
  assert.equal(extracted.errors.length, 0);
  const first = extracted.classes[0].rows.map((row) => [row.firm, row.cell]);
  assert.deepEqual(first, [
    ["NORTH FIRM LLC", "$100.00"],
    ["SOUTH FIRM LLC", "BLANK"],
  ]);
  const second = extracted.classes[1].rows.map((row) => [row.firm, row.cell]);
  assert.deepEqual(second, [
    ["NORTH FIRM LLC", "NO BID"],
    ["SOUTH FIRM LLC", "CORRECTED"],
  ]);

  const batch = packet();
  const trucks = opening(batch, "85726B0004");
  const header = trucks.pages[0].split("\n").find((line) => line.includes("CLASS 1"));
  const firstColumn = header.indexOf("CLASS 1");
  const secondColumn = header.indexOf("CLASS 2");
  const extra = `${"EAST FIRM LLC".padEnd(firstColumn, " ")}${"BLANK".padEnd(secondColumn - firstColumn, " ")}CORRECTED`;
  trucks.pages = [`${trucks.pages[0].replace(/\s*$/, "")}\n${extra}\n`];
  trucks.independent_tally.classes[0].rows.push({ firm: "EAST FIRM LLC", kind: "blank", price: null, page: 1 });
  trucks.independent_tally.classes[1].rows.push({ firm: "EAST FIRM LLC", kind: "corrected", price: null, page: 1 });
  const result = covered(batch);
  assert.equal(result.status, "covered", result.reason);
  const census = result.openings.find((item) => item.opening_id === "85726B0004");
  assert.equal(census.classes[0].priced, 2);
  assert.equal(census.classes[0].received, 3);
  assert.deepEqual(census.classes[0].excluded_firms.map((item) => item.response_kind), ["blank"]);
  assert.deepEqual(census.classes[1].excluded_firms.map((item) => item.response_kind), ["no_bid", "corrected"]);
  assert.equal(census.classes[0].priced_firms.includes("EAST FIRM LLC"), false);
});

test("a broken retained control withholds the added openings", () => {
  const batch = packet();
  batch.pilot.openings = batch.pilot.openings.filter((item) => item.opening_id === "85726B0012");
  const result = covered(batch);
  assert.equal(result.status, "withheld");
  assert.equal(result.reason, "unreconciled_population");
  assert.equal(result.openings, null);
  assert.equal(result.use_source_records, true);
  assert.equal(result.pilot_controls.status, "withheld");
});
