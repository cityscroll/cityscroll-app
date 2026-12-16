import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  SCORECARD_SCHEMA,
  auditBrowseGroups,
  auditCommunityBoardCensus,
  auditCouncilLandMatters,
  auditMandateBacklinks,
  auditOntologyGrounding,
  auditParcels,
  auditVendors,
  buildBareRecordScorecard,
  evaluateScorecardChecks,
  formatScorecardText,
} from "../tools/audit_bare_records.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("auditBrowseGroups identifies pills missing route and facet", () => {
  const res = auditBrowseGroups([
    {
      id: "money",
      children: [
        { id: "contracts", facet: "contracts", label: "Contracts" },
        { id: "vendors", label: "Vendors" },
      ],
    },
    {
      id: "exams",
      children: [{ id: "exams", route: "/browse/exams/", label: "Exams" }],
    },
  ]);
  assert.equal(res.group_count, 2);
  assert.equal(res.total_pills, 3);
  assert.equal(res.dead_pill_count, 1);
  assert.deepEqual(res.dead_pills, [{ group_id: "money", child_id: "vendors", label: "Vendors" }]);
});

test("auditParcels handles missing artifact and computes single-section/record rates", () => {
  assert.equal(auditParcels(null).available, false);

  const res = auditParcels({
    generated_at: "2026-12-15T00:00:00Z",
    by_bbl: {
      "1000010001": {
        property_notices: [{ id: "n1", agency_name: "DCAS" }],
        land_projects: [],
        ll48: null,
      },
      "1000010002": {
        property_notices: [{ id: "n2", agency_name: "HPD" }],
        land_projects: [{ id: "p1" }],
        ll48: { status: "active" },
      },
    },
  });
  assert.equal(res.available, true);
  assert.equal(res.parcel_count, 2);
  assert.equal(res.single_section_count, 1);
  assert.equal(res.single_section_rate, 0.5);
  assert.equal(res.single_record_count, 1);
  assert.equal(res.with_agency_name_count, 2);
  assert.equal(res.with_land_projects_count, 1);
  assert.equal(res.with_ll48_count, 1);
});

test("auditVendors counts single-eligible vendors and strict DOS one_match entries", () => {
  const res = auditVendors(
    {
      generated_at: "2026-12-15T00:00:00Z",
      rows: ["a|1|1|1", "b|2|5|0.4", "c|0|1|0"],
    },
    {
      matches: {
        A: { status: "one_match", records: [{ register_record_id: "1" }] },
        B: { status: "several_matches", records: [{ register_record_id: "2" }, { register_record_id: "3" }] },
        C: { status: "no_match", records: [] },
      },
    },
  );
  assert.equal(res.available, true);
  assert.equal(res.vendor_count, 3);
  assert.equal(res.single_eligible_contract_count, 2);
  assert.equal(res.multi_eligible_contract_count, 1);
  assert.equal(res.unlinked_award_vendor_count, 1);
  assert.equal(res.dos_one_match_count, 1);
  assert.equal(res.dos_several_matches_count, 1);
  assert.equal(res.dos_no_match_count, 1);
});

test("vendor audit preserves measured negatives outside the serving projection", () => {
  const footprint = { rows: ["a|1|1|1"] };
  const matches = [{ status: "one_match", records: [{ register_record_id: "1" }] }];
  const measured = auditVendors(footprint, {
    matches,
    coverage: {
      active_vendor_population: 1000,
      vendor_names_considered: 1000,
      outcomes: { one_match: 2, several_matches: 1, no_match: 997 },
    },
  });
  assert.equal(measured.dos_one_match_count, 1);
  assert.equal(measured.dos_name_one_match_count, 2);
  assert.equal(measured.dos_several_matches_count, 1);
  assert.equal(measured.dos_no_match_count, 997);
  const unmeasured = auditVendors(footprint, { matches });
  assert.equal(unmeasured.dos_several_matches_count, null);
  assert.equal(unmeasured.dos_no_match_count, null);
});

