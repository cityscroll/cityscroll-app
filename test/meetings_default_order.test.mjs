/**
 * The default order of a Meetings list: what is next leads, a far-dated recurring
 * occurrence never does, and no row is dropped.
 *
 *   node --test test/meetings_default_order.test.mjs
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { buildBrowseView } from "../site/browse_view.mjs";
import { MEETINGS_UPCOMING_HORIZON_DAYS, orderMeetingsByUpcomingFirst } from "../site/meetings_explorer.mjs";

const AS_OF = "2026-12-02";
const row = (id, date) => ({ meeting_id: id, title: `Meeting ${id}`, event_date: date });
const ids = (rows) => rows.map((r) => r.meeting_id);

// The read model is newest-first, so a recurring series published years ahead leads it.
const newestFirst = [
  row("far-2031", "2031-02-03T19:00:00-05:00"),
  row("far-2030", "2030-12-02T19:00:00-05:00"),
  row("next-year", "2027-11-30T09:00:00-05:00"),
  row("next-week", "2026-12-09T09:00:00-05:00"),
  row("today", "2026-12-02T10:00:00-05:00"),
  row("held-recent", "2026-11-20T10:00:00-05:00"),
  row("held-old", "2025-01-10T10:00:00-05:00"),
  row("undated", null),
];

test("what is next leads, then what was held most recently, then far-dated rows, then undated", () => {
  assert.deepEqual(ids(orderMeetingsByUpcomingFirst(newestFirst, AS_OF)), [
    "today", "next-week", "next-year", "held-recent", "held-old", "far-2030", "far-2031", "undated",
  ]);
});

test("the horizon is one year past the as-of day, inclusive", () => {
  assert.equal(MEETINGS_UPCOMING_HORIZON_DAYS, 366);
  const edge = [row("past-horizon", "2027-12-04"), row("on-horizon", "2027-12-03"), row("held", "2026-12-01")];
  assert.deepEqual(ids(orderMeetingsByUpcomingFirst(edge, AS_OF)), ["on-horizon", "held", "past-horizon"]);
});

test("every row is kept and ties keep their incoming order", () => {
  const tied = [row("b", "2026-12-05"), row("a", "2026-12-05"), row("c", "2026-12-05")];
  assert.deepEqual(ids(orderMeetingsByUpcomingFirst(tied, AS_OF)), ["b", "a", "c"]);
  assert.equal(orderMeetingsByUpcomingFirst(newestFirst, AS_OF).length, newestFirst.length);
});

test("without a usable as-of day the rows are returned as given", () => {
  assert.deepEqual(ids(orderMeetingsByUpcomingFirst(newestFirst, null)), ids(newestFirst));
  assert.deepEqual(orderMeetingsByUpcomingFirst(undefined, AS_OF), []);
});

test("the static Meetings document opens on the next meeting and still counts the far-dated rows", () => {
  const payload = { retrieved_at: `${AS_OF}T12:00:00Z`, rows: newestFirst };
  const view = buildBrowseView("meetings", payload);
  assert.equal(view.total, newestFirst.length);
  assert.equal(view.rows[0].meeting_id, "today");
  assert.equal(ids(view.rows).indexOf("far-2031"), view.rows.length - 2);
});

test("a view with no as-of day keeps the published order", () => {
  const view = buildBrowseView("meetings", { rows: newestFirst });
  assert.deepEqual(ids(view.rows), ids(newestFirst));
});
