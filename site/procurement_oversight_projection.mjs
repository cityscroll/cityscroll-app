// Pure projection of the pinned procurement-oversight read model
// (site/data/procurement_oversight_indicators.json) into bounded, reader-shaped
// indicators. The read model carries six receipt-level summaries verbatim; this
// module checks that each one still reconciles with itself and shapes it. It reads
// no store, no clock and no network, and it has an identical copy under site/ so
// the static surface never imports across the engine boundary.
//
// Every figure is a count or an exact decimal string measured over a whole
// published population. None of them is a finding about a named party: each
// indicator carries the source's own scope note, and register overlaps keep the
// evidentiary status `candidate` on every count they publish.

export const PROCUREMENT_OVERSIGHT_SCHEMA = "cityscroll.procurement_oversight_indicators.v1";
export const PROCUREMENT_OVERSIGHT_VERSION = 1;
export const PROCUREMENT_OVERSIGHT_URL = "data/procurement_oversight_indicators.json";

export const PROCUREMENT_OVERSIGHT_INDICATORS = Object.freeze([
  "purchase_order_threshold_bunching",
  "sub_vendor_reporting",
  "renewal_chains",
  "capital_project_overruns",
  "vendor_exclusion_overlaps",
  "audit_recommendation_accountability",
]);

// A screening indicator describes a population pattern that warrants a closer
// read. A candidate is a possible match between two public records that no
// identifier has confirmed. Neither is an accepted finding.
export const PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES = Object.freeze(["screening_indicator", "candidate"]);

export const PROCUREMENT_OVERSIGHT_SOURCES = Object.freeze({
  purchase_order_threshold_bunching: Object.freeze({
    title: "Purchase orders at the micropurchase ceiling",
    summary_schema: "cityscroll.purchase_order_bunching.v1",
    receipt_schema: "cityscroll.purchase_order_spending_receipt.v1",
    evidentiary_status: "screening_indicator",
    publisher: "Checkbook NYC purchase-order spending",
  }),
  sub_vendor_reporting: Object.freeze({
    title: "Sub-vendor reporting gaps and pass-through",
    summary_schema: "cityscroll.sub_vendor_reporting_summary.v1",
    receipt_schema: "cityscroll.sub_vendor_links_receipt.v1",
    evidentiary_status: "screening_indicator",
    publisher: "Checkbook NYC sub-vendor contracts and payments",
  }),
  renewal_chains: Object.freeze({
    title: "Multi-year renewal chains",
    summary_schema: "cityscroll.renewal_history_summary.v1",
    receipt_schema: "cityscroll.data.checkbook_history_replay.v1",
    evidentiary_status: "screening_indicator",
    publisher: "Checkbook NYC contract history",
  }),
  capital_project_overruns: Object.freeze({
    title: "Capital project budget growth and schedule slippage",
    summary_schema: "cityscroll.capital_overrun_receipt_summary.v1",
    receipt_schema: "cityscroll.capital_project_snapshots_replay.v1",
    evidentiary_status: "screening_indicator",
    publisher: "NYC Capital Projects Dashboard reporting periods",
  }),
  vendor_exclusion_overlaps: Object.freeze({
    title: "Vendor names on exclusion and debarment registers",
    summary_schema: "cityscroll.exclusion_overlap_receipt_summary.v1",
    receipt_schema: "cityscroll.vendor_exclusion_ledger_replay.v1",
    evidentiary_status: "candidate",
    publisher: "SAM.gov exclusions, NYS OMIG exclusions, NYS DOL debarment list, NYS DOL contractor registry and NYS OGS non-responsible list",
  }),
  audit_recommendation_accountability: Object.freeze({
    title: "Comptroller audit recommendations",
    summary_schema: "cityscroll.audit_accountability_receipt_summary.v1",
    receipt_schema: "cityscroll.audit_recommendations_replay.v1",
    evidentiary_status: "screening_indicator",
    publisher: "NYC Comptroller Audit Recommendations Tracker",
  }),
});

