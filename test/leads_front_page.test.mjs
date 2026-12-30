// The Leads front page: every figure it prints is the lead file's, the filters
// are plain links, and the address is registered where a new address must be.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import edge, { edgeRequestKind } from "../site/pages_edge.mjs";
import { LEADS_FEED_SHOWN, LEADS_METHOD_HREF, leadShare, leadsRoute } from "../site/leads_page.mjs";
import { resolveAnalyticsSurface } from "../site/analytics_surface_taxonomy.mjs";
import { compareLeadsFrontPage, LEADS_PATH, readPage, readPinned, RECEIPT_PATH, replay } from "./helpers/leads_front_page_replay.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const text = read(LEADS_PATH);
const file = JSON.parse(text);
const leads = Object.values(file.leads);
const receipt = JSON.parse(read(RECEIPT_PATH));

function site(body = text) {
  const asked = [];
  return {
    asked,
    env: { ASSETS: { fetch: async (request) => {
      asked.push(new URL(request.url).pathname);
      return body === null ? new Response("not found", { status: 404 }) : new Response(body, { headers: { "content-type": "application/json" } });
    } } },
  };
}
const get = (path, { env } = site(), init) => edge.fetch(new Request(`https://cityscroll.org${path}`, init), env, {});

test("every count on the page equals the lead file, at every address a filter can make", async () => {
  const result = await compareLeadsFrontPage(text);
  assert.deepEqual(result.differences, []);
  assert.equal(result.leads, leads.length);
  assert.ok(result.items_compared > leads.length * 8);
});

test("the comparison fails when the page is made from a file with one different count", async () => {
  const changed = structuredClone(file);
  const [lead] = Object.values(changed.leads);
  lead.count -= 1;
  lead.figures.count.value -= 1;
  lead.parts[0].value += 1;
  const { differences } = await compareLeadsFrontPage(text, { served: JSON.stringify(changed) });
  assert.ok(differences.some(({ what }) => what === `count of ${lead.slug}`));
  assert.ok(differences.some(({ what }) => what === "input digest printed on the page"));
});

test("the page reads the lead file once and says which copy it was made from", async () => {
  const origin = site();
  const response = await get("/leads/", origin);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/html/);
  assert.deepEqual(origin.asked, ["/data/leads.json"]);
  const html = await response.text();
  assert.ok(html.includes(`<meta name="input-sha256" content="${createHash("sha256").update(text).digest("hex")}">`));
  assert.ok(html.includes('<link rel="canonical" href="https://cityscroll.org/leads/">'));
  assert.doesNotMatch(html.replace(/<script>[\s\S]*?<\/script>/, ""), /\bundefined\b|\bnull\b|NaN|\{[a-z_]+\}/);
});

