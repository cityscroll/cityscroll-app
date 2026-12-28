// Minimal public-contract registered-contract analytical projection shared by
// the static Contracts surface, buyer contracting history views, and the
// `contracts.analysis@1` capability boundary.
import {
  ANALYTICAL_PROJECTION_SCHEMA,
  readerDimensionValue,
} from "./analytical_projection_contract.mjs";

export const ANALYTICAL_PROJECTION_URL = "data/analytics_registered_contracts.json";
export const ANALYTICAL_GROUPS = Object.freeze({
  agency: "agency",
  vendor: "prime_vendor",
  registration_fiscal_year: "registration_fiscal_year",
  amount_band: "contract_amount_band",
});
export const ANALYTICAL_PROJECTION_QUERY_KEYS = Object.freeze([
  "ap_fact", "ap_payment_view", "ap_agency", "ap_vendor", "ap_fy", "ap_amount_band", "ap_min", "ap_max",
  "retroactive", "ap_city_record_match", "ap_evidence_state", "ap_contract_id",
  "ap_award_method", "ap_industry", "ap_cases", "ap_inspect",
  // Comparison population drill-through (site/research_compare.mjs): unit, subject,
  // release and the reader's date cut travel with analytical filters on return.
  "rc_unit", "rc_subject", "rc_release", "as_of", "known_as_of", "release",
]);
export const ANALYTICAL_MEASURES = Object.freeze({
  count: "unique_contract_count",
  current: "sum_current_registered_amount",
  original: "sum_original_registered_amount",
});
export const ANALYTICAL_VALUE_MEASURES = Object.freeze({
  current: "current_registered_amount",
  original: "original_registered_amount",
});
export const CITY_RECORD_MATCHES = Object.freeze({
  exact: "exact",
  none: "none",
  missingPin: "cannot_evaluate_missing_pin",
});
export const CITY_RECORD_COVERAGE_DEFAULT_THRESHOLD = 100000;

/** Preserve analytical drill-through parameters while a document URL crosses the shared scope hash. */
export function preserveAnalyticalProjectionQuery(source, target) {
  const sourceParams = new URLSearchParams(String(source || "").split("?", 2)[1] || "");
  const targetParts = String(target || "").split("?", 2);
  const targetParams = new URLSearchParams(targetParts[1] || "");
  if (targetParts[0].replace(/^#/, "") !== "money") return target;
  for (const key of ANALYTICAL_PROJECTION_QUERY_KEYS) {
    if (sourceParams.has(key)) targetParams.set(key, sourceParams.get(key));
  }
  const query = targetParams.toString();
  return `${targetParts[0]}${query ? `?${query}` : ""}`;
}

export function registrationFiscalYear(value) {
  const match = String(value || "").slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || month < 1 || month > 12 || day < 1 || day > 31) return null;
  return year + (month >= 7 ? 1 : 0);
}

export function contractAmountBand(value) {
  if (value == null || String(value).trim() === "") return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) return null;
  if (amount < 100_000) return "Under $100,000";
  if (amount < 1_000_000) return "$100,000–$999,999";
  if (amount < 10_000_000) return "$1 million–$9.99 million";
  return "$10 million or more";
}

function dateOnly(value) {
  const match = String(value || "").slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const timestamp = Date.UTC(year, month - 1, day);
  const date = new Date(timestamp);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return timestamp;
}

export function registrationLagDaysBetween(registrationDate, startDate) {
  const registration = dateOnly(registrationDate);
  const start = dateOnly(startDate);
  if (registration == null || start == null) return null;
  return Math.round((registration - start) / 86_400_000);
}

export function filterAnalyticalContracts(rows, filters = {}) {
  const min = filters.min_amount == null || filters.min_amount === "" ? null : Number(filters.min_amount);
  const max = filters.max_amount == null || filters.max_amount === "" ? null : Number(filters.max_amount);
  const fiscalYear = filters.fiscal_year ?? filters.registration_fiscal_year;
  const fy = fiscalYear == null || fiscalYear === ""
    ? null : Number(fiscalYear);
  const agency = filters.agency == null || filters.agency === "" ? null : String(filters.agency);
  const vendor = filters.prime_vendor == null || filters.prime_vendor === "" ? null : String(filters.prime_vendor);
  const contractId = filters.contract_id == null || filters.contract_id === "" ? null : String(filters.contract_id);
  const amountBand = filters.contract_amount_band || null;
  const awardMethod = filters.award_method == null || filters.award_method === "" ? null : String(filters.award_method);
  const industry = filters.industry == null || filters.industry === "" ? null : String(filters.industry);
  const retroactive = filters.retroactive == null || filters.retroactive === ""
    ? null : String(filters.retroactive).toLowerCase() === "true";
  const cityRecordMatch = filters.city_record_match || null;
  const performanceEvidenceState = filters.performance_evidence_state || filters.evidence_state || null;
  return (Array.isArray(rows) ? rows : []).filter((row) => {
    const current = Number(row?.current_registered_amount);
    if (fy != null && row.registration_fiscal_year !== fy) return false;
    if (agency != null && readerDimensionValue(row.agency) !== agency) return false;
    if (vendor != null && readerDimensionValue(row.prime_vendor) !== vendor) return false;
    if (contractId != null && readerDimensionValue(row.prime_contract_id) !== contractId) return false;
    if (amountBand && readerDimensionValue(row.contract_amount_band) !== amountBand) return false;
    if (awardMethod != null && readerDimensionValue(row.award_method) !== awardMethod) return false;
    if (industry != null && readerDimensionValue(row.industry) !== industry) return false;
    if (retroactive === true && row.registration_timing !== "retroactive") return false;
    if (retroactive === false && row.registration_timing !== "early_on_time") return false;
    if (min != null && (!Number.isFinite(current) || current < min)) return false;
    if (max != null && (!Number.isFinite(current) || current > max)) return false;
    if (cityRecordMatch && row.city_record_match !== cityRecordMatch) return false;
    if (performanceEvidenceState && row.performance_evidence_state !== performanceEvidenceState) return false;
    return true;
  });
}
/** Contract badge line: a registration is past the badge only when the lag is greater than this many civil days. */
export const REGISTRATION_BADGE_MIN_DAYS = 30;

