import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  EXCLUSION_CANDIDATE_TIERS,
  PROCUREMENT_OVERSIGHT_INDICATORS,
  PROCUREMENT_OVERSIGHT_SCHEMA,
  PROCUREMENT_OVERSIGHT_SOURCES,
  procurementOversightHeadline,
  projectProcurementOversight,
  projectProcurementOversightIndicator,
  validateProcurementOversightDocument,
} from "../capabilities/procurement_oversight_projection.mjs";
import {
  PROCUREMENT_OVERSIGHT_CAPABILITY,
  PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE,
  executeProcurementOversight,
  formatProcurementOversightText,
  normalizeProcurementOversightInput,
  procurementOversightFromModel,
  procurementOversightProvider,
  validateProcurementOversightOutput,
} from "../capabilities/procurement_oversight.mjs";
import { RESEARCH_STRUCTURED_MAX_BYTES, researchResponseBytes } from "../capabilities/research_response_limits.mjs";
import {
  PROCUREMENT_OVERSIGHT_MAX_BYTES,
  PROCUREMENT_OVERSIGHT_PATH,
  buildProcurementOversightDocument,
  checkProcurementOversightText,
  serializeProcurementOversight,
  summaryDigest,
} from "../tools/build_procurement_oversight_indicators.mjs";

const TEXT = readFileSync(PROCUREMENT_OVERSIGHT_PATH, "utf8");
const MODEL = JSON.parse(TEXT);
const clone = (value) => structuredClone(value);
const byId = (result) => Object.fromEntries(result.indicators.map((indicator) => [indicator.id, indicator]));

function tampered(edit) {
  const model = clone(MODEL);
  edit(model.summaries);
  return model;
}

test("the committed read model is whole, canonical, pinned and small", () => {
  assert.deepEqual(checkProcurementOversightText(TEXT), []);
  assert.equal(MODEL.schema, PROCUREMENT_OVERSIGHT_SCHEMA);
  assert.deepEqual(Object.keys(MODEL.summaries), [...PROCUREMENT_OVERSIGHT_INDICATORS]);
  assert.ok(Buffer.byteLength(TEXT) <= PROCUREMENT_OVERSIGHT_MAX_BYTES);
  for (const id of PROCUREMENT_OVERSIGHT_INDICATORS) {
    const entry = MODEL.summaries[id];
    assert.equal(entry.summary_schema, PROCUREMENT_OVERSIGHT_SOURCES[id].summary_schema);
    assert.equal(entry.source_receipt.schema, PROCUREMENT_OVERSIGHT_SOURCES[id].receipt_schema);
    assert.match(entry.source_receipt.sha256, /^[0-9a-f]{64}$/);
    assert.equal(entry.summary_sha256, summaryDigest(entry.summary));
  }
});

test("the builder reproduces the committed read model from its own summaries", () => {
  const summaries = Object.fromEntries(PROCUREMENT_OVERSIGHT_INDICATORS.map((id) => [id, {
    summary: MODEL.summaries[id].summary,
    source_receipt_sha256: MODEL.summaries[id].source_receipt.sha256,
  }]));
  const rebuilt = buildProcurementOversightDocument(summaries, { generatedAt: MODEL.generated_at });
  assert.equal(serializeProcurementOversight(rebuilt), TEXT);
  assert.throws(() => buildProcurementOversightDocument({ ...summaries, unlisted_indicator: summaries.renewal_chains }, { generatedAt: MODEL.generated_at }), /undeclared indicator/);
  const { renewal_chains: omitted, ...missing } = summaries;
  assert.ok(omitted);
  assert.throws(() => buildProcurementOversightDocument(missing, { generatedAt: MODEL.generated_at }), /summary is missing: renewal_chains/);
});

