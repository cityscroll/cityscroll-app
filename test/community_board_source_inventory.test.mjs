import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildBoardSourceInventory, buildScorecard, renderScorecardPage } from "../site/community-board-scorecard.mjs";
import { readCommunityBoardMeetingIndex } from "../tools/lib/community_board_meeting_index_io.mjs";
import { RESOURCE_DESTINATION_DISPOSITIONS, rejectCommunityBoardResourceDestination } from "../tools/community_board_resource_destinations.mjs";

const registry = JSON.parse(readFileSync(new URL("../site/data/non_council_outcome_sources/source_registry.json", import.meta.url), "utf8"));
const inventory = JSON.parse(readFileSync(new URL("../site/data/non_council_outcome_sources/board_source_inventory.json", import.meta.url), "utf8"));
const receipt = JSON.parse(readFileSync(new URL("../site/data/non_council_outcome_sources/verification_receipts/community_board_sources_2026-08-13.json", import.meta.url), "utf8"));
const meetingIndex = readCommunityBoardMeetingIndex(new URL("../site/data/community_board_meeting_index.json", import.meta.url));
const roles = ["upcoming_meetings", "minutes", "committees", "roster", "bylaws"];

test("the source registry enumerates the official 59-board roster", () => {
  const boards = registry.sources.filter((row) => row.body_type === "community_board");
  assert.equal(boards.length, 59);
  assert.equal(new Set(boards.map((row) => row.body_id)).size, 59);
  assert.deepEqual(
    Object.entries(boards.reduce((counts, row) => {
      counts[row.borough] = (counts[row.borough] || 0) + 1;
      return counts;
    }, {})),
    [["Bronx", 12], ["Brooklyn", 18], ["Manhattan", 12], ["Queens", 14], ["Staten Island", 3]],
  );
  assert.equal(inventory.boards.length, 59);
  assert.deepEqual(new Set(inventory.boards.map((row) => row.id)), new Set(boards.map((row) => row.body_id)));
  assert.equal(inventory.policy.source_registry_is_url_authority, true);
});

test("the reviewed resource matrix keeps task destinations board-local and current-content honest", () => {
  assert.deepEqual(inventory.resource_matrix.tasks, ["calendar", "agenda", "minutes", "committees", "roster", "bylaws", "contact"]);
  assert.deepEqual(inventory.resource_matrix.dispositions, RESOURCE_DESTINATION_DISPOSITIONS);
  assert.equal(inventory.resource_matrix.content_current_is_not_asserted, true);
  const byTask = Object.groupBy(inventory.boards.flatMap((board) => board.resource_tasks), (row) => row.task);
  assert.equal(byTask.calendar.filter((row) => row.url).length, 59);
  assert.equal(byTask.agenda.filter((row) => row.url).length, 11);
  assert.equal(byTask.minutes.filter((row) => row.url).length, 48);
  assert.equal(byTask.committees.filter((row) => row.url).length, 1);
  assert.equal(byTask.roster.filter((row) => row.url).length, 1);
  assert.equal(byTask.bylaws.filter((row) => row.url).length, 1);
  assert.equal(byTask.contact.filter((row) => row.url).length, 59);
  assert.ok(byTask.contact.every((row) => row.verification.content_current === false));
  const cb15 = inventory.boards.find((board) => board.id === "brooklyn-cb-15");
  assert.equal(cb15.resource_tasks.find((row) => row.task === "calendar").url, "https://www.nyc.gov/site/brooklyncb15/calendar/calendar.page");
  assert.equal(cb15.resource_tasks.find((row) => row.task === "minutes").url, "https://www.nyc.gov/site/brooklyncb15/calendar/board-meeting-minutes.page");
  assert.equal(cb15.resource_tasks.find((row) => row.task === "agenda").url, "https://www.nyc.gov/site/brooklyncb15/calendar/monthly-agendas-plans.page");
  assert.equal(cb15.resource_tasks.find((row) => row.task === "agenda").disposition, "observed");
  assert.equal(cb15.resource_tasks.find((row) => row.task === "contact").fallback.url, "https://www.nyc.gov/site/communityboards/about/brooklyn-boards.page");
  assert.deepEqual(cb15.contact_facts.office_telephone, { value: "718-332-3008", source_url: cb15.home, retrieved_at: "2026-09-14T03:17:00Z", sha256: "50ebafdf577c61e250197a45c3b41fc1ebf31c9c4c8d2da0741be58e63d79dd5" });
  assert.equal(cb15.contact_facts.mailbox.value, "BKLCB15@verizon.net");
});

