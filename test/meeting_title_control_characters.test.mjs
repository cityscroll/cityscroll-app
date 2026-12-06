import assert from "node:assert/strict";
import test from "node:test";

import { renderMeetingDocument } from "../site/meeting_document.mjs";
import { normalizeCityRecordMeeting } from "../site/meeting_object_contract.mjs";
import { buildSharedMeetingReadModel } from "../site/shared_meeting_read_model.mjs";
import { stripControlCharacters } from "../site/text_clean.mjs";

// The City Record emits U+001A where a quotation mark was lost.
const PUBLISHED_TITLE = "NOTICE OF A FRANCHISE AND CONCESSION REVIEW COMMITTEE (\x1aFCRC\x1a) PUBLIC HEARING";
const CLEAN_TITLE = "NOTICE OF A FRANCHISE AND CONCESSION REVIEW COMMITTEE ( FCRC ) PUBLIC HEARING";
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

test("stripControlCharacters turns every control character into one space", () => {
  assert.equal(stripControlCharacters(PUBLISHED_TITLE), CLEAN_TITLE);
  assert.equal(stripControlCharacters("a\x00b\x1ac\x7fd\te\nf\u0085g"), "a b c d e f g");
  assert.equal(stripControlCharacters("  \x1a Plain title \x1a "), "Plain title");
  assert.equal(stripControlCharacters("A &amp; B <b>"), "A &amp; B <b>");
  assert.equal(stripControlCharacters(null), "");
  assert.equal(stripControlCharacters(undefined), "");
});

test("a City Record meeting object carries a title without control characters", () => {
  const meeting = normalizeCityRecordMeeting({ request_id: "20261207001", short_title: PUBLISHED_TITLE, event_date: "2026-12-07T14:00:00.000" });
  assert.equal(meeting.title, CLEAN_TITLE);
  assert.doesNotMatch(meeting.search_text, CONTROL);
});

test("the shared meeting read model drops the control character from title and short_title", () => {
  const model = buildSharedMeetingReadModel({
    cityRecordRows: [{ request_id: "20261207001", short_title: PUBLISHED_TITLE, event_date: "2026-12-07T14:00:00.000" }],
    communityBoardIndex: { generated_at: "2026-12-06T12:00:00Z", rows: [] },
    generatedAt: "2026-12-06T12:00:00Z",
    now: "2026-12-06T12:00:00Z",
  });
  const [row] = model.rows;
  assert.equal(row.title, CLEAN_TITLE);
  assert.equal(row.short_title, CLEAN_TITLE);
  assert.doesNotMatch(JSON.stringify(row).replaceAll("\\u001a", "\x1a"), CONTROL);
});

test("the record page heading matches the listed title even for a row materialized before the fix", () => {
  const html = renderMeetingDocument({
    meeting_id: "meeting:city_record:20261207001",
    source_system: "city_record",
    title: PUBLISHED_TITLE,
    event_date: "2026-12-07T14:00:00.000",
  });
  assert.match(html, new RegExp(`<h1>${CLEAN_TITLE.replaceAll("(", "\\(").replaceAll(")", "\\)")}</h1>`));
  assert.doesNotMatch(html, /\x1a/);
});
