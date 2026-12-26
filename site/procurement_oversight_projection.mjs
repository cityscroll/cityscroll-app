// Pure projection of the pinned procurement-oversight read model
// (site/data/procurement_oversight_indicators.json) into bounded, reader-shaped
// indicators. The read model carries eleven summaries of full-population
// receipts; this module checks that each one still reconciles with itself and
// shapes it. It reads no store, no clock and no network, and it has an identical
// copy under site/ so the static surface never imports across the engine
// boundary.
//
// Every figure is a count or an exact decimal string measured over a whole
// published population. None of them is a finding about a named party: each
// indicator carries the source's own scope note. A count of matches between two
// public records keeps its evidentiary status (accepted, candidate, contradicted
// or homonym) wherever it is published, and a public name the source prints is
// carried as printed.

export const PROCUREMENT_OVERSIGHT_SCHEMA = "cityscroll.procurement_oversight_indicators.v2";
export const PROCUREMENT_OVERSIGHT_VERSION = 2;
export const PROCUREMENT_OVERSIGHT_URL = "data/procurement_oversight_indicators.json";

export const PROCUREMENT_OVERSIGHT_INDICATORS = Object.freeze([
  "purchase_order_threshold_bunching",
  "sub_vendor_reporting",
  "renewal_chains",
  "capital_project_overruns",
  "vendor_exclusion_overlaps",
  "audit_recommendation_accountability",
  "city_record_notice_timing",
  "solicitation_changes_and_mwbe_goals",
  "bid_competition",
  "parcel_ownership_and_city_leases",
  "vendor_registry_connections",
]);

// A screening indicator describes a population pattern that warrants a closer
// read. A candidate is a possible match between two public records that no
// identifier has confirmed. Neither is an accepted finding.
export const PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES = Object.freeze(["screening_indicator", "candidate"]);

// The status a count of matches carries. An accepted match rests on a second
// agreeing fact, a candidate on a name alone, a contradicted match on a fact that
// disagrees, and a homonym is one name carried by more than one person.
export const PROCUREMENT_OVERSIGHT_MATCH_STATUSES = Object.freeze(["accepted", "candidate", "contradicted", "homonym"]);

export const PROCUREMENT_OVERSIGHT_SOURCES = Object.freeze({
  purchase_order_threshold_bunching: Object.freeze({
    title: "Purchase orders at the micropurchase ceiling",
    summary_schema: "cityscroll.purchase_order_bunching.v1",
    receipt_schemas: Object.freeze(["cityscroll.purchase_order_spending_receipt.v1"]),
    receipt_summary: true,
    evidentiary_status: "screening_indicator",
    publisher: "Checkbook NYC purchase-order spending",
  }),
  sub_vendor_reporting: Object.freeze({
    title: "Sub-vendor reporting gaps and pass-through",
    summary_schema: "cityscroll.sub_vendor_reporting_summary.v1",
    receipt_schemas: Object.freeze(["cityscroll.sub_vendor_links_receipt.v1"]),
    receipt_summary: true,
    evidentiary_status: "screening_indicator",
    publisher: "Checkbook NYC sub-vendor contracts and payments",
  }),
  renewal_chains: Object.freeze({
    title: "Multi-year renewal chains",
    summary_schema: "cityscroll.renewal_history_summary.v1",
    receipt_schemas: Object.freeze(["cityscroll.data.checkbook_history_replay.v1"]),
    receipt_summary: true,
    evidentiary_status: "screening_indicator",
    publisher: "Checkbook NYC contract history",
  }),
  capital_project_overruns: Object.freeze({
    title: "Capital project budget growth and schedule slippage",
    summary_schema: "cityscroll.capital_overrun_receipt_summary.v1",
    receipt_schemas: Object.freeze(["cityscroll.capital_project_snapshots_replay.v1"]),
    receipt_summary: true,
    evidentiary_status: "screening_indicator",
    publisher: "NYC Capital Projects Dashboard reporting periods",
  }),
  vendor_exclusion_overlaps: Object.freeze({
    title: "Vendor names on exclusion and debarment registers",
    summary_schema: "cityscroll.exclusion_overlap_receipt_summary.v1",
    receipt_schemas: Object.freeze(["cityscroll.vendor_exclusion_ledger_replay.v1"]),
    receipt_summary: true,
    evidentiary_status: "candidate",
    match_statuses: Object.freeze(["candidate"]),
    publisher: "SAM.gov exclusions, NYS OMIG exclusions, NYS DOL debarment list, NYS DOL contractor registry and NYS OGS non-responsible list",
  }),
  audit_recommendation_accountability: Object.freeze({
    title: "Comptroller audit recommendations",
    summary_schema: "cityscroll.audit_accountability_receipt_summary.v1",
    receipt_schemas: Object.freeze(["cityscroll.audit_recommendations_replay.v1"]),
    receipt_summary: true,
    evidentiary_status: "screening_indicator",
    publisher: "NYC Comptroller Audit Recommendations Tracker",
  }),
  city_record_notice_timing: Object.freeze({
    title: "City Record notice deadlines and special-case purchases",
    summary_schema: "cityscroll.procurement_oversight.city_record_notice_timing.v1",
    receipt_schemas: Object.freeze(["cityscroll.city_record_timing_indicators_receipt.v1", "cityscroll.city_record_notice_fields_receipt.v1"]),
    evidentiary_status: "screening_indicator",
    publisher: "NYC Open Data, City Record Online",
  }),
  solicitation_changes_and_mwbe_goals: Object.freeze({
    title: "Solicitation addenda and M/WBE goal tables",
    summary_schema: "cityscroll.procurement_oversight.solicitation_changes_and_mwbe_goals.v1",
    receipt_schemas: Object.freeze(["cityscroll.solicitation_notice_replay.v1", "cityscroll.mwbe_goal_tables_replay.v1"]),
    evidentiary_status: "screening_indicator",
    publisher: "City Record solicitation documents, and M/WBE utilization plans, agency compliance reports and Comptroller annual reports",
  }),
  bid_competition: Object.freeze({
    title: "Bid openings and competition at DOT, DEP and DCAS",
    summary_schema: "cityscroll.procurement_oversight.bid_competition.v1",
    receipt_schemas: Object.freeze(["cityscroll.bid_results_population_replay.v1", "cityscroll.bid_openings_capture_replay.v1"]),
    evidentiary_status: "screening_indicator",
    publisher: "NYC DOT online bids, NYC DEP bid results and NYC DCAS bid tabulations",
  }),
  parcel_ownership_and_city_leases: Object.freeze({
    title: "Owners of lots the City leases or does not own",
    summary_schema: "cityscroll.procurement_oversight.parcel_ownership_and_city_leases.v1",
    receipt_schemas: Object.freeze(["cityscroll.parcel_ownership_ledger_replay.v1"]),
    evidentiary_status: "candidate",
    match_statuses: Object.freeze(["candidate"]),
    publisher: "NYC DCAS City Owned and Leased Property, NYC DCP MapPLUTO, NYC DOF ACRIS and Checkbook NYC contracts",
  }),
  vendor_registry_connections: Object.freeze({
    title: "Vendor names on corporate registers and Doing Business filings",
    summary_schema: "cityscroll.procurement_oversight.vendor_registry_connections.v1",
    receipt_schemas: Object.freeze([
      "cityscroll.registry_links_population.v1",
      "cityscroll.doing_business_research_input_replay.v1",
      "cityscroll.doing_business_vendor_crosswalk_replay.v1",
      "cityscroll.vendor_connection_leads_replay.v1",
      "cityscroll.research_vendor_leads_judged_sample.v1",
    ]),
    evidentiary_status: "candidate",
    match_statuses: Object.freeze(["accepted", "candidate", "contradicted", "homonym"]),
    publisher: "NYS DOS active corporations, IRS Exempt Organizations Business Master File, SAM.gov exclusions, NYC CFB contributions and the NYC Doing Business Database",
  }),
});