test("a changed summary is caught by its digest even when it still reconciles", () => {
  const model = tampered((summaries) => { summaries.audit_recommendation_accountability.summary.procurement_scope.with_counterparty_term += 1; });
  assert.doesNotThrow(() => validateProcurementOversightDocument(model));
  assert.deepEqual(checkProcurementOversightText(serializeProcurementOversight(model)), [
    "audit_recommendation_accountability: summary no longer matches its pinned digest",
  ]);
});

test("the headline answer carries all six indicators without detail, inside the research budget", () => {
  const result = projectProcurementOversight(MODEL);
  assert.equal(result.indicator, null);
  assert.deepEqual(result.indicators.map(({ id }) => id), [...PROCUREMENT_OVERSIGHT_INDICATORS]);
  assert.deepEqual(result.coverage, {
    state: "observed",
    indicator_count: 6,
    returned: 6,
    population_basis: "full_population_receipt",
    statement: result.coverage.statement,
  });
  assert.deepEqual(result.freshness, { as_of: MODEL.generated_at });
  for (const indicator of result.indicators) {
    assert.equal(Object.hasOwn(indicator, "detail"), false);
    assert.equal(indicator.evidence.basis, "full_population_receipt");
    assert.equal(indicator.evidence.classification, "measured");
    assert.equal(indicator.evidence.scope_note, MODEL.summaries[indicator.id].summary.scope_note);
    assert.equal(indicator.source.receipt_sha256, MODEL.summaries[indicator.id].source_receipt.sha256);
    assert.ok(procurementOversightHeadline(indicator).length > 40);
  }
  assert.ok(researchResponseBytes(result) < RESEARCH_STRUCTURED_MAX_BYTES / 2);
  for (const id of PROCUREMENT_OVERSIGHT_INDICATORS) {
    const one = projectProcurementOversight(MODEL, { indicator: id });
    assert.equal(one.coverage.returned, 1);
    assert.ok(one.indicators[0].detail, `${id} detail`);
    assert.ok(researchResponseBytes(one) < RESEARCH_STRUCTURED_MAX_BYTES, `${id} fits the research budget`);
    assert.deepEqual(one.indicators[0], projectProcurementOversightIndicator(MODEL, id));
  }
  assert.throws(() => projectProcurementOversight(MODEL, { indicator: "vendor_fraud" }), /indicator must be one of/);
});

test("purchase-order bunching is read against the PON control at each micropurchase ceiling", () => {
  const { figures, vintage, evidence } = byId(projectProcurementOversight(MODEL)).purchase_order_threshold_bunching;
  assert.equal(evidence.evidentiary_status, "screening_indicator");
  assert.equal(figures.control_document_code, "PON");
  assert.ok(vintage.fiscal_years.length >= 1 && vintage.fiscal_years.every(Number.isInteger));
  assert.deepEqual(figures.comparisons.map(({ document_code: code, ceiling_usd: ceiling }) => [code, ceiling]), [
    ["PCC1", 35000], ["POC", 20000], ["POD", 20000],
  ]);
  assert.equal(figures.comparisons_evaluated, 3);
  assert.equal(figures.controlled_cliffs_confirmed, 3);
  for (const comparison of figures.comparisons) {
    assert.equal(comparison.control_document_code, "PON");
    const { target, control } = comparison.order_level;
    assert.equal(target.usd, comparison.ceiling_usd);
    assert.equal(control.usd, comparison.ceiling_usd);
    assert.equal(target.at_or_within_below, target.exactly_at + target.within_window_below);
    // The micropurchase code piles up under its ceiling; the control does not.
    assert.equal(target.cliff_signal, true);
    assert.equal(control.cliff_signal, false);
    assert.equal(comparison.order_level.control_symmetric, true);
    assert.ok(target.within_window_above < control.within_window_above);
    assert.equal(Object.hasOwn(comparison, "line_level"), false);
  }
  const detailed = projectProcurementOversightIndicator(MODEL, "purchase_order_threshold_bunching");
  assert.ok(detailed.figures.comparisons.every(({ line_level: level }) => level && typeof level.controlled_cliff_confirmed === "boolean"));
  // The detail keeps the edges where the control itself clusters, so the control is not presented as flat everywhere.
  const controlEdges = detailed.detail.order_edges.find(({ document_code: code }) => code === "PON").edges;
  assert.ok(controlEdges.some(({ usd, cliff_signal: cliff }) => usd === 100000 && cliff === true));
});

