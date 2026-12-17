import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildCouncilCommitteeProceedings } from "../tools/build_council_committee_proceedings.mjs";
import {
  councilCommitteeRolesForCommittee,
  verifyCommitteeMeetingJoin,
} from "../site/civic_institution_council_committees.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("buildCouncilCommitteeProceedings expands across active Council committees from exact Legistar EventBodyId", () => {
  const upcoming = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "site/data/upcoming_council_meetings.json"), "utf8"),
  );
  const existing = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "site/data/council_committee_proceedings.json"), "utf8"),
  );
  const built = buildCouncilCommitteeProceedings({ existing, upcomingMeetings: upcoming });
  const committees = new Set(built.rows.map((row) => row.body_id));

  assert.equal(built.schema, "cityscroll.council_committee_proceedings.v1");
  assert.ok(committees.size >= 25, `expected >=25 committees, got ${committees.size}`);
  assert.ok(built.rows.length >= 45, `expected >=45 proceeding rows, got ${built.rows.length}`);
  assert.equal(committees.has("1"), false, "full City Council (body_id=1) is excluded from committee proceedings");
  assert.ok(built.rows.some((row) => row.body_id === "34" && row.request_id === "20260707021"), "retains City Record seed receipt");

  for (const row of built.rows) {
    const join = verifyCommitteeMeetingJoin(row);
    assert.equal(join.accepted, true, `expected valid join for body=${row.body_id} event=${row.event_id}: ${join.reason}`);
  }
});

test("councilCommitteeRolesForCommittee exposes hosted meetings for newly materialized committees", () => {
  const committeeGraph = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "site/data/committee_graph_lookup.json"), "utf8"),
  );
  const memberships = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "site/data/official_committee_memberships_lookup.json"), "utf8"),
  );
  const proceedings = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "site/data/council_committee_proceedings.json"), "utf8"),
  );

  // Committee on Finance (body_id 11) and Committee on Land Use (body_id 17)
  for (const bodyId of ["11", "17", "34"]) {
    const roles = councilCommitteeRolesForCommittee(bodyId, {
      committeeGraph,
      memberships,
      proceedings,
    });
    const hosted = roles.accepted.filter((edge) => edge.relation_id === "hosts_meeting");
    assert.ok(hosted.length >= 1, `expected >=1 hosted meeting for committee:${bodyId}, got ${hosted.length}`);
  }
});

test("buildCouncilCommitteeProceedings retains verified exact_event_body_id rows when upcoming meetings shrink", () => {
  const existing = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "site/data/council_committee_proceedings.json"), "utf8"),
  );
  const built = buildCouncilCommitteeProceedings({
    existing,
    upcomingMeetings: { generated_at: "2026-12-17T04:02:01.370Z", meetings: [] },
  });
  assert.ok(built.rows.length >= existing.rows.length);
  assert.ok(built.rows.some((row) => !row.request_id && row.join_method === "exact_event_body_id"));
});
