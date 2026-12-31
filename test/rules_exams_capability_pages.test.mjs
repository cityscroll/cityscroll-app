import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { CAPABILITY_REGISTRY } from "../capabilities/registry.mjs";
import {
  EXAMS_BROWSE_CAPABILITY_REFERENCE,
  EXAMS_BROWSE_LIMITS,
  applicationWindowLabel,
  examsBrowseFromModel,
  executeExamsBrowse,
} from "../capabilities/exams.mjs";
import { MCP_PUBLIC_CAPABILITY_TOOL_BINDINGS } from "../capabilities/mcp_tool_declarations.mjs";
import {
  RULES_BROWSE_CAPABILITY_REFERENCE,
  RULES_BROWSE_LIMITS,
  executeRulesBrowse,
  readableRuleTitle,
  rulesBrowseFromModel,
  ruleStageForRow,
} from "../capabilities/rules.mjs";
import { serializeCapabilityXml } from "../capabilities/semantic_view_projection.mjs";
import { examsHref, loadExamsPage, parseExamsQuery, renderExamsCapabilityPage, renderExamsCapabilityXml } from "../site/exams_capability_page.mjs";
import edgeWorker from "../site/pages_edge.mjs";
import { loadRulesPage, parseRulesQuery, renderRulesCapabilityPage, renderRulesCapabilityXml, rulesHref } from "../site/rules_capability_page.mjs";
import { assertCapabilityParity, auditCapabilityHtml } from "../tools/verify_capability_ui_tier1.mjs";
import { handleMcp, workerExamsBrowse, workerRulesBrowse } from "../worker/src/mcp.mjs";
import { answeredRecords } from "../worker/test/remote_mcp_fixture.mjs";

const RULES_MODEL = JSON.parse(fs.readFileSync("site/data/rules_domain_observations.json", "utf8"));
const LANE = JSON.parse(fs.readFileSync("site/data/rules_semantic_lane.json", "utf8"));
const LANE_QUERY = "rules for keeping pedestrians safe around construction scaffolding";
const EXAMS_MODEL = JSON.parse(fs.readFileSync("site/data/staffing_exams.json", "utf8"));
const PAGE_BUDGET = 30 * 1024;

const readAssetFrom = (assets) => async (path) => (
  assets[path] ? new Response(JSON.stringify(assets[path]), { status: 200 }) : new Response("missing", { status: 404 })
);
const RULES_ASSETS = { "/data/rules_semantic_lane.json": LANE };
const visible = (html) => html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const rowsOf = (html) => [...html.matchAll(/<li class="cap-row[ "][\s\S]*?<\/li>/g)].map((match) => match[0]);

async function rulesPage(query = "", model = RULES_MODEL) {
  const { state, result } = await loadRulesPage(parseRulesQuery(query), { readAsset: readAssetFrom({ ...RULES_ASSETS, "/data/rules_domain_observations.json": model }) });
  return { state, result, html: renderRulesCapabilityPage(result, { state }), xml: renderRulesCapabilityXml(result, { state }) };
}

async function examsPage(query = "", model = EXAMS_MODEL, clock = new Date(`${model.open_window_as_of}T12:00:00Z`)) {
  const { state, result } = await loadExamsPage(parseExamsQuery(query), { readAsset: readAssetFrom({ "/data/staffing_exams.json": model }), clock });
  return { state, result, html: renderExamsCapabilityPage(result, { state }), xml: renderExamsCapabilityXml(result, { state }) };
}

function examModel(exams, overrides = {}) {
  return {
    generated_at: "2026-12-02",
    open_window_as_of: "2026-12-02",
    sources: [{ id: "dcas-open-competitive", verified_at: "2026-12-02", stale_after_days: 35 }],
    exams,
    ...overrides,
  };
}

const exam = (number, fields = {}) => ({
  exam_number: number,
  title: `Exam title ${number}`,
  application_start: "2026-11-20",
  application_end: "2026-12-22",
  eligibility: "open_competitive",
  schedule_status: "scheduled",
  ...fields,
});

// ---------------------------------------------------------------------------
// Registry and MCP binding

