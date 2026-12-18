import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  GOLD_V0_PATH,
  GOLD_V1_PATH,
  extractFeatures,
  generateCandidates,
  loadDefaultErWasm,
  loadGold,
  normalizeErEngine,
  resolveErEngine,
  runErEngine,
  scorePair,
  sha256,
  vendorStem,
  compareSha256WithWasm,
  compareVendorStemsWithWasm,
} from "../entity_resolution/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const GOLD_V2_PATH = path.join(REPO_ROOT, "entity_resolution/eval/gold_v2.jsonl");

function extractGoldRows(loaded) {
  if (Array.isArray(loaded)) return loaded;
  return loaded.cases || loaded.pairs || loaded.records || Object.values(loaded).find(Array.isArray) || [];
}

test("cityscroll-er-wasm matches JS feature extraction and conventional_v2 scoring across gold_v0, gold_v1, and gold_v2", async () => {
  const adapter = await loadDefaultErWasm();
  let totalChecked = 0;

  for (const [label, filePath] of [
    ["gold_v0", GOLD_V0_PATH],
    ["gold_v1", GOLD_V1_PATH],
    ["gold_v2", GOLD_V2_PATH],
  ]) {
    const rows = extractGoldRows(loadGold(fs.readFileSync(filePath, "utf8")));
    assert.ok(rows.length > 0, `${label} must have pairs`);
    const pairs = rows.map((r) => ({ left: r.left, right: r.right, entity_type: r.entity_type }));
    const wasmRows = adapter.scorePairsBatch(pairs, { includeFeatures: true });
    assert.equal(wasmRows.length, rows.length, `${label} length`);

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const jsFeat = extractFeatures(r.left, r.right, { entityType: r.entity_type });
      const jsScore = scorePair(r.left, r.right, jsFeat, { entityType: r.entity_type });
      assert.deepEqual(wasmRows[i].features, jsFeat, `${label}[${i}] features mismatch (${r.pair_id})`);
      assert.deepEqual(wasmRows[i].score, jsScore, `${label}[${i}] score mismatch (${r.pair_id})`);
      totalChecked++;
    }
  }
  assert.ok(totalChecked >= 200, `expected >= 200 gold pairs checked, got ${totalChecked}`);
});

test("cityscroll-er-wasm matches JS vendorStem, sha256Hex, and token_v0 candidate blocking", async () => {
  const adapter = await loadDefaultErWasm();

  const names = [
    "ACME CONSTRUCTION, INC.",
    "Acme Construction L.L.C.",
    "NEW YORK CITY HOUSING AUTHORITY (NYCHA)",
    "Café & Bistro DBA Metro Food Corp.",
    "<b>SMITH &amp; JONES</b> ASSOCIATES, P.C.",
    "  the metropolitan   transit  group limited ",
    "O'BRIEN-SMITH ENGINEERING CO., L.P.",
    "",
  ];
  const stemCmp = compareVendorStemsWithWasm(adapter, names);
  assert.deepEqual(stemCmp.diffs, []);
  for (let i = 0; i < names.length; i++) {
    assert.equal(adapter.vendorStemBatch([names[i]])[0], vendorStem(names[i]));
  }

  const shaInputs = ["", "cityscroll", "café naïve — NYC", JSON.stringify({ a: 1, b: [2, 3] })];
  const shaCmp = compareSha256WithWasm(adapter, shaInputs);
  assert.deepEqual(shaCmp.diffs, []);
  for (const s of shaInputs) {
    assert.equal(adapter.sha256Hex(s), sha256(s));
  }

  const records = [
    { id: "v1", display_name: "ACME CONSTRUCTION INC.", entity_type: "vendor", attrs: { pin: "85624B0001" } },
    { id: "v2", vendor_name: "Acme Construction LLC", entity_type: "vendor", attrs: { epin: "856-24B-0001" } },
    { id: "v3", display_name: "ACME CONSTRUCTOIN INC", entity_type: "vendor" },
    { id: "v4", display_name: "HUDSON BRIDGE ENGINEERING CORP", entity_type: "vendor" },
    { id: "v5", display_name: "HUDSON BRIDGE ENG CORP", entity_type: "vendor" },
    { id: "v6", display_name: "UNIQUE UNMATCHED VENDOR", entity_type: "vendor" },
    { id: "a1", display_name: "Department of Parks and Recreation", entity_type: "agency" },
    { id: "a2", display_name: "NYC Parks", entity_type: "agency" },
  ];
  const jsCands = generateCandidates(records, { entityType: "vendor" });
  const wasmCands = adapter.generateCandidates(records, { entityType: "vendor" });
  assert.equal(wasmCands.length, jsCands.length);
  for (let i = 0; i < jsCands.length; i++) {
    assert.strictEqual(wasmCands[i].left, jsCands[i].left);
    assert.strictEqual(wasmCands[i].right, jsCands[i].right);
    assert.deepEqual(wasmCands[i].shared_keys, jsCands[i].shared_keys);
    assert.equal(wasmCands[i].blocker, jsCands[i].blocker);
  }
});

