/**
 * Search-execution receipt contract — the narrow waist between a completed
 * browser Search and private operational storage.
 *
 * One receipt observes the FINAL rendered result state once. It is not a second
 * search implementation, it never scrapes the DOM, and it never becomes a public
 * surface: every field here is private operational evidence, read back only
 * through an authenticated route.
 *
 * The browser supplies the query, visible outcome, rendered rows, and producer
 * response versions. The Worker supplies (and always owns) identity, received
 * time, network observation, traffic class, retention, and size limits — a
 * submitted value for a Worker-owned field is rejected, never trusted.
 */

export const SEARCH_EXECUTION_RECEIPT_SCHEMA = "cityscroll.search_execution.v1";
export const SEARCH_ACTIVITY_INTAKE_PATH = "/search-activity";
export const SEARCH_ACTIVITY_ADMIN_PATH = "/admin/search-activity";

/** The one canonical Search document a receipt may describe. */
export const SEARCH_ACTIVITY_CANONICAL_SEARCH_PATH = "/search/";

/**
 * Row ceiling. Mirrors the existing renderer limits (keyword RESULT_LIMIT 100 plus
 * the bounded semantic candidate set of 20). A longer list is a malformed claim
 * about what a reader saw, not a larger diagnostic sample.
 */
export const SEARCH_ACTIVITY_MAX_RESULT_ROWS = 120;
export const SEARCH_ACTIVITY_MAX_REQUEST_BYTES = 32_768;
export const SEARCH_ACTIVITY_MAX_QUERY_LENGTH = 240;
export const SEARCH_ACTIVITY_RETENTION_DAYS = 30;

export const SEARCH_ACTIVITY_OUTCOME_STATES = Object.freeze([
  "matched",
  "partial",
  "empty",
  "unavailable",
]);

/** Result families the canonical Search document renders into visible lanes. */
export const SEARCH_ACTIVITY_FAMILIES = Object.freeze([
  "contracts",
  "people-organizations",
  "land",
  "rules",
  "meetings",
  "exams",
  "consultations",
]);

/** Which producer a rendered row came from. */
export const SEARCH_ACTIVITY_ROW_KINDS = Object.freeze(["keyword", "semantic"]);

/**
 * The front-door scope `/search/` actually served this execution under. Kept in
 * lockstep with `site/search_front_door_scope.mjs`'s registered scope ids — the
 * receipt tests fail on drift so a newly registered narrowing cannot silently
 * fall back to an unrecognized value here. `"all"` is the historical default:
 * every receipt stored before this scope existed searched every family, so an
 * absent value normalizes to `"all"` rather than an unknown state.
 */
export const SEARCH_ACTIVITY_FRONT_DOOR_SCOPES = Object.freeze(["all", "contracts", "consultations"]);

/** Place-context keys the canonical Search route already carries. */
export const SEARCH_ACTIVITY_SCOPE_KEYS = Object.freeze([
  "boro",
  "cd",
  "council",
  "neighborhood",
  "scope",
]);

/**
 * Route roots a rendered canonical link may sit under. Kept in lockstep with the
 * Search document contract's own accepted roots; the receipt tests fail on drift
 * so a widened renderer cannot silently widen what a receipt will store.
 */
export const SEARCH_ACTIVITY_SAFE_LINK_ROOTS = Object.freeze([
  "/administrative-code/",
  "/agencies/",
  "/browse/",
  "/committees/",
  "/community-boards/",
  "/contracts/",
  "/exams/",
  "/mandates/",
  "/meetings/",
  "/notices/",
  "/officials/",
  "/parcels/",
  "/people/",
  "/procurements/",
  "/vendors/",
  "/consultations/",
]);

const SUBMISSION_KEYS = Object.freeze([
  "schema",
  "occurred_at",
  "query",
  "search_path",
  "scope",
  "front_door_scope",
  "outcome",
  "rendered_count",
  "family_counts",
  "incomplete_families",
  "results",
  "producers",
]);

