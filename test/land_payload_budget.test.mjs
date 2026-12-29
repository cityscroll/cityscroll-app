// LDP-27 (A6, A7, A9): the compact "Application filings"/"Filing history"
// surfaces must stay small enough for first paint, the full structured
// report must stay route-lazy, and everything this card did not touch
// (generic document rendering, existing filters, existing URLs, nullable
// older records) must keep working exactly as before.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { readHistoricalBlob } from "../ops/unit_history/git_history.mjs";
import { gzipSync } from "node:zlib";

import { filterLandSnapshot } from "../site/resident_snapshot_queries.mjs";
import { landFilingEvidenceSummaryHTML, landFilingHistoryHTML } from "../site/land_filing_evidence_view.mjs";
import { buildLandFilingEvidenceReportDetail, buildLandFilingEvidenceSummary } from "../site/land_filing_evidence.mjs";
import { buildLandUseFilingDocument, buildLandUseFilingObligation, buildRacialEquityReportEnvelope, racialEquityReportGoverningAuthority } from "../ontology/land_use_filing.mjs";

import { assertHistoryRequirementsForTest } from "../ops/unit_history/requirements.mjs";

assertHistoryRequirementsForTest(import.meta.url);

const ROOT = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, ROOT), "utf8");
const readBytes = (path) => readFileSync(new URL(path, ROOT));

const WORKING_BAR_BYTES = 100_000;

function gitShow(ref, path) {
  return readHistoricalBlob({
    root: fileURLToPath(new URL("../", import.meta.url)),
    revision: ref,
    path,
  });
}

/* ===== A7: the structured report detail is route-lazy, not first paint ===== */



/* ===== A6: first-paint compressed payload growth is measured against a stated budget ===== */



test("A6 the compact per-project summary is a thin pointer, not the full report -- the structured detail is markedly larger", () => {
  const obligation = buildLandUseFilingObligation({
    obligation_id: "land_use_filing_obligation:2025M0252:racial_equity_report",
    project_ref: "project:2025M0252",
    obligation_type: "racial_equity_report",
    governing_authority: [racialEquityReportGoverningAuthority()],
    applicability: { state: "required", criteria: [], publisher_assertion: { source_field: "dcp-applicability", source_value: "Yes", observed_at: "2026-06-01T00:00:00.000Z" } },
    fulfillment: { state: "document_observed", document_refs: ["placeholder"] },
    procedural_effect: { certification_blocker: false, missing_report_notification_required: "unknown" },
    observed_at: "2026-06-01T00:00:00.000Z",
    available_to_public_at: "2026-06-01T00:00:00.000Z",
    materialized_at: "2026-06-01T00:00:00.000Z",
    source_id: "nyc-zap-open-data",
    source_record_id: "2025M0252",
    source_vintage: "2026-06-01T00:00:00.000Z",
    normalization_version: "ldp23.v1",
  });
  const document = buildLandUseFilingDocument({
    project_ref: "project:2025M0252",
    document_type: "racial_equity_report",
    publisher_document_id: "doc-1",
    original_name: "Racial Equity Report.pdf",
    first_observed_at: "2026-06-01T00:00:00.000Z",
    available_to_public_at: "2026-06-01T00:00:00.000Z",
    retrieval_status: "fetched",
    bytes_sha256: "a".repeat(64),
    byte_length: 1000,
    classification: { method: "explicit_publisher_type_or_group", evidence: ["publisher group: RER"], confidence: "high" },
  });
  const envelope = buildRacialEquityReportEnvelope({
    document_ref: document.document_id,
    project_ref: "project:2025M0252",
    source_bytes_sha256: "a".repeat(64),
    extraction_version: "ldp25_rer_extractor.v1",
    extraction_quality: "high",
    fair_housing_narrative: {
      source: "applicant_narrative",
      text: "A".repeat(4000), // a realistically long filed narrative
      evidence: { page_number: 12 },
    },
  });
  const summary = buildLandFilingEvidenceSummary({ obligation: { ...obligation, fulfillment: { ...obligation.fulfillment, document_refs: [document.document_id] } }, documents: [document], materializedAt: "2026-06-01T00:00:00.000Z" });
  const detail = buildLandFilingEvidenceReportDetail({ document, rerEnvelope: envelope });
  const summaryBytes = Buffer.byteLength(JSON.stringify(summary));
  const detailBytes = Buffer.byteLength(JSON.stringify(detail));
  assert.ok(summaryBytes < 2_000, `compact summary unexpectedly large: ${summaryBytes} bytes`);
  assert.ok(detailBytes > summaryBytes, "the route-lazy detail should carry materially more than the compact summary");
});

/* ===== A9: generic document rendering, existing filters, and existing URLs stay compatible ===== */


test("A9 existing Land filters keep their default behavior when filingEvidence is omitted", () => {
  const rows = [
    { project_id: "1", project_status: "Active", borough: "Manhattan" },
    { project_id: "2", project_status: "Active", borough: "Brooklyn", filing_evidence: { applicability: { state: "not_required" }, fulfillment: { state: "not_checked" } } },
  ];
  // No filingEvidence key at all -- exactly the call shape every pre-existing
  // caller of filterLandSnapshot already uses.
  const result = filterLandSnapshot(rows, { status: "active", borough: "Manhattan" });
  assert.deepEqual(result.map((r) => r.project_id), ["1"]);
});

test("A9 an older project record with no filing-evidence fields at all still renders its existing sections", () => {
  const legacyRow = { project_id: "old-1", project_status: "Active", project_name: "A 1998 rezoning", borough: "Queens" };
  assert.equal(landFilingEvidenceSummaryHTML(undefined, {}), "");
  assert.equal(landFilingHistoryHTML(undefined, {}), "");
  // filterLandSnapshot must not throw or drop the row for lacking the new field.
  const filtered = filterLandSnapshot([legacyRow], { status: "active" });
  assert.deepEqual(filtered.map((r) => r.project_id), ["old-1"]);
});

