import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import zlib from "node:zlib";

import {
  keywordTextMatches as jsTextMatches,
  matchKeywordDocument as jsMatchDoc,
  resolveKeywordQuery,
  searchKeywordDocuments as jsSearchDocs,
} from "../../site/keyword_matcher.mjs";
import {
  loadDefaultKeywordMatcherWasm,
  normalizeKeywordMatcherEngine,
  runKeywordMatcherStrangler,
  shouldUseNodeFsWasmLoader,
} from "../src/lib/keyword_matcher_wasm.mjs";
import { searchKeywordFamilyFromD1 } from "../src/lib/search_read_model.mjs";

const WRANGLER_TOML = fs.readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");

function sampleDoc(overrides = {}) {
  return {
    schema: "cityscroll.search_document.v1",
    object_ref: "procurement:81626S0021001",
    object_type: "procurement",
    domain: "contracts",
    canonical_href: "/browse/contracts/?mode=award&q=81626S0021001",
    title: "Pesticides and Mosquito Control Products",
    summary: "Products used by the Health Department.",
    search_text: "Pesticides and Mosquito Control Products Health Department",
    source_family: "city_record",
    source_observation_refs: ["notice:20260710020"],
    ...overrides,
  };
}

test("wrangler.toml promotes keyword matcher to authoritative wasm with JS fallback", () => {
  assert.match(WRANGLER_TOML, /^KEYWORD_MATCHER_ENGINE = "wasm"$/m);
  assert.equal(normalizeKeywordMatcherEngine({}), "js");
  assert.equal(normalizeKeywordMatcherEngine({ KEYWORD_MATCHER_ENGINE: "shadow" }), "shadow");
  assert.equal(normalizeKeywordMatcherEngine({ KEYWORD_MATCHER_ENGINE: "wasm" }), "wasm");
  assert.equal(normalizeKeywordMatcherEngine({ KEYWORD_MATCHER_ENGINE: "invalid" }), "js");
  assert.equal(shouldUseNodeFsWasmLoader({ metaUrl: undefined, proc: { versions: { node: "24.0.0" } } }), false);
  assert.equal(shouldUseNodeFsWasmLoader({ metaUrl: "https://worker/index.js", proc: { versions: { node: "24.0.0" } } }), false);
  assert.equal(shouldUseNodeFsWasmLoader({ metaUrl: "file:///app/worker/src/lib/keyword_matcher_wasm.mjs", proc: { versions: { node: "24.0.0" } } }), true);
});

test("keyword-matcher WASM matches JS oracle across canonical, plural, alias, synonym, and Unicode edge cases", async () => {
  const wasm = await loadDefaultKeywordMatcherWasm();
  const cases = [
    ["mosquitos", sampleDoc()],
    ["industrial development agency", sampleDoc({ title: "Industrial Development Agency hearing", search_text: "Industrial Development Agency hearing" })],
    ["industrial development agency", sampleDoc({ title: "Industrial projects from the development agency", search_text: "Industrial projects from the development agency" })],
    ["ida", sampleDoc({ title: "Industrial Development Agency hearing", search_text: "Industrial Development Agency hearing" })],
    ["NYCIDA", sampleDoc({ title: "Industrial Development Agency hearing", search_text: "Industrial Development Agency hearing" })],
    ["tidal", sampleDoc({ title: "IDA public hearing", search_text: "IDA public hearing" })],
    ["rat", sampleDoc({ title: "Integrated Visiting 'Rosy' Program", summary: "Indirect Rate Implementation Services", search_text: "Waterfront strategy and ratio study Accreditation renewal" })],
    ["rat", sampleDoc({ title: "Community Rat Management", summary: "Rodent control training", search_text: "Community Rat Management training" })],
    ["rat", sampleDoc({ title: "City rats inspection", search_text: "City rats inspection" })],
    ["rats", sampleDoc({ title: "Community Rat Management", search_text: "Community Rat Management" })],
    ["school", sampleDoc({ title: "Education Department professional development", summary: "Education services award", search_text: "Education Department professional development" })],
    ["schools", sampleDoc({ title: "School construction bid", search_text: "School construction bid" })],
    ["education", sampleDoc({ title: "School construction bid", search_text: "School construction bid" })],
    ["school", sampleDoc({ title: "Educational materials catalog", search_text: "Educational materials catalog" })],
    ["mosquito control", sampleDoc({ title: "Aerial Mosquito Control", search_text: "Aerial Mosquito Control Health Department" })],
    ["mosquito control", sampleDoc({ title: "Mosquito products and rodent control", search_text: "Mosquito products and rodent control" })],
    ["office", sampleDoc({ title: "🏙️ New O\uFB03ce Building Lease in Manhattan", search_text: "🏙️ New O\uFB03ce Building Lease" })],
    ["café", sampleDoc({ title: "Sidewalk Café Renewal Application — Café Permits", search_text: "Sidewalk Café Renewal" })],
  ];

  for (const [query, doc] of cases) {
    const resolved = resolveKeywordQuery(query);
    assert.deepEqual(
      wasm.matchKeywordDocument(doc, resolved),
      jsMatchDoc(doc, resolved),
      `matchKeywordDocument mismatch for query=${query} title=${doc.title}`,
    );
    assert.equal(
      wasm.keywordTextMatches(doc.title, resolved),
      jsTextMatches(doc.title, resolved),
      `keywordTextMatches mismatch for query=${query}`,
    );
  }
});

