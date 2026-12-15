import assert from "node:assert/strict";
import { test } from "node:test";

import {
  classifyCommunityBoardDocumentKind,
  classifyCommunityBoardProceedingForm,
  extractExplicitCommitteeFromTitle,
  materializeCommunityBoardMeetingRow,
} from "../tools/build_community_board_meeting_index.mjs";
import { buildCommunityBoardGraphCensus } from "../tools/build_community_board_graph_census.mjs";

test("extractExplicitCommitteeFromTitle harvests explicit single-committee publisher titles", () => {
  assert.equal(extractExplicitCommitteeFromTitle("Executive Committee"), "Executive Committee");
  assert.equal(
    extractExplicitCommitteeFromTitle("Land Use, Housing & Zoning Committee"),
    "Land Use, Housing & Zoning Committee",
  );
  assert.equal(
    extractExplicitCommitteeFromTitle("Business Affairs & Licensing Committee Meeting"),
    "Business Affairs & Licensing Committee",
  );
  assert.equal(
    extractExplicitCommitteeFromTitle("Committee Meeting: Arts and Culture"),
    "Arts and Culture Committee",
  );
  assert.equal(
    extractExplicitCommitteeFromTitle("Committee Meeting – Government & Budget Committee"),
    "Government & Budget Committee",
  );
  assert.equal(
    extractExplicitCommitteeFromTitle("CANCELED: Waterfront, Parks & Environment Committee (WPE)"),
    "Waterfront, Parks & Environment Committee",
  );
  assert.equal(
    extractExplicitCommitteeFromTitle("Clinton/Hell\u2019s Kitchen Land Use Committee (CHKLU)"),
    "Clinton/Hell\u2019s Kitchen Land Use Committee",
  );
  assert.equal(
    extractExplicitCommitteeFromTitle("CB7 Public Hearing & Land Use/Landmarks Committee Meeting – September 30"),
    "Land Use/Landmarks Committee",
  );
});

test("extractExplicitCommitteeFromTitle refuses joint plural committees and full-board titles", () => {
  assert.equal(extractExplicitCommitteeFromTitle("Joint Housing and Transportation Committees"), null);
  assert.equal(extractExplicitCommitteeFromTitle("Full Board Meeting"), null);
  assert.equal(extractExplicitCommitteeFromTitle("Public Hearing & Full Board Meeting"), null);
  assert.equal(extractExplicitCommitteeFromTitle("Committee"), null);
  assert.equal(extractExplicitCommitteeFromTitle(""), null);
});

test("classifyCommunityBoardProceedingForm separates public hearings, special meetings, and meetings", () => {
  assert.equal(
    classifyCommunityBoardProceedingForm({
      record_kind: "event",
      title: "CB 3 Public Hearing - FY 2028 Budget Priorities",
    }),
    "public_hearing",
  );
  assert.equal(
    classifyCommunityBoardProceedingForm({
      record_kind: "event",
      title: "Special Board Meeting on ULURP",
    }),
    "special_meeting",
  );
  assert.equal(
    classifyCommunityBoardProceedingForm({
      record_kind: "event",
      title: "Transportation Committee Meeting",
    }),
    "meeting",
  );
  assert.equal(
    classifyCommunityBoardProceedingForm({
      record_kind: "event",
      title: "Regular Meeting",
      proceeding_form: "public_hearing",
    }),
    "public_hearing",
  );
});

test("classifyCommunityBoardDocumentKind distinguishes agendas from minutes", () => {
  assert.equal(
    classifyCommunityBoardDocumentKind({
      record_kind: "document",
      title: "December 2026 Executive Committee Agenda",
    }),
    "agenda",
  );
  assert.equal(
    classifyCommunityBoardDocumentKind({
      record_kind: "document",
      title: "October 2026 Full Board Agenda & Minutes",
    }),
    "agenda_and_minutes",
  );
  assert.equal(
    classifyCommunityBoardDocumentKind({
      record_kind: "document",
      title: "September 2026 Full Board Minutes",
    }),
    "minutes",
  );
  assert.equal(
    classifyCommunityBoardDocumentKind({
      record_kind: "document",
      title: "District Needs Statement FY2027",
    }),
    "document",
  );
  assert.equal(classifyCommunityBoardDocumentKind({ record_kind: "event", title: "Agenda" }), null);
});

