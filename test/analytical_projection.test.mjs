import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import {
  ANALYTICAL_FACTS,
  PAYMENT_PROJECTION,
  REGISTERED_CONTRACT_PROJECTION,
  UNKNOWN_DIMENSION_LABEL,
  assertSupportedProjection,
  compatibleAnalyticalFilters,
} from "../site/analytical_projection_contract.mjs";
import {
  filterAnalyticalPayments,
  groupAnalyticalPayments,
  normalizeAnalyticalPaymentRow,
  paymentRelatedContractDrillThroughHref,
  paymentTransactionDrillThroughHref,
} from "../site/analytical_payment_projection.mjs";
import {
  cityRecordCoverage,
  citeCityRecordCoverageFromReceipt,
  analyticalDrillThroughHref,
  preserveAnalyticalProjectionQuery,
  contractAmountBand,
  filterAnalyticalContracts,
  groupAnalyticalContracts,
  normalizeAnalyticalContractRow,
  REGISTRATION_BADGE_MIN_DAYS,
  REGISTRATION_LAG_CONTROL_STRATA,
  REGISTRATION_LAG_THRESHOLDS,
  REGISTRATION_TIMING_PREFILTER,
  classifyRegistrationLagControlStratum,
  emergencyVendorConcentration,
  isPublicOrQuasiPublicVendor,
  registrationLagDaysBetween,
  registrationLagStratification,
  registrationTimingSummary,
  registrationTimingView,
  registrationFiscalYear,
  vendorConcentration,
} from "../site/analytical_projection.mjs";
import { classifyCheckbookCityRecordMatches, normalizeCheckbookContractRows } from "../warehouse/lib/checkbook_contracts.mjs";
import { readAnalyticalProjectionDocument } from "../tools/lib/analytical_projection_io.mjs";
import { migrateLegacyUrl } from "../site/route_migration.mjs";
import { routeHashFromScope, scopeFromRouteHash } from "../site/scope_v0.mjs";
import {
  PERFORMANCE_EVIDENCE_STATES,
  assertNoPerformanceOverclaim,
  filterPerformanceEvidenceCoverage,
  groupPerformanceEvidenceCoverage,
  performanceEvidenceCoverageSummary,
  performanceEvidenceDrillThroughHref,
  projectPerformanceEvidenceCoverage,
} from "../site/analytical_performance_evidence.mjs";