// The five ways a candidate register pair is counted, in the order a reviewer
// would read them. They partition the candidate pairs exactly.
// The four ways a City Record notice is flagged, in the order a reader would
// take them up. The first three are read from the due date and overlap nothing
// else; the fourth is read from the stated selection method and reason.
export const CITY_RECORD_FLAGS = Object.freeze(["expired_or_same_day", "short_window", "far_future_deadline", "special_case_or_noncompetitive"]);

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

function sumOf(indicator, values, label) {
  return values.reduce((total, value) => total + count(indicator, value, label), 0);
}

function isSha256(value) {
  return SHA256.test(String(value || ""));
}

// Two lists name the same things, in any order.
function sameMembers(left, right) {
  const wanted = new Set(right);
  return left.length === right.length && new Set(left).size === wanted.size && left.every((value) => wanted.has(value));
}

function same(indicator, label, ...values) {
  values.forEach((value) => count(indicator, value, label));
  if (values.some((value) => value !== values[0])) fail(indicator, `${label} does not reconcile (${values.join(" against ")})`);
}

function atMost(indicator, label, part, whole) {
  if (count(indicator, part, label) > count(indicator, whole, label)) fail(indicator, `${label} exceeds its whole (${part} against ${whole})`);
}

function strings(indicator, value, field) {
  if (!Array.isArray(value) || !value.length || value.some((item) => typeof item !== "string" || !item.trim())) fail(indicator, `${field} is missing`);
  return value;
}

// A list of [label, count] pairs, as a receipt prints a breakdown.
function pairTotal(indicator, pairs, label) {
  return sumOf(indicator, list(indicator, pairs, label).map((pair) => pair?.[1]), label);
}

function pairRows(pairs, key) {
  return pairs.map(([label, notices]) => ({ [key]: label, notices }));
}

