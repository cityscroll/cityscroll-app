import { test } from "node:test";
import assert from "node:assert/strict";
import { entityChipHTML, entityRouteRef } from "../site/entity_pivot.mjs";


test("vendor pivot confidence gate keeps review-only refs plain", () => {
  const ref = entityRouteRef("vendor", "General Dynamics Information Technology Inc");
  const accepted = entityChipHTML({ ref, label: "General Dynamics Information Technology Inc", link_confidence: "strong" });
  const review = entityChipHTML({ ref, label: "General Dynamics Information Technology Inc", link_confidence: "review" });
  assert.match(accepted, /href="\/vendors\/GENERAL%20DYNAMICS%20INFORMATION%20TECHNOLOGY\/"/);
  assert.match(accepted, /data-affordance-role="navigate"/);
  assert.doesNotMatch(accepted, /◆/);
  assert.doesNotMatch(review, /href="\/vendors\//);
  assert.match(review, /General Dynamics Information Technology Inc/);
});
