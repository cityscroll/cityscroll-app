/**
 * One reader for a PDF or office file: per-page text, the pages it could not
 * read, optional offline OCR for those pages, and the cells of a workbook.
 *
 * Each tier (text layer, OCR, DOCX, XLSX) has its own cache under the file's SHA-256.
 * A cache key never encodes what a caller asked for, so a read made without
 * OCR is reused by, and never stands in for, a later read made with it.
 *
 * This file is the entry point for every read and also holds the built-in
 * reader, one implementation of document_reader_contract.mjs. When an external
 * reader is configured, `readDocument` hands the document to it instead.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DOCUMENT_READING_SCHEMA, validateDocumentReading, validateReaderStatus } from "./document_reader_contract.mjs";
import { BUILT_IN_READER_IDENTITY, resolveDocumentReader } from "./document_reader_provider.mjs";
import {
  SELECTIVE_OCR_EXTRACTOR_SUFFIX,
  assertOcrBinariesAvailable,
  ocrSinglePdfPage,
  readCacheFile,
  runSelectiveOcrOnPdf,
  writeCacheFile,
} from "./selective_ocr.mjs";
import {
  detectPdfLibraryVersionViaPython,
  extractPdfPagesViaPython,
  pdfPageExtractorPython,
} from "./seqra_document_extraction.mjs";

export { DOCUMENT_READING_SCHEMA };
const CACHE_SCHEMA = "cityscroll.document_reading_cache.v1";

const LIB = path.dirname(fileURLToPath(import.meta.url));
const DOCX_EXTRACT_SCRIPT = path.join(LIB, "attachment_text_extract.py");
const XLSX_EXTRACT_SCRIPT = path.join(LIB, "xlsx_cells.py");
// Cached text is reused only under the name that produced it. Give an extractor a
// new name when its output changes; for a workbook that includes changing a limit.
export const PDF_EXTRACTOR_VERSION = "seqra_document_page_extract.py.v1";
export const OFFICE_EXTRACTOR_VERSIONS = Object.freeze({
  docx: "attachment_text_extract.py.v1",
  xlsx: "xlsx_cells.py.v1",
});
// The Word cache now includes native tables, and the workbook cache preserves
// leading-zero masks from xl/styles.xml. Their published extractor identities
// remain unchanged.
const TIER_EXTRACTORS = Object.freeze({
  text_layer: PDF_EXTRACTOR_VERSION,
  ...OFFICE_EXTRACTOR_VERSIONS,
  docx: "attachment_text_extract.py.v2",
  xlsx: "xlsx_cells.py.v2",
});
// The DOCX script cuts its text at 50,000 characters and ends it with "…"
// without saying so. Trailing whitespace is stripped before the mark, hence the
// margin. A whole document of this length that ends in "…" reads as truncated.
const DOCX_TRUNCATION_FLOOR = 49_990;

/** SHA-256 of the bytes as lowercase hex. */
function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Entry names listed in a ZIP central directory; empty when there is none. */
function zipEntryNames(buf) {
  const end = buf.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
  if (end < 0 || end + 22 > buf.length) return [];
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const names = [];
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) break;
    const nameLength = buf.readUInt16LE(at + 28);
    names.push(buf.toString("utf8", at + 46, at + 46 + nameLength));
    at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return names;
}

/**
 * File kind from the byte signature alone: `pdf`, `docx`, `xlsx`, `doc` (any
 * legacy Office file, Word or not) or `unknown`.
 */
export function detectFileKind(buf) {
  const head = buf.subarray(0, 5).toString("latin1");
  if (head === "%PDF-") return "pdf";
  if (head.startsWith("PK\x03\x04")) {
    const names = zipEntryNames(buf);
    if (names.includes("word/document.xml")) return "docx";
    if (names.includes("xl/workbook.xml")) return "xlsx";
  }
  if (buf.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))) return "doc";
  return "unknown";
}

const PDF_TEXT_MODES = new Set(["layout", "poppler_reading_order", "pypdf_reading_order"]);
const detectedPdfLibraryVersions = new Map();

const UNSUPPORTED_REASONS = Object.freeze({
  doc: "legacy_office_file",
  unknown: "unknown_signature",
});

