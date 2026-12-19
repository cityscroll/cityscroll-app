/**
 * Desk projection over stored search-execution receipts.
 *
 * This module reads receipts; it never runs a search. Every value an operator
 * sees on Product Activity comes from the receipt that was stored when the
 * reader's Search finished, so a page opened today still shows what that reader
 * actually saw — not what the same query would return now.
 *
 * The filter vocabulary is deliberately closed and each entry names the stored
 * fields that back it. A filter with no retained field behind it would be a
 * query engine wearing a receipt's clothes, so it is rejected rather than
 * approximated.
 */

import {
  SEARCH_ACTIVITY_FAMILIES,
  SEARCH_ACTIVITY_FRONT_DOOR_SCOPES,
  SEARCH_ACTIVITY_OUTCOME_STATES,
  SEARCH_TELEMETRY_SURFACES,
  SEARCH_TELEMETRY_TRAFFIC_CLASSES,
  cleanReceiptText,
  isSafeSearchActivityLink,
} from "../../../capabilities/search_activity.mjs";

/** The reader-facing origin a stored canonical result path resolves against. */
export const SEARCH_ACTIVITY_PUBLIC_ORIGIN = "https://cityscroll.org";

export const SEARCH_ACTIVITY_VIEW_SCHEMA = "cityscroll.search_activity.desk_view.v1";

/** Read parameters that select a page rather than filter its contents. */
export const SEARCH_ACTIVITY_READ_PARAMS = Object.freeze(["key", "limit", "traffic_class"]);

/**
 * The complete offered filter vocabulary. `backing_fields` names every retained
 * field the filter reads; there is no entry without one.
 */
export const SEARCH_ACTIVITY_FILTERS = Object.freeze([
  Object.freeze({
    key: "since",
    label: "From",
    backing_fields: Object.freeze(["received_at"]),
    input: "date",
    description: "Receipts recorded at or after this UTC instant (accepts YYYY-MM-DD).",
  }),
  Object.freeze({
    key: "until",
    label: "To",
    backing_fields: Object.freeze(["received_at"]),
    input: "date",
    description: "Receipts recorded at or before this UTC instant (YYYY-MM-DD covers the whole day).",
  }),
  Object.freeze({
    key: "query",
    label: "Query contains",
    backing_fields: Object.freeze(["query.raw", "query.normalized"]),
    input: "text",
    description: "Case-insensitive substring of the raw or normalized query the reader submitted.",
  }),
  Object.freeze({
    key: "visitor",
    label: "Visitor ID",
    backing_fields: Object.freeze(["visitor_id"]),
    input: "text",
    description: "Exact opaque browser visitor id; returns every retained execution for that browser.",
  }),
  Object.freeze({
    key: "subscriber",
    label: "Subscriber ID",
    backing_fields: Object.freeze(["subscriber_id"]),
    input: "text",
    description: "Exact recognized subscriber id; anonymous receipts are never back-filled with it.",
  }),
  Object.freeze({
    key: "outcome",
    label: "Terminal state",
    backing_fields: Object.freeze(["outcome"]),
    input: "enum",
    options: SEARCH_ACTIVITY_OUTCOME_STATES,
    description: "Stored terminal state: matched, partial, empty, or unavailable.",
  }),
  Object.freeze({
    key: "family",
    label: "Result family",
    backing_fields: Object.freeze(["family_counts", "incomplete_families"]),
    input: "enum",
    options: SEARCH_ACTIVITY_FAMILIES,
    description: "Executions that rendered rows in this family or recorded it incomplete.",
  }),
]);

export const SEARCH_ACTIVITY_FILTER_KEYS = Object.freeze(SEARCH_ACTIVITY_FILTERS.map((f) => f.key));

/**
 * Ceiling on receipts read while resolving a filtered page. A visitor filter must
 * reach every retained execution for that browser, so a filtered read scans past
 * non-matching receipts — but only this far, and it reports when it stopped short.
 */
export const SEARCH_ACTIVITY_MAX_FILTER_SCAN = 500;

const FILTER_BY_KEY = new Map(SEARCH_ACTIVITY_FILTERS.map((filter) => [filter.key, filter]));
const OUTCOME_SET = new Set(SEARCH_ACTIVITY_OUTCOME_STATES);
const FAMILY_SET = new Set(SEARCH_ACTIVITY_FAMILIES);
const MAX_FILTER_VALUE_LENGTH = 240;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 3600 * 1000;

