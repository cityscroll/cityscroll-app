// Transport-neutral contract and read-model reader for the procurement oversight
// indicators: twenty-eight full-population indicators read from one published read
// model (site/data/procurement_oversight_indicators.json), in which each
// indicator arrives already shaped in its overview and detail forms with its
// headline sentence. The bid figures are replaced by the ones published with
// the bid records (withPublishedBidCompetition), and those worked out again from
// the City Record each day (withPublishedFindings). The HTTP route, the MCP tool, their text summaries and the
// public /oversight page all read it through this module; none of them computes
// a figure or reaches a publisher at request time.

import { agencyRouteAliasTarget, resolveAgencyIdentity } from "../site/agency_identity.mjs";
import { RESEARCH_STRUCTURED_MAX_BYTES, researchResponseBytes } from "./research_response_limits.mjs";

export const PROCUREMENT_OVERSIGHT_SCHEMA = "cityscroll.procurement_oversight_indicators.v4";
export const PROCUREMENT_OVERSIGHT_VERSION = 4;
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
  "change_order_escalation",
  "payment_fairness",
  "solicitation_lifecycle",
  "procurement_plan_execution",
  "contract_closeout",
  "amendment_velocity",
  "prequalified_pools",
  "tech_consulting",
  "noncomp_justifications",
  "subcontract_equity",
  "payment_seasonality",
  "expense_category_forensics",
]);

export const PROCUREMENT_OVERSIGHT_INDICATOR_COUNT = PROCUREMENT_OVERSIGHT_INDICATORS.length;
/** The most overview forms one answer carries, so that it stays inside the response budget. */
export const PROCUREMENT_OVERSIGHT_PAGE_SIZE = 12;
export const PROCUREMENT_OVERSIGHT_AGENCY_INDICATORS = Object.freeze([
  "city_record_notice_timing", "registration_retroactivity", "award_method_drift", "market_concentration",
]);
export const PROCUREMENT_OVERSIGHT_AGENCY_LIST_URL = "https://cityscroll.org/oversight/#agency-tables";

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
  change_order_escalation: "registered-value-growth",
  payment_fairness: "days-to-first-payment",
  solicitation_lifecycle: "solicitations-without-a-resolution",
  procurement_plan_execution: "planned-procurements",
  contract_closeout: "payments-after-the-end-date",
  amendment_velocity: "large-registered-increases",
  prequalified_pools: "prequalified-list-awards",
  tech_consulting: "technology-and-consulting",
  noncomp_justifications: "emergency-contract-length",
  subcontract_equity: "mwbe-payment-share",
  payment_seasonality: "payments-by-month",
  expense_category_forensics: "spending-categories",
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

// Each finding is worked out from its own sources, read on different days. A
// source pinned by edition alone (the tax lots, the agency plans) has no day.
function checkSourceReads(reads, id) {
  const where = `procurement oversight read model source_reads for ${id}`;
  if (!isObject(reads) || !Array.isArray(reads.sources) || !reads.sources.length) throw new TypeError(`${where} is missing`);
  for (const { source, read_on: on, edition } of reads.sources) {
    if (typeof source !== "string" || !source || !(on === null ? typeof edition === "string" && edition : CIVIL_DAY.test(String(on)))) {
      throw new TypeError(`${where} has a source without a date or an edition`);
    }
  }
  if (!CIVIL_DAY.test(String(reads.read_on)) || reads.read_on !== oldestRead(reads.sources)) throw new TypeError(`${where} does not carry its oldest date`);
}

const oldestRead = (sources) => sources.map(({ read_on: on }) => on).filter(Boolean).sort()[0];

/** One finding with the day each of its sources was read, or the edition of one that has no day. */
const withRecordsRead = (id, form, { sources }) => withPageUrl(id, {
  ...form,
  records_read: Object.fromEntries(sources.map(({ source, read_on: on, edition }) => [source, on ?? edition])),
});

const oldestRecordsRead = (indicators) => oldestRead(indicators.flatMap(({ records_read: read }) => Object.values(read))
  .filter((value) => CIVIL_DAY.test(value)).map((read_on) => ({ read_on })));

