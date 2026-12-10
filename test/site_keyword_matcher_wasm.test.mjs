import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  keywordTextMatches,
  matchKeywordDocument,
  resolveKeywordQuery,
  searchKeywordDocuments,
} from "../site/keyword_matcher.mjs";
import {
  createSiteKeywordSearch,
  loadSiteKeywordMatcherWasm,
  resolveSiteKeywordEngine,
  shouldUseNodeFsSiteWasmLoader,
} from "../site/keyword_matcher_wasm.mjs";

const CORPUS = Object.freeze([
  {
    object_ref: "procurement:81626S0021001",
    title: "Pesticides and Mosquito Control Products",
    summary: "Products used by the Health Department.",
    search_text: "Pesticides and Mosquito Control Products Health Department",
    source_observation_refs: ["notice:20260710020"],
  },
  {
    object_ref: "procurement:2026-edu-01",
    title: "Public Education Modernization RFP",
    summary: "Classroom technology upgrades across Brooklyn.",
    search_text: "Public Education Modernization RFP Brooklyn",
    source_observation_refs: ["notice:20260801001"],
  },
  {
    object_ref: "land_use_project:P2026K0001",
    title: "Community Rat Management Plan",
    summary: "Integrated rate strategy is not a rat hit, but city rats are.",
    search_text: "Community Rat Management Plan agency:id:health example.com 3.14",
    source_observation_refs: ["land:P2026K0001"],
  },
  {
    object_ref: "procurement:2026-rate-02",
    title: "Indirect Rate Implementation Services",
    summary: "Waterfront strategy and ratio study for accreditation.",
    search_text: "Indirect Rate Implementation Services strategy ratio",
    source_observation_refs: ["notice:20260802002"],
  },
]);

test("site/keyword_matcher_wasm.wasm stays byte-identical to worker/src/lib/keyword_matcher_wasm.wasm", () => {
  const siteBytes = readFileSync(new URL("../site/keyword_matcher_wasm.wasm", import.meta.url));
  const workerBytes = readFileSync(new URL("../worker/src/lib/keyword_matcher_wasm.wasm", import.meta.url));
  const siteSha = createHash("sha256").update(siteBytes).digest("hex");
  const workerSha = createHash("sha256").update(workerBytes).digest("hex");
  assert.equal(siteSha, workerSha, "site and worker WASM binaries must remain identical");
});

test("resolveSiteKeywordEngine defaults to js and honors query, global, and env opt-ins", () => {
  assert.equal(resolveSiteKeywordEngine({ search: "", globalObj: {}, env: {} }), "js");
  assert.equal(resolveSiteKeywordEngine({ search: "?kw_engine=wasm", globalObj: {}, env: {} }), "wasm");
  assert.equal(resolveSiteKeywordEngine({ search: "?kw_engine=shadow", globalObj: {}, env: {} }), "shadow");
  assert.equal(resolveSiteKeywordEngine({ search: "?kw_engine=bogus", globalObj: {}, env: {} }), "js");
  assert.equal(
    resolveSiteKeywordEngine({ search: "", globalObj: { __CITYSCROLL_KW_ENGINE__: "wasm" }, env: {} }),
    "wasm",
  );
  assert.equal(
    resolveSiteKeywordEngine({ search: "", globalObj: {}, env: { SITE_KEYWORD_MATCHER_ENGINE: "shadow" } }),
    "shadow",
  );
  assert.equal(shouldUseNodeFsSiteWasmLoader({ metaUrl: "https://cityscroll.org/keyword_matcher_wasm.mjs", proc: { versions: { node: "24.0.0" } } }), false);
  assert.equal(shouldUseNodeFsSiteWasmLoader({ metaUrl: "file:///tmp/x.mjs", proc: { versions: { node: "24.0.0" } } }), true);
});

test("default js mode never loads WASM and matches site/keyword_matcher.mjs", async () => {
  let fetches = 0;
  const search = createSiteKeywordSearch({
    engine: "js",
    fetchImpl: async () => {
      fetches += 1;
      throw new Error("should not fetch in js mode");
    },
  });
  const resolved = resolveKeywordQuery("school");
  const hits = await search.searchKeywordDocuments(CORPUS, resolved, { limit: 8 });
  assert.equal(fetches, 0);
  assert.deepEqual(hits, searchKeywordDocuments(CORPUS, resolved, { limit: 8 }));
});

test("opt-in wasm mode matches site/keyword_matcher.mjs across search, match, and text queries", async () => {
  const search = createSiteKeywordSearch({ engine: "wasm" });
  for (const query of ["mosquitos", "school", "rat", "rats", "rate", "classroom technology", "nonexistent"]) {
    const resolved = resolveKeywordQuery(query);
    const oracleHits = searchKeywordDocuments(CORPUS, resolved, { limit: 8 });
    const wasmHits = await search.searchKeywordDocuments(CORPUS, resolved, { limit: 8 });
    assert.deepEqual(wasmHits, oracleHits, `searchKeywordDocuments parity failed for "${query}"`);

    for (const doc of CORPUS) {
      assert.deepEqual(
        await search.matchKeywordDocument(doc, resolved),
        matchKeywordDocument(doc, resolved),
        `matchKeywordDocument parity failed for "${query}" on ${doc.object_ref}`,
      );
      assert.equal(
        await search.keywordTextMatches(doc.title, resolved),
        keywordTextMatches(doc.title, resolved),
        `keywordTextMatches parity failed for "${query}" on ${doc.object_ref}`,
      );
    }
  }
});

test("opt-in shadow mode reports match:true and returns the authoritative JS oracle result", async () => {
  const reports = [];
  const search = createSiteKeywordSearch({
    engine: "shadow",
    onShadow(report) { reports.push(report); },
  });
  const resolved = resolveKeywordQuery("school");
  const hits = await search.searchKeywordDocuments(CORPUS, resolved, { limit: 8 });
  assert.deepEqual(hits, searchKeywordDocuments(CORPUS, resolved, { limit: 8 }));
  assert.equal(reports.length, 1);
  assert.equal(reports[0].match, true);
  assert.equal(reports[0].oracle_hits, 1);
  assert.equal(reports[0].wasm_hits, 1);
});

test("browser fetch path instantiates WASM and broken fetch transparently falls back to JS", async () => {
  const rawBytes = readFileSync(new URL("../site/keyword_matcher_wasm.wasm", import.meta.url));
  let fetchCalls = 0;
  const wasm = await loadSiteKeywordMatcherWasm({
    wasmUrl: "https://cityscroll.org/keyword_matcher_wasm.wasm",
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response(rawBytes, {
        status: 200,
        headers: { "content-type": "application/wasm" },
      });
    },
  });
  assert.equal(fetchCalls, 1);
  const resolved = resolveKeywordQuery("mosquitos");
  assert.deepEqual(
    wasm.searchKeywordDocuments(CORPUS, resolved, { limit: 8 }),
    searchKeywordDocuments(CORPUS, resolved, { limit: 8 }),
  );

  // Broken fetch transparently falls back to JS oracle
  const fallbackSearch = createSiteKeywordSearch({
    engine: "wasm",
    wasmUrl: "https://cityscroll.org/missing.wasm",
    fetchImpl: async () => new Response("not found", { status: 404 }),
  });
  const fallbackHits = await fallbackSearch.searchKeywordDocuments(CORPUS, resolved, { limit: 8 });
  assert.deepEqual(fallbackHits, searchKeywordDocuments(CORPUS, resolved, { limit: 8 }));
});
