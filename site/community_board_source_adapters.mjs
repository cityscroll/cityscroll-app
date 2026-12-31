/**
 * Bounded adapters for community-board sources.
 *
 * A source descriptor is the authority for both the URL and the adapter. The
 * adapters deliberately do not guess a board from a hostname or a record ID
 * from a URL shape. They return source records with the receipt attached so a
 * later join can keep inaccessible, stale, and ambiguous observations honest.
 */

import { matchCommunityBoardCommittee } from "./community_board_committees.mjs";
import {
  extractAgendaSubjectPlaces,
  isDateShapedVenueText,
  parseIcsLocationWrapper,
  resolveAttendanceMeaning,
  ATTENDANCE_MEANING,
} from "./meeting_location_assertions.mjs";

export const COMMUNITY_BOARD_SOURCE_RECORD_SCHEMA = "cityscroll.community_board_source_record.v1";
export const COMMUNITY_BOARD_SOURCE_RECEIPT_SCHEMA = "cityscroll.community_board_source_receipt.v1";
export const COMMUNITY_BOARD_SOURCE_ROLES = Object.freeze([
  "upcoming_meetings",
  "minutes",
  "committees",
  "roster",
  "bylaws",
]);

export const COMMUNITY_BOARD_SOURCE_ADAPTER_CONTRACTS = Object.freeze({
  html_pdf_v1: Object.freeze({
    id: "html_pdf_v1",
    formats: Object.freeze(["html", "pdf", "doc", "docx"]),
    record_kinds: Object.freeze(["event", "document"]),
    max_bytes: 2_000_000,
    contract: "explicit HTML index with linked PDF/DOC/DOCX records; record IDs and dates come from explicit attributes or labels",
  }),
  nyc_official_calendar_v1: Object.freeze({
    id: "nyc_official_calendar_v1",
    formats: Object.freeze(["html", "nyc_official_calendar"]),
    record_kinds: Object.freeze(["event"]),
    max_bytes: 2_000_000,
    contract: "Official community-board calendar HTML; each event requires explicit publisher identity, date, and time or a date-only publisher event",
  }),
  google_calendar_v1: Object.freeze({
    id: "google_calendar_v1",
    formats: Object.freeze(["ics", "google_calendar"]),
    record_kinds: Object.freeze(["event"]),
    max_bytes: 4_000_000,
    contract: "explicit iCalendar feed or a public Google Calendar embed whose calendar id yields /public/basic.ics; UID, DTSTART, and board evidence are required for a usable event",
  }),
  pdf_calendar_v1: Object.freeze({
    id: "pdf_calendar_v1",
    formats: Object.freeze(["pdf", "pdf_calendar"]),
    record_kinds: Object.freeze(["event"]),
    max_bytes: 3_000_000,
    contract: "official agenda or calendar PDF whose text carries an explicit meeting date and clock time; identity is date plus title from the PDF, never inferred from a month label or 'usually 6pm' copy",
  }),
  airtable_v1: Object.freeze({
    id: "airtable_v1",
    formats: Object.freeze(["airtable", "json"]),
    record_kinds: Object.freeze(["document", "event"]),
    max_bytes: 5_000_000,
    contract: "explicit JSON records and field map, or a public shared-view embed whose signed readSharedViewData payload maps date/title/record fields; Airtable API tokens are never invented",
  }),
  meeting_data_json_v1: Object.freeze({
    id: "meeting_data_json_v1",
    formats: Object.freeze(["json"]),
    record_kinds: Object.freeze(["event"]),
    max_bytes: 2_000_000,
    contract: "the public /data/meetings.json file a board's own meetings page loads; each event requires the publisher's id and start time",
  }),
  video_record_v1: Object.freeze({
    id: "video_record_v1",
    formats: Object.freeze(["video", "json"]),
    record_kinds: Object.freeze(["video"]),
    max_bytes: 2_000_000,
    contract: "explicit video-record JSON feed; record ID, date, and board evidence come from feed fields",
  }),
});

export const COMMUNITY_BOARD_TRANSPORT_DEFAULTS = Object.freeze({
  requestTimeoutMs: 25_000, maxRedirects: 3, maxRetries: 2,
  minOriginIntervalMs: 2_000, maxRequests: 100, maxBytes: 25_000_000,
  maxRunMs: 600_000, parserVersion: "community_board_acquisition.v1",
});

/** Identifying User-Agent for board-owned hosts that refuse empty or generic browser UAs. */
export const COMMUNITY_BOARD_ACQUISITION_USER_AGENT = "cityscroll-community-board-acquisition/1.0";

/** Words a wall shows a reader in place of the page. */
const CHALLENGE_WORDS = /\b(?:verifying your browser before|checking your browser before|verify (?:that )?you are (?:a )?human|complete the (?:re)?captcha|request unsuccessful\. incapsula)/i;

const BARE_REFUSAL = /<h1>\s*Access Denied\s*<\/h1>/i;
/** Why a page was no answer. A bare refusal asks for nothing, so it is told apart from a challenge. */
function refusalReason(text, contentType) {
  if (!looksLikeChallengeHtml(text, contentType)) return null;
  return BARE_REFUSAL.test(text) ? "access_denied" : "challenge_html";
}

/**
 * Challenge / access-denied HTML is a transport failure, not ordinary page copy.
 * A bare "challenge" match rejects publisher prose such as "identify challenges".
 * A captcha on a page's own contact or sign-up form is not a wall either: the
 * page is there. A captcha counts only when little else came with it.
 */
export function looksLikeChallengeHtml(text, contentType = "text/html") {
  if (!/html/i.test(String(contentType || ""))) return false;
  const body = String(text || "");
  if (/<h1>\s*Access Denied\s*<\/h1>/i.test(body)) return true;
  if (/cloudflare ray id/i.test(body)) return true;
  if (/just a moment/i.test(body) && /(?:cdn-cgi|cf-browser-verification|challenge-platform|cf-challenge)/i.test(body)) {
    return true;
  }
  const shown = body.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ");
  if (CHALLENGE_WORDS.test(shown.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "))) return true;
  return /\bcaptcha\b/i.test(body) && /(?:cdn-cgi|cf-|challenge-platform|recaptcha)/i.test(body)
    && (shown.match(/<a\s[^>]*href=/gi) || []).length < 5;
}

/**
 * Presence and population are separate acquisition invariants.
 * A successful HTTP response with no extractable meetings fails population
 * without being treated as healthy on presence alone.
 */
export function evaluateBoardSourceAcquisitionInvariants({
  receipt = null,
  records = [],
  role = "upcoming_meetings",
} = {}) {
  const fetchStatus = String(receipt?.fetch_status ?? "").trim();
  const numericStatus = Number(fetchStatus);
  const errorReason = new Set([
    "http_error",
    "challenge_html",
    "access_denied",
    "timeout",
    "fetch_error",
    "byte_limit_exceeded",
    "source_contract_unavailable",
  ]);
  const presenceOk = Boolean(
    receipt
      && receipt.status === "ok"
      && !errorReason.has(String(receipt.reason || ""))
      && !(Number.isInteger(numericStatus) && (numericStatus < 200 || numericStatus >= 300)),
  );
  const expectedKind = role === "minutes" ? "document" : "event";
  const extractable = (Array.isArray(records) ? records : []).filter((record) => (
    record?.record_kind === expectedKind && record?.record_id && record?.date
  ));
  const populationOk = extractable.length > 0;
  return Object.freeze({
    presence: Object.freeze({
      ok: presenceOk,
      status: receipt?.status || null,
      fetch_status: fetchStatus || null,
      reason: receipt?.reason || null,
    }),
    population: Object.freeze({
      ok: populationOk,
      extractable_count: extractable.length,
      expected_kind: expectedKind,
    }),
    ok: presenceOk && populationOk,
  });
}

async function buildAcquisitionRequestReceipt({
  requestId, parentRequestId = null, url, requestedAt, retrievedAt,
  status = null, bytes = null, latencyMs = null, parserVersion,
  outcome = "ok", reason = null, retries = 0,
} = {}) {
  const digest = bytes && globalThis.crypto?.subtle
    ? [...new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes))]
      .map((value) => value.toString(16).padStart(2, "0")).join("")
    : null;
  return Object.freeze({
    request_id: requestId, parent_request_id: parentRequestId, url,
    requested_at: requestedAt, retrieved_at: retrievedAt,
    http_status: Number.isInteger(status) ? status : null,
    bytes: bytes?.length || 0, content_hash: digest ? `sha256:${digest}` : null,
    latency_ms: Number.isFinite(latencyMs) ? latencyMs : null,
    parser_version: parserVersion, retries, outcome, reason,
  });
}

function byteReader(response, limit) {
  if (response?.body?.getReader) {
    return (async () => {
      const reader = response.body.getReader(); const chunks = []; let total = 0;
      while (true) {
        const next = await reader.read(); if (next.done) break;
        const chunk = Buffer.from(next.value); total += chunk.length;
        if (total > limit) { try { await reader.cancel(); } catch {} ; throw new Error("byte_limit_exceeded"); }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    })();
  }
  return response?.arrayBuffer ? response.arrayBuffer().then((value) => {
    const bytes = Buffer.from(value); if (bytes.length > limit) throw new Error("byte_limit_exceeded"); return bytes;
  }) : Promise.resolve(Buffer.from(String(response?.body || "")));
}

export function createBoundedCommunityBoardTransport(fetchImpl, options = {}) {
  const cfg = { ...COMMUNITY_BOARD_TRANSPORT_DEFAULTS, ...options };
  // determinism-lint: allow clock network acquisition timing is an explicit receipt field
  const started = Date.now(); let requestCount = 0; let totalBytes = 0; let sequence = 0;
  const lastByOrigin = new Map(); const graph = [];
  const wait = (ms) => ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
  const request = async (url, init = {}, context = {}) => {
    const parentRequestId = context.parentRequestId || request.parentRequestId || null;
    const requestId = `${context.graphId || "acquisition"}-${++sequence}`;
    // determinism-lint: allow clock network acquisition timestamps are receipt evidence
    const requestedAt = new Date().toISOString(); const startedAt = Date.now();
    let currentUrl = String(url); let redirects = 0; let retries = 0; let response; let bytes = null; let reason = null; let outcome = "failed";
    try {
      while (true) {
        // determinism-lint: allow clock whole-run deadline uses elapsed acquisition time
        if (Date.now() - started > cfg.maxRunMs) throw new Error("whole_run_deadline_exceeded");
        if (++requestCount > cfg.maxRequests) throw new Error("request_limit_exceeded");
        const origin = new URL(currentUrl).origin; const last = lastByOrigin.get(origin) || 0;
        // determinism-lint: allow clock origin pacing uses elapsed acquisition time
        await wait(Math.max(0, cfg.minOriginIntervalMs - (Date.now() - last))); lastByOrigin.set(origin, Date.now());
        const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), cfg.requestTimeoutMs);
        let rejectTimeout;
        const timeout = setTimeout(() => rejectTimeout(Object.assign(new Error("timeout"), { name: "AbortError" })), cfg.requestTimeoutMs);
        try {
          const incomingHeaders = init.headers && typeof init.headers === "object" ? init.headers : {};
          const hasUserAgent = Object.keys(incomingHeaders).some((key) => key.toLowerCase() === "user-agent");
          const headers = hasUserAgent
            ? incomingHeaders
            : { ...incomingHeaders, "User-Agent": COMMUNITY_BOARD_ACQUISITION_USER_AGENT };
          response = await Promise.race([
            fetchImpl(currentUrl, { ...init, headers, signal: controller.signal, redirect: "manual" }),
            new Promise((_, reject) => { rejectTimeout = reject; }),
          ]);
        }
        finally { clearTimeout(timer); clearTimeout(timeout); }
        const status = Number(response?.status || 0);
        if ([301, 302, 303, 307, 308].includes(status)) {
          if (++redirects > cfg.maxRedirects) throw new Error("redirect_limit_exceeded");
          const location = response.headers?.get?.("location") || response.headers?.location;
          if (!location) throw new Error("redirect_location_missing"); currentUrl = new URL(location, currentUrl).href; continue;
        }
        if ([408, 425, 429, 500, 502, 503, 504].includes(status) && retries < cfg.maxRetries) {
          retries += 1; const retryAfter = Number(response.headers?.get?.("retry-after"));
          await wait(Number.isFinite(retryAfter) ? retryAfter * 1000 : Math.min(1000 * 2 ** retries, 8000)); continue;
        }
        if (status === 304) throw new Error("not_modified_without_verified_cache");
        bytes = await byteReader(response, Math.min(cfg.maxBytes - totalBytes, context.maxBytes || cfg.maxBytes));
        totalBytes += bytes.length; if (totalBytes > cfg.maxBytes) throw new Error("whole_run_byte_limit_exceeded");
        const contentType = response.headers?.get?.("content-type") || null;
        const text = /text|json|html|javascript/i.test(contentType || "") ? new TextDecoder().decode(bytes) : "";
        const refusal = refusalReason(text, contentType);
        if (refusal) throw new Error(refusal);
        if (init._expectedJson) { try { JSON.parse(text); } catch { throw new Error("malformed_json"); } }
        if (status < 200 || status >= 300) throw new Error(`http_${status || "error"}`);
        outcome = "ok"; break;
      }
    } catch (error) { reason = error?.name === "AbortError" ? "timeout" : String(error?.message || "fetch_error"); }
    // determinism-lint: allow clock receipt records the observed completion time
    const retrievedAt = new Date().toISOString();
    // determinism-lint: allow clock receipt records measured network latency
    const latencyMs = Date.now() - startedAt;
    const receipt = await buildAcquisitionRequestReceipt({ requestId, parentRequestId, url: currentUrl, requestedAt,
      retrievedAt, status: response?.status, bytes, latencyMs,
      parserVersion: cfg.parserVersion, outcome, reason, retries });
    graph.push(receipt);
    if (outcome !== "ok") return { ok: false, status: response?.status || 0, headers: response?.headers, bytes: null, requestId,
      arrayBuffer: async () => new ArrayBuffer(0), text: async () => "", receipt };
    return { ok: true, status: response.status, headers: response.headers, bytes, requestId,
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      text: async () => new TextDecoder().decode(bytes), receipt };
  };
  // determinism-lint: allow clock stats report measured acquisition duration
  request.graph = graph; request.stats = () => ({ requests: requestCount, bytes: totalBytes, elapsed_ms: Date.now() - started });
  request.parentRequestId = null;
  return request;
}

