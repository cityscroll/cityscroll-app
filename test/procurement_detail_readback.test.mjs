import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { withPinnedClock } from "./helpers/test_clock.mjs";
import { renderProcurementDocument, procurementContractWatchHref, procurementVendorFollowHref } from "../site/procurement_document.mjs";
import { buildProcurementSearchDocuments } from "../site/procurement_search_producer.mjs";
import { resolveKeywordQuery, searchKeywordDocuments } from "../site/keyword_matcher.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/procurement-detail-parity/ct107120258801626.json", import.meta.url)));
const model = {
  schema: "cityscroll.shared_procurement_read_model.v1",
  generated_at: null,
  rows: [fixture.object],
  observations: fixture.observations,
  sources: {},
};
const baseline = {
  procurement_id: "procurement:contract:CT107120258801626",
  canonical_id: "procurement:contract:CT107120258801626",
  source_observation_refs: [
    "city_record:20240829105",
    "passport_public_contracts:contract:07124E0044001:5050251",
  ],
  accepted_identity_edges: [
    {
      status: "accepted",
      source_observation_ref: "passport_public_contracts:contract:07124E0044001:5050251",
      basis: "exact_contract_id",
      matched_value: "CT107120258801626",
    },
  ],
  search_rank: [
    "procurement:contract:CT107120258801626",
  ],
  watch_urls: {
    contract: "/following?lens=money&filter=%7B%22procurement_id%22%3A%22procurement%3Acontract%3ACT107120258801626%22%2C%22noticeType%22%3A%22award%22%7D&freq=daily",
    vendor: "/following?lens=entity&filter=%7B%22kind%22%3A%22vendor%22%2C%22name%22%3A%22BHRAGS+HOME+CARE+CORP%22%7D&freq=daily",
  },
};

test("A5: the base procurement document survives missing optional enrichment", async () => {
  await withPinnedClock("2026-09-09T06:33:01.880Z", () => {
    // Core materialized observations remain available; optional lookup inputs do not.
    const html = renderProcurementDocument(fixture.object, fixture.observations, { lookups: {} });
    assert.match(html, /<h1>City Sanctuary Facility for Families with Children, Comfort Inn Sheepsheads Bay<\/h1>/);
    assert.match(html, /CT107120258801626/);
    assert.match(html, /Oct 11, 2023|Jun 30, 2026/);
    assert.doesNotMatch(html, /procurement-opportunity-window|procurement-opportunity-month/);
  });
});

test("A6: identity, search order, and follow URLs match the retained baseline", () => {
  assert.equal(fixture.object.procurement_id, baseline.procurement_id);
  assert.equal(fixture.object.canonical_id, baseline.canonical_id);
  assert.deepEqual(fixture.object.source_observation_refs, baseline.source_observation_refs);
  assert.deepEqual(fixture.object.identity_edges, baseline.accepted_identity_edges);
  const documents = buildProcurementSearchDocuments(model).documents;
  for (const query of ["CT107120258801626", "07124E0044001"]) {
    assert.deepEqual(searchKeywordDocuments(documents, resolveKeywordQuery(query), { limit: 10 }).map((row) => row.object_ref), baseline.search_rank);
  }
  assert.equal(procurementContractWatchHref(fixture.object.procurement_id), baseline.watch_urls.contract);
  assert.equal(procurementVendorFollowHref("BHRAGS HOME CARE CORP"), baseline.watch_urls.vendor);
});

test("A7: rendered procurement detail exposes native keyboard links with no negative tabindex", () => {
  const html = renderProcurementDocument(fixture.object, fixture.observations);
  const links = [...html.matchAll(/<a\b([^>]*)>/g)].map((match) => match[1]);
  const headerSearch = links.filter((attrs) => /\bdocument-nav-search\b/.test(attrs));
  assert.equal(headerSearch.length, 1);
  assert.ok(links.length > headerSearch.length);
  assert.ok(links.every((attrs) => /\bhref=/.test(attrs)));
  assert.equal((html.match(/tabindex=["']-1["']/gi) || []).length, 0);
});
