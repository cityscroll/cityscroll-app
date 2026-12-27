// Discovery of released PASSPort requests, with opt-in City Record PIN overlap flags.
// Rows come from the daily D1 materialization. This module does not read the publisher.

import { parseDeadlineValue } from "../../site/procurement_deadline_projection.mjs";
import { parseUsDate } from "./lib/passport_lifecycle.mjs";
import { buildEpinIndex, joinPinToEpin, normId } from "./lib/passport_id_contract.mjs";
import { passportPublicOfficialSource } from "./lib/passport_parse.mjs";
import {
  ensurePassportSchema,
  parsePassportLastModifiedMeta,
  passportIngestIsStale,
  passportSourceIsStale,
  passportSourceSystemId,
  readPassportIngestMeta,
} from "./passport.mjs";

export const PASSPORT_DISCOVERY_SCHEMA = "cityscroll.passport_discovery.v1";
export const PASSPORT_DISCOVERY_SOURCE = "passport_public_rfx";
export const PASSPORT_DISCOVERY_PAGE_DEFAULT = 25;
export const PASSPORT_DISCOVERY_PAGE_MAX = 50;
export const PASSPORT_DISCOVERY_ROW_BUDGET = 2000;
export const PASSPORT_DISCOVERY_BYTE_BUDGET = 48 * 1024;

const NYC_TZ = "America/New_York";
const ROUNDS_MODE = "rounds";
const EXCLUDED_KEYS = [
  "planned",
  "expired",
  "withdrawn",
  "unknown_date",
  "restricted",
  "partial",
  "matched_notice",
  "unclassified",
  "budget",
];

// Same trim and case fold as classifyRow: only an exact "released" token can be
// confirmed open. ASCII whitespace plus NBSP is stripped before the comparison.
// The predicate runs before ORDER BY and LIMIT so a low-EPIN crowd of other
// statuses cannot fill the candidate window. Exclusion counts below describe
// only that admitted window. Rows with any other status are not read and are
// not reported as excluded. excluded.budget is the released rows past the cap;
// those rows are unscanned, not classified. Notice joins use the admitted
// EPINs only. The count is one aggregate, and the list read stays inside the
// row cap. Both queries project the discovery columns only.
const RELEASED_STATUS_TRIM = "char(9)||char(10)||char(11)||char(12)||char(13)||char(32)||char(160)";
const RELEASED_STATUS_PREDICATE = `LOWER(TRIM(rfx_status, ${RELEASED_STATUS_TRIM})) = 'released'`;
const PLANNED_STATUS_PREDICATE = `LOWER(TRIM(rfx_status, ${RELEASED_STATUS_TRIM})) = 'planned'`;
const RFX_LIST_SQL = `SELECT epin, epin_norm, rfp_id, procurement_name, agency, rfx_status,
       release_date, due_date, procurement_method, main_commodity, industry
  FROM passport_rfx
 WHERE ${RELEASED_STATUS_PREDICATE}
 ORDER BY epin_norm, rfp_id
 LIMIT ?`;
const RFX_RELEASED_COUNT_SQL = `SELECT COUNT(*) AS n
  FROM passport_rfx
 WHERE ${RELEASED_STATUS_PREDICATE}`;
const RFX_PLANNED_LIST_SQL = `SELECT epin, epin_norm, rfp_id, procurement_name, agency, rfx_status,
       release_date, due_date, procurement_method, main_commodity, industry
  FROM passport_rfx
 WHERE ${PLANNED_STATUS_PREDICATE}
 ORDER BY epin_norm, rfp_id
 LIMIT ?`;
const RFX_PLANNED_COUNT_SQL = `SELECT COUNT(*) AS n
  FROM passport_rfx
 WHERE ${PLANNED_STATUS_PREDICATE}`;
const NOTICE_LIST_SQL = "SELECT request_id, pin, selection_method_description FROM notices";
const NOTICE_LIST_COMPAT_SQL = "SELECT request_id, pin, selection_method AS selection_method_description FROM notices";
const NOTICE_PIN_SQL = "SELECT pin FROM notices";

function emptyExcluded() {
  return Object.fromEntries(EXCLUDED_KEYS.map((key) => [key, 0]));
}

