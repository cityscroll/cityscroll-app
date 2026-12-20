import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import * as capability from "../capabilities/name_recall.mjs";
import * as adapter from "../site/keyword_search_index_shards.mjs";
import { executeFederatedSearch } from "../capabilities/federated_search.mjs";
import { handleSearch, workerFederatedSearch } from "../worker/src/search.mjs";
import { searchKeywordFamilyFromD1 } from "../worker/src/lib/search_read_model.mjs";
import { buildProcurementSearchDocuments } from "../site/procurement_search_producer.mjs";
import { searchContractAwardDocuments } from "../site/contract_award_search_producer.mjs";
import {
  keywordTextMatches,
  matchKeywordDocument,
  resolveKeywordQuery,
  searchKeywordDocuments,
} from "../site/keyword_matcher.mjs";

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/name-recall/${name}`, import.meta.url), "utf8"));
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const sample = fixture("operator-sample.json");
const multiVendor = fixture("multi-vendor.json");
const legacy = fixture("legacy-failure.json");

const MIGRATIONS = [
  "0001_notices.sql",
  "0016_notice_fts.sql",
  "0025_search_and_ocp_read_models.sql",
  "0046_ocp_awards_warehouse_fts.sql",
];

function buildDatabase(dataFixture) {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of MIGRATIONS) {
    sqlite.exec(readFileSync(new URL(`../worker/migrations/${migration}`, import.meta.url), "utf8"));
  }
  const documents = buildProcurementSearchDocuments(dataFixture.procurement_model).documents;
  sqlite.prepare("INSERT INTO keyword_search_families VALUES (?, ?, ?, ?, ?, ?)").run(
    "procurements",
    "CityScroll test fixture",
    "2026-12-19T11:59:45.428Z",
    documents.length,
    documents.length,
    "[]",
  );
  const documentInsert = sqlite.prepare("INSERT INTO keyword_search_documents VALUES (?, ?, ?, ?, ?, ?, ?)");
  const ftsInsert = sqlite.prepare("INSERT INTO keyword_search_fts VALUES (?, ?, ?)");
  documents.forEach((document, ordinal) => {
    const documentId = `procurements:${document.object_ref}`;
    const searchText = [document.title, document.summary, document.search_text].filter(Boolean).join(" ");
    documentInsert.run(
      documentId,
      "procurements",
      ordinal,
      document.object_ref,
      JSON.stringify(document.source_observation_refs),
      JSON.stringify(document),
      searchText,
    );
    ftsInsert.run(documentId, "procurements", searchText);
  });
  const awardInsert = sqlite.prepare(`INSERT INTO ocp_awards_warehouse
    (row_key, request_id, start_date, agency_name, type_of_notice_description, short_title, pin, contract_amount, vendor_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of dataFixture.award_lookup.rows) {
    awardInsert.run(
      [row.request_id, row.pin, row.start_date].join("|"),
      row.request_id,
      row.start_date,
      row.agency_name,
      row.type_of_notice_description,
      row.short_title,
      row.pin,
      row.contract_amount,
      row.vendor_name,
    );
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
  return { sqlite, db, documents };
}

let sampleDatabase = null;
let multiVendorDatabase = null;
function databaseFor(dataFixture) {
  if (dataFixture === sample) {
    sampleDatabase ||= buildDatabase(sample);
    return sampleDatabase;
  }
  multiVendorDatabase ||= buildDatabase(multiVendor);
  return multiVendorDatabase;
}

async function served(database, params) {
  const env = { DB: database.db };
  const url = new URL("https://api.cityscroll.test/search");
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const before = database.db.prepared;
  const response = await handleSearch(new Request(url), env, { federatedProvider: workerFederatedSearch(env) });
  assert.equal(response.status, 200, JSON.stringify(params));
  return { payload: await response.json(), roundTrips: database.db.prepared - before };
}

async function federated(database, query) {
  const env = { DB: database.db };
  return executeFederatedSearch(workerFederatedSearch(env), { query, limit: 100 });
}

const sortedRefs = (results) => results
  .map((result) => result.object_ref)
  .filter(Boolean)
  .sort();

const procurementResults = (payload) => payload.results
  .filter((result) => String(result.object_ref || "").startsWith("procurement:"));

function resultAmount(result) {
  const browse = result.provenance?.browse_record;
  const raw = browse?.contract_amount ?? browse?.current_contract_amount ?? browse?.original_contract_amount;
  return raw == null ? null : Number(raw);
}

const p95 = (values) => values.slice().sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];

