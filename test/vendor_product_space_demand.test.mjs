import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ENRICHED_EDGE_KEYS,
  ENRICHMENT_RULE_VERSION,
  ENRICHMENT_SCHEMA,
  HONESTY_INVARIANTS,
  HURDLE_EVIDENCE_STATES,
  HURDLE_FLAGS,
  HURDLE_STATES,
  DEMAND_STATES,
  PAY_STATES,
  enrichProductSpace,
  validateDemandEnrichment,
} from "../tools/enrich_vendor_product_space.mjs";
import { SCHEMA_VERSION, canonicalJson, validateProductSpace } from "../tools/build_vendor_product_space.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));

// ---------------------------------------------------------------------------------------------
// Fixtures: a seed (037) with five candidate targets, built to exercise each rule.

const L3 = {
  "037": "Cleaning and Laundry Services",
  "064": "Prepared Meals",
  110: "General Contractor/Construction Services",
  200: "Snow Removal Services",
  300: "Office Supplies",
  341: "Construction Consulting",
};

const taxonomy = {
  categories: Object.entries(L3).map(([code, label]) => ({ code, label, level: 3, parents: ["1", "2"] })),
};

function baseEdge(target, lift, peers) {
  return {
    target_l3: target, target_label: L3[target], peers, target_firms: 50, p_target_given_seed: 0.1, lift,
    metric_kind: "revenue_size_proxy", peer_median_largest_contract: 100000, peer_firms_with_contract_value: peers,
    uplift_ratio: 1.5, uplift_pct: 50,
  };
}

function seedEntry(code, edges) {
  return {
    seed_label: L3[code], seed_firms: 40, seed_firms_unfiltered: 44, seed_median_largest_contract: 50000,
    seed_firms_with_contract_value: 30, metric_kind: "revenue_size_proxy", precision_audited: false,
    edges_surviving_filters: edges.length, edges,
  };
}

function baseDoc() {
  return {
    schema_version: SCHEMA_VERSION,
    generated_at: "2026-12-08T00:00:00.000Z",
    sources: [],
    methodology_notes: [],
    edges_by_l3: {
      "037": seedEntry("037", [
        baseEdge("110", 6, 9),
        baseEdge("341", 5, 8),
        baseEdge("200", 4, 7),
        baseEdge("300", 3, 6),
        baseEdge("064", 2.5, 5),
      ]),
      "064": seedEntry("064", [baseEdge("110", 3, 6)]),
    },
    edge_counts: { edges_published: 6, seeds_with_edges: 2 },
    method_ladders: [],
    audit_summary: { audit_version: "fixture" },
    denylist_applied: [],
  };
}

const openSolicitations = {
  schema: "cityscroll.money_open_solicitations.v1",
  generated_at: "2026-12-16T00:00:00.000Z",
  open_as_of: "2026-12-16",
  notices: [
    {
      request_id: "1", agency_name: "Design and Construction",
      selection_method_description: "Competitive Sealed Bids/Pre-Qualified List",
      main_commodity_category: { status: "matched", code: "110", level: 3 },
      participation: { state: "needs_checking" },
    },
    {
      // Title says "construction", but the notice has no L3. It must not count for 110 or 341.
      request_id: "2", agency_name: "Design and Construction", short_title: "Construction of a new building",
      selection_method_description: "Competitive Sealed Bids",
      main_commodity_category: { status: "not_published" },
      participation: { state: "no_goal_published" },
    },
    {
      request_id: "3", agency_name: "Parks and Recreation", selection_method_description: "Competitive Sealed Bids",
      main_commodity_category: { status: "matched", code: "037", level: 3 },
      participation: { state: "requirement_not_applicable" },
    },
    {
      request_id: "4", agency_name: "Mystery Board of Nowhere", selection_method_description: "Request for Proposals",
      main_commodity_category: { status: "matched", code: "300", level: 3 },
      participation: { state: "needs_checking" },
    },
  ],
};

const discovery = (requests) => ({
  schema: "cityscroll.passport_discovery.v1",
  as_of: "2026-12-19T20:00:00.000Z",
  source: { system: "passport_public_rfx", ingested_at: "2026-12-19T18:00:00.000Z" },
  coverage: { status: "complete" },
  requests,
});

