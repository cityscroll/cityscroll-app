import {
  ANALYTICAL_PROJECTION_SCHEMA,
  REGISTERED_CONTRACT_PROJECTION,
  UNKNOWN_DIMENSION_LABEL,
  assertSupportedProjection,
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

export function normalizeAnalyticalContractRow(row) {
  const contractId = String(row?.prime_contract_id || row?.contract_id || row?.id || "").trim();
  if (!contractId) return null;
  const registeredDate = row?.registered || row?.registration_date || null;
  const startDate = row?.start || row?.start_date || null;
  const current = Number(row?.current ?? row?.current_amount ?? row?.current_registered_amount);
  const original = Number(row?.original ?? row?.original_amount ?? row?.original_registered_amount);
  const registrationFiscalYearValue = row?.registration_fiscal_year
    ?? registrationFiscalYear(registeredDate);
  // Recompute from the two published dates so a stale or hand-authored lag
  // can never turn a missing-date row into an eligible observation.
  const registrationLagDays = registrationLagDaysBetween(registeredDate, startDate);
  const hasRegistrationLag = Number.isFinite(registrationLagDays);
  return {
    prime_contract_id: contractId,
    agency: row?.agency || null,
    prime_vendor: row?.prime_vendor || row?.vendor || null,
    pin: row?.pin || row?.prime_contract_pin || null,
    registration_date: registeredDate || null,
    start_date: startDate || null,
    registration_fiscal_year: Number.isInteger(Number(registrationFiscalYearValue))
      ? Number(registrationFiscalYearValue) : null,
    contract_amount_band: row?.contract_amount_band || contractAmountBand(current),
    award_method: row?.award_method || row?.awardMethod || null,
    // Checkbook's prime_vendor_mwbe_category, kept as Checkbook records it (organization record M/WBE block).
    prime_vendor_mwbe_category: row?.prime_vendor_mwbe_category ?? row?.mwbe_category ?? row?.mwbe ?? null,
    industry: row?.industry || row?.prime_contract_industry || null,
    contract_purpose: row?.contract_purpose || row?.purpose || row?.prime_contract_purpose || null,
    document_code: row?.document_code || row?.documentCode || null,
    contract_version: row?.contract_version || row?.contractVersion || null,
    parent_contract_id: row?.parent_contract_id || row?.parentContractId || null,
    registration_lag_days: hasRegistrationLag ? registrationLagDays : null,
    registration_timing: row?.registration_timing
      || (hasRegistrationLag
        ? Number(registrationLagDays) > 0 ? "retroactive" : "early_on_time"
        : null),
    current_registered_amount: Number.isFinite(current) ? current : null,
    original_registered_amount: Number.isFinite(original) ? original : null,
    source_fiscal_years: Array.isArray(row?.source_fiscal_years) ? [...row.source_fiscal_years] : [],
    source: "checkbook-contracts",
    ...(row?.date_ownership ? { date_ownership: row.date_ownership } : {}),
    ...(row?.city_record_match ? { city_record_match: row.city_record_match } : {}),
  };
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

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function nearestRank(values, percentile) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.max(0, Math.ceil(sorted.length * percentile) - 1)];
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

function observedContractVersion(row) {
  const version = row?.contract_version;
  if (version == null || String(version).trim() === "") return "";
  return String(version).trim();
}

function registrationCohortKey(row) {
  const id = String(row?.prime_contract_id || "").trim();
  if (!id) return null;
  return `${id}\u0000${observedContractVersion(row)}`;
}

function vendorRecordType(row) {
  return String(row?.vendor_record_type || row?.vendorRecordType || "").trim().toLowerCase();
}

function isPrimeDateOwner(row) {
  if (vendorRecordType(row) === "prime vendor") return true;
  return row?.date_ownership?.owner === "prime_vendor_slice";
}

function isSubvendorSlice(row) {
  const type = vendorRecordType(row);
  if (type === "sub vendor" || type === "subvendor") return true;
  return row?.date_ownership?.owner === "subvendor_slice";
}

function publishedCivilLag(row) {
  return registrationLagDaysBetween(
    row?.registration_date ?? row?.registered,
    row?.start_date ?? row?.start,
  );
}

function primeDatesConflict(row) {
  return row?.registration_prime_date_conflict === true
    || row?.date_ownership?.prime_dates_conflict === true;
}

function observationsConflict(row) {
  return Boolean(
    row?.date_ownership?.conflicting_start_date_observations
    || row?.date_ownership?.conflicting_registration_date_observations,
  );
}

function classifyRegistrationRow(row) {
  if (primeDatesConflict(row)) return { status: "conflicting", lag: null };
  const lag = publishedCivilLag(row);
  if (Number.isFinite(lag)) return { status: "eligible", lag };
  // A conflict flag with no usable prime-owned pair means the prime dates
  // were withheld. A subvendor disagreement that still has one prime pair
  // is eligible above and is not reclassified here.
  if (observationsConflict(row)) return { status: "conflicting", lag: null };
  return { status: "missing", lag: null };
}

/**
 * One prime-owned civil-day cohort. Repeated imports of the same contract and
 * version collapse. A later observed version stays its own member. Subvendor
 * dates never replace a prime pair. Two prime pairs that disagree are held
 * out of both rates.
 */
export function reconcileRegistrationCohort(rows) {
  const groups = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = registrationCohortKey(row);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const cohort = [];
  for (const members of groups.values()) {
    if (members.length === 1 && members[0]?.registration_cohort_status) {
      cohort.push(members[0]);
      continue;
    }
    const primes = members.filter(isPrimeDateOwner);
    const neutrals = members.filter((row) => !isSubvendorSlice(row));
    const dateOwners = primes.length ? primes : (neutrals.length ? neutrals : members);
    const classified = dateOwners.map((row) => ({ row, ...classifyRegistrationRow(row) }));
    const eligible = classified.filter((entry) => entry.status === "eligible");
    const distinctPairs = new Set(eligible.map((entry) => `${entry.lag}`));
    let status = "missing";
    let lag = null;
    let representative = dateOwners[0];
    if (eligible.length && distinctPairs.size > 1) {
      status = "conflicting";
    } else if (eligible.length === 1 || distinctPairs.size === 1) {
      status = "eligible";
      lag = eligible[0].lag;
      representative = eligible[0].row;
    } else if (classified.some((entry) => entry.status === "conflicting")) {
      status = "conflicting";
    }
    cohort.push({
      ...representative,
      registration_lag_days: status === "eligible" ? lag : null,
      registration_cohort_status: status,
      registration_prime_date_conflict: status === "conflicting",
    });
  }
  return cohort;
}

export function registrationTimingSummary(rows) {
  const uniqueRows = reconcileRegistrationCohort(rows);
  const eligibleRows = uniqueRows.filter((row) => row.registration_cohort_status === "eligible"
    && Number.isFinite(Number(row.registration_lag_days)));
  const conflictingCount = uniqueRows.filter((row) => row.registration_cohort_status === "conflicting").length;
  const missingDateCount = uniqueRows.length - eligibleRows.length - conflictingCount;
  const lags = eligibleRows.map((row) => Number(row.registration_lag_days));
  const retroactiveCount = lags.filter((lag) => lag > 0).length;
  const overBadgeCount = lags.filter((lag) => lag > REGISTRATION_BADGE_MIN_DAYS).length;
  const intermediateCount = lags.filter((lag) => lag > 0 && lag <= REGISTRATION_BADGE_MIN_DAYS).length;
  const dayBands = {
    before_start: lags.filter((lag) => lag < 0).length,
    same_day: lags.filter((lag) => lag === 0).length,
    one_through_thirty: intermediateCount,
    over_thirty: overBadgeCount,
  };
  const unknownCount = missingDateCount + conflictingCount;
  const share = (count) => (eligibleRows.length ? count / eligibleRows.length : null);
  return {
    total_contract_count: uniqueRows.length,
    eligible_contract_count: eligibleRows.length,
    missing_date_contract_count: missingDateCount,
    conflicting_prime_date_contract_count: conflictingCount,
    unknown_contract_count: unknownCount,
    retroactive_contract_count: retroactiveCount,
    positive_lag_contract_count: retroactiveCount,
    over_30_day_contract_count: overBadgeCount,
    intermediate_positive_contract_count: intermediateCount,
    early_on_time_contract_count: lags.filter((lag) => lag <= 0).length,
    retroactive_share: share(retroactiveCount),
    positive_lag_share: share(retroactiveCount),
    over_30_day_share: share(overBadgeCount),
    missing_date_share: uniqueRows.length ? missingDateCount / uniqueRows.length : null,
    // Signed nearest-rank median and nearest-rank p90 of the eligible lags.
    // Negative, zero, and positive lags stay signed; withheld rows are absent.
    median_lag_days: nearestRank(lags, 0.5),
    p75_lag_days: nearestRank(lags, 0.75),
    p90_lag_days: nearestRank(lags, 0.9),
    day_bands: dayBands,
    excluded_row_count: unknownCount,
    prefilter: REGISTRATION_TIMING_PREFILTER,
    reconciled: true,
  };
}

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

export const REGISTRATION_LAG_THRESHOLDS = Object.freeze([90, 365, 730]);
export const REGISTRATION_LAG_CONTROL_STRATA = Object.freeze([
  "standard_prime",
  "discretionary_or_mandated",
  "master_agreement_order",
  "renewal_or_extension",
]);

const DISCRETIONARY_OR_MANDATED_MARKERS = Object.freeze([
  "BORO NEEDS",
  "DISCRETIONARY",
  "COUNCIL",
  "LINE ITEM",
  "GOVERNMENT TO GOVERNMENT",
  "REQUIRED SOURCE",
  "GOV'T MANDATE",
  "GOVT MANDATE",
]);
const MASTER_AGREEMENT_ORDER_CODES = new Set(["CTA1", "DO1", "PO1"]);
const RENEWAL_OR_EXTENSION_MARKERS = Object.freeze(["RENEWAL", "EXTENSION", "EXTN"]);

/**
 * Partition a registered contract into mutually exclusive control strata so
 * discretionary allocations, master-agreement orders, and renewals/extensions
 * can be read separately from standard prime registrations.
 */
export function classifyRegistrationLagControlStratum(row) {
  const method = String(row?.award_method || "").trim().toUpperCase();
  if (method && DISCRETIONARY_OR_MANDATED_MARKERS.some((marker) => method.includes(marker))) {
    return "discretionary_or_mandated";
  }
  const docCode = String(row?.document_code || "").trim().toUpperCase();
  if (docCode && MASTER_AGREEMENT_ORDER_CODES.has(docCode)) {
    return "master_agreement_order";
  }
  if (method && RENEWAL_OR_EXTENSION_MARKERS.some((marker) => method.includes(marker))) {
    return "renewal_or_extension";
  }
  return "standard_prime";
}

function summarizeLagBucket(eligibleRows) {
  const lags = eligibleRows.map((row) => Number(row.registration_lag_days));
  const count = lags.length;
  const over30 = lags.filter((lag) => lag > REGISTRATION_BADGE_MIN_DAYS).length;
  const over90 = lags.filter((lag) => lag > 90).length;
  const over365 = lags.filter((lag) => lag > 365).length;
  const over730 = lags.filter((lag) => lag > 730).length;
  return {
    eligible_contract_count: count,
    after_start_count: lags.filter((lag) => lag > 0).length,
    over_30_days_count: over30,
    over_90_days_count: over90,
    over_365_days_count: over365,
    over_730_days_count: over730,
    over_365_share: count ? over365 / count : null,
    over_730_share: count ? over730 / count : null,
    median_lag_days: nearestRank(lags, 0.5),
    p90_lag_days: nearestRank(lags, 0.9),
  };
}

/**
 * Compute threshold-stratified registration timing (>90d, >365d, >730d) across
 * mutually exclusive method and document-code control strata on the reconciled
 * prime-owned cohort.
 */
export function registrationLagStratification(rows) {
  const uniqueRows = reconcileRegistrationCohort(rows);
  const eligibleRows = uniqueRows.filter((row) => row.registration_cohort_status === "eligible"
    && Number.isFinite(Number(row.registration_lag_days)));
  const buckets = Object.fromEntries(REGISTRATION_LAG_CONTROL_STRATA.map((name) => [name, []]));
  const docBuckets = new Map();
  for (const row of eligibleRows) {
    buckets[classifyRegistrationLagControlStratum(row)].push(row);
    const doc = String(row?.document_code || "").trim().toUpperCase() || "UNKNOWN";
    if (!docBuckets.has(doc)) docBuckets.set(doc, []);
    docBuckets.get(doc).push(row);
  }
  const strata = {};
  for (const name of REGISTRATION_LAG_CONTROL_STRATA) {
    strata[name] = summarizeLagBucket(buckets[name]);
  }
  const byDocumentCode = {};
  for (const doc of [...docBuckets.keys()].sort()) {
    const lags = docBuckets.get(doc).map((row) => Number(row.registration_lag_days));
    byDocumentCode[doc] = {
      eligible_contract_count: lags.length,
      over_90_days_count: lags.filter((lag) => lag > 90).length,
      over_365_days_count: lags.filter((lag) => lag > 365).length,
      over_730_days_count: lags.filter((lag) => lag > 730).length,
    };
  }
  return {
    total_contract_count: uniqueRows.length,
    withheld_contract_count: uniqueRows.length - eligibleRows.length,
    thresholds_days: [...REGISTRATION_LAG_THRESHOLDS],
    all_eligible: summarizeLagBucket(eligibleRows),
    strata,
    by_document_code: byDocumentCode,
    controls_note: "Separates discretionary/mandated awards, master-agreement orders (CTA1/DO1/PO1), and renewals/extensions from standard prime contracts. Signed lag compares published registration_date against start_date on the current registered version; a positive lag does not establish unauthorized work.",
  };
}

export function groupAnalyticalContracts(rows, { groupBy = "agency", measure = "current", topN = 10 } = {}) {
  const dimension = ANALYTICAL_GROUPS[groupBy] || groupBy;
  const measureId = ANALYTICAL_MEASURES[measure] || measure;
  assertSupportedProjection({ fact: "registered_contract", measure: measureId, dimension });
  const groups = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const label = readerDimensionValue(row?.[dimension]);
    if (!groups.has(label)) groups.set(label, { label, contract_ids: [], rows: [] });
    const group = groups.get(label);
    group.rows.push(row);
    group.contract_ids.push(row.prime_contract_id);
  }
  const result = [...groups.values()].map((group) => {
    const current = group.rows.map((row) => Number(row.current_registered_amount)).filter(Number.isFinite);
    const original = group.rows.map((row) => Number(row.original_registered_amount)).filter(Number.isFinite);
    return {
      label: group.label,
      contract_ids: group.contract_ids,
      contract_count: new Set(group.contract_ids).size,
      sum_current_registered_amount: current.reduce((sum, value) => sum + value, 0),
      sum_original_registered_amount: original.reduce((sum, value) => sum + value, 0),
      median_current_registered_amount: median(current),
      ...registrationTimingSummary(group.rows),
    };
  });
  const valueKey = measureId === "unique_contract_count" ? "contract_count"
    : measureId === "sum_original_registered_amount" ? "sum_original_registered_amount"
      : measureId === "median_current_registered_amount" ? "median_current_registered_amount"
        : "sum_current_registered_amount";
  result.sort((a, b) => (Number(b[valueKey]) || 0) - (Number(a[valueKey]) || 0) || a.label.localeCompare(b.label));
  return { groups: result, shown_groups: result.slice(0, Math.max(1, Number(topN) || 10)), value_key: valueKey };
}

