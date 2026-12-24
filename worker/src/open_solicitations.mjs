// GET /open-solicitations — open City Record solicitations from the daily D1 mirror.
// Visitor requests never call Socrata. site/data/money_open_solicitations.json stays
// the static build-time fallback.

import {
  MONEY_OPEN_SOLICITATIONS_MAX_BYTES,
  MONEY_OPEN_SOLICITATIONS_MAX_ROWS,
  MONEY_OPEN_SOLICITATIONS_SCHEMA,
  MONEY_OPEN_SOLICITATION_REQUEST_ID,
  moneyOpenSolicitationsQuery,
  projectToMoneyRow,
} from "../../tools/lib/money_open_solicitations_contract.mjs";
import { attachEstimatedCategoryToNotice } from "../../tools/lib/title_category.mjs";
import titleCategoryModel from "../../site/data/city_wording/title_category_model.json" with { type: "json" };
import { readSearchDataJson } from "./lib/search_data_files.mjs";

const STATIC_OPEN_SOLICITATIONS_PATH = "/data/money_open_solicitations.json";

const UTF8 = new TextEncoder();
function byteLength(text) {
  return UTF8.encode(text).length;
}

export const OPEN_SOLICITATIONS_CACHE_CONTROL = "public, max-age=300, s-maxage=900";
export const OPEN_SOLICITATIONS_MAX_OFFSET = 100_000;

const FILTER_SQL = "type_of_notice = 'Solicitation' AND due_date > ?";
const INTENT_FILTER_SQL = "type_of_notice = 'Intent to Award' AND due_date > ?";
const COUNT_SQL = `SELECT COUNT(*) AS n FROM notices WHERE ${FILTER_SQL}`;
const FRESHNESS_SQL = `SELECT MAX(ingested_at) AS mirror_ingested_at FROM notices WHERE ${FILTER_SQL}`;
const PAGE_COLUMNS = `request_id, pin, start_date, due_date, agency, type_of_notice, category,
  short_title, selection_method, contract_amount, vendor_name, ingested_at`;
const PAGE_SQL = `SELECT ${PAGE_COLUMNS}
  FROM notices WHERE ${FILTER_SQL}
  ORDER BY due_date ASC, request_id ASC
  LIMIT ? OFFSET ?`;
const INTENT_COUNT_SQL = `SELECT COUNT(*) AS n FROM notices WHERE ${INTENT_FILTER_SQL}`;
const INTENT_PAGE_SQL = `SELECT ${PAGE_COLUMNS}
  FROM notices WHERE ${INTENT_FILTER_SQL}
  ORDER BY due_date ASC, request_id ASC
  LIMIT ? OFFSET ?`;
const INTENT_ALERT_SQL = `SELECT *
  FROM notices WHERE ${INTENT_FILTER_SQL}
  ORDER BY due_date ASC, request_id ASC
  LIMIT ?`;

export async function queryOpenIntentNoticeRows(db, today, { limit = MONEY_OPEN_SOLICITATIONS_MAX_ROWS } = {}) {
  if (!db) return [];
  const listed = await db.prepare(INTENT_ALERT_SQL).bind(String(today || ""), limit).all();
  return Array.isArray(listed?.results) ? listed.results : [];
}

export function nyCalendarDay(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function json(body, status, cacheControl) {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
    },
  });
}

function parsePage(url) {
  const limitRaw = url.searchParams.get("limit");
  const offsetRaw = url.searchParams.get("offset");
  const limit = limitRaw == null ? MONEY_OPEN_SOLICITATIONS_MAX_ROWS : Number(limitRaw);
  const offset = offsetRaw == null ? 0 : Number(offsetRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > MONEY_OPEN_SOLICITATIONS_MAX_ROWS) {
    return { error: "limit must be an integer from 1 to 500" };
  }
  if (!Number.isInteger(offset) || offset < 0 || offset > OPEN_SOLICITATIONS_MAX_OFFSET) {
    return { error: "offset must be an integer from 0 to 100000" };
  }
  return { limit, offset };
}

