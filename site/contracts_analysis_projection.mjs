// Shared registered-contract analytical projection used by the static UI and
// the Worker provider. Payments deliberately stay outside this capability.

import {
  CONTRACTS_ANALYSIS_AVAILABILITY,
  CONTRACTS_ANALYSIS_CAPABILITY_REFERENCE,
  CONTRACTS_ANALYSIS_LIMITS,
  PROCUREMENT_DETAIL_NOT_RETRIEVABLE_REASON,
  PROCUREMENT_DETAIL_RESOLUTIONS,
  executeContractsAnalysis,
} from "../capabilities/contracts_analysis.mjs";
import {
  ANALYTICAL_MEASURES,
  analyticalDrillThroughHref,
  filterAnalyticalContracts,
} from "./analytical_query.mjs";
import { selectRegisteredContractAnalyticsSummary } from "./registered_contract_analytics_summary.mjs";
import {
  ANALYTICAL_PROJECTION_SCHEMA,
  REGISTERED_CONTRACT_PROJECTION,
  readerDimensionValue,
} from "./analytical_projection_contract.mjs";
import { researchResponseBytes, RESEARCH_STRUCTURED_MAX_BYTES } from "../capabilities/research_response_limits.mjs";
import { procurementCanonicalHref } from "./procurement_route.mjs";
import { resolveProcurementDetailIds } from "./procurement_detail_index.mjs";

const CONTRACT_IDENTIFIER_NOTE =
  "contract_sample[].id is the publisher registration identifier; contract.get@1 accepts contract_sample[].procurement_id. A null procurement_id and href mean no individual detail record is published. Use browse for every registration.";

/**
 * Resolve a group's contributing registration identifiers into the canonical
 * ids the contract detail capability accepts. Without a detail index nothing
 * is claimed: the ids stay null and the group says so, which is the honest
 * answer when the aggregate cannot see the detail read model it would be
 * pointing at.
 */
function groupContractDetail(contractIds, detailIndex) {
  const resolved = resolveProcurementDetailIds(detailIndex, contractIds);
  if (!resolved) {
    return {
      contract_procurement_ids: null,
      contract_retrieval: {
        resolution: PROCUREMENT_DETAIL_RESOLUTIONS[2],
        retrievable_contract_count: 0,
        not_retrievable_contract_count: contractIds.length,
      },
    };
  }
  const retrievable = resolved.filter((procurementId) => procurementId !== null).length;
  return {
    contract_procurement_ids: resolved,
    contract_retrieval: {
      resolution: detailIndex.resolution,
      retrievable_contract_count: retrievable,
      not_retrievable_contract_count: resolved.length - retrievable,
    },
  };
}

export function analyticalFilters(input) {
  return {
    ...(input.agency == null ? {} : { agency: input.agency }),
    ...(input.vendor == null ? {} : { prime_vendor: input.vendor }),
    ...(input.fiscalYear == null ? {} : { registration_fiscal_year: input.fiscalYear }),
    ...(input.amountBand == null ? {} : { contract_amount_band: input.amountBand }),
    ...(input.minAmount == null ? {} : { min_amount: input.minAmount }),
    ...(input.maxAmount == null ? {} : { max_amount: input.maxAmount }),
    ...(input.retroactive == null ? {} : { retroactive: input.retroactive }),
    ...(input.cityRecordMatch == null ? {} : { city_record_match: input.cityRecordMatch }),
  };
}

function publicFilters(input) {
  return {
    group_by: input.groupBy || "agency",
    measure: input.measure || "current",
    ...(input.agency == null ? {} : { agency: input.agency }),
    ...(input.vendor == null ? {} : { vendor: input.vendor }),
    ...(input.fiscalYear == null ? {} : { fiscal_year: input.fiscalYear }),
    ...(input.amountBand == null ? {} : { amount_band: input.amountBand }),
    ...(input.minAmount == null ? {} : { min_amount: input.minAmount }),
    ...(input.maxAmount == null ? {} : { max_amount: input.maxAmount }),
    ...(input.retroactive == null ? {} : { retroactive: input.retroactive }),
    ...(input.cityRecordMatch == null ? {} : { city_record_match: input.cityRecordMatch }),
    limit: input.limit || CONTRACTS_ANALYSIS_LIMITS.defaultGroups,
  };
}

