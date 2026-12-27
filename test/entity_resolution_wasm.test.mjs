import test from "node:test";
import assert from "node:assert/strict";

import {
  extractFeatures,
  generateCandidates,
  loadDefaultErWasm,
  normalizeErEngine,
  resolveErEngine,
  runErEngine,
  scorePair,
  sha256,
  vendorStem,
  compareSha256WithWasm,
  compareVendorStemsWithWasm,
} from "../entity_resolution/index.mjs";

const SYNTHETIC_PARITY_PAIRS = [
  {
    pair_id: "syn-pin-truncation",
    entity_type: "vendor",
    left: { display_name: "HNTB New York Engineering and Architecture, P.C.", attrs: { pin: "84124P0003001" } },
    right: { display_name: "HNTB NEW YORK ENGINEERING ARCHITECTURE AND LANDSCAPE ARCHITE", attrs: { pin: "84124P0003001" } },
  },
  {
    pair_id: "syn-pin-epin",
    entity_type: "procurement",
    left: { display_name: "Bridge Design Services", attrs: { pin: "84124P0003001" } },
    right: { display_name: "Bridge Design Registration", attrs: { epin: "841-24-P0003-001" } },
  },
  {
    pair_id: "syn-stem-equal",
    entity_type: "vendor",
    left: { display_name: "CAMBA, Inc." },
    right: { display_name: "CAMBA Incorporated" },
  },
  {
    pair_id: "syn-legal-conflict",
    entity_type: "vendor",
    left: { display_name: "Harbor Builders Inc." },
    right: { display_name: "Harbor Builders LLC" },
  },
  {
    pair_id: "syn-pin-conflict",
    entity_type: "procurement",
    left: { display_name: "Park Reconstruction", attrs: { pin: "84624B0001001" } },
    right: { display_name: "Park Reconstruction", attrs: { pin: "84624B0009999" } },
  },
  {
    pair_id: "syn-typo-proximity",
    entity_type: "vendor",
    left: { display_name: "Manhattan Mechanical Services LLC" },
    right: { display_name: "Manhattan Mechanicol Services LLC" },
  },
  {
    pair_id: "syn-truncation",
    entity_type: "vendor",
    left: { display_name: "Northeast Municipal Infrastructure Consultants Inc." },
    right: { display_name: "Northeast Municipal Infrastructure Consult" },
  },
  {
    pair_id: "syn-abbreviation",
    entity_type: "vendor",
    left: { display_name: "Queens Community Center Services Inc." },
    right: { display_name: "Queens Community Cntr Services Inc." },
  },
  {
    pair_id: "syn-unresolved",
    entity_type: "vendor",
    left: { display_name: "Metro Civic Engineering Group LLC" },
    right: { display_name: "Metro Civic Construction Group LLC" },
  },
  {
    pair_id: "syn-agency-same",
    entity_type: "agency",
    left: { display_name: "Department of Information Technology and Telecommunications" },
    right: { display_name: "Office of Technology and Innovation" },
  },
  {
    pair_id: "syn-agency-diff",
    entity_type: "agency",
    left: { display_name: "Bronx District Attorney" },
    right: { display_name: "Queens District Attorney" },
  },
];

test("cityscroll-er-wasm matches JS feature extraction and conventional_v2 scoring across synthetic parity pairs", async () => {
  const adapter = await loadDefaultErWasm();
  const pairs = SYNTHETIC_PARITY_PAIRS.map((r) => ({ left: r.left, right: r.right, entity_type: r.entity_type }));
  const wasmRows = adapter.scorePairsBatch(pairs, { includeFeatures: true });
  assert.equal(wasmRows.length, SYNTHETIC_PARITY_PAIRS.length);

  for (let i = 0; i < SYNTHETIC_PARITY_PAIRS.length; i++) {
    const r = SYNTHETIC_PARITY_PAIRS[i];
    const jsFeat = extractFeatures(r.left, r.right, { entityType: r.entity_type });
    const jsScore = scorePair(r.left, r.right, jsFeat, { entityType: r.entity_type });
    assert.deepEqual(wasmRows[i].features, jsFeat, `pair[${i}] features mismatch (${r.pair_id})`);
    assert.deepEqual(wasmRows[i].score, jsScore, `pair[${i}] score mismatch (${r.pair_id})`);
  }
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