describe("registered contract analytical projection contract", () => {
  it("declares reader labels, source fields, and the registration-year guard", () => {
    assert.equal(REGISTERED_CONTRACT_PROJECTION.fact, "registered_contract");
    assert.equal(REGISTERED_CONTRACT_PROJECTION.measures.sum_current_registered_amount.reader_label, "Current registered contract value");
    assert.equal(REGISTERED_CONTRACT_PROJECTION.measures.sum_original_registered_amount.reader_label, "Original registered contract value");
    assert.equal(REGISTERED_CONTRACT_PROJECTION.measures.retroactive_share.aggregation, "retroactive_count / eligible_contract_count");
    assert.equal(REGISTERED_CONTRACT_PROJECTION.dimensions.registration_timing.source_field, "registration_date, start_date");
    assert.equal(REGISTERED_CONTRACT_PROJECTION.dimensions.registration_fiscal_year.source_field, "prime_contract_registration_date");
    assert.match(REGISTERED_CONTRACT_PROJECTION.guards.join(" "), /source_fiscal_years.*provenance/i);
    assert.equal(ANALYTICAL_FACTS.payment, PAYMENT_PROJECTION);
    assert.equal(PAYMENT_PROJECTION.measures.sum_actual_payment_amount.reader_label, "Actual payments");
    assert.equal(assertSupportedProjection({ fact: "payment", measure: "sum_actual_payment_amount", dimension: "agency" }).fact, "payment");
    assert.throws(() => assertSupportedProjection({ fact: "payment", measure: "sum_current_registered_amount" }), /Unsupported measure/);
    // Industry is a declared source-native control the buyer comparison uses;
    // an undeclared dimension is still refused.
    assert.equal(REGISTERED_CONTRACT_PROJECTION.dimensions.industry.source_field, "prime_contract_industry");
    assert.equal(assertSupportedProjection({ measure: "sum_current_registered_amount", dimension: "industry" }).dimension, "industry");
    assert.throws(() => assertSupportedProjection({ measure: "sum_current_registered_amount", dimension: "solicitation_estimate" }), /Unsupported dimension/);
  });

  it("switches facts while preserving shared filters and reporting dropped filters", () => {
    const result = compatibleAnalyticalFilters("registered_contract", "payment", {
      agency: "DEPT OF PARKS & RECREATION",
      prime_vendor: "Vendor A",
      fiscal_year: 2026,
      contract_id: "CT-1",
      contract_amount_band: "Under $100,000",
      min_amount: 1000,
    });
    assert.deepEqual(result.filters, {
      agency: "DEPT OF PARKS & RECREATION",
      prime_vendor: "Vendor A",
      fiscal_year: 2026,
      contract_id: "CT-1",
    });
    assert.deepEqual(result.dropped, ["contract_amount_band", "min_amount"]);
  });

  it("derives NYC registration fiscal years and versioned amount bands", () => {
    assert.equal(registrationFiscalYear("2025-06-30"), 2025);
    assert.equal(registrationFiscalYear("2025-07-01"), 2026);
    assert.equal(registrationFiscalYear("not-a-date"), null);
    assert.equal(contractAmountBand(0), "Under $100,000");
    assert.equal(contractAmountBand(100000), "$100,000–$999,999");
    assert.equal(contractAmountBand(1000000), "$1 million–$9.99 million");
    assert.equal(contractAmountBand(null), null);
  });

  it("keeps null dimensions honest and aggregates each contract once", () => {
    const collapsed = normalizeCheckbookContractRows([
      { id: "CT-1", vendorRecordType: "Prime Vendor", agency: "Agency A", vendor: "Vendor A", current: 100, original: 90, registered: "2025-08-01", sourceFiscalYears: ["2025"] },
      { id: "CT-1", vendorRecordType: "Sub Vendor", agency: "Agency A", vendor: "Vendor A", current: 0, original: 0, registered: "2025-08-01", sourceFiscalYears: ["2026"] },
      { id: "CT-2", vendorRecordType: "Prime Vendor", agency: "Agency B", vendor: "Vendor B", current: 200, original: 180, registered: "2025-08-02", sourceFiscalYears: ["2026"] },
    ]);
    assert.equal(collapsed.rows.length, 2);
    assert.equal(collapsed.counts.duplicate_slices_collapsed, 1);
    const rows = collapsed.rows.map(normalizeAnalyticalContractRow);
    rows.find((row) => row.prime_contract_id === "CT-2").agency = null;
    const grouped = groupAnalyticalContracts(rows, { groupBy: "agency", measure: "current" });
    assert.equal(grouped.groups.find((group) => group.label === UNKNOWN_DIMENSION_LABEL).sum_current_registered_amount, 200);
    assert.equal(grouped.groups.reduce((sum, group) => sum + group.contract_count, 0), 2);
    const agencyA = grouped.groups.find((group) => group.label === "Agency A");
    assert.deepEqual(
      { count: agencyA.contract_count, sum_original: agencyA.sum_original_registered_amount, sum_current: agencyA.sum_current_registered_amount },
      { count: 1, sum_original: 90, sum_current: 100 },
    );
  });

  it("filters and emits an exact ordinary Contracts drill-through scope", () => {
    const rows = [
      normalizeAnalyticalContractRow({ id: "CT-A", agency: "Agency A", vendor: "Vendor A", current: 100, original: 90, registered: "2025-08-01" }),
      normalizeAnalyticalContractRow({ id: "CT-B", agency: "Agency B", vendor: "Vendor A", current: 200, original: 180, registered: "2026-08-01" }),
    ];
    const filtered = filterAnalyticalContracts(rows, { agency: "Agency A", registration_fiscal_year: 2027 });
    assert.equal(filtered.length, 0);
    const href = analyticalDrillThroughHref({ agency: "Agency A", prime_vendor: "Vendor A", registration_fiscal_year: 2026, min_amount: 1000 });
    assert.equal(href, "/browse/contracts/?mode=award&ap_agency=Agency+A&ap_vendor=Vendor+A&ap_fy=2026&ap_min=1000");
    assert.match(analyticalDrillThroughHref({ agency: "Agency A", city_record_match: "none" }), /ap_city_record_match=none/);
  });

  it("classifies the coverage fixture with an independently computed exact-PIN expectation", () => {
    const fixture = JSON.parse(readFileSync(new URL("./fixtures/analytical_projection/city_record_coverage.json", import.meta.url)));
    const rows = fixture.registered_contracts;
    const awards = fixture.city_record_awards;
    // Every award notice with a PIN counts, whatever its publication date.
    const cityRecordPins = new Set(awards.map((row) => row.pin).filter(Boolean));
    const projected = classifyCheckbookCityRecordMatches(rows, awards);
    for (const row of projected) {
      const expected = !row.pin ? "cannot_evaluate_missing_pin" : cityRecordPins.has(row.pin) ? "exact" : "none";
      assert.equal(row.city_record_match, expected, row.prime_contract_id);
    }
    const coverage = cityRecordCoverage(projected);
    assert.deepEqual(
      [coverage.matched_contract_count, coverage.unmatched_contract_count, coverage.missing_pin_contract_count],
      [2, 1, 1],
    );
    const empty = cityRecordCoverage([]);
    assert.equal(empty.eligible_contract_count, 0);
    assert.equal(empty.match_rate, null);
    assert.equal(empty.evaluable_match_rate, null);
    assert.equal(empty.unmatched_contract_count, 0);
    assert.equal(empty.missing_pin_contract_count, 0);
    const exactRow = projected.find((row) => row.city_record_match === "exact");
    const cited = citeCityRecordCoverageFromReceipt(exactRow, {
      schema: "cityscroll.cross_source_evidence_receipt.v1",
      relation: "exact",
      joins: [{ relation: "exact", status: "accepted" }],
      sources: [{ source_system: "city_record" }, { source_system: "checkbook_contracts" }],
    });
    assert.equal(cited.city_record_match, "exact");
    assert.equal(cited.coverage_receipt_ref, "cityscroll.cross_source_evidence_receipt.v1");
    const fuzzyCited = citeCityRecordCoverageFromReceipt(exactRow, {
      relation: "fuzzy",
      joins: [{ relation: "fuzzy" }],
      sources: [{ source_system: "city_record" }],
    });
    assert.equal(fuzzyCited.coverage_receipt_ref, null);
    assert.equal(fuzzyCited.city_record_match, "exact");
    const unmatched = projected.find((row) => row.city_record_match === "none");
    assert.equal(citeCityRecordCoverageFromReceipt(unmatched, {
      relation: "exact",
      joins: [{ relation: "exact", status: "accepted" }],
      sources: [{ source_system: "city_record" }],
    }).city_record_match, "none");
  });

  it("finds the award notice of a contract registered in fiscal year 2025 when it was published in 2024", () => {
    // Fiscal year 2025 began on 2024-07-01, so the award notice of a contract
    // registered that summer carries a 2024 publication date.
    const [contract] = classifyCheckbookCityRecordMatches(
      [{ prime_contract_id: "CT-FY2025", pin: "06924N0032001", registration_date: "2024-07-23" }],
      [{ request_id: "20240724119", start_date: "2024-07-30 00:00:00", pin: "06924N0032001", type_of_notice_description: "Award" }],
    );
    assert.equal(contract.city_record_match, "exact");
    // An award notice from years earlier with the same PIN is still that PIN's award notice.
    const [taskOrder] = classifyCheckbookCityRecordMatches(
      [{ prime_contract_id: "CTA-2026", pin: "84117P8248KXLR001", registration_date: "2025-11-10" }],
      [{ request_id: "20220506112", start_date: "2022-05-12 00:00:00", pin: "84117P8248KXLR001", type_of_notice_description: "Award" }],
    );
    assert.equal(taskOrder.city_record_match, "exact");
    // A different PIN, or none, is still not a match.
    const others = classifyCheckbookCityRecordMatches(
      [{ prime_contract_id: "CT-OTHER", pin: "06924N0032002" }, { prime_contract_id: "CT-NO-PIN" }],
      [{ request_id: "20240724119", start_date: "2024-07-30 00:00:00", pin: "06924N0032001", type_of_notice_description: "Award" }],
    );
    assert.deepEqual(others.map((row) => row.city_record_match), ["none", "cannot_evaluate_missing_pin"]);
  });

  it("keeps City Record coverage behind a closed methodology disclosure on Contracts", () => {
    const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
    const i18n = readFileSync(new URL("../site/i18n.js", import.meta.url), "utf8");
    const groupsIndex = html.indexOf('id="contracts-analytics-groups"');
    const coverageIndex = html.indexOf('id="contracts-analytics-coverage"');
    assert.ok(groupsIndex > 0 && coverageIndex > groupsIndex);
    assert.match(html, /<details class="contracts-analytics-coverage" id="contracts-analytics-coverage">/);
    assert.doesNotMatch(html, /id="contracts-analytics-coverage"[^>]*\sopen/);
    assert.match(html, /data-i18n="analytics_coverage_disclosure">Data coverage\/methodology</);
    assert.doesNotMatch(html, /legal noncompliance|city failed to publish|the City failed/i);
    assert.match(i18n, /CityScroll found or did not find an exact City Record award notice/);
    assert.doesNotMatch(i18n, /legal noncompliance|city failed to publish/i);
    assert.match(i18n, /analytics_coverage_empty: "No registered contracts in this selection were evaluated for an exact City Record notice."/);
  });

  it("computes vendor shares and top-N shares from the explicit scope denominator", () => {
    const rows = [
      normalizeAnalyticalContractRow({ id: "CT-A1", agency: "Agency A", vendor: "Vendor A", current: 100, original: 90, registered: "2025-08-01" }),
      normalizeAnalyticalContractRow({ id: "CT-A2", agency: "Agency A", vendor: "Vendor A", current: 50, original: 45, registered: "2025-08-02" }),
      normalizeAnalyticalContractRow({ id: "CT-B1", agency: "Agency A", vendor: "Vendor B", current: 50, original: 40, registered: "2025-08-03" }),
      normalizeAnalyticalContractRow({ id: "CT-U1", agency: "Agency A", vendor: null, current: 100, original: 80, registered: "2025-08-04" }),
    ];
    // Independent expectation: 150 + 50 + 100 = 300 selected-scope current value.
    const expectedDenominator = rows.reduce((sum, row) => sum + row.current_registered_amount, 0);
    const result = vendorConcentration(rows, { measure: "current" });
    const named = result.vendors.filter((vendor) => !vendor.unclassified);
    const unknown = result.vendors.find((vendor) => vendor.unclassified);
    assert.equal(result.denominator, expectedDenominator);
    assert.equal(result.denominator_contract_count, 4);
    assert.deepEqual(named.map((vendor) => [vendor.label, vendor.contract_count, vendor.registered_value]), [
      ["Vendor A", 2, 150],
      ["Vendor B", 1, 50],
    ]);
    assert.equal(unknown.registered_value, 100);
    assert.equal(named[0].share, 150 / 300);
    assert.equal(result.top_5_value, 200);
    assert.equal(result.top_5_share, 200 / 300);
    assert.equal(result.top_10_share, 200 / 300);
    assert.equal(result.vendors.reduce((sum, vendor) => sum + vendor.share, 0), 1);
    assert.equal(vendorConcentration(rows, { measure: "original" }).denominator, 255);
  });

  it("derives timing without treating missing dates as on time", () => {
    assert.equal(registrationLagDaysBetween("2025-04-08", "2025-04-10"), -2);
    assert.equal(registrationLagDaysBetween("2025-04-10", "2025-04-10"), 0);
    assert.equal(registrationLagDaysBetween("2025-04-21", "2025-04-10"), 11);
    assert.equal(registrationLagDaysBetween("2025-04-25", null), null);
    const fixture = JSON.parse(readFileSync("test/fixtures/analytical_registration_timing.json", "utf8"));
    const rows = fixture.rows.map(normalizeAnalyticalContractRow);
    assert.deepEqual(rows.map((row) => [row.prime_contract_id, row.registration_lag_days, row.registration_timing]), [
      ["CT-BEFORE", -2, "early_on_time"],
      ["CT-SAME-DAY", 0, "early_on_time"],
      ["CT-AFTER", 11, "retroactive"],
      ["CT-MISSING-START", null, null],
    ]);
    assert.deepEqual(registrationTimingSummary(rows), {
      total_contract_count: 4,
      eligible_contract_count: 3,
      missing_date_contract_count: 1,
      conflicting_prime_date_contract_count: 0,
      unknown_contract_count: 1,
      retroactive_contract_count: 1,
      positive_lag_contract_count: 1,
      over_30_day_contract_count: 0,
      intermediate_positive_contract_count: 1,
      early_on_time_contract_count: 2,
      retroactive_share: 1 / 3,
      positive_lag_share: 1 / 3,
      over_30_day_share: 0,
      missing_date_share: 1 / 4,
      median_lag_days: 0,
      p75_lag_days: 11,
      p90_lag_days: 11,
      day_bands: { before_start: 1, same_day: 1, one_through_thirty: 1, over_thirty: 0 },
      excluded_row_count: 1,
      prefilter: REGISTRATION_TIMING_PREFILTER,
      reconciled: true,
    });
    assert.deepEqual(filterAnalyticalContracts(rows, { retroactive: "true" }).map((row) => row.prime_contract_id), ["CT-AFTER"]);
    assert.match(analyticalDrillThroughHref({ agency: "Department of Timing", retroactive: true }), /retroactive=true/);
  });

  it("matches the independently computed SQL timing fixture", () => {
    const fixture = JSON.parse(readFileSync("test/fixtures/analytical_registration_timing.json", "utf8"));
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE contracts (agency TEXT, start_date TEXT, registration_date TEXT)");
    const insert = db.prepare("INSERT INTO contracts (agency, start_date, registration_date) VALUES (?, ?, ?)");
    for (const row of fixture.rows) insert.run(row.agency, row.start || null, row.registered || null);
    const sql = readFileSync("test/fixtures/analytical_registration_timing.sql", "utf8");
    const sqlResult = db.prepare(sql).all();
    db.close();
    const rows = fixture.rows.map(normalizeAnalyticalContractRow);
    const expected = groupAnalyticalContracts(rows, { groupBy: "agency" }).groups[0];
    assert.equal(sqlResult.length, 1);
    const actual = sqlResult[0];
    assert.deepEqual(
      Object.fromEntries(["total_contract_count", "eligible_contract_count", "missing_date_contract_count", "retroactive_contract_count", "early_on_time_contract_count", "median_lag_days", "p75_lag_days", "p90_lag_days"].map((key) => [key, Number(actual[key])])),
      {
        total_contract_count: expected.total_contract_count,
        eligible_contract_count: expected.eligible_contract_count,
        missing_date_contract_count: expected.missing_date_contract_count,
        retroactive_contract_count: expected.retroactive_contract_count,
        early_on_time_contract_count: expected.early_on_time_contract_count,
        median_lag_days: expected.median_lag_days,
        p75_lag_days: expected.p75_lag_days,
        p90_lag_days: expected.p90_lag_days,
      },
    );
    assert.equal(Number(actual.retroactive_share), expected.retroactive_share);
    assert.equal(Number(actual.missing_date_share), expected.missing_date_share);
  });

  it("reconciles the positive-lag count with the over-30 badge on one prime-owned cohort", () => {
    const day = (days) => new Date(Date.UTC(2024, 0, 1 + days)).toISOString().slice(0, 10);
    const prime = (id, days, extra = {}) => ({
      prime_contract_id: id,
      contract_version: "1",
      vendor_record_type: "Prime Vendor",
      registration_date: day(days),
      start_date: "2024-01-01",
      ...extra,
    });
    const rows = [
      prime("LAG-NEG", -1),
      prime("LAG-ZERO", 0),
      prime("LAG-ONE", 1),
      prime("LAG-THIRTY", 30),
      prime("LAG-THIRTY-ONE", 31),
      {
        prime_contract_id: "LAG-LEAP",
        contract_version: "1",
        vendor_record_type: "Prime Vendor",
        start_date: "2024-02-29",
        registration_date: "2024-03-01",
      },
      prime("LAG-ROLLOVER", 0, { registration_date: "2024-02-31" }),
      prime("LAG-MISSING", 0, { start_date: null }),
      prime("LAG-CONFLICT-A", 10),
      prime("LAG-CONFLICT-A", 40, { registration_date: day(40) }),
      prime("LAG-REPEAT", 5),
      prime("LAG-REPEAT", 5),
      prime("LAG-SUB", 12),
      {
        prime_contract_id: "LAG-SUB",
        contract_version: "1",
        vendor_record_type: "Sub Vendor",
        start_date: "2024-01-01",
        registration_date: day(90),
      },
      prime("LAG-V1", 4, { contract_version: "1" }),
      prime("LAG-V1", 45, { contract_version: "2", registration_date: day(45) }),
    ];
    assert.equal(registrationLagDaysBetween("2024-03-01", "2024-02-29"), 1);
    assert.equal(registrationLagDaysBetween("2024-02-31", "2024-01-01"), null);
    const summary = registrationTimingSummary(rows);
    const independent = {
      positive: 0,
      over30: 0,
      intermediate: 0,
      eligible: 0,
    };
    const cohort = new Map();
    for (const row of rows) {
      if (row.prime_contract_id === "LAG-CONFLICT-A") continue;
      if (row.vendor_record_type === "Sub Vendor") continue;
      if (row.registration_date === "2024-02-31" || row.start_date == null) continue;
      const key = `${row.prime_contract_id}\u0000${row.contract_version}`;
      cohort.set(key, registrationLagDaysBetween(row.registration_date, row.start_date));
    }
    for (const lag of cohort.values()) {
      independent.eligible += 1;
      if (lag > 0) independent.positive += 1;
      if (lag > REGISTRATION_BADGE_MIN_DAYS) independent.over30 += 1;
      if (lag > 0 && lag <= REGISTRATION_BADGE_MIN_DAYS) independent.intermediate += 1;
    }
    assert.equal(summary.positive_lag_contract_count, independent.positive);
    assert.equal(summary.over_30_day_contract_count, independent.over30);
    assert.equal(summary.intermediate_positive_contract_count, independent.intermediate);
    assert.equal(summary.eligible_contract_count, independent.eligible);
    assert.equal(summary.positive_lag_contract_count, 8);
    assert.equal(summary.over_30_day_contract_count, 2);
    assert.equal(summary.intermediate_positive_contract_count, 6);
    assert.equal(summary.missing_date_contract_count, 2);
    assert.equal(summary.conflicting_prime_date_contract_count, 1);
    assert.equal(summary.unknown_contract_count, 3);
    assert.equal(summary.day_bands.over_thirty + summary.day_bands.one_through_thirty + summary.day_bands.same_day + summary.day_bands.before_start, summary.eligible_contract_count);
    assert.equal(summary.median_lag_days <= summary.p90_lag_days, true);
    const withheld = summary.unknown_contract_count;
    assert.equal(summary.eligible_contract_count + withheld, summary.total_contract_count);
    const prior = {
      total_contract_count: summary.total_contract_count,
      eligible_contract_count: summary.eligible_contract_count,
      missing_date_contract_count: summary.missing_date_contract_count,
      retroactive_contract_count: summary.retroactive_contract_count,
      early_on_time_contract_count: summary.early_on_time_contract_count,
      retroactive_share: summary.retroactive_share,
      missing_date_share: summary.missing_date_share,
      median_lag_days: summary.median_lag_days,
      p75_lag_days: summary.p75_lag_days,
      p90_lag_days: summary.p90_lag_days,
      excluded_row_count: summary.excluded_row_count,
    };
    assert.equal(registrationTimingView(prior).reconciled, false);
    assert.equal(registrationTimingView(prior).retroactive_contract_count, prior.retroactive_contract_count);
    assert.equal(registrationTimingView(summary, { projection_contract: "cityscroll.analytical_projection.v1" }).reconciled, true);
    assert.equal(registrationTimingView(summary, { schema: "cityscroll.analytical_projection.v2" }).reconciled, false);
    assert.equal(registrationTimingView(summary, { schema: "cityscroll.analytical_projection.v2" }).retroactive_contract_count, summary.retroactive_contract_count);
  });

  it("stratifies registration lag thresholds (>90d, >365d, >730d) across method and document-code control strata", () => {
    const rows = [
      // Standard prime: >730d late
      { prime_contract_id: "CT-STD-1", contract_version: "1", award_method: "COMPETITIVE SEALED BIDDING", document_code: "CT1", start_date: "2023-01-01", registration_date: "2025-05-01" },
      // Standard prime: >365d but <=730d late
      { prime_contract_id: "CT-STD-2", contract_version: "1", award_method: "REQUEST FOR PROPOSAL (RFP)", document_code: "CT1", start_date: "2024-01-01", registration_date: "2025-05-01" },
      // Standard prime: on time
      { prime_contract_id: "CT-STD-3", contract_version: "1", award_method: "REQUEST FOR PROPOSAL (RFP)", document_code: "CT1", start_date: "2025-05-01", registration_date: "2025-05-01" },
      // Discretionary fund: >365d late
      { prime_contract_id: "CT-DISC-1", contract_version: "1", award_method: "BORO NEEDS/DISCRETIONARY FUND", document_code: "CT1", start_date: "2023-07-01", registration_date: "2025-01-01" },
      // Master-agreement order (CTA1): >90d but <=365d late
      { prime_contract_id: "CTA1-ORD-1", contract_version: "1", award_method: "MULTIPLE AWARDS", document_code: "CTA1", start_date: "2025-01-01", registration_date: "2025-06-01" },
      // Renewal/extension: >365d late
      { prime_contract_id: "CT-REN-1", contract_version: "1", award_method: "RENEWAL OF CONTRACT", document_code: "CT1", start_date: "2023-07-01", registration_date: "2025-01-01" },
      // Missing start date: withheld from eligible denominators
      { prime_contract_id: "CT-MISS-1", contract_version: "1", award_method: "SOLE SOURCE", document_code: "CT1", start_date: null, registration_date: "2025-01-01" },
    ];
    assert.deepEqual(REGISTRATION_LAG_THRESHOLDS, [90, 365, 730]);
    assert.deepEqual(REGISTRATION_LAG_CONTROL_STRATA, ["standard_prime", "discretionary_or_mandated", "master_agreement_order", "renewal_or_extension"]);
    assert.equal(classifyRegistrationLagControlStratum(rows[0]), "standard_prime");
    assert.equal(classifyRegistrationLagControlStratum(rows[3]), "discretionary_or_mandated");
    assert.equal(classifyRegistrationLagControlStratum(rows[4]), "master_agreement_order");
    assert.equal(classifyRegistrationLagControlStratum(rows[5]), "renewal_or_extension");

    const strat = registrationLagStratification(rows);
    assert.equal(strat.total_contract_count, 7);
    assert.equal(strat.withheld_contract_count, 1);
    assert.equal(strat.all_eligible.eligible_contract_count, 6);
    assert.equal(strat.all_eligible.over_90_days_count, 5);
    assert.equal(strat.all_eligible.over_365_days_count, 4);
    assert.equal(strat.all_eligible.over_730_days_count, 1);
    assert.equal(strat.strata.standard_prime.eligible_contract_count, 3);
    assert.equal(strat.strata.standard_prime.over_365_days_count, 2);
    assert.equal(strat.strata.standard_prime.over_730_days_count, 1);
    assert.equal(strat.strata.discretionary_or_mandated.over_365_days_count, 1);
    assert.equal(strat.strata.master_agreement_order.over_90_days_count, 1);
    assert.equal(strat.strata.master_agreement_order.over_365_days_count, 0);
    assert.equal(strat.strata.renewal_or_extension.over_365_days_count, 1);
    assert.equal(strat.by_document_code.CT1.over_365_days_count, 4);
    assert.equal(strat.by_document_code.CTA1.over_90_days_count, 1);
    const sumEligible = REGISTRATION_LAG_CONTROL_STRATA.reduce((sum, name) => sum + strat.strata[name].eligible_contract_count, 0);
    assert.equal(sumEligible, strat.all_eligible.eligible_contract_count);
    assert.match(strat.controls_note, /does not establish unauthorized work/i);

    const empty = registrationLagStratification([]);
    assert.equal(empty.all_eligible.eligible_contract_count, 0);
    assert.equal(empty.all_eligible.over_365_share, null);
    assert.equal(empty.all_eligible.median_lag_days, null);
  });

  it("measures emergency vendor concentration separating child orders, public entities, and bounded payment windows", () => {
    assert.equal(isPublicOrQuasiPublicVendor("NEW YORK CITY ECONOMIC DEVELOPMENT CORPORATION"), true);
    assert.equal(isPublicOrQuasiPublicVendor("GRANITE ENVIRONMENTAL INC"), false);
    const rows = [
      // Private high-value shelter vendor (2 contracts)
      { prime_contract_id: "CT107120250001", agency: "DHS", prime_vendor: "ALPHA SHELTER CORP", award_method: "EMERGENCY", document_code: "CT1", current_registered_amount: 400_000_000 },
      { prime_contract_id: "CT107120250002", agency: "DSS", prime_vendor: "ALPHA SHELTER CORP", award_method: "EMERGENCY", document_code: "CT1", current_registered_amount: 100_000_000 },
      // Private high-count demolition vendor (3 contracts)
      { prime_contract_id: "CT180620250001", agency: "HPD", prime_vendor: "BETA DEMOLITION INC", award_method: "EMERGENCY", document_code: "CT1", current_registered_amount: 10_000_000 },
      { prime_contract_id: "CT180620250002", agency: "HPD", prime_vendor: "BETA DEMOLITION INC", award_method: "EMERGENCY", document_code: "CT1", current_registered_amount: 10_000_000 },
      { prime_contract_id: "CT180620250003", agency: "HPD", prime_vendor: "BETA DEMOLITION INC", award_method: "EMERGENCY", document_code: "CT1", current_registered_amount: 10_000_000 },
      // Child order under master agreement (excluded from private prime pool to avoid double counting)
      { prime_contract_id: "CTA180120250001", agency: "SBS", prime_vendor: "GAMMA SERVICES LLC", award_method: "EMERGENCY", document_code: "CTA1", current_registered_amount: 50_000_000 },
      // Public/quasi-public development corporation (separated)
      { prime_contract_id: "CT180120250009", agency: "SBS", prime_vendor: "NEW YORK CITY ECONOMIC DEVELOPMENT CORPORATION", award_method: "EMERGENCY", document_code: "CT1", current_registered_amount: 200_000_000 },
      // Non-emergency contract (ignored)
      { prime_contract_id: "CT184120250099", agency: "DOT", prime_vendor: "COMPETITIVE BUILDERS INC", award_method: "COMPETITIVE SEALED BIDDING", document_code: "CT1", current_registered_amount: 900_000_000 },
    ];
    const payments = [
      { contract_id: "CT107120250001", fiscal_year: 2026, actual_payment_amount: 25_000_000 },
    ];
    const withoutPayments = emergencyVendorConcentration(rows);
    assert.equal(withoutPayments.all_emergency_contract_count, 7);
    assert.equal(withoutPayments.controls.child_order_count, 1);
    assert.equal(withoutPayments.controls.public_or_quasi_public_count, 1);
    assert.equal(withoutPayments.private_prime_emergencies.contract_count, 5);
    assert.equal(withoutPayments.private_prime_emergencies.vendor_count, 2);
    assert.equal(withoutPayments.private_prime_emergencies.repeat_vendor_count, 2);
    assert.equal(withoutPayments.private_prime_emergencies.denominator, 530_000_000);
    assert.equal(withoutPayments.private_prime_emergencies.top_by_value[0].label, "ALPHA SHELTER CORP");
    assert.equal(withoutPayments.private_prime_emergencies.top_by_count[0].label, "BETA DEMOLITION INC");
    assert.equal(withoutPayments.private_prime_emergencies.top_by_count[0].contract_count, 3);
    assert.equal(withoutPayments.payment_coverage.status, "not_supplied");

    const withPayments = emergencyVendorConcentration(rows, { payments });
    assert.equal(withPayments.payment_coverage.status, "bounded_fiscal_years");
    assert.deepEqual(withPayments.payment_coverage.observed_fiscal_years, [2026]);
    assert.equal(withPayments.payment_coverage.matched_contract_count, 1);
    assert.equal(withPayments.payment_coverage.unmatched_contract_count, 4);
    assert.equal(withPayments.payment_coverage.observed_paid_total, 25_000_000);
    assert.equal(withPayments.private_prime_emergencies.top_by_value[0].observed_paid_amount, 25_000_000);
    assert.equal(withPayments.private_prime_emergencies.top_by_value[1].observed_paid_amount, null);
    assert.match(withPayments.payment_coverage.note, /not zero-paid/i);
  });

  it("preserves linked agency and vendor scopes across the cold document-route handoff", () => {
    const raw = "#money?mode=award&ap_agency=Department+of+Design+and+Construction&ap_vendor=Vendor+A&ap_fy=2026&ap_amount_band=%24100%2C000%E2%80%93999%2C999&ap_min=1000&ap_max=2000";
    const scope = scopeFromRouteHash(raw);
    const normalized = routeHashFromScope(scope, { surface: "money" });
    assert.equal(normalized, "#money?mode=award");
    assert.equal(preserveAnalyticalProjectionQuery(raw, normalized), raw);
    assert.equal(
      migrateLegacyUrl(`/${raw}`).target,
      "/browse/contracts/?mode=award&ap_agency=Department+of+Design+and+Construction&ap_vendor=Vendor+A&ap_fy=2026&ap_amount_band=%24100%2C000%E2%80%93999%2C999&ap_min=1000&ap_max=2000",
    );

    const routingSource = readFileSync(new URL("../site/app/routing.mjs", import.meta.url), "utf8");
    assert.match(routingSource, /preserveAnalyticalProjectionQuery\("#"\+raw/);
    assert.match(routingSource, /ANALYTICAL_PROJECTION_QUERY_KEYS/);
  });
});

describe("actual payment analytical projection", () => {
  const rows = [
    normalizeAnalyticalPaymentRow({ transaction_id: "TX-1", agency: "DEPT OF PARKS & RECREATION", payee_name: "Vendor A", fiscal_year: 2026, contract_id: "CT-1", check_amount: "125.50" }),
    normalizeAnalyticalPaymentRow({ transaction_id: "TX-2", agency: "Department of Parks and Recreation", payee_name: "Vendor A", fiscal_year: 2026, contract_id: "CT-1", check_amount: "-25.50" }),
    normalizeAnalyticalPaymentRow({ transaction_id: "TX-3", agency: "Department of Alpha", payee_name: "Vendor B", fiscal_year: 2026, contract_id: "CT-2", check_amount: "200" }),
  ];

  it("uses Civic Graph agency normalization and retains reversal amounts", () => {
    const filtered = filterAnalyticalPayments(rows, { agency: "Parks and Recreation", prime_vendor: "Vendor A", fiscal_year: 2026 });
    assert.equal(filtered.length, 2);
    assert.equal(filterAnalyticalPayments(rows, { contract_id: "CT-1" }).length, 2);
    const grouped = groupAnalyticalPayments(filtered, { groupBy: "agency", measure: "amount" });
    assert.equal(grouped.groups[0].actual_payment_amount, 100);
    assert.equal(grouped.groups[0].transaction_count, 2);
  });

  it("offers separate transaction and related-contract drill-throughs", () => {
    const transactions = paymentTransactionDrillThroughHref({ agency: "Department of Alpha", prime_vendor: "Vendor B", fiscal_year: "FY2026" });
    assert.match(transactions, /ap_fact=payment/);
    assert.match(transactions, /ap_payment_view=transactions/);
    assert.match(transactions, /ap_agency=Department\+of\+Alpha/);
    assert.match(transactions, /ap_vendor=Vendor\+B/);
    const contracts = paymentRelatedContractDrillThroughHref({ agency: "Department of Alpha", prime_vendor: "Vendor B", fiscal_year: 2026, contract_id: "CT-2" });
    assert.equal(contracts, "/browse/contracts/?mode=award&ap_agency=Department+of+Alpha&ap_vendor=Vendor+B&ap_fy=2026&ap_contract_id=CT-2");
  });

  it("keeps the committed payment artifact separate from registered contracts", () => {
    const projection = JSON.parse(readFileSync("site/data/analytics_payments.json", "utf8"));
    assert.equal(projection.schema, "cityscroll.analytics_payments.v1");
    assert.equal(projection.fact, "payment");
    assert.equal(projection.source_population.source_receipt, "warehouse/receipts/proof/checkbook_payment_population_latest.json");
    // Population totals are counts/amounts over a routinely refreshed payment feed, not a
    // fixed snapshot — assert they are populated and internally consistent rather than pin
    // an exact figure that a normal data refresh would legitimately move.
    assert.ok(Number.isFinite(projection.population.actual_payment_amount) && projection.population.actual_payment_amount > 0);
    assert.ok(Number.isInteger(projection.population.transaction_count) && projection.population.transaction_count > 0);
    assert.ok(statSync("site/data/analytics_payments.json").size < 24 * 1024 * 1024);
    const rowsWithContractCount = projection.rows.filter((row) => Number.isInteger(row.contract_count) && row.contract_count > 0);
    assert.ok(rowsWithContractCount.length > 0, "at least one grouped row carries a contract_count");
    assert.equal(Object.prototype.hasOwnProperty.call(projection, "current_registered_amount"), false);
  });
});

describe("committed analytical population artifact", () => {
  it("is a distinct-contract population artifact with an auditable receipt", () => {
    const projection = readAnalyticalProjectionDocument("site/data/analytics_registered_contracts.json");
    const receipt = JSON.parse(readFileSync("warehouse/receipts/proof/analytics_registered_contracts_population_latest.json", "utf8"));
    const ids = new Set(projection.rows.map((row) => row.prime_contract_id));
    assert.equal(projection.schema, "cityscroll.analytics_registered_contracts.v1");
    assert.equal(ids.size, projection.rows.length);
    assert.equal(ids.size, receipt.population.distinct_prime_contract_ids);
    assert.equal(receipt.materialization.table, "analytics_registered_contracts");
    assert.equal(receipt.materialization.request_time_database_queries, false);
    assert.doesNotMatch(receipt.materialization.reproducible_input, /(?:^|\/)Users\/[A-Za-z]|(?:^|\/)home\/[A-Za-z]|^~\//);
    assert.ok(receipt.dimension_profile.agency.distinct_count > 0);
    assert.ok(receipt.dimension_profile.prime_vendor.distinct_count > 0);
    // Registration timing depends on whether the refreshed Checkbook contracts population
    // publishes registration/start dates, which is a source-population characteristic, not
    // a fixed fact this gate can pin — assert internal consistency of whatever the committed
    // artifact carries instead of requiring every date to be absent.
    const summary = projection.registration_timing_summary;
    const missingDateRows = projection.rows.filter((row) => row.registration_lag_days == null);
    assert.equal(summary.total_contract_count, projection.rows.length);
    assert.equal(summary.missing_date_contract_count, missingDateRows.length);
    const eligibleCount = projection.rows.length - missingDateRows.length;
    if (eligibleCount === 0) {
      assert.equal(summary.retroactive_share, null);
    } else {
      assert.ok(summary.retroactive_share >= 0 && summary.retroactive_share <= 1);
    }
  });
});

describe("public performance-evidence coverage projection", () => {
  const contractRows = [
    { prime_contract_id: "CT-TERMS", agency: "Agency A", prime_vendor: "Vendor A", registration_fiscal_year: 2026, contract_amount_band: "Under $100,000", current_registered_amount: 100 },
    { prime_contract_id: "CT-EVALUATION", agency: "Agency A", prime_vendor: "Vendor B", registration_fiscal_year: 2026, contract_amount_band: "Under $100,000", current_registered_amount: 200 },
    { prime_contract_id: "CT-NONE", agency: "Agency B", prime_vendor: "Vendor C", registration_fiscal_year: 2027, contract_amount_band: "Under $100,000", current_registered_amount: 300 },
    { prime_contract_id: "CT-INVALID", agency: "Agency B", prime_vendor: "Vendor D", registration_fiscal_year: 2027, contract_amount_band: "Under $100,000", current_registered_amount: 400 },
  ];
  const evidence = JSON.parse(readFileSync(new URL("./fixtures/analytical_projection/performance_evidence.json", import.meta.url))).rows;

  it("counts exclusive evidence states while preserving exact source passages", () => {
    const projection = projectPerformanceEvidenceCoverage(contractRows, evidence, { snapshot_date: "2026-08-26" });
    const summary = performanceEvidenceCoverageSummary(projection.rows);
    assert.deepEqual(Object.fromEntries(Object.entries(summary.states).map(([state, value]) => [state, value.contract_count])), {
      [PERFORMANCE_EVIDENCE_STATES.TERMS]: 1,
      [PERFORMANCE_EVIDENCE_STATES.EVALUATION]: 1,
      [PERFORMANCE_EVIDENCE_STATES.NONE]: 2,
    });
    const terms = projection.rows.find((row) => row.prime_contract_id === "CT-TERMS");
    assert.equal(terms.evidence_items[0].source_passage.document_id, "rfx-terms-1");
    assert.equal(terms.evidence_items[0].source_passage.locator, "page 7, section 2.1");
    assert.equal(terms.evidence_items[0].source_passage.url, "https://example.nyc.gov/rfx/terms.pdf");
    const unresolved = projection.rows.find((row) => row.prime_contract_id === "CT-NONE");
    assert.equal(unresolved.evidence_state, PERFORMANCE_EVIDENCE_STATES.NONE);
    assert.equal(unresolved.unresolved, true);
    assert.deepEqual(unresolved.evidence_items, []);
  });

  it("keeps aggregate groups linked to their composing contracts", () => {
    const projection = projectPerformanceEvidenceCoverage(contractRows, evidence);
    const grouped = groupPerformanceEvidenceCoverage(projection.rows, { groupBy: "agency" });
    const agencyA = grouped.groups.find((group) => group.label === "Agency A");
    assert.deepEqual(agencyA.states[PERFORMANCE_EVIDENCE_STATES.TERMS].contract_ids, ["CT-TERMS"]);
    assert.deepEqual(agencyA.states[PERFORMANCE_EVIDENCE_STATES.EVALUATION].contract_ids, ["CT-EVALUATION"]);
    const href = performanceEvidenceDrillThroughHref({ agency: "Agency A", evidence_state: PERFORMANCE_EVIDENCE_STATES.TERMS });
    assert.equal(href, "/browse/contracts/?mode=award&ap_agency=Agency+A&ap_evidence_state=has-accessible-performance-terms");
    assert.equal(filterPerformanceEvidenceCoverage(projection.rows, { evidence_state: PERFORMANCE_EVIDENCE_STATES.NONE }).length, 2);
  });

  it("does not turn financial visibility or unresolved evidence into a performance claim", () => {
    const projection = projectPerformanceEvidenceCoverage(contractRows, evidence);
    assertNoPerformanceOverclaim(projection);
    assert.equal(projection.rows[0].financial_fact, "registered_contract");
    assert.equal(projection.rows[0].evidence_state, PERFORMANCE_EVIDENCE_STATES.TERMS);
    assert.equal(projection.rows.find((row) => row.prime_contract_id === "CT-INVALID").evidence_state, PERFORMANCE_EVIDENCE_STATES.NONE);
    assert.match(projection.absence_scope, /does not establish.*vendor failed.*outcome/i);
    assert.throws(() => assertNoPerformanceOverclaim({ evidence_state: PERFORMANCE_EVIDENCE_STATES.NONE, performance_score: 0 }), /forbidden field/);
  });

  it("rejects located evidence without an exact HTTPS source passage", () => {
    const projection = projectPerformanceEvidenceCoverage(
      [{ prime_contract_id: "CT-1", current_registered_amount: 10 }],
      [{ prime_contract_id: "CT-1", evidence_items: [{ kind: "performance_terms", source_passage: { url: "https://example.test/a.pdf", locator: "", excerpt: "missing locator" } }] }],
    );
    assert.equal(projection.rows[0].evidence_state, PERFORMANCE_EVIDENCE_STATES.NONE);
    assert.equal(projection.rows[0].unresolved, true);
  });

  it("normalizeAnalyticalContractRow keeps Checkbook's prime vendor M/WBE category as published", () => {
    assert.equal(normalizeAnalyticalContractRow({ id: "CT-M", vendor: "V", mwbe_category: "Asian American" }).prime_vendor_mwbe_category, "Asian American");
    assert.equal(normalizeAnalyticalContractRow({ id: "CT-X", vendor: "V", mwbe: "Non-M/WBE" }).prime_vendor_mwbe_category, "Non-M/WBE");
    assert.equal(normalizeAnalyticalContractRow({ id: "CT-N", vendor: "V" }).prime_vendor_mwbe_category, null);
  });
});