const passportOpen = discovery([
  // Case and spacing differ from the official label; the exact normalized match still counts it.
  { id: "rfx:A", epin: "85027Y0100", agency: "DEPARTMENT OF DESIGN AND CONSTRUCTION",
    category: "general contractor/construction  services", method: "Competitive Sealed Bid" },
  // "Construction" is a substring of two L3 labels and matches neither.
  { id: "rfx:B", epin: "85027Y0101", agency: "DEPARTMENT OF DESIGN AND CONSTRUCTION", category: "Construction", method: "RFI" },
]);

const passportPlanned = discovery([
  { id: "rfx:P1", epin: "82727Y0001", agency: "DEPARTMENT OF SANITATION", category: "Snow Removal Services", method: "RFI (M/WBE)" },
  // FY26 EPIN: planned, but not FY2027 demand.
  { id: "rfx:P2", epin: "82726Y0002", agency: "DEPARTMENT OF SANITATION", category: "Prepared Meals", method: "RFI (M/WBE)" },
]);

const hierarchy = {
  schema: "cityscroll.agency_demand_hierarchy.v1",
  rule_version: "agency-demand-hierarchy-v1",
  generated_at: "2026-12-19T12:00:00.000Z",
  sources: { pay_speed: { path: "site/data/analytics_first_payment_timing.json", state: "available", payment_years: { fiscal_years: [2026] } } },
  totals: { planned_fy27: { total: 30, ll63: 20, ll1_mwbe: 10 } },
  agencies: [
    { agency_id: "design-and-construction", name: "Design and Construction",
      aliases: ["DDC", "DEPARTMENT OF DESIGN AND CONSTRUCTION", "Design and Construction"],
      pay_median_days: 90, pay_state: "measured", pay_n: 100, planned_fy27: { total: 20, ll63: 15, ll1_mwbe: 5 } },
    { agency_id: "parks-and-recreation", name: "Parks and Recreation", aliases: ["Parks and Recreation"],
      pay_median_days: null, pay_state: "unavailable", pay_n: null, planned_fy27: { total: 0, ll63: 0, ll1_mwbe: 0 } },
    { agency_id: "sanitation", name: "Sanitation", aliases: ["DEPARTMENT OF SANITATION", "Sanitation"],
      pay_median_days: null, pay_state: "too_few_contracts", pay_n: 3, planned_fy27: { total: 10, ll63: 5, ll1_mwbe: 5 } },
  ],
};

const procurementDocuments = {
  schema: "cityscroll.procurement_document_read_model.v1",
  generated_at: "2026-12-10T00:00:00.000Z",
  subject_digests: {
    "notice:1": { bid_bond: "required", prevailing_wage: true, cgl_per_occurrence: "$2,000,000", mwbe_goal_pct: null, mwbe_schedule_b: false },
    "notice:3": { bid_bond: "not_applicable", prevailing_wage: false, cgl_per_occurrence: "$1,000,000.00", mwbe_goal_pct: null, mwbe_schedule_b: false },
  },
};

const inputs = (overrides = {}) => ({
  doc: baseDoc(), taxonomy, openSolicitations, passportOpen, passportPlanned, hierarchy, procurementDocuments, ...overrides,
});

const edgeOf = (doc, seed, target) => doc.edges_by_l3[seed].edges.find((edge) => edge.target_l3 === target);
const prunedOf = (doc, seed, target) => doc.edges_by_l3[seed].zero_demand_edges.find((edge) => edge.target_l3 === target);

// ---------------------------------------------------------------------------------------------

