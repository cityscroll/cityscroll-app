/**
 * Read one rule, hearing or City Record attachment through the shared document
 * reader, and map the reading onto the T1 text / T2 table extract shapes.
 *
 * Text-layer text stays apart from OCR text. A document read only by OCR is
 * `read_from_scan`: the OCR text is published with its pages named, never
 * merged silently into text-layer text, and never read as if it were a text
 * layer. Unreadable documents keep the family's existing skip/failure reasons.
 */
import { readDocument, requireDocumentOcr } from "./document_reader.mjs";
import { notePublisherReading } from "./document_corpus_handoff.mjs";

/** Bounded OCR for this family: small City Record attachments. */
export const OCR_PAGES_PER_DOCUMENT = 8;
export const OCR_PAGES_PER_RUN = 30;

const TEXT_LAYER_METHODS = new Set(["text_layer", "docx_xml"]);
const TEXT_METHOD = Object.freeze({ pdf: "pdf_text", docx: "docx_xml" });

/**
 * Named cap on new OCR pages across one collection run. Mirrors the
 * minutes/resolutions family's budget so a run stays bounded.
 */
export function createAttachmentOcrBudget({
  perDocument = OCR_PAGES_PER_DOCUMENT,
  perRun = OCR_PAGES_PER_RUN,
} = {}) {
  let used = 0;
  return {
    perDocument,
    perRun,
    pagesUsed: () => used,
    ocrOptions() {
      const remaining = Math.max(0, perRun - used);
      return {
        mode: "flagged",
        maxNewPages: Math.min(perDocument, remaining),
        shouldContinue: () => used < perRun,
      };
    },
    note(reading) {
      used += (reading?.cache?.ocr_pages_run || 0) + (reading?.counts?.pages_ocr_failed || 0);
    },
  };
}

/** Fail before any fetch when the OCR tools are not installed. */
export async function assertAttachmentOcrReady(assertImpl = requireDocumentOcr) {
  await assertImpl();
}

/** Read one attachment. Callers pass the budget's ocrOptions() (or off). */
export async function readAttachmentDocument(bytes, {
  cacheDir = null,
  ocr = { mode: "off" },
  pdfTextMode = "pypdf_reading_order",
  readImpl = readDocument,
} = {}) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const reading = await readImpl({ bytes: buf, cacheDir, ocr, pdfTextMode });
  notePublisherReading(reading, {
    family: "rule_attachment",
    mode: pdfTextMode,
    cache_hit: (reading?.cache?.ocr_pages_reused || 0) > 0,
  });
  return reading;
}

function rawTextLayer(page) {
  // Successful OCR can replace a page's text. The raw layer remains available.
  return page.layout_text ?? (page.method === "ocr" ? page.text_layer_text : page.text) ?? "";
}

function rawPdfPages(reading) {
  return (reading.pages || []).filter((page) => !page.reason?.startsWith("page_error:")).map(rawTextLayer);
}

/** Poppler's original reading order, including its page breaks. */
export function textLayerTextFromReading(reading) {
  if (reading?.kind === "pdf") {
    return rawPdfPages(reading).join("\f") + (reading.layout_ends_with_form_feed ? "\f" : "");
  }
  return (reading?.pages || []).filter((page) => TEXT_LAYER_METHODS.has(page.method)).map((page) => page.text).join("\n");
}

/** Keep the T1 cleanup and cap over the whole document, including page separators. */
function attachmentLayerText(reading) {
  if (reading?.kind !== "pdf") return textLayerTextFromReading(reading);
  const text = rawPdfPages(reading).join("\n")
    .replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n")
    .replace(/[\p{White_Space}\u001c-\u001f]/gu, (character) => character === "\n" ? "\n" : " ")
    .replace(/ +/g, " ").trim();
  const characters = Array.from(text);
  return characters.length <= 50_000 ? text : `${characters.slice(0, 50_000).join("").trimEnd()}…`;
}

/** Only the text OCR added, with the pages it came from named on the reading. */
export function ocrTextFromReading(reading) {
  return (reading?.pages || [])
    .filter((item) => item.method === "ocr")
    .map((page) => {
      const text = String(page.text || "");
      const prefix = `${String(page.text_layer_text || "").trim()}\n`;
      return page.text_layer_text && text.startsWith(prefix) ? text.slice(prefix.length) : text;
    })
    .join("\n")
    .trim();
}