/** Cached value for this tier and file, or null. */
function readCache(file, tier, sha256, onDiscard) {
  const entry = file && existsSync(file) ? readCacheFile(file, { onDiscard }) : null;
  const matches = entry?.schema === CACHE_SCHEMA && entry.tier === tier && entry.sha256 === sha256
    && entry.extractor === TIER_EXTRACTORS[tier];
  return matches ? entry.value ?? null : null;
}

function writeCache(file, tier, sha256, value) {
  if (file) writeCacheFile(file, `${JSON.stringify({ schema: CACHE_SCHEMA, tier, extractor: TIER_EXTRACTORS[tier], sha256, value })}\n`);
}

/** Run one extractor script on stdin bytes and parse the JSON it prints. */
function runExtractScript(args, bytes, maxBuffer) {
  const result = spawnSync(pdfPageExtractorPython(), args, { input: bytes, maxBuffer, timeout: 90_000 });
  if (result.status !== 0) {
    const detail = result.error?.message || result.stderr?.toString("utf8") || `exit ${result.status}`;
    return { status: "extract_failed", reason: `subprocess_error:${detail.slice(0, 200)}` };
  }
  try {
    return JSON.parse(result.stdout.toString("utf8"));
  } catch {
    return { status: "extract_failed", reason: "subprocess_output_not_json" };
  }
}

const extractDocxViaPython = (bytes) => runExtractScript([DOCX_EXTRACT_SCRIPT, "--kind", "docx"], bytes, 16 * 1024 * 1024);
const extractXlsxViaPython = (bytes) => runExtractScript([XLSX_EXTRACT_SCRIPT], bytes, 256 * 1024 * 1024);

function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

/** Assemble the frozen reading and derive its page counts. */
function buildReading({
  sha256, length, kind, status, reason = null, pages = [], sheets = [], tables = [],
  pending = 0, failed = 0, ocrPages = {}, textLayer = null, ocr = null, cache,
  layoutEndsWithFormFeed = false, pdfTextMode = "layout", outline = null, pageImages = null,
}) {
  const byMethod = (...methods) => pages.filter((page) => methods.includes(page.method)).length;
  return deepFreeze({
    schema: DOCUMENT_READING_SCHEMA,
    sha256,
    bytes: length,
    kind,
    status,
    reason,
    page_count: pages.length,
    pages,
    sheets,
    // Native tables the tier recovered from the same read (DOCX only; empty elsewhere).
    tables,
    // Pages OCR changed, pages a later read will try again, and pages it no longer tries.
    ocr_applied_pages: ocrPages.applied ?? [],
    ocr_pending_pages: ocrPages.pending ?? [],
    ocr_given_up_pages: ocrPages.givenUp ?? [],
    ocr_label_skipped: ocrPages.labelSkipped ?? false,
    counts: {
      pages_text_layer: byMethod("text_layer", "docx_xml"),
      pages_ocr: byMethod("ocr"),
      pages_without_text: byMethod("none"),
      pages_ocr_pending: pending,
      pages_ocr_failed: failed,
      sheets: sheets.length,
    },
    reader: { text_layer: textLayer, ocr },
    layout_ends_with_form_feed: layoutEndsWithFormFeed === true,
    ...(Array.isArray(outline) && outline.length ? { outline } : {}),
    ...(pageImages && Object.keys(pageImages).length ? { page_images: pageImages } : {}),
    ...(pdfTextMode !== "layout" ? { pdf_text_mode: pdfTextMode } : {}),
    cache: { text_layer: "off", ocr_pages_reused: 0, ocr_pages_run: 0, files_discarded: 0, ...cache },
  });
}

