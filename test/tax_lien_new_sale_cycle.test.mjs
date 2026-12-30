// The builder named the 2025 sale, so a new City list would have left the page on
// the old one without a word. It now takes the newest list and stops when that
// sale's dates have not been added.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const builder = readFileSync(new URL("../tools/build_tax_lien_sale_predictions.mjs", import.meta.url), "utf8");

test("the newest sale list is used, and one without its dates stops the build", () => {
  assert.doesNotMatch(builder, /holdout_cycle:/);
  assert.match(builder, /if \(!SCHEDULES\[model\.holdout\.cycle_id\]\) \{\s+throw new Error\(`the City listed a new sale cycle/);
});

test("the summary says when it was read", () => {
  const summary = JSON.parse(readFileSync(new URL("../site/data/tax_lien_sale_summary.json", import.meta.url), "utf8"));
  assert.ok(summary.generated_at >= "2026-12-30");
  assert.equal(summary.latest_cycle.cycle_id, "2025-02-01");
});
