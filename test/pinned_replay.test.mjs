import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { resolveKeywordQuery, searchKeywordDocuments } from "../site/keyword_matcher.mjs";

import {
  INPUT_PIN_PATH,
  QUERIES_PATH,
  RELEASE_PIN_PATH,
  buildInputPin,
  buildReceipt,
  compareMatchEvidence,
  compareMatchLists,
  deriveReplayFamilies,
  loadReplayQueries,
  runKeywordMatcherReplay,
  runSearchIndexReplay,
  verifyInputPin,
} from "../tools/pinned_replay.mjs";
import { loadDefaultKeywordMatcherWasm } from "../worker/src/lib/keyword_matcher_wasm.mjs";
import { loadDefaultSearchIndexWasm } from "../worker/src/lib/search_index_wasm.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (rel) => JSON.parse(readFileSync(path.join(ROOT, rel), "utf8"));

const CORPUS = [
  {
    object_ref: "release:passport:1",
    release_family: "passport_contracts",
    title: "Pesticides and Mosquito Control Products",
    summary: "Health and Mental Hygiene · Vector Supplies Inc",
    search_text: "Pesticides and Mosquito Control Products Health and Mental Hygiene Vector Supplies Inc",
    source_observation_refs: ["passport:1"],
  },
  {
    object_ref: "release:passport:2",
    release_family: "passport_contracts",
    title: "Education Department professional development",
    summary: "Department of Education · Teachers Collaborative",
    search_text: "Education Department professional development education services award",
    source_observation_refs: ["passport:2"],
  },
  {
    object_ref: "release:checkbook:3",
    release_family: "checkbook_contracts",
    title: "Rodent abatement pilot",
    summary: "Sanitation · Rats Away LLC",
    search_text: "Rodent abatement pilot rats inspection refuse containerization",
    source_observation_refs: ["checkbook:3"],
  },
  {
    object_ref: "release:cityrecord:4",
    release_family: "city_record_awards",
    title: "Window washing for schools",
    summary: "Citywide Administrative Services · Clear View Co",
    search_text: "Window washing for schools school buildings exterior maintenance",
    source_observation_refs: ["notice:4"],
  },
];

const QUERIES = [
  { id: "t1", query: "school", source: "test" },
  { id: "t2", query: "mosquito control", source: "test" },
  { id: "t3", query: "rats", source: "test" },
  { id: "t4", query: "zzzx-no-such-civic-object", source: "test" },
];

test("committed input pin matches the contracts-awards release pin", () => {
  const releasePin = readJson(RELEASE_PIN_PATH);
  const committed = readJson(INPUT_PIN_PATH);
  assert.deepEqual(verifyInputPin(releasePin, committed), []);
  const rebuilt = buildInputPin(releasePin);
  assert.equal(rebuilt.input_digest, committed.input_digest);
  const files = committed.datasets.flatMap((dataset) => dataset.files);
  assert.ok(files.length >= 4, "input pin names the release objects");
  for (const file of files) {
    assert.match(file.sha256, /^[a-f0-9]{64}$/);
    assert.ok(Number.isInteger(file.bytes) && file.bytes > 0);
  }
});

test("input pin verifier reports drift", () => {
  const releasePin = readJson(RELEASE_PIN_PATH);
  assert.ok(verifyInputPin(releasePin, null).length > 0);
  const committed = readJson(INPUT_PIN_PATH);
  const stale = { ...committed, input_digest: "0".repeat(64) };
  assert.ok(verifyInputPin(releasePin, stale).length > 0);
});

test("committed replay query list is real, unique, and resolvable", () => {
  const queries = loadReplayQueries(path.join(ROOT, QUERIES_PATH));
  assert.ok(queries.length >= 50, `expected at least 50 queries, got ${queries.length}`);
  const ids = new Set(queries.map((entry) => entry.id));
  assert.equal(ids.size, queries.length, "query ids repeat");
  for (const entry of queries) {
    assert.ok(entry.source, `${entry.id} names no source`);
    assert.ok(existsSync(path.join(ROOT, entry.source)), `${entry.id} source ${entry.source} is not in the repository`);
    const resolved = resolveKeywordQuery(entry.query);
    assert.ok(resolved.canonical_tokens.length > 0, `${entry.id} (${entry.query}) resolves to no tokens`);
  }
});

test("keyword matcher replay passes on the real wasm module over a fixture corpus", async () => {
  const wasm = await loadDefaultKeywordMatcherWasm();
  const report = runKeywordMatcherReplay({ documents: CORPUS, queries: QUERIES, wasmMatcher: wasm });
  assert.equal(report.verdict, "pass");
  assert.deepEqual(report.differences, {});
  assert.equal(report.items_compared.queries, QUERIES.length);
  assert.equal(report.items_compared.documents, CORPUS.length);
  assert.ok(report.items_compared.matches_compared > 0);
  assert.ok(report.run_time_ms.javascript >= 0 && report.run_time_ms.rust >= 0);
  const school = report.per_query.find((row) => row.query === "school");
  assert.equal(school.javascript_matches, 2, "school matches the education expansion and the schools plural");
  assert.equal(school.rust_matches, 2);
});

