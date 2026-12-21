import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CHAIN_SCHEMA_VERSION,
  extractCitedLinks,
  linkCorrectionChains,
  normalizePin,
} from "../worker/src/lib/notice_correction_chains.mjs";

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/notice_facts/correction_chains.json", import.meta.url), "utf8"),
);

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

test("fixture excerpts match recorded SHA-256 digests", () => {
  assert.equal(fixture.notices.length, 7);
  for (const row of fixture.notices) {
    assert.equal(sha256(row.evidence_text), row.evidence_sha256, row.request_id);
    assert.match(row.source_url, /^https:\/\/a856-cityrecord\.nyc\.gov\/RequestDetail\/\d+$/);
  }
});

test("links all three real City Record contract chains accurately", () => {
  const result = linkCorrectionChains(fixture.notices);
  assert.equal(result.schema_version, CHAIN_SCHEMA_VERSION);
  assert.equal(result.status, "linked");
  assert.equal(result.accusation, null);
  assert.equal(result.summary.notice_count, 7);
  assert.equal(result.summary.chain_count, 3);
  assert.equal(result.summary.edge_count, 4);
  assert.equal(result.summary.duplicates_dropped_count, 0);

  // DOT: explicit RequestDetail URL + exact PIN match
  const dotEdge = result.edges.find(
    (e) => e.from_request_id === "20250811008" && e.to_request_id === "20250911019",
  );
  assert.ok(dotEdge);
  assert.equal(dotEdge.kind, "explicit_request_id");
  assert.equal(dotEdge.confidence, "high");
  assert.deepEqual(dotEdge.matched_kinds, ["explicit_request_id", "exact_pin"]);
  assert.equal(dotEdge.revision_kind, "republication");
  assert.equal(dotEdge.date_discrepancy, null);
  assert.equal(dotEdge.pin_changed, null);
  assert.equal(dotEdge.days_between, 24);
  assert.equal(dotEdge.to_comment_window_days, 15);

  // ACS: 3-notice chain on same PIN + flags prose date discrepancy ("Jan. 1, 2026" vs "2026-01-16")
  const acsFirstEdge = result.edges.find(
    (e) => e.from_request_id === "20260114005" && e.to_request_id === "20260401036",
  );
  assert.ok(acsFirstEdge);
  assert.equal(acsFirstEdge.kind, "exact_pin");
  assert.equal(acsFirstEdge.revision_kind, "correction");
  assert.deepEqual(acsFirstEdge.date_discrepancy, {
    cited_date: "2026-01-01",
    actual_date: "2026-01-16",
    delta_days: 15,
  });

  const acsSecondEdge = result.edges.find(
    (e) => e.from_request_id === "20260401036" && e.to_request_id === "20260623033",
  );
  assert.ok(acsSecondEdge);
  assert.equal(acsSecondEdge.to_comment_window_days, null);

  // DOP: PIN suffix changed (78126N0001 -> 78126N0001001) + exact cited date match + 1-day window
  const dopEdge = result.edges.find(
    (e) => e.from_request_id === "20251119033" && e.to_request_id === "20261102001",
  );
  assert.ok(dopEdge);
  assert.equal(dopEdge.kind, "base_pin_prefix");
  assert.deepEqual(dopEdge.matched_kinds, ["base_pin_prefix", "agency_cited_date"]);
  assert.equal(dopEdge.revision_kind, "supersedes");
  assert.deepEqual(dopEdge.pin_changed, { from: "78126N0001", to: "78126N0001001" });
  assert.equal(dopEdge.date_discrepancy, null);
  assert.equal(dopEdge.to_comment_window_days, 1);
});

test("normalizePin strips renewal/sequence suffixes safely and rejects empty values", () => {
  assert.equal(normalizePin(null), null);
  assert.equal(normalizePin("   "), null);
  assert.equal(normalizePin("123"), null);
  assert.deepEqual(normalizePin("84125P0012"), {
    raw: "84125P0012",
    normalized: "84125P0012",
    base: "84125P0012",
    has_suffix: false,
  });
  assert.deepEqual(normalizePin("78126N0001001"), {
    raw: "78126N0001001",
    normalized: "78126N0001001",
    base: "78126N0001",
    has_suffix: true,
  });
  assert.deepEqual(normalizePin("06822P0009001R001"), {
    raw: "06822P0009001R001",
    normalized: "06822P0009001R001",
    base: "06822P0009",
    has_suffix: true,
  });
});

