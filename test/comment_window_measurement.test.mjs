// Table-driven fixture suite for contract comment-window measurement
// (warehouse/lib/comment_windows.mjs). Keeps printed civil-day arithmetic
// strictly independent from per-proposal legal applicability and amount quality.

import test from "node:test";
import assert from "node:assert/strict";
import {
  APPLICABILITY_STATUSES,
  COMMENT_WINDOW_RULES,
  COMMENT_WINDOW_SCHEMA,
  DEFAULT_RULE_VERSION,
  INTERVAL_BANDS,
  civilDayDifference,
  evaluateProposalApplicability,
  measureCommentWindow,
  parseCivilDay,
  parseProposedMaximumCents,
  summarizeCommentWindows,
} from "../warehouse/lib/comment_windows.mjs";

const OFFICIAL_ANCHOR_FIXTURES = [
  {
    key: "20260916002@nyc_charter_326_ppb_2_11_v1",
    ruleVersion: DEFAULT_RULE_VERSION,
    notice: {
      request_id: "20260916002",
      agency_name: "Department of Consumer and Worker Protection",
      section_name: "Public Comment on Contract Awards",
      type_of_notice_description: "Notice",
      start_date: "2026-09-24",
      issue_date: "2026-09-24",
      issue_page: 10,
      issue_url: "https://www.nyc.gov/assets/dcas/downloads/pdf/cityrecord/2026/cityrecord-09-24-26.pdf#page=10",
      pin: "86627L0027001",
      vendor_name: "NYC Kids Rise",
      contract_amount: "$19,875,000",
      notice_text: "This is a notice seeking comments about the proposed contract below. "
        + "E-PIN: 86627L0027001. Comments must be submitted by 10:00 A.M. on Thursday, September 24, 2026 "
        + "to comments@dcwp.nyc.gov.",
    },
    expected: {
      disposition: "measured",
      publication_day: "2026-09-24",
      deadline_day: "2026-09-24",
      local_time: "10:00",
      days: 0,
      band: INTERVAL_BANDS.ZERO,
      epin: "86627L0027001",
      amount_status: "parsed",
      cents: 1_987_500_000,
      applicability: APPLICABILITY_STATUSES.COVERED,
    },
  },
  {
    key: "20260916030@nyc_charter_326_ppb_2_11_v1",
    ruleVersion: DEFAULT_RULE_VERSION,
    notice: {
      request_id: "20260916030",
      agency_name: "Department of Consumer and Worker Protection",
      section_name: "Public Comment on Contract Awards",
      type_of_notice_description: "Notice",
      start_date: "2026-09-25",
      issue_date: "2026-09-25",
      issue_page: 9,
      issue_url: "https://www.nyc.gov/assets/dcas/downloads/pdf/cityrecord/2026/cityrecord-09-25-26.pdf#page=9",
      pin: "86627L0028001",
      vendor_name: "Ariva",
      contract_amount: "$956,250",
      notice_text: "This is a notice seeking comments about the proposed contract below. "
        + "E-PIN: 86627L0028001. Comments must be submitted by 10:00 A.M. on Friday, September 25, 2026 "
        + "to comments@dcwp.nyc.gov.",
    },
    expected: {
      disposition: "measured",
      publication_day: "2026-09-25",
      deadline_day: "2026-09-25",
      local_time: "10:00",
      days: 0,
      band: INTERVAL_BANDS.ZERO,
      epin: "86627L0028001",
      amount_status: "parsed",
      cents: 95_625_000,
      applicability: APPLICABILITY_STATUSES.COVERED,
    },
  },
  {
    key: "20261015016@nyc_charter_326_ppb_2_11_v1",
    ruleVersion: DEFAULT_RULE_VERSION,
    notice: {
      request_id: "20261015016",
      agency_name: "Department of Consumer and Worker Protection",
      section_name: "Public Comment on Contract Awards",
      type_of_notice_description: "Notice",
      start_date: "2026-10-27",
      issue_date: "2026-10-27",
      issue_page: 12,
      issue_url: "https://www.nyc.gov/assets/dcas/downloads/pdf/cityrecord/2026/cityrecord-10-27-26.pdf#page=12",
      pin: "86627L0036001",
      vendor_name: "Consortium for Worker Education",
      contract_amount: "$1,312.500.00",
      notice_text: "This is a notice seeking comments about the proposed contract below. "
        + "E-PIN: 86627L0036001. Comments must be submitted by 10:00 A.M. on Tuesday, October 27, 2026 "
        + "to comments@dcwp.nyc.gov.",
    },
    expected: {
      disposition: "measured",
      publication_day: "2026-10-27",
      deadline_day: "2026-10-27",
      local_time: "10:00",
      days: 0,
      band: INTERVAL_BANDS.ZERO,
      epin: "86627L0036001",
      amount_status: "malformed",
      cents: null,
      applicability: APPLICABILITY_STATUSES.SCOPE_UNDETERMINED,
    },
  },
  {
    key: "20261204021@nyc_charter_326_ppb_2_11_v1",
    ruleVersion: DEFAULT_RULE_VERSION,
    notice: {
      request_id: "20261204021",
      agency_name: "Department of Consumer and Worker Protection",
      section_name: "Public Comment on Contract Awards",
      type_of_notice_description: "Notice",
      start_date: "2026-12-16",
      issue_date: "2026-12-16",
      issue_page: 14,
      issue_url: "https://www.nyc.gov/assets/dcas/downloads/pdf/cityrecord/2026/cityrecord-12-16-26.pdf#page=14",
      pin: "86627L0689001",
      vendor_name: "African Communities Together",
      contract_amount: "$656,250",
      notice_text: "This is a notice seeking comments about the proposed contract below. "
        + "E-PIN: 86627L0689001. Comments must be submitted by 10:00 A.M. on Wednesday, December 16, 2026 "
        + "to comments@dcwp.nyc.gov.",
    },
    expected: {
      disposition: "measured",
      publication_day: "2026-12-16",
      deadline_day: "2026-12-16",
      local_time: "10:00",
      days: 0,
      band: INTERVAL_BANDS.ZERO,
      epin: "86627L0689001",
      amount_status: "parsed",
      cents: 65_625_000,
      applicability: APPLICABILITY_STATUSES.COVERED,
    },
  },
  {
    key: "20261204022@nyc_charter_326_ppb_2_11_v1",
    ruleVersion: DEFAULT_RULE_VERSION,
    notice: {
      request_id: "20261204022",
      agency_name: "Department of Consumer and Worker Protection",
      section_name: "Public Comment on Contract Awards",
      type_of_notice_description: "Notice",
      start_date: "2026-12-16",
      issue_date: "2026-12-16",
      issue_page: 14,
      issue_url: "https://www.nyc.gov/assets/dcas/downloads/pdf/cityrecord/2026/cityrecord-12-16-26.pdf#page=14",
      pin: "86627L00688001", // odd printed identifier preserved verbatim
      vendor_name: "Urban Justice Center",
      contract_amount: "$2,625,000",
      notice_text: "This is a notice seeking comments about the proposed contract below. "
        + "E-PIN: 86627L00688001. Comments must be submitted by 10:00 A.M. on Wednesday, December 16, 2026 "
        + "to comments@dcwp.nyc.gov.",
    },
    expected: {
      disposition: "measured",
      publication_day: "2026-12-16",
      deadline_day: "2026-12-16",
      local_time: "10:00",
      days: 0,
      band: INTERVAL_BANDS.ZERO,
      epin: "86627L00688001",
      amount_status: "parsed",
      cents: 262_500_000,
      applicability: APPLICABILITY_STATUSES.COVERED,
    },
  },
  {
    key: "20261204024@nyc_charter_326_ppb_2_11_v1",
    ruleVersion: DEFAULT_RULE_VERSION,
    notice: {
      request_id: "20261204024",
      agency_name: "Department of Consumer and Worker Protection",
      section_name: "Public Comment on Contract Awards",
      type_of_notice_description: "Notice",
      start_date: "2026-12-16",
      issue_date: "2026-12-16",
      issue_page: 14,
      issue_url: "https://www.nyc.gov/assets/dcas/downloads/pdf/cityrecord/2026/cityrecord-12-16-26.pdf#page=14",
      pin: "86627L0687001",
      vendor_name: "Third Sector New England",
      contract_amount: "$2,625,000",
      notice_text: "This is a notice seeking comments about the proposed contract below. "
        + "E-PIN: 86627L0687001. Comments must be submitted by 10:00 A.M. on Wednesday, December 16, 2026 "
        + "to comments@dcwp.nyc.gov.",
    },
    expected: {
      disposition: "measured",
      publication_day: "2026-12-16",
      deadline_day: "2026-12-16",
      local_time: "10:00",
      days: 0,
      band: INTERVAL_BANDS.ZERO,
      epin: "86627L0687001",
      amount_status: "parsed",
      cents: 262_500_000,
      applicability: APPLICABILITY_STATUSES.COVERED,
    },
  },
  {
    key: "20260714025@nyc_charter_326_ppb_2_11_v1",
    ruleVersion: DEFAULT_RULE_VERSION,
    notice: {
      request_id: "20260714025",
      agency_name: "Department of Consumer and Worker Protection",
      section_name: "Public Comment on Contract Awards",
      type_of_notice_description: "Notice",
      start_date: "2026-07-22",
      issue_date: "2026-07-22",
      notice_text: "This is a notice seeking comments about the proposed tax preparation contracts below. "
        + "Comments must be submitted by 2:00 P.M. on Thursday, July 30, 2026 to comments@dcwp.nyc.gov.",
      proposals: [
        { epin: "86626P0001001", vendor_name: "Tax Prep Partner 1", proposed_maximum: "$400,000" },
        { epin: "86626P0001002", vendor_name: "Tax Prep Partner 2", proposed_maximum: "$350,000" },
        { epin: "86626P0001003", vendor_name: "Tax Prep Partner 3", proposed_maximum: "$300,000" },
        { epin: "86626P0001004", vendor_name: "Tax Prep Partner 4", proposed_maximum: "$250,000" },
        { epin: "86626P0001005", vendor_name: "Tax Prep Partner 5", proposed_maximum: "$200,000" },
        { epin: "86626P0001006", vendor_name: "Tax Prep Partner 6", proposed_maximum: "$150,000" },
        { epin: "86626P0001007", vendor_name: "Tax Prep Partner 7", proposed_maximum: "$125,000" },
      ],
    },
    expected: {
      disposition: "measured",
      publication_day: "2026-07-22",
      deadline_day: "2026-07-30",
      local_time: "14:00",
      days: 8,
      band: INTERVAL_BANDS.SEVEN_OR_MORE,
      proposal_count: 7,
      applicability: APPLICABILITY_STATUSES.COVERED,
    },
  },
  {
    key: "20261216DEP@nyc_charter_326_ppb_2_11_v1",
    ruleVersion: DEFAULT_RULE_VERSION,
    notice: {
      request_id: "20261216DEP",
      agency_name: "Department of Environmental Protection",
      section_name: "Public Comment on Contract Awards",
      type_of_notice_description: "Notice",
      start_date: "2026-12-16",
      issue_date: "2026-12-16",
      issue_page: 14,
      issue_url: "https://www.nyc.gov/assets/dcas/downloads/pdf/cityrecord/2026/cityrecord-12-16-26.pdf#page=14",
      pin: "82627W0030001",
      vendor_name: "ePaul Dynamics",
      contract_amount: "$420,000",
      notice_text: "This is a notice seeking comments about the proposed contract below. "
        + "E-PIN: 82627W0030001. Comments must be submitted by 2:00 P.M. on Wednesday, December 23, 2026 "
        + "to comments@dep.nyc.gov.",
    },
    expected: {
      disposition: "measured",
      publication_day: "2026-12-16",
      deadline_day: "2026-12-23",
      local_time: "14:00",
      days: 7,
      band: INTERVAL_BANDS.SEVEN_OR_MORE,
      epin: "82627W0030001",
      amount_status: "parsed",
      cents: 42_000_000,
      applicability: APPLICABILITY_STATUSES.COVERED,
    },
  },
];

