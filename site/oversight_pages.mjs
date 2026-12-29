// The public pages of the oversight indicators: one page per finding with its
// table as a download, the /oversight/ list that links to them, and /llms.txt,
// which names them for a reading assistant.
//
// Every figure is read from the oversight read model through the projection the
// capability serves, so the pages, GET /procurement/oversight and the MCP tool
// cannot disagree. The reader copy (what each measure counts and what it does
// not prove) is written here, once per measure. A title or a sentence that
// states a figure computes it, so a new read model moves the words with it.
//
// tools/build_oversight_page.mjs writes every page from the committed read
// model. The Pages edge renders again the ones that state a figure of the bid
// records, which change twice a day.

import {
  PROCUREMENT_OVERSIGHT_INDICATORS,
  PROCUREMENT_OVERSIGHT_PAGE_SLUGS,
  procurementOversightPageUrl,
  projectProcurementOversightIndicator,
} from "../capabilities/procurement_oversight.mjs";

export const OVERSIGHT_PAGE_PATH = "site/oversight/index.html";
export const OVERSIGHT_FINDING_PAGES_PATH = "site/data/procurement_oversight_pages.json";
export const LLMS_TEXT_PATH = "site/llms.txt";
/** The one finding whose figures come from the published bid records. */
export const BID_COMPETITION_SLUG = PROCUREMENT_OVERSIGHT_PAGE_SLUGS.bid_competition;

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function whole(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`not a number: ${value}`);
  const digits = String(Math.round(Math.abs(number)));
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return number < 0 ? `-${grouped}` : grouped;
}

function percent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`not a share: ${value}`);
  return `${(number * 100).toFixed(1)}%`;
}

function dollars(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`not an amount: ${value}`);
  if (number >= 1e9) return `$${(number / 1e9).toFixed(2)} billion`;
  if (number >= 1e6) return `$${(number / 1e6).toFixed(1)} million`;
  return `$${whole(number)}`;
}

function longDate(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso));
  if (!match) throw new Error(`not a date: ${iso}`);
  return `${MONTHS[Number(match[2]) - 1]} ${Number(match[3])}, ${match[1]}`;
}

function monthOf(period) {
  const match = /^(\d{4})(\d{2})$/.exec(String(period));
  if (!match) throw new Error(`not a period: ${period}`);
  return `${MONTHS[Number(match[2]) - 1]} ${match[1]}`;
}

function of(part, all) {
  return `${whole(part)} of ${whole(all)}`;
}

