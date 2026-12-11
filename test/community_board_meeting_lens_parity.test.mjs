import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { buildBrowseView, renderBrowseView } from "../site/browse_view.mjs";
import { normalizeHearingRow, chooseHearingScope } from "../site/hearing_location.js";
import {
  buildMeetingsExplorerEntries,
  meetingEventSubjectKey,
} from "../site/meetings_explorer.mjs";
import {
  communityBoardScopeHref,
  communityBoardRows,
} from "../site/community_board_scope_links.mjs";
import { communityBoardPlaceHref } from "../site/community_board_links.mjs";
import { sourceRecordStatus } from "../site/community_board_source_adapters.mjs";
import {
  communityBoardMeetingEdgeAccepted,
  communityBoardMeetingEdgeFromSourceRow,
} from "../site/community_board_institution_edges.mjs";
import { routeHashFromScope, scopeFromLensState, scopeFromRouteHash } from "../site/scope_v0.mjs";
import { scopeWithPlace } from "../site/near_you_scope_runtime.mjs";
import { buildNearYouViewModel } from "../site/near_you_view.mjs";
import { buildCommunityBoardConstellationMaterialization } from "../tools/build_community_board_constellation_documents.mjs";
import { readCommunityBoardMeetingIndex } from "../tools/lib/community_board_meeting_index_io.mjs";
import { readSharedMeetingReadModelDocument } from "../tools/lib/shared_meeting_read_model_io.mjs";

function edgePublicationBasis(row) {
  return (row.institution_edges || []).find((edge) => edge?.relation === "hosts_meeting")?.publication_basis || null;
}

const shared = readSharedMeetingReadModelDocument(new URL(
  "../site/data/shared_meeting_read_model.json",
  import.meta.url,
));
const meetingIndex = readCommunityBoardMeetingIndex(new URL(
  "../site/data/community_board_meeting_index.json",
  import.meta.url,
));
const districtActivity = JSON.parse(fs.readFileSync(new URL(
  "../site/data/district_activity.json",
  import.meta.url,
), "utf8"));
const districtBoundaries = JSON.parse(fs.readFileSync(new URL(
  "../site/data/district_boundaries.json",
  import.meta.url,
), "utf8"));

function meeting(partial = {}) {
  return {
    meeting_id: "meeting:city_record:20260814001",
    source_system: "city_record",
    source_keys: [{ source_system: "city_record", key_type: "request_id", value: "20260814001" }],
    request_id: "20260814001",
    title: "Harbor access public hearing",
    decides: "Harbor access public hearing",
    event_date: "2026-08-20",
    meeting_origin: "city_record_notice",
    affected_area: { scope: "local", boroughs: ["Brooklyn"], community_boards: [] },
    ...partial,
  };
}

test("mixed Meetings entries keep source-qualified identities and exact duplicate collapse", () => {
  const city = meeting();
  const board = meeting({
    meeting_id: "meeting:community_board:https://example.test/cb14/harbor",
    source_system: "community_board",
    source_keys: [{ source_system: "community_board", key_type: "publisher_event_id", value: "https://example.test/cb14/harbor" }],
    request_id: null,
    publisher_identifier: "https://example.test/cb14/harbor",
    board_id: "brooklyn-cb-14",
    board_name: "Brooklyn Community Board 14",
    institution_refs: { agency_ref: null, board_ref: "community-board:brooklyn-cb-14" },
    entity_refs_all: ["community-board:brooklyn-cb-14", "meeting:community_board:https://example.test/cb14/harbor"],
    meeting_origin: "community_board_source_observed",
  });
  const otherBoard = { ...board,
    meeting_id: "meeting:community_board:https://example.test/cb6/harbor",
    publisher_identifier: "https://example.test/cb6/harbor",
    board_id: "brooklyn-cb-06",
    board_name: "Brooklyn Community Board 6",
    institution_refs: { agency_ref: null, board_ref: "community-board:brooklyn-cb-06" },
  };
  const entries = buildMeetingsExplorerEntries([city, board, { ...board }, otherBoard], { now: "2026-08-01" });
  assert.equal(entries.length, 3, "CR, CB14, and CB6 remain peer cards");
  assert.equal(entries.find((entry) => entry.primary.meeting_id === board.meeting_id).notice_count, 2);
  assert.notEqual(meetingEventSubjectKey(city), meetingEventSubjectKey(board));
});