function isElevenDigitId(value) {
  if (typeof value !== "string" || value.length !== 11) return false;
  for (let i = 0; i < 11; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function mirrorRowFromStaticNotice(notice) {
  const requestId = notice.request_id.trim();
  return {
    request_id: requestId,
    pin: notice.pin ?? null,
    start_date: notice.start_date ?? null,
    due_date: notice.due_date ?? null,
    agency: notice.agency_name ?? null,
    type_of_notice: notice.type_of_notice_description ?? null,
    category: notice.category_description ?? null,
    short_title: notice.short_title ?? null,
    selection_method: notice.selection_method_description ?? null,
    contract_amount: notice.contract_amount ?? null,
    vendor_name: notice.vendor_name ?? null,
  };
}

function staticNoticeStillOpen(notice, floor) {
  const requestId = typeof notice?.request_id === "string" ? notice.request_id.trim() : "";
  if (!isElevenDigitId(requestId)) return false;
  if (notice.type_of_notice_description !== "Solicitation") return false;
  return String(notice.due_date || "") > floor;
}

/**
 * The daily mirror only ingests notices whose start date is recent, so standing
 * lists with far-future due dates never appear there. The public file already
 * holds every open notice. Union the two; a mirror row wins when both have it.
 * Notices whose due date has passed are left out.
 */
export function combineMirrorAndStaticRows(mirrorRows, staticSnapshot, now = new Date()) {
  const floor = nyCalendarDay(now);
  const mirrorList = Array.isArray(mirrorRows) ? mirrorRows : [];
  const notices = Array.isArray(staticSnapshot?.notices) ? staticSnapshot.notices : [];
  const seen = new Set(mirrorList.map((row) => (typeof row?.request_id === "string" ? row.request_id.trim() : "")));
  const extras = notices
    .filter((notice) => staticNoticeStillOpen(notice, floor) && !seen.has(String(notice.request_id).trim()))
    .map((notice) => mirrorRowFromStaticNotice(notice));
  return mirrorList.concat(extras).toSorted((a, b) => (
    String(a.due_date).localeCompare(String(b.due_date)) || String(a.request_id).localeCompare(String(b.request_id))
  ));
}

function noticeFromMirror(row, categoryModel = titleCategoryModel) {
  const requestId = typeof row?.request_id === "string" ? row.request_id.trim() : "";
  if (!MONEY_OPEN_SOLICITATION_REQUEST_ID.test(requestId)) return null;
  const pin = typeof row.pin === "string" && row.pin.trim() ? row.pin.trim() : null;
  const projected = projectToMoneyRow({
    request_id: requestId,
    start_date: row.start_date ?? null,
    agency_name: row.agency ?? null,
    type_of_notice_description: row.type_of_notice ?? null,
    category_description: row.category ?? null,
    short_title: row.short_title ?? null,
    pin,
    contract_amount: row.contract_amount ?? null,
    vendor_name: row.vendor_name ?? null,
    due_date: row.due_date ?? null,
    selection_method_description: row.selection_method ?? null,
  });
  projected.identifiers = {
    pin,
    epin: null,
    contract_id: null,
    request_id: requestId,
  };
  if (row?.main_commodity_category && typeof row.main_commodity_category === "object") {
    projected.main_commodity_category = row.main_commodity_category;
  }
  return categoryModel ? attachEstimatedCategoryToNotice(projected, categoryModel) : projected;
}

/**
 * Project mirror rows into cityscroll.money_open_solicitations.v1.
 * `sourceCount` is the unpaged predicate count. `rows` is one ordered page.
 */
export function buildOpenSolicitationsDocument(rows, {
  now = new Date(),
  sourceCount,
  mirrorIngestedAt = null,
  limit = MONEY_OPEN_SOLICITATIONS_MAX_ROWS,
  offset = 0,
  maxRows = MONEY_OPEN_SOLICITATIONS_MAX_ROWS,
  maxBytes = MONEY_OPEN_SOLICITATIONS_MAX_BYTES,
  categoryModel = titleCategoryModel,
} = {}) {
  const openAsOf = nyCalendarDay(now);
  const reasons = [];
  let rejected = 0;
  const notices = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const notice = noticeFromMirror(row, categoryModel);
    if (!notice) {
      rejected += 1;
      continue;
    }
    notices.push(notice);
  }
  if (rejected) reasons.push("invalid_rows");
  const count = Number(sourceCount);
  const boundedLimit = Math.min(limit, maxRows);
  if (notices.length > boundedLimit) notices.length = boundedLimit;
  if (Number.isInteger(count) && count > maxRows) reasons.push("row_cap");
  if (offset > 0 || (Number.isInteger(count) && count <= maxRows && boundedLimit < count)) {
    reasons.push("page");
  }
  const uniqueReasons = [...new Set(reasons)];
  let published = notices;
  const base = () => ({
    schema: MONEY_OPEN_SOLICITATIONS_SCHEMA,
    schema_version: 1,
    delivery_tier: "d1-mirror",
    generated_at: now.toISOString(),
    open_as_of: openAsOf,
    mirror_ingested_at: mirrorIngestedAt || null,
    source: {
      name: "City Record Online",
      dataset: "dg92-zbpx",
      url: "https://data.cityofnewyork.us/d/dg92-zbpx",
      mirror: "d1:notices",
    },
    query: {
      ...moneyOpenSolicitationsQuery(new Date(`${openAsOf}T12:00:00-05:00`), { maxRows }),
      $order: "due_date ASC, request_id ASC",
      note: "Open solicitations from the daily D1 City Record mirror. No publisher fetch on this request.",
    },
    bounds: {
      max_rows: maxRows,
      max_bytes: maxBytes,
      limit: boundedLimit,
      offset,
    },
  });
  const finish = (list, stateReasons) => {
    const pins = new Set(list.map((row) => row.pin).filter(Boolean));
    const population = {
      state: stateReasons.length ? "partial" : "complete",
      reasons: stateReasons,
      source_count: Number.isInteger(count) ? count : list.length,
      published_count: list.length,
      rejected_rows: rejected,
      distinct_pins: pins.size,
      rows_without_pin: list.filter((row) => !row.pin).length,
    };
    return {
      ...base(),
      population,
      count: list.length,
      notices: list,
    };
  };
  let payload = finish(published, uniqueReasons);
  let encoded = byteLength(JSON.stringify(payload));
  if (encoded > maxBytes) {
    const trimmed = published.slice();
    const byteReasons = uniqueReasons.includes("byte_cap") ? uniqueReasons : [...uniqueReasons, "byte_cap"];
    while (trimmed.length && encoded > maxBytes) {
      trimmed.pop();
      payload = finish(trimmed, byteReasons);
      encoded = byteLength(JSON.stringify(payload));
    }
    published = trimmed;
  }
  return payload;
}

/**
 * Opt-in City Record Intent to Award notices. Solicitation `notices` are left
 * untouched. Each intent row is tagged and still due after the NY calendar day.
 */
export function attachIntentNotices(document, rows, {
  sourceCount,
  maxBytes = MONEY_OPEN_SOLICITATIONS_MAX_BYTES,
} = {}) {
  const rejected = [];
  const intent = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const notice = noticeFromMirror(row);
    if (!notice || notice.type_of_notice_description !== "Intent to Award") {
      rejected.push(row);
      continue;
    }
    if (!(String(notice.due_date || "") > String(document.open_as_of || ""))) {
      rejected.push(row);
      continue;
    }
    intent.push({ ...notice, notice_role: "intent_to_award" });
  }
  const count = Number(sourceCount);
  const reasons = [];
  if (rejected.length) reasons.push("invalid_rows");
  if (Number.isInteger(count) && count > intent.length) reasons.push("page");
  const finish = (list, stateReasons) => ({
    ...document,
    intent_population: {
      state: stateReasons.length ? "partial" : "complete",
      reasons: stateReasons,
      source_count: Number.isInteger(count) ? count : list.length,
      published_count: list.length,
      rejected_rows: rejected.length,
    },
    intent_notices: list,
  });
  let published = intent;
  let payload = finish(published, reasons);
  let encoded = byteLength(JSON.stringify(payload));
  if (encoded > maxBytes) {
    const byteReasons = reasons.includes("byte_cap") ? reasons : [...reasons, "byte_cap"];
    while (published.length && encoded > maxBytes) {
      published = published.slice(0, -1);
      payload = finish(published, byteReasons);
      encoded = byteLength(JSON.stringify(payload));
    }
  }
  return payload;
}

