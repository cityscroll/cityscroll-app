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
import { compareLeadsCrossingsGrid, GRID_RECEIPT_PATH, readGrid, replayGrid } from "./helpers/leads_crossings_grid_replay.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const text = read(LEADS_PATH);
const file = JSON.parse(text);
const leads = Object.values(file.leads);
const receipt = JSON.parse(read(RECEIPT_PATH));
const gridReceipt = JSON.parse(read(GRID_RECEIPT_PATH));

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
    "<h2 id=\"crossings-title\">Where two kinds of record meet</h2>",
    "data-leads-grid",
    "data-leads-crossings",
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

test("every lead links to its lead page at /leads/<slug>", async () => {
  const html = await (await get("/leads/?show=all")).text();
  const linked = [...html.matchAll(/href="\/leads\/([a-z0-9-]+)"/g)].map((match) => match[1]);
  assert.ok(linked.length >= leads.length);
  for (const slug of linked) assert.ok(Object.hasOwn(file.leads, slug), slug);
  assert.deepEqual([...new Set(linked)].sort(), leads.map((lead) => lead.slug).sort());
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

test("the grid has 36 squares, each count is the leads its link shows, and the squares hold every lead once", async () => {
  const result = await compareLeadsCrossingsGrid(text);
  assert.deepEqual(result.differences, []);
  assert.deepEqual([result.squares, result.filled + result.planned + result.empty, result.leads], [36, 36, leads.length]);
  assert.ok(result.filled > 0 && result.planned === 0 && result.empty > 0);
});

test("the grid comparison fails when one lead is served under another pair of kinds", async () => {
  const changed = structuredClone(file);
  const lead = Object.values(changed.leads).find(({ record_kinds: [a, b] }) => a !== b);
  lead.record_kinds = [lead.record_kinds[0], lead.record_kinds[0]];
  const { differences } = await compareLeadsCrossingsGrid(text, { served: JSON.stringify(changed) });
  assert.ok(differences.some(({ what }) => /^filled square |^rows the link returns /.test(what)), JSON.stringify(differences.map(({ what }) => what)));
});

test("the grid is a table a keyboard reads row by row, and a list under 700 pixels", async () => {
  const html = await (await get("/leads/")).text();
  const grid = readGrid(html);
  assert.match(html, /<table class="leads-grid" aria-labelledby="crossings-title" data-leads-grid>\n<thead><tr><td><\/td><th scope="col">Notices<\/th>/);
  assert.equal([...html.matchAll(/<th scope="row">/g)].length, 8);
  // Land and Contracts: the name reads in full, and the link is the feed narrowed to those two kinds.
  const square = grid.rows[1].cells[3];
  assert.deepEqual([square.link.name, square.link.href], [`Land and Contracts, ${square.count} ${square.count === 1 ? "lead" : "leads"}`, "/leads/?cross=land,contracts&show=all#leads"]);
  assert.equal(grid.rows[0].cells[0].link.name, `Notices only, ${grid.rows[0].cells[0].count} leads`);
  // All planned crossings are now published on the live grid; a planned square still renders cleanly when present.
  assert.equal(file.crossings_planned.length, 0);
  assert.equal(grid.rows.flatMap((row) => row.cells).filter((cell) => cell.planned).length, 0);
  const withPlan = structuredClone(file);
  withPlan.crossings_planned = [{ a: "Notices", b: "Lobbying", label: "Notices and lobbying", would_show: "Planned test crossing." }];
  const planHtml = await (await get("/leads/", site(JSON.stringify(withPlan)))).text();
  const planGrid = readGrid(planHtml);
  const plan = planGrid.rows.flatMap((row) => row.cells).find((cell) => cell.planned);
  assert.equal(plan.plan.sentence, "Planned test crossing.");
  assert.equal(plan.plan.name, "Notices and Lobbying: Not read together yet");
  assert.match(html, /\.leads-grid td:hover>\.leads-plan-tip,\.leads-plan:focus\+\.leads-plan-tip\{display:block\}/);
  // An empty square holds nothing a keyboard can stop at.
  assert.ok(grid.rows.flatMap((row, at) => row.cells.slice(at)).some((cell) => !cell.count && !cell.planned && cell.inner === ""));
  assert.doesNotMatch(/<section class="leads-section" id="crossings"[\s\S]*?<\/section>/.exec(html)[0], /tabindex=/);
  // The chosen square is marked in the grid and in the list, and its link shows the crossing whole.
  const chosen = await (await get(grid.rows[1].cells[1].link.href)).text();
  assert.equal([...chosen.matchAll(/data-leads-cross="contracts,contracts"[^>]*aria-current="true"/g)].length, 2);
  const whole = leads.filter((lead) => lead.record_kinds.join() === "Contracts,Contracts").length;
  assert.ok(whole > LEADS_FEED_SHOWN);
  assert.equal(readPage(chosen).rows.filter((row) => row.visible).length, whole);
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
  assert.deepEqual(leadsRoute("/leads/"), { kind: "front", slash: true });
  assert.deepEqual(leadsRoute("/leads/short-deadlines"), { kind: "lead", slug: "short-deadlines", slash: false });
  assert.equal(edgeRequestKind("https://cityscroll.org/leads/"), "leads");
  assert.equal(edgeRequestKind("https://cityscroll.org/leads/short-deadlines"), "lead");
  assert.equal(resolveAnalyticsSurface("/leads/").surface, "leads");
  assert.equal(resolveAnalyticsSurface("/leads/short-deadlines").surface, "lead");
  assert.ok(JSON.parse(read("site/_routes.json")).include.includes("/leads/*"));
  assert.ok(JSON.parse(read("site/_routes.json")).include.includes("/leads/*"));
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

const pinnedGrid = readPinned(gridReceipt.inputs.leads);
test("the pinned replay of the grid passes and matches its receipt", { skip: pinnedGrid === null ? "the lead file the receipt froze cannot be read in this checkout" : false }, async () => {
  const { elapsed_ms: _elapsed, ...result } = await replayGrid(gridReceipt);
  assert.equal(createHash("sha256").update(pinnedGrid).digest("hex"), gridReceipt.inputs.leads.sha256);
  assert.equal(Buffer.byteLength(pinnedGrid), gridReceipt.inputs.leads.bytes);
  for (const field of ["squares", "filled", "planned", "empty", "leads", "items_compared", "differences", "examples", "verdict"]) assert.deepEqual(result[field], gridReceipt[field], field);
  assert.equal(gridReceipt.verdict, "pass");
  assert.deepEqual(gridReceipt.differences, []);
  assert.match(gridReceipt.limits, /does not establish/);
});
