import assert from "node:assert/strict";
import test from "node:test";

import {
  buildCommunityBoardConstellationView,
  renderCommunityBoardConstellationDocument,
} from "../site/community_board_constellation.mjs";
import { buildBrowseView, renderBrowseView } from "../site/browse_view.mjs";
import {
  joinCommunityBoardSourceRecord,
  joinCommunityBoardSourceRecords,
  buildCommunityBoardInstitutionEdges,
  promoteCommunityBoardHostsMeetingEdge,
} from "../site/community_board_institution_edges.mjs";
import { normalizeEntityPivot } from "../site/edge_summary.mjs";
import { readFileSync } from "node:fs";
import { testClockISOString, withPinnedClock } from "./helpers/test_clock.mjs";

const committeeRegistry = JSON.parse(readFileSync(new URL("../site/data/non_council_outcome_sources/community_board_committees.json", import.meta.url)));
const fixtureClockISOString = testClockISOString();
const { fixtureToday, fixtureEventDate, fixtureObservedAt, fixtureCityRecordId } = await withPinnedClock(fixtureClockISOString, () => {
  function fixtureTimestamp(now) {
    return `${now.slice(0, 10)}T12:00:00Z`;
  }
  function fixtureDay(offset = 0) {
    const date = new Date();
    date.setUTCDate(date.getUTCDate() + offset);
    return date.toISOString().slice(0, 10);
  }
  const fixtureToday = fixtureDay(0);
  const fixtureEventDate = fixtureDay(-2);
  const fixtureObservedAt = fixtureTimestamp(fixtureDay(-5));
  const fixtureCityRecordId = `${fixtureEventDate.replaceAll("-", "")}01`;
  return { fixtureToday, fixtureEventDate, fixtureObservedAt, fixtureCityRecordId };
});

const meeting = {
  request_id: fixtureCityRecordId,
  meeting_id: `meeting:city_record:${fixtureCityRecordId}`,
  source_system: "city_record",
  body_id: "bronx-cb-01",
  event_date: fixtureEventDate,
  short_title: "Public hearing on a neighborhood matter",
  matter_tokens: ["C260001ZSM"],
};

const source = {
  board_id: "bronx-cb-01",
  body_id: "bronx-cb-01",
  source_url: "https://board.example/calendar",
  source_record_id: `event-${fixtureEventDate}-1`,
  record_id: `event-${fixtureEventDate}-1`,
  date: fixtureEventDate,
  publisher_identifier: "C260001ZSM",
  title: "Public hearing on a neighborhood matter",
  observed_receipt: { status: "ok", observed_at: fixtureObservedAt },
};

function acceptedEdge() {
  const join = joinCommunityBoardSourceRecord(meeting, source);
  return promoteCommunityBoardHostsMeetingEdge({ meeting, source_record: source, join });
}

test("exact board/date/publisher join promotes a typed edge to the canonical meeting", () => {
  const edge = acceptedEdge();
  assert.equal(edge.status, "promoted");
  assert.equal(edge.from, "community-board:bronx-cb-01");
  assert.equal(edge.to, meeting.meeting_id);
  assert.equal(edge.target_kind, "meeting");
  assert.equal(edge.href, `/meetings/${encodeURIComponent(meeting.meeting_id)}`);
  assert.equal(edge.board_href, "/community-boards/bronx-cb-01/");
  assert.equal(normalizeEntityPivot(edge).status, "accepted");
});

test("held, ambiguous, missing-receipt, and wrong-board evidence never gets an href", () => {
  const cases = [
    joinCommunityBoardSourceRecord(meeting, { ...source, publisher_identifier: null }),
    joinCommunityBoardSourceRecords(meeting, [source, { ...source, source_record_id: "event-2", record_id: "event-2" }]),
    joinCommunityBoardSourceRecord(meeting, { ...source, observed_receipt: null }),
    joinCommunityBoardSourceRecord(meeting, { ...source, board_id: "brooklyn-cb-01", body_id: "brooklyn-cb-01" }),
  ];
  for (const join of cases) {
    const edge = promoteCommunityBoardHostsMeetingEdge({ meeting, source_record: source, join });
    assert.equal(edge.status, "held", join.reason);
    assert.equal(edge.href, null, join.reason);
    assert.equal(normalizeEntityPivot(edge).canonical_href, null, join.reason);
  }
});