export async function handleOpenSolicitations(request, env, now = new Date()) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...corsHeaders(), "Cache-Control": "no-store" } });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ error: "method not allowed" }, 405, "no-store");
  }
  const url = new URL(request.url);
  const includeIntentRaw = url.searchParams.get("include_intent");
  if (includeIntentRaw != null && includeIntentRaw !== "1") {
    return json({ error: "include_intent must be 1" }, 400, "no-store");
  }
  const includeIntent = includeIntentRaw === "1";
  const page = parsePage(url);
  if (page.error) return json({ error: page.error }, 400, "no-store");
  const db = env?.DB;
  if (!db || typeof db.prepare !== "function") {
    return json({ error: "notice mirror unavailable" }, 503, "no-store");
  }
  const openAsOf = nyCalendarDay(now);
  const countRow = await db.prepare(COUNT_SQL).bind(openAsOf).first();
  const freshRow = await db.prepare(FRESHNESS_SQL).bind(openAsOf).first();
  let staticSnapshot = null;
  try {
    staticSnapshot = await readSearchDataJson(env, STATIC_OPEN_SOLICITATIONS_PATH);
  } catch {
    staticSnapshot = null;
  }
  const listed = staticSnapshot
    ? await db.prepare(PAGE_SQL).bind(openAsOf, MONEY_OPEN_SOLICITATIONS_MAX_ROWS, 0).all()
    : await db.prepare(PAGE_SQL).bind(openAsOf, page.limit, page.offset).all();
  const rows = Array.isArray(listed?.results) ? listed.results : [];
  const combined = staticSnapshot ? combineMirrorAndStaticRows(rows, staticSnapshot, now) : null;
  const pageRows = combined ? combined.slice(page.offset, page.offset + page.limit) : rows;
  const mirrorCount = Number(countRow?.n ?? 0);
  let document = buildOpenSolicitationsDocument(pageRows, {
    now,
    sourceCount: combined ? Math.max(mirrorCount, combined.length) : mirrorCount,
    mirrorIngestedAt: freshRow?.mirror_ingested_at ?? null,
    limit: page.limit,
    offset: page.offset,
  });
  if (includeIntent) {
    const intentCount = await db.prepare(INTENT_COUNT_SQL).bind(openAsOf).first();
    const intentListed = await db.prepare(INTENT_PAGE_SQL).bind(openAsOf, page.limit, page.offset).all();
    const intentRows = Array.isArray(intentListed?.results) ? intentListed.results : [];
    document = attachIntentNotices(document, intentRows, {
      sourceCount: Number(intentCount?.n ?? 0),
    });
  }
  const body = JSON.stringify(document);
  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers: {
      ...corsHeaders(),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": OPEN_SOLICITATIONS_CACHE_CONTROL,
    },
  });
}
