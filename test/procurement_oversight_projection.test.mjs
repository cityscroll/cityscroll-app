import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  PROCUREMENT_OVERSIGHT_AGENCY_INDICATORS,
  PROCUREMENT_OVERSIGHT_CAPABILITY,
  PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE,
  PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES,
  PROCUREMENT_OVERSIGHT_INDICATORS,
  PROCUREMENT_OVERSIGHT_LIMITS,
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
import { serializeProcurementOversightDocument } from "../tools/build_oversight_page.mjs";

const TEXT = readFileSync(new URL(`../site/${PROCUREMENT_OVERSIGHT_URL}`, import.meta.url), "utf8");
const MODEL = JSON.parse(TEXT);
const clone = (value) => structuredClone(value);
// The published read model stays a small committed document, never a bulk dataset.
const READ_MODEL_MAX_BYTES = 435 * 1024;
const FIRST_PAGE = PROCUREMENT_OVERSIGHT_INDICATORS.slice(0, 12);
const SECOND_PAGE = PROCUREMENT_OVERSIGHT_INDICATORS.slice(12, 24);
const THIRD_PAGE = [
  "noncomp_justifications", "subcontract_equity", "payment_seasonality", "expense_category_forensics",
];
const recordsRead = (id) => Object.fromEntries(MODEL.indicators[id].source_reads.sources.map((row) => [row.source, row.read_on ?? row.edition]));
const overviews = (ids) => ids.map((id) => ({ ...MODEL.indicators[id].overview, records_read: recordsRead(id), page_url: procurementOversightPageUrl(id) }));
const named = (ids) => ids.map((id) => ({ id, title: MODEL.indicators[id].overview.title, page_url: procurementOversightPageUrl(id) }));

function edited(edit) {
  const model = clone(MODEL);
  edit(model);
  return model;
}

test("the committed read model is whole, canonical, small and declares the indicators the reader knows", () => {
  assert.equal(validateProcurementOversightDocument(MODEL), MODEL);
  assert.equal(serializeProcurementOversightDocument(JSON.parse(TEXT)), TEXT);
  assert.ok(Buffer.byteLength(TEXT) <= READ_MODEL_MAX_BYTES);
  assert.equal(MODEL.schema, PROCUREMENT_OVERSIGHT_SCHEMA);
  assert.equal(PROCUREMENT_OVERSIGHT_INDICATORS.length, 28);
  assert.deepEqual(MODEL.indicator_ids, [...PROCUREMENT_OVERSIGHT_INDICATORS]);
  assert.deepEqual(Object.keys(MODEL.indicators), [...PROCUREMENT_OVERSIGHT_INDICATORS]);
  assert.deepEqual(MODEL.evidentiary_statuses, [...PROCUREMENT_OVERSIGHT_EVIDENTIARY_STATUSES]);
  assert.deepEqual(MODEL.match_statuses, [...PROCUREMENT_OVERSIGHT_MATCH_STATUSES]);
  const receipts = PROCUREMENT_OVERSIGHT_INDICATORS.flatMap((id) => MODEL.indicators[id].overview.source.receipts);
  const agencyReceipts = receipts.filter(({ schema }) => schema === "cityscroll.oversight_agency_rows_receipt.v1");
  const otherDigests = receipts.filter((receipt) => !agencyReceipts.includes(receipt)).map(({ sha256 }) => sha256);
  assert.equal(agencyReceipts.length, 4);
  assert.equal(new Set(agencyReceipts.map(({ sha256 }) => sha256)).size, 1, "the four agency tables share a receipt");
  assert.equal(otherDigests.length, 36);
  assert.equal(new Set(otherDigests).size, otherDigests.length, "each other receipt is pinned once");
});

