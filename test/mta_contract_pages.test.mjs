// MTA contracts since 2018: the search, a contract, a yearly record without a
// contract number, and a company's spending by year.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import edge, { edgeRequestKind } from "../site/pages_edge.mjs";
import { handleDataPlaneRequest } from "../worker/src/lib/data_plane_origin.mjs";
import { MTA_CONTRACTS_SLICE, mtaContractsDataPlane } from "../worker/test/mta_contracts_fixture.mjs";

const COMMIT = "d".repeat(40);
const root = new URL("../", import.meta.url);
const store = mtaContractsDataPlane();
const decode = (text) => text.replace(/<[^>]+>/g, " ").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&").replace(/\s+/g, " ").trim();
const main = (html) => /<main[\s\S]*<\/main>/.exec(html)[0];
const table = (html) => [.../<table[\s\S]*?<\/table>/.exec(main(html))[0].matchAll(/<tr>([\s\S]*?)<\/tr>/g)]
  .map((row) => [...row[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map((cell) => decode(cell[1])));
const recordId = (kind, year) => Object.values(MTA_CONTRACTS_SLICE.entries).find((entry) => entry.kind === kind && entry.lines[0].fiscal_year === year && entry.lines[0].company.startsWith(kind === "label_only" ? "SKADDEN" : "PROGRESS")).id;

function site(dataPlane = (request) => handleDataPlaneRequest(request, store)) {
  const asked = [];
  return {
    asked,
    env: {
      ASSETS: { fetch: async (request) => (new URL(request.url).pathname === "/data/first_class_freshness_report.json"
        ? Response.json({ deployment_identity: COMMIT })
        : new Response("<!doctype html><title>CityScroll home</title>", { headers: { "content-type": "text/html" } })) },
      DATA_PLANE_FETCH: async (url, init) => {
        asked.push(String(url));
        return (await dataPlane(new Request(url, { headers: init?.headers }))) || new Response("not published", { status: 404 });
      },
    },
  };
}
const get = (path, { env } = site(), init) => edge.fetch(new Request(`https://cityscroll.org${path}`, init), env, {});
const text = async (path) => decode(main(await (await get(path)).text()));

test("a contract shows each year's amount, spending and bids", async () => {
  const response = await get("/mta-contracts/14-MNT-2932/");
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.deepEqual(table(html).slice(0, 3), [
    ["Year", "Contract amount", "Spent that year", "Spent to date", "Bids received"],
    ["2025", "$404,570", "$0", "$310,158", "4"], ["2024", "$404,570", "$85,182", "$310,158", "4"],
  ]);
  const words = decode(main(html));
  assert.match(words, /How it was awarded Authority Contract - Competitive Bid/);
  assert.match(words, /These are past awards, not open bids\./);
  assert.match(html, /href="https:\/\/data\.ny\.gov\/d\/twsw-2mqa"/);
  assert.match(html, /<link rel="canonical" href="https:\/\/cityscroll\.org\/mta-contracts\/14-MNT-2932\/">/);
  const served = await (await handleDataPlaneRequest(new Request("https://api.cityscroll.org/data/mta-yearly-contracts/14-MNT-2932.json"), store)).text();
  assert.ok(html.includes(`<meta name="input-sha256" content="${createHash("sha256").update(served).digest("hex")}">`));
  assert.ok(html.includes(`<meta name="build-commit" content="${COMMIT}">`));
  assert.doesNotMatch(html, /noindex|\bundefined\b|\bnull\b|NaN/);
});

test("a yearly record says why it has no contract number and links possible matches", async () => {
  const html = await (await get(`/mta-contracts/${recordId("number_not_intact", 2024)}/`)).text();
  const words = decode(main(html));
  assert.match(words, /Contract number not published intact by the State \(it printed 4\.00E\+23\)\. This is one year's record, not a whole contract\./);
  assert.match(words, /Awarded 0013-06-07 as published; read as 2013-06-05/);
  assert.match(words, /Possibly the same contract Other years' records .* This is a lead, and no total uses it\. 2023: .* 2022: .* 2021:/);
  assert.match(html, /noindex/);
  assert.match(await text(`/mta-contracts/${recordId("label_only", 2022)}/`), /The State printed a label, "PSA-SKADDEN ARPS SLATE", in place of a contract number\./);
});

test("a number held by several companies leads to each of them", async () => {
  const response = await get("/mta-contracts/S48004-2/");
  assert.deepEqual([response.status, response.headers.get("location")], [302, "https://cityscroll.org/mta-contracts/?q=S48004-2"]);
  const html = await (await get("/mta-contracts/?q=S48004-2")).text();
  assert.match(decode(main(html)), /3 contracts with a number for "S48004-2"\./);
  const [, thales] = /href="(\/mta-contracts\/S48004-2-[0-9A-F]{6}\/)"[^>]*>[^<]*<\/a><span>THALES/.exec(html);
  assert.match(await text(thales), /Same number, another company .* 2024: HITACHI RAIL GTS USA INC 2023: GROUND TRANSPORTATION SYSTEMS USA INC/);
});

test("a company's page adds the money spent each year, over every row", async () => {
  const html = await (await get("/mta-contracts/companies/progress-rail-locomotive-inc/")).text();
  assert.deepEqual(table(html).slice(0, 3), [["Year", "Spent that year", "Rows in the list"], ["2025", "$7,459,171", "1"], ["2024", "$3,868,437", "1"]]);
  const words = decode(main(html));
  assert.match(words, /1 contract with a number, and 5 yearly records without one\./);
  assert.match(words, /Other spellings are separate companies here/);
});

test("the search finds a company, a kind of work or a number and counts contracts apart from records", async () => {
  assert.match(await text("/mta-contracts/?q=longo+electrical"), /Company LONGO ELECTRICAL MECHANICAL, INC 2 contracts with a number/);
  assert.match(await text("/mta-contracts/?q=locomotive+spare"), /1 contract with a number, and 5 yearly records without one for "locomotive spare"\./);
  const all = await get("/mta-contracts/");
  const html = await all.text();
  assert.match(decode(main(html)), /10 contracts with a number, and 13 yearly records without one\. Newest and largest first\./);
  assert.doesNotMatch(html, /noindex/);
  const none = await (await get("/mta-contracts/?q=%3Cscript%3Ezz")).text();
  assert.match(decode(main(none)), /Nothing in the list matches/);
  assert.doesNotMatch(none, /<script/);
});

test("other spellings of an address lead to the one page", async () => {
  for (const [from, to] of [
    ["/mta-contracts", "/mta-contracts/"], ["/mta-contracts?q=bus", "/mta-contracts/?q=bus"], ["/mta-contracts/v33700ad/", "/mta-contracts/V33700AD/"],
    ["/mta-contracts/V33700AD", "/mta-contracts/V33700AD/"], ["/mta-contracts/companies/", "/mta-contracts/"], ["/mta-contracts/companies", "/mta-contracts/"],
    ["/mta-contracts/companies/LONGO%20ELECTRICAL%20MECHANICAL,%20INC", "/mta-contracts/companies/longo-electrical-mechanical-inc/"],
  ]) {
    const response = await get(from);
    assert.deepEqual([response.status, response.headers.get("location")], [301, `https://cityscroll.org${to}`], from);
  }
  assert.equal(edgeRequestKind("https://cityscroll.org/mta-contracts/V33700AD/"), "mta-contract");
  assert.equal(edgeRequestKind("https://cityscroll.org/mta-contracts/companies/longo/"), "mta-contracts");
});

test("a contract the list does not have is not found, and an unread store is not called missing", async () => {
  for (const path of ["/mta-contracts/NO-SUCH-1/", "/mta-contracts/companies/nobody/", "/mta-contracts/V33700AD/extra", "/mta-contracts/%00/", "/mta-contracts/companies/%E0%A4%A/"]) {
    const missing = await get(path);
    assert.equal(missing.status, 404, path);
    assert.match(missing.headers.get("x-robots-tag"), /noindex/);
  }
  for (const path of ["/mta-contracts/V33700AD/", "/mta-contracts/?q=bus", "/mta-contracts/companies/longo/", "/mta-contracts/sitemap.xml"]) {
    const broken = await get(path, site(async () => new Response("down", { status: 502 })));
    assert.deepEqual([broken.status, broken.headers.get("cache-control")], [503, "no-store"], path);
  }
});

test("the download has every line as published with our reading beside it", async () => {
  const response = await get("/mta-contracts/14-MNT-2932/years.csv");
  assert.match(response.headers.get("content-type"), /text\/csv/);
  const lines = (await response.text()).trim().split("\r\n");
  assert.equal(lines.length, 7);
  assert.match(lines[2], /^2024,"LONGO ELECTRICAL MECHANICAL, INC",14-MNT-2932,.*,0016-04-03,2016-04-01,0016-03-27,2016-03-25,0025-01-02,2024-12-31,404570,85182\.1,310158\.23,94411\.77,4$/);
});

test("the sitemap lists contracts and not yearly records", async () => {
  const locations = [...(await (await get("/mta-contracts/sitemap.xml")).text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
  assert.equal(locations.length, MTA_CONTRACTS_SLICE.index.counts.contracts);
  assert.ok(locations.includes("https://cityscroll.org/mta-contracts/V33700AD/"));
  assert.ok(readFileSync(new URL("site/robots.txt", root), "utf8").includes("Sitemap: https://cityscroll.org/mta-contracts/sitemap.xml"));
  assert.ok(readFileSync(new URL("site/sitemap.xml", root), "utf8").includes("<loc>https://cityscroll.org/mta-contracts/</loc>"));
});

test("a visit reads prepared files from CityScroll's own store and nothing else", async () => {
  const visited = site();
  for (const path of ["/mta-contracts/V33700AD/", "/mta-contracts/?q=bus", "/mta-contracts/companies/nfi-parts/"]) await get(path, visited);
  assert.ok(visited.asked.length >= 2);
  for (const url of visited.asked) assert.match(url, /^https:\/\/api\.cityscroll\.org\/data\/mta-yearly-contracts\/(?:V33700AD|list|companies)\.json$/);
  const head = await get("/mta-contracts/V33700AD/", visited, { method: "HEAD" });
  assert.deepEqual([head.status, await head.text()], [200, ""]);
});