test("every resource cell names an explicit disposition and rejection rules stay conservative", () => {
  const cells = inventory.boards.flatMap((board) => board.resource_tasks);
  assert.equal(cells.length, 413);
  assert.ok(cells.every((cell) => RESOURCE_DESTINATION_DISPOSITIONS.includes(cell.disposition)));
  assert.equal(cells.filter((cell) => cell.disposition === "not-yet-reviewed").length, 233);
  assert.deepEqual(rejectCommunityBoardResourceDestination({ url: "javascript:void(0)" }), { accepted: false, reason: "placeholder" });
  assert.deepEqual(rejectCommunityBoardResourceDestination({ url: "#" }), { accepted: false, reason: "placeholder" });
  assert.deepEqual(rejectCommunityBoardResourceDestination({ url: "https://example.test", soft_404: true }), { accepted: false, reason: "soft-404" });
  assert.deepEqual(rejectCommunityBoardResourceDestination({ url: "https://example.test", redirects_to_wrong_board: true }), { accepted: false, reason: "wrong-board-redirect" });
  assert.deepEqual(rejectCommunityBoardResourceDestination({ url: "https://example.test", generic_landing: true }), { accepted: false, reason: "generic-landing" });
});

test("known dead or unsafe board homepages stay out of the public inventory", () => {
  const byId = new Map(inventory.boards.map((row) => [row.id, row.home]));
  assert.equal(byId.get("brooklyn-cb-05"), "https://www.nyc.gov/site/brooklyncb5/index.page");
  assert.equal(byId.get("brooklyn-cb-17"), "https://cbbrooklyn.cityofnewyork.us/cb17/");
  assert.equal(byId.get("bronx-cb-08"), "https://cbbronx.cityofnewyork.us/cb8/");
  assert.equal([...byId.values()].some((url) => /brooklyncb5\.org/i.test(url)), false);
});

