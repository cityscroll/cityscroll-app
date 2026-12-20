import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import test from "node:test";

import * as capability from "../capabilities/facility_history.mjs";
import * as identifierSupport from "../site/search_identifier_support.mjs";
import { EMMONS_ANCHORS, buildEmmonsShelterMonitorPack } from "../site/emmons_shelter_monitor_pack.mjs";
import { buildProcurementSearchDocuments } from "../site/procurement_search_producer.mjs";
import { keywordTextMatches, resolveKeywordQuery } from "../site/keyword_matcher.mjs";

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/facility-history/${name}`, import.meta.url), "utf8"));
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const legacy = fixture("legacy-failure.json");
const childcare = fixture("childcare-lease.json");
const shelter = fixture("emmons-shelter.json");
const ambiguous = fixture("ambiguous-parcel.json");
const procurementFixture = fixture("procurement-k902.json");

const EDGE_FIELDS = [
  "id_namespace", "source_identifier", "effective_interval", "role",
  "source_url", "page", "observed_date", "relationship_evidence",
];

/** Records joined to each facility, excluding the facility's own site records. */
function joinedRecords(history) {
  return Object.fromEntries(history.facilities.map((facility) => [
    facility.facility_ref,
    [...new Set(facility.edges.filter((edge) => edge.relationship_evidence.method !== "site_record").map((edge) => edge.record_id))].sort(),
  ]));
}

function unjoinedReasons(history) {
  return Object.fromEntries(history.unjoined.map((item) => [item.record_id, item.reason]));
}

function assertReplay(spec) {
  const history = capability.buildFacilityHistories(spec);
  assert.equal(history.schema, "cityscroll.facility_history.v1");
  assert.equal(history.input_revision, spec.input_revision);
  assert.deepEqual(history.facilities.map((facility) => facility.facility_ref), spec.expected.facility_refs);
  assert.deepEqual(joinedRecords(history), spec.expected.joined);
  assert.deepEqual(unjoinedReasons(history), spec.expected.unjoined);
  for (const facility of history.facilities) {
    for (const edge of facility.edges) {
      for (const field of EDGE_FIELDS) assert.ok(field in edge, `${facility.facility_ref} ${edge.record_id} lacks ${field}`);
      assert.ok(capability.FACILITY_ID_NAMESPACES.includes(edge.id_namespace));
      assert.ok(capability.FACILITY_EDGE_ROLES.includes(edge.role));
      assert.match(edge.source_url, /^https:\/\//);
      assert.match(edge.observed_date, /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(edge.status, "accepted");
    }
  }
  return history;
}

function procurementModel(facilityHistory) {
  const object = { ...procurementFixture.object, ...(facilityHistory === undefined ? {} : { facility_history: facilityHistory }) };
  return {
    schema: "cityscroll.shared_procurement_read_model.v1",
    generated_at: "2026-09-10T00:00:00.000Z",
    rows: [object],
    observations: procurementFixture.observations,
    sources: {},
  };
}

const produce = (facilityHistory) => buildProcurementSearchDocuments(procurementModel(facilityHistory)).documents[0];

test("A3 old failure: one provider's parcels collapsed into one site history and the shelter builder admitted one facility", () => {
  // Recorded from the pre-change modules at the captured revision.
  assert.equal(legacy.observed.site_history_for_parcel_ids.href, "/parcels/3023670001/");
  assert.deepEqual(legacy.observed.site_history_for_parcel_ids.parcel_ids, legacy.input.provider_parcel_ids);
  assert.equal(legacy.observed.shelter_builder_with_second_facility_anchors, "Emmons anchor mismatch: address");

  // The parcel-only reader still behaves the same (compatibility) ...
  assert.deepEqual(identifierSupport.siteHistoryForParcelIds(legacy.input.provider_parcel_ids), legacy.observed.site_history_for_parcel_ids);
  assert.throws(() => buildEmmonsShelterMonitorPack({ anchors: legacy.input.second_facility_anchors }), /Emmons anchor mismatch: address/);

  // ... while the facility history separates the same provider into two sites.
  const history = capability.buildFacilityHistories(childcare);
  assert.equal(history.facilities.length, 2);
  assert.deepEqual(history.parcels.map((parcel) => [parcel.bbl, parcel.facility_refs]), [
    ["3023670001", ["doe_site_id:K901"]],
    ["3023800010", ["doe_site_id:K902"]],
  ]);
});

test("A1 childcare replay: two DOE site IDs stay separate and the proposed lease lands on the supported property only", () => {
  const history = assertReplay(childcare);
  const [k901, k902] = history.facilities;
  assert.equal(k901.source_identifier, "K901");
  assert.equal(k902.source_identifier, "K902");
  // "K 901" in the second site record normalizes to the same exact DOE value.
  assert.equal(k901.edges.filter((edge) => edge.role === "site").length, 2);

  const lease = k902.edges.find((edge) => edge.role === "proposed_lease");
  assert.equal(lease.id_namespace, "cpc_key");
  assert.equal(lease.source_identifier, "N270101PXK");
  assert.equal(lease.page, 2);
  assert.equal(lease.observed_date, "2026-09-12");
  assert.deepEqual(lease.effective_interval, { start: "2027-01-01", end: "2041-12-31" });
  assert.deepEqual(lease.relationship_evidence, {
    method: "exact_address_and_parcel",
    matched_keys: ["address:250 WYTHE AVENUE BROOKLYN", "bbl:3023800010"],
  });
  assert.equal(k901.edges.some((edge) => edge.role === "proposed_lease"), false);

  // The CPC key resolves to exactly one facility; each DOE contract to its own site.
  assert.deepEqual(capability.facilityLinksForSourceIdentifier(history, "cpc_key", "N 270101 PXK").map((link) => link.facility_ref), ["doe_site_id:K902"]);
  assert.deepEqual(capability.facilityLinksForSourceIdentifier(history, "procurement_id", "procurement:contract:CTFIXTURE0901").map((link) => link.facility_ref), ["doe_site_id:K901"]);
  assert.deepEqual(capability.facilityLinksForSourceIdentifier(history, "procurement_id", "procurement:contract:CTFIXTURE0902").map((link) => link.facility_ref), ["doe_site_id:K902"]);

  // Operator history navigates to both sites; no amount travels with it.
  assert.deepEqual(history.operators, [{
    operator: "FIXTURE EARLY LEARNING INC",
    facility_refs: ["doe_site_id:K901", "doe_site_id:K902"],
    operator_scoped_record_ids: ["operator-payment-fy26"],
  }]);
});

test("A1 independent shelter fixture: 3218 Emmons replays through the same operation and 3206 Emmons stays separate", () => {
  const history = assertReplay(shelter);
  const [site] = history.facilities;
  const address = site.edges.find((edge) => edge.role === "address");
  const parcel = site.edges.find((edge) => edge.role === "parcel");
  const procurement = site.edges.find((edge) => edge.role === "procurement");
  // The fixture agrees with the reviewed anchors without the builder encoding them.
  assert.equal(address.source_identifier, EMMONS_ANCHORS.address.toUpperCase());
  assert.equal(parcel.source_identifier, EMMONS_ANCHORS.bbl);
  assert.equal(procurement.source_identifier, EMMONS_ANCHORS.procurement_ref);
  assert.ok(site.edges.some((edge) => edge.role === "operator" && edge.source_identifier === EMMONS_ANCHORS.vendor));

  const serialized = JSON.stringify(site);
  assert.doesNotMatch(serialized, /3206/);
  assert.doesNotMatch(serialized, /CTFIXTURE320/);
  assert.equal(unjoinedReasons(history)["emmons-3206-with-parcel"], "no_exact_facility");
});

test("A2 boundary: no service amount or operator-wide payment joins a building, a parcel can hold several facilities, conflicts stay unjoined", () => {
  for (const spec of [childcare, shelter, ambiguous]) {
    const history = capability.buildFacilityHistories(spec);
    for (const facility of history.facilities) {
      assert.equal(facility.edges.some((edge) => edge.role === "payment" || edge.role === "service_amount"), false, facility.facility_ref);
      assert.doesNotMatch(JSON.stringify(facility), /amount/);
    }
  }
  const history = capability.buildFacilityHistories(childcare);
  const reasons = unjoinedReasons(history);
  assert.equal(reasons["operator-payment-fy26"], "operator_wide_amount");
  assert.equal(reasons["service-amount-by-name"], "name_only");
  assert.equal(reasons["contract-conflict"], "conflicting_evidence");

  // An exact site key on a payment is the only way an amount row joins a building.
  const keyed = capability.buildFacilityHistories({
    records: [...childcare.records, {
      record_id: "site-keyed-payment", role: "payment", amount_scope: "operator",
      keys: [{ namespace: "doe_site_id", value: "K902" }],
      effective_interval: { start: "2025-07-01", end: "2026-06-30" },
      source_url: "https://www.example.org/fixture/payments/K902", page: null, observed_date: "2026-09-10",
    }],
  });
  assert.deepEqual(joinedRecords(keyed)["doe_site_id:K902"], ["contract-K902", "cpc-lease-N270101PXK", "site-keyed-payment"]);

  // A name alone joins nothing, even when it names the operator of every site.
  const named = capability.buildFacilityHistories({
    records: [...childcare.records, {
      record_id: "named-service", role: "service_amount", keys: [{ namespace: "operator", value: "Fixture Early Learning Inc" }],
      effective_interval: { start: "2025-07-01", end: null },
      source_url: "https://www.example.org/fixture/payments/named", page: null, observed_date: "2026-09-10",
    }],
  });
  assert.equal(unjoinedReasons(named)["named-service"], "name_only");
});

test("A3 empty, ambiguous and changed-address cases", () => {
  const empty = capability.buildFacilityHistories({ records: [] });
  assert.deepEqual(empty.facilities, []);
  assert.deepEqual(empty.parcels, []);
  assert.deepEqual(empty.operators, []);
  assert.deepEqual(empty.counts, { records: 0, facilities: 0, accepted_edges: 0, unjoined: 0, unjoined_by_reason: {} });
  assert.deepEqual(capability.buildFacilityHistories().facilities, []);

  const shared = assertReplay(ambiguous);
  assert.deepEqual(shared.parcels, [{ bbl: "3018790001", href: "/parcels/3018790001/", facility_refs: ["doe_site_id:K950", "doe_site_id:K951"] }]);
  assert.deepEqual(shared.unjoined.find((item) => item.record_id === "lease-hall-street").candidates, ["doe_site_id:K950", "doe_site_id:K951"]);

  // Changed address: the old address joins only while it was in effect.
  const history = capability.buildFacilityHistories(childcare);
  const k901 = history.facilities[0];
  assert.deepEqual(
    k901.edges.filter((edge) => edge.role === "address").map((edge) => [edge.source_identifier, edge.effective_interval]),
    [["100 KENT AVENUE BROOKLYN", { start: "2019-09-01", end: "2022-06-30" }], ["120 KENT AVENUE BROOKLYN", { start: "2022-07-01", end: null }]],
  );
  assert.equal(k901.edges.find((edge) => edge.record_id === "contract-old-address").relationship_evidence.method, "exact_address_and_parcel");
  assert.equal(unjoinedReasons(history)["contract-stale-address"], "no_exact_facility");

  // Malformed input is reported, not silently joined.
  const invalid = capability.buildFacilityHistories({ records: [{ record_id: "bad", role: "procurement", keys: [], source_url: "http://example.invalid", observed_date: "2026-09-10" }] });
  assert.deepEqual(invalid.unjoined[0].problems, ["source_url", "page"]);
});

test("A3 migration: both entry points return the same results, imports point one way, and the logic exists once", () => {
  const inputs = [[], ["3088150590"], ["3088150590.0", "3023670001", "3088150590", "bad", null], "3023800010"];
  for (const input of inputs) {
    assert.deepEqual(identifierSupport.siteHistoryForParcelIds(input), capability.siteHistoryForParcelIds(input));
  }
  assert.equal(identifierSupport.siteHistoryForParcelIds, capability.siteHistoryForParcelIds);
  assert.deepEqual(capability.siteHistoryForRecord({ parcel_ids: ["3023800010"] }), capability.siteHistoryForParcelIds(["3023800010"]));

  const capabilitySource = source("capabilities/facility_history.mjs");
  assert.doesNotMatch(capabilitySource, /from\s+["']\.\.\/site\//);
  assert.doesNotMatch(capabilitySource, /\bfetch\s*\(/);
  const siteSource = source("site/search_identifier_support.mjs");
  assert.match(siteSource, /export \{ siteHistoryForParcelIds \} from "\.\.\/capabilities\/facility_history\.mjs"/);
  assert.doesNotMatch(siteSource, /accepted_exact_parcel_membership/);
  const producerSource = source("site/procurement_search_producer.mjs");
  assert.match(producerSource, /from "\.\.\/capabilities\/facility_history\.mjs"/);
  assert.doesNotMatch(producerSource, /accepted_facility_history_edge|accepted_exact_parcel_membership/);
});

test("A1/A2 deployed search pathway: only accepted facility edges drive retrieval and native links", () => {
  const history = capability.buildFacilityHistories(childcare);
  const links = capability.facilityLinksForSourceIdentifier(history, "procurement_id", procurementFixture.object.procurement_id);
  const candidate = { facility_ref: "doe_site_id:K999", id_namespace: "doe_site_id", source_identifier: "K999", status: "candidate", relationship_evidence: { method: "exact_source_identifier" } };
  const nameOnly = { facility_ref: "doe_site_id:K998", id_namespace: "doe_site_id", source_identifier: "K998", status: "accepted", relationship_evidence: { method: "name_only" } };
  const document = produce([...links, candidate, nameOnly]);

  assert.deepEqual(document.provenance.site_history, {
    parcel_ids: ["3023800010"],
    href: "/parcels/3023800010/",
    relation: "accepted_exact_parcel_membership",
    facility_refs: ["doe_site_id:K902"],
    facility_relation: "accepted_facility_history_edge",
  });
  assert.ok(document.provenance.identifier_values.includes("K902"));
  assert.equal(keywordTextMatches(document.search_text, resolveKeywordQuery("K902")), true);
  assert.equal(keywordTextMatches(document.search_text, resolveKeywordQuery("K999")), false);
  assert.equal(keywordTextMatches(document.search_text, resolveKeywordQuery("K998")), false);
  assert.equal(keywordTextMatches(document.search_text, resolveKeywordQuery("K901")), false);
  assert.equal(document.object_ref, procurementFixture.object.procurement_id, "the facility link never renames the procurement");

  // Old readers: no facility history gives the exact previous document.
  const baseline = produce(undefined);
  assert.deepEqual(produce([]), baseline);
  assert.deepEqual(produce([candidate, nameOnly]), baseline);
  assert.deepEqual(baseline.provenance.site_history, {
    parcel_ids: ["3023800010"], href: "/parcels/3023800010/", relation: "accepted_exact_parcel_membership",
  });
  assert.equal("facility_refs" in baseline.provenance.site_history, false);
});

test("A4 search stays in memory with no extra round trip and a bounded p95 on identical queries", () => {
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = () => { fetches += 1; throw new Error("facility history must not fetch"); };
  try {
    const links = capability.facilityLinksForSourceIdentifier(
      capability.buildFacilityHistories(childcare), "procurement_id", procurementFixture.object.procurement_id,
    );
    const samples = { history: [], baseline_document: [], linked_document: [] };
    const query = resolveKeywordQuery("K902");
    for (let index = 0; index < 400; index += 1) {
      let started = performance.now();
      capability.buildFacilityHistories(childcare);
      samples.history.push(performance.now() - started);
      started = performance.now();
      keywordTextMatches(produce(undefined).search_text, query);
      samples.baseline_document.push(performance.now() - started);
      started = performance.now();
      keywordTextMatches(produce(links).search_text, query);
      samples.linked_document.push(performance.now() - started);
    }
    const p95 = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length * 0.95)];
    for (const [name, values] of Object.entries(samples)) {
      assert.ok(p95(values) < 10, `${name} p95 ${p95(values).toFixed(3)}ms exceeds 10ms`);
    }
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
