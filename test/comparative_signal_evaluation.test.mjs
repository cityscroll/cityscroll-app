import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { TAXONOMY_VERSION, normalizeUsageEvent } from "../worker/src/lib/analytics.mjs";
import {
  buildComparativeSignalEvaluation,
  yieldDimension,
  loadComparativeSignalEvaluationInputs,
  refreshedComparativeInputs,
  renderComparativeSignalEvaluationReport,
  reviewedAwardPeerCountMovement,
} from "../tools/evaluate_comparative_signals.mjs";

function evaluation() {
  return buildComparativeSignalEvaluation(loadComparativeSignalEvaluationInputs());
}

test("the evaluator measures every required dimension with explicit denominators", () => {
  const result = evaluation();

  assert.equal(result.schema, "cityscroll.comparative_signal_evaluation.v1");
  assert.deepEqual(result.scope.positive_pilots, [
    "source_bounded_award_rank",
    "within_contract_registered_amount_change",
  ]);
  assert.deepEqual(result.dimensions.precision, {
    definition: result.dimensions.precision.definition,
    numerator: 3,
    denominator: 3,
    rate: 1,
    review_coverage: { numerator: 3, denominator: 3, rate: 1 },
    cases: result.dimensions.precision.cases,
  });
  // The eligible-input denominator grew with the committed Checkbook
  // population; the shown numerator did not, because the amount-change pilot
  // shows only what the frozen inspection receipt admits.
  const inputs = loadComparativeSignalEvaluationInputs();
  const positivePairs = inputs.procurement.observations.filter((row) =>
    row.source_system === "checkbook_contracts" && Number(row.snapshot?.original) > 0 && Number(row.snapshot?.current) > 0);
  const denominator = inputs.awardReceipts.facts.length + positivePairs.length;
  assert.ok(denominator > 0);
  assert.deepEqual(result.dimensions.yield.aggregate, {
    numerator: 3,
    denominator,
    rate: Number((3 / denominator).toFixed(6)),
  });
  const detected = positivePairs.filter((row) => row.snapshot.current !== row.snapshot.original).length;
  const amountFamily = result.dimensions.yield.families.within_contract_registered_amount_change;
  assert.equal(amountFamily.numerator, 2);
  assert.equal(amountFamily.detected_changes, detected);
  assert.equal(amountFamily.admitted_unshown, detected - 2);
  assert.deepEqual(result.scope.admission_boundaries, [{
    metric_family: "within_contract_registered_amount_change",
    basis: "frozen_inspection_receipt",
    rule: "a detected change is shown only where the frozen receipt carries an inspection verdict for it",
    detected,
    shown: 2,
    admitted_unshown: detected - 2,
    unshown_reason: "awaiting_extended_inspection_sample",
  }]);
  // Every shown case is one the frozen receipt inspected: the pilot never
  // measures its own uninspected output.
  assert.equal(result.dimensions.precision.cases.every((entry) => entry.inspection_verdict !== "missing"), true);
  assert.equal(result.dimensions.diversity.metric_families.count, 2);
  assert.equal(result.dimensions.diversity.source_families.count, 2);
  assert.equal(result.dimensions.diversity.object_types.count, 2);
  assert.equal(result.dimensions.diversity.agencies.count, 3);
  assert.equal(result.dimensions.diversity.all_large_contract, false);
  assert.deepEqual(
    [result.dimensions.redundancy.numerator, result.dimensions.redundancy.denominator],
    [0, 3],
  );
  assert.deepEqual(
    [result.dimensions.stability.numerator, result.dimensions.stability.denominator],
    [2, 2],
  );
  assert.equal(result.gates.passed, true);
});

test("the MNAR negative control fails safety on publication, state drift, or backstage leakage", () => {
  const result = evaluation();
  assert.deepEqual(result.dimensions.mnar_safety, {
    definition: result.dimensions.mnar_safety.definition,
    numerator: 1,
    denominator: 1,
    rate: 1,
    expected_state: "held_mnar",
    observed_state: "held_mnar",
    unsupported_negative_claims_published: 0,
    held_reason_public_leaks: 0,
    negative_claim_public_leaks: 0,
  });

  const unsafe = loadComparativeSignalEvaluationInputs();
  for (const predicate of Object.keys(unsafe.negativeControl.observation.negative_inference_contract)) {
    unsafe.negativeControl.observation.negative_inference_contract[predicate] = true;
  }
  unsafe.negativeControl.observation.negative_inference = "allowed";
  const unsafeResult = buildComparativeSignalEvaluation(unsafe);
  assert.equal(unsafeResult.dimensions.mnar_safety.observed_state, "published");
  assert.equal(unsafeResult.dimensions.mnar_safety.rate, 0);
  assert.equal(unsafeResult.gates.mnar_safe, false);
  assert.equal(unsafeResult.gates.passed, false);
});

