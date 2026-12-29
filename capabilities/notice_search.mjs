// Transport-neutral contract for the bounded recent-notice search operation.
// Delivery adapters own their defaults and presentation; the provider owns SQL,
// ranking, fallback, and record serialization.

export const NOTICE_SEARCH_CAPABILITY_ID = "notice.search";
export const NOTICE_SEARCH_CAPABILITY_VERSION = "1.1.0";
export const NOTICE_SEARCH_CAPABILITY_REFERENCE = "notice.search@1";
export const NOTICE_SEARCH_PROVIDER_ID = "worker-d1.notice-search";
export const NOTICE_SEARCH_LIMITS = Object.freeze({
  minimum: 1,
  maximum: 100,
});
export const NOTICE_SEARCH_INPUT_BOUNDS = Object.freeze({
  maximumTermGroups: 64,
  maximumTermsPerGroup: 64,
  maximumTermLength: 500,
  maximumOffset: 100_000,
  maximumCountGroups: 200,
});
/** What a count can be grouped by. */
export const NOTICE_SEARCH_COUNT_GROUPS = Object.freeze(["month", "agency", "type"]);
/** `record` carries attachment text and extracted facts; `list` leaves them to notice.get. */
export const NOTICE_SEARCH_REPRESENTATIONS = Object.freeze(["record", "list"]);
/** Notice types the City Record publishes, for reading a caller's spelling. */
export const NOTICE_SEARCH_TYPES = Object.freeze([
  "Award",
  "Intent to Award",
  "Meeting",
  "Notice",
  "Public Comment",
  "Public Hearings",
  "Sale",
  "Solicitation",
  "Vendor List",
]);
export const NOTICE_SEARCH_ORDERINGS = Object.freeze([
  "start_date",
  "contract_amount",
  "score",
]);
export const NOTICE_SEARCH_AVAILABILITY = Object.freeze([
  "complete",
  "empty",
  "unavailable",
]);

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const INPUT_FIELDS = new Set([
  "termGroups",
  "section",
  "agency",
  "category",
  "noticeType",
  "minAmount",
  "maxAmount",
  "excludeSpecialCase",
  "excludeRollingDeadlines",
  "openOnly",
  "dueBefore",
  "sinceDate",
  "untilDate",
  "today",
  "orderBy",
  "limit",
  "offset",
  "countBy",
  "includeTotal",
  "representation",
]);
// How much of an answer to return, as against which notices it is about.
const PAGE_FIELDS = new Set(["limit", "offset", "representation", "includeTotal"]);
const CURSOR_FIELDS = Object.freeze([...INPUT_FIELDS].filter((field) => !PAGE_FIELDS.has(field)));

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

export const NOTICE_SEARCH_CAPABILITY = deepFreeze({
  id: NOTICE_SEARCH_CAPABILITY_ID,
  version: NOTICE_SEARCH_CAPABILITY_VERSION,
  reference: NOTICE_SEARCH_CAPABILITY_REFERENCE,
  owner: "notices",
  operation: "read",
  authority: {
    class: "public-read",
    sideEffect: "none",
    approval: "none",
  },
  cost: {
    class: "bounded-d1-read",
    machineFanOut: "low",
  },
  bounds: {
    input: { ...NOTICE_SEARCH_INPUT_BOUNDS, ...NOTICE_SEARCH_LIMITS },
    output: { maximumResults: NOTICE_SEARCH_LIMITS.maximum },
  },
  input: {
    schema: "cityscroll.capability.notice_search.input.v1",
    termGroups: "bounded AND-of-OR term arrays",
    limits: NOTICE_SEARCH_LIMITS,
    termBounds: NOTICE_SEARCH_INPUT_BOUNDS,
    orderings: NOTICE_SEARCH_ORDERINGS,
    publicationDates: "inclusive sinceDate and untilDate",
    countGroups: NOTICE_SEARCH_COUNT_GROUPS,
    representations: NOTICE_SEARCH_REPRESENTATIONS,
    adapterDefaults: true,
  },
  output: {
    schema: "cityscroll.capability.notice_search.output.v1",
    fields: ["terms_used", "total_matches", "counts", "coverage", "pagination", "retrieval", "results"],
    totalMatches: "every notice matching the filters, whatever the page holds; null only when includeTotal is false",
    availability: NOTICE_SEARCH_AVAILABILITY,
    privateFieldsForbidden: ["_haystack"],
  },
  provenance: {
    recordIdentity: "request_id",
    matchEvidence: "match_provenance",
    rawQueryLogging: false,
  },
  freshness: {
    owner: "D1 notice-mirror read model",
    projection: "adapter-owned",
  },
  examples: [
    {
      input: { termGroups: [["construction", "scaffolding"]], limit: 10 },
      output: { availability: "complete", maximumResults: 10 },
    },
    {
      input: { termGroups: [], openOnly: true, limit: 1 },
      output: { availability: "empty", maximumResults: 1 },
    },
    {
      input: { agency: "Environmental Protection", noticeType: "Award", sinceDate: "2026-11-01", untilDate: "2026-11-30", countBy: "type" },
      output: { availability: "complete", results: 0, counts: "one row for each notice type" },
    },
  ],
  provider: {
    id: NOTICE_SEARCH_PROVIDER_ID,
    module: "worker/src/lib/notices.mjs",
    export: "workerD1NoticeSearch",
    store: "Cloudflare D1",
    readModel: "recent notices mirror",
  },
  adapters: [
    {
      id: "worker-http.search.notice-lane@1",
      module: "worker/src/search.mjs",
      kind: "http-lane",
      route: "GET /search",
      surface: "Universal search",
    },
    {
      id: "mcp.search_notices@1",
      module: "worker/src/mcp.mjs",
      kind: "mcp-tool",
      tool: "search_notices",
      route: "POST /mcp",
      surface: "MCP",
    },
  ],
});