function asDate(now) {
  if (now instanceof Date) return now;
  const parsed = now == null ? new Date() : new Date(now);
  return Number.isFinite(parsed.getTime()) ? parsed : new Date();
}

function validLimit(limit) {
  return Number.isInteger(limit) && limit >= 1 && limit <= PASSPORT_DISCOVERY_PAGE_MAX;
}

function sourceFromMeta(meta) {
  const ingestedAt = meta?.ingested_at ? String(meta.ingested_at) : null;
  const stamp = parsePassportLastModifiedMeta(meta?.last_modified).rfx;
  return {
    system: PASSPORT_DISCOVERY_SOURCE,
    ingested_at: ingestedAt,
    source_timestamp: stamp || ingestedAt,
  };
}

function publisherStampFromMeta(meta, override = null) {
  if (override) return String(override);
  const raw = meta?.publisher_last_modified;
  if (!raw) return null;
  const parsed = parsePassportLastModifiedMeta(raw);
  if (parsed.rfx) return parsed.rfx;
  return typeof raw === "string" && !raw.trim().startsWith("{") ? raw : null;
}

function responseBody({
  now,
  meta,
  status,
  completed,
  stale = false,
  counts = {},
  excluded = emptyExcluded(),
  omitted = 0,
  limit = PASSPORT_DISCOVERY_PAGE_DEFAULT,
  requests = [],
  nextCursor = null,
  lane = null,
}) {
  return {
    schema: PASSPORT_DISCOVERY_SCHEMA,
    as_of: asDate(now).toISOString(),
    source: sourceFromMeta(meta),
    coverage: {
      status,
      completed_ingest: Boolean(completed),
      stale: Boolean(stale),
      information_requests: counts.information_requests || 0,
      competitive_solicitations: counts.competitive_solicitations || 0,
      confirmed_open: counts.confirmed_open || 0,
      ...(lane === "planned" ? { lane: "planned", planned: counts.planned || 0 } : {}),
      excluded,
      omitted_over_byte_budget: omitted,
    },
    page: {
      limit,
      returned: requests.length,
      next_cursor: nextCursor,
    },
    requests,
  };
}

function nyParts(ms) {
  const bag = {};
  for (const part of new Intl.DateTimeFormat("en-US", {
    timeZone: NYC_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms))) {
    if (part.type !== "literal") bag[part.type] = part.value;
  }
  const hour = bag.hour === "24" ? "00" : bag.hour;
  return {
    date: `${bag.year}-${bag.month}-${bag.day}`,
    clock: `${hour}:${bag.minute}:${bag.second}`,
  };
}

function nycWallToMs(date, clock) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || "");
  const time = /^(\d{2}):(\d{2}):(\d{2})$/.exec(clock || "");
  if (!match || !time) return null;
  const asUtc = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(time[1]),
    Number(time[2]),
    Number(time[3]),
  );
  const hits = [];
  for (const offsetHours of [-4, -5]) {
    const ms = asUtc - offsetHours * 3600 * 1000;
    const parts = nyParts(ms);
    if (parts.date === date && parts.clock === clock) hits.push(ms);
  }
  const unique = [...new Set(hits)];
  return unique.length === 1 ? unique[0] : null;
}

function nextIsoDate(date) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || "");
  if (!match) return null;
  const utc = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  utc.setUTCDate(utc.getUTCDate() + 1);
  return utc.toISOString().slice(0, 10);
}

function instantFor(raw, role) {
  const parsed = parseDeadlineValue(raw);
  if (!parsed?.ok || !parsed.date) return null;
  if (parsed.wall_time) return nycWallToMs(parsed.date, parsed.wall_time);
  if (role === "due") {
    const next = nextIsoDate(parsed.date);
    const start = next ? nycWallToMs(next, "00:00:00") : null;
    return start == null ? null : start - 1;
  }
  return nycWallToMs(parsed.date, "00:00:00");
}

