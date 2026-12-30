// Awards published outside the City Record: the registry (external_awards.js) drives the join
// precision and the coverage claim, and the normalizers keep money and provenance intact.


import { test } from "node:test";
import assert from "node:assert/strict";
import {
  awardSourceFor,
  awardCoverage,
  authorityAwardSource,
  normalizeAuthorityAward,
  normalizeRecentAuthorityAwards,
  rankNychaAwardCandidates,
} from "../site/external_awards.js";

test("registry: NYCHA is an exact Checkbook key; ABO agencies are fuzzy; new sources are covered", () => {
  assert.equal(awardCoverage("Housing Authority"), "exact");
  assert.deepEqual(awardSourceFor("Housing Authority"), { kind: "checkbook-nycha", precision: "exact" });
  assert.equal(awardCoverage("School Construction Authority"), "fuzzy");
  assert.equal(awardCoverage("Hudson River Park Trust"), "fuzzy", "state-authorities source added this pass");
  assert.equal(awardCoverage("Water Board"), "fuzzy", "NYC Water Board via ABO local authorities");
  assert.equal(awardCoverage("Triborough Bridge and Tunnel Authority"), "absent", "MTA constituent, no per-constituent open data");
  assert.equal(awardCoverage("Public Library - Queens"), "absent", "independent library, no procurement open dataset");
  assert.equal(awardCoverage("Sanitation"), "unknown", "an agency that publishes awards in the City Record itself");
});

test("authorityAwardSource: back-compat ABO {dataset, authority}, null for exact/absent", () => {
  assert.deepEqual(authorityAwardSource("School Construction Authority"), {
    dataset: "8w5p-k45m", authority: "New York City School Construction Authority",
  });
  assert.deepEqual(authorityAwardSource("Hudson River Park Trust"), {
    dataset: "ehig-g5x3", authority: "Hudson River Park Trust",
  });
  assert.equal(authorityAwardSource("Housing Authority"), null, "NYCHA uses Checkbook, not ABO");
  assert.equal(authorityAwardSource("Tax Commission"), null, "verified-absent has no ABO source");
});

test("normalizeAuthorityAward: money and provenance survive the Socrata row shape", () => {
  assert.deepEqual(normalizeAuthorityAward({
    authority_name: "New York City School Construction Authority",
    vendor_name: "Roux Environmental Engineering & Geology, D.P.C.",
    procurement_description: "ERC IEH SVS IN CONN W HAZARDOUS MATERIAL",
    award_process: "Authority Contract - Competitive Bid",
    award_date: "2024-05-06T00:00:00.000",
    contract_amount: "$5,000,000.00",
  }), {
    authority: "New York City School Construction Authority",
    vendor: "Roux Environmental Engineering & Geology, D.P.C.",
    description: "ERC IEH SVS IN CONN W HAZARDOUS MATERIAL",
    process: "Authority Contract - Competitive Bid",
    date: "2024-05-06T00:00:00.000",
    amount: 5000000,
    source: "nys-abo",
  });
});

test("normalizeRecentAuthorityAwards: drops malformed dates and future-dated source errors", () => {
  const good = { award_date: "2026-07-15T00:00:00.000", vendor_name: "CURRENT VENDOR", contract_amount: "$10.00" };
  const future = { award_date: "2029-01-01T00:00:00.000", vendor_name: "FUTURE VENDOR" };
  const badDate = { award_date: "not-a-date", vendor_name: "BAD DATE VENDOR" };
  const noDate = { vendor_name: "NO DATE VENDOR" };
  assert.deepEqual(normalizeRecentAuthorityAwards([future, good, badDate, noDate], "2026-07-16"), [
    normalizeAuthorityAward(good),
  ]);
});

test("rankNychaAwardCandidates: rejects the real stale PIN-reuse false positive", () => {
  const notice = { pin: "510394", start_date: "2025-05-01T00:00:00.000" };
  const stale = [{
    id: "PO1228767", pin: "510394", vendor: "KHUSHI CONSTRUCTION, INC.",
    approved: "2012-12-05", start: "2012-12-05", amount: 2800, recordType: "Agreement",
  }];
  assert.deepEqual(rankNychaAwardCandidates(notice, stale), []);
});

test("rankNychaAwardCandidates: keeps and deduplicates a temporally valid exact-PIN contract", () => {
  const notice = { pin: "337474", start_date: "2025-01-10T00:00:00.000" };
  const agreement = {
    id: "C00042", pin: "337474", vendor: "NELLIGAN WHITE ARCHITECTS PLLC",
    approved: "2025-03-01", start: "2025-02-15", amount: 7310000, recordType: "Agreement",
  };
  const rows = [agreement, { ...agreement, amount: 0 }, { ...agreement, id: "C00043", approved: "2024-12-01" }];
  assert.deepEqual(rankNychaAwardCandidates(notice, rows), [agreement]);
});
