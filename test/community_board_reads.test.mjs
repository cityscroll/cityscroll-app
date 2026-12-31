// Each board keeps its own calendar, so the collection is dated by the board read longest ago. One board's
// site answers a program with an anti-bot page. It is named beside the date instead of holding it back, and
// only on a refusal measured within the last week.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { recordDatesForAnswer } from "../capabilities/record_dates.mjs";
import { UNREADABLE_BOARDS, communityBoardReads, communityBoardsReadOn, unreadableBoardFaults } from "../site/community_board_reads.mjs";
import { buildSharedMeetingReadModel } from "../site/shared_meeting_read_model.mjs";
import { buildCommunityBoardMeetingIndex } from "../tools/build_community_board_meeting_index.mjs";

const NOW = Date.parse("2026-12-31T06:00:00Z");
const DAY = 86_400_000;
const HELD = "manhattan-cb-05";
const inventory = JSON.parse(readFileSync(new URL("../site/data/non_council_outcome_sources/board_source_inventory.json", import.meta.url), "utf8"));
const page = (status, html) => {
  const bytes = new TextEncoder().encode(html);
  return { ok: status === 200, status, headers: { get: (name) => (name === "content-type" ? "text/html" : null) }, arrayBuffer: async () => bytes.buffer };
};
const CHALLENGE = page(403, '<title>Just a moment...</title><script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page"></script>');
const meetingAt = (url) => page(200, `<script type="application/ld+json">${JSON.stringify({ "@type": "Event", name: "Board meeting", url: `${url}#1`, startDate: "2027-01-14T18:00:00-05:00" })}</script>`);

const TWO = { ...inventory, boards: inventory.boards.filter(({ id }) => [HELD, "brooklyn-cb-10"].includes(id)) };
const read = (observedAt, answers, previousIndex = null) => buildCommunityBoardMeetingIndex({
  observedAt, previousIndex, inventory: TWO, hearingContext: { boards: [] },
  fetchImpl: async (url) => (String(url).includes("cb5.org") ? answers.held : answers.other)?.(String(url)) ?? page(500, "error"),
});
const meetings = (index, id) => index.board_coverage.find((row) => row.board_id === id).meetings;

test("a listed board is named with its copy's day and the refusal, and does not date the others", async () => {
  const index = await read("2026-12-31T05:00:00.000Z", { held: () => CHALLENGE, other: meetingAt });
  assert.deepEqual(meetings(index, HELD).wall, { measured_at: "2026-12-31T05:00:00.000Z", fetch_status: "403", reason: "challenge_html" });
  const reads = communityBoardReads(index.board_coverage);
  assert.deepEqual(reads, {
    oldest_read_at: "2026-12-31T05:00:00.000Z", boards_read: 1,
    not_read: [{ board: "Manhattan Community Board 5", copy_from: "2026-01-17T21:49:15.000Z", measured_at: "2026-12-31T05:00:00.000Z", reason: "an anti-bot check" }],
  });
  // The answer to a question about meetings takes its date from the same summary.
  const model = buildSharedMeetingReadModel({ cityRecordRows: [], communityBoardIndex: index, generatedAt: index.generated_at, now: "2027-01-20T00:00:00Z" });
  const [date] = recordDatesForAnswer("browse_meetings", { availability: "empty", results: [], coverage: { sources: { community_board: model.sources.community_board } } }, { nowMs: NOW });
  assert.equal(date.last_read_at, "2026-12-31T05:00:00.000Z");
});

test("a board that failed keeps the day it was last read, and dates the whole collection", async () => {
  const first = await read("2026-12-28T05:00:00.000Z", { held: () => CHALLENGE, other: meetingAt });
  const index = await read("2026-12-31T05:00:00.000Z", { held: () => CHALLENGE }, first);
  assert.equal(meetings(index, "brooklyn-cb-10").last_read_at, "2026-12-28T05:00:00.000Z");
  const reads = communityBoardReads(index.board_coverage);
  assert.equal(communityBoardsReadOn(reads, NOW), "2026-12-28T05:00:00.000Z");
  const [date] = recordDatesForAnswer("browse_meetings", { availability: "empty", coverage: { sources: { community_board: { generated_at: index.generated_at, reads } } } }, { nowMs: NOW });
  assert.equal(date.state, "behind", "the day the index was put together does not count");
});

test("a listed board needs a refusal measured within the last week", async () => {
  const walled = await read("2026-12-31T05:00:00.000Z", { held: () => CHALLENGE, other: meetingAt });
  assert.deepEqual(unreadableBoardFaults(walled.board_coverage, NOW), []);
  assert.deepEqual(unreadableBoardFaults(walled.board_coverage, NOW + 8 * DAY), [`${HELD} was last measured more than a week ago`]);
  assert.equal(communityBoardsReadOn(communityBoardReads(walled.board_coverage), NOW + 8 * DAY), "2026-01-17T21:49:15.000Z");

  // An error or a bare refusal is not a wall, so the board's old copy counts.
  for (const answer of [page(500, "error"), page(403, "<h1>Access Denied</h1>")]) {
    const failed = await read("2026-12-31T05:00:00.000Z", { held: () => answer, other: meetingAt });
    assert.deepEqual(unreadableBoardFaults(failed.board_coverage, NOW), [`${HELD} is listed without a measured anti-bot page`]);
    assert.equal(communityBoardsReadOn(communityBoardReads(failed.board_coverage), NOW), "2026-01-17T21:49:15.000Z");
  }
  // A failure after a measured refusal does not renew it.
  const later = await read("2027-01-05T05:00:00.000Z", { other: meetingAt }, walled);
  assert.equal(meetings(later, HELD).wall.measured_at, "2026-12-31T05:00:00.000Z");
});

test("a listed board leaves the list the day it is read", async () => {
  const walled = await read("2026-12-30T05:00:00.000Z", { held: () => CHALLENGE, other: meetingAt });
  const opened = await read("2026-12-31T05:00:00.000Z", { held: meetingAt, other: meetingAt }, walled);
  assert.equal(meetings(opened, HELD).retained_snapshot, null);
  assert.equal(meetings(opened, HELD).last_read_at, "2026-12-31T05:00:00.000Z");
  assert.deepEqual(communityBoardReads(opened.board_coverage).not_read, []);
  assert.deepEqual(unreadableBoardFaults(opened.board_coverage, NOW), [`${HELD} is listed without a measured anti-bot page`]);
});

test("only a listed board can be left out, and every board has a calendar to read", () => {
  const row = { board_id: "queens-cb-01", board_name: "Queens Community Board 1", meetings: { last_read_at: null, wall: { measured_at: "2026-12-31T05:00:00Z", reason: "challenge_html" } } };
  assert.deepEqual(communityBoardReads([row]), { oldest_read_at: null, boards_read: 1, not_read: [] });
  assert.deepEqual([...UNREADABLE_BOARDS], [HELD]);
  assert.deepEqual(inventory.boards.filter(({ upcoming }) => !upcoming?.url).map(({ id }) => id), []);
});