test("top to bottom: headline, one sentence, a featured lead, six filters, the feed, the look-up box and the closing line", async () => {
  const html = await (await get("/leads/")).text();
  const order = [
    "<h1>Where the City&#39;s records disagree</h1>",
    "A lead is a reason to look. Each one says what was read, how many, and the ordinary explanation.",
    "data-lead-featured=",
    'aria-label="Kind of mismatch"',
    "data-leads-feed",
    "data-leads-more",
    'action="/search/" method="get" role="search"',
    `<a href="${LEADS_METHOD_HREF}">How leads are made</a>`,
  ].map((mark) => html.indexOf(mark));
  assert.ok(order.every((at) => at > 0), JSON.stringify(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.match(html, /<header class="document-mast">/);
  assert.match(html, /<label class="leads-lookup-label" for="leads-lookup">Look up a lot, a vendor, an agency or a notice<\/label>/);
  assert.match(html, /<input id="leads-lookup" name="q" type="search"/);

  const page = readPage(html);
  assert.equal(page.chips.length, 6);
  assert.equal(page.rows.filter((row) => row.visible).length, LEADS_FEED_SHOWN);
  assert.equal(page.more[2], String(leads.length));
  // The featured lead has the newest read of any lead.
  const newest = leads.flatMap((lead) => lead.what_was_read.map((reading) => reading.read_on)).sort().at(-1);
  assert.ok(file.leads[page.featured.slug].what_was_read.some((reading) => reading.read_on === newest));
});

test("a lead links to a finding page only where one is published", async () => {
  const html = await (await get("/leads/?show=all")).text();
  const published = new Set(Object.keys(JSON.parse(read("site/data/procurement_oversight_pages.json")).pages));
  const linked = [...html.matchAll(/href="\/oversight\/([a-z0-9-]+)\/"/g)].map((match) => match[1]);
  assert.ok(linked.length > 0);
  for (const slug of linked) assert.ok(published.has(slug) && Object.hasOwn(file.leads, slug), slug);
  assert.deepEqual([...new Set(linked)].sort(), leads.filter((lead) => lead.oversight_indicator).map((lead) => lead.slug).sort());
  assert.doesNotMatch(html, /href="(?:https:\/\/cityscroll\.org)?\/leads\/[a-z0-9]/);
});

test("the filters are links that work without a script", async () => {
  const html = await (await get("/leads/?mismatch=amounts-differ")).text();
  assert.match(html, /<a class="leads-chip" href="\/leads\/#leads" aria-current="true" data-leads-chip="amounts-differ"/);
  assert.match(html, /<a class="leads-chip" href="\/leads\/\?mismatch=dates-out-of-order#leads" data-leads-chip="dates-out-of-order"/);
  assert.match(html, /<a href="\/leads\/#leads" data-leads-clear>Clear the filter<\/a>/);
  const both = await (await get("/leads/?mismatch=Amounts%20differ&cross=contracts,notices")).text();
  const shown = readPage(both).rows.filter((row) => row.visible).map((row) => row.slug);
  assert.deepEqual(shown, leads.filter((lead) => lead.mismatch_kind === "Amounts differ" && [...lead.record_kinds].sort().join() === "Contracts,Notices").map((lead) => lead.slug));
  assert.ok(shown.length > 0);
  assert.match(both, /href="\/leads\/\?mismatch=amounts-differ&amp;cross=contracts%2Cnotices&amp;show=all#leads" data-leads-more hidden/);
  // A filter the list does not declare narrows nothing.
  assert.equal(readPage(await (await get("/leads/?mismatch=nothing&cross=notices")).text()).status, `Showing ${LEADS_FEED_SHOWN} of ${leads.length} leads`);
  // Two kinds no lead reads together: an empty feed that says so.
  const empty = await (await get("/leads/?cross=lobbying,notices")).text();
  assert.equal(readPage(empty).rows.filter((row) => row.visible).length, leads.filter((lead) => [...lead.record_kinds].sort().join() === "Lobbying,Notices").length);
});

test("a share never rounds a part up to the whole or down to nothing", () => {
  assert.deepEqual([leadShare(1, 1000), leadShare(999, 1000), leadShare(1000, 1000), leadShare(0, 1000), leadShare(127, 2402), leadShare(1, 0)],
    ["under 1%", "over 99%", "100%", "0%", "5%", ""]);
});

test("the address redirects to its slash, answers HEAD, and fails closed without the lead file", async () => {
  const bare = await get("/leads?mismatch=amounts-differ");
  assert.deepEqual([bare.status, bare.headers.get("location")], [301, "https://cityscroll.org/leads/?mismatch=amounts-differ"]);
  const head = await get("/leads/", site(), { method: "HEAD" });
  assert.deepEqual([head.status, await head.text()], [200, ""]);
  for (const body of [null, "{", JSON.stringify({ ...file, schema: "other" })]) {
    const response = await get("/leads/", site(body));
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("retry-after"), "60");
  }
});

test("the address is registered as its own surface", () => {
  assert.deepEqual(leadsRoute("/leads/"), { slash: true });
  assert.equal(leadsRoute("/leads/short-deadlines"), null);
  assert.equal(edgeRequestKind("https://cityscroll.org/leads/"), "leads");
  assert.equal(resolveAnalyticsSurface("/leads/").surface, "leads");
  assert.ok(JSON.parse(read("site/_routes.json")).include.includes("/leads/"));
});

// The receipt records the comparison made on the file frozen in it. A later
// lead file is covered by the first test above, on the file as it then stands.
const pinned = readPinned(receipt.inputs.leads);
test("the pinned replay passes and matches its receipt", { skip: pinned === null ? "the lead file the receipt froze cannot be read in this checkout" : false }, async () => {
  const { elapsed_ms: _elapsed, ...result } = await replay(receipt);
  assert.equal(createHash("sha256").update(pinned).digest("hex"), receipt.inputs.leads.sha256);
  assert.equal(Buffer.byteLength(pinned), receipt.inputs.leads.bytes);
  for (const field of ["views", "leads", "items_compared", "differences", "examples", "verdict"]) assert.deepEqual(result[field], receipt[field], field);
  assert.equal(receipt.verdict, "pass");
  assert.deepEqual(receipt.differences, []);
  assert.match(receipt.limits, /does not establish/);
});
