// Transport-neutral contract for the procurement oversight indicators: eleven
// full-population indicators read from one pinned read model. The HTTP route,
// the MCP tool, their text summaries and the public /oversight page all read
// this one projection; none of them reach a publisher at request time.

import { RESEARCH_STRUCTURED_MAX_BYTES, researchResponseBytes } from "./research_response_limits.mjs";
import {
  PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES,
  PROCUREMENT_OVERSIGHT_INDICATORS,
  PROCUREMENT_OVERSIGHT_MATCH_STATUSES,
  PROCUREMENT_OVERSIGHT_SCHEMA,
  PROCUREMENT_OVERSIGHT_SOURCES,
  procurementOversightHeadline,
  projectProcurementOversight,
} from "./procurement_oversight_projection.mjs";

export const PROCUREMENT_OVERSIGHT_CAPABILITY_ID = "procurement.oversight.get";
export const PROCUREMENT_OVERSIGHT_CAPABILITY_VERSION = "1.1.0";
export const PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE = "procurement.oversight.get@1";
export const PROCUREMENT_OVERSIGHT_PROVIDER_ID = "worker-static.procurement-oversight.get";
export const PROCUREMENT_OVERSIGHT_LIMITS = Object.freeze({
  indicatorMaximumLength: 64,
  maximumIndicators: PROCUREMENT_OVERSIGHT_INDICATORS.length,
  maximumResponseBytes: RESEARCH_STRUCTURED_MAX_BYTES,
});
export const PROCUREMENT_OVERSIGHT_AVAILABILITY = Object.freeze(["complete", "unavailable"]);
export const PROCUREMENT_OVERSIGHT_REPRESENTATIONS = Object.freeze([
  Object.freeze({ id: "json", mediaType: "application/json", projection: "bounded oversight indicators with evidentiary status, vintage and source digests" }),
  Object.freeze({ id: "text-summary", mediaType: "text/plain", projection: "one headline sentence and scope note per indicator" }),
]);

const PROCUREMENT_OVERSIGHT_INPUT_FIELDS = new Set(["indicator"]);
const OUTPUT_FIELDS = Object.freeze(["capability_reference", "availability", "indicator", "indicators", "coverage", "freshness", "error"]);

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