// The five ways a candidate register pair is counted, in the order a reviewer
// would read them. They partition the candidate pairs exactly.
export const EXCLUSION_CANDIDATE_TIERS = Object.freeze([
  Object.freeze({ tier: "exact_name_in_force_overlapping_contract", field: "exact_name_in_force_overlapping_contract" }),
  Object.freeze({ tier: "stem_only_in_force_overlapping_contract", field: "stem_only_in_force_overlapping_contract" }),
  Object.freeze({ tier: "in_force_without_contract_overlap", field: "in_force_without_contract_overlap" }),
  Object.freeze({ tier: "ended_historical", field: "ended_historical_pairs" }),
  Object.freeze({ tier: "pending_or_undated", field: "pending_or_undated_pairs" }),
]);

const SHA256 = /^[0-9a-f]{64}$/;
const CIVIL_DAY = /^\d{4}-\d{2}-\d{2}$/;

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function fail(indicator, message) {
  throw new TypeError(`procurement oversight ${indicator}: ${message}`);
}

function count(indicator, value, field) {
  if (!Number.isInteger(value) || value < 0) fail(indicator, `${field} must be a non-negative whole number`);
  return value;
}

function conserve(indicator, label, parts, whole) {
  const sum = parts.reduce((total, part) => total + count(indicator, part, label), 0);
  if (sum !== count(indicator, whole, label)) fail(indicator, `${label} does not reconcile (${sum} against ${whole})`);
}

function section(indicator, summary, field) {
  if (!isObject(summary[field])) fail(indicator, `${field} is missing`);
  return summary[field];
}

function list(indicator, value, field) {
  if (!Array.isArray(value) || !value.length) fail(indicator, `${field} is missing`);
  return value;
}

function fiscalYearSpan(years) {
  if (!Array.isArray(years) || !years.length) return null;
  return { first: Math.min(...years), last: Math.max(...years), count: years.length };
}

// ---------------------------------------------------------------------------
// Reconciliation. A summary whose parts no longer add up to its whole is not
// served: a wrong partial figure is worse than an unavailable one.

