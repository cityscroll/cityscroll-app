import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import { fetchCommunityBoardSource, parsePdfCalendarSource } from "../site/community_board_source_adapters.mjs";
import { upcomingCollectionRecords } from "../site/community_board_retained_meeting_details.mjs";
import { meetingCalendarHasEventTime } from "../site/hearing_attend_pack.mjs";
import { bsaCalendarOccurrences } from "../site/observer_calendar_occurrences.mjs";
import { readDocument } from "../warehouse/lib/document_reader.mjs";
import {
  assertCalendarReaderReady,
  calendarReminderAllowed,
  layoutTextFromReading,
  readCalendarPdf,
  summarizeScannedCalendarReads,
} from "../tools/lib/pdf_calendar_text.mjs";

const FIXTURE_DIR = new URL("./fixtures/community_board_pdf_calendars/", import.meta.url);

function layoutPdf() {
  const stream = Buffer.from(
    "BT /F1 10 Tf 36 700 Td (SUNDAY            MONDAY) Tj 0 -14 Td (Full Board           7:00 p.m.) Tj ET",
  );
  return Buffer.concat([
    Buffer.from(
      "%PDF-1.4\n"
      + "1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n"
      + "2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n"
      + "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 800 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n"
      + `4 0 obj<</Length ${stream.length}>>stream\n`,
    ),
    stream,
    Buffer.from(
      "\nendstream\nendobj\n"
      + "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Courier>>endobj\n"
      + "trailer<</Root 1 0 R>>\n"
      + "%%EOF\n",
    ),
  ]);
}

const hasPdftotext = spawnSync("pdftotext", ["-v"]).status === 0;

test("layout text from the document reader matches pdftotext for a text-layer calendar", { skip: hasPdftotext ? false : "pdftotext (poppler-utils) is not installed" }, async () => {
  const bytes = layoutPdf();
  const direct = spawnSync("pdftotext", ["-layout", "-", "-"], { input: bytes, encoding: "utf8" });
  assert.equal(direct.status, 0);
  const reading = await readDocument({ bytes, ocr: { mode: "off" } });
  assert.equal(layoutTextFromReading(reading), direct.stdout);
  const calendar = await readCalendarPdf(bytes, { assertOcrTools: () => {} });
  assert.equal(calendar.text, direct.stdout);
  assert.equal(calendar.ocr_text, "");
  assert.deepEqual(calendar.ocr_pages, []);
});

test("every retained calendar fixture keeps the same meetings when rejoined as layout text", () => {
  const names = readdirSync(FIXTURE_DIR).filter((name) => name.endsWith(".txt")).sort();
  assert.ok(names.length >= 8);
  for (const name of names) {
    const fixture = readFileSync(new URL(name, FIXTURE_DIR), "utf8");
    const rejoined = layoutTextFromReading({
      layout_ends_with_form_feed: false,
      pages: [{ layout_text: fixture, method: "text_layer" }],
    });
    assert.equal(rejoined, fixture, name);
    const source = {
      adapter: "pdf_calendar_v1",
      role: "upcoming_meetings",
      board_id: "bronx-cb-10",
      url: "https://www.nyc.gov/site/bronxcb10/calendar/calendar.page",
    };
    const options = { observedAt: "2026-08-22T12:00:00Z", receipt: { status: "ok", observed_at: "2026-08-22T12:00:00Z" } };
    assert.deepEqual(
      parsePdfCalendarSource(rejoined, source, options),
      parsePdfCalendarSource(fixture, source, options),
      name,
    );
  }
});