test("negative controls reject false joins, boilerplate supersede, and bad inputs", () => {
  // Invalid input withholds safely.
  const bad = linkCorrectionChains(null);
  assert.equal(bad.status, "withheld");
  assert.equal(bad.edges.length, 0);

  // Q&A / contract-agreement boilerplate does not set supersedes_prior.
  const qa = extractCitedLinks(
    "Questions will be answered during the live event, and the published Q&A will supersede any response given during the live event. Contract # 20250001562 PIN #: 20190120508.",
    "20220211116",
  );
  assert.equal(qa.signals.supersedes_prior, false);
  assert.deepEqual(qa.request_ids, []);

  // Two notices with null PINs, same agency, no citation, and duplicate rows do not join.
  const unrelated = linkCorrectionChains([
    {
      request_id: "20260101001",
      publication_date: "2026-01-02",
      agency_name: "Agency A",
      pin: null,
      evidence_text: "First unrelated notice for Acme Corp.",
    },
    {
      request_id: "20260101001",
      publication_date: "2026-01-02",
      agency_name: "Agency A",
      pin: null,
      evidence_text: "Duplicate copy.",
    },
    {
      request_id: "20260201001",
      publication_date: "2026-02-02",
      agency_name: "Agency A",
      pin: null,
      evidence_text: "Second unrelated notice for Acme Corp.",
    },
  ]);
  assert.equal(unrelated.summary.duplicates_dropped_count, 1);
  assert.deepEqual(unrelated.duplicates_dropped, ["20260101001"]);
  assert.equal(unrelated.summary.edge_count, 0);
  assert.equal(unrelated.summary.chain_count, 0);

  // Ambiguous agency + cited date (two prior notices on the same day) does not guess.
  const ambiguous = linkCorrectionChains([
    {
      request_id: "20260101002",
      publication_date: "2026-01-05",
      agency_name: "Agency B",
      pin: null,
      evidence_text: "Notice one.",
    },
    {
      request_id: "20260101003",
      publication_date: "2026-01-05",
      agency_name: "Agency B",
      pin: null,
      evidence_text: "Notice two.",
    },
    {
      request_id: "20260201002",
      publication_date: "2026-02-05",
      agency_name: "Agency B",
      pin: null,
      evidence_text: "Correction notice revising original notice published on January 5, 2026.",
    },
  ]);
  assert.equal(ambiguous.summary.edge_count, 0);
});

test("batches above the 16-notice linker bound are withheld instead of truncated", () => {
  const notices = [];
  for (let index = 0; index < 17; index += 1) {
    notices.push({
      request_id: `202601010${String(index).padStart(2, "0")}`,
      publication_date: "2026-01-02",
      agency_name: "Agency A",
      pin: "84125P0012",
      evidence_text: "Correction notice.",
    });
  }
  const withheld = linkCorrectionChains(notices);
  assert.equal(withheld.status, "withheld");
  assert.equal(withheld.reason, "exceeds_link_bound");
  assert.equal(withheld.edges.length, 0);
});

test("self-reference and different-agency identical PIN are ignored by default", () => {
  const res = linkCorrectionChains([
    {
      request_id: "20260301001",
      publication_date: "2026-03-01",
      agency_name: "Agency X",
      pin: "84125P0099",
      evidence_text: "Self link https://a856-cityrecord.nyc.gov/RequestDetail/20260301001.",
    },
    {
      request_id: "20260401001",
      publication_date: "2026-04-01",
      agency_name: "Agency Y",
      pin: "84125P0099",
      evidence_text: "Different agency notice.",
    },
  ]);
  assert.equal(res.summary.edge_count, 0);
});
