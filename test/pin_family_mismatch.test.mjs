/**
 * PIN-family Checkbook ↔ PASSPort identity classification.
 * verify: node --test test/pin_family_mismatch.test.mjs
 */
import assert from "node:assert/strict";
import { buildProcurementCrosswalk } from "../tools/build_procurement_crosswalk.mjs";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  buildPinFamilyReview,
  classifyPinFamilyEvidence,
  classifyPinFamilyRow,
  isPinFamilyIdMismatch,
  isPublicSameContractCrosswalkRow,
  parseFmsContractId,
} from "../entity_resolution/cross_domain/pin_family_mismatch.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("parses compact Checkbook and hyphenated PASSPort FMS ids", () => {
  assert.deepEqual(parseFmsContractId("CTA184120277200151"), {
    type: "CTA1", agency: "841", form: "compact",
  });
  assert.deepEqual(parseFmsContractId("MMA1-841-20248803767"), {
    type: "MMA1", agency: "841", form: "hyphen",
  });
  assert.deepEqual(parseFmsContractId("CT101720261414447"), {
    type: "CT1", agency: "017", form: "compact",
  });
  assert.equal(parseFmsContractId("not-an-id").type, null);
});

test("CTA vs MMA1 with the same vendor is related-instrument by document type", () => {
  const row = classifyPinFamilyRow({
    status: "matched",
    join_method: "pin_epin_exact",
    checkbook_contract_id: "CTA184120277200151",
    passport_contract_id: "MMA1-841-20248803767",
    checkbook_pin: "84120P8912KXLR001",
    passport_epin: "84120P8912KXLR001",
  }, {
    checkbookContracts: [{
      contract_id: "CTA184120277200151",
      prime_vendor: "WSP USA INC",
      agency: "Department of Transportation",
      current: 3744130.46,
      start: "2025-10-24",
      end: "2028-10-10",
    }],
    passportContracts: [{
      contract_id: "MMA1-841-20248803767",
      vendor: "WSP USA INC",
      agency: "DEPARTMENT OF TRANSPORTATION",
      current_amount: 10000000,
      start_date: "12/02/2023",
      end_date: "12/01/2027",
      title: "Design Related Services Renewal",
    }],
  });
  assert.equal(row.identity_class, "related_instrument");
  assert.equal(row.rule, "fms_document_type_mismatch");
  assert.equal(row.label_source, "rule");
});

test("same-vendor day-adjacent renewal is related-instrument, not same contract", () => {
  const row = classifyPinFamilyRow({
    status: "matched",
    join_method: "pin_strip_suffix",
    checkbook_contract_id: "CT184120278801195",
    passport_contract_id: "CT1-841-20248807583",
    checkbook_pin: "84123B0029001R001",
    passport_epin: "84123B0029001",
  }, {
    checkbookContracts: [{
      contract_id: "CT184120278801195",
      prime_vendor: "METROEXPRESS SERVICES INC",
      current: 8396750,
      start: "2026-06-20",
      end: "2028-06-19",
    }],
    passportContracts: [{
      contract_id: "CT1-841-20248807583",
      vendor: "METROEXPRESS SERVICES INC",
      current_amount: 8396750,
      start_date: "06/20/2024",
      end_date: "06/19/2026",
    }],
  });
  assert.equal(row.identity_class, "related_instrument");
  assert.equal(row.rule, "successor_term");
});

test("different vendors on the same PIN stay on the human queue", () => {
  const row = classifyPinFamilyRow({
    status: "matched",
    join_method: "pin_epin_exact",
    checkbook_contract_id: "CT101720261414447",
    passport_contract_id: "CT1-017-20268805610",
    checkbook_pin: "01726E0001001",
    passport_epin: "01726E0001001",
  }, {
    checkbookContracts: [{
      contract_id: "CT101720261414447",
      prime_vendor: "DTN LLC",
      current: 95000,
      start: "2026-06-01",
      end: "2027-05-31",
    }],
    passportContracts: [{
      contract_id: "CT1-017-20268805610",
      vendor: "S & J TOUR & BUS INC",
      current_amount: 3297120,
      start_date: "01/27/2026",
      end_date: "03/27/2026",
      title: "Warming Bus Services",
    }],
  });
  assert.equal(row.identity_class, "needs_review");
  assert.equal(row.rule, null);
  assert.match(row.rationale, /different vendors/i);
});

