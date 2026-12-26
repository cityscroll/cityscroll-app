// One record card for Now, the Browse lists and Near you.
//
//   node --test test/record_card.test.mjs
//   UPDATE_RECORD_CARD_SNAPSHOTS=1 node --test test/record_card.test.mjs   (rewrite the snapshots)
//
// The clock is pinned through each renderer's `now` argument, so the relative
// phrase on a deadline pill is the same on every run.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

import { recordCardData, recordCardDeadline, renderRecordCardHTML, RECORD_CARD_SCHEMA } from "../site/record_card.mjs";
import { examRecordCard, renderExamsCapabilityPage } from "../site/exams_capability_page.mjs";
import { awardContractRecordCard, openContractRecordCard, renderContractsCapabilityPage, parseContractsQuery } from "../site/contracts_capability_page.mjs";
import { meetingRecordCard } from "../site/meetings_capability_page.mjs";
import { renderRulesCapabilityPage, ruleRecordCard } from "../site/rules_capability_page.mjs";
import { landRecordCard } from "../site/land_capability_page.mjs";
import { nearYouRecordCard } from "../site/near_you_view.mjs";
import { buildBrowseView, renderBrowseView } from "../site/browse_view.mjs";
import { NOW_ACTION_SCENT_TODAY, nowActionScentSources } from "./fixtures/now_action_scent_fixtures.mjs";

const require = createRequire(import.meta.url);
globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => "en", setItem: () => {} };
globalThis.location = { search: "", href: "https://cityscroll.org/" };
require("../site/i18n.js");
const STRINGS = globalThis.STRINGS.en;
const { renderNowBuildView } = await import("../site/primary_document_view.mjs");

const SNAPSHOT_PATH = new URL("./fixtures/record_card_snapshots.json", import.meta.url);
const NOW = "2026-11-28";
const ISO_DATE = /\b\d{4}-\d{2}-\d{2}\b/;

/** What a reader sees: no tags, no attributes. */
function visibleText(html) {
  return html.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}

function cardsIn(html) {
  return [...html.matchAll(/<(li|article)\b[^>]*\bclass="[^"]*\brecord-card\b[^"]*"[\s\S]*?<\/\1>/g)].map((match) => match[0]);
}

// ---------------------------------------------------------------------------
// Fixtures: one record per kind, each carrying the reference numbers a card
// must not print.

const EXAM = {
  id: "7316", display_title: "Housing Inspector", status: "open", status_label: "Open · 4 days left",
  application_start: "2026-11-01", application_end: "2026-12-02", application_window: "Nov 1 – Dec 2, 2026",
  eligibility: "open_competitive", eligibility_label: "Open to anyone",
  fee: { state: "published", amount: 68, label: "$68 application fee" },
  salary: { state: "published", min: 50000, max: 60000, label: "$50,000–$60,000 a year" },
  pay_line: "$50,000–$60,000 a year · $68 application fee",
  exam_href: "/exams/7316/", notice_url: "https://www.nyc.gov/notice-7316.pdf", application_url: "https://www.nyc.gov/apply",
};
const BID = {
  id: "20261120007", display_title: "Bridge inspection services", agency: "Transportation", agency_href: "/agencies/dot/",
  stage: "solicitation", start_date: "2026-11-20", due_date: "2026-12-02T14:00:00", pin: "84126B0001", epin: "84126B0001",
  category: "Services", method: "Competitive sealed bid", amount: null, href: "/notices/20261120007",
};
const AWARD = {
  id: "CT1-841-20261234567", display_title: "Snow removal equipment", vendor: "Acme Corp", agency: "Sanitation", agency_href: "/agencies/dsny/",
  stage: "registered_contract", registration_date: "2026-11-15", fiscal_year: 2027, award_method: "COMPETITIVE SEALED BID",
  industry: "Goods", amount: 1250000, pin: "82726B0099", href: "/procurements/ct1-841-20261234567/",
};
const MEETING = {
  meeting_id: "council-2026-12-01", display_title: "Committee on Land Use", when: "Dec 1, 2026, 10:00 AM", start: "2026-12-01T10:00:00",
  stage: "scheduled", host: "City Council", venue_display: "250 Broadway, 16th floor", source_system: "legistar", href: "/meetings/council-2026-12-01/",
};
const RULE = {
  id: "20261101012", display_title: "Street vending permits", agency: "Consumer and Worker Protection", stage: "proposal", stage_label: "Proposed",
  published_on: "2026-11-01", places: ["Brooklyn", "Queens"], notice_href: "/notices/20261101012",
};
const LAND = {
  project_id: "2026K0123", project_name: "Gowanus Mixed-Use", primary_applicant: "Gowanus LLC", borough: "Brooklyn", community_district: "6",
  current_milestone: "Certified", current_milestone_date: "2026-11-10", ulurp_non: "ULURP", public_status: "In public review", mih_flag: "true",
};
const NEAR_RECORD = {
  id: "psc-201", title: "Public hearing on bus lanes", route: "/notices/psc-201", agency: "Transportation", type: "Public Hearings",
  date: "2026-12-03T14:00:00", basis: "Venue / logistics", matched_place_role: "venue", venue_address: "55 Water Street", request_id: "20261103001",
};

