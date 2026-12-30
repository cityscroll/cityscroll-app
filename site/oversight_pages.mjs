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
import { projectLeadsOverview } from "../capabilities/leads.mjs";
import { renderCivicDocumentMast, renderNodeFooter } from "./civic_document_chrome.mjs";

export const OVERSIGHT_PAGE_PATH = "site/oversight/index.html";
export const OVERSIGHT_FINDING_PAGES_PATH = "site/data/procurement_oversight_pages.json";
export const LLMS_TEXT_PATH = "site/llms.txt";

/**
 * The sixteen original oversight slugs whose pages have moved into /leads/.
 * Every one of these redirects 301 to its lead page, while its /table.csv
 * download keeps returning CSV unchanged.
 */
export const OVERSIGHT_TO_LEAD_SLUGS = Object.freeze({
  "20000-dollar-orders": "20000-dollar-orders",
  "missing-subcontractors": "missing-subcontractors",
  "repeat-renewals": "repeat-renewals",
  "capital-project-delays": "capital-project-delays",
  "exclusion-lists": "exclusion-lists",
  "audit-follow-up": "audit-follow-up",
  "short-deadlines": "short-deadlines",
  "bid-document-changes": "bid-document-changes",
  "one-bidder": "one-bidder",
  "leased-property-owners": "leased-lots-no-owner",
  "vendor-connections": "vendor-connections",
  "retroactive-registration": "retroactive-registration",
  "awards-without-competition": "awards-without-competition",
  "concentrated-markets": "concentrated-markets",
  "lobbying-and-awards": "lobbying-and-awards",
  "nonprofit-government-grants": "nonprofit-government-grants",
});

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

function days(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`not a number of days: ${value}`);
  return Number.isInteger(number) ? whole(number) : number.toFixed(1);
}

const COUNT_WORDS = {
  10: "Ten", 11: "Eleven", 12: "Twelve", 13: "Thirteen", 14: "Fourteen", 15: "Fifteen", 16: "Sixteen",
  17: "Seventeen", 18: "Eighteen", 19: "Nineteen", 20: "Twenty", 21: "Twenty-one", 22: "Twenty-two",
  23: "Twenty-three", 24: "Twenty-four", 28: "Twenty-eight",
};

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

// One count out of a list that keeps a separate count for each status.
function statusCount(rows, status, key, where) {
  const row = rows.find((entry) => entry.evidentiary_status === status);
  if (!row) throw new Error(`${where} carry no ${status} count`);
  return row[key];
}

// "2015-2017", from a list of consecutive years.
function yearSpan(years) {
  return `${years[0]}-${years.at(-1)}`;
}

const CITYWIDE_EMERGENCIES = { covid_19: "COVID-19", asylum_seeker_arrivals: "the arrival of asylum seekers" };

const BID_AGENCIES = { DCAS: "Citywide Administrative Services", DEP: "Environmental Protection", DOT: "Transportation" };

function orderComparison(figures, code) {
  const row = figures.comparisons.find((entry) => entry.document_code === code);
  if (!row) throw new Error(`no comparison for ${code} orders`);
  return row;
}

/** The fiscal years of payments counted: the last one closed, and the one now open once it is read. */
const fiscalYears = (years) => `iscal year${years.length > 1 ? "s" : ""} ${years.join(" and ")}`;
const yearsFrom = ({ first, last }) => Array.from({ length: last - first + 1 }, (_, index) => first + index);

