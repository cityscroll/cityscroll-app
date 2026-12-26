// Transport-neutral contract for the procurement oversight indicators: six
// full-population screening indicators read from one pinned read model. The
// HTTP route, the MCP tool and their text summaries all read this one
// projection; none of them reach a publisher at request time.

import { RESEARCH_STRUCTURED_MAX_BYTES, researchResponseBytes } from "./research_response_limits.mjs";
import {
  PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES,
  PROCUREMENT_OVERSIGHT_INDICATORS,
  PROCUREMENT_OVERSIGHT_SCHEMA,
  PROCUREMENT_OVERSIGHT_SOURCES,
  procurementOversightHeadline,
  projectProcurementOversight,
} from "./procurement_oversight_projection.mjs";

export const PROCUREMENT_OVERSIGHT_CAPABILITY_ID = "procurement.oversight.get";
export const PROCUREMENT_OVERSIGHT_CAPABILITY_VERSION = "1.0.0";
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
    representations: PROCUREMENT_OVERSIGHT_REPRESENTATIONS,
    recordStates: "every indicator is measured over a whole published population and carries the source's scope note; counts are whole numbers and dollar amounts and shares are exact decimal strings; vendor_exclusion_overlaps keeps evidentiary_status candidate on every count because no identifier confirms a name match; renewal_chains publishes its stated links as a lower bound and counts renewals it could not link; detail is present only when one indicator is requested",
  },
  provenance: {
    readModel: "site/data/procurement_oversight_indicators.json",
    identity: "indicator.id",
    sourceObservation: "indicator.source.receipt_schema and indicator.source.receipt_sha256, the content digest of the full-population receipt the summary was read from",
    coverage: "six declared indicators; the read model is accepted only when every summary reconciles with itself",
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
      output: { availability: "complete", indicator: null, coverage: { returned: 6, population_basis: "full_population_receipt" } },
    },
    {
      input: { indicator: "vendor_exclusion_overlaps" },
      output: { availability: "complete", indicator: "vendor_exclusion_overlaps", evidentiary_status: "candidate" },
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

// A candidate must still read as a candidate wherever it is counted: a count
// that lost its status would read as a confirmed match.
function assertCandidateStatusKept(value, path) {
  if (Array.isArray(value)) return value.forEach((child, index) => assertCandidateStatusKept(child, `${path}[${index}]`));
  if (!value || typeof value !== "object") return undefined;
  if (Object.hasOwn(value, "pairs") && value.evidentiary_status !== "candidate") {
    throw new TypeError(`procurement.oversight.get candidate count lost its evidentiary status at ${path}`);
  }
  for (const [key, child] of Object.entries(value)) assertCandidateStatusKept(child, `${path}.${key}`);
  return undefined;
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
    const source = PROCUREMENT_OVERSIGHT_SOURCES[id];
    if (indicator.evidence?.evidentiary_status !== source.evidentiary_status
        || typeof indicator.evidence.scope_note !== "string" || !indicator.evidence.scope_note
        || !indicator.figures || typeof indicator.figures !== "object"
        || !/^[0-9a-f]{64}$/.test(String(indicator.source?.receipt_sha256 || ""))) {
      throw new TypeError(`procurement.oversight.get indicator is incomplete: ${id}`);
    }
    if (Object.hasOwn(indicator, "detail") !== (normalized.indicator !== null)) {
      throw new TypeError(`procurement.oversight.get detail does not match the request: ${id}`);
    }
    if (source.evidentiary_status === "candidate") assertCandidateStatusKept(indicator, id);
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