test("accepted identity is shared by Browse and the board institution page", () => {
  const edge = acceptedEdge();
  const row = {
    ...meeting,
    title: meeting.short_title,
    meeting_origin: "city_record_notice",
    entity_refs_all: ["community-board:bronx-cb-01", meeting.meeting_id],
    institution_edge: edge,
  };
  const browse = renderBrowseView(buildBrowseView("meetings", {
    generated_at: fixtureObservedAt,
    rows: [row],
  }));
  assert.match(browse, /hosted by community board/);
  assert.match(browse, /\/community-boards\/bronx-cb-01\//);
  assert.match(browse, new RegExp(`/meetings/${encodeURIComponent(meeting.meeting_id)}`));

  const view = buildCommunityBoardConstellationView("bronx-cb-01", {
    sourceRegistry: { sources: [{ body_id: "bronx-cb-01", body_type: "community_board", name: "Bronx Community Board 1", borough: "Bronx" }] },
    sourceInventory: { boards: [] },
    scorecard: { rows: [] },
    geography: { nodes: [], public_edges: [] },
    today: fixtureToday,
    institutionEdges: { "bronx-cb-01": [edge] },
  });
  const meetings = view.categories.find((category) => category.id === "meetings");
  assert.equal(meetings.status, "matched");
  assert.equal(meetings.count, 1);
  assert.equal(meetings.items[0].href, edge.href);
  assert.match(renderCommunityBoardConstellationDocument(view), new RegExp(`/meetings/${encodeURIComponent(meeting.meeting_id)}`));
});

test("a held date_mismatch meeting is absent from the board page and the Meetings lens", () => {
  const meetingId = "meeting:community_board:held-date-mismatch-health";
  const notice = {
    ...meeting,
    source_system: "community_board",
    meeting_id: meetingId,
    event_date: fixtureEventDate,
    publisher_identifier: "held-date-mismatch-health",
    short_title: "Health and Human Services",
    title: "Health and Human Services",
  };
  const record = {
    ...source,
    date: "2027-01-07",
    start_at: "2027-01-07T06:30:00-05:00",
    publisher_identifier: "held-date-mismatch-health",
    source_record_id: "held-date-mismatch-health",
    record_id: "held-date-mismatch-health",
    title: "Health and Human Services",
  };
  const join = joinCommunityBoardSourceRecord(notice, record);
  assert.equal(join.reason, "date_mismatch");
  const edge = promoteCommunityBoardHostsMeetingEdge({ meeting: notice, source_record: record, join });
  assert.equal(edge.status, "held");
  assert.equal(edge.href, null);
  const row = {
    ...notice,
    board_id: "bronx-cb-01",
    board_name: "Bronx Community Board 1",
    meeting_origin: "community_board_source_observed",
    institution_refs: { agency_ref: null, board_ref: "community-board:bronx-cb-01" },
    institution_edge: edge,
    institution_edges: [edge],
    source_url: record.source_url,
  };
  const browseHtml = renderBrowseView(buildBrowseView("meetings", {
    generated_at: fixtureObservedAt,
    rows: [row],
  }));
  assert.equal(browseHtml.includes(meetingId), false);

  const view = buildCommunityBoardConstellationView("bronx-cb-01", {
    sourceRegistry: { sources: [{ body_id: "bronx-cb-01", body_type: "community_board", name: "Bronx Community Board 1", borough: "Bronx" }] },
    sourceInventory: { boards: [] },
    scorecard: { rows: [] },
    geography: { nodes: [], public_edges: [] },
    today: fixtureToday,
    institutionEdges: { "bronx-cb-01": [edge] },
    sourceRecords: [{
      record_kind: "event",
      record_id: record.record_id,
      source_record_id: record.source_record_id,
      meeting_id: meetingId,
      target_id: meetingId,
      title: "Health and Human Services",
      date: record.date,
      source_role: "upcoming_meetings",
      object_type: "meeting",
      source_url: record.source_url,
    }, {
      record_kind: "document",
      record_id: "held-date-mismatch-agenda",
      source_record_id: "held-date-mismatch-agenda",
      meeting_id: meetingId,
      meeting_key: meetingId,
      title: "Health and Human Services agenda",
      document_url: "https://board.example/agenda.pdf",
      object_type: "meeting_document",
    }],
  });
  const html = renderCommunityBoardConstellationDocument(view);
  assert.equal(html.includes(meetingId), false);
  assert.equal(view.categories.find((category) => category.id === "meetings").items.length, 0);
  assert.equal(view.source_records.some((item) => item.meeting_id === meetingId), false);
});

test("a reviewed committee inserts has_committee before the unchanged meeting identity", () => {
  const sourceRecord = {
    ...source,
    board_id: "manhattan-cb-06",
    body_id: "manhattan-cb-06",
    date: fixtureEventDate,
    title: "Transportation Committee Meeting",
    publisher_identifier: "cb6-event-1",
    source_record_id: "cb6-event-1",
    body_evidence: { board_id: "manhattan-cb-06", basis: "publisher_record" },
  };
  const meeting = {
    source_system: "community_board",
    meeting_id: "meeting:community_board:cb6-event-1",
    board_id: "manhattan-cb-06",
    publisher_identifier: "cb6-event-1",
    event_date: fixtureEventDate,
    title: "Transportation Committee Meeting",
  };
  const edges = buildCommunityBoardInstitutionEdges([
    { meeting, source_record: sourceRecord },
  ], { committeeRegistry, asOf: fixtureObservedAt });
  assert.deepEqual(edges.map((edge) => [edge.relation, edge.from, edge.to]), [
    ["has_committee", "community-board:manhattan-cb-06", "community-board-committee:manhattan-cb-06:transportation"],
    ["hosts_meeting", "community-board-committee:manhattan-cb-06:transportation", "meeting:community_board:cb6-event-1"],
  ]);
  assert.equal(edges[1].parent_board_ref, "community-board:manhattan-cb-06");
  assert.deepEqual(edges[1].institution_refs, {
    board_ref: "community-board:manhattan-cb-06",
    committee_ref: "community-board-committee:manhattan-cb-06:transportation",
  });
});

test("full-board and unresolved joint meetings retain the board host without a synthetic committee", () => {
  const base = {
    meeting: {
      source_system: "community_board",
      meeting_id: "meeting:community_board:cb6-full",
      board_id: "manhattan-cb-06",
      publisher_identifier: "cb6-full",
      event_date: fixtureEventDate,
      title: "Full Board Meeting",
    },
    source_record: {
      ...source,
      board_id: "manhattan-cb-06",
      body_id: "manhattan-cb-06",
      body_evidence: { board_id: "manhattan-cb-06", basis: "publisher_record" },
      title: "Full Board Meeting",
      date: fixtureEventDate,
      publisher_identifier: "cb6-full",
      source_record_id: "cb6-full",
    },
  };
  const full = buildCommunityBoardInstitutionEdges([base], { committeeRegistry, asOf: fixtureObservedAt });
  assert.equal(full[0].from, "community-board:manhattan-cb-06");
  assert.equal(full.length, 1);
  const joint = buildCommunityBoardInstitutionEdges([{
    ...base,
    source_record: { ...base.source_record, title: "Transportation & Housing Committees", publisher_identifier: "cb6-joint", source_record_id: "cb6-joint" },
  }], { committeeRegistry, asOf: fixtureObservedAt });
  assert.equal(joint.length, 1);
  assert.equal(joint[0].from, "community-board:manhattan-cb-06");
});

test("constellation today input keeps the calendar day when the process clock crosses midnight", async () => {
  const beforeMidnight = "2026-09-14T23:50:00.000Z";
  const afterMidnight = "2026-09-15T00:10:00.000Z";
  const pinnedToday = await withPinnedClock(beforeMidnight, () => new Date().toISOString().slice(0, 10));
  assert.equal(pinnedToday, "2026-09-14");

  function denseEdge(id, date) {
    const to = `meeting:community_board:${id}`;
    return {
      relation: "hosts_meeting",
      status: "promoted",
      promoted: true,
      from: "community-board:bronx-cb-01",
      to,
      target_id: to,
      target_name: "Full Board Meeting",
      href: `/meetings/${encodeURIComponent(to)}`,
      join: { matched: true, event_date: date },
      source_url: "https://board.example/calendar",
      provenance: { source_url: "https://board.example/calendar" },
    };
  }

  const institutionEdges = {
    "bronx-cb-01": [
      denseEdge("cb1-1", "2026-09-07"),
      denseEdge("cb1-2", "2026-09-14"),
      denseEdge("cb1-3", "2026-09-21"),
    ],
  };
  const sources = {
    sourceRegistry: { sources: [{ body_id: "bronx-cb-01", body_type: "community_board", name: "Bronx Community Board 1", borough: "Bronx" }] },
    sourceInventory: { boards: [] },
    scorecard: { rows: [] },
    geography: { nodes: [], public_edges: [] },
    institutionEdges,
  };

  await withPinnedClock(afterMidnight, () => {
    const processToday = new Date().toISOString().slice(0, 10);
    assert.equal(processToday, "2026-09-15");

    const injected = buildCommunityBoardConstellationView("bronx-cb-01", {
      ...sources,
      today: pinnedToday,
    });
    assert.equal(injected.proceedings_calendar.render, true);
    const injectedToday = injected.proceedings_calendar.weeks.flat().find((day) => day.is_today)?.date;
    assert.equal(injectedToday, pinnedToday);

    // Omitting today / generated_at / as_of reaches the Date fallback after the
    // fixture pin is gone; under a post-midnight process clock that day drifts.
    const leaked = buildCommunityBoardConstellationView("bronx-cb-01", sources);
    assert.equal(leaked.proceedings_calendar.render, true);
    const leakedToday = leaked.proceedings_calendar.weeks.flat().find((day) => day.is_today)?.date;
    assert.equal(leakedToday, processToday);
    assert.notEqual(leakedToday, pinnedToday);
  });
});