function uniqueAnalyticalRows(rows) {
  const unique = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = String(row?.prime_contract_id || "").trim();
    if (id && !unique.has(id)) unique.set(id, row);
  }
  return [...unique.values()];
}

function shareOf(value, denominator) {
  return denominator > 0 ? value / denominator : 0;
}

/**
 * Calculate an auditable agency → prime-vendor concentration view.
 * The denominator is always the explicit selected-scope value total, including
 * unclassified vendor rows; top-N shares rank named vendors only.
 */
export function vendorConcentration(rows, { measure = "current", topN = 10 } = {}) {
  const valueField = ANALYTICAL_VALUE_MEASURES[measure] || measure;
  if (!Object.values(ANALYTICAL_VALUE_MEASURES).includes(valueField)) {
    throw new Error(`Unsupported vendor concentration measure: ${measure}`);
  }
  const uniqueRows = uniqueAnalyticalRows(rows);
  const groups = new Map();
  let excludedValueCount = 0;
  for (const row of uniqueRows) {
    const value = Number(row?.[valueField]);
    if (!Number.isFinite(value)) {
      excludedValueCount += 1;
      continue;
    }
    const label = readerDimensionValue(row?.prime_vendor);
    if (!groups.has(label)) groups.set(label, {
      label,
      vendor_name: label === UNKNOWN_DIMENSION_LABEL ? null : label,
      contract_ids: [],
      registered_value: 0,
    });
    const group = groups.get(label);
    group.registered_value += value;
    group.contract_ids.push(row.prime_contract_id);
  }
  const denominator = [...groups.values()].reduce((sum, group) => sum + group.registered_value, 0);
  const unclassified = groups.get(UNKNOWN_DIMENSION_LABEL) || {
    label: UNKNOWN_DIMENSION_LABEL,
    vendor_name: null,
    contract_ids: [],
    registered_value: 0,
  };
  const named = [...groups.values()]
    .filter((group) => group.label !== UNKNOWN_DIMENSION_LABEL)
    .sort((left, right) => right.registered_value - left.registered_value
      || left.label.localeCompare(right.label));
  const vendors = named.concat(unclassified.registered_value || unclassified.contract_ids.length ? [unclassified] : [])
    .map((group, index) => ({
      label: group.label,
      vendor_name: group.vendor_name,
      contract_ids: [...group.contract_ids],
      contract_count: new Set(group.contract_ids).size,
      registered_value: group.registered_value,
      share: shareOf(group.registered_value, denominator),
      rank: group.label === UNKNOWN_DIMENSION_LABEL ? null : index + 1,
      unclassified: group.label === UNKNOWN_DIMENSION_LABEL,
    }));
  const namedValue = (count) => named.slice(0, count).reduce((sum, group) => sum + group.registered_value, 0);
  return {
    measure,
    value_field: valueField,
    vendors,
    denominator,
    denominator_contract_count: uniqueRows.length,
    denominator_value_count: uniqueRows.length - excludedValueCount,
    excluded_value_count: excludedValueCount,
    unclassified_value: unclassified.registered_value,
    unclassified_share: shareOf(unclassified.registered_value, denominator),
    top_5_value: namedValue(5),
    top_5_share: shareOf(namedValue(5), denominator),
    top_10_value: namedValue(10),
    top_10_share: shareOf(namedValue(10), denominator),
  };
}

