import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import {
  ANALYTICAL_PROJECTION_QUERY_KEYS,
  preserveAnalyticalProjectionQuery,
} from "../site/analytical_projection.mjs";
import {
  storySignalInvestigationItem,
} from "../site/investigation_comparative_signal.mjs";
import {
  COMPARISON_POPULATION_SCHEMA,
  COMPARISON_UNITS,
  MAX_COMPARISON_PEER_LIST,
  RESEARCH_COMPARE_ATTACHMENT_KEY,
  RESEARCH_COMPARE_QUERY_KEYS,
  RESEARCH_COMPARE_SURFACES,
  attachAnalyticalComparisonPopulation,
  attachComparisonPopulation,
  attachInvestigationComparisonPopulation,
  comparisonPopulation,
  comparisonPopulationFromAdmitted,
  comparisonUnitHref,
  comparisonUnitSwitch,
  investigationComparisonPopulation,
  preserveResearchCompareQuery,
  renderComparisonPopulationView,
  researchCompareFromSearch,
} from "../site/research_compare.mjs";

const ROOT = join(import.meta.dirname, "..");
const FIXTURE_REL = "test/fixtures/research_compare/populations.json";
const RECEIPT_REL = "test/fixtures/research_compare/replay_receipt.json";
/** Pinned input: the replay refuses to run against any other bytes. */
const FIXTURE_SHA256 = "71e454dbedf50ce2d7c100cc40b2170892c62037fb6f02de99795cfea07025c8";
const COMMAND = "node --test test/research-compare.test.mjs && python3 test/functional/research_pivots.py";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const fixtureText = readFileSync(join(ROOT, FIXTURE_REL), "utf8");
const fixture = JSON.parse(fixtureText);
const clone = (value) => JSON.parse(JSON.stringify(value));

const CONTROLS = Object.freeze([
  {
    id: "two_bidder_solicitation",
    state: "supported",
    unit: "solicitation",
    eligible: 2,
    matched: 2,
    excluded: 1,
    exclusion_reasons: ["missing_dates"],
    peers: ["bid:acme", "bid:birch"],
    switch_to: "solicitation_class",
  },
  {
    id: "two_bidder_solicitation_class",
    state: "supported",
    unit: "solicitation_class",
    eligible: 2,
    matched: 2,
    excluded: 1,
    exclusion_reasons: ["missing_subject_identity"],
    peers: ["rfx:parks-2024-12", "rfx:parks-2024-18"],
    switch_to: "solicitation",
  },
  {
    id: "source_bounded_award_rank",
    state: "supported",
    unit: "buyer",
    eligible: 285,
    matched: 285,
    excluded: 5,
    exclusion_reasons: ["missing_amount", "unresolved_agency_identity"],
    peers: [],
    switch_to: "market",
  },
  {
    id: "facility_operator_turnover",
    state: "supported",
    unit: "facility",
    eligible: 2,
    matched: 1,
    excluded: 1,
    exclusion_reasons: ["missing_dates"],
    peers: ["period:2022", "period:2024"],
    switch_to: "operator",
  },
  {
    id: "facility_operator_pair",
    state: "supported",
    unit: "operator",
    eligible: 2,
    matched: 2,
    excluded: 0,
    exclusion_reasons: [],
    peers: ["facility:shelter-a", "facility:shelter-b"],
    switch_to: "facility",
  },
  {
    id: "unsupported_small_cohort",
    state: "unsupported_small_cohort",
    unit: "matched_panel",
    eligible: 3,
    matched: 2,
    excluded: 1,
    exclusion_reasons: ["invalid_amount"],
    peers: [],
    peers_withheld: true,
    switch_to: "policy_period",
  },
]);

function runCase(id) {
  return comparisonPopulation(fixture.cases[id]);
}

