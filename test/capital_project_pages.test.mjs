// Every capital project the City reports has a page with its budgets and
// completion dates, and a search page finds it by number or name.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import edge, { edgeRequestKind } from "../site/pages_edge.mjs";
import { handleDataPlaneRequest } from "../worker/src/lib/data_plane_origin.mjs";
import { capitalProjectsDataPlane } from "../worker/test/capital_projects_fixture.mjs";

const COMMIT = "d".repeat(40);
const RECORD = "https://api.cityscroll.org/data/capital-project-history/RED-366.json";
const root = new URL("../", import.meta.url);
const store = capitalProjectsDataPlane();
const decode = (text) => text.replace(/<[^>]+>/g, "").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&").replace(/\s+/g, " ").trim();
const main = (html) => /<main[\s\S]*<\/main>/.exec(html)[0];
const tables = (html) => [...main(html).matchAll(/<table[\s\S]*?<\/table>/g)].map(([table]) => (
  [...table.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((row) => [...row[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map((cell) => decode(cell[1])))
));

function site(dataPlane = (request) => handleDataPlaneRequest(request, store)) {
  const asked = [];
  return {
    asked,
    env: {
      ASSETS: { fetch: async (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === "/data/first_class_freshness_report.json") return Response.json({ deployment_identity: COMMIT });
        return new Response("<!doctype html><title>CityScroll home</title>", { headers: { "content-type": "text/html" } });
      } },
      DATA_PLANE_FETCH: async (url, init) => {
        asked.push(String(url));
        return (await dataPlane(new Request(url, { headers: init?.headers }))) || new Response("not published", { status: 404 });
      },
    },
  };
}
const get = (path, { env } = site(), init) => edge.fetch(new Request(`https://cityscroll.org${path}`, init), env, {});

test("RED-366 shows the six budgets the City reported", async () => {
  const response = await get("/capital-projects/RED-366/");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/html/);
  const html = await response.text();
  const [budgets, dates] = tables(html);
  assert.deepEqual(budgets, [
    ["City report", "Total budget"],
    ["September 2026", "$38,400,822"], ["September 2025 to May 2026", "$44,570,094"], ["January to May 2025", "$44,570,366"],
    ["September 2024", "$51,067,366"], ["September 2023 to May 2024", "$24,395,366"], ["May 2023", "$27,895,366"],
  ]);
  assert.deepEqual(dates, [
    ["City report", "Completion date"],
    ["January to September 2026", "June 18, 2029"], ["January to September 2025", "October 30, 2028"], ["May 2023 to September 2024", "June 30, 2028"],
  ]);
  const text = decode(main(html));
  assert.match(text, /The budget is \$38\.4 million, up from \$27\.9 million in May 2023\. It peaked at \$51\.1 million in September 2024\./);
  assert.match(text, /First listed by the City in September 2010, at \$589,000\./);
  assert.match(text, /\$90,178,057/);
  assert.match(html, /<h1>Reconstruction of Arthur Kill Road, Phase I<\/h1>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/cityscroll\.org\/capital-projects\/RED-366\/">/);
  assert.match(main(html), /href="https:\/\/data\.cityofnewyork\.us\/d\/fb86-vt7u"/);
  assert.doesNotMatch(html, /noindex|\bundefined\b|\bnull\b|NaN/);
});

test("the page names the exact bytes it was made from and the build that made it", async () => {
  const html = await (await get("/capital-projects/RED-366/")).text();
  const served = await (await handleDataPlaneRequest(new Request(RECORD), store)).text();
  assert.match(html, new RegExp(`<meta name="input-sha256" content="${createHash("sha256").update(served).digest("hex")}">`));
  assert.match(html, new RegExp(`<meta name="build-commit" content="${COMMIT}">`));
  assert.ok(html.includes(`<link rel="alternate" type="application/json" href="${RECORD}">`));
});

test("a number with no project is not found, and an unread store is not called missing", async () => {
  const missing = await get("/capital-projects/NO-SUCH-PROJECT/");
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get("x-robots-tag"), /noindex/);
  assert.doesNotMatch(await missing.text(), /CityScroll home/);
  for (const path of ["/capital-projects/RED-366/", "/capital-projects/?q=arthur", "/capital-projects/sitemap.xml"]) {
    const broken = await get(path, site(async () => new Response("down", { status: 502 })));
    assert.equal(broken.status, 503, path);
    assert.equal(broken.headers.get("cache-control"), "no-store");
  }
  for (const path of ["/capital-projects/RED-366/extra", "/capital-projects/%00/", "/capital-projects/%E0%A4%A/"]) assert.equal((await get(path)).status, 404, path);
});

test("other spellings of the address lead to the one page", async () => {
  for (const [from, to] of [
    ["/capital-projects", "/capital-projects/"], ["/capital-projects?q=pier", "/capital-projects/?q=pier"],
    ["/capital-projects/RED-366", "/capital-projects/RED-366/"], ["/capital-projects/red-366/", "/capital-projects/RED-366/"],
    ["/capital-projects/GOUV%2FMJR/", "/capital-projects/GOUV-MJR/"],
  ]) {
    const response = await get(from);
    assert.deepEqual([response.status, response.headers.get("location")], [301, `https://cityscroll.org${to}`], from);
  }
  assert.equal(edgeRequestKind("https://cityscroll.org/capital-projects/RED-366/"), "capital-project");
});

test("the search page finds a project by number, project id or name", async () => {
  const results = async (q) => [...main(await (await get(`/capital-projects/?q=${encodeURIComponent(q)}`)).text()).matchAll(/href="\/capital-projects\/([^/"?]+)\/"/g)].map((match) => match[1]);
  assert.deepEqual(await results("RED-366"), ["RED-366"]);
  assert.deepEqual(await results("4216"), ["HWR1140A", "RED-366"]);
  assert.deepEqual((await results("Arthur Kill Rd")).slice(0, 2), ["HWR1140A", "RED-366"]);
  const html = await (await get("/capital-projects/?q=arthur+kill")).text();
  assert.match(decode(main(html)), /RED-366 · Design and Construction · Staten Island \$38\.4 million, up from \$27\.9 million in May 2023/);
  assert.match(html, /<meta name="robots" content="noindex,follow">/);
  assert.match(html, /value="arthur kill"/);
  const none = await get("/capital-projects/?q=%3Cscript%3Ezz");
  assert.equal(none.status, 200);
  assert.match(decode(main(await none.text())), /No capital project matches/);
  const all = await (await get("/capital-projects/")).text();
  assert.match(decode(main(all)), /10 projects/);
  assert.doesNotMatch(all, /noindex/);
});

test("a project two agencies budget for names both and adds nothing up", async () => {
  const html = await (await get("/capital-projects/HL82MORHC/")).text();
  assert.deepEqual(tables(html)[0].slice(0, 3), [["City report", "Agency", "Total budget"], ["September 2026", "Citywide Administrative Services", "$1,239,000"], ["May 2024 to September 2026", "Health and Mental Hygiene", "$20,250,000"]]);
  assert.match(decode(main(html)), /Two agencies each report a budget under this number\. The amounts are separate\./);
});

test("the table downloads with every report the City published", async () => {
  const response = await get("/capital-projects/RED-366/budgets.csv");
  assert.match(response.headers.get("content-type"), /text\/csv/);
  const lines = (await response.text()).trim().split("\r\n");
  assert.equal(lines.length, 12);
  assert.equal(lines[0], "City report,Agency,Total budget,Spent so far,Figures as of");
  assert.equal(lines[1], "September 2026,Design and Construction,38400822,2232362,2026-05-18");
});

test("every project is in a sitemap that search engines are told about", async () => {
  const response = await get("/capital-projects/sitemap.xml");
  assert.match(response.headers.get("content-type"), /xml/);
  const text = await response.text();
  assert.equal(text.match(/<loc>/g).length, 10);
  assert.ok(text.includes("<loc>https://cityscroll.org/capital-projects/RED-366/</loc>"));
  assert.ok(readFileSync(new URL("site/robots.txt", root), "utf8").includes("Sitemap: https://cityscroll.org/capital-projects/sitemap.xml"));
  assert.ok(readFileSync(new URL("site/sitemap.xml", root), "utf8").includes("<loc>https://cityscroll.org/capital-projects/</loc>"));
});

test("a visit reads prepared files from CityScroll's own store and nothing else", async () => {
  const visited = site();
  for (const path of ["/capital-projects/RED-366/", "/capital-projects/?q=arthur", "/capital-projects/sitemap.xml"]) await get(path, visited);
  assert.ok(visited.asked.length >= 2);
  for (const url of visited.asked) assert.match(url, /^https:\/\/api\.cityscroll\.org\/data\/capital-project-history\/(?:RED-366|names)\.json$/);
  const head = await get("/capital-projects/RED-366/", visited, { method: "HEAD" });
  assert.deepEqual([head.status, await head.text()], [200, ""]);
});