const RECONCILE = Object.freeze({
  purchase_order_threshold_bunching(id, summary) {
    const comparisons = list(id, summary.controlled_comparisons, "controlled_comparisons");
    if (typeof summary.control_code !== "string" || !summary.control_code) fail(id, "control_code is missing");
    for (const comparison of comparisons) {
      if (comparison.control_code !== summary.control_code) fail(id, `${comparison.document_code} names another control`);
      for (const level of ["order_level", "line_level"]) {
        for (const side of ["target", "control"]) {
          const edge = comparison[level]?.[side];
          if (!isObject(edge) || edge.usd !== comparison.ceiling_usd) fail(id, `${comparison.document_code} ${level} ${side} is not measured at its ceiling`);
          conserve(id, `${comparison.document_code} ${level} ${side} at-or-below count`, [edge.exactly_at, edge.within_window_below], edge.at_or_within_below);
          count(id, edge.within_window_above, "within_window_above");
        }
        if (typeof comparison[level].controlled_cliff_confirmed !== "boolean") fail(id, `${comparison.document_code} ${level} verdict is missing`);
      }
    }
  },
  sub_vendor_reporting(id, summary) {
    const gaps = section(id, summary, "reporting_gaps");
    conserve(id, "declared-Yes prime contracts", [gaps.declared_yes_with_sub_rows, gaps.declared_yes_without_sub_rows], gaps.declared_yes_total_primes);
    conserve(id, "sub-contract rows by key", [gaps.distinct_contract_reference_keys, gaps.duplicate_rows_above_distinct_keys], gaps.total_sub_contract_rows);
    conserve(id, "sub-contract rows by status", list(id, gaps.by_status, "by_status").map((row) => row.rows), gaps.total_sub_contract_rows);
    const passThrough = section(id, summary, "pass_through_concentration");
    conserve(id, "high pass-through prime contracts", [
      passThrough.above_50_to_100_pct?.prime_contracts,
      passThrough.above_100_pct?.prime_contracts,
    ], passThrough.combined_high_pass_through?.prime_contracts);
    const paid = section(id, summary, "paid_to_date_discrepancy");
    if (count(id, paid.paid_in_year_above_largest_paid_to_date, "paid-to-date discrepancies") > count(id, paid.sub_contracts_with_payments_in_year, "sub-contracts with payments")) {
      fail(id, "paid-to-date discrepancies exceed the sub-contracts measured");
    }
    section(id, summary, "payment_linkage");
  },
  renewal_chains(id, summary) {
    for (const field of ["before_window", "after_window"]) {
      const window = section(id, summary, field);
      const breakdown = window.unlinked_renewal_breakdown;
      if (!isObject(breakdown)) fail(id, `${field} unlinked breakdown is missing`);
      conserve(id, `${field} renewal awards`, [window.renewals_stated, window.unlinked_renewal_awards], window.contracts_awarded_as_a_renewal);
      conserve(id, `${field} unlinked renewal awards`, Object.values(breakdown), window.unlinked_renewal_awards);
      conserve(id, `${field} renewal chains by term count`, Object.values(window.renewal_chain_terms || {}), window.renewal_chains);
      if (!fiscalYearSpan(window.fiscal_years)) fail(id, `${field} fiscal years are missing`);
    }
    section(id, summary, "longitudinal_lift");
  },
  capital_project_overruns(id, summary) {
    const budget = section(id, summary, "budget_overrun_summary");
    conserve(id, "measured budget units", [budget.budget_units_increased, budget.budget_units_decreased, budget.budget_units_unchanged], budget.budget_units_measured);
    const schedule = section(id, summary, "schedule_slippage_summary");
    conserve(id, "measured schedule units", [schedule.schedule_units_slipped_later, schedule.schedule_units_earlier, schedule.schedule_units_same], schedule.schedule_units_measured);
    const controls = section(id, summary, "snapshot_freshness_controls");
    if (!Array.isArray(controls.stale_financial_date_periods)
        || controls.stale_financial_date_periods.length !== count(id, controls.stale_period_count, "stale periods")) {
      fail(id, "stale financial-date periods do not match their count");
    }
  },
  vendor_exclusion_overlaps(id, summary) {
    const ledger = section(id, summary, "ledger_summary");
    const registers = list(id, ledger.by_source, "by_source");
    conserve(id, "register records", registers.map((row) => row.records), ledger.total_records);
    conserve(id, "register records by status", [ledger.in_force_records, ledger.ended_records, ledger.not_yet_effective_records, ledger.undated_records], ledger.total_records);
    const cross = section(id, summary, "cross_check_summary");
    conserve(id, "candidate pairs by tier", EXCLUSION_CANDIDATE_TIERS.map(({ field }) => cross[field]), cross.total_pairs);
    conserve(id, "candidate pairs by party kind", Object.values(cross.by_party_kind || {}), cross.total_pairs);
    conserve(id, "candidate pairs by register", list(id, cross.by_source_and_match, "by_source_and_match").map((row) => row.pairs), cross.total_pairs);
    if (!CIVIL_DAY.test(String(summary.as_of || ""))) fail(id, "as_of is missing");
  },
  audit_recommendation_accountability(id, summary) {
    const implementation = section(id, summary, "implementation_summary");
    conserve(id, "recommendations by status", [implementation.implemented, implementation.open, implementation.not_implemented, implementation.not_applicable, implementation.unknown], implementation.total_recommendations);
    conserve(id, "unresolved recommendations", [implementation.open, implementation.not_implemented], implementation.unresolved_total);
    const response = section(id, summary, "agency_resistance_summary");
    conserve(id, "recommendations by agency response", [response.agreed_with, response.partially_agreed_with, response.disagreed_with, response.not_addressed], implementation.total_recommendations);
    conserve(id, "disagreed or not addressed", [response.disagreed_with, response.not_addressed], response.resisted_or_unaddressed_total);
    section(id, summary, "procurement_scope");
    const linkage = section(id, summary, "index_linkage");
    conserve(id, "tracker audits", [linkage.tracker_audits_matched, linkage.tracker_audits_unmatched], linkage.tracker_audits);
  },
});

/**
 * Accept the read model only whole: its schema, all six summaries under the
 * schemas this projection reads, a content digest for each source receipt, and
 * figures that reconcile with themselves.
 */