test("A3 old failure: the exact-token matcher misses accented spelling on the frozen operator sample", () => {
  // Recorded pre-change observations from the base revision.
  assert.deepEqual(legacy.observed.handler_procurement_refs_accented, []);
  assert.equal(legacy.observed.handler_procurement_refs_unaccented.length, 8);
  assert.equal(legacy.observed.exact_token_procurement_matches_accented, 0);
  assert.equal(legacy.observed.exact_token_procurement_matches_unaccented, 4);
  assert.equal(legacy.observed.exact_token_award_matches_accented, 0);
  assert.equal(legacy.observed.exact_token_award_matches_unaccented, 4);

  // The unchanged public engine still proves the old failure on the fixture rows.
  const documents = buildProcurementSearchDocuments(sample.procurement_model).documents;
  assert.equal(searchKeywordDocuments(documents, resolveKeywordQuery(sample.queries.accented), { limit: 100 }).length, 0);
  assert.equal(searchKeywordDocuments(documents, resolveKeywordQuery(sample.queries.decomposed), { limit: 100 }).length, 0);
  assert.equal(searchKeywordDocuments(documents, resolveKeywordQuery(sample.queries.unaccented), { limit: 100 }).length, 4);
  const award = sample.award_lookup.rows[0];
  const awardText = [
    award.pin, award.short_title, award.agency_name, award.vendor_name, award.contract_amount, award.type_of_notice_description,
  ].map((value) => String(value).toLowerCase()).join(" ");
  assert.equal(keywordTextMatches(awardText, resolveKeywordQuery(sample.queries.unaccented)), true);
  assert.equal(keywordTextMatches(awardText, resolveKeywordQuery(sample.queries.accented)), false);
  assert.equal(matchKeywordDocument(documents[0], resolveKeywordQuery(sample.queries.unaccented)).field, "summary");
  assert.equal(matchKeywordDocument(documents[0], resolveKeywordQuery(sample.queries.accented)), null);
});

test("A1 both spellings recover all eight distinct operator records with unchanged amounts", async () => {
  const database = databaseFor(sample);
  const expectedRefs = [...sample.expected.object_refs].sort();
  const replies = {};
  for (const [label, query] of Object.entries(sample.queries)) {
    const { payload } = await served(database, { q: query });
    replies[label] = payload;
    const results = procurementResults(payload);
    assert.equal(results.length, 8, label);
    assert.equal(new Set(sortedRefs(results)).size, 8, `${label}: duplicate object reference`);
    assert.deepEqual(sortedRefs(results), expectedRefs, label);
    for (const result of results) {
      assert.equal(resultAmount(result), sample.expected.amounts[result.object_ref], `${label} ${result.object_ref}`);
    }
    const producers = results.reduce((counts, result) => {
      const producer = result.provenance?.producer;
      counts[producer] = (counts[producer] || 0) + 1;
      return counts;
    }, {});
    assert.deepEqual(producers, sample.expected.producer_counts, label);
  }
  assert.deepEqual(sortedRefs(procurementResults(replies.accented)), sortedRefs(procurementResults(replies.unaccented)));
  assert.deepEqual(sortedRefs(procurementResults(replies.decomposed)), sortedRefs(procurementResults(replies.unaccented)));

  // Original labels are preserved and fallback evidence carries the fold receipt.
  assert.equal(replies.accented.resolved_term.name_recall.receipt, capability.NAME_RECALL_RECEIPT);
  assert.equal(replies.accented.resolved_term.name_recall.folded_query, "Nuestros Ninos");
  assert.equal(replies.decomposed.resolved_term.name_recall.folded_query, "Nuestros Ninos");
  assert.equal("name_recall" in replies.unaccented.resolved_term, false);
  for (const label of ["accented", "decomposed"]) {
    for (const result of procurementResults(replies[label])) {
      const evidence = result.match_evidence;
      assert.equal(evidence.recall.receipt, capability.NAME_RECALL_RECEIPT, label);
      assert.equal(evidence.recall.original_term, evidence.snippet.text.slice(
        evidence.snippet.mark_start,
        evidence.snippet.mark_end,
      ));
      assert.equal(
        result[evidence.field].slice(evidence.character_offsets[0], evidence.character_offsets[1]),
        evidence.recall.original_term,
      );
    }
  }
  for (const result of procurementResults(replies.unaccented)) {
    assert.equal("recall" in (result.match_evidence || {}), false);
    assert.equal(result.provenance.browse_record.vendor_name, sample.operator.folded_name);
  }
});

