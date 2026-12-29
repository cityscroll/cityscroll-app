import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  PROCUREMENT_OVERSIGHT_CAPABILITY,
  PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE,
  PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES,
  PROCUREMENT_OVERSIGHT_INDICATORS,
  PROCUREMENT_OVERSIGHT_MATCH_STATUSES,
  PROCUREMENT_OVERSIGHT_SCHEMA,
  PROCUREMENT_OVERSIGHT_URL,
  executeProcurementOversight,
  formatProcurementOversightText,
  normalizeProcurementOversightInput,
  procurementOversightFromModel,
  procurementOversightHeadline,
  procurementOversightPageUrl,
  procurementOversightProvider,
  projectProcurementOversight,
  projectProcurementOversightIndicator,
  validateProcurementOversightDocument,
  validateProcurementOversightOutput,
} from "../capabilities/procurement_oversight.mjs";
import { RESEARCH_STRUCTURED_MAX_BYTES, researchResponseBytes } from "../capabilities/research_response_limits.mjs";

const TEXT = readFileSync(new URL(`../site/${PROCUREMENT_OVERSIGHT_URL}`, import.meta.url), "utf8");
const MODEL = JSON.parse(TEXT);
const clone = (value) => structuredClone(value);
// The published read model stays a small committed document, never a bulk dataset.
const READ_MODEL_MAX_BYTES = 256 * 1024;

function edited(edit) {
  const model = clone(MODEL);
  edit(model);
  return model;
}

test("the committed read model is whole, canonical, small and declares the indicators the reader knows", () => {
  assert.equal(validateProcurementOversightDocument(MODEL), MODEL);
  assert.equal(TEXT, `${JSON.stringify(MODEL, null, 2)}\n`);
  assert.ok(Buffer.byteLength(TEXT) <= READ_MODEL_MAX_BYTES);
  assert.equal(MODEL.schema, PROCUREMENT_OVERSIGHT_SCHEMA);
  assert.equal(PROCUREMENT_OVERSIGHT_INDICATORS.length, 12);
  assert.deepEqual(MODEL.indicator_ids, [...PROCUREMENT_OVERSIGHT_INDICATORS]);
  assert.deepEqual(Object.keys(MODEL.indicators), [...PROCUREMENT_OVERSIGHT_INDICATORS]);
  assert.deepEqual(MODEL.evidentiary_statuses, [...PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES]);
  assert.deepEqual(MODEL.match_statuses, [...PROCUREMENT_OVERSIGHT_MATCH_STATUSES]);
  const digests = PROCUREMENT_OVERSIGHT_INDICATORS.flatMap((id) => MODEL.indicators[id].overview.source.receipts.map(({ sha256 }) => sha256));
  assert.equal(digests.length, 19);
  assert.equal(new Set(digests).size, digests.length, "no receipt is pinned twice");
});

test("the headline answer selects every overview form, inside the research budget", () => {
  const result = projectProcurementOversight(MODEL);
  assert.equal(result.indicator, null);
  assert.deepEqual(result.indicators, PROCUREMENT_OVERSIGHT_INDICATORS.map((id) => ({ ...MODEL.indicators[id].overview, page_url: procurementOversightPageUrl(id) })));
  assert.deepEqual(result.coverage, {
    state: "observed",
    indicator_count: 12,
    returned: 12,
    population_basis: "full_population_receipt",
    statement: MODEL.coverage_statement,
  });
  assert.deepEqual(result.freshness, { as_of: MODEL.generated_at });
  for (const indicator of result.indicators) {
    assert.equal(Object.hasOwn(indicator, "detail"), false);
    assert.equal(Object.hasOwn(indicator.evidence, "does_not_establish"), false);
    assert.ok(indicator.evidence.scope_note.length > 80, `${indicator.id} scope note`);
    assert.ok(procurementOversightHeadline(indicator).length > 40);
    assert.doesNotMatch(procurementOversightHeadline(indicator), /undefined|NaN/);
  }
  // Twelve overview forms are 37,653 bytes, about two-thirds of the 56 KiB research budget.
  assert.ok(researchResponseBytes(result) < RESEARCH_STRUCTURED_MAX_BYTES * 0.7);
  for (const id of PROCUREMENT_OVERSIGHT_INDICATORS) {
    const one = projectProcurementOversight(MODEL, { indicator: id });
    assert.equal(one.coverage.returned, 1);
    assert.deepEqual(one.indicators[0], { ...MODEL.indicators[id].detail, page_url: procurementOversightPageUrl(id) });
    assert.ok(researchResponseBytes(one) < RESEARCH_STRUCTURED_MAX_BYTES, `${id} fits the research budget`);
    assert.deepEqual(one.indicators[0], projectProcurementOversightIndicator(MODEL, id));
  }
  // A read hands out copies: changing an answer never changes the committed model.
  projectProcurementOversight(MODEL).indicators[0].figures.changed = true;
  assert.equal(Object.hasOwn(MODEL.indicators[PROCUREMENT_OVERSIGHT_INDICATORS[0]].overview.figures, "changed"), false);
  assert.throws(() => projectProcurementOversight(MODEL, { indicator: "vendor_fraud" }), /indicator must be one of/);
  assert.throws(() => projectProcurementOversightIndicator(MODEL, "vendor_fraud"), /indicator must be one of/);
});