test("both capabilities are registered and exposed as read-only MCP tools in the public set of 27", () => {
  const references = CAPABILITY_REGISTRY.map(({ reference }) => reference);
  assert.ok(references.includes("rules.browse@1") && references.includes("exams.browse@1"));
  assert.equal(MCP_PUBLIC_CAPABILITY_TOOL_BINDINGS.length, 27);
  const names = MCP_PUBLIC_CAPABILITY_TOOL_BINDINGS.map(({ name }) => name);
  assert.ok(names.includes("browse_rules") && names.includes("browse_exams"));
  assert.equal(RULES_BROWSE_LIMITS.maximum, 25);
  assert.equal(EXAMS_BROWSE_LIMITS.maximum, 25);
});

test("the capability boundary refuses an unbounded page, an unknown field and an unknown value", () => {
  assert.throws(() => rulesBrowseFromModel(RULES_MODEL, { limit: 26 }), /limit must be an integer from 1 through 25/);
  assert.throws(() => rulesBrowseFromModel(RULES_MODEL, { stage: "unlisted" }), /stage is unsupported/);
  assert.throws(() => rulesBrowseFromModel(RULES_MODEL, { nope: 1 }), /does not accept field/);
  assert.throws(() => examsBrowseFromModel(EXAMS_MODEL, { limit: 100 }), /limit must be an integer/);
  assert.throws(() => examsBrowseFromModel(EXAMS_MODEL, { status: "soon" }), /status is unsupported/);
  assert.throws(() => examsBrowseFromModel(EXAMS_MODEL, { asOf: "2026-02-31" }), /valid ISO date/);
});

test("a provider that is not the registered one is refused", async () => {
  await assert.rejects(executeRulesBrowse({ execute: async () => ({}) }, {}), /explicit provider/);
  await assert.rejects(executeExamsBrowse({ execute: async () => ({}) }, {}), /explicit provider/);
});

// ---------------------------------------------------------------------------
// Rules

test("an all-capitals rulemaking title is read in title case with its acronyms and apostrophes, and the raw title is kept", () => {
  assert.equal(readableRuleTitle("MAYOR\u001aS OFFICE OF CITYWIDE EVENT COORDINATION"), "Mayor's Office of Citywide Event Coordination");
  assert.equal(readableRuleTitle("CECM-SAPO PROPOSED EXTENSION OF STREET FAIR MORATORIUM"), "CECM-SAPO Proposed Extension of Street Fair Moratorium");
  assert.equal(readableRuleTitle("RULES RELATING TO APPLICATIONS PURSUANT TO RPTL §485-X"), "Rules Relating to Applications Pursuant to RPTL §485-X");
  assert.equal(readableRuleTitle("DSNY FINAL RULE RE NYC COMPOSTING"), "DSNY Final Rule re NYC Composting");
  assert.equal(readableRuleTitle("DSNY Proposed Rule Relating to Commercial Organics"), "DSNY Proposed Rule Relating to Commercial Organics");
  const result = rulesBrowseFromModel(RULES_MODEL, { limit: 25 });
  assert.ok(result.results.every((row) => row.display_title !== row.display_title.toUpperCase() || row.display_title.length < 6));
  assert.ok(result.results.every((row) => !/\u001a/.test(row.display_title)));
});

// The publisher's `title` and `short_title` do not always agree: a refresh can
// arrive with the control character already blanked out of `title` while
// `short_title` still carries it. The row a card prints is `short_title || title`,
// so the fixture carries each shape itself instead of depending on whichever live
// rows happen to hold the character on a given day.
test("a control character in a rulemaking title is repaired whichever of its two published title fields carries it, and the raw title is kept", () => {
  const base = RULES_MODEL.rows[0];
  const withCharacter = "MAYOR\u001aS OFFICE OF CITYWIDE EVENT COORDINATION";
  const synthetic = [
    { ...base, request_id: "TEST-CAPS-BOTH", title: withCharacter, short_title: withCharacter },
    { ...base, request_id: "TEST-CAPS-SHORT-ONLY", title: "MAYOR S OFFICE OF CITYWIDE EVENT COORDINATION", short_title: withCharacter },
    { ...base, request_id: "TEST-CAPS-TITLE-ONLY", title: withCharacter, short_title: undefined },
  ];
  const model = { ...RULES_MODEL, rows: [...RULES_MODEL.rows, ...synthetic] };
  for (const row of synthetic) {
    const found = rulesBrowseFromModel(model, { query: row.request_id });
    assert.equal(found.results.length, 1, row.request_id);
    assert.equal(found.results[0].raw_title, withCharacter, row.request_id);
    assert.equal(found.results[0].display_title, "Mayor's Office of Citywide Event Coordination", row.request_id);
  }
});