/**
 * Cohort rule applied before any sort, page, or optional join.
 * One exact prime contract and observed version. Prime-owned civil dates
 * outrank subvendor dates. Missing dates and contradictory prime dates stay
 * out of both rates.
 */
export const REGISTRATION_TIMING_PREFILTER = Object.freeze({
  identity: "prime_contract_id+observed_contract_version",
  date_rule: "prime_owned_civil_day",
  positive_lag: "registration_lag_days > 0",
  badge_lag: `registration_lag_days > ${REGISTRATION_BADGE_MIN_DAYS}`,
  withheld_from_rates: Object.freeze(["missing_dates", "invalid_calendar_days", "contradictory_prime_dates"]),
  order: "before_sort_pagination_and_optional_joins",
});
const PRIOR_REGISTRATION_TIMING_FIELDS = Object.freeze([
  "total_contract_count",
  "eligible_contract_count",
  "missing_date_contract_count",
  "retroactive_contract_count",
  "early_on_time_contract_count",
  "retroactive_share",
  "missing_date_share",
  "median_lag_days",
  "p75_lag_days",
  "p90_lag_days",
  "excluded_row_count",
]);
/**
 * Older saved summaries and a projection contract other than the current one
 * stay on the prior positive-lag view. Missing reconciliation fields do not
 * blank that view.
 */
export function registrationTimingView(summary, document = null) {
  if (!summary || typeof summary !== "object") return null;
  const prior = {};
  for (const key of PRIOR_REGISTRATION_TIMING_FIELDS) {
    if (Object.hasOwn(summary, key)) prior[key] = summary[key];
  }
  const release = document?.projection_contract || document?.schema || null;
  const releaseMatches = release == null
    || release === ANALYTICAL_PROJECTION_SCHEMA
    || release === "cityscroll.analytics_registered_contracts.v1";
  const bands = summary.day_bands;
  const bandsSum = bands
    ? Number(bands.before_start) + Number(bands.same_day) + Number(bands.one_through_thirty) + Number(bands.over_thirty)
    : NaN;
  const reconciled = releaseMatches
    && summary.reconciled === true
    && summary.positive_lag_contract_count === summary.retroactive_contract_count
    && Number.isInteger(summary.over_30_day_contract_count)
    && Number.isInteger(summary.intermediate_positive_contract_count)
    && summary.positive_lag_contract_count === summary.over_30_day_contract_count + summary.intermediate_positive_contract_count
    && bandsSum === summary.eligible_contract_count;
  if (!reconciled) {
    return { reconciled: false, population: "unreconciled", ...prior };
  }
  return { reconciled: true, population: "reconciled", ...summary };
}
export function analyticalDrillThroughHref({ agency, prime_vendor, registration_fiscal_year, contract_amount_band, min_amount, max_amount, retroactive, city_record_match, performance_evidence_state, award_method, industry } = {}) {
  const params = new URLSearchParams({ mode: "award" });
  if (agency) params.set("ap_agency", agency);
  if (prime_vendor) params.set("ap_vendor", prime_vendor);
  if (registration_fiscal_year != null) params.set("ap_fy", String(registration_fiscal_year));
  if (contract_amount_band) params.set("ap_amount_band", contract_amount_band);
  if (award_method) params.set("ap_award_method", award_method);
  if (industry) params.set("ap_industry", industry);
  if (min_amount != null && min_amount !== "") params.set("ap_min", String(min_amount));
  if (max_amount != null && max_amount !== "") params.set("ap_max", String(max_amount));
  if (retroactive === true || String(retroactive).toLowerCase() === "true") params.set("retroactive", "true");
  if (city_record_match) params.set("ap_city_record_match", city_record_match);
  if (performance_evidence_state) params.set("ap_evidence_state", performance_evidence_state);
  return `/browse/contracts/?${params.toString()}`;
}

export function formatRegisteredValue(value) {
  return `$${Number(value || 0).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
}