export function validateProcurementOversightDocument(document) {
  if (!isObject(document) || document.schema !== PROCUREMENT_OVERSIGHT_SCHEMA || document.version !== PROCUREMENT_OVERSIGHT_VERSION) {
    throw new TypeError("procurement oversight read model has an unexpected schema");
  }
  if (!CIVIL_DAY.test(String(document.generated_at || ""))) throw new TypeError("procurement oversight read model has no generated_at day");
  if (!isObject(document.summaries)) throw new TypeError("procurement oversight read model has no summaries");
  const published = Object.keys(document.summaries);
  if (published.length !== PROCUREMENT_OVERSIGHT_INDICATORS.length) throw new TypeError("procurement oversight read model does not carry exactly the declared indicators");
  for (const id of PROCUREMENT_OVERSIGHT_INDICATORS) {
    const entry = document.summaries[id];
    const source = PROCUREMENT_OVERSIGHT_SOURCES[id];
    if (!isObject(entry) || !isObject(entry.summary)) fail(id, "summary is missing");
    if (entry.summary_schema !== source.summary_schema || entry.summary.schema !== source.summary_schema) fail(id, "summary schema drifted");
    if (entry.source_receipt?.schema !== source.receipt_schema || entry.summary.source_receipt_schema !== source.receipt_schema) fail(id, "source receipt schema drifted");
    if (!SHA256.test(String(entry.source_receipt?.sha256 || "")) || !SHA256.test(String(entry.summary_sha256 || ""))) fail(id, "content digests are missing");
    if (typeof entry.summary.scope_note !== "string" || !entry.summary.scope_note.trim()) fail(id, "scope note is missing");
    RECONCILE[id](id, entry.summary);
  }
  return document;
}

// ---------------------------------------------------------------------------
// Shaping. `figures` is the bounded headline every answer carries; `detail` is
// added only when one indicator is asked for by id.

