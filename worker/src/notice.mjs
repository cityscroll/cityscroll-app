// Daily City Record notice read model.
//
// D1 is the durable last-known-good snapshot. A copy is as new as the last time the
// whole source was read, not as the day this one row was written: most notices never
// change after they are published. The browser and document edge use this
// endpoint for ordinary notice reads; Socrata is reserved for a cache miss or an
// unavailable/partial mirror. A stale D1 row is still preferable to paying upstream
// latency or turning a refresh failure into a blank notice.

import {
  executeNoticeGet,
  buildNoticeCitation,
  NOTICE_GET_CAPABILITY_REFERENCE,
  NOTICE_GET_PROVIDER_ID,
  NOTICE_GET_REPRESENTATIONS,
  NOTICE_GET_REQUEST_ID_PATTERN,
} from "../../capabilities/notice_get.mjs";
import { researchResponseBytes, RESEARCH_STRUCTURED_MAX_BYTES } from "../../capabilities/research_response_limits.mjs";
import { loadAttachmentMetadata } from "./attachment_metadata.mjs";
import { toRecord } from "./lib/notices.mjs";
import { noticesLastReadAt } from "./lib/notices_last_read.mjs";
import { readNoticeProcurementSubjects, readProcurementLifecycleSpine } from "../../capabilities/procurement_lifecycle_spine_read.mjs";

const CITY_RECORD_SODA = "https://data.cityofnewyork.us/resource/dg92-zbpx.json";
const NOTICE_ID_RE = NOTICE_GET_REQUEST_ID_PATTERN;
// Socrata publishes City Record RequestID as a numeric column. An identifier
// outside that source shape cannot match a row; treating it as a miss avoids
// turning the source's type-check rejection into a misleading outage.
const CITY_RECORD_REQUEST_ID_RE = /^\d+$/;
const MATERIALIZED_MAX_AGE_MS = 2 * 86400_000;
const EDGE_MAX_AGE = 86400;
const EDGE_STALE = 7 * 86400;
const CIVIC_TIME_HISTORY_SCHEMA = "cityscroll.civic_time_notice_history.v1";

