/**
 * Read a calendar or agenda PDF through the shared document reader.
 * Text-layer layout text stays apart from text read by OCR.
 */
import { readDocument } from "../../warehouse/lib/document_reader.mjs";
import { assertOcrBinariesAvailable } from "../../warehouse/lib/selective_ocr.mjs";

export const SCANNED_CALENDAR_NOTE = "This date was read from a scanned calendar. The official calendar governs.";

function toUint8(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  return new Uint8Array(bytes || []);
}

/** Rejoin per-page layout text into the same string the layout extractor printed. */
export function layoutTextFromReading(reading) {
  const pages = reading?.pages || [];
  if (!pages.length) return "";
  if (pages.some((page) => typeof page.layout_text !== "string")) return null;
  const body = pages.map((page) => page.layout_text).join("\f");
  return reading.layout_ends_with_form_feed === false ? body : `${body}\f`;
}

/** Text OCR added on a page, without the text layer that was already there. */
export function ocrAdditionFromReading(reading) {
  const parts = [];
  for (const page of reading?.pages || []) {
    if (page.method !== "ocr") continue;
    const layer = String(page.text_layer_text || "");
    const text = String(page.text || "");
    if (!layer) parts.push(text);
    else if (text.startsWith(`${layer}\n`)) parts.push(text.slice(layer.length + 1));
    else if (text !== layer) parts.push(text);
  }
  return parts.map((part) => part.trim()).filter(Boolean).join("\n\n");
}

/**
 * Fail before any calendar fetch when the OCR tools are not installed.
 * A missing tool is a broken run, not an unread document.
 */
export function assertCalendarReaderReady(assertImpl = assertOcrBinariesAvailable) {
  assertImpl();
}

/**
 * Read one calendar PDF. `text` is the text-layer layout. `ocr_text` is only
 * what OCR added, and `ocr_pages` names those pages.
 */
export async function readCalendarPdf(bytes, {
  cacheDir = null,
  readImpl = readDocument,
  assertOcrTools = assertOcrBinariesAvailable,
  maxNewPages = 12,
} = {}) {
  assertOcrTools();
  const raw = toUint8(bytes);
  const reading = await readImpl({
    bytes: Buffer.from(raw),
    cacheDir,
    ocr: { mode: "flagged", maxNewPages },
  });
  const layout = layoutTextFromReading(reading);
  return {
    text: layout || "",
    ocr_text: ocrAdditionFromReading(reading),
    ocr_pages: [...(reading?.ocr_applied_pages || [])],
    status: reading?.status || "failed",
    reason: reading?.reason || null,
    kind: reading?.kind || null,
  };
}

export function scannedCalendarNotice(record = {}) {
  if (record.text_source !== "ocr" && record.scan_reading?.text_source !== "ocr") return null;
  const sourceUrl = record.scan_reading?.source_url || record.record_url || record.source_url || null;
  return {
    note: record.scan_reading?.note || SCANNED_CALENDAR_NOTE,
    source_url: sourceUrl,
    ocr_pages: record.ocr_pages || record.scan_reading?.ocr_pages || [],
  };
}

/** A date, time, or place taken only from OCR is not a reminder. */
export function calendarReminderAllowed(record = {}) {
  if (!record) return false;
  if (record.reminder_eligible === false) return false;
  if (record.text_source === "ocr") return false;
  return true;
}

function meetingKey(record) {
  return `${record?.date || ""}|${String(record?.title || "").trim().toLowerCase()}`;
}

/**
 * Keep text-layer meetings as they are. Meetings found only in OCR text are
 * marked and kept off reminders.
 */
export function partitionCalendarMeetings(layerRecords = [], ocrRecords = [], { sourceUrl = null, ocrPages = [] } = {}) {
  const seen = new Set(layerRecords.map(meetingKey));
  const marked = [];
  for (const record of ocrRecords) {
    if (seen.has(meetingKey(record))) continue;
    seen.add(meetingKey(record));
    marked.push({
      ...record,
      text_source: "ocr",
      ocr_pages: [...ocrPages],
      reminder_eligible: false,
      scan_reading: {
        text_source: "ocr",
        ocr_pages: [...ocrPages],
        source_url: sourceUrl,
        note: SCANNED_CALENDAR_NOTE,
      },
    });
  }
  return { records: [...layerRecords, ...marked], ocr_only: marked };
}

/** Count, by board, calendars that had no text layer and meetings read from the scan. */
export function summarizeScannedCalendarReads(records = []) {
  const list = Array.isArray(records) ? records : [];
  const ocr = list.filter((record) => record?.record_kind === "event" && record.text_source === "ocr");
  const held = ocr.filter((record) => record.reminder_eligible === false);
  const ids = [...new Set(ocr.map((record) => record.board_id || record.body_id || ""))];
  return {
    meetings_added: ocr.length,
    meetings_held_from_reminders: held.length,
    by_board: ids.map((boardId) => {
      const mine = ocr.filter((record) => (record.board_id || record.body_id || "") === boardId);
      const empty = mine.filter((record) => record.calendar_text_layer_empty === true);
      const urls = [...new Set(empty.map((record) => record.record_url || record.source_url || ""))];
      return {
        board_id: boardId || null,
        calendars_empty_before_read_after: urls.filter(Boolean).length || (empty.length ? 1 : 0),
        meetings_added: mine.length,
        meetings_held_from_reminders: mine.filter((record) => record.reminder_eligible === false).length,
      };
    }),
  };
}