test("adapter-gap boards keep machine-fetchable upcoming sources on the inventory", () => {
  const byId = new Map(inventory.boards.map((row) => [row.id, row]));
  const cb15 = byId.get("brooklyn-cb-15").upcoming;
  assert.equal(cb15.adapter, "nyc_official_calendar_v1");
  assert.equal(cb15.url, "https://www.nyc.gov/site/brooklyncb15/calendar/calendar.page");
  const bk14 = byId.get("brooklyn-cb-14").upcoming;
  assert.equal(bk14.url, "https://cb14brooklyn.com/meetings/");
  assert.match(bk14.format, /html\/event calendar/i);
  assert.doesNotMatch(bk14.format, /google calendar|icalendar/i);
  assert.equal(bk14.verification.fetchability, "machine_fetchable");

  const bx08 = byId.get("bronx-cb-08").upcoming;
  assert.equal(bx08.url, "https://cbbronx.cityofnewyork.us/cb8/events/list/");
  assert.equal(bx08.verification.fetchability, "machine_fetchable");

  const bk10 = byId.get("brooklyn-cb-10").upcoming;
  assert.equal(bk10.url, "https://cbbrooklyn.cityofnewyork.us/cb10/events/list/");
  assert.equal(bk10.verification.fetchability, "machine_fetchable");

  const q01 = byId.get("queens-cb-01").upcoming;
  assert.equal(q01.url, "https://www.nyc.gov/site/queenscb1/calendar/calendar.page");
  assert.equal(q01.format, "explicit board calendar");
  assert.equal(q01.verification.fetchability, "machine_fetchable");
  assert.equal(q01.access_constraint, null);

  const bk18 = byId.get("brooklyn-cb-18").upcoming;
  assert.equal(bk18.url, "https://www.nyc.gov/site/brooklyncb18/meetings/calendar.page");
  assert.equal(bk18.format, "explicit board calendar");

  const mn06 = byId.get("manhattan-cb-06").upcoming;
  assert.equal(mn06.url, "https://cbsix.org/meetings-calendar/");
  assert.equal(mn06.adapter, "google_calendar_v1");
  assert.match(mn06.format, /google calendar/i);
  assert.equal(mn06.verification.fetchability, "machine_fetchable");

  const qn02 = byId.get("queens-cb-02").upcoming;
  assert.equal(qn02.url, "https://www.nyc.gov/site/queenscb2/calendar/calendar.page");
  assert.equal(qn02.adapter, "google_calendar_v1");
  assert.match(qn02.format, /google calendar/i);

  const qn06 = byId.get("queens-cb-06").upcoming;
  assert.equal(qn06.url, "https://www.nyc.gov/site/queenscb6/calendar/calendar.page");
  assert.equal(qn06.adapter, "google_calendar_v1");
  assert.match(qn06.format, /google calendar/i);

  const bx10 = byId.get("bronx-cb-10").upcoming;
  assert.equal(bx10.adapter, "pdf_calendar_v1");
  assert.equal(bx10.url, "https://www.nyc.gov/site/bronxcb10/calendar/calendar.page");
  const bx11 = byId.get("bronx-cb-11").upcoming;
  assert.equal(bx11.adapter, "pdf_calendar_v1");
  const qn08 = byId.get("queens-cb-08").upcoming;
  assert.equal(qn08.adapter, "pdf_calendar_v1");

  const mn11 = byId.get("manhattan-cb-11").upcoming;
  assert.equal(mn11.adapter, "airtable_v1");
  assert.equal(mn11.url, "https://www.cb11m.org/calendar/");
  assert.match(mn11.format, /airtable/i);
  assert.equal(mn11.verification.fetchability, "machine_fetchable");

  const mn05 = byId.get("manhattan-cb-05");
  assert.equal(mn05.upcoming.verification.fetchability, "browser_required");
  assert.equal(mn05.upcoming.verification.access_note, "browser_protected");
  assert.equal(mn05.minutes.verification.fetchability, "browser_required");
  // These two answered an ordinary named request on December 29, 2026.
  for (const id of ["manhattan-cb-08", "queens-cb-03"]) {
    const { upcoming } = byId.get(id);
    assert.equal(upcoming.verification.fetchability, "machine_fetchable", id);
    assert.equal(upcoming.verification.access_note, null, id);
    assert.equal(upcoming.seen_on, "2026-12-29", id);
  }
});

