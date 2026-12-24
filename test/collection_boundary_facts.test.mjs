import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  BOUNDARY_REFERENCE,
  CHECKED_DOCUMENTS,
  RETIRED_CLAIMS,
  ROUTED_SUMMARIES,
  buildCollectionBoundaryFacts,
  documentsLoadingClarity,
  readClarityLoader,
  topLevelSiteDocuments,
  verifyCollectionBoundaryDocumentation,
} from "../tools/collection_boundary_facts.mjs";

test("no third-party Clarity loader is present or configured", () => {
  const loader = readClarityLoader();
  assert.equal(loader.present, false);
  assert.equal(loader.configured, false);
  assert.equal(loader.tag_origin, null);
});

test("no top-level site document or search shell loads Clarity", () => {
  const topLevel = topLevelSiteDocuments();
  const loading = documentsLoadingClarity();
  assert.ok(!topLevel.includes("site/privacy.html"));
  assert.ok(topLevel.includes("site/index.html"));
  assert.deepEqual(loading, []);
});

test("the public projection is exactly two counts over two named periods", () => {
  const published = buildCollectionBoundaryFacts().public_search_usage;
  assert.deepEqual(published.metric_ids, ["searches_run", "searches_returning_records"]);
  assert.deepEqual(published.period_ids, ["last7d", "last30d"]);
  assert.equal(published.schema, "cityscroll.public_search_usage.v1");
});

test("the retention each private path configures is read from its own contract", () => {
  const facts = buildCollectionBoundaryFacts();
  assert.equal(facts.first_party_analytics.retention_days, 90);
  assert.equal(facts.search_execution_receipts.retention_days, 30);
  assert.equal(facts.account_search_history.retention_days, 90);
  assert.equal(facts.account_search_history.max_entries, 25);
});

test("retired absolute claims match the sentences they replaced and not the corrections", () => {
  const retiredStats = "public `/stats` never reads or returns product-use telemetry.";
  assert.ok(RETIRED_CLAIMS.some((claim) => claim.pattern.test(retiredStats)));
  for (const path of CHECKED_DOCUMENTS) {
    const text = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    for (const claim of RETIRED_CLAIMS) {
      assert.doesNotMatch(text, claim.pattern, `${path} / ${claim.pattern.source}`);
    }
  }
});

test("both architecture summaries route to the owned reference", () => {
  const link = BOUNDARY_REFERENCE.split("/").pop();
  for (const path of ROUTED_SUMMARIES) {
    const text = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    assert.ok(text.includes(link), path);
  }
});

test("the owned reference agrees with the committed code", () => {
  assert.deepEqual(verifyCollectionBoundaryDocumentation().findings, []);
});
