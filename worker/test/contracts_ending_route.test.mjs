import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { contractsEndingIndexProblem, executeContractsEndingBrowse, formatContractsEndingText } from "../../capabilities/contracts_ending.mjs";
import { RESEARCH_RESPONSE_MAX_BYTES, RESEARCH_TOOL_PAGE_MAX_BYTES, researchResponseBytes } from "../../capabilities/research_response_limits.mjs";
import { handleContractsEnding, workerContractsEndingBrowse } from "../src/contracts_ending.mjs";
import { handleMcp } from "../src/mcp.mjs";
import worker from "../src/worker.mjs";
import { vendorPaymentsDataPlane } from "./vendor_payments_fixture.mjs";

// The published files of a list of five contracts. Every name in it is invented.
const SLICE = JSON.parse(readFileSync(new URL("./fixtures/contracts-ending/release-slice.json", import.meta.url), "utf8"));
const COMMIT = "a".repeat(40);
const PARKS = "department-of-example-parks";
const JUSTICE = "OFFICE OF EXAMPLE JUSTICE (128)";
const ENTRY = SLICE[`agencies/${PARKS}.json`].entries[0];

/** Worker settings whose data store serves `files` as one release, and the published files each request opened. */
function published(files = SLICE) {
  const env = vendorPaymentsDataPlane({ payments: false, files: Object.fromEntries(Object.entries(files).map(([name, document]) => [`contracts-ending/${name}`, document])) });
  const opened = [];
  const { get } = env.DATA_PLANE;
  env.DATA_PLANE = { get: async (key) => {
    const blob = await get(key);
    if (blob && key.startsWith("objects/")) opened.push(JSON.parse(blob.body));
    return blob;
  } };
  env.GIT_COMMIT_SHA = COMMIT;
  const parts = () => opened.splice(0).filter((document) => document.entries).map((document) => `${document.month ?? document.slug}#${document.part}`);
  return { env, parts };
}

const slugOf = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const figures = (rows) => ({
  entries: rows.length,
  contract_amount: (rows.reduce((total, row) => total + BigInt((row.contract_amount ?? "0.00").replace(".", "")), 0n)).toString().padStart(3, "0").replace(/(\d{2})$/, ".$1"),
  entries_without_a_contract_amount: rows.filter((row) => row.contract_amount === null).length,
});

/** The files of a release that holds `entries`, already in order, with at most `perPart` in a file. */
function releaseOf(entries, perPart) {
  const { build_commit, as_of } = SLICE["index.json"];
  const files = {};
  const table = (field, folder, keyOf) => Object.entries(Object.groupBy(entries, keyOf)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, rows]) => {
    const key = field === "month" ? { month: name } : { [field]: name, slug: slugOf(name) };
    const parts = Array.from({ length: Math.ceil(rows.length / perPart) }, (_, at) => rows.slice(at * perPart, (at + 1) * perPart));
    const names = parts.map((part, at) => {
      const file = `${folder}/${key.slug ?? name}${at ? `-part-${at + 1}` : ""}.json`;
      const { entries: count, ...sums } = figures(part);
      files[file] = { schema: `cityscroll.contracts_ending_${field}.v1`, build_commit, as_of, ...key, part: at + 1, parts: parts.length, count, ...sums, entries: part };
      return file;
    });
    return { ...key, ...figures(rows), files: names, file_entries: parts.map((part) => part.length) };
  });
  files["index.json"] = {
    ...SLICE["index.json"],
    totals: { ...figures(entries), vendors: 1, agencies: 1 },
    by_months_until_end: SLICE["index.json"].by_months_until_end.map((row) => ({ ...row, ...figures(entries.filter((entry) => entry.months_until_end === row.months_until_end)) })),
    by_month: table("month", "months", (entry) => entry.end_date.slice(0, 7)),
    by_agency: table("agency", "agencies", (entry) => entry.agency),
    by_industry: table("industry", "industries", (entry) => entry.industry),
  };
  return files;
}

