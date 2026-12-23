import { test } from "node:test";
import assert from "node:assert/strict";
import materialization from "../site/data/rule_versions.json" with { type: "json" };
import {
  buildRuleVersionsProjection,
  normalizeRuleVersionDocument,
} from "../site/rule_versions.mjs";
import { buildRuleVersionDiff } from "../site/rule_version_diff.mjs";
import { buildRulemakingObjects } from "../worker/src/lib/rulemaking.mjs";
import { renderRulemakingDocument } from "../site/rulemaking_document.mjs";

const RULEMAKING = "rulemaking:dot:bicycle-racks";

const proposed = {
  source_id: "nyc_rules:dot:bicycle-racks:proposed",
  source_url: "https://rules.cityofnewyork.us/rule/city-owned-bicycle-racks/",
  source_label: "DOT proposed rule document",
  version_kind: "proposed",
  pairing_key: "dot-bicycle-racks",
  published_at: "2026-03-25",
  text: "Authority: pursuant to Section 2903(a) of the New York City Charter. The proposed rule amends 34 RCNY § 4-12(p) and adds 34 RCNY § 4-12(q).",
};

const adopted = {
  source_id: "nyc_rules:dot:bicycle-racks:adopted",
  source_url: "https://rules.cityofnewyork.us/rule/city-owned-bicycle-racks/",
  source_label: "DOT adopted rule document",
  version_kind: "adopted",
  pairing_key: "dot-bicycle-racks",
  published_at: "2026-07-14",
  effective_date: "2026-08-13",
  text: "Authority: pursuant to Section 2903(a) of the New York City Charter. The adopted rule amends 34 RCNY § 4-12(p) and adds 34 RCNY § 4-12(q).",
};

test("rule version projection keeps source text, effective dates, exact effects, and pairing evidence", () => {
  const projection = buildRuleVersionsProjection([proposed, adopted], {
    rulemaking_id: RULEMAKING,
    title: "City-Owned Bicycle Racks",
  });
  assert.equal(projection.versions.length, 2);
  assert.equal(projection.versions[1].effective_date, "2026-08-13");
  assert.equal(projection.versions[1].effective_date_basis, "source_stated");
  assert.deepEqual(projection.pairs, [{
    proposed: projection.versions[0].id,
    adopted: projection.versions[1].id,
    basis: "shared_source_pairing_key",
  }]);
  assert.ok(projection.legal_effects.some((effect) => effect.kind === "amends" && effect.target.citation === "34:4-12(p)"));
  assert.ok(projection.legal_effects.some((effect) => effect.kind === "adds" && effect.target.citation === "34:4-12(q)"));
  assert.ok(projection.versions.every((version) => version.authority.some((item) => item.basis === "source_stated")));
});

test("ambiguous effect prose is held instead of becoming a legal-code edge", () => {
  const version = normalizeRuleVersionDocument({
    source_id: "city_record:held",
    version_kind: "proposed",
    source_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20260728026",
    text: "The agency amends its rules regarding inspections. No exact code section is stated.",
  }, { rulemaking_id: RULEMAKING });
  assert.equal(version.legal_effects.length, 0);
  assert.equal(version.held_references.length, 1);
  assert.equal(version.held_references[0].status, "held_ambiguous");
});

test("rulemaking page renders version text and date provenance", () => {
  const rows = [
    {
      request_id: "20260317026",
      agency: "DOT",
      title: "DOT Proposed Rules Relating to City-Owned Bicycle Racks",
      notice_date: "2026-03-25",
      stage: "proposed",
      rulemaking_subject_ref: RULEMAKING,
      rulemaking_join: { matched: true, confidence: "high", notice_count: 2 },
      nyc_rules: { url: proposed.source_url, title: "City-Owned Bicycle Racks" },
      rule_version_documents: [proposed],
    },
    {
      request_id: "20260706041",
      agency: "DOT",
      title: "Notice of Adoption: City-Owned Bicycle Racks",
      notice_date: "2026-07-14",
      stage: "adopted",
      rulemaking_subject_ref: RULEMAKING,
      rulemaking_join: { matched: true, confidence: "high", notice_count: 2 },
      rule_version_documents: [adopted],
    },
  ];
  const [object] = buildRulemakingObjects(rows, { now: "2026-08-20" });
  const html = renderRulemakingDocument(object, { now: "2026-08-20" });
  assert.match(html, /What this changes/);
  assert.match(html, /Proposed version/);
  assert.match(html, /Adopted version/);
  assert.match(html, /August 13, 2026/);
  assert.match(html, /Read retained text/);
  assert.match(html, /34 RCNY/);
  assert.match(html, /data-legal-effect-count="4"/);
  assert.match(html, /data-diff-state="available"/);
  assert.match(html, /data-changed-region-count="1"/);
  assert.match(html, /Changed region/);
  assert.match(html, /Proposed source/);
  assert.match(html, /href="#rule-version-proposed-nyc-rules-dot-bicycle-racks-proposed"/);
  assert.match(html, /href="#rule-version-adopted-nyc-rules-dot-bicycle-racks-adopted"/);
});

