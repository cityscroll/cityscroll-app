import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  LEAD_CASE_LABELS,
  LEAD_MISMATCH_KINDS,
  LEAD_NOT_A_FINDING,
  LEADS_LIMITS,
  LEADS_MAX_RESPONSE_BYTES,
  leadPageUrl,
} from "../../capabilities/leads.mjs";
import { MCP_TOOLS } from "../../capabilities/mcp_tool_declarations.mjs";
import { LEAD_SOURCES } from "../../capabilities/record_dates.mjs";
import { RESEARCH_RESPONSE_MAX_BYTES, researchResponseBytes } from "../../capabilities/research_response_limits.mjs";
import { handleLeads } from "../src/leads.mjs";
import { handleMcp } from "../src/mcp.mjs";
import worker from "../src/worker.mjs";
import { LEAD_CASES_FIXTURE_COMMIT, LEAD_CASES_FIXTURE_COUNT, LEAD_CASES_FIXTURE_LEAD, leadCaseFiles, leadCaseGroup } from "./leads_fixture.mjs";
import { vendorPaymentsDataPlane } from "./vendor_payments_fixture.mjs";

const FIXTURE = JSON.parse(readFileSync(new URL("../../test/fixtures/leads/leads.json", import.meta.url), "utf8"));
const COMMITTED = JSON.parse(readFileSync(new URL("../../site/data/leads.json", import.meta.url), "utf8"));
const COMMIT = "a".repeat(40);
const NAMES = "names-in-both-registers";
const UNLISTED = "orders-and-payments-differ";
const sha = (text) => createHash("sha256").update(text).digest("hex");

/** Worker settings over the synthetic lead file, with a data store that serves `files`. Without `files`, no case file is published. */
function settings({ files = leadCaseFiles(), leads = FIXTURE } = {}) {
  return { ...vendorPaymentsDataPlane({ payments: false, files: files ?? {} }), LEADS_READ_MODEL: leads, GIT_COMMIT_SHA: COMMIT };
}

async function get(path, env = settings()) {
  const response = await handleLeads(new Request(`https://api.cityscroll.org${path}`), env);
  const text = await response.text();
  return { response, text, body: response.headers.get("content-type").startsWith("application/json") ? JSON.parse(text) : null };
}