async function readPdf({ buf, sha256, label, cacheDir, ocr, extractPdfImpl, ocrPageImpl, pdfLibraryVersion, pdfTextMode }) {
  const base = { sha256, length: buf.length, kind: "pdf", pdfTextMode };
  // Detection starts a subprocess, so it runs once per process, not once per document.
  if (pdfLibraryVersion == null && !detectedPdfLibraryVersions.has(pdfTextMode)) {
    detectedPdfLibraryVersions.set(pdfTextMode, detectPdfLibraryVersionViaPython(pdfTextMode));
  }
  const version = pdfLibraryVersion ?? detectedPdfLibraryVersions.get(pdfTextMode);
  const cacheVersion = pdfTextMode === "layout" ? version : `${version}:${pdfTextMode}`;
  // An undetected library has no version to key on, so nothing is cached.
  const layerFile = cacheDir && version !== "unavailable"
    ? path.join(cacheDir, "text-layer", `${sha256}.${sha256Hex(cacheVersion).slice(0, 12)}.json`)
    : null;
  const cache = { text_layer: "off", files_discarded: 0 };
  let extraction = readCache(layerFile, "text_layer", sha256, () => { cache.files_discarded += 1; });
  if (!Array.isArray(extraction?.pages)) extraction = null;
  if (cacheDir) cache.text_layer = extraction ? "hit" : "miss";
  if (!extraction) {
    extraction = await extractPdfImpl(buf, pdfTextMode);
    const ok = extraction?.status === "ok" && extraction.pages?.length > 0;
    if (!ok) {
      const reason = extraction?.status === "ok" ? "pdf_no_pages" : extraction?.reason || "extract_failed";
      return buildReading({ ...base, status: "failed", reason, textLayer: extraction?.pdf_library ?? version, cache });
    }
    // A library replaced since its version was detected must not be cached under the old one.
    if ((extraction.pdf_library ?? version) === version) writeCache(layerFile, "text_layer", sha256, extraction);
  }

  const textLayer = extraction.pdf_library ?? version;
  const toPages = (source, applied = []) => source.map((page) => ({
    ...page,
    text: String(page.text || ""),
    method: applied.includes(page.page_number) ? "ocr" : page.ocr_required || !page.text ? "none" : "text_layer",
    ocr_required: page.ocr_required === true,
    ocr_attempted: page.ocr_attempted === true,
  }));
  const layoutEndsWithFormFeed = extraction.layout_ends_with_form_feed === true;
  const structure = {
    outline: Array.isArray(extraction.outline) ? extraction.outline : null,
    pageImages: extraction.page_images && typeof extraction.page_images === "object" ? extraction.page_images : null,
  };
  if (ocr.mode === "off") {
    return buildReading({
      ...base, status: "ok", pages: toPages(extraction.pages), textLayer, cache, layoutEndsWithFormFeed, ...structure,
    });
  }

  const result = runSelectiveOcrOnPdf({
    pdfBytes: buf,
    sha256,
    label: ocr.skipLowSignalLabels ? label : "",
    extraction,
    cacheDir: cacheDir ? path.join(cacheDir, "ocr") : null,
    maxNewPages: ocr.maxNewPages,
    shouldContinue: ocr.shouldContinue,
    ocrPageImpl,
  });
  const labelSkipped = result.extraction.ocr_label_skipped === true;
  const applied = result.extraction.ocr_applied_pages ?? [];
  const { ocrPagesExecuted, ocrPagesFailed, ocrPagesDeferred, ocrPagesGivenUp } = result;
  const unread = new Set([...ocrPagesFailed, ...ocrPagesDeferred, ...ocrPagesGivenUp]).size;
  const reason = labelSkipped ? `ocr_${result.decision.reason}`
    : ocrPagesFailed.length ? "ocr_pages_failed"
      : ocrPagesDeferred.length ? "ocr_pages_pending"
        : ocrPagesGivenUp.length ? "ocr_pages_given_up" : null;
  return buildReading({
    ...base,
    status: unread ? "partial" : "ok",
    reason,
    pages: toPages(result.extraction.pages, applied),
    pending: ocrPagesDeferred.length,
    failed: ocrPagesFailed.length,
    ocrPages: { applied, pending: result.extraction.ocr_pending_pages, givenUp: ocrPagesGivenUp, labelSkipped },
    textLayer,
    ...structure,
    layoutEndsWithFormFeed,
    ocr: labelSkipped ? null : SELECTIVE_OCR_EXTRACTOR_SUFFIX.slice(1),
    cache: {
      ...cache,
      files_discarded: cache.files_discarded + result.cacheFilesDiscarded,
      ocr_pages_reused: result.decision.pages.length - ocrPagesExecuted - unread,
      ocr_pages_run: ocrPagesExecuted,
    },
  });
}

/** One office file's extraction from its cache tier, or from `extract` when it has none. */
async function readOfficeTier({ buf, sha256, cacheDir, tier, isUsable, extract }) {
  const cache = { text_layer: "off", files_discarded: 0 };
  const file = cacheDir ? path.join(cacheDir, tier, `${sha256}.json`) : null;
  const cached = readCache(file, tier, sha256, () => { cache.files_discarded += 1; });
  const hit = isUsable(cached);
  if (cacheDir) cache.text_layer = hit ? "hit" : "miss";
  if (hit) return { result: cached, cache };
  const result = await extract(buf);
  if (result?.status !== "ok") return { result: null, reason: result?.reason || "extract_failed", cache };
  writeCache(file, tier, sha256, result);
  return { result, cache };
}