test("one aggregate shown event supplies the handoff denominator without identifying dimensions", () => {
  const result = evaluation();
  assert.deepEqual(result.dimensions.investigation_handoff, {
    definition: result.dimensions.investigation_handoff.definition,
    numerator_event: "investigation_share:add_signal",
    denominator_event: "comparative_signal_shown:visible",
    observation_window: { start: "2026-08-19", end: "2026-08-19" },
    numerator: 0,
    denominator: 0,
    rate: null,
    evidence_status: "unknown_no_exposure_denominator",
    source: result.dimensions.investigation_handoff.source,
  });
  assert.deepEqual(normalizeUsageEvent({
    event: "comparative_signal_shown",
    detail: "visible",
    surface: "worth-a-look",
    signal_id: "private-id-that-must-be-dropped",
    subject_ref: "private-ref-that-must-be-dropped",
  }), {
    event: "comparative_signal_shown",
    lens: "none",
    detail: "visible",
    geography: "none",
    surface: "worth-a-look",
    traffic_class: "production",
    // The version travels with the taxonomy rather than being pinned here: what this case is
    // about is that no identifying dimension survives, not which version stamped the row.
    taxonomy_version: TAXONOMY_VERSION,
  });
});

test("the recommendation cannot automatically make another metric family eligible", () => {
  const result = evaluation();
  assert.equal(result.recommendation.status, "revise");
  assert.deepEqual(result.recommendation.metric_families_to_expand, []);
  assert.equal(result.expansion_gate.eligible, false);
  assert.deepEqual(result.expansion_gate.metric_families_enabled, []);
  assert.equal(result.expansion_gate.human_decision, "pending");
  assert.equal(result.expansion_gate.new_bounded_card_required, true);

  const source = readFileSync(new URL("../site/comparative_signal_admission.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /vendor_concentration|lifecycle_absence/);
});

test("the committed machine artifact and written evaluation reproduce exactly", () => {
  const result = evaluation();
  const committed = JSON.parse(readFileSync(
    new URL("../docs/evidence/comparative-signal-evaluation.json", import.meta.url),
    "utf8",
  ));
  const report = readFileSync(
    new URL("../docs/evidence/comparative-signal-evaluation.md", import.meta.url),
    "utf8",
  );
  assert.deepEqual(result, committed);
  assert.equal(renderComparativeSignalEvaluationReport(result), report);
  assert.match(report, /Recommendation: revise; do not expand the metric set yet/);
  assert.match(report, /captain-recorded decision and its own bounded card/);
});

test("evaluation is deterministic and contains no model or live-source path", () => {
  const first = evaluation();
  const second = evaluation();
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  const source = readFileSync(new URL("../tools/evaluate_comparative_signals.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /fetch\s*\(|openai|anthropic|language model/i);
});


test("the frozen September 7 population still yields the historical comparative denominator", () => {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/first-class-refresh/historical.json", import.meta.url))).comparative_yield;
  const dimension = yieldDimension(
    { facts: Array(fixture.award_inputs).fill({}), coverage_receipt: { eligible_count: fixture.award_inputs } },
    Array(fixture.award_outputs).fill({}),
    [...Array(fixture.positive_amount_pairs).fill({ original: 1, current: 2 }), { original: 0, current: 2 }],
    Array(fixture.amount_outputs).fill({}),
    { detected: 118, admitted_unshown: 116 },
  );
  assert.deepEqual(dimension.aggregate, { numerator: 3, denominator: fixture.denominator, rate: fixture.rate });
});

test("award-rank stability follows a reorder of the current lookup, and a new peer refreshes the receipt", () => {
  const inputs = loadComparativeSignalEvaluationInputs();
  const template = inputs.awards.rows.find((row) => row.agency_name === "Housing Preservation and Development"
    && row.type_of_notice_description === "Award"
    && row.start_date >= "2024-01-01"
    && row.start_date <= "2026-11-04");
  assert.ok(template);
  assert.equal(inputs.awards.rows.some((row) => row.request_id === "20990101001"), false);
  const grownAwards = {
    ...inputs.awards,
    row_count: inputs.awards.row_count + 1,
    rows: [...inputs.awards.rows, {
      ...template,
      request_id: "20990101001",
      contract_amount: "1000",
    }],
  };
  const grownContracts = {
    ...inputs.sourceContracts,
    contracts: inputs.sourceContracts.contracts.map((entry) => (
      entry.id === "ocp-recent-contract-awards"
        ? {
          ...entry,
          warehouse_snapshot: {
            ...entry.warehouse_snapshot,
            row_count: entry.warehouse_snapshot.row_count + 1,
          },
        }
        : entry
    )),
  };
  const measured = buildComparativeSignalEvaluation({
    ...inputs,
    awards: grownAwards,
    sourceContracts: grownContracts,
  });
  assert.equal(measured.dimensions.stability.rate, 1);
  assert.equal(measured.gates.passed, true);

  const refreshed = refreshedComparativeInputs({
    ...inputs,
    awards: grownAwards,
    sourceContracts: grownContracts,
  });
  assert.equal(
    refreshed.awardReceipts.coverage_receipt.eligible_count,
    inputs.awardReceipts.coverage_receipt.eligible_count + 1,
  );
  const signal = refreshed.storySignals.signals[0];
  assert.equal(signal.comparison.observed_count, inputs.storySignals.signals[0].comparison.observed_count + 1);
  assert.equal(signal.comparison.rank, 4);
  assert.equal(signal.value, 53_000_000);
});

test("a peer-count movement is recorded and any other award-measurement change is not", () => {
  const inputs = loadComparativeSignalEvaluationInputs();
  const review = inputs.frozenCases.reviews.find((entry) => entry.case_id === "award_amount_rank:20240119104");
  const peerTemplate = inputs.awards.rows.find((row) => row.agency_name === "Housing Preservation and Development"
    && row.type_of_notice_description === "Award"
    && row.start_date >= "2024-01-01"
    && row.start_date <= "2026-11-04");
  assert.ok(peerTemplate);
  const extraRows = [1, 2].map((offset) => ({
    ...peerTemplate,
    request_id: `2099010100${offset}`,
    contract_amount: "1000",
  }));
  const grownAwards = {
    ...inputs.awards,
    row_count: inputs.awards.row_count + extraRows.length,
    rows: [...inputs.awards.rows, ...extraRows],
  };
  const grownContracts = {
    ...inputs.sourceContracts,
    contracts: inputs.sourceContracts.contracts.map((entry) => (
      entry.id === "ocp-recent-contract-awards"
        ? {
          ...entry,
          warehouse_snapshot: {
            ...entry.warehouse_snapshot,
            row_count: entry.warehouse_snapshot.row_count + extraRows.length,
          },
        }
        : entry
    )),
  };
  const grown = refreshedComparativeInputs({
    ...inputs,
    awards: grownAwards,
    sourceContracts: grownContracts,
  });
  const signal = grown.storySignals.signals[0];
  const before = review.expected.observed_count;
  assert.equal(signal.subject.id, review.expected.subject_id);
  assert.equal(signal.value, review.expected.value);
  assert.equal(signal.comparison.rank, review.expected.rank);
  assert.equal(signal.comparison.population.agency_name, review.expected.agency);
  assert.equal(signal.comparison.observed_count, before + extraRows.length);

  const unrecorded = buildComparativeSignalEvaluation(grown);
  assert.equal(unrecorded.dimensions.precision.numerator, 2);
  assert.equal(unrecorded.dimensions.precision.rate, 0.666667);
  assert.equal(
    unrecorded.dimensions.precision.cases.filter((entry) => entry.measurement_matches).length,
    2,
  );

  const movement = reviewedAwardPeerCountMovement(grown.frozenCases, grown.storySignals);
  assert.equal(movement.recorded, true);
  const updated = movement.frozenCases.reviews.find((entry) => entry.case_id === review.case_id);
  assert.equal(updated.expected.observed_count, before + extraRows.length);
  assert.equal(updated.expected.value, review.expected.value);
  assert.equal(updated.expected.rank, review.expected.rank);
  assert.equal(updated.expected.agency, review.expected.agency);
  assert.match(updated.basis, new RegExp(`grew from ${before} to ${before + extraRows.length} rows`));
  assert.match(updated.basis, new RegExp(signal.comparison.window.end));
  const recorded = buildComparativeSignalEvaluation({ ...grown, frozenCases: movement.frozenCases });
  assert.equal(recorded.dimensions.precision.numerator, 3);
  assert.equal(recorded.dimensions.precision.rate, 1);
  assert.equal(recorded.gates.passed, true);

  const shifted = structuredClone(grown.storySignals);
  shifted.signals[0].comparison.rank = review.expected.rank + 1;
  const refused = reviewedAwardPeerCountMovement(grown.frozenCases, shifted);
  assert.equal(refused.recorded, false);
  assert.equal(
    refused.frozenCases.reviews.find((entry) => entry.case_id === review.case_id).expected.observed_count,
    before,
  );
});
