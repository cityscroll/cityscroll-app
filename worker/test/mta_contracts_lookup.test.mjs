import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { countsText, findMtaCompanies, mtaCompanyKey, mtaContractIndex } from "../../capabilities/mta_contracts.mjs";
import { recordDatesForAnswer } from "../../capabilities/record_dates.mjs";
import { handleDataPlaneRequest } from "../src/lib/data_plane_origin.mjs";
import { handleMcp } from "../src/mcp.mjs";
import { handleMtaContracts } from "../src/mta_contracts.mjs";
import { MTA_CONTRACTS_SLICE, mtaContractFiles, mtaContractsDataPlane } from "./mta_contracts_fixture.mjs";

async function call(args, env = mtaContractsDataPlane()) {
  const response = await handleMcp(new Request("https://api.cityscroll.org/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.9" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_mta_contracts", arguments: args } }),
  }), env);
  return (await response.json()).result;
}

test("a contract number returns each year the State listed it", async () => {
  for (const contract of ["14-MNT-2932", "14 mnt 2932"]) {
    const { structuredContent: { entry, availability, freshness }, content: [{ text }] } = await call({ contract });
    assert.equal(availability, "available", contract);
    assert.deepEqual(entry.lines.map((line) => [line.fiscal_year, line.spent_in_year_usd, line.spent_to_date_usd, line.contract_amount_usd, line.bids_received]).slice(0, 3), [
      [2025, 0, 310158.23, 404570, 4], [2024, 85182.1, 310158.23, 404570, 4], [2023, 84777.05, 224976.13, 376370, 4],
    ]);
    assert.equal(entry.award_process, "Authority Contract - Competitive Bid");
    assert.equal(freshness.as_of, "2026-12-29T19:37:54.663Z");
    assert.match(text, /- 2024: spent \$85,182, \$310,158 to date, contract amount \$404,570, 4 bids/);
    assert.match(text, /award history from the State's yearly list, not open bids/);
  }
});

test("a number several companies hold returns each contract apart", async () => {
  const { structuredContent: { entry, results } } = await call({ contract: "S48004-2" });
  assert.equal(entry, null);
  assert.deepEqual([results.contracts, results.records_without_number], [3, 0]);
  assert.deepEqual(results.items.map((item) => [item.number, item.company, item.first_fiscal_year, item.last_fiscal_year]), [
    ["S48004-2", "HITACHI RAIL GTS USA INC", 2024, 2024], ["S48004-2", "GROUND TRANSPORTATION SYSTEMS USA INC", 2022, 2023], ["S48004-2", "THALES TRANSPORT AND SECURITY, INC.", 2018, 2021],
  ]);
  const one = await call({ contract: results.items[2].id });
  assert.deepEqual(one.structuredContent.entry.same_number.map((other) => other.company), ["HITACHI RAIL GTS USA INC", "GROUND TRANSPORTATION SYSTEMS USA INC"]);
});

test("a company returns its spending by year and never a total of contracts and records", async () => {
  const { structuredContent: { companies, results }, content: [{ text }] } = await call({ company: "Progress Rail Locomotive" });
  assert.deepEqual([companies.matching, companies.items[0].contracts, companies.items[0].records_without_number], [1, 1, 5]);
  assert.deepEqual(companies.items[0].by_year[0], { fiscal_year: 2025, spent_usd: 7459170.86, rows: 1 });
  assert.deepEqual([results.contracts, results.records_without_number], [1, 5]);
  assert.match(text, /^1 contract with a number, and 5 yearly records without one match "Progress Rail Locomotive"/);
  assert.equal(countsText({ contracts: 22950, records_without_number: 64672 }), "22,950 contracts with a number, and 64,672 yearly records without one");
});

test("different spellings stay different companies", async () => {
  const { structuredContent: { companies }, content: [{ text }] } = await call({ company: "gabrielli truck" });
  assert.deepEqual([companies.matching, companies.items.map((company) => company.name)], [2, ["GABRIELLI TRUCK SALES LTD", "GABRIELLI TRUCK LEASING LLC"]]);
  assert.match(text, /Each spelling is its own; they are not added together/);
  const { companies: published, list } = MTA_CONTRACTS_SLICE;
  const index = mtaContractIndex(list, published);
  assert.equal(findMtaCompanies(index, "Longo Electrical-Mechanical, Inc.").length, 1);
  assert.equal(mtaCompanyKey("Smith & Sons, Inc."), mtaCompanyKey("SMITH AND SONS INC"));
});

test("a damaged number is one year's record, with its reason and its leads", async () => {
  const { structuredContent: { results } } = await call({ words: "locomotive spare parts" });
  const record = results.items.find((item) => item.kind === "number_not_intact" && item.last_fiscal_year === 2023);
  const { structuredContent: { entry }, content: [{ text }] } = await call({ contract: record.id });
  assert.equal(entry.lines.length, 1);
  assert.equal(entry.note, "Contract number not published intact by the State (it printed 4.00E+23).");
  assert.deepEqual(entry.other_years.map((other) => other.fiscal_year), [2024, 2022, 2021]);
  assert.match(text, /which may be the same contract/);
  const several = (await call({ company: "3G Warehouse" })).structuredContent.results.items[0];
  assert.equal((await call({ contract: several.id })).structuredContent.entry.note, "The State put several orders on one line (\"Multiple PO's - NYCTA\").");
});

test("a broken date is shown as published beside our reading, or alone when it does not fit", async () => {
  const { structuredContent: { results } } = await call({ contract: "S48004-2" });
  const { content: [{ text }] } = await call({ contract: results.items[0].id });
  assert.match(text, /Awarded: 0015-09-02 as published; read as 2015-08-31/);
  const fire = (await call({ contract: "C3PSC-96-2439" })).structuredContent.entry.lines.find((line) => line.fiscal_year === 2024);
  assert.deepEqual([fire.award_date, fire.dates_read_as], ["0096-04-24", undefined]);
});

test("words and a company narrow each other", async () => {
  const { structuredContent: { results } } = await call({ company: "longo", words: "lift span" });
  assert.ok(results.items.length >= 1 && results.items.every((item) => item.company.startsWith("LONGO")));
  assert.equal((await call({ company: "longo", words: "locomotive" })).structuredContent.availability, "not_found");
});

test("nothing found is not the same as a list that could not be read", async () => {
  const missing = await call({ company: "zzqx" });
  assert.equal(missing.structuredContent.availability, "not_found");
  assert.match(missing.content[0].text, /Nothing in the State's list of MTA contracts, 2018 to 2025, matches "zzqx"/);
  assert.equal((await call({ company: "longo" }, mtaContractsDataPlane({ published: false }))).structuredContent.availability, "unavailable");
  for (const args of [{}, { company: "!!" }, { contract: "S48004-2", words: "signals" }, { company: "a".repeat(201) }]) assert.equal((await call(args)).isError, true, JSON.stringify(args));
});

test("the answer is dated by the day the State's list was read", async () => {
  const { structuredContent } = await call({ contract: "C3PSC-96-2439" });
  const dates = recordDatesForAnswer("get_mta_contracts", structuredContent, { nowMs: Date.parse("2026-12-30T00:00:00Z") });
  assert.deepEqual(dates.map((date) => [date.kind, date.last_read_at, date.state]), [["mta_annual_contracts", "2026-12-29T19:37:54.663Z", "current"]]);
  assert.equal(recordDatesForAnswer("get_mta_contracts", structuredContent, { nowMs: Date.parse("2027-03-01T00:00:00Z") })[0].state, "behind");
});

test("each entry has its own data address, the same bytes the answer names", async () => {
  const env = mtaContractsDataPlane();
  const { structuredContent: { entry } } = await call({ contract: "V33700AD" }, env);
  const response = await handleDataPlaneRequest(new Request(entry.record.url), env);
  const text = await response.text();
  assert.equal(createHash("sha256").update(text).digest("hex"), entry.record.sha256);
  assert.equal(response.headers.get("x-cityscroll-data-release"), "mta-yearly-contracts@r1");
  const again = await handleDataPlaneRequest(new Request(entry.record.url, { headers: { "if-none-match": response.headers.get("etag") } }), env);
  assert.equal(again.status, 304);
  const gone = await handleDataPlaneRequest(new Request("https://api.cityscroll.org/data/mta-yearly-contracts/NONE-1.json"), env);
  assert.deepEqual([gone.status, (await gone.json()).error], [404, "mta_contract_not_found"]);
  assert.equal((await handleDataPlaneRequest(new Request("https://api.cityscroll.org/data/mta-yearly-contracts/index.json"), env)).status, 200);
});

test("the HTTP address gives the same answer as JSON or text", async () => {
  const get = (query, env = mtaContractsDataPlane()) => handleMtaContracts(new Request(`https://api.cityscroll.org/mta-contracts${query}`), env);
  const json = await get("?contract=V33700AD");
  assert.deepEqual([json.status, (await json.json()).entry.number], [200, "V33700AD"]);
  assert.match(await (await get("?company=longo&format=text")).text(), /LONGO ELECTRICAL MECHANICAL, INC/);
  assert.deepEqual([(await get("?company=zzqx")).status, (await get("")).status, (await get("?company=longo", mtaContractsDataPlane({ published: false }))).status], [404, 400, 503]);
});

test("the slice counts the way the list does", () => {
  const { index, list } = MTA_CONTRACTS_SLICE;
  const { counts } = mtaContractIndex(list, MTA_CONTRACTS_SLICE.companies);
  assert.deepEqual(counts, { contracts: index.counts.contracts, records_without_number: index.counts.records_without_number });
  assert.doesNotMatch(JSON.stringify(mtaContractFiles()), /address_line|postal_code/);
});
