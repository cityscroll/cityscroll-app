/**
 * Office closures and trial calendar entries are published calendar entries,
 * not meetings: the default Meetings list leaves them out and the Show filter
 * brings each set back. A placeholder midnight is never printed as a time.
 *
 *   node --test test/meeting_entry_kinds.test.mjs
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { meetingEntryKind, meetingStartIsPlaceholder } from "../site/meeting_object_contract.mjs";
import {
  buildMeetingsResult,
  meetingWhen,
  parseMeetingsQuery,
  renderMeetingsCapabilityPage,
} from "../site/meetings_capability_page.mjs";

const exact = (starts_at) => ({ status: "resolved", precision: "exact_time", starts_at });

function row(id, patch = {}) {
  const event_date = patch.event_date ?? "2026-12-10T10:00:00-05:00";
  return {
    object_type: "meeting",
    meeting_id: `meeting:test:${id}`,
    title: `Meeting ${id}`,
    event_date,
    event_end: null,
    schedule: event_date ? exact(event_date) : null,
    source_system: "community_board",
    board_name: null,
    agency: null,
    venue: null,
    ...patch,
  };
}

const allDay = (day) => ({ event_date: `${day}T00:00:00-05:00`, event_end: `${day}T23:59:59-05:00` });

const ROWS = [
  row("closure-a", { title: "OFFICE CLOSED – Sample Day", ...allDay("2026-12-04") }),
  row("closure-b", { title: "Thanksgiving Day", event_date: "2026-12-05", schedule: { status: "date_only", precision: "date_only" } }),
  row("trial", { title: "OATH trial 000000", source_system: "oath_trial_calendar", event_date: "2026-12-06T10:30:00" }),
  row("notice", { title: "BOARD MEETINGS", source_system: "city_record", event_date: null, schedule: exact("2026-12-07T00:00:00") }),
  row("closed-session", { title: "Executive Committee 4 (closed session)", event_date: "2026-12-08T18:30:00-05:00" }),
  row("midnight", { title: "Overnight Vigil Committee", event_date: "2026-12-09T00:00:00-05:00" }),
];

const MODEL = {
  schema: "cityscroll.shared_meeting_read_model.v1",
  version: 1,
  generated_at: "2026-12-02T12:00:00.000Z",
  freshness: { generated_at: "2026-12-02T12:00:00.000Z", checked_at: "2026-12-02T11:00:00.000Z" },
  sources: {},
  rows: ROWS,
};

test("closure notices are recognised in the spellings publishers use", () => {
  for (const title of [
    "OFFICE CLOSED – Christmas Day",
    "Office Closed – Christmas",
    "Office closed - Veterans’ Day",
    "OFFICE CLOSED – New Year’s Day",
    "District Office Closed",
    "Board offices will be closed",
    "Christmas Day – Office Closed",
    "Office Closure: Election Day",
    "Thanksgiving Day",
    "Veterans Day",
    "Election Day",
    "Columbus Day / Indigenous People’s Day",
    "Juneteenth (observed)",
    "Closed for Labor Day",
  ]) assert.equal(meetingEntryKind({ title, source_system: "community_board" }), "office_closure", title);
});

test("meetings whose words resemble a closure or a case entry stay meetings", () => {
  for (const title of [
    "Executive Committee 4 (closed session)",
    "Executive Session - Closed to the public",
    "General Board Meeting - Date Changed for Holiday Schedule",
    "Landmarks Committee (CANCELLED)",
    "Post office closure hearing",
    "Road Closure Committee",
    "Thanksgiving Food Drive Planning",
    "Election Day Planning Committee",
    "Committee on Veterans",
    "Office Hours",
    "Public hearing on application 000000",
  ]) assert.equal(meetingEntryKind({ title, source_system: "community_board" }), "meeting", title);
});

test("a trial calendar entry is classified by its source, not its title", () => {
  assert.equal(meetingEntryKind({ source_system: "oath_trial_calendar", title: "Anything" }), "trial_calendar");
  assert.equal(meetingEntryKind({ source_system: "community_board", title: "OATH trial observers training" }), "meeting");
});

test("placeholder midnight is a date; a published midnight stays a time", () => {
  assert.equal(meetingWhen(ROWS[0]).label, "Fri, Dec 4, 2026");
  assert.equal(meetingWhen(ROWS[3]).label, "Mon, Dec 7, 2026");
  assert.equal(meetingWhen(ROWS[5]).label, "Wed, Dec 9, 2026, 12:00 AM");
  assert.equal(meetingStartIsPlaceholder({ source_system: "community_board", event_date: "2026-12-23T00:00:00Z" }), false, "a UTC instant is an evening time in New York");
});

const render = (query) => {
  const state = parseMeetingsQuery(query);
  const { result } = buildMeetingsResult(MODEL, state);
  return { result, html: renderMeetingsCapabilityPage(result, { state }) };
};
const ids = ({ result }) => result.results.map((entry) => entry.meeting_id.replace("meeting:test:", ""));

test("the default list and its count hold meetings only", () => {
  const view = render("");
  assert.deepEqual(ids(view), ["closed-session", "midnight", "notice"]);
  assert.equal(view.result.total_matches, 3);
  assert.match(view.html, />3 meetings · /);
  assert.doesNotMatch(view.html, /OFFICE CLOSED|Thanksgiving Day|OATH trial 000000/);
  assert.equal(view.html.split("12:00 AM").length - 1, 1, "only the published midnight meeting");
  assert.match(view.html, /<option value="closures">Office closures<\/option>/);
  assert.match(view.html, /<option value="trials">Trial calendars<\/option>/);
});

test("each Show option lists the entries the default leaves out", () => {
  const closures = render("show=closures");
  assert.deepEqual(ids(closures), ["closure-a", "closure-b"]);
  assert.match(closures.html, />2 office closures · /);
  assert.doesNotMatch(closures.html, /12:00 AM/);
  assert.match(closures.html, /Show: Office closures/);
  const trials = render("show=trials");
  assert.deepEqual(ids(trials), ["trial"]);
  assert.match(trials.html, />1 trial calendar entry · /);
  assert.match(trials.html, /OATH trial 000000/);
});
