/**
 * Saved roster and Zoning Application Portal disposition fixtures.
 * Dates are pinned. These files are trimmed publisher excerpts, not live fetches.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { communityBoardPersonId } from "../site/community_board_people.mjs";
import { buildCommunityBoardPeopleDirectory } from "../site/community_board_people_directory.mjs";
import { parseNycGovBoardMembersHtml } from "../site/community_board_roster_nycgov.mjs";
import {
  boardPositionsFromObservation,
  readZapBoardDispositions,
} from "../warehouse/lib/zap_board_dispositions.mjs";
import { buildCommunityBoardLandPositions } from "../warehouse/lib/community_board_land_positions.mjs";

const OBSERVED_AT = "2026-12-16T15:00:00.000Z";
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const queensHtml = read("./fixtures/community-board-rosters/queens-cb2-cards.html");
const bronxHtml = read("./fixtures/community-board-rosters/bronx-cb3-list.html");
const breaksHtml = read("./fixtures/community-board-rosters/brooklyn-cb18-breaks.html");
const project2024M0108 = JSON.parse(read("./fixtures/zap-board-dispositions/2024M0108.json"));
const drifted = JSON.parse(read("./fixtures/zap-board-dispositions/schema-drift.json"));

const directoryRows = [
  { borough: "Queens", community_board: "Community Board 2", cb_website: { url: "https://www.nyc.gov/site/queenscb2/index.page" } },
  { borough: "Bronx", community_board: "Community Board 3", cb_website: { url: "https://www.nyc.gov/site/bronxcb3/index.page" } },
  { borough: "Brooklyn", community_board: "Community Board 1", cb_website: { url: "https://www.nyc.gov/site/brooklyncb1/index.page" } },
  { borough: "Manhattan", community_board: "Community Board 3", cb_website: { url: "https://www.cb3manhattan.org/" } },
  { borough: "Staten Island", community_board: "Community Board 1", cb_website: { url: "https://www.nyc.gov/site/statenislandcb1/index.page" } },
  { borough: "Bronx", community_board: "Community Board 2" },
];

function page(url, { status = 200, html = "", error = null } = {}) {
  return { url, status, html, error };
}

function artifact() {
  return buildCommunityBoardPeopleDirectory({
    directoryRows,
    observedAt: OBSERVED_AT,
    pages: {
      "queens-cb-02": page("https://www.nyc.gov/site/queenscb2/about/board-members.page", { html: queensHtml }),
      "bronx-cb-03": page("https://www.nyc.gov/site/bronxcb3/about/board-members.page", { html: bronxHtml }),
      "brooklyn-cb-01": page("https://www.nyc.gov/site/brooklyncb1/about/board-members.page", { status: 404, html: "" }),
      "manhattan-cb-03": page("https://www.cb3manhattan.org/", { error: Object.assign(new Error("fetch failed"), { cause: { code: "CERT_HAS_EXPIRED" } }) }),
      "staten-island-cb-01": page("https://www.nyc.gov/site/statenislandcb1/about/board-members.page", { html: "<html><p>Different site</p></html>" }),
    },
  });
}

test("two nyc.gov roster layouts publish board-scoped people and leave failures unguessed", () => {
  assert.equal(parseNycGovBoardMembersHtml(queensHtml).shape, "cards");
  assert.equal(parseNycGovBoardMembersHtml(bronxHtml).shape, "list");
  assert.equal(parseNycGovBoardMembersHtml("<html><p>no members template</p></html>"), null);
  const brokenColumns = parseNycGovBoardMembersHtml(breaksHtml);
  const brokenNames = brokenColumns.members.map((person) => person.name);
  assert.ok(brokenNames.includes("Cassandra Alvarez"));
  assert.ok(brokenNames.includes("Francesca Griffith"));
  assert.ok(brokenNames.includes("Mayra Núñez"));
  assert.ok(brokenNames.includes("Tomas Hernandez, Jr."));
  assert.equal(brokenNames.some((name) => name.includes("Cassandra") && name.includes("Francesca")), false);
  assert.equal(brokenNames.some((name) => /view our|table of contents|walk-in/i.test(name)), false);
  const nazeela = brokenColumns.members.find((person) => person.name === "Nazeela Alli");
  assert.ok(nazeela, "parenthetical committee stays off the person name");
  assert.equal(nazeela.roles.some((role) => /education/i.test(role)), true);

  const lastFirst = parseNycGovBoardMembersHtml(`<div class="about-description"><h2>Executive Officers</h2><ol><li>Myke, Clinton – Chairperson</li><li>Davis, Eatonia – 1<sup>st</sup> Vice Chair</li></ol><h2>Board Members</h2><ol><li>Beccan, Dahalia</li><li>Basora Gomez, Yhanna</li></ol></div>`);
  assert.equal(lastFirst.officers.find((person) => person.name === "Clinton Myke").roles[0], "Chairperson");
  assert.ok(lastFirst.officers.some((person) => person.name === "Eatonia Davis"));
  assert.ok(lastFirst.members.some((person) => person.name === "Dahalia Beccan"));
  assert.ok(lastFirst.members.some((person) => person.name === "Yhanna Basora Gomez"));

  const people = artifact();
  const queens = people.boards["queens-cb-02"];
  const bronx = people.boards["bronx-cb-03"];
  assert.equal(queens.coverage_state, "measured");
  assert.equal(bronx.coverage_state, "measured");

  const chair = queens.relationships.find((row) => row.person_name === "Anatole Ashraf" && row.relation === "chairs" && row.role === "board_chair");
  const vice = queens.relationships.find((row) => row.person_name === "Nellie Afshar");
  const secondMember = queens.relationships.find((row) => row.person_name === "Ada Member" && row.role === "appointed_member");
  const publicMember = queens.relationships.find((row) => row.person_name === "Tiana Betancourt");
  assert.ok(chair, "chair canary");
  assert.equal(vice.role, "board_officer");
  assert.equal(vice.relation, "member_of");
  assert.ok(secondMember, "second appointed member");
  assert.equal(publicMember.role, "public_committee_member");
  assert.equal(queens.relationships.some((row) => row.person_name === "Tiana Betancourt" && row.role === "appointed_member"), false);
  assert.equal(queens.relationships.some((row) => row.person_name === "Nellie Afshar" && row.role === "committee_chair"), false);
  assert.equal(queens.relationships.some((row) => /open records|board members/i.test(row.person_name)), false);
  assert.equal(bronx.relationships.some((row) => row.person_name === "Joetta Brown" && row.role === "board_chair"), true);
  assert.equal(bronx.relationships.some((row) => row.person_name === "Open Records"), false);

  const queensId = communityBoardPersonId("queens-cb-02", queens.relationships.find((row) => row.person_name === "Anatole Ashraf").publisher_person_id);
  const bronxId = communityBoardPersonId("bronx-cb-03", bronx.relationships.find((row) => row.person_name === "Anatole Ashraf").publisher_person_id);
  assert.notEqual(queensId, bronxId);
  assert.equal(queensId, "community-board-person:queens-cb-02:anatole-ashraf");
  assert.equal(bronxId, "community-board-person:bronx-cb-03:anatole-ashraf");

  assert.equal(people.boards["bronx-cb-02"].coverage_state, "unavailable");
  assert.equal(people.boards["bronx-cb-02"].unavailable_reason, "page_missing");
  assert.equal(people.boards["bronx-cb-02"].source_url, null);
  assert.deepEqual(people.boards["bronx-cb-02"].relationships, []);
  assert.equal(people.boards["brooklyn-cb-01"].coverage_state, "unavailable");
  assert.equal(people.boards["brooklyn-cb-01"].unavailable_reason, "page_missing");
  assert.deepEqual(people.boards["brooklyn-cb-01"].relationships, []);
  assert.equal(people.boards["manhattan-cb-03"].unavailable_reason, "tls_failure");
  assert.deepEqual(people.boards["manhattan-cb-03"].relationships, []);
  assert.equal(people.boards["staten-island-cb-01"].unavailable_reason, "different_layout");
  assert.equal(people.boards["queens-cb-01"].coverage_state, "not_yet_joined");
  assert.equal(people.coverage.boards_in_directory, 59);
});

test("a borough-president disposition is not a board position, and a recorded board recommendation is", () => {
  const observation = readZapBoardDispositions(project2024M0108, { projectId: "2024M0108" });
  assert.equal(observation.status, "observed");
  const positions = boardPositionsFromObservation(observation);
  assert.equal(positions.length, 1);
  assert.equal(positions[0].board_id, "manhattan-cb-04");
  assert.equal(positions[0].position, "Unfavorable");
  assert.equal(positions[0].recorded_on, "2025-01-06");
  assert.equal(positions[0].project_name, "249 West 14th Street");
  assert.deepEqual(positions[0].source_record_ids.sort(), ["cb-zr", "cb-zs"]);
  assert.equal(positions.some((row) => row.board_id == null || /borough/i.test(row.board_id || "")), false);

  const drift = readZapBoardDispositions(drifted, { projectId: "2020Q0001" });
  assert.equal(drift.status, "schema_drift");
  assert.equal(drift.reason, "disposition_missing_dcp-representing");
  assert.deepEqual(boardPositionsFromObservation(drift), []);

  const missing = readZapBoardDispositions(null, { projectId: "2024M0108", unavailableReason: "page_missing" });
  assert.equal(missing.status, "unavailable");
  assert.deepEqual(boardPositionsFromObservation(missing), []);

  const index = buildCommunityBoardLandPositions({
    authority: { generated_at: "2026-12-10T00:00:00.000Z", summaries: {} },
    projects: { projects: [], source: { dataset: "hgx4-8ukb" } },
    generatedAt: OBSERVED_AT,
    dispositionObservations: {
      observed_at: OBSERVED_AT,
      projects: [observation, drift, missing],
    },
  });
  assert.equal(index.counts.boards_with_positions, 1);
  assert.equal(index.counts.projects_schema_drift, 1);
  assert.equal(index.counts.projects_unavailable, 1);
  assert.equal(index.boards["manhattan-cb-04"].positions.length, 1);
  assert.equal(index.generated_at, OBSERVED_AT);
});
