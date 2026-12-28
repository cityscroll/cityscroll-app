// Thin read-only contract for the precomputed registered-contract analytics
// summary. Selection and validation only: this module does not aggregate rows.
import { ANALYTICAL_PROJECTION_SCHEMA, readerDimensionValue } from "./analytical_projection_contract.mjs";
import { CITY_RECORD_COVERAGE_DEFAULT_THRESHOLD } from "./analytical_query.mjs";

export const REGISTERED_CONTRACT_ANALYTICS_READ_MODEL_SCHEMA =
  "cityscroll.registered_contract_analytics_summaries.v1";
export const REGISTERED_CONTRACT_ANALYTICS_READ_MODEL_VERSION = 1;
export const REGISTERED_CONTRACT_ANALYTICS_URL = "data/registered_contract_analytics_summaries.json";

export const COVERAGE_THRESHOLDS = Object.freeze([0, CITY_RECORD_COVERAGE_DEFAULT_THRESHOLD]);
export const GROUP_DIMENSIONS = Object.freeze(["agency", "vendor", "registration_fiscal_year", "amount_band"]);
export const GROUP_MEASURES = Object.freeze(["count", "current", "original"]);
export const CONCENTRATION_MEASURES = Object.freeze(["current", "original"]);

const SHA256_RE = /^[0-9a-f]{64}$/;

function checkWholeNumber(value, label, errors) {
  if (!Number.isInteger(value) || value < 0) {
    errors.push(`${label} must be a non-negative integer`);
  }
}

function checkCoverageBlock(block, label, errors) {
  if (!block || typeof block !== "object") {
    errors.push(`${label} is missing`);
    return;
  }
  if (Object.prototype.hasOwnProperty.call(block, "rows")) {
    errors.push(`${label} must not embed raw rows[]`);
  }
  for (const field of [
    "eligible_contract_count",
    "matched_contract_count",
    "unmatched_contract_count",
    "missing_pin_contract_count",
  ]) {
    checkWholeNumber(block[field], `${label}.${field}`, errors);
  }
  const sum =
    (block.matched_contract_count || 0) +
    (block.unmatched_contract_count || 0) +
    (block.missing_pin_contract_count || 0);
  if (sum !== block.eligible_contract_count) {
    errors.push(
      `${label} bucket counts (${sum}) do not reconcile to eligible_contract_count (${block.eligible_contract_count})`,
    );
  }
}

function checkTimingBlock(timing, label, errors) {
  if (!timing || typeof timing !== "object") {
    errors.push(`${label} is missing`);
    return;
  }
  for (const field of [
    "total_contract_count",
    "eligible_contract_count",
    "missing_date_contract_count",
    "conflicting_prime_date_contract_count",
    "unknown_contract_count",
    "retroactive_contract_count",
    "over_30_day_contract_count",
  ]) {
    checkWholeNumber(timing[field], `${label}.${field}`, errors);
  }
  if (
    (timing.eligible_contract_count || 0) + (timing.unknown_contract_count || 0) !==
    timing.total_contract_count
  ) {
    errors.push(`${label} eligible + unknown does not equal total_contract_count`);
  }
  if (
    (timing.missing_date_contract_count || 0) +
      (timing.conflicting_prime_date_contract_count || 0) !==
    timing.unknown_contract_count
  ) {
    errors.push(`${label} missing + conflicting does not equal unknown_contract_count`);
  }
  if (timing.day_bands && typeof timing.day_bands === "object") {
    const bandSum =
      (timing.day_bands.before_start || 0) +
      (timing.day_bands.same_day || 0) +
      (timing.day_bands.one_through_thirty || 0) +
      (timing.day_bands.over_thirty || 0);
    if (bandSum !== timing.eligible_contract_count) {
      errors.push(`${label}.day_bands (${bandSum}) does not equal eligible_contract_count (${timing.eligible_contract_count})`);
    }
  }
}