test("stage counts are structured, add up, and describe the rows the other filters select", () => {
  const result = rulesBrowseFromModel(RULES_MODEL, {});
  const counts = result.stage_counts;
  assert.equal(counts.all, RULES_MODEL.rows.length);
  assert.equal(counts.proposal + counts.public_process + counts.adoption + counts.effective + counts.other, counts.all);
  const hearings = rulesBrowseFromModel(RULES_MODEL, { stage: "public_process" });
  assert.equal(hearings.total_matches, counts.public_process);
  assert.ok(hearings.results.every((row) => row.stage === "public_process"));
  const sanitation = rulesBrowseFromModel(RULES_MODEL, { agency: "Sanitation" });
  assert.ok(sanitation.stage_counts.all < counts.all);
  assert.equal(rulesBrowseFromModel(RULES_MODEL, { agency: "Sanitation", stage: "adoption" }).total_matches, sanitation.stage_counts.adoption);
  assert.deepEqual(ruleStageForRow({ type_of_notice_description: "Notice", title: "Regulatory Agenda", rule_evidence: { lifecycle_status: "notice" } }), { stage: "other", source: "none" });
});

test("the Rules document states each stage count with a space, never jammed to its label", async () => {
  const { html, result } = await rulesPage();
  const text = visible(html);
  assert.match(text, new RegExp(`All stages ${RULES_MODEL.rows.length}\\b`));
  assert.doesNotMatch(text, /All stages\d|OTHER RULE NOTICES\d|Other rule notices\d/i);
  assert.match(text, /Other rule notices \d+/);
  assert.ok(result.stage_counts.all > 0);
});

test("the Rules document passes the Tier 1 audit within 30 KB, in one capability shell, with no diamond", async () => {
  for (const query of ["", "stage=public_process", "agency=Sanitation", "q=organics", "q=zzzz-no-match"]) {
    const { html } = await rulesPage(query);
    const audit = auditCapabilityHtml(html, { route: "/browse/rules/", maxBytes: PAGE_BUDGET, requireShellMarker: true });
    assert.deepEqual(audit.failures, [], query);
    assert.ok(!html.includes("◆"));
    assert.match(html, /data-capability-ref="rules\.browse@1"/);
    assert.doesNotMatch(html, /id="rulesfeed"|id="tab-rules"|app\/main\.mjs/);
    assert.doesNotMatch(html, /<script\b/, "a thin document ships no script of its own");
  }
});

test("Rules ids, titles and counts are the same in the capability result, the XML view and the document", async () => {
  for (const query of ["", "stage=adoption", "agency=Buildings"]) {
    const { result, html, xml } = await rulesPage(query);
    const parity = assertCapabilityParity({ route: "/browse/rules/", capabilityRef: RULES_BROWSE_CAPABILITY_REFERENCE, capabilityPayload: result, html, xml });
    assert.deepEqual(parity.failures, [], query);
    assert.ok(parity.tokens.ids.length >= 1);
    assert.match(xml, /capability="rules\.browse@1"/);
    assert.match(xml, new RegExp(`<total_matches type="number">${result.total_matches}</total_matches>`));
    assert.equal(rowsOf(html).length, result.results.length);
  }
});

test("a rule that affects named boroughs carries them in the capability result, the XML view and the document", async () => {
  const { result, html, xml } = await rulesPage("q=CWZ");
  assert.ok(result.results.length > 0, "the committed rules window holds a commercial waste zone notice");
  const local = result.results.filter((row) => row.places.length > 0);
  assert.ok(local.length > 0, "a notice with a stamped affected area names its boroughs");
  for (const row of local) {
    const card = rowsOf(html).find((item) => item.includes(`data-id="${row.id}"`));
    for (const place of row.places) {
      assert.match(card, new RegExp(`<span class="cap-places">Affects (?:[^<]*, )?${place}(?:,[^<]*)?</span>`));
      assert.match(xml, new RegExp(`<item index="\\d+">${place}</item>`));
    }
  }
  const all = (await rulesPage("")).result.results;
  assert.ok(all.every((row) => Array.isArray(row.places)));
  for (const row of all.filter((item) => item.places.length === 0)) {
    assert.doesNotMatch(rowsOf((await rulesPage("")).html).find((item) => item.includes(`data-id="${row.id}"`)) || "", /cap-place/, "a citywide rule shows no place");
    break;
  }
});

