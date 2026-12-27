/**
 * Bounded PASSPort Navigator document observation for explicitly named RFx rounds.
 *
 * This binding keeps round identity on `rfp_id`, records the separately displayed
 * process id and round label, and reuses the shared document-processing primitives
 * for content-addressed storage and extraction receipts. Recognized public
 * templates pass through the bounded deterministic fact reader; every other
 * template records an abstention. This module does not crawl, follow redirects,
 * authenticate, write document bytes to D1, invoke a model, or run OCR.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  assessPageQuality,
  buildExtractionReceipt,
  fetchAndStoreDocument,
} from "./document_processing.mjs";
import {
  detectFileKind,
  documentReaderStatus,
  readDocument,
  readingToExtraction,
} from "./document_reader.mjs";
import { notePublisherReading } from "./document_corpus_handoff.mjs";
import { readCacheFile } from "./json_cache_file.mjs";
import {
  isProvisionalExtraction,
  projectNavigatorDocumentFacts,
  summarizeNavigatorDocumentFacts,
} from "./navigator_rfx_document_facts.mjs";

const LEGACY_EXTRACTOR_VERSION = "seqra_document_page_extract.py.v1";

/** The cache key is the configured reader's text-layer engine, not a library probe. */
async function readerCacheVersions(extractorVersion, pdfLibraryVersion) {
  const probed = typeof pdfLibraryVersion === "string"
    && (/^pdftotext\b/.test(pdfLibraryVersion) || pdfLibraryVersion === "pypdf" || pdfLibraryVersion === "unavailable");
  if (extractorVersion !== LEGACY_EXTRACTOR_VERSION && !probed) {
    return { extractorVersion, pdfLibraryVersion };
  }
  const status = await documentReaderStatus();
  if (status.text_layer === "unavailable") {
    throw new Error("the PDF text library is unavailable; no solicitation document can be read");
  }
  return {
    extractorVersion: extractorVersion === LEGACY_EXTRACTOR_VERSION ? status.text_layer : extractorVersion,
    pdfLibraryVersion: probed ? status.text_layer : pdfLibraryVersion,
  };
}

export const NAVIGATOR_DOCUMENT_SCHEMA = "cityscroll.procurement_document_read_model_shard.v1";
export const NAVIGATOR_MANIFEST_SCHEMA = "cityscroll.procurement_document_read_model.v1";
export const NAVIGATOR_RFX_OBSERVATION_SCHEMA = "cityscroll.open_rfx_navigator_observations.v1";
export const NAVIGATOR_OBSERVER_VERSION = "navigator_rfx_documents.v1";
export const NAVIGATOR_STORAGE_NAMESPACE = "passport-navigator";
export const NAVIGATOR_SOURCE_ID = "passport_navigator_rfx";
export const NAVIGATOR_HOST = "passport.cityofnewyork.us";
export const NAVIGATOR_DOCUMENT_HOST = "webserver-mocs-prd.lfr.cloud";
export const CITY_RECORD_DOCUMENT_HOST = "a856-cityrecord.nyc.gov";
export const CITY_RECORD_SOURCE_ID = "city_record_online";
export const CITY_RECORD_STORAGE_NAMESPACE = "city-record-online";
export const NAVIGATOR_BASE_URL =
  `https://${NAVIGATOR_HOST}/page.aspx/en/bpm/process_manage_extranet`;
export const MAX_TARGET_RFX_IDS = 10;
export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
export const OFFLINE_MAX_DOCUMENT_BYTES = 300 * 1024 * 1024;

/** What a published row says about each kind of file the document reader reads. */
const READ_KINDS = Object.freeze({
  pdf: { file_kind: "pdf", page_unit: "pages", content_type: "application/pdf" },
  docx: {
    file_kind: "word",
    page_unit: "document",
    content_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  },
  xlsx: {
    file_kind: "spreadsheet",
    page_unit: "sheets",
    content_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  },
});

const readStoredBytes = async (bytes, meta = {}) => {
  const reading = await readDocument({ bytes, label: meta.label });
  notePublisherReading(reading, meta.handoff || {});
  return readingToExtraction(reading);
};

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function headerValue(headers, name) {
  if (typeof headers?.get === "function") return headers.get(name);
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers || {})) {
    if (key.toLowerCase() === wanted) return value;
  }
  return null;
}

function failure(type, details = {}) {
  return Object.freeze({ type, ...details });
}

function cleanText(value) {
  return String(value ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanRichText(value) {
  const decoded = String(value ?? "")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
  return cleanText(decoded);
}

const DETAIL_CONTROL_PREFIX = "body_x_tabc_rfp_ext_prxrfp_ext_x_";
const DETAIL_TAG = "(?:[^>\"']|\"[^\"]*\"|'[^']*')*";

function readDetailInputValue(html, control) {
  const idPattern = `${DETAIL_CONTROL_PREFIX}${control}(?:_[0-9A-F]{8})?`;
  const tagRe = new RegExp(`<input\\b${DETAIL_TAG}\\bid=["']${idPattern}["']${DETAIL_TAG}>`, "i");
  const tagMatch = tagRe.exec(html);
  if (!tagMatch) return null;
  const valMatch = /\bvalue=(?:"([^"]*)"|'([^']*)')/i.exec(tagMatch[0]);
  if (!valMatch) return null;
  const cleaned = cleanText(valMatch[1] ?? valMatch[2] ?? "");
  if (!cleaned || /^(?:h:mm:ss tt|delete all values)/i.test(cleaned)) return null;
  return cleaned;
}

function readDetailElementText(html, control, { richHtml = false } = {}) {
  const idPattern = `${DETAIL_CONTROL_PREFIX}${control}(?:_[0-9A-F]{8})?`;
  const elemRe = new RegExp(
    `<(textarea|span|div|td)\\b${DETAIL_TAG}\\bid=["']${idPattern}["']${DETAIL_TAG}>([\\s\\S]*?)<\\/\\1>`,
    "i",
  );
  const match = elemRe.exec(html);
  if (!match) return readDetailInputValue(html, control);
  const cleaned = (richHtml ? cleanRichText : cleanText)(match[2] ?? "");
  if (!cleaned || /^(?:h:mm:ss tt|delete all values)/i.test(cleaned)) return null;
  return cleaned;
}

/**
 * Extract structured summary fields (description, buyer contact, key dates)
 * from a PASSPort public RFx detail page without executing page scripts.
 */
export function parseNavigatorRfxDetailFields(html) {
  const source = String(html || "");
  const description = readDetailElementText(source, "txtRfpProcess", { richHtml: true });
  const firstName = readDetailInputValue(source, "txtRfpVendorContact") || readDetailElementText(source, "txtRfpVendorContact");
  const lastName = readDetailInputValue(source, "txtRfpContactLstName") || readDetailElementText(source, "txtRfpContactLstName");
  const email = readDetailInputValue(source, "txtRfpEmail") || readDetailElementText(source, "txtRfpEmail");
  const name = [firstName, lastName].filter(Boolean).join(" ") || null;
  const contact = (name || email || firstName || lastName)
    ? Object.freeze({ name, first_name: firstName, last_name: lastName, email })
    : null;
  const dates = Object.freeze({
    release_label: readDetailElementText(source, "lblBeginDate"),
    release: readDetailInputValue(source, "txtRfpBeginDate") || readDetailElementText(source, "txtRfpBeginDate"),
    due: readDetailInputValue(source, "txtRfpEndDate") || readDetailElementText(source, "txtRfpEndDate"),
    questions_due: readDetailInputValue(source, "txtRfpQuestion") || readDetailElementText(source, "txtRfpQuestion"),
    bid_opening: readDetailInputValue(source, "txtRfpBidOpening") || readDetailElementText(source, "txtRfpBidOpening"),
  });
  return Object.freeze({ description, contact, dates });
}

function normalizedNumericId(value) {
  const text = String(value ?? "").trim();
  return /^\d+$/.test(text) ? String(Number.parseInt(text, 10)) : null;
}

const ESTIMATED_PROCUREMENT_VALUE_LABEL = "Estimated Procurement Value";
const POSITIVE_USD_TEXT = /^(?:\$)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/;

function attributeValue(tag, name) {
  const match = String(tag || "").match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return match ? (match[1] ?? match[2] ?? match[3] ?? "") : null;
}

function isEstimatedProcurementValueLabel(text) {
  const normalized = cleanText(text).replace(/\s+/g, " ").replace(/:+$/, "").trim();
  return /^estimated\s+procurement\s+value(?:\s*\([^)]*\))?$/i.test(normalized);
}

function inputControlValue(tag) {
  const raw = attributeValue(tag, "value");
  if (raw != null) return { raw, anchor: attributeValue(tag, "id") || attributeValue(tag, "name") || null };
  const dataValue = attributeValue(tag, "data-value");
  return { raw: dataValue, anchor: attributeValue(tag, "id") || attributeValue(tag, "name") || null };
}

