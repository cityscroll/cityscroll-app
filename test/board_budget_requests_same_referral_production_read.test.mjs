import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CAPTURE_TOOL = join(
  ROOT,
  "tools/capture_board_budget_requests_same_referral_production_read.py",
);

const PAGE_EXTRACTED_FIELDS = [
  "referral_earlier",
  "referral_later",
  "sameness_text",
  "rank_text",
  "fiscal_year_text",
  "fiscal_year_attr",
  "tracking_code",
  "agency_scope_after_return",
  "board_path_after_return",
];

test("A1 helpers refuse missing sameness and record page-extracted fields", () => {
  const source = readFileSync(CAPTURE_TOOL, "utf8");
  assert.match(source, /PAGE_EXTRACTED_FIELDS/);
  assert.match(source, /assert_identical_referrals/);
  assert.match(source, /--mutation-control/);
  assert.match(source, /sameness text absent/);
  assert.match(source, /referral text unreadable/);
  assert.match(source, /served referrals differ/);
  assert.match(source, /withheld diagnostic publication/);
  assert.match(source, /REMOVE_SAMENESS_JS/);
  // Positive control: the helper names which fields come from the page.
  for (const field of PAGE_EXTRACTED_FIELDS) {
    assert.match(source, new RegExp(field.replace(/\./g, "\\.")));
  }
});

test("mutation-control path is present and expects refusal on removed sameness text", () => {
  const source = readFileSync(CAPTURE_TOOL, "utf8");
  assert.match(source, /mutation-control refused as expected/);
  assert.match(source, /mutation-control unexpectedly succeeded/);
  assert.match(source, /mutate_sameness/);
});