function requestKind(method) {
  const text = String(method || "").trim();
  if (!text) return null;
  if (/^rfi\b/i.test(text) || /request for information/i.test(text)) return "information_request";
  if (
    /competitive\s+sealed\s+(proposal|bid)/i.test(text)
    || /^rfp\b/i.test(text)
    || /request for proposal/i.test(text)
  ) {
    return "competitive_solicitation";
  }
  return null;
}

function encodeCursor(item, includeRounds, lane = null) {
  const mode = lane === "planned" ? "planned" : (includeRounds ? ROUNDS_MODE : null);
  const json = JSON.stringify({
    d: item.dueMs,
    r: item.releaseMs,
    e: item.epin,
    f: item.rfpId,
    ...(mode ? { mode } : {}),
  });
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeCursor(value, includeRounds, lane = null) {
  if (value == null || value === "") return { ok: true, cursor: null };
  try {
    const text = String(value);
    if (!/^[A-Za-z0-9_-]+$/.test(text)) return { ok: false };
    const padded = text.replace(/-/g, "+").replace(/_/g, "/");
    const pad = padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
    const binary = atob(padded + pad);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    const expectMode = lane === "planned" ? "planned" : (includeRounds ? ROUNDS_MODE : null);
    const modeOk = expectMode ? parsed?.mode === expectMode : !Object.hasOwn(parsed || {}, "mode");
    if (
      !parsed
      || typeof parsed.d !== "number"
      || typeof parsed.r !== "number"
      || typeof parsed.e !== "string"
      || typeof parsed.f !== "string"
      || !modeOk
    ) {
      return { ok: false };
    }
    return { ok: true, cursor: parsed };
  } catch {
    return { ok: false };
  }
}

function compareKey(item, cursor) {
  if (item.dueMs !== cursor.d) return item.dueMs - cursor.d;
  if (item.releaseMs !== cursor.r) return item.releaseMs - cursor.r;
  if (item.epin !== cursor.e) return item.epin < cursor.e ? -1 : 1;
  if (item.rfpId !== cursor.f) return item.rfpId < cursor.f ? -1 : 1;
  return 0;
}

function compareItems(left, right) {
  return compareKey(left, { d: right.dueMs, r: right.releaseMs, e: right.epin, f: right.rfpId });
}

function byteLength(value) {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

function projectRequest(item, includeRounds) {
  const official = passportPublicOfficialSource("rfx", { rfp_id: item.rfpId });
  return {
    id: item.id,
    type: item.kind,
    source: PASSPORT_DISCOVERY_SOURCE,
    rfp_id: item.rfpId,
    epin: item.epin,
    name: item.name,
    agency: item.agency,
    category: item.category,
    method: item.method,
    state: item.state,
    release: item.release,
    due: item.due,
    industry: item.industry,
    official_handoff: {
      href: official.href,
      label: official.label,
    },
    ...(includeRounds ? {
      notice_pin_match: item.noticePinMatch,
      matched_notice_request_id: item.matchedNoticeRequestId,
    } : {}),
  };
}

// City Record selection labels and PASSPort RFx method labels name the same
// procurement methods with different punctuation and plurality. Link a notice
// request id only when both sides resolve to one compatible class.
function compatibleMethodClass(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!text) return null;
  if (/\brfi\b/.test(text) || /request\s+for\s+information/.test(text)) return "information_request";
  if (/\brfq\b/.test(text) || /request\s+for\s+qualifications?/.test(text)) return "qualification";
  if (/competitive\s+sealed\s+bids?/.test(text) || /\binvitation\s+for\s+bids?/.test(text) || /\bifb\b/.test(text) || /^public\s+bids?\b/.test(text)) return "competitive_bid";
  if (/competitive\s+sealed\s+proposals?/.test(text) || /^rfp\b/.test(text) || /request\s+for\s+proposals?/.test(text)) return "competitive_proposal";
  if (/noncompetitive\s+small\s+purchase/.test(text)) return "mwbe_small_purchase";
  if (/accelerated\s+procurement/.test(text)) return "accelerated";
  if (/negotiated\s+acquisition|\bnegotiation\b/.test(text)) return "negotiated";
  if (/\brenewal\b/.test(text)) return "renewal";
  if (/sole\s+source/.test(text)) return "sole_source";
  return null;
}

function normalizeNotice(entry) {
  if (typeof entry === "string" || typeof entry === "number") {
    const pin = String(entry).trim();
    return pin ? { pin, requestId: null, methodClass: null } : null;
  }
  if (!entry || typeof entry !== "object") return null;
  const pin = String(entry.pin ?? "").trim();
  if (!pin) return null;
  const rawId = entry.request_id ?? entry.requestId;
  const requestId = rawId == null ? null : String(rawId).trim() || null;
  const method = entry.selection_method_description
    ?? entry.selection_method
    ?? entry.selectionMethodDescription
    ?? null;
  return { pin, requestId, methodClass: compatibleMethodClass(method) };
}

function indexNoticeMatches(rows, notices) {
  const index = buildEpinIndex(rows.map((row) => row.epin || row.epin_norm));
  const matched = new Set();
  const linked = new Map();
  for (const raw of notices || []) {
    const notice = normalizeNotice(raw);
    if (!notice) continue;
    const hit = joinPinToEpin(notice.pin, index);
    if (!hit?.epin) continue;
    matched.add(hit.epin);
    if (!notice.requestId || !notice.methodClass) continue;
    if (!linked.has(hit.epin)) linked.set(hit.epin, []);
    linked.get(hit.epin).push(notice);
  }
  return { matched, linked };
}

function matchedNoticeRequestId(row, linked) {
  const epin = normId(row.epin);
  const rowClass = compatibleMethodClass(row.procurement_method);
  if (!epin || !rowClass) return null;
  const ids = new Set();
  for (const notice of linked.get(epin) || []) {
    if (notice.methodClass === rowClass && notice.requestId) ids.add(notice.requestId);
  }
  return ids.size === 1 ? [...ids][0] : null;
}

function classifyRow(row, noticeMatches, nowMs, includeRounds) {
  const epin = String(row.epin || "").trim();
  const rfpId = String(row.rfp_id || "").trim();
  const method = String(row.procurement_method || "").trim();
  const status = String(row.rfx_status || "").trim();
  const statusKey = status.toLowerCase();
  if (!epin || !rfpId || !method) return "partial";
  const noticePinMatch = noticeMatches.matched.has(normId(epin));
  if (noticePinMatch && !includeRounds) return "matched_notice";
  if (/restricted/i.test(status) || /restricted/i.test(method)) return "restricted";
  const releaseMs = instantFor(row.release_date, "release");
  const dueMs = instantFor(row.due_date, "due");
  if (releaseMs == null || dueMs == null) return "unknown_date";
  if (statusKey === "withdrawn" || statusKey === "cancelled" || statusKey === "canceled") return "withdrawn";
  if (statusKey === "planned" || releaseMs > nowMs) return "planned";
  if (statusKey !== "released") return "expired";
  if (dueMs < nowMs) return "expired";
  const kind = requestKind(method);
  if (!kind) return "unclassified";
  return {
    kind,
    noticePinMatch,
    matchedNoticeRequestId: noticePinMatch ? matchedNoticeRequestId(row, noticeMatches.linked) : null,
    dueMs,
    releaseMs,
    epin,
    rfpId,
    id: passportSourceSystemId("rfx", { epin, epin_norm: row.epin_norm, rfp_id: rfpId }),
    name: String(row.procurement_name || "").trim() || null,
    agency: String(row.agency || "").trim() || null,
    category: String(row.main_commodity || "").trim() || null,
    industry: String(row.industry ?? "").trim() || null,
    method,
    state: status,
    release: parseUsDate(row.release_date),
    due: parseUsDate(row.due_date),
  };
}

function ingestGate(meta, now) {
  if (!meta || meta.ok === false) {
    return { status: "unavailable", completed: false, stale: false };
  }
  if (String(meta.last_ok) !== "true") {
    return { status: "interrupted", completed: false, stale: false };
  }
  if (String(meta.rfx_import || "") === "partial") {
    return { status: "partial", completed: false, stale: false };
  }
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now));
  const pubRaw = publisherStampFromMeta(meta);
  const pubMs = pubRaw ? Date.parse(pubRaw) : Number.NaN;
  const referenceMs = Number.isFinite(pubMs) && pubMs > nowMs ? pubMs : nowMs;
  const rfxStamp = parsePassportLastModifiedMeta(meta.last_modified).rfx;
  const sourceStale = rfxStamp
    ? passportSourceIsStale(rfxStamp, referenceMs)
    : (Number.isFinite(pubMs) && passportSourceIsStale(meta.ingested_at, pubMs));
  const stale = passportIngestIsStale(meta.ingested_at, now) || sourceStale;
  if (stale) return { status: "stale", completed: false, stale: true };
  if (!meta.ingested_at) return { status: "unavailable", completed: false, stale: false };
  return null;
}

