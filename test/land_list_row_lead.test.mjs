// Land-use list rows lead with the place and the stage in words.
//
//   node --test test/land_list_row_lead.test.mjs
//
// The clock is the milestone date already on each fixture. No wall clock.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { buildBrowseView, renderBrowseView } from "../site/browse_view.mjs";
import { landRecordCard, renderLandCapabilityPage } from "../site/land_capability_page.mjs";
import { renderRecordCardHTML } from "../site/record_card.mjs";
import {
  landCommunityBoardLabel,
  landStagePhrase,
  LAND_MILESTONE_PHRASES,
  LAND_STATUS_PHRASES,
} from "../site/land_stage_phrase.mjs";

const CD_CODE = /\bCD\s+[KMQRX]?\d{1,2}\b|\b[KMQRX]\d{2}\b/;

function visible(html) {
  return html.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
}

const ADEN = {
  project_id: "2026X0180",
  project_name: "1701 Boone Avenue Rezoning",
  primary_applicant: "Aden Wiener",
  public_status: "In Public Review",
  project_status: "Active",
  borough: "Bronx",
  community_district: "X03",
  current_milestone: "EAS - Community Board Referral",
  current_milestone_date: "2026-10-14T00:00:00.000",
  ulurp_non: "ULURP",
  mih_flag: "false",
};

function capabilityRow(project) {
  const html = renderLandCapabilityPage({
    availability: "complete",
    results: [project],
    total_matches: 1,
    pagination: { limit: 25, returned: 1, page: 1, total_pages: 1 },
    freshness: { as_of: "2026-10-14" },
  }, { state: { q: "", status: "", borough: "", procedure: "", page: 1, ui: "" }, statusCounts: { all: 1 } });
  const row = html.match(/<li class="cap-row[\s\S]*?<\/li>/);
  assert.ok(row, "a land row rendered");
  return row[0];
}

test("a land-use row leads with the borough, the community board, and the stage in words", () => {
  const row = capabilityRow(ADEN);
  const text = visible(row);
  assert.match(text, /Bronx · Community Board 3 · In public review, at the community board/);
  assert.equal(text.includes("Aden Wiener"), false);
  assert.doesNotMatch(text, CD_CODE);
  assert.match(row, /title="Uniform Land Use Review Procedure"/);
  assert.match(text, /\bULURP\b/);
  const card = landRecordCard(ADEN);
  assert.equal(card.facts[0], "Bronx");
  assert.equal(card.facts[1], "Community Board 3");
  assert.equal(card.facts[2], "In public review, at the community board");
  assert.equal(card.agency, "");
});

test("the legacy browse card uses the same lead and does not open with the applicant", () => {
  const html = renderBrowseView(buildBrowseView("zoning", { projects: [ADEN] }, new URLSearchParams("ui=legacy")));
  const row = html.match(/<article class="browse-static-record[\s\S]*?<\/article>/);
  assert.ok(row, "legacy row rendered");
  const text = visible(row[0]);
  assert.match(text, /Bronx · Community Board 3 · In public review, at the community board/);
  assert.equal(text.includes("Aden Wiener"), false);
  assert.doesNotMatch(text, CD_CODE);
  assert.match(row[0], /title="Uniform Land Use Review Procedure"/);
  assert.doesNotMatch(text, /Milestone:/);
});

test("an unpublished stage code keeps the publisher's own wording", () => {
  const project = {
    ...ADEN,
    public_status: "Held for the borough",
    current_milestone: "ZZ - Never Published Step",
    community_district: "X03",
  };
  const phrase = landStagePhrase(project);
  assert.match(phrase, /Held for the borough/);
  assert.match(phrase, /ZZ - Never Published Step/);
  const text = visible(renderRecordCardHTML(landRecordCard(project)));
  assert.match(text, /Held for the borough, ZZ - Never Published Step/);
  assert.doesNotMatch(text, CD_CODE);
});

test("every stage code in the default land list has a phrase or the publisher's wording", () => {
  const payload = JSON.parse(readFileSync(new URL("../site/data/land_default_ulurp.json", import.meta.url), "utf8"));
  const rows = payload.projects;
  assert.ok(rows.length >= 1);
  const codes = [];
  for (const project of rows) {
    const phrase = landStagePhrase(project);
    const status = String(project.public_status || "");
    const milestone = String(project.current_milestone || "");
    const statusKnown = Object.hasOwn(LAND_STATUS_PHRASES, status.toLowerCase());
    const tail = milestone.replace(/^(?:[A-Z]{1,4}|Ad-hoc|\d+)\s+-\s+/i, "");
    const milestoneKnown = Object.hasOwn(LAND_MILESTONE_PHRASES, milestone.toLowerCase())
      || Object.hasOwn(LAND_MILESTONE_PHRASES, tail.toLowerCase());
    if (status && !statusKnown) assert.match(phrase, new RegExp(status.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    if (milestone && !milestoneKnown) assert.match(phrase, new RegExp(milestone.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    if (status || milestone) assert.ok(phrase, project.project_id);
    const row = visible(capabilityRow(project));
    assert.equal(row.startsWith(project.primary_applicant), false, project.project_id);
    assert.equal(row.includes(project.primary_applicant), false, project.primary_applicant);
    assert.doesNotMatch(row, CD_CODE, row);
    codes.push({ status, milestone, phrase, board: landCommunityBoardLabel(project) });
  }
  assert.ok(codes.some((item) => item.phrase === "In public review, at the community board"));
});