const SHAPE = Object.freeze({
  purchase_order_threshold_bunching(summary, detail) {
    const comparisons = summary.controlled_comparisons.map((comparison) => ({
      document_code: comparison.document_code,
      control_document_code: comparison.control_code,
      ceiling_usd: comparison.ceiling_usd,
      window_usd: comparison.window_usd,
      threshold_note: comparison.threshold_note,
      authority: comparison.authority,
      order_level: comparison.order_level,
      ...(detail ? { line_level: comparison.line_level } : {}),
    }));
    return {
      vintage: { fiscal_years: summary.fiscal_years },
      figures: {
        control_document_code: summary.control_code,
        window_usd: summary.window_usd,
        cliff_policy: summary.cliff_policy,
        comparisons_evaluated: comparisons.length,
        controlled_cliffs_confirmed: comparisons.filter(({ order_level: level }) => level.controlled_cliff_confirmed).length,
        comparisons,
      },
      // Every dollar edge that was measured, including the edges where the
      // control code itself clusters, so a reader can see what the control does
      // away from the micropurchase ceilings.
      detail: { order_edges: summary.order_edges, line_edges: summary.line_edges },
    };
  },
  sub_vendor_reporting(summary) {
    const gaps = summary.reporting_gaps;
    const passThrough = summary.pass_through_concentration;
    return {
      vintage: {
        spending_fiscal_years: fiscalYearSpan(summary.spending_fiscal_years),
        contracts_fiscal_years: fiscalYearSpan(summary.contracts_fiscal_years),
      },
      figures: {
        reporting_gaps: {
          total_sub_contract_rows: gaps.total_sub_contract_rows,
          no_payments_submitted_rows: gaps.no_payments_submitted_rows,
          no_payments_submitted_row_share: gaps.no_payments_submitted_row_share,
          no_payments_submitted_amount_usd: gaps.no_payments_submitted_amount_usd,
          no_payments_submitted_amount_share: gaps.no_payments_submitted_amount_share,
          declared_yes_total_primes: gaps.declared_yes_total_primes,
          declared_yes_without_sub_rows: gaps.declared_yes_without_sub_rows,
          declared_yes_missing_row_rate: gaps.declared_yes_missing_row_rate,
          duplicate_rows_above_distinct_keys: gaps.duplicate_rows_above_distinct_keys,
          sub_current_amount_duplication_gap_usd: gaps.sub_current_amount_duplication_gap_usd,
        },
        paid_to_date_discrepancy: summary.paid_to_date_discrepancy,
        pass_through_concentration: {
          prime_contracts_with_sub_payments: passThrough.prime_contracts_with_sub_payments,
          sub_paid_total_usd: passThrough.sub_paid_total_usd,
          citywide_prime_paid_usd: passThrough.citywide_prime_paid_usd,
          citywide_reported_sub_share: passThrough.citywide_reported_sub_share,
          reported_cohort_sub_share: passThrough.reported_cohort_sub_share,
          combined_high_pass_through: passThrough.combined_high_pass_through,
        },
      },
      detail: {
        reporting_gaps: gaps,
        pass_through_bands: {
          above_50_to_100_pct: passThrough.above_50_to_100_pct,
          above_100_pct: passThrough.above_100_pct,
          no_prime_payment_in_year: passThrough.no_prime_payment_in_year,
        },
        payment_linkage: summary.payment_linkage,
      },
    };
  },
  renewal_chains(summary) {
    const full = summary.after_window;
    const breakdown = full.unlinked_renewal_breakdown;
    return {
      vintage: { fiscal_years: fiscalYearSpan(full.fiscal_years), comparison_fiscal_years: fiscalYearSpan(summary.before_window.fiscal_years) },
      figures: {
        contracts: full.contracts,
        contracts_awarded_as_a_renewal: full.contracts_awarded_as_a_renewal,
        stated_renewal_links: full.renewals_stated,
        stated_renewal_coverage_of_awards: full.stated_renewal_coverage_of_awards,
        renewal_chains: full.renewal_chains,
        chains_three_or_more_terms: full.chains_three_or_more_terms,
        chains_three_or_more_share: full.chains_three_or_more_share,
        span_years: full.span_years,
        longest_renewal_chain: full.longest_renewal_chain,
        // Stated links are a floor, not the number of renewals: a renewal with
        // no R00x PIN suffix, or whose earlier term lies outside the captured
        // fiscal years, is counted here and is never inferred into a chain.
        lower_bound: {
          is_lower_bound: true,
          renewal_awards_not_linked: full.unlinked_renewal_awards,
          without_renewal_pin_suffix: breakdown.without_renewal_pin_suffix,
          without_earlier_term_in_window: breakdown.without_earlier_term_in_window,
          not_one_to_one: breakdown.not_one_to_one,
          not_later_than_earlier_term: breakdown.not_later_than_earlier_term,
        },
        longitudinal_lift: summary.longitudinal_lift,
      },
      detail: {
        full_window: full,
        comparison_window: summary.before_window,
        partitions: { verified: summary.partitions_verified, count: summary.partition_count },
      },
    };
  },
  capital_project_overruns(summary) {
    const controls = summary.snapshot_freshness_controls;
    return {
      vintage: { first_period: controls.first_period, last_period: controls.last_period, period_count: controls.period_count },
      figures: {
        budget: summary.budget_overrun_summary,
        schedule: summary.schedule_slippage_summary,
        // A period that repeats the prior period's financial date is named so a
        // change across it is not read as two changes.
        snapshot_controls: controls,
      },
      detail: {
        rows: {
          dashboard_rows: summary.dashboard_rows,
          legacy_rows: summary.legacy_rows,
          budget_history_rows: summary.budget_history_rows,
          schedule_history_rows: summary.schedule_history_rows,
        },
      },
    };
  },
  vendor_exclusion_overlaps(summary) {
    const ledger = summary.ledger_summary;
    const cross = summary.cross_check_summary;
    const candidate = "candidate";
    return {
      vintage: { as_of: summary.as_of },
      figures: {
        registers: {
          register_count: ledger.by_source.length,
          total_records: ledger.total_records,
          in_force_records: ledger.in_force_records,
          identifier_coverage: ledger.identifier_coverage,
        },
        vendor_names: {
          evaluated: cross.vendor_names,
          with_match_key: cross.vendor_names_with_key,
          active: cross.vendor_names_active,
          with_candidate: cross.vendor_names_with_candidate,
          active_with_candidate_in_force: cross.active_vendor_names_with_candidate_in_force,
          overall_candidate_rate: cross.overall_vendor_candidate_rate,
          active_in_force_candidate_rate: cross.active_vendor_in_force_rate,
          evidentiary_status: candidate,
        },
        candidate_pairs: {
          total: cross.total_pairs,
          evidentiary_status: candidate,
          tiers: EXCLUSION_CANDIDATE_TIERS.map(({ tier, field }) => ({ tier, pairs: cross[field], evidentiary_status: candidate })),
          by_party_kind: Object.entries(cross.by_party_kind).map(([partyKind, pairs]) => ({
            party_kind: partyKind,
            pairs,
            evidentiary_status: candidate,
            // A person's name can belong to more than one person.
            requires_homonym_disambiguation: partyKind === "individual",
          })),
        },
      },
      detail: {
        registers: ledger.by_source,
        register_records_by_party_kind: ledger.by_party_kind,
        register_record_status: {
          in_force: ledger.in_force_records,
          ended: ledger.ended_records,
          not_yet_effective: ledger.not_yet_effective_records,
          undated: ledger.undated_records,
          with_identifier: ledger.with_identifier,
        },
        candidate_pairs_by_register_and_match: cross.by_source_and_match.map((row) => ({ ...row, evidentiary_status: candidate })),
        observations: cross.observations,
      },
    };
  },
  audit_recommendation_accountability(summary) {
    return {
      vintage: {},
      figures: {
        implementation: summary.implementation_summary,
        agency_response: summary.agency_resistance_summary,
        procurement_scope: summary.procurement_scope,
      },
      detail: { index_linkage: summary.index_linkage },
    };
  },
});