const FIXTURE_TABLE = new Map(
  OFFICIAL_ANCHOR_FIXTURES.map((entry) => [entry.key, entry]),
);

function syntheticNotice(overrides = {}) {
  return {
    request_id: "SYN-20260901001",
    agency_name: "Department of Consumer and Worker Protection",
    section_name: "Public Comment on Contract Awards",
    type_of_notice_description: "Notice",
    start_date: "2026-09-01",
    pin: "86627S0001001",
    vendor_name: "Synthetic Vendor LLC",
    contract_amount: "$250,000",
    notice_text: "This is a notice seeking comments about the proposed contract below. "
      + "Comments must be submitted by 10:00 A.M. on Wednesday, September 2, 2026 to comments@dcwp.nyc.gov.",
    ...overrides,
  };
}

test("A1: matches six zero-day cases, four publication dates, both controls, and exact cent totals", () => {
  const results = [];
  for (const [key, fixture] of FIXTURE_TABLE.entries()) {
    const [requestId, ruleVersion] = key.split("@");
    assert.equal(fixture.notice.request_id, requestId);
    assert.equal(fixture.ruleVersion, ruleVersion);

    const record = measureCommentWindow(fixture.notice, {
      ruleVersion: fixture.ruleVersion,
      observedAt: "2026-12-16T16:00:00Z",
    });
    results.push(record);

    assert.equal(record.schema_version, COMMENT_WINDOW_SCHEMA);
    assert.equal(record.disposition, fixture.expected.disposition);
    assert.equal(record.publication.publication_day, fixture.expected.publication_day);
    assert.equal(record.deadline.day, fixture.expected.deadline_day);
    assert.equal(record.deadline.local_time, fixture.expected.local_time);
    assert.equal(record.interval.days, fixture.expected.days);
    assert.equal(record.interval.band, fixture.expected.band);
    assert.equal(record.no_illegality_finding, true);
    assert.equal(record.inferred_payment, false);

    if (fixture.expected.proposal_count != null) {
      assert.equal(record.proposals.length, fixture.expected.proposal_count);
    } else {
      assert.equal(record.proposals.length, 1);
      assert.equal(record.proposals[0].epin, fixture.expected.epin);
      assert.equal(record.proposals[0].amount.status, fixture.expected.amount_status);
      assert.equal(record.proposals[0].amount.cents, fixture.expected.cents);
      assert.equal(record.proposals[0].amount.amount_basis, "proposed_maximum");
      assert.equal(record.proposals[0].amount.inferred_payment, false);
      assert.equal(record.proposals[0].applicability.status, fixture.expected.applicability);
    }
  }

  const sixZeroDay = results.slice(0, 6);
  const sixSummary = summarizeCommentWindows(sixZeroDay);
  assert.equal(sixSummary.notice_counts.candidates, 6);
  assert.equal(sixSummary.notice_counts.measured, 6);
  assert.equal(sixSummary.notice_counts.by_band.zero, 6);
  assert.equal(sixSummary.notice_counts.short, 6);
  assert.deepEqual(sixSummary.measured_publication_days, [
    "2026-09-24",
    "2026-09-25",
    "2026-10-27",
    "2026-12-16",
  ]);
  // Five usable maxima sum to $26,737,500.00 = 2,673,750,000 cents exactly.
  assert.equal(sixSummary.proposed_maxima.usable_proposal_count, 5);
  assert.equal(sixSummary.proposed_maxima.unresolved_proposal_count, 1);
  assert.equal(sixSummary.proposed_maxima.usable_cents, 2_673_750_000);
  assert.equal(sixSummary.proposed_maxima.amount_basis, "proposed_maximum");
  assert.equal(sixSummary.proposed_maxima.inferred_payment, false);

  // Three December DCWP zero-day notices sum to $5,906,250.00 = 590,625,000 cents exactly.
  const decemberZeroDay = sixZeroDay.filter((item) => item.publication.publication_day === "2026-12-16");
  const decSummary = summarizeCommentWindows(decemberZeroDay);
  assert.equal(decSummary.notice_counts.measured, 3);
  assert.equal(decSummary.proposed_maxima.usable_proposal_count, 3);
  assert.equal(decSummary.proposed_maxima.usable_cents, 590_625_000);

  // Controls: DCWP tax prep (8 days, 7 proposals on 1 notice) and DEP ePaul Dynamics (7 days).
  const controls = results.slice(6);
  assert.equal(controls[0].interval.days, 8);
  assert.equal(controls[0].interval.is_short, false);
  assert.equal(controls[0].proposals.length, 7);
  assert.equal(controls[1].interval.days, 7);
  assert.equal(controls[1].interval.is_short, false);

  // Full summary keeps notice counts (8) distinct from proposal counts (14).
  const fullSummary = summarizeCommentWindows(results);
  assert.equal(fullSummary.notice_counts.candidates, 8);
  assert.equal(fullSummary.notice_counts.measured, 8);
  assert.equal(fullSummary.notice_counts.by_band.zero, 6);
  assert.equal(fullSummary.notice_counts.by_band.seven_or_more, 2);
  assert.equal(fullSummary.proposal_counts.total, 14);
});

