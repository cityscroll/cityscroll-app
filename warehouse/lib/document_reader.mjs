/**
 * Entry point for every document read. This repository ships no reader.
 * `readDocument` hands the file to the reader named by CITYSCROLL_DOCUMENT_READER.
 * With none configured, it throws an error that names that variable.
 *
 * The contract is warehouse/lib/document_reader_contract.mjs and
 * docs/document-reader-contract.md.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

import { DOCUMENT_READING_SCHEMA, validateDocumentReading, validateReaderStatus } from "./document_reader_contract.mjs";
import { DOCUMENT_READER_VARIABLE, resolveDocumentReader } from "./document_reader_provider.mjs";

export { DOCUMENT_READING_SCHEMA };

const PDF_TEXT_MODES = new Set(["layout", "poppler_reading_order", "pypdf_reading_order"]);
const PROBLEMS_SHOWN = 10;
const readerOverride = new AsyncLocalStorage();
let externalReaderNamed = false;

function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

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
 * legacy Office file, Word or not) or `unknown`. This does not read the file.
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

export function missingDocumentReaderError() {
  return new Error(
    `${DOCUMENT_READER_VARIABLE} is not set, so no document can be read. See docs/document-reader-contract.md`,
  );
}

/**
 * Run `fn` with `reader` handling every read in this async chain. Tests use
 * this so each test can supply the stand-in without changing the process
 * environment other tests read. Production calls leave it unset and use
 * CITYSCROLL_DOCUMENT_READER.
 */
export function runWithDocumentReader(reader, fn) {
  return readerOverride.run(reader, fn);
}

async function readerInUse() {
  return readerOverride.getStore() ?? await resolveDocumentReader();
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
    // The tier that read the text. For a Word or spreadsheet file it is not the PDF text library.
    ...(reading.reader?.text_layer ? { text_reader: reading.reader.text_layer } : {}),
    pages: reading.pages.map(({ method, ...page }) => ({ ocr_attempted: false, ...page })),
    ocr_applied_pages: reading.ocr_applied_pages,
    ocr_pending_pages: reading.ocr_pending_pages,
    ocr_given_up_pages: reading.ocr_given_up_pages,
    ocr_label_skipped: reading.ocr_label_skipped,
    ...(reading.kind === "xlsx" ? { sheets: sheetSummaries(reading) } : {}),
    ...(reading.reason === "text_truncated" ? { text_truncated: true } : {}),
  };
}

/**
 * Name, version and engines of the configured reader. A caller checks this
 * before a run instead of looking for tools itself.
 */
export async function documentReaderStatus() {
  const external = await readerInUse();
  if (!external) throw missingDocumentReaderError();
  const { name, version } = external.readerIdentity;
  const status = await external.readerStatus();
  const problems = validateReaderStatus(status);
  if (problems.length) throw new Error(`document reader ${name} ${version} broke the contract: ${problems.join("; ")}`);
  return { name, version, source: "external", text_layer: status.text_layer, ocr: status.ocr };
}

/** Fail, naming the reader, when a caller needs OCR and the reader cannot run it. */
export async function requireDocumentOcr() {
  const status = await documentReaderStatus();
  if (!status.ocr) {
    throw new Error(`OCR was asked for, but document reader ${status.name} ${status.version} cannot run it now`);
  }
  return status;
}

/** Read through the configured reader, and accept only a reading that meets the contract. */
async function readThrough(external, request) {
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
 * Read one document by handing it to the configured reader. `fileName` and
 * `mediaType` are hints. The arguments and the reading are described in
 * document_reader_contract.mjs.
 */
export async function readDocument({
  bytes,
  sha256 = null,
  fileName = null,
  mediaType = null,
  label = null,
  cacheDir = null,
  ocr = { mode: "off" },
  pdfTextMode = "layout",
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
  const external = await readerInUse();
  if (!external) throw missingDocumentReaderError();
  return readThrough(external, {
    bytes: buf,
    sha256: digest,
    fileName,
    mediaType,
    label,
    cacheDir,
    ocr: { ...ocr, mode },
    ...(pdfTextMode !== "layout" ? { pdfTextMode } : {}),
  });
}