function scanControls(markup, predicate = () => true, { requireControlRole = false } = {}) {
  const source = String(markup || "");
  for (const match of source.matchAll(/<input\b([^>]*)>?/gi)) {
    const tag = `<input ${match[1]}>`;
    if (!predicate(tag)) continue;
    const value = inputControlValue(tag);
    return { raw: value.raw, anchor: value.anchor };
  }
  for (const match of source.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi)) {
    const tag = `<textarea ${match[1]}>`;
    if (!predicate(tag)) continue;
    return { raw: cleanText(match[2]), anchor: attributeValue(tag, "id") || attributeValue(tag, "name") || null };
  }
  for (const match of source.matchAll(/<(span|div|td)\b([^>]*)>([\s\S]*?)<\/\1>/gi)) {
    const tag = `<${match[1]} ${match[2]}>`;
    if (requireControlRole && !/\bdata-iv-role\s*=\s*["']?control/i.test(tag)) continue;
    if (!predicate(tag)) continue;
    return { raw: cleanText(match[3]), anchor: attributeValue(tag, "id") || attributeValue(tag, "name") || null };
  }
  return null;
}

function controlForLabel(source, attrs, inner, labelId) {
  const direct = scanControls(inner, () => true, { requireControlRole: true });
  if (direct) return direct;
  const controlId = cleanText(attributeValue(attrs, "for") || "");
  if (controlId) {
    const byId = scanControls(source, (tag) => attributeValue(tag, "id") === controlId);
    if (byId) return byId;
    const byName = scanControls(source, (tag) => attributeValue(tag, "name") === controlId);
    if (byName) return byName;
  }
  if (labelId) {
    const labelled = scanControls(source, (tag) => (
      String(attributeValue(tag, "aria-labelledby") || "").split(/\s+/).includes(labelId)
    ));
    if (labelled) return labelled;
  }
  return null;
}

/**
 * Read the public Estimated Procurement Value control. The amount is published
 * only when the labeled control is a positive USD figure. A blank, zero, or
 * non-numeric control stays explicit and is never coerced into a budget.
 * Accepts direct `for` labels, wrapping labels, and ARIA-labelled controls.
 */
export function parseEstimatedProcurementValue(html, { navigatorUrl = null } = {}) {
  const source = String(html || "");
  for (const match of source.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/gi)) {
    if (!isEstimatedProcurementValueLabel(match[2])) continue;
    const attrs = match[1];
    const labelId = cleanText(attributeValue(attrs, "id") || "");
    const control = controlForLabel(source, attrs, match[2], labelId || null);
    const controlId = cleanText(
      control?.anchor
      || attributeValue(attrs, "for")
      || labelId
      || ESTIMATED_PROCUREMENT_VALUE_LABEL.toLowerCase().replace(/\s+/g, "-"),
    );
    const rawText = cleanText(control?.raw || "");
    const page = navigatorUrl ? String(navigatorUrl).split("#")[0] : "";
    let amountUsd = null;
    if (rawText && POSITIVE_USD_TEXT.test(rawText)) {
      const numeric = Number(rawText.replace(/[$,]/g, ""));
      if (Number.isFinite(numeric) && numeric > 0) amountUsd = numeric;
    }
    return Object.freeze({
      raw: rawText || null,
      amount_usd: amountUsd,
      source_ref: page ? `${page}#${controlId}` : controlId,
    });
  }
  return null;
}

export function solicitationBudgetFact(estimated) {
  const amount = estimated?.amount_usd;
  const published = typeof amount === "number"
    && Number.isFinite(amount)
    && amount > 0
    && typeof estimated?.raw === "string"
    && estimated.raw.length > 0;
  return Object.freeze({
    meaning: "solicitation_budget",
    origin: published ? "published" : "missing",
    raw: published ? estimated.raw : (estimated?.raw || null),
    amount_usd: published ? amount : null,
    currency: "USD",
    source_ref: estimated?.source_ref || null,
  });
}

export function navigatorUrlForRfpId(rfpId) {
  const id = String(rfpId ?? "").trim();
  if (!/^\d{3,}$/.test(id)) throw new Error(`invalid rfp_id ${JSON.stringify(rfpId)}`);
  return `${NAVIGATOR_BASE_URL}/${encodeURIComponent(id)}`;
}

export function isAllowedNavigatorUrl(url) {
  try {
    const parsed = new URL(String(url));
    return parsed.protocol === "https:" && parsed.hostname === NAVIGATOR_HOST
      && /^\/page\.aspx\/en\/bpm\/process_manage_extranet\/\d+$/.test(parsed.pathname);
  } catch {
    return false;
  }
}

export function isAllowedNavigatorDocumentUrl(url) {
  try {
    const parsed = new URL(String(url));
    return parsed.protocol === "https:" && parsed.hostname === NAVIGATOR_DOCUMENT_HOST
      && parsed.pathname === "/c/public_document/download"
      && /^\d+$/.test(parsed.searchParams.get("documentId") || "");
  } catch {
    return false;
  }
}

export function looksLikeHtmlDocument(bytes) {
  const head = Buffer.from(bytes || "").subarray(0, 256).toString("utf8").replace(/^\uFEFF/, "").trimStart().slice(0, 64).toLowerCase();
  return head.startsWith("<!doctype html")
    || head.startsWith("<html")
    || head.startsWith("<head")
    || head.startsWith("<body");
}

function documentBytesFailure(response) {
  const bytes = response?.bytes;
  if (!bytes || !bytes.length) return failure("empty_response", { status: response?.status ?? null });
  if (looksLikeLoginHtml(bytes.toString("utf8"))) return failure("access_required");
  const kind = detectFileKind(bytes);
  if (READ_KINDS[kind]) return null;
  const contentType = headerValue(response?.headers, "content-type") || "";
  if (response?.status === 200 && (looksLikeHtmlDocument(bytes) || /text\/html/i.test(contentType))) {
    return failure("html_response", { status: 200, file_kind: "html" });
  }
  // The type name predates the other readable kinds and is kept for its consumers.
  return failure("non_pdf_signature", { file_kind: kind === "doc" ? "legacy_office_file" : "unknown" });
}

export function looksLikeLoginHtml(html) {
  const source = String(html || "");
  return /<input\b[^>]*type=["']?password/i.test(source)
    || /<form\b[^>]*(?:action|id|class)=["'][^"']*(?:login|signin|logon)/i.test(source);
}

/** Parse one saved anonymous Navigator response without executing page scripts. */
export function parseNavigatorRfxHtml(html, { navigatorUrl = NAVIGATOR_BASE_URL } = {}) {
  const source = String(html || "");
  if (looksLikeLoginHtml(source)) {
    return { ok: false, access_state: "access_required", failure: failure("access_required") };
  }

  const title = cleanText(source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "");
  const identity = /\((\d+)\)\s*-\s*Lot\s*:\s*(.*?)\s*\/\s*Round\s*:\s*([^:<]+)/i.exec(title);
  if (!identity) {
    return { ok: false, failure: failure("navigator_identity_missing") };
  }

  const documentsById = new Map();
  const anchorPattern = /<a\b([^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*)>([\s\S]*?)<\/a>/gi;
  for (const match of source.matchAll(anchorPattern)) {
    const href = match[2] || match[3] || match[4] || "";
    let url;
    try {
      url = new URL(href.replace(/&amp;/gi, "&"), navigatorUrl).toString();
    } catch {
      continue;
    }
    let documentId = null;
    try {
      documentId = new URL(url).searchParams.get("documentId");
    } catch {
      // The URL was already parsed above; retain the defensive branch.
    }
    if (!documentId || !/^\d+$/.test(documentId)) continue;
    if (documentsById.has(documentId)) continue;
    documentsById.set(documentId, Object.freeze({
      document_id: documentId,
      label: cleanText(match[5]),
      official_url: url,
    }));
  }

  return {
    ok: true,
    access_state: "public_viewable",
    title,
    displayed_id: identity[1],
    lot_label: cleanText(identity[2]) || null,
    round_label: cleanText(identity[3]),
    detail: parseNavigatorRfxDetailFields(source),
    documents: Object.freeze([...documentsById.values()]),
    estimated_procurement_value: parseEstimatedProcurementValue(source, { navigatorUrl }),
  };
}

const RETRIED_CONNECTION_CODES = new Set([
  "ECONNRESET", "EPIPE", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET",
]);
const TIMEOUT_CODES = new Set(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_CONNECT_TIMEOUT"]);

/** Describe an error thrown by fetch or its body stream; null for any other error. */
function fetchErrorDetails(error) {
  const code = error?.cause?.code;
  if (error?.name === "AbortError" || error?.name === "TimeoutError") return { reason: "timeout", retry: false };
  // Fetch reports a drop while the body is read as "terminated".
  if (!(error instanceof TypeError) || !/^(?:fetch failed|terminated)$/.test(error.message)) return null;
  if (TIMEOUT_CODES.has(code)) return { reason: "timeout", code, retry: false };
  return {
    reason: "network_error",
    ...(typeof code === "string" ? { code } : {}),
    retry: error.cause == null || RETRIED_CONNECTION_CODES.has(code),
  };
}

/**
 * One bounded GET. A dropped connection is tried once more, then reported as a
 * failure for that one request, so a single reset does not end a whole run. A
 * timeout is reported without a retry, and any other error is thrown.
 */
export async function boundedHttpGet(url, {
  fetchImpl = globalThis.fetch,
  maxBytes = MAX_DOCUMENT_BYTES,
  allowedUrl = () => true,
  retryPauseMs = 2_000,
} = {}) {
  if (!allowedUrl(url)) return { ok: false, failure: failure("host_rejected", { request_url: String(url) }) };
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await boundedHttpGetOnce(url, { fetchImpl, maxBytes });
    } catch (error) {
      const details = fetchErrorDetails(error);
      if (!details) throw error;
      const { retry, ...reported } = details;
      if (!retry || attempt >= 2) {
        return { ok: false, failure: failure("http_error", { status: null, ...reported, request_url: String(url) }) };
      }
      if (retryPauseMs > 0) await new Promise((resolve) => setTimeout(resolve, retryPauseMs));
    }
  }
}

/**
 * Fetch one response without following redirects and stop reading as soon as
 * the declared or streamed byte limit is crossed.
 */
async function boundedHttpGetOnce(url, { fetchImpl, maxBytes }) {
  const response = await fetchImpl(url, { redirect: "manual", credentials: "omit" });
  const finalUrl = response.url || String(url);
  if (response.status >= 300 && response.status < 400) {
    return { ok: false, failure: failure("redirect_rejected", { request_url: String(url), final_url: finalUrl, status: response.status }) };
  }
  if (finalUrl !== String(url) || response.redirected) {
    return { ok: false, failure: failure("redirect_rejected", { request_url: String(url), final_url: finalUrl, status: response.status }) };
  }

  const declared = Number.parseInt(headerValue(response.headers, "content-length") || "", 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, failure: failure("oversize_declared", { bytes: declared, limit: maxBytes }) };
  }

  const chunks = [];
  let length = 0;
  if (typeof response.body?.getReader === "function") {
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      length += chunk.length;
      if (length > maxBytes) {
        await reader.cancel();
        return { ok: false, failure: failure("oversize_streamed", { bytes: length, limit: maxBytes }) };
      }
      chunks.push(chunk);
    }
  } else {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) {
      return { ok: false, failure: failure("oversize_streamed", { bytes: bytes.length, limit: maxBytes }) };
    }
    chunks.push(bytes);
    length = bytes.length;
  }

  return {
    ok: true,
    status: response.status,
    headers: response.headers,
    bytes: Buffer.concat(chunks, length),
    finalUrl,
  };
}

function validateTransport(result, { requestUrl, maxBytes = MAX_DOCUMENT_BYTES } = {}) {
  if (result?.ok === false && result.failure) return result.failure;
  const status = result?.status ?? null;
  const finalUrl = result?.finalUrl || result?.final_url || requestUrl;
  if ((status >= 300 && status < 400) || result?.redirected || finalUrl !== requestUrl) {
    return failure("redirect_rejected", { request_url: requestUrl, final_url: finalUrl, status });
  }
  const declared = Number.parseInt(headerValue(result?.headers, "content-length") || "", 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return failure("oversize_declared", { bytes: declared, limit: maxBytes });
  }
  if (!result?.bytes) return failure("empty_response", { status });
  if (result.bytes.length > maxBytes) {
    return failure("oversize_streamed", { bytes: result.bytes.length, limit: maxBytes });
  }
  if (status != null && (status < 200 || status >= 300)) return failure("http_error", { status });
  return null;
}