test("materializeCommunityBoardMeetingRow populates proceeding_form and title-derived committee without synthetic committee_ref", () => {
  const row = materializeCommunityBoardMeetingRow(
    {
      record_kind: "event",
      record_id: "evt-1",
      source_record_id: "evt-1",
      publisher_identifier: "evt-1",
      title: "Public Hearing & Transportation Committee Meeting",
      date: "2026-12-18",
      start_at: "2026-12-18T18:30:00-05:00",
      record_url: "https://example.nyc.gov/cb5/evt-1",
      source_url: "https://example.nyc.gov/cb5/calendar",
      observed_receipt: { status: "ok", observed_at: "2026-12-15T00:00:00Z", parser: "google_calendar_v1" },
    },
    { id: "manhattan-cb-05", name: "Manhattan Community Board 5", borough: "Manhattan" },
    "2026-12-15T00:00:00Z",
    { registered: true },
  );

  assert.equal(row.proceeding_form, "public_hearing");
  assert.equal(row.committee?.name, "Transportation Committee");
  assert.equal(row.committee_source, "publisher_title");
  assert.equal(row.institution_refs?.committee_ref, undefined);
});

test("buildCommunityBoardGraphCensus promotes typed committee, public hearing, and agenda signals out of discarded state", () => {
  const registry = {
    sources: [{ body_id: "manhattan-cb-05", name: "Manhattan Community Board 5", homepage_url: "https://cb5.org" }],
  };
  const inventory = {
    observed_on: "2026-12-15",
    boards: [
      {
        id: "manhattan-cb-05",
        name: "Manhattan Community Board 5",
        borough: "Manhattan",
        district: 5,
        observed: "2026-12-15",
        upcoming: { url: "https://cb5.org/calendar" },
        minutes: { url: "https://cb5.org/minutes" },
      },
    ],
  };

  const untypedCensus = buildCommunityBoardGraphCensus({
    registry,
    inventory,
    meetingIndex: {
      generated_at: "2026-12-15T00:00:00Z",
      receipts: [],
      rows: [
        { board_id: "manhattan-cb-05", title: "Transportation Committee Meeting" },
        { board_id: "manhattan-cb-05", title: "Public Hearing on ULURP" },
      ],
      source_records_by_board: {
        "manhattan-cb-05": [
          { source_role: "minutes", title: "December 2026 Executive Committee Agenda" },
        ],
      },
    },
  });
  assert.equal(untypedCensus.summary.source_present_but_discarded_slots, 3);

  const typedCensus = buildCommunityBoardGraphCensus({
    registry,
    inventory,
    meetingIndex: {
      generated_at: "2026-12-15T00:00:00Z",
      receipts: [],
      rows: [
        {
          board_id: "manhattan-cb-05",
          title: "Transportation Committee Meeting",
          committee: { name: "Transportation Committee", href: null },
          committee_source: "publisher_title",
          proceeding_form: "meeting",
        },
        {
          board_id: "manhattan-cb-05",
          title: "Public Hearing on ULURP",
          proceeding_form: "public_hearing",
        },
      ],
      source_records_by_board: {
        "manhattan-cb-05": [
          {
            source_role: "minutes",
            record_kind: "document",
            title: "December 2026 Executive Committee Agenda",
            document_kind: "agenda",
          },
        ],
      },
    },
  });
  assert.equal(typedCensus.summary.source_present_but_discarded_slots, 0);
  assert.equal(typedCensus.boards[0].dimensions.committee_identity_in_calendar_or_source_data.status, "already modeled");
  assert.equal(typedCensus.boards[0].dimensions.public_hearings.status, "already modeled");
  assert.equal(typedCensus.boards[0].dimensions.agendas.status, "already modeled");
});
