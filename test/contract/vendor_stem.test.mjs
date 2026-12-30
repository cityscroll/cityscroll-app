// Contract test: vendorStem() must return byte-identical output on both sides for every fixture
// case (see docs/drift-inventory.md #5). Vendor-name identity backs watch matching (client) and
// cron replay (worker) — a stemmed mismatch means a subscriber's watch silently stops matching
// notices the site itself considers the same vendor.
//
//   node --test test/contract/vendor_stem.test.mjs   (from the repository root)

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const fixtures = JSON.parse(readFileSync(join(ROOT, "test/contract/fixtures/vendor_stem.json"), "utf8"));

test("fixture set is non-empty", () => {
  assert.ok(fixtures.length > 5, "fixture file looks truncated");
});