/** The page method the reader contract fixes for each office kind. */
const OFFICE_TEXT_READERS = Object.freeze({ docx: "docx_xml", xlsx: "xlsx_cells" });

function extractorForKind(kind, extractorVersion) {
  return kind === "pdf" ? extractorVersion : OFFICE_TEXT_READERS[kind] ?? extractorVersion;
}

function extractorForRowKind(fileKind, extractorVersion) {
  const kind = fileKind === "word" ? "docx" : fileKind === "spreadsheet" ? "xlsx" : "pdf";
  return extractorForKind(kind, extractorVersion);
}

/** True for the name of a PDF text library, which reads no Word or spreadsheet file. */
function namesPdfTextLibrary(value) {
  return typeof value === "string" && (/^pdftotext\b/.test(value) || /^pypdf\b/.test(value));
}

/** A Word or spreadsheet reading that was keyed by the PDF text library, as rows were before the tier was named. */
function officeReadingNamedByPdfLibrary({ file_kind: fileKind, extraction_key: key } = {}) {
  return (fileKind === "word" || fileKind === "spreadsheet") && namesPdfTextLibrary(key?.extractor);
}

function extractionKey({ sha256, extractorVersion, pdfLibraryVersion, ontologyVersion, rulesVersion }) {
  return Object.freeze({
    sha256,
    extractor: extractorVersion,
    pdf_library: pdfLibraryVersion,
    ontology_version: ontologyVersion,
    rules_version: rulesVersion,
  });
}

function extractionKeyString(key) {
  return JSON.stringify([
    key.sha256,
    key.extractor,
    key.pdf_library,
    key.ontology_version,
    key.rules_version,
  ]);
}

/** Pages whose text came from OCR, and flagged pages a later run will still try. */
function publicOcrPages(extraction) {
  const sorted = (pages) => Object.freeze([...(pages || [])].sort((left, right) => left - right));
  return {
    ocr_applied_pages: sorted(extraction.ocr_applied_pages),
    ocr_pending_pages: sorted(extraction.ocr_pending_pages),
  };
}

/** The kind entry of a reading. Only a Word or spreadsheet extraction records its kind; the rest are PDFs. */
function readKindOf(extraction) {
  return Object.values(READ_KINDS).find((entry) => entry.file_kind === extraction.file_kind) || READ_KINDS.pdf;
}

/**
 * What a published row says about how its file was read: its kind and unit,
 * page and OCR counts, the extraction that produced it, and the facts the
 * rules read from it. The same fields whether the file was just fetched or its
 * page text came from the staging cache.
 */
function readingRowFields({ extraction, reading, state, sha256 }) {
  const { file_kind, page_unit } = readKindOf(extraction);
  return {
    file_kind,
    page_unit,
    ...(extraction.sheets ? { sheets: extraction.sheets } : {}),
    ...(extraction.text_truncated ? { text_truncated: true } : {}),
    page_count: extraction.page_count,
    pages_with_text: extraction.pages_with_text,
    ocr_required_pages: extraction.ocr_required_pages,
    ...publicOcrPages(extraction),
    extraction_key: extraction.extraction_key,
    extractions: Object.freeze(extractionsForSha(state, sha256).map(publicExtractionSummary)),
    recognized_template: reading.projection.recognized_template,
    roles: reading.projection.roles,
    standing: reading.projection.standing,
    evidence_role: reading.projection.evidence_role,
    standing_label: reading.projection.standing_label,
    container: reading.projection.container,
    unsectioned_pages: reading.projection.unsectioned_pages,
    sections: reading.projection.sections,
    events: reading.projection.events,
    facts: reading.projection.facts,
    abstentions: reading.projection.abstentions,
    reading_receipt: reading.receipt,
  };
}

function publicExtractionSummary(extraction) {
  return Object.freeze({
    extraction_key: extraction.extraction_key,
    page_count: extraction.page_count,
    pages_with_text: extraction.pages_with_text,
    ocr_required_pages: Object.freeze([...extraction.ocr_required_pages]),
    ...publicOcrPages(extraction),
    extracted_at: extraction.extracted_at,
  });
}

const EXTRACTION_FILE_RE = /^([a-f0-9]{64})--[a-f0-9]{64}\.json$/;
const UNFINISHED_FILE_RE = /^([a-f0-9]{64})\.json$/;

function extractionFileName(key) {
  const keyDigest = createHash("sha256").update(JSON.stringify(key)).digest("hex");
  return `${key.sha256}--${keyDigest}.json`;
}

function jsonFileNames(directory) {
  if (!directory || !existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name);
}

/**
 * The staging cache of document reads, kept on disk instead of in memory.
 *
 * A refresh used to parse every cached read into memory before it began. Each
 * read holds every page's text twice (the pages and the receipt's pages) and a
 * column copy of each page, so the cache grew past the refresh's heap. Here the
 * files present when the run starts are only indexed by name; one is parsed when
 * a lookup asks for it and is not kept. Reads made during the run go to a spill
 * directory and are moved into the cache by `commit()`, which keeps the old rule:
 * a run that ends early leaves the cache as it found it, and a read still waiting
 * for OCR goes to the unfinished directory under its file hash.
 *
 * `extractions` answers get/set/has/values/forSha like the in-memory Map it
 * replaces, in the same order: files found at the start, a key read again in the
 * run in its old place, then keys first read in the run. `unfinished` answers get
 * by file hash. A file that does not parse is deleted when it is first looked at.
 */
export function createExtractionDiskCache({ extractionDir, unfinishedDir, spillDir, serialize, onDiscard = () => {} }) {
  if (!extractionDir || !unfinishedDir || !spillDir) throw new Error("extraction disk cache needs extraction, unfinished and spill directories");
  if (typeof serialize !== "function") throw new Error("extraction disk cache needs serialize");
  rmSync(spillDir, { recursive: true, force: true });
  mkdirSync(spillDir, { recursive: true });

  // Files present at the start, by file hash, in directory order.
  const startBySha = new Map();
  const startOrder = [];
  for (const name of jsonFileNames(extractionDir)) {
    const match = EXTRACTION_FILE_RE.exec(name);
    const file = path.join(extractionDir, name);
    let sha = match?.[1] ?? null;
    if (!sha) {
      // A name this cache did not write: read it once to learn its hash.
      const parsed = readCacheFile(file, { onDiscard });
      sha = parsed?.extraction_key?.sha256 ?? null;
      if (!sha) continue;
    }
    if (!startBySha.has(sha)) startBySha.set(sha, []);
    startBySha.get(sha).push(file);
    startOrder.push(file);
  }
  const unfinishedBySha = new Map();
  for (const name of jsonFileNames(unfinishedDir)) {
    const file = path.join(unfinishedDir, name);
    let sha = UNFINISHED_FILE_RE.exec(name)?.[1] ?? null;
    if (!sha) sha = readCacheFile(file, { onDiscard })?.extraction_key?.sha256 ?? null;
    if (sha) unfinishedBySha.set(sha, file);
  }

  const gone = new Set();
  const loadStart = (file) => {
    if (gone.has(file) || !existsSync(file)) return null;
    const extraction = readCacheFile(file, { onDiscard });
    // Unfinished or label-skipped OCR is retried, so it never satisfies a later run.
    // Its key names the wrong reader, so the file is read again under the right one.
    if (!extraction?.extraction_key || isProvisionalExtraction(extraction) || officeReadingNamedByPdfLibrary(extraction)) {
      if (extraction === null) gone.add(file);
      return null;
    }
    return extraction;
  };

  // Reads made in this run: key string -> { file, sha, provisional, key }, in first-set order.
  const runEntries = new Map();
  let spillSeq = 0;
  const loadRun = (entry) => (existsSync(entry.file) ? readCacheFile(entry.file, { onDiscard: () => {} }) : null);

  const startCandidates = (sha) => startBySha.get(sha) || [];

  function startEntryFor(cacheKey) {
    let sha;
    try {
      sha = JSON.parse(cacheKey)[0];
    } catch {
      return undefined;
    }
    const files = startCandidates(sha);
    if (!files.length) return undefined;
    const [, extractor, pdfLibrary, ontologyVersion, rulesVersion] = JSON.parse(cacheKey);
    const direct = path.join(extractionDir, extractionFileName({
      sha256: sha, extractor, pdf_library: pdfLibrary, ontology_version: ontologyVersion, rules_version: rulesVersion,
    }));
    const ordered = files.includes(direct) ? [direct, ...files.filter((file) => file !== direct)] : files;
    for (const file of ordered) {
      const extraction = loadStart(file);
      if (extraction && extractionKeyString(extraction.extraction_key) === cacheKey) return extraction;
    }
    return undefined;
  }

  function* inOrder(files) {
    const yielded = new Set();
    for (const file of files) {
      const extraction = loadStart(file);
      if (!extraction) continue;
      const cacheKey = extractionKeyString(extraction.extraction_key);
      if (yielded.has(cacheKey)) continue;
      yielded.add(cacheKey);
      const run = runEntries.get(cacheKey);
      yield run ? loadRun(run) : extraction;
    }
    return yielded;
  }

  const extractions = {
    get(cacheKey) {
      const run = runEntries.get(cacheKey);
      if (run) return loadRun(run) ?? undefined;
      return startEntryFor(cacheKey);
    },
    has(cacheKey) {
      return this.get(cacheKey) !== undefined;
    },
    set(cacheKey, extraction) {
      const existing = runEntries.get(cacheKey);
      const file = existing && !existing.committed ? existing.file : path.join(spillDir, `${String(spillSeq++).padStart(6, "0")}.json`);
      writeFileSync(file, serialize(extraction));
      runEntries.set(cacheKey, {
        file,
        sha: extraction.extraction_key.sha256,
        key: extraction.extraction_key,
        provisional: isProvisionalExtraction(extraction),
      });
      return this;
    },
    /** Every read of one file, in Map order. */
    forSha(sha) {
      const out = [];
      const walk = inOrder(startCandidates(sha));
      let step = walk.next();
      while (!step.done) {
        if (step.value) out.push(step.value);
        step = walk.next();
      }
      const yielded = step.value;
      for (const [cacheKey, entry] of runEntries) {
        if (entry.sha === sha && !yielded.has(cacheKey)) {
          const extraction = loadRun(entry);
          if (extraction) out.push(extraction);
        }
      }
      return out;
    },
    /** One read at a time, in Map order. The caller should not hold them all. */
    *values() {
      const yielded = yield* inOrder(startOrder);
      for (const [cacheKey, entry] of runEntries) {
        if (yielded.has(cacheKey)) continue;
        const extraction = loadRun(entry);
        if (extraction) yield extraction;
      }
    },
    [Symbol.iterator]() {
      return this.values();
    },
  };

  const unfinished = {
    get(sha) {
      const file = unfinishedBySha.get(sha);
      if (!file || !existsSync(file)) return undefined;
      const extraction = readCacheFile(file, { onDiscard });
      if (!extraction?.extraction_key?.sha256 || !Array.isArray(extraction.pages) || officeReadingNamedByPdfLibrary(extraction)) return undefined;
      return extraction;
    },
  };

  return {
    extractions,
    unfinished,
    /** Reads made in this run, by key string. */
    get runReads() {
      return runEntries.size;
    },
    /** Move this run's reads into the cache: unfinished ones under their file hash. */
    commit() {
      for (const entry of runEntries.values()) {
        if (entry.committed || !existsSync(entry.file)) continue;
        const target = entry.provisional
          ? path.join(unfinishedDir, `${entry.sha}.json`)
          : path.join(extractionDir, extractionFileName(entry.key));
        mkdirSync(path.dirname(target), { recursive: true });
        renameSync(entry.file, target);
        // Still this run's read: lookups after the commit find it where it now is.
        entry.file = target;
        entry.committed = true;
      }
    },
    /** Remove the spill directory once nothing in it is still needed. */
    dispose() {
      if ([...runEntries.values()].every((entry) => entry.committed)) rmSync(spillDir, { recursive: true, force: true });
    },
  };
}

