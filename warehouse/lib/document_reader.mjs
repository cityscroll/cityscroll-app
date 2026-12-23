/**
 * One reader for a PDF or office file: per-page text, the pages it could not
 * read, and optional offline OCR for those pages.
 *
 * Each tier (text layer, OCR, DOCX) has its own cache under the file's SHA-256.
 * A cache key never encodes what a caller asked for, so a read made without
 * OCR is reused by, and never stands in for, a later read made with it.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  SELECTIVE_OCR_EXTRACTOR_SUFFIX,
  SELECTIVE_OCR_SCHEMA,
  mergeOcrPagesIntoExtraction,
  ocrSinglePdfPage,
  runSelectiveOcrOnPdf,
} from "./selective_ocr.mjs";
import {
  detectPdfLibraryVersionViaPython,
  extractPdfPagesViaPython,
  pdfPageExtractorPython,
} from "./seqra_document_extraction.mjs";

export const DOCUMENT_READING_SCHEMA = "cityscroll.document_reading.v1";
const CACHE_SCHEMA = "cityscroll.document_reading_cache.v1";

const DOCX_EXTRACT_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "attachment_text_extract.py");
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

/** File kind from the byte signature alone. */
function detectKind(buf) {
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

let detectedPdfLibraryVersion;

const UNSUPPORTED_REASONS = Object.freeze({
  doc: "legacy_doc",
  xlsx: "spreadsheet",
  unknown: "unknown_signature",
});

/** Write through a sibling temp file so a reader never sees half a file. */
function writeFileAtomic(file, body) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, body);
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Parsed JSON file, or null when it is absent or unreadable. */
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Cached value for this tier and file, or null. */
function readCache(file, tier, sha256) {
  const entry = file ? readJson(file) : null;
  const matches = entry?.schema === CACHE_SCHEMA && entry.tier === tier && entry.sha256 === sha256;
  return matches ? entry.value ?? null : null;
}

function writeCache(file, tier, sha256, value) {
  if (file) writeFileAtomic(file, `${JSON.stringify({ schema: CACHE_SCHEMA, tier, sha256, value })}\n`);
}

/** Run the DOCX extractor script on stdin bytes. */
function extractDocxViaPython(bytes) {
  const result = spawnSync(pdfPageExtractorPython(), [DOCX_EXTRACT_SCRIPT, "--kind", "docx"], {
    input: bytes,
    maxBuffer: 16 * 1024 * 1024,
    timeout: 90_000,
  });
  if (result.status !== 0) {
    const detail = result.error?.message || result.stderr?.toString("utf8") || `exit ${result.status}`;
    return { status: "extract_failed", reason: `subprocess_error:${detail.slice(0, 200)}`, text: "" };
  }
  try {
    return JSON.parse(result.stdout.toString("utf8"));
  } catch {
    return { status: "extract_failed", reason: "subprocess_output_not_json", text: "" };
  }
}

function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

/** Assemble the frozen reading and derive its page counts. */
function buildReading({
  sha256, length, kind, status, reason = null, pages = [],
  pending = 0, failed = 0, textLayer = null, ocr = null, cache,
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
    counts: {
      pages_text_layer: byMethod("text_layer", "docx_xml"),
      pages_ocr: byMethod("ocr"),
      pages_without_text: byMethod("none"),
      pages_ocr_pending: pending,
      pages_ocr_failed: failed,
    },
    reader: { text_layer: textLayer, ocr },
    cache: { text_layer: "off", ocr_pages_reused: 0, ocr_pages_run: 0, ...cache },
  });
}

/**
 * OCR the flagged pages. The page cache is worked on in a temp directory and
 * published back by rename, before each new page and at the end, so finished
 * pages survive an interrupted run.
 */