export const PROCUREMENT_OVERSIGHT_CAPABILITY = deepFreeze({
  id: PROCUREMENT_OVERSIGHT_CAPABILITY_ID,
  version: PROCUREMENT_OVERSIGHT_CAPABILITY_VERSION,
  reference: PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE,
  owner: "procurement",
  operation: "read",
  authority: { class: "public-read", sideEffect: "none", approval: "none" },
  cost: { class: "bounded-static-read-model", machineFanOut: "one-materialized-model" },
  bounds: {
    input: PROCUREMENT_OVERSIGHT_LIMITS,
    output: { maximumIndicators: PROCUREMENT_OVERSIGHT_LIMITS.maximumIndicators, maximumBytes: RESEARCH_STRUCTURED_MAX_BYTES },
  },
  input: {
    schema: "cityscroll.capability.procurement_oversight_get.input.v1",
    indicators: PROCUREMENT_OVERSIGHT_INDICATORS,
    filters: {
      indicator: "exact indicator id; omit it for the headline figures of every indicator, name one for that indicator with its detail",
    },
    limits: PROCUREMENT_OVERSIGHT_LIMITS,
  },
  output: {
    schema: "cityscroll.capability.procurement_oversight_get.output.v1",
    fields: OUTPUT_FIELDS,
    availability: PROCUREMENT_OVERSIGHT_AVAILABILITY,
    evidentiaryStatuses: PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES,
    matchStatuses: PROCUREMENT_OVERSIGHT_MATCH_STATUSES,
    representations: PROCUREMENT_OVERSIGHT_REPRESENTATIONS,
    recordStates: "every indicator is measured over a whole published population and carries the source's scope note; counts are whole numbers and dollar amounts are exact decimal strings; vendor_exclusion_overlaps, parcel_ownership_and_city_leases and vendor_registry_connections keep an evidentiary status on every count of matched records, because no identifier confirms a name match: register links are counted apart as accepted, candidate and contradicted, one name carried by more than one person is counted as homonym and never merged, and a lead between two vendors stays a candidate; renewal_chains publishes its stated links as a lower bound and counts renewals it could not link; bid_competition carries no tax number; names of agencies, bidders, owners of record and addresses are carried as the source prints them, in detail only; detail and evidence.does_not_establish are present only when one indicator is requested",
  },
  provenance: {
    readModel: "site/data/procurement_oversight_indicators.json",
    identity: "indicator.id",
    sourceObservation: "indicator.source.receipts, the schema and content digest of every full-population receipt the summary was read from; receipt_schema and receipt_sha256 repeat the first of them",
    coverage: "eleven declared indicators; the read model is accepted only when every summary reconciles with itself",
  },
  freshness: {
    owner: "committed procurement oversight read model",
    projection: "freshness.as_of is the day the summaries were pinned; indicator.vintage names the fiscal years, reporting periods or register day each one measures",
  },
  provider: {
    id: PROCUREMENT_OVERSIGHT_PROVIDER_ID,
    module: "worker/src/procurement_oversight.mjs",
    export: "workerProcurementOversight",
    store: "committed procurement oversight read model",
    readModel: PROCUREMENT_OVERSIGHT_SCHEMA,
  },
  examples: [
    {
      input: {},
      output: { availability: "complete", indicator: null, coverage: { returned: 11, population_basis: "full_population_receipt" } },
    },
    {
      input: { indicator: "vendor_exclusion_overlaps" },
      output: { availability: "complete", indicator: "vendor_exclusion_overlaps", evidentiary_status: "candidate" },
    },
    {
      input: { indicator: "vendor_registry_connections" },
      output: { availability: "complete", indicator: "vendor_registry_connections", evidentiary_status: "candidate", match_statuses: ["accepted", "candidate", "contradicted", "homonym"] },
    },
  ],
  adapters: [
    {
      id: "worker-http.procurement-oversight@1",
      module: "worker/src/procurement_oversight.mjs",
      kind: "http-route",
      route: "GET /procurement/oversight",
      surface: "Procurement oversight indicators",
      representations: PROCUREMENT_OVERSIGHT_REPRESENTATIONS,
    },
    {
      id: "mcp.get_procurement_oversight@1",
      module: "worker/src/mcp.mjs",
      kind: "mcp-tool",
      tool: "get_procurement_oversight",
      route: "POST /mcp",
      surface: "MCP",
      representations: PROCUREMENT_OVERSIGHT_REPRESENTATIONS,
    },
  ],
});

export function normalizeProcurementOversightInput(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("procurement.oversight.get input must be an object");
  for (const field of Object.keys(input)) {
    if (!PROCUREMENT_OVERSIGHT_INPUT_FIELDS.has(field)) throw new TypeError(`procurement.oversight.get does not accept field: ${field}`);
  }
  const { indicator } = input;
  if (indicator === undefined || indicator === null || indicator === "") return { indicator: null };
  if (typeof indicator !== "string" || indicator.length > PROCUREMENT_OVERSIGHT_LIMITS.indicatorMaximumLength
      || !PROCUREMENT_OVERSIGHT_INDICATORS.includes(indicator)) {
    throw new TypeError(`indicator must be one of: ${PROCUREMENT_OVERSIGHT_INDICATORS.join(", ")}`);
  }
  return { indicator };
}

function unavailable(indicator) {
  return {
    capability_reference: PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE,
    availability: "unavailable",
    indicator,
    indicators: null,
    coverage: null,
    freshness: null,
    error: "unavailable",
  };
}

/** The capability answer for one validated read model. */
export function procurementOversightFromModel(model, input = {}) {
  const normalized = normalizeProcurementOversightInput(input);
  const projected = projectProcurementOversight(model, normalized);
  return {
    capability_reference: PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE,
    availability: "complete",
    indicator: projected.indicator,
    indicators: projected.indicators,
    coverage: projected.coverage,
    freshness: projected.freshness,
    error: null,
  };
}

// A match must still read under its status wherever it is counted: a count that
// lost its status would read as a confirmed match. `pairs`, `links` and `leads`
// are the names a count of matched records is published under, so an object
// that holds one of them as a number must say which status it counts.
const MATCH_COUNT_FIELDS = Object.freeze(["pairs", "links", "leads"]);