test("sub-vendor reporting publishes gaps, paid-to-date discrepancies and pass-through with exact decimals", () => {
  const { figures, vintage } = byId(projectProcurementOversight(MODEL)).sub_vendor_reporting;
  const gaps = figures.reporting_gaps;
  assert.ok(gaps.no_payments_submitted_rows > 0 && gaps.no_payments_submitted_rows < gaps.total_sub_contract_rows);
  assert.ok(gaps.declared_yes_without_sub_rows < gaps.declared_yes_total_primes);
  for (const value of [gaps.no_payments_submitted_amount_usd, figures.paid_to_date_discrepancy.excess_amount_above_paid_to_date_usd, figures.pass_through_concentration.sub_paid_total_usd]) {
    assert.match(value, /^-?\d+\.\d{2}$/, "dollar amounts stay exact decimal strings");
  }
  for (const value of [gaps.no_payments_submitted_row_share, gaps.declared_yes_missing_row_rate, figures.paid_to_date_discrepancy.discrepancy_rate, figures.pass_through_concentration.combined_high_pass_through.share_of_sub_payments]) {
    assert.match(value, /^\d\.\d{6}$/, "shares stay exact decimal strings");
    assert.ok(Number(value) >= 0 && Number(value) <= 1);
  }
  assert.ok(figures.paid_to_date_discrepancy.paid_in_year_above_largest_paid_to_date <= figures.paid_to_date_discrepancy.sub_contracts_with_payments_in_year);
  assert.ok(vintage.spending_fiscal_years.first <= vintage.spending_fiscal_years.last);
  // Contract rows reach back further than the payment year they are matched to.
  assert.ok(vintage.contracts_fiscal_years.first <= vintage.spending_fiscal_years.first);
  assert.equal(vintage.contracts_fiscal_years.last, vintage.spending_fiscal_years.last);
  const detail = projectProcurementOversightIndicator(MODEL, "sub_vendor_reporting").detail;
  assert.equal(
    detail.pass_through_bands.above_50_to_100_pct.prime_contracts + detail.pass_through_bands.above_100_pct.prime_contracts,
    figures.pass_through_concentration.combined_high_pass_through.prime_contracts,
  );
  assert.equal(detail.reporting_gaps.by_status.reduce((total, row) => total + row.rows, 0), gaps.total_sub_contract_rows);
  assert.ok(detail.payment_linkage.orphan_payment_rows >= 0);
});

test("renewal chains are published as a lower bound with the renewals that were not linked", () => {
  const { figures, vintage } = byId(projectProcurementOversight(MODEL)).renewal_chains;
  const floor = figures.lower_bound;
  assert.equal(floor.is_lower_bound, true);
  assert.equal(figures.stated_renewal_links + floor.renewal_awards_not_linked, figures.contracts_awarded_as_a_renewal);
  assert.equal(
    floor.without_renewal_pin_suffix + floor.without_earlier_term_in_window + floor.not_one_to_one + floor.not_later_than_earlier_term,
    floor.renewal_awards_not_linked,
  );
  // Most renewal awards carry no renewal suffix, which is why the chains are a floor.
  assert.ok(floor.without_renewal_pin_suffix > figures.stated_renewal_links);
  assert.ok(figures.chains_three_or_more_terms <= figures.renewal_chains);
  assert.ok(figures.span_years.median <= figures.span_years.p90 && figures.span_years.p90 <= figures.span_years.longest);
  assert.ok(vintage.fiscal_years.count > vintage.comparison_fiscal_years.count);
  assert.match(procurementOversightHeadline(byId(projectProcurementOversight(MODEL)).renewal_chains), /lower bound/);
  const detail = projectProcurementOversightIndicator(MODEL, "renewal_chains").detail;
  assert.equal(detail.full_window.contracts, figures.contracts);
  assert.ok(detail.comparison_window.contracts < detail.full_window.contracts);
  assert.equal(detail.partitions.verified, true);
});