/**
 * A calendar day means the whole day: `since` opens it, `until` closes it. A full
 * instant is taken as given, so a narrow incident window stays narrow.
 */
function boundaryMs(text, edge) {
  if (DAY_PATTERN.test(text)) {
    const ms = Date.parse(`${text}T00:00:00.000Z`);
    if (!Number.isFinite(ms)) return null;
    return edge === "until" ? ms + DAY_MS - 1 : ms;
  }
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Parse the offered filters out of a read request.
 *
 * Returns `{ filters, active, unsupported, invalid }`. `unsupported` names query
 * parameters outside the closed vocabulary and `invalid` names offered filters
 * whose value is not a stored value — both are surfaced rather than ignored, so a
 * mistyped filter can never read as "no executions match".
 */
export function parseSearchActivityFilters(searchParams) {
  const filters = {};
  const unsupported = [];
  const invalid = [];

  for (const name of new Set(searchParams.keys())) {
    if (SEARCH_ACTIVITY_READ_PARAMS.includes(name)) continue;
    if (!FILTER_BY_KEY.has(name)) unsupported.push(name);
  }

  for (const filter of SEARCH_ACTIVITY_FILTERS) {
    if (!searchParams.has(filter.key)) continue;
    const raw = cleanReceiptText(searchParams.get(filter.key), MAX_FILTER_VALUE_LENGTH);
    if (!raw) continue;
    if (filter.key === "since" || filter.key === "until") {
      const ms = boundaryMs(raw, filter.key);
      if (ms === null) {
        invalid.push(filter.key);
        continue;
      }
      filters[filter.key] = raw;
      filters[`${filter.key}_ms`] = ms;
      continue;
    }
    if (filter.key === "outcome" && !OUTCOME_SET.has(raw)) {
      invalid.push(filter.key);
      continue;
    }
    if (filter.key === "family" && !FAMILY_SET.has(raw)) {
      invalid.push(filter.key);
      continue;
    }
    filters[filter.key] = raw;
  }

  const active = SEARCH_ACTIVITY_FILTER_KEYS.some((key) => Object.hasOwn(filters, key));
  return { filters, active, unsupported, invalid };
}

/** Echo of the applied filters, free of the parsed millisecond boundaries. */
export function appliedSearchActivityFilters(filters = {}) {
  const applied = {};
  for (const key of SEARCH_ACTIVITY_FILTER_KEYS) {
    if (Object.hasOwn(filters, key)) applied[key] = filters[key];
  }
  return applied;
}

function receiptTimeMs(receipt) {
  const ms = Date.parse(receipt?.received_at || "");
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Does one stored receipt satisfy the filters? Every branch reads a retained
 * field directly; nothing is inferred, joined, or reconstructed.
 */
export function matchesSearchActivityFilters(receipt, filters = {}) {
  if (!receipt || typeof receipt !== "object") return false;

  if (Object.hasOwn(filters, "since_ms") || Object.hasOwn(filters, "until_ms")) {
    const ms = receiptTimeMs(receipt);
    if (ms === null) return false;
    if (Object.hasOwn(filters, "since_ms") && ms < filters.since_ms) return false;
    if (Object.hasOwn(filters, "until_ms") && ms > filters.until_ms) return false;
  }

  if (filters.query) {
    const needle = filters.query.toLowerCase();
    const raw = String(receipt.query?.raw || "").toLowerCase();
    const normalized = String(receipt.query?.normalized || "").toLowerCase();
    if (!raw.includes(needle) && !normalized.includes(needle)) return false;
  }

  // Exact match: a visitor id is an opaque identity, not a search term. A prefix
  // match would silently pool two browsers into one operator conclusion.
  if (filters.visitor && receipt.visitor_id !== filters.visitor) return false;
  if (filters.subscriber && receipt.subscriber_id !== filters.subscriber) return false;
  if (filters.outcome && receipt.outcome !== filters.outcome) return false;

  if (filters.family) {
    const rendered = Number(receipt.family_counts?.[filters.family]) || 0;
    const incomplete = Array.isArray(receipt.incomplete_families)
      && receipt.incomplete_families.includes(filters.family);
    if (!rendered && !incomplete) return false;
  }

  return true;
}

/**
 * Absolute reader URL for a stored result row, or null when the stored path is
 * not a link this surface will follow. The intake already validated the path;
 * re-checking here means a receipt written by an older, looser contract still
 * cannot put an arbitrary URL in front of an operator.
 */
export function canonicalResultUrl(row = {}) {
  const href = row.canonical_href;
  if (!href || !isSafeSearchActivityLink(href)) return null;
  return `${SEARCH_ACTIVITY_PUBLIC_ORIGIN}${href}`;
}

/** Coarse, low-cardinality device line. Absent observations stay absent. */
export function browserSummary(receipt = {}) {
  const parts = [];
  if (receipt.browser_family) {
    parts.push(receipt.browser_major_version
      ? `${receipt.browser_family} ${receipt.browser_major_version}`
      : String(receipt.browser_family));
  }
  if (receipt.os_family) parts.push(String(receipt.os_family));
  if (receipt.device_class) parts.push(String(receipt.device_class));
  return parts.length ? parts.join(" · ") : null;
}

/**
 * Project one stored receipt into the row Product Activity renders. Field names
 * are the receipt's own, so the Desk row and the authenticated JSON item can be
 * compared identity by identity without a translation table.
 */
export function projectSearchActivityExecution(receipt = {}) {
  const results = Array.isArray(receipt.results) ? receipt.results : [];
  const incomplete = Array.isArray(receipt.incomplete_families) ? receipt.incomplete_families : [];
  return {
    execution_id: receipt.execution_id || null,
    receipt_id: receipt.receipt_id || null,
    occurred_at: receipt.occurred_at || null,
    received_at: receipt.received_at || null,
    query_raw: receipt.query?.raw || null,
    query_normalized: receipt.query?.normalized || null,
    scope: receipt.scope && typeof receipt.scope === "object" ? receipt.scope : {},
    // The front-door narrowing this execution actually requested. A receipt stored
    // before the narrowing existed named none, and meant "all" — the same reading
    // this projection gives an absent or malformed value today.
    front_door_scope: SEARCH_ACTIVITY_FRONT_DOOR_SCOPES.includes(receipt.front_door_scope)
      ? receipt.front_door_scope
      : "all",
    visitor_id: receipt.visitor_id || null,
    subscriber_id: receipt.subscriber_id || null,
    account_label: receipt.account_label || null,
    recognition: receipt.recognition === "recognized" ? "recognized" : "anonymous",
    browser_summary: browserSummary(receipt),
    outcome: receipt.outcome || null,
    rendered_count: Number.isSafeInteger(receipt.rendered_count) ? receipt.rendered_count : results.length,
    family_counts: receipt.family_counts && typeof receipt.family_counts === "object" ? receipt.family_counts : {},
    incomplete_families: incomplete,
    coverage_complete: incomplete.length === 0,
    results: results.map((row) => ({
      rank: row?.rank ?? null,
      family: row?.family || null,
      kind: row?.kind || null,
      title: row?.title || null,
      reference: row?.reference || null,
      entity_type: row?.entity_type || null,
      canonical_href: row?.canonical_href || null,
      canonical_url: canonicalResultUrl(row || {}),
    })),
  };
}

/**
 * Build the Desk model for one filtered page of receipts.
 *
 * `scanned`/`scan_complete` come from the read, not from the rows: an operator
 * who filters by visitor needs to know whether the scan reached the end of
 * retention or stopped at its bound.
 */
export function buildSearchActivityDeskModel({
  items = [],
  filters = {},
  unsupported = [],
  invalid = [],
  limit = 0,
  trafficClass = "production",
  scanned = 0,
  scanComplete = true,
  available = true,
  unavailableReason = null,
} = {}) {
  return {
    schema: SEARCH_ACTIVITY_VIEW_SCHEMA,
    available,
    unavailable_reason: available ? null : unavailableReason,
    traffic_class: trafficClass,
    limit,
    count: items.length,
    filters: appliedSearchActivityFilters(filters),
    offered_filters: SEARCH_ACTIVITY_FILTERS,
    unsupported_filters: [...unsupported],
    invalid_filters: [...invalid],
    scanned,
    scan_complete: scanComplete,
    // The stored receipts exactly as retained, and the Desk projection of those same
    // objects. Both halves of this model come from one read, so the authenticated JSON
    // representation and the rendered section cannot describe different executions.
    receipts: [...items],
    executions: items.map(projectSearchActivityExecution),
  };
}

/* ------------------------------------------------------------------------- *
 * Durable session timeline (v2 telemetry in D1).
 *
 * The receipt view above reads one stored object per execution. The durable view
 * reads the private execution and interaction rows and groups them by the
 * reader's search session, so an operator can follow a query being reformulated
 * and see what the reader did with each result list. It is served only behind
 * the operator key and shows the full stored account label, never a redaction.
 * ------------------------------------------------------------------------- */

export const SEARCH_SESSION_TIMELINE_SCHEMA = "cityscroll.search_activity.session_timeline.v1";
export const SEARCH_ACTIVITY_EXPORT_SCHEMA = "cityscroll.search_activity.export_line.v1";
/** `source=receipts` keeps the stored-receipt view reachable when D1 is present. */
export const SEARCH_ACTIVITY_SOURCES = Object.freeze(["durable", "receipts"]);
export const SEARCH_SESSION_TRAFFIC_CLASSES = Object.freeze([...SEARCH_TELEMETRY_TRAFFIC_CLASSES, "all"]);
export const SEARCH_SESSION_SURFACES = Object.freeze(["all", ...SEARCH_TELEMETRY_SURFACES]);

/** Read parameters that select a page or scope rather than filter it. */
export const SEARCH_SESSION_READ_PARAMS = Object.freeze(["key", "view", "source", "limit", "traffic_class", "surface"]);
export const SEARCH_ACTIVITY_EXPORT_PARAMS = Object.freeze(["key", "traffic_class", "surface", "since", "after_id", "limit"]);

/** Closed durable filter vocabulary, each naming the stored columns behind it. */
export const SEARCH_SESSION_FILTERS = Object.freeze([
  Object.freeze({ key: "since", label: "From", input: "date", backing_fields: Object.freeze(["received_at"]),
    description: "Executions recorded at or after this UTC instant (accepts YYYY-MM-DD)." }),
  Object.freeze({ key: "until", label: "To", input: "date", backing_fields: Object.freeze(["received_at"]),
    description: "Executions recorded at or before this UTC instant (YYYY-MM-DD covers the whole day)." }),
  Object.freeze({ key: "query", label: "Query contains", input: "text", backing_fields: Object.freeze(["query_raw", "query_normalized"]),
    description: "Case-insensitive substring of the raw or normalized query." }),
  Object.freeze({ key: "account", label: "Account", input: "text", backing_fields: Object.freeze(["account_label"]),
    description: "Case-insensitive substring of the full signed-in account label; a full address matches exactly that reader." }),
  Object.freeze({ key: "signed_in_only", label: "Signed-in only", input: "flag", backing_fields: Object.freeze(["account_label"]),
    description: "Only executions by a reader recognized from a verified session." }),
  Object.freeze({ key: "zero_results", label: "Zero results", input: "flag", backing_fields: Object.freeze(["outcome", "total_count"]),
    description: "Sessions with a search that returned nothing." }),
  Object.freeze({ key: "high_reformulation", label: "High reformulation", input: "flag", backing_fields: Object.freeze(["seq_index"]),
    description: "Sessions that reached a fourth search (seq_index 3 or more)." }),
  Object.freeze({ key: "converted", label: "Converted", input: "flag", backing_fields: Object.freeze(["action"]),
    description: "Sessions with a pursue_bid or alert_subscribe action." }),
]);
export const SEARCH_SESSION_FILTER_KEYS = Object.freeze(SEARCH_SESSION_FILTERS.map((filter) => filter.key));

const SESSION_FILTER_BY_KEY = new Map(SEARCH_SESSION_FILTERS.map((filter) => [filter.key, filter]));
const TRUE_FLAGS = new Set(["1", "true", "on", "yes"]);
const FALSE_FLAGS = new Set(["0", "false", "off", "no"]);
const CONVERSION_ACTIONS = new Set(["pursue_bid", "alert_subscribe"]);

function isoBoundary(raw, edge) {
  const ms = boundaryMs(raw, edge);
  return ms === null ? null : new Date(ms).toISOString();
}

/** A positive integer limit, clamped to `max`; anything else is invalid. */
function parseLimit(raw, { fallback, max }) {
  if (raw == null || raw === "") return { value: fallback };
  if (!/^\d{1,7}$/.test(String(raw).trim())) return { invalid: true };
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) return { invalid: true };
  return { value: Math.min(value, max) };
}

function parseScope(searchParams, invalid) {
  const trafficClass = searchParams.get("traffic_class") || "production";
  const surface = searchParams.get("surface") || "all";
  if (!SEARCH_SESSION_TRAFFIC_CLASSES.includes(trafficClass)) invalid.push("traffic_class");
  if (!SEARCH_SESSION_SURFACES.includes(surface)) invalid.push("surface");
  return { trafficClass, surface };
}

/**
 * Parse a durable Desk read. Returns `{ filters, scope, limit, active, unsupported,
 * invalid }`. As with receipts, unknown parameters and unreadable values are named
 * rather than ignored, so a typo can never read as an honest empty page.
 */
export function parseSearchSessionRequest(searchParams, { defaultLimit, maxLimit }) {
  const unsupported = [];
  const invalid = [];
  for (const name of new Set(searchParams.keys())) {
    if (!SEARCH_SESSION_READ_PARAMS.includes(name) && !SESSION_FILTER_BY_KEY.has(name)) unsupported.push(name);
  }
  const scope = parseScope(searchParams, invalid);
  const limit = parseLimit(searchParams.get("limit"), { fallback: defaultLimit, max: maxLimit });
  if (limit.invalid) invalid.push("limit");

  const filters = {};
  for (const filter of SEARCH_SESSION_FILTERS) {
    if (!searchParams.has(filter.key)) continue;
    const raw = cleanReceiptText(searchParams.get(filter.key), MAX_FILTER_VALUE_LENGTH);
    if (!raw) continue;
    if (filter.input === "flag") {
      const flag = raw.toLowerCase();
      if (TRUE_FLAGS.has(flag)) filters[filter.key] = true;
      else if (!FALSE_FLAGS.has(flag)) invalid.push(filter.key);
      continue;
    }
    if (filter.input === "date") {
      const at = isoBoundary(raw, filter.key);
      if (at === null) {
        invalid.push(filter.key);
        continue;
      }
      filters[filter.key] = raw;
      filters[`${filter.key}_at`] = at;
      continue;
    }
    filters[filter.key] = raw;
  }
  const active = SEARCH_SESSION_FILTER_KEYS.some((key) => Object.hasOwn(filters, key));
  return { filters, scope, limit: limit.value ?? defaultLimit, active, unsupported, invalid };
}

/** Echo of the applied durable filters, without the parsed ISO boundaries. */
export function appliedSearchSessionFilters(filters = {}) {
  return Object.fromEntries(SEARCH_SESSION_FILTER_KEYS
    .filter((key) => Object.hasOwn(filters, key))
    .map((key) => [key, filters[key]]));
}

/**
 * Parse an export read. The cursor is the previous page's last
 * `(received_at, execution_id)`, passed back as `since` and `after_id`.
 */
export function parseSearchActivityExportRequest(searchParams, { defaultLimit, maxLimit }) {
  const unsupported = [];
  const invalid = [];
  for (const name of new Set(searchParams.keys())) {
    if (!SEARCH_ACTIVITY_EXPORT_PARAMS.includes(name)) unsupported.push(name);
  }
  const scope = parseScope(searchParams, invalid);
  const limit = parseLimit(searchParams.get("limit"), { fallback: defaultLimit, max: maxLimit });
  if (limit.invalid) invalid.push("limit");
  let sinceAt = null;
  const sinceRaw = cleanReceiptText(searchParams.get("since"), MAX_FILTER_VALUE_LENGTH);
  if (sinceRaw) {
    sinceAt = isoBoundary(sinceRaw, "since");
    if (sinceAt === null) invalid.push("since");
  }
  const afterIdRaw = searchParams.get("after_id");
  const afterId = afterIdRaw == null || afterIdRaw === "" ? null : cleanReceiptText(afterIdRaw, MAX_FILTER_VALUE_LENGTH);
  if (afterIdRaw && !afterId) invalid.push("after_id");
  return { scope, sinceAt, afterId, limit: limit.value ?? defaultLimit, unsupported, invalid };
}

function parseStoredJson(text, fallback) {
  if (typeof text !== "string" || !text) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

function numberOrNull(value) {
  return value == null || value === "" ? null : Number(value);
}

/** Desk projection of one stored execution row. Column names are kept. */
export function projectWcwExecution(row = {}) {
  return {
    execution_id: row.execution_id,
    search_session_id: row.search_session_id,
    seq_index: numberOrNull(row.seq_index),
    prev_execution_id: row.prev_execution_id || null,
    ms_since_prev: numberOrNull(row.ms_since_prev),
    occurred_at: row.occurred_at || null,
    received_at: row.received_at || null,
    traffic_class: row.traffic_class || null,
    surface: row.surface || null,
    account_label: row.account_label || null,
    subscriber_id: row.subscriber_id || null,
    visitor_id: row.visitor_id || null,
    query_raw: row.query_raw ?? null,
    query_normalized: row.query_normalized ?? null,
    active_filters: parseStoredJson(row.active_filters_json, {}),
    sort_mode: row.sort_mode || null,
    outcome: row.outcome || null,
    total_count: numberOrNull(row.total_count),
    open_cr_count: numberOrNull(row.open_cr_count),
    open_pp_count: numberOrNull(row.open_pp_count),
    planned_count: numberOrNull(row.planned_count),
    semantic_active: Number(row.semantic_active) === 1,
    expanded_terms: parseStoredJson(row.expanded_terms_json, []),
    top_results: parseStoredJson(row.top_results_json, []),
    latency_ms: numberOrNull(row.latency_ms),
    matches_filters: row.matches_filters == null ? true : Number(row.matches_filters) === 1,
  };
}

export function projectWcwInteraction(row = {}) {
  return {
    event_id: row.event_id,
    execution_id: row.execution_id,
    search_session_id: row.search_session_id,
    occurred_at: row.occurred_at || null,
    received_at: row.received_at || null,
    traffic_class: row.traffic_class || null,
    action: row.action,
    notice_id: row.notice_id || null,
    rank_position: numberOrNull(row.rank_position),
    dwell_ms: numberOrNull(row.dwell_ms),
    target_meta: parseStoredJson(row.target_meta_json, {}),
  };
}

function compareText(a, b) {
  const left = String(a ?? "");
  const right = String(b ?? "");
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Order one session's entries: executions by `seq_index`, each followed by its own
 * interactions in `(occurred_at, event_id)` order. The session's own sequence is
 * authoritative over client clocks, so a skewed clock cannot reorder the chain.
 * An interaction whose execution is not in the page (lost beacon, other traffic
 * class) closes the timeline in its own time order rather than being dropped.
 */
export function orderSessionTimeline(executions = [], interactions = []) {
  const seqByExecution = new Map(executions.map((execution) => [execution.execution_id, execution.seq_index]));
  const entries = [
    ...executions.map((execution) => ({ type: "execution", seq: execution.seq_index, rank: 0, at: execution.occurred_at, id: execution.execution_id, item: execution })),
    ...interactions.map((interaction) => {
      const seq = seqByExecution.get(interaction.execution_id);
      return { type: "interaction", seq: seq ?? Number.POSITIVE_INFINITY, rank: 1, at: interaction.occurred_at, id: interaction.event_id, item: interaction };
    }),
  ];
  entries.sort((a, b) => (a.seq - b.seq) || (a.rank - b.rank) || compareText(a.at, b.at) || compareText(a.id, b.id));
  return entries.map(({ type, seq, item }) => ({
    type,
    seq_index: Number.isFinite(seq) ? seq : null,
    attached: type === "execution" || Number.isFinite(seq),
    ...item,
  }));
}

/** Group stored rows into sessions in the order the read returned them. */
export function groupSearchSessions(executionRows = [], interactionRows = [], { limit = Infinity } = {}) {
  const sessions = new Map();
  for (const row of executionRows) {
    const execution = projectWcwExecution(row);
    if (!sessions.has(execution.search_session_id)) {
      sessions.set(execution.search_session_id, {
        last_received_at: row.session_last_received_at || execution.received_at,
        executions: [],
        interactions: [],
      });
    }
    sessions.get(execution.search_session_id).executions.push(execution);
  }
  for (const row of interactionRows) {
    const session = sessions.get(row.search_session_id);
    if (session) session.interactions.push(projectWcwInteraction(row));
  }

  const ordered = [...sessions.entries()]
    .sort(([idA, a], [idB, b]) => compareText(b.last_received_at, a.last_received_at) || compareText(idB, idA));
  return {
    has_more: ordered.length > limit,
    sessions: ordered.slice(0, limit).map(([searchSessionId, session]) => {
      const executions = [...session.executions].sort((a, b) => (a.seq_index - b.seq_index)
        || compareText(a.received_at, b.received_at) || compareText(a.execution_id, b.execution_id));
      const labels = [];
      for (const execution of [...executions].reverse()) {
        if (execution.account_label && !labels.includes(execution.account_label)) labels.push(execution.account_label);
      }
      const subscriber = [...executions].reverse().find((execution) => execution.subscriber_id)?.subscriber_id || null;
      const surfaces = [...new Set(executions.map((execution) => execution.surface).filter(Boolean))].sort();
      const actions = session.interactions.map((interaction) => interaction.action);
      const timeline = orderSessionTimeline(executions, session.interactions);
      return {
        search_session_id: searchSessionId,
        account_label: labels[0] || null,
        account_labels: labels,
        subscriber_id: subscriber,
        signed_in: labels.length > 0,
        surfaces,
        traffic_classes: [...new Set(executions.map((execution) => execution.traffic_class).filter(Boolean))].sort(),
        started_at: executions[0]?.occurred_at || null,
        last_received_at: session.last_received_at,
        execution_count: executions.length,
        interaction_count: session.interactions.length,
        max_seq_index: executions.reduce((max, execution) => Math.max(max, execution.seq_index ?? 0), 0),
        reformulation_chain: executions.map((execution) => ({
          seq_index: execution.seq_index,
          query_raw: execution.query_raw,
          outcome: execution.outcome,
          total_count: execution.total_count,
        })),
        zero_result_count: executions.filter((execution) => execution.outcome !== "unavailable"
          && (execution.outcome === "empty" || execution.total_count === 0)).length,
        click_count: actions.filter((action) => action === "click_notice").length,
        pogo_back_count: actions.filter((action) => action === "pogo_back").length,
        pursue_bid_count: actions.filter((action) => action === "pursue_bid").length,
        alert_subscribe_count: actions.filter((action) => action === "alert_subscribe").length,
        converted: actions.some((action) => CONVERSION_ACTIONS.has(action)),
        timeline,
      };
    }),
  };
}

function summaryRow(row, fields) {
  return Object.fromEntries(fields.map((field) => [field,
    ["executions", "sessions", "pogo_backs"].includes(field) ? Number(row[field] || 0) : row[field] ?? null]));
}

function summaryRows(rows = [], fields) {
  return rows.map((row) => summaryRow(row, fields));
}

/** The durable Desk model. The JSON route and the Desk panel serve this one object. */
export function buildSearchSessionTimelineModel({
  executionRows = [],
  interactionRows = [],
  summary = null,
  filters = {},
  scope = { trafficClass: "production", surface: "all" },
  limit = 0,
  unsupported = [],
  invalid = [],
  available = true,
  unavailableReason = null,
} = {}) {
  const grouped = available ? groupSearchSessions(executionRows, interactionRows, { limit }) : { has_more: false, sessions: [] };
  return {
    schema: SEARCH_SESSION_TIMELINE_SCHEMA,
    source: "durable",
    available,
    unavailable_reason: available ? null : unavailableReason,
    traffic_class: scope.trafficClass,
    surface: scope.surface,
    limit,
    filters: appliedSearchSessionFilters(filters),
    offered_filters: SEARCH_SESSION_FILTERS,
    unsupported_filters: [...unsupported],
    invalid_filters: [...invalid],
    session_count: grouped.sessions.length,
    execution_count: grouped.sessions.reduce((sum, session) => sum + session.execution_count, 0),
    has_more: grouped.has_more,
    summary: {
      top_zero_result_queries: summaryRows(summary?.zeroResultQueries, ["query_normalized", "executions", "sessions", "last_received_at"]),
      top_pogo_queries: summaryRows(summary?.pogoQueries, ["query_normalized", "pogo_backs", "executions", "sessions", "last_occurred_at"]),
    },
    sessions: grouped.sessions,
  };
}

/**
 * Export lines: every stored execution column verbatim (JSON columns stay the
 * stored text a mirror can keep byte for byte), plus its interactions as stored.
 */
function copyInteractions(rows = []) {
  return rows.map((row) => ({ ...row }));
}

export function buildSearchActivityExportLines(executionRows = [], interactionRows = []) {
  const byExecution = Map.groupBy(interactionRows, (row) => row.execution_id);
  return executionRows.map((row) => {
    const interactions = copyInteractions(byExecution.get(row.execution_id) || []);
    return {
      schema: SEARCH_ACTIVITY_EXPORT_SCHEMA,
      ...row,
      interaction_count: interactions.length,
      interactions,
    };
  });
}
