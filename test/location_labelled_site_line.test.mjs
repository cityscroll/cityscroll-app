// A line labelled School, Site, Premises, Project Location or Development says where the work
// is. The cases are City Record notices as published
// (test/fixtures/location_labelled_site_line/notices.json); the synthetic rows below pin the
// population rule so it is not tuned to the named notices.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { deriveLocationCandidates, placeFromDerivations } from "../site/location_derivation.mjs";
import { boroughForZip, labelledSiteLines } from "../site/location_extract.mjs";
import { classifyLocationEvidence, STRONG_LOCATION_METHODS } from "../site/location_evidence_tier.mjs";
import { moneyPlacementsFromRow, PUBLIC_GEOGRAPHY_PLACEMENT_METHODS } from "../tools/lib/district_activity.mjs";

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/location_labelled_site_line/notices.json", import.meta.url), "utf8"),
);
const casesOf = (kind) => fixture.cases.filter((entry) => entry.kind === kind);
const caseOf = (requestId) => fixture.cases.find((entry) => entry.request_id === requestId);
const LENSES = ["money", "matter", "meetings", "rules"];
const METHOD = "matter_site_line";
const labels = (place) => (place.addresses || []).map((entry) => entry.label);

test("fixture carries the four published cases this rule comes from", () => {
  assert.equal(casesOf("labelled_line_positive").length, 2);
  assert.equal(casesOf("labelled_line_negative_agency_office").length, 2);
});

test("a school line places the notice in the school's borough, with the street address kept, as a matter place", () => {
  const expected = {
    20260504001: { borough: "Bronx", address: "1166 Neill Avenue, Bronx NY 10461" },
    20260501028: { borough: "Bronx", address: "750 Prospect Avenue, Bronx, NY 10455" },
  };
  for (const { row, placed_before: before } of casesOf("labelled_line_positive")) {
    assert.equal(before.scope, "unlocated", `${row.request_id} had no place before`);
    const want = expected[row.request_id];
    for (const forLens of LENSES) {
      const place = placeFromDerivations(row, { forLens });
      assert.equal(place.scope, "local", `${row.request_id} ${forLens}`);
      assert.deepEqual(place.boroughs, [want.borough], `${row.request_id} ${forLens}`);
      assert.deepEqual(labels(place), [want.address], `${row.request_id} ${forLens}`);
      assert.equal(place.derivation.role, "matter", `${row.request_id} ${forLens}`);
      assert.deepEqual(place.derivation.methods, [METHOD], `${row.request_id} ${forLens}`);
      assert.equal(place.unlocated_reason, null);
      assert.equal(place.confidence_tier, "strong");
    }
  }
});

test("a bare Location line that gives the agency's own office places nothing", () => {
  for (const { row } of casesOf("labelled_line_negative_agency_office")) {
    assert.match(row.additional_description_1, /Location: 59-17 Junction Blvd, Flushing, NY 11373/);
    assert.deepEqual(deriveLocationCandidates(row, {}).hits, [], String(row.request_id));
    for (const forLens of LENSES.filter((lens) => lens !== "rules")) {
      const place = placeFromDerivations(row, { forLens });
      assert.equal(place.scope, "unlocated", `${row.request_id} ${forLens}`);
      assert.deepEqual(place.boroughs, [], `${row.request_id} ${forLens}`);
    }
    assert.deepEqual([...moneyPlacementsFromRow(row, null)], [], String(row.request_id));
  }
});

test("a school line with no address line gives the borough; the walk-through address is not kept as the place", () => {
  for (const { row } of casesOf("school_line_borough_only")) {
    const place = placeFromDerivations(row, { forLens: "money" });
    assert.deepEqual(place.derivation.methods, [METHOD], String(row.request_id));
    assert.deepEqual(labels(place), [], String(row.request_id));
  }
  assert.deepEqual(placeFromDerivations(caseOf(20240118107).row, { forLens: "money" }).boroughs, ["Bronx"]);
  assert.deepEqual(placeFromDerivations(caseOf(20250512028).row, { forLens: "money" }).boroughs, ["Brooklyn"]);
});

