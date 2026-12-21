// Per-class census for two DCAS tabulations.
//
//   node --require ./tools/test_network.cjs --test test/bid_class_coverage.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBidNumberIndex, joinPinToBidNumber } from "../worker/src/lib/bid_tabulations_join.mjs";
import {
  BOUNDED_OPENING_IDS,
  extractOpeningPages,
  reconcileBidClassCoverage,
} from "../worker/src/lib/bid_class_coverage.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RECORDED_AT = "2026-12-20T15:00:00.000Z";
const INDEX_SHA = "9e1aa8c1e1c7fcb81f3b22d077f901dd1665e54fb93b78c2c8970327a0a155fc";
const PDF_SHA = {
  "85726B0012": "56348dd2ba9a67b0a41cc67de521f37015569b9b962f22fb38c5035ea7d1419d",
  "85725B0111": "2ed47f3d1de49ab2e542ae68a05123b7aafa1bd6e306b546fba0b51c9cb240eb",
};

function loadPacket() {
  const raw = readFileSync(join(ROOT, "test/fixtures/bid_tabulations/class_coverage.json"), "utf8");
  return JSON.parse(raw);
}

function opening(packet, id) {
  return packet.openings.find((item) => item.opening_id === id);
}

function covered(packet = loadPacket()) {
  return reconcileBidClassCoverage(packet, { enabled: true, recordedAt: RECORDED_AT });
}

test("the calculation stays opt-in and does not publish on release or population mismatch", () => {
  const packet = loadPacket();
  const idle = reconcileBidClassCoverage(packet);
  assert.equal(idle.status, "withheld");
  assert.equal(idle.reason, "opt_in_required");
  assert.equal(idle.use_source_records, true);
  assert.equal(idle.publishable, false);
  assert.equal(idle.openings, null);
  assert.equal(idle.accusation, null);

  packet.observed_index_sha256 = "0".repeat(64);
  const mismatch = covered(packet);
  assert.equal(mismatch.status, "withheld");
  assert.equal(mismatch.reason, "release_mismatch");
  assert.equal(mismatch.use_source_records, true);

  const extra = loadPacket();
  extra.openings.push({ opening_id: "85726B0009", pages: [], pdf: { sha256: "aa", page_count: 0 } });
  const population = covered(extra);
  assert.equal(population.status, "withheld");
  assert.equal(population.reason, "unreconciled_population");
  assert.equal(population.comparison, null);
});

test("exact opening join is reused and a title-only match is rejected", () => {
  const index = buildBidNumberIndex([...BOUNDED_OPENING_IDS, "1600265"]);
  assert.deepEqual(joinPinToBidNumber("85726B0012", index), {
    method: "exact",
    bid_number: "85726B0012",
  });
  assert.deepEqual(joinPinToBidNumber("1600265", index), {
    method: "exact",
    bid_number: "1600265",
  });
  assert.equal(joinPinToBidNumber("Paper, Multipurpose", index), null);
  assert.equal(joinPinToBidNumber("GRP Falcon Asphalt Repair Equipment Re-Ad", index), null);

  const similar = loadPacket();
  const similarPaper = opening(similar, "85726B0012");
  similarPaper.index.row_html = similarPaper.index.row_html.replace(
    "Paper, Multipurpose",
    "Paper, Multipurpose Supplies",
  );
  assert.equal(covered(similar).reason, "index_mismatch");

  const packet = loadPacket();
  const paper = opening(packet, "85726B0012");
  paper.opening_id = "Paper, Multipurpose";
  paper.index.row_html = paper.index.row_html.replaceAll("85726B0012", "Paper, Multipurpose");
  const result = covered(packet);
  assert.equal(result.status, "withheld");
  assert.equal(result.reason, "unreconciled_population");
});

test("retained openings census priced responses by class and trace each row", () => {
  const packet = loadPacket();
  const result = covered(packet);
  assert.equal(result.status, "covered");
  assert.equal(result.publishable, true);
  assert.equal(result.use_source_records, false);
  assert.equal(result.accusation, null);
  assert.equal(result.comparison_supported, false);
  assert.equal(result.comparison.supported, false);
  assert.equal(result.comparison.covered_openings, 2);
  assert.equal(result.comparison.minimum_openings, 3);
  assert.equal(result.recorded_at, RECORDED_AT);
  assert.equal(result.release.index_sha256, INDEX_SHA);
  assert.equal(result.release.index_url, packet.release.index_url);

  const paper = result.openings.find((item) => item.opening_id === "85726B0012");
  const falcon = result.openings.find((item) => item.opening_id === "85725B0111");
  assert.equal(paper.join.method, "exact");
  assert.equal(paper.pdf.sha256, PDF_SHA["85726B0012"]);
  assert.equal(paper.pdf.bytes, 80761);
  assert.equal(paper.classes.length, 2);
  assert.equal(paper.classes[0].class_id, "1");
  assert.equal(paper.classes[0].received, 7);
  assert.equal(paper.classes[0].priced, 5);
  assert.equal(paper.classes[1].class_id, "2");
  assert.equal(paper.classes[1].received, 7);
  assert.equal(paper.classes[1].priced, 7);
  for (const entry of paper.classes) {
    assert.equal(entry.awarded, null);
    assert.equal(entry.responsive, null);
    assert.notEqual(entry.priced, entry.awarded);
    for (const row of entry.rows) {
      assert.equal(row.page, 1);
      assert.equal(row.index_href, paper.index.href);
      assert.equal(row.source_url, "https://www1.nyc.gov/assets/dcas/downloads/pdf/business/bidtabs/2026/85726B0012.pdf");
      assert.equal(row.index_url, packet.release.index_url);
    }
  }
  const excluded = paper.classes[0].excluded_firms.map((item) => item.firm);
  assert.deepEqual(excluded, ["FINESSE CREATIONS INC", "CribProcure Inc"]);
  assert.equal(paper.classes[0].excluded_firms.every((item) => item.response_kind === "no_bid"), true);
  assert.equal(paper.classes[0].priced_firms.includes("FINESSE CREATIONS INC"), false);
  assert.equal(paper.classes[0].priced_firms.includes("WB MASON CO INC"), true);
  assert.equal(paper.classes[1].excluded_firms.length, 0);

  assert.equal(falcon.pdf.sha256, PDF_SHA["85725B0111"]);
  assert.equal(falcon.pdf.bytes, 250536);
  assert.deepEqual(falcon.blank_pages, [2]);
  assert.equal(falcon.classes.length, 1);
  assert.equal(falcon.classes[0].class_id, null);
  assert.equal(falcon.classes[0].received, 1);
  assert.equal(falcon.classes[0].priced, 1);
  assert.equal(falcon.classes[0].awarded, null);
  assert.equal(falcon.classes[0].responsive, null);
  assert.deepEqual(falcon.classes[0].priced_firms, ["MCGRATH MUNICIPAL EQUIPMENT LLC"]);
  assert.equal(falcon.classes[0].rows[0].price_text, "$1,275,000.00");
  assert.equal(falcon.classes[0].rows[0].source_url, "https://www1.nyc.gov/assets/dcas/downloads/pdf/business/bidtabs/2026/85725B0111.pdf");
});

