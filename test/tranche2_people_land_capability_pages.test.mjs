import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  loadPeoplePage,
  parsePeopleQuery,
  renderPeopleCapabilityPage,
  renderPeopleCapabilityXml,
} from "../site/people_capability_page.mjs";
import {
  loadLandPage,
  parseLandQuery,
  renderLandCapabilityPage,
  renderLandCapabilityXml,
} from "../site/land_capability_page.mjs";
import { renderContractsCapabilityPage } from "../site/contracts_capability_page.mjs";
import edgeWorker from "../site/pages_edge.mjs";

const SITE_DIR = path.resolve("site");

function readSiteAsset(assetPath) {
  const full = path.join(SITE_DIR, assetPath.replace(/^\/+/, ""));
  if (!fs.existsSync(full)) return Promise.resolve({ ok: false, status: 404 });
  const raw = fs.readFileSync(full, "utf8");
  return Promise.resolve({ ok: true, status: 200, async json() { return JSON.parse(raw); } });
}

test("Tranche 2: people_capability_page renders real people_organizations_read_model under 35 KB (vs 1.97 MB legacy)", async () => {
  const parsed = parsePeopleQuery("ui=cap&q=Bronx&kind=community-board");
  assert.equal(parsed.ui, "cap");
  assert.equal(parsed.q, "Bronx");
  assert.equal(parsed.kind, "community-board");

  const fullLoaded = await loadPeoplePage(parsePeopleQuery("ui=cap"), { readAsset: readSiteAsset });
  assert.equal(fullLoaded.result.availability, "complete");
  assert.ok(fullLoaded.kindCounts.all > 100);
  assert.ok(fullLoaded.result.results.every((row) => row.kind !== "notice-only-hire" && row.kind !== "exact-person-appointment"), "default People capability view leads with connected civic hubs");
  const hiresOnly = await loadPeoplePage(parsePeopleQuery("ui=cap&kind=notice-only-hire"), { readAsset: readSiteAsset });
  assert.ok(hiresOnly.result.results.every((row) => row.kind === "notice-only-hire"), "notice-only hires remain reachable via explicit kind tab");
  const html = renderPeopleCapabilityPage(fullLoaded.result, {
    state: fullLoaded.state,
    kindCounts: fullLoaded.kindCounts,
    generatedAt: fullLoaded.generatedAt,
  });
  const bytes = Buffer.byteLength(html, "utf8");
  assert.ok(bytes < 35_000, `expected thin SSR HTML < 35 KB, got ${bytes} bytes`);
  assert.match(html, /People &amp; agencies/);
  assert.match(html, /cap-hub-tabs/);
  assert.match(html, /Ask with AI/i);
  assert.doesNotMatch(html, /August 5, 2026/);

  const filtered = await loadPeoplePage(parsed, { readAsset: readSiteAsset });
  assert.equal(filtered.result.availability, "complete");
  assert.ok(filtered.result.results.every((r) => r.kind === "community-board"));

  const xml = renderPeopleCapabilityXml(filtered.result, { state: filtered.state });
  assert.match(xml, /<\?xml/);
});