const ADAPTER_ALIASES = Object.freeze({
  html_document_index_v1: "html_pdf_v1",
  google_calendar: "google_calendar_v1",
  pdf_calendar: "pdf_calendar_v1",
  airtable: "airtable_v1",
  video: "video_record_v1",
});

const clean = (value, max = 500) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const iso = (value) => {
  const match = clean(value, 80).match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (!match) return null;
  const date = `${match[1]}-${String(match[2]).padStart(2, "0")}-${String(match[3]).padStart(2, "0")}`;
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) ? null : date;
};

const monthDate = (value) => {
  const text = clean(value, 300);
  const match = text.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),?\s+(20\d{2})\b/i);
  if (!match) return null;
  const month = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"].indexOf(match[1].toLowerCase()) + 1;
  return iso(`${match[3]}-${month}-${match[2]}`);
};

function dateFromText(value) {
  return iso(value) || monthDate(value) || yearMonth(value);
}

function yearMonth(value) {
  const text = clean(value, 300);
  const named = text.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(20\d{2})\b/i);
  if (named) {
    const month = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"].indexOf(named[1].toLowerCase()) + 1;
    return `${named[2]}-${String(month).padStart(2, "0")}`;
  }
  const numeric = text.match(/\b(20\d{2})[-/.](\d{1,2})(?:\b|[^\d])/);
  return numeric ? `${numeric[1]}-${String(numeric[2]).padStart(2, "0")}` : null;
}

function decode(value) {
  return clean(String(value ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&ndash;/gi, "–")
    .replace(/&mdash;/gi, "—")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code))));
}