test("capital projects publish budget growth, schedule slippage and the stale-period control", () => {
  const { figures, vintage } = byId(projectProcurementOversight(MODEL)).capital_project_overruns;
  const { budget, schedule, snapshot_controls: controls } = figures;
  assert.equal(budget.budget_units_increased + budget.budget_units_decreased + budget.budget_units_unchanged, budget.budget_units_measured);
  assert.equal(schedule.schedule_units_slipped_later + schedule.schedule_units_earlier + schedule.schedule_units_same, schedule.schedule_units_measured);
  assert.ok(budget.budget_units_measured <= budget.budget_units);
  assert.ok(schedule.unforecasted_schedule_units <= schedule.schedule_units);
  assert.equal(controls.stale_financial_date_periods.length, controls.stale_period_count);
  assert.ok(controls.stale_financial_date_periods.every((period) => period >= controls.first_period && period <= controls.last_period));
  assert.deepEqual(vintage, { first_period: controls.first_period, last_period: controls.last_period, period_count: controls.period_count });
});

test("register overlaps stay candidates on every count and never become findings", () => {
  const indicator = projectProcurementOversightIndicator(MODEL, "vendor_exclusion_overlaps");
  assert.equal(indicator.evidence.evidentiary_status, "candidate");
  const pairs = indicator.figures.candidate_pairs;
  assert.equal(pairs.evidentiary_status, "candidate");
  assert.equal(indicator.figures.vendor_names.evidentiary_status, "candidate");
  assert.deepEqual(pairs.tiers.map(({ tier }) => tier), EXCLUSION_CANDIDATE_TIERS.map(({ tier }) => tier));
  assert.equal(pairs.tiers.reduce((total, tier) => total + tier.pairs, 0), pairs.total);
  assert.equal(pairs.by_party_kind.reduce((total, kind) => total + kind.pairs, 0), pairs.total);
  assert.equal(indicator.detail.candidate_pairs_by_register_and_match.reduce((total, row) => total + row.pairs, 0), pairs.total);
  for (const row of [...pairs.tiers, ...pairs.by_party_kind, ...indicator.detail.candidate_pairs_by_register_and_match]) {
    assert.equal(row.evidentiary_status, "candidate");
  }
  // A person's name is flagged for disambiguation; an organization's is not.
  assert.deepEqual(pairs.by_party_kind.filter((kind) => kind.requires_homonym_disambiguation).map((kind) => kind.party_kind), ["individual"]);
  assert.equal(indicator.figures.registers.register_count, indicator.detail.registers.length);
  assert.ok(indicator.figures.registers.register_count >= 5);
  assert.equal(indicator.detail.registers.reduce((total, register) => total + register.records, 0), indicator.figures.registers.total_records);
  assert.ok(indicator.figures.vendor_names.with_candidate <= pairs.total);
  assert.match(indicator.vintage.as_of, /^\d{4}-\d{2}-\d{2}$/);
  const serialized = JSON.stringify(indicator);
  for (const word of ["accepted", "confirmed_match", "debarred_vendor"]) assert.equal(serialized.includes(word), false, word);
  assert.match(procurementOversightHeadline(indicator), /candidate/);
});

