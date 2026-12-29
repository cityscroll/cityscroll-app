// Every list tool answers with rows at every limit it accepts. Records here are
// as large as the ones the public models hold, and one is larger than a response.
import { test } from "node:test";
import assert from "node:assert/strict";

import { handleMcp, MCP_TOOLS } from "../src/mcp.mjs";
import { createRemoteMcpFixtureEnv } from "./remote_mcp_fixture.mjs";
import { FEDERATED_SEARCH_CAPABILITY_REFERENCE, FEDERATED_SEARCH_PROVIDER_ID } from "../../capabilities/federated_search.mjs";
import { federateUniversalSearch } from "../../site/universal_search_federator.mjs";
import { fitResearchToolPage, researchResponseBytes, RESEARCH_RESPONSE_MAX_BYTES } from "../../capabilities/research_response_limits.mjs";

const filler = (bytes) => "Published detail. ".repeat(Math.ceil(bytes / 18));
const OVERSIZED = 12;

function meeting(index) {
  const id = `community_board:record-${String(index).padStart(3, "0")}`;
  return {
    object_type: "meeting", meeting_id: `meeting:${id}`, source_system: "community_board", source_record_id: id,
    title: `Board meeting ${index}`, event_date: `2026-11-${String((index % 28) + 1).padStart(2, "0")}T18:30:00-05:00`,
    institution_edges: [{ evidence: filler(index === OVERSIZED ? 90_000 : 9_000) }],
    source_receipt: { status: "ok", observed_at: "2026-11-01T12:00:00Z" },
    source_record: { source_system: "community_board", identifier: id },
  };
}

const MEETINGS = {
  schema: "cityscroll.shared_meeting_read_model.v1", version: 1, generated_at: "2026-11-30T12:00:00Z",
  freshness: { checked_at: "2026-11-30T12:00:00Z" },
  sources: { community_board: { status: "available", board_coverage: filler(36_000) } },
  rows: Array.from({ length: 60 }, (_, index) => meeting(index)),
};

function searchDocument(index) {
  const id = String(index).padStart(3, "0");
  return {
    schema: "cityscroll.search_document.v1", object_ref: `agency:id:fixture-${id}`, object_type: "agency", domain: "people",
    canonical_href: `/agencies/fixture-${id}/`, title: `Housing agency ${id}`, summary: "Housing", search_text: `housing ${filler(4_000)}`,
    source_family: "agency_constellation", source_observation_refs: [`agency_constellation:fixture-${id}`],
    process_role: null, observation: null, classification: { method: "fixture", basis: "fixture" },
    provenance: { producer: "agency_search_document.v1" },
  };
}

const federatedProvider = {
  capabilityReference: FEDERATED_SEARCH_CAPABILITY_REFERENCE,
  providerId: FEDERATED_SEARCH_PROVIDER_ID,
  execute: ({ query, limit, scope }) => federateUniversalSearch({
    query, limit, scope,
    lenses: { agencies: { search: async () => ({
      state: "matched", as_of: "2026-11-30T12:00:00Z", count_scope: "query_total", total_matches: 100,
      candidates: Array.from({ length: 100 }, (_, index) => ({
        document: searchDocument(index), local_score: index + 1,
        match_fields: [{ field: "title", matched_term: "housing", source_observation_ref: `agency_constellation:fixture-${String(index).padStart(3, "0")}` }],
      })),
    }) } },
  }),
};

async function call(env, name, args) {
  const response = await handleMcp(new Request("https://api.cityscroll.org/mcp", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }), env, { federatedProvider });
  const body = await response.json();
  assert.equal(body.error, undefined, JSON.stringify(body.error));
  return body.result;
}

const CASES = {
  search_federated: { arguments: { query: "housing" }, id: (row) => row.object_ref, every: 100 },
  search_notices: { arguments: {}, id: (row) => row.request_id },
  browse_contracts: { arguments: {}, id: (row) => row.procurement_id },
  browse_bid_openings: { arguments: {}, id: (row) => row.id, every: 7, maximum: 10 },
  browse_organizations: { arguments: {}, id: (row) => row.id },
  browse_meetings: { arguments: {}, id: (row) => row.meeting_id, every: 60 },
  browse_rules: { arguments: {}, id: (row) => row.title },
  browse_exams: { arguments: { status: "all" }, id: (row) => row.id },
  browse_land_projects: { arguments: {}, id: (row) => row.project_id },
};

test("every public tool that lists rows under a limit is covered here or pages by its own budget", () => {
  const listing = MCP_TOOLS.filter((tool) => tool.outputSchema?.properties?.results && tool.inputSchema.properties.limit).map(({ name }) => name);
  assert.deepEqual(listing.sort(), Object.keys(CASES).sort());
});

for (const [name, item] of Object.entries(CASES)) {
  test(`${name}: rows at every limit, never the size error`, async () => {
    const fixture = createRemoteMcpFixtureEnv();
    fixture.env.ALERT_STATE.store.set("hearings:location:v1", JSON.stringify(MEETINGS));
    try {
      const { minimum, maximum } = MCP_TOOLS.find((tool) => tool.name === name).inputSchema.properties.limit;
      for (let limit = minimum; limit <= maximum; limit += 1) {
        const result = await call(fixture.env, name, { ...item.arguments, limit });
        assert.equal(result.isError, undefined, `limit ${limit}: ${result.content[0].text}`);
        assert.ok(result.structuredContent.results.length >= 1, `limit ${limit} returned no rows`);
        assert.ok(researchResponseBytes(result) <= RESEARCH_RESPONSE_MAX_BYTES, `limit ${limit}`);
        assert.equal(result.structuredContent.pagination.limit, limit);
      }
    } finally { fixture.close(); }
  });
  if (item.every) test(`${name}: pages cut to size still reach every row once`, async () => {
    const fixture = createRemoteMcpFixtureEnv();
    fixture.env.ALERT_STATE.store.set("hearings:location:v1", JSON.stringify(MEETINGS));
    try {
      const seen = [];
      let cursor;
      let omitted = 0;
      do {
        const { structuredContent: page, content } = await call(fixture.env, name, { ...item.arguments, limit: item.maximum ?? 100, ...(cursor ? { cursor } : {}) });
        assert.equal(page.pagination.returned, page.results.length);
        for (const row of page.results) if (row.omitted_fields) {
          omitted += 1;
          assert.deepEqual(row.omitted_fields, ["institution_edges"]);
          assert.match(content[0].text, /Left out: institution_edges/);
        }
        seen.push(...page.results.map(item.id));
        cursor = page.pagination.next_cursor;
      } while (cursor);
      assert.equal(seen.length, item.every);
      assert.equal(new Set(seen).size, item.every);
      assert.equal(omitted, name === "browse_meetings" ? 1 : 0);
    } finally { fixture.close(); }
  });
}

test("a page that already fits is returned as it was", () => {
  const result = { results: [{ id: 1 }], pagination: { returned: 1, truncated: false, next_cursor: null } };
  const present = (page) => ({ content: [], structuredContent: page });
  assert.equal(fitResearchToolPage(result, { present, tool: "browse_rules", cursorFor: () => assert.fail("no cursor is needed") }), result);
});
