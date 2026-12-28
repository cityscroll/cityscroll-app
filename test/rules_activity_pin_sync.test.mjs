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

test("the hosted workflow wires district activity rules pin synchronization", () => {
  assert.equal(DISTRICT_ACTIVITY_PIN_DATASET.dataset_id, "district-activity");
  assert.equal(DISTRICT_ACTIVITY_PIN_DATASET.artifact_id, "district-activity");
  assert.equal(DISTRICT_ACTIVITY_PIN_DATASET.vintage_field, "built_at");
  const workflow = readFileSync(join(ROOT, ".github/workflows/first-class-refresh.yml"), "utf8");
  assert.match(workflow, /CITYSCROLL_RULES_FOLLOW_ACTIVITY_PIN: "1"/);
});