function assertMatchStatusKept(value, path, allowed) {
  if (Array.isArray(value)) return value.forEach((child, index) => assertMatchStatusKept(child, `${path}[${index}]`, allowed));
  if (!value || typeof value !== "object") return undefined;
  if (MATCH_COUNT_FIELDS.some((field) => typeof value[field] === "number") && !allowed.includes(value.evidentiary_status)) {
    throw new TypeError(`procurement.oversight.get match count lost its evidentiary status at ${path}`);
  }
  for (const [key, child] of Object.entries(value)) {
    // `evidence` states the indicator's own status, which is checked apart.
    if (key !== "evidence") assertMatchStatusKept(child, `${path}.${key}`, allowed);
  }
  if (Object.hasOwn(value, "evidentiary_status") && !Object.hasOwn(value, "scope_note") && !allowed.includes(value.evidentiary_status)) {
    throw new TypeError(`procurement.oversight.get match count lost its evidentiary status at ${path}`);
  }
  return undefined;
}

function at(value, path) {
  return path.split(".").reduce((node, key) => (node && typeof node === "object" ? node[key] : undefined), value);
}

function requireStatus(node, status, path) {
  if (!node || typeof node !== "object" || node.evidentiary_status !== status) {
    throw new TypeError(`procurement.oversight.get lost the ${status} status at ${path}`);
  }
}

function requireStatuses(rows, statuses, path) {
  const found = Array.isArray(rows) ? rows.map((row) => row?.evidentiary_status) : [];
  if (found.length !== statuses.length || statuses.some((status, index) => found[index] !== status)) {
    throw new TypeError(`procurement.oversight.get does not count ${statuses.join(", ")} apart at ${path}`);
  }
}

// The counts each match indicator must publish under a status. A figure that
// went missing, or was merged into a total, fails here instead of being served.
const REQUIRED_MATCH_STATUS = Object.freeze({
  parcel_ownership_and_city_leases(indicator, id) {
    for (const path of ["figures.owner_groups", "figures.lease_contracts.vendor_name_is_a_parcel_owner_name", "figures.lease_contracts.vendor_name_is_on_a_recorded_deed_or_lease"]) {
      requireStatus(at(indicator, path), "candidate", `${id}.${path}`);
    }
    if (indicator.detail) requireStatus(indicator.detail.examples, "candidate", `${id}.detail.examples`);
  },
  vendor_registry_connections(indicator, id) {
    requireStatuses(at(indicator, "figures.register_links.by_status"), ["accepted", "candidate", "contradicted"], `${id}.figures.register_links.by_status`);
    requireStatus(at(indicator, "figures.register_links.federal_exclusion_name_overlap"), "candidate", `${id}.figures.register_links.federal_exclusion_name_overlap`);
    requireStatus(at(indicator, "figures.doing_business.one_name_on_more_than_one_person"), "homonym", `${id}.figures.doing_business.one_name_on_more_than_one_person`);
    const leads = at(indicator, "figures.connection_leads.by_shared_facts");
    if (!Array.isArray(leads) || !leads.length) throw new TypeError(`procurement.oversight.get lost the candidate status at ${id}.figures.connection_leads.by_shared_facts`);
    leads.forEach((row, index) => requireStatus(row, "candidate", `${id}.figures.connection_leads.by_shared_facts[${index}]`));
  },
});

