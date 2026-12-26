import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  CITY_RECORD_FLAGS,
  EXCLUSION_CANDIDATE_TIERS,
  PROCUREMENT_OVERSIGHT_INDICATORS,
  PROCUREMENT_OVERSIGHT_MATCH_STATUSES,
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
  checkProcurementOversightReceipts,
  checkProcurementOversightText,
  serializeProcurementOversight,
  summaryDigest,
} from "../tools/build_procurement_oversight_indicators.mjs";

const TEXT = readFileSync(PROCUREMENT_OVERSIGHT_PATH, "utf8");
const MODEL = JSON.parse(TEXT);
const clone = (value) => structuredClone(value);
const summaryDigestOfBytes = (bytes) => createHash("sha256").update(bytes).digest("hex");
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
    assert.deepEqual(entry.source_receipts.map(({ schema }) => schema), [...PROCUREMENT_OVERSIGHT_SOURCES[id].receipt_schemas]);
    for (const receipt of entry.source_receipts) assert.match(receipt.sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(Object.keys(entry), ["summary_schema", "source_receipts", "summary_sha256", "summary"]);
    assert.equal(entry.summary_sha256, summaryDigest(entry.summary));
  }
  assert.equal(PROCUREMENT_OVERSIGHT_INDICATORS.length, 11);
  const digests = PROCUREMENT_OVERSIGHT_INDICATORS.flatMap((id) => MODEL.summaries[id].source_receipts.map(({ sha256 }) => sha256));
  assert.equal(digests.length, 18);
  assert.equal(new Set(digests).size, digests.length, "no receipt is pinned twice");
});

test("the builder reproduces the committed read model from its own summaries", () => {
  const summaries = Object.fromEntries(PROCUREMENT_OVERSIGHT_INDICATORS.map((id) => [id, {
    summary: MODEL.summaries[id].summary,
    source_receipts: MODEL.summaries[id].source_receipts,
  }]));
  const rebuilt = buildProcurementOversightDocument(summaries, { generatedAt: MODEL.generated_at });
  assert.equal(serializeProcurementOversight(rebuilt), TEXT);
  assert.throws(() => buildProcurementOversightDocument({ ...summaries, bid_competition: { ...summaries.bid_competition, source_receipts: summaries.bid_competition.source_receipts.slice(0, 1) } }, { generatedAt: MODEL.generated_at }), /one source receipt per declared schema/);
  assert.throws(() => buildProcurementOversightDocument({ ...summaries, unlisted_indicator: summaries.renewal_chains }, { generatedAt: MODEL.generated_at }), /undeclared indicator/);
  const { renewal_chains: omitted, ...missing } = summaries;
  assert.ok(omitted);
  assert.throws(() => buildProcurementOversightDocument(missing, { generatedAt: MODEL.generated_at }), /summary is missing: renewal_chains/);
});

test("an indicator the summaries leave out keeps its committed entry", () => {
  const { summary, source_receipts: receipts } = MODEL.summaries.bid_competition;
  const refreshed = buildProcurementOversightDocument({ bid_competition: { summary, source_receipts: receipts } }, { generatedAt: MODEL.generated_at, carried: MODEL });
  assert.equal(serializeProcurementOversight(refreshed), TEXT);
  // A read model written before receipts were listed names its one receipt alone.
  const earlier = clone(MODEL);
  const [only] = earlier.summaries.renewal_chains.source_receipts;
  delete earlier.summaries.renewal_chains.source_receipts;
  earlier.summaries.renewal_chains.source_receipt = only;
  assert.equal(serializeProcurementOversight(buildProcurementOversightDocument({}, { generatedAt: MODEL.generated_at, carried: earlier })), TEXT);
  const edited = tampered((s) => { s.renewal_chains.summary.partition_count += 1; });
  assert.throws(() => buildProcurementOversightDocument({}, { generatedAt: MODEL.generated_at, carried: edited }), /carried summary no longer matches its pinned digest: renewal_chains/);
});