test("the school's borough in parentheses decides, and a Queens postal city under it does not add a second place", () => {
  const walton = placeFromDerivations(caseOf(20251106003).row, { forLens: "money" });
  assert.deepEqual(walton.boroughs, ["Bronx"]);
  assert.deepEqual(labels(walton), ["2100 Walton Ave., Bronx, NY 10453"]);
  const foresthills = placeFromDerivations(caseOf(20260428007).row, { forLens: "money" });
  assert.deepEqual(foresthills.boroughs, ["Queens"]);
  assert.deepEqual(labels(foresthills), ["62-55 102nd Street, Forest Hills, NY 11374"]);
});

test("a site line with a street address in the city places the notice there", () => {
  const expected = {
    20240424103: { boroughs: ["Brooklyn"], addresses: ["74 Eldert Lane Brooklyn, NY 11208"] },
    // No borough is written: the ZIP code of the site's address gives it.
    20240327101: { boroughs: ["Queens"], addresses: ["127-03 20th Avenue College Point, NY 11356"] },
    // The addresses are on the lines under the site line.
    20241114003: {
      boroughs: ["Bronx"],
      addresses: ["4289 Park Avenue, Bronx NY 10457", "4293 Park Avenue, Bronx NY 10457", "4301 Park Avenue, Bronx NY 10457"],
    },
    // The postal city (Long Island City) and the printed ZIP code (10011) disagree: the name wins.
    20240409117: { boroughs: ["Queens"], addresses: ["21-10 Borden Avenue Long Island City, NY 10011"] },
  };
  for (const { row } of casesOf("site_line_positive")) {
    const want = expected[row.request_id];
    const place = placeFromDerivations(row, { forLens: "money" });
    assert.deepEqual(place.boroughs, want.boroughs, String(row.request_id));
    assert.deepEqual(labels(place).slice(0, want.addresses.length), want.addresses, String(row.request_id));
    assert.ok(place.derivation.methods.includes(METHOD), String(row.request_id));
    // The agency's own office and the contractor's mailing address are on the same notice.
    assert.ok(!labels(place).some((label) => /Greenwich|Broad Street|Queens Boulevard/.test(label)), String(row.request_id));
  }
});

test("a site line that names a facility and gives no borough or address places nothing", () => {
  for (const { row } of casesOf("site_line_names_a_facility_only")) {
    assert.match(row.additional_description_1, /Site: Icahn House East/);
    const { hits } = deriveLocationCandidates(row, { forLens: "money" });
    assert.deepEqual(hits.filter((hit) => hit.method === METHOD), [], String(row.request_id));
  }
});

test("'RFx Site:' and an agency name ending in 'Development:' are not site labels", () => {
  for (const { row } of casesOf("not_a_site_label")) {
    const { hits } = deriveLocationCandidates(row, { forLens: "money" });
    assert.deepEqual(hits.filter((hit) => hit.method === METHOD), [], String(row.request_id));
  }
});

const base = {
  request_id: "synthetic",
  section_name: "Procurement",
  type_of_notice_description: "Solicitation",
  agency_name: "Design and Construction",
  short_title: "Roof replacement",
};
const siteHits = (row, forLens = "money") =>
  deriveLocationCandidates(row, { forLens }).hits.filter((hit) => hit.method === METHOD);
const body = (text, extra = {}) => ({ ...base, additional_description_1: text, ...extra });