test("a changed page, a changed pdf, a missing page, and a missing class fail coverage", () => {
  const changed = loadPacket();
  const paper = opening(changed, "85726B0012");
  paper.pages[0] = paper.pages[0].replace("11,047,530.00", "11,047,531.00");
  assert.equal(covered(changed).reason, "tally_mismatch");
  assert.equal(covered(changed).use_source_records, true);
  assert.equal(covered(changed).publishable, false);

  const pdf = loadPacket();
  opening(pdf, "85726B0012").pdf.observed_sha256 = `${"ab".repeat(31)}cd`;
  assert.equal(covered(pdf).reason, "changed_pdf");

  const missingPage = loadPacket();
  opening(missingPage, "85726B0012").pdf.page_count = 2;
  assert.equal(covered(missingPage).reason, "missing_page");

  const missingClass = loadPacket();
  const sheet = opening(missingClass, "85726B0012");
  sheet.pages[0] = sheet.pages[0].split("CLASS AWARD 2")[0];
  assert.equal(covered(missingClass).reason, "missing_class");
  const census = covered(missingClass).openings.find((item) => item.opening_id === "85726B0012");
  assert.equal(census.classes.length, 1);
  assert.equal(census.classes[0].priced, 5);
});

test("merged classes, duplicate firms, and empty classes are rejected", () => {
  const merged = loadPacket();
  const sheet = opening(merged, "85726B0012");
  sheet.pages[0] = sheet.pages[0].replace("CLASS AWARD 1", "CLASS AWARD 1 AND 2");
  assert.equal(covered(merged).reason, "merged_classes");

  const duplicate = loadPacket();
  const lines = opening(duplicate, "85726B0012");
  lines.pages[0] = lines.pages[0].replace(
    "WB MASON CO INC                                                 11,047,530.00",
    "WB MASON CO INC                                                 11,047,530.00\nWB MASON CO INC                                                 11,047,530.00",
  );
  assert.equal(covered(duplicate).reason, "duplicate_firm");

  const extracted = extractOpeningPages(["CLASS AWARD 9\n"]);
  assert.equal(extracted.errors[0].code, "empty_class");
  assert.equal(extracted.classes[0].rows.length, 0);
});

test("fresh page text keeps a blank cell and a corrected cell out of the priced count", () => {
  const extracted = extractOpeningPages([
    [
      "CLASS AWARD 3",
      "Vendors                                   Response Price",
      "NORTH FIRM LLC                                              100.00",
      "SOUTH FIRM LLC                                              NO BID",
      "EAST FIRM LLC                                               BLANK",
      "WEST FIRM LLC                                               CORRECTED",
    ].join("\n"),
    "\f",
  ]);
  assert.deepEqual(extracted.blankPages, [2]);
  assert.equal(extracted.errors.length, 0);
  const kinds = extracted.classes[0].rows.map((row) => [row.firm, row.response_kind]);
  assert.deepEqual(kinds, [
    ["NORTH FIRM LLC", "priced"],
    ["SOUTH FIRM LLC", "no_bid"],
    ["EAST FIRM LLC", "blank"],
    ["WEST FIRM LLC", "corrected"],
  ]);

  const packet = loadPacket();
  const falcon = opening(packet, "85725B0111");
  falcon.pages = extracted.classes.length ? [
    `${falcon.pages[0].replace(/\s*$/, "")}\nEAST FIRM LLC                                               BLANK\nWEST FIRM LLC                                               CORRECTED\n`,
    falcon.pages[1],
  ] : falcon.pages;
  falcon.independent_tally.classes[0].rows.push(
    { firm: "EAST FIRM LLC", kind: "blank", price: null, page: 1 },
    { firm: "WEST FIRM LLC", kind: "corrected", price: null, page: 1 },
  );
  const result = covered(packet);
  assert.equal(result.status, "covered", result.reason);
  const census = result.openings.find((item) => item.opening_id === "85725B0111").classes[0];
  assert.equal(census.received, 3);
  assert.equal(census.priced, 1);
  assert.deepEqual(census.priced_firms, ["MCGRATH MUNICIPAL EQUIPMENT LLC"]);
  assert.deepEqual(census.excluded_firms.map((item) => item.response_kind), ["blank", "corrected"]);
});
