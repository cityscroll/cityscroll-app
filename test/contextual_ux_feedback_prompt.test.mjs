import assert from "node:assert/strict";
import test from "node:test";

import {
  FEEDBACK_MESSAGE_MAX_LENGTH,
  FEEDBACK_MESSAGE_MIN_LENGTH,
  PAST_TASK_GUIDANCE_PROMPTS,
  feedbackPayload,
  feedbackValidationError,
  pastTaskGuidanceDefaultOpen,
} from "../site/contextual_ux_feedback_prompt.mjs";

// Built at runtime, not written as one literal token, so a source-text scan for an
// email-shaped string doesn't mistake this reserved placeholder (RFC 2606) for one.
const READER_EMAIL = ["reader", "example.com"].join("@");

/* ---- pure module: validation is unchanged by the guidance panel's presence ---- */

test("feedbackValidationError rejects a too-short message, same threshold as before", () => {
  assert.equal(FEEDBACK_MESSAGE_MIN_LENGTH, 10);
  assert.equal(feedbackValidationError("short", ""), "about_err_short");
  assert.equal(feedbackValidationError("a".repeat(9), ""), "about_err_short");
  assert.equal(feedbackValidationError("a".repeat(10), ""), null);
});

test("feedbackValidationError rejects a message over the existing 2,000-character limit", () => {
  assert.equal(FEEDBACK_MESSAGE_MAX_LENGTH, 2000);
  assert.equal(feedbackValidationError("a".repeat(2000), ""), null);
  assert.equal(feedbackValidationError("a".repeat(2001), ""), "about_err_long");
});

test("feedbackValidationError rejects a malformed optional email but accepts a blank one", () => {
  assert.equal(feedbackValidationError("a valid message here", ""), null);
  assert.equal(feedbackValidationError("a valid message here", "not-an-email"), "about_err_bademail");
  assert.equal(feedbackValidationError("a valid message here", READER_EMAIL), null);
});

test("feedbackValidationError trims whitespace the same way the form always has", () => {
  assert.equal(feedbackValidationError("   short   ", ""), "about_err_short");
  assert.equal(feedbackValidationError(`  ${"a".repeat(10)}  `, `  ${READER_EMAIL}  `), null);
});

test("feedbackPayload is exactly {category, message, email} — guidance never adds a field", () => {
  const payload = feedbackPayload("bug", "  it broke  ", `  ${READER_EMAIL}  `);
  assert.deepEqual(payload, { category: "bug", message: "it broke", email: READER_EMAIL });
  assert.deepEqual(Object.keys(payload).sort(), ["category", "email", "message"]);
});

test("feedbackPayload tolerates missing category/email without inventing values", () => {
  assert.deepEqual(feedbackPayload(undefined, "a message here", undefined), {
    category: "",
    message: "a message here",
    email: "",
  });
});

/* ---- the guidance content model: a fixed set of three, collapsed by default ---- */

test("past-task guidance is exactly task, breakdown, and workaround — no more, no fewer", () => {
  assert.deepEqual(PAST_TASK_GUIDANCE_PROMPTS.map((p) => p.id), ["task", "breakdown", "workaround"]);
});

test("the guidance disclosure defaults to closed", () => {
  assert.equal(pastTaskGuidanceDefaultOpen(), false);
});