function checkAgencyRows(table, id) {
  const where = `procurement oversight read model agency_rows for ${id}`;
  if (!isObject(table)) throw new TypeError(`${where} is missing`);
  const { source_vocabulary, agencies, order, fields, notes, columns, rows } = table;
  if (typeof source_vocabulary !== "string" || !source_vocabulary || typeof order !== "string" || !order
      || !Array.isArray(notes) || notes.some((note) => typeof note !== "string" || !note)
      || !isObject(fields) || !Array.isArray(columns) || !columns.includes("agency")
      || new Set(columns).size !== columns.length
      || columns.some((column) => typeof column !== "string" || !Object.hasOwn(fields, column) || typeof fields[column] !== "string" || !fields[column])
      || !Array.isArray(rows) || agencies !== rows.length) {
    throw new TypeError(`${where} has incomplete table metadata`);
  }
  const agencyIndex = columns.indexOf("agency");
  if (rows.some((row) => !Array.isArray(row) || row.length !== columns.length || typeof row[agencyIndex] !== "string" || !row[agencyIndex])) {
    throw new TypeError(`${where} must have one cell per column and a printed agency name in every row`);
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
    checkSourceReads(entry.source_reads, id);
    if (PROCUREMENT_OVERSIGHT_AGENCY_INDICATORS.includes(id)) checkAgencyRows(entry.agency_rows, id);
    else if (Object.hasOwn(entry, "agency_rows")) throw new TypeError(`procurement oversight read model does not declare agency_rows for ${id}`);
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
  const readOn = String(published.indicator.overview?.vintage?.read_on || "");
  if (!CIVIL_DAY.test(readOn)) throw new TypeError("published bid competition figures do not say when they were read");
  // Figures published before the sources were listed carry one date for the whole bid ledger.
  const source_reads = published.indicator.source_reads ?? { read_on: readOn, sources: [{ source: "Bid results from DOT, DEP and DCAS", read_on: readOn }] };
  return validateProcurementOversightDocument({ ...document, indicators: { ...document.indicators, bid_competition: { ...published.indicator, source_reads } } });
}

// A daily job reads the City Record again, works out the findings that rest on it
// and publishes each in the shape of its committed entry.
export const PUBLISHED_FINDINGS_SCHEMA = "cityscroll.oversight_findings.v1";
export const PUBLISHED_FINDINGS_PATH = "data/oversight-findings.json";

/** The read model with each finding published since in place of the committed one. An id this model does not declare is left out. */
export function withPublishedFindings(document, published) {
  if (!isObject(published) || published.schema !== PUBLISHED_FINDINGS_SCHEMA || !isObject(published.indicators)) {
    throw new TypeError("published oversight findings have an unexpected schema");
  }
  const declared = Object.entries(published.indicators).filter(([id]) => PROCUREMENT_OVERSIGHT_INDICATORS.includes(id));
  return validateProcurementOversightDocument({ ...document, indicators: { ...document.indicators, ...Object.fromEntries(declared) } });
}

function requireDeclared(id) {
  if (!PROCUREMENT_OVERSIGHT_INDICATORS.includes(id)) throw new TypeError(`indicator must be one of: ${PROCUREMENT_OVERSIGHT_INDICATORS.join(", ")}`);
}

/** One indicator with its detail, read from a validated read model. */
export function projectProcurementOversightIndicator(document, id) {
  requireDeclared(id);
  const { detail, source_reads } = validateProcurementOversightDocument(document).indicators[id];
  return withRecordsRead(id, detail, source_reads);
}

function selectedIndicators({ indicator, offset, agency }) {
  if (agency) return PROCUREMENT_OVERSIGHT_AGENCY_INDICATORS;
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
  if (request.indicator !== null || request.agency) return [];
  const selected = selectedIndicators(request);
  return PROCUREMENT_OVERSIGHT_INDICATORS.filter((id) => !selected.includes(id));
}

export class UnknownProcurementOversightAgency extends TypeError {
  constructor() {
    super(`Agency not found. See the Every agency tables at ${PROCUREMENT_OVERSIGHT_AGENCY_LIST_URL} for printed names.`);
  }
}

const printedAgencyKey = (name) => name.trim().toLowerCase();
const agencyIdFor = (name) => agencyRouteAliasTarget(name) || resolveAgencyIdentity(name).canonical_id;

function agencyRowMatcher(document, agency, isKnownAgencyId) {
  const printed = printedAgencyKey(agency);
  const matchPrinted = (name) => printedAgencyKey(name) === printed;
  if (PROCUREMENT_OVERSIGHT_AGENCY_INDICATORS.some((id) => {
    const { columns, rows } = document.indicators[id].agency_rows;
    const agencyIndex = columns.indexOf("agency");
    return rows.some((row) => matchPrinted(row[agencyIndex]));
  })) return matchPrinted;

  // An explicit typed id can disambiguate a route id that also appears as a printed name.
  const route = printed.replace(/^agency:id:/, "");
  if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(route)) {
    const alias = agencyRouteAliasTarget(route);
    const identity = resolveAgencyIdentity(route);
    if (alias || (identity.matched && identity.canonical_id === route) || isKnownAgencyId?.(route)) {
      const canonical = alias || route;
      return (name) => agencyIdFor(name) === canonical;
    }
  }
  throw new UnknownProcurementOversightAgency();
}