function assertNullableString(value, field) {
  if (value !== undefined && value !== null && typeof value !== "string") {
    throw new TypeError(`${field} must be a string or null`);
  }
}

function assertNullableDate(value, field) {
  assertNullableString(value, field);
  if (value === undefined || value === null) return;
  if (!ISO_DATE.test(value)) throw new TypeError(`${field} must be an ISO date`);
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new TypeError(`${field} must be an ISO date`);
  }
}

/** Validate the canonical input without normalizing or changing provider semantics. */
export function validateNoticeSearchInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("notice.search input must be an object");
  }
  for (const field of Object.keys(input)) {
    if (!INPUT_FIELDS.has(field)) throw new TypeError(`unknown notice.search input field: ${field}`);
  }
  const groups = input.termGroups ?? [];
  if (!Array.isArray(groups) || groups.length > NOTICE_SEARCH_INPUT_BOUNDS.maximumTermGroups) {
    throw new TypeError("termGroups exceeds the bounded AND-of-OR contract");
  }
  for (const group of groups) {
    if (!Array.isArray(group) || group.length > NOTICE_SEARCH_INPUT_BOUNDS.maximumTermsPerGroup) {
      throw new TypeError("termGroups exceeds the bounded AND-of-OR contract");
    }
    for (const term of group) {
      if (typeof term !== "string" || term.length > NOTICE_SEARCH_INPUT_BOUNDS.maximumTermLength) {
        throw new TypeError("notice.search terms must be bounded strings");
      }
    }
  }
  for (const field of ["section", "agency", "category", "noticeType"]) {
    assertNullableString(input[field], field);
  }
  for (const field of ["minAmount", "maxAmount"]) {
    const value = input[field];
    if (value !== undefined && value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
      throw new TypeError(`${field} must be a finite number or null`);
    }
  }
  for (const field of ["excludeSpecialCase", "excludeRollingDeadlines", "openOnly", "includeTotal"]) {
    if (input[field] !== undefined && typeof input[field] !== "boolean") {
      throw new TypeError(`${field} must be a boolean`);
    }
  }
  for (const field of ["dueBefore", "sinceDate", "untilDate", "today"]) assertNullableDate(input[field], field);
  if (input.sinceDate && input.untilDate && input.sinceDate > input.untilDate) {
    throw new TypeError("sinceDate must not be after untilDate");
  }
  if (input.countBy !== undefined && input.countBy !== null && !NOTICE_SEARCH_COUNT_GROUPS.includes(input.countBy)) {
    throw new TypeError(`countBy must be one of: ${NOTICE_SEARCH_COUNT_GROUPS.join(", ")}`);
  }
  if (input.representation !== undefined && !NOTICE_SEARCH_REPRESENTATIONS.includes(input.representation)) {
    throw new TypeError(`representation must be one of: ${NOTICE_SEARCH_REPRESENTATIONS.join(", ")}`);
  }
  if (input.offset !== undefined
      && (!Number.isInteger(input.offset) || input.offset < 0 || input.offset > NOTICE_SEARCH_INPUT_BOUNDS.maximumOffset)) {
    throw new TypeError(`offset must be an integer from 0 through ${NOTICE_SEARCH_INPUT_BOUNDS.maximumOffset}`);
  }
  if (input.orderBy !== undefined && input.orderBy !== null && !NOTICE_SEARCH_ORDERINGS.includes(input.orderBy)) {
    throw new TypeError("orderBy is not a supported notice.search ordering");
  }
  if (
    input.limit !== undefined
    && (!Number.isInteger(input.limit)
      || input.limit < NOTICE_SEARCH_LIMITS.minimum
      || input.limit > NOTICE_SEARCH_LIMITS.maximum)
  ) {
    throw new TypeError(`limit must be an integer from ${NOTICE_SEARCH_LIMITS.minimum} through ${NOTICE_SEARCH_LIMITS.maximum}`);
  }
  return input;
}