test("live scope search and sort honor an exact community-board reference", () => {
  const records = [
    normalizeHearingRow({
      source_system: "community_board",
      meeting_id: "meeting:community_board:cb14-late",
      publisher_identifier: "cb14-late",
      board_id: "brooklyn-cb-14",
      board_name: "Brooklyn Community Board 14",
      short_title: "Harbor access committee",
      event_date: "2026-08-25T18:30:00-04:00",
      event_end: "2026-08-25T20:30:00-04:00",
      affected_area: { scope: "local", boroughs: ["Brooklyn"], community_boards: ["brooklyn-cb-14"] },
    }),
    normalizeHearingRow({
      source_system: "community_board",
      meeting_id: "meeting:community_board:cb06-same-day",
      publisher_identifier: "cb06-same-day",
      board_id: "brooklyn-cb-06",
      board_name: "Brooklyn Community Board 6",
      short_title: "Harbor access committee",
      event_date: "2026-08-20",
      affected_area: { scope: "local", boroughs: ["Brooklyn"], community_boards: ["brooklyn-cb-06"] },
    }),
  ];
  const result = chooseHearingScope(records, {
    when: "all",
    communityBoard: "community-board:brooklyn-cb-14",
    keyword: "Brooklyn Community Board 14",
  }, "2026-08-01", false);
  assert.deepEqual(result.rows.map((row) => row.meeting_id), ["meeting:community_board:cb14-late"]);
  assert.equal(result.rows[0].board_id, "brooklyn-cb-14");
  assert.equal(result.rows[0].event_end, "2026-08-25T20:30:00-04:00");
});

test("static Browse carries board peers, canonical links, origin, and exact board scope", () => {
  const boardRows = shared.rows.filter((row) => row.source_system === "community_board");
  const board = boardRows[0];
  const href = communityBoardScopeHref("meetings", board.board_id, "#meetings?q=committee");
  const parsed = scopeFromRouteHash(href);
  assert.deepEqual(parsed.facets.values.entity_refs_all, [`community-board:${board.board_id}`]);
  assert.ok(communityBoardRows(boardRows).length > 0);

  const view = buildBrowseView("meetings", { rows: shared.rows }, new URLSearchParams(href.split("?", 2)[1] || ""), { limit: 1000 });
  assert.equal(view.scope.mode, "applied");
  assert.ok(view.total > 0);
  assert.ok(view.rows.every((row) => row.institution_refs?.board_ref === `community-board:${board.board_id}`));
  const html = renderBrowseView(view);
  assert.match(html, /\/meetings\/meeting%3Acommunity_board%3A/);
  assert.match(html, /Community board source observed/);
  assert.match(html, /hosted by community board/i);
  assert.match(html, /href="\/community-boards\/[^" ]+"/);
});

test("community-board cards link their exact host institution with the internal-object grammar", () => {
  const board = meeting({
    meeting_id: "meeting:community_board:https://example.test/cb10/health",
    source_system: "community_board",
    request_id: null,
    publisher_identifier: "https://example.test/cb10/health",
    source_url: "https://example.test/cb10/health",
    board_id: "manhattan-cb-10",
    board_name: "Manhattan Community Board 10",
    institution_refs: { agency_ref: null, board_ref: "community-board:manhattan-cb-10" },
    entity_refs_all: ["community-board:manhattan-cb-10"],
    meeting_origin: "community_board_source_observed",
  });
  const view = buildBrowseView("meetings", { rows: [board] }, new URLSearchParams(), { limit: 10 });
  const html = renderBrowseView(view);
  assert.match(html, /href="\/community-boards\/manhattan-cb-10\/"/);
  assert.match(html, /<span class="ui-link-label">Manhattan Community Board 10/);
  assert.equal((html.match(/Community board source observed/g) || []).length, 1);
});