test("the reader refuses a read model whose shape or indicator ids are not the declared ones", () => {
  const first = PROCUREMENT_OVERSIGHT_INDICATORS[0];
  const cases = [
    [edited((m) => { m.schema = "cityscroll.procurement_oversight_indicators.v2"; }), /unexpected schema/],
    [edited((m) => { m.generated_at = "26 December"; }), /no generated_at day/],
    [edited((m) => { delete m.indicators.renewal_chains; }), /exactly the declared indicators/],
    [edited((m) => { m.indicators.unlisted = m.indicators.renewal_chains; }), /exactly the declared indicators/],
    [edited((m) => { m.indicator_ids.reverse(); }), /exactly the declared indicators/],
    [edited((m) => { m.match_statuses.pop(); }), /declares other statuses/],
    [edited((m) => { m.coverage_statement = ""; }), /no coverage statement/],
    [edited((m) => { m.indicators[first].overview.id = "renewal_chains"; }), /overview form for .* is missing/],
    [edited((m) => { delete m.indicators[first].detail.headline; }), /has no headline/],
    [edited((m) => { m.indicators[first].overview.headline = ""; }), /has no title or headline/],
    [edited((m) => { m.indicators[first].overview.evidence.evidentiary_status = "accepted"; }), /incomplete evidence/],
    [edited((m) => { m.indicators[first].overview.evidence.scope_note = ""; }), /incomplete evidence/],
    [edited((m) => { m.indicators[first].overview.source.receipts[0].sha256 = "not-a-digest"; }), /does not name its source receipts/],
    [edited((m) => { m.indicators[first].overview.source.receipts = []; }), /does not name its source receipts/],
    [edited((m) => { m.indicators[first].overview.detail = {}; }), /does not match its form/],
    [edited((m) => { delete m.indicators[first].detail.detail; }), /does not match its form/],
  ];
  for (const [model, expected] of cases) assert.throws(() => validateProcurementOversightDocument(model), expected);
  assert.throws(() => procurementOversightHeadline({ id: "vendor_fraud", headline: "x" }), /not recognized/);
});

test("the capability answers through its registered provider and refuses anything else", async () => {
  const provider = procurementOversightProvider(async () => MODEL);
  const all = await executeProcurementOversight(provider, {});
  assert.deepEqual(Object.keys(all), PROCUREMENT_OVERSIGHT_CAPABILITY.output.fields);
  assert.equal(all.capability_reference, PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE);
  assert.equal(all.availability, "complete");
  assert.equal(all.indicators.length, 12);
  assert.equal(all.error, null);
  const one = await executeProcurementOversight(provider, { indicator: "renewal_chains" });
  assert.deepEqual(one.indicators.map(({ id }) => id), ["renewal_chains"]);
  assert.deepEqual(one, procurementOversightFromModel(MODEL, { indicator: "renewal_chains" }));

  assert.deepEqual(normalizeProcurementOversightInput({ indicator: "" }), { indicator: null });
  await assert.rejects(executeProcurementOversight(provider, { indicator: "bid_rigging" }), /indicator must be one of/);
  await assert.rejects(executeProcurementOversight(provider, { vendor: "Example" }), /does not accept field: vendor/);
  await assert.rejects(executeProcurementOversight({ ...provider, providerId: "another-provider" }, {}), /registered explicit provider/);
  await assert.rejects(executeProcurementOversight(null, {}), /registered explicit provider/);
});

