// Live use also requires CITYSCROLL_LIVE_CHECK=procurement-detail.
// Production-only canary for the canonical procurement route and its two exact
// identifier searches. It requires explicit opt-in so unit, time-travel, and
// other local test families never turn into an unbounded network read.

import "../tools/test_network.cjs";
import assert from "node:assert/strict";
import test from "node:test";
import { fetchUntilOk } from "./helpers/fetch_until_ok.mjs";

const PROCUREMENT_ID = "procurement:contract:CT107120258801626";
const ROUTE = `/procurements/${encodeURIComponent(PROCUREMENT_ID)}`;
const BASE = (process.env.CITYSCROLL_PROCUREMENT_BASE_URL || "https://cityscroll.org").replace(/\/$/, "");
const API_BASE = (process.env.CITYSCROLL_PROCUREMENT_API_BASE_URL || "https://api.cityscroll.org").replace(/\/$/, "");

function matchingRecords(value, output = []) {
  if (Array.isArray(value)) {
    for (const item of value) matchingRecords(item, output);
  } else if (value && typeof value === "object") {
    if (value.object_ref === PROCUREMENT_ID || value.procurement_id === PROCUREMENT_ID) {
      output.push(value);
    } else {
      for (const child of Object.values(value)) matchingRecords(child, output);
    }
  }
  return output;
}

function distinctMatchingObjectRefs(value) {
  return new Set(matchingRecords(value).map((record) => record.object_ref || record.procurement_id)).size;
}

async function getJson(url) {
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  assert.equal(response.status, 200, url);
  return { response, payload: await response.json() };
}

if (process.env.LIVE_PROCUREMENT_CANARY !== "1") {
  test("production procurement canary skipped without explicit opt-in", () => {});
} else {
  test("production procurement route and exact identifier searches remain in parity", async () => {
    // A fresh Pages deploy can answer 404 for a few seconds; re-fetch for up to ~60 s, then assert 200 as before.
    const page = await fetchUntilOk(`${BASE}${ROUTE}`, { headers: { Accept: "text/html" } });
    assert.equal(page.status, 200);
    const html = await page.text();
    for (const href of [
      "/agencies/homeless-services/",
      "/vendors/BHRAGS%20HOME%20CARE/",
      "/search/?q=CT107120258801626",
      "/search/?q=07124E0044001",
      "/notices/20240829105",
      "https://a0333-passportpublic.nyc.gov/contracts.html",
      "https://www.checkbooknyc.com/smart_search/citywide?search_term=CT107120258801626",
    ]) assert.ok(html.includes(`href="${href}"`), href);
    // Each date is proven twice in one element: the ISO day a machine reads and the words a resident reads.
    for (const date of [
      '<dt>Contract start</dt><dd><time datetime="2023-10-11">Oct 11, 2023</time>',
      '<dt>Contract end</dt><dd><time datetime="2026-06-30">Jun 30, 2026</time>',
      '<dt>Registration date</dt><dd><time datetime="2024-08-28">Aug 28, 2024</time>',
      'data-lifecycle-date="2024-08-28">Aug 28, 2024<',
      'data-lifecycle-date="2024-09-05">Sep 5, 2024<',
    ]) assert.ok(html.includes(date), date);
    for (const copy of ["Homeless Services", "BHRAGS HOME CARE CORP"]) {
      assert.ok(html.includes(copy), copy);
    }
    assert.doesNotMatch(html, /Lookup not run|NYS ABO|procurement-opportunity-window|procurement-opportunity-month/);

    for (const query of ["CT107120258801626", "07124E0044001"]) {
      const { payload } = await getJson(`${API_BASE}/search?q=${encodeURIComponent(query)}`);
      assert.equal(payload.results.length, 1, query);
      assert.equal(distinctMatchingObjectRefs(payload), 1, query);
    }
  });
}