test("auditCommunityBoardCensus, mandate backlinks, land matters, and ontology", () => {
  const cb = auditCommunityBoardCensus({
    observed_on: "2026-12-15",
    summary: {
      board_count: 59,
      dimension_count: 11,
      board_dimension_slots: 649,
      grounded_slots_already_modeled: 70,
      source_present_but_discarded_slots: 38,
      unresolved_slots: 541,
    },
  });
  assert.equal(cb.board_count, 59);
  assert.equal(cb.source_present_but_discarded_slots, 38);

  const mb = auditMandateBacklinks({
    counts: { notices: 8, edges: 9, by_relation: { requires_public_hearing: 3 } },
  });
  assert.equal(mb.linked_notice_count, 8);
  assert.equal(mb.linked_edge_count, 9);

  const lm = auditCouncilLandMatters({
    matters: { m1: {}, m2: {} },
    projects: { p1: {} },
  });
  assert.equal(lm.linked_matter_count, 2);
  assert.equal(lm.linked_project_count, 1);

  const ont = auditOntologyGrounding({
    version: "0.1",
    object_types: [{ grounding: "built" }, { grounding: "partial" }, { grounding: "gap" }],
    link_types: [{ grounding: "built" }, { grounding: "built" }],
  });
  assert.equal(ont.object_type_count, 3);
  assert.equal(ont.object_types_by_grounding.built, 1);
  assert.equal(ont.link_built_rate, 1);
});

test("buildBareRecordScorecard and CLI --json --check succeed on repo artifacts", () => {
  const scorecard = buildBareRecordScorecard({ root: REPO_ROOT });
  assert.equal(scorecard.schema, SCORECARD_SCHEMA);
  const check = evaluateScorecardChecks(scorecard);
  assert.equal(check.ok, true, `expected ok check, got: ${check.failures.join("; ")}`);

  const failing = evaluateScorecardChecks(scorecard, { maxCbDiscardedSlots: -1 });
  assert.equal(failing.ok, false);
  assert.match(failing.failures[0], /source_present_but_discarded_slots/);

  const text = formatScorecardText(scorecard);
  assert.match(text, /Bare-Record & Graph-Binding Scorecard/);
  assert.match(text, /Community Boards:/);

  const raw = execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, "tools", "audit_bare_records.mjs"), "--json", "--check"],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  const parsed = JSON.parse(raw);
  assert.equal(parsed.schema, SCORECARD_SCHEMA);
  assert.equal(parsed.check.ok, true);
  assert.ok(parsed.families.vendors.vendor_count > 0);
  assert.ok(parsed.families.ontology.object_type_count > 0);
});

test("scorecard checks reject a dead Browse pill by default", () => {
  const scorecard = buildBareRecordScorecard({
    root: REPO_ROOT,
    browseGroups: [{ id: "money", children: [{ id: "vendors", label: "Vendors" }] }],
  });
  assert.deepEqual(evaluateScorecardChecks(scorecard), {
    ok: false,
    failures: ["browse.dead_pill_count=1 exceeds max=0"],
  });
  assert.equal(evaluateScorecardChecks(scorecard, { maxBrowseDeadPills: 1 }).ok, true);
  assert.equal(scorecard.families.ontology.available, true);
  assert.ok(!evaluateScorecardChecks(scorecard, { maxBrowseDeadPills: 1 }).failures.some((line) => line.startsWith("ontology")));
  assert.deepEqual(evaluateScorecardChecks(scorecard, { maxBrowseDeadPills: NaN }), {
    ok: false,
    failures: ["maxBrowseDeadPills must be a nonnegative integer"],
  });
});

test("scorecard checks reject one Browse self-loop and a missing required family", () => {
  const looped = buildBareRecordScorecard({
    root: REPO_ROOT,
    browseGroups: [{ id: "money", children: [{ id: "vendors", label: "Vendors", route: "#vendors" }] }],
  });
  const loopCheck = evaluateScorecardChecks(looped);
  assert.equal(loopCheck.ok, false);
  assert.deepEqual(loopCheck.failures, ["browse.self_loop_count=1 exceeds max=0"]);
  assert.equal(looped.families.vendors.available, true);
  assert.equal(looped.families.browse.dead_pill_count, 0);

  const missing = buildBareRecordScorecard({ root: REPO_ROOT });
  missing.families.vendors = { available: false, reason: "fixture removed the vendor coverage file" };
  const missingCheck = evaluateScorecardChecks(missing);
  assert.equal(missingCheck.ok, false);
  assert.match(missingCheck.failures.join("\n"), /required family 'vendors' is unavailable/);
  assert.equal(missing.families.browse.available, true);
  assert.ok(!missingCheck.failures.some((line) => line.startsWith("browse.")));
});

test("pull-request CI runs the bare-record scorecard check", () => {
  const ci = readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
  assert.match(ci, /node tools\/audit_bare_records\.mjs --check/);
  assert.match(ci, /node tools\/build_data_health_page\.mjs --check/);
});