test("LKB vs Lockwood Kessler stays human because the stem does not match", () => {
  const classified = classifyPinFamilyEvidence({
    vendor_same: false,
    term_gap_days: 1,
    checkbook: { fms: { type: "MMA1" } },
    passport: { fms: { type: "MMA1" } },
  });
  assert.equal(classified.identity_class, "needs_review");
});

test("exact contract-id matches stay public; PIN-family id mismatches do not", () => {
  assert.equal(isPublicSameContractCrosswalkRow({
    status: "matched", join_method: "contract_id_exact",
  }), true);
  assert.equal(isPublicSameContractCrosswalkRow({
    status: "matched", join_method: "pin_epin_exact",
  }), false);
  assert.equal(isPinFamilyIdMismatch({
    status: "matched",
    join_method: "pin_epin_exact",
    checkbook_contract_id: "CTA1",
    passport_contract_id: "MMA1",
  }), true);
});

test("committed review artifact exactly classifies the current PIN-family mismatch population", () => {
  const spine = JSON.parse(readFileSync(join(ROOT, "site/data/procurement_spine_sources.json"), "utf8"));
  const crosswalk = buildProcurementCrosswalk(spine);
  const committed = JSON.parse(readFileSync(join(ROOT, "site/data/pin_family_mismatch_review.json"), "utf8"));
  const rebuilt = buildPinFamilyReview({
    crosswalk,
    observed_on: crosswalk.observed_on,
    generated_at: committed.generated_at,
    passportContracts: spine.rows.passport_contracts,
    checkbookContracts: spine.rows.checkbook_contracts,
  });
  const sourcePairs = crosswalk.rows.filter(isPinFamilyIdMismatch);
  assert.equal(committed.metrics.pin_family_id_mismatches, sourcePairs.length);
  assert.ok(sourcePairs.length > 0, "the committed population must exercise PIN-family mismatches");
  assert.deepEqual(rebuilt.metrics, committed.metrics);
  // The queue is what the automatic rules did not settle, stated as that rule
  // rather than as the vendor names one generation happened to leave in it. A
  // same-vendor PIN-family mismatch is a review case too — it is exactly the
  // pair a reader would otherwise be sold as one contract.
  const queue = committed.pairs.filter((pair) => pair.identity_class === "needs_review");
  assert.equal(queue.length, committed.metrics.needs_review);
  assert.equal(
    committed.metrics.auto_related_instrument + committed.metrics.needs_review
      + committed.metrics.auto_same_contract,
    committed.metrics.pin_family_id_mismatches,
  );
  assert.ok(queue.every((pair) => !pair.rule));
  assert.ok(queue.every((pair) => Boolean(pair.evidence.checkbook.vendor)));
  assert.ok(queue.every((pair) => typeof pair.evidence.vendor_same === "boolean"));
});


test("the frozen historical PIN evidence still classifies 130 pairs as 118 related instruments and 12 review cases", () => {
  const fixture = JSON.parse(readFileSync(join(ROOT, "test/fixtures/first-class-refresh/pin-classifications.json")));
  const rules = {};
  let related = 0;
  let review = 0;
  for (const row of fixture.cases) {
    const result = classifyPinFamilyEvidence(row.evidence);
    assert.equal(result.identity_class, row.identity_class);
    assert.equal(result.rule, row.rule);
    if (result.identity_class === "related_instrument") related += 1;
    if (result.identity_class === "needs_review") review += 1;
    if (result.rule) rules[result.rule] = (rules[result.rule] || 0) + 1;
  }
  assert.equal(fixture.cases.length, 130);
  assert.equal(related, 118);
  assert.equal(review, 12);
  assert.deepEqual(rules, { fms_document_type_mismatch: 71, successor_term: 39, later_term_renewal: 8 });
});
