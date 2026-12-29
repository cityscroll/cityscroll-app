import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import { companyNameMatches, executeBidOpeningsBrowse } from "../../capabilities/bid_openings.mjs";
import { RESEARCH_RESPONSE_MAX_BYTES, researchResponseBytes } from "../../capabilities/research_response_limits.mjs";
import { bidOpeningsBesideContracts, createBidLedgerStore, handleBidOpenings, workerBidOpeningsBrowse } from "../src/bid_openings.mjs";
import { handleDataPlaneRequest } from "../src/lib/data_plane_origin.mjs";
import { handleMcp } from "../src/mcp.mjs";

// Records as published, cut to seven openings and the firms on them. A firm's counts are those of the whole release.
const SLICE = JSON.parse(readFileSync(new URL("./fixtures/bid-ledger/release-slice.json", import.meta.url), "utf8"));
const COMMIT = "a".repeat(40);
const sha = (value) => createHash("sha256").update(value).digest("hex");
const TUNNEL = "openings/82626B0055.json";

/** An environment whose data store serves `files` as one release. */
function published(files = SLICE) {
  const objects = new Map();
  const routes = {};
  for (const [name, document] of Object.entries(files)) {
    const text = `${JSON.stringify(document)}\n`;
    objects.set(`objects/${sha(text)}`, text);
    routes[`data/bid-ledger/${name}`] = { dataset_id: "bid-ledger", release_id: "bid-ledger-1", object_key: `objects/${sha(text)}`, sha256: sha(text), bytes: Buffer.byteLength(text), content_type: "application/json" };
  }
  const reads = [];
  const loadChannel = async () => ({ schema: "cityscroll.data_channel.v1", routes });
  const env = {
    GIT_COMMIT_SHA: COMMIT, DATA_PLANE_ENABLED: "true",
    DATA_PLANE: { get: async (key) => { reads.push(key); return objects.has(key) ? { body: objects.get(key) } : null; } },
  };
  env.BID_LEDGER_STORE = createBidLedgerStore(env, { read: (request, given) => handleDataPlaneRequest(request, given, { loadChannel }) });
  const serve = async (path) => (await handleDataPlaneRequest(new Request(`https://api.cityscroll.org/data/bid-ledger/${path}`), env, { loadChannel })).text();
  return { env, reads, serve };
}

const ask = async (env, query) => {
  const response = await handleBidOpenings(new Request(`https://api.cityscroll.org/bid-openings${query}`), env);
  return { status: response.status, headers: response.headers, body: await response.json() };
};
const browse = (env, input) => executeBidOpeningsBrowse(workerBidOpeningsBrowse(env), input);
const call = async (env, name, args) => (await (await handleMcp(new Request("https://api.cityscroll.org/mcp", {
  method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
}), env)).json()).result;

test("a contract number and an e-PIN, with or without punctuation, open the same bids", async () => {
  const { env } = published();
  for (const number of ["C547B", "c-547b", "82626B0055", "82626 b 0055"]) {
    const result = await browse(env, { number });
    assert.equal(result.total_matches, 1, number);
    const [opening] = result.results;
    assert.deepEqual([opening.contract_number, opening.epin, opening.opened_on, opening.bidder_count], ["C547B", "82626B0055", "2026-12-22", 3]);
    assert.deepEqual([opening.low_bidder, opening.low_amount_usd, opening.engineers_estimate_usd], ["SPC Construction Co., LLC", 796800000, 443000000]);
    assert.deepEqual(opening.bids.map((bid) => bid.amount_usd), [796800000, 905677316, 981756764]);
    assert.equal(opening.source.url, "https://www.nyc.gov/assets/dep/downloads/pdf/about/bids-and-proposals/bid-results.pdf");
  }
  assert.equal((await browse(env, { number: "GI-CONS-4" })).results[0].contract_number, "GI-CONS-4");
  assert.equal((await browse(env, { number: "547" })).availability, "empty", "part of a number is not the number");
});

test("the HTTP form names the bytes it read and repeats their bids", async () => {
  const { env, serve } = published();
  const { status, headers, body } = await ask(env, "?contract=82626B0055");
  assert.equal(status, 200);
  const bytes = await serve(TUNNEL);
  assert.equal(body.input_sha256, sha(bytes));
  assert.equal(body.input_url, `https://api.cityscroll.org/data/bid-ledger/${TUNNEL}`);
  assert.deepEqual(body.bids, JSON.parse(bytes).bids);
  assert.equal(body.build_commit, COMMIT);
  assert.equal(headers.get("access-control-allow-origin"), "*");
  assert.equal("bids" in (await ask(env, "?company=Welsbach")).body, false, "a company search has no single bid sheet at its top");
});

test("a company brings its published record and its openings, newest first", async () => {
  const { env } = published();
  const result = await browse(env, { company: "Welsbach Electric" });
  const [firm] = result.company.records;
  const held = SLICE["bidders.json"].bidders.find((one) => one.id === "welsbach-electric-corp");
  assert.deepEqual([firm.openings, firm.low_openings, firm.openings_with_an_incomplete_list], [held.openings, held.low_openings, held.openings_with_an_incomplete_list]);
  assert.deepEqual([firm.openings, firm.low_openings, firm.openings_with_an_incomplete_list], [106, 54, 12]);
  assert.equal("opening_ids" in firm, false);
  assert.deepEqual(result.results.map((opening) => opening.id), held.opening_ids);
  assert.equal(result.results.at(-1).bidders_complete, false);
  const spellings = await browse(env, { company: "E J electric" });
  assert.equal(spellings.company.records[0].openings, 115);
  const none = await browse(env, { company: "No Such Builder" });
  assert.deepEqual([none.availability, none.results, none.company.companies_found], ["empty", [], 0]);
});

