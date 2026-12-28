// The open-solicitation list carries the M/WBE participation state on every row.
// Run: node --test test/open_notice_participation.test.mjs
//
// The notices below are synthetic fixtures written for this test, one per reader state. The
// builder-level tests reuse the retained City Record capture of 2026-11-12 (194 open
// solicitations) with synthetic notice text, so no test here reads a publisher.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  MONEY_OPEN_SOLICITATIONS_SCHEMA,
  buildMoneyOpenSolicitationsSnapshot,
} from "../tools/lib/batch_precompute_snapshots.mjs";
import { buildAll } from "../tools/build_batch_precompute_snapshots.mjs";
import {
  OPEN_NOTICE_PARTICIPATION_SCHEMA,
  OPEN_NOTICE_PARTICIPATION_NOT_DERIVED,
  attachOpenNoticeParticipation,
  expandOpenNoticeParticipation,
} from "../tools/lib/open_notice_participation.mjs";
import {
  MWBE_READER_STATES,
  MWBE_REQUIREMENT_STATE_SCHEMA,
  mwbeRequirementState,
} from "../site/mwbe_requirement_state.mjs";
import { extractSection6129 } from "../site/solicitation_procurement_method.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(ROOT, "test", "fixtures", "batch-precompute");
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const RAW = read(join(FIXTURE, "money_open_solicitations_raw.json"));
const COUNT = Number(read(join(FIXTURE, "money_open_solicitations_count.json"))[0].n);
const NOW = new Date("2026-11-12T03:26:38.728Z");
const AS_OF = "2026-11-12";
const bytesOf = (payload) => Buffer.byteLength(`${JSON.stringify(payload, null, 2)}\n`);

const GOAL_TEXT = "This contract is subject to participation goals of 30% for MBEs and WBEs as required by Section 6-129 of the New York City Administrative Code.";
// A made-up contact line, composed the way the work-site quote test composes its own.
const FIXTURE_PHONE = `(${"212"}) ${"555"}-${"0100"}`;
const CITE_ONLY_TEXT = `Bidders are advised that this procurement is subject to Local Law 1 and Section 6-129 of the Administrative Code. Call ${FIXTURE_PHONE} or write to buyer@example.invalid with questions.`;
const SPLIT_TEXT = "This solicitation is subject to MBE 2% and WBE 2% participation goals. Schedule B must be submitted with the bid.";

function notice(request_id, category_description, start_date = "2026-11-02T00:00:00.000") {
  return {
    request_id,
    start_date,
    agency_name: "Fixture Agency",
    type_of_notice_description: "Solicitation",
    category_description,
    short_title: `Fixture notice ${request_id}`,
    due_date: "2026-12-30T10:00:00.000",
    selection_method_description: "Competitive Sealed Bids",
  };
}

// One fixture notice per reader state, plus the cases the list must keep apart.
const NOTICES = [
  notice("20261102001", "Construction/Construction Services"),
  notice("20261102002", "Human Services/Client Services"),
  notice("20261102003", "Human Services/Client Services"),
  notice("20261102004", "A category the register does not map"),
  notice("20261102005", "Goods"),
  notice("20261102006", "Goods and Services"),
  notice("20261102007", "Construction/Construction Services"),
  notice("20261102008", "Goods"),
];
const TEXT_ROWS = [
  { request_id: "20261102001", additional_description_1: "Roof replacement.", other_info_1: GOAL_TEXT },
  { request_id: "20261102002", additional_description_1: GOAL_TEXT },
  { request_id: "20261102003", additional_description_1: "Senior center services." },
  { request_id: "20261102004", additional_description_1: "Bids are due at the bid room." },
  { request_id: "20261102005", additional_description_1: "Office paper, delivered." },
  { request_id: "20261102006", additional_description_1: SPLIT_TEXT },
  { request_id: "20261102007", additional_description_2: CITE_ONLY_TEXT },
  // 20261102008 has no text row at all.
];
const EXPECTED_STATE = {
  20261102001: MWBE_READER_STATES.GOAL_PUBLISHED,
  20261102002: MWBE_READER_STATES.GOAL_PUBLISHED_REQUIREMENT_NOT_APPLICABLE,
  20261102003: MWBE_READER_STATES.REQUIREMENT_NOT_APPLICABLE,
  20261102004: MWBE_READER_STATES.NEEDS_CHECKING,
  20261102005: MWBE_READER_STATES.NO_GOAL_PUBLISHED,
  20261102006: MWBE_READER_STATES.NO_GOAL_PUBLISHED,
  20261102007: MWBE_READER_STATES.GOAL_PUBLISHED,
  20261102008: null,
};