test("keyword matcher replay reports result and explanation differences", () => {
  const wasm = {
    searchKeywordDocumentsCached(documents, resolved, { limit } = {}) {
      const hits = searchKeywordDocuments(documents, resolved, { limit });
      if (resolved.raw_query === "school") return hits.slice(1);
      if (resolved.raw_query === "rats" && hits.length) {
        return [{ ...hits[0], match_evidence: { ...hits[0].match_evidence, field: "title" } }];
      }
      return hits;
    },
  };
  const report = runKeywordMatcherReplay({ documents: CORPUS, queries: QUERIES, wasmMatcher: wasm });
  assert.equal(report.verdict, "fail");
  assert.ok(report.differences.results.count >= 1);
  assert.ok(report.differences.results.examples.length <= 10);
  assert.ok(report.differences.match_evidence.count >= 1);
});

test("match list and evidence comparators classify divergence", () => {
  const resolved = resolveKeywordQuery("rats");
  const hits = searchKeywordDocuments(CORPUS, resolved, { limit: 8 });
  assert.equal(hits.length, 1);
  assert.deepEqual(compareMatchLists(hits, hits), []);
  assert.ok(compareMatchLists(hits, []).length > 0);
  const reversedEvidence = [{ ...hits[0], match_evidence: { ...hits[0].match_evidence, field: "search_text" } }];
  assert.deepEqual(compareMatchLists(hits, reversedEvidence), []);
  assert.ok(compareMatchEvidence(hits, reversedEvidence).length > 0);
  assert.deepEqual(compareMatchEvidence(hits, hits), []);
});

test("search index replay passes on the real wasm module and hydrates only input documents", async () => {
  const adapter = await loadDefaultSearchIndexWasm();
  const familyIndexes = new Map([...new Set(CORPUS.map((doc) => doc.release_family))].map((id, i) => [id, i]));
  const report = await runSearchIndexReplay({
    documents: CORPUS,
    familyIndexes,
    queries: QUERIES,
    adapter,
  });
  assert.equal(report.verdict, "pass");
  assert.deepEqual(report.differences, {});
  assert.equal(report.items_compared.documents, CORPUS.length);
  assert.ok(report.items_compared.index_bin_bytes > 0);
  for (const row of report.per_query) {
    assert.equal(row.results_in_input, true);
    assert.ok(Number.isInteger(row.module_results));
    assert.ok(Number.isInteger(row.reference_results));
    assert.ok(row.overlap_at_10 <= Math.min(10, row.module_results) || row.module_results === 0);
    assert.ok(row.overlap_at_100 <= row.module_results || row.module_results === 0);
  }
});

test("search index replay reads the keyword replay's reference results instead of searching again", async () => {
  // The keyword module already runs the reference search over every document
  // for every query; its first SEARCH_RESULT_LIMIT hits are the search
  // module's reference, because the reference keeps document order.
  const adapter = await loadDefaultSearchIndexWasm();
  const wasm = await loadDefaultKeywordMatcherWasm();
  const familyIndexes = new Map([...new Set(CORPUS.map((doc) => doc.release_family))].map((id, i) => [id, i]));
  const recomputed = await runSearchIndexReplay({ documents: CORPUS, familyIndexes, queries: QUERIES, adapter, limit: 1 });
  const referenceRefs = new Map();
  runKeywordMatcherReplay({
    documents: CORPUS,
    queries: QUERIES,
    wasmMatcher: wasm,
    onReferenceHits: (entry, hits) => referenceRefs.set(entry.query, hits.map((hit) => hit.object_ref)),
  });
  let searched = 0;
  const reused = await runSearchIndexReplay({
    documents: CORPUS,
    familyIndexes,
    queries: QUERIES,
    adapter,
    limit: 1,
    referenceRefs,
    jsSearch: () => {
      searched += 1;
      return [];
    },
  });
  assert.equal(searched, 0);
  assert.equal(reused.verdict, recomputed.verdict);
  assert.deepEqual(reused.per_query, recomputed.per_query);
  assert.ok(recomputed.per_query.some((row) => row.reference_results === 1), "the limit applies to the reused results");
  assert.equal(reused.items_compared.reference_source, "keyword_matcher_wasm javascript reference run");
});

