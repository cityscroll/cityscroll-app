// Verifies Latin diacritic recall and printed CT1 contract-number parity
// across organization search, registered-contract browse refinement, and
// vendor contract-record lookup without altering stored display names.

import assert from "node:assert/strict";
import { test } from "node:test";

import { openOrganizationIndex } from "../site/organization_search.mjs";
import {
  ENTRY_SHARD_SCHEMA,
  INDEX_SCHEMA,
  MANIFEST_PATH,
  SOURCES,
  STEMS_SCHEMA,
} from "../site/organization_index_contract.mjs";
import { searchOrganizationsWithDiacriticFallback } from "../worker/src/lib/organization_search_recall.mjs";
import {
  compileRegisteredContractQuery,
  matchesRegisteredContractQuery,
} from "../worker/src/lib/registered_contract_query.mjs";
import {
  contractNameMatches,
  findVendorContractRecord,
} from "../worker/src/vendor_contract_record.mjs";
import { vendorContractDataPlane } from "../worker/test/vendor_contract_record_fixture.mjs";

const SRC = SOURCES[0];
const SRC_CODE = SRC.code;

function makeInMemoryOrgIndex() {
  const generation = "2026-12-31T00:00:00Z";
  const entries = [
    {
      s: "CAFE VERDE",
      n: [["CAFE VERDE LLC", 1]],
      d: [["CAFE VERDE KITCHEN", 1]],
      x: { [SRC_CODE]: { r: 1, l: "2026-01-01", i: ["REC-1"], z: ["11211"] } },
      f: { programme: ["MBE"], borough: ["Brooklyn"], zip: ["11211"] },
    },
    {
      s: "JOSE GOMEZ CONTRACTING",
      n: [["JOSE GOMEZ CONTRACTING INC", 1]],
      d: [],
      x: { [SRC_CODE]: { r: 1, l: "2026-01-01", i: ["REC-2"], z: ["10451"] } },
      f: { programme: ["MBE"], borough: ["Bronx"], zip: ["10451"] },
    },
    {
      s: "PENA DAY CARE CENTER",
      n: [["PENA DAY CARE CENTER INC", 2]],
      d: [["PENA LEARNING HOUSE", 1]],
      x: { [SRC_CODE]: { r: 2, l: "2026-01-01", i: ["REC-3"], z: ["11206"] } },
      f: { programme: ["WBE"], borough: ["Brooklyn"], zip: ["11206"] },
    },
  ];
  const files = new Map([
    [
      MANIFEST_PATH,
      {
        schema: INDEX_SCHEMA,
        generation,
        entry_count: entries.length,
        stems: { path: "data/organizations/stems.json" },
        entry_shards: [{ path: "data/organizations/entries-0.json", first_ordinal: 0, entries: entries.length }],
        id_shards: [],
        sources: [{ id: SRC.id, receipt: { collected_at: generation } }],
      },
    ],
    [
      "data/organizations/stems.json",
      {
        schema: STEMS_SCHEMA,
        generation,
        stems: entries.map((e) => [e.s, 1, false]),
      },
    ],
    [
      "data/organizations/entries-0.json",
      {
        schema: ENTRY_SHARD_SCHEMA,
        generation,
        first_ordinal: 0,
        entries,
      },
    ],
  ]);
  return (path) => {
    if (!files.has(path)) throw new Error(`missing ${path}`);
    return Promise.resolve(files.get(path));
  };
}