export function buildPassportDiscovery(input = {}) {
  const now = asDate(input.now);
  const limit = input.limit == null ? PASSPORT_DISCOVERY_PAGE_DEFAULT : input.limit;
  if (!validLimit(limit)) return { ok: false, error: "invalid_limit" };
  const includeRounds = input.includeRounds === true;
  const decoded = decodeCursor(input.cursor, includeRounds);
  if (!decoded.ok) return { ok: false, error: "invalid_cursor" };
  const byteBudget = input.byteBudget ?? PASSPORT_DISCOVERY_BYTE_BUDGET;
  const rowBudget = input.rowBudget ?? PASSPORT_DISCOVERY_ROW_BUDGET;
  const meta = input.meta ?? null;
  if (input.noticesAvailable === false) {
    return {
      ok: true,
      body: responseBody({ now, meta, status: "unavailable", completed: false, limit }),
    };
  }
  const gate = ingestGate(meta, now);
  if (gate) {
    return { ok: true, body: responseBody({ now, meta, limit, ...gate }) };
  }

  const excluded = emptyExcluded();
  const ordered = (input.rows || []).slice().sort((left, right) => (
    String(left.epin_norm || normId(left.epin)).localeCompare(String(right.epin_norm || normId(right.epin)))
    || String(left.rfp_id || "").localeCompare(String(right.rfp_id || ""))
  ));
  let scan = ordered;
  let dropped = 0;
  if (ordered.length > rowBudget) {
    dropped = ordered.length - rowBudget;
    scan = ordered.slice(0, rowBudget);
  }
  // A caller that already applied the released predicate reports the rows it
  // did not fetch. That remainder is the unscanned released population, not
  // a one-row probe standing in for the count.
  const explicitUnscanned = input.releasedUnscanned;
  if (Number.isInteger(explicitUnscanned) && explicitUnscanned >= 0) {
    excluded.budget = explicitUnscanned;
  } else {
    excluded.budget = dropped;
  }
  const noticeMatches = indexNoticeMatches(scan, input.notices || []);
  const confirmed = [];
  for (const row of scan) {
    const outcome = classifyRow(row, noticeMatches, now.getTime(), includeRounds);
    if (typeof outcome === "string") excluded[outcome] += 1;
    else confirmed.push(outcome);
  }
  confirmed.sort(compareItems);
  const counts = {
    information_requests: confirmed.filter((item) => item.kind === "information_request").length,
    competitive_solicitations: confirmed.filter((item) => item.kind === "competitive_solicitation").length,
    confirmed_open: confirmed.length,
  };
  const remaining = decoded.cursor
    ? confirmed.filter((item) => compareKey(item, decoded.cursor) > 0)
    : confirmed;
  const window = remaining.slice(0, limit);
  let chosen = window.slice();
  let omitted = 0;
  const finish = (items, nextCursor, omittedCount) => {
    const bounded = omittedCount > 0 || excluded.budget > 0;
    return responseBody({
      now,
      meta,
      status: bounded ? "bounded" : "complete",
      completed: true,
      stale: false,
      counts,
      excluded,
      omitted: omittedCount,
      limit,
      requests: items.map((item) => projectRequest(item, includeRounds)),
      nextCursor,
    });
  };
  const cursorAfter = (items) => {
    if (!items.length) return null;
    const last = items[items.length - 1];
    return remaining.some((item) => compareItems(item, last) > 0) ? encodeCursor(last, includeRounds) : null;
  };
  while (chosen.length && byteLength(finish(chosen, cursorAfter(chosen), omitted)) > byteBudget) {
    chosen.pop();
    omitted += 1;
  }
  if (!chosen.length && window.length) {
    const skipped = finish([], encodeCursor(window[0], includeRounds), 1);
    if (byteLength(skipped) <= byteBudget) return { ok: true, body: skipped };
    return { ok: true, body: finish([], null, 1) };
  }
  return { ok: true, body: finish(chosen, cursorAfter(chosen), omitted) };
}