test("A1: boundary intervals (0, 1, 6, 7 days), leap day, DST transitions, and invalid dates", () => {
  const cases = [
    { pub: "2026-09-24", due: "2026-09-24", days: 0, band: INTERVAL_BANDS.ZERO, short: true },
    { pub: "2026-09-24", due: "2026-09-25", days: 1, band: INTERVAL_BANDS.ONE_TO_SIX, short: true },
    { pub: "2026-09-24", due: "2026-09-30", days: 6, band: INTERVAL_BANDS.ONE_TO_SIX, short: true },
    { pub: "2026-09-24", due: "2026-10-01", days: 7, band: INTERVAL_BANDS.SEVEN_OR_MORE, short: false },
    // E16: leap day (2024-02-28 -> 2024-03-07 = 8 civil days)
    { pub: "2024-02-28", due: "2024-03-07", days: 8, band: INTERVAL_BANDS.SEVEN_OR_MORE, short: false },
    // E16: spring-forward DST in America/New_York (2026-03-05 -> 2026-03-12 = 7 civil days)
    { pub: "2026-03-05", due: "2026-03-12", days: 7, band: INTERVAL_BANDS.SEVEN_OR_MORE, short: false },
    // Fall-back DST in America/New_York (2026-10-30 -> 2026-11-06 = 7 civil days)
    { pub: "2026-10-30", due: "2026-11-06", days: 7, band: INTERVAL_BANDS.SEVEN_OR_MORE, short: false },
  ];
  for (const row of cases) {
    const diff = civilDayDifference(row.pub, row.due);
    assert.equal(diff.ok, true);
    assert.equal(diff.days, row.days);
    assert.equal(diff.band, row.band);
    assert.equal(diff.is_short, row.short);
  }

  // Zero means same civil day, never zero hours.
  assert.equal(civilDayDifference("2026-09-24", "2026-09-24").same_day_meaning, "same_civil_day_not_zero_hours");

  // E16: pre-transition leap-day notice still computes arithmetic while holding legal applicability.
  const preTransition = measureCommentWindow(syntheticNotice({
    request_id: "SYN-20240228001",
    start_date: "2024-02-28",
    notice_text: "This is a notice seeking comments about the proposed contract below. "
      + "Comments must be submitted by 2:00 P.M. on Thursday, March 7, 2024 to comments@dcwp.nyc.gov.",
  }));
  assert.equal(preTransition.disposition, "measured");
  assert.equal(preTransition.interval.days, 8);
  assert.equal(preTransition.interval.band, INTERVAL_BANDS.SEVEN_OR_MORE);
  assert.equal(preTransition.rule_in_effective_period, false);
  assert.equal(preTransition.proposals[0].applicability.status, APPLICABILITY_STATUSES.OUTSIDE_VERIFIED_PERIOD);

  // Invalid February 30 remains unresolved.
  assert.equal(parseCivilDay("2026-02-30").ok, false);
  assert.equal(parseCivilDay("2026-02-30").reason, "impossible_calendar_date");
  const badPub = measureCommentWindow(syntheticNotice({
    request_id: "SYN-20260230001",
    start_date: "2026-02-30",
    notice_text: "This is a notice seeking comments about the proposed contract below. "
      + "Comments must be submitted by 10:00 A.M. on Monday, March 2, 2026 to comments@dcwp.nyc.gov.",
  }));
  assert.equal(badPub.disposition, "unresolved");
  assert.equal(badPub.interval.band, INTERVAL_BANDS.UNKNOWN);
  assert.equal(badPub.interval.days, null);
});

