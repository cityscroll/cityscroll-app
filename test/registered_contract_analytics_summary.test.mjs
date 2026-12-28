import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  selectRegisteredContractAnalyticsSummary,
  validateRegisteredContractAnalyticsReadModel,
} from "../site/registered_contract_analytics_summary.mjs";

const document = JSON.parse(readFileSync(new URL("../site/data/registered_contract_analytics_summaries.json", import.meta.url)));

test("published registered-contract analytics summary validates and selects without recomputing rows", () => {
  assert.deepEqual(validateRegisteredContractAnalyticsReadModel(document), []);
  assert.equal(document.schema, "cityscroll.registered_contract_analytics_summaries.v1");
  assert.equal(Object.hasOwn(document, "rows"), false);
  const selected = selectRegisteredContractAnalyticsSummary(document, {
    agency: "Department of Parks and Recreation",
    measure: "current",
  });
  assert.equal(selected.found, true);
  assert.equal(selected.population.contract_count, selected.registration_timing.total_contract_count);
  assert.ok(selected.concentration.vendors.length > 0);
  assert.equal(selected.groups, null);
  const all = selectRegisteredContractAnalyticsSummary(document, { groupBy: "agency", measure: "current" });
  assert.ok(all.groups.shown_groups.length > 0);
  assert.equal(all.city_record_coverage.overall.eligible_contract_count > 0, true);
});