const QUERY_KEYS = Object.freeze(["raw", "normalized"]);
const ROW_KEYS = Object.freeze([
  "reference",
  "entity_type",
  "family",
  "kind",
  "rank",
  "title",
  "canonical_href",
]);
const PRODUCER_KEYS = Object.freeze([
  "search_method",
  "search_schema",
  "candidates_method",
  "candidates_schema",
]);

const FAMILY_SET = new Set(SEARCH_ACTIVITY_FAMILIES);
const OUTCOME_SET = new Set(SEARCH_ACTIVITY_OUTCOME_STATES);
const ROW_KIND_SET = new Set(SEARCH_ACTIVITY_ROW_KINDS);
const FRONT_DOOR_SCOPE_SET = new Set(SEARCH_ACTIVITY_FRONT_DOOR_SCOPES);
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;

function plainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Collapse control characters and whitespace, then bound the length. */
export function cleanReceiptText(value, max = 500) {
  return String(value ?? "")
    .replace(CONTROL_CHARACTERS, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function unknownKey(candidate, allowed) {
  return Object.keys(candidate).find((key) => !allowed.includes(key)) || null;
}

function boundedCount(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= SEARCH_ACTIVITY_MAX_RESULT_ROWS;
}

/**
 * A rendered canonical link must be a same-site absolute path under a known
 * result root. Anything else is a malformed reference, not a smaller receipt.
 */
export function isSafeSearchActivityLink(value) {
  const route = cleanReceiptText(value, 600);
  if (!route || !route.startsWith("/") || route.startsWith("//") || route.includes("\\")) return false;
  let parsed;
  try {
    parsed = new URL(route, "https://cityscroll.org");
  } catch {
    return false;
  }
  if (parsed.origin !== "https://cityscroll.org" || parsed.pathname.includes("..")) return false;
  return SEARCH_ACTIVITY_SAFE_LINK_ROOTS.some((root) => parsed.pathname.startsWith(root));
}

/** ISO-8601 instant in UTC, as epoch milliseconds, or null. */
export function receiptInstant(value) {
  const text = cleanReceiptText(value, 40);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(text)) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

function normalizedQueryPair(candidate) {
  if (!plainObject(candidate)) return { reason: "query" };
  if (unknownKey(candidate, QUERY_KEYS)) return { reason: "unknown_field" };
  const raw = cleanReceiptText(candidate.raw, SEARCH_ACTIVITY_MAX_QUERY_LENGTH);
  const normalized = cleanReceiptText(candidate.normalized, SEARCH_ACTIVITY_MAX_QUERY_LENGTH);
  if (!raw || !normalized) return { reason: "query" };
  return { value: { raw, normalized } };
}

/**
 * `null`/absent means "all" — the only front door there was before this scope
 * existed, and the honest reading of a receipt that never named a narrowing.
 */
function normalizedFrontDoorScope(candidate) {
  if (candidate == null) return { value: "all" };
  const scope = cleanReceiptText(candidate, 40);
  if (!FRONT_DOOR_SCOPE_SET.has(scope)) return { reason: "front_door_scope" };
  return { value: scope };
}

function normalizedScope(candidate) {
  if (candidate == null) return { value: {} };
  if (!plainObject(candidate)) return { reason: "scope" };
  if (unknownKey(candidate, SEARCH_ACTIVITY_SCOPE_KEYS)) return { reason: "unknown_field" };
  const scope = {};
  for (const key of SEARCH_ACTIVITY_SCOPE_KEYS) {
    if (!Object.hasOwn(candidate, key)) continue;
    const value = cleanReceiptText(candidate[key], 80);
    if (!value) return { reason: "scope" };
    scope[key] = value;
  }
  return { value: scope };
}

function normalizedFamilyCounts(candidate) {
  if (candidate == null) return { value: {} };
  if (!plainObject(candidate)) return { reason: "family_counts" };
  if (unknownKey(candidate, SEARCH_ACTIVITY_FAMILIES)) return { reason: "unknown_field" };
  const counts = {};
  for (const [family, value] of Object.entries(candidate)) {
    if (!FAMILY_SET.has(family) || !boundedCount(value)) return { reason: "family_counts" };
    counts[family] = value;
  }
  return { value: counts };
}

function normalizedIncompleteFamilies(candidate) {
  if (candidate == null) return { value: [] };
  if (!Array.isArray(candidate) || candidate.length > SEARCH_ACTIVITY_FAMILIES.length) {
    return { reason: "incomplete_families" };
  }
  const families = [];
  for (const raw of candidate) {
    const family = cleanReceiptText(raw, 80);
    if (!FAMILY_SET.has(family) || families.includes(family)) return { reason: "incomplete_families" };
    families.push(family);
  }
  return { value: families };
}

function normalizedRow(candidate, expectedRank) {
  if (!plainObject(candidate)) return { reason: "result_row" };
  if (unknownKey(candidate, ROW_KEYS)) return { reason: "unknown_field" };
  const reference = cleanReceiptText(candidate.reference, 360);
  const entityType = cleanReceiptText(candidate.entity_type, 80);
  const family = cleanReceiptText(candidate.family, 80);
  const kind = cleanReceiptText(candidate.kind, 40);
  const title = cleanReceiptText(candidate.title, 500);
  const canonicalHref = cleanReceiptText(candidate.canonical_href, 600);
  if (!reference || !entityType || !title) return { reason: "result_row" };
  if (!FAMILY_SET.has(family) || !ROW_KIND_SET.has(kind)) return { reason: "result_row" };
  if (candidate.rank !== expectedRank) return { reason: "result_rank" };
  // A keyword row is only ever rendered behind a canonical link, so a missing one
  // means the submission does not describe the visible page. A bounded-source
  // passage can legitimately render without one; anything present must still be safe.
  if (!canonicalHref && kind === "semantic" && candidate.canonical_href == null) {
    return {
      value: {
        reference,
        entity_type: entityType,
        family,
        kind,
        rank: expectedRank,
        title,
        canonical_href: null,
      },
    };
  }
  if (!isSafeSearchActivityLink(canonicalHref)) return { reason: "result_reference" };
  return {
    value: {
      reference,
      entity_type: entityType,
      family,
      kind,
      rank: expectedRank,
      title,
      canonical_href: canonicalHref,
    },
  };
}

function normalizedProducers(candidate) {
  const empty = Object.fromEntries(PRODUCER_KEYS.map((key) => [key, null]));
  if (candidate == null) return { value: empty };
  if (!plainObject(candidate)) return { reason: "producers" };
  if (unknownKey(candidate, PRODUCER_KEYS)) return { reason: "unknown_field" };
  const producers = { ...empty };
  for (const key of PRODUCER_KEYS) {
    producers[key] = candidate[key] == null ? null : (cleanReceiptText(candidate[key], 120) || null);
  }
  return { value: producers };
}

/**
 * Validate one browser submission. Strict by construction: unknown fields,
 * excessive result lists, malformed references, and out-of-order ranks are
 * rejected rather than trimmed, so a stored receipt always means what it says.
 *
 * Returns `{ ok: true, value }` or `{ ok: false, reason }`.
 */
export function normalizeSearchExecutionSubmission(input) {
  if (!plainObject(input)) return { ok: false, reason: "not_an_object" };
  if (unknownKey(input, SUBMISSION_KEYS)) return { ok: false, reason: "unknown_field" };
  if (input.schema !== SEARCH_EXECUTION_RECEIPT_SCHEMA) return { ok: false, reason: "schema" };

  const occurredAtMs = receiptInstant(input.occurred_at);
  if (occurredAtMs === null) return { ok: false, reason: "occurred_at" };

  const query = normalizedQueryPair(input.query);
  if (query.reason) return { ok: false, reason: query.reason };

  if (cleanReceiptText(input.search_path, 120) !== SEARCH_ACTIVITY_CANONICAL_SEARCH_PATH) {
    return { ok: false, reason: "search_path" };
  }

  const scope = normalizedScope(input.scope);
  if (scope.reason) return { ok: false, reason: scope.reason };

  const frontDoorScope = normalizedFrontDoorScope(input.front_door_scope);
  if (frontDoorScope.reason) return { ok: false, reason: frontDoorScope.reason };

  const outcome = cleanReceiptText(input.outcome, 40);
  if (!OUTCOME_SET.has(outcome)) return { ok: false, reason: "outcome" };

  const familyCounts = normalizedFamilyCounts(input.family_counts);
  if (familyCounts.reason) return { ok: false, reason: familyCounts.reason };

  const incompleteFamilies = normalizedIncompleteFamilies(input.incomplete_families);
  if (incompleteFamilies.reason) return { ok: false, reason: incompleteFamilies.reason };

  if (!Array.isArray(input.results)) return { ok: false, reason: "results" };
  if (input.results.length > SEARCH_ACTIVITY_MAX_RESULT_ROWS) {
    return { ok: false, reason: "too_many_results" };
  }

  const results = [];
  for (const [index, raw] of input.results.entries()) {
    const row = normalizedRow(raw, index + 1);
    if (row.reason) return { ok: false, reason: row.reason };
    results.push(row.value);
  }

  if (!boundedCount(input.rendered_count) || input.rendered_count !== results.length) {
    return { ok: false, reason: "rendered_count" };
  }
  if ((outcome === "unavailable" || outcome === "empty") && results.length) {
    return { ok: false, reason: "outcome" };
  }
  if (outcome === "matched" && !results.length) return { ok: false, reason: "outcome" };

  for (const family of SEARCH_ACTIVITY_FAMILIES) {
    const rendered = results.filter((row) => row.family === family).length;
    if (rendered !== (familyCounts.value[family] || 0)) return { ok: false, reason: "family_counts" };
  }

  const producers = normalizedProducers(input.producers);
  if (producers.reason) return { ok: false, reason: producers.reason };

  return {
    ok: true,
    value: {
      schema: SEARCH_EXECUTION_RECEIPT_SCHEMA,
      occurred_at: new Date(occurredAtMs).toISOString(),
      query: query.value,
      search_path: SEARCH_ACTIVITY_CANONICAL_SEARCH_PATH,
      scope: scope.value,
      front_door_scope: frontDoorScope.value,
      outcome,
      rendered_count: results.length,
      family_counts: familyCounts.value,
      incomplete_families: incompleteFamilies.value,
      results,
      producers: producers.value,
    },
  };
}

/* ------------------------------------------------------------------------- *
 * v2: durable search telemetry (executions + interactions).
 *
 * The v1 receipt above is untouched and keeps its own schema, shape and store.
 * v2 is a second, additive contract on the same intake route: one execution
 * receipt per completed search on a named surface, and one interaction receipt
 * per reader action taken on that execution's results. Both are private
 * operational evidence persisted to the Worker's private D1 database.
 *
 * Ownership is the same as v1: the browser supplies what it observed; the Worker
 * supplies (and always owns) received time, browser identity, account identity,
 * account label, and traffic class. A submitted value for any Worker-owned field
 * is rejected, never stored and never trusted.
 * ------------------------------------------------------------------------- */

export const SEARCH_EXECUTION_V2_SCHEMA = "cityscroll.search_execution.v2";
export const SEARCH_INTERACTION_V2_SCHEMA = "cityscroll.search_interaction.v2";

export const SEARCH_TELEMETRY_SURFACES = Object.freeze(["wincitywork_live", "cityscroll_search"]);

export const SEARCH_TELEMETRY_TRAFFIC_CLASSES = Object.freeze(["production", "developer", "synthetic"]);

export const SEARCH_INTERACTION_ACTIONS = Object.freeze([
  "click_notice",
  "pogo_back",
  "open_plain",
  "pursue_bid",
  "save_shortlist",
  "alert_subscribe",
  "zero_result_recovery_click",
  "adjacent_explore",
  "adjacent_dismiss",
]);

/** Top results kept per execution: enough to read ranking, bounded by design. */
export const SEARCH_TELEMETRY_MAX_TOP_RESULTS = 15;
export const SEARCH_TELEMETRY_MAX_EXPANDED_TERMS = 40;
export const SEARCH_TELEMETRY_MAX_FILTERS_BYTES = 4_096;
export const SEARCH_TELEMETRY_MAX_TARGET_META_BYTES = 2_048;
export const SEARCH_TELEMETRY_MAX_SEQ_INDEX = 100_000;
export const SEARCH_TELEMETRY_MAX_COUNT = 10_000_000;
export const SEARCH_TELEMETRY_MAX_LATENCY_MS = 10 * 60 * 1000;
export const SEARCH_TELEMETRY_MAX_GAP_MS = 400 * 24 * 3600 * 1000;
export const SEARCH_TELEMETRY_MAX_DWELL_MS = 24 * 3600 * 1000;
export const SEARCH_TELEMETRY_MAX_RANK = 1_000;

/**
 * Fields only the Worker may set. Naming one in a submission is a spoof attempt
 * (or a confused client), so the whole submission is refused rather than trimmed.
 */
export const SEARCH_TELEMETRY_WORKER_OWNED_FIELDS = Object.freeze([
  "account_label",
  "subscriber_id",
  "visitor_id",
  "traffic_class",
  "received_at",
  "email",
]);

/** Client-reported automation hints. Tagged as synthetic traffic, never dropped. */
export const SEARCH_TELEMETRY_CLIENT_FLAG_KEYS = Object.freeze(["webdriver", "non_live", "demo"]);

const SURFACE_SET = new Set(SEARCH_TELEMETRY_SURFACES);
const ACTION_SET = new Set(SEARCH_INTERACTION_ACTIONS);
const OPAQUE_ID = /^[A-Za-z0-9_-]{16,80}$/;

const EXECUTION_V2_KEYS = Object.freeze([
  "schema",
  "kind",
  "surface",
  "execution_id",
  "occurred_at",
  "search_session_id",
  "seq_index",
  "prev_execution_id",
  "ms_since_prev",
  "query",
  "active_filters",
  "has_profile_codes",
  "sort_mode",
  "outcome",
  "total_count",
  "open_cr_count",
  "open_pp_count",
  "planned_count",
  "semantic_active",
  "expanded_terms",
  "top_results",
  "latency_ms",
  "client_flags",
]);

const INTERACTION_V2_KEYS = Object.freeze([
  "schema",
  "kind",
  "surface",
  "event_id",
  "execution_id",
  "search_session_id",
  "occurred_at",
  "action",
  "notice_id",
  "rank_position",
  "dwell_ms",
  "target_meta",
  "client_flags",
]);

const TOP_RESULT_KEYS = Object.freeze(["notice_id", "rank", "match_tier"]);

/** An opaque client-minted identifier: bounded, URL-safe, never derived from a person. */
export function isOpaqueTelemetryId(value) {
  return typeof value === "string" && OPAQUE_ID.test(value);
}

/**
 * True when a parsed body belongs to the v2 telemetry contract rather than the v1
 * `/search/` receipt. Routing is by declared shape; validation is still strict.
 */
export function isSearchTelemetryV2Submission(input) {
  if (!plainObject(input)) return false;
  if (input.schema === SEARCH_EXECUTION_V2_SCHEMA || input.schema === SEARCH_INTERACTION_V2_SCHEMA) return true;
  if (input.schema === SEARCH_EXECUTION_RECEIPT_SCHEMA) return false;
  return input.kind === "interaction" || Object.hasOwn(input, "surface");
}

function workerOwnedField(candidate) {
  return SEARCH_TELEMETRY_WORKER_OWNED_FIELDS.find((key) => Object.hasOwn(candidate, key)) || null;
}

function boundedInteger(value, { min = 0, max }) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function optionalInteger(value, bounds, reason) {
  if (value == null) return { value: null };
  if (!boundedInteger(value, bounds)) return { reason };
  return { value };
}

function optionalOpaqueId(value, reason) {
  if (value == null) return { value: null };
  if (!isOpaqueTelemetryId(value)) return { reason };
  return { value };
}

function scalarOrScalarList(value) {
  const scalar = (item) => item === null || typeof item === "boolean"
    || (typeof item === "number" && Number.isFinite(item))
    || (typeof item === "string" && item.length <= 200);
  if (Array.isArray(value)) return value.length <= 50 && value.every(scalar);
  return scalar(value);
}

/**
 * A flat, bounded object of scalars (or short scalar lists). Filters and target
 * metadata describe controls, not documents, so nesting is refused outright.
 */
function boundedFlatObject(candidate, maxBytes, reason) {
  if (candidate == null) return { value: {} };
  if (!plainObject(candidate)) return { reason };
  const keys = Object.keys(candidate);
  if (keys.length > 40) return { reason };
  const out = {};
  for (const key of keys.sort()) {
    const cleanKey = cleanReceiptText(key, 60);
    if (!cleanKey || cleanKey !== key || !scalarOrScalarList(candidate[key])) return { reason };
    out[key] = Array.isArray(candidate[key])
      ? candidate[key].map((item) => (typeof item === "string" ? cleanReceiptText(item, 200) : item))
      : typeof candidate[key] === "string" ? cleanReceiptText(candidate[key], 200) : candidate[key];
  }
  if (new TextEncoder().encode(JSON.stringify(out)).length > maxBytes) return { reason };
  return { value: out };
}

function optionalBoolean(value, reason) {
  if (value == null) return { value: false };
  if (typeof value !== "boolean") return { reason };
  return { value };
}

function normalizedClientFlags(candidate) {
  const empty = Object.fromEntries(SEARCH_TELEMETRY_CLIENT_FLAG_KEYS.map((key) => [key, false]));
  if (candidate == null) return { value: empty };
  if (!plainObject(candidate)) return { reason: "client_flags" };
  if (unknownKey(candidate, SEARCH_TELEMETRY_CLIENT_FLAG_KEYS)) return { reason: "unknown_field" };
  const flags = { ...empty };
  for (const key of SEARCH_TELEMETRY_CLIENT_FLAG_KEYS) {
    const flag = optionalBoolean(candidate[key], "client_flags");
    if (flag.reason) return flag;
    flags[key] = flag.value;
  }
  return { value: flags };
}

/** v2 permits an empty query: a filter-only browse is still a search execution. */
function normalizedTelemetryQuery(candidate) {
  if (!plainObject(candidate)) return { reason: "query" };
  if (unknownKey(candidate, QUERY_KEYS)) return { reason: "unknown_field" };
  if (typeof candidate.raw !== "string" || typeof candidate.normalized !== "string") return { reason: "query" };
  if (candidate.raw.length > SEARCH_ACTIVITY_MAX_QUERY_LENGTH * 2
    || candidate.normalized.length > SEARCH_ACTIVITY_MAX_QUERY_LENGTH * 2) {
    return { reason: "query" };
  }
  return {
    value: {
      raw: cleanReceiptText(candidate.raw, SEARCH_ACTIVITY_MAX_QUERY_LENGTH),
      normalized: cleanReceiptText(candidate.normalized, SEARCH_ACTIVITY_MAX_QUERY_LENGTH),
    },
  };
}

function normalizedExpandedTerms(candidate) {
  if (candidate == null) return { value: [] };
  if (!Array.isArray(candidate) || candidate.length > SEARCH_TELEMETRY_MAX_EXPANDED_TERMS) {
    return { reason: "expanded_terms" };
  }
  const terms = [];
  for (const raw of candidate) {
    if (typeof raw !== "string" || raw.length > 240) return { reason: "expanded_terms" };
    const term = cleanReceiptText(raw, 120);
    if (!term) return { reason: "expanded_terms" };
    terms.push(term);
  }
  return { value: terms };
}

function normalizedTopResults(candidate) {
  if (candidate == null) return { value: [] };
  if (!Array.isArray(candidate)) return { reason: "top_results" };
  if (candidate.length > SEARCH_TELEMETRY_MAX_TOP_RESULTS) return { reason: "too_many_results" };
  const rows = [];
  for (const [index, row] of candidate.entries()) {
    if (!plainObject(row)) return { reason: "top_results" };
    if (unknownKey(row, TOP_RESULT_KEYS)) return { reason: "unknown_field" };
    const noticeId = typeof row.notice_id === "string" ? cleanReceiptText(row.notice_id, 120) : "";
    if (!noticeId || row.rank !== index + 1) return { reason: "top_results" };
    const tier = row.match_tier == null ? null : cleanReceiptText(row.match_tier, 40) || null;
    rows.push({ notice_id: noticeId, rank: index + 1, match_tier: tier });
  }
  return { value: rows };
}

function v2Preamble(input, schema, allowedKeys) {
  if (!plainObject(input)) return { reason: "not_an_object" };
  if (workerOwnedField(input)) return { reason: "worker_owned_field" };
  if (unknownKey(input, allowedKeys)) return { reason: "unknown_field" };
  if (input.schema !== schema) return { reason: "schema" };
  const occurredAtMs = receiptInstant(input.occurred_at);
  if (occurredAtMs === null) return { reason: "occurred_at" };
  if (!isOpaqueTelemetryId(input.search_session_id)) return { reason: "search_session_id" };
  if (!isOpaqueTelemetryId(input.execution_id)) return { reason: "execution_id" };
  const clientFlags = normalizedClientFlags(input.client_flags);
  if (clientFlags.reason) return { reason: clientFlags.reason };
  return { occurredAt: new Date(occurredAtMs).toISOString(), clientFlags: clientFlags.value };
}

/**
 * Validate one v2 execution submission. Same posture as v1: unknown fields,
 * Worker-owned fields, oversized lists and malformed values reject the whole body.
 *
 * Returns `{ ok: true, value }` or `{ ok: false, reason }`.
 */
export function normalizeSearchExecutionV2Submission(input) {
  const head = v2Preamble(input, SEARCH_EXECUTION_V2_SCHEMA, EXECUTION_V2_KEYS);
  if (head.reason) return { ok: false, reason: head.reason };
  if (input.kind != null && input.kind !== "execution") return { ok: false, reason: "kind" };

  const surface = typeof input.surface === "string" ? input.surface : "";
  if (!SURFACE_SET.has(surface)) return { ok: false, reason: "surface" };

  if (!boundedInteger(input.seq_index, { min: 0, max: SEARCH_TELEMETRY_MAX_SEQ_INDEX })) {
    return { ok: false, reason: "seq_index" };
  }
  const prev = optionalOpaqueId(input.prev_execution_id, "prev_execution_id");
  if (prev.reason) return { ok: false, reason: prev.reason };
  if (prev.value === input.execution_id) return { ok: false, reason: "prev_execution_id" };
  const msSincePrev = optionalInteger(input.ms_since_prev, { max: SEARCH_TELEMETRY_MAX_GAP_MS }, "ms_since_prev");
  if (msSincePrev.reason) return { ok: false, reason: msSincePrev.reason };

  const query = normalizedTelemetryQuery(input.query);
  if (query.reason) return { ok: false, reason: query.reason };

  const filters = boundedFlatObject(input.active_filters, SEARCH_TELEMETRY_MAX_FILTERS_BYTES, "active_filters");
  if (filters.reason) return { ok: false, reason: filters.reason };

  const hasProfileCodes = optionalBoolean(input.has_profile_codes, "has_profile_codes");
  if (hasProfileCodes.reason) return { ok: false, reason: hasProfileCodes.reason };
  const semanticActive = optionalBoolean(input.semantic_active, "semantic_active");
  if (semanticActive.reason) return { ok: false, reason: semanticActive.reason };

  let sortMode = null;
  if (input.sort_mode != null) {
    if (typeof input.sort_mode !== "string") return { ok: false, reason: "sort_mode" };
    sortMode = cleanReceiptText(input.sort_mode, 40) || null;
  }

  const outcome = typeof input.outcome === "string" ? input.outcome : "";
  if (!OUTCOME_SET.has(outcome)) return { ok: false, reason: "outcome" };

  const counts = {};
  for (const key of ["total_count", "open_cr_count", "open_pp_count", "planned_count"]) {
    const count = optionalInteger(input[key], { max: SEARCH_TELEMETRY_MAX_COUNT }, key);
    if (count.reason) return { ok: false, reason: count.reason };
    counts[key] = count.value;
  }

  const expandedTerms = normalizedExpandedTerms(input.expanded_terms);
  if (expandedTerms.reason) return { ok: false, reason: expandedTerms.reason };

  const topResults = normalizedTopResults(input.top_results);
  if (topResults.reason) return { ok: false, reason: topResults.reason };
  if (outcome === "empty" && (topResults.value.length || counts.total_count)) return { ok: false, reason: "outcome" };
  if (counts.total_count != null && topResults.value.length > counts.total_count) {
    return { ok: false, reason: "total_count" };
  }

  const latency = optionalInteger(input.latency_ms, { max: SEARCH_TELEMETRY_MAX_LATENCY_MS }, "latency_ms");
  if (latency.reason) return { ok: false, reason: latency.reason };

  return {
    ok: true,
    value: {
      schema: SEARCH_EXECUTION_V2_SCHEMA,
      kind: "execution",
      surface,
      execution_id: input.execution_id,
      occurred_at: head.occurredAt,
      search_session_id: input.search_session_id,
      seq_index: input.seq_index,
      prev_execution_id: prev.value,
      ms_since_prev: msSincePrev.value,
      query: query.value,
      active_filters: filters.value,
      has_profile_codes: hasProfileCodes.value,
      sort_mode: sortMode,
      outcome,
      ...counts,
      semantic_active: semanticActive.value,
      expanded_terms: expandedTerms.value,
      top_results: topResults.value,
      latency_ms: latency.value,
      client_flags: head.clientFlags,
    },
  };
}

/**
 * Validate one v2 interaction submission (`kind: "interaction"`). An unknown action
 * is refused rather than stored under a catch-all, so the action vocabulary stays
 * exactly the reviewed one.
 */
export function normalizeSearchInteractionV2Submission(input) {
  const head = v2Preamble(input, SEARCH_INTERACTION_V2_SCHEMA, INTERACTION_V2_KEYS);
  if (head.reason) return { ok: false, reason: head.reason };
  if (input.kind !== "interaction") return { ok: false, reason: "kind" };
  if (input.surface != null && !SURFACE_SET.has(input.surface)) return { ok: false, reason: "surface" };
  if (!isOpaqueTelemetryId(input.event_id)) return { ok: false, reason: "event_id" };

  const action = typeof input.action === "string" ? input.action : "";
  if (!ACTION_SET.has(action)) return { ok: false, reason: "action" };

  let noticeId = null;
  if (input.notice_id != null) {
    if (typeof input.notice_id !== "string") return { ok: false, reason: "notice_id" };
    noticeId = cleanReceiptText(input.notice_id, 120) || null;
    if (!noticeId) return { ok: false, reason: "notice_id" };
  }
  const rank = optionalInteger(input.rank_position, { min: 1, max: SEARCH_TELEMETRY_MAX_RANK }, "rank_position");
  if (rank.reason) return { ok: false, reason: rank.reason };
  const dwell = optionalInteger(input.dwell_ms, { max: SEARCH_TELEMETRY_MAX_DWELL_MS }, "dwell_ms");
  if (dwell.reason) return { ok: false, reason: dwell.reason };
  const targetMeta = boundedFlatObject(input.target_meta, SEARCH_TELEMETRY_MAX_TARGET_META_BYTES, "target_meta");
  if (targetMeta.reason) return { ok: false, reason: targetMeta.reason };

  return {
    ok: true,
    value: {
      schema: SEARCH_INTERACTION_V2_SCHEMA,
      kind: "interaction",
      surface: input.surface ?? null,
      event_id: input.event_id,
      execution_id: input.execution_id,
      search_session_id: input.search_session_id,
      occurred_at: head.occurredAt,
      action,
      notice_id: noticeId,
      rank_position: rank.value,
      dwell_ms: dwell.value,
      target_meta: targetMeta.value,
      client_flags: head.clientFlags,
    },
  };
}

/** Dispatch one v2 body to its validator. */
export function normalizeSearchTelemetryV2Submission(input) {
  if (plainObject(input) && (input.kind === "interaction" || input.schema === SEARCH_INTERACTION_V2_SCHEMA)) {
    return normalizeSearchInteractionV2Submission(input);
  }
  return normalizeSearchExecutionV2Submission(input);
}