// A tax number a bid sheet prints can be a person's. None is carried: a summary
// that holds one is refused whole. Counts of tax numbers are not tax numbers.
function refuseTaxNumbers(indicator, value) {
  if (Array.isArray(value)) return value.forEach((child) => refuseTaxNumbers(indicator, child));
  if (!isObject(value)) return undefined;
  for (const [key, child] of Object.entries(value)) {
    if ((key === "tax_number" && child !== null && !isObject(child)) || (key === "tax_numbers" && Array.isArray(child))) fail(indicator, "a tax number is carried");
    refuseTaxNumbers(indicator, child);
  }
  return undefined;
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
  city_record_notice_timing(id, summary, source) {
    const timing = section(id, summary, "timing");
    const fields = section(id, summary, "notice_fields");
    if (timing.source_receipt_schema !== source.receipt_schemas[0] || fields.source_receipt_schema !== source.receipt_schemas[1]) fail(id, "source receipt schema drifted");
    const counts = section(id, timing, "counts");
    const coverage = section(id, fields, "coverage_summary");
    const anomalies = section(id, fields, "deadline_anomalies");
    same(id, "notices read", counts.notices_read, timing.notice_rows, coverage.total_notices);
    same(id, "notices with a due date", counts.notices_with_due_days, coverage.with_due_at, anomalies.due_dates_total);
    same(id, "due dates more than two years out", counts.far_future_deadline, anomalies.due_more_than_two_years_after_start);
    atMost(id, "notices flagged on their due date", sumOf(id, [counts.expired_or_same_day, counts.short_window, counts.far_future_deadline], "flagged notices"), counts.notices_with_due_days);
    for (const flag of CITY_RECORD_FLAGS) {
      const flagged = section(id, section(id, timing, "flags"), flag);
      same(id, `${flag} notices`, flagged.notices, counts[flag], pairTotal(id, flagged.by_notice_type, `${flag} by notice type`), pairTotal(id, flagged.by_notice_year, `${flag} by year`));
    }
    const agencies = section(id, timing, "by_agency");
    same(id, "agencies", agencies.agencies, counts.agencies);
    atMost(id, "agencies listed", list(id, agencies.first, "by_agency.first").length, agencies.agencies);
    for (const row of agencies.first) {
      if (typeof row.agency_name !== "string" || !row.agency_name) fail(id, "an agency row has no name");
      atMost(id, `${row.agency_name} notices with a due date`, row.with_due_days, row.total_notices);
      atMost(id, `${row.agency_name} special-case notices`, row.special_case_or_noncompetitive, row.total_notices);
    }
    section(id, fields, "join_linkage");
    strings(id, [fields.scope_note], "notice_fields.scope_note");
    strings(id, timing.does_not_establish, "timing.does_not_establish");
    strings(id, fields.does_not_establish, "notice_fields.does_not_establish");
  },
  solicitation_changes_and_mwbe_goals(id, summary, source) {
    const changes = section(id, summary, "solicitation_changes");
    const tables = section(id, summary, "mwbe_goal_tables");
    if (changes.source_receipt_schema !== source.receipt_schemas[0] || tables.source_receipt_schema !== source.receipt_schemas[1]) fail(id, "source receipt schema drifted");
    strings(id, [changes.scope_note, tables.scope_note], "scope notes");
    const corpus = section(id, changes, "corpus_summary");
    conserve(id, "solicitation documents by kind", Object.values(corpus.listed_as || {}), corpus.documents);
    conserve(id, "solicitation documents by reading", Object.values(corpus.by_state || {}), corpus.documents);
    conserve(id, "solicitation records", [corpus.deadline_changes, corpus.deadlines_stated, corpus.eligibility_records, corpus.specification_revisions, corpus.question_answers], corpus.total_records);
    section(id, changes, "problem_counts");
    same(id, "documents with many changes carried", list(id, changes.high_churn_documents, "high_churn_documents").length, changes.high_churn_documents_carried);
    atMost(id, "documents with many changes carried", changes.high_churn_documents_carried, changes.high_churn_document_count);
    same(id, "documents that did not read cleanly", (changes.anomalous_documents || []).length, changes.anomalous_document_count);
    const goals = section(id, tables, "corpus_summary");
    const audit = section(id, tables, "arithmetic_audit");
    const kinds = Object.values(section(id, tables, "by_document_kind"));
    const printed = tables.documents_with_printed_arithmetic_discrepancies;
    conserve(id, "M/WBE records", [goals.goals, goals.actuals], goals.records);
    conserve(id, "M/WBE files by kind", kinds.map((kind) => kind.files), goals.files);
    conserve(id, "M/WBE records by kind", kinds.map((kind) => kind.records), goals.records);
    conserve(id, "arithmetic checks", [audit.identities_passed, audit.identities_within_rounding, audit.identities_failed], audit.identities_checked);
    conserve(id, "failed arithmetic checks by kind", kinds.map((kind) => kind.identities_failed), audit.identities_failed);
    conserve(id, "failed arithmetic checks by document", list(id, printed, "documents_with_printed_arithmetic_discrepancies").map((row) => row.identities_failed), audit.identities_failed);
    same(id, "documents with failed arithmetic checks", printed.length, audit.documents_with_failed_identities);
    atMost(id, "failed cells confirmed as printed", audit.failed_cells_confirmed_as_printed, audit.cells_in_failed_identities);
    atMost(id, "cells checked against the page text", goals.page_text_verified_cells, goals.numeric_cells_read);
    atMost(id, "goal and result pairs", goals.goal_versus_actual_pairs, goals.goals);
  },
  bid_competition(id, summary, source) {
    refuseTaxNumbers(id, summary);
    const population = section(id, summary, "population");
    const capture = section(id, summary, "daily_capture");
    if (population.source_receipt_schema !== source.receipt_schemas[0] || capture.source_receipt_schema !== source.receipt_schemas[1]) fail(id, "source receipt schema drifted");
    if (population.complete !== true || population.verdict !== "match" || capture.complete !== true || capture.verdict !== "match") fail(id, "a replay did not match its key");
    if (!CIVIL_DAY.test(String(population.pinned_on || ""))) fail(id, "pinned_on is missing");
    const totals = section(id, population, "totals");
    const overall = section(id, totals, "overall");
    const agencies = Object.keys(totals).filter((key) => key !== "overall");
    if (!agencies.length) fail(id, "no agency totals");
    same(id, "files read", overall.files, population.documents);
    conserve(id, "files by reading", Object.values(overall.files_by_state || {}), overall.files);
    for (const field of ["files", "solicitations", "lots", "bids", "bids_with_an_amount", "bids_with_a_tax_number"]) {
      conserve(id, `${field} by agency`, agencies.map((agency) => totals[agency]?.[field]), overall[field]);
    }
    atMost(id, "bids with an amount", overall.bids_with_an_amount, overall.bids);
    const indicators = section(id, population, "indicators");
    const measured = section(id, indicators, "overall");
    const byAgency = list(id, indicators.by_agency, "indicators.by_agency");
    if (!sameMembers(byAgency.map((row) => row.agency), agencies)) fail(id, "agencies measured differ from the agencies read");
    same(id, "solicitations", measured.solicitations, overall.solicitations);
    for (const field of ["solicitations", "solicitations_with_a_known_bidder_list", "single_bidder_solicitations", "lots", "lots_with_a_known_bidder_list", "single_bidder_lots", "tied_low_bids", "lots_with_a_spread"]) {
      conserve(id, `${field} by agency`, byAgency.map((row) => row[field]), measured[field]);
    }
    const flaggedLotsByAgency = (flag) => byAgency.map((row) => row.lots_by_flag?.[flag] ?? 0);
    for (const [flag, lots] of Object.entries(measured.lots_by_flag || {})) {
      conserve(id, `${flag} lots by agency`, flaggedLotsByAgency(flag), lots);
    }
    atMost(id, "solicitations with one bidder", measured.single_bidder_solicitations, measured.solicitations_with_a_known_bidder_list);
    const identity = section(id, indicators, "identity");
    conserve(id, "bids by whether the sheet prints a tax number", [identity.bids_with_a_tax_number, identity.bids_without_a_tax_number], overall.bids);
    same(id, "bidders", identity.bidders, measured.bidders, indicators.bidders?.total);
    same(id, "bidders after matching", identity.bidders_by_name - count(id, identity.names_merged_by_tax_number, "names merged") + count(id, identity.bidders_added_by_tax_number, "bidders added"), identity.bidders);
    atMost(id, "bidders listed", list(id, indicators.bidders.listed, "bidders.listed").length, indicators.bidders.total);
    atMost(id, "bidder pairs listed", list(id, indicators.pairs?.listed, "pairs.listed").length, indicators.pairs.total);
    section(id, indicators, "exclusions");
    strings(id, indicators.does_not_establish, "indicators.does_not_establish");
    const history = section(id, population, "history");
    atMost(id, "historical prices", history.prices, history.rows);
    section(id, history, "overall");
    const published = section(id, capture, "published");
    conserve(id, "daily openings by reading", [published.clean, published.partial], published.openings);
    same(id, "daily amounts", published.amounts, published.pinned_amounts);
    same(id, "daily files", capture.documents?.pinned, capture.documents?.at_hand);
  },
  parcel_ownership_and_city_leases(id, summary, source) {
    if (summary.source_receipt_schema !== source.receipt_schemas[0]) fail(id, "source receipt schema drifted");
    if (summary.verdict !== "pass" || summary.reference?.difference_count !== 0) fail(id, "the replay did not agree with its reference");
    const { pluto, colp, acris, timing, contracts } = summary;
    for (const field of ["scope", "pluto", "colp", "facilities", "contracts", "acris", "timing", "landlords", "ledger", "cross_check", "examples"]) section(id, summary, field);
    same(id, "lots in scope", summary.scope.lots, summary.ledger.records);
    conserve(id, "parcel rows", [pluto.valid_bbl_rows, pluto.invalid_bbl_rows], pluto.rows_read);
    conserve(id, "parcel rows by owner type", Object.values(pluto.by_ownertype || {}), pluto.valid_bbl_rows);
    conserve(id, "parcel owner names by length", Object.values(pluto.owner_name_lengths || {}), pluto.with_ownername);
    conserve(id, "City property rows by ownership", Object.values(colp.by_non_city_ownership || {}), colp.rows_read);
    conserve(id, "recorded documents by class", Object.values(acris.documents_by_class || {}), acris.resolved_documents);
    conserve(id, "lease and land-use events", Object.values(timing.events || {}), timing.events_checked);
    conserve(id, "deeds near an event", [timing.acquisition_before_event_matches, timing.transfer_after_event_matches], timing.timing_matches_total);
    const cross = summary.cross_check;
    const leased = section(id, cross, "colp_leased");
    same(id, "rows marked leased", leased.rows, colp.leased_or_private_rows);
    same(id, "rows marked no use", section(id, cross, "colp_no_use").rows, colp.vacant_or_no_use_all_rows);
    conserve(id, "leased lots by how the owner is named", [leased.lots_owner_named_by_latest_deed, leased.lots_owner_from_mappluto_only, leased.lots_with_no_owner_named], leased.lots);
    for (const field of ["lots_with_a_mappluto_owner_and_a_latest_deed_grantee", "of_those_with_a_parcel_owner_name_of_21_or_more_characters"]) {
      const compared = section(id, leased, field);
      conserve(id, `${field} by agreement`, [compared.a_grantee_is_the_parcel_owner_name, compared.a_grantee_name_begins_with_the_parcel_owner_name_and_runs_longer, compared.no_grantee_matches_the_parcel_owner_name], compared.lots);
    }
    const clusters = section(id, cross, "landlord_clusters");
    same(id, "owner groups", clusters.clusters, summary.landlords.counts?.landlord_clusters);
    same(id, "owner groups of more than one entity", clusters.clusters_of_more_than_one_entity, summary.landlords.counts?.multi_entity_llc_clusters);
    atMost(id, "owner groups of more than one entity", clusters.clusters_of_more_than_one_entity, clusters.clusters);
    const leases = section(id, cross, "lease_contracts");
    same(id, "lease contracts", leases.contracts, contracts.lease_contracts_read);
    if (leases.total_usd !== contracts.lease_total_usd) fail(id, "lease contract dollars do not reconcile");
    atMost(id, "lease contracts matched by owner name", leases.exact_mappluto_owner_name?.contracts, leases.contracts);
    atMost(id, "lease contracts matched by recorded document", leases.acris_either?.contracts, leases.contracts);
    for (const field of ["largest_clusters_of_more_than_one_entity", "lease_contract_vendors_matched", "lease_contract_vendors_matched_not_naming_the_city_or_state"]) list(id, summary.examples[field], `examples.${field}`);
    strings(id, summary.does_not_establish, "does_not_establish");
  },
  vendor_registry_connections(id, summary, source) {
    const registry = section(id, summary, "registry_links");
    const filings = section(id, summary, "doing_business");
    const leads = section(id, summary, "connection_leads");
    const judged = section(id, summary, "judged_sample");
    const crosswalk = section(id, filings, "vendor_crosswalk");
    if (registry.source_schema !== source.receipt_schemas[0] || filings.source_schema !== source.receipt_schemas[1]
        || crosswalk.source_schema !== source.receipt_schemas[2] || leads.source_receipt_schema !== source.receipt_schemas[3]
        || judged.source_schema !== source.receipt_schemas[4]) fail(id, "source receipt schema drifted");

    const population = section(id, registry, "population");
    const byStatus = section(id, population, "links_by_status");
    if (!sameMembers(Object.keys(byStatus), ["accepted", "candidate", "contradicted"])) fail(id, "register links are not counted by accepted, candidate and contradicted");
    conserve(id, "register links by status", Object.values(byStatus), population.links);
    atMost(id, "vendors that can be matched", population.linkable_vendors, population.vendors);
    const signals = section(id, registry, "governance_signals");
    conserve(id, "contradicted links by reason", [signals.formed_after_first_award_links, signals.legal_form_conflict_links, signals.another_record_has_legal_name_links, signals.other_contradicted_links], signals.total_contradicted_links);
    same(id, "contradicted links", signals.total_contradicted_links, byStatus.contradicted);
    conserve(id, "legal-form conflicts by register", Object.values(signals.legal_form_conflict_by_register || {}), signals.legal_form_conflict_links);
    conserve(id, "contributor name overlaps by status", Object.values(signals.cfb_contributor_overlap_by_status || {}), signals.cfb_contributor_overlap_links);
    for (const [register, coverage] of Object.entries(section(id, registry, "register_coverage"))) {
      conserve(id, `${register} vendors by status`, [coverage.accepted, coverage.candidate, coverage.contradicted, coverage.unknown], coverage.vendors);
      conserve(id, `${register} unmatched vendors by reason`, Object.values(coverage.unknown_reasons || {}), coverage.unknown);
      same(id, `${register} vendors`, coverage.vendors, population.vendors);
    }
    const addresses = section(id, registry, "shared_address_network");
    conserve(id, "shared addresses", [addresses.eligible_shared_attributes, addresses.stopped_shared_attributes], addresses.total_shared_attributes);
    conserve(id, "shared addresses set aside by kind", Object.values(addresses.stopped_by_class || {}), addresses.stopped_shared_attributes);
    strings(id, registry.caveats, "registry_links.caveats");

    const people = section(id, filings, "population");
    const staging = section(id, filings, "staging_hygiene");
    conserve(id, "Doing Business people rows", [people.role_rows_served, people.role_rows_repeated, people.role_rows_staged], people.people_rows);
    conserve(id, "rows held back by reason", Object.values(staging.staged_by_reason || {}), people.role_rows_staged);
    same(id, "rows held back as one name on two people", staging.staged_by_reason?.homonym, staging.homonym_rows_staged);
    section(id, staging, "person_id_stability");
    section(id, filings, "control_role_network");
    conserve(id, "Doing Business organizations by match", [crosswalk.one_to_one, crosswalk.contract_name_differs, crosswalk.stem_too_short, crosswalk.organization_key_shared, crosswalk.shared_stem], crosswalk.organization_keys);
    const contact = section(id, filings, "contact_hygiene");
    for (const field of ["roles_contact_field_names", "roles_telephone_values", "orgs_contact_field_names", "orgs_telephone_values"]) {
      if (contact[field] !== 0) fail(id, `${field} is not zero`);
    }
    strings(id, filings.caveats, "doing_business.caveats");

    const counts = section(id, leads, "counts");
    if (!CIVIL_DAY.test(String(leads.as_of || ""))) fail(id, "connection_leads.as_of is missing");
    conserve(id, "leads by number of shared facts", Object.values(counts.leads_by_status || {}), counts.leads);
    conserve(id, "shared facts by kind", Object.values(counts.facts_by_kind || {}), counts.facts);
    conserve(id, "lead and fact rows", [counts.leads, counts.facts], leads.rows);
    same(id, "rows served", leads.rows, leads.release?.served_rows);
    same(id, "vendors read", counts.vendors_read, population.vendors);
    atMost(id, "vendors in a lead", counts.vendors_in_a_lead, counts.vendors_read);
    if (leads.release.verdict !== "reconciled" || leads.release.duplicate_rows !== 0) fail(id, "the leads release did not reconcile");
    for (const [strand, row] of Object.entries(section(id, counts, "strands"))) {
      conserve(id, `${strand} pairs`, [row.with_no_other_strand, row.with_another_strand], row.pairs);
    }
    strings(id, leads.does_not_establish, "connection_leads.does_not_establish");

    const verdicts = Object.keys(section(id, judged, "verdicts"));
    const strata = Object.values(section(id, judged, "by_stratum"));
    const perStratum = count(id, judged.draw?.per_stratum, "judged pairs per stratum");
    const verdictsOf = (stratum) => verdicts.map((verdict) => stratum[verdict]);
    const acrossStrata = (verdict) => strata.map((stratum) => stratum[verdict]);
    for (const stratum of strata) conserve(id, "judged pairs in a stratum", verdictsOf(stratum), perStratum);
    for (const verdict of verdicts) conserve(id, `pairs judged ${verdict}`, acrossStrata(verdict), judged.totals?.[verdict]);
    if (Object.keys(judged.totals).length !== verdicts.length) fail(id, "judged totals name another verdict");
    if (!CIVIL_DAY.test(String(judged.judged_on || "")) || typeof judged.method !== "string" || !judged.method) fail(id, "judged sample method is missing");
    strings(id, judged.does_not_establish, "judged_sample.does_not_establish");
  },
});

