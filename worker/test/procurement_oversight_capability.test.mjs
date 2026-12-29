import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  PROCUREMENT_OVERSIGHT_CAPABILITY,
  PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE,
  PROCUREMENT_OVERSIGHT_INDICATORS,
  PROCUREMENT_OVERSIGHT_PROVIDER_ID,
  executeProcurementOversight,
  formatProcurementOversightText,
} from "../../capabilities/procurement_oversight.mjs";
import { MCP_PUBLIC_CAPABILITY_TOOL_BINDINGS, MCP_TOOLS } from "../../capabilities/mcp_tool_declarations.mjs";
import { RESEARCH_RESPONSE_MAX_BYTES, researchResponseBytes } from "../../capabilities/research_response_limits.mjs";
import { handleMcp } from "../src/mcp.mjs";
import {
  PROCUREMENT_OVERSIGHT_HTTP_ADAPTER,
  handleContractClock,
  handleProcurementOversight,
  handleProposedRetroactive,
  projectContractClock,
  selectOpenProposedRetroactive,
  mcpProcurementOversightInput,
  workerProcurementOversight,
} from "../src/procurement_oversight.mjs";
import { createBidLedgerStore } from "../src/bid_openings.mjs";
import worker from "../src/worker.mjs";
import { answeredRecords } from "./remote_mcp_fixture.mjs";

const COMMITTED = JSON.parse(readFileSync(new URL("../../site/data/procurement_oversight_indicators.json", import.meta.url), "utf8"));
const { pages: PAGES } = JSON.parse(readFileSync(new URL("../../site/data/procurement_oversight_pages.json", import.meta.url), "utf8"));
const ORIGIN = "https://api.cityscroll.org";

function get(path, headers = {}) {
  return new Request(`${ORIGIN}${path}`, { method: "GET", headers });
}

async function callTool(args, env = {}) {
  const response = await handleMcp(new Request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.71" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_procurement_oversight", arguments: args } }),
  }), env);
  return (await response.json()).result;
}

async function quietly(run) {
  const original = console.error;
  console.error = () => {};
  try { return await run(); } finally { console.error = original; }
}

test("the HTTP adapter and provider are the ones the capability registers", () => {
  const registered = PROCUREMENT_OVERSIGHT_CAPABILITY.adapters.find(({ kind }) => kind === "http-route");
  assert.equal(PROCUREMENT_OVERSIGHT_HTTP_ADAPTER.id, registered.id);
  assert.equal(PROCUREMENT_OVERSIGHT_HTTP_ADAPTER.route, registered.route);
  assert.equal(PROCUREMENT_OVERSIGHT_HTTP_ADAPTER.capabilityReference, PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE);
  const provider = workerProcurementOversight({});
  assert.equal(provider.providerId, PROCUREMENT_OVERSIGHT_PROVIDER_ID);
  assert.equal(provider.providerId, PROCUREMENT_OVERSIGHT_CAPABILITY.provider.id);
});

test("GET /procurement/oversight answers the first twelve indicators from the committed read model", async () => {
  const response = await handleProcurementOversight(get("/procurement/oversight"), {});
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^application\/json/);
  assert.match(response.headers.get("cache-control"), /public/);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  const body = await response.json();
  assert.deepEqual(body, await executeProcurementOversight(workerProcurementOversight({}), {}));
  assert.deepEqual(body.indicators.map(({ id }) => id), PROCUREMENT_OVERSIGHT_INDICATORS.slice(0, 12));
  assert.equal(body.coverage.next_offset, 12);
  assert.deepEqual(body.coverage.not_returned.map(({ id }) => id), PROCUREMENT_OVERSIGHT_INDICATORS.slice(12));
  assert.equal(body.freshness.as_of, COMMITTED.generated_at);
  assert.equal(body.indicators.at(-1).id, "registration_retroactivity");
  assert.equal(body.indicators.at(-1).page_url, "https://cityscroll.org/oversight/retroactive-registration/");
  for (const indicator of body.indicators) {
    const { page_url: pageUrl, ...published } = indicator;
    assert.deepEqual(published, COMMITTED.indicators[indicator.id].overview);
    // Every finding names a page this site serves.
    const [, , slug] = new URL(pageUrl).pathname.split("/");
    assert.ok(PAGES[slug].html.includes(`<link rel="canonical" href="${pageUrl}">`));
    assert.equal(indicator.source.receipt_sha256, indicator.source.receipts[0].sha256);
  }
});

