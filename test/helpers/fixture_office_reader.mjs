/**
 * A document reader for tests that still check real Word and workbook fixtures.
 * It fulfils the contract by calling the workbook and Word libraries this
 * repository still ships for other callers. It is not a built-in reader:
 * production reads only the module named by CITYSCROLL_DOCUMENT_READER.
 * PDF bytes are unsupported here. The reader runs no OCR.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { detectFileKind } from "../../warehouse/lib/document_reader.mjs";
import { DOCUMENT_READER_CONTRACT } from "../../warehouse/lib/document_reader_contract.mjs";
import { pdfPageExtractorPython } from "../../warehouse/lib/seqra_document_extraction.mjs";
import { readingFromPageTexts } from "./document_reader_stand_in.mjs";

export { DOCUMENT_READER_CONTRACT };
export const readerIdentity = Object.freeze({ name: "fixture-office-reader", version: "1" });
export const FIXTURE_OFFICE_READER_PATH = fileURLToPath(import.meta.url);

const LIB = path.resolve(path.dirname(FIXTURE_OFFICE_READER_PATH), "../../warehouse/lib");
const TEXT_LAYER = "fixture-office";

function hashOf(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function unsupported(request, kind, reason) {
  return readingFromPageTexts({
    sha256: request.sha256,
    bytes: request.bytes.length,
    kind,
    status: "unsupported",
    reason,
    pages: [],
    textLayer: TEXT_LAYER,
    ocr: null,
  });
}

function failed(request, kind, reason) {
  return readingFromPageTexts({
    sha256: request.sha256,
    bytes: request.bytes.length,
    kind,
    status: "failed",
    reason,
    pages: [],
    textLayer: TEXT_LAYER,
    ocr: null,
  });
}

function runLibrary(script, bytes, args = []) {
  const result = spawnSync(pdfPageExtractorPython(), [path.join(LIB, script), ...args], {
    input: bytes,
    maxBuffer: 32 * 1024 * 1024,
    timeout: 60_000,
  });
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

function workbookReading(request, parsed) {
  if (parsed.status !== "ok" || !Array.isArray(parsed.sheets) || !parsed.sheets.length) {
    return failed(request, "xlsx", parsed.reason || "extract_failed");
  }
  const truncated = parsed.sheets.some((sheet) => sheet.truncated);
  const reading = readingFromPageTexts({
    sha256: request.sha256,
    bytes: request.bytes.length,
    kind: "xlsx",
    status: truncated ? "partial" : "ok",
    reason: truncated ? "sheet_truncated" : null,
    pages: parsed.sheets.map((sheet) => sheet.rows.map((row) => row.join("\t")).join("\n")),
    sheets: parsed.sheets,
    textLayer: "xlsx_cells",
    ocr: null,
  });
  return reading;
}

function wordReading(request, parsed) {
  if (parsed.status !== "ok" || typeof parsed.text !== "string") {
    return failed(request, "docx", parsed.reason || "extract_failed");
  }
  const reading = readingFromPageTexts({
    sha256: request.sha256,
    bytes: request.bytes.length,
    kind: "docx",
    pages: [parsed.text],
    textLayer: "docx_xml",
    ocr: null,
  });
  reading.tables = Array.isArray(parsed.tables) ? parsed.tables : [];
  return reading;
}

export async function readerStatus() {
  return { text_layer: TEXT_LAYER, ocr: null };
}

export async function readDocument(request) {
  const bytes = Buffer.isBuffer(request.bytes) ? request.bytes : Buffer.from(request.bytes);
  const digest = hashOf(bytes);
  if (request.sha256 && request.sha256 !== digest) {
    throw new Error(`sha256 does not match the bytes: given ${request.sha256}, computed ${digest}`);
  }
  const kind = detectFileKind(bytes);
  const addressed = { ...request, bytes, sha256: digest };
  if (kind === "xlsx") return workbookReading(addressed, runLibrary("xlsx_cells.py", bytes));
  if (kind === "docx") return wordReading(addressed, runLibrary("attachment_text_extract.py", bytes, ["--kind", "docx"]));
  if (kind === "doc") return unsupported(addressed, "doc", "legacy_office_file");
  return unsupported(addressed, "unknown", "unknown_signature");
}
