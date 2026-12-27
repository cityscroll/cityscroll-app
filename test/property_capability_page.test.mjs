import assert from "node:assert/strict";
import test from "node:test";

import { PROPERTY_PAGE_SIZE } from "../capabilities/property.mjs";
import edgeWorker from "../site/_worker.js";
import pagesRoutes from "../site/_routes.json" with { type: "json" };
import {
  loadPropertyPage,
  parsePropertyQuery,
} from "../site/property_capability_page.mjs";
import fixture from "./fixtures/capability_ui_tier1/property_read_assets.json" with { type: "json" };

const ORIGIN = "https://cityscroll.org";
const ROUTE = "/browse/property/";
const FIRST = "1000730008";
const ACTIVE = "3030310015";
const UNLINKED = "20260804005";

function assetBinding(assets = fixture, { shellFallback = false } = {}) {
  return {
    async fetch(request) {
      const path = new URL(request.url).pathname;
      assert.equal(new URL(request.url).origin, ORIGIN);
      if (request.method === "HEAD") return new Response(null, { status: 400 });
      const key = path.match(/^\/data\/([a-z_]+)\.json$/)?.[1];
      if (key && Object.hasOwn(assets, key)) return Response.json(assets[key]);
      if (path.startsWith("/data/") || !shellFallback) return new Response(null, { status: 404 });
      return new Response('<html><body data-primary-context="home">App shell</body></html>', {
        headers: { "Content-Type": "text/html" },
      });
    },
  };
}

function runBrowse(search, ASSETS = assetBinding()) {
  return loadPropertyPage(parsePropertyQuery(new URLSearchParams(search)), {
    readAsset: (path) => ASSETS.fetch(new Request(`${ORIGIN}${path}`)),
  });
}

function fetchProperty(search = "", { ASSETS = assetBinding(), ...options } = {}) {
  return edgeWorker.fetch(new Request(`${ORIGIN}${ROUTE}${search}`, options), { ASSETS });
}

test("published exact keys unite the layers without merging notices or creating neighbour parcels", async () => {
  const { result } = await runBrowse("");
  assert.equal(result.availability, "complete");
  assert.equal(result.total_matches, 3);
  assert.deepEqual(result.results.map((row) => row.id), [FIRST, ACTIVE, UNLINKED]);
  const [parcel, active, notice] = result.results;
  assert.deepEqual(parcel, {
    kind: "parcel",
    id: FIRST,
    label: "16 South Street",
    href: "/parcels/1000730008/",
    borough: "Manhattan",
    processes: ["disposition", "zap", "ll48", "cofo", "tax-lien"],
    process_count: 5,
    notice: {
      id: "20260805001",
      label: "Disposition hearing & revised terms",
      href: "/notices/20260805001",
    },
  });
  assert.deepEqual(active.processes, ["zap"]);
  assert.equal(active.process_count, 1);
  assert.equal(notice.href, "/notices/20260804005");
  assert.equal(notice.kind, "notice");
  assert.equal(notice.process_count, undefined);
});

test("borough, address, BBL and process filters compose", async () => {
  const ids = async (query) => (await runBrowse(query)).result.results.map((row) => row.id);
  for (const process of ["ll48", "cofo", "tax-lien"]) {
    assert.deepEqual(await ids(`borough=manhattan&q=Pier+16&process=${process}`), [FIRST]);
  }
  assert.deepEqual(await ids("q=1-00073-0008&process=disposition"), [FIRST]);
  assert.deepEqual(await ids("boro=Brooklyn&process=zap"), [ACTIVE]);
  assert.deepEqual(await ids("borough=Queens&process=disposition&q=equipment"), [UNLINKED]);
  assert.deepEqual(await ids("q=Mismatched+Venue"), []);
  assert.deepEqual(await ids("borough=Brooklyn&q=South+Street"), []);
  assert.deepEqual(await ids("q=3030310016"), []);
});

test("Pages serves bounded HTML and semantic XML with the same rows, links and counts", async () => {
  const search = "?q=South+Street&borough=Manhattan&process=cofo";
  const response = await fetchProperty(search);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("vary"), "Accept");
  const html = await response.text();
  assert.ok(Buffer.byteLength(html) <= 50_000);
  assert.match(html, /href="\/brand\.css/);
  assert.match(html, /name="q"[^>]*value="South Street"/);
  assert.match(html, /<option value="Manhattan" selected>/);
  assert.match(html, /<option value="cofo" selected>/);
  assert.match(html, /href="\/browse\/property\/\?borough=Manhattan&amp;process=cofo" aria-label="Remove filter: South Street"/);
  assert.match(html, /href="\/browse\/property\/\?q=South\+Street&amp;process=cofo" aria-label="Remove filter: Manhattan"/);
  assert.match(html, /href="\/browse\/property\/\?q=South\+Street&amp;borough=Manhattan" aria-label="Remove filter: CofO"/);
  assert.match(html, /href="\/notices\/20260805001">Disposition hearing &amp; revised terms/);
  assert.doesNotMatch(html, /App shell|<script\b|Use with AI \(MCP\)/);

  const xmlResponse = await fetchProperty(`${search}&format=xml`);
  assert.match(xmlResponse.headers.get("content-type"), /^application\/xml/);
  const xml = await xmlResponse.text();
  assert.match(xml, /capability="property\.browse@1"/);
  assert.equal(xml, await (await fetchProperty(search, { headers: { Accept: "application/xml" } })).text());
  assert.deepEqual([...html.matchAll(/<li class="cap-row" data-id="([^"]+)"/g)].map((match) => match[1]), [FIRST]);
  assert.deepEqual([...xml.matchAll(/<id>(\d{10})<\/id>/g)].map((match) => match[1]), [FIRST]);
  assert.ok(html.includes(`href="/parcels/${FIRST}/"`));
  assert.ok(xml.includes(`<href>/parcels/${FIRST}/</href>`));
  assert.ok(xml.includes("<href>/notices/20260805001</href>"));
  assert.match(html, /data-process-count="5">5 connected processes/);
  assert.match(xml, /<process_count type="number">5<\/process_count>/);
  assert.match(xml, /<total_matches type="number">1<\/total_matches>/);

  const head = await fetchProperty(search, { method: "HEAD", headers: { Accept: "application/xml" } });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), xmlResponse.headers.get("content-type"));
  assert.equal(await head.text(), "");
});