export const NOTICE_GET_HTTP_ADAPTER = Object.freeze({
  id: "worker-http.notice-get@1",
  capabilityReference: NOTICE_GET_CAPABILITY_REFERENCE,
  providerId: NOTICE_GET_PROVIDER_ID,
  route: "GET /notice",
  surface: "Notice detail",
  representations: NOTICE_GET_REPRESENTATIONS,
});

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function json(body, status = 200, cacheControl = "no-store") {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

const STATIC_DATA_ORIGIN = "https://cityscroll.org";

async function readStaticDataJson(path) {
  const response = await fetch(`${STATIC_DATA_ORIGIN}${path}`, {
    headers: { Accept: "application/json" },
    cf: { cacheTtl: 300, cacheEverything: true },
  });
  if (!response.ok) throw new Error(`static data ${response.status}`);
  return response.json();
}

/**
 * The lifecycle spine of the one contract this notice is an accepted record of.
 * A notice that names no contract, or more than one, carries no spine: the API
 * never picks between candidates. Any read failure leaves the notice unchanged.
 */
export async function readNoticeLifecycleSpine(env, noticeId) {
  try {
    const fetchJson = typeof env?.NOTICE_LIFECYCLE_READ === "function" ? env.NOTICE_LIFECYCLE_READ : readStaticDataJson;
    const subjects = await readNoticeProcurementSubjects(fetchJson, noticeId);
    if (subjects.length !== 1) return null;
    const procurementId = String(subjects[0]?.procurement_id || "");
    const spine = await readProcurementLifecycleSpine(fetchJson, procurementId);
    return spine ? { procurement_id: procurementId, ...spine } : null;
  } catch {
    return null;
  }
}

function cacheKey(id) {
  return new Request(`https://api.cityscroll.org/notice?id=${encodeURIComponent(id)}`);
}

function rowFromD1(record) {
  if (!record) return null;
  try {
    const raw = JSON.parse(record.raw || "null");
    if (raw && typeof raw === "object" && !Array.isArray(raw)
        && raw.request_id === record.request_id) return raw;
  } catch (_error) {
    // The normalized columns below are the durable fallback if an older row predates raw.
  }
  return {
    request_id: record.request_id,
    section_name: record.section,
    agency_name: record.agency,
    type_of_notice_description: record.type_of_notice,
    category_description: record.category,
    short_title: record.short_title,
    selection_method_description: record.selection_method,
    special_case_reason_description: record.special_case_reason,
    pin: record.pin,
    vendor_name: record.vendor_name,
    additional_description_1: record.description,
    other_info_1: record.other_info,
    printout_1: record.printout,
    contract_amount: record.contract_amount,
    start_date: record.start_date,
    due_date: record.due_date,
    event_date: record.event_date,
    building_name: record.event_building,
    street_address_1: record.event_addr1,
    city: record.event_city,
    state: record.event_state,
    zip_code: record.event_zip,
  };
}

async function readCivicTimeHistory(env, requestId) {
  if (!env?.DB) return { schema: CIVIC_TIME_HISTORY_SCHEMA, subject_ref: `notice:${requestId}`, state: "unavailable", events: [] };
  try {
    const response = await env.DB.prepare(
      `SELECT event_id, subject_ref, event_kind, valid_at, valid_from, valid_to,
              published_at, observed_at, processed_at, written_at, status
         FROM civic_time_events
        WHERE subject_ref = ?
        ORDER BY COALESCE(written_at, processed_at, valid_at, published_at, event_id), event_id
        LIMIT 200`,
    ).bind(`notice:${requestId}`).all();
    const events = (response?.results || []).map((event) => ({
      event_id: event.event_id || null,
      subject_ref: event.subject_ref || null,
      event_kind: event.event_kind || null,
      valid_at: event.valid_at ?? null,
      valid_from: event.valid_from ?? null,
      valid_to: event.valid_to ?? null,
      published_at: event.published_at ?? null,
      observed_at: event.observed_at ?? null,
      processed_at: event.processed_at ?? null,
      written_at: event.written_at ?? null,
      status: event.status ?? null,
    }));
    return { schema: CIVIC_TIME_HISTORY_SCHEMA, subject_ref: `notice:${requestId}`, state: "ok", events };
  } catch (_error) {
    // A missing or not-yet-migrated ledger must not break the notice document.
    return { schema: CIVIC_TIME_HISTORY_SCHEMA, subject_ref: `notice:${requestId}`, state: "unavailable", events: [] };
  }
}

async function readMaterialized(env, id, nowMs = Date.now()) {
  if (!env?.DB) return null;
  const record = await env.DB.prepare(
    "SELECT request_id, section, agency, type_of_notice, category, short_title, selection_method, special_case_reason, pin, vendor_name, description, other_info, printout, contract_amount, start_date, due_date, event_date, event_building, event_addr1, event_city, event_state, event_zip, raw, ingested_at FROM notices WHERE request_id = ?",
  ).bind(id).first();
  if (!record) return null;
  const readAt = await noticesLastReadAt(env.DB).catch(() => null) || record.ingested_at || null;
  const age = readAt ? nowMs - new Date(readAt).getTime() : Infinity;
  return {
    row: rowFromD1(record),
    civic_time: await readCivicTimeHistory(env, id),
    generated_at: readAt,
    stale: !readAt || !Number.isFinite(age) || age > MATERIALIZED_MAX_AGE_MS,
  };
}

/**
 * What a notice list leaves out: the notice's attachments, the text and tables
 * read from them, and the facts extracted from its body. Long text is cut to
 * what one response can hold, and says so.
 */
async function readExtracted(env, id, budgetBytes) {
  try {
    const row = await env.DB.prepare("SELECT request_id, document_urls, structured_facts FROM notices WHERE request_id = ?").bind(id).first();
    if (!row) return null;
    const record = toRecord(row, (await loadAttachmentMetadata(env.DB, [id])).get(id) || []);
    const extracted = {
      attachments: record.attachments.map((item) => Object.fromEntries(
        ["document_id", "title", "url", "content_type", "bytes", "text_status", "tables_status", "tables_count"].map((field) => [field, item[field] ?? null]),
      )),
      structured_facts: record.structured_facts,
      attachment_text: record.attachment_text,
      attachment_tables_text: record.attachment_tables_text,
      truncated_fields: [],
    };
    for (const field of ["attachment_tables_text", "attachment_text", "structured_facts", "attachments"]) {
      const over = researchResponseBytes(extracted) - budgetBytes;
      if (over <= 0 || !extracted[field]) continue;
      if (typeof extracted[field] !== "string") {
        extracted[field] = null;
        extracted.truncated_fields.push(field);
        continue;
      }
      const bytes = researchResponseBytes(extracted[field]);
      const kept = Math.floor(extracted[field].length * Math.max(0, bytes - over - 64) / bytes);
      extracted[field] = kept ? extracted[field].slice(0, kept) : null;
      extracted.truncated_fields.push(field);
    }
    return extracted;
  } catch (_error) {
    // The published notice stands on its own, and says its derived fields are missing.
    return { error: "Attachment text and extracted facts could not be read for this notice." };
  }
}

async function readUpstream(id) {
  if (!CITY_RECORD_REQUEST_ID_RE.test(id)) return null;
  const url = new URL(CITY_RECORD_SODA);
  url.searchParams.set("$where", `request_id=${id}`);
  url.searchParams.set("$limit", "1");
  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    cf: { cacheTtl: 300, cacheEverything: true },
  });
  if (!response.ok) throw new Error(`City Record HTTP ${response.status}`);
  const rows = await response.json();
  return Array.isArray(rows) ? rows[0] || null : null;
}

async function putEdgeCache(request, response) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  if (!cache || !response.ok) return;
  try { await cache.put(request, response.clone()); } catch (_error) { /* edge cache is best effort */ }
}