test("demand counts use exact L3 joins, never title or label substrings", () => {
  const doc = enrichProductSpace(inputs());
  const toGc = edgeOf(doc, "037", "110");
  assert.equal(toGc.open_cr_count, 1, "only the notice whose L3 joined counts; the 'construction' title does not");
  assert.equal(toGc.open_pp_count, 1, "the case/spacing variant of the exact label counts; bare 'Construction' does not");
  assert.equal(toGc.open_total, 2);
  assert.equal(toGc.fy27_planned_count, 0);
  assert.equal(toGc.demand_state, "measured");
  // Construction Consulting shares the word "construction" but has no exact-L3 demand.
  assert.equal(edgeOf(doc, "037", "341"), undefined);
  assert.equal(prunedOf(doc, "037", "341").target_l3, "341");
  assert.deepEqual(doc.demand_enrichment.sources.open_passport.unmatched_labels, ["Construction"]);
  assert.equal(doc.demand_enrichment.sources.open_city_record.notices_without_l3, 1);
  assert.equal(doc.demand_by_l3["110"].open_total, 2);
});

test("FY2027 planned demand counts planned RFx by EPIN fiscal year and exact L3", () => {
  const doc = enrichProductSpace(inputs());
  const snow = edgeOf(doc, "037", "200");
  assert.equal(snow.open_total, 0);
  assert.equal(snow.fy27_planned_count, 1, "a planned-only edge is demand-backed and kept");
  assert.equal(snow.fy27_planned_ll63, null, "MOCS plans carry no commodity code, so the L3 split is unknown");
  assert.equal(snow.fy27_planned_ll1_mwbe, null);
  const planned = doc.demand_enrichment.sources.planned_passport;
  assert.equal(planned.requests_fy27, 1);
  assert.equal(planned.requests_other_or_unparsed_fy, 1);
  assert.equal(doc.demand_enrichment.sources.mocs_fy27_plans.state, "not_joinable_by_l3");
  assert.deepEqual(doc.demand_by_l3["200"].top_buying_agencies[0].agency_planned_fy27, { total: 10, ll63: 5, ll1_mwbe: 5 });
});

test("edges with zero open and zero FY2027 planned demand are pruned and counted", () => {
  const doc = enrichProductSpace(inputs());
  const kept = doc.edges_by_l3["037"].edges.map((edge) => edge.target_l3);
  assert.deepEqual(kept, ["110", "200", "300"]);
  assert.deepEqual(doc.edges_by_l3["037"].zero_demand_edges.map((edge) => edge.target_l3), ["341", "064"]);
  assert.equal(doc.edges_by_l3["037"].edges_pruned_zero_demand, 2);
  assert.equal(doc.audit_summary.dropped_zero_demand_count, 2);
  assert.equal(doc.demand_enrichment.counts.dropped_zero_demand_count, 2);
  assert.equal(doc.edge_counts.edges_published, 4);
  assert.equal(doc.edge_counts.edges_before_demand_prune, 6);
  for (const edge of doc.edges_by_l3["037"].zero_demand_edges) {
    for (const key of ENRICHED_EDGE_KEYS) assert.equal(Object.hasOwn(edge, key), false, `pruned edge keeps base fields only (${key})`);
  }
});

test("an unavailable PASSPort lane is null, never zero, and never prunes", () => {
  const doc = enrichProductSpace(inputs({ passportOpen: null, passportPlanned: null }));
  assert.equal(doc.audit_summary.dropped_zero_demand_count, 0);
  assert.equal(doc.edges_by_l3["037"].edges.length, 5);
  const consulting = edgeOf(doc, "037", "341");
  assert.equal(consulting.open_cr_count, 0);
  assert.equal(consulting.open_pp_count, null);
  assert.equal(consulting.open_total, null);
  assert.equal(consulting.fy27_planned_count, null);
  assert.equal(consulting.demand_state, "partial");
  assert.equal(doc.demand_enrichment.sources.open_passport.state, "unavailable");
  assert.deepEqual(validateDemandEnrichment(doc), []);
});

