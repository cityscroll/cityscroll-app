// Transport-neutral contract and read-model reader for the procurement oversight
// indicators: sixteen full-population indicators read from one published read
// model (site/data/procurement_oversight_indicators.json), in which each
// indicator arrives already shaped in its overview and detail forms with its
// headline sentence. The bid figures are replaced by the ones published with
// the bid records (withPublishedBidCompetition). The HTTP route, the MCP tool, their text summaries and the
// public /oversight page all read it through this module; none of them computes
// a figure or reaches a publisher at request time.

import { RESEARCH_STRUCTURED_MAX_BYTES, researchResponseBytes } from "./research_response_limits.mjs";

export const PROCUREMENT_OVERSIGHT_SCHEMA = "cityscroll.procurement_oversight_indicators.v3";
export const PROCUREMENT_OVERSIGHT_VERSION = 3;
export const PROCUREMENT_OVERSIGHT_URL = "data/procurement_oversight_indicators.json";

export const PROCUREMENT_OVERSIGHT_INDICATORS = Object.freeze([
  "purchase_order_threshold_bunching",
  "sub_vendor_reporting",
  "renewal_chains",
  "capital_project_overruns",
  "vendor_exclusion_overlaps",
  "audit_recommendation_accountability",
  "city_record_notice_timing",
  "solicitation_changes_and_mwbe_goals",
  "bid_competition",
  "parcel_ownership_and_city_leases",
  "vendor_registry_connections",
  "registration_retroactivity",
  "award_method_drift",
  "market_concentration",
  "lobbying_and_awards",
  "nonprofit_funding_dependence",
]);

export const PROCUREMENT_OVERSIGHT_INDICATOR_COUNT = PROCUREMENT_OVERSIGHT_INDICATORS.length;
/** The most overview forms one answer carries, so that it stays inside the response budget. */
export const PROCUREMENT_OVERSIGHT_PAGE_SIZE = 12;

/** The public page of each indicator, by its address under /oversight/. An address never changes once published. */
export const PROCUREMENT_OVERSIGHT_PAGE_SLUGS = Object.freeze({
  purchase_order_threshold_bunching: "20000-dollar-orders",
  sub_vendor_reporting: "missing-subcontractors",
  renewal_chains: "repeat-renewals",
  capital_project_overruns: "capital-project-delays",
  vendor_exclusion_overlaps: "exclusion-lists",
  audit_recommendation_accountability: "audit-follow-up",
  city_record_notice_timing: "short-deadlines",
  solicitation_changes_and_mwbe_goals: "bid-document-changes",
  bid_competition: "one-bidder",
  parcel_ownership_and_city_leases: "leased-property-owners",
  vendor_registry_connections: "vendor-connections",
  registration_retroactivity: "retroactive-registration",
  award_method_drift: "awards-without-competition",
  market_concentration: "concentrated-markets",
  lobbying_and_awards: "lobbying-and-awards",
  nonprofit_funding_dependence: "nonprofit-government-grants",
});

export function procurementOversightPageUrl(id) {
  requireDeclared(id);
  return `https://cityscroll.org/oversight/${PROCUREMENT_OVERSIGHT_PAGE_SLUGS[id]}/`;
}

function withPageUrl(id, indicator) {
  return { ...structuredClone(indicator), page_url: procurementOversightPageUrl(id) };
}

// A screening indicator describes a population pattern that warrants a closer
// read. A candidate is a possible match between two public records that no
// identifier has confirmed. Neither is an accepted finding.
export const PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES = Object.freeze(["screening_indicator", "candidate"]);

// The statuses a count of matched records is published under.
export const PROCUREMENT_OVERSIGHT_MATCH_STATUSES = Object.freeze(["accepted", "candidate", "contradicted", "homonym"]);

const CIVIL_DAY = /^\d{4}-\d{2}-\d{2}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const FORM_FIELDS = Object.freeze(["id", "title", "headline", "evidence", "vintage", "figures", "source"]);

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sameList(left, right) {
  return Array.isArray(left) && left.length === right.length && left.every((value, index) => value === right[index]);
}