test("keyword-matcher WASM achieves 100% parity on real bundled search shards", async () => {
  const wasm = await loadDefaultKeywordMatcherWasm();
  const shardsDir = new URL("../src/data/keyword_search_index_shards/", import.meta.url);
  const queries = ["rat", "school", "ida", "housing preservation", "zoning variance", "community board"];

  for (const shardName of ["committees.json.gz", "land.json.gz", "meetings.json.gz"]) {
    const shardUrl = new URL(shardName, shardsDir);
    if (!fs.existsSync(shardUrl)) continue;
    const raw = zlib.gunzipSync(fs.readFileSync(shardUrl));
    const parsed = JSON.parse(raw.toString("utf8"));
    const docs = Array.isArray(parsed) ? parsed : (parsed.documents || []);

    for (const q of queries) {
      const resolved = resolveKeywordQuery(q);
      const jsHits = jsSearchDocs(docs, resolved, { limit: 100 });
      const wasmHits = wasm.searchKeywordDocumentsBatch(docs, resolved, { limit: 100 });
      assert.equal(wasmHits.length, jsHits.length, `${shardName} query=${q} hit count mismatch`);
      for (let i = 0; i < jsHits.length; i += 1) {
        assert.equal(wasmHits[i].object_ref, jsHits[i].object_ref);
        assert.deepEqual(wasmHits[i].match_evidence, jsHits[i].match_evidence);
      }
    }
  }
});

test("strangler shadow mode keeps JS authoritative, diffs via ctx.waitUntil, and never fails on WASM errors", async () => {
  const docs = [sampleDoc(), sampleDoc({ object_ref: "procurement:2", title: "Street Paving", summary: "DOT", search_text: "Street Paving" })];
  const resolved = resolveKeywordQuery("mosquitos");

  // 1) Happy-path shadow parity
  const pending = [];
  const receipts = [];
  const shadowHits = await runKeywordMatcherStrangler({
    documents: docs,
    resolved,
    limit: 10,
    familyId: "procurements",
    env: { KEYWORD_MATCHER_ENGINE: "shadow" },
    ctx: { waitUntil: (p) => pending.push(p) },
    jsSearch: jsSearchDocs,
    onShadowResult: (r) => receipts.push(r),
  });
  await Promise.all(pending);
  assert.equal(shadowHits.length, 1);
  assert.equal(shadowHits[0].object_ref, "procurement:81626S0021001");
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].match, true);
  assert.equal(receipts[0].oracle_hits, 1);
  assert.equal(receipts[0].wasm_hits, 1);

  // 2) Fault-injected shadow mode still returns JS oracle cleanly
  const errPending = [];
  const errReceipts = [];
  const faultShadowHits = await runKeywordMatcherStrangler({
    documents: docs,
    resolved,
    limit: 10,
    familyId: "procurements",
    env: { KEYWORD_MATCHER_ENGINE: "shadow" },
    ctx: { waitUntil: (p) => errPending.push(p) },
    jsSearch: jsSearchDocs,
    wasmLoader: async () => { throw new Error("simulated wasm init failure"); },
    onShadowResult: (r) => errReceipts.push(r),
  });
  await Promise.all(errPending);
  assert.equal(faultShadowHits.length, 1);
  assert.equal(errReceipts[0].match, false);
  assert.match(errReceipts[0].error, /simulated wasm init failure/);

  // 3) Fault-injected wasm mode automatically falls back to JS oracle
  const fallbackHits = await runKeywordMatcherStrangler({
    documents: docs,
    resolved,
    limit: 10,
    familyId: "procurements",
    env: { KEYWORD_MATCHER_ENGINE: "wasm" },
    jsSearch: jsSearchDocs,
    wasmLoader: async () => { throw new Error("simulated wasm crash"); },
  });
  assert.equal(fallbackHits.length, 1);
  assert.equal(fallbackHits[0].object_ref, "procurement:81626S0021001");
});

test("searchKeywordFamilyFromD1 passes shadow ctx cleanly without altering return shape", async () => {
  const doc = sampleDoc();
  const fakeDb = {
    prepare(sql) {
      return {
        bind() {
          return {
            async first() {
              if (sql.includes("keyword_search_families")) {
                return {
                  source: "test-d1",
                  as_of: "2026-12-09T00:00:00Z",
                  source_row_count: 1,
                  indexed_count: 1,
                  coverage_json: "[]",
                };
              }
              return null;
            },
            async all() {
              return { results: [{ document_json: JSON.stringify(doc) }] };
            },
          };
        },
      };
    },
  };

  const pending = [];
  const res = await searchKeywordFamilyFromD1(
    fakeDb,
    "procurements",
    resolveKeywordQuery("mosquitos"),
    { limit: 10, env: { KEYWORD_MATCHER_ENGINE: "shadow" }, ctx: { waitUntil: (p) => pending.push(p) } },
  );
  await Promise.all(pending);
  assert.equal(pending.length, 1);
  assert.equal(res.matches.length, 1);
  assert.equal(res.matches[0].object_ref, "procurement:81626S0021001");
});

test("setCldrEnSplit(1) matches Cloudflare workerd CLDR en-US colon/dot word boundaries while preserving decimals", async () => {
  const wasm = await loadDefaultKeywordMatcherWasm();
  const prevSplit = typeof Intl?.Segmenter === "function"
    && [...new Intl.Segmenter("en-US", { granularity: "word" }).segment("a:b")].filter((s) => s.isWordLike).length > 1;
  try {
    wasm.setCldrEnSplit(true);
    const doc = sampleDoc({
      title: "agency:id:city-university 3.14 example.com school",
      summary: "",
      search_text: "",
    });
    const ev = wasm.matchKeywordDocument(doc, resolveKeywordQuery("school"));
    assert.ok(ev);
    // Tokens under CLDR en-US: ["agency","id","city","university","3.14","example","com","school"] => index 7
    assert.deepEqual(ev.token_offsets, [7, 8]);
    assert.deepEqual(ev.character_offsets, [43, 49]);
  } finally {
    wasm.setCldrEnSplit(prevSplit);
  }
});