test("a company name matches from the start of a word", () => {
  for (const [printed, query, expected] of [
    ["E-J Electric Installation Co.", "EJ Electric", true], ["E.J. ELECTRIC INSTALLATION CO.", "e-j electric", true], ["D'Onofrio General Contractors", "donofrio", true],
    ["Place Paving", "ace", false], ["Hylan Datacom & Electrical, LLC", "hylan datacom and electrical", true], ["", "ace", false],
  ]) assert.equal(companyNameMatches(printed, query), expected, `${query} in ${printed}`);
});

test("agency, dates and pages narrow the openings", async () => {
  const { env } = published();
  const all = await browse(env, {});
  assert.equal(all.total_matches, 7);
  assert.deepEqual((await browse(env, { agency: "dep" })).results.map((opening) => opening.agency), ["DEP", "DEP"]);
  assert.deepEqual((await browse(env, { openedFrom: "2026-12-01", openedTo: "2026-12-17" })).results.map((opening) => opening.opened_on), ["2026-12-17", "2026-12-16"]);
  const first = await browse(env, { limit: 4 });
  const second = await browse(env, { limit: 4, cursor: first.pagination.next_cursor });
  assert.deepEqual([...first.results, ...second.results].map((opening) => opening.id), all.results.map((opening) => opening.id));
  assert.equal(second.pagination.next_cursor, null);
  await assert.rejects(browse(env, { agency: "DEP", cursor: first.pagination.next_cursor }), /cursor is invalid or stale/);
  for (const [input, message] of [[{ limit: 11 }, /limit must be/], [{ openedFrom: "2026-02-31" }, /valid ISO date/], [{ agency: "DDC" }, /agency must be/], [{ number: "--" }, /letter or a digit/], [{ dates: "x" }, /does not accept/]]) {
    await assert.rejects(browse(env, input), message);
  }
  for (const query of ["?limit=ten", "?year=2026", "?agency=NYPD"]) assert.equal((await ask(env, query)).status, 400, query);
});

test("an amount that was not read stays null and is said in words", async () => {
  const { env } = published();
  const answer = await call(env, "browse_bid_openings", { number: "84119MBAD260" });
  const [opening] = answer.structuredContent.results;
  assert.deepEqual([opening.low_bidder, opening.low_amount_usd, opening.bids[0].amount_usd], [null, null, null]);
  assert.match(answer.content[0].text, /: amount not read\n/);
  assert.match((await call(env, "browse_bid_openings", { number: "84122MBTR497" })).content[0].text, /Part of this bid sheet was not read/);
});

test("the connector tool answers in words and stays within the response budget", async () => {
  const { env } = published();
  const answer = await call(env, "browse_bid_openings", { number: "C547B" });
  assert.match(answer.content[0].text, /SPC Construction Co\., LLC: \$796,800,000/);
  assert.match(answer.content[0].text, /Engineer's estimate: \$443,000,000/);
  assert.match(answer.content[0].text, /bid-results\.pdf/);
  assert.match((await call(env, "browse_bid_openings", { company: "Welsbach Electric" })).content[0].text, /on 106 bid openings .*lowest on at least one contract 54 times\. 12 of these/);
  assert.equal((await call(env, "browse_bid_openings", { contract: "C547B" })).isError, true);

  // Ten openings as large as a page of long sheets are cut after a whole opening, and the cursor goes on from there.
  const long = structuredClone(SLICE);
  const row = long["index.json"].openings[0];
  long["index.json"].openings = Array.from({ length: 10 }, (_, at) => ({ ...row, id: `DEP-LONG${at}`, path: `openings/LONG${at}.json` }));
  for (let at = 0; at < 10; at += 1) long[`openings/LONG${at}.json`] = { ...long[TUNNEL], id: `DEP-LONG${at}`, bids: Array.from({ length: 100 }, () => long[TUNNEL].bids[0]) };
  const cut = await call(published(long).env, "browse_bid_openings", {});
  assert.ok(researchResponseBytes(cut) <= RESEARCH_RESPONSE_MAX_BYTES);
  const { results, pagination } = cut.structuredContent;
  assert.ok(results.length > 1 && results.length < 10);
  assert.match(pagination.next_cursor, new RegExp(`^${results.length}\\.`));
});

test("a contracts search that finds nothing names the bid opening with that number", async () => {
  const { env } = published();
  const hint = await bidOpeningsBesideContracts(env, "C547B");
  assert.deepEqual([hint.tool, hint.arguments, hint.openings_found], ["browse_bid_openings", { number: "C547B" }, 1]);
  assert.match(hint.message, /^No contract has the number C547B, but we have a bid opening with it\. Use browse_bid_openings/);
  for (const query of [null, "", "road paving", "C547Z", "7"]) assert.equal(await bidOpeningsBesideContracts(env, query), null);
});

test("without published records the lookup is unavailable and not empty", async () => {
  const { env } = published({});
  const { status, body } = await ask(env, "?contract=C547B");
  assert.deepEqual([status, body.availability, body.results], [503, "unavailable", null]);
  assert.equal(await bidOpeningsBesideContracts(env, "C547B"), null);
  const broken = published({ ...SLICE, "index.json": { schema: "something.else" } });
  assert.equal((await ask(broken.env, "")).status, 503);
});

test("an index is parsed once for as long as its release stands", async () => {
  const { env, reads } = published();
  await browse(env, { number: "C547B" });
  const after = reads.length;
  await browse(env, { number: "C547B" });
  assert.equal(reads.length - after, 1, "only the opening's own file is read again");
});