test("every pinned receipt digest must be a receipt file read under the schema the pin states", () => {
  const files = PROCUREMENT_OVERSIGHT_INDICATORS.flatMap((id) => MODEL.summaries[id].source_receipts.map(({ schema }, index) => ({
    id,
    index,
    name: `${id}-${index}.json`,
    bytes: Buffer.from(JSON.stringify({ schema, indicator: id, index })),
  })));
  const pinned = clone(MODEL);
  for (const file of files) pinned.summaries[file.id].source_receipts[file.index].sha256 = summaryDigestOfBytes(file.bytes);
  assert.deepEqual(checkProcurementOversightReceipts(pinned, files), []);
  assert.deepEqual(checkProcurementOversightReceipts(pinned, files.filter(({ id }) => id !== "parcel_ownership_and_city_leases")), [
    "parcel_ownership_and_city_leases: no file has the pinned digest for cityscroll.parcel_ownership_ledger_replay.v1",
  ]);
  const swapped = clone(pinned);
  swapped.summaries.bid_competition.source_receipts.reverse();
  swapped.summaries.bid_competition.source_receipts.forEach((receipt, index) => { receipt.schema = pinned.summaries.bid_competition.source_receipts[index].schema; });
  assert.equal(checkProcurementOversightReceipts(swapped, files).length, 2);
});

test("a changed summary is caught by its digest even when it still reconciles", () => {
  const model = tampered((summaries) => { summaries.audit_recommendation_accountability.summary.procurement_scope.with_counterparty_term += 1; });
  assert.doesNotThrow(() => validateProcurementOversightDocument(model));
  assert.deepEqual(checkProcurementOversightText(serializeProcurementOversight(model)), [
    "audit_recommendation_accountability: summary no longer matches its pinned digest",
  ]);
});