test("missing pay speed and missing packet evidence serialize as null and unknown", () => {
  const doc = enrichProductSpace(inputs());
  const office = edgeOf(doc, "037", "300");
  assert.deepEqual(office.top_buying_agencies, [], "an unresolvable agency label is not guessed");
  assert.equal(office.pay_state, "unknown");
  assert.equal(office.pay_median_days, null);
  assert.equal(office.pay_n, null);
  assert.equal(office.pay_agency_id, null);
  assert.equal(office.pay_basis, null);
  assert.deepEqual(doc.demand_enrichment.sources.agency_normalization.unresolved_labels, ["Mystery Board of Nowhere"]);

  const snow = edgeOf(doc, "037", "200");
  assert.equal(snow.pay_state, "too_few_contracts");
  assert.equal(snow.pay_median_days, null, "no median is interpolated for a thin agency");
  assert.equal(snow.pay_n, 3);
  for (const flag of ["bid_bond", "prevailing_wage", "mwbe_subcontracting_goal", "cgl_per_occurrence_step_up"]) {
    assert.equal(snow.hurdles[flag], "unknown", `${flag} without packet evidence is unknown, not absent`);
  }
  assert.equal(snow.hurdles.pql_required, "not_required", "a stated non-PQL method is measured evidence");
  assert.equal(snow.hurdle_evidence, "partial");

  const toGc = edgeOf(doc, "037", "110");
  assert.equal(toGc.pay_state, "measured");
  assert.equal(toGc.pay_median_days, 90);
  assert.equal(toGc.pay_agency_id, "design-and-construction");
  assert.deepEqual(toGc.top_buying_agencies, [{ agency_id: "design-and-construction", name: "Design and Construction" }]);
});

test("incremental hurdles flag barriers present for the target and ruled out for the seed", () => {
  const doc = enrichProductSpace(inputs());
  const toGc = edgeOf(doc, "037", "110");
  assert.equal(toGc.hurdles.bid_bond, "added");
  assert.equal(toGc.hurdles.prevailing_wage, "added");
  assert.equal(toGc.hurdles.pql_required, "added");
  assert.equal(toGc.hurdles.cgl_per_occurrence_step_up, "added", "$2,000,000 target over a $1,000,000.00 seed limit");
  assert.equal(toGc.hurdles.mwbe_subcontracting_goal, "unknown");
  assert.deepEqual(toGc.added_hurdles, ["bid_bond", "cgl_per_occurrence_step_up", "pql_required", "prevailing_wage"]);

  // Seed 064 has no evidence of its own: target barriers stay visible but are never called added.
  const fromMeals = edgeOf(doc, "064", "110");
  assert.equal(fromMeals.hurdles.bid_bond, "present_seed_unknown");
  assert.equal(fromMeals.hurdles.prevailing_wage, "present_seed_unknown");
  assert.equal(fromMeals.hurdles.pql_required, "present_seed_unknown");
  assert.deepEqual(fromMeals.added_hurdles, []);

  const profile = doc.demand_by_l3["110"].hurdle_profile;
  assert.deepEqual(profile.bid_bond, { state: "present", evidence_n: 1, present_n: 1 });
  assert.equal(profile.cgl_per_occurrence.max_amount, 2000000);
});

test("re-enrichment restores pruned edges, is idempotent, and revives an edge when demand appears", () => {
  const once = enrichProductSpace(inputs());
  const twice = enrichProductSpace(inputs({ doc: once }));
  assert.equal(canonicalJson(twice), canonicalJson(once));

  const laterPlanned = discovery([
    ...passportPlanned.requests,
    { id: "rfx:P3", epin: "82727Y0003", agency: "DEPARTMENT OF SANITATION", category: "Prepared Meals", method: "RFI (M/WBE)" },
  ]);
  const revived = enrichProductSpace(inputs({ doc: once, passportPlanned: laterPlanned }));
  assert.equal(edgeOf(revived, "037", "064").fy27_planned_count, 1);
  assert.equal(revived.audit_summary.dropped_zero_demand_count, 1);
});

test("validation rejects a published zero-demand edge and a guessed pay median", () => {
  const doc = enrichProductSpace(inputs());
  assert.deepEqual(validateDemandEnrichment(doc), []);
  const tampered = structuredClone(doc);
  const snow = tampered.edges_by_l3["037"].edges.find((edge) => edge.target_l3 === "200");
  snow.fy27_planned_count = 0;
  snow.pay_median_days = 120;
  const findings = validateDemandEnrichment(tampered);
  assert.ok(findings.some((finding) => finding.includes("037->200: zero-demand edge published")));
  assert.ok(findings.some((finding) => finding.includes("037->200: pay_median_days without a measured pay_state")));
});