test("diff retains exact changed spans and deterministic alignment", () => {
  const left = normalizeRuleVersionDocument({
    source_id: "left",
    version_kind: "proposed",
    source_url: "https://rules.cityofnewyork.us/rule/left/",
    text: "Definitions. The agency may issue permits. Records are public.",
  }, { rulemaking_id: RULEMAKING });
  const right = normalizeRuleVersionDocument({
    source_id: "right",
    version_kind: "adopted",
    source_url: "https://rules.cityofnewyork.us/rule/right/",
    text: "Definitions. The agency shall issue permits. Records are public.",
  }, { rulemaking_id: RULEMAKING });
  const diff = buildRuleVersionDiff(left, right, { basis: "shared_source_pairing_key" });
  assert.equal(diff.status, "available");
  assert.equal(diff.alignment.deterministic, true);
  assert.equal(diff.changed_region_count, 1);
  assert.equal(diff.regions[0].proposed_span.text, "may");
  assert.equal(diff.regions[0].adopted_span.text, "shall");
  assert.equal(diff.regions[0].proposed_span.source_url, left.source_url);
  assert.equal(diff.regions[0].adopted_span.source_url, right.source_url);
});

test("non-text and ambiguous or unpaired versions stay explicitly unavailable", () => {
  const scanned = normalizeRuleVersionDocument({
    source_id: "scanned",
    version_kind: "proposed",
    text_status: "scanned",
  }, { rulemaking_id: RULEMAKING });
  const adopted = normalizeRuleVersionDocument({
    source_id: "adopted",
    version_kind: "adopted",
    text: "A final rule.",
  }, { rulemaking_id: RULEMAKING });
  assert.equal(buildRuleVersionDiff(scanned, adopted).reason_code, "non_text_proposed");

  const scannedWithOcr = normalizeRuleVersionDocument({
    source_id: "scanned-with-ocr",
    version_kind: "proposed",
    text_status: "scanned",
    text: "OCR text is present, but the retained document remains scanned.",
  }, { rulemaking_id: RULEMAKING });
  assert.equal(scannedWithOcr.text_status, "scanned");
  assert.equal(buildRuleVersionDiff(scannedWithOcr, adopted).reason_code, "non_text_proposed");

  const projection = buildRuleVersionsProjection([
    { source_id: "p1", version_kind: "proposed", pairing_key: "ambiguous", text: "Same." },
    { source_id: "p2", version_kind: "proposed", pairing_key: "ambiguous", text: "Same." },
    { source_id: "a1", version_kind: "adopted", pairing_key: "ambiguous", text: "Final." },
  ], { rulemaking_id: RULEMAKING });
  assert.equal(projection.diffs[0].status, "unavailable");
  assert.equal(projection.diffs[0].reason_code, "ambiguous_pairing");
  assert.equal(projection.coverage.ambiguous_pairings, 1);
  assert.equal(projection.coverage.version_diff.non_text_failures, 0);

  const unpaired = buildRuleVersionsProjection([
    { source_id: "only-proposed", version_kind: "proposed", text: "A proposal without a final." },
  ], { rulemaking_id: RULEMAKING });
  assert.equal(unpaired.diffs[0].status, "unavailable");
  assert.equal(unpaired.diffs[0].reason_code, "unpaired_versions");
});

