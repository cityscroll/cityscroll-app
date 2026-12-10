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