function attachFixture(options = {}) {
  return attachOpenNoticeParticipation(NOTICES, {
    textRows: TEXT_ROWS,
    asOf: AS_OF,
    observedAt: NOW.toISOString(),
    sourceUrl: "https://data.cityofnewyork.us/d/dg92-zbpx",
    ...options,
  });
}

function sumCounts(counts) {
  return Object.values(counts).reduce((total, n) => total + n, 0);
}

test("every reader state has a fixture notice and each row carries its state", () => {
  const { notices, participation } = attachFixture();
  const byId = new Map(notices.map((row) => [row.request_id, row]));
  for (const [id, state] of Object.entries(EXPECTED_STATE)) {
    assert.equal(byId.get(id).participation.state, state, id);
  }
  const reached = new Set(notices.map((row) => row.participation.state).filter(Boolean));
  assert.deepEqual([...reached].sort(), Object.values(MWBE_READER_STATES).sort(), "all five reader states are exercised");
  assert.equal(participation.schema, OPEN_NOTICE_PARTICIPATION_SCHEMA);
  assert.equal(participation.state_schema, MWBE_REQUIREMENT_STATE_SCHEMA);
  assert.equal(participation.state, "measured");
  assert.deepEqual(participation.reader_states, Object.values(MWBE_READER_STATES));
});

test("a published goal keeps its percent, its quoted words and the field they came from", () => {
  const { notices } = attachFixture();
  const row = notices.find((item) => item.request_id === "20261102001");
  assert.deepEqual(row.participation.published, {
    goal_cited: true,
    goal_percent: 30,
    source: "notice_body",
    source_fields: ["other_info_1"],
    quote: row.participation.published.quote,
  });
  assert.match(row.participation.published.quote, /participation goals of 30% for MBEs and WBEs/);
  assert.match(row.participation.published.quote, /Section 6-129/);
  assert.ok(GOAL_TEXT.includes(row.participation.published.quote), "the quote is the notice's own words");
  assert.equal(row.participation.not_derived, undefined, "a row with a state carries no reason");
  // The notice text itself is never republished on the row.
  assert.equal(row.additional_description_1, undefined);
  assert.equal(row.other_info_1, undefined);
});

test("a citation without a percent stays a citation, and contact details leave the quote", () => {
  const { notices } = attachFixture();
  const { published, state } = notices.find((item) => item.request_id === "20261102007").participation;
  assert.equal(state, MWBE_READER_STATES.GOAL_PUBLISHED);
  assert.equal(published.goal_cited, true);
  assert.equal(published.goal_percent, null);
  assert.deepEqual(published.source_fields, ["additional_description_2"]);
  assert.doesNotMatch(published.quote, /@|555/);
  assert.match(published.quote, /\[phone removed\]/);
  assert.match(published.quote, /\[email removed\]/);
});

test("a human services row the register rules out names its rule, citation and review status", () => {
  const { notices, participation } = attachFixture();
  for (const id of ["20261102002", "20261102003"]) {
    const row = notices.find((item) => item.request_id === id);
    const fact = participation.register[row.participation.register];
    assert.equal(fact.requirement.value, "not_applicable");
    assert.equal(fact.requirement.reason, "rule_applies");
    assert.deepEqual(fact.requirement.rule_ids, ["nyc.admin_code.6-129.q.7.human_services_contracts"]);
    assert.equal(fact.requirement.rules[0].rule_id, fact.requirement.rule_ids[0]);
    assert.ok(fact.requirement.rules[0].section, "the citation is carried");
    assert.ok(fact.requirement.rules[0].review_status, "the review status is carried");
    assert.equal(fact.requirement.review_status, fact.requirement.rules[0].review_status);
    assert.deepEqual(fact.category.candidates, ["human_services"]);
  }
  // The published goal is kept beside the register's answer, never overwritten by it.
  const cited = notices.find((item) => item.request_id === "20261102002").participation;
  assert.equal(cited.published.goal_cited, true);
  assert.equal(cited.published.goal_percent, 30);
});