function classifyPlannedRow(row, nowMs) {
  const epin = String(row.epin || "").trim();
  const rfpId = String(row.rfp_id || "").trim();
  const method = String(row.procurement_method || "").trim();
  const status = String(row.rfx_status || "").trim();
  const statusKey = status.toLowerCase();
  if (!epin || !rfpId || !method) return "partial";
  if (/restricted/i.test(status) || /restricted/i.test(method)) return "restricted";
  const releaseMs = instantFor(row.release_date, "release");
  const dueMs = instantFor(row.due_date, "due");
  if (releaseMs == null || dueMs == null) return "unknown_date";
  if (statusKey === "withdrawn" || statusKey === "cancelled" || statusKey === "canceled") return "withdrawn";
  if (statusKey !== "planned") return "expired";
  if (dueMs < nowMs) return "expired";
  const kind = requestKind(method);
  return {
    kind: kind || "planned_rfx",
    noticePinMatch: false,
    matchedNoticeRequestId: null,
    dueMs,
    releaseMs,
    epin,
    rfpId,
    id: passportSourceSystemId("rfx", { epin, epin_norm: row.epin_norm, rfp_id: rfpId }),
    name: String(row.procurement_name || "").trim() || null,
    agency: String(row.agency || "").trim() || null,
    category: String(row.main_commodity || "").trim() || null,
    industry: String(row.industry ?? "").trim() || null,
    method,
    state: status,
    release: parseUsDate(row.release_date),
    due: parseUsDate(row.due_date),
  };
}