test("the headline answer carries all eleven indicators without detail, inside the research budget", () => {
  const result = projectProcurementOversight(MODEL);
  assert.equal(result.indicator, null);
  assert.deepEqual(result.indicators.map(({ id }) => id), [...PROCUREMENT_OVERSIGHT_INDICATORS]);
  assert.deepEqual(result.coverage, {
    state: "observed",
    indicator_count: 11,
    returned: 11,
    population_basis: "full_population_receipt",
    statement: result.coverage.statement,
  });
  assert.deepEqual(result.freshness, { as_of: MODEL.generated_at });
  for (const indicator of result.indicators) {
    assert.equal(Object.hasOwn(indicator, "detail"), false);
    assert.equal(indicator.evidence.basis, "full_population_receipt");
    assert.equal(indicator.evidence.classification, "measured");
    const entry = MODEL.summaries[indicator.id];
    if (PROCUREMENT_OVERSIGHT_SOURCES[indicator.id].receipt_summary) assert.equal(indicator.evidence.scope_note, entry.summary.scope_note);
    assert.ok(indicator.evidence.scope_note.length > 80, `${indicator.id} scope note`);
    assert.equal(Object.hasOwn(indicator.evidence, "does_not_establish"), false);
    assert.deepEqual(indicator.source.receipts, entry.source_receipts);
    assert.equal(indicator.source.receipt_sha256, entry.source_receipts[0].sha256);
    assert.equal(indicator.source.receipt_schema, entry.source_receipts[0].schema);
    assert.ok(procurementOversightHeadline(indicator).length > 40);
    assert.doesNotMatch(procurementOversightHeadline(indicator), /undefined|NaN/);
  }
  assert.ok(researchResponseBytes(result) < RESEARCH_STRUCTURED_MAX_BYTES * 0.6);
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
    [(s) => { s.sub_vendor_reporting.source_receipts[0].sha256 = "abc"; }, /content digests are missing/],
    [(s) => { s.bid_competition.source_receipts.pop(); }, /source receipt schema drifted/],
    [(s) => { s.vendor_registry_connections.source_receipts[4].sha256 = s.vendor_registry_connections.source_receipts[3].sha256; }, /two source receipts share one digest/],
    [(s) => { s.city_record_notice_timing.summary.timing.counts.short_window += 1; }, /short_window notices does not reconcile/],
    [(s) => { s.city_record_notice_timing.summary.notice_fields.coverage_summary.total_notices -= 1; }, /notices read does not reconcile/],
    [(s) => { s.city_record_notice_timing.summary.timing.flags.special_case_or_noncompetitive.by_notice_year.pop(); }, /special_case_or_noncompetitive notices does not reconcile/],
    [(s) => { s.city_record_notice_timing.summary.timing.does_not_establish = []; }, /timing\.does_not_establish is missing/],
    [(s) => { s.solicitation_changes_and_mwbe_goals.summary.solicitation_changes.corpus_summary.deadline_changes += 1; }, /solicitation records does not reconcile/],
    [(s) => { s.solicitation_changes_and_mwbe_goals.summary.mwbe_goal_tables.arithmetic_audit.identities_failed += 1; }, /arithmetic checks does not reconcile/],
    [(s) => { s.solicitation_changes_and_mwbe_goals.summary.mwbe_goal_tables.documents_with_printed_arithmetic_discrepancies.pop(); }, /failed arithmetic checks by document does not reconcile/],
    [(s) => { s.solicitation_changes_and_mwbe_goals.summary.mwbe_goal_tables.scope_note = ""; }, /scope notes is missing/],
    [(s) => { s.bid_competition.summary.population.totals.DOT.bids += 1; }, /bids by agency does not reconcile/],
    [(s) => { s.bid_competition.summary.population.indicators.by_agency[0].single_bidder_solicitations += 1; }, /single_bidder_solicitations by agency does not reconcile/],
    [(s) => { s.bid_competition.summary.population.indicators.identity.names_merged_by_tax_number += 1; }, /bidders after matching does not reconcile/],
    [(s) => { s.bid_competition.summary.population.verdict = "differs"; }, /did not match its key/],
    [(s) => { s.bid_competition.summary.population.indicators.bidders.listed[0].tax_number = "123456789"; }, /a tax number is carried/],
    [(s) => { s.bid_competition.summary.population.indicators.pairs.listed[0].tax_numbers = ["123456789", "987654321"]; }, /a tax number is carried/],
    [(s) => { s.parcel_ownership_and_city_leases.summary.cross_check.colp_leased.lots_with_no_owner_named += 1; }, /leased lots by how the owner is named does not reconcile/],
    [(s) => { s.parcel_ownership_and_city_leases.summary.reference.difference_count = 1; }, /did not agree with its reference/],
    [(s) => { s.parcel_ownership_and_city_leases.summary.cross_check.lease_contracts.total_usd = "1.00"; }, /lease contract dollars do not reconcile/],
    [(s) => { delete s.parcel_ownership_and_city_leases.summary.does_not_establish; }, /does_not_establish is missing/],
    [(s) => { s.vendor_registry_connections.summary.registry_links.population.links_by_status.candidate -= 1; }, /register links by status does not reconcile/],
    [(s) => { const by = s.vendor_registry_connections.summary.registry_links.population.links_by_status; by.accepted += by.candidate; delete by.candidate; }, /not counted by accepted, candidate and contradicted/],
    [(s) => { s.vendor_registry_connections.summary.registry_links.governance_signals.legal_form_conflict_links -= 1; }, /contradicted links by reason does not reconcile/],
    [(s) => { delete s.vendor_registry_connections.summary.doing_business.staging_hygiene.staged_by_reason.homonym; }, /rows held back by reason does not reconcile/],
    [(s) => { s.vendor_registry_connections.summary.doing_business.contact_hygiene.roles_telephone_values = 3; }, /roles_telephone_values is not zero/],
    [(s) => { s.vendor_registry_connections.summary.connection_leads.counts.leads_by_status.one_strand += 1; }, /leads by number of shared facts does not reconcile/],
    [(s) => { s.vendor_registry_connections.summary.judged_sample.totals.common_control += 1; }, /pairs judged common_control does not reconcile/],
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
  assert.equal(all.indicators.length, 11);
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
  const lines = text.split("\n").filter((line) => /^\d+\. /.test(line));
  assert.equal(lines.length, 11);
  assert.equal(text.split("\n").filter((line) => line.startsWith("   Scope: ")).length, 11);
  assert.match(lines[9], /parcel_ownership_and_city_leases; candidate/);
  assert.match(lines[10], /8,728 accepted, 8,056 candidate, 472 contradicted/);
  assert.doesNotMatch(text, /undefined|NaN|\[object/);
  assert.match(text, /Name one indicator for its detail\./);
  assert.match(lines[4], /vendor_exclusion_overlaps; candidate/);
  assert.match(formatProcurementOversightText(procurementOversightFromModel(MODEL, { indicator: "sub_vendor_reporting" })), /Omit indicator for the headline figures/);
});

test("City Record notices count each due-date flag once and agree with the notice-field coverage", () => {
  const { figures, detail, vintage, evidence, source } = projectProcurementOversightIndicator(MODEL, "city_record_notice_timing");
  assert.equal(evidence.evidentiary_status, "screening_indicator");
  assert.deepEqual(vintage, { snapshot_date: "2026-12-04" });
  assert.deepEqual(figures.notices, { read: 139517, with_a_due_date: 51932, agencies: 144 });
  assert.deepEqual(figures.thresholds, { short_window_days: 7, max_normal_window_days: 730 });
  assert.deepEqual(figures.due_date_flags, { expired_or_same_day: 188, short_window: 6012, far_future_deadline: 147 });
  assert.equal(figures.special_case_or_noncompetitive, 26724);
  assert.equal(figures.field_coverage.total_notices, figures.notices.read);
  assert.equal(figures.field_coverage.due_at_coverage, "0.372227");
  assert.equal(figures.deadline_anomalies.due_more_than_two_years_after_start, figures.due_date_flags.far_future_deadline);
  assert.deepEqual(Object.keys(detail.flags), [...CITY_RECORD_FLAGS]);
  for (const flag of CITY_RECORD_FLAGS) {
    const total = (rows) => rows.reduce((sum, row) => sum + row.notices, 0);
    assert.equal(total(detail.flags[flag].by_notice_type), detail.flags[flag].notices, `${flag} by type`);
    assert.equal(total(detail.flags[flag].by_notice_year), detail.flags[flag].notices, `${flag} by year`);
  }
  assert.deepEqual(detail.flags.short_window.by_notice_type[0], { notice_type: "Intent to Award", notices: 3123 });
  // Agencies are public bodies and are named as the City Record names them.
  assert.equal(detail.by_agency.agencies, 144);
  assert.equal(detail.by_agency.listed[0].agency_name, "Citywide Administrative Services");
  assert.equal(detail.registered_contract_linkage.contracts_total, 30450);
  assert.equal(evidence.does_not_establish.length, 8);
  assert.match(evidence.does_not_establish[0], /^That a flagged notice broke a rule\./);
  assert.equal(source.receipts.length, 2);
  assert.match(procurementOversightHeadline({ id: "city_record_notice_timing", figures }), /6,012 gave 7 days or fewer/);
});

test("solicitation changes and M/WBE goal tables publish what was read and the printed sums that do not add up", () => {
  const { figures, detail, evidence } = projectProcurementOversightIndicator(MODEL, "solicitation_changes_and_mwbe_goals");
  const { solicitation_changes: changes, mwbe_goal_tables: tables } = figures;
  assert.equal(changes.documents, 155);
  assert.deepEqual(changes.listed_as, { addendum: 116, postponement_notice: 15, questions_and_answers: 24 });
  assert.equal(changes.deadline_changes + 16 + changes.eligibility_records + changes.specification_revisions + changes.question_answers, changes.records);
  assert.equal(changes.documents_with_many_changes, 82);
  assert.equal(detail.solicitation_changes.documents_with_many_changes.total, 82);
  assert.equal(detail.solicitation_changes.documents_with_many_changes.listed.length, 5);
  assert.equal(detail.solicitation_changes.documents_not_read_cleanly.length, changes.documents_not_read_cleanly);
  assert.equal(tables.files, 58);
  assert.equal(tables.goals + tables.results, tables.records);
  assert.equal(tables.goal_and_result_pairs, 961);
  const audit = tables.arithmetic_audit;
  assert.equal(audit.identities_passed + audit.identities_within_rounding + audit.identities_failed, audit.identities_checked);
  assert.equal(audit.identities_failed, 124);
  assert.equal(audit.identity_failure_rate, "0.002162");
  // Every disputed cell was found on the printed page, so the publication prints the discrepancy.
  assert.equal(audit.failed_cells_confirmed_as_printed, audit.cells_in_failed_identities);
  assert.equal(detail.mwbe_goal_tables.documents_with_printed_arithmetic_discrepancies.length, audit.documents_with_failed_identities);
  assert.equal(detail.mwbe_goal_tables.by_document_kind.utilization_plan.identities_failed, 0);
  assert.match(evidence.scope_note, /legitimate bidder-question clarifications/);
  assert.match(evidence.scope_note, /discrepancies printed in the source publication rather than parser errors/);
  assert.equal(Object.hasOwn(evidence, "does_not_establish"), false);
});

test("bid competition is read across DOT, DEP and DCAS and carries no tax number", () => {
  const { figures, detail, vintage, evidence, source } = projectProcurementOversightIndicator(MODEL, "bid_competition");
  assert.equal(evidence.evidentiary_status, "screening_indicator");
  assert.equal(vintage.pinned_on, "2026-12-26");
  assert.deepEqual(figures.coverage, { files: 636, agencies: ["DCAS", "DEP", "DOT"], solicitations: 634, bids: 3655, bids_with_an_amount: 3619, bidders: 810 });
  assert.equal(figures.competition.single_bidder_solicitations, 81);
  assert.equal(figures.competition.single_bidder_rate, "0.141115");
  assert.equal(figures.by_agency.reduce((sum, row) => sum + row.single_bidder_solicitations, 0), figures.competition.single_bidder_solicitations);
  const matching = figures.bidder_matching;
  assert.equal(matching.bids_with_a_tax_number + matching.bids_without_a_tax_number, figures.coverage.bids);
  assert.equal(matching.bidders_by_name - matching.names_merged_by_tax_number + matching.bidders_added_by_tax_number, matching.bidders);
  assert.equal(matching.bidders_with_a_tax_number, 388);
  for (const value of Object.values(matching)) assert.equal(typeof value, "number", "bidder matching is counts only");
  assert.equal(detail.most_frequent_bidders.total, 810);
  assert.deepEqual(Object.keys(detail.most_frequent_bidders.listed[0]), ["name", "solicitations", "lots", "low_lots"]);
  assert.equal(detail.bidders_most_often_on_the_same_solicitations.listed.length, 5);
  assert.deepEqual(detail.agencies_not_reached.map(({ agency }) => agency), ["DDC", "NYCHA", "DCAS"]);
  assert.equal(detail.citywide_history.overall.solicitations, 945);
  assert.equal(detail.daily_capture.published.openings, 65);
  // No nine-digit tax number, and no field that would hold one, reaches any answer.
  const text = JSON.stringify(projectProcurementOversight(MODEL, { indicator: "bid_competition" }));
  assert.doesNotMatch(text, /"tax_numbers?":\s*("|\[)/);
  assert.doesNotMatch(JSON.stringify([detail.most_frequent_bidders, detail.bidders_most_often_on_the_same_solicitations, matching]), /\b\d{9}\b/);
  assert.equal(evidence.does_not_establish.length, 5);
  assert.match(evidence.scope_note, /^These figures do not establish that any bidder coordinated a bid/);
  assert.equal(source.receipts.length, 2);
});

test("parcel ownership keeps every owner and vendor match a candidate and carries public names as printed", () => {
  const good = procurementOversightFromModel(MODEL, { indicator: "parcel_ownership_and_city_leases" });
  const [{ figures, detail, evidence }] = good.indicators;
  assert.equal(evidence.evidentiary_status, "candidate");
  assert.deepEqual(figures.city_property_file, { rows: 17298, rows_marked_leased: 861, rows_marked_no_use: 3136, rows_marked_leased_and_no_use: 1 });
  const leased = figures.leased_lots;
  assert.equal(leased.owner_named_by_latest_deed + leased.owner_from_parcel_file_only + leased.no_owner_named, leased.lots);
  assert.equal(figures.owner_groups.evidentiary_status, "candidate");
  assert.equal(figures.owner_groups.clusters_of_more_than_one_entity, 24);
  assert.equal(figures.owner_groups.shared_address_limit, 8);
  assert.equal(figures.lease_contracts.total_usd, "15671242818.67");
  assert.equal(figures.lease_contracts.vendor_name_is_a_parcel_owner_name.evidentiary_status, "candidate");
  assert.equal(figures.lease_contracts.vendor_name_is_on_a_recorded_deed_or_lease.contracts, 167);
  assert.equal(figures.deeds_near_a_lease.acquisition_before_event_matches + figures.deeds_near_a_lease.transfer_after_event_matches, figures.deeds_near_a_lease.timing_matches_total);
  // Statutorily public names and addresses stay in plain text, under their status.
  assert.equal(detail.examples.evidentiary_status, "candidate");
  assert.deepEqual(detail.examples.largest_owner_groups[1].owner_entities, ["114-15 GUY BREWER BOULEVARD, LLC", "165-25 147TH AVENUE, LLC", "85-01 24TH AVENUE, LLC"]);
  assert.match(detail.examples.largest_owner_groups[1].connecting_addresses[0], /444 MERRICK ROAD/);
  assert.equal(detail.examples.lease_vendors_named_on_a_deed_or_lease_other_than_city_or_state[0].vendor, "19-20 Bush Terminal Owner LP");
  assert.equal(evidence.does_not_establish.length, 8);
  assert.match(evidence.does_not_establish[2], /every match is a candidate/);

  const input = { indicator: "parcel_ownership_and_city_leases" };
  assert.equal(validateProcurementOversightOutput(good, input), good);
  for (const strip of [
    (i) => { delete i.figures.owner_groups.evidentiary_status; },
    (i) => { i.figures.lease_contracts.vendor_name_is_a_parcel_owner_name.evidentiary_status = "accepted"; },
    (i) => { delete i.figures.lease_contracts.vendor_name_is_on_a_recorded_deed_or_lease; },
    (i) => { delete i.detail.examples.evidentiary_status; },
    (i) => { i.detail.contract_vendors.evidentiary_status = "confirmed"; },
  ]) {
    const stripped = clone(good);
    strip(stripped.indicators[0]);
    assert.throws(() => validateProcurementOversightOutput(stripped, input), /lost (its evidentiary|the candidate) status/);
  }
});

test("vendor register links are counted apart as accepted, candidate, contradicted and homonym, and fail closed", () => {
  const input = { indicator: "vendor_registry_connections" };
  const good = procurementOversightFromModel(MODEL, input);
  const [{ figures, detail, evidence, vintage, source }] = good.indicators;
  assert.equal(evidence.evidentiary_status, "candidate");
  assert.deepEqual(PROCUREMENT_OVERSIGHT_SOURCES.vendor_registry_connections.match_statuses, [...PROCUREMENT_OVERSIGHT_MATCH_STATUSES]);
  assert.deepEqual(vintage, { leads_as_of: "2026-12-26", doing_business_snapshot_date: "2026-12-15", judged_on: "2026-12-26" });
  const links = figures.register_links;
  assert.deepEqual(links.by_status, [
    { evidentiary_status: "accepted", links: 8728 },
    { evidentiary_status: "candidate", links: 8056 },
    { evidentiary_status: "contradicted", links: 472 },
  ]);
  assert.equal(links.by_status.reduce((sum, row) => sum + row.links, 0), links.total);
  assert.equal(links.vendors_carrying_an_identifier, 0);
  assert.equal(Object.values(links.contradicted_by_reason).reduce((sum, value) => sum + value, 0), 472);
  assert.deepEqual(links.campaign_contributor_name_overlap.by_status, [{ evidentiary_status: "accepted", links: 0 }, { evidentiary_status: "candidate", links: 31 }, { evidentiary_status: "contradicted", links: 1 }]);
  assert.deepEqual(links.federal_exclusion_name_overlap, { vendors: 5, links: 5, evidentiary_status: "candidate" });
  assert.deepEqual(figures.doing_business.one_name_on_more_than_one_person, { rows: 5441, names: 1207, evidentiary_status: "homonym", pair_claims_withheld: true });
  assert.equal(figures.doing_business.people_in_a_control_role_at_more_than_one_organization.people, 1259);
  const leads = figures.connection_leads;
  assert.equal(leads.by_shared_facts.reduce((sum, row) => sum + row.leads, 0), leads.total);
  assert.ok(leads.by_shared_facts.every((row) => row.evidentiary_status === "candidate"));
  assert.deepEqual(figures.judged_sample.verdicts, { common_control: 33, real_tie: 11, service_provider: 4, no_tie_found: 8, undetermined: 4 });
  assert.equal(figures.judged_sample.pairs_judged, 60);
  assert.equal(figures.judged_sample.readers, 1);
  assert.equal(detail.register_links.by_register.length, links.registers);
  for (const register of detail.register_links.by_register) {
    assert.equal(register.by_status.reduce((sum, row) => sum + row.vendors, 0) + register.not_found, register.vendors);
  }
  assert.ok(detail.connection_leads.by_kind_of_shared_fact.every((row) => row.evidentiary_status === "candidate"));
  assert.equal(detail.doing_business.rows_held_back_by_reason.homonym, 5441);
  assert.equal(source.receipts.length, 5);
  assert.ok(evidence.does_not_establish.length >= 20);
  assert.match(evidence.scope_note, /every vendor link rests on a name/);

  assert.equal(validateProcurementOversightOutput(good, input), good);
  for (const [strip, expected] of [
    [(i) => { i.figures.register_links.by_status = [{ evidentiary_status: "accepted", links: 17256 }]; }, /does not count accepted, candidate, contradicted apart/],
    [(i) => { i.figures.register_links.by_status[1].evidentiary_status = "accepted"; }, /does not count accepted, candidate, contradicted apart/],
    [(i) => { delete i.figures.register_links.by_status[2].evidentiary_status; }, /lost its evidentiary status/],
    [(i) => { delete i.figures.register_links.federal_exclusion_name_overlap.evidentiary_status; }, /lost (its evidentiary|the candidate) status/],
    [(i) => { i.figures.doing_business.one_name_on_more_than_one_person.evidentiary_status = "accepted"; }, /lost the homonym status/],
    [(i) => { delete i.figures.doing_business.one_name_on_more_than_one_person; }, /lost the homonym status/],
    [(i) => { delete i.figures.connection_leads.by_shared_facts[0].evidentiary_status; }, /lost (its evidentiary|the candidate) status/],
    [(i) => { i.figures.connection_leads.by_shared_facts = []; }, /lost the candidate status/],
    [(i) => { i.detail.connection_leads.by_kind_of_shared_fact[0].evidentiary_status = "confirmed"; }, /lost its evidentiary status/],
    [(i) => { i.source.receipts.pop(); }, /does not name its source receipts/],
  ]) {
    const stripped = clone(good);
    strip(stripped.indicators[0]);
    assert.throws(() => validateProcurementOversightOutput(stripped, input), expected);
  }
});

test("every answer names all the receipts it was read from and no answer carries a private reference", () => {
  const all = procurementOversightFromModel(MODEL);
  assert.equal(validateProcurementOversightOutput(all, {}), all);
  assert.equal(all.indicators.flatMap(({ source }) => source.receipts).length, 18);
  // The read model holds counts, public names and public addresses: no file path, command line or held-file name.
  assert.doesNotMatch(TEXT, /"command"|"held_files"|pinned-replay|\.jsonl|operations\/|"rss_bytes"|"file":/);
});