test("Rules paging is bounded to 25, links both ways, and keeps every filter", async () => {
  const first = await rulesPage("");
  assert.equal(first.result.results.length, 25);
  assert.ok(first.result.pagination.next_cursor);
  assert.equal(first.result.pagination.previous_cursor, null);
  assert.match(first.html, /rel="next"/);
  assert.doesNotMatch(first.html, /rel="prev"/);
  const second = await rulesPage(`cursor=${first.result.pagination.next_cursor}`);
  assert.equal(second.result.pagination.offset, 25);
  assert.match(second.html, /rel="prev"/);
  const seen = new Set([...first.result.results, ...second.result.results].map((row) => row.id));
  assert.equal(seen.size, 50, "no notice repeats across pages");
  const filtered = await rulesPage("agency=Buildings&stage=public_process");
  assert.match(rulesHref(filtered.state), /agency=Buildings/);
  assert.match(filtered.html, /<option selected>Buildings<\/option>/);
  assert.match(filtered.html, /name="stage" value="public_process"/);
});

test("a cursor the model no longer honours answers with the first page", async () => {
  const stale = await rulesPage("cursor=bm90LWEtY3Vyc29y");
  assert.equal(stale.result.pagination.offset, 0);
  assert.equal(stale.state.cursor, "");
  assert.throws(() => rulesBrowseFromModel(RULES_MODEL, { cursor: "bm90LWEtY3Vyc29y" }), /cursor is invalid or stale/);
  const first = rulesBrowseFromModel(RULES_MODEL, {});
  const moved = { ...RULES_MODEL, retrieved_at: "2026-12-03T00:00:00.000Z" };
  assert.throws(() => rulesBrowseFromModel(moved, { cursor: first.pagination.next_cursor }), /cursor is invalid or stale/);
});

test("an empty Rules selection offers its own removal, and an unreadable model says so without a list", async () => {
  const none = await rulesPage("q=zzzz-no-match&agency=Sanitation");
  assert.equal(none.result.availability, "empty");
  assert.match(visible(none.html), /No rule notices match this selection/);
  assert.match(none.html, /Remove keyword zzzz-no-match/);
  assert.match(none.html, /Remove agency Sanitation/);
  const unavailable = await rulesPage("", { domain: "other" });
  assert.equal(unavailable.result.availability, "unavailable");
  assert.match(visible(unavailable.html), /Rules could not be read/);
  assert.equal(rowsOf(unavailable.html).length, 0);
});

// ---------------------------------------------------------------------------
// Exams

test("each exam states one status, with the days left counted to the civil day it is read on", () => {
  const model = examModel([
    exam("7001", { application_end: "2026-12-03" }),
    exam("7002", { application_end: "2026-12-02" }),
    exam("7003", { application_end: "2026-12-22" }),
    exam("7004", { application_start: "2027-01-05", application_end: "2027-01-26" }),
    exam("7005", { application_start: "2026-10-01", application_end: "2026-10-31" }),
  ]);
  const byId = Object.fromEntries(examsBrowseFromModel(model, { status: "all" }).results.map((row) => [row.id, row]));
  assert.equal(byId["7001"].status_label, "Open · 1 day left");
  assert.equal(byId["7002"].status_label, "Open · closes today");
  assert.equal(byId["7003"].status_label, "Open · 20 days left");
  assert.equal(byId["7004"].status_label, "Upcoming");
  assert.equal(byId["7005"].status_label, "Closed");
  const later = examsBrowseFromModel(model, { status: "all", asOf: "2026-12-10" });
  assert.equal(later.results.find((row) => row.id === "7003").status_label, "Open · 12 days left");
  assert.equal(later.results.find((row) => row.id === "7001").status_label, "Closed");
});

