import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { detectNodePageCruft } from "../site/civic_document_chrome.mjs";
import { buildDistrictDigestView, buildMonitorPackView, buildParcelBiographyView, districtDigestPath, districtDigestSubjectRef, districtPivotHref, monitorPackPath, monitorPackSubjectRef, parcelPath, parcelSectionLabel, renderComposedObjectDocument } from "../site/composed_object_documents.mjs";
import { PARCEL_PROCESS_SECTION_ORDER } from "../site/parcel_scope.mjs";
import { projectAgencyConstellationAsOf } from "../site/civic_time_ledger.mjs";

const registry = JSON.parse(readFileSync(new URL("../site/data/watch_templates.json", import.meta.url), "utf8"));
const digests = JSON.parse(readFileSync(new URL("../site/data/district_weekly_digests.json", import.meta.url), "utf8"));
const crossDomain = JSON.parse(readFileSync(new URL("../site/data/property_cross_domain_lookup.json", import.meta.url), "utf8"));
const taxLien = JSON.parse(readFileSync(new URL("./fixtures/parcel_lookups/tax_lien_sale_bbl.fixture.json", import.meta.url), "utf8"));
const cofo = JSON.parse(readFileSync(new URL("./fixtures/parcel_lookups/dob_cofo_lookup.fixture.json", import.meta.url), "utf8"));

test("monitor packs are independently addressable typed documents", () => {
  const view = buildMonitorPackView(registry, "restaurants");
  assert.equal(monitorPackPath("restaurants"), "/following/packs/restaurants/");
  assert.equal(monitorPackSubjectRef("restaurants"), "monitor-pack:restaurants");
  assert.equal(view.kind, "monitor-pack");
  assert.ok(view.watches.length >= 2);
  const html = renderComposedObjectDocument(view);
  assert.match(html, /data-civic-object-kind="monitor-pack"/);
  assert.match(html, /data-export-class="object_identity"/);
  assert.match(html, /data-object-export="xlsx"/);
  assert.match(html, /data-pack-attention/);
  assert.match(html, /one weekly email with \d+ sections/);
  assert.match(html, /Sample subject line: CityScroll: still following/);
});

test("composed-object rendering fails closed on reader-facing cruft", () => {
  const view = { ...buildMonitorPackView(registry, "restaurants"), title: "No data" };
  assert.throws(() => renderComposedObjectDocument(view), /reader-facing cruft/i);
});

test("district digests preserve the canonical district identity through scope", () => {
  const view = buildDistrictDigestView(digests, "33");
  assert.equal(districtDigestPath("33"), "/districts/council/33/digest/");
  assert.equal(districtDigestSubjectRef("33"), "district-digest:council-33");
  assert.equal(view.council_district, "33");
  assert.match(districtPivotHref("33"), /council=33/);
  const html = renderComposedObjectDocument(view);
  assert.match(html, /data-civic-object-kind="district-digest"/);
  assert.match(html, /data-subject-ref="district:council-33"/);
  assert.doesNotMatch(html, /Sources and limits|CityScroll groups public records/i);
});