function compareControls() {
  const differences = [];
  let rowsCompared = 0;
  for (const control of CONTROLS) {
    const population = runCase(control.id);
    rowsCompared += 1;
    if (population.state !== control.state) {
      differences.push({ control: control.id, field: "state", expected: control.state, actual: population.state });
    }
    if (population.unit?.id !== control.unit) {
      differences.push({ control: control.id, field: "unit", expected: control.unit, actual: population.unit?.id });
    }
    if (population.eligible_count !== control.eligible) {
      differences.push({ control: control.id, field: "eligible", expected: control.eligible, actual: population.eligible_count });
    }
    if (population.matched_count !== control.matched) {
      differences.push({ control: control.id, field: "matched", expected: control.matched, actual: population.matched_count });
    }
    if ((population.excluded_count ?? 0) !== control.excluded) {
      differences.push({ control: control.id, field: "excluded", expected: control.excluded, actual: population.excluded_count });
    }
    const reasons = population.exclusions.map((entry) => entry.reason);
    if (JSON.stringify(reasons) !== JSON.stringify(control.exclusion_reasons)) {
      differences.push({ control: control.id, field: "exclusion_reasons", expected: control.exclusion_reasons, actual: reasons });
    }
    const peerIds = population.peers.map((peer) => peer.id);
    if (JSON.stringify(peerIds) !== JSON.stringify(control.peers)) {
      differences.push({ control: control.id, field: "peers", expected: control.peers, actual: peerIds });
    }
    if (control.peers_withheld && population.peers_withheld !== true) {
      differences.push({ control: control.id, field: "peers_withheld", expected: true, actual: population.peers_withheld });
    }
    const switches = comparisonUnitSwitch(population, {
      hrefFor: (unit, subject) => comparisonUnitHref("/browse/contracts/", { unit, subject }),
    });
    const switchTo = switches[0]?.unit || null;
    if (switchTo !== control.switch_to) {
      differences.push({ control: control.id, field: "switch_to", expected: control.switch_to, actual: switchTo });
    }
  }
  return { differences, rowsCompared };
}

function replay() {
  const started = performance.now();
  const inputDigest = sha256(fixtureText);
  const adverse = [];
  const expect = (name, actual, expected) => {
    adverse.push({ case: name, expected, actual, pass: actual === expected });
  };

  const controls = compareControls();

  expect("negative_claim_not_a_population", runCase("successor_absence_held").reason, "negative_claim_not_a_population");
  expect(
    "held_mnar_not_a_population",
    comparisonPopulationFromAdmitted(fixture.held_mnar_signal).reason,
    "held_mnar_not_a_population",
  );
  expect(
    "missing_metric_definition",
    comparisonPopulation({
      unit: "buyer",
      subject: { id: "x", label: "X" },
      window: { start: "2024-01-01", end: "2024-12-31" },
      counts: { eligible: 2, matched: 1 },
    }).reason,
    "missing_metric_definition",
  );
  expect(
    "unsupported_unit",
    comparisonPopulation({
      unit: "allegation",
      subject: { id: "x", label: "X" },
      metric: { id: "m", method: "m", definition: "d" },
      window: { start: "2024-01-01", end: "2024-12-31" },
      counts: { eligible: 2, matched: 1 },
    }).reason,
    "unsupported_unit",
  );
  expect(
    "inconsistent_accounting",
    comparisonPopulation({
      ...fixture.cases.two_bidder_solicitation,
      counts: { eligible: 99, matched: 99 },
    }).reason,
    "inconsistent_accounting",
  );
  expect(
    "absent_input_unavailable",
    comparisonPopulation(undefined).reason,
    "missing_population_input",
  );

  const differences = [...controls.differences, ...adverse.filter((row) => !row.pass)];
  const elapsedMs = Math.round((performance.now() - started) * 1000) / 1000;
  return {
    schema: "cityscroll.research_compare_replay.v1",
    command: COMMAND,
    data: "synthetic fixture; no live or published record is read",
    does_not_establish: [
      "live publisher coverage on the observation day",
      "admission of a new comparative metric family",
      "WinCityWork interpretation or private scores",
    ],
    inputs: [{ path: FIXTURE_REL, sha256: inputDigest, bytes: Buffer.byteLength(fixtureText) }],
    input_digest: inputDigest,
    controls_compared: CONTROLS.length,
    rows_compared: controls.rowsCompared,
    adverse_cases: adverse,
    differences,
    verdict: differences.length === 0 ? "pass" : "fail",
    cost: { elapsed_ms: elapsedMs, input_bytes: Buffer.byteLength(fixtureText), network_requests: 0, dollar_cost: 0 },
  };
}