async function readDocx({ buf, sha256, cacheDir, extractDocxImpl }) {
  const base = { sha256, length: buf.length, kind: "docx", textLayer: "docx_xml" };
  const { result, reason, cache } = await readOfficeTier({
    buf, sha256, cacheDir, tier: "docx", isUsable: (value) => typeof value?.text === "string", extract: extractDocxImpl,
  });
  if (!result) return buildReading({ ...base, status: "failed", reason, cache });
  const truncated = result.text.endsWith("…") && [...result.text].length >= DOCX_TRUNCATION_FLOOR;
  return buildReading({
    ...base,
    status: truncated ? "partial" : "ok",
    reason: truncated ? "text_truncated" : null,
    pages: [{ page_number: 1, text: result.text, method: "docx_xml", ocr_required: false }],
    tables: Array.isArray(result.tables) ? result.tables : [],
    cache,
  });
}

/** Read a workbook: every sheet's cells, and the same cells as tab-separated page text. */
async function readXlsx({ buf, sha256, cacheDir, extractXlsxImpl }) {
  const base = { sha256, length: buf.length, kind: "xlsx", textLayer: "xlsx_cells" };
  const { result, reason, cache } = await readOfficeTier({
    buf, sha256, cacheDir, tier: "xlsx", isUsable: (value) => Array.isArray(value?.sheets), extract: extractXlsxImpl,
  });
  if (!result) return buildReading({ ...base, status: "failed", reason, cache });
  const { sheets } = result;
  const truncated = sheets.some((sheet) => sheet.truncated);
  return buildReading({
    ...base,
    status: truncated ? "partial" : "ok",
    reason: truncated ? "sheet_truncated" : null,
    pages: sheets.map((sheet) => ({
      page_number: sheet.index,
      text: sheet.rows.map((row) => row.join("\t")).join("\n"),
      method: "xlsx_cells",
      ocr_required: false,
    })),
    sheets,
    cache,
  });
}

/** Everything about each sheet except its cells. */
export function sheetSummaries(reading) {
  return reading.sheets.map(({ rows, ...summary }) => summary);
}

const EXTRACTION_METHODS = Object.freeze({ pdf: "pdf_text_layer_per_page", docx: "docx_xml", xlsx: "xlsx_cells" });

/**
 * The reading as the per-page extraction the document observers consume. A
 * partial reading is a usable extraction; what it lacks is named on it.
 */
export function readingToExtraction(reading) {
  if (reading.status === "failed" || reading.status === "unsupported") {
    return { status: "extract_failed", reason: reading.reason, pages: [] };
  }
  return {
    status: "ok",
    reason: null,
    method: EXTRACTION_METHODS[reading.kind],
    ...(reading.kind === "pdf" ? { pdf_library: reading.reader.text_layer } : {}),
    pages: reading.pages.map(({ method, ...page }) => ({ ocr_attempted: false, ...page })),
    ocr_applied_pages: reading.ocr_applied_pages,
    ocr_pending_pages: reading.ocr_pending_pages,
    ocr_label_skipped: reading.ocr_label_skipped,
    ...(reading.kind === "xlsx" ? { sheets: sheetSummaries(reading) } : {}),
    ...(reading.reason === "text_truncated" ? { text_truncated: true } : {}),
  };
}

// Arguments that replace part of the built-in reader, and so always select it.
const BUILT_IN_ARGUMENTS = ["extractPdfImpl", "ocrPageImpl", "extractDocxImpl", "extractXlsxImpl", "pdfLibraryVersion"];
const PROBLEMS_SHOWN = 10;
let externalReaderNamed = false;

/** The built-in reader's engines, as a reading made now would name them. */
export function builtInReaderStatus() {
  let ocr = SELECTIVE_OCR_EXTRACTOR_SUFFIX.slice(1);
  try {
    assertOcrBinariesAvailable();
  } catch {
    ocr = null;
  }
  return { text_layer: detectPdfLibraryVersionViaPython(), ocr };
}

/**
 * Name, version and engines of the reader in use. A caller checks this before a
 * run instead of looking for tools itself, because an external reader brings its own.
 */