const numbered = (count, more = () => ({})) => Array.from({ length: count }, (_, at) => ({ ...ENTRY, contract_id: `CT1-901-${String(at).padStart(4, "0")}`, ...more(at) }));
const browse = (env, input) => executeContractsEndingBrowse(workerContractsEndingBrowse(env), input);
const ids = (result) => result.contracts.map((entry) => entry.contract_id);
const ask = async (env, query = "") => {
  const response = await handleContractsEnding(new Request(`https://api.cityscroll.org/contracts-ending${query}`), env);
  return { status: response.status, headers: response.headers, body: await response.json() };
};
const call = async (env, args) => (await (await handleMcp(new Request("https://api.cityscroll.org/mcp", {
  method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browse_contracts_ending", arguments: args } }),
}), env)).json()).result;

test("without filters: the contracts that end within three months, and the index's own figures", async () => {
  const { env, parts } = published();
  const { status, headers, body } = await ask(env);
  assert.equal(status, 200);
  assert.equal(headers.get("access-control-allow-origin"), "*");
  assert.equal(body.build_commit, COMMIT);
  assert.deepEqual(body.request, { months: 3, agency: null, agency_slug: null, industry: null, industry_slug: null, limit: 20, offset: 0 });
  assert.deepEqual(ids(body), ["CT1-002-20260000001", "CT1-901-20260000002"]);
  assert.deepEqual([body.matched, body.matched_note, body.next_offset], [2, null, null]);
  assert.deepEqual(parts(), ["2026-12#1", "2027-03#1"]);
  const index = SLICE["index.json"];
  assert.deepEqual(body.summary.totals, index.totals);
  assert.deepEqual(body.summary.by_months_until_end, index.by_months_until_end);
  assert.match(body.summary.figures_are_for, /^all twelve months, from 2026-12-29 through 2027-12-29/);
  assert.deepEqual(body.summary.agencies_with_the_most_contracts.map((row) => [row.slug, row.entries]), [[PARKS, 2], ["office-of-example-justice-128", 2], ["office-of-example-justice-002", 1]]);
  assert.equal(body.summary.industries.length, 4);
  assert.deepEqual([body.coverage.note, body.coverage.does_not_show, body.coverage.window, body.coverage.rows_set_aside], [index.coverage, index.does_not_show, index.window, index.rows_set_aside]);
  assert.deepEqual(body.freshness, { as_of: "2026-12-29", read_on: "2026-12-29" });
  assert.equal(body.source.sha256, index.source.sha256);
});

test("an entry is passed through as published, with the address of its source", async () => {
  const { env } = published();
  const { contracts } = await browse(env, { agency: PARKS, months: 12 });
  assert.deepEqual(contracts, SLICE[`agencies/${PARKS}.json`].entries.map((entry) => ({ ...entry, source_url: "https://a0333-passportpublic.nyc.gov/contracts.html" })));
  assert.equal(contracts[1].contract_amount, "102500.50");
});

test("an agency, an industry, or both, by slug or whole printed name", async () => {
  const { env, parts } = published();
  for (const agency of [JUSTICE, JUSTICE.toLowerCase(), "office-of-example-justice-128"]) {
    const result = await browse(env, { agency, months: 12 });
    assert.deepEqual([ids(result), result.matched, result.summary], [["CT1-128-20250000002", "CT1-128-20260000001"], 2, null], agency);
    assert.deepEqual([result.request.agency, result.request.agency_slug], [JUSTICE, "office-of-example-justice-128"]);
    assert.deepEqual(parts(), ["office-of-example-justice-128#1"]);
  }
  const industry = await browse(env, { industry: "human/client service", months: 12 });
  assert.deepEqual([ids(industry), industry.matched], [["CT1-002-20260000001", "CT1-128-20260000001"], 2]);
  assert.deepEqual(parts(), ["human-client-service#1"]);
  const both = await browse(env, { agency: JUSTICE, industry: "human-client-service", months: 12 });
  assert.deepEqual([ids(both), both.matched, both.next_offset], [["CT1-128-20260000001"], 1, null]);
  assert.deepEqual(parts(), ["office-of-example-justice-128#1"]);
});

test("the list stops at the first contract that ends later than the months asked for", async () => {
  const { env } = published();
  for (const [months, matched] of [[2, 0], [3, 1], [6, 1], [7, 2]]) {
    const result = await browse(env, { agency: PARKS, months });
    assert.deepEqual([result.availability, result.contracts.length, result.matched, result.next_offset], ["complete", matched, matched, null], `${months} months`);
  }
  assert.equal((await browse(env, { agency: JUSTICE, industry: "human-client-service", months: 7 })).matched, 0);
});

