// isLiteralKeyword() decides whether the Alerts quiz's "Narrow by keyword" text is a literal
// single word or quoted phrase (left alone) or non-literal multi-word amount/time/topic
// phrasing (routed through the shared natural-language parser).
//
//   node --test test/quiz_narrow_resolve.test.mjs   (from the repository root)

import { test } from "node:test";
import assert from "node:assert/strict";
import { isLiteralKeyword } from "../site/nl_parse.js";

test("isLiteralKeyword: single words and quoted phrases are literal; multi-word amount/time/topic phrasing is not", () => {
  assert.equal(isLiteralKeyword("asbestos"), true);
  assert.equal(isLiteralKeyword('"community board"'), true);
  assert.equal(isLiteralKeyword("'community board'"), true);
  assert.equal(isLiteralKeyword(""), true);
  assert.equal(isLiteralKeyword("   "), true);
  assert.equal(isLiteralKeyword("education contracts over 200k due in the next 3 months"), false);
  assert.equal(isLiteralKeyword("construction RFPs under $500k"), false);
});