export function createNavigatorObservationState(existingExtractions = [], existingFactProjections = [], unfinishedExtractions = [], { cache = null } = {}) {
  const state = {
    extractions: cache ? cache.extractions : new Map(),
    // The last unfinished read of each file, by hash. An observation never reuses one; a rules change does.
    unfinished: cache ? cache.unfinished : new Map(),
    extraction_runs: 0,
    fact_projections: new Map(),
    fact_projection_runs: 0,
    fact_cache_hits: 0,
  };
  for (const extraction of existingExtractions) {
    // Unfinished or label-skipped OCR is retried, so it never satisfies a later run.
    if (!extraction?.extraction_key || isProvisionalExtraction(extraction)) continue;
    // Its key names the wrong reader, so the file is read again under the right one.
    if (officeReadingNamedByPdfLibrary(extraction)) continue;
    state.extractions.set(extractionKeyString(extraction.extraction_key), extraction);
  }
  for (const entry of existingFactProjections) {
    if (typeof entry?.cache_key !== "string" || !entry.projection) continue;
    state.fact_projections.set(entry.cache_key, entry);
  }
  for (const extraction of unfinishedExtractions) {
    const sha256 = extraction?.extraction_key?.sha256;
    if (!sha256 || !Array.isArray(extraction.pages) || officeReadingNamedByPdfLibrary(extraction)) continue;
    state.unfinished.set(sha256, extraction);
  }
  return state;
}

function extractionsForSha(state, sha256) {
  const entries = typeof state.extractions.forSha === "function"
    ? state.extractions.forSha(sha256)
    : [...state.extractions.values()];
  return entries
    .filter((entry) => entry.extraction_key?.sha256 === sha256)
    .sort((left, right) => extractionKeyString(left.extraction_key).localeCompare(extractionKeyString(right.extraction_key)));
}

async function extractStoredDocument({
  state,
  bytes,
  documentId,
  label = "",
  fetchId,
  contentHash,
  extractor,
  extractorVersion,
  pdfLibraryVersion,
  ontologyVersion,
  rulesVersion,
  extractedAt,
  handoff = null,
}) {
  const sha256 = contentHash.replace(/^sha256:/, "");
  const kind = detectFileKind(bytes);
  // The key names the tier that read the file: the PDF text library for a PDF, the office tier otherwise.
  const keyFor = (extractor) => extractionKey({
    sha256,
    extractorVersion: extractor,
    pdfLibraryVersion: kind === "pdf" ? pdfLibraryVersion : null,
    ontologyVersion,
    rulesVersion,
  });
  const key = keyFor(extractorForKind(kind, extractorVersion));
  const cacheKey = extractionKeyString(key);
  const cached = state.extractions.get(cacheKey);
  // The same bytes may be listed again under a label that lets OCR run.
  if (cached && !isProvisionalExtraction(cached)) {
    notePublisherReading({
      kind: detectFileKind(bytes),
      status: "ok",
      sha256,
      reason: cached.text_truncated ? "text_truncated" : null,
      pages: cached.pages || [],
      sheets: cached.sheets,
      reader: { name: cached.method || "cached", version: "cache" },
      cache: { ocr_pages_reused: cached.page_count || 0, ocr_pages_run: 0, files_discarded: 0 },
    }, { ...(handoff || {}), cache_hit: true });
    return cached;
  }

  const result = await extractor(bytes, { sha256, label, documentId, handoff });
  if (result?.status !== "ok") {
    return { failure: failure("extract_failed", { reason: result?.reason || "unknown" }) };
  }
  if (result.pdf_library && result.pdf_library !== pdfLibraryVersion) {
    return {
      failure: failure("pdf_library_mismatch", {
        expected: pdfLibraryVersion,
        observed: result.pdf_library,
      }),
    };
  }
  const pages = (result.pages || []).map((page) => ({
    ...page,
    fetch_id: fetchId,
    content_hash: contentHash,
    ...assessPageQuality({
      text: page.text,
      ocrRequired: page.ocr_required === true,
      ocrAttempted: page.ocr_attempted === true,
      ocrEngineAvailable: page.ocr_attempted === true,
    }),
  }));
  const receipt = buildExtractionReceipt({ documentId, fetchId, contentHash, pages });
  const extraction = Object.freeze({
    extraction_key: key,
    page_count: pages.length,
    pages_with_text: pages.filter((page) => String(page.text || "").trim()).length,
    ocr_required_pages: Object.freeze(pages.filter((page) => page.ocr_required).map((page) => page.page_number)),
    extracted_at: extractedAt,
    method: result.method || "pdf_text_layer_per_page",
    pages: receipt.pages,
    extraction_receipt: receipt,
    ...(result.ocr_applied_pages ? { ocr_applied_pages: Object.freeze([...result.ocr_applied_pages]) } : {}),
    ...(result.ocr_pending_pages ? { ocr_pending_pages: Object.freeze([...result.ocr_pending_pages]) } : {}),
    ...(result.ocr_given_up_pages?.length ? { ocr_given_up_pages: Object.freeze([...result.ocr_given_up_pages]) } : {}),
    ...(result.ocr_label_skipped ? { ocr_label_skipped: true } : {}),
    ...(kind !== "pdf" && READ_KINDS[kind] ? { file_kind: READ_KINDS[kind].file_kind } : {}),
    ...(result.sheets ? { sheets: result.sheets } : {}),
    ...(result.text_truncated ? { text_truncated: true } : {}),
  });
  state.extractions.set(cacheKey, extraction);
  state.extraction_runs += 1;
  return extraction;
}

function captureReceipt({ requestUrl, result, requestedAt, retrievedAt, accessMode, pdfLibraryVersion = null }) {
  const bytes = result?.bytes || Buffer.alloc(0);
  return Object.freeze({
    access_mode: accessMode,
    request_url: requestUrl,
    final_url: result?.finalUrl || result?.final_url || requestUrl,
    status: result?.status ?? null,
    bytes: bytes.length,
    sha256: bytes.length ? sha256Hex(bytes) : null,
    requested_at: requestedAt,
    retrieved_at: retrievedAt,
    pdf_library_version: pdfLibraryVersion,
  });
}

/** Build the stable public shard shape from already validated observations. */
export function buildProcurementDocumentShard({ subject, observation, rows, failures = [] }) {
  return Object.freeze({
    schema: NAVIGATOR_DOCUMENT_SCHEMA,
    subject: Object.freeze({ ...subject }),
    observation: Object.freeze({ ...observation }),
    rows: Object.freeze(rows.map((row) => Object.freeze({ ...row }))),
    failures: Object.freeze(failures.map((entry) => Object.freeze({ ...entry }))),
  });
}

const READING_ROW_FIELDS = Object.freeze([
  "file_kind", "page_unit", "sheets", "text_truncated", "page_count", "pages_with_text", "ocr_required_pages",
  "ocr_applied_pages", "ocr_pending_pages", "extraction_key", "extractions", "recognized_template", "roles",
  "standing", "evidence_role", "standing_label", "container", "unsectioned_pages", "sections", "events", "facts",
  "abstentions", "reading_receipt", "capture_receipt",
]);

/** A published row's identity and acquisition fields, without anything a reading wrote. */
function withoutReadingFields(row) {
  const kept = { ...row };
  for (const field of READING_ROW_FIELDS) delete kept[field];
  return kept;
}

function publishedSha256(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : null;
}

function comparableSha256(value) {
  const hex = String(value || "").replace(/^sha256:/i, "").toLowerCase();
  return /^[a-f0-9]{64}$/.test(hex) ? hex : null;
}

function isPrivateStoragePath(value) {
  return typeof value === "string" && (
    value.startsWith("/")
    || value.startsWith("file:")
    || /^[A-Za-z]:[\\/]/.test(value)
    || value.includes("/Users/")
    || value.includes("/home/")
    || value.includes("\\Users\\")
  );
}

function withoutPrivatePaths(row) {
  const copy = JSON.parse(JSON.stringify(row));
  for (const [key, value] of Object.entries(copy)) {
    if (typeof value === "string" && /path|file|uri/i.test(key) && isPrivateStoragePath(value)) {
      delete copy[key];
    }
  }
  return Object.freeze(copy);
}