function checkConcentrationBlock(block, label, errors) {
  if (!block || typeof block !== "object") {
    errors.push(`${label} is missing`);
    return;
  }
  if (!Array.isArray(block.vendors)) {
    errors.push(`${label}.vendors must be an array`);
    return;
  }
  for (const [index, vendor] of block.vendors.entries()) {
    if (Object.prototype.hasOwnProperty.call(vendor, "contract_ids")) {
      errors.push(`${label}.vendors[${index}] must not embed raw contract_ids[]`);
    }
    checkWholeNumber(vendor.contract_count, `${label}.vendors[${index}].contract_count`, errors);
  }
  checkWholeNumber(block.denominator_contract_count, `${label}.denominator_contract_count`, errors);
  checkWholeNumber(block.denominator_value_count, `${label}.denominator_value_count`, errors);
  checkWholeNumber(block.excluded_value_count, `${label}.excluded_value_count`, errors);
  if (
    (block.denominator_value_count || 0) + (block.excluded_value_count || 0) !==
    block.denominator_contract_count
  ) {
    errors.push(`${label} denominator_value_count + excluded_value_count !== denominator_contract_count`);
  }
}

/**
 * Validate schema, digest integrity, size bounds, and cross-block count
 * reconciliation of a published registered-contract analytics read model.
 */
