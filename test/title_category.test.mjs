// Offline contract tests for title-to-category estimation on uncategorized open notices.
// Verifies the committed PASSPort-trained word-count model, its held-out evaluation receipt,
// confidence gating, and strict non-overwrite behavior against matched categories.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  DEFAULT_CONFIDENCE_THRESHOLD,
  ESTIMATED_CATEGORY_STATUS,
  TITLE_CATEGORY_MODEL_SCHEMA,
  TITLE_CATEGORY_RECEIPT_SCHEMA,
  attachEstimatedCategories,
  attachEstimatedCategoryToNotice,
  estimateCategoryFromTitle,
  tokenizeTitle,
} from "../tools/lib/title_category.mjs";
import {
  MONEY_OPEN_NOTICE_OPTIONAL_FIELDS,
  isValidEstimatedCommodityCategory,
} from "../tools/lib/money_open_solicitations_contract.mjs";
import { projectMoneyOpenPostingFact } from "../tools/lib/money_open_posting_facts.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MODEL_PATH = join(ROOT, "site/data/city_wording/title_category_model.json");
const RECEIPT_PATH = join(ROOT, "site/data/city_wording/title_category_receipt.json");
const OPEN_PATH = join(ROOT, "site/data/money_open_solicitations.json");

test("tokenizer extracts lowercase unigrams and bigrams and drops stop words and pure codes", () => {
  const tokens = tokenizeTitle("IDIQ General Plumbing Services at Various NYCHA Developments 82627B0015");
  assert.ok(tokens.includes("plumbing"));
  assert.ok(tokens.includes("plumbing services"));
  assert.equal(tokens.includes("at"), false);
  assert.equal(tokens.includes("82627b0015"), false);
});

test("committed receipt proves held-out confident top-1 >= 80% and open coverage >= 60%", () => {
  const modelText = readFileSync(MODEL_PATH, "utf8");
  const model = JSON.parse(modelText);
  const receipt = JSON.parse(readFileSync(RECEIPT_PATH, "utf8"));

  assert.equal(model.schema, TITLE_CATEGORY_MODEL_SCHEMA);
  assert.equal(receipt.schema, TITLE_CATEGORY_RECEIPT_SCHEMA);
  assert.equal(
    createHash("sha256").update(modelText, "utf8").digest("hex"),
    receipt.model_sha256,
    "receipt model_sha256 must bind the committed model bytes",
  );
  assert.ok(receipt.split && typeof receipt.split.rule === "string");
  assert.ok(receipt.counts.total_labeled >= 10_000);
  assert.equal(receipt.counts.train + receipt.counts.held_out, receipt.counts.total_labeled);
  assert.equal(receipt.threshold, model.confidence_threshold);
  assert.equal(receipt.threshold, DEFAULT_CONFIDENCE_THRESHOLD);

  assert.ok(
    receipt.held_out.confident_top1_accuracy >= 0.80,
    `held-out confident top-1 ${receipt.held_out.confident_top1_accuracy} must be >= 0.80`,
  );
  assert.ok(receipt.held_out.confident_count > 0);
  assert.ok(
    receipt.open_coverage.city_record.covered_share >= 0.60,
    `open City Record covered share ${receipt.open_coverage.city_record.covered_share} must be >= 0.60`,
  );
  assert.ok(
    receipt.open_coverage.combined.covered_share >= 0.60,
    `combined open postings covered share ${receipt.open_coverage.combined.covered_share} must be >= 0.60`,
  );
});

test("never overwrites a matched category and only attaches estimated_commodity_category when confident", () => {
  const model = JSON.parse(readFileSync(MODEL_PATH, "utf8"));
  const matchedNotice = {
    request_id: "20261220001",
    short_title: "IDIQ General Plumbing Services at Various NYCHA Developments",
    main_commodity_category: {
      status: "matched",
      code: "351",
      label: "IT Consulting",
      level: 3,
    },
  };
  const kept = attachEstimatedCategoryToNotice(matchedNotice, model);
  assert.deepEqual(kept.main_commodity_category, matchedNotice.main_commodity_category);
  assert.equal(kept.estimated_commodity_category, undefined);

  const uncategorizedNotice = {
    request_id: "20261220002",
    short_title: "IDIQ General Plumbing Services at Various NYCHA Developments",
    main_commodity_category: {
      status: "not_published",
      state: "missing",
      reason: "pin_not_joined",
    },
  };
  const estimated = attachEstimatedCategoryToNotice(uncategorizedNotice, model);
  assert.deepEqual(estimated.main_commodity_category, uncategorizedNotice.main_commodity_category);
  assert.ok(estimated.estimated_commodity_category, "confident title must receive an estimated category");
  assert.equal(estimated.estimated_commodity_category.status, ESTIMATED_CATEGORY_STATUS);
  assert.equal(estimated.estimated_commodity_category.label, "Plumbing Services");
  assert.ok(estimated.estimated_commodity_category.confidence >= model.confidence_threshold);
  assert.equal(isValidEstimatedCommodityCategory(estimated.estimated_commodity_category), true);
  assert.ok(MONEY_OPEN_NOTICE_OPTIONAL_FIELDS.includes("estimated_commodity_category"));

  // Ambiguous / unknown title produces no estimate.
  const vague = attachEstimatedCategoryToNotice({
    request_id: "20261220003",
    short_title: "General Notice Update",
  }, model);
  assert.equal(vague.estimated_commodity_category, undefined);
  assert.equal(estimateCategoryFromTitle("", model), null);
});

test("replays committed open solicitations and reproduces >= 60% covered share with posting facts parity", () => {
  const model = JSON.parse(readFileSync(MODEL_PATH, "utf8"));
  const openDoc = JSON.parse(readFileSync(OPEN_PATH, "utf8"));
  const { notices, summary } = attachEstimatedCategories(openDoc.notices, model);

  assert.equal(summary.total, openDoc.notices.length);
  assert.equal(summary.exact_matched + summary.estimated, summary.covered);
  assert.equal(summary.covered + summary.uncategorized, summary.total);
  assert.ok(summary.covered_share >= 0.60, `covered_share ${summary.covered_share} must be >= 0.60`);

  const sampleEstimated = notices.find((row) => row.estimated_commodity_category);
  assert.ok(sampleEstimated, "expected at least one estimated open solicitation");
  const fact = projectMoneyOpenPostingFact(sampleEstimated);
  assert.deepEqual(fact.estimated_commodity_category, sampleEstimated.estimated_commodity_category);
});
