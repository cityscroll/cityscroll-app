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