function safeUrl(value, base = null) {
  try {
    const url = new URL(String(value || ""), base || undefined);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

async function sha256Hex(bytes) {
  if (!globalThis.crypto?.subtle) return null;
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

function plain(value, max = 4_000) {
  return decode(decode(value)).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function documentRole(label, url) {
  const text = `${label || ""} ${url || ""}`.toLowerCase();
  if (/minutes?|memorandum of meeting|meeting record/.test(text)) return "minutes";
  if (/agenda/.test(text)) return "agenda";
  if (/recording|video|youtube|zoom/.test(text)) return "recording";
  if (/\.(?:pdf|docx?|rtf)(?:$|[?#])/.test(text)) return "materials";
  return null;
}

function eventPageParticipation(html, baseUrl) {
  const links = [];
  const anchor = /<a\b[^>]*\bhref\s*=\s*(["'])([^"']+)\1[^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of String(html || "").matchAll(anchor)) {
    const url = safeUrl(decode(match[2]), baseUrl);
    const label = plain(match[3], 160);
    if (!url || !label) continue;
    if (!/register|join|attend|participat|zoom|webinar|eventbrite/i.test(`${label} ${url}`)) continue;
    links.push({ label: /zoom|webinar|join/i.test(`${label} ${url}`) ? "Join online" : "Register to attend", url });
  }
  const unique = [...new Map(links.map((link) => [link.url, link])).values()];
  return {
    links: unique.slice(0, 4),
    remote_join_url: unique.find((link) => link.label === "Join online")?.url || null,
  };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function attribute(tag, name) {
  const pattern = new RegExp(`\\b${escapeRegExp(name)}\\s*=\\s*(["'])([^"']*)\\1`, "i");
  return tag.match(pattern)?.[2] ? decode(tag.match(pattern)[2]) : null;
}

function explicitUrl(source) {
  const value = clean(source?.url || source?.source_url, 2_000);
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function adapterId(source) {
  const requested = clean(source?.adapter || source?.adapter_id || source?.adapter_kind, 80);
  if (requested) return ADAPTER_ALIASES[requested] || requested;
  const role = clean(source?.role || source?.source_role || source?.source_type, 80).toLowerCase();
  const publisherKind = clean(source?.publisher_kind, 80).toLowerCase();
  const url = explicitUrl(source);
  if (["committees", "roster", "bylaws"].includes(role) && url) return "html_pdf_v1";
  if (role === "upcoming_meetings" && publisherKind === "nyc_official"
    && clean(source?.format, 200).toLowerCase() === "explicit board calendar"
    && /^https:\/\/www\d?\.nyc\.gov\/site\/.+\.page(?:$|[?#])/i.test(url || "")) {
    return "nyc_official_calendar_v1";
  }
  const format = clean(source?.format, 200).toLowerCase();
  if (/airtable/.test(format)) return "airtable_v1";
  if (/ical|i-calendar|google calendar/.test(format)) return "google_calendar_v1";
  if (/video|archive link/.test(format)) return "video_record_v1";
  if (/html|pdf|docx?|calendar|agenda|minutes|archive/.test(format)) return "html_pdf_v1";
  return null;
}

export function communityBoardSourceAdapterId(source = {}) {
  return adapterId(source);
}

export function communityBoardSourceRole(source = {}) {
  const role = clean(source?.role || source?.source_role || source?.source_type, 80).toLowerCase();
  return COMMUNITY_BOARD_SOURCE_ROLES.includes(role) ? role : null;
}

export function sourceAdapterContract(source = {}) {
  const id = adapterId(source);
  return id ? COMMUNITY_BOARD_SOURCE_ADAPTER_CONTRACTS[id] || null : null;
}

export function normalizeObservedReceipt(receipt = {}, source = {}, fallback = {}) {
  const observedAt = clean(receipt.observed_at || receipt.observedOn || fallback.observed_at || fallback.observedAt, 80) || null;
  const status = clean(receipt.status || receipt.fetchability || fallback.status, 40).toLowerCase() || "unknown";
  const normalized = {
    schema: COMMUNITY_BOARD_SOURCE_RECEIPT_SCHEMA,
    source_url: explicitUrl(source),
    observed_at: observedAt,
    status: ["ok", "observed", "machine_fetchable", "verified"].includes(status) ? "ok" : "unknown",
    fetch_status: clean(receipt.fetch_status || receipt.http_status || fallback.fetch_status, 40) || null,
    content_type: clean(receipt.content_type || fallback.content_type, 120) || null,
    content_length: Number.isFinite(Number(receipt.content_length || fallback.content_length))
      ? Number(receipt.content_length || fallback.content_length)
      : null,
    parser: clean(receipt.parser || fallback.parser || adapterId(source), 80) || null,
    reason: clean(receipt.reason || fallback.reason, 240) || null,
  };
  const contentSha256 = clean(receipt.content_sha256 || fallback.content_sha256, 80);
  if (contentSha256) normalized.content_sha256 = contentSha256;
  return normalized;
}

function bodyEvidence(source, value = null) {
  const bodyId = clean(value || source?.body_id || source?.board_id, 100) || null;
  return bodyId ? { board_id: bodyId, basis: value ? "publisher_record" : "explicit_source_descriptor" } : null;
}

function publisherIds(fields = {}) {
  const values = [
    fields.publisher_identifier,
    fields.publisher_event_id,
    fields.event_id,
    fields.document_id,
    fields.video_id,
    ...(Array.isArray(fields.publisher_matter_ids) ? fields.publisher_matter_ids : []),
    ...(Array.isArray(fields.matter_ids) ? fields.matter_ids : []),
  ];
  return [...new Set(values.map((value) => clean(value, 240)).filter(Boolean))];
}

function record(source, fields = {}, receipt = {}) {
  const sourceUrl = explicitUrl(source);
  const recordId = clean(fields.record_id || fields.source_record_id || fields.event_id || fields.document_id || fields.video_id, 240) || null;
  const kind = clean(fields.record_kind || fields.kind, 40) || "document";
  const date = dateFromText(fields.date || fields.meeting_date || fields.start_at || fields.published_at || "");
  const bodyId = clean(fields.board_id || fields.body_id || source?.board_id || source?.body_id, 100) || null;
  const publisherMatterIds = [...new Set([
    ...(Array.isArray(fields.publisher_matter_ids) ? fields.publisher_matter_ids : []),
    ...(Array.isArray(fields.matter_ids) ? fields.matter_ids : []),
  ].map((value) => clean(value, 240)).filter(Boolean))];
  const ids = publisherIds({ ...fields, record_id: recordId, publisher_matter_ids: publisherMatterIds });
  const normalizedReceipt = normalizeObservedReceipt(receipt, source, { parser: adapterId(source) });
  const normalized = {
    schema: COMMUNITY_BOARD_SOURCE_RECORD_SCHEMA,
    source_url: sourceUrl,
    board_id: bodyId,
    body_id: bodyId,
    body: clean(fields.body || fields.body_name || source?.body_name || bodyId, 240) || null,
    body_name: clean(fields.body_name || source?.body_name, 240) || null,
    body_evidence: fields.body_evidence || bodyEvidence(source, fields.board_id || fields.body_id),
    record_kind: kind,
    record_id: recordId,
    source_record_id: recordId,
    event_id: kind === "event" ? recordId : clean(fields.event_id, 240) || null,
    document_id: kind === "document" ? recordId : clean(fields.document_id, 240) || null,
    video_id: kind === "video" ? recordId : clean(fields.video_id, 240) || null,
    date,
    meeting_date: date,
    start_at: clean(fields.start_at, 80) || null,
    category: clean(fields.category || fields.type || fields.role, 120) || null,
    title: clean(fields.title || fields.summary || fields.name, 500) || null,
    address: clean(fields.address || fields.location, 500) || null,
    format: clean(fields.format || source?.format || kind, 80) || kind,
    publisher_identifier: ids[0] || null,
    publisher_identifiers: ids,
    publisher_matter_ids: publisherMatterIds,
    record_url: clean(fields.record_url || fields.document_url || fields.video_url || fields.url, 2_000) || null,
    observed_receipt: normalizedReceipt,
    ...(fields.source_entry_evidence ? { source_entry_evidence: fields.source_entry_evidence } : {}),
  };
  const endAt = clean(fields.end_at, 80);
  const venueName = clean(fields.venue_name || fields.location_name, 300);
  const description = plain(fields.description, 4_000);
  const rawCommittee = fields.committee && typeof fields.committee === "object" && !Array.isArray(fields.committee)
    ? fields.committee
    : (fields.committee_name || fields.publisher_committee_name || fields.committee_id
      || fields.publisher_committee_identifier || fields.publisher_committee_id
      || fields.committee_publisher_identifier || fields.committee_publisher_id
      ? {
        name: fields.committee_name || fields.publisher_committee_name || fields.committee,
        publisher_identifier: fields.committee_id || fields.publisher_committee_identifier || fields.publisher_committee_id
          || fields.committee_publisher_identifier || fields.committee_publisher_id,
      }
      : null);
  const explicitCommitteeName = clean(
    rawCommittee?.name || rawCommittee?.publisher_name || rawCommittee?.label || rawCommittee?.title || fields.convening_body_label,
    300,
  ) || (clean(fields.committee, 300) || null);
  const explicitCommitteeIdentifier = clean(
    rawCommittee?.publisher_identifier
      || rawCommittee?.publisher_id
      || rawCommittee?.committee_identifier
      || rawCommittee?.committee_id
      || fields.convening_body_publisher_identifier
      || fields.publisher_committee_identifier
      || fields.publisher_committee_id
      || fields.committee_publisher_identifier
      || fields.committee_publisher_id,
    240,
  ) || null;
  const committee = explicitCommitteeName
    ? {
      name: explicitCommitteeName,
      url: safeUrl(rawCommittee?.url || rawCommittee?.href, sourceUrl),
      ...(explicitCommitteeIdentifier ? { publisher_identifier: explicitCommitteeIdentifier } : {}),
    }
    : null;
  const committeeMatch = matchCommunityBoardCommittee({
    board_id: bodyId,
    body_id: bodyId,
    committee: rawCommittee || (explicitCommitteeName ? { name: explicitCommitteeName } : null),
    convening_body_label: fields.convening_body_label,
    convening_body_publisher_identifier: fields.convening_body_publisher_identifier,
    // A title can resolve only through an exact reviewed board-local alias.
    // It is never searched as a substring or against another board.
    title: rawCommittee || fields.convening_body_label ? null : fields.title,
  }, source.committee_registry || {});
  if (endAt) normalized.end_at = endAt;
  if (venueName) normalized.venue_name = venueName;
  if (clean(fields.mode, 40)) normalized.mode = clean(fields.mode, 40);
  if (fields.location_components && typeof fields.location_components === "object") {
    normalized.location_components = {
      street_address: clean(fields.location_components.street_address, 300) || null,
      address_locality: clean(fields.location_components.address_locality, 120) || null,
      address_region: clean(fields.location_components.address_region, 40) || null,
      postal_code: clean(fields.location_components.postal_code, 20) || null,
      address_borough: clean(fields.location_components.address_borough, 40) || null,
    };
  }
  if (clean(fields.location_wrapper, 500)) {
    normalized.location_wrapper = clean(fields.location_wrapper, 500);
  }
  if (description) normalized.description = description;
  if (committee?.name) normalized.committee = committee;
  if (committee?.name || committeeMatch.status === "matched") {
    normalized.convening_body_label = committeeMatch.status === "matched"
      ? committeeMatch.publisher_name
      : committee.name;
  }
  if (explicitCommitteeIdentifier) normalized.convening_body_publisher_identifier = explicitCommitteeIdentifier;
  if (committeeMatch.status === "matched") {
    normalized.convening_body_id = committeeMatch.id;
    normalized.convening_body_match = {
      status: committeeMatch.status,
      method: committeeMatch.match_method,
      board_id: committeeMatch.board_id,
      committee_id: committeeMatch.committee_id,
      source_url: committeeMatch.source_url,
    };
  } else if (committee?.name || explicitCommitteeIdentifier) {
    normalized.convening_body_match = {
      status: committeeMatch.status,
      reason: committeeMatch.reason,
      board_id: committeeMatch.board_id,
    };
  }
  if (fields.participation && typeof fields.participation === "object") normalized.participation = fields.participation;
  if (fields.organizer && typeof fields.organizer === "object") normalized.organizer = fields.organizer;
  const publisherEventId = clean(fields.publisher_event_id || fields.event_id, 240) || null;
  const meetingKey = clean(fields.meeting_key || fields.meeting_id || fields.canonical_meeting_id, 2_000) || null;
  if (publisherEventId) normalized.publisher_event_id = publisherEventId;
  if (meetingKey) normalized.meeting_key = meetingKey;
  return normalized;
}

function htmlRecords(html, source, receipt = {}) {
  const sourceUrl = explicitUrl(source);
  if (!sourceUrl || !clean(source?.board_id || source?.body_id, 100)) return [];
  const found = [];
  const anchor = /<a\b[^>]*\bhref\s*=\s*(["'])([^"']+)\1[^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of String(html || "").matchAll(anchor)) {
    const tag = match[0];
    let url;
    try { url = new URL(decode(match[2]), sourceUrl); } catch { continue; }
    if (url.protocol !== "https:") continue;
    const title = decode(match[3]);
    const format = (url.pathname.match(/\.([a-z0-9]+)$/i)?.[1] || clean(attribute(tag, "data-format"), 20) || "html").toLowerCase();
    if (!["html", "pdf", "doc", "docx"].includes(format)) continue;
    const explicitRecordId = attribute(tag, "data-record-id") || attribute(tag, "data-document-id") || attribute(tag, "data-event-id");
    const meetingKey = attribute(tag, "data-meeting-id") || attribute(tag, "data-meeting-key");
    const bodyId = attribute(tag, "data-board-id") || attribute(tag, "data-body-id");
    const date = dateFromText(attribute(tag, "data-date") || attribute(tag, "datetime") || `${title} ${url.pathname}`);
    if (!date) continue;
    const role = clean(attribute(tag, "data-category") || attribute(tag, "data-role") || source.role, 120) || null;
    const recordKind = role === "upcoming_meetings" || role === "calendar" ? "event" : "document";
    // A linked document URL is an explicit publisher document identity. It is
    // safe for minutes/documents, but never becomes an event identity.
    const recordId = explicitRecordId || (recordKind === "document" ? url.href : null);
    found.push(record(source, {
      record_kind: recordKind,
      record_id: recordId,
      publisher_identifier: explicitRecordId ? null : (recordKind === "document" ? url.href : null),
      meeting_key: meetingKey,
      board_id: bodyId || source.board_id || source.body_id,
      body_evidence: bodyId ? { board_id: bodyId, basis: "publisher_record" } : bodyEvidence(source),
      date,
      category: role,
      title,
      format,
      record_url: url.href,
      committee: attribute(tag, "data-committee") || attribute(tag, "data-convening-body") || null,
    }, receipt));
  }
  return found;
}

function htmlDocumentRecords(html, source, receipt = {}) {
  const sourceUrl = explicitUrl(source);
  const meetingKey = clean(source.meeting_key || source.meeting_id || source.event_id, 2_000) || null;
  const meetingDate = dateFromText(source.meeting_date || source.date || "");
  if (!sourceUrl || !meetingKey) return [];
  const found = [];
  const anchor = /<a\b[^>]*\bhref\s*=\s*(["'])([^"']+)\1[^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of String(html || "").matchAll(anchor)) {
    const url = safeUrl(decode(match[2]), sourceUrl);
    const label = plain(match[3], 300);
    const role = documentRole(label, url);
    if (!url || !role || !/\.(?:pdf|docx?|rtf)(?:$|[?#])/i.test(url)) continue;
    found.push(record(source, {
      record_kind: "document",
      record_id: url,
      document_id: url,
      meeting_key: meetingKey,
      board_id: source.board_id || source.body_id,
      date: meetingDate,
      category: role,
      title: label || role,
      format: url.match(/\.([a-z0-9]+)(?:$|[?#])/i)?.[1] || "document",
      record_url: url,
    }, receipt));
  }
  return found;
}

/**
 * Collect bounded agenda/description subject places for one HTML event page.
 * Scans the event description and agenda body only — never footer, nav, or
 * neighboring-event chrome — so incidental contact addresses stay non-subjects.
 */
function agendaSubjectPlacesForHtmlEvent(html, description, structuredAddress = null, options = {}) {
  const venueStreet = structuredAddress?.street_address || null;
  const context = {
    venue_address: venueStreet,
    address_locality: structuredAddress?.address_locality || null,
    address_region: structuredAddress?.address_region || null,
    postal_code: structuredAddress?.postal_code || null,
    address_borough: structuredAddress?.address_borough || null,
    borough_context: structuredAddress?.address_locality || structuredAddress?.address_borough || null,
  };
  const found = [];
  const seen = new Set();
  const pushAll = (text, sourceField) => {
    for (const place of extractAgendaSubjectPlaces(text, { ...context, source_field: sourceField })) {
      const key = String(place.address || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      found.push(place);
    }
  };
  pushAll(description, "description");

  // Agenda / body regions only. Strip site footer, tribe footer, and nav chrome.
  const rawHtml = String(html || "");
  const withoutChrome = rawHtml
    .replace(/<footer\b[\s\S]*?<\/footer>/gi, " ")
    .replace(/<div\b[^>]*\bid\s*=\s*["']tribe-events-footer["'][^>]*>[\s\S]*$/i, " ")
    .replace(/<nav\b[\s\S]*?<\/nav>/gi, " ")
    .replace(/<header\b[\s\S]*?<\/header>/gi, " ");
  const agendaChunks = [];
  const descriptionHtml = withoutChrome.match(/<div\b[^>]*\btribe-events-single-event-description\b[^>]*>([\s\S]*?)(?:<\/div>\s*<\/div>|<\/div>)/i)?.[1] || "";
  if (descriptionHtml) agendaChunks.push(plain(descriptionHtml, 4_000));
  for (const match of withoutChrome.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
    const line = plain(match[1], 500);
    if (/\b(?:application|hearing)\b/i.test(line)) agendaChunks.push(line);
  }
  // FAQ / accordion agenda payload when present on the detail page.
  for (const match of withoutChrome.matchAll(/"name"\s*:\s*"Agenda"[\s\S]{0,40}?"text"\s*:\s*"((?:\\.|[^"\\])*)"/gi)) {
    const decoded = decode(match[1].replace(/\\"/g, '"').replace(/\\n/g, " ").replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16))));
    agendaChunks.push(plain(decoded, 4_000));
  }
  for (const chunk of agendaChunks) pushAll(chunk, options.agenda_source_field || "agenda_body");
  return found;
}

function jsonLdEvents(html, source, receipt = {}) {
  const found = [];
  const scripts = /<script\b[^>]*type\s*=\s*(["'])application\/ld\+json\1[^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of String(html || "").matchAll(scripts)) {
    let payload;
    try { payload = JSON.parse(match[2].trim()); } catch { continue; }
    const entries = Array.isArray(payload) ? payload : [payload];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const types = Array.isArray(entry["@type"]) ? entry["@type"] : [entry["@type"]];
      if (!types.some((type) => String(type || "").toLowerCase() === "event")) continue;
      const recordUrl = explicitUrl({ url: entry.url || entry["@id"] });
      const publisherIdentifier = clean(
        typeof entry.identifier === "object" ? entry.identifier.value || entry.identifier.name : entry.identifier,
        240,
      ) || recordUrl;
      const location = entry.location && typeof entry.location === "object" ? entry.location : {};
      const structuredAddress = location.address && typeof location.address === "object"
        ? {
          street_address: decode(location.address.streetAddress),
          address_locality: decode(location.address.addressLocality),
          address_region: decode(location.address.addressRegion),
          postal_code: decode(location.address.postalCode),
        }
        : null;
      const address = structuredAddress
        ? [structuredAddress.street_address, structuredAddress.address_locality, structuredAddress.address_region, structuredAddress.postal_code]
          .filter(Boolean).join(", ")
        : location.address;
      const date = dateFromText(entry.startDate || entry.start_date || "");
      if (!recordUrl || !publisherIdentifier || !date) continue;
      const rawDescription = decode(String(entry.description || ""));
      const pageDescription = source.event_detail
        ? String(html || "").match(/<div\b[^>]*\btribe-events-single-event-description\b[^>]*>([\s\S]*?)(?:<\/div>\s*<\/div>|<\/div>)/i)?.[1] || ""
        : "";
      const description = plain(pageDescription || rawDescription, 4_000);
      const describedUrls = [...rawDescription.matchAll(/https:\/\/[^\s<>"]+/gi)].map((match) => match[0].replace(/[),.;]+$/, ""));
      const participationUrls = [...new Set([recordUrl, ...describedUrls])];
      const pageParticipation = source.event_detail ? eventPageParticipation(html, recordUrl) : { links: [], remote_join_url: null };
      const remoteJoinUrl = pageParticipation.remote_join_url
        || participationUrls.find((url) => /zoom|webex|teams|meet\.google|webinar/i.test(url)) || null;
      const venueName = decode(location.name);
      const attendance = resolveAttendanceMeaning({
        mode: remoteJoinUrl ? "hybrid" : null,
        address: decode(address),
        venue_name: venueName,
        description,
        components: structuredAddress,
      });
      const mode = attendance === ATTENDANCE_MEANING.HYBRID
        ? "hybrid"
        : attendance === ATTENDANCE_MEANING.REMOTE
          ? "virtual"
          : attendance === ATTENDANCE_MEANING.IN_PERSON
            ? "in-person"
            : attendance === ATTENDANCE_MEANING.UNRESOLVED_CONFLICT
              ? "not-stated"
              : (structuredAddress?.street_address || address ? "in-person" : "not-stated");
      const agendaSubjectPlaces = agendaSubjectPlacesForHtmlEvent(
        html,
        description,
        structuredAddress,
        { agenda_source_field: source.event_detail ? "agenda_body" : "description" },
      );
      found.push(record(source, {
        record_kind: "event",
        record_id: publisherIdentifier,
        event_id: publisherIdentifier,
        board_id: source.board_id || source.body_id,
        body_evidence: bodyEvidence(source),
        date,
        start_at: entry.startDate,
        end_at: entry.endDate || entry.end_date,
        mode,
        category: source.role || "upcoming_meetings",
        title: decode(entry.name || entry.headline),
        committee: entry.committee || entry.conveningBody || null,
        address: decode(address),
        venue_name: venueName,
        ...(structuredAddress ? { location_components: structuredAddress } : {}),
        description,
        ...(agendaSubjectPlaces.length ? { agenda_subject_places: agendaSubjectPlaces } : {}),
        organizer: entry.organizer,
        participation: {
          links: [...pageParticipation.links, ...participationUrls.slice(0, 4).map((url) => ({ label: /zoom|webex|teams|meet\.google|webinar/i.test(url) ? "Join online" : "Meeting information", url }))]
            .filter((link, index, all) => all.findIndex((candidate) => candidate.url === link.url) === index)
            .slice(0, 4),
          remote_join_url: remoteJoinUrl,
          emails: [location.email, entry.organizer?.email].filter(Boolean),
          phones: [location.telephone, entry.organizer?.telephone].filter(Boolean),
          source_url: recordUrl,
        },
        format: "html",
        publisher_identifier: publisherIdentifier,
        meeting_key: entry.meetingId || entry.meeting_id || entry.meetingKey || entry.meeting_key,
        record_url: recordUrl,
      }, receipt));
    }
  }
  return found;
}

export function parseHtmlPdfSource(html, source = {}, options = {}) {
  const descriptor = { ...source, adapter: adapterId(source) || "html_pdf_v1", committee_registry: options.committeeRegistry || source.committee_registry };
  const receipt = normalizeObservedReceipt(options.receipt || source.observed_receipt || {}, descriptor, { parser: "html_pdf_v1", observed_at: options.observedAt });
  const records = [
    ...jsonLdEvents(html, descriptor, receipt),
    ...(descriptor.event_detail ? htmlDocumentRecords(html, descriptor, receipt) : []),
    ...htmlRecords(html, descriptor, receipt),
  ];
  const seen = new Set();
  return records.filter((row) => row.record_id && row.date).filter((row) => {
    const key = `${row.record_kind}:${row.record_id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function explicitCalendarDate(value, pageYear) {
  const withYear = monthDate(value);
  if (withYear) return withYear;
  const match = clean(value, 500).match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})\b/i);
  if (!match || !/^20\d{2}$/.test(String(pageYear || ""))) return null;
  const month = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"].indexOf(match[1].toLowerCase()) + 1;
  return iso(`${pageYear}-${month}-${match[2]}`);
}

function calendarStartAt(date, value) {
  const time = clean(value, 500).match(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)\b/i);
  if (!date || !time) return null;
  let hour = Number(time[1]);
  const minute = Number(time[2] || 0);
  const meridiem = time[3].replace(/\./g, "").toLowerCase();
  if (hour < 1 || hour > 12 || minute > 59) return null;
  if (meridiem === "pm" && hour !== 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  const zone = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    timeZoneName: "longOffset",
    hour: "2-digit",
  }).formatToParts(new Date(`${date}T12:00:00Z`)).find((part) => part.type === "timeZoneName")?.value;
  const offset = String(zone || "").match(/^GMT([+-]\d{2}:\d{2})$/)?.[1];
  return offset ? `${date}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00${offset}` : null;
}

function htmlLines(value) {
  return String(value || "").split(/<br\b[^>]*>/i).map((part) => plain(part, 800)).filter(Boolean);
}

function calendarVenue(lines = []) {
  const first = lines[0] || "";
  const afterSeparator = first.match(/\s--\s(.+)$/)?.[1];
  if (afterSeparator) {
    return isDateShapedVenueText(afterSeparator) ? null : clean(afterSeparator, 500);
  }
  const next = lines[1] || "";
  if (/^(?:limited seating|this is|members of|online|registration|by phone|you must)/i.test(next)) {
    return null;
  }
  const candidate = clean(next, 500);
  // A following calendar date is the next meeting day, never a street venue.
  return candidate && !isDateShapedVenueText(candidate) ? candidate : null;
}

function calendarRecordId(source, date, title) {
  const slug = clean(title, 300).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 120);
  const boardId = clean(source?.board_id || source?.body_id, 100);
  return boardId && date && slug ? `nyc-calendar:${boardId}:${date}:${slug}` : null;
}

function officialCalendarTitleFromProse(text) {
  const value = clean(text, 500);
  const stripped = value
    .replace(/\s+[–—-]\s+\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\b[\s\S]*$/i, "")
    .replace(/\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+20\d{2}[\s\S]*$/i, "")
    .replace(/,?\s+\b\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)\s*$/i, "")
    .trim();
  return stripped || null;
}

const DATE_FIRST_CALENDAR_LINE = /^(?:(?:sun|mon|tue|wed|thu|fri|sat)\w*\.?[,]?\s+)?(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+20\d{2}\b/i;
const CALENDAR_CLOCK = /\b\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)\b/i;

function dateFirstCalendarBlock(fragment, pageYear) {
  const lines = htmlLines(fragment).slice(0, 12);
  const dateLine = lines[0] || "";
  if (!DATE_FIRST_CALENDAR_LINE.test(dateLine)) return null;
  const date = monthDate(dateLine) || explicitCalendarDate(dateLine, pageYear);
  const detail = lines[1] || "";
  const clock = detail.match(CALENDAR_CLOCK);
  if (!date || !clock) return null;
  const title = clean(detail.slice(0, clock.index).replace(/[,:–—-]+\s*$/, ""), 500);
  if (!title) return null;

  const afterClock = detail.slice(clock.index + clock[0].length)
    .replace(/^\s*[-–—,:]\s*/, "")
    .trim();
  const locationLines = [afterClock, ...lines.slice(2)]
    .map((line) => clean(line, 500))
    .filter(Boolean)
    .filter((line) => !/^location\s*:\s*$/i.test(line))
    .filter((line) => !/^(?:please request|please\s|registration\b|to participate\b|there are no scheduled\b)/i.test(line));
  const virtual = /\b(?:virtual|online|webex|zoom|video conference)\b/i.test(`${detail} ${locationLines.join(" ")}`);
  const address = virtual ? null : locationLines.join(", ") || null;
  return {
    title,
    logistics: `${dateLine} ${detail}`,
    lines,
    address,
    mode: virtual ? "virtual" : (address ? "in-person" : "not-stated"),
    bodyHtml: fragment,
  };
}

function modernCalendarBlocks(html, sourceUrl) {
  const blocks = [];
  const anchor = /<a\b[^>]*\bhref\s*=\s*(["'])([^"']+)\1[^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of String(html || "").matchAll(anchor)) {
    const tag = match[0];
    const url = safeUrl(attribute(tag, "href"), sourceUrl);
    const date = url?.match(/\/calendar\/(20\d{2}-\d{2}-\d{2})-[^/]+\/?$/i)?.[1] || null;
    const label = attribute(tag, "aria-label");
    if (!url || !date || !label) continue;
    const title = clean(label.split(/,\s*/, 1)[0], 500);
    const startAt = calendarStartAt(date, label);
    if (!title || !startAt) continue;
    blocks.push({
      title,
      logistics: label,
      lines: [],
      bodyHtml: match[3],
      date,
      start_at: startAt,
      record_url: url,
      source_entry_evidence: {
        locator: { type: "calendar_link", date, title },
        excerpt: clean(label, 1_000),
      },
    });
  }
  return blocks;
}

function officialCalendarBlocks(html, pageYear, sourceUrl) {
  const calendarHtml = String(html || "").match(/<div\b[^>]*\babout-description\b[^>]*>([\s\S]*?)<\/div>/i)?.[1]
    || String(html || "");
  const modernBlocks = modernCalendarBlocks(calendarHtml, sourceUrl);
  if (modernBlocks.length) return modernBlocks;
  const blocks = [];
  const headings = /<h3\b[^>]*>([\s\S]*?)<\/h3>([\s\S]*?)(?=<h3\b|$)/gi;
  for (const match of calendarHtml.matchAll(headings)) {
    const title = plain(match[1], 500);
    const paragraph = match[2].match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1] || "";
    const lines = htmlLines(paragraph);
    const logistics = lines[0] || "";
    blocks.push({
      title,
      logistics,
      lines,
      bodyHtml: match[2],
    });
  }
  if (blocks.some((block) => {
    const date = explicitCalendarDate(block.logistics, pageYear);
    return Boolean(block.title && date && calendarStartAt(date, block.logistics));
  })) {
    return blocks;
  }
  // CB15's NYC page publishes one meeting per date-first paragraph instead
  // of Schema.org events or h3 blocks. Keep this parser deliberately narrow:
  // the first line must be a complete publisher date, the second line must
  // carry a clock time and a non-empty publisher title, and only the first
  // twelve lines of that paragraph may contribute venue text. A malformed or
  // title-less residual is therefore not promoted into a guessed meeting.
  const dateFirstBlocks = [...calendarHtml.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .slice(0, 120)
    .map((match) => dateFirstCalendarBlock(match[1], pageYear))
    .filter(Boolean);
  if (dateFirstBlocks.length) return dateFirstBlocks;
  // Some NYC-hosted calendars publish one dated meeting in a paragraph
  // rather than an h3. Require a meeting word and a clock time so a
  // next-hearing sentence without publisher event identity stays out.
  const paragraphs = [...calendarHtml.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)];
  for (let index = 0; index < paragraphs.length; index += 1) {
    const text = plain(paragraphs[index][1], 500);
    if (!/\bmeetings?\b|\bhearings?\b|\bsessions?\b/i.test(text)) continue;
    const date = explicitCalendarDate(text, pageYear);
    if (!date || !calendarStartAt(date, text)) continue;
    const title = officialCalendarTitleFromProse(text);
    if (!title) continue;
    const following = paragraphs.slice(index, index + 4).map((row) => row[0]).join("");
    blocks.push({
      title,
      logistics: text,
      lines: htmlLines(paragraphs[index][1]),
      bodyHtml: following,
    });
  }
  // A small set of NYC board pages publishes the next meeting as an
  // explicit date in prose, without a clock time or event markup. Preserve
  // that publisher observation as a date-only event; do not infer a time.
  const prose = plain(calendarHtml, 4_000);
  const nextMeeting = prose.match(/\bnext scheduled\s+(.{0,100}?)\s+will be\s+((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+20\d{2})\b/i);
  if (nextMeeting) {
    const date = explicitCalendarDate(nextMeeting[2], pageYear);
    const title = officialCalendarTitleFromProse(nextMeeting[1]) || "Community Board Meeting";
    const venue = prose.match(/\bheld at:\s*(.+?)(?:\s+Parking is available|\s+There are no scheduled|$)/i)?.[1] || null;
    if (date) blocks.push({
      title,
      logistics: nextMeeting[2],
      lines: venue ? [venue] : [],
      bodyHtml: "",
      date_only: true,
    });
  }
  return blocks;
}

export function parseNycOfficialCalendarSource(html, source = {}, options = {}) {
  const descriptor = { ...source, adapter: "nyc_official_calendar_v1", committee_registry: options.committeeRegistry || source.committee_registry };
  const sourceUrl = explicitUrl(descriptor);
  const receipt = normalizeObservedReceipt(options.receipt || source.observed_receipt || {}, descriptor, {
    parser: "nyc_official_calendar_v1",
    observed_at: options.observedAt,
  });
  if (!sourceUrl || !clean(descriptor.board_id || descriptor.body_id, 100)) return [];
  const pageYear = String(html || "").match(/Calendar\s+of\s+Meetings[\s\S]{0,120}?\b(20\d{2})\b/i)?.[1] || null;
  const found = [...jsonLdEvents(html, descriptor, receipt)];
  for (const block of officialCalendarBlocks(html, pageYear, sourceUrl)) {
    const date = block.date || explicitCalendarDate(block.logistics, pageYear);
    const startAt = block.start_at || calendarStartAt(date, block.logistics);
    const recordId = calendarRecordId(descriptor, date, block.title);
    if (!block.title || !date || (!startAt && !block.date_only) || !recordId) continue;
    const participation = eventPageParticipation(block.bodyHtml, sourceUrl);
    found.push(record(descriptor, {
      record_kind: "event",
      record_id: recordId,
      board_id: descriptor.board_id || descriptor.body_id,
      date,
      start_at: startAt,
      category: descriptor.role || descriptor.source_role || "upcoming_meetings",
      title: block.title,
      address: Object.hasOwn(block, "address") ? block.address : calendarVenue(block.lines),
      mode: participation.remote_join_url ? "hybrid" : (block.mode || "not-stated"),
      participation: { ...participation, emails: [], phones: [], source_url: sourceUrl },
      format: "html",
      record_url: block.record_url || sourceUrl,
      source_entry_evidence: block.source_entry_evidence || {
        locator: { type: "calendar_date_title", date, title: block.title },
        excerpt: clean(block.logistics, 1000),
      },
    }, receipt));
  }
  const occurrences = new Map();
  return found.filter((row) => row.record_id && row.date).map((row) => {
    const baseRecordId = row.record_id;
    const occurrence = (occurrences.get(`${row.record_kind}:${baseRecordId}`) || 0) + 1;
    occurrences.set(`${row.record_kind}:${baseRecordId}`, occurrence);
    if (occurrence === 1) {
      return row.publisher_identifier
        ? { ...row, publisher_identifier: null, publisher_identifiers: [] }
        : row;
    }
    const collisionId = `${baseRecordId}:collision-${occurrence}`;
    return {
      ...row,
      record_id: collisionId,
      source_record_id: collisionId,
      event_id: collisionId,
      publisher_identifier: null,
      publisher_identifiers: [],
      identity_collision: {
        base_record_id: baseRecordId,
        occurrence,
        state: "same_date_same_title",
      },
    };
  });
}

function unfoldIcs(value) {
  return String(value || "").replace(/\r?\n[ \t]/g, "");
}

function icsDateParts(value) {
  const raw = clean(value, 80).replace(/^.*:/, "");
  return raw.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?(Z)?$/);
}

function icsDate(value) {
  const match = icsDateParts(value);
  return match ? iso(`${match[1]}-${match[2]}-${match[3]}`) : null;
}

/** The New York day, clock and offset of a moment a calendar gives in UTC. */
function newYorkStartAt(utc) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", timeZoneName: "longOffset", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(utc)).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${parts.timeZoneName.replace("GMT", "")}`;
}

function icsStartAt(value) {
  const match = icsDateParts(value);
  if (!match || !match[4]) return null;
  const date = iso(`${match[1]}-${match[2]}-${match[3]}`);
  const clock = `${match[4]}:${match[5]}:${match[6]}`;
  if (match[7]) return date && newYorkStartAt(`${date}T${clock}Z`);
  const zone = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    timeZoneName: "longOffset",
    hour: "2-digit",
  }).formatToParts(new Date(`${date}T12:00:00Z`)).find((part) => part.type === "timeZoneName")?.value;
  const offset = String(zone || "").match(/^GMT([+-]\d{2}:\d{2})$/)?.[1];
  return offset ? `${date}T${clock}${offset}` : `${date}T${clock}`;
}

function icsValue(line) {
  const text = String(line || "");
  const colon = text.indexOf(":");
  return colon >= 0 ? decode(text.slice(colon + 1).replace(/\\n/g, "\n").replace(/\\,/g, ",")) : null;
}

function icsField(block, name) {
  const line = block.split(/\r?\n/).find((entry) => entry.toUpperCase().startsWith(`${name.toUpperCase()}:`) || entry.toUpperCase().startsWith(`${name.toUpperCase()};`));
  return line ? icsValue(line) : null;
}

function icsInstanceId(uid, date) {
  const id = clean(uid, 240);
  return id && date ? `${id}::${date}` : id || null;
}

function decodeHtmlEntities(value) {
  return String(value || "")
    .replace(/&#038;/g, "&")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function decodeBase64(value) {
  const raw = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  if (!raw) return null;
  const padded = raw + "=".repeat((4 - (raw.length % 4)) % 4);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(padded)) return null;
  try {
    const binary = typeof atob === "function"
      ? atob(padded)
      : Buffer.from(padded, "base64").toString("latin1");
    return binary || null;
  } catch {
    return null;
  }
}

function isGoogleCalendarId(value) {
  return /^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$/.test(clean(value, 300));
}

export function normalizeGoogleCalendarId(value) {
  const raw = clean(decodeHtmlEntities(value), 500);
  if (!raw) return null;
  let candidate = raw;
  try { candidate = decodeURIComponent(raw); } catch { candidate = raw; }
  if (isGoogleCalendarId(candidate)) return candidate;
  const decoded = decodeBase64(candidate);
  return isGoogleCalendarId(decoded) ? decoded : null;
}

export function googleCalendarPublicIcsUrl(calendarId) {
  const id = normalizeGoogleCalendarId(calendarId);
  return id ? `https://calendar.google.com/calendar/ical/${encodeURIComponent(id)}/public/basic.ics` : null;
}

export function googleCalendarIdsFromHtml(html) {
  const text = decodeHtmlEntities(html);
  const ids = new Set();
  const snippets = text.match(/https?:\/\/(?:www\.)?calendar\.google\.com\/[^"'<\s]+/gi) || [];
  for (const snippet of snippets) {
    let url;
    try { url = new URL(snippet); } catch { continue; }
    for (const key of ["src", "cid"]) {
      for (const value of url.searchParams.getAll(key)) {
        const id = normalizeGoogleCalendarId(value);
        if (id) ids.add(id);
      }
    }
    const ical = url.pathname.match(/\/calendar\/ical\/([^/]+)\/public\/basic\.ics/i);
    if (ical) {
      const id = normalizeGoogleCalendarId(decodeURIComponent(ical[1]));
      if (id) ids.add(id);
    }
  }
  return [...ids];
}

function looksLikeIcalendar(text, contentType) {
  return /BEGIN:VCALENDAR/i.test(String(text || "")) || /text\/calendar/i.test(String(contentType || ""));
}

function dedupeSourceRecords(records) {
  const seen = new Set();
  return records.filter((row) => {
    const key = `${row.record_kind}:${row.record_id}`;
    if (!row.record_id || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function upcomingCalendarFloor(source, options = {}) {
  const role = clean(source?.role || source?.source_role || source?.source_type, 80).toLowerCase();
  if (role !== "upcoming_meetings") return null;
  const asOf = dateFromText(options.observedAt || options.receipt?.observed_at || source?.observed_receipt?.observed_at);
  if (!asOf) return null;
  const floor = new Date(`${asOf}T00:00:00Z`);
  if (Number.isNaN(floor.getTime())) return null;
  floor.setUTCDate(floor.getUTCDate() - 90);
  return floor.toISOString().slice(0, 10);
}

/** Holidays boards mark on their calendars as whole days. */
const CALENDAR_HOLIDAY = /^(?:new year['’]?s (?:day|eve)|martin luther king|mlk day|presidents['’]? day|memorial day|juneteenth(?: (?:holiday|day))?$|independence day|labor day|columbus day|indigenous peoples|election day|veterans['’]? day|thanksgiving|black friday|christmas (?:day|eve))/i;

export function parseGoogleCalendarSource(ics, source = {}, options = {}) {
  const descriptor = { ...source, committee_registry: options.committeeRegistry || source.committee_registry };
  const receipt = normalizeObservedReceipt(options.receipt || source.observed_receipt || {}, descriptor, { parser: "google_calendar_v1", observed_at: options.observedAt });
  const floor = upcomingCalendarFloor(descriptor, { ...options, receipt });
  const seen = new Set();
  return unfoldIcs(ics).split(/BEGIN:VEVENT/i).slice(1).flatMap((chunk) => {
    const block = chunk.split(/END:VEVENT/i)[0];
    const uid = icsField(block, "UID");
    const startAt = icsStartAt(icsField(block, "DTSTART"));
    const publishedDate = icsDate(icsField(block, "DTSTART"));
    // The id keeps the date as the calendar gives it. The meeting is on the New York day.
    const instanceId = icsInstanceId(uid, publishedDate);
    const date = startAt?.slice(0, 10) || publishedDate;
    if (!uid || !date || !instanceId) return [];
    if (floor && date < floor) return [];
    if (!startAt && CALENDAR_HOLIDAY.test(icsField(block, "SUMMARY") || "")) return [];
    if (seen.has(instanceId)) return [];
    seen.add(instanceId);
    const bodyId = icsField(block, "X-BOARD-ID") || icsField(block, "X-BODY-ID") || source.board_id || source.body_id;
    const locationRaw = icsField(block, "LOCATION");
    const locationParsed = parseIcsLocationWrapper(locationRaw);
    const street = locationParsed?.components?.street_address || null;
    const attendance = resolveAttendanceMeaning({
      address: locationRaw,
      venue_name: locationParsed?.venue_name,
      description: icsField(block, "DESCRIPTION"),
    });
    const mode = attendance === ATTENDANCE_MEANING.HYBRID
      ? "hybrid"
      : attendance === ATTENDANCE_MEANING.REMOTE
        ? "virtual"
        : attendance === ATTENDANCE_MEANING.IN_PERSON
          ? "in-person"
          : "not-stated";
    return [record(descriptor, {
      record_kind: "event",
      record_id: instanceId,
      event_id: instanceId,
      board_id: bodyId,
      body_evidence: bodyId ? { board_id: bodyId, basis: icsField(block, "X-BOARD-ID") || icsField(block, "X-BODY-ID") ? "publisher_record" : "explicit_source_descriptor" } : null,
      date,
      start_at: startAt,
      category: icsField(block, "CATEGORIES"),
      title: icsField(block, "SUMMARY"),
      // Keep the full LOCATION string for repair; structured components ride
      // alongside so spatial resolution does not need a board borough guess.
      address: locationRaw,
      venue_name: locationParsed?.venue_name || null,
      location_wrapper: locationRaw,
      ...(locationParsed?.components ? { location_components: locationParsed.components } : {}),
      ...(street ? { address_street: street } : {}),
      mode,
      description: icsField(block, "DESCRIPTION"),
      committee: (() => {
        const name = icsField(block, "X-COMMITTEE") || icsField(block, "X-CONVENING-BODY");
        const publisherIdentifier = icsField(block, "X-COMMITTEE-ID") || icsField(block, "X-CONVENING-BODY-ID");
        return name || publisherIdentifier ? { name, publisher_identifier: publisherIdentifier } : null;
      })(),
      participation: {
        links: icsField(block, "URL") ? [{ label: "Meeting information", url: icsField(block, "URL") }] : [],
        remote_join_url: null,
        emails: [],
        phones: [],
        source_url: source.record_url || source.url || source.source_url,
      },
      format: "ics",
      publisher_identifier: instanceId,
      publisher_event_id: uid,
      record_url: source.record_url || source.url || source.source_url,
    }, receipt)];
  });
}

const PDF_MONTHS = Object.freeze([
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
]);
const PDF_WEEKDAYS = Object.freeze(["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]);
const PDF_MEETING_IDENTITY = /\b(?:full board|general board|public hearing|executive board|executive committee|board meeting)\b/i;
const PDF_TIME_QUALIFIER = /\b(?:usually|generally|typically|unless otherwise|if necessary)\b/i;
const PDF_NON_MEETING = /\b(?:office closed|labor day|columbus day|election day|veterans['’]? day|thanksgiving|yom kippur|rosh hashanah|nypd|precinct council|book exchange|pantry)\b/i;
const PDF_LOOSE_CAPITALS = /(?<=^|\s)(?!(?:AM|PM)\b)[A-Z]{1,3}(?=\s|$)/g;
const PDF_VENUE = /\d|\b(?:hall|center|centre|school|library|room|church|office|auditorium|zoom|online|virtual)\b/i;
const MAX_PDF_CALENDARS = 8;

function pdfNewYorkDate(value) {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return dateFromText(value);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(parsed);
}

function pdfUpcomingFloor(source, options = {}) {
  const role = clean(source?.role || source?.source_role || source?.source_type, 80).toLowerCase();
  if (role !== "upcoming_meetings") return null;
  return pdfNewYorkDate(options.observedAt || options.receipt?.observed_at || source?.observed_receipt?.observed_at || "");
}

function pdfMonthIndex(value) {
  const month = PDF_MONTHS.indexOf(clean(value, 40).toLowerCase());
  return month >= 0 ? month + 1 : null;
}

function pdfMonthYear(text) {
  const titled = String(text || "").match(/\b(?:tentative\s+)?(january|february|march|april|may|june|july|august|september|october|november|december)\s+(20\d{2})\s*(?:calendar)?\b/i)
    || String(text || "").match(/\b(20\d{2})\s+board meeting schedule\b/i);
  if (!titled) return null;
  if (titled[1] && /^20\d{2}$/.test(titled[1]) && !titled[2]) return { year: Number(titled[1]), month: null };
  const month = pdfMonthIndex(titled[1]);
  const year = Number(titled[2]);
  return month && year ? { month, year } : (year ? { month: null, year } : null);
}

function pdfMeetingTitle(value) {
  const text = clean(value, 400);
  if (!text || PDF_NON_MEETING.test(text)) return null;
  const match = text.match(PDF_MEETING_IDENTITY);
  if (!match) return null;
  const start = Math.max(0, text.toLowerCase().indexOf(match[0].toLowerCase()) - 24);
  const slice = text.slice(start, start + 160)
    .replace(/\bclick here\b/ig, " ")
    .replace(/\s+/g, " ")
    .trim();
  const named = slice.match(/\b((?:full board|general board|public hearing|executive board|executive committee|board meeting)(?:\s*(?:and|&)\s*(?:full board|public hearing))?)\b/i);
  const title = clean(named?.[1] || match[0], 160);
  return title || null;
}

function pdfRecordId(source, date, title) {
  const slug = clean(title, 300).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 120);
  const boardId = clean(source?.board_id || source?.body_id, 100);
  return boardId && date && slug ? `pdf-calendar:${boardId}:${date}:${slug}` : null;
}

function pdfCivilWeekday(date) {
  const match = String(date || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).getUTCDay();
}

function pdfIsoDate(year, month, day) {
  if (!year || !month || !day || day < 1 || day > 31) return null;
  return iso(`${year}-${month}-${day}`);
}

function decodePdfString(value) {
  return String(value || "")
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\([0-7]{1,3})/g, (_, oct) => String.fromCharCode(Number.parseInt(oct, 8)))
    .replace(/\\([()\\])/g, "$1");
}

export function extractPdfTextFromBytes(bytes) {
  const raw = bytes instanceof ArrayBuffer
    ? new Uint8Array(bytes)
    : bytes instanceof Uint8Array
      ? bytes
      : new TextEncoder().encode(String(bytes || ""));
  if (raw.length < 5) return "";
  const latin = new TextDecoder("latin1").decode(raw);
  if (!latin.startsWith("%PDF")) return "";
  const strings = [];
  for (const token of latin.matchAll(/\((?:\\.|[^\\)])*\)\s*Tj|\[(?:\s*\((?:\\.|[^\\)])*\)\s*-?\d*)+\]\s*TJ/g)) {
    for (const part of token[0].matchAll(/\((?:\\.|[^\\)])*\)/g)) {
      strings.push(decodePdfString(part[0].slice(1, -1)));
    }
  }
  return strings.join("\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function pdfCalendarLinksFromHtml(html, sourceUrl) {
  const found = [];
  const anchor = /<a\b[^>]*\bhref\s*=\s*(["'])([^"']+)\1[^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of String(html || "").matchAll(anchor)) {
    const url = safeUrl(decode(match[2]), sourceUrl);
    const label = plain(match[3], 200);
    if (!url || !/\.pdf(?:$|[?#])/i.test(url)) continue;
    const blob = `${label} ${url}`.toLowerCase();
    if (/\bminutes?\b|memorandum of meeting/.test(blob)) continue;
    const score = pdfCalendarLinkScore(blob);
    if (score <= 0) continue;
    found.push({ url, label, score });
  }
  return [...new Map(found.sort((left, right) => right.score - left.score || left.url.localeCompare(right.url)).map((row) => [row.url, row])).values()]
    .slice(0, MAX_PDF_CALENDARS);
}

function pdfCalendarLinkScore(blob) {
  const text = String(blob || "");
  if (/\bminutes?\b|memorandum of meeting/.test(text)) return -10;
  let score = 0;
  if (/calendar|schedule/.test(text)) score += 5;
  if (/agenda/.test(text)) score += 3;
  if (/full.?board|monthly|meeting/.test(text)) score += 2;
  const year = text.match(/\b(202[6-9]|203\d)\b/);
  if (year) score += 4;
  const month = PDF_MONTHS.findIndex((name) => new RegExp(`\\b${name}\\b`).test(text));
  if (month >= 0) score += month >= 7 ? 8 + month : 2 + month;
  if (!score && /\.pdf(?:$|[?#])/.test(text)) score = 1;
  return score;
}

function pdfWeekdayColumns(line) {
  const lower = String(line || "").toLowerCase();
  const cols = [];
  let cursor = 0;
  for (const name of PDF_WEEKDAYS) {
    const index = lower.indexOf(name, cursor);
    if (index < 0) return null;
    cols.push({ name, index, weekday: cols.length });
    cursor = index + name.length;
  }
  return cols.length === 7 ? cols : null;
}

function pdfColumnBounds(cols, width) {
  return cols.map((col, index) => {
    const start = index === 0 ? 0 : Math.floor((cols[index - 1].index + col.index) / 2);
    const end = index === cols.length - 1 ? Math.max(width, col.index + 12) : Math.floor((col.index + cols[index + 1].index) / 2);
    return { ...col, start, end };
  });
}

/**
 * Where each column after the first begins in one week. Day names are often
 * centered over cells that are set to the left, so a day number that stands
 * left of its name marks the column better than the space between two names.
 */
function pdfWeekEdges(dayCells, bounds) {
  return bounds.slice(1).map((col, index) => {
    const at = col.start + dayCells[index + 1].search(/\d/);
    return at > col.start && at < col.index ? at : col.start;
  });
}

/** The break between words nearest a column's edge, so a word stays in the column that holds most of it. */
function pdfWordBreak(line, edge) {
  if (!/\S/.test(line[edge - 1] || " ") || !/\S/.test(line[edge] || " ")) return edge;
  const start = line.slice(0, edge).search(/\S+$/);
  const end = edge + line.slice(edge).search(/\s|$/);
  return edge - start >= end - edge ? end : start;
}

function pdfDayNumberLine(cells) {
  const days = cells.filter((cell) => /^\s*(?:[1-9]|[12]\d|3[01])\s*$/.test(cell) || /^\s*(?:[1-9]|[12]\d|3[01])\b/.test(cell));
  const times = cells.filter((cell) => /\b\d{1,2}:\d{2}\b|\b\d{1,2}\s*[ap]\.?m\.?\b/i.test(cell));
  return days.length >= 3 && times.length === 0;
}

function pdfCellDay(cell) {
  const match = String(cell || "").match(/^\s*([1-9]|[12]\d|3[01])\b/);
  return match ? Number(match[1]) : null;
}

/**
 * A calendar cell, and whether the board stamped it canceled. A stamp set at a
 * slant comes out as loose capitals, a few to a line, from the last to the
 * first: "ED", "CEL", "C AN".
 */
function pdfCalendarCell(body) {
  let stamp = "";
  const rest = body.split(/\n/).map((line) => {
    const letters = line.match(PDF_LOOSE_CAPITALS) || [];
    stamp = letters.join("") + stamp;
    return line.replace(PDF_LOOSE_CAPITALS, " ");
  });
  const stamped = /CANCELL?ED/.test(stamp);
  return { body: stamped ? rest.join("\n") : body, canceled: stamped || /\bcancell?ed\b/i.test(body) };
}

function pdfGridMeetings(text, monthYear) {
  if (!monthYear?.month || !monthYear?.year) return [];
  const lines = String(text || "").split(/\n/);
  let bounds = null;
  let edges = null;
  const weeks = [];
  let current = null;
  const flush = () => {
    if (current) weeks.push(current);
    current = null;
  };
  for (const line of lines) {
    const cols = pdfWeekdayColumns(line);
    if (cols) {
      flush();
      edges = null;
      bounds = pdfColumnBounds(cols, Math.max(line.length, 120));
      continue;
    }
    if (!bounds) continue;
    const padded = line.padEnd(bounds[bounds.length - 1].end, " ");
    const cut = (edges) => {
      const cuts = edges.map((edge) => pdfWordBreak(padded, edge));
      return bounds.map((col, index) => padded.slice(index ? cuts[index - 1] : col.start, cuts[index] ?? col.end));
    };
    const plain = cut(bounds.slice(1).map((col) => col.start));
    const isDayLine = pdfDayNumberLine(plain);
    if (isDayLine) edges = pdfWeekEdges(plain, bounds);
    const cells = isDayLine ? plain : cut(edges || bounds.slice(1).map((col) => col.start));
    if (isDayLine) {
      flush();
      current = cells.map((cell, index) => ({ weekday: index, parts: [cell] }));
      continue;
    }
    if (current) current.forEach((column, index) => column.parts.push(cells[index]));
  }
  flush();
  const found = [];
  for (const week of weeks) {
    for (const column of week) {
      const { body, canceled } = pdfCalendarCell(column.parts.join("\n"));
      const day = pdfCellDay(column.parts[0]) || pdfCellDay(body);
      const date = pdfIsoDate(monthYear.year, monthYear.month, day);
      if (!date || pdfCivilWeekday(date) !== column.weekday) continue;
      const title = pdfMeetingTitle(body);
      const startAt = calendarStartAt(date, body);
      if (!title || !startAt || PDF_TIME_QUALIFIER.test(body)) continue;
      const venue = calendarVenue(body.split(/\n/).map((line) => clean(line, 200)).filter(Boolean));
      // The line under the day is often the rest of the meeting's name.
      found.push({ date, startAt, title, canceled, address: PDF_VENUE.test(venue || "") && !PDF_MEETING_IDENTITY.test(venue) ? venue : null });
    }
  }
  return found;
}

function pdfLinearMeetings(text, monthYear) {
  const lines = String(text || "").split(/\n/);
  const found = [];
  for (let index = 0; index < lines.length; index += 1) {
    const window = lines.slice(index, index + 8).join("\n");
    if (PDF_TIME_QUALIFIER.test(window)) continue;
    const date = monthDate(window) || (monthYear?.year ? explicitCalendarDate(window, String(monthYear.year)) : null);
    const title = pdfMeetingTitle(window);
    const startAt = calendarStartAt(date, window);
    if (!date || !title || !startAt) continue;
    found.push({
      date,
      startAt,
      title,
      address: calendarVenue(window.split(/\n/).map((line) => clean(line, 200)).filter(Boolean)),
    });
  }
  return found;
}

function looksLikePdfBytes(payload, contentType) {
  if (/application\/pdf/i.test(String(contentType || ""))) return true;
  const head = typeof payload === "string"
    ? payload.slice(0, 5)
    : new TextDecoder("latin1").decode((payload instanceof ArrayBuffer ? new Uint8Array(payload) : payload).slice(0, 5));
  return head === "%PDF-";
}

export function parsePdfCalendarSource(text, source = {}, options = {}) {
  const descriptor = { ...source, adapter: "pdf_calendar_v1", committee_registry: options.committeeRegistry || source.committee_registry };
  const sourceUrl = explicitUrl(descriptor);
  const receipt = normalizeObservedReceipt(options.receipt || source.observed_receipt || {}, descriptor, {
    parser: "pdf_calendar_v1",
    observed_at: options.observedAt,
  });
  if (!sourceUrl || !clean(descriptor.board_id || descriptor.body_id, 100) || !String(text || "").trim()) return [];
  const monthYear = pdfMonthYear(text);
  const floor = pdfUpcomingFloor(descriptor, { ...options, receipt });
  const candidates = [
    ...pdfLinearMeetings(text, monthYear),
    ...pdfGridMeetings(text, monthYear),
  ];
  const found = [];
  const seen = new Set();
  for (const candidate of candidates) {
    if (floor && candidate.date < floor) continue;
    const recordId = pdfRecordId(descriptor, candidate.date, candidate.title);
    if (!recordId || seen.has(recordId)) continue;
    seen.add(recordId);
    found.push(record(descriptor, {
      record_kind: "event",
      record_id: recordId,
      event_id: recordId,
      board_id: descriptor.board_id || descriptor.body_id,
      date: candidate.date,
      start_at: candidate.startAt,
      category: descriptor.role || descriptor.source_role || "upcoming_meetings",
      title: candidate.canceled ? `Canceled: ${candidate.title}` : candidate.title,
      address: candidate.address,
      format: "pdf",
      publisher_identifier: recordId,
      publisher_event_id: recordId,
      record_url: descriptor.record_url || sourceUrl,
    }, receipt));
  }
  return found;
}

function calendarExtract(value) {
  if (value && typeof value === "object" && typeof value.text === "string") {
    return {
      text: value.text,
      ocr_text: typeof value.ocr_text === "string" ? value.ocr_text : "",
      ocr_pages: Array.isArray(value.ocr_pages) ? value.ocr_pages : [],
    };
  }
  return { text: typeof value === "string" ? value : "", ocr_text: "", ocr_pages: [] };
}

const SCANNED_CALENDAR_NOTE = "This date was read from a scanned calendar. The official calendar governs.";

function calendarMeetingKey(record) {
  return `${record?.date || ""}|${String(record?.title || "").trim().toLowerCase()}`;
}

function markScannedCalendarMeetings(layerRecords, ocrRecords, { sourceUrl, ocrPages, textLayerEmpty }) {
  const seen = new Set(layerRecords.map(calendarMeetingKey));
  const marked = [];
  for (const record of ocrRecords) {
    if (seen.has(calendarMeetingKey(record))) continue;
    seen.add(calendarMeetingKey(record));
    marked.push({
      ...record,
      text_source: "ocr",
      ocr_pages: [...ocrPages],
      reminder_eligible: false,
      calendar_text_layer_empty: textLayerEmpty,
      scan_reading: {
        text_source: "ocr",
        ocr_pages: [...ocrPages],
        source_url: sourceUrl,
        note: SCANNED_CALENDAR_NOTE,
      },
    });
  }
  return [...layerRecords, ...marked];
}

async function harvestPdfCalendarRecords(payload, contentType, source, { fetchImpl, observedAt, receipt, limit, extractPdfText, committeeRegistry } = {}) {
  const extract = typeof extractPdfText === "function" ? extractPdfText : extractPdfTextFromBytes;
  const records = [];
  const ingest = async (bytes, recordUrl) => {
    const extracted = calendarExtract(await extract(bytes));
    const textLayerEmpty = !clean(extracted.text, 80);
    if (textLayerEmpty && !clean(extracted.ocr_text, 80)) return;
    const descriptor = { ...source, record_url: recordUrl };
    const options = { observedAt, receipt, committeeRegistry };
    const layer = textLayerEmpty ? [] : parsePdfCalendarSource(extracted.text, descriptor, options);
    const scanned = clean(extracted.ocr_text, 80)
      ? parsePdfCalendarSource(extracted.ocr_text, descriptor, options)
      : [];
    records.push(...markScannedCalendarMeetings(layer, scanned, {
      sourceUrl: recordUrl,
      ocrPages: extracted.ocr_pages,
      textLayerEmpty,
    }));
  };
  if (looksLikePdfBytes(payload, contentType)) {
    const bytes = typeof payload === "string" ? new TextEncoder().encode(payload) : payload;
    await ingest(bytes, source.record_url || source.url);
    return dedupeSourceRecords(records);
  }
  const html = typeof payload === "string" ? payload : new TextDecoder().decode(payload);
  for (const link of pdfCalendarLinksFromHtml(html, explicitUrl(source))) {
    if (typeof fetchImpl !== "function") continue;
    try {
      const response = await fetchImpl(link.url, { method: "GET", credentials: "omit", redirect: "follow" });
      if (!response?.ok) continue;
      const bytes = response.arrayBuffer ? await response.arrayBuffer() : new TextEncoder().encode(await response.text()).buffer;
      if (bytes.byteLength > (limit || 3_000_000)) continue;
      await ingest(bytes, link.url);
    } catch {
      continue;
    }
  }
  return dedupeSourceRecords(records);
}

function jsonInput(value) {
  if (typeof value === "string") {
    try { return JSON.parse(value); } catch { return null; }
  }
  return value && typeof value === "object" ? value : null;
}

const AIRTABLE_FIELD_ALIASES = Object.freeze({
  date: Object.freeze(["Date", "when", "Start", "Start Date", "Meeting Date"]),
  meeting_date: Object.freeze(["Date", "Meeting Date"]),
  title: Object.freeze(["Name", "Title", "Meeting", "Event"]),
  address: Object.freeze(["Location", "Address", "Venue"]),
  venue_name: Object.freeze(["Location", "Venue", "Venue Name"]),
  description: Object.freeze(["Description", "Notes"]),
  register_url: Object.freeze(["Register to Attend", "Registration", "Zoom", "URL"]),
});

function unescapeJsString(value) {
  return String(value || "").replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function airtableScalar(value) {
  if (value == null || value === "") return null;
  if (Array.isArray(value)) {
    const parts = value.map((entry) => airtableScalar(entry)).filter(Boolean);
    return parts.length ? parts.join(", ") : null;
  }
  if (typeof value === "object") {
    return airtableScalar(value.foreignRowDisplayName || value.filename || value.url || value.name || value.text);
  }
  return value;
}

export function airtableShareIdFromUrl(value) {
  try {
    const url = new URL(String(value || ""));
    if (!/(?:^|\.)airtable\.com$/i.test(url.hostname)) return null;
    const match = url.pathname.match(/\/(?:embed\/)?(shr[A-Za-z0-9]+)/);
    return match?.[1] || null;
  } catch {
    return null;
  }
}

export function airtableShareIdsFromHtml(html) {
  const ids = new Set();
  const text = decodeHtmlEntities(html);
  const snippets = text.match(/https?:\/\/(?:www\.)?airtable\.com\/[^"'<\s]+/gi) || [];
  for (const snippet of snippets) {
    const id = airtableShareIdFromUrl(snippet.replace(/&amp;/g, "&"));
    if (id) ids.add(id);
  }
  return [...ids];
}

function airtableCalendarEmbedShareIdsFromHtml(html) {
  const ids = new Set();
  const text = decodeHtmlEntities(html);
  const iframePattern = /<iframe\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
  for (const match of text.matchAll(iframePattern)) {
    const id = airtableShareIdFromUrl(match[1]);
    if (id && /airtable-embed|airtable\.com\/embed\//i.test(match[0])) ids.add(id);
  }
  return [...ids];
}

export function airtableEmbedUrl(shareId) {
  const id = clean(shareId, 80);
  return /^shr[A-Za-z0-9]+$/.test(id) ? `https://airtable.com/embed/${id}` : null;
}

export function airtableSharedViewRequestFromEmbed(html) {
  const text = String(html || "");
  const encoded = text.match(/urlWithParams:\s*"((?:\\.|[^"\\])*)"/)?.[1];
  if (!encoded) return null;
  const pathAndQuery = unescapeJsString(encoded);
  if (!/\/v0\.3\/view\/viw[A-Za-z0-9]+\/readSharedViewData/i.test(pathAndQuery)) return null;
  const url = pathAndQuery.startsWith("https://") ? pathAndQuery : `https://airtable.com${pathAndQuery}`;
  const applicationId = text.match(/x-airtable-application-id"\s*:\s*"([^"]+)"/)?.[1]
    || decodeURIComponent(pathAndQuery).match(/"applicationId":"(app[A-Za-z0-9]+)"/)?.[1]
    || null;
  const shareId = decodeURIComponent(pathAndQuery).match(/"shareId":"(shr[A-Za-z0-9]+)"/)?.[1] || null;
  return { url, applicationId, shareId };
}

export function airtableRecordsFromSharedView(payload) {
  const input = jsonInput(payload);
  if (!input || typeof input !== "object") return [];
  if (Array.isArray(input)) return input;
  if (Array.isArray(input.records)) return input.records;
  const table = input.data?.table;
  const columns = Array.isArray(table?.columns) ? table.columns : [];
  const rows = Array.isArray(table?.rows) ? table.rows : [];
  if (!columns.length || !rows.length) return [];
  const names = Object.fromEntries(columns.map((column) => [column.id, column.name || column.id]));
  return rows.map((row) => {
    const cells = row?.cellValuesByColumnId && typeof row.cellValuesByColumnId === "object" ? row.cellValuesByColumnId : {};
    const fields = {};
    for (const [columnId, value] of Object.entries(cells)) {
      const name = names[columnId] || columnId;
      fields[name] = airtableScalar(value) ?? value;
    }
    return { id: row.id, fields };
  });
}

function isAirtableCalendarMeeting(title) {
  const text = String(title || "");
  if (!clean(text, 80) || /\bclosed\b/i.test(text)) return false;
  if (/\b(full board|executive|committee|hearing|meeting|task\s*-?\s*force|licenses?\s*(?:and|&)\s*permits|land use|human services|youth(?:\s*&\s*|\s+and\s+)education|public safety|open space|economic development|board oversight|district needs)\b/i.test(text)) {
    return true;
  }
  return /^(Housing|Licenses|Land Use|Human Services|Youth|Public Safety|Environment|Economic|Board Oversight|District Needs)\b/i.test(text);
}

function fieldValue(fields, map, key) {
  const mapped = map?.[key];
  if (mapped && fields?.[mapped] != null && fields?.[mapped] !== "") return fields[mapped];
  if (fields?.[key] != null && fields?.[key] !== "") return fields[key];
  for (const alias of AIRTABLE_FIELD_ALIASES[key] || []) {
    if (fields?.[alias] != null && fields?.[alias] !== "") return fields[alias];
  }
  return undefined;
}

export function parseAirtableSource(payload, source = {}, options = {}) {
  const descriptor = { ...source, committee_registry: options.committeeRegistry || source.committee_registry };
  const receipt = normalizeObservedReceipt(options.receipt || source.observed_receipt || {}, descriptor, { parser: "airtable_v1", observed_at: options.observedAt });
  const records = airtableRecordsFromSharedView(payload);
  const map = source.field_map || source.fieldMap || {};
  const role = clean(source.role || source.source_role || source.source_type, 80).toLowerCase();
  const defaultKind = role === "upcoming_meetings" || role === "calendar" ? "event" : "document";
  const floor = upcomingCalendarFloor(descriptor, { ...options, receipt });
  const shareId = clean(descriptor.airtable_share_id, 80) || airtableShareIdFromUrl(descriptor.record_url || descriptor.url);
  return records.flatMap((entry) => {
    const fields = entry?.fields && typeof entry.fields === "object" ? entry.fields : entry;
    const id = clean(entry?.id || fieldValue(fields, map, "record_id"), 240);
    const date = dateFromText(fieldValue(fields, map, "date") || fieldValue(fields, map, "meeting_date") || airtableScalar(fieldValue(fields, map, "date")));
    if (!id || !date) return [];
    if (floor && date < floor) return [];
    const title = airtableScalar(fieldValue(fields, map, "title")) || clean(fieldValue(fields, map, "title"), 500);
    const kind = clean(fieldValue(fields, map, "record_kind") || source.record_kind, 40) || defaultKind;
    if (kind === "event" && !isAirtableCalendarMeeting(title)) return [];
    const bodyId = clean(fieldValue(fields, map, "board_id") || source.board_id || source.body_id, 100) || null;
    const registerUrl = safeUrl(airtableScalar(fieldValue(fields, map, "register_url")));
    const address = airtableScalar(fieldValue(fields, map, "address"));
    const venueName = airtableScalar(fieldValue(fields, map, "venue_name")) || address;
    const description = fieldValue(fields, map, "description");
    const attendance = resolveAttendanceMeaning({
      mode: airtableScalar(fieldValue(fields, map, "mode")),
      address,
      venue_name: venueName,
      description,
    });
    const mode = attendance === ATTENDANCE_MEANING.HYBRID
      ? "hybrid"
      : attendance === ATTENDANCE_MEANING.REMOTE
        ? "virtual"
        : attendance === ATTENDANCE_MEANING.IN_PERSON
          ? "in-person"
          : attendance === ATTENDANCE_MEANING.UNRESOLVED_CONFLICT
            ? "not-stated"
            : (address ? "in-person" : "not-stated");
    const recordUrl = fieldValue(fields, map, "record_url")
      || (shareId ? `https://airtable.com/${shareId}/${id}` : null)
      || source.record_url
      || source.url
      || source.source_url;
    return [record(descriptor, {
      record_kind: kind,
      record_id: id,
      board_id: bodyId,
      body_evidence: bodyId ? { board_id: bodyId, basis: fieldValue(fields, map, "board_id") ? "publisher_record" : "explicit_source_descriptor" } : null,
      date,
      category: fieldValue(fields, map, "category"),
      title,
      address,
      venue_name: venueName,
      mode,
      description,
      end_at: fieldValue(fields, map, "end_at"),
      committee: fieldValue(fields, map, "committee"),
      publisher_identifier: fieldValue(fields, map, "publisher_identifier") || id,
      publisher_event_id: fieldValue(fields, map, "publisher_event_id") || id,
      meeting_key: fieldValue(fields, map, "meeting_id") || fieldValue(fields, map, "meeting_key") || id,
      publisher_matter_ids: Array.isArray(fieldValue(fields, map, "publisher_matter_ids")) ? fieldValue(fields, map, "publisher_matter_ids") : [],
      format: "airtable",
      record_url: recordUrl,
      participation: registerUrl ? {
        links: [{ label: "Register to attend", url: registerUrl }],
        remote_join_url: /zoom|webinar|join/i.test(registerUrl) ? registerUrl : null,
      } : undefined,
    }, receipt)];
  });
}

/** The data file a board's meetings page loads, on the page's own host. */
function meetingDataUrl(url) {
  return new URL("/data/meetings.json", url).href;
}

export function parseMeetingDataSource(payload, source = {}, options = {}) {
  const descriptor = { ...source, committee_registry: options.committeeRegistry || source.committee_registry };
  const receipt = normalizeObservedReceipt(options.receipt || source.observed_receipt || {}, descriptor, { parser: "meeting_data_json_v1", observed_at: options.observedAt });
  const input = jsonInput(payload);
  if (!Array.isArray(input?.records)) {
    throw Object.assign(new Error("the meeting data file holds no list of meetings"), { name: "malformed_meeting_data" });
  }
  const floor = upcomingCalendarFloor(descriptor, { ...options, receipt });
  const page = explicitUrl(source);
  const modes = { virtual: "virtual", hybrid: "hybrid", "in person": "in-person", "in-person": "in-person" };
  return input.records.flatMap((entry) => {
    const id = clean(entry?.id, 240);
    const instant = clean(entry?.startTime, 80);
    if (!id || !/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(instant)) return [];
    // The file gives UTC times. An evening meeting falls on the New York day.
    const startAt = newYorkStartAt(instant);
    const date = startAt.slice(0, 10);
    if (floor && date < floor) return [];
    const bodyId = clean(source.board_id || source.body_id, 100) || null;
    const name = clean(entry.name, 480);
    const venue = clean(entry.location, 300) || null;
    const address = String(entry.address || "").split("\n").map((line) => clean(line, 300))
      .filter((line) => line && line !== venue).join(", ") || null;
    const committee = (Array.isArray(entry.committees) ? entry.committees : [])
      .map((value) => clean(value, 300)).find((value) => value && !/^full board$/i.test(value));
    const registerUrl = safeUrl(entry.registrationLink);
    return [record(descriptor, {
      record_kind: "event",
      record_id: id,
      board_id: bodyId,
      body_evidence: bodyId ? { board_id: bodyId, basis: "explicit_source_descriptor" } : null,
      date,
      start_at: startAt,
      end_at: /Z$/.test(String(entry.endTime || "")) ? newYorkStartAt(entry.endTime) : null,
      title: entry.canceled === true && !/^cancel/i.test(name) ? `CANCELED: ${name}` : name,
      venue_name: venue,
      address,
      mode: modes[clean(entry.mode, 40).toLowerCase()] || "not-stated",
      description: entry.agenda,
      ...(committee ? { committee: { name: committee } } : {}),
      format: "json",
      publisher_identifier: id,
      publisher_event_id: id,
      record_url: page ? `${page.replace(/\/$/, "")}/${encodeURIComponent(id)}` : null,
      participation: registerUrl ? { links: [{ label: "Register to attend", url: registerUrl }], remote_join_url: null } : undefined,
    }, receipt)];
  });
}

export function parseVideoRecordSource(payload, source = {}, options = {}) {
  const descriptor = { ...source, committee_registry: options.committeeRegistry || source.committee_registry };
  const receipt = normalizeObservedReceipt(options.receipt || source.observed_receipt || {}, descriptor, { parser: "video_record_v1", observed_at: options.observedAt });
  const input = jsonInput(payload);
  const records = Array.isArray(input) ? input : Array.isArray(input?.records) ? input.records : [];
  return records.flatMap((entry) => {
    const id = clean(entry?.video_id || entry?.record_id || entry?.id, 240);
    const date = dateFromText(entry?.date || entry?.meeting_date || entry?.published_at);
    const bodyId = clean(entry?.board_id || entry?.body_id || source.board_id || source.body_id, 100) || null;
    if (!id || !date) return [];
    return [record(descriptor, {
      record_kind: "video",
      record_id: id,
      video_id: id,
      board_id: bodyId,
      body_evidence: bodyId ? { board_id: bodyId, basis: entry?.board_id || entry?.body_id ? "publisher_record" : "explicit_source_descriptor" } : null,
      date,
      category: entry?.category || "Board meeting video",
      title: entry?.title || entry?.name,
      venue_name: entry?.venue_name || entry?.location_name,
      description: entry?.description,
      end_at: entry?.end_at || entry?.end_date,
      committee: entry?.committee,
      publisher_identifier: entry?.publisher_identifier || entry?.event_id,
      publisher_event_id: entry?.publisher_event_id || entry?.event_id,
      format: "video",
      record_url: entry?.url || entry?.video_url || source.url || source.source_url,
    }, receipt)];
  });
}

export function parseCommunityBoardSource(payload, source = {}, options = {}) {
  const adapter = adapterId(source);
  if (adapter === "html_pdf_v1") return parseHtmlPdfSource(payload, source, options);
  if (adapter === "nyc_official_calendar_v1") return parseNycOfficialCalendarSource(payload, source, options);
  if (adapter === "google_calendar_v1") return parseGoogleCalendarSource(payload, source, options);
  if (adapter === "pdf_calendar_v1") return parsePdfCalendarSource(payload, source, options);
  if (adapter === "airtable_v1") return parseAirtableSource(payload, source, options);
  if (adapter === "meeting_data_json_v1") return parseMeetingDataSource(payload, source, options);
  if (adapter === "video_record_v1") return parseVideoRecordSource(payload, source, options);
  return [];
}

async function harvestAirtableRecords(text, contentType, source, { fetchImpl, observedAt, receipt, limit, committeeRegistry } = {}) {
  const parsed = jsonInput(text);
  if (parsed && (Array.isArray(parsed) || Array.isArray(parsed.records) || Array.isArray(parsed.data?.table?.rows))) {
    return parseAirtableSource(parsed, source, { observedAt, receipt, committeeRegistry });
  }
  if (/json/i.test(String(contentType || "")) && parsed) {
    return parseAirtableSource(parsed, source, { observedAt, receipt, committeeRegistry });
  }
  const records = [];
  const explicitShareId = airtableShareIdFromUrl(source.record_url || explicitUrl(source));
  const iframeShareIds = airtableCalendarEmbedShareIdsFromHtml(text);
  const shareIds = [...new Set([
    explicitShareId,
    ...(iframeShareIds.length ? iframeShareIds : airtableShareIdsFromHtml(text)),
  ].filter(Boolean))];
  for (const shareId of shareIds) {
    const embedUrl = airtableEmbedUrl(shareId);
    if (!embedUrl || typeof fetchImpl !== "function") continue;
    try {
      const embedResponse = await fetchImpl(embedUrl, { method: "GET", credentials: "omit", redirect: "follow" });
      if (!embedResponse?.ok) continue;
      const embedBytes = embedResponse.arrayBuffer
        ? await embedResponse.arrayBuffer()
        : new TextEncoder().encode(await embedResponse.text()).buffer;
      if (embedBytes.byteLength > (limit || 5_000_000)) continue;
      const embedHtml = new TextDecoder().decode(embedBytes);
      const request = airtableSharedViewRequestFromEmbed(embedHtml);
      if (!request?.url) continue;
      const dataResponse = await fetchImpl(request.url, {
        method: "GET",
        credentials: "omit",
        redirect: "follow",
        headers: {
          "X-Requested-With": "XMLHttpRequest",
          "x-airtable-application-id": request.applicationId || "",
          "x-airtable-accept-msgpack": "false",
          "x-time-zone": "America/New_York",
          "x-user-locale": "en",
        }, _expectedJson: true,
      });
      if (!dataResponse?.ok) continue;
      const dataBytes = dataResponse.arrayBuffer
        ? await dataResponse.arrayBuffer()
        : new TextEncoder().encode(await dataResponse.text()).buffer;
      if (dataBytes.byteLength > (limit || 5_000_000)) continue;
      const dataText = new TextDecoder().decode(dataBytes);
      records.push(...parseAirtableSource(dataText, {
        ...source,
        record_url: embedUrl,
        airtable_share_id: shareId,
      }, { observedAt, receipt, committeeRegistry }));
    } catch {
      continue;
    }
  }
  return dedupeSourceRecords(records);
}

async function harvestGoogleCalendarRecords(text, contentType, source, { fetchImpl, observedAt, receipt, limit, committeeRegistry } = {}) {
  if (looksLikeIcalendar(text, contentType)) {
    return parseGoogleCalendarSource(text, source, { observedAt, receipt, committeeRegistry });
  }
  const records = [];
  for (const calendarId of googleCalendarIdsFromHtml(text)) {
    const icsUrl = googleCalendarPublicIcsUrl(calendarId);
    if (!icsUrl || typeof fetchImpl !== "function") continue;
    try {
      const response = await fetchImpl(icsUrl, { method: "GET", credentials: "omit", redirect: "follow" });
      if (!response?.ok || Number(response.status) === 404) continue;
      const bytes = response.arrayBuffer
        ? await response.arrayBuffer()
        : new TextEncoder().encode(await response.text()).buffer;
      if (bytes.byteLength > (limit || 1_000_000)) continue;
      const icsText = new TextDecoder().decode(bytes);
      if (!looksLikeIcalendar(icsText, response?.headers?.get?.("content-type"))) continue;
      records.push(...parseGoogleCalendarSource(icsText, { ...source, record_url: icsUrl }, { observedAt, receipt, committeeRegistry }));
    } catch {
      continue;
    }
  }
  return dedupeSourceRecords(records);
}

export async function fetchCommunityBoardSource(source = {}, { fetchImpl = globalThis.fetch, observedAt = new Date().toISOString(), maxBytes = null, extractPdfText = null, committeeRegistry = null, transportOptions = {} } = {}) {
  const contract = sourceAdapterContract(source);
  const url = explicitUrl(source);
  const limit = Math.min(Number(maxBytes) || contract?.max_bytes || 1_000_000, contract?.max_bytes || 1_000_000);
  const baseReceipt = { observed_at: observedAt, parser: adapterId(source), source_url: url };
  if (!contract || !url || typeof fetchImpl !== "function") {
    return { records: [], receipt: normalizeObservedReceipt({ ...baseReceipt, reason: "source_contract_unavailable" }, source) };
  }
  const fetchUrls = [adapterId(source) === "meeting_data_json_v1" ? meetingDataUrl(url) : url];
  if ((adapterId(source) === "nyc_official_calendar_v1" || adapterId(source) === "pdf_calendar_v1") && /^https:\/\/www\.nyc\.gov\//i.test(url)) {
    fetchUrls.push(url.replace(/^https:\/\/www\.nyc\.gov\//i, "https://www1.nyc.gov/"));
  }
  let lastReceipt = null;
  const transport = fetchImpl?.graph ? fetchImpl : createBoundedCommunityBoardTransport(fetchImpl, { ...transportOptions, maxBytes: limit });
  for (const fetchUrl of fetchUrls) {
    try {
      const response = await transport(fetchUrl, { method: "GET", credentials: "omit" });
      transport.parentRequestId = response.requestId || null;
      const contentType = response?.headers?.get?.("content-type") || null;
      const bytes = response?.arrayBuffer
        ? await response.arrayBuffer()
        : new TextEncoder().encode(await response.text()).buffer;
      const length = bytes.byteLength;
      const text = new TextDecoder().decode(bytes);
      const contentSha256 = await sha256Hex(bytes);
      const accessDenied = /<h1>\s*Access Denied\s*<\/h1>/i.test(text);
      const receipt = normalizeObservedReceipt({
        ...baseReceipt,
        status: response.ok && length <= limit && !accessDenied ? "ok" : "unknown",
        fetch_status: String(response.status || ""),
        content_type: contentType,
        content_length: length,
        content_sha256: contentSha256,
        reason: !response.ok ? (["challenge_html", "access_denied", "not_modified_without_verified_cache", "redirect_limit_exceeded", "malformed_json"].includes(response.receipt?.reason) ? response.receipt.reason : "http_error") : length > limit ? "byte_limit_exceeded" : accessDenied ? "access_denied" : null,
      }, source);
      lastReceipt = receipt;
      if (!response.ok || length > limit || accessDenied) continue;
      const adapter = adapterId(source);
      const records = adapter === "google_calendar_v1"
          ? await harvestGoogleCalendarRecords(text, contentType, source, { fetchImpl: transport, observedAt, receipt, limit, committeeRegistry })
        : adapter === "pdf_calendar_v1"
          ? await harvestPdfCalendarRecords(looksLikePdfBytes(bytes, contentType) ? bytes : text, contentType, source, {
            fetchImpl: transport, observedAt, receipt, limit, extractPdfText, committeeRegistry,
          })
        : adapter === "airtable_v1"
          ? await harvestAirtableRecords(text, contentType, source, { fetchImpl: transport, observedAt, receipt, limit, committeeRegistry })
        : parseCommunityBoardSource(text, source, { observedAt, receipt, committeeRegistry });
      // Required child reads (calendar ICS, PDF, or shared-view data) happen
      // inside the adapter harvest. Refresh the graph after that work so a
      // failed child cannot remain a parent-only successful acquisition.
      receipt.acquisition = {
        graph: transport.graph.slice(),
        stats: transport.stats(),
        complete: transport.graph.every((entry) => entry.outcome === "ok"),
      };
      const requiredChild = source.required_child === true
        || (adapter === "airtable_v1" && /public Airtable shared view/i.test(String(source.format || "")));
      if (receipt.acquisition.complete === false && requiredChild) receipt.status = "unknown";
      return { records, receipt };
    } catch (error) {
      lastReceipt = normalizeObservedReceipt({ ...baseReceipt, reason: clean(error?.name || "fetch_error", 80) }, source);
      lastReceipt.acquisition = { graph: transport.graph.slice(), stats: transport.stats(), complete: false };
    }
  }
  return { records: [], receipt: lastReceipt || normalizeObservedReceipt({ ...baseReceipt, reason: "fetch_error" }, source) };
}

export function sourceRecordStatus(record, { asOf = new Date().toISOString(), maxAgeDays = 120 } = {}) {
  const receipt = record?.observed_receipt;
  if (!receipt || receipt.status !== "ok" || !receipt.observed_at) return { state: "unknown", reason: "receipt_unavailable" };
  const observed = new Date(receipt.observed_at);
  const current = new Date(asOf);
  if (Number.isNaN(observed.getTime()) || Number.isNaN(current.getTime())) return { state: "unknown", reason: "receipt_date_invalid" };
  const age = Math.floor((current - observed) / 86400000);
  if (age < 0 || age > maxAgeDays) return { state: "unknown", reason: "source_stale" };
  return { state: "observed", reason: null };
}

export const normalizeSourceRecord = record;
export const parseHtmlPdfIndex = parseHtmlPdfSource;
export const parseNycOfficialCalendarRecords = parseNycOfficialCalendarSource;
export const parseGoogleCalendarRecords = parseGoogleCalendarSource;
export const parsePdfCalendarRecords = parsePdfCalendarSource;
export const parseAirtableRecords = parseAirtableSource;
export const parseVideoRecords = parseVideoRecordSource;