test("one request opens at most two files, and the next offset goes on from there", async () => {
  const { env, parts } = published();
  const first = await browse(env, { months: 12 });
  assert.deepEqual([first.contracts.length, first.matched, first.next_offset], [2, 5, 2]);
  assert.deepEqual(parts(), ["2026-12#1", "2027-03#1"]);
  const second = await browse(env, { months: 12, offset: 2 });
  assert.deepEqual([second.contracts.length, second.next_offset, second.summary], [3, null, null]);
  assert.deepEqual(parts(), ["2027-06#1", "2027-12#1"]);
  assert.equal(new Set([...ids(first), ...ids(second)]).size, 5);
  const past = await browse(env, { months: 12, offset: 9 });
  assert.deepEqual([past.contracts, past.matched, past.next_offset], [[], 5, null]);
  assert.deepEqual(parts(), [], "an offset past the end opens nothing");
});

test("a group of three files is read at any offset, from the files that hold it", async () => {
  // Ten contracts, four to a file. The last three end in the seventh month, the others in the third.
  const entries = numbered(10, (at) => (at < 7 ? {} : { end_date: "2027-07-15", months_until_end: 7 }));
  const { env, parts } = published(releaseOf(entries, 4));
  const wanted = (from, to) => entries.slice(from, to).map((entry) => entry.contract_id);
  for (const [filter, name] of [[{ agency: PARKS }, PARKS], [{ industry: ENTRY.industry }, slugOf(ENTRY.industry)]]) {
    const inThree = await browse(env, { ...filter, months: 12, offset: 8, limit: 5 });
    assert.deepEqual([ids(inThree), inThree.matched, inThree.next_offset], [wanted(8, 10), 10, null]);
    assert.deepEqual(parts(), [`${name}#3`]);
    const astride = await browse(env, { ...filter, months: 12, offset: 6, limit: 3 });
    assert.deepEqual([ids(astride), astride.matched, astride.next_offset], [wanted(6, 9), 10, 9]);
    assert.deepEqual(parts(), [`${name}#2`, `${name}#3`]);
    const capped = await browse(env, { ...filter, months: 12 });
    assert.deepEqual([ids(capped), capped.matched, capped.next_offset], [wanted(0, 8), 10, 8]);
    assert.deepEqual(parts(), [`${name}#1`, `${name}#2`]);
  }
  const early = await browse(env, { agency: PARKS, months: 3, limit: 2 });
  assert.deepEqual([ids(early), early.matched, early.next_offset], [wanted(0, 2), null, 2]);
  assert.match(early.matched_note, /^Not counted: the contracts end in a file this request did not open\.$/);
  assert.match(formatContractsEndingText(early), /Not counted: .* This page shows 1 to 2\. For the next page, repeat the same request with offset 2\./);
  const reached = await browse(env, { agency: PARKS, months: 3, offset: 2 });
  assert.deepEqual([ids(reached), reached.matched, reached.next_offset], [wanted(2, 7), 7, null]);
  const beyond = await browse(env, { agency: PARKS, months: 3, offset: 9 });
  assert.deepEqual([beyond.contracts, beyond.matched, beyond.next_offset], [[], null, null]);

  // The same for a month of three files, with no filter.
  const june = published(releaseOf(numbered(10, () => ({ end_date: "2027-06-30", months_until_end: 7 })), 4));
  assert.deepEqual(ids(await browse(june.env, { months: 12, offset: 8 })), wanted(8, 10));
  assert.deepEqual(june.parts(), ["2027-06#3"]);
  assert.deepEqual(ids(await browse(june.env, { months: 12, offset: 6, limit: 3 })), wanted(6, 9));
  assert.deepEqual(june.parts(), ["2027-06#2", "2027-06#3"]);
  assert.equal((await browse(june.env, { months: 6 })).matched, 0);
  assert.deepEqual(june.parts(), []);
});