// "One in seven", from the share itself.
const SMALL_WORDS = ["two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
function oneIn(share) {
  const word = SMALL_WORDS[Math.round(1 / Number(share)) - 2];
  if (!word) throw new Error(`no "one in" wording for a share of ${share}`);
  return word;
}

function wholePercent(value) {
  return `${Math.round(Number(value) * 100)}%`;
}

// A table cell that prints one way for a reader and another in the download.
function cell(text, value) {
  return { text, value };
}
const count = (value) => cell(whole(value), Number(value));
const share = (part, all) => cell(percent(part / all), Number((part / all).toFixed(6)));

const COUNT_WORDS = { 10: "Ten", 11: "Eleven", 12: "Twelve", 13: "Thirteen", 14: "Fourteen" };

// A row of the figure list: [label, value, status?]. The status names how far
// a match has been confirmed and is printed beside the value.
const CANDIDATE = "candidate";
const STATUS_LABELS = {
  accepted: "Accepted",
  candidate: "Candidate",
  contradicted: "Contradicted",
  homonym: "Shared name",
};

function requireStatus(holder, expected, where) {
  if (!holder || holder.evidentiary_status !== expected) {
    throw new Error(`${where} must be labelled ${expected}`);
  }
  return expected;
}

const BID_AGENCIES = { DCAS: "Citywide Administrative Services", DEP: "Environmental Protection", DOT: "Transportation" };

function orderComparison(figures, code) {
  const row = figures.comparisons.find((entry) => entry.document_code === code);
  if (!row) throw new Error(`no comparison for ${code} orders`);
  return row;
}

const MEASURES = [
  {
    id: "purchase_order_threshold_bunching",
    anchor: "small-purchases-at-the-limit",
    title: () => "Small purchase orders bunch at the $20,000 limit",
    answer: (f, d, v) => {
      const level = orderComparison(f, "POC").order_level.target;
      return `${whole(level.exactly_at)} purchase orders of one kind (POC) were for exactly $20,000 in fiscal year ${v.fiscal_years.join(", ")}, ${whole(level.within_window_below)} came in within $100 below it and ${level.within_window_above ? whole(level.within_window_above) : "none"} within $100 above.`;
    },
    table: (f) => {
      const row = (label, limit, level) => [label, limit, count(level.exactly_at), count(level.within_window_below), count(level.within_window_above)];
      const poc = orderComparison(f, "POC");
      const pod = orderComparison(f, "POD");
      const pcc1 = orderComparison(f, "PCC1");
      return {
        caption: "Purchase orders by how close they came to the limit",
        head: ["Kind of order", "Limit", "Exactly at it", "Within $100 below", "Within $100 above"],
        rows: [
          row("POC, goods and most services", "$20,000", poc.order_level.target),
          row("POD, goods and most services", "$20,000", pod.order_level.target),
          row("PCC1, construction", "$35,000", pcc1.order_level.target),
          row("PON, for comparison", "None, read at $20,000", poc.order_level.control),
          row("PON, for comparison", "None, read at $35,000", pcc1.order_level.control),
        ],
      };
    },
    note: (f) => `Orders with no such limit (${f.control_document_code}) fall on both sides of the same amounts. The letters are the codes Checkbook NYC prints for each kind of order.`,
    read: (v, document) => ({ label: "Counted", on: document.generated_at }),
    sources: [["Checkbook NYC", "https://www.checkbooknyc.com/"]],
    measures: "City rules let an agency make a small purchase with less competition when the price stays at or under a ceiling: $20,000 for goods and most services, $35,000 for construction. This counts purchase orders priced within $100 below each ceiling and sets them beside orders priced within $100 above it. Orders of a kind that has no such ceiling are the comparison.",
    figures: (f) => {
      const rows = [];
      for (const row of f.comparisons) {
        const level = row.order_level;
        rows.push([
          `${row.document_code} orders (${row.threshold_note}) at or just under ${dollars(row.ceiling_usd)}`,
          `${whole(level.target.at_or_within_below)}, with ${whole(level.target.within_window_above)} just over`,
        ]);
      }
      const control = f.comparisons.find((row) => row.document_code === "POD").order_level.control;
      rows.push([
        `${f.control_document_code} orders (no ceiling) at or just under $20,000`,
        `${whole(control.at_or_within_below)}, with ${whole(control.within_window_above)} just over`,
      ]);
      return rows;
    },
    limits: [
      "That any order was split to stay under a ceiling, or that a rule was broken. A cluster at the ceiling is a reason to read the orders.",
      "Which agency or vendor placed the orders. The counts are citywide.",
    ],
    dated: (v) => `Fiscal year ${v.fiscal_years.join(", ")}.`,
  },
  {
    id: "sub_vendor_reporting",
    anchor: "subcontractor-payments",
    title: (f) => `One contract in ${oneIn(f.reporting_gaps.declared_yes_missing_row_rate)} marked as having subcontractors lists none`,
    answer: (f) => `${of(f.reporting_gaps.declared_yes_without_sub_rows, f.reporting_gaps.declared_yes_total_primes)} contracts marked as having subcontractors list none.`,
    table: (f) => {
      const all = f.reporting_gaps.declared_yes_total_primes;
      const none = f.reporting_gaps.declared_yes_without_sub_rows;
      return {
        caption: "Contracts marked as having subcontractors",
        head: ["What the contract lists", "Contracts", "Share"],
        rows: [
          ["At least one subcontractor", count(all - none), share(all - none, all)],
          ["No subcontractor", count(none), share(none, all)],
          ["All marked as having subcontractors", count(all), share(all, all)],
        ],
      };
    },
    note: (f) => `Of the subcontract records that are listed, ${of(f.reporting_gaps.no_payments_submitted_rows, f.reporting_gaps.total_sub_contract_rows)} (${percent(f.reporting_gaps.no_payments_submitted_row_share)}) show no payment reported.`,
    read: (v, document) => ({ label: "Counted", on: document.generated_at }),
    sources: [["Checkbook NYC", "https://www.checkbooknyc.com/"]],
    measures: "Prime contractors on many City contracts report their subcontractors and what they pay them, and Checkbook NYC publishes those reports. This counts subcontract records with no payment reported, prime contracts that say they use subcontractors and list none, and prime contracts where the reported subcontractor payments in a year come to more than half of what the prime itself was paid.",
    figures: (f) => [
      ["Subcontract records", whole(f.reporting_gaps.total_sub_contract_rows)],
      ["With no payment reported", `${whole(f.reporting_gaps.no_payments_submitted_rows)} (${percent(f.reporting_gaps.no_payments_submitted_row_share)}), worth ${dollars(f.reporting_gaps.no_payments_submitted_amount_usd)}`],
      ["Prime contracts that declare subcontractors and list none", `${of(f.reporting_gaps.declared_yes_without_sub_rows, f.reporting_gaps.declared_yes_total_primes)} (${percent(f.reporting_gaps.declared_yes_missing_row_rate)})`],
      ["Subcontracts paid more in the year than their reported total to date", of(f.paid_to_date_discrepancy.paid_in_year_above_largest_paid_to_date, f.paid_to_date_discrepancy.sub_contracts_with_payments_in_year)],
      ["Prime contracts with subcontractor payments above half of their own", of(f.pass_through_concentration.combined_high_pass_through.prime_contracts, f.pass_through_concentration.prime_contracts_with_sub_payments)],
    ],
    limits: [
      "That a subcontractor went unpaid. A blank can mean the prime contractor has yet to file.",
      "That a contract which passes most of its money to subcontractors is improper. Some contracts are written that way.",
    ],
    dated: (v) => `Payments in fiscal year ${v.spending_fiscal_years.last}; contracts from fiscal years ${v.contracts_fiscal_years.first} to ${v.contracts_fiscal_years.last}.`,
  },
  {
    id: "renewal_chains",
    anchor: "contract-renewals",
    title: (f) => `${whole(f.chains_three_or_more_terms)} City contracts were renewed at least twice`,
    answer: (f) => `${whole(f.renewal_chains)} City contracts can be followed through at least one renewal, and ${whole(f.chains_three_or_more_terms)} of them through two or more.`,
    table: (f, d) => ({
      caption: "Contracts by the number of terms that can be followed",
      head: ["Terms, the first included", "Contracts"],
      rows: Object.entries(d.full_window.renewal_chain_terms).map(([terms, chains]) => [cell(terms, terms), count(chains)]),
    }),
    note: (f) => `Another ${whole(f.lower_bound.renewal_awards_not_linked)} renewal awards could not be followed back to an earlier term, so the true counts are higher.`,
    read: (v, document) => ({ label: "Counted", on: document.generated_at }),
    sources: [["Checkbook NYC", "https://www.checkbooknyc.com/"]],
    measures: "Some contracts are renewed in place of a new competition. This follows each renewal back to the contract it renews, using the contract number the City prints, and counts how long each chain of renewals runs.",
    figures: (f) => [
      ["Contracts read", whole(f.contracts)],
      ["Awarded as a renewal", whole(f.contracts_awarded_as_a_renewal)],
      ["Renewals traced to an earlier term", whole(f.stated_renewal_links)],
      ["Chains of renewals", whole(f.renewal_chains)],
      ["Chains of three or more terms", whole(f.chains_three_or_more_terms)],
      ["Years a chain spans", `${whole(f.span_years.median)} at the median, ${whole(f.span_years.longest)} at the longest`],
    ],
    limits: (f) => [
      "That a long chain avoided competition. Many contracts are written with renewal options from the start.",
      `The full extent of renewals. ${whole(f.lower_bound.renewal_awards_not_linked)} renewal awards could not be traced to an earlier term, so the true counts are higher.`,
    ],
    dated: (v) => `Contracts from fiscal years ${v.fiscal_years.first} to ${v.fiscal_years.last}.`,
  },
  {
    id: "capital_project_overruns",
    anchor: "capital-projects",
    title: (f) => `${wholePercent(f.schedule.schedule_slip_rate)} of capital project completion dates moved later`,
    answer: (f) => `${of(f.schedule.schedule_units_slipped_later, f.schedule.schedule_units_measured)} completion dates moved later and ${of(f.budget.budget_units_increased, f.budget.budget_units_measured)} budgets grew between a capital project's earliest and latest reports.`,
    table: (f) => ({
      caption: "Earliest report against latest report",
      head: ["Compared", "Number", "Later or larger", "Earlier or smaller", "The same", "Share"],
      rows: [
        ["Completion dates", count(f.schedule.schedule_units_measured), count(f.schedule.schedule_units_slipped_later), count(f.schedule.schedule_units_earlier), count(f.schedule.schedule_units_same), share(f.schedule.schedule_units_slipped_later, f.schedule.schedule_units_measured)],
        ["Budgets", count(f.budget.budget_units_measured), count(f.budget.budget_units_increased), count(f.budget.budget_units_decreased), count(f.budget.budget_units_unchanged), share(f.budget.budget_units_increased, f.budget.budget_units_measured)],
      ],
    }),
    note: (f) => `Another ${whole(f.schedule.unforecasted_schedule_units)} projects give no forecast completion date and are not counted.`,
    lookup: ["Look up one project", "/capital-projects/"],
    read: (v, document) => ({ label: "Counted", on: document.generated_at }),
    sources: [["Capital Projects Dashboard, NYC Open Data", "https://data.cityofnewyork.us/d/fb86-vt7u"]],
    measures: "The City publishes a report on its capital projects several times a year. This compares each project's earliest and latest reported budget and completion date.",
    figures: (f) => [
      ["Budgets compared", whole(f.budget.budget_units_measured)],
      ["Budgets that grew", `${whole(f.budget.budget_units_increased)} (${percent(f.budget.budget_increase_rate)})`],
      ["Budgets that shrank", `${whole(f.budget.budget_units_decreased)} (${percent(f.budget.budget_decrease_rate)})`],
      ["Completion dates compared", whole(f.schedule.schedule_units_measured)],
      ["Dates that moved later", `${whole(f.schedule.schedule_units_slipped_later)} (${percent(f.schedule.schedule_slip_rate)})`],
      ["Dates that moved earlier", whole(f.schedule.schedule_units_earlier)],
      ["Projects with no forecast date", whole(f.schedule.unforecasted_schedule_units)],
    ],
    limits: (f) => [
      "That a project was mismanaged. A budget also grows when the City adds work to a project.",
      `Anything about a project that has left the report. ${whole(f.budget.budget_units_not_in_latest_period)} budget lines are absent from the latest one.`,
    ],
    dated: (v) => `${whole(v.period_count)} reports from ${monthOf(v.first_period)} to ${monthOf(v.last_period)}.`,
  },
  {
    id: "vendor_exclusion_overlaps",
    anchor: "exclusion-lists",
    status: CANDIDATE,
    title: (f) => `${whole(f.candidate_pairs.total)} possible matches between City vendors and exclusion lists`,
    answer: (f) => `${whole(f.candidate_pairs.total)} possible matches turned up between ${whole(f.vendor_names.evaluated)} City vendor names and ${whole(f.registers.total_records)} parties on five federal and State exclusion lists, and each rests on a name alone.`,
    table: (f) => {
      const status = requireStatus(f.candidate_pairs, CANDIDATE, "exclusion pairs");
      const tier = (name) => {
        const row = f.candidate_pairs.tiers.find((entry) => entry.tier === name);
        requireStatus(row, CANDIDATE, `exclusion tier ${name}`);
        return count(row.pairs);
      };
      return {
        caption: "Possible matches by how close the names are",
        status,
        head: ["What matches", "Possible matches", "Label"],
        rows: [
          ["Same name, exclusion in force during a City contract", tier("exact_name_in_force_overlapping_contract"), STATUS_LABELS[status]],
          ["Similar name, exclusion in force during a City contract", tier("stem_only_in_force_overlapping_contract"), STATUS_LABELS[status]],
          ["Exclusion already ended", tier("ended_historical"), STATUS_LABELS[status]],
        ],
      };
    },
    note: () => "A candidate is a lead to check. No shared number confirms any of these matches.",
    read: (v) => ({ label: "Lists read", on: v.as_of }),
    sources: [
      ["Federal exclusions, SAM.gov", "https://sam.gov/data-services/Exclusions"],
      ["Medicaid exclusions, State Medicaid Inspector General", "https://apps.omig.ny.gov/exclusions/ex_search.aspx"],
      ["Debarment list, State Department of Labor", "https://apps.labor.ny.gov/EDList/searchPage.do"],
      ["Contractor registry, State Department of Labor", "https://data.ny.gov/d/i4jv-zkey"],
      ["State Office of General Services", "https://ogs.ny.gov/"],
      ["City contract vendors, Checkbook NYC", "https://www.checkbooknyc.com/"],
    ],
    measures: "Federal and State agencies publish lists of people and firms barred from certain government work. This compares the names of City contract vendors with five of those lists and sorts each possible match by how close the names are and whether the exclusion was in force during a City contract.",
    figures: (f) => {
      const status = requireStatus(f.candidate_pairs, CANDIDATE, "exclusion pairs");
      const tier = (name) => {
        const row = f.candidate_pairs.tiers.find((entry) => entry.tier === name);
        requireStatus(row, CANDIDATE, `exclusion tier ${name}`);
        return whole(row.pairs);
      };
      return [
        ["City vendor names compared", whole(f.vendor_names.evaluated)],
        ["Parties on the five lists", whole(f.registers.total_records)],
        ["Possible matches", whole(f.candidate_pairs.total), status],
        ["Same name, exclusion in force during a City contract", tier("exact_name_in_force_overlapping_contract"), status],
        ["Similar name, exclusion in force during a City contract", tier("stem_only_in_force_overlapping_contract"), status],
        ["Exclusion already ended", tier("ended_historical"), status],
      ];
    },
    limits: (f) => {
      const people = f.candidate_pairs.by_party_kind.find((row) => row.party_kind === "individual");
      return [
        "That a vendor is barred from City work. Each list has its own reach: federal awards, State contracts, State public work, Medicaid.",
        `That the vendor and the listed party are the same. No shared number confirms any of them, and ${whole(people.pairs)} of the matches are names of individuals, which different people often share.`,
      ];
    },
    dated: (v) => `Lists as of ${longDate(v.as_of)}.`,
  },
  {
    id: "audit_recommendation_accountability",
    anchor: "audit-recommendations",
    title: (f) => `${wholePercent(f.implementation.unresolved_share_of_applicable)} of the Comptroller's audit recommendations are not fully implemented`,
    answer: (f) => `${of(f.implementation.unresolved_total, f.implementation.applicable_recommendations)} audit recommendations that still apply are not fully implemented.`,
    table: (f) => {
      const all = f.implementation.applicable_recommendations;
      const row = (label, value) => [label, count(value), share(value, all)];
      return {
        caption: "Audit recommendations that still apply, by outcome",
        head: ["Outcome", "Recommendations", "Share"],
        rows: [
          row("Implemented", f.implementation.implemented),
          row("Open", f.implementation.open),
          row("Not implemented", f.implementation.not_implemented),
          row("All that still apply", all),
        ],
      };
    },
    note: (f) => `Another ${whole(f.implementation.total_recommendations - f.implementation.applicable_recommendations)} recommendations no longer apply or have no outcome listed and are not counted.`,
    read: (v, document) => ({ label: "Counted", on: document.generated_at }),
    sources: [["Audit Recommendations Tracker, NYC Comptroller", "https://comptroller.nyc.gov/services/for-the-public/audit/audit-recommendations-tracker/"]],
    measures: "The City Comptroller audits agencies and publishes each recommendation with the agency's response and whether it was carried out. This counts them by outcome.",
    figures: (f) => [
      ["Recommendations", whole(f.implementation.total_recommendations)],
      ["Implemented", `${whole(f.implementation.implemented)} (${percent(f.implementation.implemented_share_of_total)})`],
      ["Open", whole(f.implementation.open)],
      ["Not implemented", whole(f.implementation.not_implemented)],
      ["Agency agreed", whole(f.agency_response.agreed_with)],
      ["Agency disagreed", whole(f.agency_response.disagreed_with)],
      ["Agency did not address it", whole(f.agency_response.not_addressed)],
      ["About procurement and contracts", whole(f.procurement_scope.procurement_and_contracts_recommendations)],
    ],
    limits: [
      "That an open recommendation is being ignored. Some are recent, and each outcome is as the Comptroller last reported it.",
      "That an agency was wrong to disagree. The audit and the response have to be read together.",
    ],
    dated: () => "",
  },
  {
    id: "city_record_notice_timing",
    anchor: "notice-deadlines",
    title: (f) => `${whole(f.due_date_flags.short_window)} City notices gave ${whole(f.thresholds.short_window_days)} days or fewer to respond`,
    answer: (f) => `${of(f.due_date_flags.short_window, f.notices.with_a_due_date)} City Record buying notices that state a due date gave ${whole(f.thresholds.short_window_days)} days or fewer to respond.`,
    table: (f) => {
      const all = f.notices.with_a_due_date;
      const row = (label, value) => [label, count(value), share(value, all)];
      return {
        caption: "Notices that state a due date, by when it fell",
        head: ["When the response was due", "Notices", "Share"],
        rows: [
          row(`${whole(f.thresholds.short_window_days)} days or fewer after publication`, f.due_date_flags.short_window),
          row("On or before the day of publication", f.due_date_flags.expired_or_same_day),
          row("More than two years after publication", f.due_date_flags.far_future_deadline),
        ],
      };
    },
    note: (f) => `Another ${whole(f.notices.read - f.notices.with_a_due_date)} notices state no due date and are not counted.`,
    read: (v) => ({ label: "Notices read", on: v.snapshot_date }),
    sources: [["City Record Online, NYC Open Data", "https://data.cityofnewyork.us/d/dg92-zbpx"]],
    measures: "The City Record is the City's official daily notice of what it buys. This reads every procurement notice, sets the day each was published beside its due date, and counts notices that state a special-case reason or a purchasing method without open competition.",
    figures: (f) => [
      ["Notices read", whole(f.notices.read)],
      ["Notices that state a due date", whole(f.notices.with_a_due_date)],
      [`Due in ${whole(f.thresholds.short_window_days)} days or fewer`, whole(f.due_date_flags.short_window)],
      ["Due on or before the day of publication", whole(f.due_date_flags.expired_or_same_day)],
      ["Due more than two years out", whole(f.due_date_flags.far_future_deadline)],
      ["Special-case or non-competitive", whole(f.special_case_or_noncompetitive)],
      ["Agencies", whole(f.notices.agencies)],
    ],
    limits: [
      "That a notice broke a rule. A short window can be a comment period on an intended award, an emergency purchase, or a notice published again after a change.",
      "That a due date is right. Dates are as the City Record prints them, and some far-off dates are placeholders.",
      "That a special-case or non-competitive purchase was improper. City rules allow several such methods.",
    ],
    dated: (v) => `City Record notices as of ${longDate(v.snapshot_date)}. The three deadline counts overlap.`,
    more: (f, d) => ({
      summary: "Agencies with short deadlines",
      caption: "Agencies with the most notices due in seven days or fewer, or due on or before the day they were published",
      head: ["Agency", "Notices", "Short or past due", "Special-case or non-competitive"],
      rows: d.by_agency.listed.map((row) => [
        row.agency_name,
        whole(row.total_notices),
        whole(row.short_window + row.expired_or_same_day),
        whole(row.special_case_or_noncompetitive),
      ]),
    }),
  },
  {
    id: "solicitation_changes_and_mwbe_goals",
    anchor: "bid-document-changes",
    title: (f) => `${whole(f.solicitation_changes.documents)} follow-up bid documents hold ${whole(f.solicitation_changes.deadline_changes)} deadline changes`,
    answer: (f) => `${whole(f.solicitation_changes.documents)} follow-up documents to City solicitations hold ${whole(f.solicitation_changes.deadline_changes)} deadline changes, and ${of(f.mwbe_goal_tables.arithmetic_audit.identities_failed, f.mwbe_goal_tables.arithmetic_audit.identities_checked)} printed sums in M/WBE reports do not add up.`,
    table: (f) => ({
      caption: "What the documents hold",
      head: ["What was counted", "Number"],
      rows: [
        ["Addenda", count(f.solicitation_changes.listed_as.addendum)],
        ["Postponement notices", count(f.solicitation_changes.listed_as.postponement_notice)],
        ["Question-and-answer sheets", count(f.solicitation_changes.listed_as.questions_and_answers)],
        ["Deadline changes", count(f.solicitation_changes.deadline_changes)],
        ["Revisions to the specification", count(f.solicitation_changes.specification_revisions)],
        ["Printed sums checked in M/WBE reports", count(f.mwbe_goal_tables.arithmetic_audit.identities_checked)],
        ["Printed sums that do not add up", count(f.mwbe_goal_tables.arithmetic_audit.identities_failed)],
      ],
    }),
    note: (f) => `${of(f.solicitation_changes.read_cleanly, f.solicitation_changes.documents)} follow-up documents could be read in full. Changes on the scanned pages of the others are not counted.`,
    read: (v, document) => ({ label: "Counted", on: document.generated_at }),
    sources: [
      ["Solicitation documents, City Record Online", "https://a856-cityrecord.nyc.gov/"],
      ["M/WBE reports, Small Business Services", "https://www.nyc.gov/site/sbs/businesses/mwbe-reports.page"],
      ["Annual report on M/WBE procurement, NYC Comptroller", "https://comptroller.nyc.gov/reports/annual-report-on-mwbe-procurement/"],
    ],
    measures: "Two sets of documents. Addenda, postponement notices and question-and-answer sheets show how a solicitation changed after it was published. Utilization plans, agency compliance reports and the Comptroller's annual reports show the goals set for minority- and women-owned businesses beside what was reached, and each printed table is checked to see that its rows add up to its totals.",
    figures: (f) => {
      const s = f.solicitation_changes;
      const m = f.mwbe_goal_tables;
      return [
        ["Follow-up documents", `${whole(s.documents)}: ${whole(s.listed_as.addendum)} addenda, ${whole(s.listed_as.postponement_notice)} postponements, ${whole(s.listed_as.questions_and_answers)} question sheets`],
        ["Deadline changes", whole(s.deadline_changes)],
        ["Revisions to the specification", whole(s.specification_revisions)],
        ["Questions answered", whole(s.question_answers)],
        ["Documents with many changes", whole(s.documents_with_many_changes)],
        ["M/WBE plans and reports", whole(m.files)],
        ["Goals printed beside a result", whole(m.goal_and_result_pairs)],
        ["Printed sums checked", whole(m.arithmetic_audit.identities_checked)],
        ["Sums that do not add up", `${whole(m.arithmetic_audit.identities_failed)} (${percent(m.arithmetic_audit.identity_failure_rate)}), in ${whole(m.arithmetic_audit.documents_with_failed_identities)} documents`],
      ];
    },
    limits: (f) => [
      "That a changed solicitation was shaped for one bidder. Changes often answer bidders' questions.",
      "Why a printed sum does not add up. Each one was compared with the page and reads as printed; the reason is outside the document.",
      `Every change in every document. ${of(f.solicitation_changes.read_cleanly, f.solicitation_changes.documents)} follow-up documents read cleanly, and scanned pages hold changes that are uncounted.`,
    ],
    dated: () => "",
  },
  {
    id: "bid_competition",
    anchor: "bid-competition",
    title: (f) => `One solicitation in ${oneIn(f.competition.single_bidder_rate)} drew a single bid`,
    answer: (f) => `${of(f.competition.single_bidder_solicitations, f.competition.solicitations_with_a_known_bidder_list)} solicitations drew a single bidder, across the results DOT, DEP and DCAS post online.`,
    table: (f) => ({
      caption: "Solicitations with a complete bidder list, by agency",
      head: ["Agency", "Solicitations", "One bidder", "Share"],
      rows: [...f.by_agency]
        .sort((left, right) => Number(right.single_bidder_rate) - Number(left.single_bidder_rate))
        .map((row) => {
          const name = BID_AGENCIES[row.agency];
          if (!name) throw new Error(`no name for bid agency ${row.agency}`);
          const all = row.solicitations_with_a_known_bidder_list;
          return [name, count(all), count(row.single_bidder_solicitations), all < 20 ? cell("Too few to compare", "") : share(row.single_bidder_solicitations, all)];
        }),
    }),
    note: (f) => `Another ${whole(f.competition.solicitations - f.competition.solicitations_with_a_known_bidder_list)} solicitations had no complete bidder list and are not counted. One bid does not show that only one company could compete.`,
    read: (v) => ({ label: "Files read", on: v.read_on ?? v.pinned_on }),
    sources: [
      ["Closed solicitations, Transportation", "https://a841-dotwebpcard01.nyc.gov/OnlineBids/Solicitations/Closed"],
      ["Bid results, Environmental Protection", "https://www.nyc.gov/site/dep/about/bid-results.page"],
      ["Citywide bid tabulations, Citywide Administrative Services", "https://www.nyc.gov/site/dcas/business/recent-citywide-bid-tabulations.page"],
      ["Citywide bid tabulations of 2024", "https://www.nyc.gov/site/dcas/business/citywide-bid-tabulations-2024.page"],
      ["DCAS bid tabulations", "https://www.nyc.gov/site/dcas/business/recent-dcas-bid-tabulations.page"],
    ],
    measures: "When sealed bids are opened, the agency publishes who bid and how much. This reads the bid sheets of three agencies (Transportation, Environmental Protection and Citywide Administrative Services), counts the bidders on each solicitation, and marks price patterns worth a closer read. Bidders are told apart by the name on the sheet and by a tax number where the sheet prints one. Tax numbers are left off this page.",
    figures: (f) => {
      const rows = [
        ["Bid sheets read", whole(f.coverage.files)],
        ["Solicitations", whole(f.coverage.solicitations)],
        ["Bids", whole(f.coverage.bids)],
        ["Bidders", whole(f.coverage.bidders)],
        ["Solicitations with one bidder", `${of(f.competition.single_bidder_solicitations, f.competition.solicitations_with_a_known_bidder_list)} (${percent(f.competition.single_bidder_rate)})`],
      ];
      for (const agency of f.by_agency) {
        rows.push([
          `${agency.agency} solicitations with one bidder`,
          `${of(agency.single_bidder_solicitations, agency.solicitations_with_a_known_bidder_list)} (${percent(agency.single_bidder_rate)})`,
        ]);
      }
      rows.push(
        ["Lots where the two lowest bids were within 1 percent", of(f.competition.lots_with_a_spread_under_1_percent, f.competition.lots_with_a_spread)],
        ["Lots where two bidders printed the same amount", whole(f.competition.lots_by_flag.identical_amounts)],
        ["Lots with a low bid far below a tight group of losing bids", whole(f.competition.lots_by_flag.cover_bid_pattern)],
      );
      return rows;
    },
    limits: [
      "That any bidders coordinated. Ordinary markets produce the same price patterns.",
      "That a solicitation with one bidder was steered. The count is of bids opened; it says nothing of how many firms were able to bid.",
      "Who won the contract. A bid sheet lists what was read aloud, before the agency reviews the bids.",
      "That two names are one company, or that one name is one company. Names are as the agency typed them.",
    ],
    dated: (v) => `Bid sheets gathered ${longDate(v.read_on ?? v.pinned_on)}.`,
    more: (f, d) => ({
      summary: "Most frequent bidders",
      caption: "Bidders that appear on the most solicitations",
      head: ["Bidder, as printed", "Solicitations bid", "Lots where it was low"],
      rows: d.most_frequent_bidders.listed.map((row) => [row.name, whole(row.solicitations), whole(row.low_lots)]),
    }),
    alsoMore: (f, d) => ({
      summary: "Bidders often bidding together",
      caption: "Pairs of bidders most often on the same solicitations",
      head: ["Bidders, as printed", "Solicitations both bid", "Agency"],
      rows: d.bidders_most_often_on_the_same_solicitations.listed.map((row) => [
        row.bidders.join(" and "),
        whole(row.shared_solicitations),
        row.agencies.join(", "),
      ]),
    }),
  },
  {
    id: "parcel_ownership_and_city_leases",
    anchor: "leased-property-owners",
    status: CANDIDATE,
    title: (f) => `Deeds name an owner for ${of(f.leased_lots.owner_named_by_latest_deed, f.leased_lots.lots)} lots the City leases`,
    answer: (f) => `The latest deed names an owner for ${of(f.leased_lots.owner_named_by_latest_deed, f.leased_lots.lots)} lots the City leases, and ${whole(f.leased_lots.no_owner_named)} lots have no owner named in any file read.`,
    table: (f) => {
      const all = f.leased_lots.lots;
      const row = (label, value) => [label, count(value), share(value, all)];
      return {
        caption: "Lots marked leased, by where an owner is named",
        head: ["Where an owner is named", "Lots", "Share"],
        rows: [
          row("The latest recorded deed", f.leased_lots.owner_named_by_latest_deed),
          row("The City's parcel file only", f.leased_lots.owner_from_parcel_file_only),
          row("Neither", f.leased_lots.no_owner_named),
          row("All lots marked leased", all),
        ],
      };
    },
    note: () => "The City's list marks a lot leased and names no landlord, so an owner here may not be the party the City pays.",
    read: (v, document) => ({ label: "Counted", on: document.generated_at }),
    sources: [
      ["City Owned and Leased Property, NYC Open Data", "https://data.cityofnewyork.us/d/fn4k-qyk2"],
      ["Recorded deeds (ACRIS), NYC Open Data", "https://data.cityofnewyork.us/d/bnx9-e6tj"],
      ["Parcel file (MapPLUTO), City Planning", "https://www.nyc.gov/content/planning/pages/resources/datasets/mappluto-pluto-change"],
      ["Lease contracts, Checkbook NYC", "https://www.checkbooknyc.com/"],
    ],
    measures: "The City publishes a list of the property it owns and leases. For each lot marked leased or not City-owned, this looks up the owner on the latest recorded deed and in the City's parcel file, groups owners whose deeds give the same mailing address, and compares the names of vendors on lease contracts with the names of those owners.",
    figures: (f) => {
      const groups = requireStatus(f.owner_groups, CANDIDATE, "owner groups");
      const owners = requireStatus(f.lease_contracts.vendor_name_is_a_parcel_owner_name, CANDIDATE, "vendor and owner names");
      const deeds = requireStatus(f.lease_contracts.vendor_name_is_on_a_recorded_deed_or_lease, CANDIDATE, "vendor and deed names");
      return [
        ["Lots marked leased", whole(f.leased_lots.lots)],
        ["Owner named by the latest deed", whole(f.leased_lots.owner_named_by_latest_deed)],
        ["Owner named by the parcel file only", whole(f.leased_lots.owner_from_parcel_file_only)],
        ["No owner named", whole(f.leased_lots.no_owner_named)],
        ["Entries marked as having no current use", whole(f.city_property_file.rows_marked_no_use)],
        ["Groups of owners at one deed mailing address", whole(f.owner_groups.clusters_of_more_than_one_entity), groups],
        ["Lease contracts", `${whole(f.lease_contracts.contracts)}, worth ${dollars(f.lease_contracts.total_usd)}`],
        ["Lease vendors whose name is also a parcel owner's name", of(f.lease_contracts.vendor_name_is_a_parcel_owner_name.vendors, f.lease_contracts.vendors), owners],
        ["Lease contracts whose vendor name is on a deed or lease for a leased lot", of(f.lease_contracts.vendor_name_is_on_a_recorded_deed_or_lease.contracts, f.lease_contracts.contracts), deeds],
      ];
    },
    limits: [
      "That a lot's owner is the City's landlord, or that the City pays that owner rent. The City's list marks a lot leased and names no landlord, term or rent.",
      "That two owners at one address are one business. A shared address is a reason to look.",
      "That a lease vendor and an owner of the same name are the same company. No contract states a lot or an owner number.",
      "Who stands behind a named company. Only deed addresses tie owners together here.",
    ],
    dated: () => "",
    more: (f, d) => {
      requireStatus(d.examples, CANDIDATE, "parcel examples");
      return {
        summary: "Largest owner groups",
        caption: "Largest groups of owners whose deeds give one mailing address",
        status: CANDIDATE,
        head: ["Owners, as recorded", "Mailing address on the deeds", "Lots"],
        rows: d.examples.largest_owner_groups.map((row) => [
          row.owner_entities.join("; "),
          row.connecting_addresses.join("; "),
          whole(row.parcel_count),
        ]),
      };
    },
    alsoMore: (f, d) => {
      requireStatus(d.examples, CANDIDATE, "parcel examples");
      return {
        summary: "Vendors named on deeds",
        caption: "Lease vendors whose name is on a deed or a recorded lease for a leased lot",
        status: CANDIDATE,
        head: ["Vendor, as printed", "Lease contracts", "Lots as latest deed holder", "Lots as recorded lessor"],
        rows: d.examples.lease_vendors_named_on_a_deed_or_lease_other_than_city_or_state.map((row) => [
          row.vendor,
          whole(row.contracts),
          whole(row.lots_as_latest_deed_grantee),
          whole(row.lots_as_recorded_lessor),
        ]),
      };
    },
  },
  {
    id: "vendor_registry_connections",
    anchor: "vendor-connections",
    status: CANDIDATE,
    title: (f) => `${whole(f.connection_leads.total)} pairs of City vendors share a published fact`,
    answer: (f) => `${whole(f.connection_leads.total)} pairs of City vendors share a published fact such as a principal, a phone number or an address, and every pair is a lead to check.`,
    table: (f) => {
      const row = (label, name) => {
        const entry = f.connection_leads.by_shared_facts.find((item) => item.shared_facts === name);
        const status = requireStatus(entry, CANDIDATE, `leads with ${name}`);
        return [label, count(entry.leads), STATUS_LABELS[status]];
      };
      return {
        caption: "Pairs of vendors by how many facts they share",
        status: CANDIDATE,
        head: ["Facts shared", "Pairs", "Label"],
        rows: [row("One", "one_strand"), row("Two", "two_strands"), row("Three or more", "three_or_more_strands")],
      };
    },
    note: () => "Unrelated firms share a building, a law firm or a registered agent. A candidate is a lead to check.",
    read: (v) => ({ label: "Records read", on: v.leads_as_of }),
    sources: [
      ["Doing Business Database, NYC Open Data", "https://data.cityofnewyork.us/d/72mk-a8z7"],
      ["Active corporations, New York State", "https://data.ny.gov/d/n9v6-gdp6"],
      ["Tax-exempt organizations, IRS", "https://www.irs.gov/charities-non-profits/exempt-organizations-business-master-file-extract-eo-bmf"],
      ["Federal exclusions, SAM.gov", "https://sam.gov/data-services/Exclusions"],
      ["Campaign contributions, NYC Campaign Finance Board", "https://www.nyccfb.info/"],
    ],
    measures: "This compares City vendor names with four public registers (the State's active corporations, the IRS list of tax-exempt organizations, the federal exclusions list and City campaign contributions) and with the City's Doing Business Database, where firms that deal with the City name their officers and owners. It then lists pairs of vendors that share a published fact.",
    figures: (f) => {
      const links = f.register_links;
      const byStatus = (status) => {
        const row = links.by_status.find((entry) => entry.evidentiary_status === status);
        if (!row) throw new Error(`register links carry no ${status} count`);
        return whole(row.links);
      };
      const shared = (name) => {
        const row = f.connection_leads.by_shared_facts.find((entry) => entry.shared_facts === name);
        requireStatus(row, CANDIDATE, `leads with ${name}`);
        return whole(row.leads);
      };
      const homonym = requireStatus(f.doing_business.one_name_on_more_than_one_person, "homonym", "shared names");
      const sample = f.judged_sample;
      return [
        ["City vendor names", whole(links.vendors)],
        ["Links to a register entry, accepted", byStatus("accepted"), "accepted"],
        ["Links to a register entry, candidate", byStatus("candidate"), "candidate"],
        ["Links to a register entry, contradicted", byStatus("contradicted"), "contradicted"],
        ["Vendors absent from the State's active corporations", `${whole(links.vendors_not_found_on_the_state_register.vendors)} (${percent(links.vendors_not_found_on_the_state_register.share_of_vendors_that_can_be_matched)})`],
        ["Roles listed in Doing Business filings", whole(f.doing_business.role_rows_served)],
        ["Filing rows held back because one name belongs to more than one person", `${whole(f.doing_business.one_name_on_more_than_one_person.rows)} rows, ${whole(f.doing_business.one_name_on_more_than_one_person.names)} names`, homonym],
        ["People with a controlling role at more than one organization", whole(f.doing_business.people_in_a_control_role_at_more_than_one_organization.people)],
        ["Pairs of vendors that share one published fact", shared("one_strand"), CANDIDATE],
        ["Pairs that share two", shared("two_strands"), CANDIDATE],
        ["Pairs that share three or more", shared("three_or_more_strands"), CANDIDATE],
        [`Of ${whole(sample.pairs_judged)} pairs one reader checked by hand`, `${whole(sample.verdicts.common_control)} under common control, ${whole(sample.verdicts.real_tie)} with another documented tie, ${whole(sample.verdicts.service_provider)} sharing a law firm or agent, ${whole(sample.verdicts.no_tie_found)} with no tie, ${whole(sample.verdicts.undetermined)} unsettled`],
      ];
    },
    limits: [
      "That an accepted link is the company that holds the contract. No vendor entry states a tax number or a State filing number, so every link rests on a name.",
      "That two vendors in a pair are related. Unrelated firms share a building, a law firm or a registered agent.",
      "That one name is one person. Rows are held back where a name belongs to more than one person, so that two people are never merged.",
      "That a vendor absent from the State's list is unregistered. That list holds active New York entities only.",
    ],
    dated: (v) => `Doing Business filings as of ${longDate(v.doing_business_snapshot_date)}; vendor pairs as of ${longDate(v.leads_as_of)}.`,
  },
  {
    id: "registration_retroactivity",
    anchor: "retroactive-registration",
    title: () => "Contracts registered after work began",
    drill: "/browse/contracts/?retroactive=true",
    lookup: ["See the contracts", "/browse/contracts/?retroactive=true"],
    answer: (f) => `${whole(f.registered_more_than_30_days_after_start)} prime contracts outside master-agreement pools were registered more than 30 days after the start date, and ${whole(f.registered_after_end_date)} were registered after the end date.`,
    table: (f) => ({
      caption: "Prime contracts by registration group",
      head: ["Group", "Contracts"],
      rows: [
        ["Ordinary contracts", count(f.standard_stratum_contracts)],
        ["Council or borough discretionary", count(f.council_or_borough_discretionary_contracts)],
        ["Master agreements", count(f.master_agreement_pool_contracts)],
        ["Public utilities", count(f.public_entity_or_utility_contracts)],
        ["Required or exempt purchases", count(f.statutory_mandate_or_exempt_contracts)],
        ["Purchases from other governments", count(f.intergovernmental_contracts)],
        ["All prime contracts", count(f.prime_contracts)],
      ],
    }),
    note: (f) => `${whole(f.june_registrations)} registrations (${percent(f.june_registration_share)}) fall in June, ${Number(f.june_surge_against_a_uniform_month).toFixed(1)} times an even month's share, and ${whole(f.june_surge_agencies_flagged)} agencies show that June surge. ${whole(f.registered_more_than_365_days_clean_standard)} ordinary contracts, worth ${dollars(f.registered_more_than_365_days_current_usd)}, were registered more than a year after the start date.`,
    read: (v, document) => ({ label: "Counted", on: document.generated_at }),
    sources: [["Checkbook NYC", "https://www.checkbooknyc.com/"]],
    measures: "Checkbook NYC prints a start date, an end date and a registration date on each prime contract. This counts contracts registered after the start date, contracts registered after the end date, and how many of those registrations fall in June. Ordinary contracts are counted beside Council and borough discretionary awards, master agreements, public utilities, required or exempt purchases, and purchases from other governments, because those groups follow different registration calendars.",
    figures: (f) => [
      ["Prime contracts", whole(f.prime_contracts)],
      ["Ordinary contracts", whole(f.standard_stratum_contracts)],
      ["Structural controls", whole(f.structural_control_contracts)],
      ["Council or borough discretionary", whole(f.council_or_borough_discretionary_contracts)],
      ["Master agreements", whole(f.master_agreement_pool_contracts)],
      ["Public utilities", whole(f.public_entity_or_utility_contracts)],
      ["Required or exempt purchases", whole(f.statutory_mandate_or_exempt_contracts)],
      ["Purchases from other governments", whole(f.intergovernmental_contracts)],
      ["Registered more than 30 days after the start date, outside master-agreement pools", whole(f.registered_more_than_30_days_after_start)],
      ["Registered more than 90 days after the start date", whole(f.registered_more_than_90_days_after_start)],
      ["Registered more than a year after the start date", whole(f.registered_more_than_365_days_after_start)],
      ["Of those year-late contracts, ordinary ones outside discretionary and required purchases", `${whole(f.registered_more_than_365_days_clean_standard)}, worth ${dollars(f.registered_more_than_365_days_current_usd)}`],
      ["Registered after the end date", `${whole(f.registered_after_end_date)}, worth ${dollars(f.registered_after_end_date_current_usd)}`],
      ["June registrations", `${whole(f.june_registrations)} (${percent(f.june_registration_share)})`],
      ["Agencies with a June surge", whole(f.june_surge_agencies_flagged)],
    ],
    limits: [
      "That work began before the City approved it. A late registration can follow review by several City offices, a budget clearance, or an amendment, as well as a late submission.",
      "That a contract registered after its end date was unauthorized work. Registration notes, renewal records and emergency waivers can explain the date.",
      "That master agreements, Council and borough discretionary awards, public utilities, required purchases and purchases from other governments are free of the pattern. They are counted beside ordinary contracts and shown with them.",
      "That a payment dated before registration, or before the start date, was improper. It can be a carryover, an authorized advance or a posting adjustment. Payments here are for one fiscal year only.",
      "That the printed start date is the day work began. A date entered with the wrong century, or a lease that began long before it was registered, is still counted in the band those printed dates give.",
      "That an ordinary contract is with a private vendor, or that the agency chose the award method freely. Public bodies are set aside by a short list of names, and a public body that is not on it stays in the ordinary group.",
      "Anything about contracts that are not registered expense contracts in Checkbook NYC, or about a contract after the day these records were counted.",
    ],
    dated: (v) => `Fiscal year ${v.spending_window.fiscal_years.join(", ")}.`,
    more: (f, d) => ({
      summary: "Agencies registering late",
      caption: "Agencies with the most contracts registered after the end date",
      head: ["Agency", "More than a year after the start", "Registered after the end date"],
      rows: d.top_agencies_by_post_end_then_year_late.map((row) => [
        { text: row.agency, href: `/browse/contracts/?retroactive=true&ap_agency=${encodeURIComponent(row.agency)}` },
        whole(row.retro_gt_365d),
        whole(row.post_end_registrations),
      ]),
    }),
  },
];

function figureList(rows) {
  const items = rows.map(([label, value, status]) => {
    const tag = status
      ? ` <span class="oversight-status oversight-status-${status}">${escapeHtml(STATUS_LABELS[status])}</span>`
      : "";
    return `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}${tag}</dd></div>`;
  });
  return `<dl class="oversight-figures">${items.join("")}</dl>`;
}

// The control that opens a table is a short label. What the table lists, and
// how far its matches are confirmed, is said in the caption.
function namedTable(table) {
  if (!table) return "";
  const tag = table.status
    ? ` <span class="oversight-status oversight-status-${table.status}">${escapeHtml(STATUS_LABELS[table.status])}</span>`
    : "";
  const linked = (value) => (value && typeof value === "object" && value.href
    ? `<a href="${escapeHtml(value.href)}">${escapeHtml(value.text)}</a>`
    : escapeHtml(value));
  const head = table.head.map((cell) => `<th scope="col">${escapeHtml(cell)}</th>`).join("");
  const body = table.rows
    .map((row) => `<tr>${row.map((cell, index) => (index === 0 ? `<th scope="row">${linked(cell)}</th>` : `<td>${linked(cell)}</td>`)).join("")}</tr>`)
    .join("\n");
  return `<details class="oversight-more"><summary>${escapeHtml(table.summary)}</summary>
<div class="oversight-scroll"><table><caption>${escapeHtml(table.caption)}${tag}</caption><thead><tr>${head}</tr></thead><tbody>
${body}
</tbody></table></div></details>`;
}

/** Everything a finding's page prints, computed once and read by the page, the list and llms.txt. */
function finding(document, measure, project) {
  const indicator = project(document, measure.id);
  const { figures, detail } = indicator;
  const vintage = indicator.vintage || {};
  if (measure.status && indicator.evidence.evidentiary_status !== measure.status) {
    throw new Error(`${measure.id} must stay labelled ${measure.status}`);
  }
  if (!measure.status && indicator.evidence.evidentiary_status === CANDIDATE) {
    throw new Error(`${measure.id} is a candidate measure and the page does not say so`);
  }
  const slug = PROCUREMENT_OVERSIGHT_PAGE_SLUGS[measure.id];
  return {
    slug,
    anchor: measure.anchor,
    href: `/oversight/${slug}/`,
    url: procurementOversightPageUrl(measure.id),
    status: measure.status || null,
    title: measure.title(figures),
    answer: measure.answer(figures, detail, vintage),
    table: measure.table(figures, detail),
    note: measure.note(figures),
    read: measure.read(vintage, document),
    dated: measure.dated(vintage),
    measures: measure.measures,
    figures: measure.figures(figures, detail),
    limits: typeof measure.limits === "function" ? measure.limits(figures, detail) : measure.limits,
    more: [measure.more, measure.alsoMore].filter(Boolean).map((make) => make(figures, detail)),
    sources: measure.sources,
    lookup: measure.lookup || null,
    drill: measure.drill || null,
  };
}

const cellText = (value) => (typeof value === "object" ? value.text : value);
const cellValue = (value) => (typeof value === "object" ? value.value : value);

function answerTable(table) {
  const tag = table.status
    ? ` <span class="oversight-status oversight-status-${table.status}">${escapeHtml(STATUS_LABELS[table.status])}</span>`
    : "";
  const numeric = table.head.map((_, index) => index > 0 && table.rows.some((row) => typeof row[index] === "object"));
  const mark = (index) => (numeric[index] ? ' class="num"' : "");
  const head = table.head.map((text, index) => `<th scope="col"${mark(index)}>${escapeHtml(text)}</th>`).join("");
  const body = table.rows.map((row) => `<tr>${row.map((value, index) => (index === 0
    ? `<th scope="row">${escapeHtml(cellText(value))}</th>`
    : `<td${mark(index)}>${escapeHtml(cellText(value))}</td>`)).join("")}</tr>`).join("\n");
  return `<div class="oversight-scroll" tabindex="0" role="region" aria-label="${escapeHtml(table.caption)}"><table class="oversight-table"><caption>${escapeHtml(table.caption)}${tag}</caption><thead><tr>${head}</tr></thead><tbody>
${body}
</tbody></table></div>`;
}

function csvCell(value) {
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function renderCsv(table) {
  return `${[table.head, ...table.rows.map((row) => row.map(cellValue))].map((row) => row.map(csvCell).join(",")).join("\n")}\n`;
}

function readLine(item) {
  return `${item.read.label} ${longDate(item.read.on)}.`;
}

// The period the records cover, and the day they were read when the period does not already say it.
function datesLine(item) {
  if (item.dated.includes(longDate(item.read.on))) return item.dated;
  return [item.dated, readLine(item)].filter(Boolean).join(" ");
}

function structuredData(item) {
  const dataset = {
    "@context": "https://schema.org",
    "@type": "Dataset",
    name: item.title,
    description: `${item.answer} ${item.note}`,
    url: item.url,
    isAccessibleForFree: true,
    creator: { "@type": "Organization", name: "CityScroll", url: "https://cityscroll.org/" },
    dateModified: item.read.on.slice(0, 10),
    spatialCoverage: "New York City",
    measurementTechnique: item.measures,
    variableMeasured: item.table.head.slice(1),
    isBasedOn: item.sources.map(([, href]) => href),
    distribution: [{ "@type": "DataDownload", encodingFormat: "text/csv", contentUrl: `${item.url}table.csv` }],
  };
  return JSON.stringify(dataset).replaceAll("<", "\\u003c");
}

function pageHead({ title, description, url, extra = "" }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · CityScroll</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${url}">
<link rel="icon" href="/assets/brand/favicon.svg" type="image/svg+xml">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Noto+Sans:wght@400;500;600;700&family=Space+Grotesk:wght@500;600;700&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/brand.css"><link rel="stylesheet" href="/civic-documents.css">
<style>
${STYLE}
</style>${extra}
</head>
<body><a class="skip" href="#main">Skip to content</a>
<header class="document-mast"><div class="document-mast-inner"><a class="document-brand brand-lockup home" href="/" aria-label="CityScroll home"><span>CityScroll</span></a><nav class="document-nav" aria-label="Primary"><a href="/now/">Now</a> <a href="/near-you/">Near you</a> <a href="/following/">Following</a> <a href="/browse/">Browse</a></nav></div></header>
<div class="oversight">`;
}

const PAGE_FOOT = `<footer class="oversight-foot">CityScroll is an unofficial reading aid. <a href="/guide/">Guide</a> · <a class="ask-with-ai-link" href="/use-with-ai/">Ask with AI</a> · <a href="/about.html">About the data</a> · <a href="/api.html">API and feeds</a></footer>
</div>
</body></html>
`;

function renderFindingPage(item) {
  const social = `
<meta property="og:type" content="article"><meta property="og:site_name" content="CityScroll">
<meta property="og:title" content="${escapeHtml(item.title)}">
<meta property="og:description" content="${escapeHtml(item.answer)}">
<meta property="og:url" content="${item.url}">
<meta property="og:image" content="https://cityscroll.org/assets/brand/cityscroll-social-card.png">
<script type="application/ld+json">${structuredData(item)}</script>`;
  const label = item.status
    ? `\n<p class="oversight-kind">Possible matches. <a href="/oversight/#reading-the-labels">How to read the labels</a></p>`
    : "";
  return `${pageHead({ title: item.title, description: item.answer, url: item.url, extra: social })}
<main id="main" tabindex="-1">
<p class="node-kicker"><a href="/oversight/">City contracting</a></p>
<h1>${escapeHtml(item.title)}</h1>
<p class="oversight-answer">${escapeHtml(item.answer)}</p>${label}
${answerTable(item.table)}
<p>${escapeHtml(item.note)}</p>
<p class="oversight-links">${item.lookup ? `<a href="${item.lookup[1]}">${escapeHtml(item.lookup[0])}</a> · ` : ""}<a href="${item.href}table.csv" download="cityscroll-${item.slug}.csv">Download the table</a> · <a href="${item.href}#how-it-was-counted">How it was counted</a> · <a href="${item.href}#sources">Sources</a></p>
<h2>Cite it</h2>
<p class="oversight-cite">CityScroll. "${escapeHtml(item.title)}." ${escapeHtml(readLine(item))} ${escapeHtml(item.url.replace("https://", ""))}</p>
<section id="how-it-was-counted" class="oversight-measure">
<h2>How it was counted</h2>
<p>${escapeHtml(item.measures)}</p>
<p class="oversight-read">${escapeHtml(datesLine(item))}</p>
${figureList(item.figures)}
${item.more.map(namedTable).join("\n")}
<h2>What this does not prove</h2>
<ul>
${item.limits.map((line) => `<li>${escapeHtml(line)}</li>`).join("\n")}
</ul>
</section>
<section id="sources" class="oversight-measure">
<h2>Sources</h2>
<ul class="oversight-sources">
${item.sources.map(([name, href]) => `<li><a href="${escapeHtml(href)}">${escapeHtml(name)}</a></li>`).join("\n")}
</ul>
<p>See <a href="/oversight/">all the findings about City contracting</a>.</p>
</section>
</main>
${PAGE_FOOT}`;
}

const STYLE = `
body{margin:0;background:var(--paper);color:var(--ink);font:17px/1.6 var(--font-body)}
.skip{position:absolute;left:-999px}.skip:focus{left:12px;top:12px;background:var(--card);padding:8px 12px;border:1px solid var(--rule-strong);border-radius:6px}
.oversight{max-width:780px;margin:auto;padding:28px 22px 72px}
.oversight h1,.oversight h2{font-family:var(--font-nameplate)}
.oversight h1{font-size:clamp(2rem,6.5vw,3.1rem);line-height:1.05;margin:.35em 0}
.oversight h2{font-size:clamp(1.35rem,4vw,1.7rem);line-height:1.2;margin:.15em 0 .4em}
.oversight h3{font:700 13px/1.3 var(--ui);letter-spacing:.04em;text-transform:uppercase;color:var(--ink-soft);margin:1.5em 0 .3em}
.oversight a{color:var(--oxblood)}
.oversight-lede{max-width:62ch;color:var(--ink-soft)}
.oversight-asof,.oversight-source{font:13px/1.5 var(--ui);color:var(--muted)}
.oversight-answer{font-size:1.18rem;line-height:1.55;color:var(--ink-soft);max-width:34em;margin:.6em 0 1.1em}
.oversight-table{border-collapse:collapse;width:100%;background:var(--card);font:15px/1.45 var(--font-body)}
.oversight-table caption{text-align:left;font:13px/1.5 var(--ui);color:var(--muted);padding:0 0 8px}
.oversight-table th,.oversight-table td{text-align:left;vertical-align:top;padding:11px 12px;border-bottom:1px solid var(--rule)}
.oversight-table thead th{border-bottom:2px solid var(--oxblood);font-size:13.5px}
.oversight-table .num{text-align:right;font-variant-numeric:tabular-nums}
.oversight code{overflow-wrap:anywhere}.oversight-measure ul+h2,.oversight-measure dl+h2,.oversight-measure details+h2{margin-top:1.4em}
.oversight-links{margin:1em 0 1.6em}.oversight-cite{overflow-wrap:anywhere}
.oversight-list{list-style:none;padding:0;margin:1.4em 0 0}
.oversight-list li{border-top:1px solid var(--rule);padding:16px 0}
.oversight-list h2{font-size:1.25rem;margin:0 0 .25em}.oversight-list p{margin:0}
.oversight-measure{border-top:1px solid var(--rule-strong);padding-top:22px;margin-top:38px}
.oversight-kind{font:700 12px/1.3 var(--ui);letter-spacing:.06em;text-transform:uppercase;color:var(--muted);margin:0}
.oversight-figures{margin:0;border-top:1px solid var(--rule)}
.oversight-figures div{display:flex;justify-content:space-between;gap:18px;padding:8px 0;border-bottom:1px solid var(--rule)}
.oversight-figures dt{color:var(--ink-soft);flex:1 1 55%}
.oversight-figures dd{margin:0;flex:1 1 45%;text-align:right;font-weight:600;font-variant-numeric:tabular-nums}
.oversight-status{display:inline-block;margin-left:6px;padding:1px 7px;border:1px solid var(--rule-strong);border-radius:999px;font:600 11.5px/1.5 var(--ui);color:var(--ink-soft);white-space:nowrap}
.oversight-labels dt{font-weight:700;margin-top:.7em}.oversight-labels dd{margin:0;color:var(--ink-soft)}
.oversight-more{margin:1.1em 0 0}.oversight-more summary{cursor:pointer;font:600 14.5px/1.4 var(--ui);color:var(--oxblood);padding:6px 0}
.oversight-scroll{overflow-x:auto}
.oversight-more table{border-collapse:collapse;width:100%;font:14px/1.45 var(--ui);margin-top:6px}
.oversight-more th,.oversight-more td{text-align:left;vertical-align:top;padding:6px 10px 6px 0;border-bottom:1px solid var(--rule)}
.oversight-more caption{text-align:left;color:var(--ink-soft);padding:2px 0 6px}
.oversight-more thead th{color:var(--muted);font-weight:600}.oversight-more tbody th{font-weight:600}
.oversight-foot{border-top:1px solid var(--rule);margin-top:44px;padding-top:16px;font:13px/1.5 var(--ui);color:var(--muted)}
@media (max-width:560px){.oversight-table,.oversight-table thead th{font-size:13px}.oversight-table th,.oversight-table td{padding:9px 5px}.oversight-figures div{flex-direction:column;gap:2px}.oversight-figures dd{text-align:left}}
`.trim();

function oversightFindings(document, project) {
  if (MEASURES.length !== PROCUREMENT_OVERSIGHT_INDICATORS.length
    || MEASURES.some((measure, index) => measure.id !== PROCUREMENT_OVERSIGHT_INDICATORS[index])) {
    throw new Error("the pages must describe every oversight indicator, in order");
  }
  return MEASURES.map((measure) => finding(document, measure, project));
}

function renderOversightList(document, findings) {
  const countWord = COUNT_WORDS[findings.length];
  if (!countWord) throw new Error(`no word for ${findings.length} measures`);
  const description = `${countWord} findings about New York City contracting, counted from records that City, State and federal agencies publish, each with its table, its sources and a line to cite.`;
  const items = findings.map((item) => `<li id="${item.anchor}"><h2><a href="${item.href}">${escapeHtml(item.title)}</a></h2>
<p>${escapeHtml(item.answer)}${item.status ? ` <span class="oversight-status oversight-status-${item.status}">${escapeHtml(STATUS_LABELS[item.status])}</span>` : ""}</p>${item.drill ? `\n<p><a href="${escapeHtml(item.drill)}">See the contracts registered after the start date</a></p>` : ""}</li>`);
  return `${pageHead({ title: "Contracting oversight measures", description, url: "https://cityscroll.org/oversight/" })}
<main id="main" tabindex="-1" data-oversight-measures="${findings.length}">
<p class="node-kicker">City contracting</p>
<h1>Where City contracting is worth a closer look</h1>
<p class="oversight-lede">${countWord} findings counted from records that City, State and federal agencies publish. Each one shows where to start reading. The contracts, notices and filings behind a number settle what happened.</p>
<p class="oversight-asof">Figures as of ${longDate(document.generated_at)}.</p>
<ol class="oversight-list">
${items.join("\n")}
</ol>
<section class="oversight-measure" id="reading-the-labels" aria-labelledby="reading-the-labels-title">
<h2 id="reading-the-labels-title">How to read the labels</h2>
<p>Most figures here are plain counts of published records. Where two records are matched by name, the match carries one of four labels, and the label stays with it everywhere on CityScroll.</p>
<dl class="oversight-labels">
<dt>Accepted</dt><dd>The name matches and a second check holds, such as only one entry on the register carrying that exact legal name. No published fact conflicts.</dd>
<dt>Candidate</dt><dd>A name or another published fact is shared and nothing more confirms it. Treat it as a lead to check.</dd>
<dt>Contradicted</dt><dd>A name is shared and a published fact conflicts, such as a company formed after the vendor's first award.</dd>
<dt>Shared name</dt><dd>One name belongs to more than one person. Those rows are held back so that two people are never merged.</dd>
</dl>
</section>
<section class="oversight-measure" id="use-these-figures" aria-labelledby="use-these-figures-title">
<h2 id="use-these-figures-title">Use these figures</h2>
<p>The same figures, with fuller breakdowns, are open to programs at <a href="https://api.cityscroll.org/procurement/oversight"><code>api.cityscroll.org/procurement/oversight</code></a> and are described in the <a href="/api.html">API and feeds reference</a>. An assistant connected to CityScroll can answer questions about them; see <a class="ask-with-ai-link" href="/use-with-ai/">Ask with AI</a>.</p>
<p>To read the records themselves, start from <a href="/browse/">Browse</a>.</p>
</section>
</main>
${PAGE_FOOT}`;
}

function renderLlmsText(findings) {
  return `# CityScroll

> CityScroll reads New York City's published records (City Record notices, contracts, public meetings, rules, land-use projects and civil service exams) and links each fact to its source. It is an unofficial reading aid.

An assistant can search and count the records through the read-only connector at https://api.cityscroll.org/mcp. No account is needed.

## Findings about City contracting

Each page gives the answer, the table, how it was counted, the date the records were read, the sources and a line to cite.

${findings.map((item) => `- [${item.title}](${item.url}): ${item.answer}`).join("\n")}

## Records

- [Contracts](https://cityscroll.org/browse/contracts/): City contracts and open solicitations
- [Meetings](https://cityscroll.org/browse/meetings/): public meetings and hearings
- [Rules](https://cityscroll.org/browse/rules/): proposed and adopted City rules
- [Land use](https://cityscroll.org/browse/zoning/): land-use projects and their next steps
- [Capital projects](https://cityscroll.org/capital-projects/): every budget and completion date the City has reported for each construction project
- [MTA contracts](https://cityscroll.org/mta-contracts/): what the MTA has bought and from whom since 2018, with each year's spending
- [Exams](https://cityscroll.org/browse/exams/): civil service exams

## Reference

- [Ask with AI](https://cityscroll.org/use-with-ai/): how to connect an assistant
- [API and feeds](https://cityscroll.org/api.html): every public endpoint and its limits
- [Sources and coverage](https://cityscroll.org/guide/reference/sources-and-coverage/): what is read and how far back
- [Sitemap](https://cityscroll.org/sitemap.xml)
`;
}

/** The bid finding's page and table, from a read model that carries it. */
export function bidCompetitionPage(document) {
  const item = finding(document, MEASURES.find((measure) => measure.id === "bid_competition"), projectProcurementOversightIndicator);
  return { html: renderFindingPage(item), table_csv: renderCsv(item.table) };
}

/** The list at /oversight/ and /llms.txt, which state a figure of every finding. */
export function oversightIndexes(document, { project = projectProcurementOversightIndicator } = {}) {
  const findings = oversightFindings(document, project);
  return { findings, list: renderOversightList(document, findings), llms: renderLlmsText(findings) };
}

/**
 * Every file the builder owns, by path. `project` is the capability's own
 * projection. A caller may pass another only to show that a figure which has
 * lost its status stops the build.
 */
export function oversightOutputs(document, { project = projectProcurementOversightIndicator } = {}) {
  const { findings, list, llms } = oversightIndexes(document, { project });
  const pages = Object.fromEntries(findings.map((item) => [
    item.slug,
    { html: renderFindingPage(item), table_csv: renderCsv(item.table) },
  ]));
  return new Map([
    [OVERSIGHT_PAGE_PATH, list],
    [OVERSIGHT_FINDING_PAGES_PATH, `${JSON.stringify({ schema: "cityscroll.procurement_oversight_pages.v1", pages }, null, 1)}\n`],
    [LLMS_TEXT_PATH, llms],
  ]);
}
