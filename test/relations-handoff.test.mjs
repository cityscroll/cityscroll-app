/**
 * Cited public observations cross the handoff with their own words, clocks,
 * and source identity. A later wrapper or a private criterion does not.
 *
 *   node --test test/relations-handoff.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";

import {
  admitRelationObservation,
  buildRelationEvidence,
  exportRelationEvidence,
  recoverSpanText,
  replayRelationHandoff,
} from "../tools/relations_handoff.mjs";
import { approveSpanReference, readResearchDescriptor, HANDOFF_SCHEMA } from "../tools/research_handoff.mjs";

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