/** The family's existing not-read outcomes for a reading that produced no text. */
export function attachmentReadFailure(reading) {
  return reading?.reason || (reading?.pages?.some((page) => page.ocr_required && page.ocr_attempted)
    ? "ocr_no_usable_text" : null);
}

function notReadOutcome(reading, kind, { emptyReason }) {
  const reason = attachmentReadFailure(reading);
  if (reading?.bytes === 0) return { status: "extract_failed", reason: "empty_body" };
  if (reading?.status === "unsupported") {
    if (reason === "legacy_office_file") return { status: "skipped", reason: "legacy_doc_unsupported" };
    if (kind === "docx") return { status: "extract_failed", reason: "docx_not_zip" };
    if (kind === "pdf") return { status: "extract_failed", reason: "pdf_error:unknown_signature" };
    return { status: "skipped", reason: "not_text_class" };
  }
  if (reason === "pdf_lib_unavailable") return { status: "skipped", reason: "pdf_lib_unavailable" };
  if (reading?.status === "failed") {
    return { status: "extract_failed", reason: reason?.replace(/^pdf_open_error:/, "pdf_error:") || "extract_failed" };
  }
  // A read that ran but left no text anywhere names its measured OCR reason.
  if (reason && reason.startsWith("ocr_")) return { status: "extract_failed", reason };
  return { status: "extract_failed", reason: emptyReason };
}

/**
 * Turn a reading into the T1 text extract. `text` is text-layer text only, so
 * a document with a usable text layer stamps exactly what it stamped before.
 * OCR text travels in `ocr_text` with its pages and is marked `read_from_scan`
 * when it is the only text.
 */
export function attachmentTextFromReading(reading, { kind = null } = {}) {
  if (reading?.kind === "xlsx") return { status: "skipped", reason: "not_text_class", text: "" };
  const text = attachmentLayerText(reading);
  const ocrText = ocrTextFromReading(reading);
  if (text) {
    const extract = {
      status: "ok",
      reason: null,
      text,
      method: TEXT_METHOD[reading?.kind] || reading?.reader?.text_layer || kind || null,
    };
    if (ocrText) {
      extract.text_source = "text_layer";
      extract.ocr_text = ocrText;
      extract.ocr_pages = [...(reading?.ocr_applied_pages || [])];
    }
    return extract;
  }
  if (ocrText) {
    return {
      status: "read_from_scan",
      reason: null,
      text: "",
      method: "ocr",
      text_source: "ocr",
      ocr_text: ocrText,
      ocr_pages: [...(reading?.ocr_applied_pages || [])],
    };
  }
  return {
    ...notReadOutcome(reading, kind, { emptyReason: kind === "docx" ? "docx_empty_text" : "pdf_empty_text" }),
    text: "",
  };
}

/** Non-empty stripped text-layer lines; OCR text is never a table source. */
export function textLayerLinesFromReading(reading) {
  return (reading?.pages || [])
    .flatMap((item) => rawTextLayer(item).split(/\r\n|\r|\n/))
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Turn a reading into the T2 tables extract. DOCX tables come from the
 * reader's single Word read; PDF rows are recovered from text-layer lines by
 * the caller's kept table extractor (`extractPdfTables`), which receives the
 * reader's lines, never the document.
 */
export function attachmentTablesFromReading(reading, {
  kind = null,
  extractPdfTables = null,
} = {}) {
  if (reading?.kind === "xlsx") return { status: "skipped", reason: "not_text_class", tables: [] };
  if ((reading?.status === "failed" && reading.reason !== "docx_empty_text") || reading?.status === "unsupported") {
    return { ...notReadOutcome(reading, kind, {}), tables: [] };
  }
  if (reading?.kind === "docx" || kind === "docx") {
    const tables = Array.isArray(reading?.tables) ? reading.tables : [];
    return {
      status: "ok",
      reason: tables.length ? null : "no_tables",
      tables,
      method: "docx_tbl",
    };
  }
  const lines = textLayerLinesFromReading(reading);
  if (!lines.length) {
    return { status: "ok", reason: "pdf_empty_text_or_image_only", tables: [], method: "pdf_text_layer_rows" };
  }
  if (typeof extractPdfTables !== "function") {
    return { status: "extract_failed", reason: "pdf_tables_extractor_unavailable", tables: [] };
  }
  return extractPdfTables(lines);
}
