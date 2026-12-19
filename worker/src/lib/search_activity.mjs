/**
 * Worker-owned half of the search-execution receipt.
 *
 * Three identities stay separate here and never collapse into one another:
 *
 *   visitor_id     opaque, random, first-party browser identity. NOT a credential:
 *                  it authenticates nothing, authorizes nothing, and is never
 *                  accepted as proof of an account.
 *   subscriber_id  derived from a recognized `cs_session` email through the
 *                  existing subscriber helper. Present only when recognized.
 *   network        a coarse request-IP observation kept only for the receipt's
 *                  own retention window, for diagnosing coverage incidents.
 *
 * Collapsing any two of these would turn private diagnostics into a tracking
 * join, so each is resolved independently and stored under its own field.
 */

import {
  SEARCH_ACTIVITY_RETENTION_DAYS,
  SEARCH_TELEMETRY_TRAFFIC_CLASSES,
  cleanReceiptText,
} from "../../../capabilities/search_activity.mjs";

export const VISITOR_COOKIE_NAME = "cs_visitor";
/** Only this host issues the cookie, and host-only scope keeps it here too. */
export const VISITOR_COOKIE_ISSUER_HOST = "api.cityscroll.org";
/** ~1 year, matching the "recognize this browser across visits" intent. */
export const VISITOR_COOKIE_TTL_SECONDS = 365 * 24 * 3600;
/** 256 bits of randomness — comfortably above the 128-bit floor. */
export const VISITOR_ID_ENTROPY_BYTES = 32;

/** Production and developer receipts live under disjoint key prefixes. */
export const SEARCH_ACTIVITY_KEY_PREFIX = "search:exec:";
export const SEARCH_ACTIVITY_DEVELOPER_KEY_PREFIX = "search:exec-dev:";

export const SEARCH_ACTIVITY_RETENTION_SECONDS = SEARCH_ACTIVITY_RETENTION_DAYS * 24 * 3600;

/** Bound on one authenticated read page; keeps the desk read predictable. */
export const SEARCH_ACTIVITY_MAX_READ_LIMIT = 100;
export const SEARCH_ACTIVITY_DEFAULT_READ_LIMIT = 25;

const MAX_USER_AGENT_LENGTH = 300;
// Keys sort DESCENDING by time so a bounded list() returns the newest executions
// without paging the whole namespace. 1e15 ms is far beyond any real timestamp.
const KEY_TIME_BASE = 1_000_000_000_000_000;

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken(bytes = VISITOR_ID_ENTROPY_BYTES) {
  return base64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** Opaque per-execution identity. Never derived from the reader or the query. */
export function newExecutionId() {
  return `exec_${randomToken(16)}`;
}

export function newReceiptId() {
  return `rcpt_${randomToken(16)}`;
}

export function newVisitorId() {
  return `v1_${randomToken(VISITOR_ID_ENTROPY_BYTES)}`;
}

/** A stored visitor id must look like one we minted; anything else is replaced. */
export function isWellFormedVisitorId(value) {
  return typeof value === "string" && /^v1_[A-Za-z0-9_-]{43}$/.test(value);
}

export function readVisitorCookie(cookieHeader) {
  if (typeof cookieHeader !== "string" || !cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== VISITOR_COOKIE_NAME) continue;
    const value = part.slice(index + 1).trim();
    if (isWellFormedVisitorId(value)) return value;
  }
  return null;
}

/**
 * First-party visitor cookie. HttpOnly so page scripts cannot read or forge it,
 * Secure so it never crosses plaintext, SameSite=Lax so it is not a cross-site
 * tracking primitive, and host-only (no Domain attribute) so it travels only to
 * the intake host and never rides page views on the static site hosts.
 */