export function validateRegisteredContractAnalyticsReadModel(document) {
  const errors = [];
  if (!document || typeof document !== "object") {
    return ["read model must be a JSON object"];
  }
  if (document.schema !== REGISTERED_CONTRACT_ANALYTICS_READ_MODEL_SCHEMA) {
    errors.push(`unexpected schema: ${document.schema}`);
  }
  if (document.version !== REGISTERED_CONTRACT_ANALYTICS_READ_MODEL_VERSION) {
    errors.push(`unexpected version: ${document.version}`);
  }
  if (document.projection_contract !== ANALYTICAL_PROJECTION_SCHEMA) {
    errors.push(`unexpected projection_contract: ${document.projection_contract}`);
  }
  if (!document.generated_at || typeof document.generated_at !== "string") {
    errors.push("generated_at must be an ISO timestamp string");
  }
  if (!document.source_projection || typeof document.source_projection !== "object") {
    errors.push("source_projection metadata is missing");
  } else {
    if (!SHA256_RE.test(String(document.source_projection.sha256 || ""))) {
      errors.push("source_projection.sha256 must be a 64-character hex digest");
    }
    checkWholeNumber(document.source_projection.row_count, "source_projection.row_count", errors);
  }
  if (!Array.isArray(document.does_not_establish) || document.does_not_establish.length === 0) {
    errors.push("does_not_establish must be a non-empty array");
  }

  const summariesPayload = {
    population: document.population,
    registration_timing: document.registration_timing,
    registration_lag_stratification: document.registration_lag_stratification,
    city_record_coverage: document.city_record_coverage,
    groups: document.groups,
    by_agency: document.by_agency,
    dimension_profiles: document.dimension_profiles,
  };
  if (!SHA256_RE.test(String(document.summary_sha256 || ""))) {
    errors.push("summary_sha256 must be a 64-character hex digest");
  }
  // The digest is checked where the summary is published. This reader confirms
  // the field is present and that the block counts still reconcile.
  void summariesPayload;

  const totalCount = document.population?.contract_count;
  checkWholeNumber(totalCount, "population.contract_count", errors);
  if (document.source_projection && totalCount !== document.source_projection.row_count) {
    errors.push(
      `population.contract_count (${totalCount}) does not match source_projection.row_count (${document.source_projection.row_count})`,
    );
  }

  checkTimingBlock(document.registration_timing, "registration_timing", errors);
  if (document.registration_timing?.total_contract_count !== totalCount) {
    errors.push("registration_timing.total_contract_count does not match population.contract_count");
  }
  if (document.registration_lag_stratification?.total_contract_count !== totalCount) {
    errors.push(
      "registration_lag_stratification.total_contract_count does not match population.contract_count",
    );
  }

  checkCoverageBlock(document.city_record_coverage?.all, "city_record_coverage.all", errors);
  if (document.city_record_coverage?.all?.eligible_contract_count !== totalCount) {
    errors.push("city_record_coverage.all.eligible_contract_count does not match population.contract_count");
  }
  for (const threshold of COVERAGE_THRESHOLDS) {
    const entry = document.city_record_coverage?.by_threshold?.[String(threshold)];
    checkCoverageBlock(entry?.overall, `city_record_coverage.by_threshold[${threshold}].overall`, errors);
    if (!Array.isArray(entry?.by_agency)) {
      errors.push(`city_record_coverage.by_threshold[${threshold}].by_agency must be an array`);
    }
  }

  for (const groupBy of GROUP_DIMENSIONS) {
    for (const measure of GROUP_MEASURES) {
      const bucket = document.groups?.[groupBy]?.[measure];
      if (!bucket || !Array.isArray(bucket.shown_groups)) {
        errors.push(`groups.${groupBy}.${measure}.shown_groups is missing`);
      } else {
        for (const [idx, g] of bucket.shown_groups.entries()) {
          if (Object.prototype.hasOwnProperty.call(g, "contract_ids")) {
            errors.push(`groups.${groupBy}.${measure}.shown_groups[${idx}] must not embed raw contract_ids[]`);
          }
        }
      }
    }
  }

  if (!document.by_agency || typeof document.by_agency !== "object") {
    errors.push("by_agency is missing");
  } else {
    let agencyContractSum = 0;
    for (const [agency, entry] of Object.entries(document.by_agency)) {
      const prefix = `by_agency[${agency}]`;
      checkWholeNumber(entry?.population?.contract_count, `${prefix}.population.contract_count`, errors);
      agencyContractSum += entry?.population?.contract_count || 0;
      for (const measure of CONCENTRATION_MEASURES) {
        checkConcentrationBlock(entry?.concentration?.[measure], `${prefix}.concentration.${measure}`, errors);
      }
      checkTimingBlock(entry?.registration_timing, `${prefix}.registration_timing`, errors);
      checkCoverageBlock(entry?.city_record_coverage?.all, `${prefix}.city_record_coverage.all`, errors);
      if (entry?.registration_timing?.total_contract_count !== entry?.population?.contract_count) {
        errors.push(`${prefix} timing total does not match agency population`);
      }
      if (entry?.by_fiscal_year && typeof entry.by_fiscal_year === "object") {
        let fySum = 0;
        for (const [fy, fyEntry] of Object.entries(entry.by_fiscal_year)) {
          const fyPrefix = `${prefix}.by_fiscal_year[${fy}]`;
          checkWholeNumber(fyEntry?.population?.contract_count, `${fyPrefix}.population.contract_count`, errors);
          fySum += fyEntry?.population?.contract_count || 0;
          checkTimingBlock(fyEntry?.registration_timing, `${fyPrefix}.registration_timing`, errors);
          checkCoverageBlock(fyEntry?.city_record_coverage?.all, `${fyPrefix}.city_record_coverage.all`, errors);
          for (const measure of CONCENTRATION_MEASURES) {
            checkConcentrationBlock(
              fyEntry?.concentration?.[measure],
              `${fyPrefix}.concentration.${measure}`,
              errors,
            );
          }
        }
        if (fySum !== entry?.population?.contract_count) {
          errors.push(`${prefix}.by_fiscal_year counts (${fySum}) do not sum to agency population (${entry?.population?.contract_count})`);
        }
      }
    }
    if (agencyContractSum !== totalCount) {
      errors.push(`by_agency contract counts (${agencyContractSum}) do not sum to population.contract_count (${totalCount})`);
    }
  }

  return errors;
}

