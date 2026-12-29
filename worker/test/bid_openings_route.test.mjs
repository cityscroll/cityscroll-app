import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import { BID_OPENINGS_BROWSE_LIMITS, companyNameMatches, executeBidOpeningsBrowse, rivalsOfFirm } from "../../capabilities/bid_openings.mjs";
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

// Pairs in the published shape. The two electrical pairs carry the counts of the whole release.
const pairOf = (a, b, openings, lots, lowA, lowB, other) => ({
  bidders: [a, b], shared_openings: openings, shared_lots: lots + 2, lots_with_a_low_bid: lots, low_lots: [lowA, lowB],
  lots_another_bidder_was_low: other, lots_with_a_tied_low_bid: lots - lowA - lowB - other, agencies: ["DOT"],
});
const RIVALS = {
  schema: "cityscroll.bid_ledger_rivals.v1", build_commit: COMMIT,
  pairs: [
    pairOf("hellman-electric-corp", "welsbach-electric-corp", 85, 119, 23, 49, 47),
    pairOf("ej-electric-installation-co", "welsbach-electric-corp", 81, 108, 34, 43, 31),
    pairOf("ej-electric-installation-co", "hellman-electric-corp", 90, 120, 40, 30, 50),
    pairOf("welsbach-electric-corp", "a-firm-the-bidder-file-does-not-hold", 3, 3, 1, 1, 1),
  ],
};

test("a company's record lists the companies it bid against and which of the two was lowest", async () => {
  const { env } = published({ ...SLICE, "rivals.json": RIVALS });
  const nameOf = (id) => SLICE["bidders.json"].bidders.find((one) => one.id === id).name;
  const [firm] = (await browse(env, { company: "Welsbach Electric" })).company.records;
  assert.deepEqual([firm.rivals.total, firm.rivals.truncated, firm.rivals.all_pairs_url], [2, false, "https://api.cityscroll.org/data/bid-ledger/rivals.json"]);
  // Welsbach is second in the first pair, and its own low count is read from that place.
  assert.deepEqual(firm.rivals.listed, [
    { name: nameOf("hellman-electric-corp"), shared_openings: 85, shared_lots: 121, lots_with_a_low_bid: 119, low_lots_of_this_company: 49, low_lots_of_the_other_company: 23, lots_another_bidder_was_low: 47 },
    { name: nameOf("ej-electric-installation-co"), shared_openings: 81, shared_lots: 110, lots_with_a_low_bid: 108, low_lots_of_this_company: 43, low_lots_of_the_other_company: 34, lots_another_bidder_was_low: 31 },
  ]);
  assert.match(firm.rivals.note, /lowest bid is not an award/);
  assert.equal(JSON.stringify(firm.rivals).includes("a-firm-the-bidder-file-does-not-hold"), false);

  const http = await ask(env, "?company=Welsbach+Electric");
  assert.deepEqual(http.body.company.records[0].rivals, firm.rivals, "the HTTP form and the connector give one record");
  const words = (await call(env, "browse_bid_openings", { company: "Welsbach Electric" })).content[0].text;
  assert.match(words, /It bid against 2 other companies\. Met most often:\n  Hellman Electric[^\n]*: 85 openings with both; of 119 contracts compared, Welsbach Electric Corp\. was lowest on 49, Hellman Electric[^\n]* on 23, a third bidder on 47\./);
});

test("a company's record is given without rivals when the pairs are missing or misshapen, and never says none for not known", async () => {
  for (const files of [SLICE, { ...SLICE, "rivals.json": { ...RIVALS, schema: "another" } }, { ...SLICE, "rivals.json": { ...RIVALS, pairs: [{ bidders: ["only-one"] }] } }]) {
    const result = await browse(published(files).env, { company: "Welsbach Electric" });
    assert.equal(result.availability, "complete");
    assert.deepEqual([result.company.records[0].openings, result.company.records[0].rivals], [106, null]);
  }
  const { env } = published(SLICE);
  assert.doesNotMatch((await call(env, "browse_bid_openings", { company: "Welsbach Electric" })).content[0].text, /bid against|No other company/);
  const alone = (await browse(published({ ...SLICE, "rivals.json": { ...RIVALS, pairs: [] } }).env, { company: "Welsbach Electric" })).company.records[0].rivals;
  assert.deepEqual([alone.total, alone.listed], [0, []]);
});

test("the companies met most often come first and a long list says it was cut", () => {
  const firm = { id: "a", name: "A Co" };
  const firms = [firm, ...Array.from({ length: 30 }, (_, at) => ({ id: `b${at}`, name: `B${String(at).padStart(2, "0")} Co` }))];
  const pairs = firms.slice(1).map((other, at) => (at % 2 ? pairOf("a", other.id, at + 1, at + 1, at + 1, 0, 0) : pairOf(other.id, "a", at + 1, at + 1, 0, at + 1, 0)));
  const rivals = rivalsOfFirm(firm, pairs, firms);
  assert.deepEqual([rivals.total, rivals.listed.length, rivals.truncated], [30, BID_OPENINGS_BROWSE_LIMITS.rivalsPerCompany, true]);
  assert.deepEqual(rivals.listed.map((row) => row.shared_openings), Array.from({ length: BID_OPENINGS_BROWSE_LIMITS.rivalsPerCompany }, (_, at) => 30 - at));
  assert.ok(rivals.listed.every((row) => row.low_lots_of_this_company === row.shared_openings && row.low_lots_of_the_other_company === 0));
  assert.equal(rivalsOfFirm({ name: "No id" }, pairs, firms), null);
  assert.equal(rivalsOfFirm(firm, null, firms), null);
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

  // Five companies with a full list of rivals each leave less room for openings, and the answer still fits.
  const crowded = structuredClone(long);
  const firm = crowded["bidders.json"].bidders[0];
  const others = Array.from({ length: 40 }, (_, at) => ({ ...firm, id: `other-${at}`, name: `Another Long-Named Contracting Company of New York Number ${at}, Inc.`, names_printed: [`Other ${at}`], opening_ids: [] }));
  const five = Array.from({ length: 5 }, (_, at) => ({ ...firm, id: `crowd-${at}`, name: `Crowd Builders ${at}`, names_printed: [`Crowd Builders ${at}`], opening_ids: crowded["index.json"].openings.map((one) => one.id) }));
  crowded["bidders.json"].bidders = [...five, ...others];
  crowded["rivals.json"] = { ...RIVALS, pairs: five.flatMap((one) => others.map((other, at) => pairOf(one.id, other.id, 40 - at, 50, 20, 20, 10))) };
  const full = await call(published(crowded).env, "browse_bid_openings", { company: "Crowd Builders" });
  assert.ok(researchResponseBytes(full) <= RESEARCH_RESPONSE_MAX_BYTES);
  assert.deepEqual(full.structuredContent.company.records.map((one) => [one.rivals.total, one.rivals.listed.length, one.rivals.truncated]), Array.from({ length: 5 }, () => [40, 10, true]));
  assert.ok(full.structuredContent.results.length >= 1 && full.structuredContent.results.length <= results.length);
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