test("A2: strict $100,000 vs $100,000.01 boundary, PPB §1-02(e) source-selection relief only, and Council discretionary funding", () => {
  const exact100k = measureCommentWindow(syntheticNotice({
    request_id: "SYN-BOUNDARY-100K",
    contract_amount: "$100,000.00",
  }));
  assert.equal(exact100k.disposition, "measured");
  assert.equal(exact100k.interval.days, 1);
  assert.equal(exact100k.proposals[0].amount.cents, 10_000_000);
  assert.equal(exact100k.proposals[0].applicability.threshold_met, false);
  assert.equal(exact100k.proposals[0].applicability.status, APPLICABILITY_STATUSES.NOT_COVERED_THRESHOLD);

  const over100kByOneCent = measureCommentWindow(syntheticNotice({
    request_id: "SYN-BOUNDARY-100K01",
    contract_amount: "$100,000.01",
  }));
  assert.equal(over100kByOneCent.disposition, "measured");
  assert.equal(over100kByOneCent.proposals[0].amount.cents, 10_000_001);
  assert.equal(over100kByOneCent.proposals[0].applicability.threshold_met, true);
  assert.equal(over100kByOneCent.proposals[0].applicability.status, APPLICABILITY_STATUSES.COVERED);

  // §1-02(e) is source-selection relief only and does NOT waive public comment notice.
  const ppb102e = measureCommentWindow(syntheticNotice({
    request_id: "SYN-PPB-102E",
    contract_amount: "$500,000",
    special_case_reason_description: "Line Item Appropriation / PPB §1-02(e) City Council Discretionary funding",
  }));
  const app = ppb102e.proposals[0].applicability;
  assert.equal(app.status, APPLICABILITY_STATUSES.COVERED);
  assert.equal(app.exceptions.length, 0);
  const relief = app.non_exempt_factors.find((item) => item.code === "ppb_1_02_e_source_selection_relief");
  assert.ok(relief, "expected PPB §1-02(e) to be recorded as a non-exempt factor");
  assert.equal(relief.effect, "source_selection_relief_only");
  assert.equal(relief.waives_public_comment, false);
  const discretionary = app.non_exempt_factors.find((item) => item.code === "council_discretionary_funding");
  assert.ok(discretionary, "expected Council discretionary funding note");
  assert.equal(discretionary.waives_public_comment, false);
});