function measureView(measure) {
  const id = ANALYTICAL_MEASURES[measure];
  const definition = REGISTERED_CONTRACT_PROJECTION.measures[id];
  return {
    key: measure,
    id,
    label: definition.label,
    reader_label: definition.reader_label,
    aggregation: definition.aggregation,
    value_field: definition.source_field,
    unit: measure === "count" ? "contracts" : "USD",
    fact: "registered_contract",
    not_payment: true,
  };
}

function groupFilters(input, groupBy, label) {
  const filters = publicFilters(input);
  delete filters.group_by;
  delete filters.measure;
  delete filters.limit;
  if (groupBy === "agency" && label !== "Unknown / not published") filters.agency = label;
  if (groupBy === "vendor" && label !== "Unknown / not published") filters.vendor = label;
  if (groupBy === "registration_fiscal_year" && label !== "Unknown / not published") filters.fiscal_year = Number(label);
  if (groupBy === "amount_band" && label !== "Unknown / not published") filters.amount_band = label;
  return filters;
}

function groupHref(input, groupBy, label) {
  const filters = groupFilters(input, groupBy, label);
  return analyticalDrillThroughHref({
    agency: filters.agency,
    prime_vendor: filters.vendor,
    registration_fiscal_year: filters.fiscal_year,
    contract_amount_band: filters.amount_band,
    min_amount: filters.min_amount,
    max_amount: filters.max_amount,
    retroactive: filters.retroactive,
    city_record_match: filters.city_record_match,
  });
}

/** Build and validate the exact registered-contract capability envelope. */
export function analyticalFilterDiscovery(rows, input = {}) {
  const acceptedLabels = [...new Set(rows.map((row) => readerDimensionValue(row.agency)))].sort();
  const requested = input.agency ?? null;
  const recognized = requested === null || acceptedLabels.includes(requested);
  const terms = String(requested || "").toLowerCase().split(/\s+/).filter(Boolean);
  const caseMatches = acceptedLabels.filter((label) => label.toLowerCase() === String(requested).toLowerCase());
  const suggestions = recognized ? [] : caseMatches.length ? caseMatches : acceptedLabels.filter((label) =>
    terms.length && terms.every((term) => label.toLowerCase().split(/\W+/).includes(term))).slice(0, 5);
  return {
    agency: {
      match: "exact_label",
      accepted_labels: acceptedLabels,
      requested_label: requested,
      status: requested === null ? "not_requested" : recognized ? "recognized" : "unrecognized",
      suggestions,
      message: recognized ? null : `Unrecognized agency label; ${suggestions.length ? `did you mean ${suggestions.join(" or ")}?` : "choose a label from accepted_labels."} This result does not establish zero awards.`,
    },
    fiscal_year: {
      field: "registration_fiscal_year",
      definition: REGISTERED_CONTRACT_PROJECTION.dimensions.registration_fiscal_year.derivation,
      accepted_values: [...new Set(rows.map((row) => row.registration_fiscal_year).filter(Number.isInteger))].sort((a, b) => a - b),
      requested_value: input.fiscalYear ?? null,
      period_start: input.fiscalYear == null ? null : `${input.fiscalYear - 1}-07-01`,
      period_end: input.fiscalYear == null ? null : `${input.fiscalYear}-06-30`,
    },
  };
}

export function registeredContractReference(id, detailIndex) {
  const procurementId = detailIndex?.procurementIdFor(id) || null;
  return { id, procurement_id: procurementId, href: procurementId ? `https://cityscroll.org${procurementCanonicalHref(procurementId)}` : null };
}

export function registeredGroupRows(rows, input) {
  const filtered = filterAnalyticalContracts(rows, analyticalFilters(input));
  if (input.groupBy == null) return filtered;
  const dimension = { agency: "agency", vendor: "prime_vendor", registration_fiscal_year: "registration_fiscal_year", amount_band: "contract_amount_band" }[input.groupBy];
  return filtered.filter((row) => readerDimensionValue(row[dimension]) === input.groupLabel);
}

function groupBrowse(input, groupBy, label) {
  const args = publicFilters(input);
  delete args.measure;
  return { capability: "contracts.browse@1", tool: "browse_contracts",
    arguments: { ...args, population: "registered", group_by: groupBy, group_label: label, limit: 50 },
    href: `https://api.cityscroll.org/contracts?${new URLSearchParams({ ...args, population: "registered", group_by: groupBy, group_label: label, limit: 50 })}` };
}

