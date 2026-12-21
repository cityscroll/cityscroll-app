import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  citywideRulesCount,
  rulesRestatementDivergesFromActivity,
} from "../tools/build_rules_meetings_domain_observations.mjs";
import { DISTRICT_ACTIVITY_PIN_DATASET } from "../tools/lib/linked_release_generation.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("a rules restatement is withheld when the pinned district activity citywide count differs", () => {
  const rules = {
    rows: [
      { id: "a", affected_area: { scope: "citywide" } },
      { id: "b", affected_area: { scope: "local", boroughs: ["Brooklyn"] } },
    ],
  };
  assert.equal(citywideRulesCount(rules), 1);
  assert.equal(rulesRestatementDivergesFromActivity(rules, { citywide: { rules: 1 } }), false);
  assert.equal(rulesRestatementDivergesFromActivity(rules, { citywide: { rules: 2 } }), true);
  assert.equal(rulesRestatementDivergesFromActivity(rules, null), false);
});

test("the warehouse data pull request publishes district activity with the rules snapshot before the read-model rebuild", () => {
  const script = readFileSync(join(ROOT, "ops/dagster/warehouse-data-pr.sh"), "utf8");
  const rulesAt = script.indexOf('refresh "$rules" "$rules_receipt"');
  const buildAt = script.indexOf("tools/build_district_activity.mjs");
  const pinAt = script.indexOf("--only district-activity");
  const rebuildAt = script.indexOf("rebuild-committed-read-models.mjs");
  assert.ok(rulesAt > 0 && buildAt > rulesAt && pinAt > buildAt && rebuildAt > pinAt);
  assert.match(script, /selection="[^"]*\$rules/);
  assert.equal(DISTRICT_ACTIVITY_PIN_DATASET.dataset_id, "district-activity");
  assert.equal(DISTRICT_ACTIVITY_PIN_DATASET.artifact_id, "district-activity");
  assert.equal(DISTRICT_ACTIVITY_PIN_DATASET.vintage_field, "built_at");
  const workflow = readFileSync(join(ROOT, ".github/workflows/first-class-refresh.yml"), "utf8");
  assert.match(workflow, /CITYSCROLL_RULES_FOLLOW_ACTIVITY_PIN: "1"/);
});