test("A2: known exemptions, best-value sealed-bid qualification, unresolved renewals, and $10M same-party ceiling", () => {
  const exemptCases = [
    { label: "CSB", proposal: { proposed_maximum: "$500,000", selection_method_description: "Competitive Sealed Bids" }, code: "competitive_sealed_bid" },
    { label: "prequalified bid", proposal: { proposed_maximum: "$500,000", selection_method_description: "Competitive Sealed Bids from Prequalified Vendors" }, code: "prequalified_vendor_bid" },
    { label: "emergency", proposal: { proposed_maximum: "$500,000", selection_method_description: "Emergency" }, code: "emergency_procurement" },
    { label: "accelerated", proposal: { proposed_maximum: "$500,000", selection_method_description: "Accelerated Procurement" }, code: "accelerated_procurement" },
    { label: "litigation", proposal: { proposed_maximum: "$500,000", special_case_reason_description: "Litigation services" }, code: "litigation_procurement" },
    { label: "qualifying renewal", proposal: { proposed_maximum: "$500,000", procurement_action: "renewal", renewal_qualifying: true, renewal_evidence: { verified: true, source: "PASSPort renewal term sheet" } }, code: "qualifying_renewal" },
    { label: "same-party unchanged at $10M", proposal: { proposed_maximum: "$10,000,000.00", same_party: true, materially_unchanged: true }, code: "materially_unchanged_same_party" },
  ];
  for (const item of exemptCases) {
    const result = evaluateProposalApplicability(item.proposal, {
      publication_day: "2026-09-24",
      ruleVersion: DEFAULT_RULE_VERSION,
    });
    assert.equal(result.status, APPLICABILITY_STATUSES.EXEMPT, item.label);
    assert.equal(result.reason, item.code, item.label);
    assert.equal(result.review_bucket, "exception_review", item.label);
    assert.equal(result.no_illegality_finding, true, item.label);
    assert.ok(result.exceptions[0].citation, item.label);
    assert.ok(result.exceptions[0].rationale, item.label);
  }

  // Unresolved renewal goes to exception_review, never silently exempt.
  const unresolvedRenewal = evaluateProposalApplicability(
    { proposed_maximum: "$500,000", selection_method_description: "Renewal" },
    { publication_day: "2026-09-24", ruleVersion: DEFAULT_RULE_VERSION },
  );
  assert.equal(unresolvedRenewal.status, APPLICABILITY_STATUSES.EXCEPTION_REVIEW);
  assert.equal(unresolvedRenewal.reason, "unresolved_renewal");

  // Competitive sealed bid with best-value qualification does not auto-exempt.
  const bestValueCsb = evaluateProposalApplicability(
    { proposed_maximum: "$500,000", selection_method_description: "Competitive Sealed Bids — Best Value", best_value: true },
    { publication_day: "2026-09-24", ruleVersion: DEFAULT_RULE_VERSION },
  );
  assert.equal(bestValueCsb.status, APPLICABILITY_STATUSES.EXCEPTION_REVIEW);
  assert.equal(bestValueCsb.reason, "sealed_bid_best_value_qualification");

  // Materially unchanged same-party over $10M exceeds statutory cap and remains covered.
  const over10mSameParty = evaluateProposalApplicability(
    { proposed_maximum: "$10,000,000.01", same_party: true, materially_unchanged: true },
    { publication_day: "2026-09-24", ruleVersion: DEFAULT_RULE_VERSION },
  );
  assert.equal(over10mSameParty.status, APPLICABILITY_STATUSES.COVERED);
  assert.equal(over10mSameParty.exceptions[0].code, "same_party_exceeds_10m_limit");
  assert.equal(over10mSameParty.exceptions[0].waives_public_comment, false);
});