test("a meeting read only from OCR is published with the scan mark and kept out of reminders", async () => {
  const html = `<a href="https://www.nyc.gov/assets/example/September-2026-Calendar.pdf">September 2026 Calendar</a>`;
  const result = await fetchCommunityBoardSource({
    adapter: "pdf_calendar_v1",
    role: "upcoming_meetings",
    board_id: "staten-island-cb-01",
    url: "https://www.nyc.gov/site/statenislandcb1/meetings/meetings.page",
  }, {
    observedAt: "2026-08-22T12:00:00Z",
    extractPdfText: async () => ({
      text: "",
      ocr_text: "Full Board Meeting, September 9, 2026, 6:30 PM, 130 Stuyvesant Place",
      ocr_pages: [1],
    }),
    fetchImpl: async (url) => {
      if (/\.pdf(?:$|[?#])/i.test(url)) {
        return { ok: true, status: 200, headers: { get: () => "application/pdf" }, arrayBuffer: async () => new ArrayBuffer(8) };
      }
      const bytes = new TextEncoder().encode(html);
      return { ok: true, status: 200, headers: { get: () => "text/html" }, arrayBuffer: async () => bytes.buffer };
    },
  });
  assert.equal(result.records.length, 1);
  const meeting = result.records[0];
  assert.equal(meeting.date, "2026-09-09");
  assert.equal(meeting.text_source, "ocr");
  assert.equal(meeting.reminder_eligible, false);
  assert.deepEqual(meeting.ocr_pages, [1]);
  assert.match(meeting.scan_reading.note, /scanned calendar/);
  assert.equal(meeting.scan_reading.source_url, "https://www.nyc.gov/assets/example/September-2026-Calendar.pdf");
  assert.equal(meeting.calendar_text_layer_empty, true);
  assert.equal(calendarReminderAllowed(meeting), false);
  assert.equal(upcomingCollectionRecords([meeting], { asOfDay: "2026-08-22" }).length, 0);
  assert.equal(meetingCalendarHasEventTime({ ...meeting, event_date: meeting.start_at }), false);
  const summary = summarizeScannedCalendarReads(result.records);
  assert.equal(summary.meetings_added, 1);
  assert.equal(summary.meetings_held_from_reminders, 1);
  assert.deepEqual(summary.by_board, [{
    board_id: "staten-island-cb-01",
    calendars_empty_before_read_after: 1,
    meetings_added: 1,
    meetings_held_from_reminders: 1,
  }]);
});

test("the same meeting in the text layer is not marked as scan-only", async () => {
  const line = "Full Board Meeting, September 9, 2026, 6:30 PM";
  const result = await fetchCommunityBoardSource({
    adapter: "pdf_calendar_v1",
    role: "upcoming_meetings",
    board_id: "bronx-cb-10",
    url: "https://www.nyc.gov/site/bronxcb10/calendar/calendar.page",
    format: "pdf",
  }, {
    observedAt: "2026-08-22T12:00:00Z",
    extractPdfText: async () => ({ text: line, ocr_text: line, ocr_pages: [2] }),
    fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => "application/pdf" }, arrayBuffer: async () => new ArrayBuffer(8) }),
  });
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].text_source, undefined);
  assert.equal(calendarReminderAllowed(result.records[0]), true);
  assert.equal(summarizeScannedCalendarReads(result.records).meetings_added, 0);
});

test("a scanned BSA session stays out of the calendar feed", () => {
  const session = {
    meeting_id: "meeting:bsa_calendar:2026-09-14",
    bsa_session_id: "2026-09-14",
    title: "Public hearing",
    event_date: "2026-09-14",
    source_url: "https://www.nyc.gov/assets/bsa/downloads/pdf/lineup/agenda.pdf",
    source_span: "page 1",
    text_source: "ocr",
    reminder_eligible: false,
  };
  assert.deepEqual(bsaCalendarOccurrences([session]), []);
  assert.equal(bsaCalendarOccurrences([{ ...session, text_source: undefined, reminder_eligible: undefined }]).length, 1);
});

test("a calendar run stops before fetch when OCR tools are missing", () => {
  assert.throws(
    () => assertCalendarReaderReady(() => { throw new Error("OCR requires tesseract, but `tesseract --version` failed: ENOENT"); }),
    /tesseract/,
  );
});