// The source's own statement of scope. The first six summaries carry one note each;
// a domain read from several receipts carries what each of them says it does not
// establish, in the source's words.
const SCOPE = Object.freeze({
  city_record_notice_timing: (summary) => ({
    scope_note: summary.notice_fields.scope_note,
    does_not_establish: [...summary.timing.does_not_establish, ...summary.notice_fields.does_not_establish],
  }),
  solicitation_changes_and_mwbe_goals: (summary) => ({
    scope_note: `${summary.solicitation_changes.scope_note} ${summary.mwbe_goal_tables.scope_note}`,
    does_not_establish: [],
  }),
  bid_competition: (summary) => ({
    scope_note: `These figures do not establish ${summary.population.indicators.does_not_establish.join("; ")}.`,
    does_not_establish: summary.population.indicators.does_not_establish,
  }),
  parcel_ownership_and_city_leases: (summary) => ({
    scope_note: `These figures do not establish the following. ${summary.does_not_establish.join(" ")}`,
    does_not_establish: summary.does_not_establish,
  }),
  vendor_registry_connections: (summary) => ({
    scope_note: `${summary.registry_links.caveats[0]} These figures also do not establish the following. ${summary.connection_leads.does_not_establish.slice(0, 2).join(" ")}`,
    does_not_establish: [...summary.registry_links.caveats, ...summary.doing_business.caveats, ...summary.connection_leads.does_not_establish, ...summary.judged_sample.does_not_establish],
  }),
});