function projectEntry(document, id, detail) {
  const entry = document.summaries[id];
  const source = PROCUREMENT_OVERSIGHT_SOURCES[id];
  const shaped = SHAPE[id](entry.summary, detail);
  return {
    id,
    title: source.title,
    evidence: {
      basis: "full_population_receipt",
      classification: "measured",
      evidentiary_status: source.evidentiary_status,
      scope_note: entry.summary.scope_note,
    },
    vintage: shaped.vintage,
    figures: shaped.figures,
    ...(detail ? { detail: shaped.detail } : {}),
    source: {
      publisher: source.publisher,
      summary_schema: source.summary_schema,
      receipt_schema: source.receipt_schema,
      receipt_sha256: entry.source_receipt.sha256,
    },
  };
}

/** One indicator with its detail, read from a validated read model. */
export function projectProcurementOversightIndicator(document, id) {
  if (!PROCUREMENT_OVERSIGHT_INDICATORS.includes(id)) throw new TypeError(`indicator must be one of: ${PROCUREMENT_OVERSIGHT_INDICATORS.join(", ")}`);
  return projectEntry(validateProcurementOversightDocument(document), id, true);
}

/**
 * The bounded answer: every indicator's headline figures, or one indicator with
 * its detail when `indicator` names it.
 */
export function projectProcurementOversight(document, { indicator = null } = {}) {
  validateProcurementOversightDocument(document);
  if (indicator !== null && !PROCUREMENT_OVERSIGHT_INDICATORS.includes(indicator)) {
    throw new TypeError(`indicator must be one of: ${PROCUREMENT_OVERSIGHT_INDICATORS.join(", ")}`);
  }
  const selected = indicator === null ? PROCUREMENT_OVERSIGHT_INDICATORS : [indicator];
  return {
    indicator,
    indicators: selected.map((id) => projectEntry(document, id, indicator !== null)),
    coverage: {
      state: "observed",
      indicator_count: PROCUREMENT_OVERSIGHT_INDICATORS.length,
      returned: selected.length,
      population_basis: "full_population_receipt",
      statement: "Each indicator is measured over a whole published population and pinned to the content digest of the receipt it was read from. Indicators describe population patterns; the read model holds no record-level rows, so no indicator names a party.",
    },
    // The day the summaries were pinned. Each indicator's vintage names the
    // fiscal years, reporting periods or register day it measures.
    freshness: { as_of: document.generated_at },
  };
}

function money(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return String(value);
  if (Math.abs(amount) >= 1e9) return `$${(amount / 1e9).toFixed(2)}B`;
  if (Math.abs(amount) >= 1e6) return `$${(amount / 1e6).toFixed(2)}M`;
  return `$${amount.toLocaleString("en-US")}`;
}

function percent(value) {
  const share = Number(value);
  return Number.isFinite(share) ? `${(share * 100).toFixed(1)}%` : String(value);
}

const whole = (value) => Number(value).toLocaleString("en-US");

