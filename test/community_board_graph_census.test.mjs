/**
 * Frozen synthetic census fixtures covering all 59 boards and all Card 1
 * meeting/source measurement signals without retaining multi-hundred-KB
 * production snapshots.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildCommunityBoardGraphCensus } from "../tools/build_community_board_graph_census.mjs";

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const FIXTURE = "./fixtures/community_board_graph_census";
const registry = read(`${FIXTURE}/source_registry.json`);
const inventory = read(`${FIXTURE}/board_source_inventory.json`);
const committed = read(`${FIXTURE}/community_board_graph_census.json`);
const meetingIndex = read(`${FIXTURE}/community_board_meeting_index.combined.json`);
const rebuilt = buildCommunityBoardGraphCensus({ registry, inventory, meetingIndex });

test("the committed census covers all 59 boards and all Card 1 dimensions", () => {
  assert.equal(committed.schema, "cityscroll.community_board_graph_census.v1");
  assert.equal(committed.board_count, 59);
  assert.equal(rebuilt.boards.length, 59);
  assert.equal(new Set(rebuilt.boards.map((row) => row.board_id)).size, 59);
  assert.deepEqual(rebuilt.boards.map((row) => row.board_id), committed.board_ids);
  assert.equal(committed.summary.board_dimension_slots, 59 * 11);
  assert.deepEqual(Object.keys(committed.dimension_summary), [
    "official_committee_directory",
    "committee_identity_in_calendar_or_source_data",
    "board_roster",
    "officers",
    "district_manager_staff",
    "bylaws",
    "upcoming_meetings",
    "minutes",
    "agendas",
    "recommendations_resolutions",
    "public_hearings",
  ]);
});

test("census is reproducible from the committed inventories and meeting index", () => {
  const rebuiltAgain = buildCommunityBoardGraphCensus({ registry, inventory, meetingIndex });
  assert.deepEqual(rebuiltAgain, rebuilt);
  assert.equal(rebuilt.schema, committed.schema);
  assert.equal(rebuilt.version, committed.version);
  assert.equal(rebuilt.observed_on, committed.observed_on);
  assert.deepEqual(rebuilt.policy, committed.policy);
  assert.deepEqual(rebuilt.summary, committed.summary);
  assert.deepEqual(rebuilt.dimension_summary, committed.dimension_summary);
  assert.deepEqual(rebuilt.meeting_measurements, committed.meeting_measurements);
  const boardsHash = createHash("sha256").update(JSON.stringify(rebuilt.boards)).digest("hex");
  assert.equal(boardsHash, committed.boards_sha256);
  const byId = Object.fromEntries(rebuilt.boards.map((row) => [row.board_id, row]));
  for (const sample of committed.sample_boards) {
    assert.deepEqual(byId[sample.board_id], sample, sample.board_id);
  }
});

test("census preserves explicit unknowns and does not register production CB objects", () => {
  assert.equal(rebuilt.policy.no_production_inference_rules, true);
  assert.equal(rebuilt.meeting_measurements.known_local_committee_registry.known_committee_count, 0);
  assert.equal(rebuilt.meeting_measurements.records_whose_title_exactly_matches_known_local_committee, 0);
  assert.equal(rebuilt.dimension_summary.official_committee_directory.counts["requires another official source"], 59);
  assert.equal(rebuilt.dimension_summary.recommendations_resolutions.counts["requires another official source"], 59);
  for (const board of rebuilt.boards) {
    assert.equal(board.dimensions.board_roster.status, "requires another official source");
    assert.equal(board.dimensions.officers.status, "requires another official source");
    assert.equal(board.dimensions.district_manager_staff.status, "requires another official source");
    assert.equal(board.dimensions.bylaws.status, "requires another official source");
  }
});

test("meeting measurements distinguish title signals from typed committee identity", () => {
  assert.deepEqual({
    record_count: committed.meeting_measurements.record_count,
    boards_with_records: committed.meeting_measurements.boards_with_records,
    records_explicitly_identifying_committee: committed.meeting_measurements.records_explicitly_identifying_committee,
    records_with_structured_committee_field: committed.meeting_measurements.records_with_structured_committee_field,
    records_whose_title_exactly_matches_known_local_committee: committed.meeting_measurements.records_whose_title_exactly_matches_known_local_committee,
    full_board_records: committed.meeting_measurements.full_board_records,
    explicit_public_hearing_records: committed.meeting_measurements.explicit_public_hearing_records,
    joint_committee_records: committed.meeting_measurements.joint_committee_records,
    records_without_typed_institution_host: committed.meeting_measurements.records_without_typed_institution_host,
    committee_records_with_unresolved_host_body: committed.meeting_measurements.committee_records_with_unresolved_host_body,
  }, {
    record_count: 16,
    boards_with_records: 6,
    records_explicitly_identifying_committee: 7,
    records_with_structured_committee_field: 4,
    records_whose_title_exactly_matches_known_local_committee: 0,
    full_board_records: 4,
    explicit_public_hearing_records: 2,
    joint_committee_records: 2,
    records_without_typed_institution_host: 16,
    committee_records_with_unresolved_host_body: 7,
  });
});

test("fixtures cover materially different source structures, including CB6", () => {
  const cb6 = read("./fixtures/community_board_graph_census/manhattan-cb-06.json");
  const bx10 = read("./fixtures/community_board_graph_census/bronx-cb-10.json");
  const qn07 = read("./fixtures/community_board_graph_census/queens-cb-07.json");
  assert.equal(cb6.board_id, "manhattan-cb-06");
  assert.equal(cb6.source_structure.upcoming_meetings.adapter, "google_calendar_v1");
  assert.equal(cb6.projection_collision.observed, true);
  assert.equal(cb6.expected_census_measurements.records_explicitly_identifying_committee, 73);
  assert.equal(bx10.source_structure.upcoming_meetings.adapter, "pdf_calendar_v1");
  assert.equal(bx10.expected_census_measurements.records_explicitly_identifying_committee, 0);
  assert.equal(qn07.source_structure.upcoming_meetings.adapter, "nyc_official_calendar_v1");
  assert.equal(qn07.expected_census_measurements.explicit_public_hearing_records, 1);
  assert.notEqual(cb6.source_structure.upcoming_meetings.adapter, bx10.source_structure.upcoming_meetings.adapter);
});

test("a measured roster, an unavailable page, and a board with no roster stay distinct", () => {
  const [measuredId, unavailableId, untouchedId] = inventory.boards.slice(0, 3).map((board) => board.id);
  const people = {
    boards: {
      [measuredId]: {
        coverage_state: "measured",
        relationships: [
          { relation: "member_of", role: "board_chair", person_name: "Ada Chair" },
          { relation: "chairs", role: "board_chair", person_name: "Ada Chair" },
          { relation: "member_of", role: "appointed_member", person_name: "Bea Member" },
          { relation: "staffed_by", role: "district_manager", person_name: "Cam Manager" },
        ],
      },
      [unavailableId]: {
        coverage_state: "unavailable",
        unavailable_reason: "tls_failure",
        relationships: [],
      },
    },
  };
  const rebuilt = buildCommunityBoardGraphCensus({ registry, inventory, meetingIndex, people });
  const byId = Object.fromEntries(rebuilt.boards.map((row) => [row.board_id, row]));
  assert.equal(byId[measuredId].dimensions.board_roster.status, "already modeled");
  assert.equal(byId[measuredId].dimensions.board_roster.evidence_count, 2);
  assert.equal(byId[measuredId].dimensions.officers.status, "already modeled");
  assert.equal(byId[measuredId].dimensions.district_manager_staff.status, "already modeled");
  assert.equal(byId[measuredId].dimensions.bylaws.status, "requires another official source");
  assert.equal(byId[unavailableId].dimensions.board_roster.status, "not reliably available");
  assert.equal(byId[unavailableId].dimensions.officers.evidence_count, 0);
  assert.match(byId[unavailableId].dimensions.board_roster.note, /tls_failure/);
  assert.equal(byId[untouchedId].dimensions.board_roster.status, "requires another official source");
  assert.equal(byId[untouchedId].dimensions.district_manager_staff.status, "requires another official source");
});