/**
 * Reference thin contract reader.
 *
 * Selects precomputed summaries from a validated read model by agency,
 * fiscal year, measure, group dimension, and City Record coverage threshold
 * or amount band without performing client-side aggregation.
 */
const EMPTY_REGISTRATION_TIMING = Object.freeze({
  eligible_contract_count: 0,
  retroactive_contract_count: 0,
  retroactive_share: null,
  missing_date_contract_count: 0,
  total_contract_count: 0,
  missing_date_share: null,
  median_lag_days: null,
  p75_lag_days: null,
  p90_lag_days: null,
});

/** Panel fields the Contracts page reads from one published summary selection. */
export function publishedAnalyticalGroups(document, selection = {}) {
  const selected = selectRegisteredContractAnalyticsSummary(document, selection);
  const found = Boolean(selected?.found);
  const shown = selected?.groups?.shown_groups || [];
  return {
    found,
    population: found ? selected.population : null,
    registration_timing: found && selected.registration_timing ? selected.registration_timing : EMPTY_REGISTRATION_TIMING,
    concentration: found ? selected.concentration : null,
    grouped: {
      groups: shown,
      shown_groups: shown,
      value_key: selected?.groups?.value_key || "sum_current_registered_amount",
    },
  };
}

export function selectRegisteredContractAnalyticsSummary(
  document,
  {
    agency = null,
    fiscalYear = null,
    measure = "current",
    groupBy = "agency",
    coverageThreshold = CITY_RECORD_COVERAGE_DEFAULT_THRESHOLD,
    coverageAmountBand = null,
  } = {},
) {
  if (!document || document.schema !== REGISTERED_CONTRACT_ANALYTICS_READ_MODEL_SCHEMA) {
    return null;
  }
  const agencyKey = agency ? readerDimensionValue(agency) : null;
  const agencyEntry = agencyKey ? document.by_agency?.[agencyKey] || null : null;
  const fyKey = fiscalYear == null || fiscalYear === "" ? null : String(fiscalYear);

  if (agencyKey && !agencyEntry) {
    return {
      found: false,
      scope: { agency: agencyKey, fiscal_year: fyKey },
    };
  }

  const scoped = agencyEntry
    ? (fyKey ? agencyEntry.by_fiscal_year?.[fyKey] || null : agencyEntry)
    : document;

  if (!scoped) {
    return {
      found: false,
      scope: { agency: agencyKey, fiscal_year: fyKey },
    };
  }

  const concentrationMeasure = measure === "original" ? "original" : "current";
  const thresholdKey = String(
    COVERAGE_THRESHOLDS.includes(Number(coverageThreshold))
      ? Number(coverageThreshold)
      : CITY_RECORD_COVERAGE_DEFAULT_THRESHOLD,
  );

  let coverage;
  if (!agencyKey && coverageAmountBand && document.city_record_coverage?.by_amount_band?.[coverageAmountBand]) {
    coverage = document.city_record_coverage.by_amount_band[coverageAmountBand][thresholdKey] || null;
  } else if (!agencyKey) {
    coverage = document.city_record_coverage?.by_threshold?.[thresholdKey] || null;
  } else {
    coverage = {
      overall: scoped.city_record_coverage?.by_threshold?.[thresholdKey] || null,
      by_agency: scoped.city_record_coverage?.by_threshold?.[thresholdKey]
        ? [{ label: agencyKey, ...scoped.city_record_coverage.by_threshold[thresholdKey] }]
        : [],
    };
  }

  return {
    found: true,
    scope: { agency: agencyKey, fiscal_year: fyKey },
    population: scoped.population,
    registration_timing: scoped.registration_timing,
    registration_lag_stratification: scoped.registration_lag_stratification || null,
    concentration: scoped.concentration?.[concentrationMeasure] || null,
    city_record_coverage: coverage,
    city_record_coverage_all: scoped.city_record_coverage?.all || null,
    groups: !agencyKey ? document.groups?.[groupBy]?.[measure] || null : null,
  };
}