/** Opt-in planned RFx. Never mixed into confirmed_open. */
export function buildPlannedPassportDiscovery(input = {}) {
  const now = asDate(input.now);
  const limit = input.limit == null ? PASSPORT_DISCOVERY_PAGE_DEFAULT : input.limit;
  if (!validLimit(limit)) return { ok: false, error: "invalid_limit" };
  const decoded = decodeCursor(input.cursor, false, "planned");
  if (!decoded.ok) return { ok: false, error: "invalid_cursor" };
  const byteBudget = input.byteBudget ?? PASSPORT_DISCOVERY_BYTE_BUDGET;
  const rowBudget = input.rowBudget ?? PASSPORT_DISCOVERY_ROW_BUDGET;
  const meta = input.meta ?? null;
  const gate = ingestGate(meta, now);
  if (gate) {
    return {
      ok: true,
      body: responseBody({ now, meta, limit, lane: "planned", ...gate }),
    };
  }
  const excluded = emptyExcluded();
  const ordered = (input.rows || []).slice().sort((left, right) => (
    String(left.epin_norm || normId(left.epin)).localeCompare(String(right.epin_norm || normId(right.epin)))
    || String(left.rfp_id || "").localeCompare(String(right.rfp_id || ""))
  ));
  let scan = ordered;
  if (ordered.length > rowBudget) scan = ordered.slice(0, rowBudget);
  const explicitUnscanned = input.plannedUnscanned;
  excluded.budget = Number.isInteger(explicitUnscanned) && explicitUnscanned >= 0
    ? explicitUnscanned
    : Math.max(0, ordered.length - scan.length);
  const planned = [];
  for (const row of scan) {
    const outcome = classifyPlannedRow(row, now.getTime());
    if (typeof outcome === "string") excluded[outcome] += 1;
    else planned.push(outcome);
  }
  planned.sort(compareItems);
  const counts = {
    information_requests: planned.filter((item) => item.kind === "information_request").length,
    competitive_solicitations: planned.filter((item) => item.kind === "competitive_solicitation").length,
    confirmed_open: 0,
    planned: planned.length,
  };
  const remaining = decoded.cursor
    ? planned.filter((item) => compareKey(item, decoded.cursor) > 0)
    : planned;
  const window = remaining.slice(0, limit);
  let chosen = window.slice();
  let omitted = 0;
  const finish = (items, nextCursor, omittedCount) => {
    const bounded = omittedCount > 0 || excluded.budget > 0;
    return responseBody({
      now,
      meta,
      status: bounded ? "bounded" : "complete",
      completed: true,
      stale: false,
      counts,
      excluded,
      omitted: omittedCount,
      limit,
      requests: items.map((item) => ({
        ...projectRequest(item, false),
        rfx_status: "planned",
      })),
      nextCursor,
      lane: "planned",
    });
  };
  const cursorAfter = (items) => {
    if (!items.length) return null;
    const last = items[items.length - 1];
    return remaining.some((item) => compareItems(item, last) > 0) ? encodeCursor(last, false, "planned") : null;
  };
  while (chosen.length && byteLength(finish(chosen, cursorAfter(chosen), omitted)) > byteBudget) {
    chosen.pop();
    omitted += 1;
  }
  if (!chosen.length && window.length) {
    const skipped = finish([], encodeCursor(window[0], false, "planned"), 1);
    if (byteLength(skipped) <= byteBudget) return { ok: true, body: skipped };
    return { ok: true, body: finish([], null, 1) };
  }
  return { ok: true, body: finish(chosen, cursorAfter(chosen), omitted) };
}

