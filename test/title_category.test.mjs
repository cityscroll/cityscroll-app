// Offline contract tests for title-to-category estimation on uncategorized open notices.
// Uses compact synthetic fixtures to verify tokenization, training, confidence gating,
// graceful degradation when no model asset is loaded, and strict non-overwrite behavior.

import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_ALPHA,
  DEFAULT_CONFIDENCE_THRESHOLD,
  ESTIMATED_CATEGORY_STATUS,
  TITLE_CATEGORY_MODEL_SCHEMA,
  TITLE_CATEGORY_RECEIPT_SCHEMA,
  attachEstimatedCategories,
  attachEstimatedCategoryToNotice,
  estimateCategoryFromTitle,
  tokenizeTitle,
} from "../tools/lib/title_category.mjs";
import { buildModelFromRfxRows } from "../tools/build_title_category_model.mjs";
import {
  MONEY_OPEN_NOTICE_OPTIONAL_FIELDS,
  isValidEstimatedCommodityCategory,
} from "../tools/lib/money_open_solicitations_contract.mjs";
import { projectMoneyOpenPostingFact } from "../tools/lib/money_open_posting_facts.mjs";

const SYNTHETIC_MODEL = Object.freeze({
  schema: TITLE_CATEGORY_MODEL_SCHEMA,
  model_version: "synthetic-nb-fixture-v1",
  generated_at: "2026-12-23",
  alpha: DEFAULT_ALPHA,
  log_alpha: Math.round(10_000 * Math.log(DEFAULT_ALPHA)) / 10_000,
  prior_power: 0.5,
  min_df: 1,
  confidence_threshold: DEFAULT_CONFIDENCE_THRESHOLD,
  train_rows: 10,
  vocab_size: 8,
  category_count: 2,
  categories: [
    ["116", "Plumbing Services", -0.3466, 3.0],
    ["351", "IT Consulting", -0.3466, 3.0],
  ],
  postings: {
    plumbing: [0, 12],
    "plumbing services": [0, 10],
    general: [0, 4, 1, 4],
    cybersecurity: [1, 12],
    cloud: [1, 10],
  },
});

test("tokenizer extracts lowercase unigrams and bigrams and drops stop words and pure codes", () => {
  const tokens = tokenizeTitle("IDIQ General Plumbing Services at Various NYCHA Developments 82627B0015");
  assert.ok(tokens.includes("plumbing"));
  assert.ok(tokens.includes("plumbing services"));
  assert.equal(tokens.includes("at"), false);
  assert.equal(tokens.includes("82627b0015"), false);
});

test("degrades gracefully when no static model asset is provided", () => {
  const notice = {
    request_id: "20261220001",
    short_title: "IDIQ General Plumbing Services at Various NYCHA Developments",
  };
  assert.equal(estimateCategoryFromTitle(notice.short_title, null), null);
  assert.equal(estimateCategoryFromTitle(notice.short_title, undefined), null);
  assert.deepEqual(attachEstimatedCategoryToNotice(notice, null), notice);

  const batch = attachEstimatedCategories([notice], null);
  assert.deepEqual(batch.notices, [notice]);
  assert.equal(batch.summary.estimated, 0);
  assert.equal(batch.summary.uncategorized, 1);
});

test("never overwrites a matched category and only attaches estimated_commodity_category when confident", () => {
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
  const kept = attachEstimatedCategoryToNotice(matchedNotice, SYNTHETIC_MODEL);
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
  const estimated = attachEstimatedCategoryToNotice(uncategorizedNotice, SYNTHETIC_MODEL);
  assert.deepEqual(estimated.main_commodity_category, uncategorizedNotice.main_commodity_category);
  assert.ok(estimated.estimated_commodity_category, "confident title must receive an estimated category");
  assert.equal(estimated.estimated_commodity_category.status, ESTIMATED_CATEGORY_STATUS);
  assert.equal(estimated.estimated_commodity_category.label, "Plumbing Services");
  assert.ok(estimated.estimated_commodity_category.confidence >= SYNTHETIC_MODEL.confidence_threshold);
  assert.equal(isValidEstimatedCommodityCategory(estimated.estimated_commodity_category), true);
  assert.ok(MONEY_OPEN_NOTICE_OPTIONAL_FIELDS.includes("estimated_commodity_category"));

  // Ambiguous / unknown title produces no estimate.
  const vague = attachEstimatedCategoryToNotice({
    request_id: "20261220003",
    short_title: "General Notice Update",
  }, SYNTHETIC_MODEL);
  assert.equal(vague.estimated_commodity_category, undefined);
  assert.equal(estimateCategoryFromTitle("", SYNTHETIC_MODEL), null);
});

test("synthetic RFx training produces a valid model receipt and posting-fact parity", () => {
  const syntheticRows = [
    ...Array.from({ length: 12 }, (_, idx) => ({
      rfp_id: `PLUMB-${idx + 1}`,
      epin: `80126B00${String(idx + 1).padStart(2, "0")}`,
      procurement_name: `Plumbing Services Pipe Valve Repair Phase ${idx + 1}`,
      main_commodity: "Plumbing Services",
      release_date: "2026-12-10",
      due_date: "2026-12-30",
      rfx_status: "Released",
    })),
    ...Array.from({ length: 12 }, (_, idx) => ({
      rfp_id: `IT-${idx + 1}`,
      epin: `85826B00${String(idx + 1).padStart(2, "0")}`,
      procurement_name: `Enterprise Cloud Cybersecurity Consulting Phase ${idx + 1}`,
      main_commodity: "IT Consulting",
      release_date: "2026-12-10",
      due_date: "2026-12-30",
      rfx_status: "Released",
    })),
  ];
  const openDoc = {
    open_as_of: "2026-12-23",
    notices: [
      {
        request_id: "20261220010",
        short_title: "Plumbing Services Pipe Valve Maintenance",
        due_date: "2026-12-30T10:00:00.000",
        agency_name: "Housing Authority",
        type_of_notice_description: "Solicitation",
      },
      {
        request_id: "20261220011",
        short_title: "Enterprise Cloud Cybersecurity Advisory",
        due_date: "2026-12-30T10:00:00.000",
        agency_name: "Office of Technology and Innovation",
        type_of_notice_description: "Solicitation",
      },
    ],
  };

  const built = buildModelFromRfxRows(syntheticRows, { openDoc, minDf: 2 });
  assert.equal(built.model.schema, TITLE_CATEGORY_MODEL_SCHEMA);
  assert.equal(built.receipt.schema, TITLE_CATEGORY_RECEIPT_SCHEMA);
  assert.equal(built.receipt.counts.train + built.receipt.counts.held_out, built.receipt.counts.total_labeled);

  const { notices, summary } = attachEstimatedCategories(openDoc.notices, built.model);
  assert.equal(summary.total, 2);
  assert.equal(summary.estimated, 2);
  const fact = projectMoneyOpenPostingFact(notices[0]);
  assert.deepEqual(fact.estimated_commodity_category, notices[0].estimated_commodity_category);
});