test("audit recommendations publish unresolved and agency-response rates that partition the tracker", () => {
  const { figures } = byId(projectProcurementOversight(MODEL)).audit_recommendation_accountability;
  const { implementation, agency_response: response } = figures;
  assert.equal(implementation.implemented + implementation.open + implementation.not_implemented + implementation.not_applicable + implementation.unknown, implementation.total_recommendations);
  assert.equal(implementation.open + implementation.not_implemented, implementation.unresolved_total);
  assert.equal(response.agreed_with + response.partially_agreed_with + response.disagreed_with + response.not_addressed, implementation.total_recommendations);
  assert.equal(response.disagreed_with + response.not_addressed, response.resisted_or_unaddressed_total);
  assert.ok(Math.abs(Number(implementation.unresolved_share_of_total) - implementation.unresolved_total / implementation.total_recommendations) < 1e-6);
  assert.ok(Math.abs(Number(response.resisted_or_unaddressed_share) - response.resisted_or_unaddressed_total / implementation.total_recommendations) < 1e-6);
  assert.ok(figures.procurement_scope.procurement_and_contracts_recommendations <= implementation.total_recommendations);
});

test("a read model that no longer reconciles is refused rather than served", () => {
  const cases = [
    [(s) => { s.purchase_order_threshold_bunching.summary.controlled_comparisons[1].order_level.target.at_or_within_below += 1; }, /at-or-below count does not reconcile/],
    [(s) => { s.purchase_order_threshold_bunching.summary.controlled_comparisons[0].control_code = "POC"; }, /names another control/],
    [(s) => { s.sub_vendor_reporting.summary.reporting_gaps.declared_yes_without_sub_rows += 1; }, /declared-Yes prime contracts does not reconcile/],
    [(s) => { s.renewal_chains.summary.after_window.unlinked_renewal_breakdown.without_renewal_pin_suffix -= 1; }, /unlinked renewal awards does not reconcile/],
    [(s) => { s.capital_project_overruns.summary.schedule_slippage_summary.schedule_units_slipped_later += 1; }, /measured schedule units does not reconcile/],
    [(s) => { s.capital_project_overruns.summary.snapshot_freshness_controls.stale_financial_date_periods = []; }, /stale financial-date periods/],
    [(s) => { s.vendor_exclusion_overlaps.summary.cross_check_summary.exact_name_in_force_overlapping_contract += 1; }, /candidate pairs by tier does not reconcile/],
    [(s) => { s.audit_recommendation_accountability.summary.implementation_summary.unresolved_total -= 1; }, /unresolved recommendations does not reconcile/],
    [(s) => { s.audit_recommendation_accountability.summary.scope_note = " "; }, /scope note is missing/],
    [(s) => { s.renewal_chains.summary_schema = "cityscroll.renewal_history_summary.v2"; }, /summary schema drifted/],
    [(s) => { s.sub_vendor_reporting.source_receipt.sha256 = "abc"; }, /content digests are missing/],
    [(s) => { delete s.capital_project_overruns; }, /exactly the declared indicators/],
  ];
  for (const [edit, expected] of cases) assert.throws(() => validateProcurementOversightDocument(tampered(edit)), expected);
  assert.throws(() => validateProcurementOversightDocument({ ...MODEL, schema: "cityscroll.other.v1" }), /unexpected schema/);
  assert.throws(() => validateProcurementOversightDocument({ ...MODEL, generated_at: "today" }), /generated_at/);
});

test("the capability answers through its registered provider and refuses anything else", async () => {
  const provider = procurementOversightProvider(async () => MODEL);
  const all = await executeProcurementOversight(provider, {});
  assert.deepEqual(Object.keys(all), PROCUREMENT_OVERSIGHT_CAPABILITY.output.fields);
  assert.equal(all.capability_reference, PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE);
  assert.equal(all.availability, "complete");
  assert.equal(all.indicators.length, 6);
  assert.equal(all.error, null);
  const one = await executeProcurementOversight(provider, { indicator: "renewal_chains" });
  assert.deepEqual(one.indicators.map(({ id }) => id), ["renewal_chains"]);
  assert.deepEqual(one, procurementOversightFromModel(MODEL, { indicator: "renewal_chains" }));

  assert.deepEqual(normalizeProcurementOversightInput({ indicator: "" }), { indicator: null });
  await assert.rejects(executeProcurementOversight(provider, { indicator: "bid_rigging" }), /indicator must be one of/);
  await assert.rejects(executeProcurementOversight(provider, { vendor: "Example" }), /does not accept field: vendor/);
  await assert.rejects(executeProcurementOversight({ ...provider, providerId: "another-provider" }, {}), /registered explicit provider/);
  await assert.rejects(executeProcurementOversight(null, {}), /registered explicit provider/);
});

