// Server-side summary builder for tests and offline fixtures.
// Request paths read site/data/registered_contract_analytics_summaries.json
// and do not call this module.
import { createHash } from "node:crypto";
import {
  ANALYTICAL_GROUPS,
  ANALYTICAL_MEASURES,
  ANALYTICAL_PROJECTION_URL,
  CHECKBOOK_DIMENSION_PROFILE_FIELDS,
  CITY_RECORD_COVERAGE_DEFAULT_THRESHOLD,
  cityRecordCoverage,
  groupAnalyticalContracts,
  groupCityRecordCoverage,
  normalizeAnalyticalContractRow,
  populationSummary,
  profileDimension,
  reconcileRegistrationCohort,
  registrationLagStratification,
  registrationTimingSummary,
  vendorConcentration,
} from "../../tools/lib/registered_contract_cohort.mjs";
import { ANALYTICAL_PROJECTION_SCHEMA, readerDimensionValue } from "../../site/analytical_projection_contract.mjs";

export const REGISTERED_CONTRACT_ANALYTICS_READ_MODEL_SCHEMA = "cityscroll.registered_contract_analytics_summaries.v1";
export const REGISTERED_CONTRACT_ANALYTICS_READ_MODEL_VERSION = 1;
const COVERAGE_THRESHOLDS = Object.freeze([0, CITY_RECORD_COVERAGE_DEFAULT_THRESHOLD]);
const COVERAGE_AMOUNT_BANDS = Object.freeze([
  "Under $100,000",
  "$100,000–$999,999",
  "$1 million–$9.99 million",
  "$10 million or more",
]);
const GROUP_DIMENSIONS = Object.freeze(Object.keys(ANALYTICAL_GROUPS));
const GROUP_MEASURES = Object.freeze(Object.keys(ANALYTICAL_MEASURES));
const CONCENTRATION_MEASURES = Object.freeze(["current", "original"]);
const DOES_NOT_ESTABLISH = Object.freeze([
  "Registration lag is the signed civil-day difference between the published registration date and contract start date on the current contract version; it does not establish unauthorized work, invoice delay, or vendor fault.",
  "City Record match coverage separates contracts with no exact notice match from contracts that cannot be evaluated because no PIN is published; an unmatched contract does not prove a notice was never published.",
  "Vendor concentration ranks named prime vendors against the explicit scoped registered-value denominator, including unclassified vendor rows; it does not establish improper award selection or subcontract distribution.",
]);
const SHA256_RE = /^[0-9a-f]{64}$/;
const DEFAULT_TOP_N = 10;
const DEFAULT_SAMPLE_LIMIT = 5;
function sha256Json(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function stripCoverageRows(coverage) {
  const { rows: _ignored, ...rest } = coverage;
  return rest;
}

function stripGroupedCoverage(grouped) {
  return grouped.groups.map(({ label, ...stats }) => ({
    label,
    ...stats,
  }));
}

function boundConcentration(concentration, { topN = DEFAULT_TOP_N, sampleLimit = DEFAULT_SAMPLE_LIMIT } = {}) {
  const named = concentration.vendors.filter((vendor) => !vendor.unclassified);
  const unclassified = concentration.vendors.filter((vendor) => vendor.unclassified);
  const boundedVendors = named
    .slice(0, topN)
    .concat(unclassified)
    .map(({ contract_ids, ...vendor }) => ({
      ...vendor,
      contract_sample: Array.isArray(contract_ids) ? [...new Set(contract_ids)].slice(0, sampleLimit) : [],
    }));
  return {
    measure: concentration.measure,
    value_field: concentration.value_field,
    vendor_count: named.length,
    vendors: boundedVendors,
    denominator: concentration.denominator,
    denominator_contract_count: concentration.denominator_contract_count,
    denominator_value_count: concentration.denominator_value_count,
    excluded_value_count: concentration.excluded_value_count,
    unclassified_value: concentration.unclassified_value,
    unclassified_share: concentration.unclassified_share,
    top_5_value: concentration.top_5_value,
    top_5_share: concentration.top_5_share,
    top_10_value: concentration.top_10_value,
    top_10_share: concentration.top_10_share,
  };
}

function boundGroupSummary(grouped, { sampleLimit = DEFAULT_SAMPLE_LIMIT } = {}) {
  return {
    value_key: grouped.value_key,
    group_count: grouped.groups.length,
    shown_groups: grouped.groups.map(({ contract_ids, prefilter: _prefilter, ...group }) => ({
      ...group,
      contract_sample: Array.isArray(contract_ids)
        ? [...new Set(contract_ids)].slice(0, sampleLimit)
        : [],
    })),
  };
}

function coverageByThresholds(rows, { includeByAgency = false, extraFilters = {} } = {}) {
  const entries = {};
  for (const threshold of COVERAGE_THRESHOLDS) {
    const overall = stripCoverageRows(
      cityRecordCoverage(rows, { min_amount: threshold, ...extraFilters }),
    );
    if (includeByAgency) {
      const grouped = groupCityRecordCoverage(rows, {
        groupBy: "agency",
        min_amount: threshold,
        ...extraFilters,
      });
      entries[String(threshold)] = {
        overall,
        by_agency: stripGroupedCoverage(grouped),
      };
    } else {
      entries[String(threshold)] = overall;
    }
  }
  return entries;
}

function normalizedRowsOf(projection) {
  const raw = Array.isArray(projection?.rows) ? projection.rows : [];
  const normalized = raw.map((row) => {
    if (row && row.prime_contract_id && Object.prototype.hasOwnProperty.call(row, "current_registered_amount")) {
      return row;
    }
    return normalizeAnalyticalContractRow(row);
  }).filter(Boolean);
  return reconcileRegistrationCohort(normalized);
}

function groupRowsBy(rows, keyFn) {
  const map = new Map();
  for (const row of rows) {
    const key = keyFn(row);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  return [...map.entries()].sort((left, right) => left[0].localeCompare(right[0]));
}

/**
 * Build the canonical precomputed registered-contract analytics read model
 * from a registered-contract projection document.
 */
export function buildRegisteredContractAnalyticsReadModel(
  projection,
  {
    generatedAt,
    sourceSha256,
    sourceSchema = projection?.schema || "cityscroll.analytics_registered_contracts.v1",
    shardCount = Array.isArray(projection?.shards) ? projection.shards.length : 0,
    topN = DEFAULT_TOP_N,
    sampleLimit = DEFAULT_SAMPLE_LIMIT,
  } = {},
) {
  if (!generatedAt || typeof generatedAt !== "string") {
    throw new TypeError("generatedAt ISO string is required");
  }
  if (!sourceSha256 || !SHA256_RE.test(sourceSha256)) {
    throw new TypeError("sourceSha256 must be a 64-character lowercase hex SHA-256");
  }

  const rows = normalizedRowsOf(projection);
  const snapshotDate = projection?.snapshot_date || generatedAt.slice(0, 10);
  const populationDefinition =
    projection?.population_definition ||
    "One row per unique registered prime contract in the published Checkbook NYC projection.";

  const population = populationSummary(rows, {
    snapshot_date: snapshotDate,
    population_definition: populationDefinition,
  });
  const registration_timing = registrationTimingSummary(rows);
  const registration_lag_stratification = registrationLagStratification(rows);

  const city_record_coverage = {
    default_threshold: CITY_RECORD_COVERAGE_DEFAULT_THRESHOLD,
    all: stripCoverageRows(cityRecordCoverage(rows, { min_amount: -Number.MAX_VALUE })),
    by_threshold: coverageByThresholds(rows, { includeByAgency: true }),
    by_amount_band: Object.fromEntries(
      COVERAGE_AMOUNT_BANDS.map((band) => [
        band,
        coverageByThresholds(rows, {
          includeByAgency: true,
          extraFilters: { contract_amount_band: band },
        }),
      ]),
    ),
  };

  const groups = Object.fromEntries(
    GROUP_DIMENSIONS.map((groupBy) => [
      groupBy,
      Object.fromEntries(
        GROUP_MEASURES.map((measure) => [
          measure,
          boundGroupSummary(groupAnalyticalContracts(rows, { groupBy, measure, topN }), {
            sampleLimit,
          }),
        ]),
      ),
    ]),
  );

  const byAgencyEntries = groupRowsBy(rows, (row) => readerDimensionValue(row.agency));
  const by_agency = Object.fromEntries(
    byAgencyEntries.map(([agencyLabel, agencyRows]) => {
      const fyEntries = groupRowsBy(agencyRows, (row) =>
        row.registration_fiscal_year == null ? "unknown" : String(row.registration_fiscal_year),
      );
      const by_fiscal_year = Object.fromEntries(
        fyEntries.map(([fyKey, fyRows]) => [
          fyKey,
          {
            population: populationSummary(fyRows, {
              snapshot_date: snapshotDate,
              population_definition: populationDefinition,
            }),
            concentration: Object.fromEntries(
              CONCENTRATION_MEASURES.map((measure) => [
                measure,
                boundConcentration(vendorConcentration(fyRows, { measure, topN }), { topN, sampleLimit }),
              ]),
            ),
            registration_timing: registrationTimingSummary(fyRows),
            city_record_coverage: {
              all: stripCoverageRows(
                cityRecordCoverage(fyRows, { min_amount: -Number.MAX_VALUE }),
              ),
              by_threshold: coverageByThresholds(fyRows, { includeByAgency: false }),
            },
          },
        ]),
      );

      return [
        agencyLabel,
        {
          population: populationSummary(agencyRows, {
            snapshot_date: snapshotDate,
            population_definition: populationDefinition,
          }),
          concentration: Object.fromEntries(
            CONCENTRATION_MEASURES.map((measure) => [
              measure,
              boundConcentration(vendorConcentration(agencyRows, { measure, topN }), { topN, sampleLimit }),
            ]),
          ),
          registration_timing: registrationTimingSummary(agencyRows),
          registration_lag_stratification: registrationLagStratification(agencyRows),
          city_record_coverage: {
            all: stripCoverageRows(
              cityRecordCoverage(agencyRows, { min_amount: -Number.MAX_VALUE }),
            ),
            by_threshold: coverageByThresholds(agencyRows, { includeByAgency: false }),
          },
          by_fiscal_year,
        },
      ];
    }),
  );

  const dimension_profiles = CHECKBOOK_DIMENSION_PROFILE_FIELDS.map((descriptor) => ({
    ...descriptor,
    profile: profileDimension(rows, descriptor.field),
  }));

  const summariesPayload = {
    population,
    registration_timing,
    registration_lag_stratification,
    city_record_coverage,
    groups,
    by_agency,
    dimension_profiles,
  };

  return {
    schema: REGISTERED_CONTRACT_ANALYTICS_READ_MODEL_SCHEMA,
    version: REGISTERED_CONTRACT_ANALYTICS_READ_MODEL_VERSION,
    projection_contract: ANALYTICAL_PROJECTION_SCHEMA,
    generated_at: generatedAt,
    snapshot_date: snapshotDate,
    source_projection: {
      schema: sourceSchema,
      url: ANALYTICAL_PROJECTION_URL,
      sha256: sourceSha256,
      row_count: rows.length,
      shard_count: shardCount,
    },
    does_not_establish: [...DOES_NOT_ESTABLISH],
    summary_sha256: sha256Json(summariesPayload),
    ...summariesPayload,
  };
}


/** One-agency summary for fixtures that publish rows but not the full read model. */
export function minimalRegisteredContractAnalyticsSummary({
  agency = "Agency A",
  contractId = "CT107120258801626",
  amount = 120000,
} = {}) {
  return {
    schema: REGISTERED_CONTRACT_ANALYTICS_READ_MODEL_SCHEMA,
    version: REGISTERED_CONTRACT_ANALYTICS_READ_MODEL_VERSION,
    population: { contract_count: 1, current_registered_value: amount },
    groups: {
      agency: {
        current: {
          value_key: "sum_current_registered_amount",
          group_count: 1,
          shown_groups: [{
            label: agency,
            contract_count: 1,
            sum_current_registered_amount: amount,
            sum_original_registered_amount: amount,
            contract_sample: [contractId],
          }],
        },
      },
    },
    city_record_coverage: {
      all: {
        eligible_contract_count: 1,
        matched_contract_count: 1,
        unmatched_contract_count: 0,
        missing_pin_contract_count: 0,
        eligible_registered_value: amount,
        matched_registered_value: amount,
        buckets: {},
      },
    },
  };
}

export function attachRegisteredContractAnalyticsSummary(projection, options = {}) {
  const summary = buildRegisteredContractAnalyticsReadModel(projection, {
    generatedAt: options.generatedAt || projection?.generated_at || "2026-01-01T00:00:00Z",
    sourceSha256: options.sourceSha256 || "0".repeat(64),
    ...options,
  });
  return { ...projection, registered_contract_analytics: summary };
}