test("A2: malformed October amount does not reject notice or sibling proposals; multiple vendors stay independent", () => {
  const malformed = parseProposedMaximumCents("$1,312.500.00");
  assert.equal(malformed.status, "malformed");
  assert.equal(malformed.raw, "$1,312.500.00");
  assert.equal(malformed.cents, null);
  assert.equal(malformed.inferred_payment, false);

  const octoberMixed = measureCommentWindow(syntheticNotice({
    request_id: "20261015016-MIXED",
    start_date: "2026-10-27",
    issue_date: "2026-10-27",
    notice_text: "This is a notice seeking comments about the proposed contracts below. "
      + "Comments must be submitted by 10:00 A.M. on Tuesday, October 27, 2026 to comments@dcwp.nyc.gov.",
    proposals: [
      { epin: "86627L0036001", vendor_name: "Consortium for Worker Education", proposed_maximum: "$1,312.500.00" },
      { epin: "86627L0036002", vendor_name: "Sibling Valid Vendor", proposed_maximum: "$250,000.00" },
      { epin: "86627L0036003", vendor_name: "Threshold Vendor", proposed_maximum: "$100,000.00" },
    ],
  }));

  // Valid timing observation on the notice survives the malformed child amount.
  assert.equal(octoberMixed.disposition, "measured");
  assert.equal(octoberMixed.interval.days, 0);
  assert.equal(octoberMixed.interval.band, INTERVAL_BANDS.ZERO);
  assert.equal(octoberMixed.proposals.length, 3);
  assert.equal(octoberMixed.proposals[0].amount.status, "malformed");
  assert.equal(octoberMixed.proposals[0].amount.raw, "$1,312.500.00");
  assert.equal(octoberMixed.proposals[0].applicability.status, APPLICABILITY_STATUSES.SCOPE_UNDETERMINED);
  assert.equal(octoberMixed.proposals[1].amount.cents, 25_000_000);
  assert.equal(octoberMixed.proposals[1].applicability.status, APPLICABILITY_STATUSES.COVERED);
  assert.equal(octoberMixed.proposals[2].amount.cents, 10_000_000);
  assert.equal(octoberMixed.proposals[2].applicability.status, APPLICABILITY_STATUSES.NOT_COVERED_THRESHOLD);
});

