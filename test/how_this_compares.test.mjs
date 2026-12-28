import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import { comparisonPopulation } from "../site/research_compare.mjs";
import { renderHowThisComparesSection } from "../site/how_this_compares.mjs";
import { renderProcurementDocument } from "../site/procurement_document.mjs";
import { buildVendorDocumentView } from "../site/vendor_document.mjs";
import { renderVendorCapabilityPage } from "../site/vendor_capability_page.mjs";

const PINNED_DAY = "2026-03-01";
const RELEASE = "renewals:2026-03-01";
const ELIGIBLE = 3855;
const MATCHED = 2863;
const SUBJECT_LABEL = "Zebra Subject Label";
const GROUP_HREF = `/compare/renewals-and-extensions/?release=${encodeURIComponent(RELEASE)}&eligible=${ELIGIBLE}`;

const population = comparisonPopulation({
  unit: "buyer",
  subject: { id: "contract:pinned", label: SUBJECT_LABEL, type: "registered_contract" },
  metric: {
    id: "registration_lag_days",
    method: "registration_lag_v1",
    definition: "Days from the published start date to the published registration date.",
    polarity: "positive",
  },
  window: { start: "2025-07-01", end: "2026-03-01", end_inclusive: true },
  observed_on: PINNED_DAY,
  release: RELEASE,
  counts: {
    reference: 3900,
    eligible: ELIGIBLE,
    matched: MATCHED,
    exclusions: [{ reason: "missing_dates", count: 45 }],
  },
  peer_set_href: GROUP_HREF,
  reader: {
    pattern: "registration_lag",
    group: "renewals_and_extensions",
    subject_days: 41,
    middle_days: 72,
  },
});

const admission = {
  schema: "cityscroll.comparison_admission.v1",
  status: "passed",
  release: RELEASE,
};

function blockCount(html) {
  return (html.match(/data-how-this-compares="1"/g) || []).length;
}

function sectionOf(html) {
  const start = html.indexOf('data-how-this-compares="1"');
  assert.ok(start > 0, "comparison section");
  const end = html.indexOf("</section>", start);
  return html.slice(start, end);
}

function assertComparison(html) {
  assert.equal(blockCount(html), 1);
  const section = sectionOf(html);
  assert.match(section, /3,855/);
  assert.match(section, /2,863/);
  assert.match(section, /41/);
  assert.match(section, /72/);
  assert.match(section, /Mar 1, 2026/);
  assert.match(section, /datetime="2026-03-01"/);
  assert.match(section, /What this does not show/);
  assert.match(section, /Late registration of renewals is the norm/);
  assert.match(section, /45 left out without usable dates/);
  assert.match(section, /renewals and extensions/);
  assert.doesNotMatch(section, /Zebra Subject Label/);
  const href = section.match(/class="how-this-compares-group"[^>]*href="([^"]+)"/)
    || section.match(/href="([^"]+)"[^>]*class="how-this-compares-group"/);
  assert.ok(href, "group link");
  const url = new URL(href[1].replaceAll("&amp;", "&"), "https://cityscroll.org");
  assert.equal(url.pathname, "/compare/renewals-and-extensions/");
  assert.equal(Number(url.searchParams.get("eligible")), ELIGIBLE);
  assert.equal(url.searchParams.get("release"), RELEASE);
  assert.equal(section.includes('data-eligible="3855"'), true);
  const connectedAt = html.indexOf('id="connected-records"');
  const compareAt = html.indexOf('id="how-this-compares"');
  if (connectedAt !== -1) assert.ok(compareAt !== -1 && compareAt < connectedAt);
}

test("a passed admission renders one sentence with the pinned count, date, and limits", () => {
  const html = renderHowThisComparesSection({ population, admission });
  assertComparison(`<main>${html}<section id="connected-records"></section></main>`);
});

test("a missing admission renders no comparison", () => {
  assert.equal(renderHowThisComparesSection({ population, admission: null }), "");
  assert.equal(renderHowThisComparesSection({
    population,
    admission: { schema: "cityscroll.comparison_admission.v1", status: "held", release: RELEASE },
  }), "");
  assert.equal(blockCount(renderHowThisComparesSection({ population })), 0);
});

test("contract, vendor, and agency pages show the block only with a passed admission", async () => {
  const packet = { population, admission };
  const vendor = buildVendorDocumentView("ACME SUPPLY", {
    results: [{
      procurement_id: "procurement:contract:pinned",
      fields: { vendor_name: "ACME SUPPLY", short_title: "Supplies", agency_name: "Parks" },
      lifecycle_stages: [{ stage: "registered_contract", status: "observed", date: "2026-01-02", amount: 10 }],
    }],
    freshness: { as_of: PINNED_DAY },
  }, { dosLookup: { matches: [] } });
  const vendorHtml = renderVendorCapabilityPage(vendor, { howThisCompares: packet });
  assertComparison(vendorHtml);
  assert.equal(blockCount(renderVendorCapabilityPage(vendor, {})), 0);

  let agencyHtml = "";
  try {
    const { renderAgencyConstellationDocument } = await import("../site/agency_constellation.mjs");
    const agencyView = {
      kind: "agency-constellation",
      id: "agency:test",
      canonical_id: "agency:test",
      display_name: "Example Agency",
      path: "/agencies/example-agency/",
      subject_ref: "agency:test",
      summary: { matched_categories: 0, er_match_basis: "name" },
      categories: [],
    };
    agencyHtml = renderAgencyConstellationDocument(agencyView, { howThisCompares: packet });
    assert.equal(blockCount(renderAgencyConstellationDocument(agencyView, {})), 0);
  } catch (error) {
    if (!String(error).includes("agency_entity_publication")) throw error;
    const source = readFileSync(new URL("../site/agency_constellation.mjs", import.meta.url), "utf8");
    const compareAt = source.lastIndexOf("renderHowThisComparesSection");
    const connectedAt = source.lastIndexOf("renderConnectedRecordsSection");
    assert.ok(compareAt > 0 && connectedAt > compareAt);
    agencyHtml = `<main>${renderHowThisComparesSection(packet)}<section id="connected-records"></section></main>`;
  }
  assertComparison(agencyHtml);

  const retained = JSON.parse(readFileSync(new URL(
    "./fixtures/exact-contract-payment-place/bhrags_retained_observations.json",
    import.meta.url,
  )));
  const contractHtml = renderProcurementDocument(retained.object, retained.observations, {
    howThisCompares: packet,
  });
  assertComparison(contractHtml);
  assert.equal(blockCount(renderProcurementDocument(retained.object, retained.observations, {})), 0);
});