test("Near You M10 includes CB10 meetings through ontology-derived district membership", () => {
  const cb10Ids = meetingIndex.by_board["manhattan-cb-10"].map((row) => row.meeting_id).sort();
  const indexed = districtActivity.district_items.by_level.community_district.M10.meetings;
  assert.deepEqual(indexed.filter((id) => cb10Ids.includes(id)).sort(), cb10Ids);
  assert.ok(cb10Ids.every((id) => {
    const method = districtActivity.records.meetings[id]?.basis_method;
    return method === "community_board_ontology" || method === "parcel_membership";
  }));
  assert.ok(cb10Ids.every((id) => districtActivity.geography_subjects.public_edges.some((edge) =>
    edge.from === id && edge.to === "community-district:M10"
      && edge.evidence?.source_method === "board_covers_district")));

  const scope = scopeWithPlace(scopeFromLensState("meetings", { when: "all" }), {
    borough: "Manhattan",
    communityDistrict: "M10",
  });
  const view = buildNearYouViewModel(scope, districtActivity, districtBoundaries);
  assert.ok(cb10Ids.every((id) => view.results.ids.includes(id)));
  assert.equal(view.results.records.filter((row) => cb10Ids.includes(row.id)).length, cb10Ids.length);
});

test("board institution pages and the Meetings lens publish the same canonical meeting IDs", () => {
  const { lookup, documents } = buildCommunityBoardConstellationMaterialization();
  const htmlByBoard = new Map(documents.map(([path, html]) => [
    path.match(/community-boards\/([^/]+)\/index\.html$/)?.[1],
    html,
  ]));

  assert.equal(lookup.board_count, 59);
  assert.equal(meetingIndex.coverage.boards_in_inventory, 59);
  assert.equal(new Set(meetingIndex.receipts.map((row) => row.board_id)).size, 59);
  assert.deepEqual(meetingIndex.policy.source_role_states, [
    "indexed", "checked-empty", "unsupported-format", "unavailable", "stale", "not-yet-checked",
  ]);

  const residentHtml = documents.map(([, html]) => html.replace(/<script[\s\S]*?<\/script>/gi, " ")).join("\n");
  assert.match(residentHtml, /Source details/);
  assert.match(residentHtml, /Checked; no dated records found/);
  assert.match(residentHtml, /source could not be checked/i);
  assert.match(residentHtml, /Not yet checked/);
  assert.doesNotMatch(residentHtml, /checked-empty|not-yet-checked|unsupported-format|source_stale|Not ingested|format not supported/);

  const staleEdge = communityBoardMeetingEdgeFromSourceRow(meetingIndex.rows[0], {
    asOf: meetingIndex.generated_at,
    sourceRoleState: "stale",
  });
  assert.equal(communityBoardMeetingEdgeAccepted(staleEdge), false);
  assert.equal(staleEdge.href, null);
  const carriedStaleEdge = communityBoardMeetingEdgeFromSourceRow({
    ...meetingIndex.rows[0],
    institution_edge: communityBoardMeetingEdgeFromSourceRow(meetingIndex.rows[0], {
      asOf: meetingIndex.generated_at,
      sourceRoleState: "indexed",
    }),
  }, {
    asOf: meetingIndex.generated_at,
    sourceRoleState: "stale",
  });
  assert.equal(communityBoardMeetingEdgeAccepted(carriedStaleEdge), false);
  assert.equal(carriedStaleEdge.href, null);

  for (const [boardId, rows] of Object.entries(meetingIndex.by_board)) {
    const expectedIds = rows.map((row) => row.meeting_id).sort();
    // A publisher identifier is not required for the separately qualified
    // official-calendar observation basis; the accepted edge is the expectation.
    const promotedRows = rows.filter((row) => (row.institution_edges || [])
      .filter((edge) => edge?.relation === "hosts_meeting")
      .some(communityBoardMeetingEdgeAccepted));
    const heldIds = new Set(rows.filter((row) => (row.institution_edges || [])
      .some((edge) => edge?.relation === "hosts_meeting" && !communityBoardMeetingEdgeAccepted(edge)))
      .map((row) => row.meeting_id));
    const publishedIds = expectedIds.filter((id) => !heldIds.has(id));
    const scopeHref = communityBoardScopeHref("meetings", boardId);
    const scopeParams = new URLSearchParams(scopeHref.split("?", 2)[1] || "");
    const boardSummary = lookup.by_id[boardId].edge_summary
      .find((edge) => edge.edge_type === "hosts_meeting");
    const boardHtml = htmlByBoard.get(boardId);
    const scoped = buildBrowseView("meetings", { rows: shared.rows }, scopeParams, { limit: 1000 });
    const sourceNativeScoped = buildBrowseView("meetings", { rows: meetingIndex.rows }, scopeParams, { limit: 1000 });

    assert.equal(boardSummary.count, promotedRows.length || null, `${boardId} board count`);
    assert.deepEqual(sourceNativeScoped.rows.map((row) => row.meeting_id).sort(), publishedIds, `${boardId} source-native Meetings scope`);
    assert.ok(publishedIds.every((id) => scoped.rows.some((row) => row.meeting_id === id)), `${boardId} shared Meetings scope`);
    for (const row of rows) {
      const edge = communityBoardMeetingEdgeFromSourceRow(row, {
        asOf: meetingIndex.generated_at,
        sourceRoleState: "indexed",
      });
      const withinRetention = sourceRecordStatus(row, { asOf: meetingIndex.generated_at }).state === "observed";
      const datesDisagree = edge.reason === "date_mismatch";
      const accepted = !datesDisagree
        && (Boolean(row.publisher_identifier) || edgePublicationBasis(row) === "official_calendar_observation")
        && withinRetention;
      assert.equal(communityBoardMeetingEdgeAccepted(edge), accepted, `${row.meeting_id} edge publication`);
      assert.equal(edge.href, accepted ? `/meetings/${encodeURIComponent(row.meeting_id)}` : null);
      assert.equal(edge.provenance?.observed_receipt?.status, "ok");
      if (accepted && edgePublicationBasis(row) !== "official_calendar_observation") {
        assert.deepEqual(edge.join?.evidence, ["exact_board_identity", "exact_date", "publisher_identifier"]);
      } else if (datesDisagree) {
        assert.equal(edge.reason, "date_mismatch");
        assert.equal(boardHtml.includes(row.meeting_id), false, `${row.meeting_id} board page`);
        assert.equal(sourceNativeScoped.rows.some((item) => item.meeting_id === row.meeting_id), false, `${row.meeting_id} source-native lens`);
        assert.equal(scoped.rows.some((item) => item.meeting_id === row.meeting_id), false, `${row.meeting_id} shared lens`);
      } else if (!accepted) {
        assert.equal(edge.reason, row.publisher_identifier ? "source_stale" : "publisher_identifier_missing");
      }
    }
    for (const row of promotedRows) {
      assert.match(boardHtml, new RegExp(`/meetings/${encodeURIComponent(row.meeting_id)}`), `${boardId} canonical meeting link`);
    }
  }
});

test("an exact community-board affected area resolves to the existing district place route", () => {
  assert.equal(
    communityBoardPlaceHref("manhattan-cb-10"),
    "/near-you/?v=0&lens=meetings&boro=Manhattan&cd=M10&level=community_district&id=M10&parent=Manhattan",
  );
});
