import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";

import {
  loadDefaultSearchIndexWasm,
  normalizeSearchIndexEngine,
} from "../src/lib/search_index_wasm.mjs";
import {
  ENGINE_TELEMETRY_EVENT,
  buildEngineTelemetryPoint,
  emitEngineTelemetry,
} from "../src/lib/engine_telemetry.mjs";
import {
  buildWasmQueryGroups,
  hydrateDocsByRange,
  openDocsRangeIndex,
} from "../src/lib/search_index_r2.mjs";
import { encodeDocsRangeArchive } from "../../tools/publish_r2_search_index.mjs";
import { searchKeywordFamilyFromD1 } from "../src/lib/search_read_model.mjs";
import { resolveKeywordQuery } from "../../site/keyword_matcher.mjs";

const WRANGLER_TOML = fs.readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function bytesFromBuffer(buffer) {
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

function makeMeta(docs, indexBin, docsIndexBin, docsRecordsBin) {
  return {
    schema: "cityscroll.search_index_bundle.v1",
    doc_count: docs.length,
    family_count: 1,
    families: {
      procurements: {
        family_idx: 0,
        source: "test-source",
        as_of: "2026-12-09",
        source_row_count: docs.length,
        indexed_count: docs.length,
        coverage: [],
      },
    },
    artifacts: {
      "index.bin": { bytes: indexBin.byteLength, sha256: sha256Hex(indexBin) },
      "docs.index.bin": { bytes: docsIndexBin.byteLength, sha256: sha256Hex(docsIndexBin) },
      "docs.records.bin": { bytes: docsRecordsBin.byteLength, sha256: sha256Hex(docsRecordsBin) },
    },
  };
}

async function makeBundle(adapter, docs, {
  mutateMeta = null,
  mutateIndex = null,
  omitKeys = [],
} = {}) {
  let indexBin = adapter.buildIndexBin(
    docs.map((d) => ({ family: 0, text: [d.title, d.summary, d.search_text].filter(Boolean).join(" ") })),
  );
  if (mutateIndex) indexBin = mutateIndex(indexBin);
  const { indexBytes: docsIndexBin, dataBytes } = encodeDocsRangeArchive(docs);
  const docsRecordsBin = bytesFromBuffer(dataBytes);
  const meta = makeMeta(docs, indexBin, docsIndexBin, docsRecordsBin);
  if (mutateMeta) mutateMeta(meta);
  const objects = new Map([
    ["search/v1/meta.json", meta],
    ["search/v1/index.bin", indexBin],
    ["search/v1/docs.index.bin", docsIndexBin],
    ["search/v1/docs.records.bin", docsRecordsBin],
  ]);
  for (const key of omitKeys) objects.delete(key);
  const stats = { getCalls: 0, rangeCalls: 0, rangeReads: 0 };
  const bucket = {
    async get(key, opts) {
      stats.getCalls += 1;
      if (!objects.has(key)) return null;
      const val = objects.get(key);
      if (val instanceof Uint8Array) {
        if (opts?.range) {
          stats.rangeReads += 1;
          stats.rangeCalls += 1;
          const slice = val.subarray(opts.range.offset, opts.range.offset + opts.range.length);
          return {
            size: val.byteLength,
            async arrayBuffer() {
              return slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
            },
          };
        }
        return {
          size: val.byteLength,
          async arrayBuffer() {
            return val.buffer.slice(val.byteOffset, val.byteOffset + val.byteLength);
          },
        };
      }
      return { async json() { return val; } };
    },
  };
  return { bucket, objects, stats, meta };
}

function mockD1(docs, { fail = false } = {}) {
  const stats = { queries: [] };
  const DB = {
    prepare(sql) {
      stats.queries.push(sql);
      if (fail) throw new Error("simulated D1 read failure");
      return {
        bind() {
          return {
            async first() {
              if (sql.includes("keyword_search_families")) {
                return {
                  source: "test-source",
                  as_of: "2026-12-09",
                  source_row_count: docs.length,
                  indexed_count: docs.length,
                  coverage_json: "[]",
                };
              }
              return null;
            },
            async all() {
              if (sql.includes("keyword_search_fts")) {
                return { results: docs.map((document) => ({ document_json: JSON.stringify(document) })) };
              }
              return { results: [] };
            },
          };
        },
      };
    },
  };
  return { DB, stats };
}

test("Pilot D: cityscroll-search-index-wasm builds, loads, and ranks BM25 candidates with ordinal tie breaks and family filtering", async () => {
  assert.equal(normalizeSearchIndexEngine(null), "d1_fts5");
  assert.equal(normalizeSearchIndexEngine({ SEARCH_INDEX_ENGINE: "shadow_wasm_idx" }), "d1_fts5");
  assert.match(WRANGLER_TOML, /^SEARCH_INDEX_ENGINE = "d1_fts5"$/m);
  assert.equal(normalizeSearchIndexEngine({ SEARCH_INDEX_ENGINE: "WASM_IDX" }), "wasm_idx");
  assert.equal(normalizeSearchIndexEngine({ SEARCH_INDEX_ENGINE: "bogus" }), "d1_fts5");

  const adapter = await loadDefaultSearchIndexWasm();
  const docs = [
    { family: 0, text: "Public School 42 Brooklyn playground renovation" },
    { family: 0, text: "Housing authority rat abatement contract" },
    { family: 1, text: "NYC Schools capital budget hearing" },
    { family: 1, text: "Emergency bridge repair Manhattan" },
    { family: 2, text: "Affordable housing zoning amendment Brooklyn" },
  ];

  const bin = adapter.buildIndexBin(docs);
  assert.ok(bin instanceof Uint8Array && bin.byteLength > 16);
  adapter.loadIndexBin(bin);

  // Single term with plural OR group ("school" OR "schools")
  const qSchool = adapter.queryIndex({ groups: [["school", "schools"]], limit: 100 });
  assert.equal(qSchool.total_hits, 2);
  assert.equal(qSchool.doc_count, 5);
  assert.deepEqual([...qSchool.doc_ids].sort((a, b) => a - b), [0, 2]);

  // Multi-group AND ("housing" AND "brooklyn")
  const qAnd = adapter.queryIndex({ groups: [["housing"], ["brooklyn"]], limit: 100 });
  assert.deepEqual(qAnd.doc_ids, [4]);

  // Family filter
  const qFam = adapter.queryIndex({ groups: [["school", "schools"]], family: 1, limit: 100 });
  assert.deepEqual(qFam.doc_ids, [2]);

  // Miss returns empty
  const qMiss = adapter.queryIndex({ groups: [["nonexistentterm"]], limit: 100 });
  assert.deepEqual(qMiss.doc_ids, []);
  assert.equal(qMiss.total_hits, 0);

  // BM25 ranks repeated-term documents first, breaks score ties by family-local ordinal,
  // and truncates only after ordering.
  const rankedDocs = [
    { family: 0, text: "award award award" },
    { family: 0, text: "award" },
    { family: 0, text: "the quick brown fox award" },
    { family: 0, text: "award award" },
    { family: 0, text: "award award award" },
    { family: 1, text: "award" },
  ];
  adapter.loadIndexBin(adapter.buildIndexBin(rankedDocs));
  const top = adapter.queryIndex({ groups: [["award"]], family: 0, limit: 3 });
  assert.deepEqual(top.doc_ids, [0, 4, 3]);
  assert.equal(top.total_hits, 5);
  const allFamily = adapter.queryIndex({ groups: [["award"]], family: 0, limit: 100 });
  assert.deepEqual(allFamily.doc_ids, [0, 4, 3, 1, 2]);

  // Diacritics fold like unicode61 remove_diacritics 2.
  const accentDocs = [
    { family: 0, text: "Sidewalk Café Renewal" },
    { family: 0, text: "cafe permit" },
  ];
  adapter.loadIndexBin(adapter.buildIndexBin(accentDocs));
  const qCafe = adapter.queryIndex({ groups: [["cafe"]], family: 0, limit: 100 });
  assert.deepEqual([...qCafe.doc_ids].sort((a, b) => a - b), [0, 1]);

  // Broken archives are rejected instead of silently serving a subset.
  assert.throws(() => adapter.loadIndexBin(bin.subarray(0, 8)), /load_index_bin failed/);
  const truncated = bin.slice(0, bin.byteLength - 5);
  assert.throws(() => adapter.loadIndexBin(truncated), /load_index_bin failed/);
  const wrongVersion = bin.slice();
  wrongVersion[4] = 1;
  wrongVersion[5] = 0;
  assert.throws(() => adapter.loadIndexBin(wrongVersion), /load_index_bin failed/);
});

test("Pilot E: emitEngineTelemetry isolates traffic_class=developer, strips unsafe chars, and honors opt-in flag", () => {
  const written = [];
  const envOff = {
    USAGE_ANALYTICS: { writeDataPoint: (pt) => written.push(pt) },
  };
  assert.equal(emitEngineTelemetry(envOff, { engine: "keyword_matcher_wasm" }), false);
  assert.equal(written.length, 0);

  const envOn = {
    ENGINE_TELEMETRY_ENABLED: "true",
    USAGE_ANALYTICS: { writeDataPoint: (pt) => written.push(pt) },
  };
  assert.equal(emitEngineTelemetry(envOn, {
    engine: "search_index_wasm",
    surface: "worker",
    family: "procurements",
    mode: "shadow",
    outcome: "match",
    durationMs: 0.42,
    rows: 100,
    bytes: 4096,
  }), true);
  assert.equal(written.length, 1);
  const pt = written[0];
  assert.equal(pt.blobs[0], ENGINE_TELEMETRY_EVENT);
  assert.equal(pt.blobs[6], "developer");
  assert.deepEqual(pt.doubles, [1, 0.42, 100, 4096]);
  assert.deepEqual(pt.indexes, ["search_index_wasm:shadow"]);

  const sanitized = buildEngineTelemetryPoint({ engine: "bad / engine?", durationMs: -5 });
  assert.equal(sanitized.blobs[2], "badengine");
  assert.equal(sanitized.doubles[1], 0);
});

test("hydrateDocsByRange coalesces scattered reads and rejects missing ids, short reads, invalid JSON, and pin overruns", async () => {
  const docs = Array.from({ length: 6 }, (_, index) => ({
    object_ref: `proc:${index}`,
    title: `School project ${index}`,
    search_text: `school project ${index}`,
  }));
  const { indexBytes, dataBytes } = encodeDocsRangeArchive(docs);
  const rangeIndex = openDocsRangeIndex(indexBytes);
  const data = bytesFromBuffer(dataBytes);
  const calls = [];
  const hydrated = await hydrateDocsByRange(rangeIndex, [5, 4, 3], async (offset, length) => {
    calls.push([offset, length]);
    return data.subarray(offset, offset + length);
  }, { pinnedRecordsBytes: data.byteLength });
  assert.deepEqual(hydrated.documents.map((d) => d.object_ref), ["proc:5", "proc:4", "proc:3"]);
  assert.equal(hydrated.rangeCalls, calls.length);
  assert.ok(hydrated.rangeCalls < 3);

  await assert.rejects(
    () => hydrateDocsByRange(rangeIndex, [99], async () => new Uint8Array()),
    /missing document id 99/,
  );
  await assert.rejects(
    () => hydrateDocsByRange(rangeIndex, [0], async () => data.subarray(0, 1)),
    /short range read/,
  );
  await assert.rejects(
    () => hydrateDocsByRange(rangeIndex, [0], async () => null),
    /missing range read/,
  );
  await assert.rejects(
    () => hydrateDocsByRange(rangeIndex, [0], async (offset, length) => data.subarray(offset, offset + length), {
      pinnedRecordsBytes: 2,
    }),
    /exceeds pinned docs\.records\.bin size/,
  );
  const invalid = data.slice();
  invalid[0] = 0x00;
  await assert.rejects(
    () => hydrateDocsByRange(rangeIndex, [0], async (offset, length) => invalid.subarray(offset, offset + length)),
    /invalid JSON/,
  );
});

test("Pilot D+E wiring: default/retired shadow stays D1-only, wasm_idx matches D1 evidence and currency, and faults fall back to authoritative D1", async () => {
  const adapter = await loadDefaultSearchIndexWasm();
  const docs = [
    {
      object_ref: "proc:1",
      object_type: "procurement",
      domain: "contracts",
      title: "Public School 42 Playground Renovation",
      summary: "Brooklyn schoolyard upgrade · 1234",
      search_text: "public school 42 brooklyn playground renovation",
    },
    {
      object_ref: "proc:2",
      title: "Bridge Structural Maintenance",
      summary: "Manhattan bridge work",
      search_text: "bridge structural maintenance manhattan",
    },
  ];
  const resolved = resolveKeywordQuery("school");

  // 1) The retired shadow token performs zero R2 reads and returns authoritative D1.
  const retiredFixture = await makeBundle(adapter, docs);
  const d1 = mockD1(docs);
  const retiredTelemetry = [];
  const retiredRes = await searchKeywordFamilyFromD1(d1.DB, "procurements", resolved, {
    limit: 50,
    env: {
      SEARCH_INDEX_ENGINE: "shadow_wasm_idx",
      ENGINE_TELEMETRY_ENABLED: "true",
      DATA_PLANE: retiredFixture.bucket,
      USAGE_ANALYTICS: { writeDataPoint: (pt) => retiredTelemetry.push(pt) },
    },
    ctx: { waitUntil: () => { throw new Error("retired shadow must not schedule duplicate work"); } },
  });
  assert.equal(retiredRes.matches.length, 1);
  assert.equal(retiredRes.matches[0].object_ref, "proc:1");
  assert.equal(retiredFixture.stats.getCalls, 0);
  assert.equal(retiredFixture.stats.rangeCalls, 0);
  assert.ok(retiredTelemetry.some((pt) => pt.blobs[2] === "search_index_d1" && pt.blobs[4] === "d1_fts5"));
  assert.ok(!retiredTelemetry.some((pt) => pt.blobs[4] === "shadow"));

  // 2) wasm_idx is authoritative with zero D1 calls and preserves currency normalization.
  const bundle = await makeBundle(adapter, docs);
  const wasmTelemetry = [];
  const wasmRes = await searchKeywordFamilyFromD1(null, "procurements", resolved, {
    limit: 50,
    env: {
      SEARCH_INDEX_ENGINE: "wasm_idx",
      ENGINE_TELEMETRY_ENABLED: "true",
      DATA_PLANE: bundle.bucket,
      USAGE_ANALYTICS: { writeDataPoint: (pt) => wasmTelemetry.push(pt) },
    },
  });
  assert.equal(wasmRes.matches.length, 1);
  assert.equal(wasmRes.matches[0].object_ref, "proc:1");
  assert.equal(wasmRes.matches[0].summary, "Brooklyn schoolyard upgrade · $1,234");
  assert.ok(bundle.stats.rangeReads >= 1);
  assert.ok(wasmTelemetry.some((pt) => pt.blobs[2] === "search_index_wasm" && pt.blobs[4] === "wasm" && pt.blobs[5] === "ok"));

  // 3) Missing family returns the same null-family empty shape as D1.
  const missingFam = await searchKeywordFamilyFromD1(null, "not-a-family", resolved, {
    limit: 50,
    env: { SEARCH_INDEX_ENGINE: "wasm_idx", DATA_PLANE: bundle.bucket },
  });
  assert.deepEqual(missingFam, { family: null, matches: [] });

  // 4) Automatic fallback to D1 when R2 throws in wasm_idx mode
  const brokenR2 = { async get() { throw new Error("simulated R2 outage"); } };
  const fbTelemetry = [];
  const fbRes = await searchKeywordFamilyFromD1(d1.DB, "procurements", resolved, {
    limit: 50,
    env: {
      SEARCH_INDEX_ENGINE: "wasm_idx",
      ENGINE_TELEMETRY_ENABLED: "true",
      DATA_PLANE: brokenR2,
      USAGE_ANALYTICS: { writeDataPoint: (pt) => fbTelemetry.push(pt) },
    },
  });
  assert.equal(fbRes.matches.length, 1);
  assert.equal(fbRes.matches[0].object_ref, "proc:1");
  assert.ok(fbTelemetry.some((pt) => pt.blobs[2] === "search_index_wasm" && pt.blobs[5] === "fallback"));

  // 5) Stale metadata hash, missing pieces, broken archives, and partial reads all
  // preserve authoritative D1 results.
  const staleFixture = await makeBundle(adapter, docs, {
    mutateMeta: (meta) => { meta.artifacts["index.bin"].sha256 = "0".repeat(64); },
  });
  const staleRes = await searchKeywordFamilyFromD1(d1.DB, "procurements", resolved, {
    limit: 50,
    env: { SEARCH_INDEX_ENGINE: "wasm_idx", DATA_PLANE: staleFixture.bucket },
  });
  assert.equal(staleRes.matches.length, 1);
  assert.equal(staleRes.matches[0].object_ref, "proc:1");

  const staleMetaFixture = await makeBundle(adapter, docs, {
    mutateMeta: (meta) => { meta.doc_count = 99; },
  });
  const staleMetaRes = await searchKeywordFamilyFromD1(d1.DB, "procurements", resolved, {
    limit: 50,
    env: { SEARCH_INDEX_ENGINE: "wasm_idx", DATA_PLANE: staleMetaFixture.bucket },
  });
  assert.equal(staleMetaRes.matches.length, 1);

  const missingPieceFixture = await makeBundle(adapter, docs, { omitKeys: ["search/v1/index.bin"] });
  const missingPieceRes = await searchKeywordFamilyFromD1(d1.DB, "procurements", resolved, {
    limit: 50,
    env: { SEARCH_INDEX_ENGINE: "wasm_idx", DATA_PLANE: missingPieceFixture.bucket },
  });
  assert.equal(missingPieceRes.matches.length, 1);

  const brokenArchiveFixture = await makeBundle(adapter, docs, {
    mutateIndex: (indexBin) => {
      const corrupted = indexBin.slice();
      corrupted[0] = 0x00;
      return corrupted;
    },
  });
  const brokenArchiveRes = await searchKeywordFamilyFromD1(d1.DB, "procurements", resolved, {
    limit: 50,
    env: { SEARCH_INDEX_ENGINE: "wasm_idx", DATA_PLANE: brokenArchiveFixture.bucket },
  });
  assert.equal(brokenArchiveRes.matches.length, 1);
  assert.equal(brokenArchiveRes.matches[0].object_ref, "proc:1");

  const partialFixture = await makeBundle(adapter, docs);
  const partialBucket = {
    async get(key, opts) {
      if (key.endsWith("docs.records.bin") && opts?.range) {
        const obj = await partialFixture.bucket.get(key, opts);
        const full = new Uint8Array(await obj.arrayBuffer());
        const short = full.subarray(0, Math.max(0, full.byteLength - 1));
        return { async arrayBuffer() { return short.buffer.slice(short.byteOffset, short.byteOffset + short.byteLength); } };
      }
      return partialFixture.bucket.get(key, opts);
    },
  };
  const partialRes = await searchKeywordFamilyFromD1(d1.DB, "procurements", resolved, {
    limit: 50,
    env: { SEARCH_INDEX_ENGINE: "wasm_idx", DATA_PLANE: partialBucket },
  });
  assert.equal(partialRes.matches.length, 1);
  assert.equal(partialRes.matches[0].object_ref, "proc:1");

  // 6) Missing D1 stays an error even when the WASM path fails.
  await assert.rejects(
    () => searchKeywordFamilyFromD1(null, "procurements", resolved, {
      limit: 50,
      env: { SEARCH_INDEX_ENGINE: "wasm_idx", DATA_PLANE: brokenR2 },
    }),
    /keyword read model unavailable/,
  );

  // Query expansion mirrors the D1 FTS clause shape for plural and hyphenated tokens.
  assert.deepEqual(buildWasmQueryGroups(resolveKeywordQuery("foo_bar")), [["foo_bar", "foo_bars"]]);
  assert.deepEqual(buildWasmQueryGroups(resolveKeywordQuery("mosquitos")), [["mosquitos", "mosquito", "mosquito", "mosquitos"]]);
});