test("parcel biographies are complete civic-object documents with exact-BBL watches", () => {
  const bbl = Object.keys(crossDomain.by_bbl).find((id) => cofo.by_bbl[id]);
  const view = buildParcelBiographyView({ bbl, crossDomain, taxLien, cofo });
  assert.equal(parcelPath(bbl), `/parcels/${bbl}/`);
  assert.equal(view.kind, "parcel");
  assert.deepEqual(view.sections && Object.keys(view.sections), ["property", "land", "ll48", "tax_lien", "cofo"]);
  assert.deepEqual([...PARCEL_PROCESS_SECTION_ORDER], ["property", "land", "tax_lien", "ll48", "cofo"]);
  const html = renderComposedObjectDocument(view);
  assert.match(html, /rel="canonical" href="https:\/\/cityscroll\.org\/parcels\/\d{10}\//);
  assert.match(html, /lens=property/);
  // Watch filter is URL-encoded in the href (colon → %3A).
  assert.match(html, new RegExp(`subject_refs_all(?:.|\\n)*?bbl(?:%3A|:)${bbl}`));
  assert.match(html, /reader-friendly record of public information connected with this parcel/);
  assert.match(html, /Public records connected with this parcel, arranged by civic process/);
  assert.doesNotMatch(html, /grouped by source/i);
  assert.doesNotMatch(html, /public records that name this exact parcel/i);
  assert.match(html, /data-export-class="object_identity"/);
  assert.match(html, /data-export-class="object_actions"/);
  assert.match(html, /data-export-class="object_members"/);
  assert.match(html, /data-export-class="object_provenance"/);
  assert.match(html, /data-civic-time-ledger="1"/);
  assert.match(html, /Filter this parcel’s linked records by date/);
  assert.doesNotMatch(html, /System time|system-time|not retained/i);
  // Parcel scope keeps land rows on the in-app #land/<id> route until the parcel
  // biography renderer links same-origin paths (see land_project_record_links).
  assert.match(html, /href="#land\/[A-Za-z0-9_-]+"/);
  assert.doesNotMatch(html, /#land\?project=/);
  // Shared node-page layout (same grammar as exam documents).
  assert.match(html, /class="node-document civic-object-document"/);
  assert.match(html, /class="node-hero civic-object-hero"/);
  assert.match(html, /class="[^"]*node-actions/);
  assert.match(html, /class="[^"]*node-action[^"]*primary/);
  assert.match(html, /data-node-document="1"/);
  // Populated civic-process sections render as labeled cards; empty ones omit.
  const populated = PARCEL_PROCESS_SECTION_ORDER
    .filter((kind) => view.sections[kind]?.items?.length)
    .map((kind) => [kind, view.sections[kind]]);
  assert.ok(populated.length >= 1, "demo parcel should have at least one populated section");
  for (const [kind] of populated) {
    const label = parcelSectionLabel(kind);
    assert.match(html, new RegExp(`data-parcel-biography-domain="${kind}"[^>]*>[\\s\\S]*?<h2>${label}<\\/h2>`));
  }
  // Rendered section cards follow civic-process order, not source-object insertion.
  const domainOrder = [...html.matchAll(/data-parcel-biography-domain="([^"]+)"/g)].map((m) => m[1]);
  const expectedOrder = populated.map(([kind]) => kind);
  assert.deepEqual(domainOrder, expectedOrder, "parcel sections must render in civic-process order");
  for (const [kind, section] of Object.entries(view.sections)) {
    if (section.items?.length) continue;
    assert.doesNotMatch(html, new RegExp(`data-parcel-biography-domain="${kind}"`));
  }
  assert.doesNotMatch(html, /No .* listed for this parcel/i);
  assert.doesNotMatch(html, /No linked record is listed/i);
  assert.doesNotMatch(html, /date not published|Sources and limits/i);
  // Source is provenance ↗ only — never a primary City Record button or source-name organizer.
  const primaryActions = [...html.matchAll(/class="[^"]*primary[^"]*"[^>]*>([^<]+)</g)].map((m) => m[1]);
  assert.ok(primaryActions.includes("Watch this parcel"));
  assert.ok(primaryActions.every((label) => !/city record/i.test(label)));
  assert.doesNotMatch(html, /class="node-muted">City Record Online/);
  assert.doesNotMatch(html, />City Record Online</);
  if (view.sections.property?.items?.length) {
    assert.match(html, /ui-official-source-link[^>]+RequestDetail/);
    assert.match(html, /Official notice<span aria-hidden="true">↗<\/span>/);
  }
  if (view.sections.land?.items?.length) {
    assert.match(html, /ui-official-source-link[^>]+zap\.planning\.nyc\.gov\/projects\//);
  }
  assert.deepEqual(detectNodePageCruft(html), []);
  const landHeadings = html.match(/<h2[^>]*>Land-use process<\/h2>/g) || [];
  if (view.sections.land?.items?.length) {
    assert.equal(landHeadings.length, 1, "Land-use process section must appear exactly once when populated");
  } else {
    assert.equal(landHeadings.length, 0, "empty land section must be omitted");
  }
  assert.equal(parcelSectionLabel("ll48"), "City-owned or leased property suitability");
  assert.equal(parcelSectionLabel("land"), "Land-use process");
  assert.equal(parcelSectionLabel("tax_lien"), "Tax-lien status");
  assert.equal(parcelSectionLabel("property"), "Property disposition");
  assert.equal(parcelSectionLabel("unknown"), null);
  const asOf = projectAgencyConstellationAsOf(view, "2021-12-31", { axis: "valid" });
  assert.ok(asOf.as_of, "parcel projection should retain the shared ledger contract");
  const htmlAsOf = renderComposedObjectDocument(view, { asOf: "2021-12-31" });
  assert.match(htmlAsOf, /data-as-of="2021-12-31"/);
  assert.match(htmlAsOf, /dated records on or before/);
});

test("parcel documents bind Place and connected agencies, use canonical /notices/ links, and omit CofO/LL48 self-loops", () => {
  const propertyObservations = JSON.parse(readFileSync(new URL("../site/data/property_domain_observations.json", import.meta.url), "utf8"));
  const landPlaceMembership = JSON.parse(readFileSync(new URL("../site/data/land_place_membership.json", import.meta.url), "utf8"));
  const bbl = Object.keys(crossDomain.by_bbl).find((id) => cofo.by_bbl[id] && crossDomain.by_bbl[id]?.property_notices?.length);
  assert.ok(bbl, "expected a parcel with property notice and CofO fixture rows");
  const view = buildParcelBiographyView({ bbl, crossDomain, taxLien, cofo, propertyObservations, landPlaceMembership });
  assert.ok(view.governance?.borough?.href, "parcel governance includes deterministic borough link");
  assert.ok(view.governance?.agencies?.length >= 1, "parcel governance includes connected agency");
  const html = renderComposedObjectDocument(view);
  assert.match(html, /data-parcel-governance="1"/);
  assert.match(html, /<h2[^>]*>Place and connected agencies<\/h2>/);
  assert.match(html, /href="\/near-you\/\?boro=/);
  assert.match(html, /href="\/agencies\/[^"]+\/"/);
  assert.match(html, /href="\/notices\/[A-Za-z0-9_-]+"/);
  assert.doesNotMatch(html, /href="#notice\//, "standalone parcel document links notices via canonical /notices/<id>");
  const cofoSection = html.slice(html.indexOf('id="parcel-biography-cofo"'));
  assert.doesNotMatch(cofoSection, /href="#property\?/, "CofO items do not self-loop back to the parcel");
  assert.doesNotMatch(html, /<\/span><span class="edge-summary-as-of"/, "multiple freshness timestamps are visually separated");
  assert.deepEqual(detectNodePageCruft(html), []);
});