export async function documentReaderStatus({ builtInStatus = builtInReaderStatus } = {}) {
  const external = await resolveDocumentReader();
  if (!external) return { ...BUILT_IN_READER_IDENTITY, source: "built-in", ...builtInStatus() };
  const { name, version } = external.readerIdentity;
  const status = await external.readerStatus();
  const problems = validateReaderStatus(status);
  if (problems.length) throw new Error(`document reader ${name} ${version} broke the contract: ${problems.join("; ")}`);
  return { name, version, source: "external", text_layer: status.text_layer, ocr: status.ocr };
}

/** Read through an external reader, and accept only a reading that meets the contract. */
async function readExternally(external, request) {
  const { name, version } = external.readerIdentity;
  if (!externalReaderNamed) process.stderr.write(`document reader: ${name} ${version}\n`);
  externalReaderNamed = true;
  const reading = await external.readDocument(request);
  const problems = validateDocumentReading(reading, { bytes: request.bytes });
  if (reading?.kind === "pdf" && request.pdfTextMode && reading.pdf_text_mode !== request.pdfTextMode) {
    problems.push(`reader did not confirm PDF text mode ${request.pdfTextMode}`);
  }
  if (problems.length) {
    const more = problems.length > PROBLEMS_SHOWN ? `; and ${problems.length - PROBLEMS_SHOWN} more` : "";
    throw new Error(`document reader ${name} ${version} broke the contract: ${problems.slice(0, PROBLEMS_SHOWN).join("; ")}${more}`);
  }
  return deepFreeze(reading);
}

/**
 * Read one document. `fileName` and `mediaType` are accepted as hints; the byte
 * signature decides the kind, and nothing here overrides it. The arguments and
 * the reading are described in document_reader_contract.mjs; the `Impl` and
 * `pdfLibraryVersion` arguments belong to the built-in reader and select it.
 */
/** Word positions from the PDF text layer, for a table whose columns are positions rather than spaces. */
export function readPdfWordBoxes(bytes) {
  const result = spawnSync("pdftotext", ["-bbox-layout", "-", "-"], {
    input: bytes,
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error || result.status !== 0 || !result.stdout) return null;
  return result.stdout;
}

export async function readDocument({
  bytes,
  sha256 = null,
  fileName = null,
  mediaType = null,
  label = null,
  cacheDir = null,
  ocr = { mode: "off" },
  pdfTextMode = "layout",
  extractPdfImpl = extractPdfPagesViaPython,
  ocrPageImpl = ocrSinglePdfPage,
  extractDocxImpl = extractDocxViaPython,
  extractXlsxImpl = extractXlsxViaPython,
  pdfLibraryVersion,
} = {}) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("bytes must be a Buffer or Uint8Array");
  if (!PDF_TEXT_MODES.has(pdfTextMode)) throw new Error(`unknown pdfTextMode: ${pdfTextMode}`);
  const mode = ocr?.mode ?? "off";
  if (mode !== "off" && mode !== "flagged") throw new Error(`unknown ocr.mode: ${mode}`);
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const digest = sha256Hex(buf);
  if (sha256 && String(sha256).toLowerCase() !== digest) {
    throw new Error(`sha256 does not match the bytes: given ${sha256}, computed ${digest}`);
  }
  const external = BUILT_IN_ARGUMENTS.some((name) => arguments[0][name] !== undefined) ? null : await resolveDocumentReader();
  if (external) {
    return readExternally(external, { bytes: buf, sha256: digest, fileName, mediaType, label, cacheDir, ocr: { ...ocr, mode }, ...(pdfTextMode !== "layout" ? { pdfTextMode } : {}) });
  }
  const kind = detectFileKind(buf);
  if (kind === "pdf") {
    return readPdf({
      buf, sha256: digest, label, cacheDir, ocr: { ...ocr, mode }, extractPdfImpl, ocrPageImpl, pdfLibraryVersion, pdfTextMode,
    });
  }
  if (kind === "docx") return readDocx({ buf, sha256: digest, cacheDir, extractDocxImpl });
  if (kind === "xlsx") return readXlsx({ buf, sha256: digest, cacheDir, extractXlsxImpl });
  return buildReading({ sha256: digest, length: buf.length, kind, status: "unsupported", reason: UNSUPPORTED_REASONS[kind] });
}