test("both filters over a long agency say what was not read", async () => {
  const entries = numbered(10, (at) => ({ industry: at % 2 ? "Goods" : ENTRY.industry }));
  const { env, parts } = published(releaseOf(entries, 4));
  const result = await browse(env, { agency: PARKS, industry: "goods", months: 12 });
  assert.deepEqual([ids(result).length, result.matched], [4, null]);
  assert.match(result.matched_note, /only the first 2 of the 3 files of this agency were read; ask for the industry alone/);
  assert.deepEqual(parts(), [`${PARKS}#1`, `${PARKS}#2`]);
  const paged = published(releaseOf(entries, 5));
  const page = await browse(paged.env, { agency: PARKS, industry: "goods", months: 12, offset: 1, limit: 3 });
  assert.deepEqual([ids(page), page.matched, page.next_offset], [[3, 5, 7].map((at) => entries[at].contract_id), 5, 4]);
});

test("every page of a list, one after the other, holds each contract once", async () => {
  const entries = numbered(23, (at) => (at < 9 ? {} : { end_date: "2027-06-30", months_until_end: 7 }));
  const { env, parts } = published(releaseOf(entries, 4));
  for (const input of [{}, { agency: PARKS }, { industry: ENTRY.industry }, { agency: PARKS, months: 3 }]) {
    const seen = [];
    for (let offset = 0; offset !== null;) {
      const page = await browse(env, { months: 12, limit: 7, ...input, offset });
      assert.ok(parts().length <= 2);
      seen.push(...ids(page));
      offset = page.next_offset;
    }
    assert.deepEqual(seen, entries.slice(0, input.months ? 9 : 23).map((entry) => entry.contract_id));
  }
});

test("unknown fields, bad values and unknown names are refused with what is accepted", async () => {
  const { env, parts } = published();
  for (const [input, message] of [
    [{ months: 0 }, /months must be a whole number from 1 through 12/], [{ months: 13 }, /1 through 12/], [{ months: 1.5 }, /1 through 12/], [{ limit: 51 }, /limit must be a whole number from 1 through 50/],
    [{ offset: -1 }, /offset must be/], [{ vendor: "x" }, /does not accept field: vendor\. Use months, agency, industry, limit, offset/], [{ agency: " " }, /agency must be a slug or a whole printed name/],
    [{ agency: "example parks" }, /agency must be one of these slugs.*: department-of-example-parks, office-of-example-justice-002, office-of-example-justice-128$/], [{ industry: "Service" }, /industry must be one of these slugs.*construction/],
  ]) {
    await assert.rejects(browse(env, input), (error) => error instanceof TypeError && message.test(error.message), JSON.stringify(input));
  }
  for (const query of ["?months=ten", "?limit=1e1", "?year=2027", "?agency=parks"]) {
    const { status, body } = await ask(env, query);
    assert.deepEqual([status, body.reason], [400, "invalid-request"], query);
  }
  assert.equal((await ask(env, "?months=12&limit=1&offset=1")).body.next_offset, 2);
  assert.deepEqual((await call(env, { agency: "parks" })).isError, true);
  parts();
  const many = published(releaseOf(numbered(90, (at) => ({ agency: `AGENCY ${String(at).padStart(2, "0")}` })), 100));
  await assert.rejects(browse(many.env, { agency: "none" }), /agency-79, and 10 more$/);
});

