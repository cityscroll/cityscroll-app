// PHC-05 — formal public-record consequence of a rulemaking comment.
// Client renderers that used to live in site/app are gone; these tests keep
// the participation-module contract.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  buildRulesParticipationPath,
  buildRuleCommentConsequence,
} from "../site/rules_participation.mjs";

const i18nSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "site", "i18n.js"), "utf8");
const windowStub = { LANG: "en", LANG_META: { en: { intlDate: "en-US" } } };
const { t } = new Function("window", i18nSrc + "\nreturn { t: window.t };")(windowStub);

const NOW = "2026-07-01";

test("A1: buildRuleCommentConsequence returns null for a record with no comment-period evidence at all (never fabricated for a plain hearing)", () => {
  assert.equal(buildRuleCommentConsequence({ stage: "unknown" }, null, { now: NOW }), null);
  assert.equal(buildRuleCommentConsequence({}, null, { now: NOW }), null);
});

test("A2: while open, the consequence stays open", () => {
  const rec = {
    stage: "comment-open",
    agency: "Health and Mental Hygiene",
    title: "Food service grade posting rules",
    nyc_rules: { comment_by_date: "2026-08-15", comment_url: "https://rules.cityofnewyork.us/dohmh-food#comment" },
  };
  const consequence = buildRuleCommentConsequence(rec, null, { now: NOW });
  assert.equal(consequence.open, true);
});

test("A3: a future hearing and the written deadline stay distinct dates", () => {
  const rec = {
    stage: "comment-open",
    nyc_rules: {
      comment_by_date: "2026-08-15",
      comment_url: "https://rules.cityofnewyork.us/x#comment",
      hearing_date: "2026-08-05",
    },
  };
  const consequence = buildRuleCommentConsequence(rec, null, { now: NOW });
  assert.equal(consequence.comment_by_date, "2026-08-15");
  assert.equal(consequence.hearing_date, "2026-08-05");
  assert.notEqual(consequence.comment_by_date, consequence.hearing_date);
});

test("A3: no hearing date is recorded when a rule has no published hearing date", () => {
  const rec = { stage: "comment-open", nyc_rules: { comment_by_date: "2026-08-15", comment_url: "https://rules.cityofnewyork.us/x" } };
  const consequence = buildRuleCommentConsequence(rec, null, { now: NOW });
  assert.equal(consequence.hearing_date, null);
});

test("A4: a closed window keeps the buildRulesParticipationPath null contract (no submission control returned there)", () => {
  const rec = { stage: "comment-open", nyc_rules: { comment_by_date: "2026-06-01" } };
  assert.equal(buildRulesParticipationPath(rec, null, { now: NOW }), null);
});

test("A4: a closed window still carries the public-record consequence without a submission URL", () => {
  const rec = {
    stage: "comment-open",
    agency: "Department of Transportation",
    title: "City-owned bicycle racks",
    nyc_rules: { comment_by_date: "2026-06-01", comment_url: "https://rules.cityofnewyork.us/dot-bikes#comment", hearing_date: "2026-05-20" },
  };
  const consequence = buildRuleCommentConsequence(rec, null, { now: NOW });
  assert.equal(consequence.open, false);
  assert.equal(consequence.submit_url, null);
  assert.equal(consequence.comment_by_date, "2026-06-01");
});

test("A5/A6: sparse case — a comment_url with no date or open-stage evidence never becomes a fabricated closed state", () => {
  const rec = { stage: "unknown", nyc_rules: { comment_url: "https://rules.cityofnewyork.us/x" } };
  assert.equal(buildRuleCommentConsequence(rec, null, { now: NOW }), null);
});

test("A5/A6: an adopted rule with no historical comment evidence renders no consequence receipt", () => {
  const rec = { stage: "effective", agency: "Department of Buildings", title: "Elevator inspection cycle", nyc_rules: { effective_date: "2026-08-01" } };
  const consequence = buildRuleCommentConsequence(rec, null, { now: NOW });
  assert.equal(consequence, null);
});

test("negative rule: the consequence copy makes no promise of a response or a published report", () => {
  const receiptText = t("rule_part_consequence_receipt");
  const forbidden = [/will be answered/i, /will publish/i, /guarantee/i, /report will be/i, /response guaranteed/i];
  for (const pattern of forbidden) {
    assert.doesNotMatch(receiptText, pattern, `consequence copy must not match ${pattern}`);
  }
  assert.match(receiptText, /may be revised/i, "the final-rule effect is stated as conditional, not promised");
});