test("population rule: each label that names the place of the work is read", () => {
  const lines = [
    ["<p>School: IS 61 (Staten Island)</p><p>Location: 445 Castleton Avenue, Staten Island, NY 10301</p>", "Staten Island"],
    ["<p>SCHOOL: PS 9 (Manhattan)</p>", "Manhattan"],
    ["<p>Site: 100 Main Street, Brooklyn, NY 11201</p>", "Brooklyn"],
    ["<p>Site Address: 3450 Dekalb Avenue, Bronx, NY 10467</p>", "Bronx"],
    ["<p>Premises: 31-00 47th Avenue, Long Island City, NY 11101</p>", "Queens"],
    ["<p>Project Location: 2180 3rd Ave, New York, NY 10035</p>", "Manhattan"],
    ["<p>Development: Patterson Houses (Bronx)</p>", "Bronx"],
    ["Roof work. Site: 55 Water Street, Brooklyn, NY 11201. Term: 7/1/2026 6/30/2030.", "Brooklyn"],
  ];
  for (const [text, borough] of lines) {
    for (const forLens of LENSES) {
      const hits = siteHits(body(text), forLens);
      assert.equal(hits.length, 1, `${forLens}: ${text}`);
      assert.deepEqual(hits[0].boroughs, [borough], `${forLens}: ${text}`);
      assert.equal(hits[0].role, "matter");
    }
  }
});

test("population rule: the notice's own response, pick-up or pre-bid address is never the place", () => {
  const rows = [
    // The address under the site label is the one bids are sent to.
    body("<p>Site: 30-30 Thomson Avenue, Long Island City, NY 11101</p>", {
      address_to_request: "30-30 Thomson Avenue, 4th Floor, Long Island City, New York, 11101",
    }),
    body("<p>Pre-Bid Site: 100 Main Street, Brooklyn, NY 11201</p>"),
    body("<p>Site Visit Location: 4 South Street, New York, NY 10004</p>"),
    body("<p>Pre bid conference location: 2147 Barnes Avenue, Bronx, NY 10462</p>"),
    body("<p>Bid documents may be picked up at the following site: 100 Main Street, Brooklyn, NY 11201</p>"),
    body("<p>Delivery Location: 48-67 34th Street, Long Island City, NY 11101</p>"),
    body("<p>Contractor Address: 88 Canal Street, Staten Island, NY 10302</p>"),
  ];
  for (const row of rows) assert.deepEqual(siteHits(row), [], row.additional_description_1);
});

test("population rule: the agency's own office is never the place, whatever the label", () => {
  const rows = [
    body("<p>Location: 59-17 Junction Blvd, Flushing, NY 11373</p>", { agency_name: "Environmental Protection" }),
    body("<p>Site: 59-17 Junction Boulevard, 17th Floor, Flushing, NY 11373</p>", { agency_name: "Environmental Protection" }),
    body("<p>Location: 1 Centre Street, New York, NY 10007</p>", { agency_name: "Citywide Administrative Services" }),
    body("<p>Site: 150 William Street, New York, NY 10038</p>", {
      agency_name: "Administration for Children's Services",
      address_to_request: "ACS Office of Procurement, 150 William Street, 9th Floor, New York, NY 10038",
    }),
  ];
  for (const row of rows) {
    assert.deepEqual(siteHits(row), [], row.additional_description_1);
    assert.equal(placeFromDerivations(row, { forLens: "money" }).scope, "unlocated", row.additional_description_1);
  }
});

test("population rule: a bare Location label is read only as the line under a school or site line", () => {
  for (const text of [
    "<p>Location: 2525 Haring Street, Brooklyn, NY 11235</p>",
    "<p>Location: Brooklyn</p>",
    "<p>School lunch supplies.</p><p>Term: one year</p><p>Location: 100 Main Street, Brooklyn, NY 11201</p>",
  ]) {
    assert.deepEqual(siteHits(body(text)), [], text);
  }
  const under = siteHits(body("<p>School: PS 9 (Brooklyn)</p><p>Location: 100 Main Street, Brooklyn, NY 11201</p>"));
  assert.deepEqual(under[0].addresses, ["100 Main Street, Brooklyn, NY 11201"]);
});