function runOcrTier({ buf, sha256, label, flaggedPages, cacheDir, ocr, ocrPageImpl }) {
  const workDir = mkdtempSync(path.join(os.tmpdir(), "cityscroll-read-ocr-"));
  const name = `${sha256}.ocr.json`;
  const working = path.join(workDir, name);
  const durable = cacheDir ? path.join(cacheDir, "ocr", name) : null;
  const publish = () => {
    if (!durable) return;
    let body;
    try {
      body = readFileSync(working);
    } catch {
      return; // No page has been read yet.
    }
    writeFileAtomic(durable, body);
  };
  try {
    const saved = durable ? readJson(durable) : null;
    if (saved?.schema === SELECTIVE_OCR_SCHEMA && saved.sha256 === sha256) {
      writeFileSync(working, JSON.stringify(saved));
    }
    const result = runSelectiveOcrOnPdf({
      pdfBytes: buf,
      sha256,
      label: ocr.skipLowSignalLabels ? label : "",
      // Blank text going in, so the text coming out is the OCR text alone.
      extraction: { pages: flaggedPages.map((page) => ({ page_number: page.page_number, text: "", ocr_required: true })) },
      cacheDir: workDir,
      maxNewPages: ocr.maxNewPages,
      shouldContinue: ocr.shouldContinue,
      ocrPageImpl: (args) => {
        publish();
        return ocrPageImpl(args);
      },
    });
    publish();
    return result;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function readPdf({ buf, sha256, label, cacheDir, ocr, extractPdfImpl, ocrPageImpl, pdfLibraryVersion }) {
  const base = { sha256, length: buf.length, kind: "pdf" };
  // Detection starts a subprocess, so it runs once per process, not once per document.
  const version = pdfLibraryVersion ?? (detectedPdfLibraryVersion ??= detectPdfLibraryVersionViaPython());
  // An undetected library has no version to key on, so nothing is cached.
  const layerFile = cacheDir && version !== "unavailable"
    ? path.join(cacheDir, "text-layer", `${sha256}.${sha256Hex(version).slice(0, 12)}.json`)
    : null;
  let extraction = readCache(layerFile, "text_layer", sha256);
  if (!Array.isArray(extraction?.pages)) extraction = null;
  const textLayerCache = extraction ? "hit" : cacheDir ? "miss" : "off";
  const cache = { text_layer: textLayerCache };
  if (!extraction) {
    extraction = await extractPdfImpl(buf);
    const ok = extraction?.status === "ok" && extraction.pages?.length > 0;
    if (!ok) {
      const reason = extraction?.status === "ok" ? "pdf_no_pages" : extraction?.reason || "extract_failed";
      return buildReading({ ...base, status: "failed", reason, textLayer: extraction?.pdf_library ?? version, cache });
    }
    writeCache(layerFile, "text_layer", sha256, extraction);
  }

  let pages = extraction.pages.map((page) => ({
    page_number: page.page_number,
    text: String(page.text || ""),
    method: page.ocr_required || !page.text ? "none" : "text_layer",
    ocr_required: page.ocr_required === true,
  }));
  const textLayer = extraction.pdf_library ?? version;
  const flaggedPages = pages.filter((page) => page.ocr_required);
  if (ocr.mode === "off") return buildReading({ ...base, status: "ok", pages, textLayer, cache });

  const ocrVersion = SELECTIVE_OCR_EXTRACTOR_SUFFIX.slice(1);
  if (flaggedPages.length === 0) {
    return buildReading({ ...base, status: "ok", pages, textLayer, ocr: ocrVersion, cache });
  }
  const result = runOcrTier({ buf, sha256, label, flaggedPages, cacheDir, ocr, ocrPageImpl });
  if (!result.decision.eligible) {
    return buildReading({ ...base, status: "ok", reason: `ocr_${result.decision.reason}`, pages, textLayer, cache });
  }
  const ocrText = new Map(
    result.extraction.pages.filter((page) => page.text).map((page) => [page.page_number, page.text]),
  );
  const merged = mergeOcrPagesIntoExtraction({ pages }, ocrText).extraction.pages;
  pages = merged.map((page) => ({
    page_number: page.page_number,
    text: page.text,
    method: ocrText.has(page.page_number) ? "ocr" : page.method,
    ocr_required: page.ocr_required,
  }));
  const failed = result.ocrPagesFailed.length;
  const pending = result.ocrPagesDeferred.length;
  return buildReading({
    ...base,
    status: failed || pending ? "partial" : "ok",
    reason: failed ? "ocr_pages_failed" : pending ? "ocr_pages_pending" : null,
    pages,
    pending,
    failed,
    textLayer,
    ocr: ocrVersion,
    cache: {
      ...cache,
      ocr_pages_reused: (result.extraction.ocr_applied_pages?.length ?? 0) - result.ocrPagesExecuted,
      ocr_pages_run: result.ocrPagesExecuted,
    },
  });
}

async function readDocx({ buf, sha256, cacheDir, extractDocxImpl }) {
  const base = { sha256, length: buf.length, kind: "docx", textLayer: "docx_xml" };
  const file = cacheDir ? path.join(cacheDir, "docx", `${sha256}.json`) : null;
  let result = readCache(file, "docx", sha256);
  if (typeof result?.text !== "string") result = null;
  const cache = { text_layer: result ? "hit" : cacheDir ? "miss" : "off" };
  if (!result) {
    result = await extractDocxImpl(buf);
    if (result?.status !== "ok") {
      return buildReading({ ...base, status: "failed", reason: result?.reason || "extract_failed", cache });
    }
    writeCache(file, "docx", sha256, result);
  }
  const truncated = result.text.endsWith("…") && [...result.text].length >= DOCX_TRUNCATION_FLOOR;
  return buildReading({
    ...base,
    status: truncated ? "partial" : "ok",
    reason: truncated ? "text_truncated" : null,
    pages: [{ page_number: 1, text: result.text, method: "docx_xml", ocr_required: false }],
    cache,
  });
}

/**
 * Read one document. `fileName` and `mediaType` are accepted as hints; the byte
 * signature decides the kind, and nothing here overrides it.
 */
export async function readDocument({
  bytes,
  sha256 = null,
  fileName = null,
  mediaType = null,
  label = null,
  cacheDir = null,
  ocr = { mode: "off" },
  extractPdfImpl = extractPdfPagesViaPython,
  ocrPageImpl = ocrSinglePdfPage,
  extractDocxImpl = extractDocxViaPython,
  pdfLibraryVersion,
} = {}) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("bytes must be a Buffer or Uint8Array");
  const mode = ocr?.mode ?? "off";
  if (mode !== "off" && mode !== "flagged") throw new Error(`unknown ocr.mode: ${mode}`);
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const digest = sha256Hex(buf);
  if (sha256 && String(sha256).toLowerCase() !== digest) {
    throw new Error(`sha256 does not match the bytes: given ${sha256}, computed ${digest}`);
  }
  const kind = detectKind(buf);
  if (kind === "pdf") {
    return readPdf({
      buf, sha256: digest, label, cacheDir, ocr: { ...ocr, mode }, extractPdfImpl, ocrPageImpl, pdfLibraryVersion,
    });
  }
  if (kind === "docx") return readDocx({ buf, sha256: digest, cacheDir, extractDocxImpl });
  return buildReading({ sha256: digest, length: buf.length, kind, status: "unsupported", reason: UNSUPPORTED_REASONS[kind] });
}