test("offset returns the remaining indicators, and a bad one is refused", async () => {
  const response = await worker.fetch(get("/procurement/oversight?offset=12"), {}, { waitUntil() {} });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body, await executeProcurementOversight(workerProcurementOversight({}), { offset: 12 }));
  assert.deepEqual(body.indicators.map(({ id }) => id), PROCUREMENT_OVERSIGHT_INDICATORS.slice(12));
  assert.equal(body.coverage.next_offset, null);
  for (const { page_url: pageUrl } of body.indicators) assert.ok(PAGES[new URL(pageUrl).pathname.split("/")[2]], pageUrl);
  const refusal = { ok: false, reason: "invalid-request", field: "offset", accepted: { minimum: 0, maximum: 15, with_indicator: false } };
  for (const query of ["offset=-1", "offset=1.5", "offset=16", "offset=twelve", "offset=1e1", "indicator=renewal_chains&offset=0"]) {
    const invalid = await handleProcurementOversight(get(`/procurement/oversight?${query}`), {});
    assert.equal(invalid.status, 400, query);
    assert.deepEqual(await invalid.json(), refusal, query);
  }
});

test("a domain read from several receipts returns each match count under its status", async () => {
  const response = await worker.fetch(get("/procurement/oversight?indicator=vendor_registry_connections"), {}, { waitUntil() {} });
  assert.equal(response.status, 200);
  const [indicator] = (await response.json()).indicators;
  assert.equal(indicator.source.receipts.length, 5);
  assert.deepEqual(indicator.figures.register_links.by_status.map((row) => row.evidentiary_status), ["accepted", "candidate", "contradicted"]);
  assert.equal(indicator.figures.doing_business.one_name_on_more_than_one_person.evidentiary_status, "homonym");
  assert.ok(indicator.evidence.does_not_establish.length > 0);
  const bids = await (await worker.fetch(get("/procurement/oversight?indicator=bid_competition"), {}, { waitUntil() {} })).text();
  assert.doesNotMatch(bids, /"tax_numbers?":\s*("|\[)/);
});

test("the Worker routes the path, and one indicator returns its detail", async () => {
  const response = await worker.fetch(get("/procurement/oversight?indicator=vendor_exclusion_overlaps"), {}, { waitUntil() {} });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.capability_reference, PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE);
  assert.equal(body.indicator, "vendor_exclusion_overlaps");
  assert.equal(body.indicators.length, 1);
  assert.equal(body.indicators[0].evidence.evidentiary_status, "candidate");
  assert.ok(body.indicators[0].detail.candidate_pairs_by_register_and_match.every((row) => row.evidentiary_status === "candidate"));
});

test("the text representation is negotiated by query or Accept", async () => {
  for (const request of [get("/procurement/oversight?format=text"), get("/procurement/oversight", { accept: "text/plain" })]) {
    const response = await handleProcurementOversight(request, {});
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^text\/plain/);
    assert.equal(await response.text(), formatProcurementOversightText(await executeProcurementOversight(workerProcurementOversight({}), {})));
  }
});

test("an unknown indicator, a wrong method and an unreadable model each get their own status", async () => {
  const invalid = await handleProcurementOversight(get("/procurement/oversight?indicator=bid_rigging"), {});
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { ok: false, reason: "invalid-request", field: "indicator", accepted: [...PROCUREMENT_OVERSIGHT_INDICATORS] });

  const post = await handleProcurementOversight(new Request(`${ORIGIN}/procurement/oversight`, { method: "POST" }), {});
  assert.equal(post.status, 405);
  const preflight = await handleProcurementOversight(new Request(`${ORIGIN}/procurement/oversight`, { method: "OPTIONS" }), {});
  assert.equal(preflight.status, 204);

  const broken = structuredClone(COMMITTED);
  delete broken.indicators.renewal_chains.overview.headline;
  const unavailable = await quietly(() => handleProcurementOversight(get("/procurement/oversight"), { PROCUREMENT_OVERSIGHT_READ_MODEL: broken }));
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get("cache-control"), "no-store");
  assert.equal((await unavailable.json()).availability, "unavailable");
});

test("an injected read model replaces the committed one for the provider", async () => {
  const later = structuredClone(COMMITTED);
  later.generated_at = "2027-01-15";
  const result = await executeProcurementOversight(workerProcurementOversight({ PROCUREMENT_OVERSIGHT_READ_MODEL: later }), {});
  assert.equal(result.freshness.as_of, "2027-01-15");
  const overridden = await executeProcurementOversight(workerProcurementOversight({ PROCUREMENT_OVERSIGHT_READ_MODEL: later }, COMMITTED), {});
  assert.equal(overridden.freshness.as_of, COMMITTED.generated_at);
});