test("only the four declared indicators have agency tables and every row fits its columns", () => {
  assert.deepEqual(Object.keys(MODEL.indicators).filter((id) => Object.hasOwn(MODEL.indicators[id], "agency_rows")), PROCUREMENT_OVERSIGHT_AGENCY_INDICATORS);
  for (const id of PROCUREMENT_OVERSIGHT_AGENCY_INDICATORS) {
    assert.throws(() => validateProcurementOversightDocument(edited((m) => {
      delete m.indicators[id].agency_rows;
    })), /agency_rows .* is missing/);
  }
  const id = PROCUREMENT_OVERSIGHT_AGENCY_INDICATORS[0];
  assert.throws(() => validateProcurementOversightDocument(edited((m) => {
    m.indicators.bid_competition.agency_rows = m.indicators[id].agency_rows;
  })), /does not declare agency_rows/);
  for (const change of [(row) => row.pop(), (row) => row.push(null)]) {
    assert.throws(() => validateProcurementOversightDocument(edited((m) => {
      change(m.indicators[id].agency_rows.rows[0]);
    })), /one cell per column/);
  }
});

test("the serializer keeps agency rows compact and leaves other arrays two-space JSON", () => {
  const model = { indicators: { test: {
    overview: { rows: [[1, 2], [3, 4]] },
    agency_rows: { notes: ['quotes: " and newline\n'], rows: [["Agency", null, true], ["Other", 7, false]] },
  } } };
  const text = serializeProcurementOversightDocument(model);
  assert.deepEqual(JSON.parse(text), model);
  assert.ok(text.includes('          ["Agency",null,true],\n          ["Other",7,false]\n'));
  assert.ok(text.includes('      "overview": {\n        "rows": [\n          [\n            1,\n            2'));
  model.indicators.test.agency_rows.rows = [];
  assert.equal(serializeProcurementOversightDocument(model), `${JSON.stringify(model, null, 2)}\n`);
});

test("the headline answer is the first twelve overview forms, inside the research budget", () => {
  const result = projectProcurementOversight(MODEL);
  assert.equal(result.indicator, null);
  assert.deepEqual(result.indicators.map(({ id }) => id), [
    "purchase_order_threshold_bunching", "sub_vendor_reporting", "renewal_chains", "capital_project_overruns",
    "vendor_exclusion_overlaps", "audit_recommendation_accountability", "city_record_notice_timing",
    "solicitation_changes_and_mwbe_goals", "bid_competition", "parcel_ownership_and_city_leases",
    "vendor_registry_connections", "registration_retroactivity",
  ]);
  assert.deepEqual(result.indicators, overviews(FIRST_PAGE));
  assert.deepEqual(result.coverage, {
    state: "observed",
    indicator_count: 28,
    returned: 12,
    next_offset: 12,
    not_returned: named([...SECOND_PAGE, ...THIRD_PAGE]),
    population_basis: "full_population_receipt",
    statement: MODEL.coverage_statement,
  });
  assert.equal(result.freshness.published_on, MODEL.generated_at);
  assert.equal(result.freshness.as_of, "2026-11-17", "the oldest read, not the publish date");
  for (const indicator of result.indicators) {
    assert.equal(Object.hasOwn(indicator, "detail"), false);
    assert.equal(Object.hasOwn(indicator.evidence, "does_not_establish"), false);
    assert.ok(indicator.evidence.scope_note.length > 80, `${indicator.id} scope note`);
    assert.ok(procurementOversightHeadline(indicator).length > 40);
    assert.doesNotMatch(procurementOversightHeadline(indicator), /undefined|NaN/);
  }
  // Twelve overview forms, plus the names of the findings left out, stay inside the 56 KiB research budget.
  assert.ok(researchResponseBytes(result) < RESEARCH_STRUCTURED_MAX_BYTES);
  for (const id of PROCUREMENT_OVERSIGHT_INDICATORS) {
    const one = projectProcurementOversight(MODEL, { indicator: id });
    assert.equal(one.coverage.returned, 1);
    assert.equal(one.coverage.next_offset, null);
    assert.deepEqual(one.coverage.not_returned, []);
    assert.deepEqual(one.indicators[0], { ...MODEL.indicators[id].detail, records_read: recordsRead(id), page_url: procurementOversightPageUrl(id) });
    assert.ok(researchResponseBytes(one) < RESEARCH_STRUCTURED_MAX_BYTES, `${id} fits the research budget`);
    assert.deepEqual(one.indicators[0], projectProcurementOversightIndicator(MODEL, id));
  }
  // A read hands out copies: changing an answer never changes the committed model.
  projectProcurementOversight(MODEL).indicators[0].figures.changed = true;
  assert.equal(Object.hasOwn(MODEL.indicators[PROCUREMENT_OVERSIGHT_INDICATORS[0]].overview.figures, "changed"), false);
  assert.throws(() => projectProcurementOversight(MODEL, { indicator: "vendor_fraud" }), /indicator must be one of/);
  assert.throws(() => projectProcurementOversightIndicator(MODEL, "vendor_fraud"), /indicator must be one of/);
});