function checkForm(form, id, withDetail) {
  const where = `procurement oversight read model ${withDetail ? "detail" : "overview"} form for ${id}`;
  if (!isObject(form) || form.id !== id) throw new TypeError(`${where} is missing`);
  for (const field of FORM_FIELDS) if (!Object.hasOwn(form, field)) throw new TypeError(`${where} has no ${field}`);
  if (typeof form.title !== "string" || !form.title || typeof form.headline !== "string" || !form.headline) {
    throw new TypeError(`${where} has no title or headline`);
  }
  const { evidence, source } = form;
  if (!isObject(evidence) || evidence.basis !== "full_population_receipt" || evidence.classification !== "measured"
      || !PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES.includes(evidence.evidentiary_status)
      || typeof evidence.scope_note !== "string" || !evidence.scope_note) {
    throw new TypeError(`${where} has incomplete evidence`);
  }
  if (!isObject(form.vintage) || !isObject(form.figures)) throw new TypeError(`${where} has no vintage or figures`);
  if (!isObject(source) || typeof source.publisher !== "string" || typeof source.summary_schema !== "string"
      || !Array.isArray(source.receipts) || !source.receipts.length
      || source.receipts.some((receipt) => !isObject(receipt) || typeof receipt.schema !== "string" || !SHA256.test(String(receipt.sha256 || "")))
      || source.receipt_schema !== source.receipts[0].schema || source.receipt_sha256 !== source.receipts[0].sha256) {
    throw new TypeError(`${where} does not name its source receipts`);
  }
  if (withDetail ? !isObject(form.detail) : Object.hasOwn(form, "detail") || Object.hasOwn(evidence, "does_not_establish")) {
    throw new TypeError(`${where} does not match its form`);
  }
}

/** The read model, refused unless its shape and indicator ids are the declared ones. */
export function validateProcurementOversightDocument(document) {
  if (!isObject(document) || document.schema !== PROCUREMENT_OVERSIGHT_SCHEMA || document.version !== PROCUREMENT_OVERSIGHT_VERSION) {
    throw new TypeError("procurement oversight read model has an unexpected schema");
  }
  if (!CIVIL_DAY.test(String(document.generated_at || ""))) throw new TypeError("procurement oversight read model has no generated_at day");
  if (!sameList(document.indicator_ids, PROCUREMENT_OVERSIGHT_INDICATORS) || !isObject(document.indicators)
      || !sameList(Object.keys(document.indicators), PROCUREMENT_OVERSIGHT_INDICATORS)) {
    throw new TypeError("procurement oversight read model does not carry exactly the declared indicators");
  }
  if (!sameList(document.evidentiary_statuses, PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES)
      || !sameList(document.match_statuses, PROCUREMENT_OVERSIGHT_MATCH_STATUSES)) {
    throw new TypeError("procurement oversight read model declares other statuses");
  }
  if (typeof document.coverage_statement !== "string" || !document.coverage_statement) {
    throw new TypeError("procurement oversight read model has no coverage statement");
  }
  for (const id of PROCUREMENT_OVERSIGHT_INDICATORS) {
    const entry = document.indicators[id];
    if (!isObject(entry)) throw new TypeError(`procurement oversight read model has no entry for ${id}`);
    checkForm(entry.overview, id, false);
    checkForm(entry.detail, id, true);
  }
  return document;
}

// The bid ledger publishes its own bid_competition entry after every run, from
// the bids it has just read. A reader takes it in place of the committed one.
export const PUBLISHED_BID_COMPETITION_SCHEMA = "cityscroll.bid_ledger_competition.v1";
export const PUBLISHED_BID_COMPETITION_PATH = "data/bid-ledger/competition.json";

/** The read model with the published bid figures in place of the committed ones, refused when they do not have the shape of that entry. */
export function withPublishedBidCompetition(document, published) {
  if (!isObject(published) || published.schema !== PUBLISHED_BID_COMPETITION_SCHEMA || !isObject(published.indicator)) {
    throw new TypeError("published bid competition figures have an unexpected schema");
  }
  if (!CIVIL_DAY.test(String(published.indicator.overview?.vintage?.read_on || ""))) throw new TypeError("published bid competition figures do not say when they were read");
  return validateProcurementOversightDocument({ ...document, indicators: { ...document.indicators, bid_competition: published.indicator } });
}

function requireDeclared(id) {
  if (!PROCUREMENT_OVERSIGHT_INDICATORS.includes(id)) throw new TypeError(`indicator must be one of: ${PROCUREMENT_OVERSIGHT_INDICATORS.join(", ")}`);
}

/** One indicator with its detail, read from a validated read model. */
export function projectProcurementOversightIndicator(document, id) {
  requireDeclared(id);
  return withPageUrl(id, validateProcurementOversightDocument(document).indicators[id].detail);
}

function selectedIndicators({ indicator, offset }) {
  return indicator === null
    ? PROCUREMENT_OVERSIGHT_INDICATORS.slice(offset, offset + PROCUREMENT_OVERSIGHT_PAGE_SIZE)
    : [indicator];
}

/** The offset of the page after this one, or null when no indicator follows it. */
function nextOffset({ indicator, offset }) {
  const next = offset + PROCUREMENT_OVERSIGHT_PAGE_SIZE;
  return indicator === null && next < PROCUREMENT_OVERSIGHT_INDICATOR_COUNT ? next : null;
}