test("A2: reversed dates, conflicting structured/body dates (E10), non-qualifying notices (E9), and print/online publication conflict", () => {
  // Reversed dates: publication after printed deadline goes to unresolved review with band "reversed".
  const reversed = measureCommentWindow(syntheticNotice({
    request_id: "SYN-REVERSED-01",
    start_date: "2026-09-28",
    notice_text: "This is a notice seeking comments about the proposed contract below. "
      + "Comments must be submitted by 10:00 A.M. on Friday, September 25, 2026 to comments@dcwp.nyc.gov.",
  }));
  assert.equal(reversed.disposition, "unresolved");
  assert.equal(reversed.interval.days, -3);
  assert.equal(reversed.interval.band, INTERVAL_BANDS.REVERSED);
  assert.equal(reversed.interval.is_measured, false);
  assert.equal(reversed.review_reasons.includes("reversed_dates"), true);

  // E10: comment_by_date disagrees with body deadline -> unresolved, never counted as measured.
  const conflict = measureCommentWindow({
    ...OFFICIAL_ANCHOR_FIXTURES[3].notice,
    comment_by_date: "2026-12-23",
  });
  assert.equal(conflict.disposition, "unresolved");
  assert.equal(conflict.interval.band, INTERVAL_BANDS.UNKNOWN);
  assert.equal(conflict.deadline.day, null);
  assert.equal(conflict.deadline.conflicts.some((c) => c.kind === "field_disagreement"), true);

  // E9: live hearing with physical venue is excluded and never enters the measured set.
  const hearing = measureCommentWindow({
    request_id: "SYN-HEARING-01",
    agency_name: "Department of Citywide Administrative Services",
    section_name: "Contract Award Hearings",
    type_of_notice_description: "Public Hearing",
    start_date: "2026-09-24",
    street_address_1: "1 Centre Street",
    notice_text: "A public hearing will be held at 1 Centre Street on September 24, 2026.",
  });
  assert.equal(hearing.disposition, "excluded");
  assert.equal(hearing.exclusion_reason, "live_hearing_or_venue_present");
  assert.equal(hearing.interval.band, INTERVAL_BANDS.UNKNOWN);

  // Print issue resolves discrepancy against online start_date and cites both versions.
  const printConflict = measureCommentWindow(syntheticNotice({
    request_id: "SYN-PRINT-CONFLICT",
    start_date: "2026-09-25",
    issue_date: "2026-09-24",
    issue_page: 10,
    notice_text: "This is a notice seeking comments about the proposed contract below. "
      + "Comments must be submitted by 10:00 A.M. on Thursday, September 24, 2026 to comments@dcwp.nyc.gov.",
  }));
  assert.equal(printConflict.disposition, "measured");
  assert.equal(printConflict.publication.publication_day, "2026-09-24");
  assert.equal(printConflict.publication.online_start_day, "2026-09-25");
  assert.equal(printConflict.publication.discrepancy, true);
  assert.equal(printConflict.publication.resolved_from, "official_print_issue");
  assert.equal(printConflict.interval.days, 0);
});