export async function readPassportDiscovery(env, opts = {}) {
  const now = asDate(opts.now);
  const limit = opts.limit == null ? PASSPORT_DISCOVERY_PAGE_DEFAULT : opts.limit;
  if (!validLimit(limit)) return { ok: false, error: "invalid_limit" };
  const includeRounds = opts.includeRounds === true;
  const plannedLane = opts.plannedLane === true;
  const decoded = decodeCursor(opts.cursor, includeRounds, plannedLane ? "planned" : null);
  if (!decoded.ok) return { ok: false, error: "invalid_cursor" };
  if (plannedLane) {
    if (!env?.DB) {
      return {
        ok: true,
        body: responseBody({ now, status: "unavailable", completed: false, limit, lane: "planned" }),
      };
    }
    const meta = await readPassportIngestMeta(env, { ensureSchema: false });
    const gate = ingestGate(meta, now);
    if (gate) {
      return { ok: true, body: responseBody({ now, meta, limit, lane: "planned", ...gate }) };
    }
    const rowBudget = opts.rowBudget ?? PASSPORT_DISCOVERY_ROW_BUDGET;
    let rfxRows;
    let plannedCount;
    try {
      const counted = await env.DB.prepare(RFX_PLANNED_COUNT_SQL).all();
      plannedCount = Number(counted?.results?.[0]?.n);
      if (!Number.isInteger(plannedCount) || plannedCount < 0) throw new Error("planned count");
      rfxRows = await env.DB.prepare(RFX_PLANNED_LIST_SQL).bind(rowBudget).all();
    } catch {
      return {
        ok: true,
        body: responseBody({ now, meta, status: "unavailable", completed: false, limit, lane: "planned" }),
      };
    }
    const fetched = rfxRows?.results || [];
    const scanned = fetched.length > rowBudget ? fetched.slice(0, rowBudget) : fetched;
    return buildPlannedPassportDiscovery({
      rows: scanned,
      meta,
      now,
      limit,
      cursor: opts.cursor,
      byteBudget: opts.byteBudget,
      rowBudget,
      plannedUnscanned: Math.max(0, plannedCount - scanned.length),
    });
  }
  if (!env?.DB) {
    return {
      ok: true,
      body: responseBody({ now, status: "unavailable", completed: false, limit }),
    };
  }
  // The opt-in observes the materialization without creating or repairing tables.
  if (!includeRounds) await ensurePassportSchema(env);
  const meta = await readPassportIngestMeta(env, { ensureSchema: !includeRounds });
  const gate = ingestGate(meta, now);
  if (gate) {
    return { ok: true, body: responseBody({ now, meta, limit, ...gate }) };
  }
  let noticeRows = null;
  for (const sql of [NOTICE_LIST_SQL, NOTICE_LIST_COMPAT_SQL, NOTICE_PIN_SQL]) {
    try {
      const result = await env.DB.prepare(sql).all();
      noticeRows = result?.results || [];
      break;
    } catch {
      // Older schemas may name the method column selection_method or retain PINs only.
    }
  }
  if (noticeRows == null) {
    return {
      ok: true,
      body: responseBody({ now, meta, status: "unavailable", completed: false, limit }),
    };
  }
  const rowBudget = opts.rowBudget ?? PASSPORT_DISCOVERY_ROW_BUDGET;
  let rfxRows;
  let releasedCount;
  try {
    const counted = await env.DB.prepare(RFX_RELEASED_COUNT_SQL).all();
    releasedCount = Number(counted?.results?.[0]?.n);
    if (!Number.isInteger(releasedCount) || releasedCount < 0) {
      throw new Error("released count");
    }
    rfxRows = await env.DB.prepare(RFX_LIST_SQL).bind(rowBudget).all();
  } catch {
    return {
      ok: true,
      body: responseBody({ now, meta, status: "unavailable", completed: false, limit }),
    };
  }
  const fetched = rfxRows?.results || [];
  const scanned = fetched.length > rowBudget ? fetched.slice(0, rowBudget) : fetched;
  return buildPassportDiscovery({
    rows: scanned,
    notices: noticeRows,
    meta,
    now,
    limit,
    cursor: opts.cursor,
    includeRounds,
    byteBudget: opts.byteBudget,
    rowBudget,
    releasedUnscanned: Math.max(0, releasedCount - scanned.length),
    noticesAvailable: true,
  });
}