function notReturnedIds(request) {
  if (request.indicator !== null) return [];
  const selected = selectedIndicators(request);
  return PROCUREMENT_OVERSIGHT_INDICATORS.filter((id) => !selected.includes(id));
}

/**
 * The bounded answer: one page of overview forms in the declared order, starting
 * at `offset`, or one indicator's detail form when `indicator` names it.
 * Coverage names every indicator an overview page leaves out.
 */
export function projectProcurementOversight(document, input = {}) {
  const request = normalizeProcurementOversightInput(input);
  const { indicator } = request;
  validateProcurementOversightDocument(document);
  const selected = selectedIndicators(request);
  const form = indicator === null ? "overview" : "detail";
  return {
    indicator,
    indicators: selected.map((id) => withPageUrl(id, document.indicators[id][form])),
    coverage: {
      state: "observed",
      indicator_count: PROCUREMENT_OVERSIGHT_INDICATOR_COUNT,
      returned: selected.length,
      next_offset: nextOffset(request),
      not_returned: notReturnedIds(request).map((id) => ({
        id,
        title: document.indicators[id].overview.title,
        page_url: procurementOversightPageUrl(id),
      })),
      population_basis: "full_population_receipt",
      statement: document.coverage_statement,
    },
    // The day the summaries were pinned. Each indicator's vintage names the
    // fiscal years, reporting periods or register day it measures.
    freshness: { as_of: document.generated_at },
  };
}

/** The published headline sentence of an indicator already read. */
export function procurementOversightHeadline(indicator) {
  if (!isObject(indicator) || !PROCUREMENT_OVERSIGHT_INDICATORS.includes(indicator.id) || typeof indicator.headline !== "string" || !indicator.headline) {
    throw new TypeError("procurement oversight indicator is not recognized");
  }
  return indicator.headline;
}

export const PROCUREMENT_OVERSIGHT_CAPABILITY_ID = "procurement.oversight.get";
export const PROCUREMENT_OVERSIGHT_CAPABILITY_VERSION = "1.4.0";
export const PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE = "procurement.oversight.get@1";
export const PROCUREMENT_OVERSIGHT_PROVIDER_ID = "worker-static.procurement-oversight.get";
export const PROCUREMENT_OVERSIGHT_LIMITS = Object.freeze({
  indicatorMaximumLength: 64,
  maximumIndicators: PROCUREMENT_OVERSIGHT_PAGE_SIZE,
  maximumOffset: PROCUREMENT_OVERSIGHT_INDICATOR_COUNT - 1,
  maximumResponseBytes: RESEARCH_STRUCTURED_MAX_BYTES,
});
export const PROCUREMENT_OVERSIGHT_AVAILABILITY = Object.freeze(["complete", "unavailable"]);
export const PROCUREMENT_OVERSIGHT_REPRESENTATIONS = Object.freeze([
  Object.freeze({ id: "json", mediaType: "application/json", projection: "bounded oversight indicators with evidentiary status, vintage and source digests" }),
  Object.freeze({ id: "text-summary", mediaType: "text/plain", projection: "one headline sentence and scope note per indicator" }),
]);