test("every finding says when each of its sources was read, in the data and in the text", () => {
  const orders = procurementOversightFromModel(MODEL, { indicator: "purchase_order_threshold_bunching" });
  assert.deepEqual(orders.freshness, { as_of: "2026-12-25", published_on: MODEL.generated_at });
  assert.deepEqual(orders.indicators[0].records_read, { "Checkbook NYC contracts": "2026-12-25", "Checkbook NYC payments": "2026-12-25" });
  const text = formatProcurementOversightText(orders);
  assert.match(text, /Records read: Checkbook NYC contracts December 25, 2026; Checkbook NYC payments December 25, 2026\./);
  assert.doesNotMatch(text, /Pinned/);
  // A source known by its edition alone says so, and an answer's date is the oldest among its own findings.
  const [first, second] = [0, 12].map((offset) => procurementOversightFromModel(MODEL, { offset }));
  assert.deepEqual([first.freshness.as_of, second.freshness.as_of], ["2026-11-17", "2026-12-04"]);
  assert.equal(first.indicators.find(({ id }) => id === "parcel_ownership_and_city_leases").records_read["Tax lots"], "MapPLUTO 25v4");
  assert.match(formatProcurementOversightText(first), /Tax lots \(MapPLUTO 25v4\)\./);
  assert.throws(() => validateProcurementOversightDocument(edited((m) => { delete m.indicators.renewal_chains.source_reads; })), /source_reads for renewal_chains is missing/);
  assert.throws(() => validateProcurementOversightDocument(edited((m) => { m.indicators.vendor_exclusion_overlaps.source_reads.read_on = "2026-12-25"; })), /does not carry its oldest date/);
});

test("the overview pages cover all findings in order and name what they leave out", async () => {
  const second = projectProcurementOversight(MODEL, { offset: 12 });
  assert.deepEqual(second.indicators, overviews(SECOND_PAGE));
  assert.equal(second.coverage.indicator_count, 28);
  assert.equal(second.coverage.returned, 12);
  assert.equal(second.coverage.next_offset, 24);
  assert.deepEqual(second.coverage.not_returned, named([...FIRST_PAGE, ...THIRD_PAGE]));

  const provider = procurementOversightProvider(async () => MODEL);
  const third = await executeProcurementOversight(provider, { offset: 24 });
  assert.deepEqual(third.indicators, overviews(THIRD_PAGE));
  assert.equal(third.coverage.next_offset, null);
  assert.deepEqual(third.coverage.not_returned, named([...FIRST_PAGE, ...SECOND_PAGE]));
  for (const indicator of THIRD_PAGE) {
    const result = await executeProcurementOversight(provider, { indicator });
    assert.deepEqual(result.indicators[0].detail, MODEL.indicators[indicator].detail.detail);
  }

  for (let offset = 0; offset < PROCUREMENT_OVERSIGHT_INDICATORS.length; offset += 1) {
    const page = await executeProcurementOversight(provider, { offset });
    assert.ok(researchResponseBytes(page) < RESEARCH_STRUCTURED_MAX_BYTES, `offset ${offset}`);
    assert.equal(page.indicators[0].id, PROCUREMENT_OVERSIGHT_INDICATORS[offset]);
    assert.equal(page.coverage.next_offset, offset + 12 < PROCUREMENT_OVERSIGHT_INDICATORS.length ? offset + 12 : null);
    assert.equal(page.indicators.length + page.coverage.not_returned.length, PROCUREMENT_OVERSIGHT_INDICATORS.length);
  }
  assert.deepEqual(await executeProcurementOversight(provider, {}), await executeProcurementOversight(provider, { offset: 0 }));
});