export function validateProcurementOversightOutput(result, input = {}) {
  const normalized = normalizeProcurementOversightInput(input);
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new TypeError("procurement.oversight.get provider must return an object");
  if (result.capability_reference !== PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE) throw new TypeError("procurement.oversight.get capability reference drifted");
  if (Object.keys(result).length !== OUTPUT_FIELDS.length || OUTPUT_FIELDS.some((field) => !Object.hasOwn(result, field))) {
    throw new TypeError("procurement.oversight.get output fields drifted");
  }
  if (!PROCUREMENT_OVERSIGHT_AVAILABILITY.includes(result.availability)) throw new TypeError("procurement.oversight.get availability is invalid");
  if (result.indicator !== normalized.indicator) throw new TypeError("procurement.oversight.get answered another indicator");
  if (result.availability === "unavailable") {
    if (result.indicators !== null || result.coverage !== null || result.freshness !== null || result.error !== "unavailable") {
      throw new TypeError("unavailable procurement oversight output is inconsistent");
    }
    return result;
  }
  const expected = normalized.indicator === null ? PROCUREMENT_OVERSIGHT_INDICATORS : [normalized.indicator];
  if (!Array.isArray(result.indicators) || result.indicators.length !== expected.length) throw new TypeError("procurement.oversight.get returned the wrong indicators");
  result.indicators.forEach((indicator, index) => {
    const id = expected[index];
    if (indicator?.id !== id) throw new TypeError("procurement.oversight.get returned the wrong indicators");
    const source = PROCUREMENT_OVERSIGHT_SOURCES[id];
    if (indicator.evidence?.evidentiary_status !== source.evidentiary_status
        || typeof indicator.evidence.scope_note !== "string" || !indicator.evidence.scope_note
        || !indicator.figures || typeof indicator.figures !== "object"
        || !/^[0-9a-f]{64}$/.test(String(indicator.source?.receipt_sha256 || ""))) {
      throw new TypeError(`procurement.oversight.get indicator is incomplete: ${id}`);
    }
    const receipts = indicator.source.receipts;
    if (!Array.isArray(receipts) || receipts.length !== source.receipt_schemas.length
        || receipts.some((receipt, position) => receipt?.schema !== source.receipt_schemas[position] || !/^[0-9a-f]{64}$/.test(String(receipt.sha256 || "")))
        || receipts[0].sha256 !== indicator.source.receipt_sha256) {
      throw new TypeError(`procurement.oversight.get indicator does not name its source receipts: ${id}`);
    }
    if (Object.hasOwn(indicator, "detail") !== (normalized.indicator !== null)) {
      throw new TypeError(`procurement.oversight.get detail does not match the request: ${id}`);
    }
    if (source.match_statuses) assertMatchStatusKept(indicator, id, source.match_statuses);
    REQUIRED_MATCH_STATUS[id]?.(indicator, id);
  });
  if (!result.coverage || typeof result.coverage.statement !== "string" || result.coverage.returned !== expected.length
      || !result.freshness || typeof result.freshness.as_of !== "string") {
    throw new TypeError("procurement.oversight.get coverage or freshness is incomplete");
  }
  if (result.error !== null) throw new TypeError("available procurement oversight output cannot carry an error");
  if (researchResponseBytes(result) > RESEARCH_STRUCTURED_MAX_BYTES) throw new TypeError("procurement.oversight.get output exceeds the research response budget");
  return result;
}

export async function executeProcurementOversight(provider, input = {}) {
  normalizeProcurementOversightInput(input);
  if (!provider || provider.capabilityReference !== PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE
      || provider.providerId !== PROCUREMENT_OVERSIGHT_PROVIDER_ID || typeof provider.execute !== "function") {
    throw new TypeError("procurement.oversight.get requires the registered explicit provider");
  }
  return validateProcurementOversightOutput(await provider.execute(input), input);
}

/**
 * The registered provider over a read-model loader. A read model that cannot be
 * loaded, or that no longer reconciles, answers unavailable rather than serving
 * figures that do not add up.
 */
export function procurementOversightProvider(loadModel) {
  return Object.freeze({
    capabilityReference: PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE,
    providerId: PROCUREMENT_OVERSIGHT_PROVIDER_ID,
    async execute(input = {}) {
      const { indicator } = normalizeProcurementOversightInput(input);
      try {
        return procurementOversightFromModel(await loadModel(), { indicator });
      } catch (error) {
        console.error("Procurement oversight read model unavailable:", String(error?.message || error));
        return unavailable(indicator);
      }
    },
  });
}

/** The plain-text representation: one headline sentence and scope note per indicator. */
export function formatProcurementOversightText(result) {
  if (result.availability === "unavailable") return "Procurement oversight indicators are unavailable right now.";
  const lines = result.indicators.map((indicator, index) => (
    `${index + 1}. ${indicator.title} (${indicator.id}; ${indicator.evidence.evidentiary_status.replaceAll("_", " ")}) — ${procurementOversightHeadline(indicator)}\n   Scope: ${indicator.evidence.scope_note}`
  ));
  const more = result.indicator === null
    ? "Name one indicator for its detail."
    : "Omit indicator for the headline figures of every indicator.";
  return `${result.coverage.statement} Pinned ${result.freshness.as_of}. ${more}\n\n${lines.join("\n")}`;
}