test("the MCP tool is a registered public read with a closed input schema", () => {
  const tool = MCP_TOOLS.find(({ name }) => name === "get_procurement_oversight");
  assert.ok(tool);
  assert.deepEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(tool.inputSchema.properties.indicator.enum, [...PROCUREMENT_OVERSIGHT_INDICATORS]);
  assert.deepEqual([tool.inputSchema.properties.offset.type, tool.inputSchema.properties.offset.minimum, tool.inputSchema.properties.offset.maximum], ["integer", 0, 15]);
  assert.equal(tool.outputSchema.additionalProperties, false);
  assert.deepEqual(tool.outputSchema.required, PROCUREMENT_OVERSIGHT_CAPABILITY.output.fields);
  const binding = MCP_PUBLIC_CAPABILITY_TOOL_BINDINGS.find(({ name }) => name === "get_procurement_oversight");
  assert.equal(binding.capabilityReference, PROCUREMENT_OVERSIGHT_CAPABILITY_REFERENCE);
  assert.equal(binding.operationClass, "read");
  assert.equal(binding.adapterId, PROCUREMENT_OVERSIGHT_CAPABILITY.adapters.find(({ kind }) => kind === "mcp-tool").id);
});

test("tools/call returns the same answer as the provider, inside the research response budget", async () => {
  for (const args of [{}, { offset: 12 }, ...PROCUREMENT_OVERSIGHT_INDICATORS.map((indicator) => ({ indicator }))]) {
    const result = await callTool(args);
    assert.notEqual(result.isError, true, JSON.stringify(args));
    assert.deepEqual(answeredRecords(result.structuredContent), await executeProcurementOversight(workerProcurementOversight({}), mcpProcurementOversightInput(args)));
    assert.ok(result.content[0].text.startsWith(formatProcurementOversightText(result.structuredContent)));
    assert.ok(researchResponseBytes(result) <= RESEARCH_RESPONSE_MAX_BYTES, JSON.stringify(args));
  }
});

test("tools/call refuses an unknown indicator or field instead of answering something else", async () => {
  const unknown = await callTool({ indicator: "bid_rigging" });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /indicator must be one of/);
  for (const [args, message] of [[{ offset: 16 }, /offset must be a whole number/], [{ offset: "12" }, /offset must be a whole number/], [{ offset: 12, indicator: "renewal_chains" }, /offset cannot be used with indicator/]]) {
    const refused = await callTool(args);
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, message);
  }
  const extra = await callTool({ vendor: "Example Vendor" });
  assert.equal(extra.isError, true);
  assert.match(extra.content[0].text, /does not accept field: vendor/);
  assert.throws(() => mcpProcurementOversightInput({ agency: "Example" }), /does not accept field: agency/);
  assert.deepEqual(mcpProcurementOversightInput({ indicator: " renewal_chains ", identifier_limit: 10 }), { indicator: "renewal_chains" });
});

test("the bid figures are the ones published with the bid records, in the route and in the tool", async () => {
  const indicator = structuredClone(COMMITTED.indicators.bid_competition);
  for (const form of ["overview", "detail"]) {
    indicator[form].figures.competition.single_bidder_solicitations += 1;
    indicator[form].vintage = { read_on: "2027-01-04" };
  }
  const env = { BID_LEDGER_STORE: { competition: async () => ({ schema: "cityscroll.bid_ledger_competition.v1", indicator }) } };
  const expected = COMMITTED.indicators.bid_competition.overview.figures.competition.single_bidder_solicitations + 1;
  const all = await (await handleProcurementOversight(get("/procurement/oversight"), env)).json();
  const bids = all.indicators.find(({ id }) => id === "bid_competition");
  assert.deepEqual([bids.figures.competition.single_bidder_solicitations, bids.vintage.read_on], [expected, "2027-01-04"]);
  const others = all.indicators.filter(({ id }) => id !== "bid_competition");
  for (const { page_url: _, ...other } of others) assert.deepEqual(other, COMMITTED.indicators[other.id].overview);
  const tool = (await callTool({ indicator: "bid_competition" }, env)).structuredContent;
  assert.equal(tool.indicators[0].figures.competition.single_bidder_solicitations, expected);

  for (const store of [{ competition: async () => { throw new Error("unavailable"); } }, { competition: async () => ({ schema: "other" }) }]) {
    const kept = await quietly(async () => (await handleProcurementOversight(get("/procurement/oversight?indicator=bid_competition"), { BID_LEDGER_STORE: store })).json());
    const { page_url: _, ...detail } = kept.indicators[0];
    assert.deepEqual(detail, COMMITTED.indicators.bid_competition.detail);
  }
});