test("a fee and a salary are each stated once, from published values only", () => {
  const model = examModel([
    exam("7010", { fee: 68, salary_min: 59885 }),
    exam("7011", { fee: 0, salary_min: 55942, salary_max: 109352 }),
    exam("7012", {}),
  ]);
  const byId = Object.fromEntries(examsBrowseFromModel(model, {}).results.map((row) => [row.id, row]));
  assert.equal(byId["7010"].pay_line, "From $59,885 a year · $68 application fee");
  assert.equal(byId["7011"].pay_line, "$55,942–$109,352 a year · No application fee");
  assert.equal(byId["7012"].pay_line, null);
  assert.equal(byId["7012"].fee.state, "not_published");
  assert.equal(byId["7012"].salary.state, "not_published");
  assert.equal(byId["7011"].fee.amount, 0, "a published zero fee is kept as zero");
  assert.equal(byId["7012"].fee.amount, null, "an unpublished fee is never zero-filled");
});

test("an exam card carries one status, one fee string and one salary string", async () => {
  const { html } = await examsPage("status=all");
  const cards = rowsOf(html);
  assert.ok(cards.length > 0);
  for (const card of cards) {
    // Status reads once: a deadline label (Apply by, Opens, Closed) or a gap chip (Canceled, Postponed, Dates not published).
    assert.equal((card.match(/ data-status="[a-z_]+"/g) || []).length, 1, "one status hook");
    assert.ok((card.match(/class="record-card-(?:deadline-label|gap)"/g) || []).length <= 1, "at most one status cue");
    assert.ok((card.match(/application fee/g) || []).length <= 1, "one fee string");
    assert.ok((card.match(/\$[\d,]+(?:–\$[\d,]+)? a year/g) || []).length <= 1, "one salary string");
    assert.ok((card.match(/Applications /g) || []).length <= 1);
  }
  const text = visible(html);
  assert.doesNotMatch(text, /Apply now|NOE posted|imminent/);
});

test("the Exams document passes the Tier 1 audit within 30 KB, in one capability shell, with no diamond", async () => {
  for (const query of ["", "status=open", "status=upcoming", "status=closed", "eligibility=promotion", "q=police", "q=zzzz-no-match"]) {
    const { html } = await examsPage(query);
    const audit = auditCapabilityHtml(html, { route: "/browse/exams/", maxBytes: PAGE_BUDGET, requireShellMarker: true });
    assert.deepEqual(audit.failures, [], query);
    assert.ok(!html.includes("◆"));
    assert.match(html, /data-capability-ref="exams\.browse@1"/);
    assert.match(html, /data-browse-surface="exams"/, "the Browse collection marker the entry links check for");
    // The published guide anchors stay; nothing else of the browser application comes with them.
    assert.deepEqual([...html.matchAll(/id="(career-[a-z-]+)"/g)].map((m) => m[1]).sort(), ["career-guide", "career-results"], query);
    assert.doesNotMatch(html, /app\/main\.mjs/);
    assert.doesNotMatch(html, /<script\b/);
  }
});

test("the civil-service exam guide stays reachable: #career-guide holds #career-results and its exam cards", async () => {
  const { html } = await examsPage("");
  assert.match(html, /<div id="career-guide" data-exams-region/);
  const results = html.match(/<div id="career-results">([\s\S]*?)<\/div>(?=<nav class="cap-pagination"|<p class="cap-(?:provenance|note)"|<\/div>)/)?.[1] || "";
  const cards = results.match(/<li class="cap-row career-card[^"]*" data-record-card="exam" data-id="[^"]+" data-status="[a-z_]+">/g) || [];
  assert.ok(cards.length > 0 && cards.length <= 25, `${cards.length} cards in #career-results`);
  assert.doesNotMatch(results, /career-empty|class="loading"/);
  const empty = (await examsPage("q=zzzz-no-match")).html;
  assert.match(empty, /<div id="career-results"><section class="cap-empty"/);
  assert.doesNotMatch(empty, /career-card/);
});

test("Exam ids, titles and counts are the same in the capability result, the XML view and the document", async () => {
  for (const query of ["", "status=open", "status=closed", "eligibility=promotion&status=all"]) {
    const { result, html, xml } = await examsPage(query);
    const parity = assertCapabilityParity({ route: "/browse/exams/", capabilityRef: EXAMS_BROWSE_CAPABILITY_REFERENCE, capabilityPayload: result, html, xml });
    assert.deepEqual(parity.failures, [], query);
    assert.match(xml, /capability="exams\.browse@1"/);
    assert.equal(rowsOf(html).length, result.results.length);
  }
});