test("bounded pages keep filters and render distinct rows even with long publisher labels", async () => {
  const assets = structuredClone(fixture);
  assets.land_project_catalog.projects = [];
  assets.property_cross_domain_lookup.by_bbl = {};
  assets.property_domain_observations.property_rows = Array.from({ length: PROPERTY_PAGE_SIZE * 2 + 1 }, (_, index) => ({
    request_id: `N${index}`,
    short_title: `Disposition ${index} ${"&".repeat(340)}`,
    property_location: { boroughs: ["Queens"] },
  }));
  const ASSETS = assetBinding(assets);
  const query = "borough=Queens&q=disposition&process=disposition";
  const first = await runBrowse(query, ASSETS);
  const second = await runBrowse(`${query}&page=2`, ASSETS);
  const last = await runBrowse(`${query}&page=1000`, ASSETS);
  assert.equal(first.result.results.length, PROPERTY_PAGE_SIZE);
  assert.equal(second.result.results.length, PROPERTY_PAGE_SIZE);
  assert.equal(last.state.page, 3);
  assert.equal(last.result.results.length, 1);
  assert.equal(new Set([...first.result.results, ...second.result.results, ...last.result.results].map((row) => row.id)).size, PROPERTY_PAGE_SIZE * 2 + 1);
  const html = await (await fetchProperty(`?${query}&page=2`, { ASSETS })).text();
  assert.match(html, /rel="prev" href="\/browse\/property\/\?q=disposition&amp;borough=Queens&amp;process=disposition"/);
  assert.match(html, /rel="next" href="\/browse\/property\/\?q=disposition&amp;borough=Queens&amp;process=disposition&amp;page=3"/);
  assert.ok(Buffer.byteLength(html) <= 50_000);
});

test("the Pages entry point serves a listed active lot while the biography is absent", async () => {
  const parcelPath = `/parcels/${ACTIVE}/`;
  assert.ok(pagesRoutes.include.some((path) => path.endsWith("*") && parcelPath.startsWith(path.slice(0, -1))));
  const ASSETS = assetBinding(fixture, { shellFallback: true });
  const parcel = await edgeWorker.fetch(new Request(`${ORIGIN}${parcelPath}`), { ASSETS });
  assert.equal(parcel.status, 200);
  const html = await parcel.text();
  assert.match(html, /<h1>Brooklyn — Block 3031, Lot 15 \(BBL 3030310015\)<\/h1>/);
  assert.match(html, /1 connected process · ZAP/);
  assert.doesNotMatch(html, /App shell/);
  const missing = await edgeWorker.fetch(new Request(`${ORIGIN}/parcels/3030310016/`), { ASSETS });
  assert.equal(missing.status, 404);
  const redirect = await edgeWorker.fetch(new Request(`${ORIGIN}/browse/property?process=zap`), { ASSETS });
  assert.equal(redirect.status, 301);
  assert.equal(redirect.headers.get("location"), `${ORIGIN}${ROUTE}?process=zap`);

  const legacyAssets = {
    fetch: (request) => new URL(request.url).pathname === ROUTE
      ? new Response("<h1>Disposition explorer</h1>", { headers: { "Content-Type": "text/html" } })
      : ASSETS.fetch(request),
  };
  for (const query of ["?ui=legacy", "?view=archive", "?asset=timber", "?process=hearing"]) {
    const legacy = await fetchProperty(query, { ASSETS: legacyAssets });
    assert.equal(await legacy.text(), "<h1>Disposition explorer</h1>");
  }
  const requestedXml = await fetchProperty("?ui=legacy&format=xml", { ASSETS: legacyAssets });
  assert.match(requestedXml.headers.get("content-type"), /^application\/xml/);
});

test("an unavailable layer stays distinguishable from a genuine empty match", async () => {
  const ASSETS = assetBinding({ ...fixture, dob_cofo_lookup: "<html>" });
  const partial = await fetchProperty("?process=cofo", { ASSETS });
  assert.equal(partial.status, 200);
  assert.match(await partial.text(), /Some records are unavailable \(CofO\)/);
  const empty = await fetchProperty("?q=no-such-address");
  assert.match(await empty.text(), /No property records match these filters/);
  const failed = await fetchProperty("?format=xml", { ASSETS: assetBinding({}) });
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get("cache-control"), "no-store");
  assert.match(await failed.text(), /<total_matches null="true"\/>/);
});