test("search index replay fails when the module returns a doc id outside the input", async () => {
  const adapter = await loadDefaultSearchIndexWasm();
  const poisoned = {
    buildIndexBin: (docs) => adapter.buildIndexBin(docs),
    loadIndexBin: (bin) => adapter.loadIndexBin(bin),
    queryIndex: (args) => {
      const res = adapter.queryIndex(args);
      if (Array.isArray(res?.doc_ids) && res.doc_ids.length) {
        return { ...res, doc_ids: [res.doc_ids.length + 50, ...res.doc_ids] };
      }
      return res;
    },
  };
  const familyIndexes = new Map([...new Set(CORPUS.map((doc) => doc.release_family))].map((id, i) => [id, i]));
  const report = await runSearchIndexReplay({
    documents: CORPUS,
    familyIndexes,
    queries: [{ id: "x", query: "school", source: "test" }],
    adapter: poisoned,
  });
  assert.equal(report.verdict, "fail");
  assert.ok(
    (report.differences.result_not_in_input?.count || 0) >= 1,
    "out-of-input doc ids are reported",
  );
});

test("receipt aggregates module verdicts and states what is not established", () => {
  const releasePin = readJson(RELEASE_PIN_PATH);
  const inputPin = buildInputPin(releasePin);
  const base = {
    command: "node tools/pinned_replay.mjs",
    revision: "deadbeef",
    inputPin,
    hydration: {},
    limit: 0,
    keywordModule: { name: "keyword_matcher_wasm", binary: "worker/src/lib/keyword_matcher_wasm.wasm", sha256: "a".repeat(64), bytes: 1 },
    searchModule: { name: "search_index_wasm", binary: "worker/src/lib/search_index_wasm.wasm", sha256: "b".repeat(64), bytes: 1 },
  };
  const pass = buildReceipt({
    ...base,
    keywordReport: { verdict: "pass", differences: {}, items_compared: {}, run_time_ms: {} },
    searchReport: { verdict: "pass", differences: {}, items_compared: {}, run_time_ms: {} },
  });
  assert.equal(pass.verdict, "pass");
  assert.equal(pass.inputs.length, inputPin.datasets.flatMap((d) => d.files).length);
  assert.ok(pass.not_established.some((line) => /Workers runtime/.test(line)));
  assert.ok(pass.not_established.some((line) => /real traffic/.test(line)));
  const fail = buildReceipt({
    ...base,
    keywordReport: { verdict: "fail", differences: {}, items_compared: {}, run_time_ms: {} },
    searchReport: { verdict: "pass", differences: {}, items_compared: {}, run_time_ms: {} },
  });
  assert.equal(fail.verdict, "fail");
});

test("deriveReplayFamilies maps release rows to matcher documents with a per-family limit", () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "pinned-replay-derive-"));
  try {
    const dataDir = path.join(scratch, "site", "data");
    mkdirSync(path.join(dataDir, "analytics_registered_contracts"), { recursive: true });
    writeFileSync(path.join(dataDir, "procurement_spine_sources.json"), JSON.stringify({
      rows: {
        passport_contracts: [
          { ctr_id: "1", title: "Mosquito control products", agency: "Health", vendor: "Vector Inc" },
          { ctr_id: "2", title: "School bus services", agency: "Education", vendor: "Wheels Co" },
        ],
        checkbook_contracts: [
          { prime_contract_id: "CT1", purpose: "Rodent abatement", agency: "Sanitation", prime_vendor: "Rats Away" },
        ],
      },
    }));
    writeFileSync(path.join(dataDir, "ocp_awards_warehouse_lookup.json"), JSON.stringify({
      rows: [{ request_id: "r1", short_title: "TEMPORARY STAFFING SERVICES", agency_name: "HPD", vendor_name: "Staffing Inc" }],
    }));
    writeFileSync(path.join(dataDir, "analytics_registered_contracts", "shard-000.json"), JSON.stringify({
      rows: [{ prime_contract_id: "CT9", contract_purpose: "Leadership course", agency: "Fire Department" }],
    }));

    const families = deriveReplayFamilies(scratch);
    assert.deepEqual(families.map((family) => family.family_id), [
      "passport_contracts",
      "checkbook_contracts",
      "city_record_awards",
      "registered_contracts",
    ]);
    assert.equal(families[0].documents.length, 2);
    assert.equal(families[0].documents[0].object_ref, "release:passport:1");
    assert.match(families[0].documents[0].search_text, /Mosquito control products/);
    assert.equal(families[2].documents[0].source_observation_refs[0], "notice:r1");
    assert.equal(families[3].source_row_count, 1);

    const limited = deriveReplayFamilies(scratch, { limit: 1 });
    assert.equal(limited[0].documents.length, 1);
    assert.equal(limited[0].source_row_count, 2, "limit caps documents, not the reported source population");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