test("an exam without published dates gets no dates, and the page does not invent any", async () => {
  const model = examModel([
    exam("7020", { application_start: null, application_end: null }),
    exam("7021", { application_start: "2026-12-01", application_end: null }),
    exam("7022", { schedule_status: "canceled" }),
  ]);
  const result = examsBrowseFromModel(model, { status: "all" });
  const byId = Object.fromEntries(result.results.map((row) => [row.id, row]));
  assert.equal(byId["7020"].status, "unscheduled");
  assert.equal(byId["7020"].status_label, "Dates not published");
  assert.equal(byId["7020"].application_window, null);
  assert.equal(byId["7020"].days_left, null);
  assert.equal(byId["7021"].status, "unscheduled");
  assert.equal(byId["7021"].application_window, "Opens Dec 1, 2026");
  assert.equal(byId["7022"].status_label, "Canceled");
  const { html } = await examsPage("status=all", model);
  const card = rowsOf(html).find((row) => row.includes('data-id="7020"'));
  assert.doesNotMatch(card, /Applications /);
  assert.match(card, /Dates not published/);
  assert.equal(applicationWindowLabel(null, null), null);
  assert.equal(applicationWindowLabel("2026-12-20", "2027-01-10"), "Dec 20, 2026 – Jan 10, 2027");
});

test("the DCAS open-exam check date is always shown, and a stale one is named stale", async () => {
  const fresh = await examsPage("", examModel([exam("7030")]));
  assert.equal(fresh.result.source_check.stale, false);
  assert.match(fresh.html, /data-source-check="current"/);
  assert.match(visible(fresh.html), /DCAS open-exam schedule last checked Dec 2, 2026\./);

  const staleModel = examModel([exam("7030")], { sources: [{ id: "dcas-open-competitive", verified_at: "2026-09-30", stale_after_days: 35 }] });
  const stale = await examsPage("", staleModel);
  assert.equal(stale.result.source_check.stale, true);
  assert.equal(stale.result.source_check.checked_on, "2026-09-30");
  assert.equal(stale.result.source_check.age_days, 63);
  assert.match(stale.html, /data-source-check="stale"/);
  assert.match(visible(stale.html), /last checked Sep 30, 2026, 63 days ago; DCAS refreshes it every 35 days\./);
  assert.match(stale.xml, /<checked_on>2026-09-30<\/checked_on>/);

  const noDate = await examsPage("", examModel([exam("7030")], { sources: [], open_window_as_of: null, generated_at: null }), new Date("2026-12-02T12:00:00Z"));
  assert.equal(noDate.result.source_check.checked_on, null);
  assert.match(noDate.html, /data-source-check="unknown"/);
});

test("the exam records are dated by the oldest file their pages are built from, not by the schedule alone", async () => {
  const read = { "dcas-open-competitive": "2026-12-02", "dcas-active-civil-service-list": "2026-12-02", "dcas-noe-differentiators": "2026-12-01", "dcas-annual-exam-outcomes": "2026-07-28" };
  const check = async (dates = {}, listAggregates = "2026-12-02") => (await examsPage("", examModel([exam("7030")], {
    sources: Object.entries({ ...read, ...dates }).map(([id, on]) => ({ id, name: id, fetched_at: on, stale_after_days: id === "dcas-annual-exam-outcomes" ? 365 : 45 })),
    list_aggregates: { source: { id: "dcas-active-civil-service-list", name: "list counts", fetched_at: listAggregates, stale_after_days: 3 } },
  }))).result.source_check;
  const oldest = ({ oldest_file: file, oldest_file_read_on: on }) => [file, on];
  assert.deepEqual(oldest(await check()), ["dcas-open-competitive", "2026-12-02"], "a yearly report inside its year does not date the row");
  // The night of December 27, 2026: one file was four days older than the rest and the row hid it.
  const mixed = await check({}, "2026-11-28");
  assert.deepEqual(oldest(mixed), ["list counts", "2026-11-28"]);
  assert.equal(mixed.checked_on, "2026-12-02");
  // A weekly file counts after nine days, whatever longer limit it declares.
  assert.deepEqual(oldest(await check({ "dcas-noe-differentiators": "2026-11-23" })), ["dcas-open-competitive", "2026-12-02"]);
  assert.deepEqual(oldest(await check({ "dcas-noe-differentiators": "2026-11-22" })), ["dcas-noe-differentiators", "2026-11-22"]);
  assert.deepEqual(oldest(await check({ "dcas-active-civil-service-list": null })), ["dcas-active-civil-service-list", null]);
});