export const PUBLIC_OR_QUASI_PUBLIC_VENDOR_MARKERS = Object.freeze([
  "NEW YORK CITY ECONOMIC DEVELOPMENT",
  "ECONOMIC DEVELOPMENT CORP",
  "NYCEDC",
  "HEALTH AND HOSPITALS",
  "HEALTH + HOSPITALS",
  "NEW YORK CITY HOUSING AUTHORITY",
  "NYCHA",
  "TRUST FOR GOVERNORS ISLAND",
  "GOVERNORS ISLAND CORPORATION",
  "BROOKLYN NAVY YARD DEVELOPMENT",
  "BROOKLYN BRIDGE PARK",
  "HUDSON RIVER PARK",
  "BATTERY PARK CITY",
  "METROPOLITAN TRANSPORTATION",
  "PORT AUTHORITY",
  "NEW YORK STATE",
  "CITY UNIVERSITY OF NEW YORK",
  "RESEARCH FOUNDATION OF CUNY",
  "FUND FOR THE CITY OF NEW YORK",
  "NEW YORK PUBLIC LIBRARY",
  "BROOKLYN PUBLIC LIBRARY",
  "QUEENS BOROUGH PUBLIC LIBRARY",
  "CONSOLIDATED EDISON",
  "CON EDISON",
  "VERIZON",
  "NATIONAL GRID",
]);