// ---------------------------------------------------------------------------------------------
// Synthetic enriched fixture and its source-contract registration.

test("source_contracts.json registers the enriched edge schema and honesty invariants", () => {
  const registry = readJson("site/data/source_contracts.json");
  const sbs = registry.contracts.find((contract) => contract.id === "sbs-certified-business-list");
  const entry = sbs.derived_artifacts.find((item) => item.path === "site/data/vendor_product_space.json");
  assert.equal(entry.enrichment_schema, ENRICHMENT_SCHEMA);
  assert.equal(entry.enrichment_rule_version, ENRICHMENT_RULE_VERSION);
  assert.deepEqual(entry.edge_fields, [...ENRICHED_EDGE_KEYS]);
  assert.deepEqual(entry.hurdle_flags, [...HURDLE_FLAGS]);
  assert.deepEqual(entry.hurdle_states, [...HURDLE_STATES]);
  assert.deepEqual(entry.pay_states, [...PAY_STATES]);
  assert.deepEqual(entry.demand_states, [...DEMAND_STATES]);
  assert.deepEqual(entry.hurdle_evidence_states, [...HURDLE_EVIDENCE_STATES]);
  assert.deepEqual(entry.honesty_invariants, [...HONESTY_INVARIANTS]);
  for (const id of ["city-record", "passport-public-rfx"]) {
    const contract = registry.contracts.find((item) => item.id === id);
    assert.ok(contract.code_references.some((ref) => ref.path === "tools/enrich_vendor_product_space.mjs"), id);
  }
  for (const id of ["mocs-ll63-plans", "mocs-ll1-plans"]) {
    const contract = registry.contracts.find((item) => item.id === id);
    assert.ok(contract, `${id} remains registered`);
  }
});

test("an enriched product-space fixture validates against the registered schema", () => {
  const sampleInputs = readJson("test/fixtures/vendor_product_space/sample_inputs.json");
  const base = {
    ...baseDoc(),
    sources: [
      { source_contract_id: "sbs-certified-business-list", dataset_id: "ci93-uc8s" },
      { source_contract_id: "checkbook-contracts" },
    ],
  };
  const doc = enrichProductSpace({ doc: base, taxonomy, ...sampleInputs });
  const text = `${canonicalJson(doc)}\n`;
  assert.equal(text, `${canonicalJson(JSON.parse(text))}\n`);
  assert.deepEqual(validateProductSpace(doc), []);
  assert.deepEqual(validateDemandEnrichment(doc), []);
  const entry = readJson("site/data/source_contracts.json").contracts
    .find((contract) => contract.id === "sbs-certified-business-list").derived_artifacts[0];
  assert.equal(doc.demand_enrichment.schema, entry.enrichment_schema);
  let kept = 0;
  let pruned = 0;
  for (const [seed, seedEntryDoc] of Object.entries(doc.edges_by_l3)) {
    pruned += seedEntryDoc.zero_demand_edges.length;
    for (const edge of seedEntryDoc.edges) {
      kept += 1;
      for (const key of entry.edge_fields) assert.ok(Object.hasOwn(edge, key), `${seed}->${edge.target_l3} lacks ${key}`);
      assert.ok(!(edge.open_total === 0 && edge.fy27_planned_count === 0), `${seed}->${edge.target_l3} is a dead end`);
      assert.ok(entry.pay_states.includes(edge.pay_state));
      if (edge.pay_state !== "measured") assert.equal(edge.pay_median_days, null);
      for (const flag of entry.hurdle_flags) assert.ok(entry.hurdle_states.includes(edge.hurdles[flag]));
      const detail = doc.demand_by_l3[edge.target_l3];
      assert.equal(detail.open_cr_count, edge.open_cr_count);
      assert.equal(detail.fy27_planned_count, edge.fy27_planned_count);
    }
  }
  assert.equal(doc.audit_summary.dropped_zero_demand_count, pruned);
  assert.equal(doc.edge_counts.edges_published, kept);
  assert.ok(kept > 0, "a demand-backed population survives");
  assert.doesNotMatch(text, /margin"\s*:/i);
});
