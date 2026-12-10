import test from "node:test";
import assert from "node:assert/strict";

import {
  loadDefaultSearchIndexWasm,
  normalizeSearchIndexEngine,
} from "../src/lib/search_index_wasm.mjs";
import {
  ENGINE_TELEMETRY_EVENT,
  buildEngineTelemetryPoint,
  emitEngineTelemetry,
} from "../src/lib/engine_telemetry.mjs";
import { encodeDocsRangeArchive } from "../../tools/publish_r2_search_index.mjs";
import { searchKeywordFamilyFromD1 } from "../src/lib/search_read_model.mjs";
import { resolveKeywordQuery } from "../../site/keyword_matcher.mjs";

test("Pilot D: cityscroll-search-index-wasm builds, loads, and queries CNF groups and families with 100% parity", async () => {
  assert.equal(normalizeSearchIndexEngine(null), "d1_fts5");
  assert.equal(normalizeSearchIndexEngine({ SEARCH_INDEX_ENGINE: "shadow_wasm_idx" }), "shadow_wasm_idx");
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
  assert.deepEqual(qSchool.doc_ids, [0, 2]);
  assert.equal(qSchool.total_hits, 2);
  assert.equal(qSchool.doc_count, 5);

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

test("Pilot D+E wiring: searchKeywordFamilyFromD1 runs shadow_wasm_idx, wasm_idx, automatic D1 fallback, and emits telemetry", async () => {
  const adapter = await loadDefaultSearchIndexWasm();
  const docs = [
    {
      object_ref: "proc:1",
      title: "Public School 42 Playground Renovation",
      summary: "Brooklyn schoolyard upgrade",
      search_text: "public school 42 brooklyn playground renovation",
    },
    {
      object_ref: "proc:2",
      title: "Bridge Structural Maintenance",
      summary: "Manhattan bridge work",
      search_text: "bridge structural maintenance manhattan",
    },
  ];
  const indexBin = adapter.buildIndexBin(
    docs.map((d) => ({ family: 0, text: [d.title, d.summary, d.search_text].filter(Boolean).join(" ") })),
  );
  const { indexBytes: docsIndexBin, dataBytes: docsRecordsBin } = encodeDocsRangeArchive(docs);
  const meta = {
    schema: "cityscroll.search_index_bundle.v1",
    doc_count: docs.length,
    families: {
      procurements: {
        family_idx: 0,
        source: "test-source",
        as_of: "2026-12-09",
        source_row_count: 2,
        indexed_count: 2,
        coverage: [],
      },
    },
  };

  const r2Objects = new Map([
    ["search/v1/meta.json", meta],
    ["search/v1/index.bin", indexBin],
    ["search/v1/docs.index.bin", docsIndexBin],
    ["search/v1/docs.records.bin", new Uint8Array(docsRecordsBin.buffer, docsRecordsBin.byteOffset, docsRecordsBin.byteLength)],
  ]);

  let rangeReads = 0;
  const mockR2 = {
    async get(key, opts) {
      if (!r2Objects.has(key)) return null;
      const val = r2Objects.get(key);
      if (val instanceof Uint8Array) {
        if (opts?.range) {
          rangeReads += 1;
          const slice = val.subarray(opts.range.offset, opts.range.offset + opts.range.length);
          return {
            async arrayBuffer() {
              return slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
            },
          };
        }
        return {
          async arrayBuffer() {
            return val.buffer.slice(val.byteOffset, val.byteOffset + val.byteLength);
          },
        };
      }
      return { async json() { return val; } };
    },
  };

  const mockDb = {
    prepare(sql) {
      return {
        bind() {
          return {
            async first() {
              if (sql.includes("keyword_search_families")) {
                return { source: "test-source", as_of: "2026-12-09", source_row_count: 2, indexed_count: 2, coverage_json: "[]" };
              }
              return null;
            },
            async all() {
              if (sql.includes("keyword_search_fts")) {
                return { results: [{ document_json: JSON.stringify(docs[0]) }] };
              }
              return { results: [] };
            },
          };
        },
      };
    },
  };

  const resolved = resolveKeywordQuery("school");
  const telemetry = [];
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p) };

  // 1) shadow_wasm_idx: D1 authoritative + off-critical-path WASM shadow + telemetry
  const shadowRes = await searchKeywordFamilyFromD1(mockDb, "procurements", resolved, {
    limit: 50,
    env: {
      SEARCH_INDEX_ENGINE: "shadow_wasm_idx",
      ENGINE_TELEMETRY_ENABLED: "true",
      DATA_PLANE: mockR2,
      USAGE_ANALYTICS: { writeDataPoint: (pt) => telemetry.push(pt) },
    },
    ctx,
  });
  await Promise.all(pending);
  assert.equal(shadowRes.matches.length, 1);
  assert.equal(shadowRes.matches[0].object_ref, "proc:1");
  assert.ok(rangeReads >= 1);
  assert.ok(telemetry.some((pt) => pt.blobs[2] === "search_index_wasm" && pt.blobs[4] === "shadow" && pt.blobs[5] === "match"));

  // 2) wasm_idx: authoritative WASM+R2 with ZERO D1 calls (db = null proves D1 untouched!)
  const wasmRes = await searchKeywordFamilyFromD1(null, "procurements", resolved, {
    limit: 50,
    env: {
      SEARCH_INDEX_ENGINE: "wasm_idx",
      ENGINE_TELEMETRY_ENABLED: "true",
      DATA_PLANE: mockR2,
      USAGE_ANALYTICS: { writeDataPoint: (pt) => telemetry.push(pt) },
    },
  });
  assert.equal(wasmRes.matches.length, 1);
  assert.equal(wasmRes.matches[0].object_ref, "proc:1");
  assert.ok(telemetry.some((pt) => pt.blobs[2] === "search_index_wasm" && pt.blobs[4] === "wasm" && pt.blobs[5] === "ok"));

  // 3) Automatic fallback to D1 when R2 throws in wasm_idx mode
  const brokenR2 = { async get() { throw new Error("simulated R2 outage"); } };
  const fbRes = await searchKeywordFamilyFromD1(mockDb, "procurements", resolved, {
    limit: 50,
    env: {
      SEARCH_INDEX_ENGINE: "wasm_idx",
      ENGINE_TELEMETRY_ENABLED: "true",
      DATA_PLANE: brokenR2,
      USAGE_ANALYTICS: { writeDataPoint: (pt) => telemetry.push(pt) },
    },
  });
  assert.equal(fbRes.matches.length, 1);
  assert.ok(telemetry.some((pt) => pt.blobs[2] === "search_index_wasm" && pt.blobs[5] === "fallback"));
});
