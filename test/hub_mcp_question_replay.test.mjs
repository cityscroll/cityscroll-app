// Offline pinned replay proving the local MCP connector answers the frozen
// hub question set (18 suggested questions + 33 lead count questions) with
// expected facts and match labels intact.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  RECEIPT_PATH,
  assertCaseLabelsIntact,
  runHubMcpQuestionReplay,
} from "../tools/replay_hub_mcp_questions.mjs";

const committedReceipt = JSON.parse(readFileSync(new URL(`../${RECEIPT_PATH}`, import.meta.url), "utf8"));
const gapDoc = readFileSync(new URL("../docs/leads-connector-question-gaps.md", import.meta.url), "utf8");

test("offline MCP question-set replay passes all answerable questions, records known gaps, and matches its committed receipt", async () => {
  const result = await runHubMcpQuestionReplay();
  assert.equal(result.verdict, "pass");
  assert.equal(result.totals.questions, 51);
  assert.equal(result.totals.passed, 49);
  assert.equal(result.totals.gaps, 2);
  assert.equal(result.totals.failed, 0);
  assert.deepEqual(result, committedReceipt);

  // Every recorded gap must be documented in docs/leads-connector-question-gaps.md with missing fields named.
  for (const gap of result.results.filter((row) => row.status === "gap")) {
    assert.ok(gap.missing_fields.length > 0, `gap ${gap.id} must name missing fields`);
    assert.ok(gapDoc.includes(gap.id), `gap ${gap.id} must be documented in docs/leads-connector-question-gaps.md`);
    for (const field of gap.missing_fields) {
      assert.ok(gapDoc.includes(field), `gap doc must name missing field ${field}`);
    }
  }
});

test("label-integrity guard rejects unlabeled matched cases and withheld labels", () => {
  const missingLabelErrors = [];
  assertCaseLabelsIntact({ cases: [{ id: "case-1", label: null }] }, missingLabelErrors, "missing");
  assert.ok(missingLabelErrors.length > 0);

  const withheldErrors = [];
  assertCaseLabelsIntact({ cases: [{ id: "case-2", label: "shared_name" }, { id: "case-3", label: "contradicted" }] }, withheldErrors, "withheld");
  assert.ok(withheldErrors.length >= 2);

  const cleanErrors = [];
  assertCaseLabelsIntact({ cases: [{ id: "case-4", label: "accepted" }, { id: "case-5", label: "candidate" }] }, cleanErrors, "clean");
  assert.deepEqual(cleanErrors, []);
});