test("the published bid figures are read from the data store under their own schema", async () => {
  const asked = [];
  const read = (body) => async (request) => { asked.push(new URL(request.url).pathname); return Response.json(body, { headers: { etag: "one" } }); };
  const document = { schema: "cityscroll.bid_ledger_competition.v1", indicator: {} };
  assert.deepEqual(await createBidLedgerStore({}, { read: read(document) }).competition(), document);
  assert.deepEqual(asked, ["/data/bid-ledger/competition.json"]);
  await assert.rejects(createBidLedgerStore({}, { read: read({ schema: "cityscroll.bid_ledger.v1" }) }).competition(), /unknown shape in competition\.json/);
});

const LIVE = {
  schema: "cityscroll.retroactive_proposed_contracts.v1",
  contracts: [
    {
      request_id: "open-standard",
      agency_name: "Department of Parks and Recreation",
      vendor_name: "North Lawn Care",
      purpose: "Tree pruning",
      epin: "84626P0001",
      max_value: 250000,
      proposed_start_date: "2026-11-01",
      comment_close_date: "2026-12-31",
      procurement_class: "standard",
    },
    {
      request_id: "open-discretionary",
      agency: "Department of Youth and Community Development",
      contractor: "Block Association",
      purpose: "After-school program",
      pin: "260001",
      proposed_maximum: "40000",
      proposed_start_date: "2026-12-01",
      comment_close_date: "2027-01-15",
      council_discretionary: true,
    },
    {
      request_id: "comment-closed",
      agency_name: "Department of Sanitation",
      vendor_name: "Closed Vendor",
      purpose: "Expired window",
      proposed_start_date: "2026-10-01",
      comment_close_date: "2026-12-20",
    },
    {
      request_id: "start-ahead",
      agency_name: "Department of Transportation",
      vendor_name: "Future Vendor",
      purpose: "Start still ahead",
      proposed_start_date: "2027-02-01",
      comment_close_date: "2027-01-20",
    },
    {
      request_id: "closes-today",
      agency_name: "Department of Parks and Recreation",
      vendor_name: "Same Day Vendor",
      purpose: "Window closes today",
      proposed_start_date: "2026-12-15",
      comment_close_date: "2026-12-29",
    },
  ],
};