function validateNoticeCounts(result) {
  const { counts } = result;
  if (!NOTICE_SEARCH_COUNT_GROUPS.includes(counts.by) || !Array.isArray(counts.groups)
      || counts.groups.length > NOTICE_SEARCH_INPUT_BOUNDS.maximumCountGroups
      || !Number.isInteger(counts.groups_total) || counts.groups_total < counts.groups.length
      || !counts.groups.every((group) => typeof group?.label === "string" && Number.isInteger(group.count) && group.count > 0)) {
    throw new TypeError("notice.search counts are invalid");
  }
  const counted = counts.groups.reduce((total, group) => total + group.count, 0);
  if (counts.groups_total === counts.groups.length ? counted !== result.total_matches : counted > result.total_matches) {
    throw new TypeError("notice.search counts must add up to total_matches");
  }
}

/** Validate the existing provider result without cloning or widening it. */
export function validateNoticeSearchOutput(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new TypeError("notice.search provider must return an object");
  }
  if (!Array.isArray(result.terms_used) || !result.terms_used.every((term) => typeof term === "string")) {
    throw new TypeError("notice.search terms_used must be strings");
  }
  if (!Array.isArray(result.results) || result.results.length > NOTICE_SEARCH_LIMITS.maximum) {
    throw new TypeError("notice.search results exceed the declared bound");
  }
  if (result.total_matches !== null
      && (!Number.isInteger(result.total_matches) || result.total_matches < result.results.length)) {
    throw new TypeError("notice.search total_matches must count every match, or be null when no total was asked for");
  }
  if (result.counts != null) validateNoticeCounts(result);
  const page = result.pagination;
  if (page != null && (!Number.isInteger(page.limit) || !Number.isInteger(page.offset) || page.offset < 0
      || page.returned !== result.results.length || typeof page.truncated !== "boolean"
      || (page.next_cursor !== null && typeof page.next_cursor !== "string")
      || page.truncated !== (page.next_cursor !== null))) {
    throw new TypeError("notice.search pagination is invalid");
  }
  const retrieval = result.retrieval;
  if (!retrieval || typeof retrieval !== "object") throw new TypeError("notice.search retrieval is required");
  if (typeof retrieval.method !== "string" || !retrieval.method) {
    throw new TypeError("notice.search retrieval.method is required");
  }
  if (retrieval.fallback_reason !== null && typeof retrieval.fallback_reason !== "string") {
    throw new TypeError("notice.search retrieval.fallback_reason must be a string or null");
  }
  if (typeof retrieval.duration_ms !== "number" || !Number.isFinite(retrieval.duration_ms) || retrieval.duration_ms < 0) {
    throw new TypeError("notice.search retrieval.duration_ms must be a non-negative number");
  }
  if (retrieval.rows_read !== null && (!Number.isFinite(retrieval.rows_read) || retrieval.rows_read < 0)) {
    throw new TypeError("notice.search retrieval.rows_read must be non-negative or null");
  }
  if (!Number.isInteger(retrieval.result_count) || retrieval.result_count !== result.results.length) {
    throw new TypeError("notice.search retrieval.result_count must equal the result count");
  }
  if (result.results.some((record) => record && Object.hasOwn(record, "_haystack"))) {
    throw new TypeError("notice.search results must not expose the private haystack");
  }
  return result;
}

/** Complete and empty are provider results; unavailable remains an adapter-level state. */
export function noticeSearchAvailability(result) {
  validateNoticeSearchOutput(result);
  return result.results.length || result.total_matches > 0 ? "complete" : "empty";
}

/**
 * The filters a cursor belongs to: everything that decides which notices match
 * and in what order, and nothing about the page itself.
 */
export function noticeSearchCursorScope(input) {
  return CURSOR_FIELDS.map((field) => input[field] ?? null);
}

/** Execute one explicit provider. This is deliberately not a service locator. */
export async function executeNoticeSearch(provider, input) {
  validateNoticeSearchInput(input);
  if (
    !provider
    || provider.capabilityReference !== NOTICE_SEARCH_CAPABILITY_REFERENCE
    || provider.providerId !== NOTICE_SEARCH_PROVIDER_ID
    || typeof provider.execute !== "function"
  ) {
    throw new TypeError("notice.search requires the registered explicit provider");
  }
  const result = await provider.execute(input);
  return validateNoticeSearchOutput(result);
}
