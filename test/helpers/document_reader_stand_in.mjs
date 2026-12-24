/**
 * A document reader for tests. It fulfils the contract from fixed readings:
 * a map from file hash to reading, or a reading built from page texts.
 * It does not run Python, pdftotext, pdftoppm or tesseract.
 *
 * Point CITYSCROLL_DOCUMENT_READER at this file, then call `withStandIn`
 * around the code under test. Each async chain keeps its own readings.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DOCUMENT_READER_CONTRACT, DOCUMENT_READING_SCHEMA } from "../../warehouse/lib/document_reader_contract.mjs";

export { DOCUMENT_READER_CONTRACT, DOCUMENT_READING_SCHEMA };
export const readerIdentity = Object.freeze({ name: "stand-in", version: "1" });
export const STAND_IN_READER_PATH = fileURLToPath(import.meta.url);
export const STAND_IN_TEXT_LAYER = "stand-in-text 1";

const CASES_PATH = path.join(path.dirname(STAND_IN_READER_PATH), "../fixtures/document-reader-conformance/cases.json");

const store = new AsyncLocalStorage();

export function withStandIn(config, fn) {
  return store.run(config, fn);
}

function hashOf(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function countsFor(pages, sheets, extra = {}) {
  const having = (...methods) => pages.filter((page) => methods.includes(page.method)).length;
  return {
    pages_text_layer: having("text_layer", "docx_xml"),
    pages_ocr: having("ocr"),
    pages_without_text: having("none"),
    pages_ocr_pending: extra.pages_ocr_pending ?? 0,
    pages_ocr_failed: extra.pages_ocr_failed ?? 0,
    sheets: sheets.length,
  };
}

/**
 * A contract reading whose page text is the strings given. `pages` entries are
 * strings or `{ text, method, ocr_required, layout_text }`.
 */
export function readingFromPageTexts({
  sha256,
  bytes,
  kind = "pdf",
  pages = [],
  sheets = [],
  tables = [],
  status = "ok",
  reason = null,
  textLayer = "stand-in-text 1",
  ocr = null,
  ocrPending = [],
  ocrGivenUp = [],
  ocrLabelSkipped = false,
  pagesOcrPending = 0,
  pagesOcrFailed = 0,
  ocrPagesRun = 0,
  pdfTextMode = null,
  layoutEndsWithFormFeed = false,
} = {}) {
  const builtPages = pages.map((page, index) => {
    if (typeof page === "string") {
      const method = kind === "docx" ? "docx_xml" : kind === "xlsx" ? "xlsx_cells" : "text_layer";
      return {
        page_number: index + 1,
        text: page,
        method,
        ocr_required: false,
        ...(kind === "pdf" ? { ocr_attempted: false, layout_text: page } : {}),
      };
    }
    const method = page.method ?? (kind === "docx" ? "docx_xml" : kind === "xlsx" ? "xlsx_cells" : (page.text ? "text_layer" : "none"));
    return {
      page_number: index + 1,
      text: page.text ?? "",
      method,
      ocr_required: page.ocr_required ?? (method === "none" || method === "ocr"),
      ...(kind === "pdf" ? {
        ocr_attempted: page.ocr_attempted ?? method === "ocr",
        layout_text: page.layout_text ?? (method === "text_layer" ? page.text ?? "" : ""),
        ...(method === "ocr" ? { text_layer_text: page.text_layer_text ?? "" } : {}),
      } : {}),
    };
  });
  const applied = builtPages.filter((page) => page.method === "ocr").map((page) => page.page_number);
  const readable = status === "ok" || status === "partial";
  return {
    schema: DOCUMENT_READING_SCHEMA,
    sha256,
    bytes,
    kind,
    status,
    reason: status === "ok" && !ocrLabelSkipped ? null : reason,
    page_count: readable ? builtPages.length : 0,
    pages: readable ? builtPages : [],
    sheets: readable && kind === "xlsx" ? sheets : [],
    tables: readable ? tables : [],
    ocr_applied_pages: applied,
    ocr_pending_pages: ocrPending,
    ocr_given_up_pages: ocrGivenUp,
    ocr_label_skipped: ocrLabelSkipped,
    counts: countsFor(readable ? builtPages : [], readable && kind === "xlsx" ? sheets : [], {
      pages_ocr_pending: pagesOcrPending,
      pages_ocr_failed: pagesOcrFailed,
    }),
    reader: { text_layer: textLayer, ocr },
    layout_ends_with_form_feed: layoutEndsWithFormFeed,
    ...(pdfTextMode && pdfTextMode !== "layout" ? { pdf_text_mode: pdfTextMode } : {}),
    cache: { text_layer: "off", ocr_pages_reused: 0, ocr_pages_run: ocrPagesRun, files_discarded: 0 },
  };
}

function lookup(config, digest) {
  if (!config) return null;
  if (config.byHash instanceof Map) return config.byHash.get(digest) ?? null;
  if (config.byHash && Object.hasOwn(config.byHash, digest)) return config.byHash[digest];
  return null;
}

export async function readerStatus() {
  const config = store.getStore() ?? {};
  return {
    text_layer: config.textLayer ?? "stand-in-text 1",
    ocr: config.ocr === undefined ? "stand-in-ocr" : config.ocr,
  };
}