test("A3: the replay runs on the pinned input and its receipt matches the committed one", () => {
  const digest = sha256(fixtureText);
  assert.equal(digest, FIXTURE_SHA256, "the fixture bytes changed; repin deliberately");
  const receipt = replay();
  assert.deepEqual(receipt.differences, []);
  assert.equal(receipt.verdict, "pass");
  assert.equal(receipt.rows_compared, CONTROLS.length);
  assert.ok(receipt.adverse_cases.length >= 6 && receipt.adverse_cases.every((row) => row.pass));
  assert.ok(receipt.cost.elapsed_ms >= 0 && receipt.cost.elapsed_ms < 2000, `replay took ${receipt.cost.elapsed_ms} ms`);
  if (process.env.RESEARCH_COMPARE_WRITE_RECEIPT === "1") {
    writeFileSync(join(ROOT, RECEIPT_REL), `${JSON.stringify(receipt, null, 2)}\n`);
  }
  const committed = JSON.parse(readFileSync(join(ROOT, RECEIPT_REL), "utf8"));
  const stable = ({ cost, ...rest }) => ({ ...rest, cost: { ...cost, elapsed_ms: null } });
  assert.deepEqual(stable(receipt), stable(committed));
  assert.equal(typeof committed.cost.elapsed_ms, "number");
});

test("A1: two-bidder case works at solicitation and class grains with exact exclusions", () => {
  const solicitation = runCase("two_bidder_solicitation");
  const klass = runCase("two_bidder_solicitation_class");
  assert.equal(solicitation.state, "supported");
  assert.equal(klass.state, "supported");
  assert.equal(solicitation.eligible_count, 2);
  assert.equal(klass.eligible_count, 2);
  assert.deepEqual(solicitation.exclusions, [{ reason: "missing_dates", count: 1 }]);
  assert.deepEqual(klass.exclusions, [{ reason: "missing_subject_identity", count: 1 }]);
  const html = renderComparisonPopulationView(solicitation, {
    switches: comparisonUnitSwitch(solicitation, {
      hrefFor: (unit, subject) => comparisonUnitHref("/browse/contracts/", { unit, subject, release: solicitation.observation.release }),
    }),
  });
  assert.match(html, /data-unit="solicitation"/);
  assert.match(html, /Compare by Solicitation class/);
  assert.match(html, /without usable dates/);
  assert.match(html, /Acme Landscaping/);
});

test("A1: admitted source-bounded rank and facility/operator turnover are inspectable", () => {
  const rank = runCase("source_bounded_award_rank");
  assert.equal(rank.state, "supported");
  assert.equal(rank.eligible_count, 285);
  assert.equal(rank.excluded_count, 5);
  assert.equal(rank.peers.length, 0, "aggregate cohorts do not invent a peer roster");
  assert.match(renderComparisonPopulationView(rank), /award_amount_rank/);

  const facility = runCase("facility_operator_turnover");
  const operator = runCase("facility_operator_pair");
  assert.equal(facility.unit.switch_to, "operator");
  assert.equal(operator.unit.switch_to, "facility");
  assert.equal(facility.matched_count, 1);
  assert.equal(operator.matched_count, 2);
  assert.equal(COMPARISON_UNITS.board.switch_to, "project");
});

test("A1: unsupported small cohort states exact counts and withholds the member list", () => {
  const small = runCase("unsupported_small_cohort");
  assert.equal(small.state, "unsupported_small_cohort");
  assert.equal(small.eligible_count, 3);
  assert.equal(small.matched_count, 2);
  assert.equal(small.peers_withheld, true);
  assert.deepEqual(small.peers, []);
  assert.match(renderComparisonPopulationView(small), /Too few records support a comparison/);
  assert.ok(small.eligible_count < 5);
  assert.ok(MAX_COMPARISON_PEER_LIST >= 1);
});

test("A2: held_mnar successor absence and negative claims stay unpublished", () => {
  const negative = runCase("successor_absence_held");
  assert.equal(negative.state, "unavailable");
  assert.equal(negative.reason, "negative_claim_not_a_population");
  assert.equal(negative.eligible_count, null);
  assert.doesNotMatch(renderComparisonPopulationView(negative), /No successor/);

  const held = comparisonPopulationFromAdmitted(fixture.held_mnar_signal);
  assert.equal(held.reason, "held_mnar_not_a_population");
  assert.equal(held.matched_count, null);

  const admitted = comparisonPopulationFromAdmitted(fixture.admitted_signal, {
    exclusions: [
      { reason: "missing_amount", count: 3 },
      { reason: "unresolved_agency_identity", count: 2 },
    ],
    reference_count: 290,
    minimum_peers: 10,
  });
  assert.equal(admitted.state, "supported");
  assert.equal(admitted.unit.id, "buyer");
  assert.equal(admitted.eligible_count, 285);

  // Investigation refuses held signals; the population helper still fails closed.
  assert.equal(
    storySignalInvestigationItem(fixture.held_mnar_signal, { peerSetHref: "/experimental/worth-a-look/#x" }),
    null,
  );
  const inv = investigationComparisonPopulation(fixture.held_mnar_signal);
  assert.equal(inv.reason, "held_mnar_not_a_population");
});