test("scan-read rule text is shown with its mark but never redlined", () => {
  const scanProposed = normalizeRuleVersionDocument({
    source_id: "scan-proposed",
    version_kind: "proposed",
    source_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20260701001",
    text: "Definitions. The agency may issue permits.",
    text_source: "ocr",
  }, { rulemaking_id: RULEMAKING });
  assert.equal(scanProposed.text_status, "available", "scan-read text stays visible");
  assert.equal(scanProposed.text_source, "ocr");
  const layerAdopted = normalizeRuleVersionDocument({
    source_id: "adopted-layer",
    version_kind: "adopted",
    source_url: "https://a856-cityrecord.nyc.gov/RequestDetail/20260701002",
    text: "Definitions. The agency shall issue permits.",
  }, { rulemaking_id: RULEMAKING });
  assert.equal("text_source" in layerAdopted, false, "text-layer versions carry no mark");

  const excluded = buildRuleVersionDiff(scanProposed, layerAdopted, { basis: "shared_source_pairing_key" });
  assert.equal(excluded.status, "unavailable");
  assert.equal(excluded.reason_code, "scan_read_proposed");
  assert.ok(excluded.source_links.every((link) => link.href), "the official documents stay linked");
  const reverse = buildRuleVersionDiff(layerAdopted, scanProposed);
  assert.equal(reverse.reason_code, "scan_read_adopted");

  // A text-layer-vs-text-layer pair still compares, and the exclusion is counted.
  const projection = buildRuleVersionsProjection([
    { source_id: "scan-p", version_kind: "proposed", pairing_key: "k", text: "A proposal.", text_source: "ocr" },
    { source_id: "layer-a", version_kind: "adopted", pairing_key: "k", text: "A final rule." },
  ], { rulemaking_id: RULEMAKING });
  assert.equal(projection.diffs[0].reason_code, "scan_read_proposed");
  assert.equal(projection.coverage.version_diff.scan_read_excluded, 1);
  assert.equal(projection.coverage.version_diff.text_extraction.scan_read_versions, 1);

  const [object] = buildRulemakingObjects([
    {
      request_id: "20260317026",
      agency: "DOT",
      title: "DOT Proposed Rules Relating to City-Owned Bicycle Racks",
      notice_date: "2026-03-25",
      stage: "proposed",
      rulemaking_subject_ref: RULEMAKING,
      rulemaking_join: { matched: true, confidence: "high", notice_count: 2 },
      nyc_rules: { url: proposed.source_url, title: "City-Owned Bicycle Racks" },
      rule_version_documents: [{ ...proposed, text_source: "ocr" }],
    },
    {
      request_id: "20260706041",
      agency: "DOT",
      title: "Notice of Adoption: City-Owned Bicycle Racks",
      notice_date: "2026-07-14",
      stage: "adopted",
      rulemaking_subject_ref: RULEMAKING,
      rulemaking_join: { matched: true, confidence: "high", notice_count: 2 },
      rule_version_documents: [adopted],
    },
  ], { now: "2026-08-20" });
  const page = renderRulemakingDocument(object, { now: "2026-08-20" });
  assert.match(page, /data-diff-state="unavailable"/);
  assert.match(page, /read from a scan, so a word-for-word comparison is not offered/);
  assert.match(page, /data-text-source="ocr"/);
  assert.match(page, /read from a scanned document\. The official document governs\./);
});

test("comments and agency explanations are separate source observations", () => {
  const projection = buildRuleVersionsProjection([
    {
      source_id: "p-comments",
      version_kind: "proposed",
      pairing_key: "evidence",
      source_url: "https://rules.cityofnewyork.us/rule/evidence/",
      comment_count: 4,
      text: "A proposed rule.",
    },
    {
      source_id: "a-explanation",
      version_kind: "adopted",
      pairing_key: "evidence",
      source_url: "https://rules.cityofnewyork.us/rule/evidence/",
      agency_explanation: "The agency explains the adopted wording in its published response.",
      text: "An adopted rule. The agency explains the adopted wording in its published response.",
    },
  ], { rulemaking_id: RULEMAKING });
  assert.equal(projection.comment_observations.length, 1);
  assert.equal(projection.comment_observations[0].count, 4);
  assert.equal(projection.agency_explanations.length, 1);
  assert.equal(projection.coverage.version_diff.observed_comments, 1);
  assert.equal(projection.coverage.version_diff.published_agency_explanations, 1);
});