/** Explicit provider for the transport-neutral notice.get@1 contract. */
export function workerNoticeGet(env, { nowMs = Date.now(), includeExtracted = false } = {}) {
  return Object.freeze({
    capabilityReference: NOTICE_GET_CAPABILITY_REFERENCE,
    providerId: NOTICE_GET_PROVIDER_ID,
    async execute({ requestId }) {
      try {
        const materialized = await readMaterialized(env, requestId, nowMs);
        if (materialized?.row) {
          const extracted = includeExtracted
            ? await readExtracted(env, requestId, RESEARCH_STRUCTURED_MAX_BYTES - researchResponseBytes(materialized.row) - 2048)
            : null;
          return {
            capability_reference: NOTICE_GET_CAPABILITY_REFERENCE,
            availability: "available",
            ...(extracted ? { extracted } : {}),
            notice: materialized.row,
            source: "materialized",
            generated_at: materialized.generated_at,
            stale: materialized.stale,
            citation: buildNoticeCitation(materialized.row, requestId),
            error: null,
          };
        }
      } catch (_error) {
        // A D1 read failure is an exceptional upstream-style miss; try the public source below.
      }

      try {
        const notice = await readUpstream(requestId);
        if (!notice) {
          return {
            capability_reference: NOTICE_GET_CAPABILITY_REFERENCE,
            availability: "not_yet_public",
            notice: null,
            source: "public-source",
            generated_at: null,
            stale: null,
            citation: null,
            error: "not-found",
          };
        }
        return {
          capability_reference: NOTICE_GET_CAPABILITY_REFERENCE,
          availability: "available",
          notice,
          source: "public-source-fallback",
          generated_at: null,
          stale: false,
          citation: buildNoticeCitation(notice, requestId),
          error: null,
        };
      } catch (_error) {
        return {
          capability_reference: NOTICE_GET_CAPABILITY_REFERENCE,
          availability: "unavailable",
          notice: null,
          source: "public-source",
          generated_at: null,
          stale: null,
          citation: null,
          error: "unavailable",
        };
      }
    },
  });
}

export async function handleNotice(request, env, {
  skipCache = false,
  skipEdgeCacheWrite = false,
  nowMs = Date.now(),
} = {}) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
  if (request.method !== "GET") return json({ ok: false, reason: "method" }, 405);

  const id = new URL(request.url).searchParams.get("id") || "";
  if (!NOTICE_ID_RE.test(id)) return json({ ok: false, reason: "bad-id" }, 400);

  const key = cacheKey(id);
  const cache = typeof caches !== "undefined" ? caches.default : null;
  if (cache && !skipCache) {
    try {
      const hit = await cache.match(key);
      if (hit) return hit;
    } catch (_error) { /* continue to the durable read model */ }
  }

  const result = await executeNoticeGet(workerNoticeGet(env, { nowMs }), { requestId: id });
  if (result.availability === "not_yet_public") return json({ ok: false, reason: "not-found", source: result.source, citation: null }, 404);
  if (result.availability === "unavailable") return json({ ok: false, reason: "unavailable", source: result.source, citation: null }, 503);
  const isMaterialized = result.source === "materialized";
  const lifecycle = await readNoticeLifecycleSpine(env, id);
  const response = json({
    ok: true,
    row: result.notice,
    ...(lifecycle ? lifecycle : {}),
    ...(isMaterialized ? { civic_time: await readCivicTimeHistory(env, id) } : {}),
    source: result.source,
    generated_at: result.generated_at,
    stale: result.stale,
    citation: result.citation,
  }, 200, isMaterialized
    ? `public, max-age=60, s-maxage=${EDGE_MAX_AGE}, stale-while-revalidate=${EDGE_STALE}, stale-if-error=${EDGE_STALE}`
    : "public, max-age=30, s-maxage=300, stale-while-revalidate=3600, stale-if-error=86400");
  if (!skipEdgeCacheWrite) await putEdgeCache(key, response);
  return response;
}

export async function prewarmNotices(env, requestIds, { skipEdgeCacheWrite = false, signal } = {}) {
  signal?.throwIfAborted();
  const ids = [...new Set((Array.isArray(requestIds) ? requestIds : [])
    .map((id) => String(id || "").trim()).filter((id) => NOTICE_ID_RE.test(id)))].slice(0, 200);
  if (!ids.length) return { requested: 0, warmed: 0, skipped: "empty" };
  if (!env?.DB || typeof caches === "undefined" || !caches.default) {
    return { requested: ids.length, warmed: 0, skipped: !env?.DB ? "no-d1-binding" : "no-edge-cache" };
  }
  let warmed = 0;
  let failed = 0;
  for (const id of ids) {
    signal?.throwIfAborted();
    try {
      const response = await handleNotice(cacheKey(id), env, { skipCache: true, skipEdgeCacheWrite });
      signal?.throwIfAborted();
      if (response.ok) {
        const body = await response.clone().json();
        signal?.throwIfAborted();
        if (body.source === "materialized") warmed += 1;
        else failed += 1;
      } else failed += 1;
    } catch (_error) {
      failed += 1;
    }
  }
  return { requested: ids.length, warmed, failed };
}