test("calendar and minutes are separate receipt-backed source roles", () => {
  const registryById = new Map(registry.sources.map((row) => [row.body_id, row]));
  const receiptByKey = new Map(receipt.sources.map((row) => [`${row.board_id}:${row.role}`, row]));
  assert.equal(receipt.sources.length, 295);

  for (const board of inventory.boards) {
    const registryRow = registryById.get(board.id);
    assert.ok(registryRow, board.id);
    for (const role of roles) {
      const value = board[role === "upcoming_meetings" ? "upcoming" : role];
      assert.equal(value.source_type, role);
      assert.ok(Object.hasOwn(value, "publisher"));
      assert.ok(Object.hasOwn(value, "url"));
      assert.ok(Object.hasOwn(value, "format"));
      assert.ok(Object.hasOwn(value, "fetch_mode"));
      assert.ok(Object.hasOwn(value, "access_constraint"));
      // Seen in the August pass, or on the later day the source was rechecked.
      assert.equal(value.seen_on, value.rechecked_on || "2026-08-13", `${board.id} ${role}`);
      assert.deepEqual(Object.keys(value.archive_depth).sort(), ["earliest_year", "latest_year", "status"]);
      assert.ok(Object.hasOwn(value, "stable_key"));
      assert.ok(value.verification?.receipt_ref);
      assert.equal(registryRow.source_roles[role].url, value.url, `${board.id} ${role} URL authority`);
      const receiptRow = receiptByKey.get(`${board.id}:${role}`);
      assert.equal(receiptRow.url, value.url);
      assert.equal(receiptRow.seen_on, value.seen_on);
      assert.equal(receiptRow.fetchability, value.verification.fetchability);
      if (value.url) {
        assert.match(value.url, /^https:\/\//);
        assert.ok(value.publisher);
        assert.ok(value.format);
        assert.ok(value.fetch_mode);
        assert.ok(value.stable_key);
        assert.equal(value.verification.status, "observed");
      } else {
        assert.equal(value.status, "absent_in_pass");
        assert.equal(value.verification.status, "not_observed");
        assert.equal(value.verification.reason, "not_observed_in_pass");
        assert.equal(value.stable_key, null);
      }
    }
  }

  const cb6 = inventory.boards.find((board) => board.id === "manhattan-cb-06");
  assert.equal(cb6.minutes.url, "https://airtable.com/appgK5bKw7rWMRJEh/shrBzfHDWat4YMTHL/tblpioBcj0BVp5hBw");
  assert.equal(cb6.minutes.adapter, "airtable_v1");
  assert.equal(cb6.minutes.publisher_kind, "third_party_storage");
  assert.equal(cb6.minutes.verification.fetchability, "browser_required");

  const roleKinds = new Set(inventory.boards.flatMap((board) => roles.map((role) => board[role === "upcoming_meetings" ? "upcoming" : "minutes"].publisher_kind)).filter(Boolean));
  assert.ok(roleKinds.has("nyc_official"));
  assert.ok(roleKinds.has("board_owned_official"));
  assert.ok(roleKinds.has("third_party_storage"));
  assert.deepEqual(inventory.policy.publisher_kinds, ["nyc_official", "board_owned_official", "city_record", "third_party_storage"]);
});

test("the scorecard keeps source provenance resident-readable", () => {
  const scorecard = buildScorecard({ registry, sourceInventory: inventory });
  assert.equal(scorecard.rows.length, 59);
  const html = renderScorecardPage(scorecard);
  const readerCopy = html.replace(/<[^>]+>/g, " ");
  assert.doesNotMatch(readerCopy, /upcoming_meetings|not_yet_ingested|absent_in_pass|matter_title_place|venue_line|boro_cd/);
  assert.doesNotMatch(readerCopy, /Source:\s*Unavailable|Join method:\s*Unavailable/i);
  assert.match(readerCopy, /NYC-hosted official source/);
  assert.match(readerCopy, /Board-owned official source/);
  assert.match(readerCopy, /Board-linked third-party storage/);
});

test("City Record remains a distinct source origin", () => {
  const board = registry.sources.find((row) => row.body_id === "bronx-cb-01");
  const cityRecord = "https://a856-cityrecord.nyc.gov/RequestDetail/20260813001";
  const syntheticRegistry = {
    sources: [{
      ...board,
      source_url: cityRecord,
      source_roles: {
        upcoming_meetings: { ...board.source_roles.upcoming_meetings },
        minutes: { ...board.source_roles.minutes, url: cityRecord, publisher_kind: "city_record", publisher: "City Record" },
      },
    }],
  };
  const syntheticInventory = { schema: inventory.schema, observed_on: inventory.observed_on, boards: [{
    ...inventory.boards[0],
    minutes: { ...inventory.boards[0].minutes, url: cityRecord, publisher_kind: "city_record", publisher: "City Record" },
  }] };
  const row = buildBoardSourceInventory({ registry: syntheticRegistry, inventory: syntheticInventory })[0];
  assert.equal(row.sources.minutes.origin, "city_record");
  assert.equal(row.sources.minutes.origin_label, "City Record notice source");
});

test("meeting coverage states render as plain-English source status", () => {
  const scorecard = buildScorecard({ registry, sourceInventory: inventory, meetingIndex });
  const html = renderScorecardPage(scorecard);
  assert.match(html, /Meetings found|No published records found|Source could not be checked/);
  const readerCopy = html.replace(/<[^>]+>/g, " ");
  assert.doesNotMatch(readerCopy, /checked-empty|not-yet-checked|unsupported-format/);
});
