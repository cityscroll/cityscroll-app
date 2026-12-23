/**
 * SEQRA-04: text/OCR/layout extraction, for CEQR Access's own documents.
 *
 * `extractPdfPagesViaPython` shells out to the sibling
 * warehouse/lib/seqra_document_page_extract.py (pypdf-when-available, honest
 * skip otherwise -- see that file's docstring for why this is a sibling of
 * warehouse/lib/attachment_text_extract.py rather than a reuse of it).
 * `extractHtmlText` handles the HTML documents CEQR Access itself serves
 * (notices, the search shell) with no dependency at all. Both are specific to
 * how this pipeline gets text out of a document, so they stay here; a
 * different publisher (e.g. one whose documents arrive as already-extracted
 * text) would supply its own.
 *
 * Extraction-quality measurement (`measureExtractionQuality`,
 * `assessPageQuality`, `summarizeDocumentExtractionQuality`,
 * `EXTRACTION_QUALITY_STATES`) is publisher-neutral -- it scores whatever
 * text a page ended up with, independent of how that text was obtained -- and
 * lives in warehouse/lib/document_processing.mjs (LDP-33); re-exported here
 * so existing importers of this file are unaffected by that move.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export {
  EXTRACTION_QUALITY_STATES,
  measureExtractionQuality,
  assessPageQuality,
  summarizeDocumentExtractionQuality,
} from "./document_processing.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PAGE_EXTRACT_SCRIPT = path.join(ROOT, "warehouse/lib/seqra_document_page_extract.py");
const WAREHOUSE_VENV_PYTHON = path.join(ROOT, "warehouse/.venv/bin/python3");

/** Use the repository-managed warehouse runtime when it has been provisioned. */
export function pdfPageExtractorPython() {
  const configured = String(process.env.CITYSCROLL_WAREHOUSE_PYTHON || "").trim();
  if (configured) return configured;
  return existsSync(WAREHOUSE_VENV_PYTHON) ? WAREHOUSE_VENV_PYTHON : "python3";
}

/** Record the exact PDF library build used in extraction cache keys and receipts. */
export function detectPdfLibraryVersionViaPython(textMode = "layout") {
  try {
    return execFileSync(
      pdfPageExtractorPython(),
      [PAGE_EXTRACT_SCRIPT, "--version", "--text-mode", textMode],
      { encoding: "utf8" },
    ).trim() || "unavailable";
  } catch {
    return "unavailable";
  }
}

const LARGE_PDF_TEMP_THRESHOLD_BYTES = 16 * 1024 * 1024;
const EXTRACT_MAX_BUFFER_BYTES = 128 * 1024 * 1024;
const EXTRACT_TIMEOUT_MS = 90_000;

/** Invoke the Python page extractor as a subprocess. IO wrapper; not pure. */
export function extractPdfPagesViaPython(bytes, textMode = "layout") {
  const args = [PAGE_EXTRACT_SCRIPT, "--text-mode", textMode];
  let stdout;
  let tempPath = null;
  try {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    if (buf.length > LARGE_PDF_TEMP_THRESHOLD_BYTES) {
      tempPath = path.join(tmpdir(), `cityscroll-pdf-extract-${randomUUID()}.pdf`);
      writeFileSync(tempPath, buf);
      stdout = execFileSync(pdfPageExtractorPython(), [...args, tempPath], {
        maxBuffer: EXTRACT_MAX_BUFFER_BYTES,
        timeout: EXTRACT_TIMEOUT_MS,
      });
    } else {
      stdout = execFileSync(pdfPageExtractorPython(), args, {
        input: buf,
        maxBuffer: EXTRACT_MAX_BUFFER_BYTES,
        timeout: EXTRACT_TIMEOUT_MS,
      });
    }
  } catch (error) {
    return { status: "extract_failed", reason: `subprocess_error:${error.message}`, pages: [] };
  } finally {
    if (tempPath) {
      try { rmSync(tempPath, { force: true }); } catch { /* ignore */ }
    }
  }
  try {
    return JSON.parse(stdout.toString("utf8"));
  } catch {
    return { status: "extract_failed", reason: "subprocess_output_not_json", pages: [] };
  }
}

/** Strip tags/scripts/styles from an HTML document into plain reading text. Pure. */
export function extractHtmlText(html) {
  const withoutScripts = String(html ?? "").replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ");
  const withoutTags = withoutScripts.replace(/<[^>]+>/g, " ");
  const decoded = withoutTags
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
  return decoded.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}