test("Exams paging is bounded to 25 and the status bar counts what each status would return", async () => {
  const first = await examsPage("");
  assert.equal(first.result.results.length, 25);
  assert.ok(first.result.pagination.next_cursor);
  const counts = first.result.status_counts;
  assert.equal(counts.current, counts.open + counts.upcoming);
  assert.equal(first.result.total_matches, counts.current);
  assert.equal(counts.all, EXAMS_MODEL.exams.length);
  const text = visible(first.html);
  assert.match(text, new RegExp(`Open now ${counts.open}\\b`));
  assert.match(text, new RegExp(`Closed ${counts.closed}\\b`));
  const closed = await examsPage("status=closed");
  assert.ok(closed.result.results.every((row) => row.status === "closed"));
  assert.match(examsHref(closed.state), /status=closed/);
  assert.equal(examsHref(parseExamsQuery("")), "/browse/exams/");
});

// ---------------------------------------------------------------------------
// MCP and edge

test("the MCP tools return the same projection the documents render", async () => {
  const model = { ...RULES_MODEL };
  const env = {
    RULES_DOMAIN_MODEL: model,
    EXAMS_READ_MODEL: EXAMS_MODEL,
    SUBS: { get: async () => "0", put: async () => {} },
  };
  const call = async (name, args) => (await handleMcp(new Request("https://api.cityscroll.org/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": "198.51.100.11" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }), env)).json();

  const rules = await call("browse_rules", { stage: "public_process", limit: 10 });
  assert.equal(rules.result.structuredContent.capability_reference, "rules.browse@1");
  assert.deepEqual(answeredRecords(rules.result.structuredContent), rulesBrowseFromModel(model, { stage: "public_process", limit: 10 }));
  assert.match(rules.result.content[0].text, /structuredContent/);

  const exams = await call("browse_exams", { status: "open", as_of: "2026-12-02", limit: 5 });
  assert.equal(exams.result.structuredContent.capability_reference, "exams.browse@1");
  assert.deepEqual(answeredRecords(exams.result.structuredContent), examsBrowseFromModel(EXAMS_MODEL, { status: "open", asOf: "2026-12-02", limit: 5 }));
  assert.match(exams.result.content[0].text, /DCAS open-exam schedule last checked/);

  const tooMany = await call("browse_rules", { limit: 26 });
  assert.equal(tooMany.result.isError, true);
  const unknown = await call("browse_exams", { dates: "invented" });
  assert.equal(unknown.result.isError, true);

  const direct = await executeRulesBrowse(workerRulesBrowse(env), { limit: 3 });
  assert.equal(direct.results.length, 3);
  assert.equal((await executeExamsBrowse(workerExamsBrowse(env), { limit: 3 })).results.length, 3);
  // The MCP page and the document read one model, so the first page agrees row for row.
  const { result } = await rulesPage("");
  assert.deepEqual(rulesBrowseFromModel(model, { limit: 25 }).results.map((row) => row.id), result.results.map((row) => row.id));
});

function edgeEnv(assets) {
  return { ASSETS: { async fetch(request) {
    const body = assets[new URL(request.url).pathname];
    return body ? new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }) : new Response("missing", { status: 404 });
  } } };
}

test("the edge serves both routes as capability documents with an XML view, not the browser shell", async () => {
  const env = edgeEnv({ "/data/rules_domain_observations.json": RULES_MODEL, "/data/staffing_exams.json": EXAMS_MODEL });
  for (const [route, ref] of [["/browse/rules/", "rules.browse@1"], ["/browse/exams/", "exams.browse@1"]]) {
    const page = await edgeWorker.fetch(new Request(`https://cityscroll.org${route}`), env);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
    const html = await page.text();
    assert.ok(Buffer.byteLength(html) <= PAGE_BUDGET, `${route} is ${Buffer.byteLength(html)} bytes`);
    assert.match(html, new RegExp(`data-capability-ref="${ref.replace(".", "\\.")}"`));
    assert.ok(!html.includes("◆"));
    assert.deepEqual(auditCapabilityHtml(html, { route, maxBytes: PAGE_BUDGET, requireShellMarker: true }).failures, []);

    const xml = await edgeWorker.fetch(new Request(`https://cityscroll.org${route}`, { headers: { accept: "application/xml" } }), env);
    assert.match(xml.headers.get("content-type"), /application\/xml/);
    assert.match(await xml.text(), new RegExp(`<cityscroll-view[^>]*capability="${ref.replace(".", "\\.")}"`));
    const viaQuery = await edgeWorker.fetch(new Request(`https://cityscroll.org${route}?format=xml`), env);
    assert.match(viaQuery.headers.get("content-type"), /application\/xml/);

    const head = await edgeWorker.fetch(new Request(`https://cityscroll.org${route}`, { method: "HEAD" }), env);
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
  }
});