function addendumNumber(label) {
  const match = /\baddend(?:um|a)\s*(?:no\.?|#|:)?\s*(\d+)\b/i.exec(String(label || ""));
  return match ? Number(match[1]) : null;
}

function supersededOrWithdrawn(label, listedLabels) {
  if (/\b(?:withdrawn|superseded)\b/i.test(String(label || ""))) return true;
  const mine = addendumNumber(label);
  const numbers = (listedLabels || []).map((item) => addendumNumber(item)).filter((value) => value != null);
  const newest = numbers.length ? Math.max(...numbers) : null;
  return mine != null && newest != null && mine < newest;
}

function sameNoticeIdentity(subject, notice) {
  if (!subject || !notice) return false;
  if (String(subject.rfp_id ?? "") !== String(notice.rfp_id ?? "")) return false;
  if (String(subject.round_label ?? "") !== String(notice.round_label ?? "")) return false;
  for (const field of ["bpm_id", "epin", "displayed_id", "request_id"]) {
    if (notice[field] == null) continue;
    if (String(subject[field] ?? "") !== String(notice[field])) return false;
  }
  return true;
}

function evidenceCompatible(row, label) {
  if (row?.file_kind === "spreadsheet") {
    // Its evidence is the sheets it lists; it never has a standing or facts.
    return Array.isArray(row.sheets) && row.sheets.length > 0 && hasReadingProvenance(row);
  }
  if (row?.standing !== "solicitation") return false;
  const amendment = addendumNumber(label) != null || /\bamendment\b/i.test(String(label || ""));
  if (amendment) {
    if (row.evidence_role !== "amendment" || row.standing_label !== "amended") return false;
  } else if (row.evidence_role !== "solicitation_scope" || row.standing_label !== "advertised") {
    return false;
  }
  const facts = Array.isArray(row.facts) ? row.facts.length : 0;
  const sections = Array.isArray(row.sections) ? row.sections.length : 0;
  const events = Array.isArray(row.events) ? row.events.length : 0;
  return facts + sections + events > 0 && hasReadingProvenance(row);
}

function hasReadingProvenance(row) {
  const key = row.extraction_key;
  if (!key || typeof key !== "object") return false;
  const pdf = (row.file_kind ?? "pdf") === "pdf";
  for (const field of ["extractor", ...(pdf ? ["pdf_library"] : []), "ontology_version", "rules_version"]) {
    if (typeof key[field] !== "string" || !key[field].trim()) return false;
  }
  return typeof row.acquired_at === "string" && row.acquired_at.trim().length > 0;
}

function priorShardFor(priorShards, id) {
  if (!priorShards) return null;
  const key = String(id);
  if (typeof priorShards.get === "function") return priorShards.get(key) || null;
  return priorShards[key] || null;
}

/**
 * Keep one prior verified reading when a new fetch of the same notice, round,
 * and document fails extraction but the file hash is unchanged. This is not a
 * new extraction: provenance and acquisition age stay on the prior row.
 * Changed bytes, a withdrawn or superseded document, a bad hash, or a reading
 * without compatible standing and evidence are not carried.
 */
export function carryVerifiedSolicitationReading({
  priorShard = null,
  documentId,
  label,
  officialUrl,
  roundLabel,
  sha256,
  notice = null,
  listedLabels = [],
} = {}) {
  const observed = publishedSha256(sha256);
  if (!observed || !priorShard || !Array.isArray(priorShard.rows)) return null;
  const noticeIdentity = {
    rfp_id: notice?.rfp_id ?? priorShard.subject?.rfp_id,
    round_label: roundLabel ?? notice?.round_label,
    bpm_id: notice?.bpm_id,
    epin: notice?.epin,
    displayed_id: notice?.displayed_id,
    request_id: notice?.request_id,
  };
  if (!sameNoticeIdentity(priorShard.subject, noticeIdentity)) return null;
  const prior = priorShard.rows.find((row) => String(row?.document_id) === String(documentId));
  if (!prior) return null;
  const nextLabel = cleanText(label);
  if (!nextLabel || cleanText(prior.label) !== nextLabel) return null;
  if (!officialUrl || String(prior.official_url || "") !== String(officialUrl)) return null;
  if (publishedSha256(prior.sha256) !== observed) return null;
  if (publishedSha256(prior.extraction_key?.sha256) !== observed) return null;
  if (supersededOrWithdrawn(nextLabel, listedLabels)) return null;
  if (!evidenceCompatible(prior, nextLabel)) return null;
  return withoutPrivatePaths(prior);
}

/** A fetch for a re-read that has failed in this many runs is not tried again under the same rules and reader. */
export const REREAD_MAX_TRIES = 3;

/**
 * Why a published row should be read again although its notice was not observed:
 * the fact rules have changed since it was read, it still has pages waiting for
 * OCR, or it names the PDF text library as the reader of a Word or spreadsheet
 * file. Null when the row is current.
 */
export function publishedRowRereadReason(row, { rulesVersion } = {}) {
  if (row?.extraction_key?.rules_version !== rulesVersion) return "rules_version";
  if (row.ocr_pending_pages?.length) return "ocr_pending";
  if (officeReadingNamedByPdfLibrary(row)) return "extractor_name";
  return null;
}

/**
 * A read may not leave a page the published row read by OCR unread. A read by
 * the row's own extractor may not leave more pages unread, or fewer pages OCR
 * read, either; counts from different extractors are not compared because two
 * readers do not flag the same pages as scanned.
 */
function sameReaderLeavesNoMoreUnread(row, reading) {
  const unread = new Set(reading.ocr_required_pages || []);
  if ((row.ocr_applied_pages || []).some((page) => unread.has(page))) return false;
  const count = (pages) => pages?.length ?? 0;
  if (reading.extraction_key?.extractor !== row.extraction_key?.extractor) return true;
  return count(reading.ocr_required_pages) <= count(row.ocr_required_pages)
    && count(reading.ocr_applied_pages) >= count(row.ocr_applied_pages);
}

/**
 * A cached reading of these bytes for the row, if one passes the same-reader
 * no-more-unread rule. Among passing readings the newest is preferred, and one
 * made under the current rules is preferred over one from earlier rules. If no
 * completed reading passes, a rules change may use the last unfinished read of
 * the file. When nothing passes but a cached reading of the bytes was already
 * made by the reader the run would use for this kind, a fetch would give the
 * same reading again, so `sameReaderRejected` is returned instead.
 */
function cachedExtractionForRow(state, row, sha256, { rulesVersion, reason, rowExtractor }) {
  const count = (pages) => pages?.length ?? 0;
  const newestFirst = (entries) => [...entries]
    .sort((left, right) => String(right.extracted_at || "").localeCompare(String(left.extracted_at || "")));
  const completed = extractionsForSha(state, sha256);
  const passing = completed.filter((entry) => sameReaderLeavesNoMoreUnread(row, entry));
  const currentRules = passing.filter((entry) => entry.extraction_key.rules_version === rulesVersion);
  const chosen = newestFirst(currentRules.length ? currentRules : passing)[0] || null;
  if (chosen) {
    // A row waiting for OCR gains nothing from a read that leaves as many pages unread.
    if (reason === "ocr_pending"
      && chosen.extraction_key.extractor === row.extraction_key?.extractor
      && count(chosen.ocr_required_pages) >= count(row.ocr_required_pages)) {
      return { extraction: null, sameReaderRejected: false, rejectedUnfinished: false };
    }
    return { extraction: chosen, sameReaderRejected: false, rejectedUnfinished: false };
  }
  const cachedUnfinished = state.unfinished?.get(sha256) || null;
  const unfinished = reason === "rules_version" ? cachedUnfinished : null;
  if (unfinished && sameReaderLeavesNoMoreUnread(row, unfinished)) {
    return { extraction: unfinished, sameReaderRejected: false, rejectedUnfinished: false };
  }
  const failed = completed.filter((entry) => !sameReaderLeavesNoMoreUnread(row, entry));
  if (cachedUnfinished && !sameReaderLeavesNoMoreUnread(row, cachedUnfinished)) failed.push(cachedUnfinished);
  const sameReaderFailed = failed.filter((entry) => entry.extraction_key?.extractor === rowExtractor);
  return {
    extraction: null,
    sameReaderRejected: sameReaderFailed.length > 0,
    rejectedUnfinished: sameReaderFailed.length > 0 && sameReaderFailed.every(isProvisionalExtraction),
  };
}

function documentSourceFor(url) {
  if (isAllowedNavigatorDocumentUrl(url)) {
    return {
      kind: "document",
      allowedUrl: isAllowedNavigatorDocumentUrl,
      sourceId: NAVIGATOR_SOURCE_ID,
      storageNamespace: NAVIGATOR_STORAGE_NAMESPACE,
      fetchPrefix: "navigator-rfx",
      family: "passport_bid",
    };
  }
  if (isAllowedCityRecordDocumentUrl(url)) {
    return {
      kind: "city_record_document",
      allowedUrl: isAllowedCityRecordDocumentUrl,
      sourceId: CITY_RECORD_SOURCE_ID,
      storageNamespace: CITY_RECORD_STORAGE_NAMESPACE,
      fetchPrefix: "city-record",
      family: "city_record_bid",
    };
  }
  return null;
}

/**
 * Read the rows of one published shard again without observing its notice. A
 * shard stops being observed when its notice leaves the open list, and until
 * this ran its rows kept whatever rules had last read them.
 *
 * Page text comes from the staging cache when it holds the file, which for a
 * rules change includes the last read that left scanned pages unread. Otherwise the
 * file is fetched again from the address on the row and is used only when its
 * hash is the row's: changed bytes are a different document, and reading them
 * belongs to an observation of the notice. A row whose only reason is pages
 * waiting for OCR is fetched only while the run can still run OCR. A row that
 * cannot be read again is left exactly as published and returned in `left`
 * with the reason, marked `tried` when a fetch was made for it. The caller
 * counts those, and a row whose fetch has failed in three runs is not fetched
 * again.
 *
 * A shard without an `observation` was not written by these observers (a
 * reviewed reference shard), and is returned untouched.
 */
export async function rereadPublishedShard({
  shard,
  state,
  httpGet = null,
  projectRoot,
  extractor = readStoredBytes,
  extractorVersion: passedExtractorVersion,
  pdfLibraryVersion: passedPdfLibraryVersion,
  ontologyVersion,
  rulesVersion,
  now = () => new Date().toISOString(),
  nowMilliseconds = () => performance.now(),
  maxDocumentBytes = MAX_DOCUMENT_BYTES,
  mayFetch = () => true,
  mayRunOcr = () => true,
  failedTries = () => 0,
} = {}) {
  const unchanged = { shard, reread: Object.freeze([]), left: Object.freeze([]) };
  if (!shard?.observation || !Array.isArray(shard.rows)) return unchanged;
  if (!shard.rows.some((row) => publishedRowRereadReason(row, { rulesVersion }))) return unchanged;
  const { extractorVersion, pdfLibraryVersion } = await readerCacheVersions(passedExtractorVersion, passedPdfLibraryVersion);
  const rfpId = String(shard.subject?.rfp_id ?? "");
  const reread = [];
  const left = [];
  const rows = [];
  for (const row of shard.rows) {
    const reason = publishedRowRereadReason(row, { rulesVersion });
    if (!reason) {
      rows.push(row);
      continue;
    }
    const documentId = String(row.document_id ?? "");
    const sha256 = comparableSha256(row.sha256);
    const rowExtractor = extractorForRowKind(row.file_kind, extractorVersion);
    const leave = (why, details = {}) => {
      rows.push(row);
      left.push(Object.freeze({ rfp_id: rfpId, document_id: documentId, sha256, acquired_at: row.acquired_at ?? null, reason, extractor: rowExtractor, left: why, ...details }));
    };
    if (!sha256) {
      leave("no_recorded_hash");
      continue;
    }
    const document = { document_id: row.document_id, label: row.label, official_url: row.official_url };

    const cached = cachedExtractionForRow(state, row, sha256, { rulesVersion, reason, rowExtractor });
    const cachedUnfinished = state.unfinished?.get(sha256) || null;
    if (cached.extraction) {
      // The page text does not depend on the fact rules, so the cached read stands under the new ones.
      const extraction = cached.extraction.extraction_key.rules_version === rulesVersion ? cached.extraction : Object.freeze({
        ...cached.extraction,
        extraction_key: Object.freeze({ ...cached.extraction.extraction_key, rules_version: rulesVersion }),
      });
      state.extractions.set(extractionKeyString(extraction.extraction_key), extraction);
      const reading = projectNavigatorDocumentFacts({ document, extraction, state, nowMilliseconds });
      rows.push(Object.freeze({
        ...withoutReadingFields(row),
        ...readingRowFields({ extraction, reading, state, sha256 }),
        ...(row.capture_receipt ? { capture_receipt: row.capture_receipt } : {}),
      }));
      reread.push(Object.freeze({ rfp_id: rfpId, document_id: documentId, sha256, reason, extractor: rowExtractor, source: "cache" }));
      continue;
    }
    // Without OCR in this run a row that OCR read or still waits for it gains nothing from a fetch.
    const hasOcrWork = (row.ocr_applied_pages?.length ?? 0) > 0 || (row.ocr_pending_pages?.length ?? 0) > 0;
    if (hasOcrWork && !mayRunOcr()) {
      leave("ocr_not_run");
      continue;
    }
    if (cached.sameReaderRejected
      && (!cached.rejectedUnfinished || !mayRunOcr())) {
      leave("ocr_regression");
      continue;
    }
    const source = documentSourceFor(row.official_url);
    if (!source) {
      leave("host_rejected");
      continue;
    }
    if (failedTries({ rfp_id: rfpId, document_id: documentId, sha256, reason, extractor: rowExtractor }) >= REREAD_MAX_TRIES) {
      leave("given_up");
      continue;
    }
    if (typeof httpGet !== "function" || !mayFetch()) {
      leave("not_fetched");
      continue;
    }
    const requestedAt = now();
    const response = await httpGet(row.official_url, { kind: source.kind, maxBytes: maxDocumentBytes, allowedUrl: source.allowedUrl });
    const retrievedAt = now();
    const transportFailure = validateTransport(response, { requestUrl: row.official_url, maxBytes: maxDocumentBytes })
      || documentBytesFailure(response);
    if (transportFailure) {
      leave(transportFailure.type, { tried: true, ...(transportFailure.status == null ? {} : { status: transportFailure.status }) });
      continue;
    }
    if (sha256Hex(response.bytes) !== sha256) {
      leave("changed_at_source", { tried: true });
      continue;
    }
    const fetchId = `${source.fetchPrefix}-${rfpId.replace(/^cr-/, "")}-${documentId}-${sha256.slice(0, 12)}`;
    const stored = await fetchAndStoreDocument({
      url: row.official_url,
      sourceId: source.sourceId,
      httpGet: async () => response,
      projectRoot,
      fetchId,
      storageNamespace: source.storageNamespace,
      parserVersion: NAVIGATOR_OBSERVER_VERSION,
    });
    if (!stored.ok || comparableSha256(stored.contentHash) !== sha256) {
      leave("document_store_failed", { tried: true });
      continue;
    }
    const extraction = await extractStoredDocument({
      state,
      bytes: stored.bytes,
      documentId: row.document_id,
      label: row.label,
      fetchId,
      contentHash: stored.contentHash,
      extractor,
      extractorVersion,
      pdfLibraryVersion,
      ontologyVersion,
      rulesVersion,
      extractedAt: retrievedAt,
      handoff: {
        source_record: documentId,
        url: row.official_url,
        vintage: retrievedAt,
        access: "anonymous-direct-http",
        family: source.family,
      },
    });
    if (extraction.failure) {
      leave(extraction.failure.type, { tried: true, ...(extraction.failure.reason ? { detail: extraction.failure.reason } : {}) });
      continue;
    }
    // The same reader leaving more pages unread means its OCR cache was lost, not that the file changed.
    if (!sameReaderLeavesNoMoreUnread(row, extraction)) {
      const progressed = isProvisionalExtraction(extraction)
        && (extraction.ocr_applied_pages?.length ?? 0) > (cachedUnfinished?.ocr_applied_pages?.length ?? 0);
      leave("ocr_regression", progressed ? {} : { tried: true });
      continue;
    }
    const reading = projectNavigatorDocumentFacts({ document, extraction, state, nowMilliseconds });
    rows.push(Object.freeze({
      ...withoutReadingFields(row),
      bytes: stored.bytes.length,
      content_type: headerValue(response.headers, "content-type") || READ_KINDS[detectFileKind(stored.bytes)].content_type,
      acquired_at: retrievedAt,
      raw_object_path: stored.rawObjectPath,
      ...readingRowFields({ extraction, reading, state, sha256 }),
      capture_receipt: captureReceipt({
        requestUrl: row.official_url,
        result: response,
        requestedAt,
        retrievedAt,
        accessMode: "anonymous-direct-http",
        pdfLibraryVersion: extraction.extraction_key.pdf_library,
      }),
    }));
    reread.push(Object.freeze({ rfp_id: rfpId, document_id: documentId, sha256, reason, extractor: rowExtractor, source: "fetch" }));
  }
  if (!reread.length) {
    return { shard, reread: Object.freeze([]), left: Object.freeze(left) };
  }
  return {
    shard: Object.freeze({ ...shard, rows: Object.freeze(rows) }),
    reread: Object.freeze(reread),
    left: Object.freeze(left),
  };
}

function targetRows(targetRfpIds, rfxRows) {
  if (!Array.isArray(targetRfpIds) || targetRfpIds.length === 0 || targetRfpIds.length > MAX_TARGET_RFX_IDS) {
    throw new Error(`targetRfpIds must contain 1-${MAX_TARGET_RFX_IDS} explicit ids`);
  }
  const targets = [...new Set(targetRfpIds.map((value) => String(value).trim()))];
  if (targets.length !== targetRfpIds.length || targets.some((id) => !/^\d{3,}$/.test(id))) {
    throw new Error("targetRfpIds must be unique numeric rfp_id values");
  }
  const index = new Map((rfxRows || []).map((row) => [String(row.rfp_id || "").trim(), row]));
  return targets.map((rfpId) => ({ rfpId, row: index.get(rfpId) || null }));
}

/**
 * Observe up to ten explicitly named RFx rounds. Network and extraction are
 * injected for deterministic tests; production callers use boundedHttpGet and
 * the existing Python page extractor.
 */
export async function observeNavigatorRfxDocuments({
  targetRfpIds,
  rfxRows,
  httpGet,
  projectRoot,
  state = createNavigatorObservationState(),
  extractor = readStoredBytes,
  extractorVersion: passedExtractorVersion,
  pdfLibraryVersion: passedPdfLibraryVersion,
  ontologyVersion,
  rulesVersion,
  now = () => new Date().toISOString(),
  nowMilliseconds = () => performance.now(),
  maxDocumentBytes = MAX_DOCUMENT_BYTES,
  priorShards = null,
} = {}) {
  const { extractorVersion, pdfLibraryVersion } = await readerCacheVersions(passedExtractorVersion, passedPdfLibraryVersion);
  for (const [field, value] of Object.entries({ projectRoot, extractorVersion, pdfLibraryVersion, ontologyVersion, rulesVersion })) {
    if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required`);
  }
  if (typeof httpGet !== "function") throw new Error("httpGet is required");

  const shards = new Map();
  const failures = [];
  const retained = [];
  for (const target of targetRows(targetRfpIds, rfxRows)) {
    if (!target.row) {
      failures.push(failure("unknown_rfp_id", { rfp_id: target.rfpId }));
      continue;
    }

    const navigatorUrl = navigatorUrlForRfpId(target.rfpId);
    const requestedAt = now();
    const navigatorResult = await httpGet(navigatorUrl, {
      kind: "navigator",
      maxBytes: maxDocumentBytes,
      allowedUrl: isAllowedNavigatorUrl,
    });
    const retrievedAt = now();
    const transportFailure = validateTransport(navigatorResult, { requestUrl: navigatorUrl, maxBytes: maxDocumentBytes });
    if (transportFailure) {
      failures.push(failure(transportFailure.type, { rfp_id: target.rfpId, ...transportFailure }));
      continue;
    }

    const html = navigatorResult.bytes.toString("utf8");
    const parsed = parseNavigatorRfxHtml(html, { navigatorUrl });
    if (!parsed.ok) {
      failures.push(failure(parsed.failure.type, { rfp_id: target.rfpId }));
      continue;
    }
    if (normalizedNumericId(parsed.displayed_id) !== normalizedNumericId(target.row.bpm_id)) {
      failures.push(failure("displayed_id_mismatch", {
        rfp_id: target.rfpId,
        expected_bpm_id: String(target.row.bpm_id || ""),
        displayed_id: parsed.displayed_id,
      }));
      continue;
    }

    const rowFailures = [];
    const rows = [];
    let verifiedFetches = 0;
    const listedLabels = parsed.documents.map((document) => document.label);
    const notice = {
      rfp_id: target.rfpId,
      bpm_id: String(target.row.bpm_id),
      epin: String(target.row.epin),
      displayed_id: parsed.displayed_id,
      round_label: parsed.round_label,
    };
    const priorShard = priorShardFor(priorShards, target.rfpId);
    for (const document of parsed.documents) {
      if (!isAllowedNavigatorDocumentUrl(document.official_url)) {
        rowFailures.push(failure("host_rejected", { document_id: document.document_id, request_url: document.official_url }));
        continue;
      }
      const documentRequestedAt = now();
      const response = await httpGet(document.official_url, {
        kind: "document",
        maxBytes: maxDocumentBytes,
        allowedUrl: isAllowedNavigatorDocumentUrl,
      });
      const documentRetrievedAt = now();
      const responseFailure = validateTransport(response, { requestUrl: document.official_url, maxBytes: maxDocumentBytes });
      if (responseFailure) {
        rowFailures.push(failure(responseFailure.type, { document_id: document.document_id, ...responseFailure }));
        continue;
      }
      const bodyFailure = documentBytesFailure(response);
      if (bodyFailure) {
        rowFailures.push(failure(bodyFailure.type, { document_id: document.document_id, status: bodyFailure.status, file_kind: bodyFailure.file_kind }));
        continue;
      }

      const fetchId = `navigator-rfx-${target.rfpId}-${document.document_id}-${sha256Hex(response.bytes).slice(0, 12)}`;
      const stored = await fetchAndStoreDocument({
        url: document.official_url,
        sourceId: NAVIGATOR_SOURCE_ID,
        httpGet: async () => response,
        projectRoot,
        fetchId,
        storageNamespace: NAVIGATOR_STORAGE_NAMESPACE,
        parserVersion: NAVIGATOR_OBSERVER_VERSION,
      });
      if (!stored.ok) {
        rowFailures.push(failure("document_store_failed", { document_id: document.document_id }));
        continue;
      }

      const sha256 = sha256Hex(stored.bytes);
      if (comparableSha256(stored.contentHash) !== sha256) {
        rowFailures.push(failure("bad_hash", { document_id: document.document_id }));
        continue;
      }
      verifiedFetches += 1;
      const extraction = await extractStoredDocument({
        state,
        bytes: stored.bytes,
        documentId: document.document_id,
        label: document.label,
        fetchId,
        contentHash: stored.contentHash,
        extractor,
        extractorVersion,
        pdfLibraryVersion,
        ontologyVersion,
        rulesVersion,
        extractedAt: documentRetrievedAt,
        handoff: {
          source_record: String(document.document_id),
          url: document.official_url,
          vintage: documentRetrievedAt,
          access: "anonymous-direct-http",
          family: "passport_bid",
        },
      });
      if (extraction.failure) {
        rowFailures.push(failure(extraction.failure.type, { document_id: document.document_id, reason: extraction.failure.reason }));
        const carried = carryVerifiedSolicitationReading({
          priorShard,
          documentId: document.document_id,
          label: document.label,
          officialUrl: document.official_url,
          roundLabel: parsed.round_label,
          sha256,
          notice,
          listedLabels,
        });
        if (carried && !rows.some((row) => String(row.document_id) === String(document.document_id))) {
          rows.push(carried);
          retained.push({
            rfp_id: String(target.rfpId),
            document_id: String(document.document_id),
            sha256,
            acquired_at: carried.acquired_at,
          });
        }
        continue;
      }
      const reading = projectNavigatorDocumentFacts({
        document,
        extraction,
        state,
        nowMilliseconds,
      });

      rows.push(Object.freeze({
        document_id: document.document_id,
        label: document.label,
        official_url: document.official_url,
        sha256,
        bytes: stored.bytes.length,
        content_type: headerValue(response.headers, "content-type") || READ_KINDS[detectFileKind(stored.bytes)].content_type,
        acquired_at: documentRetrievedAt,
        access_mode: "anonymous-direct-http",
        raw_object_path: stored.rawObjectPath,
        ...readingRowFields({ extraction, reading, state, sha256 }),
        capture_receipt: captureReceipt({
          requestUrl: document.official_url,
          result: response,
          requestedAt: documentRequestedAt,
          retrievedAt: documentRetrievedAt,
          accessMode: "anonymous-direct-http",
          pdfLibraryVersion: extraction.extraction_key.pdf_library,
        }),
      }));
    }

    const subject = {
      rfp_id: target.rfpId,
      bpm_id: String(target.row.bpm_id),
      epin: String(target.row.epin),
      round_label: parsed.round_label,
      displayed_id: parsed.displayed_id,
      title: target.row.procurement_name || null,
      agency: target.row.agency || null,
      navigator_url: navigatorUrl,
      observed_at: retrievedAt,
      fields: {
        budget: solicitationBudgetFact(parsed.estimated_procurement_value),
      },
    };
    const observation = {
      access_mode: "anonymous-direct-http",
      lot_label: parsed.lot_label,
      round_label: parsed.round_label,
      verified_fetches: verifiedFetches,
      capture_receipt: captureReceipt({
        requestUrl: navigatorUrl,
        result: navigatorResult,
        requestedAt,
        retrievedAt,
        accessMode: "anonymous-direct-http",
      }),
    };
    const shard = buildProcurementDocumentShard({ subject, observation, rows, failures: rowFailures });
    shards.set(target.rfpId, shard);
    failures.push(...rowFailures.map((entry) => failure(entry.type, { rfp_id: target.rfpId, ...entry })));
  }

  const metrics = summarizeNavigatorDocumentFacts([...shards.values()].flatMap((shard) => shard.rows));
  const manifest = Object.freeze({
    schema: NAVIGATOR_MANIFEST_SCHEMA,
    version: 1,
    generated_at: now(),
    representation: "sharded",
    shard_schema: NAVIGATOR_DOCUMENT_SCHEMA,
    ontology_version: ontologyVersion,
    rules_version: rulesVersion,
    row_count: [...shards.values()].reduce((sum, shard) => sum + shard.rows.length, 0),
    shards: Object.freeze([...shards.entries()].map(([rfpId, shard]) => Object.freeze({
      rfp_id: rfpId,
      path: `procurement_documents/rfx-${rfpId}.json`,
      row_count: shard.rows.length,
    }))),
    coverage: Object.freeze({
      documents: metrics.documents,
      pages: metrics.pages,
      contract_book_pages_sectioned: metrics.sectioned_pages,
      facts: metrics.facts,
      events: metrics.events,
      abstentions: metrics.abstentions,
    }),
    cost: Object.freeze({
      model_calls: metrics.model_calls,
      model_tokens: 0,
      ocr_pages: metrics.ocr_pages_selected,
    }),
    measurement: Object.freeze({
      latency_ms: metrics.latency_ms,
      fact_bytes_stored: metrics.stored_bytes,
      cache_hits: metrics.cache_hits,
      cache_misses: metrics.cache_misses,
      per_role: metrics.per_role,
    }),
  });
  return { manifest, shards, failures: Object.freeze(failures), metrics, state, retained: Object.freeze(retained) };
}

export function isAllowedCityRecordDocumentUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:"
      && parsed.hostname === CITY_RECORD_DOCUMENT_HOST
      && parsed.pathname === "/Search/GetFile"
      && /^\d{1,12}$/.test(parsed.searchParams.get("documentId") || "");
  } catch {
    return false;
  }
}

/**
 * Observe public PDF attachments listed directly on City Record Online notice
 * pages (`https://a856-cityrecord.nyc.gov/Search/GetFile?...`). Shares the
 * exact same bounded transport, content-addressed storage, Python text-layer
 * extractor, and deterministic fact reader as PASSPort Navigator rounds.
 */
export async function observeCityRecordNoticeDocuments({
  targets = [],
  httpGet,
  projectRoot,
  state = createNavigatorObservationState(),
  extractor = readStoredBytes,
  extractorVersion: passedExtractorVersion,
  pdfLibraryVersion: passedPdfLibraryVersion,
  ontologyVersion,
  rulesVersion,
  now = () => new Date().toISOString(),
  nowMilliseconds = () => performance.now(),
  maxDocumentBytes = MAX_DOCUMENT_BYTES,
  priorShards = null,
} = {}) {
  const { extractorVersion, pdfLibraryVersion } = await readerCacheVersions(passedExtractorVersion, passedPdfLibraryVersion);
  for (const [field, value] of Object.entries({ projectRoot, extractorVersion, pdfLibraryVersion, ontologyVersion, rulesVersion })) {
    if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required`);
  }
  if (typeof httpGet !== "function") throw new Error("httpGet is required");

  const shards = new Map();
  const failures = [];
  const retained = [];
  for (const target of targets) {
    const requestId = String(target?.requestId || "").trim();
    if (!/^\d{11}$/.test(requestId)) {
      failures.push(failure("invalid_request_id", { request_id: requestId }));
      continue;
    }
    const shardId = `cr-${requestId}`;
    const officialNoticeUrl = String(target.officialNoticeUrl || `https://${CITY_RECORD_DOCUMENT_HOST}/RequestDetail/${requestId}`);
    const files = Array.isArray(target.files) ? target.files : [];
    const rows = [];
    const rowFailures = [];
    const retrievedAt = now();
    let verifiedFetches = 0;
    const listedLabels = files.map((file) => cleanText(file?.name || file?.label || ""));
    const priorShard = priorShardFor(priorShards, shardId);
    const notice = {
      rfp_id: shardId,
      request_id: requestId,
      round_label: "City Record",
    };

    for (const file of files) {
      const documentId = String(file?.document_id || "").trim();
      const officialUrl = String(file?.official_url || "").trim();
      const label = cleanText(file?.name || file?.label || `Document ${documentId}`);
      if (!/^\d{1,12}$/.test(documentId) || !isAllowedCityRecordDocumentUrl(officialUrl)) {
        rowFailures.push(failure("host_rejected", { document_id: documentId, request_url: officialUrl }));
        continue;
      }
      if (file?.page_state === "oversize" || (Number.isInteger(file?.size_bytes) && file.size_bytes > maxDocumentBytes)) {
        rowFailures.push(failure("oversize_declared", { document_id: documentId, bytes: file.size_bytes ?? null, limit: maxDocumentBytes }));
        continue;
      }
      const documentRequestedAt = now();
      const response = await httpGet(officialUrl, {
        kind: "city_record_document",
        maxBytes: maxDocumentBytes,
        allowedUrl: isAllowedCityRecordDocumentUrl,
      });
      const documentRetrievedAt = now();
      const responseFailure = validateTransport(response, { requestUrl: officialUrl, maxBytes: maxDocumentBytes });
      if (responseFailure) {
        rowFailures.push(failure(responseFailure.type, { document_id: documentId, ...responseFailure }));
        continue;
      }
      const bodyFailure = documentBytesFailure(response);
      if (bodyFailure) {
        rowFailures.push(failure(bodyFailure.type, { document_id: documentId, status: bodyFailure.status, file_kind: bodyFailure.file_kind }));
        continue;
      }

      const fetchId = `city-record-${requestId}-${documentId}-${sha256Hex(response.bytes).slice(0, 12)}`;
      const stored = await fetchAndStoreDocument({
        url: officialUrl,
        sourceId: CITY_RECORD_SOURCE_ID,
        httpGet: async () => response,
        projectRoot,
        fetchId,
        storageNamespace: CITY_RECORD_STORAGE_NAMESPACE,
        parserVersion: NAVIGATOR_OBSERVER_VERSION,
      });
      if (!stored.ok) {
        rowFailures.push(failure("document_store_failed", { document_id: documentId }));
        continue;
      }

      const sha256 = sha256Hex(stored.bytes);
      if (comparableSha256(stored.contentHash) !== sha256) {
        rowFailures.push(failure("bad_hash", { document_id: documentId }));
        continue;
      }
      verifiedFetches += 1;
      const extraction = await extractStoredDocument({
        state,
        bytes: stored.bytes,
        documentId,
        label,
        fetchId,
        contentHash: stored.contentHash,
        extractor,
        extractorVersion,
        pdfLibraryVersion,
        ontologyVersion,
        rulesVersion,
        extractedAt: documentRetrievedAt,
        handoff: {
          source_record: documentId,
          url: officialUrl,
          vintage: documentRetrievedAt,
          access: "anonymous-direct-http",
          family: "city_record_bid",
        },
      });
      if (extraction.failure) {
        rowFailures.push(failure(extraction.failure.type, { document_id: documentId, reason: extraction.failure.reason }));
        const carried = carryVerifiedSolicitationReading({
          priorShard,
          documentId,
          label,
          officialUrl,
          roundLabel: "City Record",
          sha256,
          notice,
          listedLabels,
        });
        if (carried && !rows.some((row) => String(row.document_id) === String(documentId))) {
          rows.push(carried);
          retained.push({
            rfp_id: shardId,
            document_id: String(documentId),
            sha256,
            acquired_at: carried.acquired_at,
          });
        }
        continue;
      }
      const docMeta = { document_id: documentId, label, official_url: officialUrl };
      const reading = projectNavigatorDocumentFacts({
        document: docMeta,
        extraction,
        state,
        nowMilliseconds,
      });

      rows.push(Object.freeze({
        document_id: documentId,
        label,
        official_url: officialUrl,
        sha256,
        bytes: stored.bytes.length,
        content_type: headerValue(response.headers, "content-type") || READ_KINDS[detectFileKind(stored.bytes)].content_type,
        acquired_at: documentRetrievedAt,
        access_mode: "anonymous-direct-http",
        raw_object_path: stored.rawObjectPath,
        ...readingRowFields({ extraction, reading, state, sha256 }),
        capture_receipt: captureReceipt({
          requestUrl: officialUrl,
          result: response,
          requestedAt: documentRequestedAt,
          retrievedAt: documentRetrievedAt,
          accessMode: "anonymous-direct-http",
          pdfLibraryVersion: extraction.extraction_key.pdf_library,
        }),
      }));
    }

    if (rows.length > 0 || verifiedFetches > 0) {
      const subject = {
        rfp_id: shardId,
        request_id: requestId,
        source_publisher: CITY_RECORD_SOURCE_ID,
        round_label: "City Record",
        title: target.title || null,
        agency: target.agency || null,
        navigator_url: null,
        official_notice_url: officialNoticeUrl,
        observed_at: retrievedAt,
      };
      const observation = {
        access_mode: "anonymous-direct-http",
        source_publisher: CITY_RECORD_SOURCE_ID,
        verified_fetches: verifiedFetches,
      };
      shards.set(shardId, buildProcurementDocumentShard({ subject, observation, rows, failures: rowFailures }));
    }
    failures.push(...rowFailures.map((entry) => failure(entry.type, { rfp_id: shardId, ...entry })));
  }

  return { shards, failures: Object.freeze(failures), state, retained: Object.freeze(retained) };
}

function isLoginRedirectLocation(value) {
  return /\/usr\/login|login\.aspx/i.test(String(value || ""));
}

/**
 * Bounded stateless observation of open PASSPort RFx detail pages (including
 * PASSPort-native rounds with no City Record notice join). Extracts scope
 * description, buyer contact, key dates, allowed public document links, and
 * observed access_state (`public_viewable` vs `access_required`), without
 * downloading PDF bytes or following login redirects.
 */
export async function observeOpenPassportRfxDetails({
  rfxRows = [],
  httpGet,
  now = () => new Date().toISOString(),
  maxRounds = 50,
  maxBytes = MAX_DOCUMENT_BYTES,
} = {}) {
  if (typeof httpGet !== "function") throw new Error("httpGet is required");
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 100) {
    throw new Error(`maxRounds must be an integer between 1 and 100, got ${String(maxRounds)}`);
  }

  const byRfpId = new Map();
  for (const row of rfxRows || []) {
    const rfpId = String(row?.rfp_id || "").trim();
    const epin = String(row?.epin || "").trim();
    const epinNorm = String(row?.epin_norm || epin).replace(/[^A-Za-z0-9]/g, "").toUpperCase();
    if (!/^\d{3,}$/.test(rfpId) || !epinNorm) continue;
    if (!byRfpId.has(rfpId)) {
      byRfpId.set(rfpId, {
        rfp_id: rfpId,
        epin: epin || epinNorm,
        epin_norm: epinNorm,
        bpm_id: row?.bpm_id != null && String(row.bpm_id).trim() ? String(row.bpm_id).trim() : null,
      });
    }
  }

  const ordered = [...byRfpId.values()].sort((left, right) => (
    left.epin_norm.localeCompare(right.epin_norm) || left.rfp_id.localeCompare(right.rfp_id)
  ));
  const selected = ordered.slice(0, maxRounds);
  const truncatedCount = Math.max(0, ordered.length - selected.length);
  const records = [];
  const failures = [];
  let observedCount = 0;
  let accessRequiredCount = 0;
  let failedCount = 0;

  for (const candidate of selected) {
    const rfxId = `rfx:${candidate.epin_norm}:${candidate.rfp_id}`;
    const navigatorUrl = navigatorUrlForRfpId(candidate.rfp_id);
    const result = await httpGet(navigatorUrl, {
      kind: "navigator",
      maxBytes,
      allowedUrl: isAllowedNavigatorUrl,
    });
    const observedAt = now();
    const locationHeader = headerValue(result?.headers, "location") || "";
    const transportFailure = validateTransport(result, { requestUrl: navigatorUrl, maxBytes });
    if (transportFailure) {
      const loginRedirect = transportFailure.type === "redirect_rejected"
        && (isLoginRedirectLocation(transportFailure.final_url) || isLoginRedirectLocation(locationHeader));
      if (loginRedirect) {
        accessRequiredCount += 1;
        records.push(Object.freeze({
          rfx_id: rfxId,
          rfp_id: candidate.rfp_id,
          bpm_id: candidate.bpm_id,
          epin: candidate.epin,
          displayed_id: null,
          lot_label: null,
          round_label: null,
          navigator_url: navigatorUrl,
          observed_at: observedAt,
          status: "access_required",
          access_state: "access_required",
          description: null,
          contact: null,
          dates: Object.freeze({
            release_label: null,
            release: null,
            due: null,
            questions_due: null,
            bid_opening: null,
          }),
          estimated_procurement_value: null,
          document_state: "access_required",
          documents: Object.freeze([]),
        }));
      } else {
        failedCount += 1;
        failures.push(failure(transportFailure.type, {
          rfx_id: rfxId,
          rfp_id: candidate.rfp_id,
          ...transportFailure,
        }));
      }
      continue;
    }

    const html = result.bytes.toString("utf8");
    const parsed = parseNavigatorRfxHtml(html, { navigatorUrl });
    if (!parsed.ok) {
      if (parsed.failure?.type === "access_required") {
        accessRequiredCount += 1;
        records.push(Object.freeze({
          rfx_id: rfxId,
          rfp_id: candidate.rfp_id,
          bpm_id: candidate.bpm_id,
          epin: candidate.epin,
          displayed_id: null,
          lot_label: null,
          round_label: null,
          navigator_url: navigatorUrl,
          observed_at: observedAt,
          status: "access_required",
          access_state: "access_required",
          description: null,
          contact: null,
          dates: Object.freeze({
            release_label: null,
            release: null,
            due: null,
            questions_due: null,
            bid_opening: null,
          }),
          estimated_procurement_value: null,
          document_state: "access_required",
          documents: Object.freeze([]),
        }));
      } else {
        failedCount += 1;
        failures.push(failure(parsed.failure.type, { rfx_id: rfxId, rfp_id: candidate.rfp_id }));
      }
      continue;
    }

    if (
      candidate.bpm_id
      && normalizedNumericId(parsed.displayed_id) !== normalizedNumericId(candidate.bpm_id)
    ) {
      failedCount += 1;
      failures.push(failure("displayed_id_mismatch", {
        rfx_id: rfxId,
        rfp_id: candidate.rfp_id,
        expected_bpm_id: candidate.bpm_id,
        displayed_id: parsed.displayed_id,
      }));
      continue;
    }

    const documents = Object.freeze(
      parsed.documents.filter((doc) => isAllowedNavigatorDocumentUrl(doc.official_url)),
    );
    observedCount += 1;
    records.push(Object.freeze({
      rfx_id: rfxId,
      rfp_id: candidate.rfp_id,
      bpm_id: candidate.bpm_id,
      epin: candidate.epin,
      displayed_id: parsed.displayed_id,
      lot_label: parsed.lot_label,
      round_label: parsed.round_label,
      navigator_url: navigatorUrl,
      observed_at: observedAt,
      status: "observed",
      access_state: "public_viewable",
      description: parsed.detail.description,
      contact: parsed.detail.contact,
      dates: parsed.detail.dates,
      estimated_procurement_value: parsed.estimated_procurement_value,
      document_state: documents.length ? "listed" : "none_listed",
      documents,
    }));
  }

  return Object.freeze({
    schema: NAVIGATOR_RFX_OBSERVATION_SCHEMA,
    observed_at: now(),
    total_candidates: ordered.length,
    observed_count: observedCount,
    access_required_count: accessRequiredCount,
    failed_count: failedCount,
    truncated_count: truncatedCount,
    records: Object.freeze(records),
    failures: Object.freeze(failures),
  });
}