test("GET /procurement/oversight/proposed-retroactive keeps open windows and drops closed ones", async () => {
  const response = await handleProposedRetroactive(get("/procurement/oversight/proposed-retroactive"), {
    PROPOSED_RETROACTIVE_LIVE: LIVE,
    PROPOSED_RETROACTIVE_AS_OF: "2026-12-29",
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /public/);
  const body = await response.json();
  assert.deepEqual(body.contracts.map((row) => row.requestId), ["open-standard", "open-discretionary", "closes-today"]);
  assert.equal(body.contracts[0].daysRetroactive, 58);
  assert.equal(body.contracts[0].noticePath, "/notices/open-standard/");
  assert.deepEqual(body.citywide, { open: 3, standard: 2, councilDiscretionary: 1 });
  assert.equal(body.agencies[0].agency, "Department of Parks and Recreation");
  assert.equal(body.agencies[0].standard, 2);
  const selected = selectOpenProposedRetroactive(LIVE, "2026-12-29");
  assert.equal(selected.contracts.some((row) => row.requestId === "comment-closed"), false);
  const missing = await quietly(() => handleProposedRetroactive(get("/procurement/oversight/proposed-retroactive"), {}));
  assert.equal(missing.status, 503);
  assert.deepEqual(await missing.json(), { ok: false, reason: "unavailable" });
  const route = await worker.fetch(get("/procurement/oversight/proposed-retroactive"), {
    PROPOSED_RETROACTIVE_LIVE: LIVE,
    PROPOSED_RETROACTIVE_AS_OF: "2026-12-29",
  }, { waitUntil() {} });
  assert.equal(route.status, 200);
});

const CLOCK = {
  schema: "cityscroll.contract_lifecycle_clock.v1",
  as_of: "2026-12-29",
  pending_past_start: {
    as_of: "2026-12-29",
    by_stratum: {
      standard: {
        count: 2,
        by_agency: [{ agency: "Department of Parks and Recreation", count: 2 }],
        top: [{
          pin: "84626P0001",
          contract_id: "CT184626",
          agency: "Department of Parks and Recreation",
          vendor: "North Lawn Care",
          start_date: "2026-10-01",
          received_date: "2026-11-02",
          days_past_start: 89,
          current_amount_usd: "250000.00",
          stratum: "standard",
        }],
      },
      council_or_borough_discretionary: {
        count: 1,
        by_agency: [{ agency: "Department of Youth and Community Development", count: 1 }],
        top: [{
          pin: "260001234",
          agency: "Department of Youth and Community Development",
          vendor: "Block Association",
          start_date: "2026-12-01",
          days_past_start: 28,
          current_amount_usd: "40000",
          stratum: "council_or_borough_discretionary",
        }],
      },
      master_agreement_pool: {
        count: 1,
        by_agency: [{ agency: "Department of Citywide Administrative Services", count: 1 }],
        top: [{
          pin: "85700MA01",
          agency: "Department of Citywide Administrative Services",
          vendor: "Pool Vendor",
          start_date: "2026-06-01",
          received_date: "2026-07-01",
          registration_date: "2026-08-15",
          days_past_start: 211,
          current_amount_usd: "10",
          stratum: "master_agreement_pool",
        }],
      },
    },
  },
  stages: [
    { id: "solicitation_open_window", statutory_name: "Solicitation", from: "publish", to: "due", count: 12, p50: 40, p75: 55, p90: 80, coge_benchmark_days: 50 },
    { id: "solicitation_close_to_comment_or_award", statutory_name: "Evaluation", count: 9, p50: 120, p75: 150, p90: 200, coge_benchmark_days: 130 },
    { id: "comment_or_award_to_pending_receipt", statutory_name: "Oversight", count: 4, p50: 90, p75: 110, p90: 140, coge_benchmark_days: 100 },
    { id: "pending_receipt_to_registration", statutory_name: "Comptroller registration", count: 3, p50: 21, p75: 30, p90: 45, coge_benchmark_days: 30 },
    { id: "start_date_to_registration", statutory_name: "Start date to Comptroller registration", count: 3, p50: 70, p75: 100, p90: 180, coge_benchmark_days: null },
  ],
};

test("GET /procurement/oversight/contract-clock separates pending contracts and reports stage dwell", async () => {
  const response = await handleContractClock(get("/procurement/oversight/contract-clock"), { CONTRACT_CLOCK_LIVE: CLOCK });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /public/);
  const body = await response.json();
  assert.equal(body.schema, "cityscroll.contract_lifecycle_clock.v1");
  assert.deepEqual(body.pendingPastStart.citywide, { standard: 2, discretionary: 1, pool: 1, total: 4 });
  assert.equal(body.pendingPastStart.byStratum.standard.top[0].vendor, "North Lawn Care");
  assert.equal(body.pendingPastStart.byStratum.standard.top[0].days_past_start, 89);
  assert.equal(body.stages[0].id, "solicitation_open_window");
  assert.equal(body.stages[0].p50, 40);
  assert.equal(body.stages[0].p75, 55);
  assert.equal(body.stages[0].coge_benchmark_days, 50);
  assert.equal(body.stages[0].count, 12);
  assert.equal(body.stages[3].id, "pending_receipt_to_registration");
  assert.equal(body.stages[4].coge_benchmark_days, null);
  const one = await handleContractClock(get("/procurement/oversight/contract-clock?pin=84626P0001"), { CONTRACT_CLOCK_LIVE: CLOCK });
  const milestones = await one.json();
  assert.deepEqual(milestones.milestones.map((item) => item.id), ["comptroller_pending"]);
  assert.match(milestones.note, /does not mean they did not happen/);
  const registered = await handleContractClock(get("/procurement/oversight/contract-clock?pin=85700MA01"), { CONTRACT_CLOCK_LIVE: CLOCK });
  assert.deepEqual((await registered.json()).milestones.map((item) => item.id), ["comptroller_pending", "registered"]);
  const absent = projectContractClock({ schema: "other" });
  assert.equal(absent, null);
  const missing = await quietly(() => handleContractClock(get("/procurement/oversight/contract-clock"), {}));
  assert.equal(missing.status, 503);
  const route = await worker.fetch(get("/procurement/oversight/contract-clock"), { CONTRACT_CLOCK_LIVE: CLOCK }, { waitUntil() {} });
  assert.equal(route.status, 200);
});