test("without a published list, or with a file that is not valid, the answer is unavailable and never empty", async () => {
  const absent = published({});
  const { status, body } = await ask(absent.env);
  assert.deepEqual([status, body.availability, body.contracts, body.matched, body.error], [503, "unavailable", null, null, "unavailable"]);
  const spoken = await call(absent.env, {});
  assert.equal(spoken.isError, undefined);
  assert.equal(spoken.content[0].text, "The list of contracts by end date is unavailable right now.");
  assert.equal((await browse({}, {})).availability, "unavailable", "no data store at all");

  const broken = (change) => { const files = structuredClone(SLICE); change(files); return published(files).env; };
  const file = `agencies/${PARKS}.json`;
  for (const [what, change] of Object.entries({
    "a missing part": (files) => { delete files[file]; },
    "an amount that is a number": (files) => { files[file].entries[0].contract_amount = 75000; },
    "an entry of another agency": (files) => { files[file].entries[0].agency = JUSTICE; },
    "entries out of order": (files) => { files[file].entries.reverse(); },
    "another day": (files) => { files[file].as_of = "2026-12-28"; },
    "fewer entries than the index counts": (files) => { files[file].entries.pop(); files[file].count = 1; },
    "no renewal field": (files) => { delete files[file].entries[0].registered_as_renewal; },
    "no count of the holder's contracts": (files) => { files[file].entries[0].holder_contracts_with_agency = null; },
    "an index of another shape": (files) => { files["index.json"].schema = "something.else"; },
    "an index row without the entries of each file": (files) => { delete files["index.json"].by_agency[0].file_entries; },
    "an index row whose files do not add up": (files) => { files["index.json"].by_agency[0].file_entries = [1]; },
  })) assert.equal((await browse(broken(change), { agency: PARKS, months: 12 })).availability, "unavailable", what);
  assert.equal(contractsEndingIndexProblem(SLICE["index.json"]), null);
  assert.equal(contractsEndingIndexProblem(null), "unknown schema");
  const unnamed = structuredClone(SLICE);
  Object.assign(unnamed[file].entries[0], { vendor: null, holder_contracts_with_agency: null });
  assert.match(formatContractsEndingText(await browse(published(unnamed).env, { agency: PARKS })), / · vendor not printed · /);
});

test("the text gives one line for each contract, exact dollars, the count and the limits", async () => {
  const { env } = published();
  const { content: [{ text }] } = await call(env, { months: 12, offset: 2 });
  assert.match(text, /^2027-06-30 · DEPARTMENT OF EXAMPLE PARKS · Fernhollow Example Tree Co · Tree care, one more year · \$102,500\.50 · CT1-901-20260000001 · holder has 3 registered contracts with this agency in the file$/m);
  assert.match(text, /^2027-06-30 · OFFICE OF EXAMPLE JUSTICE \(128\) · .* · amount not in the file · CT1-128-20250000002/m);
  assert.match(text, / · \$0\.20 · CT1-128-20260000001 · registered as a renewal/);
  assert.match(text, /\n\n5 contracts match\. This page shows 3 to 5\.\n\nWhat this does not show: Every City contract\./);
  assert.doesNotMatch(text, /\$0(?!\.20)|expir|likely|incumbent/i);
  assert.match((await call(env, { months: 12 })).content[0].text, /5 contracts match\. This page shows 1 to 2\. For the next page, repeat the same request with offset 2\./);
  assert.match((await call(env, { months: 1, agency: PARKS })).content[0].text, /within 1 month of 2026-12-29.*\n\n0 contracts match\. This page shows none\./);
  const answer = await call(env, {});
  assert.deepEqual(answer.structuredContent.record_dates.map((date) => [date.kind, date.last_read_at]), [["passport_contracts", "2026-12-29"]]);
  const plain = await worker.fetch(new Request("https://api.cityscroll.org/contracts-ending?format=text"), env, { waitUntil() {} });
  assert.match(plain.headers.get("content-type"), /text\/plain/);
  assert.match(await plain.text(), /2 contracts match\./);
});

test("fifty contracts stay within the response budget, and longer ones are cut after a whole contract", async (t) => {
  const usual = numbered(60, () => ({ title: "Maintenance and repair of example playground equipment, citywide", holder_contracts_with_agency: 12, registered_as_renewal: true }));
  const whole = await call(published(releaseOf(usual, 100)).env, { limit: 50 });
  t.diagnostic(`response bytes at limit 50: ${researchResponseBytes(whole)}`);
  assert.equal(whole.structuredContent.contracts.length, 50);
  assert.ok(researchResponseBytes(whole) <= RESEARCH_TOOL_PAGE_MAX_BYTES);
  const { env } = published(releaseOf(numbered(60, () => ({ title: "Long title ".repeat(100).trim() })), 100));
  const cut = await call(env, { limit: 50 });
  assert.equal(cut.isError, undefined);
  assert.ok(researchResponseBytes(cut) <= RESEARCH_RESPONSE_MAX_BYTES);
  const { contracts, next_offset: next } = cut.structuredContent;
  assert.ok(contracts.length > 1 && contracts.length < 50);
  assert.equal(next, contracts.length);
  assert.equal((await browse(env, { offset: next, limit: 1 })).contracts[0].contract_id, usual[next].contract_id);
});
