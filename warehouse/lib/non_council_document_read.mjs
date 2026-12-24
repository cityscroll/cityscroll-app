/**
 * Read one community-board minutes or resolution file through the shared document reader.
 * Text-layer text stays apart from OCR text. A figure that appears only on an OCR page
 * is recorded and held back from joins and totals.
 */
import { createHash } from "node:crypto";

import { readDocument } from "./document_reader.mjs";
import { notePublisherReading } from "./document_corpus_handoff.mjs";
import { extractExplicitOutcome } from "./non_council_outcomes.mjs";

/** Named cap on new OCR pages for one document. */
export const OCR_PAGES_PER_DOCUMENT = 12;
/** Named budget of new OCR pages for one collection run. */
export const OCR_PAGES_PER_RUN = 40;

const TEXT_LAYER_METHODS = new Set(["text_layer", "docx_xml", "xlsx_cells"]);
const TALLY_RE = /\b\d{1,3}\s*[-–]\s*\d{1,3}\s*[-–]\s*\d{1,3}\b/g;
const DATE_RE = /\b(?:20\d{2}-\d{2}-\d{2}|(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+20\d{2})\b/gi;
const ULURP_RE = /\b[A-Z]?\d{6}[A-Z]{2,4}\b/g;

const hash = (value) => createHash("sha256").update(value).digest("hex");

export function createOcrPageBudget({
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
      used += reading?.cache?.ocr_pages_run || 0;
    },
  };
}

function pageText(pages, methodSet) {
  return pages.filter((page) => methodSet.has(page.method)).map((page) => page.text || "").join("\n").trim();
}

/** Figures present in OCR text and absent from the text layer. */
export function figuresHeldFromOcr(textLayer, ocrText) {
  const layer = String(textLayer || "");
  const scan = String(ocrText || "");
  if (!scan) return [];
  const held = [];
  const consider = (kind, pattern) => {
    for (const match of scan.matchAll(pattern)) {
      if (!layer.includes(match[0])) held.push({ kind, value: match[0] });
    }
  };
  consider("tally", TALLY_RE);
  consider("date", DATE_RE);
  consider("resolution_number", ULURP_RE);
  return held;
}

/**
 * Turn one document reading into the family's document row.
 * `extracted_text` is text-layer text only.
 */
export function documentFromReading(item, buffer, reading) {
  notePublisherReading(reading, {
    source_record: item?.id || item?.document_id || item?.source_record || null,
    url: item?.url || item?.source_url || null,
    vintage: item?.observed_at || item?.vintage || null,
    access: item?.access || item?.access_mode || null,
    family: "board_minutes",
    cache_hit: (reading?.cache?.ocr_pages_reused || 0) > 0,
  });
  const pages = reading?.pages || [];
  const textLayer = pageText(pages, TEXT_LAYER_METHODS);
  const ocrText = pageText(pages, new Set(["ocr"]));
  const held = figuresHeldFromOcr(textLayer, ocrText);
  const scanOnly = !textLayer && Boolean(ocrText);
  let textStatus = "extract_failed";
  let textReason = reading?.reason || "no_text";
  let extracted = null;
  let textSource = null;
  if (reading?.status === "unsupported") {
    textStatus = "skipped";
    textReason = reading.reason || "unsupported";
  } else if (scanOnly) {
    textStatus = "read_from_scan";
    textReason = null;
    textSource = "ocr";
  } else if (textLayer) {
    textStatus = "ok";
    textReason = reading?.reason && reading.reason.startsWith("ocr_") ? null : reading?.reason || null;
    extracted = textLayer;
    textSource = "text_layer";
  }
  const scanOutcome = scanOnly ? extractExplicitOutcome(ocrText) : null;
  return {
    ...item,
    bytes: buffer?.byteLength ?? reading?.bytes ?? null,
    content_hash: buffer ? hash(buffer) : reading?.sha256 || null,
    text_status: textStatus,
    text_reason: textReason,
    text_method: scanOnly ? "ocr" : (reading?.reader?.text_layer || reading?.kind || null),
    text_chars: (extracted || ocrText || "").length,
    extracted_text: extracted,
    text_source: textSource,
    ocr_pages: [...(reading?.ocr_applied_pages || [])],
    ocr_text: ocrText || null,
    ocr_values_held_back: held,
    scan_outcome: scanOutcome?.explicit ? scanOutcome : null,
  };
}

export async function readOutcomeDocument(buffer, {
  cacheDir = null,
  budget = null,
  readImpl = readDocument,
} = {}) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const reading = await readImpl({
    bytes,
    cacheDir,
    ocr: budget ? budget.ocrOptions() : { mode: "flagged", maxNewPages: OCR_PAGES_PER_DOCUMENT },
  });
  budget?.note(reading);
  return reading;
}