test("an offset that is not a place in the order is refused", async () => {
  const provider = procurementOversightProvider(async () => MODEL);
  assert.equal(PROCUREMENT_OVERSIGHT_LIMITS.maximumOffset, 27);
  assert.equal(PROCUREMENT_OVERSIGHT_LIMITS.maximumIndicators, 12);
  for (const offset of [-1, 1.5, 28, 100, NaN, Infinity, "12", "", true, []]) {
    await assert.rejects(executeProcurementOversight(provider, { offset }), /offset must be a whole number from 0 through 27/, String(offset));
  }
  for (const offset of [0, 12]) {
    await assert.rejects(executeProcurementOversight(provider, { indicator: "renewal_chains", offset }), /offset cannot be used with indicator/);
  }
  assert.throws(() => projectProcurementOversight(MODEL, { offset: 28 }), /offset must be a whole number/);
});

test("the output contract rejects an answer that hides an indicator it left out", () => {
  const good = procurementOversightFromModel(MODEL);
  for (const edit of [
    (coverage) => { coverage.next_offset = null; },
    (coverage) => { coverage.not_returned.pop(); },
    (coverage) => { coverage.not_returned.reverse(); },
    (coverage) => { coverage.not_returned[0].title = ""; },
    (coverage) => { delete coverage.not_returned; },
  ]) {
    const changed = clone(good);
    edit(changed.coverage);
    assert.throws(() => validateProcurementOversightOutput(changed, {}), /does not name the indicators left out/);
  }
  assert.throws(() => validateProcurementOversightOutput(good, { offset: 12 }), /returned the wrong indicators/);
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

  assert.deepEqual(normalizeProcurementOversightInput({ indicator: "" }), { indicator: null, offset: 0 });
  assert.deepEqual(normalizeProcurementOversightInput({ indicator: "renewal_chains" }), { indicator: "renewal_chains", offset: null });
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
  const left = text.split("\n").at(-1);
  for (const id of [...SECOND_PAGE, ...THIRD_PAGE]) assert.ok(left.includes(`${id} — ${MODEL.indicators[id].overview.title}`), id);
  assert.match(left, /Call again with offset 12 for their headline figures, or name one for its detail\.$/);
  const second = formatProcurementOversightText(procurementOversightFromModel(MODEL, { offset: 12 }));
  assert.equal(second.split("\n").filter((line) => /^\d+\. /.test(line)).length, 12);
  assert.match(second, /lobbying_and_awards; candidate/);
  for (const id of FIRST_PAGE) assert.ok(second.split("\n").at(-1).includes(`${id} — `), id);
  assert.match(second, /Call again with offset 0 and offset 24 for/);
  const third = formatProcurementOversightText(procurementOversightFromModel(MODEL, { offset: 24 }));
  assert.match(third, /Call again with offset 0 and offset 12 for/);
  assert.match(formatProcurementOversightText(procurementOversightFromModel(MODEL, { offset: 2 })), /Call again with offset 0 and offset 14 for/);
  assert.doesNotMatch(formatProcurementOversightText(procurementOversightFromModel(MODEL, { indicator: "renewal_chains" })), /Not in this answer/);
  assert.match(lines[4], /vendor_exclusion_overlaps; candidate/);
  assert.match(formatProcurementOversightText(procurementOversightFromModel(MODEL, { indicator: "sub_vendor_reporting" })), /Omit indicator for headline figures, twelve indicators at a time/);
});

test("match counts keep their published status, and no answer carries a private reference", () => {
  const registry = projectProcurementOversightIndicator(MODEL, "vendor_registry_connections");
  assert.deepEqual(registry.figures.register_links.by_status.map((row) => row.evidentiary_status), ["accepted", "candidate", "contradicted"]);
  assert.equal(registry.figures.doing_business.one_name_on_more_than_one_person.evidentiary_status, "homonym");
  const all = procurementOversightFromModel(MODEL);
  assert.equal(validateProcurementOversightOutput(all, {}), all);
  assert.equal(all.indicators.flatMap(({ source }) => source.receipts).length, 21);
  // The read model holds counts, public names and public addresses: no file path, command line or held-file name.
  assert.doesNotMatch(TEXT, /"command"|"held_files"|pinned-replay|\.jsonl|operations\/|"rss_bytes"|"file":|"summaries"/);
  assert.doesNotMatch(JSON.stringify(projectProcurementOversightIndicator(MODEL, "bid_competition")), /"tax_numbers?":\s*("|\[)/);
});