function scopeOf(id, summary) {
  const scope = SCOPE[id] ? SCOPE[id](summary) : { scope_note: summary.scope_note, does_not_establish: [] };
  if (typeof scope.scope_note !== "string" || !scope.scope_note.trim()) fail(id, "scope note is missing");
  return scope;
}

/**
 * Accept the read model only whole: its schema, every declared summary under the
 * schema this projection reads, a content digest for each source receipt, and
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
    const receipts = entry.source_receipts;
    if (!Array.isArray(receipts) || receipts.length !== source.receipt_schemas.length
        || receipts.some((receipt, index) => receipt?.schema !== source.receipt_schemas[index])) fail(id, "source receipt schema drifted");
    if (source.receipt_summary && entry.summary.source_receipt_schema !== source.receipt_schemas[0]) fail(id, "source receipt schema drifted");
    if (!receipts.every((receipt) => isSha256(receipt.sha256)) || !isSha256(entry.summary_sha256)) fail(id, "content digests are missing");
    if (new Set(receipts.map((receipt) => receipt.sha256)).size !== receipts.length) fail(id, "two source receipts share one digest");
    RECONCILE[id](id, entry.summary, source);
    scopeOf(id, entry.summary);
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
  city_record_notice_timing(summary) {
    const { timing, notice_fields: fields } = summary;
    const { counts } = timing;
    return {
      vintage: { snapshot_date: timing.city_record.snapshot_date },
      figures: {
        notices: { read: counts.notices_read, with_a_due_date: counts.notices_with_due_days, agencies: counts.agencies },
        thresholds: timing.thresholds,
        // The three due-date counts never overlap. A notice counted as special
        // case or non-competitive can also carry one of them.
        due_date_flags: {
          expired_or_same_day: counts.expired_or_same_day,
          short_window: counts.short_window,
          far_future_deadline: counts.far_future_deadline,
        },
        special_case_or_noncompetitive: counts.special_case_or_noncompetitive,
        field_coverage: fields.coverage_summary,
        // These overlap and are never added together.
        deadline_anomalies: fields.deadline_anomalies,
      },
      detail: {
        flags: Object.fromEntries(CITY_RECORD_FLAGS.map((flag) => [flag, {
          notices: timing.flags[flag].notices,
          by_notice_type: pairRows(timing.flags[flag].by_notice_type, "notice_type"),
          by_notice_year: pairRows(timing.flags[flag].by_notice_year, "year"),
        }])),
        // Agencies are named as the City Record names them.
        by_agency: { agencies: timing.by_agency.agencies, order: timing.by_agency.order, listed: timing.by_agency.first },
        registered_contract_linkage: fields.join_linkage,
      },
    };
  },
  solicitation_changes_and_mwbe_goals(summary) {
    const { solicitation_changes: changes, mwbe_goal_tables: tables } = summary;
    const corpus = changes.corpus_summary;
    return {
      vintage: {},
      figures: {
        solicitation_changes: {
          documents: corpus.documents,
          listed_as: corpus.listed_as,
          read_cleanly: corpus.by_state.clean ?? 0,
          records: corpus.total_records,
          deadline_changes: corpus.deadline_changes,
          eligibility_records: corpus.eligibility_records,
          specification_revisions: corpus.specification_revisions,
          question_answers: corpus.question_answers,
          documents_with_many_changes: changes.high_churn_document_count,
          documents_not_read_cleanly: changes.anomalous_document_count,
        },
        mwbe_goal_tables: {
          files: tables.corpus_summary.files,
          records: tables.corpus_summary.records,
          goals: tables.corpus_summary.goals,
          results: tables.corpus_summary.actuals,
          goal_and_result_pairs: tables.corpus_summary.goal_versus_actual_pairs,
          page_text_verification_rate: tables.corpus_summary.page_text_verification_rate,
          // A failed check whose cells match the printed page is a discrepancy
          // in the publication itself.
          arithmetic_audit: tables.arithmetic_audit,
        },
      },
      detail: {
        solicitation_changes: {
          by_reading: corpus.by_state,
          problem_counts: changes.problem_counts,
          documents_with_many_changes: { total: changes.high_churn_document_count, listed: changes.high_churn_documents },
          documents_not_read_cleanly: changes.anomalous_documents,
        },
        mwbe_goal_tables: {
          by_document_kind: tables.by_document_kind,
          documents_with_printed_arithmetic_discrepancies: tables.documents_with_printed_arithmetic_discrepancies,
        },
      },
    };
  },
  bid_competition(summary) {
    const { population, daily_capture: capture } = summary;
    const { indicators, totals, history } = population;
    return {
      vintage: { pinned_on: population.pinned_on, history_opened: { from: history.opened_from, to: history.opened_to } },
      figures: {
        coverage: {
          files: population.documents,
          agencies: indicators.by_agency.map((row) => row.agency),
          solicitations: totals.overall.solicitations,
          bids: totals.overall.bids,
          bids_with_an_amount: totals.overall.bids_with_an_amount,
          bidders: indicators.overall.bidders,
        },
        screen: indicators.screen,
        competition: indicators.overall,
        by_agency: indicators.by_agency.map((row) => ({
          agency: row.agency,
          solicitations_with_a_known_bidder_list: row.solicitations_with_a_known_bidder_list,
          single_bidder_solicitations: row.single_bidder_solicitations,
          single_bidder_rate: row.single_bidder_rate,
          median_bidders_per_solicitation: row.median_bidders_per_solicitation,
        })),
        // Counts of how bidders were told apart. No tax number is carried.
        bidder_matching: indicators.identity,
      },
      detail: {
        by_agency: indicators.by_agency,
        left_out: indicators.exclusions,
        files_read: totals,
        sources: population.sources,
        agencies_not_reached: population.not_reached,
        // Names are those the bid sheets print.
        most_frequent_bidders: indicators.bidders,
        bidders_most_often_on_the_same_solicitations: indicators.pairs,
        citywide_history: history,
        daily_capture: { listing: capture.listing, files: capture.documents, published: capture.published },
      },
    };
  },
  parcel_ownership_and_city_leases(summary) {
    const cross = summary.cross_check;
    const leased = cross.colp_leased;
    const { without_the_limit: withoutLimit, ...clusters } = cross.landlord_clusters;
    const candidate = "candidate";
    return {
      vintage: {},
      figures: {
        lots_in_scope: summary.scope,
        city_property_file: {
          rows: summary.colp.rows_read,
          rows_marked_leased: leased.rows,
          rows_marked_no_use: cross.colp_no_use.rows,
          rows_marked_leased_and_no_use: cross.colp_no_use.rows_also_marked_leased,
        },
        leased_lots: {
          lots: leased.lots,
          owner_named_by_latest_deed: leased.lots_owner_named_by_latest_deed,
          owner_from_parcel_file_only: leased.lots_owner_from_mappluto_only,
          no_owner_named: leased.lots_with_no_owner_named,
          with_a_recorded_lease: leased.lots_with_a_recorded_lease,
        },
        // Owners grouped because their deeds give one mailing address. A shared
        // address is a reason to look, never a finding of one business.
        owner_groups: { ...clusters, evidentiary_status: candidate },
        lease_contracts: {
          contracts: cross.lease_contracts.contracts,
          vendors: cross.lease_contracts.vendors,
          total_usd: cross.lease_contracts.total_usd,
          vendor_name_is_a_parcel_owner_name: { ...cross.lease_contracts.exact_mappluto_owner_name, evidentiary_status: candidate },
          vendor_name_is_on_a_recorded_deed_or_lease: { ...cross.lease_contracts.acris_either, evidentiary_status: candidate },
        },
        deeds_near_a_lease: summary.timing,
      },
      detail: {
        parcel_file: summary.pluto,
        city_property_file: summary.colp,
        recorded_documents: summary.acris,
        contracts: summary.contracts,
        facilities: summary.facilities,
        ledger: summary.ledger,
        controls: summary.landlords.controls,
        leased_lots: leased,
        no_use_lots: cross.colp_no_use,
        owner_groups_without_the_address_limit: { ...withoutLimit, evidentiary_status: candidate },
        lease_contract_matches_by_record: {
          latest_deed_grantee: { ...cross.lease_contracts.acris_latest_deed_grantee, evidentiary_status: candidate },
          recorded_lessor: { ...cross.lease_contracts.acris_recorded_lessor, evidentiary_status: candidate },
        },
        contract_vendors: { ...cross.contract_vendors, evidentiary_status: candidate },
        // Owner, vendor and address text is carried as the public record prints it.
        examples: {
          evidentiary_status: candidate,
          largest_owner_groups: summary.examples.largest_clusters_of_more_than_one_entity,
          addresses_shared_by_too_many_owners_to_group: summary.examples.addresses_held_back_by_the_limit,
          lease_vendors_named_on_a_deed_or_lease: summary.examples.lease_contract_vendors_matched,
          lease_vendors_named_on_a_deed_or_lease_other_than_city_or_state: summary.examples.lease_contract_vendors_matched_not_naming_the_city_or_state,
        },
        reference: summary.reference,
      },
    };
  },
  vendor_registry_connections(summary) {
    const { registry_links: registry, doing_business: filings, connection_leads: leads, judged_sample: judged } = summary;
    const { population, governance_signals: signals } = registry;
    // The link total and its split by status are published once, in figures.
    const { links: totalLinks, links_by_status: linksByStatus, ...populationCounts } = population;
    const staging = filings.staging_hygiene;
    const candidate = "candidate";
    const byStatus = (counts, unit = "links") => PROCUREMENT_OVERSIGHT_MATCH_STATUSES
      .filter((status) => Object.hasOwn(counts, status))
      .map((status) => ({ evidentiary_status: status, [unit]: counts[status] }));
    return {
      vintage: { leads_as_of: leads.as_of, doing_business_snapshot_date: filings.snapshot_date, judged_on: judged.judged_on },
      figures: {
        register_links: {
          vendors: population.vendors,
          vendors_that_can_be_matched: population.linkable_vendors,
          vendors_carrying_an_identifier: population.vendors_carrying_an_identifier,
          registers: Object.keys(registry.register_coverage).length,
          total: totalLinks,
          by_status: byStatus(linksByStatus),
          contradicted_by_reason: {
            formed_after_first_award: signals.formed_after_first_award_links,
            legal_form_conflict: signals.legal_form_conflict_links,
            another_record_has_the_legal_name: signals.another_record_has_legal_name_links,
            other: signals.other_contradicted_links,
          },
          campaign_contributor_name_overlap: { vendors: signals.cfb_contributor_overlap_vendors, total: signals.cfb_contributor_overlap_links, by_status: byStatus(signals.cfb_contributor_overlap_by_status) },
          federal_exclusion_name_overlap: { vendors: signals.sam_adverse_overlap_vendors, links: signals.sam_adverse_overlap_links, evidentiary_status: candidate },
          vendors_not_found_on_the_state_register: { vendors: signals.dos_unmatched_linkable_vendors, share_of_vendors_that_can_be_matched: signals.dos_unmatched_share_of_linkable },
        },
        doing_business: {
          snapshot_date: filings.snapshot_date,
          people_rows: filings.population.people_rows,
          role_rows_served: filings.population.role_rows_served,
          role_rows_held_back: filings.population.role_rows_staged,
          // One name carried by more than one person is held back, never merged.
          one_name_on_more_than_one_person: {
            rows: staging.homonym_rows_staged,
            names: staging.person_id_stability.homonym_names,
            evidentiary_status: "homonym",
            pair_claims_withheld: staging.person_id_stability.pair_claims_withheld,
          },
          people_in_a_control_role_at_more_than_one_organization: {
            people: filings.control_role_network.multi_org_control_people,
            role_rows: filings.control_role_network.multi_org_control_rows,
            share_of_people: filings.control_role_network.multi_org_control_share_of_persons,
          },
          organizations: filings.vendor_crosswalk.organization_keys,
          organizations_matched_to_one_vendor: filings.vendor_crosswalk.one_to_one,
          vendors_not_in_doing_business: filings.vendor_crosswalk.vendors_not_in_doing_business,
        },
        connection_leads: {
          as_of: leads.as_of,
          vendors_read: leads.counts.vendors_read,
          vendors_in_a_lead: leads.counts.vendors_in_a_lead,
          total: leads.counts.leads,
          // A lead is two vendors that publish one value in common. It stays a
          // candidate however many values the two share.
          by_shared_facts: Object.entries(leads.counts.leads_by_status).map(([sharedFacts, total]) => ({ shared_facts: sharedFacts, leads: total, evidentiary_status: candidate })),
          shared_facts: leads.counts.facts,
        },
        judged_sample: {
          judged_on: judged.judged_on,
          pairs_judged: Object.values(judged.totals).reduce((total, pairs) => total + pairs, 0),
          pairs_per_stratum: judged.draw.per_stratum,
          readers: 1,
          verdicts: judged.totals,
        },
      },
      detail: {
        register_links: {
          name_key_method: registry.name_key_method,
          population: populationCounts,
          by_register: Object.entries(registry.register_coverage).map(([register, coverage]) => ({
            register,
            vendors: coverage.vendors,
            by_status: byStatus(coverage, "vendors"),
            not_found: coverage.unknown,
            not_found_by_reason: coverage.unknown_reasons,
          })),
          legal_form_conflict_by_register: signals.legal_form_conflict_by_register,
          named_as_a_contributor_employer: signals.cfb_named_as_employer,
          shared_addresses: registry.shared_address_network,
          identifier_control: registry.identifier_control,
          files_read: registry.held_files_count,
        },
        doing_business: {
          edition: filings.edition,
          population: filings.population,
          rows_held_back_by_reason: staging.staged_by_reason,
          person_id_stability: staging.person_id_stability,
          control_role_network: filings.control_role_network,
          vendor_match: filings.vendor_crosswalk,
          public_fields: filings.contact_hygiene.public_fields_preserved,
        },
        connection_leads: {
          edition: leads.edition,
          shared_facts_by_kind: leads.counts.facts_by_kind,
          names_the_other_by_role: leads.counts.names_the_other_by_role,
          by_kind_of_shared_fact: Object.entries(leads.counts.strands).map(([kind, row]) => ({ kind, pairs: row.pairs, evidentiary_status: candidate, with_no_other_kind: row.with_no_other_strand, with_another_kind: row.with_another_strand, also_has: row.also_has })),
          ceiling: leads.counts.ceiling,
          values_shared_by_more_vendors_than_the_ceiling: leads.counts.values_shared_by_more_than_the_ceiling,
          names_on_more_register_rows_than_the_ceiling: leads.counts.names_on_more_register_rows_than_the_ceiling,
        },
        judged_sample: { method: judged.method, draw: judged.draw, verdict_meanings: judged.verdicts, by_stratum: judged.by_stratum },
      },
    };
  },
});

function projectEntry(document, id, detail) {
  const entry = document.summaries[id];
  const source = PROCUREMENT_OVERSIGHT_SOURCES[id];
  const shaped = SHAPE[id](entry.summary, detail);
  const scope = scopeOf(id, entry.summary);
  return {
    id,
    title: source.title,
    evidence: {
      basis: "full_population_receipt",
      classification: "measured",
      evidentiary_status: source.evidentiary_status,
      scope_note: scope.scope_note,
      ...(detail && scope.does_not_establish.length ? { does_not_establish: scope.does_not_establish } : {}),
    },
    vintage: shaped.vintage,
    figures: shaped.figures,
    ...(detail ? { detail: shaped.detail } : {}),
    source: {
      publisher: source.publisher,
      summary_schema: source.summary_schema,
      // The first receipt, kept for readers of the single-receipt fields.
      receipt_schema: entry.source_receipts[0].schema,
      receipt_sha256: entry.source_receipts[0].sha256,
      receipts: entry.source_receipts.map(({ schema, sha256 }) => ({ schema, sha256 })),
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
      statement: "Each indicator is measured over a whole published population and pinned to the content digest of every receipt it was read from. Indicators describe population patterns and are not findings about a party. Where a source prints the names behind its largest counts (agencies, bidders, owners of record), an indicator's detail carries them as printed; every count of matched records keeps its evidentiary status.",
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
  city_record_notice_timing({ figures }) {
    const { notices, due_date_flags: flags, thresholds } = figures;
    return `Of ${whole(notices.read)} City Record notices, ${whole(notices.with_a_due_date)} state a due date: ${whole(flags.short_window)} gave ${thresholds.short_window_days} days or fewer, ${whole(flags.expired_or_same_day)} were due on or before the day they were published, and ${whole(flags.far_future_deadline)} were due more than two years out. ${whole(figures.special_case_or_noncompetitive)} notices state a special-case reason or a non-competitive method.`;
  },
  solicitation_changes_and_mwbe_goals({ figures }) {
    const { solicitation_changes: changes, mwbe_goal_tables: tables } = figures;
    const audit = tables.arithmetic_audit;
    return `${whole(changes.documents)} addenda, postponement notices and question sheets hold ${whole(changes.deadline_changes)} deadline changes and ${whole(changes.specification_revisions)} specification revisions; ${whole(changes.documents_with_many_changes)} documents show many changes. ${whole(tables.files)} M/WBE plans and reports hold ${whole(tables.goal_and_result_pairs)} goals paired with a result; ${whole(audit.identities_failed)} of ${whole(audit.identities_checked)} printed sums do not add up (${percent(audit.identity_failure_rate)}), in ${whole(audit.documents_with_failed_identities)} documents.`;
  },
  bid_competition({ figures }) {
    const { coverage, competition, bidder_matching: matching } = figures;
    return `${whole(coverage.files)} bid-opening files from ${coverage.agencies.join(", ")} hold ${whole(coverage.solicitations)} solicitations and ${whole(coverage.bids)} bids. ${whole(competition.single_bidder_solicitations)} of ${whole(competition.solicitations_with_a_known_bidder_list)} solicitations with a whole bidder list drew one bidder (${percent(competition.single_bidder_rate)}); the median is ${Number(competition.median_bidders_per_solicitation)} bidders. ${whole(matching.bidders)} bidders are told apart, ${whole(matching.bidders_with_a_tax_number)} of them by a printed tax number.`;
  },
  parcel_ownership_and_city_leases({ figures }) {
    const { city_property_file: property, leased_lots: leased, owner_groups: groups, lease_contracts: leases } = figures;
    return `The City property file marks ${whole(property.rows_marked_leased)} rows leased (${whole(leased.lots)} lots) and ${whole(property.rows_marked_no_use)} rows with no current use. The latest deed names an owner for ${whole(leased.owner_named_by_latest_deed)} leased lots and no record names one for ${whole(leased.no_owner_named)}. ${whole(groups.clusters_of_more_than_one_entity)} groups of owners share a deed mailing address. ${whole(leases.vendor_name_is_on_a_recorded_deed_or_lease.contracts)} of ${whole(leases.contracts)} lease contracts carry a vendor name found on a deed or lease for a leased lot. Every match is a candidate.`;
  },
  vendor_registry_connections({ figures }) {
    const { register_links: links, doing_business: filings, connection_leads: leads, judged_sample: judged } = figures;
    const statuses = links.by_status.map(({ evidentiary_status: status, links: total }) => `${whole(total)} ${status}`).join(", ");
    return `${whole(links.total)} links between ${whole(links.vendors)} City vendor names and ${links.registers} registers: ${statuses}. No vendor row carries an identifier, so every link rests on a name. Doing Business filings hold ${whole(filings.role_rows_served)} roles; ${whole(filings.one_name_on_more_than_one_person.rows)} rows are held back because one name is carried by more than one person. ${whole(leads.total)} pairs of vendors share a published value and stay candidates; one reader judged ${whole(judged.pairs_judged)} of them.`;
  },
});

/** One plain sentence of headline figures for an indicator already projected. */
export function procurementOversightHeadline(indicator) {
  const headline = HEADLINE[indicator?.id];
  if (!headline) throw new TypeError("procurement oversight indicator is not recognized");
  return headline(indicator);
}