test("an unreadable or misshapen read model answers unavailable, not partial figures", async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    const expected = { capability_reference: PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE, availability: "unavailable", indicator: null, indicators: null, coverage: null, freshness: null, error: "unavailable" };
    assert.deepEqual(await executeProcurementOversight(procurementOversightProvider(async () => { throw new Error("offline"); }), {}), expected);
    const broken = edited((m) => { delete m.indicators.vendor_exclusion_overlaps.overview.figures; });
    assert.deepEqual(
      await executeProcurementOversight(procurementOversightProvider(async () => broken), { indicator: "audit_recommendation_accountability" }),
      { ...expected, indicator: "audit_recommendation_accountability" },
    );
    assert.equal(formatProcurementOversightText(expected), "Procurement oversight indicators are unavailable right now.");
  } finally {
    console.error = quiet;
  }
});

test("the output contract rejects an answer that drops its status, scope note, headline or detail", () => {
  const input = { indicator: "vendor_exclusion_overlaps" };
  const good = procurementOversightFromModel(MODEL, input);
  assert.equal(validateProcurementOversightOutput(good, input), good);
  const relabelled = clone(good);
  relabelled.indicators[0].evidence.evidentiary_status = "accepted";
  assert.throws(() => validateProcurementOversightOutput(relabelled, input), /indicator is incomplete/);
  const unscoped = clone(good);
  unscoped.indicators[0].evidence.scope_note = "";
  assert.throws(() => validateProcurementOversightOutput(unscoped, input), /indicator is incomplete/);
  const unheadlined = clone(good);
  delete unheadlined.indicators[0].headline;
  assert.throws(() => validateProcurementOversightOutput(unheadlined, input), /indicator is incomplete/);
  const unpinned = clone(good);
  unpinned.indicators[0].source.receipts[0].sha256 = "0".repeat(63);
  assert.throws(() => validateProcurementOversightOutput(unpinned, input), /does not name its source receipts/);
  const undetailed = clone(good);
  delete undetailed.indicators[0].detail;
  assert.throws(() => validateProcurementOversightOutput(undetailed, input), /detail does not match the request/);
  assert.throws(() => validateProcurementOversightOutput(good, {}), /answered another indicator/);
  assert.throws(() => validateProcurementOversightOutput({ ...good, extra: true }, input), /output fields drifted/);
});

test("the text summary gives one headline and scope note per indicator", () => {
  const text = formatProcurementOversightText(procurementOversightFromModel(MODEL));
  const lines = text.split("\n").filter((line) => /^\d+\. /.test(line));
  assert.equal(lines.length, 12);
  assert.equal(text.split("\n").filter((line) => line.startsWith("   Scope: ")).length, 12);
  assert.match(lines[9], /parcel_ownership_and_city_leases; candidate/);
  assert.match(lines[10], /8,728 accepted, 8,056 candidate, 472 contradicted/);
  assert.match(lines[11], /registration_retroactivity; screening indicator/);
  assert.doesNotMatch(text, /undefined|NaN|\[object/);
  assert.match(text, /Name one indicator for its detail\./);
  assert.match(lines[4], /vendor_exclusion_overlaps; candidate/);
  assert.match(formatProcurementOversightText(procurementOversightFromModel(MODEL, { indicator: "sub_vendor_reporting" })), /Omit indicator for the headline figures/);
});

test("match counts keep their published status, and no answer carries a private reference", () => {
  const registry = projectProcurementOversightIndicator(MODEL, "vendor_registry_connections");
  assert.deepEqual(registry.figures.register_links.by_status.map((row) => row.evidentiary_status), ["accepted", "candidate", "contradicted"]);
  assert.equal(registry.figures.doing_business.one_name_on_more_than_one_person.evidentiary_status, "homonym");
  const all = procurementOversightFromModel(MODEL);
  assert.equal(validateProcurementOversightOutput(all, {}), all);
  assert.equal(all.indicators.flatMap(({ source }) => source.receipts).length, 19);
  // The read model holds counts, public names and public addresses: no file path, command line or held-file name.
  assert.doesNotMatch(TEXT, /"command"|"held_files"|pinned-replay|\.jsonl|operations\/|"rss_bytes"|"file":|"summaries"/);
  assert.doesNotMatch(JSON.stringify(projectProcurementOversightIndicator(MODEL, "bid_competition")), /"tax_numbers?":\s*("|\[)/);
});