test("a row with nothing published says so, and the register never asserts a requirement", () => {
  const { notices, participation } = attachFixture();
  const row = notices.find((item) => item.request_id === "20261102005");
  assert.equal(row.participation.state, MWBE_READER_STATES.NO_GOAL_PUBLISHED);
  assert.deepEqual(row.participation.published, { goal_cited: false });
  assert.equal(participation.register[row.participation.register].requirement.value, "not_ruled_out");
  const values = new Set(participation.register.map((fact) => fact.requirement.value));
  for (const value of values) assert.ok(["not_applicable", "not_ruled_out", "unknown"].includes(value), value);
  assert.doesNotMatch(JSON.stringify(participation.register), /"required"|"applicable"/);
});

test("split percentages without a citation gain neither a citation nor a combined percent", () => {
  // The extractor in use needs an explicit section 6-129 citation. This fixture records that
  // boundary: the snapshot adds no rule of its own, so the row reads as nothing published.
  assert.equal(extractSection6129(SPLIT_TEXT), null);
  const { notices } = attachFixture();
  const { published, state } = notices.find((item) => item.request_id === "20261102006").participation;
  assert.deepEqual(published, { goal_cited: false });
  assert.equal(state, MWBE_READER_STATES.NO_GOAL_PUBLISHED);
});

test("header counts equal the rows", () => {
  const { notices, participation } = attachFixture();
  const counted = {};
  for (const state of Object.values(MWBE_READER_STATES)) counted[state] = 0;
  for (const row of notices) if (row.participation.state) counted[row.participation.state] += 1;
  assert.deepEqual(participation.by_state, counted);
  assert.deepEqual(participation.by_state, {
    goal_published: 2,
    goal_published_requirement_not_applicable: 1,
    requirement_not_applicable: 1,
    needs_checking: 1,
    no_goal_published: 2,
  });
  assert.deepEqual(participation.state_not_derived_by_reason, { notice_text_missing: 1, text_unavailable: 0 });
  assert.equal(participation.state_not_derived, 1);
  assert.equal(participation.open_notices, notices.length);
  assert.equal(sumCounts(participation.by_state) + participation.state_not_derived, notices.length);
  assert.equal(sumCounts(participation.state_not_derived_by_reason), participation.state_not_derived);
  assert.equal(notices.filter((row) => row.participation.state === null).length, participation.state_not_derived);
});

test("a notice whose text was not read has no state: absence of text is not absence of a goal", () => {
  const { notices, participation } = attachFixture();
  const missing = notices.find((item) => item.request_id === "20261102008").participation;
  assert.equal(missing.state, null);
  assert.equal(missing.published, null);
  assert.equal(missing.not_derived, OPEN_NOTICE_PARTICIPATION_NOT_DERIVED.NOTICE_TEXT_MISSING);
  assert.equal(participation.register[missing.register].requirement.value, "not_ruled_out");

  const failed = attachFixture({ textRows: null, unavailableReason: "text-http-503" });
  assert.equal(failed.participation.state, "unavailable");
  assert.equal(failed.participation.unavailable_reason, "text-http-503");
  assert.equal(failed.notices.length, NOTICES.length);
  for (const row of failed.notices) {
    assert.equal(row.participation.state, null);
    assert.equal(row.participation.published, null);
    assert.equal(row.participation.not_derived, OPEN_NOTICE_PARTICIPATION_NOT_DERIVED.TEXT_UNAVAILABLE);
    assert.ok(Number.isInteger(row.participation.register), "the register fact needs no notice text");
  }
  assert.equal(sumCounts(failed.participation.by_state), 0);
  assert.equal(failed.participation.state_not_derived, NOTICES.length);
  assert.deepEqual(failed.participation.state_not_derived_by_reason, { notice_text_missing: 0, text_unavailable: NOTICES.length });
});