const PROCUREMENT_OVERSIGHT_INPUT_FIELDS = new Set(["indicator", "offset"]);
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
      indicator: "exact indicator id; omit it for headline figures, twelve indicators at a time, name one for that indicator with its detail",
      offset: "whole number, default 0: where in the declared indicator order the headline figures start; coverage.next_offset gives the next one; not accepted with indicator",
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
    recordStates: "every indicator is measured over a whole published population and carries the source's scope note; counts are whole numbers and dollar amounts are exact decimal strings; vendor_exclusion_overlaps, parcel_ownership_and_city_leases, vendor_registry_connections and lobbying_and_awards keep an evidentiary status on every count of matched records, because no identifier confirms a name match: register links are counted apart as accepted, candidate and contradicted, one name carried by more than one person is counted as homonym and never merged, and a lead between two vendors stays a candidate; renewal_chains publishes its stated links as a lower bound and counts renewals it could not link; bid_competition carries no tax number; names of agencies, bidders, owners of record and addresses are carried as the source prints them, in detail only; every indicator carries headline, one published sentence of its headline figures, and the public page to cite for it; detail and evidence.does_not_establish are present only when one indicator is requested; an answer without indicator carries at most twelve indicators, coverage.next_offset is where the rest start or null, and coverage.not_returned names every indicator left out",
  },
  provenance: {
    readModel: "site/data/procurement_oversight_indicators.json",
    identity: "indicator.id",
    sourceObservation: "indicator.source.receipts, the schema and content digest of every full-population receipt the summary was read from; receipt_schema and receipt_sha256 repeat the first of them",
    coverage: "sixteen declared indicators, reconciled and shaped where the read model is built; the reader accepts it only when its shape and indicator ids are the declared ones",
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
      output: { availability: "complete", indicator: null, coverage: { returned: 12, population_basis: "full_population_receipt", next_offset: 12 } },
    },
    {
      input: { offset: 12 },
      output: { availability: "complete", indicator: null, coverage: { returned: 4, population_basis: "full_population_receipt", next_offset: null } },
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
  const { indicator, offset } = input;
  const hasOffset = offset !== undefined && offset !== null;
  if (hasOffset && (!Number.isInteger(offset) || offset < 0 || offset > PROCUREMENT_OVERSIGHT_LIMITS.maximumOffset)) {
    throw new TypeError(`offset must be a whole number from 0 through ${PROCUREMENT_OVERSIGHT_LIMITS.maximumOffset}`);
  }
  if (indicator === undefined || indicator === null || indicator === "") return { indicator: null, offset: hasOffset ? offset : 0 };
  if (typeof indicator !== "string" || indicator.length > PROCUREMENT_OVERSIGHT_LIMITS.indicatorMaximumLength
      || !PROCUREMENT_OVERSIGHT_INDICATORS.includes(indicator)) {
    throw new TypeError(`indicator must be one of: ${PROCUREMENT_OVERSIGHT_INDICATORS.join(", ")}`);
  }
  if (hasOffset) throw new TypeError("offset cannot be used with indicator");
  return { indicator, offset: null };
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
  const projected = projectProcurementOversight(model, input);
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
  const expected = selectedIndicators(normalized);
  if (!Array.isArray(result.indicators) || result.indicators.length !== expected.length) throw new TypeError("procurement.oversight.get returned the wrong indicators");
  result.indicators.forEach((indicator, index) => {
    const id = expected[index];
    if (indicator?.id !== id) throw new TypeError("procurement.oversight.get returned the wrong indicators");
    if (!PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES.includes(indicator.evidence?.evidentiary_status)
        || typeof indicator.evidence.scope_note !== "string" || !indicator.evidence.scope_note
        || typeof indicator.headline !== "string" || !indicator.headline
        || indicator.page_url !== procurementOversightPageUrl(id)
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
  const left = notReturnedIds(normalized);
  const { not_returned: named } = result.coverage;
  if (result.coverage.indicator_count !== PROCUREMENT_OVERSIGHT_INDICATOR_COUNT
      || result.coverage.next_offset !== nextOffset(normalized)
      || !Array.isArray(named) || named.length !== left.length
      || named.some((entry, index) => entry?.id !== left[index] || typeof entry.title !== "string" || !entry.title
        || entry.page_url !== procurementOversightPageUrl(left[index]))) {
    throw new TypeError("procurement.oversight.get coverage does not name the indicators left out");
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
      const request = normalizeProcurementOversightInput(input);
      try {
        return procurementOversightFromModel(await loadModel(), request);
      } catch (error) {
        console.error("Procurement oversight read model unavailable:", String(error?.message || error));
        return unavailable(request.indicator);
      }
    },
  });
}

function notReturnedText({ next_offset: next, not_returned: left }) {
  if (!left.length) return "";
  // A page that starts partway through leaves indicators out before it as well as after it.
  const first = PROCUREMENT_OVERSIGHT_INDICATORS.indexOf(left[0].id);
  const offsets = [...new Set([first < (next ?? PROCUREMENT_OVERSIGHT_INDICATOR_COUNT) ? 0 : null, next])].filter((offset) => offset !== null);
  return `\n\nNot in this answer: ${left.map(({ id, title }) => `${id} — ${title}`).join("; ")}. Call again with offset ${offsets.join(" and offset ")} for their headline figures, or name one for its detail.`;
}

/** The plain-text representation: one headline sentence and scope note per indicator, then the indicators left out. */
export function formatProcurementOversightText(result) {
  if (result.availability === "unavailable") return "Procurement oversight indicators are unavailable right now.";
  const lines = result.indicators.map((indicator, index) => (
    `${index + 1}. ${indicator.title} (${indicator.id}; ${indicator.evidence.evidentiary_status.replaceAll("_", " ")}) — ${procurementOversightHeadline(indicator)}\n   Page: ${indicator.page_url}\n   Scope: ${indicator.evidence.scope_note}`
  ));
  const more = result.indicator === null
    ? "Name one indicator for its detail."
    : "Omit indicator for headline figures, twelve indicators at a time.";
  return `${result.coverage.statement} Pinned ${result.freshness.as_of}. ${more}\n\n${lines.join("\n")}${notReturnedText(result.coverage)}`;
}