test("A3 both award and shared-procurement producers reach the same records through the real federator", async () => {
  const database = databaseFor(sample);
  for (const query of Object.values(sample.queries)) {
    const federation = await federated(database, query);
    const refs = sortedRefs(federation.results);
    assert.deepEqual(refs, [...sample.expected.object_refs].sort(), query);
    const producers = federation.results.reduce((counts, result) => {
      const producer = result.provenance?.producer;
      counts[producer] = (counts[producer] || 0) + 1;
      return counts;
    }, {});
    assert.deepEqual(producers, sample.expected.producer_counts, query);
  }
  const award = searchContractAwardDocuments(sample.award_lookup, sample.queries.accented, { limit: 40 });
  assert.deepEqual(sortedRefs(award.documents), [
    "procurement:FIXTUREPIN1001",
    "procurement:FIXTUREPIN1002",
    "procurement:FIXTUREPIN1003",
    "procurement:FIXTUREPIN1004",
  ]);
});

test("A2 A3 multiple vendors, composed and decomposed labels, colliding folded names stay separate identities", async () => {
  const database = databaseFor(multiVendor);
  const expectedCafeRefs = [...multiVendor.expected.cafe_verde_object_refs].sort();
  for (const label of ["accented", "decomposed", "unaccented"]) {
    const { payload } = await served(database, { q: multiVendor.queries[label] });
    const results = procurementResults(payload);
    assert.deepEqual(sortedRefs(results), expectedCafeRefs, label);
    assert.equal(new Set(sortedRefs(results)).size, 4, label);
    for (const result of results) {
      assert.equal(result.object_type, "procurement", label);
      assert.match(result.canonical_href, /^(?:\/procurements\/|\/browse\/contracts\/)/, label);
      const expectedLabel = multiVendor.expected.labels[result.object_ref];
      assert.equal(result.provenance.browse_record.vendor_name, expectedLabel, `${label} ${result.object_ref}`);
      assert.equal(result.provenance.site_history, undefined, "name recall never equates an operator with a facility");
    }
  }
  const other = await served(database, { q: multiVendor.queries.other });
  assert.deepEqual(sortedRefs(procurementResults(other.payload)), [...multiVendor.expected.jose_nino_object_refs].sort());
  for (const result of procurementResults(other.payload)) {
    assert.equal(result.object_type, "procurement");
    assert.match(result.canonical_href, /^(?:\/procurements\/|\/browse\/contracts\/)/);
    assert.equal(result.provenance.site_history, undefined);
  }

  // Exact spelling keeps priority over the folded fallback in the award producer.
  const accentedAward = searchContractAwardDocuments(multiVendor.award_lookup, multiVendor.queries.accented, { limit: 40 });
  const unaccentedAward = searchContractAwardDocuments(multiVendor.award_lookup, multiVendor.queries.unaccented, { limit: 40 });
  assert.deepEqual(accentedAward.documents.map((document) => document.object_ref).sort(), [
    "procurement:MVFIXTURE1001",
    "procurement:MVFIXTURE1002",
  ]);
  assert.deepEqual(unaccentedAward.documents.map((document) => document.object_ref).sort(), [
    "procurement:MVFIXTURE1001",
    "procurement:MVFIXTURE1002",
  ]);
  assert.equal(accentedAward.documents[0].object_ref, "procurement:MVFIXTURE1001");
  assert.equal(unaccentedAward.documents[0].object_ref, "procurement:MVFIXTURE1002");

  // Non-Latin scripts stay untouched; Latin composed and decomposed forms fold together.
  assert.equal(capability.foldLatinDiacritics("東京 МОСКВА"), "東京 МОСКВА");
  assert.equal(capability.foldLatinDiacritics("е\u0301"), "е\u0301");
  assert.equal(capability.foldLatinDiacritics("Nuestros Niños"), "Nuestros Ninos");
  assert.equal(capability.foldLatinDiacritics("Nuestros Nin\u0303os"), "Nuestros Ninos");
  assert.equal(capability.foldLatinDiacritics("Café Verde"), "Cafe Verde");
});