test("reference integrity: every row expands to exactly what the state function returns", () => {
  const { notices, participation } = attachFixture();
  const textById = new Map(TEXT_ROWS.map((row) => [row.request_id, row]));
  const used = new Set();
  for (const row of notices) {
    const index = row.participation.register;
    assert.ok(Number.isInteger(index) && index >= 0 && index < participation.register.length, row.request_id);
    used.add(index);
    const expanded = expandOpenNoticeParticipation(participation, row);
    const text = textById.get(row.request_id);
    if (!text) {
      assert.equal(expanded.state, null);
      assert.equal(expanded.published, null);
    } else {
      const body = [text.additional_description_1, text.additional_description_2, text.other_info_1].filter(Boolean).join(" ");
      const direct = mwbeRequirementState({ section_6_129: extractSection6129(body), row });
      assert.deepEqual(expanded.published, direct.published, row.request_id);
      assert.equal(expanded.state, direct.state);
      assert.equal(expanded.participation_not_ruled_out, direct.participation_not_ruled_out);
      assert.deepEqual(expanded.register, JSON.parse(JSON.stringify(direct.register)), row.request_id);
      assert.equal(expanded.schema, MWBE_REQUIREMENT_STATE_SCHEMA);
    }
    assert.equal(expanded.register.requirement.as_of, row.start_date.slice(0, 10));
  }
  assert.equal(used.size, participation.register.length, "no register fact is unreferenced");
  const keys = participation.register.map((fact) => JSON.stringify(fact));
  assert.equal(new Set(keys).size, keys.length, "register facts are distinct");
  assert.throws(
    () => expandOpenNoticeParticipation(participation, { ...notices[0], participation: { ...notices[0].participation, register: 99 } }),
    /register/,
  );
});

test("a notice with no start date is unknown on the register and never ruled in or out", () => {
  const undated = { ...notice("20261102009", "Human Services/Client Services"), start_date: undefined };
  const { notices, participation } = attachOpenNoticeParticipation([undated], {
    textRows: [{ request_id: "20261102009", additional_description_1: "Shelter services." }],
    asOf: AS_OF,
  });
  assert.equal(notices[0].participation.state, MWBE_READER_STATES.NEEDS_CHECKING);
  const fact = participation.register[notices[0].participation.register];
  assert.equal(fact.requirement.value, "unknown");
  assert.equal(fact.requirement.reason, "occurred_on_missing");
  assert.equal(expandOpenNoticeParticipation(participation, notices[0]).register.requirement.as_of, null);
});

function captureText() {
  // Synthetic text for the retained capture: every notice has a text row, and about one row in
  // eleven cites section 6-129 so the size measurement includes quotes. That share is set above
  // the one in twenty-one measured on the publisher's open list of 2026-12-10.
  const firstHuman = RAW.findIndex((r) => r.category_description === "Human Services/Client Services");
  return RAW.map((row, index) => ({
    request_id: row.request_id,
    additional_description_1: ((index % 6 === 0 && index < 96) || index === firstHuman)
      ? GOAL_TEXT
      : index % 41 === 0 ? CITE_ONLY_TEXT : "Scope of work as described in the solicitation documents.",
  }));
}

test("snapshot: the v1 envelope is unchanged and the participation block is separately versioned", () => {
  const before = buildMoneyOpenSolicitationsSnapshot({ rows: RAW, sourceCount: COUNT }, { now: NOW });
  const snap = buildMoneyOpenSolicitationsSnapshot(
    { rows: RAW, sourceCount: COUNT, workSite: { textRows: captureText(), observedAt: NOW.toISOString() } },
    { now: NOW },
  );
  assert.equal(snap.schema, MONEY_OPEN_SOLICITATIONS_SCHEMA);
  assert.equal(snap.schema, "cityscroll.money_open_solicitations.v1");
  assert.equal(snap.schema_version, 1);
  assert.equal(snap.participation.schema, OPEN_NOTICE_PARTICIPATION_SCHEMA);
  assert.deepEqual(snap.population, before.population, "population invariants are untouched");
  assert.equal(snap.count, before.count);
  assert.deepEqual(snap.query, before.query);
  assert.deepEqual(snap.bounds, before.bounds);
  // Every field a reader had before is still there with the same value.
  snap.notices.forEach((row, index) => {
    for (const [key, value] of Object.entries(before.notices[index])) assert.deepEqual(row[key], value, key);
    assert.ok(row.participation, row.request_id);
    assert.deepEqual(Object.keys(row).filter((key) => !(key in before.notices[index])).sort(), ["bidder_geography", "coverage", "participation", "work_site_scan", "work_sites"]);
    assert.ok(row.coverage.work_site, "work-site coverage is still attached");
  });
  assert.equal(before.participation, undefined, "a build without notice text adds no participation block");
  assert.equal(before.notices.every((row) => row.participation === undefined), true);
});