test("A3: deliberately swapping publication and deadline fails the expected classification, and rule-version binding is explicit", () => {
  // Take the 7-day DEP control (published 2026-12-16, deadline 2026-12-23).
  const controlFixture = FIXTURE_TABLE.get("20261216DEP@nyc_charter_326_ppb_2_11_v1");
  const baseline = measureCommentWindow(controlFixture.notice, { ruleVersion: controlFixture.ruleVersion });
  assert.equal(baseline.disposition, "measured");
  assert.equal(baseline.interval.days, 7);
  assert.equal(baseline.interval.band, INTERVAL_BANDS.SEVEN_OR_MORE);

  // Deliberately swap publication day (2026-12-23) and deadline day (2026-12-16).
  const swappedNotice = {
    ...controlFixture.notice,
    start_date: "2026-12-23",
    issue_date: "2026-12-23",
    notice_text: controlFixture.notice.notice_text.replace("Wednesday, December 23, 2026", "Wednesday, December 16, 2026"),
  };
  const swapped = measureCommentWindow(swappedNotice, { ruleVersion: controlFixture.ruleVersion });
  assert.notEqual(swapped.disposition, baseline.disposition);
  assert.notEqual(swapped.interval.band, baseline.interval.band);
  assert.equal(swapped.disposition, "unresolved");
  assert.equal(swapped.interval.days, -7);
  assert.equal(swapped.interval.band, INTERVAL_BANDS.REVERSED);

  // Unknown rule version holds applicability as scope_undetermined without breaking timing.
  const unknownRule = measureCommentWindow(controlFixture.notice, { ruleVersion: "nonexistent_rule_v99" });
  assert.equal(unknownRule.disposition, "measured");
  assert.equal(unknownRule.interval.days, 7);
  assert.equal(unknownRule.proposals[0].applicability.status, APPLICABILITY_STATUSES.SCOPE_UNDETERMINED);
  assert.equal(unknownRule.proposals[0].applicability.reason, "unknown_rule_version");

  // Alternate rule version keyed in custom rules registry alters threshold without changing date arithmetic.
  const altRules = {
    ...COMMENT_WINDOW_RULES,
    synthetic_strict_500k_v2: {
      ...COMMENT_WINDOW_RULES[DEFAULT_RULE_VERSION],
      id: "synthetic_strict_500k_v2",
      threshold_cents_exclusive: 50_000_000,
    },
  };
  const altMeasured = measureCommentWindow(controlFixture.notice, {
    ruleVersion: "synthetic_strict_500k_v2",
    rules: altRules,
  });
  assert.equal(altMeasured.interval.days, 7);
  assert.equal(altMeasured.proposals[0].applicability.rule_version, "synthetic_strict_500k_v2");
  assert.equal(altMeasured.proposals[0].applicability.status, APPLICABILITY_STATUSES.NOT_COVERED_THRESHOLD);
});