test("the Rules agency filter is served as written rather than rewritten into a facet the page ignores", async () => {
  const env = edgeEnv({ "/data/rules_domain_observations.json": RULES_MODEL });
  const response = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/rules/?agency=Sanitation"), env);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<option selected>Sanitation<\/option>/);
  assert.match(visible(html), /Agency: Sanitation/);
  const count = rulesBrowseFromModel(RULES_MODEL, { agency: "Sanitation" }).total_matches;
  assert.equal(rowsOf(html).length, Math.min(25, count));
});

test("when the read model cannot be read, the edge answers 503 that is never cached", async () => {
  const env = edgeEnv({});
  for (const route of ["/browse/rules/", "/browse/exams/"]) {
    const response = await edgeWorker.fetch(new Request(`https://cityscroll.org${route}`), env);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(visible(await response.text()), /could not be read/);
  }
});

test("the semantic XML view is deterministic for a capability result", async () => {
  const { result } = await rulesPage("stage=adoption");
  assert.equal(serializeCapabilityXml("rules.browse@1", result), serializeCapabilityXml("rules.browse@1", result));
});

test("a keyword the reviewed related-language pilot covers shows its matches, and an uncovered one shows nothing about it", async () => {
  const covered = await rulesPage(`q=${encodeURIComponent(LANE_QUERY)}`);
  assert.equal(covered.result.related_language.state, "matched");
  assert.deepEqual(covered.result.related_language.candidates.map((row) => row.id), ["20260707025"]);
  assert.match(covered.html, /data-rules-semantic-lane="matched"/);
  assert.match(visible(covered.html), /Related to your search/);
  assert.match(covered.xml, /<related_language>/);
  assert.deepEqual(auditCapabilityHtml(covered.html, { route: "/browse/rules/", maxBytes: PAGE_BUDGET, requireShellMarker: true }).failures, []);
  const plain = await rulesPage("q=organics");
  assert.equal(plain.result.related_language, null);
  assert.doesNotMatch(plain.html, /rules-semantic-lane/);
  assert.doesNotMatch(visible(plain.html), /pilot|related-language/i);
  const withoutArtifact = rulesBrowseFromModel(RULES_MODEL, { query: LANE_QUERY });
  assert.equal(withoutArtifact.related_language, null);
});

test("Exams can be narrowed to one job area, and the earlier window and interest addresses still apply", async () => {
  const area = await examsPage("interest=public-safety&status=all");
  assert.ok(area.result.total_matches > 0);
  assert.ok(area.result.results.every((row) => row.interest === "public-safety"));
  assert.match(area.html, /<option value="public-safety" selected>Public safety<\/option>/);
  assert.match(visible(area.html), /Job area: Public safety/);
  assert.deepEqual(auditCapabilityHtml(area.html, { route: "/browse/exams/", maxBytes: PAGE_BUDGET, requireShellMarker: true }).failures, []);
  const earlier = parseExamsQuery("interest=public-safety&window=all");
  assert.equal(earlier.status, "all");
  assert.equal(earlier.interest, "public-safety");
  assert.equal(parseExamsQuery("window=actionable").status, "current");
  assert.equal(parseExamsQuery("interest=a,b").interest, "", "a multi-selection is not one job area");
  assert.equal(examsHref(earlier), "/browse/exams/?status=all&interest=public-safety");
  const facet = examsBrowseFromModel(EXAMS_MODEL, { status: "all" }).interests;
  assert.ok(facet.length >= 5 && facet.every((entry) => entry.label && entry.count > 0));
});