function normalizedVendorLabel(value) {
  return String(value || "").toUpperCase().replace(/[^A-Z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}

export function isPublicOrQuasiPublicVendor(vendorName) {
  const normalized = normalizedVendorLabel(vendorName);
  if (!normalized) return false;
  return PUBLIC_OR_QUASI_PUBLIC_VENDOR_MARKERS.some((marker) => normalized.includes(marker));
}

function emergencyDocumentCode(row) {
  const explicit = String(row?.document_code || "").trim().toUpperCase();
  if (explicit) return explicit;
  const id = String(row?.prime_contract_id || "").trim().toUpperCase();
  const match = /^(MMA1|CTA1|MA1|CT1|DO1|PO1)(?=[0-9-])/.exec(id);
  return match ? match[1] : "";
}

/**
 * Controlled emergency-procurement vendor concentration. Separates child orders
 * (CTA1/DO1/PO1) and public/quasi-public entities from private prime emergency
 * contracts, reports both registered-ceiling dollar share and contract-count
 * concentration, and attaches bounded payment coverage when payment rows are
 * supplied without treating unmatched contracts outside those fiscal years as zero-paid.
 */
export function emergencyVendorConcentration(rows, { measure = "current", topN = 10, payments = null } = {}) {
  const valueField = ANALYTICAL_VALUE_MEASURES[measure] || measure;
  if (!Object.values(ANALYTICAL_VALUE_MEASURES).includes(valueField)) {
    throw new Error(`Unsupported emergency vendor concentration measure: ${measure}`);
  }
  const limit = Math.max(1, Number(topN) || 10);
  const uniqueRows = uniqueAnalyticalRows(rows);
  const emergencyRows = uniqueRows.filter((row) => String(row?.award_method || "").toUpperCase().includes("EMERGENCY"));

  let allEmergencyValue = 0;
  let childOrderCount = 0;
  let childOrderValue = 0;
  let publicEntityCount = 0;
  let publicEntityValue = 0;
  const privateRows = [];

  for (const row of emergencyRows) {
    const value = Number(row?.[valueField]);
    const numericValue = Number.isFinite(value) ? value : 0;
    allEmergencyValue += numericValue;
    const docCode = emergencyDocumentCode(row);
    if (MASTER_AGREEMENT_ORDER_CODES.has(docCode)) {
      childOrderCount += 1;
      childOrderValue += numericValue;
      continue;
    }
    if (isPublicOrQuasiPublicVendor(row?.prime_vendor)) {
      publicEntityCount += 1;
      publicEntityValue += numericValue;
      continue;
    }
    privateRows.push(row);
  }

  const hasPayments = Array.isArray(payments);
  const paidByContract = new Map();
  const observedPaymentFYs = new Set();
  if (hasPayments) {
    for (const payment of payments) {
      const fy = Number(payment?.fiscal_year);
      if (Number.isInteger(fy)) observedPaymentFYs.add(fy);
      const cid = String(payment?.contract_id || payment?.prime_contract_id || "").trim();
      const amt = Number(payment?.actual_payment_amount ?? payment?.check_amount ?? payment?.amount);
      if (!cid || !Number.isFinite(amt)) continue;
      paidByContract.set(cid, (paidByContract.get(cid) || 0) + amt);
    }
  }

  const vendorMap = new Map();
  let privateDenominator = 0;
  let excludedValueCount = 0;
  let matchedPaymentContracts = 0;
  let observedPaidTotal = 0;
  for (const row of privateRows) {
    const value = Number(row?.[valueField]);
    if (!Number.isFinite(value)) {
      excludedValueCount += 1;
      continue;
    }
    privateDenominator += value;
    const label = readerDimensionValue(row?.prime_vendor);
    if (!vendorMap.has(label)) {
      vendorMap.set(label, {
        label,
        vendor_name: label === UNKNOWN_DIMENSION_LABEL ? null : label,
        contract_ids: [],
        agencies: new Set(),
        registered_value: 0,
        matched_payment_contracts: 0,
        observed_paid_amount: 0,
      });
    }
    const entry = vendorMap.get(label);
    entry.contract_ids.push(row.prime_contract_id);
    entry.registered_value += value;
    const agency = readerDimensionValue(row?.agency);
    if (agency !== UNKNOWN_DIMENSION_LABEL) entry.agencies.add(agency);
    if (hasPayments && paidByContract.has(row.prime_contract_id)) {
      const paid = paidByContract.get(row.prime_contract_id);
      entry.matched_payment_contracts += 1;
      entry.observed_paid_amount += paid;
      matchedPaymentContracts += 1;
      observedPaidTotal += paid;
    }
  }

  const namedVendors = [...vendorMap.values()].filter((entry) => entry.label !== UNKNOWN_DIMENSION_LABEL);
  const totalPrivateContracts = privateRows.length;
  const toPublicVendor = (entry, rank) => ({
    rank,
    label: entry.label,
    vendor_name: entry.vendor_name,
    contract_count: new Set(entry.contract_ids).size,
    registered_value: entry.registered_value,
    value_share: shareOf(entry.registered_value, privateDenominator),
    count_share: shareOf(new Set(entry.contract_ids).size, totalPrivateContracts),
    agencies: [...entry.agencies].sort(),
    ...(hasPayments ? {
      matched_payment_contracts: entry.matched_payment_contracts,
      observed_paid_amount: entry.matched_payment_contracts > 0 ? entry.observed_paid_amount : null,
    } : {}),
  });

  const byValue = [...namedVendors].sort((a, b) => b.registered_value - a.registered_value || a.label.localeCompare(b.label));
  const byCount = [...namedVendors].sort((a, b) => new Set(b.contract_ids).size - new Set(a.contract_ids).size || b.registered_value - a.registered_value || a.label.localeCompare(b.label));
  const sumTopValue = (count) => byValue.slice(0, count).reduce((sum, entry) => sum + entry.registered_value, 0);
  const sumTopCount = (count) => byCount.slice(0, count).reduce((sum, entry) => sum + new Set(entry.contract_ids).size, 0);

  return {
    measure,
    value_field: valueField,
    all_emergency_contract_count: emergencyRows.length,
    all_emergency_registered_value: allEmergencyValue,
    controls: {
      child_order_count: childOrderCount,
      child_order_value: childOrderValue,
      public_or_quasi_public_count: publicEntityCount,
      public_or_quasi_public_value: publicEntityValue,
    },
    private_prime_emergencies: {
      contract_count: totalPrivateContracts,
      vendor_count: namedVendors.length,
      repeat_vendor_count: namedVendors.filter((entry) => new Set(entry.contract_ids).size >= 2).length,
      denominator: privateDenominator,
      excluded_value_count: excludedValueCount,
      top_5_value: sumTopValue(5),
      top_5_value_share: shareOf(sumTopValue(5), privateDenominator),
      top_10_value: sumTopValue(10),
      top_10_value_share: shareOf(sumTopValue(10), privateDenominator),
      top_2_count: sumTopCount(2),
      top_2_count_share: shareOf(sumTopCount(2), totalPrivateContracts),
      top_5_count: sumTopCount(5),
      top_5_count_share: shareOf(sumTopCount(5), totalPrivateContracts),
      top_by_value: byValue.slice(0, limit).map((entry, idx) => toPublicVendor(entry, idx + 1)),
      top_by_count: byCount.slice(0, limit).map((entry, idx) => toPublicVendor(entry, idx + 1)),
    },
    payment_coverage: hasPayments ? {
      status: "bounded_fiscal_years",
      observed_fiscal_years: [...observedPaymentFYs].sort((a, b) => a - b),
      matched_contract_count: matchedPaymentContracts,
      unmatched_contract_count: totalPrivateContracts - matchedPaymentContracts,
      observed_paid_total: observedPaidTotal,
      note: "Registered amounts are contract ceilings, not money paid. Unmatched contracts are unobserved outside the supplied payment fiscal years, not zero-paid.",
    } : {
      status: "not_supplied",
      observed_fiscal_years: [],
      matched_contract_count: 0,
      unmatched_contract_count: totalPrivateContracts,
      observed_paid_total: null,
      note: "Registered amounts are contract ceilings, not money paid. Payment rows were not supplied.",
    },
    scope_note: "Registered amounts are contract ceilings, not actual spending. Child orders (CTA1/DO1/PO1) and public/quasi-public entities are separated from private prime emergency awards.",
  };
}

export function populationSummary(rows, { snapshot_date, population_definition } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const current = list.map((row) => Number(row.current_registered_amount)).filter(Number.isFinite);
  const years = list.map((row) => Number(row.registration_fiscal_year)).filter(Number.isInteger);
  const yearLabel = years.length ? `registration FY${Math.min(...years)}–FY${Math.max(...years)}` : "registration fiscal year unavailable";
  return {
    contract_count: new Set(list.map((row) => row.prime_contract_id)).size,
    current_registered_value: current.reduce((sum, value) => sum + value, 0),
    year_label: yearLabel,
    snapshot_date: snapshot_date || null,
    population_definition: population_definition || REGISTERED_CONTRACT_PROJECTION.source.population_basis,
  };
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

function coverageBucket(row) {
  return Object.values(CITY_RECORD_MATCHES).includes(row?.city_record_match)
    ? row.city_record_match
    : CITY_RECORD_MATCHES.missingPin;
}

function coverageStats(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const buckets = Object.fromEntries(Object.values(CITY_RECORD_MATCHES).map((bucket) => [bucket, {
    contract_count: 0,
    registered_value: 0,
  }]));
  for (const row of list) {
    const bucket = buckets[coverageBucket(row)];
    bucket.contract_count += 1;
    bucket.registered_value += Number(row?.current_registered_amount) || 0;
  }
  const matched = buckets.exact.contract_count;
  const evaluable = matched + buckets.none.contract_count;
  return {
    eligible_contract_count: list.length,
    eligible_registered_value: list.reduce((sum, row) => sum + (Number(row?.current_registered_amount) || 0), 0),
    matched_contract_count: matched,
    matched_registered_value: buckets.exact.registered_value,
    unmatched_contract_count: buckets.none.contract_count,
    unmatched_registered_value: buckets.none.registered_value,
    missing_pin_contract_count: buckets.cannot_evaluate_missing_pin.contract_count,
    missing_pin_registered_value: buckets.cannot_evaluate_missing_pin.registered_value,
    match_rate: list.length ? matched / list.length : null,
    evaluable_match_rate: evaluable ? matched / evaluable : null,
    buckets,
  };
}

/**
 * Bounded AP-06 consumer of an already-accepted cross-source receipt.
 * Cites exact City Record corroboration next to an existing exact-PIN match.
 * Never rewrites identity keys, never promotes fuzzy/related-instrument rows,
 * and never mixes registered-contract value with payment measures.
 */
export function citeCityRecordCoverageFromReceipt(row, receipt) {
  const match = row?.city_record_match;
  const exactReceipt = receipt?.relation === "exact"
    && Array.isArray(receipt?.joins)
    && receipt.joins.some((join) => join.relation === "exact" || join.status === "accepted")
    && Array.isArray(receipt?.sources)
    && receipt.sources.some((source) => String(source.source_system || "").toLowerCase() === "city_record");
  return {
    ...row,
    coverage_receipt_ref: match === CITY_RECORD_MATCHES.exact && exactReceipt
      ? receipt.schema || "cityscroll.cross_source_evidence_receipt.v1"
      : null,
  };
}

export function cityRecordCoverage(rows, { min_amount = CITY_RECORD_COVERAGE_DEFAULT_THRESHOLD, registration_fiscal_year, contract_amount_band, agency } = {}) {
  const filtered = filterAnalyticalContracts(rows, {
    min_amount,
    registration_fiscal_year,
    contract_amount_band,
    agency,
  });
  return { ...coverageStats(filtered), rows: filtered };
}

export function groupCityRecordCoverage(rows, { groupBy = "agency", min_amount = CITY_RECORD_COVERAGE_DEFAULT_THRESHOLD, registration_fiscal_year, contract_amount_band, agency } = {}) {
  const filtered = cityRecordCoverage(rows, { min_amount, registration_fiscal_year, contract_amount_band, agency }).rows;
  const dimension = ANALYTICAL_GROUPS[groupBy] || groupBy;
  const groups = new Map();
  for (const row of filtered) {
    const label = readerDimensionValue(row?.[dimension]);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(row);
  }
  const result = [...groups.entries()].map(([label, groupRows]) => ({
    label,
    ...coverageStats(groupRows),
  }));
  result.sort((a, b) => b.eligible_registered_value - a.eligible_registered_value || a.label.localeCompare(b.label));
  return { groups: result, rows: filtered };
}

export function formatRegisteredValue(value) {
  return `$${Number(value || 0).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
}

export function analyticalReaderLabel(measure = "current") {
  const id = ANALYTICAL_MEASURES[measure] || measure;
  return REGISTERED_CONTRACT_PROJECTION.measures[id]?.reader_label || "Registered contract measure";
}

export const CHECKBOOK_DIMENSION_PROFILE_FIELDS = Object.freeze([
  { id: "agency", source_tag: "prime_contracting_agency", field: "agency", usefulness: "required by AP-04" },
  { id: "prime_vendor", source_tag: "prime_vendor", field: "prime_vendor", usefulness: "required by AP-04" },
  { id: "registration_fiscal_year", source_tag: "prime_contract_registration_date", field: "registration_fiscal_year", usefulness: "required by AP-04; derived" },
  { id: "contract_amount_band", source_tag: "prime_contract_current_amount", field: "contract_amount_band", usefulness: "required by AP-04; derived" },
  { id: "award_method", source_tag: "prime_contract_award_method", field: "award_method", usefulness: "retained when published" },
  { id: "industry", source_tag: "prime_contract_industry", field: "industry", usefulness: "buyer-history comparison control" },
  { id: "contract_purpose", source_tag: "prime_contract_purpose", field: "contract_purpose", usefulness: "case inspection" },
  { id: "document_code", source_tag: "document_code", field: "document_code", usefulness: "instrument boundary" },
  { id: "contract_version", source_tag: "prime_contract_version", field: "contract_version", usefulness: "current source version semantics" },
  { id: "mwbe_category", source_tag: "prime_vendor_mwbe_category", field: "mwbe_category", usefulness: "deferred reader control" },
  { id: "duration", source_tag: "prime_contract_duration|prime_contract_term", field: "duration", usefulness: "deferred reader control" },
  { id: "includes_subvendors", source_tag: "contract_includes_sub_vendors", field: "includes_subvendors", usefulness: "deferred reader control" },
]);

export function profileDimension(rows, field) {
  const values = (Array.isArray(rows) ? rows : []).map((row) => readerDimensionValue(row?.[field]));
  const unknown = values.filter((value) => value === UNKNOWN_DIMENSION_LABEL).length;
  const counts = new Map();
  for (const value of values) {
    if (value === UNKNOWN_DIMENSION_LABEL) continue;
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  const top_values = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([value, count]) => ({ value, count }));
  return {
    field,
    row_count: values.length,
    distinct_count: counts.size,
    null_count: unknown,
    null_rate: values.length ? unknown / values.length : null,
    top_values,
  };
}