const MEASURES = [
  {
    id: "purchase_order_threshold_bunching",
    anchor: "small-purchases-at-the-limit",
    title: () => "Small purchase orders bunch at the $20,000 limit",
    answer: (f, d, v) => {
      const level = orderComparison(f, "POC").order_level.target;
      return `${whole(level.exactly_at)} purchase orders of one kind (POC) were for exactly $20,000 in f${fiscalYears(v.fiscal_years)}, ${whole(level.within_window_below)} came in within $100 below it and ${level.within_window_above ? whole(level.within_window_above) : "none"} within $100 above.`;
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
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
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
    dated: (v) => `F${fiscalYears(v.fiscal_years)}.`,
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
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
    sources: [["Checkbook NYC", "https://www.checkbooknyc.com/"]],
    measures: "Prime contractors on many City contracts report their subcontractors and what they pay them, and Checkbook NYC publishes those reports. This counts subcontract records with no payment reported, prime contracts that say they use subcontractors and list none, and prime contracts where the reported subcontractor payments come to more than half of what the prime itself was paid.",
    figures: (f) => [
      ["Subcontract records", whole(f.reporting_gaps.total_sub_contract_rows)],
      ["With no payment reported", `${whole(f.reporting_gaps.no_payments_submitted_rows)} (${percent(f.reporting_gaps.no_payments_submitted_row_share)}), worth ${dollars(f.reporting_gaps.no_payments_submitted_amount_usd)}`],
      ["Prime contracts that declare subcontractors and list none", `${of(f.reporting_gaps.declared_yes_without_sub_rows, f.reporting_gaps.declared_yes_total_primes)} (${percent(f.reporting_gaps.declared_yes_missing_row_rate)})`],
      ["Subcontracts paid more in the years counted than their reported total to date", of(f.paid_to_date_discrepancy.paid_in_year_above_largest_paid_to_date, f.paid_to_date_discrepancy.sub_contracts_with_payments_in_year)],
      ["Prime contracts with subcontractor payments above half of their own", of(f.pass_through_concentration.combined_high_pass_through.prime_contracts, f.pass_through_concentration.prime_contracts_with_sub_payments)],
    ],
    limits: [
      "That a subcontractor went unpaid. A blank can mean the prime contractor has yet to file.",
      "That a contract which passes most of its money to subcontractors is improper. Some contracts are written that way.",
    ],
    dated: (v) => `Payments in f${fiscalYears(yearsFrom(v.spending_fiscal_years))}; contracts from fiscal years ${v.contracts_fiscal_years.first} to ${v.contracts_fiscal_years.last}.`,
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
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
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
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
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
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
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
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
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
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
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
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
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
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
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
      "That a payment dated before registration, or before the start date, was improper. It can be a carryover, an authorized advance or a posting adjustment. Payments here cover only the fiscal years named on this page.",
      "That the printed start date is the day work began. A date entered with the wrong century, or a lease that began long before it was registered, is still counted in the band those printed dates give.",
      "That an ordinary contract is with a private vendor, or that the agency chose the award method freely. Public bodies are set aside by a short list of names, and a public body that is not on it stays in the ordinary group.",
      "Anything about contracts that are not registered expense contracts in Checkbook NYC, or about a contract after the day these records were counted.",
    ],
    dated: (v) => `Payments in f${fiscalYears(v.spending_window.fiscal_years)}.`,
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
  {
    id: "award_method_drift",
    anchor: "awards-without-competition",
    title: (f) => {
      const { first, last } = f.citywide_change.noncompetitive_share;
      return `The share of contracts awarded without sealed competition went from ${wholePercent(first.by_count)} to ${wholePercent(last.by_count)}`;
    },
    answer: (f) => {
      const { first_fiscal_years: early, last_fiscal_years: late, noncompetitive_share: moved } = f.citywide_change;
      return `Agencies award contracts by sealed bids or proposals, or without them by sole source, emergency or negotiation. The share without them went from ${percent(moved.first.by_count)} in fiscal years ${yearSpan(early)} to ${percent(moved.last.by_count)} in ${yearSpan(late)}.`;
    },
    table: (f) => ({
      caption: "Sole source, emergency and negotiated awards as a share of those plus sealed bids and proposals",
      head: ["Fiscal year", "Share of contracts", "Share of dollars"],
      rows: f.by_fiscal_year.map((row) => [
        row.complete === false ? `${row.fiscal_year}, not over when read` : String(row.fiscal_year),
        cell(percent(row.share_by_count), Number(row.share_by_count)),
        cell(percent(row.share_by_value), Number(row.share_by_value)),
      ]),
    }),
    note: (f, d) => {
      const declared = d.declared_emergencies.map((row) => {
        const name = CITYWIDE_EMERGENCIES[row.id];
        if (!name) throw new Error(`no name for declared emergency ${row.id}`);
        return `${name} on ${longDate(row.declared)}`;
      });
      return `City rules allow each of these methods. Emergency awards are part of the share, and the City declared citywide emergencies for ${declared.join(" and for ")}.`;
    },
    read: (v) => ({ label: "Contracts read", on: v.captured_on }),
    sources: [["Checkbook NYC", "https://www.checkbooknyc.com/"]],
    measures: "Checkbook NYC prints how each contract was awarded. This compares two groups. In the first, vendors sent in sealed bids or proposals. In the second, the agency bought from the only source it found, bought in an emergency, or negotiated with a limited number of vendors. The share is the second group divided by both groups together. Small purchases, awards chosen by elected officials, renewals, purchases the law requires and contracts with public bodies are counted apart and are not in the share.",
    figures: (f, d) => {
      const moved = f.citywide_change.noncompetitive_share;
      const without = d.change_without_emergency_awards;
      const { rising_min_change: rise, sustained_min_share: high, sustained_min_years: years } = d.thresholds;
      return [
        ["Contracts read, awarded by any method", whole(f.contracts)],
        ["Awarded by sealed bids or proposals", whole(f.contracts_by_basis.competitive_sealed)],
        ["Awarded from a sole source", whole(f.contracts_by_basis.sole_source)],
        ["Awarded in an emergency", whole(f.contracts_by_basis.emergency)],
        ["Awarded by negotiation", whole(f.contracts_by_basis.negotiated_acquisition)],
        ["Share of contracts, earliest years to latest years compared", `${percent(moved.first.by_count)} to ${percent(moved.last.by_count)}`],
        ["Share of dollars, the same years", `${percent(moved.first.by_value)} to ${percent(moved.last.by_value)}`],
        ["Share of contracts with emergency awards left out", `${percent(without.first.by_count)} to ${percent(without.last.by_count)}`],
        [`Agencies where the share rose by ${Math.round(Number(rise) * 100)} points or more, or was at least ${wholePercent(high)} in ${whole(years)} or more years`, of(f.agencies_with_a_rising_or_sustained_share, f.agencies)],
        [`Pairs of an agency and a vendor with these awards in ${whole(d.repeated_noncompetitive_awards.min_fiscal_years)} or more fiscal years`, whole(f.agency_and_vendor_pairs_with_repeated_noncompetitive_awards)],
      ];
    },
    limits: [
      "That an award without sealed competition broke a rule. Each method has its own conditions, and the agency's written reasons for an award have to be read.",
      "That an agency changed how it buys. The share also moves when the rules change, such as when the limit for small purchases rises, and when an emergency is declared.",
      "What an emergency award was for. The award method does not say which emergency it answered.",
      "Anything about money paid. Dollars here are the amounts printed on the contracts, and an agreement and an order placed under it can both be counted.",
      "How a renewed contract was first awarded. Renewals are counted apart, whatever method came before.",
    ],
    dated: (v) => `Contracts from fiscal years ${v.fiscal_years.first} to ${v.fiscal_years.last}.`,
    more: (f, d) => ({
      summary: "Agencies with rising shares",
      caption: `${whole(d.agencies.listed.length)} of the ${whole(d.agencies.rising_or_sustained)} agencies where the share rose or stayed high`,
      head: ["Agency", "Share of contracts, earliest to latest years", "Share of dollars, earliest to latest years"],
      rows: d.agencies.listed.map((row) => [
        row.agency,
        `${percent(row.by_count.first)} to ${percent(row.by_count.last)}`,
        `${percent(row.by_value.first)} to ${percent(row.by_value.last)}`,
      ]),
    }),
    alsoMore: (f, d) => ({
      summary: "Emergency awards by agency",
      caption: "Agencies with emergency awards in the most fiscal years, by type of work",
      head: ["Agency", "Type of work", "Fiscal years", "Contracts"],
      rows: d.emergency_awards.listed.map((row) => [row.agency, row.industry, whole(row.fiscal_years), whole(row.contracts)]),
    }),
  },
  {
    id: "market_concentration",
    anchor: "concentrated-markets",
    title: (f) => {
      const markets = f.agency_and_industry_markets;
      return `Contract value sits with a few vendors in ${of(markets.by_concentration.highly_concentrated, markets.with_enough_contracts)} markets`;
    },
    answer: (f) => {
      const markets = f.agency_and_industry_markets;
      return `In ${of(markets.by_concentration.highly_concentrated, markets.with_enough_contracts)} markets, contract value is at least as concentrated as if four vendors split it evenly. A market here is one agency's contracts for one type of work.`;
    },
    table: (f) => {
      const markets = f.agency_and_industry_markets;
      const all = markets.with_enough_contracts;
      const { hhi_moderately_concentrated_min: middle, hhi_highly_concentrated_min: high } = f.thresholds;
      const row = (label, value) => [label, count(value), share(value, all)];
      return {
        caption: `Markets with at least ${whole(f.thresholds.min_market_contracts)} contracts, by concentration score`,
        head: ["Score", "Markets", "Share"],
        rows: [
          row(`High, ${whole(high)} or more`, markets.by_concentration.highly_concentrated),
          row(`Middle, from ${whole(middle)} up to ${whole(high)}`, markets.by_concentration.moderately_concentrated),
          row(`Low, under ${whole(middle)}`, markets.by_concentration.unconcentrated),
          row("All markets scored", all),
        ],
      };
    },
    note: () => "The score is 10,000 when one vendor holds all the value, and 2,500 when four vendors hold equal parts. Some kinds of work have few qualified suppliers.",
    read: (v) => ({ label: "Contracts read", on: v.captured_on }),
    sources: [["Checkbook NYC", "https://www.checkbooknyc.com/"]],
    measures: "This groups City contracts into markets, each one agency's contracts for one type of work, and scores how the value is split among vendors. The score takes each vendor's percentage share of the value, multiplies it by itself, and adds up the results. Economists call it the Herfindahl-Hirschman Index, or HHI. This also counts how often vendors come back: how many have another contract the next year, and how much value goes to vendors with no earlier contract in these records. Contracts with public bodies are set aside.",
    figures: (f) => {
      const { thresholds: t, after_the_baseline_year: later, vendors_at_many_agencies: many } = f;
      const narrow = f.agency_and_expense_category_markets;
      return [
        ["Contracts counted", `${whole(f.contracts_measured)}, worth ${dollars(f.measured_current_usd)}`],
        ["Contracts with public bodies, set aside", whole(f.public_body_contracts_set_aside)],
        [`Markets with fewer than ${whole(t.min_market_contracts)} contracts, not scored`, whole(f.agency_and_industry_markets.total - f.agency_and_industry_markets.with_enough_contracts)],
        ["Highly concentrated markets when the work is split into narrower spending categories", of(narrow.by_concentration.highly_concentrated, narrow.with_enough_contracts)],
        ["Vendors", whole(f.vendors)],
        [`Vendors with a contract in ${whole(t.long_run_fiscal_years)} or more fiscal years in a row`, whole(f.vendors_with_a_long_run_of_years)],
        [`Vendors with contracts at ${whole(t.many_agencies)} or more agencies`, `${whole(many.vendors)}, with ${percent(many.share_of_measured_value)} of the value`],
        ["Vendors with another contract the next year, on average", percent(later.returning_vendor_rate)],
        [`Value that went to first-time vendors after fiscal year ${later.baseline_fiscal_year}`, percent(later.first_time_vendor_value_share)],
      ];
    },
    limits: (f) => [
      "That any vendor was kept out or given an unfair advantage. Some work, such as bridge engineering or licensed care, has few qualified suppliers.",
      "How many firms competed. Checkbook NYC lists the contracts that were awarded, and not who else made an offer.",
      "That two vendor names have different owners. Each printed name is counted on its own.",
      `That a first-time vendor is new to the City. These records start in fiscal year ${f.after_the_baseline_year.baseline_fiscal_year}, and an earlier contract would not be seen.`,
      "Anything about money paid. Dollars here are the current amounts printed on the contracts, and an agreement and an order placed under it can both be counted.",
    ],
    dated: (v) => `Contracts registered from fiscal year ${v.fiscal_years.first} on, as listed on ${longDate(v.captured_on)}. Counts of vendors, and of how often they return, stop at fiscal year ${v.fiscal_years.last}.`,
    more: (f, d) => {
      const { listed } = d.vendors_with_the_most_value_among_those_at_many_agencies;
      return {
        summary: "Vendors at many agencies",
        caption: `The ${whole(listed.length)} vendors with the most contract value among those at ${whole(f.thresholds.many_agencies)} or more agencies`,
        head: ["Vendor, as printed", "Agencies", "Contracts", "Contract value"],
        rows: listed.map((row) => [row.vendor, whole(row.agencies), whole(row.contracts), dollars(row.current_usd)]),
      };
    },
  },
  {
    id: "lobbying_and_awards",
    anchor: "lobbying-and-awards",
    status: CANDIDATE,
    // A shared name is set apart on every page, so the title counts only the
    // accepted and candidate matches and the answer says how many were set apart.
    title: (f) => {
      const matched = f.client_and_agency_pairs.with_an_award_by_that_agency.by_status;
      const kept = statusCount(matched, "accepted", "pairs", "client and agency pairs") + statusCount(matched, "candidate", "pairs", "client and agency pairs");
      return `In ${whole(kept)} cases a lobbying client has the same name as a vendor of the agency it lobbied`;
    },
    answer: (f) => {
      const matched = f.client_and_agency_pairs.with_an_award_by_that_agency.by_status;
      const pairs = (status) => whole(statusCount(matched, status, "pairs", "client and agency pairs"));
      return `Among ${whole(f.contract_awards_read)} contract awards in one release, a lobbying client's name matches a vendor that the lobbied agency gave an award in ${pairs("accepted")} accepted cases and ${pairs("candidate")} candidate ones. In ${pairs("homonym")} more the name belongs to more than one company, and those are set apart.`;
    },
    table: (f) => {
      const matched = f.client_and_agency_pairs.with_an_award_by_that_agency;
      const row = (status) => {
        const pairs = statusCount(matched.by_status, status, "pairs", "client and agency pairs");
        return [STATUS_LABELS[status], count(pairs), share(pairs, matched.total)];
      };
      return {
        caption: "Pairs with a matching name, by how far the match is confirmed",
        status: CANDIDATE,
        head: ["Label", "Pairs", "Share"],
        rows: [row("accepted"), row("candidate"), row("homonym"), ["All pairs with a matching name", count(matched.total), share(matched.total, matched.total)]],
      };
    },
    note: (f) => `In ${of(f.client_and_agency_pairs.with_an_award_on_or_after_first_lobbying.total, f.client_and_agency_pairs.with_an_award_by_that_agency.total)} pairs, whatever the label, an award is dated on or after the first lobbying report. The order of the dates does not show that lobbying led to the award.`,
    read: (v) => ({ label: "Contract awards read", on: v.contract_release_observed_on }),
    sources: [
      ["Lobbying reports, City Clerk, NYC Open Data", "https://data.cityofnewyork.us/d/fmf3-knd8"],
      ["Contracts, PASSPort Public", "https://a0333-passportpublic.nyc.gov/contracts.html"],
      ["Contracts, Checkbook NYC", "https://www.checkbooknyc.com/"],
      ["Citywide Payroll, NYC Open Data", "https://data.cityofnewyork.us/d/k397-673e"],
      ["Doing Business Database, NYC Open Data", "https://data.cityofnewyork.us/d/72mk-a8z7"],
      ["Active corporations, New York State", "https://data.ny.gov/d/n9v6-gdp6"],
    ],
    measures: "Lobbyists report to the City Clerk whom they work for and which agencies they contact. This compares the names of those clients, in reports from 2021 to 2026, with the names of vendors on City contract awards (new contracts, renewals and amendments), and counts the pairs where the agency that was lobbied also made an award. It also compares the names of senior and purchasing staff who left the City payroll with three public lists: people named in Doing Business filings, officers of companies on the State's register, and registered lobbyists. These lists share no identification number, so every match rests on a name. This page names no client, company or person.",
    figures: (f) => {
      const { lobbying_clients: clients, client_and_agency_pairs: pairs, former_official_names_on_other_lists: names } = f;
      const byStatus = (rows, key, label) => ["accepted", "candidate", "contradicted", "homonym"].map((status) => [
        `${label}, ${STATUS_LABELS[status].toLowerCase()}`, whole(statusCount(rows, status, key, label)), status,
      ]);
      return [
        ["Lobbying reports read", whole(f.lobbying_reports)],
        ["Reports that name an agency", whole(f.reports_naming_an_agency)],
        ["Contract awards read", whole(f.contract_awards_read)],
        ["Lobbying clients", whole(clients.total)],
        ...byStatus(clients.by_status, "clients", "Clients whose name matches a vendor"),
        ["Clients with no vendor of that name", whole(clients.without_a_vendor_of_that_name)],
        ["Pairs of a client and an agency it lobbied", whole(pairs.lobbied)],
        ["Pairs with an award on or after the first lobbying report, whatever the label", whole(pairs.with_an_award_on_or_after_first_lobbying.total)],
        ...byStatus(names.by_status, "matches", "Names of former City staff found on another list"),
      ];
    },
    limits: [
      "That lobbying led to an award. A lobbying report and a later award by the same agency can be unrelated.",
      "That a client and a vendor of the same name are the same organization, or that two records of one name are the same person. No shared number confirms any match, whatever its label.",
      "That a former City employee broke a rule. The Conflicts of Interest Board decides that, on facts these lists do not hold.",
      "That a client with no match has no City contract. This reads the awards in one published set of contracts, and that set is not every City contract.",
      "That the agency lobbied was asked about a contract. Reports also name the Mayor's office, boards and the City Council, and the subject can be a law or a budget.",
    ],
    dated: (v) => `Payroll through fiscal year ${v.payroll_through_fiscal_year}.`,
  },
  {
    id: "nonprofit_funding_dependence",
    anchor: "nonprofit-government-grants",
    title: (f) => `${of(f.government_grants.over_80_percent_of_revenue, f.government_grants.organizations_measured)} nonprofit vendors get over 80% of their revenue from government grants`,
    answer: (f) => {
      const grants = f.government_grants;
      return `${of(grants.over_80_percent_of_revenue, grants.organizations_measured)} nonprofit City vendors whose tax returns list government grants separately get more than 80% of their revenue from those grants, and ${whole(grants.over_95_percent_of_revenue)} of them get more than 95%.`;
    },
    table: (f) => {
      const { organizations_measured: all, by_share_of_revenue: bands } = f.government_grants;
      const row = (label, value) => [label, count(value), share(value, all)];
      return {
        caption: "Nonprofit vendors by the part of their revenue that is government grants",
        head: ["Government grants", "Nonprofits", "Share"],
        rows: [
          row("None reported", bands.none),
          row("Up to 50% of revenue", bands.up_to_50),
          row("Over 50%, up to 80%", bands.over_50_to_80),
          row("Over 80%, up to 95%", bands.over_80_to_95),
          row("Over 95%", bands.over_95),
          row("All with grants listed apart", all),
        ],
      };
    },
    note: (f) => `The grants are federal, State and local together, and the City's part is not shown. Across all ${whole(f.government_grants.organizations_measured)} nonprofits, grants are ${percent(f.government_grants.pooled_share_of_revenue)} of revenue.`,
    read: (v) => ({ label: "Tax returns read", on: v.returns_retrieved_on }),
    sources: [
      ["Nonprofit tax returns (Form 990), IRS", "https://www.irs.gov/charities-non-profits/form-990-series-downloads"],
      ["Tax-exempt organizations, IRS", "https://www.irs.gov/charities-non-profits/exempt-organizations-business-master-file-extract-eo-bmf"],
    ],
    measures: "Most larger nonprofits file a yearly tax return, Form 990, that the public can read. It lists government grants on a line of their own. This finds City vendors on the IRS list of nonprofits, reads each one's latest return, and divides government grants by total revenue. It also adds up management and fundraising costs and divides them by total spending. This page names no organization.",
    figures: (f) => {
      const confirmed = f.vendors_with_a_confirmed_irs_record;
      const accepted = requireStatus(confirmed, "accepted", "nonprofit vendors tied to an IRS record");
      return [
        ["City vendor names compared with the IRS list", whole(f.vendor_names)],
        ["Vendors matched to an IRS record", whole(confirmed.vendors), accepted],
        ["Nonprofits with a return read", whole(f.organizations_with_a_return_read)],
        ["Nonprofits whose return lists government grants apart", whole(f.government_grants.organizations_measured)],
        ["Nonprofits with management and fundraising costs measured", whole(f.overhead.organizations_measured)],
        ["Management and fundraising as a share of spending, at the median", percent(f.overhead.median_share_of_expenses)],
        ["Management and fundraising as a share of all their spending together", percent(f.overhead.pooled_share_of_expenses)],
      ];
    },
    limits: (f, d) => [
      "That the grants came from the City. The tax return adds federal, State and local grants into one line.",
      "That a nonprofit with a small grant share does not rely on government. Payments under a government contract, and Medicaid, can be reported as fees for services and are not in the grant line.",
      `Every nonprofit the City pays. ${whole(d.population.confirmed_vendors_without_a_return)} matched vendors had no return in the year read, and vendors with no confirmed match are not counted.`,
      "That high management or fundraising costs are waste. Nonprofits divide shared costs in different ways, and a building campaign can raise fundraising costs.",
      `That a return which reports no grants means there were none. A blank grants line is counted as none, and ${whole(d.government_grants.blank_grants_line_read_as_zero)} of the returns left it blank.`,
      "How things changed over time. Each nonprofit is read from one return.",
    ],
    dated: (v) => `Returns in the IRS list for ${v.irs_index_year}.`,
    more: (f, d) => {
      const bands = d.overhead.by_share_of_expenses;
      return {
        summary: "Management and fundraising costs",
        caption: `Nonprofits with revenue of ${dollars(d.overhead.revenue_floor_usd)} or more, by management and fundraising as a share of spending`,
        head: ["Share of spending", "Nonprofits"],
        rows: [
          ["Under 15%", whole(bands.under_15pct)],
          ["15% to 25%", whole(bands["15_to_25pct"])],
          ["25% to 35%", whole(bands["25_to_35pct"])],
          ["Over 35%", whole(bands.over_35pct)],
        ],
      };
    },
  },
  {
    id: "change_order_escalation",
    anchor: "registered-value-growth",
    title: (f) => `${whole(f.standard_prime_contracts_that_grew)} standard prime contracts grew in registered value`,
    answer: (f) => `The registered maximum grew for ${of(f.standard_prime_contracts_that_grew, f.standard_prime_contracts)} standard prime contracts. Checkbook NYC lists ${whole(f.contracts)} registered expense contracts in the same years.`,
    table: (f, d) => ({
      caption: "Original registered maximum against the current one, by kind of contract",
      head: ["Kind of contract", "Contracts", "Registered value grew", "Original maximum", "Current maximum"],
      rows: d.by_contract_class.map((row) => [
        row.contract_type,
        count(row.contracts),
        count(row.contracts_grew),
        cell(dollars(row.original_usd), row.original_usd),
        cell(dollars(row.current_usd), row.current_usd),
      ]),
    }),
    note: () => "A master-agreement pool and the orders placed under it can describe the same dollars, so this page does not add the rows into one total.",
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
    sources: [["Checkbook NYC", "https://www.checkbooknyc.com/"]],
    measures: "Checkbook NYC prints an original maximum and a current maximum for each registered expense contract. This counts how many of those maximums grew, and keeps standard prime contracts, master-agreement pools, the orders under those pools, and public or intergovernmental contracts in separate rows.",
    figures: (f) => [
      ["Registered expense contracts", whole(f.contracts)],
      ["Standard prime contracts", whole(f.standard_prime_contracts)],
      ["Standard prime contracts whose registered maximum grew", whole(f.standard_prime_contracts_that_grew)],
    ],
    limits: [
      "That an increase was improper, or that the City paid the higher amount. The figures are registered maximums, not payments.",
      "When the maximum changed, or how many amendments a contract had. Only the original and current amounts are compared.",
    ],
    dated: (v) => `Contracts from fiscal years ${v.fiscal_years.first} to ${v.fiscal_years.last}.`,
  },
  {
    id: "payment_fairness",
    anchor: "days-to-first-payment",
    title: (f) => `The median time from registration to first payment was ${whole(f.median_days)} days`,
    answer: (f) => `Among ${whole(f.contracts)} initial contracts registered and paid in one fiscal year, the median time from registration to the first payment was ${whole(f.median_days)} days. For ${whole(f.over_90_days)} of them it took more than 90 days.`,
    table: (f, d) => ({
      caption: "Days from registration to the first payment. The two groupings count the same contracts",
      head: ["Grouping", "Group", "Contracts", "Median days", "Nine in ten were paid within"],
      rows: d.by_group.map((row) => [
        row.classification,
        row.group,
        count(row.contracts),
        count(row.median_days),
        cell(`${days(row.p90_days)} days`, row.p90_days),
      ]),
    }),
    note: (f) => `${whole(f.over_90_days)} of the ${whole(f.contracts)} contracts took more than 90 days. Amended versions, earlier registrations and contracts with no payment in the year are not in this count.`,
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
    sources: [
      ["Checkbook NYC", "https://www.checkbooknyc.com/"],
      ["IRS Exempt Organizations Business Master File", "https://www.irs.gov/charities-non-profits/exempt-organizations-business-master-file-extract-eo-bmf"],
    ],
    measures: "This counts days from the day a contract was registered to the first positive payment Checkbook NYC shows for it. It covers initial contract versions that were both registered and paid in one fiscal year. The same contracts are grouped once by M/WBE category and once by whether a nonprofit record was confirmed.",
    figures: (f) => [
      ["Initial contracts registered and paid", whole(f.contracts)],
      ["Median days to the first payment", whole(f.median_days)],
      ["More than 90 days to the first payment", whole(f.over_90_days)],
    ],
    limits: [
      "That a payment was legally late. The count starts at registration, not at the day an invoice arrived, and it does not apply a prompt-payment rule.",
      "When a subcontractor was paid. These are payments to the prime contractor.",
      "That a vendor with no confirmed nonprofit record is a for-profit firm. Some nonprofits are in the unmatched group.",
    ],
    dated: (v) => `Fiscal year ${v.fiscal_year}.`,
  },
  {
    id: "solicitation_lifecycle",
    anchor: "solicitations-without-a-resolution",
    title: (f) => `${whole(f.city_agencies_without_disposition)} City agency solicitations have no recorded resolution`,
    answer: (f) => `Among ${whole(f.closed_eligible_city_agencies)} City agency solicitations at least ${whole(f.min_disposition_age_days)} days past their due date, ${whole(f.city_agencies_without_disposition)} had no award notice, cancellation notice or registered contract in the records read. Another ${whole(f.closed_eligible_other_procurement_law)} solicitations are under other procurement law and are counted apart.`,
    table: (f, d) => ({
      caption: "Ten agencies named in this count. Other agencies are in the citywide totals and not in this table",
      head: ["Agency", "Eligible solicitations", "With a recorded resolution", "With none"],
      rows: d.top_agencies.map((row) => [
        row.agency,
        count(row.closed_eligible),
        count(row.with_disposition),
        count(row.without_disposition),
      ]),
    }),
    note: (f) => `${whole(f.closed_eligible_total)} solicitations were far enough past their due date to be counted, including ${whole(f.closed_eligible_other_procurement_law)} under other procurement law.`,
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
    sources: [
      ["City Record Online, NYC Open Data", "https://data.cityofnewyork.us/d/dg92-zbpx"],
      ["Checkbook NYC", "https://www.checkbooknyc.com/"],
    ],
    measures: "A solicitation is counted as resolved when the records show an award notice, a cancellation notice or a registered contract. This counts City agency solicitations that were at least 180 days past their due date and had none of those. Solicitations under other procurement law are a separate total.",
    figures: (f) => [
      ["Solicitations at least 180 days past due", whole(f.closed_eligible_total)],
      ["Of those, from City agencies", whole(f.closed_eligible_city_agencies)],
      ["City agency solicitations with a recorded resolution", whole(f.city_agencies_with_disposition)],
      ["City agency solicitations with none", whole(f.city_agencies_without_disposition)],
      ["Under other procurement law", whole(f.closed_eligible_other_procurement_law)],
    ],
    limits: [
      "That a solicitation was abandoned or awarded in secret. A resolution can sit in the City's purchasing system, or under a different procurement number, and never appear in these records.",
      "Every older solicitation against a registered contract. Registrations used here begin on July 2, 2024, so earlier solicitations were checked mainly against City Record notices.",
      "Every agency. The table names ten agencies. The other agencies are only in the citywide totals.",
    ],
    dated: (v) => `City Record notices through ${longDate(v.snapshot_date)}.`,
  },
  {
    id: "procurement_plan_execution",
    anchor: "planned-procurements",
    title: (f) => `${whole(f.unmatched_planned)} procurement plan rows match no solicitation or award`,
    answer: (f) => `Of ${whole(f.plans)} procurement plan rows, ${whole(f.matched_same_method)} matched a solicitation or award that used the planned method and ${whole(f.matched_method_pivoted)} matched one that used a different method. ${whole(f.unmatched_planned)} had no match, including ${whole(f.unmatched_planned_open_fy)} in a fiscal year that was still open.`,
    table: (f, d) => ({
      caption: "Plan rows by fiscal year. A competitive row is one the plan marked for competition",
      head: ["Fiscal year", "Still open", "Plan rows", "Competitive rows", "Matched the planned method", "Moved to a non-competitive method", "Moved to another method", "No match"],
      rows: d.by_fiscal_year.map((row) => [
        String(row.fiscal_year),
        row.fiscal_year_closed ? "No" : "Yes",
        count(row.plan_rows),
        count(row.planned_competitive_rows),
        count(row.competitive_matched_same_method),
        count(row.competitive_pivoted_to_noncompetitive),
        count(row.competitive_pivoted_to_other),
        count(row.competitive_unmatched_closed + row.competitive_unmatched_open),
      ]),
    }),
    note: (f) => `${whole(f.unmatched_planned_closed_fy)} unmatched rows are in a fiscal year that had already closed, and ${whole(f.unmatched_planned_open_fy)} are in one that was still open. Fiscal year 2025 contributes only a handful of rows.`,
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
    sources: [
      ["Mayor's Office of Contract Services", "https://www.nyc.gov/site/mocs/index.page"],
      ["City Record Online, NYC Open Data", "https://data.cityofnewyork.us/d/dg92-zbpx"],
      ["Checkbook NYC", "https://www.checkbooknyc.com/"],
    ],
    measures: "Each year, agencies publish rows describing procurements they plan to make, including the method they expect to use. This compares those rows with City Record notices and Checkbook NYC registrations. A row counts as matched when a solicitation or award lines up with it, either with the planned method or with a different one.",
    figures: (f) => [
      ["Plan rows", whole(f.plans)],
      ["Matched with the planned method", whole(f.matched_same_method)],
      ["Matched with a different method", whole(f.matched_method_pivoted)],
      ["No match", whole(f.unmatched_planned)],
      ["No match, fiscal year already closed", whole(f.unmatched_planned_closed_fy)],
      ["No match, fiscal year still open", whole(f.unmatched_planned_open_fy)],
    ],
    limits: [
      "That an unmatched plan was dropped or that an agency broke a rule. The purchase can move to another year, fold into another contract, or appear under a different description.",
      "A full set of fiscal year 2025 plans. Only a few rows from that year were in the files read.",
      "That a fiscal year still open should already show a match. Work planned for that year may not have started.",
    ],
    dated: (v) => `Plans compared as of ${longDate(v.as_of)}.`,
  },
  {
    id: "contract_closeout",
    anchor: "payments-after-the-end-date",
    title: (f) => `${whole(f.post_end_payment_contracts)} expired contracts were paid more than ${whole(f.post_end_grace_days)} days after the end date`,
    answer: (f) => `Among ${whole(f.expired_contracts)} expired prime contracts, ${whole(f.post_end_payment_contracts)} had payments in one fiscal year more than ${whole(f.post_end_grace_days)} days after the recorded end date. Those payments come to ${dollars(f.post_end_paid_usd)}.`,
    table: (f, d) => ({
      caption: "Four agencies named in this count. Other agencies are in the citywide totals and not in this table",
      head: ["Agency", "Expired contracts", "Paid after the end date", "Paid after the end date, dollars", "Registered amount not shown as spent"],
      rows: d.top_agencies.map((row) => [
        row.agency,
        count(row.expired_contracts),
        count(row.post_end_payment_contracts),
        cell(dollars(row.post_end_paid_usd), row.post_end_paid_usd),
        cell(dollars(row.unspent_usd), row.unspent_usd),
      ]),
    }),
    note: (f) => `The comparison starts from ${whole(f.prime_contracts)} prime contracts. Master-agreement pools and contracts of $100 or less are left out of the expired group.`,
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
    sources: [["Checkbook NYC", "https://www.checkbooknyc.com/"]],
    measures: "This takes prime expense contracts whose recorded end date was already past, then counts how many of them had at least $100 in payments issued more than 180 days after that date. The payment count is for one fiscal year. The registered amount not shown as spent is the current registered maximum minus payments recorded against the contract.",
    figures: (f) => [
      ["Prime contracts", whole(f.prime_contracts)],
      ["Expired prime contracts in the comparison", whole(f.expired_contracts)],
      [`Paid more than ${whole(f.post_end_grace_days)} days after the end date`, whole(f.post_end_payment_contracts)],
      ["Dollars paid after that wait", dollars(f.post_end_paid_usd)],
    ],
    limits: [
      "That a contract was left unclosed, or that a payment was unauthorized. A final invoice, retainage or an extension can explain a payment after the recorded end date.",
      "Every agency. The table names four agencies. The other agencies are only in the citywide totals.",
      "Payments in other fiscal years. The payment count covers one fiscal year.",
    ],
    dated: (v) => `Contracts from fiscal years ${v.fiscal_years.first} to ${v.fiscal_years.last}. End dates are read as of ${longDate(v.as_of)}. Payments are from fiscal year ${v.spending_fiscal_year}.`,
  },
  {
    id: "amendment_velocity",
    anchor: "large-registered-increases",
    title: (f) => `${whole(f.contracts_with_large_increases)} prime contracts had a large increase in registered value`,
    answer: (f) => `Of ${whole(f.contracts_compared)} prime contracts compared, ${whole(f.contracts_with_increases)} rose in registered value, including ${whole(f.contracts_with_large_increases)} with a large increase. The increases come to ${dollars(f.positive_increases_usd)}.`,
    table: (f, d) => ({
      caption: "Registered increases by the award method printed on the contract",
      head: ["Award method", "Contracts", "Registered value rose", "Dollars added"],
      rows: d.by_award_method.map((row) => [
        row.award_method,
        count(row.contracts),
        count(row.contracts_with_increases),
        cell(dollars(row.positive_increases_usd), row.positive_increases_usd),
      ]),
    }),
    note: (f) => `The comparison leaves out master-agreement pools and nominal registrations. It starts from ${whole(f.prime_contracts)} prime contracts.`,
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
    sources: [["Checkbook NYC", "https://www.checkbooknyc.com/"]],
    measures: "This compares the original registered amount with the latest one. An increase counts as large when the amount at least doubled and the original was $100,000 or more, or when the amount rose by at least $5,000,000. The two award-method groups are the ones printed in the source.",
    figures: (f) => [
      ["Prime contracts", whole(f.prime_contracts)],
      ["Contracts compared", whole(f.contracts_compared)],
      ["Registered value rose", whole(f.contracts_with_increases)],
      ["Large increase", whole(f.contracts_with_large_increases)],
      ["Dollars added where the value rose", dollars(f.positive_increases_usd)],
    ],
    limits: [
      "How soon after registration the amount changed, or how many amendments the contract had. Only the original and latest amounts are compared.",
      "That an increase was improper. A larger registered maximum can be new work the City added.",
    ],
    dated: (v) => `Contracts from fiscal years ${v.fiscal_years.first} to ${v.fiscal_years.last}.`,
  },
  {
    id: "prequalified_pools",
    anchor: "prequalified-list-awards",
    title: (f) => `${whole(f.prequalified_list_contracts)} contracts were awarded from prequalified lists`,
    answer: (f) => `${whole(f.prequalified_list_contracts)} of ${whole(f.prime_contracts)} registered prime expense contracts were awarded from prequalified lists, with an original registered value of ${dollars(f.prequalified_list_original_usd)}. Of ${whole(f.groups_assessed_for_concentration)} agency and industry groups with at least five such contracts, ${whole(f.groups_highly_concentrated_by_value)} had one recipient's share of that value above the share the count flags.`,
    table: (f, d) => ({
      caption: "Five agency and industry groups named in this count. A group can cover more than one list. No vendor is named",
      head: ["Agency", "Industry", "Contracts", "Recipients", "Original registered value", "One recipient's share"],
      rows: d.top_agency_industry_groups.map((row) => [
        row.agency,
        row.industry,
        count(row.contracts),
        count(row.distinct_winners),
        cell(dollars(row.original_usd), row.original_usd),
        cell(percent(row.largest_winner_share_of_positive_original_value), row.largest_winner_share_of_positive_original_value),
      ]),
    }),
    note: (f) => `There are ${whole(f.agency_industry_groups)} agency and industry groups in all. The share uses only positive original amounts, and a group is assessed when it has at least five contracts.`,
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
    sources: [["Checkbook NYC", "https://www.checkbooknyc.com/"]],
    measures: "Some awards are made from a list of vendors the City has already found qualified. This counts registered prime expense contracts awarded that way, then groups them by agency and industry. The share is the part of the group's positive original value held by the single recipient who holds the most. The page does not print that recipient's name.",
    figures: (f) => [
      ["Prime expense contracts", whole(f.prime_contracts)],
      ["Awarded from a prequalified list", whole(f.prequalified_list_contracts)],
      ["Original registered value of those awards", dollars(f.prequalified_list_original_usd)],
      ["Agency and industry groups", whole(f.agency_industry_groups)],
      ["Groups with at least five contracts", whole(f.groups_assessed_for_concentration)],
      ["Groups whose one-recipient share is past the flag in this count", whole(f.groups_highly_concentrated_by_value)],
    ],
    limits: [
      "Who was eligible for a list, invited, turned away or bid and lost. The count is of awards, not of the list itself.",
      "That an award was improper because one recipient holds a large share of the value.",
      "Every group. The table names five. The other groups are only in the citywide totals.",
    ],
    dated: (v) => `Contracts from fiscal year ${v.fiscal_years.first} through the available part of fiscal year ${v.fiscal_years.last}.`,
  },
  {
    id: "tech_consulting",
    anchor: "technology-and-consulting",
    title: (f) => `${whole(f.technology_contracts)} technology contracts and ${whole(f.consulting_contracts)} consulting contracts`,
    answer: (f) => `Of ${whole(f.prime_contracts)} registered prime expense contracts, ${whole(f.technology_contracts)} were for technology and ${whole(f.consulting_contracts)} were for consulting. The two categories can overlap. ${whole(f.repeat_consulting_agency_vendor_pairs)} agency and vendor pairs had repeat consulting work, and this page names none of them.`,
    table: (f, d) => ({
      caption: "Registered amounts by kind of contract. Technology and consulting can describe the same contract",
      head: ["Kind of contract", "Technology contracts", "Technology, current registered amount", "Consulting contracts", "Consulting, current registered amount"],
      rows: d.by_contract_type.map((row) => [
        row.contract_type,
        count(row.technology_contracts),
        cell(dollars(row.technology_current_usd), row.technology_current_usd),
        count(row.consulting_contracts),
        cell(dollars(row.consulting_current_usd), row.consulting_current_usd),
      ]),
    }),
    note: (f) => `The technology contracts have a current registered amount of ${dollars(f.technology_current_usd)}. Repeat consulting leaves out public entities and utilities, and counts a pair only when it has at least four consulting contracts across at least four fiscal years.`,
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
    sources: [["Checkbook NYC", "https://www.checkbooknyc.com/"]],
    measures: "Checkbook NYC marks some prime expense contracts as technology and some as consulting. A contract can be both. This counts each category and shows the current registered amount by the kind of contract. Repeat consulting is a count of agency and vendor pairs, not a list of names.",
    figures: (f) => [
      ["Prime expense contracts", whole(f.prime_contracts)],
      ["Technology", whole(f.technology_contracts)],
      ["Technology, current registered amount", dollars(f.technology_current_usd)],
      ["Consulting", whole(f.consulting_contracts)],
      ["Agency and vendor pairs with repeat consulting", whole(f.repeat_consulting_agency_vendor_pairs)],
    ],
    limits: [
      "How much the City paid. These are registered amounts.",
      "That an agency could not switch vendors, or that the work was duplicative. A pair with several contracts is only a count.",
      "Any vendor's name. The repeat count does not list the pairs.",
    ],
    dated: (v) => `Contracts from fiscal years ${v.fiscal_years.first} to ${v.fiscal_years.last}.`,
  },
  {
    id: "noncomp_justifications",
    anchor: "emergency-contract-length",
    title: (f) => `${whole(f.longer_than_90_days)} emergency contracts list a term over ${whole(f.max_emergency_days)} days`,
    answer: (f) => `Checkbook NYC lists ${whole(f.emergency_contracts)} emergency contracts outside master agreements, delivery order pools and listed public bodies. Their current registered value is ${dollars(f.emergency_current_usd)}. Across the groups below, ${whole(f.longer_than_90_days)} contracts list a term over ${whole(f.max_emergency_days)} days, with a current registered value of ${dollars(f.longer_than_90_days_current_usd)}.`,
    table: (f, d) => ({
      caption: `Emergency contracts with a listed term over ${whole(f.max_emergency_days)} days, by contract group`,
      head: ["Contract group", "Contracts", "Current registered value"],
      rows: d.by_stratum.map((row) => [
        row.stratum,
        count(row.contracts),
        cell(dollars(row.current_usd), row.current_usd),
      ]),
    }),
    note: () => "The table shows the groups separately, including public bodies and utilities. Registered value is the amount on the contract record.",
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
    sources: [["Checkbook NYC", "https://www.checkbooknyc.com/"]],
    measures: "This counts prime contracts marked as emergency awards in Checkbook NYC. The term runs from the start date to the end date on the record.",
    figures: (f) => [
      ["Emergency contracts outside pools and listed public bodies", whole(f.emergency_contracts)],
      ["Current registered value of those contracts", dollars(f.emergency_current_usd)],
      [`Contracts with a listed term over ${whole(f.max_emergency_days)} days, across all groups`, whole(f.longer_than_90_days)],
      ["Current registered value of those longer contracts", dollars(f.longer_than_90_days_current_usd)],
    ],
    limits: [
      "How long work actually lasted or whether the dates are correct. An unusually long term can come from a mistake in a date.",
      "Why the City used an emergency contract or whether it approved an extension. Those facts come from the award and extension records.",
    ],
    dated: (v) => `Contracts from fiscal years ${v.fiscal_years.first} to ${v.fiscal_years.last}, as of ${longDate(v.as_of)}.`,
  },
  {
    id: "subcontract_equity",
    anchor: "mwbe-payment-share",
    title: (f) => `${percent(f.mwbe_share_of_positive_dollars)} of positive payment dollars were in M/WBE categories`,
    answer: (f, d, v) => `In fiscal year ${v.spending_fiscal_year}, Checkbook NYC lists ${dollars(f.positive_payment_usd)} in positive payments. Of that, ${dollars(f.mwbe_payment_usd)} was on lines with a minority- or women-owned business (M/WBE) label.`,
    table: (f, d) => ({
      caption: "Positive payment dollars by recipient category",
      head: ["Category on the payment record", "Positive payment dollars"],
      rows: d.by_printed_category.map((row) => [row.group, cell(dollars(row.positive_usd), row.positive_usd)]),
    }),
    note: () => 'The M/WBE group leaves out lines marked "Individuals and Others" or "N/A".',
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
    sources: [["Checkbook NYC", "https://www.checkbooknyc.com/"]],
    measures: "This adds up payment lines above zero. It uses the M/WBE label on each payment line. The share divides dollars with that label by all positive payment dollars in the fiscal year.",
    figures: (f) => [
      ["Payment lines above zero", whole(f.positive_payment_lines)],
      ["Payment lines above zero with an M/WBE label", whole(f.mwbe_payment_lines)],
      ["Share of positive payment dollars with an M/WBE label", percent(f.mwbe_share_of_positive_dollars)],
    ],
    limits: [
      "How many different businesses were paid. One business can appear on many lines.",
      "Whether an agency met a goal. Goals can cover different types of work or include subcontracting.",
    ],
    dated: (v) => `Payments from fiscal year ${v.spending_fiscal_year}.`,
  },
  {
    id: "payment_seasonality",
    anchor: "payments-by-month",
    title: (f) => `June accounted for ${percent(f.june_share_of_controllable_dollars)} of payment dollars in this count`,
    answer: (f, d, v) => `In fiscal year ${v.spending_fiscal_year}, Checkbook NYC lists ${dollars(f.controllable_positive_usd)} in positive payments after the exclusions below. June made up ${percent(f.june_share_of_controllable_dollars)} of those dollars and January made up ${percent(f.january_share_of_controllable_dollars)}.`,
    table: (f, d) => ({
      caption: "Positive payments in this count by month, from July through June",
      head: ["Month", "Payment lines", "Positive payment dollars", "Share of dollars"],
      rows: d.by_month.map((row) => [
        monthOf(row.year_month.replace("-", "")),
        count(row.controllable_lines),
        cell(dollars(row.controllable_positive_usd), row.controllable_positive_usd),
        cell(percent(row.share_of_controllable_dollars), row.share_of_controllable_dollars),
      ]),
    }),
    note: () => "Each month's share uses the dollars in this count for the full fiscal year.",
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
    sources: [["Checkbook NYC", "https://www.checkbooknyc.com/"]],
    measures: "The count leaves out debt service, pensions, fringe benefits, payroll and other personal services. It also leaves out payments through agencies that pass money along or transfer it between governments.",
    figures: (f) => [
      ["Payment lines in this count", whole(f.controllable_lines)],
      ["Positive payment dollars in this count", dollars(f.controllable_positive_usd)],
      ["Agencies with at least a quarter of their dollars in June", whole(f.agencies_with_at_least_a_quarter_in_june)],
    ],
    limits: [
      "When the City ordered or received goods or services. This uses the month of payment.",
      "Why a payment fell in a given month. Work milestones and year-end bills can affect when payments are made.",
    ],
    dated: (v) => `Payments from fiscal year ${v.spending_fiscal_year}.`,
  },
  {
    id: "expense_category_forensics",
    anchor: "spending-categories",
    title: (f) => `${percent(f.capital_dollar_share)} of positive payment dollars named a capital project`,
    answer: (f, d, v) => `In fiscal year ${v.spending_fiscal_year}, ${dollars(f.capital_positive_usd)} in positive Checkbook NYC payments named a capital project. Broad categories such as “other” made up ${percent(f.categories_that_do_not_say_what_was_bought_line_share)} of all payment lines and ${percent(f.categories_that_do_not_say_what_was_bought_dollar_share)} of positive payment dollars.`,
    table: (f, d) => ({
      caption: "Two ways to group the same payments, by project and by category wording",
      head: ["Group on the payment record", "Payment lines", "Positive payment dollars"],
      rows: d.by_split.map((row) => [row.group, count(row.lines), cell(dollars(row.positive_usd), row.positive_usd)]),
    }),
    note: () => "A line can name a capital project and still carry a broad category. Use each pair of rows separately.",
    read: (v, reads) => ({ label: "Records read", on: reads.read_on }),
    sources: [["Checkbook NYC", "https://www.checkbooknyc.com/"]],
    measures: "This counts all payment lines and adds up amounts above zero. A line counts toward a capital project when the payment names one. Broad category labels include “other,” “general” and “miscellaneous.”",
    figures: (f) => [
      ["All payment lines", whole(f.spending_lines)],
      ["All positive payment dollars", dollars(f.positive_usd)],
      ["Lines that name a capital project", whole(f.capital_lines)],
      ["Lines with a broad category", whole(f.categories_that_do_not_say_what_was_bought_lines)],
    ],
    limits: [
      "What the City bought when the category is broad. The invoice or contract may give more detail.",
      "The total cost of a capital project. These are payments in one fiscal year.",
    ],
    dated: (v) => `Payments from fiscal year ${v.spending_fiscal_year}.`,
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
    agencyTable: document.indicators[measure.id].agency_rows,
    note: measure.note(figures, detail),
    read: measure.read(vintage, document.indicators[measure.id].source_reads),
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
  const head = table.head.map((text, index) => {
    const help = table.help ? ` aria-describedby="agency-column-${index}"` : "";
    return `<th scope="col"${mark(index)}${help}>${escapeHtml(text)}</th>`;
  }).join("");
  const body = table.rows.map((row) => `<tr>${row.map((value, index) => (index === 0
    ? `<th scope="row">${escapeHtml(cellText(value))}</th>`
    : `<td${mark(index)}>${escapeHtml(cellText(value))}</td>`)).join("")}</tr>`).join("\n");
  return `<div class="oversight-scroll" tabindex="0" role="region" aria-label="${escapeHtml(table.caption)}"><table class="oversight-table"><caption>${escapeHtml(table.caption)}${tag}</caption><thead><tr>${head}</tr></thead><tbody>
${body}
</tbody></table></div>`;
}

const AGENCY_COLUMN_LABELS = {
  agency: "Agency",
  notices: "Notices",
  with_due_date: "With a due date",
  expired_or_same_day: "Due on or before start",
  short_window: "Due in 1–7 days",
  special_case_or_noncompetitive: "Special case or non-competitive",
  short_or_expired_share: "Short or expired share",
  special_case_share: "Special case or non-competitive share",
  dated_registrations: "Dated registrations",
  over_30_days_late: "Over 30 days after start",
  over_90_days_late: "Over 90 days after start",
  over_365_days_late: "Over 365 days after start",
  registered_after_end: "Registered after end",
  june_registrations: "June registrations",
  june_share: "June share",
  small_base: "Share left out",
  contracts: "Contracts",
  noncompetitive_contracts: "Non-competitive contracts",
  trend: "Trend",
  trend_not_judged: "Trend left out",
  contracts_since_baseline: "Contracts after 2015",
  dollars_since_baseline: "Contract value after 2015",
  first_time_vendor_dollar_share: "Share to first-time vendors",
  returning_vendor_rate: "Share of vendors that returned",
  five_year_runs: "Runs of five or more years",
};

function agencyCell(column, value) {
  if (column === "trend") return value === null ? "too few to give a trend" : value.replaceAll("_", " ");
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (column.endsWith("_share") || column === "returning_vendor_rate") {
    return { text: value === null ? "too few to give a share" : percent(value), value };
  }
  if (column === "dollars_since_baseline") {
    const text = String(value).replace(/\B(?=(\d{3})+\.)/g, ",");
    return { text: `$${text}`, value };
  }
  return typeof value === "number" ? { text: whole(value), value } : value;
}

function renderAgencyTable({ columns, fields, rows, notes }) {
  const head = columns.map((column) => AGENCY_COLUMN_LABELS[column]);
  const definitions = columns.map((column, index) => {
    const help = fields[column].replace("City Record snapshot", "City Record files used here");
    return `<dt>${escapeHtml(head[index])}</dt><dd id="agency-column-${index}">${escapeHtml(help)}</dd>`;
  }).join("\n");
  const table = answerTable({
    caption: "Figures by agency",
    head,
    help: true,
    rows: rows.map((row) => row.map((value, index) => agencyCell(columns[index], value))),
  });
  return `<section class="oversight-measure" id="every-agency" aria-labelledby="every-agency-title">
<h2 id="every-agency-title">Every agency</h2>
<details class="oversight-more"><summary>What the columns count</summary>
<dl class="oversight-labels">${definitions}</dl></details>
${table}
<ul>${notes.map((note) => `<li>${escapeHtml(note)}</li>`).join("\n")}</ul>
</section>`;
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
${renderCivicDocumentMast()}
<div class="oversight">`;
}

const PAGE_FOOT = `${renderNodeFooter({ extraClass: "oversight-foot", developerLinks: '<a href="/api.html">API and feeds</a>' })}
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
${item.agencyTable ? `\n${renderAgencyTable(item.agencyTable)}` : ""}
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
#every-agency .oversight-scroll{max-height:28rem;margin-top:1em}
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
<p class="oversight-asof">Figures published ${longDate(document.generated_at)}. Each finding gives the day its records were read.</p>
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
<p id="featured-lead-rule"><strong>How the featured lead on Leads is chosen.</strong> At request time, CityScroll reads <code>data/leads/changes.json</code> and features the lead with the most cases new in the last seven days. Ties go to the lead whose newest case is most recent, then to slug order; if no lead has new cases in seven days, or the change file cannot be read, the page falls back to the lead read most recently. A small committed override file can pin one known lead through an explicit end date, and is ignored automatically after that date. The API route <code>GET /leads/changes</code> runs the exact same rule and prints the reason.</p>
</section>
<section class="oversight-measure" id="use-these-figures" aria-labelledby="use-these-figures-title">
<h2 id="use-these-figures-title">Use these figures</h2>
<p id="agency-tables">See Every agency for <a href="/oversight/short-deadlines/#every-agency">notice deadlines</a>, <a href="/oversight/retroactive-registration/#every-agency">contract registration dates</a>, <a href="/oversight/awards-without-competition/#every-agency">award methods</a> and <a href="/oversight/concentrated-markets/#every-agency">contract value by market</a>.</p>
<p>The same figures, with fuller breakdowns, are open to programs at <a href="https://api.cityscroll.org/procurement/oversight"><code>api.cityscroll.org/procurement/oversight</code></a> and are described in the <a href="/api.html">API and feeds reference</a>. An assistant connected to CityScroll can answer questions about them; see <a class="ask-with-ai-link" href="/use-with-ai/">Ask with AI</a>.</p>
<p>To read the records themselves, start from <a href="/browse/">Browse</a>.</p>
</section>
</main>
${PAGE_FOOT}`;
}

function renderLlmsText(findings, leadsDocument = null) {
  const leadsSection = leadsDocument
    ? (() => {
      const overview = projectLeadsOverview(leadsDocument);
      const leadLines = Object.values(overview.leads).map(
        (lead) => `- [${lead.title}](${lead.page_url}): ${whole(lead.count)} out of ${whole(lead.out_of)} ${lead.out_of_label}.`,
      );
      const remaining = findings.filter((item) => !Object.hasOwn(OVERSIGHT_TO_LEAD_SLUGS, item.slug));
      const extraBlock = remaining.length
        ? `\n\n## Additional contracting counts\n\n${remaining.map((item) => `- [${item.title}](${item.url}): ${item.answer}`).join("\n")}`
        : "";
      return `## Leads

Where the City's published records disagree. Each lead states what was read, how many, the ordinary explanation, and what the count does not show.

Connector tools on https://api.cityscroll.org/mcp:
- \`list_leads\` (GET https://api.cityscroll.org/leads): list published leads and filter by record kinds or mismatch kind.
- \`get_lead\` (GET https://api.cityscroll.org/leads/{slug}): read one lead's breakdown, sources, rule, and limits.
- \`get_case\` (GET https://api.cityscroll.org/leads/{slug}/cases and GET https://api.cityscroll.org/cases/{id}): read published cases behind a lead or one case in full.

- [Leads](https://cityscroll.org/leads/): all published leads and the crossings grid
${leadLines.join("\n")}${extraBlock}`;
    })()
    : `## Findings about City contracting

Each page gives the answer, the table, how it was counted, the date the records were read, the sources and a line to cite.

${findings.map((item) => `- [${item.title}](${item.url}): ${item.answer}`).join("\n")}`;

  return `# CityScroll

> CityScroll reads New York City's published records (City Record notices, contracts, public meetings, rules, land-use projects and civil service exams) and links each fact to its source. It is an unofficial reading aid.

An assistant can search and count the records through the read-only connector at https://api.cityscroll.org/mcp. No account is needed.

${leadsSection}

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

/** One finding's page and table by its address, from a read model that carries it. */
export function oversightFindingPage(document, slug) {
  const item = finding(document, MEASURES.find((measure) => PROCUREMENT_OVERSIGHT_PAGE_SLUGS[measure.id] === slug), projectProcurementOversightIndicator);
  return { html: renderFindingPage(item), table_csv: renderCsv(item.table) };
}

/** The list at /oversight/ and /llms.txt, which state a figure of every finding. */
export function oversightIndexes(document, { project = projectProcurementOversightIndicator, leads = null } = {}) {
  const findings = oversightFindings(document, project);
  return { findings, list: renderOversightList(document, findings), llms: renderLlmsText(findings, leads) };
}

/**
 * Every file the builder owns, by path. `project` is the capability's own
 * projection. A caller may pass another only to show that a figure which has
 * lost its status stops the build.
 */
export function oversightOutputs(document, { project = projectProcurementOversightIndicator, leads = null } = {}) {
  const { findings, list, llms } = oversightIndexes(document, { project, leads });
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