test("blockAndScore preserves token_v0 order, shared keys and PIN scoring parity", async () => {
  const adapter = await loadDefaultErWasm();
  const records = [
    {
      source_record_id: "ocp-recent-contract-awards:R1",
      display_name: "ACME WIDGETS INC",
      vendor_name: "ACME WIDGETS INC",
      entity_type: "vendor",
      pin: "85624B0001",
    },
    {
      source_record_id: "ocp-recent-contract-awards:R2",
      display_name: "ACME WIDGETS INCORPORATED",
      vendor_name: "ACME WIDGETS INCORPORATED",
      entity_type: "vendor",
      pin: "85624B0002",
    },
    {
      source_record_id: "ocp-recent-contract-awards:R3",
      display_name: "NORTH STAR ANALYTICS LLC",
      vendor_name: "NORTH STAR ANALYTICS LLC",
      entity_type: "vendor",
      pin: "85624B0001",
    },
  ];
  const jsCandidates = generateCandidates(records, {
    blocker: "token_v0",
    entityType: "vendor",
  });
  const jsRows = jsCandidates.map((candidate) => ({
    left_index: records.indexOf(candidate.left),
    right_index: records.indexOf(candidate.right),
    shared_keys: candidate.shared_keys,
    score: scorePair(candidate.left, candidate.right),
  }));
  const wasmRows = adapter.blockAndScore(records, { entityType: "vendor" });
  assert.equal(wasmRows.length, jsRows.length);
  for (let i = 0; i < jsRows.length; i++) {
    assert.equal(wasmRows[i].left_index, jsRows[i].left_index);
    assert.equal(wasmRows[i].right_index, jsRows[i].right_index);
    assert.deepEqual(wasmRows[i].shared_keys, jsRows[i].shared_keys);
    assert.deepEqual(wasmRows[i].score, jsRows[i].score);
  }
  assert.ok(
    wasmRows.some(
      (row) => row.score.method === "scoped_authority_key_equal_v1"
    ),
    "shared PIN attribute should produce an authority-key match"
  );
});

test("runErEngine supports js, shadow, wasm modes and falls back safely to JS on WASM error", async () => {
  assert.equal(normalizeErEngine("WASM"), "wasm");
  assert.equal(normalizeErEngine("shadow"), "shadow");
  assert.equal(normalizeErEngine("bogus", "js"), "js");
  assert.equal(resolveErEngine({ ER_ENGINE: "wasm" }), "wasm");
  assert.equal(resolveErEngine({}), "js");

  const records = [
    { id: "1", display_name: "METROPOLITAN TRANSIT SERVICES INC", entity_type: "vendor" },
    { id: "2", display_name: "Metropolitan Transit Services Corp.", entity_type: "vendor" },
    { id: "3", display_name: "METROPOLITAN TRANSIT SERV INC", entity_type: "vendor" },
  ];

  const jsOut = await runErEngine(records, { engine: "js", includeFeatures: true });
  const telemetry = [];
  const shadowOut = await runErEngine(records, {
    engine: "shadow",
    includeFeatures: true,
    onTelemetry: (ev) => telemetry.push(ev),
  });
  const wasmOut = await runErEngine(records, {
    engine: "wasm",
    includeFeatures: true,
    onTelemetry: (ev) => telemetry.push(ev),
  });

  assert.equal(shadowOut.length, jsOut.length);
  assert.equal(wasmOut.length, jsOut.length);
  for (let i = 0; i < jsOut.length; i++) {
    assert.strictEqual(wasmOut[i].left, jsOut[i].left);
    assert.strictEqual(wasmOut[i].right, jsOut[i].right);
    assert.deepEqual(wasmOut[i].shared_keys, jsOut[i].shared_keys);
    assert.deepEqual(wasmOut[i].score, jsOut[i].score);
    assert.deepEqual(wasmOut[i].features, jsOut[i].features);
  }
  assert.ok(telemetry.some((e) => e.event === "er_shadow" && e.match === true && e.mismatches === 0));
  assert.ok(telemetry.some((e) => e.event === "er_wasm" && e.pairs === jsOut.length));

  // Verify automatic fallback to JS when WASM adapter throws
  const fallbackEvents = [];
  const fallbackOut = await runErEngine(records, {
    engine: "wasm",
    adapter: {
      blockAndScore() {
        throw new Error("simulated wasm trap");
      },
    },
    onTelemetry: (ev) => fallbackEvents.push(ev),
  });
  assert.equal(fallbackOut.length, jsOut.length);
  assert.ok(fallbackEvents.some((e) => e.event === "er_wasm_fallback" && e.stage === "exec"));
});
