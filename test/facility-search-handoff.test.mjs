import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import * as capability from "../capabilities/facility_search.mjs";
import { buildFacilityHistories, FACILITY_HISTORY_SCHEMA } from "../capabilities/facility_history.mjs";
import {
  buildParcelSearchDocuments,
  projectParcelSearchDocument,
} from "../site/parcel_search_producer.mjs";
import {
  buildLandSearchDocuments,
  projectLandSearchDocument,
} from "../site/land_search_producer.mjs";
import {
  keywordTextMatches,
  matchKeywordDocument,
  resolveKeywordQuery,
  searchKeywordDocuments,
} from "../site/keyword_matcher.mjs";
import { searchKeywordFamilyFromD1 } from "../worker/src/lib/search_read_model.mjs";
import { loadDefaultKeywordMatcherWasm } from "../worker/src/lib/keyword_matcher_wasm.mjs";

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/facility-search-handoff/${name}`, import.meta.url), "utf8"));
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const admitted = fixture("admitted-sample.json");
const native = fixture("native-corpus.json");
const rejected = fixture("rejected-cases.json");
const legacy = fixture("legacy-failure.json");
const QUERIES = ["KBVC", "384 South 4th Street", "3024510008", "C 160133 PQK"];
const KBVC_REFS = ["bbl:3024510008", "land_use_project:FIXTURE-160133"];
const MIGRATIONS = ["0001_notices.sql", "0016_notice_fts.sql", "0025_search_and_ocp_read_models.sql"];

function parcelCorpus(facilitySearch = null) {
  return buildParcelSearchDocuments(native.parcel_cross_domain, {
    residentSnapshot: native.property_resident_snapshot,
    ...(facilitySearch ? { facilitySearch } : {}),
  });
}

function landCorpus(facilitySearch = null) {
  const artifact = facilitySearch
    ? { ...native.land_artifact, facility_search: facilitySearch }
    : native.land_artifact;
  return buildLandSearchDocuments(artifact);
}

function corpusDocuments(facilitySearch = null) {
  return [...parcelCorpus(facilitySearch).documents, ...landCorpus(facilitySearch).documents];
}

function joinedRecords(history) {
  return Object.fromEntries(history.facilities.map((facility) => [
    facility.facility_ref,
    [...new Set(facility.edges
      .filter((edge) => edge.relationship_evidence.method !== "site_record")
      .map((edge) => edge.record_id))].sort(),
  ]));
}

function jsMatches(documents, query) {
  return searchKeywordDocuments(documents, resolveKeywordQuery(query), { limit: 100 });
}

function sortedRefs(matches) {
  return matches.map((match) => match.object_ref).sort();
}

function buildDatabase(documents) {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of MIGRATIONS) {
    sqlite.exec(readFileSync(new URL(`../worker/migrations/${migration}`, import.meta.url), "utf8"));
  }
  const families = {
    parcels: documents.filter((document) => document.domain === "property"),
    land: documents.filter((document) => document.domain === "zoning"),
  };
  const insertFamily = sqlite.prepare("INSERT INTO keyword_search_families VALUES (?, ?, ?, ?, ?, ?)");
  const insertDocument = sqlite.prepare("INSERT INTO keyword_search_documents VALUES (?, ?, ?, ?, ?, ?, ?)");
  const insertFts = sqlite.prepare("INSERT INTO keyword_search_fts VALUES (?, ?, ?)");
  for (const [family, rows] of Object.entries(families)) {
    insertFamily.run(family, "CityScroll facility search fixture", "2026-12-20T00:00:00.000Z", rows.length, rows.length, "[]");
    rows.forEach((document, ordinal) => {
      const documentId = `${family}:${document.object_ref}`;
      const searchText = [document.title, document.summary, document.search_text].filter(Boolean).join(" ");
      insertDocument.run(
        documentId,
        family,
        ordinal,
        document.object_ref,
        JSON.stringify(document.source_observation_refs),
        JSON.stringify(document),
        searchText,
      );
      insertFts.run(documentId, family, searchText);
    });
  }
  const db = {
    prepared: 0,
    prepare(sql) {
      db.prepared += 1;
      const statement = sqlite.prepare(sql);
      let args = [];
      const wrapper = {
        bind(...values) { args = values; return wrapper; },
        async all() { return { results: statement.all(...args) }; },
        async first() { return statement.get(...args) ?? null; },
      };
      return wrapper;
    },
  };
  return { sqlite, db, families };
}

async function d1Refs(database, family, query) {
  const result = await searchKeywordFamilyFromD1(database.db, family, resolveKeywordQuery(query), { limit: 100 });
  return result.matches.map((match) => match.object_ref).sort();
}

test("A3 old failure: pre-change producers ignored facility edges and the live probe found zero", () => {
  const baseline = corpusDocuments();
  assert.equal(parcelCorpus().documents.length, legacy.observed.parcel_documents);
  assert.equal(landCorpus().documents.length, legacy.observed.land_documents);
  for (const query of QUERIES) {
    assert.deepEqual(sortedRefs(jsMatches(baseline, query)), legacy.observed.combined_matches[query], query);
  }
  assert.deepEqual(sortedRefs(jsMatches(baseline, "KBVC")), []);
  assert.deepEqual(sortedRefs(jsMatches(baseline, "384 South 4th Street")), []);
  assert.equal(legacy.live_production_probe.observed_at, "2026-12-20T08:26:51Z");
  for (const query of [...QUERIES, "KBME"]) {
    assert.deepEqual(legacy.live_production_probe.queries[query], { result_count: 0, object_refs: [] }, query);
  }
});

test("A3 admitted sample: exact dated edges keep KBVC and KBME separate and exclude operator links", () => {
  const history = buildFacilityHistories(admitted);
  assert.deepEqual(history.facilities.map((facility) => facility.facility_ref), [...admitted.expected.facility_refs].sort());
  assert.deepEqual(joinedRecords(history), admitted.expected.joined);
  assert.deepEqual(history.unjoined, []);

  const projection = capability.buildFacilitySearchProjection(admitted);
  assert.equal(projection.schema, capability.FACILITY_SEARCH_SCHEMA);
  assert.equal(projection.version, capability.FACILITY_SEARCH_VERSION);
  assert.equal(projection.receipt, capability.FACILITY_SEARCH_RECEIPT);
  assert.equal(projection.input_revision, admitted.input_revision);
  assert.deepEqual(projection.coverage, { state: "unknown" });
  assert.deepEqual(projection.counts, {
    records: 6,
    facilities: 2,
    accepted_edges: 11,
    indexed_edges: 9,
    ignored_edges: 2,
    rows: 6,
    rejected_edges: 0,
    unjoined_by_reason: {},
  });
  assert.deepEqual(projection.rows.map((row) => row.source_key), [
    "address:243 SOUTH 2ND STREET",
    "address:384 SOUTH 4TH STREET",
    "bbl:3024510008",
    "cpc_key:C160133PQK",
    "doe_site_id:KBME",
    "doe_site_id:KBVC",
  ]);
  assert.equal(projection.rows.some((row) => row.source_key.startsWith("operator:")), false);
  const kbvc = projection.rows.find((row) => row.source_key === "cpc_key:C160133PQK");
  assert.deepEqual(kbvc.facility_refs, ["doe_site_id:KBVC"]);
  assert.deepEqual(kbvc.aliases, [
    "KBVC",
    "C 160133 PQK",
    "C160133PQK",
    "384 SOUTH 4TH STREET",
    "3024510008",
  ]);
  const kbme = projection.rows.find((row) => row.source_key === "doe_site_id:KBME");
  assert.deepEqual(kbme.facility_refs, ["doe_site_id:KBME"]);
  assert.deepEqual(kbme.aliases, ["KBME", "243 SOUTH 2ND STREET"]);
  assert.equal(JSON.stringify(kbme).includes("KBVC"), false);
  assert.equal(JSON.stringify(kbme).includes("384 SOUTH"), false);
});

test("A1 admitted sample replay: all four identifiers reach native parcel and land records without changing them", async () => {
  const projection = capability.buildFacilitySearchProjection(admitted);
  const baselineDocs = corpusDocuments();
  const enrichedDocs = corpusDocuments(projection);
  const baselineByRef = new Map(baselineDocs.map((document) => [document.object_ref, document]));
  const database = buildDatabase(enrichedDocs);
  const wasm = await loadDefaultKeywordMatcherWasm();
  const wasmCombined = wasm.searchKeywordDocumentsBatch(enrichedDocs, resolveKeywordQuery("KBVC"), { limit: 100 });

  assert.equal(enrichedDocs.length, baselineDocs.length);
  assert.deepEqual(sortedRefs(wasmCombined), KBVC_REFS);

  for (const query of QUERIES) {
    const matches = jsMatches(enrichedDocs, query);
    assert.deepEqual(sortedRefs(matches), KBVC_REFS, query);
    for (const match of matches) {
      const base = baselineByRef.get(match.object_ref);
      assert.ok(base, match.object_ref);
      for (const field of [
        "object_ref", "object_type", "domain", "canonical_href", "title", "summary",
        "source_family", "source_observation_refs",
      ]) {
        assert.deepEqual(match[field], base[field], `${query} ${match.object_ref} ${field}`);
      }
      assert.deepEqual(match.provenance.site_history.facility_refs, ["doe_site_id:KBVC"]);
      assert.equal(match.provenance.site_history.facility_relation, "accepted_facility_history_edge");
      assert.equal(match.provenance.facility_search.schema, capability.FACILITY_SEARCH_SCHEMA);
      assert.equal(match.provenance.facility_search.version, capability.FACILITY_SEARCH_VERSION);
      assert.equal(match.provenance.facility_search.receipt, capability.FACILITY_SEARCH_RECEIPT);
      assert.equal(match.provenance.facility_search.input_revision, admitted.input_revision);
      assert.deepEqual(match.provenance.facility_search.facility_refs, ["doe_site_id:KBVC"]);
      assert.deepEqual(match.provenance.facility_search.coverage, { state: "unknown" });
    }

    const wasmMatches = wasm.searchKeywordDocumentsBatch(enrichedDocs, resolveKeywordQuery(query), { limit: 100 });
    assert.deepEqual(sortedRefs(wasmMatches), sortedRefs(matches), `wasm ${query}`);
    for (const family of ["parcels", "land"]) {
      const jsFamily = sortedRefs(matches.filter((match) => (
        family === "parcels" ? match.domain === "property" : match.domain === "zoning"
      )));
      assert.deepEqual(await d1Refs(database, family, query), jsFamily, `${family} ${query}`);
      assert.equal(jsFamily.length, 1, `${family} ${query}`);
    }
  }

  const parcel = enrichedDocs.find((document) => document.object_ref === "bbl:3024510008");
  assert.equal(parcel.provenance.site_history.href, "/parcels/3024510008/");
  assert.deepEqual(parcel.provenance.site_history.parcel_ids, ["3024510008"]);
  assert.equal(keywordTextMatches(parcel.search_text, resolveKeywordQuery("KBVC")), true);
  assert.equal(keywordTextMatches(parcel.search_text, resolveKeywordQuery("C 160133 PQK")), true);
  assert.equal(matchKeywordDocument(parcel, resolveKeywordQuery("C 160133 PQK")).field, "search_text");
  assert.equal(matchKeywordDocument(parcel, resolveKeywordQuery("C 160133 PQK")).source_identifier, "notice:FIXTURE-NOTICE-3024510008");
  const land = enrichedDocs.find((document) => document.object_ref === "land_use_project:FIXTURE-160133");
  assert.deepEqual(land.provenance.site_history.parcel_ids, ["3024510008"]);
  assert.equal(land.provenance.site_history.href, "/parcels/3024510008/");
});

test("A2 boundary: KBME, operator names, orphan links, mixed vintage and spurious matches never join or synthesize", () => {
  const projection = capability.buildFacilitySearchProjection(admitted);
  const enrichedDocs = corpusDocuments(projection);
  for (const query of [
    "KBME",
    "243 South 2nd Street",
    "Nuestros Ninos Day Care Center, Inc.",
    "KBV",
    "KBCV",
  ]) {
    assert.deepEqual(sortedRefs(jsMatches(enrichedDocs, query)), [], query);
  }
  for (const document of enrichedDocs.filter((item) => item.provenance.facility_search)) {
    assert.equal(JSON.stringify(document.provenance.facility_search).includes("KBME"), false, document.object_ref);
    assert.equal(document.search_text.includes("KBME"), false, document.object_ref);
    assert.equal(document.search_text.includes("Nuestros Ninos"), false, document.object_ref);
    assert.equal(document.search_text.includes("243 SOUTH 2ND"), false, document.object_ref);
  }

  const orphanProjection = capability.buildFacilitySearchProjection(rejected.orphan_and_stale_input);
  assert.deepEqual(orphanProjection.counts.unjoined_by_reason, {
    name_only: 1,
    no_exact_facility: 1,
    operator_wide_amount: 1,
  });
  assert.equal(orphanProjection.counts.rejected_edges, 3);
  const rows = orphanProjection.rows.map((row) => row.source_key);
  assert.ok(rows.includes("doe_site_id:KORPH"));
  assert.equal(rows.some((key) => key.includes("CTFIXTUREORPHAN1") || key.includes("3999999999") && key.startsWith("procurement_id")), false);
  const orphanParcel = parcelCorpus(orphanProjection);
  const orphanLand = landCorpus(orphanProjection);
  assert.equal(orphanParcel.documents.length, legacy.observed.parcel_documents);
  assert.equal(orphanLand.documents.length, legacy.observed.land_documents);
  const orphanDocs = [...orphanParcel.documents, ...orphanLand.documents];
  assert.equal(orphanDocs.some((document) => document.object_ref === "bbl:3999999999"), false);
  assert.deepEqual(sortedRefs(jsMatches(orphanDocs, "KORPH")), []);
  assert.deepEqual(sortedRefs(jsMatches(orphanDocs, "3017910019")), ["bbl:3017910019", "land_use_project:FIXTURE-OTHER"]);

  const mixedProjection = capability.buildFacilitySearchProjection(rejected.prebuilt_mixed_history);
  assert.ok(mixedProjection.counts.rejected_edges >= 4);
  assert.equal(mixedProjection.counts.facilities, 1);
  assert.equal(mixedProjection.rows.some((row) => row.source_key.includes("999999")), false);
  assert.equal(mixedProjection.rows.some((row) => row.source_key.includes("888888")), false);
  assert.equal(mixedProjection.rows.some((row) => row.source_key.includes("777777")), false);
  assert.equal(JSON.stringify(mixedProjection.rows).includes("999999"), false);
  const mixedDocs = corpusDocuments(mixedProjection);
  for (const query of ["C 999999 XYZ", "C 888888 XYZ", "C 777777 XYZ", "CTFIXTUREORPHAN2"]) {
    assert.deepEqual(sortedRefs(jsMatches(mixedDocs, query)), [], query);
  }
  assert.deepEqual(sortedRefs(jsMatches(mixedDocs, "KBVC")), KBVC_REFS);
  assert.deepEqual(sortedRefs(jsMatches(mixedDocs, "384 South 4th Street")), KBVC_REFS);

  const baseline = corpusDocuments();
  assert.deepEqual(corpusDocuments(null), baseline);
  assert.deepEqual(corpusDocuments({ schema: "wrong" }), baseline);
  const directParcel = projectParcelSearchDocument("3024510008", native.parcel_cross_domain.by_bbl["3024510008"], {
    crossDomain: native.parcel_cross_domain,
    residentSnapshot: native.property_resident_snapshot,
    facilitySearch: null,
  });
  const directLand = projectLandSearchDocument(native.land_artifact.rows[0], {
    artifact: native.land_artifact,
    facilitySearch: null,
  });
  assert.equal(directParcel.document.provenance.site_history, undefined);
  assert.equal(directLand.document.provenance.site_history.facility_refs, undefined);
  assert.deepEqual(directLand.document.provenance.site_history, {
    parcel_ids: ["3024510008"],
    href: "/parcels/3024510008/",
    relation: "accepted_exact_parcel_membership",
  });
});

test("A3 migration: producers delegate to one capability and missing release preserves old readers", async () => {
  const projection = capability.buildFacilitySearchProjection(admitted);
  const history = buildFacilityHistories(admitted);
  const fromHistory = capability.buildFacilitySearchProjection({ ...history, schema: FACILITY_HISTORY_SCHEMA });
  assert.deepEqual(fromHistory.rows, projection.rows);
  assert.deepEqual(fromHistory.coverage, projection.coverage);
  assert.deepEqual(fromHistory.counts, projection.counts);

  const capabilitySource = source("capabilities/facility_search.mjs");
  assert.doesNotMatch(capabilitySource, /from\s+["']\.\.\/(?:site|worker)\//);
  assert.doesNotMatch(capabilitySource, /\bfetch\s*\(/);
  assert.match(capabilitySource, /FACILITY_SEARCH_PRODUCER_URL/);
  assert.doesNotMatch(capabilitySource, /FACILITY_SEARCH_INPUT_PATH/);
  for (const path of ["site/parcel_search_producer.mjs", "site/land_search_producer.mjs"]) {
    const text = source(path);
    assert.match(text, /from "\.\.\/capabilities\/facility_search\.mjs"/);
    assert.match(text, /enrichFacilitySearchDocument/);
    assert.doesNotMatch(text, /accepted_facility_history_edge|facility_relation/);
  }
  const builderSource = source("tools/build_keyword_search_index.mjs");
  assert.match(builderSource, /from "\.\.\/capabilities\/facility_search\.mjs"/);
  assert.match(builderSource, /buildFacilitySearchConsumerBytes/);
  assert.match(builderSource, /facility_history_lookup\.json/);
  assert.doesNotMatch(builderSource, /FACILITY_SEARCH_INPUT/);
  assert.match(builderSource, /land\.facility_search = facilitySearchProjection/);
  assert.doesNotMatch(builderSource, /\bfetch\s*\(/);

  const baselineDocs = corpusDocuments();
  const enrichedDocs = corpusDocuments(projection);
  const baselineDb = buildDatabase(baselineDocs);
  const enrichedDb = buildDatabase(enrichedDocs);
  const wasm = await loadDefaultKeywordMatcherWasm();
  for (const query of ["3017910019", "123 Fulton Street", "C 210239 ZMK", "Unrelated waterfront rezoning"]) {
    const baselineMatches = jsMatches(baselineDocs, query);
    const enrichedMatches = jsMatches(enrichedDocs, query);
    assert.deepEqual(sortedRefs(enrichedMatches), sortedRefs(baselineMatches), query);
    const wasmMatches = wasm.searchKeywordDocumentsBatch(enrichedDocs, resolveKeywordQuery(query), { limit: 100 });
    assert.deepEqual(sortedRefs(wasmMatches), sortedRefs(enrichedMatches), `wasm ${query}`);
    for (const family of ["parcels", "land"]) {
      const baselineFamily = sortedRefs(baselineMatches.filter((match) => (
        family === "parcels" ? match.domain === "property" : match.domain === "zoning"
      )));
      const enrichedFamily = sortedRefs(enrichedMatches.filter((match) => (
        family === "parcels" ? match.domain === "property" : match.domain === "zoning"
      )));
      assert.deepEqual(enrichedFamily, baselineFamily, `${family} native parity ${query}`);
      assert.deepEqual(await d1Refs(baselineDb, family, query), baselineFamily, `${family} baseline d1 ${query}`);
      assert.deepEqual(await d1Refs(enrichedDb, family, query), enrichedFamily, `${family} migrated d1 ${query}`);
    }
  }
  assert.deepEqual(sortedRefs(jsMatches(enrichedDocs, "3017910019")), ["bbl:3017910019", "land_use_project:FIXTURE-OTHER"]);
});

test("A4 search stays bounded, adds no round trip, and measures p95 on identical queries", async () => {
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = () => {
    fetches += 1;
    throw new Error("facility search capability must not fetch");
  };
  try {
    const projection = capability.buildFacilitySearchProjection(admitted);
    const baselineDocs = corpusDocuments();
    const enrichedDocs = corpusDocuments(projection);
    assert.equal(enrichedDocs.length, baselineDocs.length);
    assert.equal(parcelCorpus(projection).documents.length, legacy.observed.parcel_documents);
    assert.equal(landCorpus(projection).documents.length, legacy.observed.land_documents);

    const database = buildDatabase(enrichedDocs);
    for (const family of ["parcels", "land"]) {
      const trips = new Set();
      for (const query of QUERIES) {
        const before = database.db.prepared;
        await searchKeywordFamilyFromD1(database.db, family, resolveKeywordQuery(query), { limit: 100 });
        trips.add(database.db.prepared - before);
      }
      assert.equal(trips.size, 1, `${family} keeps one D1 statement budget`);
      assert.deepEqual([...trips], [2], `${family} D1 statement count`);
    }

    const p95 = (values) => values.slice().sort((left, right) => left - right)[Math.ceil(values.length * 0.95) - 1];
    const runs = 200;
    const timings = { baseline: [], enriched: [] };
    const resolved = resolveKeywordQuery("3024510008");
    for (let index = 0; index < runs; index += 1) {
      let started = performance.now();
      searchKeywordDocuments(baselineDocs, resolved, { limit: 100 });
      timings.baseline.push(performance.now() - started);
      started = performance.now();
      searchKeywordDocuments(enrichedDocs, resolved, { limit: 100 });
      timings.enriched.push(performance.now() - started);
    }
    const measured = {
      query: "3024510008",
      baseline_p95_ms: Number(p95(timings.baseline).toFixed(4)),
      enriched_p95_ms: Number(p95(timings.enriched).toFixed(4)),
      runs,
    };
    console.log(`facility-search-handoff p95 ${JSON.stringify(measured)}`);
    assert.ok(measured.enriched_p95_ms <= measured.baseline_p95_ms * 2 + 50, JSON.stringify(measured));
    assert.ok(measured.enriched_p95_ms < 50, JSON.stringify(measured));
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