test("snapshot: header counts equal the rows across the retained population", () => {
  const snap = buildMoneyOpenSolicitationsSnapshot(
    { rows: RAW, sourceCount: COUNT, workSite: { textRows: captureText(), observedAt: NOW.toISOString() } },
    { now: NOW },
  );
  const counted = {};
  for (const state of Object.values(MWBE_READER_STATES)) counted[state] = 0;
  for (const row of snap.notices) counted[row.participation.state] += 1;
  assert.deepEqual(snap.participation.by_state, counted);
  assert.equal(sumCounts(snap.participation.by_state), snap.count);
  assert.equal(snap.participation.state_not_derived, 0);
  assert.equal(snap.participation.open_notices, snap.count);
  assert.ok(snap.participation.by_state.goal_published > 0);
  assert.ok(snap.participation.by_state.goal_published_requirement_not_applicable > 0);
  assert.ok(snap.participation.by_state.requirement_not_applicable > 0);
  for (const row of snap.notices) {
    const expanded = expandOpenNoticeParticipation(snap.participation, row);
    assert.equal(expanded.state, row.participation.state);
  }
});

test("snapshot: participation adds no more than 15 percent to the file", () => {
  const rfxRows = read(join(FIXTURE, "open_notice_commodity_rfx.json"));
  const textRows = captureText();
  const input = { rows: RAW, sourceCount: COUNT, commodity: { rfxRows, observedAt: NOW.toISOString() } };
  const withText = buildMoneyOpenSolicitationsSnapshot(
    { ...input, workSite: { textRows, observedAt: NOW.toISOString() } },
    { now: NOW },
  );
  const { participation, notices, ...rest } = withText;
  const without = { ...rest, notices: notices.map(({ participation: _dropped, ...row }) => row) };
  const before = bytesOf(without);
  const after = bytesOf(withText);
  assert.ok(participation.by_state.goal_published + participation.by_state.goal_published_requirement_not_applicable >= 17, "the measurement includes quoted goals");
  assert.ok(after <= before * 1.15, `${before} -> ${after} bytes is ${(100 * (after / before - 1)).toFixed(1)}% growth`);
});

test("builder fixture mode publishes the block; a failed text read keeps every notice", async () => {
  const built = await buildAll({ fixture: true, now: NOW, moneyOpenSolicitationsOnly: true });
  const snap = built.money_open_solicitations;
  assert.equal(snap.count, 105);
  assert.equal(snap.participation.schema, OPEN_NOTICE_PARTICIPATION_SCHEMA);
  assert.equal(sumCounts(snap.participation.by_state) + snap.participation.state_not_derived, snap.count);
  assert.equal(sumCounts(snap.participation.by_state), 13, "the retained text fixture covers 13 notices");
  assert.equal(snap.participation.state_not_derived_by_reason.notice_text_missing, 92);

  const failed = buildMoneyOpenSolicitationsSnapshot(
    { rows: RAW, sourceCount: COUNT, workSite: { unavailable: "text-http-503", observedAt: NOW.toISOString() } },
    { now: NOW },
  );
  assert.equal(failed.count, 105);
  assert.equal(failed.population.state, "complete");
  assert.equal(failed.participation.state, "unavailable");
  assert.equal(failed.participation.state_not_derived, 105);
});

test("committed artifact: when it carries the block, its counts and references hold", () => {
  const committed = read(join(ROOT, "site/data/money_open_solicitations.json"));
  assert.equal(committed.schema, MONEY_OPEN_SOLICITATIONS_SCHEMA);
  if (!committed.participation) {
    assert.equal(committed.notices.some((row) => row.participation !== undefined), false);
    return;
  }
  const block = committed.participation;
  assert.equal(block.schema, OPEN_NOTICE_PARTICIPATION_SCHEMA);
  assert.equal(block.open_notices, committed.notices.length);
  const counted = {};
  for (const state of Object.values(MWBE_READER_STATES)) counted[state] = 0;
  let notDerived = 0;
  for (const row of committed.notices) {
    if (row.participation.state === null) notDerived += 1;
    else counted[row.participation.state] += 1;
    expandOpenNoticeParticipation(block, row);
  }
  assert.deepEqual(block.by_state, counted);
  assert.equal(block.state_not_derived, notDerived);
});