function snapshotCards() {
  return {
    bid: renderRecordCardHTML(openContractRecordCard(BID, { now: NOW })),
    award: renderRecordCardHTML(awardContractRecordCard(AWARD)),
    exam: renderRecordCardHTML(examRecordCard(EXAM, { now: NOW })),
    meeting: renderRecordCardHTML(meetingRecordCard(MEETING, { now: NOW })),
    rule: renderRecordCardHTML(ruleRecordCard(RULE)),
    land_use: renderRecordCardHTML(landRecordCard(LAND)),
    near_you: renderRecordCardHTML(nearYouRecordCard(NEAR_RECORD, { now: NOW })),
  };
}

function nowBuildHTML() {
  return renderNowBuildView(nowActionScentSources(), NOW_ACTION_SCENT_TODAY, STRINGS);
}

function examsPage() {
  return renderExamsCapabilityPage({
    availability: "complete", results: [EXAM], total_matches: 1, status_counts: { current: 1 },
    pagination: { limit: 25, returned: 1, offset: 0 }, freshness: { as_of: NOW }, interests: [],
  });
}

function contractsPage(mode) {
  const state = parseContractsQuery(mode === "award" ? "mode=award" : "");
  return renderContractsCapabilityPage({
    mode, availability: "complete", results: [mode === "award" ? AWARD : BID], total_matches: 1,
    pagination: { limit: 25, returned: 1, truncated: false }, freshness: { as_of: NOW, state: "fresh" },
  }, { state, now: NOW, options: { agencies: [] } });
}

function rulesPage() {
  return renderRulesCapabilityPage({
    availability: "complete", results: [RULE], total_matches: 1, stage_counts: { all: 1 },
    pagination: { limit: 25, returned: 1, offset: 0 }, freshness: { as_of: NOW },
  });
}

function browseContractsPage() {
  return renderBrowseView(buildBrowseView("contracts", {
    notices: [{ request_id: "20261120007", short_title: "Bridge inspection services", agency_name: "Transportation", due_date: "2026-12-02", pin: "84126B0001" }],
  }));
}

// ---------------------------------------------------------------------------

test("one module draws the card on every surface; no surface builds its own card markup", () => {
  const owners = {
    "site/now_view.mjs": [/now-card-when/, /now-card-tags/, /now-source-badge/],
    "site/primary_document_view.mjs": [/now-card-when/, /now-card-tags/],
    "site/contracts_capability_page.mjs": [/cap-row-main/, /cap-row-aside/],
    "site/exams_capability_page.mjs": [/cap-row-main/, /cap-row-aside/],
    "site/meetings_capability_page.mjs": [/cap-row-main/, /cap-row-aside/],
    "site/rules_capability_page.mjs": [/cap-row-main/, /cap-row-aside/],
    "site/land_capability_page.mjs": [/cap-row-main/, /cap-row-aside/],
    "site/near_you_view.mjs": [/near-record-meta/, /class="near-record-basis"/],
    "site/browse_view.mjs": [/browse-record-action/],
  };
  for (const [path, oldMarkup] of Object.entries(owners)) {
    const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    assert.match(source, /from "\.\/(?:record_card|now_record_card)\.mjs"/, `${path} draws its records through the shared card`);
    for (const pattern of oldMarkup) assert.doesNotMatch(source, pattern, `${path} still builds its own card markup (${pattern})`);
  }
  const nowCard = readFileSync(new URL("../site/now_record_card.mjs", import.meta.url), "utf8");
  assert.match(nowCard, /from "\.\/record_card\.mjs"/);

  // And on the rendered pages: every record is a record card.
  const pages = {
    now: nowBuildHTML(),
    exams: examsPage(),
    contracts_open: contractsPage("open"),
    contracts_award: contractsPage("award"),
    rules: rulesPage(),
    browse_contracts: browseContractsPage(),
  };
  for (const [name, html] of Object.entries(pages)) {
    assert.ok(cardsIn(html).length >= 1, `${name} renders record cards`);
    assert.doesNotMatch(html, /class="cap-row-main"|class="now-card-when"|class="browse-record-action"/, `${name} has no old card markup`);
  }
});

