import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Contract prose that tools/first_class_refresh.mjs copies into
// surfaces[].disclosure. site/data_health_page.mjs renders that sentence
// for every reader. The fresh-empty sentence is fixed in the tool.
const READER_FACING_CONTRACT_FIELDS = [
  "last_known_good_behavior",
  "resident_stale_behavior",
  "resident_unavailable_behavior",
];

// Same identifier pattern as test/standards/resident_surface_catalog.py.
const SNAKE_CASE = /\b[a-z]+(?:_[a-z0-9]+)+\b/g;

test("reader-facing freshness disclosure sentences contain no snake_case identifiers", () => {
  const registry = JSON.parse(readFileSync(new URL("../site/data/source_contracts.json", import.meta.url), "utf8"));
  const leaks = [];
  for (const artifact of registry.first_class_artifacts || []) {
    for (const field of READER_FACING_CONTRACT_FIELDS) {
      const text = String(artifact[field] ?? "");
      assert.ok(text.trim(), `${artifact.id} ${field} is copied into the data-health disclosure`);
      const hits = text.match(SNAKE_CASE);
      if (hits) leaks.push(`${artifact.id} ${field}: ${[...new Set(hits)].join(", ")}`);
    }
  }
  assert.deepEqual(leaks, [], `reader-facing disclosure still names an identifier:\n${leaks.join("\n")}`);
});
