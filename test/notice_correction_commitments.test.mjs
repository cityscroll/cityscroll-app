import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ISSUE_CUTOFF,
  PILOT_CANDIDATE_IDS,
  REGISTER_VERSION,
  assessCorrectionCommitments,
  classifyCandidate,
  portableEvidence,
} from "../worker/src/lib/notice_correction_commitments.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/notice_facts/correction_commitments.json", import.meta.url)));

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

test("frozen pilot reports every candidate and substantiates no promise", () => {
  const assessment = assessCorrectionCommitments(fixture);
  assert.equal(assessment.status, "census");
  assert.equal(assessment.version, REGISTER_VERSION);
  assert.equal(assessment.cutoff, ISSUE_CUTOFF);
  assert.equal(assessment.cutoff, "2026-12-20");
  assert.equal(assessment.genuine_gate, false);
  assert.equal(assessment.controls_verified, true);
  assert.equal(assessment.accusation, null);
  assert.equal(assessment.reader, "source_records");
  assert.equal(assessment.shortfall, "no_authenticated_promise");
  assert.deepEqual(assessment.dispositions.map((row) => row.request_id), [...PILOT_CANDIDATE_IDS]);
  assert.equal(assessment.counts.positive, 0);
  assert.equal(assessment.counts.dismissed, 10);
  assert.equal(assessment.counts.unknown, 0);
  assert.deepEqual(assessment.identities.positive, []);
  assert.deepEqual(assessment.identities.excluded, [...PILOT_CANDIDATE_IDS]);
  for (const row of assessment.dispositions) {
    assert.equal(row.state, "dismissed");
    assert.equal(row.reason, "no_explicit_commitment");
    assert.equal(row.promise_substantiated, false);
    assert.equal(row.overdue, false);
    assert.equal(row.timeliness, "not_assessed");
    assert.equal(row.negative_conclusion, true);
    assert.equal(row.synthetic, false);
    for (const field of ["speaker", "commitment_date", "original_issue", "successor", "edition_coverage"]) {
      assert.ok(row.absent.includes(field), field);
    }
    assert.match(row.sources[0].url, /^https:\/\/a856-cityrecord\.nyc\.gov\/RequestDetail\/\d+$/);
  }
});

test("stored detail excerpts match their cited hashes", () => {
  for (const candidate of fixture.candidates) {
    assert.equal(sha256(candidate.evidence_text), candidate.evidence_sha256);
    assert.match(candidate.evidence_text, /corrected notice/i);
    assert.equal(candidate.retrieved_on, "2026-12-20");
    assert.equal(candidate.synthetic, false);
  }
});

test("seven boundary controls reject false fulfillment and refuse a late label", () => {
  assert.equal(fixture.controls.length, 7);
  const assessment = assessCorrectionCommitments(fixture);
  for (const control of fixture.controls) {
    const result = assessment.control_results.find((row) => row.id === control.id);
    assert.equal(result.passed, true, control.id);
    assert.equal(result.overdue, false, control.id);
    const direct = classifyCandidate(control.candidate, control.context);
    assert.equal(direct.state, control.expected_state);
    assert.equal(direct.reason, control.expected_reason);
    assert.equal(direct.overdue, false);
    if (control.expected_state === "unknown") assert.equal(direct.negative_conclusion, false);
  }
});

test("a changed excerpt does not keep the prior disposition", () => {
  const candidate = { ...fixture.candidates[0], evidence_text: `${fixture.candidates[0].evidence_text} Extra sentence.` };
  const disposition = classifyCandidate(candidate, {});
  assert.equal(disposition.state, "unknown");
  assert.equal(disposition.reason, "evidence_hash_mismatch");
  assert.equal(disposition.overdue, false);
  assert.equal(disposition.negative_conclusion, false);
});

test("a fresh population is withheld and the reader stays on source records", () => {
  const extra = {
    ...fixture,
    candidates: [...fixture.candidates, { ...fixture.candidates[0], request_id: "20990101001" }],
  };
  const assessment = assessCorrectionCommitments(extra);
  assert.equal(assessment.status, "withheld");
  assert.equal(assessment.reason, "unreconciled_population");
  assert.equal(assessment.reader, "source_records");
  assert.equal(assessment.accusation, null);
  assert.deepEqual(assessment.dispositions, []);
  assert.deepEqual(portableEvidence(assessment), {
    version: REGISTER_VERSION,
    cutoff: ISSUE_CUTOFF,
    status: "withheld",
    reader: "source_records",
    accusation: null,
  });
});

test("a release mismatch withholds the calculation", () => {
  const assessment = assessCorrectionCommitments({ ...fixture, register_version: "notice-correction-commitments.v0" });
  assert.equal(assessment.status, "withheld");
  assert.equal(assessment.reason, "release_mismatch");
  assert.equal(assessment.genuine_gate, false);
});

test("a synthetic fulfilled example does not satisfy the genuine gate", () => {
  const pilotId = fixture.candidates[0].request_id;
  const statement = {
    speaker: "Synthetic speaker",
    exact_text: "This synthetic sentence corrects the listed identifier in a later edition.",
    source_url: "https://example.test/synthetic",
    commitment_date: "2026-04-07",
    covered_ids: [pilotId],
    original_issue: pilotId,
    successor_id: "synthetic-successor",
    original_publication_date: "2026-04-07",
    successor_publication_date: "2026-04-10",
    applicable_due_date: "2026-04-16",
    edition_coverage: "synthetic editions",
    change_class: "scope",
    synthetic: true,
  };
  const edition = { request_id: "synthetic-successor", text: "Different substantive text.", covered_ids: [pilotId] };
  const direct = classifyCandidate(fixture.candidates[0], { statements: [statement], editions: [edition] });
  assert.equal(direct.state, "positive");
  assert.equal(direct.synthetic, true);
  assert.equal(direct.timeliness, "met");
  assert.equal(direct.overdue, false);
  const assessment = assessCorrectionCommitments({
    ...fixture,
    statements: [statement],
    editions: [edition],
  });
  assert.equal(assessment.genuine_gate, false);
  assert.equal(assessment.counts.positive, 1);
  assert.deepEqual(assessment.identities.positive, []);
  const evidence = portableEvidence(assessment);
  assert.equal(evidence.genuine_gate, false);
  assert.equal(evidence.accusation, null);
  assert.equal(evidence.dispositions.length, 10);
});

test("an undated promise is unknown and is not labeled late", () => {
  const disposition = classifyCandidate(
    { request_id: "undated", publication_date: "2026-04-01", applicable_due_date: "2026-04-09", synthetic: true, evidence_text: "Undated.", source_url: "https://example.test/undated" },
    { statements: [{
      speaker: "Agency notice",
      exact_text: "A correction will follow.",
      source_url: "https://example.test/undated",
      commitment_date: null,
      covered_ids: ["undated"],
      original_issue: "undated",
      successor_id: "undated-2",
      original_publication_date: "2026-04-01",
      successor_publication_date: "2026-05-01",
      applicable_due_date: "2026-04-09",
      edition_coverage: "example editions",
      change_class: "scope",
      synthetic: true,
    }] },
  );
  assert.equal(disposition.state, "unknown");
  assert.equal(disposition.reason, "undated_promise");
  assert.equal(disposition.overdue, false);
  assert.equal(disposition.timeliness, "not_assessed");
});