test("Tranche 2: land_capability_page renders real land_project_catalog under 35 KB (vs 442 KB legacy SPA)", async () => {
  const parsed = parseLandQuery("ui=cap&borough=Brooklyn&procedure=ULURP");
  assert.equal(parsed.borough, "Brooklyn");
  assert.equal(parsed.procedure, "ULURP");

  const loaded = await loadLandPage(parseLandQuery("ui=cap"), { readAsset: readSiteAsset });
  assert.equal(loaded.result.availability, "complete");
  assert.ok(loaded.result.total_matches >= 40);
  const html = renderLandCapabilityPage(loaded.result, {
    state: loaded.state,
    statusCounts: loaded.statusCounts,
  });
  const bytes = Buffer.byteLength(html, "utf8");
  assert.ok(bytes < 35_000, `expected thin SSR HTML < 35 KB, got ${bytes} bytes`);
  assert.match(html, /Land-use applications/);
  assert.match(html, /\/browse\/zoning\/#land\//);
  assert.doesNotMatch(html, /href="\/#land\//);
  assert.doesNotMatch(html, /August 5, 2026/);

  const xml = renderLandCapabilityXml(loaded.result, { state: loaded.state });
  assert.match(xml, /<\?xml/);
});

const LEGACY_PEOPLE_HTML = "<!doctype html><html><head><title>People + organizations - Browse - CityScroll</title></head><body><main data-browse-concept=\"people\">legacy people directory</main></body></html>";
const LEGACY_ZONING_HTML = "<!doctype html><html><head><title>Zoning - Browse - CityScroll</title></head><body>legacy zoning</body></html>";
const PEOPLE_MODEL = {
  schema: "cityscroll.people_organizations_read_model.v1",
  generated_at: "2026-12-10",
  rows: [{
    id: "community-board:bronx-cb-01",
    kind: "community-board",
    label: "Bronx Community Board 1",
    relation_state: "published",
    href: "/community-boards/bronx-cb-01/",
  }],
};
const LAND_CATALOG = {
  generated_at: "2026-12-10",
  projects: [{ project_id: "2024K0001", project_name: "Test rezoning", borough: "Brooklyn", ulurp_non: "ULURP", current_milestone_date: "2026-12-01" }],
};

function capabilityAssetEnv() {
  const files = {
    "/browse/people/": LEGACY_PEOPLE_HTML,
    "/browse/zoning/": LEGACY_ZONING_HTML,
    "/browse/places/": "<!doctype html><title>Places</title>",
    "/data/people_organizations_read_model.json": JSON.stringify(PEOPLE_MODEL),
    "/data/land_project_catalog.json": JSON.stringify(LAND_CATALOG),
    "/data/land_default_ulurp.json": JSON.stringify({ projects: [] }),
  };
  return {
    ASSETS: {
      async fetch(request) {
        const pathname = new URL(request.url).pathname;
        const body = files[pathname];
        if (body == null) return new Response("missing", { status: 404, headers: { "cache-control": "public, max-age=0, must-revalidate" } });
        const json = pathname.startsWith("/data/");
        return new Response(body, {
          status: 200,
          headers: {
            "content-type": json ? "application/json" : "text/html; charset=utf-8",
            "cache-control": "public, max-age=0, must-revalidate",
          },
        });
      },
    },
  };
}

test("Pages edge serves people and zoning capability documents by default, keeps ?ui=legacy fallback, and redirects /browse/places/ to /near-you/", async () => {
  const env = capabilityAssetEnv();
  const plainPeople = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/people/"), env);
  assert.equal(plainPeople.status, 200);
  assert.match(plainPeople.headers.get("content-type"), /text\/html/);
  const capabilityHtml = await plainPeople.text();
  assert.match(capabilityHtml, /<title>People &amp; agencies/);
  assert.match(capabilityHtml, /data-capability-ref="organizations\.browse@1"/);
  assert.match(capabilityHtml, /Bronx Community Board 1/);
  assert.doesNotMatch(capabilityHtml, /legacy people directory/);
  assert.ok(Buffer.byteLength(capabilityHtml) < 35_000);

  const filteredPeople = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/people/?q=Bronx"), env);
  assert.equal(filteredPeople.status, 200);
  assert.match(await filteredPeople.text(), /data-capability-ref="organizations\.browse@1"/);

  const legacyPeople = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/people/?ui=legacy"), env);
  assert.equal(legacyPeople.status, 200);
  assert.equal(legacyPeople.headers.get("cache-control"), "public, max-age=0, must-revalidate");
  assert.match(await legacyPeople.text(), /legacy people directory/);

  const plainZoning = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/zoning/"), env);
  assert.equal(plainZoning.status, 200);
  assert.match(await plainZoning.text(), /<title>Land-use applications/);

  const mapZoning = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/zoning/?view=map"), env);
  assert.equal(mapZoning.status, 200);
  assert.match(await mapZoning.text(), /legacy zoning/);

  const legacyZoning = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/zoning/?ui=legacy"), env);
  assert.equal(legacyZoning.status, 200);
  assert.match(await legacyZoning.text(), /legacy zoning/);

  const placesRedirect = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/places/?boro=Brooklyn"), env);
  assert.equal(placesRedirect.status, 302);
  assert.equal(placesRedirect.headers.get("location"), "https://cityscroll.org/near-you/?boro=Brooklyn");

  const legacyPlaces = await edgeWorker.fetch(new Request("https://cityscroll.org/browse/places/?ui=legacy"), env);
  assert.equal(legacyPlaces.status, 200);
  assert.match(await legacyPlaces.text(), /<title>Places<\/title>/);
});

test("Tranche 2: contracts_capability_page uses singular grammar for 1 registered contract / 1 open RFP", () => {
  const oneAward = {
    availability: "complete",
    total_matches: 1,
    matched_current_registered_amount: 50000,
    results: [],
    pagination: { returned: 1, next_cursor: null },
    freshness: { as_of: "2026-12-08" },
  };
  const awardHtml = renderContractsCapabilityPage(oneAward, {
    state: { mode: "award", q: "26026P0003225", agency: "", page: 1, after: "", context: false },
    options: { agencies: [] },
  });
  assert.match(awardHtml, /1 registered contract\b/);
  assert.doesNotMatch(awardHtml, /1 registered contracts\b/);
});