const HEADLINE = Object.freeze({
  purchase_order_threshold_bunching({ figures }) {
    const parts = figures.comparisons.map(({ document_code: code, ceiling_usd: ceiling, order_level: level }) => (
      `${code} ${whole(level.target.at_or_within_below)} orders at or within $${figures.window_usd} below $${whole(ceiling)} against ${whole(level.target.within_window_above)} above (${figures.control_document_code} control ${whole(level.control.at_or_within_below)} against ${whole(level.control.within_window_above)})`
    ));
    return `${figures.controlled_cliffs_confirmed} of ${figures.comparisons_evaluated} micropurchase document codes cluster at their ceiling while the control does not: ${parts.join("; ")}.`;
  },
  sub_vendor_reporting({ figures }) {
    const gaps = figures.reporting_gaps;
    const paid = figures.paid_to_date_discrepancy;
    const high = figures.pass_through_concentration.combined_high_pass_through;
    return `${whole(gaps.no_payments_submitted_rows)} sub-contract rows (${percent(gaps.no_payments_submitted_row_share)}, ${money(gaps.no_payments_submitted_amount_usd)}) report no payments submitted; ${whole(gaps.declared_yes_without_sub_rows)} of ${whole(gaps.declared_yes_total_primes)} prime contracts declared as having subcontracts carry no sub-vendor rows; ${whole(paid.paid_in_year_above_largest_paid_to_date)} of ${whole(paid.sub_contracts_with_payments_in_year)} paid sub-contracts exceed their paid-to-date (${money(paid.excess_amount_above_paid_to_date_usd)}); ${whole(high.prime_contracts)} prime contracts report sub-vendor payments above half of the prime's own payments in the year (${percent(high.share_of_sub_payments)} of reported sub-vendor payments).`;
  },
  renewal_chains({ figures }) {
    const floor = figures.lower_bound;
    return `${whole(figures.stated_renewal_links)} stated renewal links form ${whole(figures.renewal_chains)} chains, ${whole(figures.chains_three_or_more_terms)} of them three or more terms; median span ${figures.span_years.median} years, longest ${figures.span_years.longest}. This is a lower bound: ${whole(floor.renewal_awards_not_linked)} renewal awards are not linked, ${whole(floor.without_renewal_pin_suffix)} of them because the PIN carries no renewal suffix.`;
  },
  capital_project_overruns({ figures }) {
    const { budget, schedule, snapshot_controls: controls } = figures;
    const stale = controls.stale_financial_date_periods.length ? ` Period ${controls.stale_financial_date_periods.join(", ")} repeats an earlier financial date.` : "";
    return `${whole(budget.budget_units_increased)} of ${whole(budget.budget_units_measured)} measured project budgets increased (${percent(budget.budget_increase_rate)}); ${whole(schedule.schedule_units_slipped_later)} of ${whole(schedule.schedule_units_measured)} measured completion dates moved later (${percent(schedule.schedule_slip_rate)}); ${whole(schedule.unforecasted_schedule_units)} projects carry no forecast.${stale}`;
  },
  vendor_exclusion_overlaps({ figures }) {
    const tiers = figures.candidate_pairs.tiers.filter(({ pairs }) => pairs > 0).map(({ tier, pairs }) => `${pairs} ${tier.replaceAll("_", " ")}`);
    return `${whole(figures.candidate_pairs.total)} candidate pairs between ${whole(figures.vendor_names.evaluated)} City vendor names and ${whole(figures.registers.total_records)} records on ${figures.registers.register_count} registers: ${tiers.join("; ")}. Every pair is a candidate that no identifier has confirmed.`;
  },
  audit_recommendation_accountability({ figures }) {
    const { implementation, agency_response: response } = figures;
    return `${whole(implementation.unresolved_total)} of ${whole(implementation.total_recommendations)} recommendations are unresolved (${percent(implementation.unresolved_share_of_total)}); agencies disagreed with or did not address ${whole(response.resisted_or_unaddressed_total)} (${percent(response.resisted_or_unaddressed_share)}).`;
  },
});

/** One plain sentence of headline figures for an indicator already projected. */
export function procurementOversightHeadline(indicator) {
  const headline = HEADLINE[indicator?.id];
  if (!headline) throw new TypeError("procurement oversight indicator is not recognized");
  return headline(indicator);
}