function projectAgencyRows(table, matchAgency, { offset, limit }) {
  const { columns, source_vocabulary, fields, notes } = table;
  const agencyIndex = columns.indexOf("agency");
  const matching = matchAgency ? table.rows.filter((row) => matchAgency(row[agencyIndex])) : table.rows;
  return {
    source_vocabulary,
    fields: Object.fromEntries(columns.map((column) => [column, fields[column]])),
    notes: [...notes],
    total: matching.length,
    offset,
    rows: matching.slice(offset, limit === null ? undefined : offset + limit)
      .map((row) => Object.fromEntries(columns.map((column, index) => [column, row[index]]))),
    ...(matchAgency && !matching.length ? { message: "This finding has no row for that agency." } : {}),
  };
}

function projectedNextOffset(request, indicators) {
  if (request.agency) return null;
  if (!request.agency_rows) return nextOffset(request);
  const table = indicators[0]?.agency_rows;
  const next = request.offset + (table?.rows.length ?? 0);
  return next < table?.total ? next : null;
}

/**
 * The bounded answer: one page of overview forms in the declared order, starting
 * at `offset`, or one indicator's detail form when `indicator` names it.
 * Coverage names every indicator an overview page leaves out.
 */
export function projectProcurementOversight(document, input = {}, { isKnownAgencyId } = {}) {
  const request = normalizeProcurementOversightInput(input);
  const { indicator, agency, agency_rows } = request;
  validateProcurementOversightDocument(document);
  const selected = selectedIndicators(request);
  const form = indicator === null || agency_rows ? "overview" : "detail";
  const matchAgency = agency ? agencyRowMatcher(document, agency, isKnownAgencyId) : null;
  const indicators = selected.map((id) => {
    const entry = document.indicators[id];
    const result = withRecordsRead(id, entry[form], entry.source_reads);
    if (agency || agency_rows) result.agency_rows = projectAgencyRows(entry.agency_rows, matchAgency, request);
    return result;
  });
  return {
    indicator,
    indicators,
    coverage: {
      state: "observed",
      indicator_count: PROCUREMENT_OVERSIGHT_INDICATOR_COUNT,
      returned: selected.length,
      next_offset: projectedNextOffset(request, indicators),
      not_returned: notReturnedIds(request).map((id) => ({
        id,
        title: document.indicators[id].overview.title,
        page_url: procurementOversightPageUrl(id),
      })),
      population_basis: "full_population_receipt",
      statement: document.coverage_statement,
    },
    // The oldest day a source of these findings was read, and the day the
    // figures were published. Each indicator's records_read dates its own
    // sources, and its vintage names the fiscal years, reporting periods or
    // register day it measures.
    freshness: { as_of: oldestRecordsRead(indicators), published_on: document.generated_at },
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
export const PROCUREMENT_OVERSIGHT_CAPABILITY_VERSION = "1.8.0";
export const PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE = "procurement.oversight.get@1";
export const PROCUREMENT_OVERSIGHT_PROVIDER_ID = "worker-static.procurement-oversight.get";
export const PROCUREMENT_OVERSIGHT_LIMITS = Object.freeze({
  indicatorMaximumLength: 64,
  agencyMaximumLength: 200,
  maximumIndicators: PROCUREMENT_OVERSIGHT_PAGE_SIZE,
  maximumOffset: PROCUREMENT_OVERSIGHT_INDICATOR_COUNT - 1,
  maximumAgencyRowsPerPage: 50,
  maximumResponseBytes: RESEARCH_STRUCTURED_MAX_BYTES,
});
export const PROCUREMENT_OVERSIGHT_AVAILABILITY = Object.freeze(["complete", "unavailable"]);
export const PROCUREMENT_OVERSIGHT_REPRESENTATIONS = Object.freeze([
  Object.freeze({ id: "json", mediaType: "application/json", projection: "bounded oversight indicators with evidentiary status, vintage and source digests" }),
  Object.freeze({ id: "text-summary", mediaType: "text/plain", projection: "one headline and scope note per indicator, or agency row counts with finding links" }),
]);

const PROCUREMENT_OVERSIGHT_INPUT_FIELDS = new Set(["indicator", "offset", "agency", "agency_rows", "limit"]);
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
      offset: "whole number, default 0: where headline figures or an agency table page starts; use coverage.next_offset for the next page",
      agency: "whole printed name, ignoring case and surrounding space, or a known agency id; returns separate source rows from four findings; use agency:id:<id> when a printed name and id coincide",
      agency_rows: "with one of the four findings that publish agency rows, request a page of that table (true for the connector, 1 in the HTTP query)",
      limit: "agency table rows per page; 1 to 50, default 50",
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
    recordStates: "every indicator is measured over a whole published population and carries the source's scope note; counts are whole numbers and dollar amounts are exact decimal strings; vendor_exclusion_overlaps, parcel_ownership_and_city_leases, vendor_registry_connections and lobbying_and_awards keep an evidentiary status on every count of matched records, because no identifier confirms a name match: register links are counted apart as accepted, candidate and contradicted, one name carried by more than one person is counted as homonym and never merged, and a lead between two vendors stays a candidate; renewal_chains publishes its stated links as a lower bound and counts renewals it could not link; bid_competition carries no tax number; every indicator carries its headline and the public page to cite; a headline page carries at most twelve indicators and coverage.not_returned names the others; one indicator by itself includes its detail; an agency lookup or table page carries overview figures with agency_rows, the source vocabulary, column definitions, notes, total, offset and labelled rows; published spellings stay separate, missing agency rows carry a message, and suppressed shares stay null; coverage.next_offset gives the next page or null",
  },
  provenance: {
    readModel: "site/data/procurement_oversight_indicators.json",
    identity: "indicator.id",
    sourceObservation: "indicator.source.receipts, the schema and content digest of every full-population receipt the summary was read from; receipt_schema and receipt_sha256 repeat the first of them",
    coverage: "twenty-eight declared indicators, reconciled and shaped where the read model is built; the reader accepts it only when its shape and indicator ids are the declared ones",
  },
  freshness: {
    owner: "committed procurement oversight read model",
    projection: "indicator.records_read names each source behind a finding with the day it was read, or its edition when it has no day; freshness.as_of is the oldest of those days in the answer and freshness.published_on the day the figures were published; indicator.vintage names the fiscal years, reporting periods or register day each one measures",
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
      output: { availability: "complete", indicator: null, coverage: { returned: 12, population_basis: "full_population_receipt", next_offset: null } },
    },
    {
      input: { indicator: "vendor_exclusion_overlaps" },
      output: { availability: "complete", indicator: "vendor_exclusion_overlaps", evidentiary_status: "candidate" },
    },
    {
      input: { indicator: "vendor_registry_connections" },
      output: { availability: "complete", indicator: "vendor_registry_connections", evidentiary_status: "candidate", match_statuses: ["accepted", "candidate", "contradicted", "homonym"] },
    },
    {
      input: { agency: "citywide-administrative-services" },
      output: { availability: "complete", indicator: null, coverage: { returned: 4, next_offset: null } },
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
  const { indicator, offset, agency, agency_rows, limit } = input;
  const hasIndicator = indicator != null && indicator !== "";
  const hasOffset = offset !== undefined && offset !== null;
  const { indicatorMaximumLength, agencyMaximumLength, maximumAgencyRowsPerPage, maximumOffset } = PROCUREMENT_OVERSIGHT_LIMITS;
  if (hasIndicator && (typeof indicator !== "string" || indicator.length > indicatorMaximumLength
      || !PROCUREMENT_OVERSIGHT_INDICATORS.includes(indicator))) {
    throw new TypeError(`indicator must be one of: ${PROCUREMENT_OVERSIGHT_INDICATORS.join(", ")}`);
  }
  if (agency_rows != null && typeof agency_rows !== "boolean") throw new TypeError("agency_rows must be true or false");
  if (agency !== undefined) {
    if (typeof agency !== "string" || !agency.trim() || agency.length > agencyMaximumLength) {
      throw new TypeError(`agency must be a name or id of 1 through ${agencyMaximumLength} characters`);
    }
    if (hasIndicator || agency_rows || hasOffset || limit != null) throw new TypeError("agency cannot be used with indicator, agency_rows, offset or limit");
    return { indicator: null, agency: agency.trim(), offset: 0, limit: null };
  }
  if (agency_rows) {
    if (!PROCUREMENT_OVERSIGHT_AGENCY_INDICATORS.includes(indicator)) {
      throw new TypeError(`agency_rows requires one of: ${PROCUREMENT_OVERSIGHT_AGENCY_INDICATORS.join(", ")}`);
    }
    if (hasOffset && (!Number.isSafeInteger(offset) || offset < 0)) throw new TypeError("agency table offset must be a non-negative whole number");
    if (limit != null && (!Number.isInteger(limit) || limit < 1 || limit > maximumAgencyRowsPerPage)) {
      throw new TypeError(`limit must be a whole number from 1 through ${maximumAgencyRowsPerPage}`);
    }
    return { indicator, agency_rows: true, offset: offset ?? 0, limit: limit ?? maximumAgencyRowsPerPage };
  }
  if (limit != null) throw new TypeError("limit requires agency_rows");
  if (hasOffset && (!Number.isInteger(offset) || offset < 0 || offset > maximumOffset)) {
    throw new TypeError(`offset must be a whole number from 0 through ${maximumOffset}`);
  }
  if (!hasIndicator) return { indicator: null, offset: offset ?? 0 };
  if (hasOffset) throw new TypeError("offset cannot be used with indicator");
  return { indicator, offset: null };
}

function checkProjectedAgencyRows(table, request, id) {
  const where = `procurement.oversight.get agency rows are incomplete: ${id}`;
  if (!isObject(table) || typeof table.source_vocabulary !== "string" || !table.source_vocabulary
      || !isObject(table.fields) || typeof table.fields.agency !== "string" || !Array.isArray(table.notes)
      || !Number.isSafeInteger(table.total) || table.total < 0 || table.offset !== request.offset
      || !Array.isArray(table.rows)) throw new TypeError(where);
  const count = Math.max(table.total - table.offset, 0);
  const expectedRows = request.agency_rows ? Math.min(count, request.limit) : count;
  if (table.rows.length !== expectedRows
      || Boolean(table.message) !== Boolean(request.agency && !table.total)
      || table.rows.some((row) => !isObject(row) || typeof row.agency !== "string" || !row.agency
        || Object.keys(row).length !== Object.keys(table.fields).length
        || Object.keys(row).some((column) => typeof table.fields[column] !== "string"))) throw new TypeError(where);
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
export function procurementOversightFromModel(model, input = {}, options = {}) {
  const projected = projectProcurementOversight(model, input, options);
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
    if (!isObject(indicator.records_read) || !Object.values(indicator.records_read).some((value) => CIVIL_DAY.test(String(value)))) {
      throw new TypeError(`procurement.oversight.get indicator does not say when its sources were read: ${id}`);
    }
    const receipts = indicator.source.receipts;
    if (!Array.isArray(receipts) || !receipts.length
        || receipts.some((receipt) => typeof receipt?.schema !== "string" || !/^[0-9a-f]{64}$/.test(String(receipt.sha256 || "")))
        || receipts[0].sha256 !== indicator.source.receipt_sha256) {
      throw new TypeError(`procurement.oversight.get indicator does not name its source receipts: ${id}`);
    }
    if (Object.hasOwn(indicator, "detail") !== (normalized.indicator !== null && !normalized.agency_rows)) {
      throw new TypeError(`procurement.oversight.get detail does not match the request: ${id}`);
    }
    if (normalized.agency || normalized.agency_rows) checkProjectedAgencyRows(indicator.agency_rows, normalized, id);
    else if (Object.hasOwn(indicator, "agency_rows")) throw new TypeError(`procurement.oversight.get agency rows do not match the request: ${id}`);
  });
  if (!result.coverage || typeof result.coverage.statement !== "string" || result.coverage.returned !== expected.length
      || !result.freshness || !CIVIL_DAY.test(String(result.freshness.published_on))
      || result.freshness.as_of !== oldestRecordsRead(result.indicators)) {
    throw new TypeError("procurement.oversight.get coverage or freshness is incomplete");
  }
  const left = notReturnedIds(normalized);
  const { not_returned: named } = result.coverage;
  if (result.coverage.indicator_count !== PROCUREMENT_OVERSIGHT_INDICATOR_COUNT
      || result.coverage.next_offset !== projectedNextOffset(normalized, result.indicators)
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
export function procurementOversightProvider(loadModel, options = {}) {
  return Object.freeze({
    capabilityReference: PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE,
    providerId: PROCUREMENT_OVERSIGHT_PROVIDER_ID,
    async execute(input = {}) {
      const request = normalizeProcurementOversightInput(input);
      try {
        return procurementOversightFromModel(await loadModel(request), input, options);
      } catch (error) {
        if (error instanceof UnknownProcurementOversightAgency) throw error;
        console.error("Procurement oversight read model unavailable:", String(error?.message || error));
        return unavailable(request.indicator);
      }
    },
  });
}

function notReturnedText({ next_offset: next, not_returned: left }, firstId) {
  if (!left.length) return "";
  const first = PROCUREMENT_OVERSIGHT_INDICATORS.indexOf(firstId);
  const offsets = [];
  for (let offset = 0; offset < first; offset += PROCUREMENT_OVERSIGHT_PAGE_SIZE) offsets.push(offset);
  if (next !== null) offsets.push(next);
  return `\n\nNot in this answer: ${left.map(({ id, title }) => `${id} — ${title}`).join("; ")}. Call again with offset ${offsets.join(" and offset ")} for their headline figures, or name one for its detail.`;
}

const DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" });
const readText = ([source, read]) => `${source} ${CIVIL_DAY.test(read) ? DAY.format(new Date(`${read}T00:00:00Z`)) : `(${read})`}`;

/** The plain-text representation: one headline sentence, scope note and list of dated sources per indicator, then the indicators left out. */
export function formatProcurementOversightText(result) {
  if (result.availability === "unavailable") return "Procurement oversight indicators are unavailable right now.";
  if (result.indicators[0]?.agency_rows) {
    const lines = result.indicators.map(({ title, page_url, agency_rows: table }) =>
      `${title}: ${table.message ?? `${table.rows.length} of ${table.total} agency rows shown.`} ${page_url}#every-agency`);
    if (result.coverage.next_offset !== null) lines.push(`Use offset ${result.coverage.next_offset} for the next agency rows.`);
    return lines.join("\n");
  }
  const lines = result.indicators.map((indicator, index) => (
    `${index + 1}. ${indicator.title} (${indicator.id}; ${indicator.evidence.evidentiary_status.replaceAll("_", " ")}) — ${procurementOversightHeadline(indicator)}\n   Page: ${indicator.page_url}\n   Scope: ${indicator.evidence.scope_note}\n   Records read: ${Object.entries(indicator.records_read).map(readText).join("; ")}.`
  ));
  const more = result.indicator === null
    ? "Name one indicator for its detail."
    : "Omit indicator for headline figures, twelve indicators at a time.";
  return `${result.coverage.statement} ${more}\n\n${lines.join("\n")}${notReturnedText(result.coverage, result.indicators[0]?.id)}`;
}