test("the card data is separate from its HTML and carries the whole anatomy", () => {
  const card = examRecordCard(EXAM, { now: NOW });
  assert.equal(card.schema, RECORD_CARD_SCHEMA);
  assert.deepEqual(Object.keys(card).filter((key) => !["schema", "id", "fact_hooks", "agency_href", "href", "gaps"].includes(key)).sort(),
    ["agency", "deadline", "facts", "kind", "kind_label", "primary", "secondary", "title"]);
  assert.equal(card.kind, "exam");
  assert.equal(card.agency, "DCAS");
  assert.equal(card.deadline.text, "Dec 2, 2026");
  assert.equal(card.deadline.relative, "4 days left");
  assert.deepEqual(card.facts, ["$50,000–$60,000 a year", "$68 application fee", "Open to anyone"]);
  assert.equal(card.primary.label, "Apply on the official site");
  assert.equal(card.secondary.label, "Notice of Examination");
  assert.ok(Object.isFrozen(card));
});

test("the deadline pill says how many days are left only inside 14 days", () => {
  assert.equal(recordCardDeadline("2026-12-02", { now: NOW }).relative, "4 days left");
  assert.equal(recordCardDeadline("2026-11-29", { now: NOW }).relative, "1 day left");
  assert.equal(recordCardDeadline("2026-11-28", { now: NOW }).relative, "Today");
  assert.equal(recordCardDeadline("2026-12-12", { now: NOW }).relative, "14 days left");
  assert.equal(recordCardDeadline("2026-12-13", { now: NOW }).relative, "");
  assert.equal(recordCardDeadline("2026-11-20", { now: NOW }).relative, "", "a past date has no countdown");
  assert.equal(recordCardDeadline("2026-12-02", { now: NOW, mode: "in" }).relative, "In 4 days");
  assert.equal(recordCardDeadline("2026-12-02", { now: NOW, mode: "none" }).relative, "");
  assert.equal(recordCardDeadline("not a date", { now: NOW }), null, "no invented date");
  assert.equal(recordCardDeadline("2026-12-02", { now: NOW, text: "2026-12-02" }).text, "Dec 2, 2026", "an ISO value is never visible text");
});

test("an honest gap stays a small chip and a missing amount is never zero", () => {
  const html = renderRecordCardHTML(openContractRecordCard(BID, { now: NOW }));
  assert.match(html, /<span class="record-card-gap">Amount not published<\/span>/);
  assert.doesNotMatch(visibleText(html), /\$0\b/);
  const empty = recordCardData({ title: "x", facts: ["", null, "  "], gaps: [""] });
  assert.deepEqual(empty.facts, []);
  assert.equal(renderRecordCardHTML(empty).includes("record-card-facts"), false);
});

test("one snapshot per kind", () => {
  const cards = snapshotCards();
  if (process.env.UPDATE_RECORD_CARD_SNAPSHOTS === "1") {
    writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(cards, null, 2)}\n`);
  }
  const expected = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8"));
  assert.deepEqual(Object.keys(cards).sort(), Object.keys(expected).sort());
  for (const [kind, html] of Object.entries(cards)) assert.equal(html, expected[kind], kind);
});

test("no notice number, PIN or exam number appears on a rendered card", () => {
  const rendered = [
    ...Object.values(snapshotCards()),
    ...cardsIn(nowBuildHTML()),
    ...cardsIn(examsPage()),
    ...cardsIn(contractsPage("open")),
    ...cardsIn(contractsPage("award")),
    ...cardsIn(rulesPage()),
    ...cardsIn(browseContractsPage()),
  ];
  assert.ok(rendered.length >= 13);
  for (const html of rendered) {
    const text = visibleText(html);
    assert.doesNotMatch(text, /\bPIN\b|\bEPIN\b|84126B0001|82726B0099/, text);
    assert.doesNotMatch(text, /\bNotice\s+\d{6,}|20261120007|20261101012|20261103001/, text);
    assert.doesNotMatch(text, /\bExam\s+7316\b/, text);
  }
});

test("rendered cards contain no ISO date in visible text", () => {
  const rendered = [
    ...Object.values(snapshotCards()),
    ...cardsIn(nowBuildHTML()),
    ...cardsIn(examsPage()),
    ...cardsIn(contractsPage("open")),
    ...cardsIn(contractsPage("award")),
    ...cardsIn(rulesPage()),
    ...cardsIn(browseContractsPage()),
  ];
  for (const html of rendered) {
    assert.doesNotMatch(visibleText(html), ISO_DATE, visibleText(html));
    // The ISO value is kept, but only in a datetime attribute.
    if (/<time/.test(html)) assert.match(html, /<time datetime="\d{4}-\d{2}-\d{2}/);
  }
});