test("an unreadable or unreconciled read model answers unavailable, not partial figures", async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    const expected = { capability_reference: PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE, availability: "unavailable", indicator: null, indicators: null, coverage: null, freshness: null, error: "unavailable" };
    assert.deepEqual(await executeProcurementOversight(procurementOversightProvider(async () => { throw new Error("offline"); }), {}), expected);
    const broken = tampered((s) => { s.vendor_exclusion_overlaps.summary.cross_check_summary.total_pairs += 1; });
    assert.deepEqual(
      await executeProcurementOversight(procurementOversightProvider(async () => broken), { indicator: "audit_recommendation_accountability" }),
      { ...expected, indicator: "audit_recommendation_accountability" },
    );
    assert.equal(formatProcurementOversightText(expected), "Procurement oversight indicators are unavailable right now.");
  } finally {
    console.error = quiet;
  }
});

test("the output contract rejects an answer that drops a candidate status, a scope note or its detail", () => {
  const good = procurementOversightFromModel(MODEL, { indicator: "vendor_exclusion_overlaps" });
  assert.equal(validateProcurementOversightOutput(good, { indicator: "vendor_exclusion_overlaps" }), good);
  const promoted = clone(good);
  promoted.indicators[0].figures.candidate_pairs.tiers[0].evidentiary_status = "accepted";
  assert.throws(() => validateProcurementOversightOutput(promoted, { indicator: "vendor_exclusion_overlaps" }), /lost its evidentiary status/);
  const unstamped = clone(good);
  delete unstamped.indicators[0].detail.candidate_pairs_by_register_and_match[0].evidentiary_status;
  assert.throws(() => validateProcurementOversightOutput(unstamped, { indicator: "vendor_exclusion_overlaps" }), /lost its evidentiary status/);
  const relabelled = clone(good);
  relabelled.indicators[0].evidence.evidentiary_status = "screening_indicator";
  assert.throws(() => validateProcurementOversightOutput(relabelled, { indicator: "vendor_exclusion_overlaps" }), /indicator is incomplete/);
  const unscoped = clone(good);
  unscoped.indicators[0].evidence.scope_note = "";
  assert.throws(() => validateProcurementOversightOutput(unscoped, { indicator: "vendor_exclusion_overlaps" }), /indicator is incomplete/);
  const undetailed = clone(good);
  delete undetailed.indicators[0].detail;
  assert.throws(() => validateProcurementOversightOutput(undetailed, { indicator: "vendor_exclusion_overlaps" }), /detail does not match the request/);
  assert.throws(() => validateProcurementOversightOutput(good, {}), /answered another indicator/);
  assert.throws(() => validateProcurementOversightOutput({ ...good, extra: true }, { indicator: "vendor_exclusion_overlaps" }), /output fields drifted/);
});

test("the text summary gives one headline and scope note per indicator", () => {
  const text = formatProcurementOversightText(procurementOversightFromModel(MODEL));
  const lines = text.split("\n").filter((line) => /^\d\. /.test(line));
  assert.equal(lines.length, 6);
  assert.equal(text.split("\n").filter((line) => line.startsWith("   Scope: ")).length, 6);
  assert.match(text, /Name one indicator for its detail\./);
  assert.match(lines[4], /vendor_exclusion_overlaps; candidate/);
  assert.match(formatProcurementOversightText(procurementOversightFromModel(MODEL, { indicator: "sub_vendor_reporting" })), /Omit indicator for the headline figures/);
});