test("A3 migration: capability and compatibility adapter are one implementation with one import direction", () => {
  for (const name of [
    "NAME_RECALL_RECEIPT",
    "NAME_RECALL_SCHEMA",
    "foldLatinDiacritics",
    "nameRecallIndexKeys",
    "nameRecallSecondaryKeys",
    "unionNameRecallMatches",
  ]) {
    assert.equal(adapter[name], capability[name], name);
  }
  const capabilitySource = source("capabilities/name_recall.mjs");
  assert.doesNotMatch(capabilitySource, /^\s*import\s/m, "capability imports nothing");
  assert.doesNotMatch(capabilitySource, /from\s+["']\.\.\/(?:site|worker)\//);
  const adapterSource = source("site/keyword_search_index_shards.mjs");
  assert.match(adapterSource, /export \{[\s\S]*\} from "\.\.\/capabilities\/name_recall\.mjs";/);
  for (const path of [
    "worker/src/search.mjs",
    "worker/src/lib/search_read_model.mjs",
    "site/contract_award_search_producer.mjs",
  ]) {
    const text = source(path);
    assert.match(text, /capabilities\/name_recall\.mjs/, path);
    assert.doesNotMatch(text, /\\p\{Script=Latin\}|normalize\("NFD"\)/, `${path} carries no copy of the fold`);
  }

  // Secondary keys are built from the keyword index without mutating it.
  const documents = buildProcurementSearchDocuments(multiVendor.procurement_model).documents;
  const index = {
    schema: "cityscroll.keyword_search_index.v1",
    generated_at: "2026-12-19T11:59:45.428Z",
    match_mode: "keyword",
    families: {
      procurements: {
        source: "CityScroll test fixture",
        as_of: "2026-12-19T11:59:45.428Z",
        source_row_count: documents.length,
        indexed_count: documents.length,
        coverage: [],
        documents,
      },
    },
  };
  const before = JSON.stringify(index);
  const capabilityKeys = capability.nameRecallIndexKeys(index);
  const adapterKeys = adapter.nameRecallIndexKeys(index);
  assert.deepEqual(adapterKeys, capabilityKeys);
  assert.equal(JSON.stringify(index), before, "secondary key projection never mutates the keyword index");
  const rows = capabilityKeys.families.procurements;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.object_ref), [
    "procurement:contract:CTMVFIX1001",
    "procurement:contract:CTMVFIX2001",
  ]);
  assert.match(rows[0].keys.title, /Cafe Verde/);
  assert.match(rows[1].keys.title, /Jose Nino/);
  assert.equal(adapter.nameRecallSecondaryKeys(documents[0]).changed, true);
  assert.equal(adapter.nameRecallSecondaryKeys({
    title: "Nuestros Ninos",
    summary: null,
    search_text: "NUESTROS NINOS DAY CARE CENTER, INC.",
  }).changed, false);

  // Both entry points return the same fold and union results.
  for (const value of ["Nuestros Niños", "Nuestros Nin\u0303os", "Café Verde", "東京"]) {
    assert.equal(adapter.foldLatinDiacritics(value), capability.foldLatinDiacritics(value), value);
  }
  const exact = [{ object_ref: "a" }, { object_ref: "b" }];
  const fallback = [{ object_ref: "b" }, { object_ref: "c" }];
  assert.deepEqual(
    adapter.unionNameRecallMatches(exact, fallback, { limit: 10 }).map((row) => row.object_ref),
    capability.unionNameRecallMatches(exact, fallback, { limit: 10 }).map((row) => row.object_ref),
  );
  assert.deepEqual(
    capability.unionNameRecallMatches(exact, fallback, { limit: 10 }).map((row) => row.object_ref),
    ["a", "b", "c"],
  );
});

test("A4 same D1 statement count and bounded p95 for identical accented and unaccented queries", async () => {
  const database = databaseFor(sample);
  // Warm metadata caches before comparison.
  await served(database, { q: sample.queries.unaccented });
  const timings = { accented: [], unaccented: [] };
  const trips = { accented: new Set(), unaccented: new Set() };
  const runs = 12;
  for (let index = 0; index < runs; index += 1) {
    for (const form of ["unaccented", "accented"]) {
      const started = performance.now();
      const { roundTrips } = await served(database, { q: sample.queries[form] });
      timings[form].push(performance.now() - started);
      trips[form].add(roundTrips);
    }
  }
  assert.deepEqual([...trips.accented], [...trips.unaccented], "same D1 statement count");
  const measured = {
    accented_p95_ms: p95(timings.accented),
    unaccented_p95_ms: p95(timings.unaccented),
    runs,
  };
  console.log(`name-recall p95 ${JSON.stringify(measured)}`);
  assert.ok(
    measured.accented_p95_ms <= measured.unaccented_p95_ms * 2 + 50,
    JSON.stringify(measured),
  );

  // The read model keeps the same statement budget for one family search.
  const before = database.db.prepared;
  await searchKeywordFamilyFromD1(database.db, "procurements", resolveKeywordQuery(sample.queries.unaccented), { limit: 100 });
  const unaccentedStatements = database.db.prepared - before;
  const beforeAccented = database.db.prepared;
  await searchKeywordFamilyFromD1(database.db, "procurements", resolveKeywordQuery(sample.queries.accented), { limit: 100 });
  const accentedStatements = database.db.prepared - beforeAccented;
  assert.equal(accentedStatements, unaccentedStatements);

  const foldStarted = performance.now();
  for (let index = 0; index < 10_000; index += 1) capability.foldLatinDiacritics(sample.queries.accented);
  assert.ok((performance.now() - foldStarted) / 10_000 < 0.5, "fold is a sub-millisecond string transform");
});