test("population rule: an address outside the city, or one that cannot be shown to be in it, is not evidence", () => {
  for (const text of [
    "<p>Site: 8 Bashford St, Yonkers, NY 10701</p>",
    "<p>Site: 465 Columbus Avenue, Valhalla, NY 10595</p>",
    "<p>Site: 405 Kearny Ave, Kearny, NJ 07032</p>",
    "<p>Site: 745 Main Street</p>",
    "<p>School: PS 161</p>",
    "<p>Site: https://passport.cityofnewyork.us/page.aspx/en/rfp/request_browse_public</p>",
    "<p>Please visit the web site: 100 Main Street, Brooklyn, NY 11201</p>",
    "<p>Professional Development: 100 Main Street, Brooklyn, NY 11201</p>",
  ]) {
    assert.deepEqual(siteHits(body(text)), [], text);
  }
});

test("a site line's own address is read even though it is written like a mailing address", () => {
  // Without the label, "Brooklyn, NY 11208" is where mail goes and places nothing.
  const mailed = body("<p>Send bids to 74 Eldert Lane, Brooklyn, NY 11208.</p>");
  assert.equal(placeFromDerivations(mailed, { forLens: "money" }).scope, "unlocated");
  const site = placeFromDerivations(body("<p>Site: 74 Eldert Lane, Brooklyn, NY 11208</p>"), { forLens: "money" });
  assert.deepEqual(site.boroughs, ["Brooklyn"]);
});

test("a title place and a site line agree as peers and both are reported", () => {
  const row = body("<p>School: PS 9 (Brooklyn)</p>", { short_title: "Roof replacement, Brooklyn" });
  const place = placeFromDerivations(row, { forLens: "money" });
  assert.deepEqual(place.boroughs, ["Brooklyn"]);
  assert.deepEqual(place.derivation.methods, ["matter_title_place", METHOD]);
});

test("labelledSiteLines returns the label, the borough and the addresses of each site", () => {
  const sites = labelledSiteLines(
    "<p>School: PS 282 (K282 JOP) (Brooklyn)</p><p>Location: 180 6th Avenue, Brooklyn, NY 11217</p><p>Pre-Bid walk through: May 14</p>",
  );
  assert.equal(sites.length, 1);
  assert.equal(sites[0].label, "School");
  assert.deepEqual(sites[0].boroughs, ["Brooklyn"]);
  assert.deepEqual(sites[0].addresses, ["180 6th Avenue, Brooklyn, NY 11217"]);
  assert.match(sites[0].evidence, /^School: PS 282 \(K282 JOP\) \(Brooklyn\)/);
  assert.deepEqual(labelledSiteLines(""), []);
  assert.deepEqual(labelledSiteLines(null), []);
});

test("boroughForZip reads a borough only from a ZIP code that lies in one borough", () => {
  assert.equal(boroughForZip("10455"), "Bronx");
  assert.equal(boroughForZip("10007"), "Manhattan");
  assert.equal(boroughForZip("10301"), "Staten Island");
  assert.equal(boroughForZip("11208"), "Brooklyn");
  assert.equal(boroughForZip("11356"), "Queens");
  assert.equal(boroughForZip("11693"), "Queens");
  // Marble Hill is in Manhattan and Rikers Island is in the Bronx; each shares a ZIP code with another borough.
  assert.equal(boroughForZip("10463"), null);
  assert.equal(boroughForZip("11370"), null);
  // Outside the city, or shared with Nassau County.
  for (const zip of ["10701", "10595", "11001", "11040", "11501", "07032", "", null]) {
    assert.equal(boroughForZip(zip), null, String(zip));
  }
});

test("the method is strong, source-backed evidence and is a public placement method", () => {
  assert.ok(STRONG_LOCATION_METHODS.has(METHOD));
  assert.equal(classifyLocationEvidence({ method: METHOD }), "strong");
  assert.ok(PUBLIC_GEOGRAPHY_PLACEMENT_METHODS.includes(METHOD));
});

test("map placement: a school line gives the borough under the site-line method", () => {
  for (const { row } of casesOf("labelled_line_positive")) {
    const slots = moneyPlacementsFromRow(row, null);
    assert.deepEqual(slots.map((slot) => slot.borough), ["Bronx"], String(row.request_id));
    assert.deepEqual(slots.map((slot) => slot.method), [METHOD], String(row.request_id));
    assert.equal(slots[0].confidence_tier, "strong");
  }
});