test("A2: attachments leave existing reads unchanged and never invent zeros", () => {
  assert.deepEqual(RESEARCH_COMPARE_SURFACES, [
    "analytical_read",
    "investigation_signal",
    "peer_set",
    "as_of_route",
  ]);
  const population = runCase("two_bidder_solicitation");
  const analytical = { schema: "cityscroll.analytical_projection.v1", rows: [{ agency: "Parks", value: 2 }] };
  const before = clone(analytical);
  const attached = attachAnalyticalComparisonPopulation(analytical, population);
  const { [RESEARCH_COMPARE_ATTACHMENT_KEY]: compare, ...rest } = attached;
  assert.deepEqual(rest, before);
  assert.deepEqual(analytical, before);
  assert.equal(compare.status, "supported");
  assert.equal(compare.population.eligible_count, 2);

  const absent = attachAnalyticalComparisonPopulation(analytical, comparisonPopulation(undefined));
  assert.equal(absent.research_compare.status, "unavailable");
  assert.equal(absent.research_compare.reason, "missing_population_input");
  assert.equal(absent.research_compare.population.eligible_count, null);

  const invPayload = { items: [] };
  const invAttached = attachInvestigationComparisonPopulation(invPayload, fixture.admitted_signal, {
    exclusions: [{ reason: "missing_amount", count: 3 }, { reason: "unresolved_agency_identity", count: 2 }],
    reference_count: 290,
    minimum_peers: 10,
  });
  assert.deepEqual(invAttached.items, []);
  assert.equal(invAttached.research_compare.status, "supported");
  assert.throws(() => attachComparisonPopulation({}, population, { surface: "homepage" }), /Unsupported/);
});

test("A4: query preservation, fail-closed absent inputs, and compatible old reads", () => {
  const href = comparisonUnitHref("/browse/contracts/", {
    unit: "market",
    subject: { id: "buyer:parks" },
    filters: { ap_agency: "Parks" },
    as_of: "2024-06-01",
    release: "r1",
  });
  assert.match(href, /rc_unit=market/);
  assert.match(href, /ap_agency=Parks/);
  assert.match(href, /as_of=2024-06-01/);
  assert.match(href, /release=r1/);

  const preserved = preserveResearchCompareQuery(
    "/browse/contracts/?rc_unit=buyer&rc_subject=x&as_of=2024-06-01&ap_fy=2024",
    "/browse/contracts/?mode=award",
    { filterKeys: ["ap_fy"] },
  );
  assert.match(preserved, /rc_unit=buyer/);
  assert.match(preserved, /as_of=2024-06-01/);
  assert.match(preserved, /ap_fy=2024/);

  const money = preserveAnalyticalProjectionQuery(
    "#money?ap_agency=Parks&rc_unit=buyer&as_of=2024-06-01",
    "#money?mode=award",
  );
  assert.match(money, /ap_agency=Parks/);
  assert.match(money, /rc_unit=buyer/);
  assert.match(money, /as_of=2024-06-01/);
  assert.ok(ANALYTICAL_PROJECTION_QUERY_KEYS.includes("rc_unit"));
  assert.deepEqual([...RESEARCH_COMPARE_QUERY_KEYS], ["rc_unit", "rc_subject", "rc_release"]);

  assert.deepEqual(researchCompareFromSearch("?rc_unit=buyer&rc_subject=x&as_of=2024-06-01"), {
    unit: "buyer",
    subject: "x",
    release: null,
    as_of: "2024-06-01",
    known_as_of: null,
    invalid: [],
  });
  assert.deepEqual(researchCompareFromSearch("?rc_unit=nope&as_of=soon").invalid, ["rc_unit", "as_of"]);

  for (const input of [undefined, null, {}, { unit: "buyer" }]) {
    const population = comparisonPopulation(input);
    assert.equal(population.schema, COMPARISON_POPULATION_SCHEMA);
    assert.equal(population.state, "unavailable");
    assert.equal(population.eligible_count, null);
    assert.equal(population.matched_count, null);
  }
});