let conformanceCases = null;
const conformanceCacheHits = new Set();
function loadConformanceCases() {
  if (!conformanceCases) conformanceCases = JSON.parse(readFileSync(CASES_PATH, "utf8"));
  return conformanceCases;
}

function sheetFromExpect(sheet, index) {
  const rows = sheet.rows.map((row) => row.map(String));
  const columns = rows.reduce((most, row) => Math.max(most, row.length), 0);
  return {
    index: index + 1,
    name: sheet.name,
    hidden: sheet.hidden,
    row_count: rows.length,
    column_count: columns,
    rows,
    truncated: false,
  };
}

/** A reading that meets one conformance case. The words are the case's own list. */
export function readingFromConformanceCase(item, request) {
  const expect = item.expect || {};
  const kind = expect.kind || "unknown";
  const status = expect.status || "unsupported";
  const sheets = (expect.sheets || []).map(sheetFromExpect);
  const pages = (expect.pages || []).map((page) => {
    const method = page.methods[0];
    const text = page.empty ? "" : (sheets[page.page_number - 1]
      ? sheets[page.page_number - 1].rows.map((row) => row.join("\t")).join("\n")
      : (page.words || []).join(" "));
    return {
      text,
      method,
      ocr_required: page.ocr_required ?? (method === "ocr" || method === "none"),
      layout_text: (page.layout_words || page.words || []).join(" "),
      ...(method === "ocr" ? { text_layer_text: "", ocr_attempted: true } : {}),
    };
  });
  const pending = expect.ocr_pending_pages || [];
  return readingFromPageTexts({
    sha256: request.sha256,
    bytes: request.bytes.length,
    kind,
    pages: status === "failed" || status === "unsupported" ? [] : pages,
    sheets,
    tables: expect.tables || [],
    status,
    reason: expect.reason === null ? null : (expect.reason === "stated" || !expect.reason ? "stand_in" : expect.reason),
    textLayer: STAND_IN_TEXT_LAYER,
    ocr: (expect.ocr_applied_pages || []).length ? "stand-in-ocr" : null,
    ocrPending: pending,
    pagesOcrPending: pending.length,
    ocrPagesRun: (expect.ocr_applied_pages || []).length,
    pdfTextMode: request.pdfTextMode,
  });
}

function conformanceItem(request) {
  const { documents, cases } = loadConformanceCases();
  const digest = hashOf(request.bytes);
  const name = Object.keys(documents).find((item) => documents[item].sha256 === digest);
  const matches = cases.filter((item) => {
    if (item.document !== name || item.expect?.throws) return false;
    const wanted = item.request?.ocr;
    if (!wanted) return (request.ocr?.mode ?? "off") === "off";
    if (request.ocr?.mode !== wanted.mode) return false;
    if ("maxNewPages" in wanted) return request.ocr?.maxNewPages === wanted.maxNewPages;
    return request.ocr?.maxNewPages === undefined;
  });
  matches.sort((left, right) => (right.expect?.pages?.length || 0) - (left.expect?.pages?.length || 0));
  return matches[0] ?? null;
}

/** Read the conformance fixtures from their cases. No document tool is run. */
export async function conformanceReadDocument(request) {
  const digest = hashOf(request.bytes);
  if (request.sha256 && request.sha256 !== digest) {
    throw new Error(`sha256 does not match the bytes: given ${request.sha256}, computed ${digest}`);
  }
  const item = conformanceItem(request);
  const cacheKey = request.cacheDir ? `${request.cacheDir}\0${digest}` : null;
  const textLayerCache = !cacheKey ? "off" : (conformanceCacheHits.has(cacheKey) ? "hit" : "miss");
  if (cacheKey && textLayerCache === "miss") conformanceCacheHits.add(cacheKey);
  const finish = (reading) => {
    reading.cache = { ...reading.cache, text_layer: textLayerCache };
    return reading;
  };
  if (!item) {
    return finish(readingFromPageTexts({
      sha256: digest, bytes: request.bytes.length, kind: "unknown", status: "unsupported", reason: "unknown_signature", pages: [],
    }));
  }
  return finish(readingFromConformanceCase(item, { ...request, sha256: digest }));
}

export async function readDocument(request) {
  const digest = hashOf(request.bytes);
  if (request.sha256 && request.sha256 !== digest) {
    throw new Error(`sha256 does not match the bytes: given ${request.sha256}, computed ${digest}`);
  }
  const config = store.getStore() ?? {};
  if (typeof config.read === "function") return config.read(request);
  const fixed = lookup(config, digest);
  if (fixed) return typeof fixed === "function" ? fixed(request) : fixed;
  if (process.env.CITYSCROLL_STAND_IN_MODE === "conformance") return conformanceReadDocument({ ...request, sha256: digest });
  const status = await readerStatus();
  return readingFromPageTexts({
    sha256: digest,
    bytes: request.bytes.length,
    kind: "unknown",
    status: "unsupported",
    reason: "unknown_signature",
    textLayer: status.text_layer,
    ocr: status.ocr,
    pages: [],
  });
}
