import assert from "node:assert/strict";
import test from "node:test";

import { buildSearchDocument } from "../site/primary_document_view.mjs";
import { renderUniversalSearchResultHtml } from "../site/universal_search_relevance_ux.mjs";

/**
 * Offline fixture for one search of six records. Measured against the renderer
 * before this change: 8 buttons (2 in the shell, 6 inspect buttons), 0 h1,
 * 0 shared cards, and the old labels present. The same fixture is measured here.
 */

const QUERY = "housing";

function record(partial) {
  return {
    result_schema: "cityscroll.universal_search_result.v1",
    outcome: "indexed",
    ranking: { lifecycle_state: "active" },
    ...partial,
  };
}

const FIXTURE = [
  record({
    entity_type: "procurement",
    lens: "notices",
    title: "Housing rehabilitation contract",
    summary: "Filed notice for housing repairs.",
    source_route: "/procurements/procurement:housing-1/",
    match_fields: [{ field: "title", matched_term: "housing", source_observation_ref: "notice:housing-1" }],
  }),
  record({
    entity_type: "meeting",
    lens: "meetings",
    title: "Housing committee",
    summary: "The committee will hear housing testimony. 2026-03-04T18:30:00Z",
    source_route: "/meetings/housing-committee/",
    match_fields: [{ field: "summary", matched_term: "housing", source_observation_ref: "meeting:housing-committee" }],
  }),
  record({
    entity_type: "vendor",
    lens: "vendors",
    title: "Housing Supply Co",
    summary: "Vendor with linked public records in money.",
    search_text: "Housing Supply Co money",
    source_route: "/vendors/housing-supply/",
    match_fields: [{ field: "search_text", matched_term: "housing", source_observation_ref: "vendor:housing-supply" }],
  }),
  record({
    entity_type: "consultation",
    lens: "consultations",
    title: "Housing survey",
    summary: "A public consultation on housing.",
    source_route: "/consultations/housing-survey/",
    match_fields: [{ field: "title", matched_term: "housing", source_observation_ref: "consultation:housing-survey" }],
  }),
  record({
    entity_type: "rulemaking",
    lens: "rules",
    title: "Housing maintenance rule",
    summary: "Proposed rule on housing maintenance.",
    source_route: "/browse/rules/housing-maintenance/",
    match_fields: [{ field: "title", matched_term: "housing", source_observation_ref: "rule:housing-maintenance" }],
  }),
  record({
    entity_type: "civil_service_exam",
    lens: "exams",
    title: "Housing inspector exam",
    summary: "Open exam for housing inspectors.",
    source_route: "/exams/housing-inspector/",
    match_fields: [{ field: "title", matched_term: "housing", source_observation_ref: "exam:housing-inspector" }],
  }),
];

function applyQueryHeading(html, query) {
  return html.replace(
    /(<h1 id="search-heading"[^>]*>)[\s\S]*?(<\/h1>)/,
    `$1Results for ${query}$2`,
  ).replace(/(<h1 id="search-heading"[^>]*) data-i18n="topic_search_heading"/, "$1");
}

function visibleText(html) {
  return html
    .replace(/<time\b[^>]*datetime="[^"]*"[^>]*>[\s\S]*?<\/time>/g, (tag) => tag.replace(/datetime="[^"]*"/, ""))
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
}

function pageFor(query) {
  const shell = applyQueryHeading(buildSearchDocument(), query);
  const cards = FIXTURE.map((item) => renderUniversalSearchResultHtml(item)).join("");
  return shell.replace("</main>", `<div class="topic-search-results">${cards}</div></main>`);
}

test("a housing search has one results heading and shared cards", () => {
  const html = pageFor(QUERY);
  const headings = html.match(/<h1\b/g) || [];
  assert.equal(headings.length, 1);
  assert.match(html, /<h1 id="search-heading"[^>]*>Results for housing<\/h1>/);
  assert.equal((html.match(/data-record-card="/g) || []).length, FIXTURE.length);
  assert.equal((html.match(/data-search-result /g) || []).length, FIXTURE.length);
  for (const kind of ["bid", "meeting", "record", "consultation", "rule", "exam"]) {
    assert.match(html, new RegExp(`data-record-card="${kind}"`));
  }
});

test("the same housing fixture drops result buttons and the old labels", () => {
  const html = pageFor(QUERY);
  const buttons = (html.match(/<button\b/g) || []).length;
  const cardButtons = (html.match(/<article\b[\s\S]*?<\/article>/g) || [])
    .reduce((count, card) => count + ((card.match(/<button\b/g) || []).length), 0);
  const text = visibleText(html);

  // Before this change the same six records plus the shell were 8 buttons.
  assert.ok(buttons < 8, `button count ${buttons} did not fall below 8`);
  assert.equal(cardButtons, 0);
  assert.doesNotMatch(text, /Title match|TITLE MATCH/);
  assert.doesNotMatch(text, /Vendor with linked public records in money/);
  assert.doesNotMatch(text, /Include historical consultations/);
  assert.doesNotMatch(text, /Scope: All sources/);
  assert.match(text, /Found in the title/);
  assert.match(text, /Vendor with city contracts on record/);
  assert.match(text, /Also search past consultations/);
  assert.doesNotMatch(text, /\b20\d{2}-\d{2}-\d{2}\b/);
  assert.doesNotMatch(text, /\bmoney\b/);
  assert.match(text, /Mar 4, 2026/);
});

test("the empty search page keeps one question as its only heading", () => {
  const html = buildSearchDocument();
  assert.equal((html.match(/<h1\b/g) || []).length, 1);
  assert.match(html, /<h1 id="search-heading"[^>]*>What's happening in your city\?<\/h1>/);
  assert.match(html, /Results for \{query\}/);
});