test("organization search folds Latin diacritics (composed and decomposed) without altering stored labels", async () => {
  const opened = await openOrganizationIndex(makeInMemoryOrgIndex());
  assert.equal(opened.status, "ok");

  for (const query of ["Peña Day Care Center", "Pen\u0303a Day Care Center", "Pena Day Care Center"]) {
    const res = await searchOrganizationsWithDiacriticFallback(opened, query);
    assert.equal(res.status, "matched", query);
    assert.equal(res.results[0].stem, "PENA DAY CARE CENTER");
    assert.equal(res.results[0].display_name, "PENA DAY CARE CENTER INC");
    assert.equal(res.results[0].match_reason, "exact_name");
  }

  // Multi-diacritic query that would exceed close-spelling edit distance without diacritic folding.
  const multi = await searchOrganizationsWithDiacriticFallback(opened, "José Gómez Contracting");
  assert.equal(multi.status, "matched");
  assert.equal(multi.results[0].stem, "JOSE GOMEZ CONTRACTING");
  assert.equal(multi.results[0].match_reason, "exact_name");

  // Prefix and token recall with diacritics.
  const prefix = await searchOrganizationsWithDiacriticFallback(opened, "Café");
  assert.equal(prefix.status, "matched");
  assert.equal(prefix.results[0].stem, "CAFE VERDE");
  assert.equal(prefix.results[0].match_reason, "prefix");

  const tokens = await searchOrganizationsWithDiacriticFallback(opened, "Gómez José");
  assert.equal(tokens.status, "matched");
  assert.equal(tokens.results[0].stem, "JOSE GOMEZ CONTRACTING");
  assert.equal(tokens.results[0].match_reason, "tokens");

  // Non-matching query remains no_match.
  const miss = await searchOrganizationsWithDiacriticFallback(opened, "Sánchez Plumbing");
  assert.equal(miss.status, "no_match");
});

test("registered contract browse refinement folds Latin diacritics and normalizes printed CT1 contract IDs", () => {
  const rows = [
    {
      prime_contract_id: "CT107120258801626",
      prime_vendor: "PENA DAY CARE CENTER INC",
      agency: "Administration for Children's Services",
      contract_purpose: "Early childhood center operations",
      pin: "06825P0001",
    },
    {
      prime_contract_id: "CT104020260012345",
      prime_vendor: "CAFE VERDE LLC",
      agency: "Department of Education",
      contract_purpose: "Cafeteria equipment maintenance",
      pin: "04026B0012",
    },
  ];

  // Hyphenated printed CT1 contract number matches compact Checkbook prime_contract_id.
  const printedTerms = compileRegisteredContractQuery("CT1-071-20258801626");
  assert.deepEqual(
    rows.filter((r) => matchesRegisteredContractQuery(r, printedTerms)).map((r) => r.prime_contract_id),
    ["CT107120258801626"],
  );

  // Compact CT1 contract number continues to match.
  const compactTerms = compileRegisteredContractQuery("CT107120258801626");
  assert.deepEqual(
    rows.filter((r) => matchesRegisteredContractQuery(r, compactTerms)).map((r) => r.prime_contract_id),
    ["CT107120258801626"],
  );

  // Accented Spanish vendor name matches ASCII Checkbook prime_vendor.
  const accentedVendor = compileRegisteredContractQuery("Peña Day Care");
  assert.deepEqual(
    rows.filter((r) => matchesRegisteredContractQuery(r, accentedVendor)).map((r) => r.prime_contract_id),
    ["CT107120258801626"],
  );

  // Combined accented vendor + printed CT1 contract ID.
  const combined = compileRegisteredContractQuery("Peña CT1-071-20258801626");
  assert.deepEqual(
    rows.filter((r) => matchesRegisteredContractQuery(r, combined)).map((r) => r.prime_contract_id),
    ["CT107120258801626"],
  );

  // Mismatched contract ID does not match.
  const wrongId = compileRegisteredContractQuery("CT1-071-99999999999");
  assert.deepEqual(rows.filter((r) => matchesRegisteredContractQuery(r, wrongId)), []);
});

test("vendor contract record lookup folds Latin diacritics in slug, stem fallback, and token matching", async () => {
  assert.equal(contractNameMatches("PENA DAY CARE CENTER INC", ["peña", "day"]), true);
  assert.equal(contractNameMatches("CAFE VERDE LLC", ["café", "verde"]), true);
  assert.equal(contractNameMatches("CAFE VERDE LLC", ["sánchez"]), false);

  const env = vendorContractDataPlane();
  const found = await findVendorContractRecord(env, "Nórth Píer Builders Inc");
  assert.ok(found);
  assert.equal(found.record.document.name, "NORTH PIER BUILDERS INC");
});