function jsonResponse(body, status, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      ...extra,
    },
  });
}

export async function handlePassportDiscovery(request, env, opts = {}) {
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "GET") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { ...headers, Allow: "GET, OPTIONS" },
    });
  }
  const url = new URL(request.url);
  const statusParam = url.searchParams.get("status");
  const includePlanned = url.searchParams.get("include_planned");
  if (statusParam != null && statusParam !== "planned") {
    return jsonResponse({ schema: PASSPORT_DISCOVERY_SCHEMA, error: "invalid_status" }, 400, headers);
  }
  if (includePlanned != null && includePlanned !== "1") {
    return jsonResponse({ schema: PASSPORT_DISCOVERY_SCHEMA, error: "invalid_include_planned" }, 400, headers);
  }
  const plannedLane = statusParam === "planned" || includePlanned === "1";
  const include = url.searchParams.getAll("include");
  if (include.length > 1 || (include.length === 1 && include[0] !== ROUNDS_MODE) || (plannedLane && include.length)) {
    return jsonResponse({ schema: PASSPORT_DISCOVERY_SCHEMA, error: "invalid_include" }, 400, headers);
  }
  const rawLimit = url.searchParams.get("limit");
  let limit = opts.limit;
  if (limit == null) {
    if (rawLimit == null || rawLimit === "") limit = PASSPORT_DISCOVERY_PAGE_DEFAULT;
    else if (!/^\d+$/.test(rawLimit)) {
      return jsonResponse({ schema: PASSPORT_DISCOVERY_SCHEMA, error: "invalid_limit" }, 400, headers);
    } else {
      limit = Number(rawLimit);
    }
  }
  if (!validLimit(limit)) {
    return jsonResponse({ schema: PASSPORT_DISCOVERY_SCHEMA, error: "invalid_limit" }, 400, headers);
  }
  const cursor = opts.cursor ?? url.searchParams.get("cursor");
  const result = await readPassportDiscovery(env, {
    now: opts.now,
    limit,
    cursor,
    includeRounds: include[0] === ROUNDS_MODE,
    plannedLane,
    byteBudget: opts.byteBudget,
    rowBudget: opts.rowBudget,
  });
  if (!result.ok) {
    return jsonResponse({ schema: PASSPORT_DISCOVERY_SCHEMA, error: result.error }, 400, headers);
  }
  return jsonResponse(result.body, 200, {
    ...headers,
    "Cache-Control": "public, max-age=300",
  });
}