test("committed Tier-2 receipt keeps characterization and bridge metrics separate", () => {
  assert.equal(materialization.source_contract.collector_started_after_characterization, true);
  assert.equal(materialization.checks.characterization.required_fields_present, true);
  assert.deepEqual(materialization.checks.characterization.lifecycle_stages, ["adopted", "effective", "hearing", "proposed"]);
  assert.equal(materialization.checks.characterization.agencies.length, 8);
  assert.equal(materialization.checks.rule_documents.bounded_document_denominator, 10);
  assert.equal(materialization.checks.rule_documents.proposed_documents, 6);
  assert.equal(materialization.checks.rule_documents.adopted_documents, 4);
  assert.equal(materialization.checks.rule_documents.cases_with_both_versions, 1);
  assert.equal(materialization.checks.rule_documents.acquisition_failures, 5);
  assert.equal(materialization.checks.rule_documents.source_not_published, 1);
  assert.equal(materialization.checks.rule_documents.fetch_not_attempted, 1);
  assert.equal(materialization.checks.rule_documents.extracted_empty, 1);
  assert.equal(materialization.checks.rule_documents.scanned_or_non_text, 1);
  assert.equal(materialization.checks.version_pairing.proposed_adopted_pairs, 1);
  assert.equal(materialization.checks.version_pairing.source_id_pairing_evidence[0], "shared_source_pairing_key");
  assert.equal(materialization.checks.version_pairing.pair_rate.denominator, 4);
  assert.ok(Object.hasOwn(materialization.checks.legal_citations, "ambiguous_references"));
  assert.ok(materialization.checks.legal_citations.ambiguous_references > 0);
  assert.ok(materialization.checks.legal_citations.resolvable_targets > 0);
  assert.ok(materialization.checks.legal_citations.canonical_resolutions_by_corpus.rcny > 0);
  assert.ok(materialization.checks.legal_citations.canonical_resolutions_by_corpus["nyc-charter"] > 0);
  assert.ok(materialization.checks.legal_citations.canonical_resolutions_by_corpus["nyc-admin-code"] > 0);
  assert.equal(materialization.checks.version_diff.usable_version_pairs, 1);
  assert.equal(materialization.checks.version_diff.text_extraction.available_versions, 5);
  assert.equal(materialization.checks.version_diff.section_alignment.rate, 1);
  assert.equal(materialization.checks.version_diff.non_text_failures, 0);
  assert.equal(materialization.checks.version_diff.observed_comments, 0);
  assert.equal(materialization.checks.version_diff.published_agency_explanations, 0);
  assert.ok(materialization.projections[0].versions.every((version) => version.source_document.publisher));
  assert.ok(materialization.projections[0].versions.every((version) => version.source_document.observed_at));
  assert.equal(new Set(materialization.projections[0].versions.map((version) => version.id)).size, materialization.projections[0].versions.length);
  const external = materialization.projections[0].versions.find((version) => version.source_id === "city_record:singleton-external");
  assert.equal(external.legal_effects.length, 0);
});

test("an OCR-only effective date is visible as scan evidence and stays out of the effective date field", () => {
  const scan = {
    ...adopted,
    effective_date: null,
    text_status: "read_from_scan",
    text_source: "ocr",
    text_method: "ocr",
    text: undefined,
    ocr_text: "Notice of Adoption. The rule is effective on August 13, 2026.",
    ocr_pages: [2],
  };
  const projection = buildRuleVersionsProjection([proposed, scan], { rulemaking_id: RULEMAKING });
  const version = projection.versions.find((row) => row.kind === "adopted");
  assert.equal(version.effective_date, null);
  assert.equal(version.scan_effective_date, "2026-08-13");
  assert.equal(version.source_document.extraction_method, "ocr");
  assert.deepEqual(version.ocr_pages, [2]);
  assert.equal(projection.coverage.version_diff.scan_read_excluded, 1);
  assert.equal(projection.coverage.version_diff.scan_dates_held, 1);
  const corroborated = normalizeRuleVersionDocument(scan, {
    rulemaking_id: RULEMAKING,
    effective_date: "2026-08-13",
  });
  assert.equal(corroborated.effective_date, "2026-08-13");
  assert.equal(corroborated.scan_effective_date, undefined);
});

test("rule comparison uses a materialized attachment only for its exact version link", () => {
  const sourceUrl = "https://a856-cityrecord.nyc.gov/Search/GetFile?requestId=20260706041&documentId=3";
  const join = { matched: true, confidence: "high", notice_count: 2 };
  const rows = [
    { request_id: "20260317026", stage: "proposed", rulemaking_subject_ref: RULEMAKING, rulemaking_join: join, rule_version_documents: [proposed] },
    { request_id: "20260706041", stage: "adopted", rulemaking_subject_ref: RULEMAKING, rulemaking_join: join, rule_version_documents: [
      { ...adopted, text: null, text_status: "not_acquired", source_url: sourceUrl },
    ] },
  ];
  const attachment = {
    url: sourceUrl, text_status: "read_from_scan", text_source: "ocr", text_method: "ocr",
    ocr_pages: [1], ocr_text: "The official scan contains the adopted rule.",
  };
  const object = buildRulemakingObjects(rows, {
    ruleAttachmentsByRequestId: new Map([["20260706041", [
      { ...attachment, url: sourceUrl.replace("documentId=3", "documentId=4"), ocr_text: "A different attachment" },
      attachment,
    ]]]),
  })[0];
  assert.equal(object.versions.find((version) => version.kind === "adopted").text, attachment.ocr_text);
  assert.equal(object.diffs[0].reason_code, "scan_read_adopted");
});