function groupMemberIds(group, rows, input, groupBy) {
  const sampleLimit = input.sampleLimit || CONTRACTS_ANALYSIS_LIMITS.defaultSample;
  const wantFull = input.identifiers === "full";
  const stored = [...new Set(group.contract_ids || group.contract_sample || [])];
  const population = Number.isInteger(group.contract_count) ? group.contract_count : stored.length;
  if (!wantFull && stored.length >= Math.min(sampleLimit, population)) return stored.slice(0, sampleLimit);
  const dimension = { agency: "agency", vendor: "prime_vendor", registration_fiscal_year: "registration_fiscal_year", amount_band: "contract_amount_band" }[groupBy];
  if (!dimension || !Array.isArray(rows) || !rows.length) return wantFull ? stored : stored.slice(0, sampleLimit);
  const seen = new Set();
  const matched = [];
  for (const row of rows) {
    if (String(readerDimensionValue(row?.[dimension])) !== String(group.label)) continue;
    const id = String(row?.prime_contract_id || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    matched.push(id);
    if (!wantFull && matched.length >= sampleLimit) break;
  }
  const ids = matched.length ? matched : stored;
  return wantFull ? ids : ids.slice(0, sampleLimit);
}

function summaryGroups(selected, input) {
  const groupBy = input.groupBy || "agency";
  const measure = input.measure || "current";
  const bucket = selected?.groups;
  if (bucket?.shown_groups?.length) return bucket.shown_groups;
  if (groupBy === "vendor" && selected?.concentration?.vendors?.length) {
    const vendors = selected.concentration.vendors.filter((vendor) => !vendor.unclassified).map((vendor) => ({
      label: vendor.label,
      contract_count: vendor.contract_count,
      sum_current_registered_amount: measure === "original" ? 0 : vendor.registered_value,
      sum_original_registered_amount: measure === "original" ? vendor.registered_value : 0,
      contract_sample: Array.isArray(vendor.contract_sample) ? vendor.contract_sample : [],
    }));
    if (measure === "count") {
      vendors.sort((left, right) => right.contract_count - left.contract_count || String(left.label).localeCompare(String(right.label)));
    }
    return vendors;
  }
  // Agency and fiscal-year scopes publish a population, not a group table.
  // One agency group is that population; identifier samples still come from rows.
  if (groupBy === "agency" && selected?.scope?.agency && selected?.population) {
    const population = selected.population;
    const current = Number(population.current_registered_value) || 0;
    const original = Number(population.original_registered_value) || current;
    return [{
      label: selected.scope.agency,
      contract_count: population.contract_count,
      sum_current_registered_amount: measure === "original" ? 0 : current,
      sum_original_registered_amount: measure === "original" ? original : 0,
    }];
  }
  return [];
}

export function analyzeContractsProjection(projection, input = {}, detailIndex = null) {
  const summaryDocument = projection?.registered_contract_analytics || null;
  const rows = Array.isArray(projection?.rows) ? projection.rows : [];
  const schemaOk = summaryDocument?.schema === "cityscroll.registered_contract_analytics_summaries.v1"
    || ["cityscroll.analytics_registered_contracts.v1", ANALYTICAL_PROJECTION_SCHEMA].includes(projection?.schema);
  if (!schemaOk || !summaryDocument) throw new Error("registered contract analytical projection is unavailable");
  const groupBy = input.groupBy || "agency";
  const measure = input.measure || "current";
  const filterDiscovery = analyticalFilterDiscovery(rows, input);
  const selected = selectRegisteredContractAnalyticsSummary(summaryDocument, {
    agency: input.agency ?? null,
    fiscalYear: input.fiscalYear ?? null,
    measure,
    groupBy,
    coverageAmountBand: input.amountBand ?? null,
  });
  const scope = selected?.found ? selected : { found: false, population: null, groups: null, concentration: null };
  const summaryCannotExpress = input.vendor != null || input.minAmount != null || input.maxAmount != null
    || input.retroactive != null || input.cityRecordMatch != null;
  const shown = summaryCannotExpress || !scope.found ? [] : summaryGroups(scope, input);
  const valueKey = measure === "original" ? "sum_original_registered_amount"
    : measure === "count" ? "contract_count" : "sum_current_registered_amount";
  const grouped = { groups: shown, shown_groups: shown, value_key: valueKey };
  const view = measureView(measure);
  const offset = input.cursor ? Number(input.cursor.slice(7)) : 0;
  if (input.cursor && offset >= grouped.groups.length) throw new TypeError("invalid group cursor");
  const groups = grouped.groups.slice(offset, offset + (input.limit || CONTRACTS_ANALYSIS_LIMITS.defaultGroups)).map((group) => {
    const value = Number(group[grouped.value_key]) || 0;
    const ids = groupMemberIds(group, rows, input, groupBy);
    const detail = groupContractDetail(ids, detailIndex);
    const population = Number.isInteger(group.contract_count) ? group.contract_count : ids.length;
    const retrieval = ids.length === population ? detail.contract_retrieval : {
      resolution: detail.contract_retrieval.resolution,
      retrievable_contract_count: detailIndex ? Math.min(detail.contract_retrieval.retrievable_contract_count, population) : 0,
      not_retrievable_contract_count: population - (detailIndex ? Math.min(detail.contract_retrieval.retrievable_contract_count, population) : 0),
    };
    return {
      label: group.label,
      value,
      measure_value: value,
      unit: view.unit,
      contract_count: group.contract_count,
      contract_sample: ids.slice(0, input.sampleLimit || CONTRACTS_ANALYSIS_LIMITS.defaultSample).map((id) => registeredContractReference(id, detailIndex)),
      contract_retrieval: retrieval,
      ...(input.identifiers === "full" ? { contract_ids: ids, contract_procurement_ids: detail.contract_procurement_ids } : {}),
      browse: groupBrowse(input, groupBy, group.label),
      drill_through: { href: groupHref(input, groupBy, group.label), filters: groupFilters(input, groupBy, group.label) },
    };
  });
  const retrievableContractCount = groups.reduce((sum, group) => sum + group.contract_retrieval.retrievable_contract_count, 0);
  const notRetrievableContractCount = groups.reduce((sum, group) => sum + group.contract_retrieval.not_retrievable_contract_count, 0);
  const population = scope.population || {};
  const denominatorContractCount = population.contract_count || 0;
  const denominatorValue = measure === "count"
    ? denominatorContractCount
    : measure === "original"
      ? shown.reduce((sum, group) => sum + (Number(group.sum_original_registered_amount) || 0), 0)
      : Number(population.current_registered_value) || 0;
  const denominatorValueCount = denominatorContractCount;
  const coverage = scope.city_record_coverage_all || {
    eligible_contract_count: 0,
    matched_contract_count: 0,
    unmatched_contract_count: 0,
    missing_pin_contract_count: 0,
    eligible_registered_value: 0,
    matched_registered_value: 0,
    buckets: {},
  };
  const registrationTiming = scope.registration_lag_stratification?.all_eligible
    ? scope.registration_lag_stratification
    : undefined;
  const selectedDescription = denominatorContractCount
    ? `${denominatorContractCount.toLocaleString("en-US")} exact registered-contract rows after the requested filters`
    : "No exact registered-contract rows after the requested filters";
  return executeContractsAnalysis({
    capabilityReference: CONTRACTS_ANALYSIS_CAPABILITY_REFERENCE,
    providerId: "worker-static.procurement-contracts.analysis",
    execute: async () => {
      const result = {
      capability_reference: CONTRACTS_ANALYSIS_CAPABILITY_REFERENCE,
      availability: groups.length ? CONTRACTS_ANALYSIS_AVAILABILITY[0] : CONTRACTS_ANALYSIS_AVAILABILITY[1],
      group_by: groupBy,
      measure: view,
      groups,
      denominator: {
        value: denominatorValue,
        unit: view.unit,
        contract_count: denominatorContractCount,
        value_count: denominatorValueCount,
        definition: `${filterDiscovery.agency.message ? `${filterDiscovery.agency.message} ` : ""}Selected filtered registered-contract population; ${view.reader_label} is not payments or agency spending.`,
      },
      population: {
        fact: "registered_contract",
        basis: projection.population_definition || "Normalized Checkbook NYC registered expense contracts",
        included: selectedDescription,
        excluded: ["AP-08 payment transactions and actual payment amounts", "contracts outside the committed analytical projection"],
        contract_count: denominatorContractCount,
        source_population: projection.source_population || {},
        snapshot_date: projection.snapshot_date || null,
        ...(registrationTiming ? { registration_timing: registrationTiming } : {}),
      },
      coverage: {
        statement: `CityScroll found an exact City Record notice for ${coverage.matched_contract_count.toLocaleString("en-US")} of ${coverage.eligible_contract_count.toLocaleString("en-US")} eligible registered contracts; contracts without a PIN cannot be evaluated and stay a separate count.`,
        basis: "existing exact normalized Checkbook PIN ↔ City Record award PIN overlap",
        eligible_contract_count: coverage.eligible_contract_count,
        matched_contract_count: coverage.matched_contract_count,
        unmatched_contract_count: coverage.unmatched_contract_count,
        missing_pin_contract_count: coverage.missing_pin_contract_count,
        eligible_registered_value: coverage.eligible_registered_value,
        matched_registered_value: coverage.matched_registered_value,
        buckets: coverage.buckets,
      },
      contract_detail: {
        capability: "contract.get@1",
        identifier_field: input.identifiers === "full" ? "contract_procurement_ids" : "contract_sample[].procurement_id",
        identifier_note: CONTRACT_IDENTIFIER_NOTE,
        resolution: detailIndex?.resolution || PROCUREMENT_DETAIL_RESOLUTIONS[2],
        not_retrievable_reason: PROCUREMENT_DETAIL_NOT_RETRIEVABLE_REASON,
        retrievable_contract_count: retrievableContractCount,
        not_retrievable_contract_count: notRetrievableContractCount,
        // Both vintages travel together so a reader can see when the aggregate
        // and the detail records it points at were built from the same day.
        read_model_generated_at: detailIndex?.generated_at || null,
        read_model_procurement_id_count: detailIndex?.procurement_id_count ?? null,
      },
      filters: { ...publicFilters(input), discovery: filterDiscovery },
      freshness: {
        as_of: projection.generated_at || projection.snapshot_date || "unknown",
        generated_at: projection.generated_at || null,
        snapshot_date: projection.snapshot_date || null,
        source: "pinned R2 release data/analytics_registered_contracts.json",
      },
      error: null,
      };
      function updatePagination() {
        const next = offset + result.groups.length;
        result.filters.pagination = { limit: input.limit || CONTRACTS_ANALYSIS_LIMITS.defaultGroups,
          returned: result.groups.length, total_groups: grouped.groups.length,
          next_cursor: next < grouped.groups.length ? `groups:${next}` : null,
          truncated: next < grouped.groups.length };
        result.contract_detail.retrievable_contract_count = result.groups.reduce((sum, group) => sum + group.contract_retrieval.retrievable_contract_count, 0);
        result.contract_detail.not_retrievable_contract_count = result.groups.reduce((sum, group) => sum + group.contract_retrieval.not_retrievable_contract_count, 0);
      }
      updatePagination();
      if (input.identifiers !== "full") {
        while (researchResponseBytes(result) > RESEARCH_STRUCTURED_MAX_BYTES && result.groups.length > 1) {
          result.groups.pop();
          updatePagination();
        }
        if (researchResponseBytes(result) > RESEARCH_STRUCTURED_MAX_BYTES) throw new TypeError("Contracts analysis response exceeds byte budget");
      }
      return result;
    },
  }, {
    groupBy,
    measure,
    ...(input.sampleLimit == null ? {} : { sampleLimit: input.sampleLimit }),
    ...(input.cursor == null ? {} : { cursor: input.cursor }),
    ...(input.identifiers == null ? {} : { identifiers: input.identifiers }),
    ...(input.agency == null ? {} : { agency: input.agency }),
    ...(input.vendor == null ? {} : { vendor: input.vendor }),
    ...(input.fiscalYear == null ? {} : { fiscalYear: input.fiscalYear }),
    ...(input.amountBand == null ? {} : { amountBand: input.amountBand }),
    ...(input.minAmount == null ? {} : { minAmount: input.minAmount }),
    ...(input.maxAmount == null ? {} : { maxAmount: input.maxAmount }),
    ...(input.retroactive == null ? {} : { retroactive: input.retroactive }),
    ...(input.cityRecordMatch == null ? {} : { cityRecordMatch: input.cityRecordMatch }),
    limit: input.limit || CONTRACTS_ANALYSIS_LIMITS.defaultGroups,
  });
}