async function call(name, args, env = settings()) {
  const response = await handleMcp(new Request("https://api.cityscroll.org/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }), env, {});
  const { result } = await response.json();
  return result;
}

/** What every answer about a lead must carry. */
function assertCarriesContext(lead, source) {
  assert.equal(lead.out_of, source.out_of);
  assert.equal(lead.count, source.count);
  assert.deepEqual(lead.labels, source.status_counts ?? null);
  assert.equal(lead.does_not_show.length, source.does_not_show.length);
  assert.ok(lead.does_not_show.every((text) => text && !/[{}]/.test(text)));
  assert.equal(lead.page_url, leadPageUrl(source.slug));
}

test("GET /leads gives the overview forms of the fixture, with the filters and the grid of crossings", async () => {
  const { response, body } = await get("/leads");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.match(response.headers.get("cache-control"), /max-age=300/);
  assert.equal(body.build_commit, COMMIT);
  assert.equal(body.capability_reference, "leads.list@1");
  assert.equal(body.note, LEAD_NOT_A_FINDING);
  assert.equal(body.generated_at, FIXTURE.generated_at);
  assert.equal(body.matched, 3);
  assert.equal(body.next_offset, null);
  assert.deepEqual(body.leads.map(({ slug }) => slug), Object.keys(FIXTURE.leads));
  for (const lead of body.leads) assertCarriesContext(lead, FIXTURE.leads[lead.slug]);
  assert.equal(body.leads[0].title, "8 notices left less than 5 days to comment");
  assert.equal(body.leads[0].what_was_read[0].read_on, "2026-11-10");
  assert.deepEqual(body.crossings_planned, FIXTURE.crossings_planned);
  assert.equal(body.crossings.reduce((sum, crossing) => sum + crossing.leads, 0), 3);
  assert.deepEqual(Object.keys(body.label_meanings), ["accepted", "candidate", "contradicted", "shared_name"]);

  const pair = FIXTURE.leads[NAMES].record_kinds;
  for (const cross of [pair.join(","), [...pair].reverse().join(","), pair.join(",").toLowerCase().replaceAll(" ", "-")]) {
    const filtered = (await get(`/leads?cross=${encodeURIComponent(cross)}`)).body;
    assert.deepEqual([...filtered.request.cross].sort(), [...pair].sort(), cross);
    assert.deepEqual(filtered.leads.map(({ slug }) => slug), Object.values(FIXTURE.leads).filter(({ record_kinds: [a, b] }) => [a, b].sort().join() === [...pair].sort().join()).map(({ slug }) => slug));
  }
  const mismatch = (await get("/leads?mismatch=dates-out-of-order")).body;
  assert.equal(mismatch.request.mismatch, "Dates out of order");
  assert.deepEqual(mismatch.leads.map(({ slug }) => slug), ["short-deadlines"]);
  const both = (await get(`/leads?cross=Notices,Notices&mismatch=${encodeURIComponent(FIXTURE.leads[NAMES].mismatch_kind)}`)).body;
  assert.equal(both.matched, both.leads.length);

  const paged = (await get("/leads?limit=2")).body;
  assert.equal(paged.leads.length, 2);
  assert.equal(paged.next_offset, 2);
  assert.deepEqual((await get("/leads?limit=2&offset=2")).body.leads.map(({ slug }) => slug), [Object.keys(FIXTURE.leads)[2]]);

  for (const bad of ["/leads?cross=Notices", "/leads?cross=Notices,Bids", "/leads?mismatch=Fraud", "/leads?limit=0", "/leads?limit=21", "/leads?offset=-1", "/leads?kind=x"]) {
    const refused = await get(bad);
    assert.equal(refused.response.status, 400, bad);
    assert.equal(refused.body.reason, "invalid-request", bad);
  }
  assert.match((await get("/leads?mismatch=Fraud")).body.message, new RegExp(LEAD_MISMATCH_KINDS[0]));
  const text = await get("/leads?format=text");
  assert.match(text.response.headers.get("content-type"), /^text\/plain/);
  assert.match(text.text, /reason to look/);
  assert.equal((await handleLeads(new Request("https://api.cityscroll.org/leads", { method: "POST" }), settings())).status, 405);
  assert.equal((await handleLeads(new Request("https://api.cityscroll.org/leads", { method: "OPTIONS" }), settings())).status, 204);
});

test("GET /leads/{slug} gives one lead with its parts, and 404 for a slug that is not published", async () => {
  const { response, body } = await get("/leads/short-deadlines");
  assert.equal(response.status, 200);
  assert.equal(body.build_commit, COMMIT);
  assert.equal(body.capability_reference, "leads.get@1");
  assert.equal(body.note, LEAD_NOT_A_FINDING);
  assertCarriesContext(body.lead, FIXTURE.leads["short-deadlines"]);
  assert.deepEqual(body.lead.parts[0], { label: "5 days or more", value: 29, tone: "neutral" });
  assert.equal(body.lead.parts.reduce((sum, part) => sum + part.value, 0), body.lead.out_of);
  assert.equal(body.lead.rule.text, "Leave at least 5 days for comments.");
  assert.equal(body.lead.cases_url, "https://api.cityscroll.org/leads/short-deadlines/cases");
  assert.deepEqual((await get(`/leads/${NAMES}`)).body.lead.labels, FIXTURE.leads[NAMES].status_counts);

  for (const path of ["/leads/no-such-lead", "/leads/constructor"]) {
    const missing = await get(path);
    assert.equal(missing.response.status, 404, path);
    assert.equal(missing.body.availability, "not_found", path);
    assert.equal(missing.body.lead, null, path);
    assert.equal(missing.response.headers.get("cache-control"), "no-store", path);
  }
  assert.equal((await get("/leads/Not%20A%20Slug")).response.status, 400);
  assert.equal((await get("/leads/short-deadlines?page=2")).response.status, 400);
  assert.equal((await get("/leads/short-deadlines/cases/extra")).response.status, 404);
});

test("GET /leads/{slug}/cases names the service commit and the digest of the index it read, and every row carries its lead and label", async () => {
  const files = leadCaseFiles();
  const env = settings({ files });
  const { response, body } = await get(`/leads/${LEAD_CASES_FIXTURE_LEAD}/cases`, env);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /max-age=60/);
  assert.equal(body.build_commit, COMMIT);
  // The data store holds each file as its JSON text and a line end.
  assert.equal(body.input_sha256, sha(`${JSON.stringify(files["leads/index.json"])}\n`));
  assert.equal(body.input_path, "data/leads/index.json");
  assert.deepEqual(body.published, { generated_at: "2026-11-12", build_commit: LEAD_CASES_FIXTURE_COMMIT });
  assert.equal(body.available, true);
  assert.equal(body.case_count, LEAD_CASES_FIXTURE_COUNT);
  assert.equal(body.page_size, LEADS_LIMITS.casePageSize);
  assert.equal(body.pages, 2);
  assert.equal(body.next_page, 2);
  assert.ok(Array.isArray(body.cases));
  assert.equal(body.cases.length, LEADS_LIMITS.casePageSize);
  for (const row of body.cases) {
    assert.equal(row.lead, LEAD_CASES_FIXTURE_LEAD);
    assert.ok(LEAD_CASE_LABELS.includes(row.label));
    assert.equal(row.case_url, `https://api.cityscroll.org/cases/${row.id}`);
    assert.equal(row.statement, "Printed on 2026-11-02 with responses due 2026-11-05, 3 days later.");
    assert.match(row.record_url, /^https:\/\/a856-cityrecord\.nyc\.gov\/RequestDetail\/\d+$/);
  }
  assertCarriesContext(body.lead, FIXTURE.leads[LEAD_CASES_FIXTURE_LEAD]);

  const second = (await get(`/leads/${LEAD_CASES_FIXTURE_LEAD}/cases?page=2`, env)).body;
  assert.equal(second.cases.length, LEAD_CASES_FIXTURE_COUNT - LEADS_LIMITS.casePageSize);
  assert.equal(second.next_page, null);
  assert.equal(new Set([...body.cases, ...second.cases].map(({ id }) => id)).size, LEAD_CASES_FIXTURE_COUNT);
  const past = await get(`/leads/${LEAD_CASES_FIXTURE_LEAD}/cases?page=3`, env);
  assert.equal(past.response.status, 404);
  assert.equal(past.body.cases, null);
  for (const bad of ["page=0", "page=x", "offset=2"]) assert.equal((await get(`/leads/${LEAD_CASES_FIXTURE_LEAD}/cases?${bad}`, env)).response.status, 400, bad);

  // A published file of ten rows a page is read one file to a request.
  const small = settings({ files: leadCaseFiles({ pageSize: 10 }) });
  const third = (await get(`/leads/${LEAD_CASES_FIXTURE_LEAD}/cases?page=3`, small)).body;
  assert.equal(third.page_size, 10);
  assert.equal(third.pages, 3);
  assert.equal(third.cases.length, 10);
  assert.equal(third.cases.at(-1).id, "crol-900000071");
});

test("a shared-name or contradicted row never appears among the cases", async () => {
  const env = settings({ files: leadCaseFiles({ refusedLabels: ["shared_name", "contradicted", "homonym"] }) });
  const { body } = await get(`/leads/${LEAD_CASES_FIXTURE_LEAD}/cases`, env);
  assert.equal(body.rows_withheld, 3);
  assert.equal(body.cases.length, LEADS_LIMITS.casePageSize - 3);
  assert.ok(body.cases.every((row) => LEAD_CASE_LABELS.includes(row.label)));
  assert.doesNotMatch(JSON.stringify(body.cases), /shared_name|contradicted|homonym|crol-9000002/);

  const refused = await get("/cases/crol-900000200", env);
  assert.equal(refused.response.status, 404);
  assert.equal(refused.body.case, null);
  assert.equal(refused.body.rows_withheld, 1);
  const first = (await get("/cases/crol-900000100", env)).body;
  assert.deepEqual(first.case.also.map(({ label }) => label), ["candidate"]);
  assert.equal(first.rows_withheld, 3);
  const told = await call("get_case", { lead: LEAD_CASES_FIXTURE_LEAD }, env);
  assert.doesNotMatch(JSON.stringify(told), /"label":"(?:shared_name|contradicted|homonym)"|crol-9000002/);
});

test("a lead without published cases answers available false with the reason, never an empty list", async () => {
  const offline = await get(`/leads/${NAMES}/cases`);
  assert.equal(offline.response.status, 200);
  assert.equal(offline.body.available, false);
  assert.equal(offline.body.reason, "rows are produced by an offline run");
  assert.equal(offline.body.cases, null);
  assert.equal(offline.body.case_count, null);
  assert.match(offline.body.input_sha256, /^[a-f0-9]{64}$/);
  assert.equal(offline.body.build_commit, COMMIT);
  assertCarriesContext(offline.body.lead, FIXTURE.leads[NAMES]);

  const unlisted = (await get(`/leads/${UNLISTED}/cases`)).body;
  assert.equal(unlisted.available, false);
  assert.equal(unlisted.reason, "no case files are published for this lead");
  assert.equal(unlisted.cases, null);

  // No index is published at all.
  const none = await get(`/leads/${LEAD_CASES_FIXTURE_LEAD}/cases`, settings({ files: null }));
  assert.equal(none.response.status, 200);
  assert.equal(none.body.available, false);
  assert.equal(none.body.reason, "no case index is published");
  assert.equal(none.body.cases, null);
  assert.equal(none.body.input_sha256, null);

  // A data store that cannot be read is not the same as a lead with no cases.
  const down = await get(`/leads/${LEAD_CASES_FIXTURE_LEAD}/cases`, { LEADS_READ_MODEL: FIXTURE });
  assert.equal(down.response.status, 503);
  assert.equal(down.body.availability, "unavailable");
  assert.equal(down.body.cases, null);

  const files = leadCaseFiles();
  files["leads/index.json"] = { ...files["leads/index.json"], schema: "cityscroll.something_else.v1" };
  assert.equal((await get(`/leads/${LEAD_CASES_FIXTURE_LEAD}/cases`, settings({ files }))).response.status, 503);
  const missing = await get("/leads/no-such-lead/cases");
  assert.equal(missing.response.status, 404);
  assert.equal(missing.body.availability, "not_found");
});

test("GET /cases/{id} gives one case in full with the lead it belongs to", async () => {
  const { response, body } = await get("/cases/crol-900000099");
  assert.equal(response.status, 200);
  assert.equal(body.build_commit, COMMIT);
  assert.equal(body.case.id, "crol-900000099");
  assert.equal(body.case.lead, LEAD_CASES_FIXTURE_LEAD);
  assert.equal(body.case.label, "accepted");
  assert.equal(body.case.statement, "Printed on 2026-11-02 with responses due 2026-11-05, 3 days later.");
  assert.equal(body.case.sides.length, 1);
  assert.deepEqual(body.case.differs, ["printed_on", "due_on"]);
  assert.equal(body.case.timeline.length, 2);
  assertCarriesContext(body.lead, FIXTURE.leads[LEAD_CASES_FIXTURE_LEAD]);
  assert.equal(body.note, LEAD_NOT_A_FINDING);

  const absent = await get("/cases/crol-1");
  assert.equal(absent.response.status, 404);
  assert.equal(absent.body.availability, "not_found");
  // A case that is not published can share its file with one that is.
  const neighbour = Array.from({ length: 100_000 }, (_, n) => `crol-${n + 2}`).find((id) => leadCaseGroup(id) === leadCaseGroup("crol-900000099"));
  assert.equal((await get(`/cases/${neighbour}`)).body.availability, "not_found");
  const files = leadCaseFiles();
  files[leadCaseGroup("crol-900000099")] = { schema: "cityscroll.something_else.v1", cases: {} };
  assert.equal((await get("/cases/crol-900000099", settings({ files }))).response.status, 503);
  for (const bad of ["/cases/..%2Findex", "/cases/CROL-1", "/cases/crol-1--", "/cases/crol-1?page=1"]) assert.equal((await get(bad)).response.status, 400, bad);
  assert.equal((await get("/cases/crol-900000099", { LEADS_READ_MODEL: FIXTURE })).response.status, 503);
});

test("the Worker routes the four addresses and leaves the oversight address alone", async () => {
  const env = settings();
  const through = async (path) => worker.fetch(new Request(`https://api.cityscroll.org${path}`), env, { waitUntil() {} });
  assert.equal((await (await through("/leads")).json()).capability_reference, "leads.list@1");
  assert.equal((await (await through("/leads/short-deadlines")).json()).capability_reference, "leads.get@1");
  assert.equal((await (await through(`/leads/${LEAD_CASES_FIXTURE_LEAD}/cases?page=2`)).json()).page, 2);
  assert.equal((await (await through("/cases/crol-900000099")).json()).case.id, "crol-900000099");
  assert.equal((await (await through("/procurement/oversight")).json()).capability_reference, "procurement.oversight.get@1");
});

test("list_leads, get_lead and get_case answer through the connector with the same figures", async () => {
  for (const name of ["list_leads", "get_lead", "get_case"]) {
    const tool = MCP_TOOLS.find((item) => item.name === name);
    assert.ok(tool, name);
    assert.match(tool.description, /A lead is a reason to look and not a finding about any person, vendor, owner or agency/, name);
    assert.equal(tool.annotations.readOnlyHint, true, name);
  }
  const env = settings();
  const listed = await call("list_leads", { mismatch: "Dates out of order" }, env);
  assert.equal(listed.isError, undefined);
  assert.deepEqual(listed.structuredContent.leads.map(({ slug }) => slug), ["short-deadlines"]);
  assertCarriesContext(listed.structuredContent.leads[0], FIXTURE.leads["short-deadlines"]);
  assert.match(listed.content[0].text, /reason to look/);
  assert.match(listed.content[0].text, /https:\/\/cityscroll\.org\/leads\/short-deadlines/);

  const lead = await call("get_lead", { slug: NAMES }, env);
  assertCarriesContext(lead.structuredContent.lead, FIXTURE.leads[NAMES]);
  assert.match(lead.content[0].text, /6 accepted, 13 candidate, 2 contradicted, 5 shared name/);
  assert.equal((await call("get_lead", { slug: "no-such-lead" }, env)).structuredContent.availability, "not_found");
  assert.equal((await call("get_lead", {}, env)).isError, true);

  const cases = await call("get_case", { lead: LEAD_CASES_FIXTURE_LEAD, page: 2 }, env);
  assert.equal(cases.structuredContent.cases.length, 5);
  assertCarriesContext(cases.structuredContent.lead, FIXTURE.leads[LEAD_CASES_FIXTURE_LEAD]);
  const one = await call("get_case", { id: cases.structuredContent.cases[0].id }, env);
  assert.equal(one.structuredContent.case.label, "accepted");
  assertCarriesContext(one.structuredContent.lead, FIXTURE.leads[LEAD_CASES_FIXTURE_LEAD]);
  assert.match(one.content[0].text, /labelled accepted/);
  const none = await call("get_case", { lead: NAMES }, env);
  assert.equal(none.structuredContent.available, false);
  assert.equal(none.structuredContent.cases, null);
  assert.match(none.content[0].text, /rows are produced by an offline run/);
  for (const args of [{}, { id: "crol-1", lead: NAMES }, { id: "crol-1", page: 2 }, { lead: NAMES, limit: 5 }]) {
    assert.equal((await call("get_case", args, env)).isError, true, JSON.stringify(args));
  }
  assert.equal((await call("list_leads", { cross: "Notices" }, env)).isError, true);
});

test("each answer through the connector says when its records were read", async () => {
  const env = settings();
  const dates = async (name, args) => ((await call(name, args, env)).structuredContent.record_dates ?? []).map(({ kind, last_read_at: at }) => [kind, at]);
  // The synthetic file names a source that no kind of record dates, so it carries no date.
  assert.deepEqual(await dates("get_lead", { slug: "short-deadlines" }), []);
  assert.deepEqual(await dates("get_case", { lead: LEAD_CASES_FIXTURE_LEAD }), [["oversight_notices", "2026-11-10"]]);
  assert.deepEqual(await dates("get_case", { id: "crol-900000099" }), [["oversight_notices", "2026-11-10"]]);
  assert.deepEqual(await dates("get_case", { lead: NAMES }), []);
  // The committed file names its sources as the City publishes them.
  const committed = { ...env, LEADS_READ_MODEL: undefined };
  const lead = (await call("get_lead", { slug: "comment-under-7-days" }, committed)).structuredContent;
  assert.deepEqual(lead.record_dates.map(({ kind, last_read_at: at }) => [kind, at]), [["oversight_notices", COMMITTED.leads["comment-under-7-days"].what_was_read[0].read_on]]);
  const listed = (await call("list_leads", { limit: 20 }, committed)).structuredContent;
  assert.ok(listed.record_dates.length >= 5);
  const named = new Set(Object.values(COMMITTED.leads).flatMap((item) => item.what_was_read.map(({ source }) => source)));
  const undated = [...named].filter((source) => !LEAD_SOURCES[source]).sort();
  assert.deepEqual(undated, [
    "Alternative Enforcement Program",
    "Buildings violations",
    "Campaign contributions",
    "Checkbook NYC registered expense contracts",
    "Child care programs and inspections",
    "City Council Committee Membership",
    "City Council committee pages",
    "Contribution limits",
    "DOB Complaints Received",
    "Housing Maintenance Code violations",
    "Multiple Dwelling Registrations",
    "Order to Repair/Vacate Orders",
    "Recent Contract Awards",
    "Zoning Application Portal (ZAP) projects",
  ]);
});

test("the committed lead file answers every address inside the research response bound", async () => {
  const env = { ...settings({ files: null }), LEADS_READ_MODEL: undefined };
  const slugs = Object.keys(COMMITTED.leads);
  const seen = [];
  for (let offset = 0; offset !== null;) {
    const { response, body } = await get(`/leads?limit=${LEADS_LIMITS.maximum}&offset=${offset}`, env);
    assert.equal(response.status, 200);
    assert.ok(researchResponseBytes(body) <= LEADS_MAX_RESPONSE_BYTES, `page at ${offset}`);
    assert.equal(body.matched, slugs.length);
    assert.equal(body.generated_at, COMMITTED.generated_at);
    for (const lead of body.leads) assertCarriesContext(lead, COMMITTED.leads[lead.slug]);
    seen.push(...body.leads.map(({ slug }) => slug));
    offset = body.next_offset;
  }
  assert.deepEqual(seen, slugs);
  const all = (await get("/leads?limit=1", env)).body;
  assert.equal(all.crossings.reduce((sum, crossing) => sum + crossing.leads, 0), slugs.length);
  assert.deepEqual(all.crossings_planned, COMMITTED.crossings_planned);

  for (const slug of slugs) {
    const source = COMMITTED.leads[slug];
    const { response, body } = await get(`/leads/${slug}`, env);
    assert.equal(response.status, 200, slug);
    assert.ok(researchResponseBytes(body) <= LEADS_MAX_RESPONSE_BYTES, slug);
    assertCarriesContext(body.lead, source);
    assert.deepEqual(body.lead.figures, source.figures, slug);
    assert.deepEqual(body.lead.parts.map(({ value }) => value), source.parts.map(({ value }) => value), slug);
    assert.deepEqual(body.lead.what_was_read, source.what_was_read, slug);
    assert.doesNotMatch(JSON.stringify({ ...body.lead, title_template: null }), /\{[a-z_]+\}/, slug);
    const cases = await get(`/leads/${slug}/cases`, env);
    assert.equal(cases.body.available, false, slug);
    assert.equal(cases.body.cases, null, slug);
    assert.ok(cases.body.reason, slug);
  }
  for (const [name, args] of [["list_leads", { limit: LEADS_LIMITS.maximum }], ["list_leads", { limit: LEADS_LIMITS.maximum, offset: 20 }], ...slugs.map((slug) => ["get_lead", { slug }])]) {
    const answer = await call(name, args, env);
    assert.equal(answer.isError, undefined, `${name} ${JSON.stringify(args)}`);
    assert.ok(researchResponseBytes(answer) <= RESEARCH_RESPONSE_MAX_BYTES, `${name} ${JSON.stringify(args)}`);
  }
  const fixtureEnv = settings();
  for (const args of [{ lead: LEAD_CASES_FIXTURE_LEAD }, { id: "crol-900000100" }]) {
    assert.ok(researchResponseBytes(await call("get_case", args, fixtureEnv)) <= RESEARCH_RESPONSE_MAX_BYTES);
  }
});
