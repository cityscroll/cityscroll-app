// Transport-neutral contract for the procurement oversight indicators: eleven
// full-population indicators read from one published read model, in which each
// indicator is already shaped. The HTTP route, the MCP tool, their text
// summaries and the public /oversight page all read it through one reader; none
// of them computes a figure or reaches a publisher at request time.

import { RESEARCH_STRUCTURED_MAX_BYTES, researchResponseBytes } from "./research_response_limits.mjs";
import {
  PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES,
  PROCUREMENT_OVERSIGHT_INDICATORS,
  PROCUREMENT_OVERSIGHT_MATCH_STATUSES,
  PROCUREMENT_OVERSIGHT_SCHEMA,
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
    recordStates: "every indicator is measured over a whole published population and carries the source's scope note; counts are whole numbers and dollar amounts are exact decimal strings; vendor_exclusion_overlaps, parcel_ownership_and_city_leases and vendor_registry_connections keep an evidentiary status on every count of matched records, because no identifier confirms a name match: register links are counted apart as accepted, candidate and contradicted, one name carried by more than one person is counted as homonym and never merged, and a lead between two vendors stays a candidate; renewal_chains publishes its stated links as a lower bound and counts renewals it could not link; bid_competition carries no tax number; names of agencies, bidders, owners of record and addresses are carried as the source prints them, in detail only; every indicator carries headline, one published sentence of its headline figures; detail and evidence.does_not_establish are present only when one indicator is requested",
  },
  provenance: {
    readModel: "site/data/procurement_oversight_indicators.json",
    identity: "indicator.id",
    sourceObservation: "indicator.source.receipts, the schema and content digest of every full-population receipt the summary was read from; receipt_schema and receipt_sha256 repeat the first of them",
    coverage: "eleven declared indicators, reconciled and shaped where the read model is built; the reader accepts it only when its shape and indicator ids are the declared ones",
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
    if (!PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES.includes(indicator.evidence?.evidentiary_status)
        || typeof indicator.evidence.scope_note !== "string" || !indicator.evidence.scope_note
        || typeof indicator.headline !== "string" || !indicator.headline
        || !indicator.figures || typeof indicator.figures !== "object"
        || !/^[0-9a-f]{64}$/.test(String(indicator.source?.receipt_sha256 || ""))) {
      throw new TypeError(`procurement.oversight.get indicator is incomplete: ${id}`);
    }
    const receipts = indicator.source.receipts;
    if (!Array.isArray(receipts) || !receipts.length
        || receipts.some((receipt) => typeof receipt?.schema !== "string" || !/^[0-9a-f]{64}$/.test(String(receipt.sha256 || "")))
        || receipts[0].sha256 !== indicator.source.receipt_sha256) {
      throw new TypeError(`procurement.oversight.get indicator does not name its source receipts: ${id}`);
    }
    if (Object.hasOwn(indicator, "detail") !== (normalized.indicator !== null)) {
      throw new TypeError(`procurement.oversight.get detail does not match the request: ${id}`);
    }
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
 * loaded, or whose shape is not the declared one, answers unavailable rather
 * than serving figures it cannot vouch for.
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