export function visitorCookieHeader(visitorId, { maxAge = VISITOR_COOKIE_TTL_SECONDS } = {}) {
  return [
    `${VISITOR_COOKIE_NAME}=${visitorId}`,
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${maxAge}`,
  ].join("; ");
}

/** True only where a response can set a cookie the canonical documents share. */
export function canIssueVisitorCookie(requestUrl) {
  try {
    const url = new URL(requestUrl);
    return url.protocol === "https:" && url.hostname === VISITOR_COOKIE_ISSUER_HOST;
  } catch {
    return false;
  }
}

/**
 * Resolve the browser visitor identity for one request.
 * Returns the existing cookie when present, otherwise a fresh id plus the
 * Set-Cookie header the caller must attach.
 */
export function resolveVisitor(req) {
  const existing = readVisitorCookie(req.headers.get("cookie") || "");
  if (existing) return { visitorId: existing, setCookie: null, issued: false };
  const visitorId = newVisitorId();
  return {
    visitorId,
    setCookie: canIssueVisitorCookie(req.url) ? visitorCookieHeader(visitorId) : null,
    issued: true,
  };
}

/**
 * Redact a recognized address to an operator-legible label. The domain stays
 * because coverage incidents cluster by mail provider; the local part does not.
 */
export function redactedAccountLabel(email) {
  const address = cleanReceiptText(email, 320).toLowerCase();
  const at = address.lastIndexOf("@");
  if (at <= 0 || at === address.length - 1) return null;
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  return `${local.slice(0, 1)}…@${domain}`.slice(0, 120);
}

const BROWSER_RULES = Object.freeze([
  { family: "edge", pattern: /Edg(?:e|A|iOS)?\/(\d{1,4})/ },
  { family: "opera", pattern: /OPR\/(\d{1,4})/ },
  { family: "samsung", pattern: /SamsungBrowser\/(\d{1,4})/ },
  { family: "firefox", pattern: /Firefox\/(\d{1,4})/ },
  { family: "chrome", pattern: /(?:Chrome|CriOS)\/(\d{1,4})/ },
  { family: "safari", pattern: /Version\/(\d{1,4})[.\d]*\s+(?:Mobile\/\S+\s+)?Safari\// },
]);

const OS_RULES = Object.freeze([
  { family: "android", pattern: /Android/ },
  { family: "ios", pattern: /(iPhone|iPad|iPod)/ },
  { family: "macos", pattern: /Mac OS X|Macintosh/ },
  { family: "windows", pattern: /Windows NT/ },
  { family: "chromeos", pattern: /CrOS/ },
  { family: "linux", pattern: /Linux/ },
]);

/**
 * Bounded, low-cardinality browser observation. Deliberately coarse: family plus
 * major version is enough to diagnose a rendering or coverage incident and is far
 * too weak to act as a fingerprint on its own.
 */
export function classifyUserAgent(rawUserAgent) {
  const userAgent = cleanReceiptText(rawUserAgent, MAX_USER_AGENT_LENGTH);
  const browser = BROWSER_RULES.find((rule) => rule.pattern.test(userAgent));
  const match = browser ? userAgent.match(browser.pattern) : null;
  const os = OS_RULES.find((rule) => rule.pattern.test(userAgent));
  const isTablet = /iPad|Tablet/.test(userAgent) || (/Android/.test(userAgent) && !/Mobile/.test(userAgent));
  const isMobile = /Mobi|iPhone|iPod/.test(userAgent);
  return {
    user_agent: userAgent || null,
    browser_family: browser?.family || (userAgent ? "other" : null),
    browser_major_version: match?.[1] ? Number(match[1]) : null,
    os_family: os?.family || (userAgent ? "other" : null),
    device_class: !userAgent ? null : isTablet ? "tablet" : isMobile ? "mobile" : "desktop",
  };
}

/** Coarse network observation, retained only for this receipt's window. */
export function networkObservation(req) {
  return {
    request_ip: cleanReceiptText(req.headers.get("CF-Connecting-IP"), 60) || null,
    country: cleanReceiptText(req.headers.get("CF-IPCountry"), 8) || null,
    retention_days: SEARCH_ACTIVITY_RETENTION_DAYS,
  };
}

/**
 * Stable execution identity for usage aggregation.
 *
 * `execution_id` identifies one INTAKE and is minted fresh per accepted POST, so a
 * browser that retries a keepalive beacon stores the same execution twice under two
 * ids. Usage statistics must count that execution once, so they need an identity
 * derived from the execution itself rather than from its arrival.
 *
 * The fingerprint covers exactly the browser-owned facts that make one execution
 * that execution — when it settled, which browser saw it, what was asked, where,
 * and what came back — so:
 *
 *   · a duplicate intake of one execution repeats every input  → one fingerprint;
 *   · a reload re-observes a new render at a new `occurred_at` → a new fingerprint.
 *
 * Known limit, deliberately not papered over: a cookie-less client is issued a new
 * visitor id per request, so its retry is indistinguishable from a second browser
 * and counts twice. That is the honest reading of the evidence, not a defect to
 * hide behind a looser identity that would merge two real readers.
 *
 * v2 adds the requested front-door scope (`/search/`'s Contracts-only narrowing
 * and any registered narrowing after it) to "what was asked": two requests that
 * differ only in scope are different executions, not a retry of one another.
 */
export const SEARCH_EXECUTION_FINGERPRINT_VERSION = "cityscroll.search_execution.fingerprint.v2";
export const SEARCH_ACTIVITY_DIMENSIONS_VERSION = 1;

/** Key-order-independent JSON so an object literal cannot change the fingerprint. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.keys(value).sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** The exact bytes hashed into a fingerprint. Exported so a test can pin them. */
export function searchExecutionFingerprintPayload(submission = {}, visitorId = "") {
  return canonicalJson([
    SEARCH_EXECUTION_FINGERPRINT_VERSION,
    String(visitorId || ""),
    submission.occurred_at ?? null,
    submission.search_path ?? null,
    submission.query?.normalized ?? null,
    submission.scope ?? {},
    submission.front_door_scope ?? "all",
    submission.outcome ?? null,
    submission.rendered_count ?? null,
    submission.family_counts ?? {},
  ]);
}

export async function searchExecutionFingerprint(submission, visitorId) {
  const bytes = new TextEncoder().encode(searchExecutionFingerprintPayload(submission, visitorId));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return `exf_${base64Url(new Uint8Array(digest)).slice(0, 22)}`;
}

/**
 * The aggregation dimensions carried as KV key metadata beside a stored receipt.
 *
 * Statistics fold these out of one bounded `list()` instead of reading every receipt
 * body, which is what keeps a 30-day window inside Worker and storage limits. They
 * are the receipt's own values, under the same key, with the same TTL and the same
 * authenticated boundary — no new retention and no new exposure. Only counts derived
 * from them ever leave the worker.
 */
export function searchExecutionDimensions(receipt = {}) {
  const families = Object.entries(receipt.family_counts || {})
    .filter(([, count]) => Number(count) > 0)
    .map(([family]) => family)
    .sort();
  return {
    v: SEARCH_ACTIVITY_DIMENSIONS_VERSION,
    execution: receipt.execution_fingerprint || receipt.execution_id || null,
    outcome: receipt.outcome || null,
    recognized: receipt.recognition === "recognized",
    visitor: receipt.visitor_id || null,
    subscriber: receipt.subscriber_id || null,
    families,
  };
}

/** Descending-by-time key so a bounded list() reads the newest receipts first. */
export function searchActivityKey({ receivedAtMs, receiptId, trafficClass }) {
  const prefix = trafficClass === "developer"
    ? SEARCH_ACTIVITY_DEVELOPER_KEY_PREFIX
    : SEARCH_ACTIVITY_KEY_PREFIX;
  const stamp = String(Math.max(0, KEY_TIME_BASE - receivedAtMs)).padStart(16, "0");
  return `${prefix}${stamp}:${receiptId}`;
}

/**
 * Recover the receipt's received instant from its own key. The key already encodes
 * the time it sorts by, so a windowed read needs no metadata and no body read to
 * place a receipt in a day — including receipts stored before this code existed.
 */
export function searchActivityKeyReceivedAtMs(name) {
  const match = /^search:exec(?:-dev)?:(\d{16}):/.exec(String(name || ""));
  if (!match) return null;
  const ms = KEY_TIME_BASE - Number(match[1]);
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
}

/** Assemble the stored receipt. Worker-owned fields always win over submitted ones. */
export function buildSearchExecutionReceipt(submission, {
  receiptId,
  executionId,
  executionFingerprint = null,
  receivedAt,
  visitorId,
  subscriberId = null,
  accountLabel = null,
  recognized = false,
  trafficClass = "production",
  userAgentObservation,
  network,
}) {
  return {
    ...submission,
    receipt_id: receiptId,
    execution_id: executionId,
    execution_fingerprint: executionFingerprint,
    received_at: receivedAt,
    visitor_id: visitorId,
    subscriber_id: subscriberId,
    account_label: accountLabel,
    recognition: recognized ? "recognized" : "anonymous",
    ...userAgentObservation,
    network,
    traffic_class: trafficClass,
    retention_days: SEARCH_ACTIVITY_RETENTION_DAYS,
  };
}

/* ------------------------------------------------------------------------- *
 * v2 durable telemetry: traffic classification and private D1 rows.
 * ------------------------------------------------------------------------- */

export const WCW_SEARCH_EXECUTIONS_TABLE = "wcw_search_executions";
export const WCW_SEARCH_INTERACTIONS_TABLE = "wcw_search_interactions";

/** Server-observed automation markers in the request's own User-Agent. */
const AUTOMATION_USER_AGENT = /HeadlessChrome|PhantomJS|Playwright|Puppeteer|Selenium|WebDriver|Lighthouse|Chrome-Lighthouse/i;

/**
 * The full account label of a server-verified reader: the session email, trimmed
 * and lower-cased, never redacted. Only ever called with an address the Worker
 * resolved from its own session cookie, never one read from a request body.
 */
export function fullAccountLabel(email) {
  const address = cleanReceiptText(email, 320).toLowerCase();
  const at = address.lastIndexOf("@");
  if (at <= 0 || at === address.length - 1) return null;
  return address;
}

/** Comma- or whitespace-separated operator list from configuration, normalized. */
export function testOperatorSet(raw) {
  return new Set(String(raw || "")
    .split(/[\s,]+/)
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean));
}

/**
 * Five-layer traffic classification for durable telemetry. Every layer tags; none
 * drops, so logging can be verified end to end without polluting production cuts.
 *
 *   1. non-production runtime (`ANALYTICS_ENVIRONMENT`)      -> developer
 *   2. valid developer-exclusion token header                -> developer
 *   3. reader is a configured test operator                  -> developer
 *   4. client-reported webdriver / non-live / demo flags     -> synthetic
 *   5. server-observed automation User-Agent                 -> synthetic
 *   otherwise                                                -> production
 *
 * Server-verified evidence (1-3) is checked first so an operator's own scripted
 * run stays attributed to developer traffic rather than anonymous automation.
 */
export function classifySearchTelemetryTraffic({
  environment,
  developerTokenValid = false,
  testOperator = false,
  clientFlags = {},
  userAgent = "",
} = {}) {
  if (environment !== "production") return "developer";
  if (developerTokenValid) return "developer";
  if (testOperator) return "developer";
  if (clientFlags.webdriver === true || clientFlags.non_live === true || clientFlags.demo === true) {
    return "synthetic";
  }
  if (AUTOMATION_USER_AGENT.test(String(userAgent || ""))) return "synthetic";
  return "production";
}

function trafficClassOrThrow(value) {
  if (!SEARCH_TELEMETRY_TRAFFIC_CLASSES.includes(value)) throw new Error(`unknown traffic class: ${value}`);
  return value;
}

/**
 * Assemble the stored execution row. Worker-owned values come only from `context`;
 * the submission cannot carry them (the validator refuses those fields outright).
 */
export function buildWcwSearchExecutionRow(submission, {
  receivedAt,
  visitorId,
  subscriberId = null,
  accountLabel = null,
  trafficClass,
}) {
  return {
    execution_id: submission.execution_id,
    received_at: receivedAt,
    occurred_at: submission.occurred_at,
    traffic_class: trafficClassOrThrow(trafficClass),
    surface: submission.surface,
    visitor_id: visitorId,
    subscriber_id: subscriberId,
    account_label: accountLabel,
    search_session_id: submission.search_session_id,
    seq_index: submission.seq_index,
    prev_execution_id: submission.prev_execution_id,
    ms_since_prev: submission.ms_since_prev,
    query_raw: submission.query.raw,
    query_normalized: submission.query.normalized,
    active_filters_json: JSON.stringify(submission.active_filters || {}),
    has_profile_codes: submission.has_profile_codes ? 1 : 0,
    sort_mode: submission.sort_mode,
    outcome: submission.outcome,
    total_count: submission.total_count,
    open_cr_count: submission.open_cr_count,
    open_pp_count: submission.open_pp_count,
    planned_count: submission.planned_count,
    semantic_active: submission.semantic_active ? 1 : 0,
    expanded_terms_json: JSON.stringify(submission.expanded_terms || []),
    top_results_json: JSON.stringify(submission.top_results || []),
    latency_ms: submission.latency_ms,
  };
}

export function buildWcwSearchInteractionRow(submission, { receivedAt, trafficClass }) {
  return {
    event_id: submission.event_id,
    execution_id: submission.execution_id,
    search_session_id: submission.search_session_id,
    occurred_at: submission.occurred_at,
    received_at: receivedAt,
    traffic_class: trafficClassOrThrow(trafficClass),
    action: submission.action,
    notice_id: submission.notice_id,
    rank_position: submission.rank_position,
    dwell_ms: submission.dwell_ms,
    target_meta_json: JSON.stringify(submission.target_meta || {}),
  };
}

/** Column order is the row's own key order, so the statement and binds cannot drift. */
async function insertOrIgnore(db, table, row) {
  const columns = Object.keys(row);
  const placeholders = columns.map(() => "?").join(", ");
  const sql = `INSERT OR IGNORE INTO ${table} (${columns.join(", ")}) VALUES (${placeholders})`;
  return db.prepare(sql).bind(...columns.map((column) => row[column] ?? null)).run();
}

/** Idempotent on execution_id: a retried beacon keeps the first stored row. */
export function insertWcwSearchExecution(db, row) {
  return insertOrIgnore(db, WCW_SEARCH_EXECUTIONS_TABLE, row);
}

/** Idempotent on event_id. */
export function insertWcwSearchInteraction(db, row) {
  return insertOrIgnore(db, WCW_SEARCH_INTERACTIONS_TABLE, row);
}

/* ------------------------------------------------------------------------- *
 * v2 durable telemetry: private operator reads (Desk timeline and export).
 *
 * Every read here runs behind the operator key. Filters are bound parameters,
 * never interpolated text; the only interpolated fragments are fixed SQL written
 * in this module. Session and page lists are re-derived inside each statement as
 * a subquery rather than passed back as an IN (...) list, so a 2,000-row export
 * page never approaches D1's bound-parameter ceiling.
 * ------------------------------------------------------------------------- */

/** One bounded export page: incremental sync reads forward in these steps. */
export const WCW_SEARCH_EXPORT_DEFAULT_LIMIT = 500;
export const WCW_SEARCH_EXPORT_MAX_LIMIT = 2_000;
/** Sessions per Desk page, and rows per summary card. */
export const WCW_SEARCH_SESSION_DEFAULT_LIMIT = 25;
export const WCW_SEARCH_SESSION_MAX_LIMIT = 100;
export const WCW_SEARCH_SUMMARY_LIMIT = 10;
/** A session reformulated at least this far is a high-reformulation session. */
export const WCW_SEARCH_HIGH_REFORMULATION_SEQ_INDEX = 3;
/** Reader actions that count a session as converted. */
export const WCW_SEARCH_CONVERSION_ACTIONS = Object.freeze(["pursue_bid", "alert_subscribe"]);

/** True when the durable tables are not there yet (binding present, migration not applied). */
export function isMissingWcwTelemetryTable(error) {
  return /no such table/i.test(String(error?.message || error || ""));
}

/**
 * Scope that every durable read honors: traffic class and surface. `all` widens
 * either one explicitly; nothing widens it implicitly.
 */
function scopeSql(alias, { trafficClass = "production", surface = "all" } = {}, { withSurface = true } = {}) {
  const clauses = [];
  const params = [];
  if (trafficClass !== "all") {
    clauses.push(`${alias}.traffic_class = ?`);
    params.push(trafficClassOrThrow(trafficClass));
  }
  if (withSurface && surface !== "all") {
    clauses.push(`${alias}.surface = ?`);
    params.push(surface);
  }
  return { clauses, params };
}

/**
 * Execution-level predicate for the Desk filters. A session-level filter
 * (high reformulation, converted) is expressed as membership of the execution's
 * own session, so it reads the same rows the timeline then shows.
 */
export function wcwExecutionFilterSql(filters = {}, scope = {}) {
  const { clauses, params } = scopeSql("e", scope);
  if (filters.since_at) {
    clauses.push("e.received_at >= ?");
    params.push(filters.since_at);
  }
  if (filters.until_at) {
    clauses.push("e.received_at <= ?");
    params.push(filters.until_at);
  }
  if (filters.query) {
    clauses.push("(instr(lower(e.query_raw), ?) > 0 OR instr(lower(e.query_normalized), ?) > 0)");
    const needle = String(filters.query).toLowerCase();
    params.push(needle, needle);
  }
  if (filters.signed_in_only) clauses.push("(e.account_label IS NOT NULL AND e.account_label <> '')");
  if (filters.account) {
    // The full stored label, matched case-insensitively as a substring: an exact
    // address is its own substring, and a domain narrows to every reader there.
    clauses.push("instr(lower(e.account_label), ?) > 0");
    params.push(String(filters.account).toLowerCase());
  }
  if (filters.zero_results) {
    clauses.push("e.outcome <> 'unavailable' AND (e.outcome = 'empty' OR e.total_count = 0)");
  }
  if (filters.high_reformulation) {
    clauses.push(`e.search_session_id IN (SELECT h.search_session_id FROM ${WCW_SEARCH_EXECUTIONS_TABLE} h WHERE h.seq_index >= ?)`);
    params.push(WCW_SEARCH_HIGH_REFORMULATION_SEQ_INDEX);
  }
  if (filters.converted) {
    const actions = WCW_SEARCH_CONVERSION_ACTIONS.map(() => "?").join(", ");
    clauses.push(`e.search_session_id IN (SELECT c.search_session_id FROM ${WCW_SEARCH_INTERACTIONS_TABLE} c WHERE c.action IN (${actions}))`);
    params.push(...WCW_SEARCH_CONVERSION_ACTIONS);
  }
  return { sql: clauses.length ? clauses.join(" AND ") : "1 = 1", params };
}

async function allRows(db, sql, params) {
  const result = await db.prepare(sql).bind(...params).all();
  return result?.results || [];
}

/**
 * One Desk page of search sessions, newest session first.
 *
 * A session is selected when any execution in it matches the filters; the page
 * then carries every in-scope execution of that session, each marked with
 * whether it matched, so a zero-result search is read with the reformulations
 * around it. One extra session is read to report `has_more` honestly.
 */
export async function readWcwSearchSessionPage(db, { filters = {}, scope = {}, limit = WCW_SEARCH_SESSION_DEFAULT_LIMIT } = {}) {
  const match = wcwExecutionFilterSql(filters, scope);
  const inScope = scopeSql("x", scope);
  const sessionsCte = `WITH page_sessions AS (
      SELECT e.search_session_id AS search_session_id, MAX(e.received_at) AS last_received_at
      FROM ${WCW_SEARCH_EXECUTIONS_TABLE} e
      WHERE ${match.sql}
      GROUP BY e.search_session_id
      ORDER BY last_received_at DESC, e.search_session_id DESC
      LIMIT ?
    )`;
  const cteParams = [...match.params, limit + 1];

  const executionRows = await allRows(db, `${sessionsCte}
    SELECT x.*, s.last_received_at AS session_last_received_at,
      CASE WHEN x.execution_id IN (SELECT e.execution_id FROM ${WCW_SEARCH_EXECUTIONS_TABLE} e WHERE ${match.sql}) THEN 1 ELSE 0 END AS matches_filters
    FROM ${WCW_SEARCH_EXECUTIONS_TABLE} x
    JOIN page_sessions s ON s.search_session_id = x.search_session_id
    ${inScope.clauses.length ? `WHERE ${inScope.clauses.join(" AND ")}` : ""}
    ORDER BY s.last_received_at DESC, x.search_session_id DESC, x.seq_index ASC, x.received_at ASC, x.execution_id ASC`,
  [...cteParams, ...match.params, ...inScope.params]);

  const interactionScope = scopeSql("i", scope, { withSurface: false });
  const interactionRows = await allRows(db, `${sessionsCte}
    SELECT i.* FROM ${WCW_SEARCH_INTERACTIONS_TABLE} i
    JOIN page_sessions s ON s.search_session_id = i.search_session_id
    ${interactionScope.clauses.length ? `WHERE ${interactionScope.clauses.join(" AND ")}` : ""}
    ORDER BY i.search_session_id ASC, i.occurred_at ASC, i.event_id ASC`,
  [...cteParams, ...interactionScope.params]);

  return { executionRows, interactionRows };
}

/**
 * Summary cards over the whole filtered set (not just the page): the queries
 * that most often returned nothing, and the queries readers most often bounced
 * back from (`pogo_back`).
 */
export async function readWcwSearchSummary(db, { filters = {}, scope = {}, limit = WCW_SEARCH_SUMMARY_LIMIT } = {}) {
  const match = wcwExecutionFilterSql(filters, scope);
  const zeroResultQueries = await allRows(db, `
    SELECT e.query_normalized AS query_normalized, COUNT(*) AS executions,
      COUNT(DISTINCT e.search_session_id) AS sessions, MAX(e.received_at) AS last_received_at
    FROM ${WCW_SEARCH_EXECUTIONS_TABLE} e
    WHERE ${match.sql} AND e.outcome <> 'unavailable' AND (e.outcome = 'empty' OR e.total_count = 0)
    GROUP BY e.query_normalized
    ORDER BY executions DESC, last_received_at DESC, query_normalized ASC
    LIMIT ?`, [...match.params, limit]);

  const interactionScope = scopeSql("i", scope, { withSurface: false });
  const pogoQueries = await allRows(db, `
    SELECT e.query_normalized AS query_normalized, COUNT(*) AS pogo_backs,
      COUNT(DISTINCT e.execution_id) AS executions, COUNT(DISTINCT e.search_session_id) AS sessions,
      MAX(i.occurred_at) AS last_occurred_at
    FROM ${WCW_SEARCH_INTERACTIONS_TABLE} i
    JOIN ${WCW_SEARCH_EXECUTIONS_TABLE} e ON e.execution_id = i.execution_id
    WHERE i.action = 'pogo_back' AND ${match.sql}${interactionScope.clauses.length ? ` AND ${interactionScope.clauses.join(" AND ")}` : ""}
    GROUP BY e.query_normalized
    ORDER BY pogo_backs DESC, last_occurred_at DESC, query_normalized ASC
    LIMIT ?`, [...match.params, ...interactionScope.params, limit]);

  return { zeroResultQueries, pogoQueries };
}

/** received_at of one stored execution, for resolving a bare `after_id` cursor. */
export async function readWcwExecutionReceivedAt(db, executionId) {
  const row = await db
    .prepare(`SELECT received_at FROM ${WCW_SEARCH_EXECUTIONS_TABLE} WHERE execution_id = ?`)
    .bind(executionId)
    .first();
  return row?.received_at || null;
}

/**
 * One export page in ascending `(received_at, execution_id)` order.
 *
 * The cursor is the last line's `(received_at, execution_id)`: the next page
 * starts strictly after it, so pages never overlap and never skip a row that
 * shares the boundary instant. Without `after_id`, `since` is an inclusive lower
 * bound. One extra row is read to report `has_more`.
 *
 * Interactions are nested as stored when the page is read; one that arrives after
 * its execution was exported is picked up by re-reading that window.
 */
export async function readWcwSearchExportPage(db, { scope = {}, sinceAt = null, afterId = null, limit = WCW_SEARCH_EXPORT_DEFAULT_LIMIT } = {}) {
  const { clauses, params } = scopeSql("e", scope);
  if (sinceAt && afterId) {
    clauses.push("(e.received_at > ? OR (e.received_at = ? AND e.execution_id > ?))");
    params.push(sinceAt, sinceAt, afterId);
  } else if (sinceAt) {
    clauses.push("e.received_at >= ?");
    params.push(sinceAt);
  }
  const pageSql = `SELECT e.* FROM ${WCW_SEARCH_EXECUTIONS_TABLE} e
    ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
    ORDER BY e.received_at ASC, e.execution_id ASC
    LIMIT ?`;
  const pageParams = [...params, limit + 1];
  const executionRows = await allRows(db, pageSql, pageParams);
  const interactionRows = executionRows.length
    ? await allRows(db, `SELECT i.* FROM ${WCW_SEARCH_INTERACTIONS_TABLE} i
        WHERE i.execution_id IN (SELECT page.execution_id FROM (${pageSql}) page)
        ORDER BY i.execution_id ASC, i.occurred_at ASC, i.event_id ASC`, pageParams)
    : [];
  return { executionRows, interactionRows };
}
