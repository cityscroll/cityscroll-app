/**
 * Cited public observations cross the handoff with their own words, clocks,
 * and source identity. A later wrapper or a private criterion does not.
 *
 *   node --test test/relations-handoff.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";

import { createHash } from "node:crypto";

import { RESEARCH_READ_LIMITS, validateResearchRelease } from "../site/research_reads.mjs";
import {
  admitRelationObservation,
  buildRelationEvidence,
  evidenceVectorWith,
  exportRelationEvidence,
  isPublicSourceUrl,
  loadEvidenceContract,
  recoverSpanText,
  relationEvidenceDigest,
  replayRelationHandoff,
  validateRelationEvidence,
  wrapperFreeText,
} from "../tools/relations_handoff.mjs";
import { approveSpanReference, readResearchDescriptor, HANDOFF_SCHEMA } from "../tools/research_handoff.mjs";
import { boilerplateNormalizedResponseText } from "../warehouse/lib/community_board_budget_register.mjs";

const ROOT = join(import.meta.dirname, "..");

test("two board examples, the retitled purchase, and the truck classes round-trip", () => {
  const built = buildRelationEvidence(ROOT);
  assert.equal(built.ok, true, built.reason);
  const replay = replayRelationHandoff(ROOT);
  assert.equal(replay.verdict, "pass", JSON.stringify(replay.differences));
  assert.equal(replay.rowsCompared, 8);
  assert.deepEqual(replay.priced, [
    { class_id: "1", count: 2 },
    { class_id: "2", count: 1 },
  ]);

  const cortelyou = built.observations.find((row) => row.tracking_codes[0] === "214202702C");
  const bus = built.observations.find((row) => row.tracking_codes[0] === "214202710C");
  assert.notEqual(cortelyou.tracking_codes[0], bus.tracking_codes[0]);
  assert.deepEqual(cortelyou.publication_clocks.map((row) => row.date), ["2026-05-12", "2026-06-30"]);
  assert.deepEqual(bus.publication_clocks.map((row) => row.date), ["2026-05-12", "2026-06-30"]);
  assert.equal(cortelyou.substantive_change, false);
  assert.equal(bus.substantive_change, true);

  const exported = exportRelationEvidence(built);
  assert.equal(exported.ok, true);
  const recoveredBus = exported.export.observations.find((row) => row.id === bus.id);
  const answers = recoveredBus.spans.filter((span) => span.role === "answer");
  assert.equal(answers.length, 2);
  assert.notEqual(answers[0].digest, answers[1].digest);
  const earlier = recoverSpanText(ROOT, answers[0]);
  const later = recoverSpanText(ROOT, answers[1]);
  assert.match(earlier.text, /adjacent property owner/);
  assert.match(later.text, /Summer 2025/);

  const purchases = built.observations.filter((row) => row.family === "prior_purchases");
  assert.deepEqual(purchases.map((row) => row.tracking_codes[0]), ["20220314107", "20190621041"]);
  assert.equal(purchases[0].source_identity.vendor, purchases[1].source_identity.vendor);
  assert.notEqual(purchases[0].spans[0].digest, purchases[1].spans[0].digest);
  assert.notEqual(purchases[0].source_identity.pin, purchases[1].source_identity.pin);
  const titles = purchases.map((row) => recoverSpanText(ROOT, exportRelationEvidence(built).export.observations.find((item) => item.id === row.id).spans[0]));
  assert.match(titles[0].text, /28 W 130th/);
  assert.equal(titles[1].text, "IMMEDIATE EMERGENCY DEMOLITION");
});

test("synthetic controls, future intent outcomes, wrapper-only answers, and private fields are refused", () => {
  const built = buildRelationEvidence(ROOT);
  const contract = built.contract;
  const sample = built.observations[0];
  const synthetic = admitRelationObservation({ ...sample, id: "synthetic", origin: "synthetic" }, contract);
  assert.equal(synthetic.ok, false);
  assert.ok(synthetic.reasons.includes("synthetic_control"));

  const future = admitRelationObservation({
    ...sample,
    id: "future",
    family: "dated_intent",
    publication_clocks: [{ publication: "later", date: "2027-02-17" }],
  }, contract);
  assert.ok(future.reasons.includes("future_outcome"));

  const wrapper = admitRelationObservation({
    ...sample,
    id: "wrapper",
    substantive_change: true,
    wrapper_only: true,
  }, contract);
  assert.ok(wrapper.reasons.includes("wrapper_only_change"));

  const missing = admitRelationObservation({ ...sample, id: "missing", spans: [{ digest: "a".repeat(64) }] }, contract);
  assert.ok(missing.reasons.includes("missing_locator"));

  const hidden = admitRelationObservation({ ...sample, id: "hidden", private_criterion: "weight" }, contract);
  assert.ok(hidden.reasons.includes("private_criterion"));

  const extra = admitRelationObservation({ ...sample, id: "extra", note: "no" }, contract);
  assert.ok(extra.reasons.includes("unapproved_field"));

  const exported = exportRelationEvidence(built);
  assert.equal(exported.export.observations.some((row) => row.origin === "synthetic"), false);
  assert.equal(JSON.stringify(exported.export).includes("private_criterion"), false);
});

test("a broken handoff keeps the refusal counts and the replay verdict", () => {
  const replay = replayRelationHandoff(ROOT, { broken: true, command: "node tools/relations_handoff.mjs --broken" });
  assert.equal(replay.ok, false);
  assert.equal(replay.verdict, "fail");
  assert.equal(replay.reason, "broken_handoff");
  const reasons = replay.rejected.map((row) => row.reason).sort();
  for (const reason of ["future_outcome", "private_criterion", "synthetic_control", "wrapper_only_change"]) {
    assert.ok(reasons.includes(reason), reasons.join(","));
  }
  assert.ok(replay.rowsCompared > 8);
  assert.equal(replay.differences.length, 0);
  assert.ok(replay.elapsedMs >= 0);
  assert.ok(replay.inputs.every((row) => /^[a-f0-9]{64}$/.test(row.sha256)));
});

test("descriptor admission accepts an optional approved span and refuses a bare one", () => {
  const built = buildRelationEvidence(ROOT);
  const span = exportRelationEvidence(built).export.observations[0].spans[0];
  const approved = approveSpanReference(span);
  assert.equal(approved.ok, true);
  const descriptor = readResearchDescriptor({
    schema: HANDOFF_SCHEMA,
    id: "board_projects",
    grain: "board_request_project_code",
    supportedKeys: ["tracking_code"],
    authority: { owner: "application" },
    sourceLocator: { module: "tools/relations_handoff.mjs" },
    version: "v1",
    effectivePeriod: { start: "2026-09-07", end: null },
    observedCoverage: { status: "retained" },
    reuse: { permission: "reviewed_code_link_only", feed: "disabled" },
    spans: [span],
  });
  assert.equal(descriptor.ok, true);
  assert.equal(descriptor.descriptor.spans[0].digest, span.digest);
  const refused = approveSpanReference({ digest: span.digest });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "missing_locator");
});

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// The vector after one change, with the projection digest brought up to date
// so that the refusal under test is the first thing the validator meets.
function refusalAfter(contract, change, { redigest = true } = {}) {
  const vector = evidenceVectorWith(contract, change);
  if (redigest && Array.isArray(vector.projection.evidence) && vector.projection.evidence.every((item) => Array.isArray(item?.citations))) {
    vector.projection.verification.content_sha256 = relationEvidenceDigest(vector.projection.evidence);
  }
  return validateRelationEvidence(vector.projection, vector.release, contract).reason;
}

test("the public evidence vector is admitted in both directions with both halves verified", () => {
  const { contract } = loadEvidenceContract(ROOT);
  const { release, projection } = contract.vector;
  const half = validateResearchRelease(release, { sha256 });
  assert.equal(half.ok, true);
  assert.equal(half.digest_checked, true);
  const admitted = validateRelationEvidence(projection, release, contract);
  assert.deepEqual(admitted, { ok: true, reason: null, evidence_count: 1, tokens: ["ev1"] });
  const [item] = projection.evidence;
  assert.deepEqual([item.kind, item.family, item.out_id, item.in_id], ["answers_part", "ri_response", "req1", "ans1"]);
  const rows = release.rows.filter((row) => row.value === "ev1");
  assert.deepEqual(rows.map((row) => [row.direction, row.entity_id, row.counterpart_id]).sort(), [["in", "ans1", "req1"], ["out", "req1", "ans1"]]);
  assert.deepEqual(rows.map((row) => [row.effective_from, row.known_from]), [["2026-05-12", "2026-06-30"], ["2026-05-12", "2026-06-30"]]);
  assert.deepEqual(item.citations.map((cite) => cite.published_on), ["2026-05-12", "2026-06-30"]);
});

test("the contract's ceilings are the release reader's own, and a larger release is refused whole", () => {
  const { contract } = loadEvidenceContract(ROOT);
  assert.equal(contract.limits.maxReleaseRows, RESEARCH_READ_LIMITS.maxReleaseRows);
  assert.equal(contract.limits.maxEvidence * 2, contract.limits.maxReleaseRows);
  const { release, projection } = contract.vector;
  const [row] = release.rows;
  const rows = Array.from({ length: contract.limits.maxReleaseRows + 1 }, (_, at) => ({ ...row, row_id: `r${at}` }));
  const refused = validateRelationEvidence(projection, { ...release, rows }, contract);
  assert.deepEqual([refused.reason, refused.resource, refused.limit, refused.required], ["resource_limit", "release_rows", contract.limits.maxReleaseRows, contract.limits.maxReleaseRows + 1]);
});

test("the negative vector and every boundary change are refused with a named reason", () => {
  const { contract } = loadEvidenceContract(ROOT);
  const replay = replayRelationHandoff(ROOT);
  assert.deepEqual(replay.evidence, { checked: 2, refused: [{ variant: "/projection/evidence/0/citations/1", reason: "citation_pair_incomplete" }] });
  const first = (vector) => vector.projection.evidence[0];
  const cases = [
    ["citation_pair_incomplete", (v) => first(v).citations.pop()],
    ["citation_pair_incomplete", (v) => first(v).citations.reverse()],
    ["projection_field_not_published", (v) => { v.projection.score = 0.9; }],
    ["evidence_field_not_published", (v) => { first(v).reviewer = "someone"; }],
    ["citation_field_not_published", (v) => { first(v).citations[0].note = "extra"; }],
    ["projection_not_verified", (v) => { v.projection.verification.signer = "x"; }],
    ["evidence_kind_not_allowed", (v) => { first(v).kind = "likely_same_vendor"; }],
    ["evidence_family_mismatch", (v) => { first(v).kind = "documented_split"; }],
    ["evidence_endpoint_mismatch", (v) => { first(v).out_id = "req2"; }],
    ["evidence_direction_unpaired", (v) => { v.release.rows[0].direction = "out"; }],
    ["evidence_row_missing", (v) => { first(v).row_ids[1] = "ev1.gone"; }],
    ["evidence_row_mismatch", (v) => { v.release.rows[0].value = "ev2"; }],
    ["evidence_clock_mismatch", (v) => { v.release.rows[0].known_from = "2026-07-01"; }],
    ["evidence_method_version_mismatch", (v) => { first(v).method_version = 2; }],
    ["evidence_scope_invalid", (v) => { first(v).scope = "<b>bold</b>"; }],
    ["evidence_scope_invalid", (v) => { first(v).scope = "x".repeat(241); }],
    ["evidence_token_invalid", (v) => { first(v).token = "e".repeat(121); }],
    ["citation_url_not_public", (v) => { first(v).citations[0].source_url = "http://records.example.org/requests/req1"; }],
    ["citation_url_not_public", (v) => { first(v).citations[0].source_url = "https://user:secret@records.example.org/x"; }],
    ["citation_url_not_public", (v) => { first(v).citations[0].source_url = "https://localhost/x"; }],
    ["citation_url_not_public", (v) => { first(v).citations[0].source_url = "https://10.0.0.8/x"; }],
    ["citation_locator_invalid", (v) => { delete first(v).citations[0].page; }],
    ["citation_locator_invalid", (v) => { first(v).citations[0].row = 4; }],
    ["citation_after_knowledge_date", (v) => { first(v).citations[1].published_on = "2026-07-01"; }],
    ["citation_digest_mismatch", (v) => { first(v).citations[1].excerpt = "The avenue will be resurfaced."; }],
    ["citation_excerpt_invalid", (v) => { first(v).citations[1].excerpt = "x".repeat(281); }],
    ["citation_excerpt_invalid", (v) => { first(v).citations[1].excerpt = `on ${String.fromCharCode(26)}as needed${String.fromCharCode(26)} basis`; }],
    ["citation_excerpt_invalid", (v) => { first(v).citations[1].excerpt = "see <b>this</b>"; }],
    ["mixed_generations", (v) => { v.projection.release_id = "20260701T000000Z-0123456789ab"; }],
    ["release_digest_mismatch", (v) => { v.projection.release_content_sha256 = "0".repeat(64); }],
    ["method_version_mismatch", (v) => { v.projection.method_version = 2; }],
    ["evidence_count_mismatch", (v) => { v.projection.verification.evidence_count = 2; }],
    ["wrong_schema", (v) => { v.projection.schema = "cityscroll.relation_evidence.v2"; }],
    ["evidence_kind_not_allowed", (v) => { v.projection.evidence[0].kind = [v.projection.evidence[0].kind]; }],
    ["citation_date_invalid", (v) => { v.projection.evidence[0].citations[0].published_on = "2026-02-31"; }],
    ["row_not_in_evidence", (v) => { v.release.rows.push({ ...v.release.rows[0], row_id: "ev1.x", entity_id: "other1" }); }],
    ["row_without_evidence", (v) => { v.release.rows.push({ ...v.release.rows[0], row_id: "ev9.in", value: "ev9" }); }],
  ];
  const counts = {};
  for (const [reason, change] of cases) {
    assert.equal(refusalAfter(contract, change), reason, reason);
    counts[reason] = (counts[reason] || 0) + 1;
  }
  assert.equal(refusalAfter(contract, (v) => { v.projection.evidence[0].scope = "Another scope."; }, { redigest: false }), "content_digest_mismatch");
  assert.equal(refusalAfter(contract, (v) => { v.projection.evidence.push(structuredClone(v.projection.evidence[0])); v.projection.verification.evidence_count = 2; }), "evidence_token_repeated");
  assert.equal(Object.values(counts).reduce((total, count) => total + count, 0), cases.length);
  assert.equal(validateRelationEvidence(contract.vector.projection, null, contract).reason, "release_absent");
  assert.equal(validateRelationEvidence(null, contract.vector.release, contract).reason, "projection_absent");
});

test("a source url is public only as an https page on a named public host", () => {
  for (const url of ["https://records.example.org/a?b=1", "https://a856-cityrecord.nyc.gov/RequestDetail/20220314107"]) {
    assert.equal(isPublicSourceUrl(url), true, url);
  }
  for (const url of ["http://nyc.gov/a", "https://nyc.gov:8443/a", "https://intranet/a", "https://files.internal/a", "ftp://nyc.gov/a", "file:///tmp/a", "nyc.gov/a", null]) {
    assert.equal(isPublicSourceUrl(url), false, String(url));
  }
});

test("an observation with a nested field the contract does not list is refused", () => {
  const built = buildRelationEvidence(ROOT);
  const base = exportRelationEvidence(built).export.observations[0];
  const cases = [
    { ...base, source_identity: { ...base.source_identity, reviewer_note: "x" } },
    { ...base, coverage: { ...base.coverage, rank: 1 } },
    { ...base, spans: [{ ...base.spans[0], locator: { ...base.spans[0].locator, offset: 3 } }] },
    { ...base, publication_clocks: [{ ...base.publication_clocks[0], realized: true }] },
  ];
  for (const input of cases) {
    const refused = admitRelationObservation(input, built.contract);
    assert.equal(refused.ok, false);
    assert.ok(refused.reasons.includes("unapproved_field"), refused.reasons.join(","));
  }
  assert.equal(admitRelationObservation(base, built.contract).ok, true);
});

test("the wrapper rule of the contract reads an answer as the register's own comparison does", () => {
  const { contract } = buildRelationEvidence(ROOT);
  const texts = [
    ...contract.approvedQuotes.map((row) => row.text),
    "OMB supports the agency\u2019s position as follows:  This request has  already been completed",
    "Funding was included in the Executive budget and kept in the Adopted budget.",
    "The agency adopted a new schedule; executive staff will respond.",
    "",
  ];
  for (const text of texts) assert.equal(wrapperFreeText(text, contract), boilerplateNormalizedResponseText(text), text);
});
