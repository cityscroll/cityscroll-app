/**
 * The Meetings list is a thin projection of one `meetings.browse@1` read.
 *
 *   node --test test/meetings_capability_page.test.mjs
 *
 * Tier 1: pure Node, no browser. Population properties are read from the
 * committed shared meeting read model (counts, shares, order), never a named
 * record, so a publisher window rolling cannot fail the suite.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { withPinnedClock } from "./helpers/test_clock.mjs";

import {
  MEETINGS_BROWSE_LIMITS,
  meetingDisplayTitle,
  meetingStageKey,
  meetingVenueDisplay,
  meetingsBrowseFromModel,
  orderMeetingsUpcomingFirst,
} from "../capabilities/meetings.mjs";
import { wantsSemanticXml } from "../capabilities/semantic_view_projection.mjs";
import edgeWorker from "../site/pages_edge.mjs";
import {
  MEETINGS_PAGE_LIMIT,
  activeMeetingFilterChips,
  buildMeetingsResult,
  meetingHost,
  meetingWhen,
  meetingsCapabilityInput,
  meetingsCurrentNycDay,
  meetingsHref,
  meetingsViewPayload,
  modelAsOfDay,
  parseMeetingsQuery,
  renderMeetingsCapabilityPage,
  renderMeetingsCapabilityXml,
  resolveFacetAgency,
  withBsaSessions,
} from "../site/meetings_capability_page.mjs";
import { MEETING_SOURCE_SYSTEMS, meetingEntryKind } from "../site/meeting_object_contract.mjs";
import { orderMeetingsByUpcomingFirst } from "../site/meetings_explorer.mjs";
import { loadSharedMeetingReadModelDocument } from "../site/shared_meeting_read_model_shards.mjs";
import { assertCapabilityParity, auditCapabilityHtml, RECORD_CARD_LIST_MAX_HTML_BYTES } from "../tools/verify_capability_ui_tier1.mjs";

const readSite = (path) => JSON.parse(fs.readFileSync(`site${path}`, "utf8"));
const MODEL = await loadSharedMeetingReadModelDocument("/data/shared_meeting_read_model.json", async (path) => readSite(path));
const AS_OF = modelAsOfDay(MODEL);
const meetingsOnly = (rows) => rows.filter((entry) => meetingEntryKind(entry) === "meeting");

const visible = (html) => html
  .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
  .replace(/<[^>]+>/g, " ")
  .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/\s+/g, " ").trim();
const occurrences = (text, needle) => (needle ? text.split(needle).length - 1 : 0);

function row(id, patch = {}) {
  return {
    object_type: "meeting",
    meeting_id: `meeting:test:${id}`,
    title: `Meeting ${id}`,
    event_date: "2026-12-10T10:00:00",
    schedule: null,
    source_system: "city_record",
    board_name: null,
    agency: null,
    venue: null,
    ...patch,
  };
}

function modelOf(rows, extra = {}) {
  return {
    schema: "cityscroll.shared_meeting_read_model.v1",
    version: 1,
    generated_at: "2026-12-02T12:00:00.000Z",
    freshness: { generated_at: "2026-12-02T12:00:00.000Z", checked_at: "2026-12-02T11:00:00.000Z" },
    sources: { city_record: { status: "available" } },
    rows,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Capability normalization

test("a title typed twice and a venue that names its own address are each emitted once", () => {
  assert.equal(meetingDisplayTitle({ title: "Land Use Committee  Land Use Committee" }), "Land Use Committee");
  assert.equal(meetingDisplayTitle({ title: "Land Use Committee - Land Use Committee" }), "Land Use Committee");
  assert.equal(meetingDisplayTitle({ title: "Land Use Committee Meeting" }), "Land Use Committee Meeting");
  assert.equal(meetingDisplayTitle({ title: "", short_title: "Public Hearing" }), "Public Hearing");

  const addressTwice = { venue: { name: "via Video Conference, 1664 Park Avenue, New York, NY 10035", address: "via Video Conference, 1664 Park Avenue, New York, NY 10035" } };
  assert.equal(meetingVenueDisplay(addressTwice), "via Video Conference, 1664 Park Avenue, New York, NY 10035");
  const nameInsideAddress = { venue: { name: "City Hall", address: "City Hall, New York, NY 10007" } };
  assert.equal(meetingVenueDisplay(nameInsideAddress), "City Hall, New York, NY 10007");
  const streetInsideName = { venue: { name: "In Person at Knights of Columbus, 1305 86th Street and Livestreamed", address: "1305 86th Street, Brooklyn, NY 11228" } };
  assert.equal(meetingVenueDisplay(streetInsideName), "In Person at Knights of Columbus, 1305 86th Street and Livestreamed, Brooklyn, NY 11228");
  const distinct = { venue: { name: "Borough Hall", address: "209 Joralemon Street, Brooklyn, NY 11201" } };
  assert.equal(meetingVenueDisplay(distinct), "Borough Hall, 209 Joralemon Street, Brooklyn, NY 11201");
  assert.equal(meetingVenueDisplay({ venue: null }), "");
  assert.equal(meetingVenueDisplay({ title: "Room 5", venue: { name: "Room 5", address: null } }), "", "a venue that only repeats the title adds nothing");
});

test("a calendar label in the address field is not a second title or a location", () => {
  const venue = { name: null, address: "General Board Meeting" };
  const result = meetingsBrowseFromModel(modelOf([row("board", { title: "General Board", venue })]), {});
  const [meeting] = result.results;
  assert.equal(meeting.display_title, "General Board");
  assert.equal(meeting.venue_display, null);
  assert.equal(meeting.venue.address, "General Board Meeting", "keep the published address intact");
  assert.equal(meetingVenueDisplay({ title: "General Board", venue: { name: "General Board Meeting Room" } }),
    "General Board Meeting Room", "a longer venue still identifies a place");
});

test("every result row carries one display title, one venue line and one stage", () => {
  const result = meetingsBrowseFromModel(modelOf([
    row("a", { title: "Parks Committee Parks Committee", venue: { name: "Room 1", address: "Room 1" } }),
  ]), {});
  const [first] = result.results;
  assert.equal(first.display_title, "Parks Committee");
  assert.equal(first.venue_display, "Room 1");
  assert.equal(first.process_stage, meetingStageKey(first));
  assert.equal(first.title, "Parks Committee Parks Committee", "the publisher's own fields stay as published");
});

test("a venue field containing only the meeting label does not repeat the card title", () => {
  const venue = { address: "General Board Meeting" };
  const result = meetingsBrowseFromModel(modelOf([
    row("label-only", { title: "General Board", venue }),
    row("with-address", { title: "General Board", venue: { address: "Borough Hall, 209 Joralemon Street" } }),
  ]), {});
  assert.deepEqual(result.results[0].venue, venue);
  assert.equal(result.results[0].venue_display, null);
  assert.equal(result.results[1].venue_display, "Borough Hall, 209 Joralemon Street");
});

test("meetings.browse@1 pages 25 by default with an explicit next_cursor and total_count", () => {
  assert.equal(MEETINGS_BROWSE_LIMITS.default, 25);
  const rows = Array.from({ length: 60 }, (_, i) => row(String(i).padStart(3, "0"), { event_date: `2026-12-${String(1 + (i % 28)).padStart(2, "0")}T10:00:00` }));
  const model = modelOf(rows);
  const first = meetingsBrowseFromModel(model, {});
  assert.equal(first.results.length, 25);
  assert.equal(first.total_matches, 60);
  assert.equal(first.pagination.total_count, 60);
  assert.equal(first.pagination.limit, 25);
  assert.equal(first.pagination.offset, 0);
  assert.equal(first.pagination.truncated, true);
  assert.equal(typeof first.pagination.next_cursor, "string");
  const second = meetingsBrowseFromModel(model, { cursor: first.pagination.next_cursor });
  assert.equal(second.pagination.offset, 25);
  const third = meetingsBrowseFromModel(model, { cursor: second.pagination.next_cursor });
  assert.equal(third.results.length, 10);
  assert.equal(third.pagination.next_cursor, null);
  const seen = [...first.results, ...second.results, ...third.results].map((r) => r.meeting_id);
  assert.equal(new Set(seen).size, 60, "pages neither repeat nor skip a meeting");
});

test("the default order and filters of the capability are unchanged by the additive inputs", () => {
  const model = modelOf([row("b", { event_date: "2026-12-20T10:00:00" }), row("a", { event_date: "2026-12-05T10:00:00" })]);
  const result = meetingsBrowseFromModel(model, {});
  assert.deepEqual(result.results.map((r) => r.meeting_id), ["meeting:test:a", "meeting:test:b"]);
  assert.equal(Object.hasOwn(result.filters, "order"), false);
  assert.equal(Object.hasOwn(result.filters, "stage"), false);
  assert.throws(() => meetingsBrowseFromModel(model, { order: "newest" }), /order is unsupported/);
  assert.throws(() => meetingsBrowseFromModel(model, { stage: "someday" }), /stage is unsupported/);
});

test("upcoming_first leads with what is next and never with a far-dated recurring occurrence", () => {
  const newestFirst = [
    row("far-2031", { event_date: "2031-02-03T19:00:00-05:00" }),
    row("far-2030", { event_date: "2030-12-02T19:00:00-05:00" }),
    row("next-year", { event_date: "2027-11-30T09:00:00-05:00" }),
    row("next-week", { event_date: "2026-12-09T09:00:00-05:00" }),
    row("today", { event_date: "2026-12-02T10:00:00-05:00" }),
    row("held-recent", { event_date: "2026-11-20T10:00:00-05:00" }),
    row("held-old", { event_date: "2025-01-10T10:00:00-05:00" }),
    row("undated", { event_date: null }),
  ];
  const ids = (rows) => rows.map((r) => r.meeting_id.replace("meeting:test:", ""));
  assert.deepEqual(ids(orderMeetingsUpcomingFirst(newestFirst, "2026-12-02")), [
    "today", "next-week", "next-year", "held-recent", "held-old", "far-2030", "far-2031", "undated",
  ]);
  // The list order is the one the static Meetings document already used: the two implementations agree.
  assert.deepEqual(ids(orderMeetingsUpcomingFirst(newestFirst, "2026-12-02")), ids(orderMeetingsByUpcomingFirst(newestFirst, "2026-12-02")));
  assert.deepEqual(ids(orderMeetingsUpcomingFirst(newestFirst, null)), ids(newestFirst));

  const result = meetingsBrowseFromModel(modelOf(newestFirst), { order: "upcoming_first" });
  assert.equal(ids(result.results)[0], "today");
  assert.equal(result.total_matches, newestFirst.length, "no row is dropped");
});

test("stage counts cover the list, are taken before the stage filter, and a retained past meeting is never dropped", () => {
  const model = modelOf([
    row("keep"),
    row("held-detail", { collection_visibility: "suppressed", event_date: "2026-01-05T10:00:00" }),
  ]);
  const all = meetingsBrowseFromModel(model, {});
  assert.equal(all.total_matches, 2, "a suppressed retained past meeting is a real meeting and stays listed");
  const counts = all.coverage.stage_counts;
  assert.equal(Object.values(counts).reduce((a, b) => a + b, 0), 2);
  const stage = meetingStageKey(model.rows[0]);
  const staged = meetingsBrowseFromModel(model, { stage });
  assert.equal(staged.total_matches, counts[stage]);
  assert.deepEqual(staged.coverage.stage_counts, counts, "counts are taken before the stage filter");
});

test("a borough filter reads the structured affected area, not only free text", () => {
  const model = modelOf([
    row("a", { affected_area: { boroughs: ["Queens"] }, description: "1 Centre Street" }),
    row("b", { affected_area: { boroughs: ["Bronx"] } }),
  ]);
  const result = meetingsBrowseFromModel(model, { geography: "Queens" });
  assert.deepEqual(result.results.map((r) => r.meeting_id), ["meeting:test:a"]);
});

// ---------------------------------------------------------------------------
// The document

const STATE = parseMeetingsQuery("");
const FIRST = buildMeetingsResult(MODEL, STATE);
const HTML = renderMeetingsCapabilityPage(FIRST.result, { state: STATE });
const TEXT = visible(HTML);

test("the committed read model supplies a real, multi-page list", () => {
  assert.ok(FIRST.result.total_matches > 3 * MEETINGS_PAGE_LIMIT, "population floor: more than three pages of meetings");
  assert.equal(FIRST.result.pagination.limit, MEETINGS_PAGE_LIMIT);
  assert.equal(FIRST.result.total_matches, meetingsOnly(MODEL.rows).length, "every meeting in the read model is listed, none dropped");
  assert.equal(FIRST.input.order, "upcoming_first");
});

test("the first page is at most 25 rows, within the record-card list budget, with a labelled next-page link and no diamond", () => {
  const rows = HTML.match(/<li class="cap-row cap-meeting-row record-card"/g) || [];
  assert.ok(rows.length > 0 && rows.length <= 25, `${rows.length} rows`);
  assert.ok(Buffer.byteLength(HTML) <= RECORD_CARD_LIST_MAX_HTML_BYTES, `${Buffer.byteLength(HTML)} bytes`);
  assert.ok((HTML.match(/<button\b/g) || []).length <= 120);
  assert.doesNotMatch(HTML, /◆/);
  assert.match(HTML, /<a href="[^"]+" rel="next" data-meetings-more>Next 25<\/a>/);
  assert.match(HTML, /data-capability-ref="meetings\.browse@1"/);
  assert.match(HTML, /rel="alternate" type="application\/xml"[^>]*href="\/browse\/meetings\/\?format=xml"/);
  assert.match(TEXT, new RegExp(`Showing 1–25 of ${FIRST.result.total_matches.toLocaleString("en-US")} meetings`));
});

test("Tier 1: the document is clean and agrees 1:1 with the capability result and the XML view", () => {
  const audit = auditCapabilityHtml(HTML, { route: "/browse/meetings/", maxBytes: RECORD_CARD_LIST_MAX_HTML_BYTES, requireShellMarker: true });
  assert.deepEqual(audit.failures, []);
  const xml = renderMeetingsCapabilityXml(FIRST.result, { state: STATE });
  const viewParity = assertCapabilityParity({ route: "/browse/meetings/", capabilityRef: "meetings.browse@1", capabilityPayload: meetingsViewPayload(FIRST.result), html: HTML, xml });
  assert.deepEqual(viewParity.failures, []);
  const resultParity = assertCapabilityParity({ route: "/browse/meetings/", capabilityRef: "meetings.browse@1", capabilityPayload: FIRST.result, html: HTML });
  assert.deepEqual(resultParity.failures, []);
  assert.equal(resultParity.tokens.ids.length, FIRST.result.results.length);
});

test("stage-count pills are spaced, labelled once, and never jammed", () => {
  assert.match(TEXT, /Current stage All stages · [\d,]+ /);
  assert.match(TEXT, /Scheduled · [\d,]+/);
  assert.doesNotMatch(TEXT, /\b(?:All stages|Scheduled|Agenda|Held|Outcomes)\d/);
  assert.equal(occurrences(HTML, 'id="meetings-stage-label"'), 1);
  const counts = FIRST.result.coverage.stage_counts;
  const all = Object.values(counts).reduce((a, b) => a + b, 0);
  assert.equal(all, FIRST.result.total_matches, "the rail counts the same list the page totals");
  for (const [id, count] of Object.entries(counts)) {
    if (count === 0) assert.doesNotMatch(HTML, new RegExp(`process=${id}"`), `an empty stage (${id}) is not offered`);
  }
});

test("no card prints its title or its venue more than once", () => {
  const cards = HTML.match(/<li class="cap-row cap-meeting-row record-card"[\s\S]*?<\/li>/g) || [];
  assert.ok(cards.length > 0);
  for (const [index, card] of cards.entries()) {
    const item = meetingsViewPayload(FIRST.result).items[index];
    assert.equal(occurrences(visible(card), item.display_title), 1, `title of ${item.meeting_id}`);
    if (item.venue_display) assert.equal(occurrences(visible(card), item.venue_display), 1, `venue of ${item.meeting_id}`);
    assert.equal(occurrences(card, "title="), 0, "no title attribute repeats the heading");
  }
  const xml = renderMeetingsCapabilityXml(FIRST.result, { state: STATE });
  const blocks = xml.split(/<item index="\d+">/).slice(1);
  const items = meetingsViewPayload(FIRST.result).items;
  assert.equal(blocks.length, items.length);
  // Mirror the XML renderer's escape table: a title or venue with a quote or an apostrophe is
  // escaped too, and which rows carry one changes with every refresh.
  const xmlText = (value) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
  for (const [index, item] of items.entries()) {
    assert.equal(occurrences(blocks[index], xmlText(item.display_title)), 1, `XML title of ${item.meeting_id}`);
    if (item.venue_display) assert.equal(occurrences(blocks[index], xmlText(item.venue_display)), 1, `XML venue of ${item.meeting_id}`);
  }
});

test("the list opens on what is next: the first meeting is within a year of the as-of day and far-dated rows come last", () => {
  const day = (iso) => String(iso).slice(0, 10);
  const horizon = new Date(`${AS_OF}T00:00:00Z`);
  horizon.setUTCDate(horizon.getUTCDate() + 366);
  const limit = horizon.toISOString().slice(0, 10);
  const first = meetingsViewPayload(FIRST.result).items[0];
  assert.ok(first.start, "the first meeting has a readable date");
  assert.ok(day(first.start) >= AS_OF, "the first meeting is today or later");
  assert.ok(day(first.start) <= limit, `${first.start} is past ${limit}`);
  const visibleRows = MODEL.rows;
  const walk = meetingsBrowseFromModel(MODEL, { order: "upcoming_first", limit: 100 });
  assert.equal(walk.total_matches, visibleRows.length);
  const all = [];
  let cursor = null;
  do {
    const page = meetingsBrowseFromModel(MODEL, { order: "upcoming_first", limit: 100, ...(cursor ? { cursor } : {}) });
    all.push(...page.results);
    cursor = page.pagination.next_cursor;
  } while (cursor);
  assert.equal(all.length, visibleRows.length, "every meeting is reachable, none dropped");
  const days = all.map((r) => day(r.event_date));
  const farIndex = days.findIndex((d) => d && d > limit);
  if (farIndex >= 0) {
    assert.ok(days.slice(0, farIndex).every((d) => !d || d <= limit), "nothing within a year follows a far-dated row");
  }
});

test("the page and the browser-free order agree on the same as-of day", () => {
  assert.match(AS_OF, /^\d{4}-\d{2}-\d{2}$/);
  const input = meetingsCapabilityInput(parseMeetingsQuery("when=week"), AS_OF);
  assert.equal(input.from, AS_OF);
  assert.ok(input.to > input.from);
  assert.equal(meetingsCapabilityInput(parseMeetingsQuery("when=past"), AS_OF).from, undefined);
  assert.equal(meetingsCapabilityInput(parseMeetingsQuery("day=2026-12-09"), AS_OF).from, "2026-12-09");
});

test("a meeting's time is New York wall time and shown only when the schedule is exact", () => {
  const exact = (starts_at) => ({ status: "resolved", precision: "exact_time", starts_at });
  assert.equal(meetingWhen({ event_date: "2026-12-15T09:00:00.000", schedule: exact("2026-12-15T09:00:00.000") }).label, "Tue, Dec 15, 2026, 9:00 AM");
  assert.equal(meetingWhen({ event_date: "2026-12-02T23:00:00Z", schedule: exact("2026-12-02T23:00:00Z") }).label, "Wed, Dec 2, 2026, 6:00 PM");
  assert.equal(meetingWhen({ event_date: "2026-12-03T03:30:00Z", schedule: exact("2026-12-03T03:30:00Z") }).label, "Wed, Dec 2, 2026, 10:30 PM");
  assert.equal(meetingWhen({ event_date: "2026-12-15T09:00:00.000", schedule: null }).label, "Tue, Dec 15, 2026");
  assert.equal(meetingWhen({ event_date: null }).label, "");
  assert.equal(meetingHost({ board_name: "Manhattan Community Board 6" }, "Transportation Committee Meeting"), "Manhattan Community Board 6");
  assert.equal(meetingHost({ agency: "Comptroller" }, "Comptroller Audit Committee"), "", "a host the title already names is not repeated");
});

// ---------------------------------------------------------------------------
// Query, filters, paging

test("every active filter is one removable chip and one selected control", () => {
  const state = parseMeetingsQuery("q=housing&when=week&process=scheduled&boro=Brooklyn&agency=Comptroller");
  assert.deepEqual(activeMeetingFilterChips(state).map((chip) => chip.key), ["q", "when", "process", "boro", "agency"]);
  const { result } = buildMeetingsResult(MODEL, state);
  const html = renderMeetingsCapabilityPage(result, { state });
  assert.match(html, /<option value="week" selected>Next 7 days<\/option>/);
  assert.match(html, /<option value="Brooklyn" selected>Brooklyn<\/option>/);
  assert.match(html, /name="q" value="housing"/);
  assert.match(html, /aria-label="Remove filter: Keyword: housing"/);
  assert.equal(meetingsHref(state, { q: "" }), "/browse/meetings/?when=week&process=scheduled&boro=Brooklyn&agency=Comptroller");
  assert.equal(meetingsHref(parseMeetingsQuery("when=upcoming"), { cursor: "abc" }), "/browse/meetings/?when=upcoming&cursor=abc");
  assert.equal(parseMeetingsQuery("when=nonsense&process=nope&boro=Gotham").when, "");
});

test("a keyword narrows the list and an empty result gives removal links, not a bare empty list", () => {
  const state = parseMeetingsQuery("q=zzzz-no-such-meeting-zzzz&boro=Queens");
  const { result } = buildMeetingsResult(MODEL, state);
  assert.equal(result.availability, "empty");
  const html = renderMeetingsCapabilityPage(result, { state });
  const text = visible(html);
  assert.match(text, /No meetings match this selection/);
  assert.match(html, /Remove Keyword: zzzz-no-such-meeting-zzzz/);
  assert.doesNotMatch(text, /Current stage/, "a stage label never sits over an empty row");
  assert.doesNotMatch(html, /data-meetings-list/);
});

test("a stage filter lists that stage and keeps the rail counts of the others", () => {
  const stage = Object.entries(FIRST.result.coverage.stage_counts).find(([, count]) => count > 0)[0];
  const state = parseMeetingsQuery(`process=${stage}`);
  const { result } = buildMeetingsResult(MODEL, state);
  assert.equal(result.total_matches, FIRST.result.coverage.stage_counts[stage]);
  assert.deepEqual(result.coverage.stage_counts, FIRST.result.coverage.stage_counts);
  assert.ok(result.results.every((r) => r.process_stage === stage));
  const html = renderMeetingsCapabilityPage(result, { state });
  assert.match(html, /aria-current="page"[^>]*>[^<]*· <span class="cap-tab-count">/);
});

test("the next page continues exactly where the first stopped, and a stale cursor answers with the first page", () => {
  const second = buildMeetingsResult(MODEL, parseMeetingsQuery(`cursor=${FIRST.result.pagination.next_cursor}`));
  assert.equal(second.expiredCursor, false);
  assert.equal(second.result.pagination.offset, 25);
  const firstIds = new Set(FIRST.result.results.map((r) => r.meeting_id));
  assert.ok(second.result.results.every((r) => !firstIds.has(r.meeting_id)));
  const html = renderMeetingsCapabilityPage(second.result, { state: parseMeetingsQuery(`cursor=${FIRST.result.pagination.next_cursor}`) });
  assert.match(visible(html), /Showing 26–50 of/);
  assert.match(html, /Back to the first 25/);

  const stale = buildMeetingsResult(MODEL, parseMeetingsQuery("cursor=eyJ2ZXJzaW9uIjoxfQ"));
  assert.equal(stale.expiredCursor, true);
  assert.equal(stale.result.pagination.offset, 0);
  const staleHtml = renderMeetingsCapabilityPage(stale.result, { state: parseMeetingsQuery("cursor=eyJ2ZXJzaW9uIjoxfQ"), expiredCursor: true });
  assert.match(visible(staleHtml), /That page link is out of date\. Showing the first 25 meetings\./);
});

test("an out-of-date calendar is named in words, never by its source id", () => {
  const state = parseMeetingsQuery("");
  for (const id of [...MEETING_SOURCE_SYSTEMS, "some_new_calendar"]) {
    const model = modelOf([row("a", { source_system: id })], { sources: { [id]: { status: "stale" } } });
    const { result } = buildMeetingsResult(model, state, { today: "2026-12-02" });
    const text = visible(renderMeetingsCapabilityPage(result, { state }));
    assert.match(text, /is out of date, so some meetings from it may be missing\./, id);
    assert.ok(!text.includes(id), `${id} is not shown to a reader`);
  }
});

test("a filter the page cannot apply is named, never silently dropped", () => {
  const state = parseMeetingsQuery("q=board&cd=M06&unknownthing=1&walk_source=search&walk_query=board&lang=es");
  assert.deepEqual(state.unsupported, ["cd", "unknownthing"], "traversal metadata and the document language are not filters");
  assert.equal(parseMeetingsQuery("kw=old").q, "old", "the earlier keyword name still reads");
  const { result } = buildMeetingsResult(MODEL, state);
  assert.match(visible(renderMeetingsCapabilityPage(result, { state })), /does not apply these filters: cd, unknownthing/);
});

test("a legacy agency scope arrives as an entity ref and resolves to the agency the list holds", () => {
  const names = [...new Set(MODEL.rows.map((r) => r.agency).filter(Boolean))];
  assert.ok(names.length > 0);
  const name = names[0];
  const state = parseMeetingsQuery(`facet=${encodeURIComponent(JSON.stringify({ entity_refs_all: ["agency:id:does-not-exist"] }))}`);
  assert.equal(resolveFacetAgency(state.facetAgencyRefs, names), "");
  assert.equal(resolveFacetAgency([], names), "");
  const scoped = buildMeetingsResult(MODEL, parseMeetingsQuery(`agency=${encodeURIComponent(name)}`));
  assert.ok(scoped.result.results.every((r) => r.agency === name));
});

test("the Board of Standards and Appeals sessions the earlier page listed are listed here, once", () => {
  const bsa = readSite("/data/bsa_calendar.json");
  const sessions = bsa.rows || bsa.sessions;
  assert.ok(sessions.length > 0);
  const merged = withBsaSessions(MODEL, bsa);
  const calendar = withBsaSessions({ rows: [], generated_at: MODEL.generated_at }, bsa);
  assert.equal(calendar.rows.length, sessions.length);
  const expected = new Set([...MODEL.rows, ...calendar.rows].map(row => row.meeting_id));
  assert.deepEqual(new Set(merged.rows.map(row => row.meeting_id)), expected);
  assert.equal(merged.rows.length, expected.size);
  const bsaRows = merged.rows.filter(row => row.source_system === "bsa_calendar");
  assert.equal(merged.counts.bsa_calendar, bsaRows.length);
  const partial = { ...merged, rows: merged.rows.filter(row => row.meeting_id !== calendar.rows[0].meeting_id) };
  const filled = withBsaSessions(partial, bsa);
  assert.equal(filled.counts.bsa_calendar, bsaRows.length);
  assert.equal(filled.rows.length, expected.size);
  assert.equal(merged.counts.total, merged.rows.length);
  assert.equal(withBsaSessions(merged, bsa).rows.length, merged.rows.length, "a session already in the model is not listed twice");
  assert.equal(withBsaSessions(null, bsa), null);
  const { result } = buildMeetingsResult(merged, STATE);
  assert.equal(result.total_matches, meetingsOnly(merged.rows).length);
  assert.equal(Object.values(result.coverage.stage_counts).reduce((a, b) => a + b, 0), meetingsOnly(merged.rows).length);
});

test("when the read model cannot be read the page says so", () => {
  const { result } = buildMeetingsResult(null, STATE);
  assert.equal(result.availability, "unavailable");
  const html = renderMeetingsCapabilityPage(result, { state: STATE });
  assert.match(visible(html), /Meetings could not be read/);
  assert.equal(Buffer.byteLength(renderMeetingsCapabilityXml(result, { state: STATE })) > 0, true);
});

// ---------------------------------------------------------------------------
// Edge

function assetEnv({ missing = false } = {}) {
  return {
    ASSETS: {
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (missing || !path.startsWith("/data/")) return new Response("missing", { status: 404 });
        const file = `site${path}`;
        return fs.existsSync(file)
          ? new Response(fs.readFileSync(file), { status: 200, headers: { "content-type": "application/json" } })
          : new Response("missing", { status: 404 });
      },
    },
  };
}

test("the edge serves the capability document, its XML view, and a 503 when the read model is absent", async () => {
  await withPinnedClock(MODEL.generated_at || "2026-12-10T17:00:00Z", async () => {
    const env = assetEnv();
    const page = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/meetings/"), env);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
    assert.equal(page.headers.get("vary"), "Accept");
    const html = await page.text();
    assert.ok(Buffer.byteLength(html) <= RECORD_CARD_LIST_MAX_HTML_BYTES);
    assert.match(html, /data-capability-ref="meetings\.browse@1"/);
    const edgeModel = withBsaSessions(MODEL, readSite("/data/bsa_calendar.json"));
    const edgeToday = meetingsCurrentNycDay(new Date());
    const edgeRead = buildMeetingsResult(edgeModel, STATE, { today: edgeToday });
    assert.equal(html, renderMeetingsCapabilityPage(edgeRead.result, { state: STATE }), "the edge renders the same document as the pure projection");

    const xml = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/meetings/", { headers: { accept: "application/xml" } }), env);
    assert.match(xml.headers.get("content-type"), /application\/xml/);
    const xmlBody = await xml.text();
    assert.match(xmlBody, /<cityscroll-view[^>]*capability="meetings\.browse@1"/);
    assert.equal(xmlBody, renderMeetingsCapabilityXml(edgeRead.result, { state: STATE }));
    const viaQuery = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/meetings/?format=xml"), env);
    assert.equal(wantsSemanticXml(new Request("https://cityscroll.org/browse/meetings/?format=xml")), true);
    assert.match(viaQuery.headers.get("content-type"), /application\/xml/);
    const head = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/meetings/", { method: "HEAD" }), env);
    assert.equal(head.status, 200);

    const merged = withBsaSessions(MODEL, readSite("/data/bsa_calendar.json"));
    assert.match(visible(html), new RegExp(`Showing 1–25 of ${meetingsOnly(merged.rows).length.toLocaleString("en-US")} meetings`), "the edge lists the sessions of the BSA calendar");
    const bsaId = merged.rows.find((r) => r.source_system === "bsa_calendar").meeting_id;
    const bsaPage = await edgeWorker.fetch(new Request(`https://cityscroll.org/meetings/${encodeURIComponent(bsaId)}/`), env);
    assert.equal(bsaPage.status, 200, "a listed BSA session opens");

    const down = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/meetings/"), assetEnv({ missing: true }));
    assert.equal(down.status, 503);
    assert.equal(down.headers.get("cache-control"), "no-store");
    assert.match(visible(await down.text()), /Meetings could not be read/);
  });
});

test("an agency link redirects to its canonical scope and the scoped list renders", async () => {
  const env = assetEnv();
  const response = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/meetings/?agency=Comptroller"), env);
  assert.ok([200, 302].includes(response.status));
  if (response.status === 302) {
    const scoped = await edgeWorker.fetch(new Request(new URL(response.headers.get("location"), "https://cityscroll.org")), env);
    assert.equal(scoped.status, 200);
  }
});

test("buildMeetingsResult advances the upcoming_first cutoff when today is newer than the snapshot generated_at", () => {
  const model = {
    schema: "cityscroll.shared_meeting_read_model.v1",
    generated_at: "2026-12-08T06:00:00Z",
    freshness: { checked_at: "2026-12-08T06:00:00Z" },
    sources: {},
    rows: [
      row("past-dec-08", { event_date: "2026-12-08T10:00:00" }),
      row("today-dec-10", { event_date: "2026-12-10T10:00:00" }),
      row("future-dec-14", { event_date: "2026-12-14T10:00:00" }),
    ],
  };
  const { result } = buildMeetingsResult(model, parseMeetingsQuery(""), { today: "2026-12-10" });
  assert.deepEqual(
    result.results.map((item) => item.meeting_id),
    ["meeting:test:today-dec-10", "meeting:test:future-dec-14", "meeting:test:past-dec-08"],
  );
});

// ---------------------------------------------------------------------------
// Source guards

test("the page and its island read nothing from a publisher and carry no diamond", () => {
  for (const file of ["site/meetings_capability_page.mjs", "site/meetings_island.mjs"]) {
    const source = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(source, /data\.cityofnewyork\.us|\.workers\.dev|api\.cityscroll\.org/, file);
    assert.doesNotMatch(source, /◆/, file);
  }
  assert.ok(fs.statSync("site/meetings_island.mjs").size < 6 * 1024, "the island stays under 6 KB");
});
