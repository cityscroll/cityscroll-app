import assert from "node:assert/strict";
import test from "node:test";

import { handleSearch, workerFederatedSearch } from "../worker/src/search.mjs";
import { committedKeywordSearchDb } from "./helpers/keyword_search_d1.mjs";

const PROCUREMENT_ID = "procurement:contract:CT107120258801626";
const IDENTIFIERS = ["CT107120258801626", "07124E0044001"];

async function servedSearch(query) {
  const env = { DB: committedKeywordSearchDb() };
  const request = new Request(`https://api.cityscroll.test/search?q=${encodeURIComponent(query)}`);
  const response = await handleSearch(request, env, { federatedProvider: workerFederatedSearch(env) });
  assert.equal(response.status, 200, query);
  return response.json();
}

function matchingRecords(value, output = []) {
  if (Array.isArray(value)) {
    for (const item of value) matchingRecords(item, output);
  } else if (value && typeof value === "object") {
    if (value.object_ref === PROCUREMENT_ID || value.procurement_id === PROCUREMENT_ID) {
      output.push(value);
    } else {
      for (const child of Object.values(value)) matchingRecords(child, output);
    }
  }
  return output;
}

function distinctMatchingObjectRefs(value) {
  return new Set(matchingRecords(value).map((record) => record.object_ref || record.procurement_id)).size;
}

test("served exact procurement identifier searches return one canonical result", async () => {
  for (const identifier of IDENTIFIERS) {
    const payload = await servedSearch(identifier);
    assert.equal(payload.results.length, 1, identifier);
    assert.equal(payload.federated.results.length, 1, identifier);
    assert.ok(payload.lanes.some((lane) => lane.cards.some((card) => card.object_ref === PROCUREMENT_ID)), identifier);
    assert.equal(distinctMatchingObjectRefs(payload), 1, identifier);
  }
});
