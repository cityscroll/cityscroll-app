/**
 * Before an address, Near You is a search. After an address, the board and
 * its next meeting come before the map on a phone.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { buildNearYouViewModel, renderNearYouBody, renderNearYouDocument } from "../site/near_you_view.mjs";
import { scopeFromLensState } from "../site/scope_v0.mjs";
import { scopeWithPlace } from "../site/near_you_scope_runtime.mjs";

const CSS = readFileSync(new URL("../site/civic-documents.css", import.meta.url), "utf8");
const NOW = "2026-08-01T15:00:00.000Z";

function activity() {
  return {
    schema: "cityscroll.district_activity.v1",
    boundary_vintage: "2026-05-26",
    built_at: "2026-07-01T12:00:00.000Z",
    levels: ["borough", "community_district", "council_district"],
    lenses: ["meetings", "land"],
    by_level: { borough: {}, community_district: {}, council_district: {} },
    citywide: {},
    virtual: {},
    unlocated: {},
    district_items: {
      schema: "cityscroll.district_items.v1",
      by_level: {
        borough: {},
        community_district: { K15: { meetings: ["meet-1"], land: ["land-1"] } },
        council_district: {},
      },
      citywide: { meetings: [], land: [] },
      virtual: { meetings: [], land: [] },
      unlocated: { meetings: [], land: [] },
    },
    records: {
      meetings: {
        "meet-1": {
          id: "meet-1",
          title: "Brooklyn Community Board 15",
          agency: "Brooklyn Community Board 15",
          type: "Public Hearing",
          date: "2026-08-12T18:30:00",
          route: "/meetings/meet-1",
          agenda_url: "/meetings/meet-1#agenda",
          venue_address: "2001 Oriental Boulevard",
          board_id: "brooklyn-cb-15",
          distance_meters: 400,
        },
      },
      land: {
        "land-1": {
          id: "land-1",
          title: "Zoning application",
          agency: "Department of City Planning",
          type: "Land use application",
          date: "2026-08-03",
          route: "/land/land-1",
          distance_meters: 500,
        },
      },
    },
  };
}

const boundaries = {
  schema: "cityscroll.district_boundaries.v1",
  boundary_vintage: "2026-05-26",
  community_districts: [],
  council_districts: [],
};

const geography = {
  gate: { publication_allowed: true },
  public_edges: [
    { type: "covers", from: "community-board:brooklyn-cb-15", to: "community-district:K15" },
    { type: "intersects", from: "community-district:K15", to: "council-district:48" },
  ],
  nodes: [
    { id: "community-board:brooklyn-cb-15", name: "Brooklyn Community Board 15", properties: { body_id: "brooklyn-cb-15" } },
    { id: "council-district:48", properties: { member_name: "Inna Vernikov" } },
  ],
};

function controlsUnderSearch(html) {
  const entry = html.match(/<section class="near-geo-entry"[\s\S]*?<\/section>/)?.[0] || "";
  const formEnd = entry.indexOf("</form>");
  const under = formEnd >= 0 ? entry.slice(formEnd) : "";
  return [...under.matchAll(/<(?:button|a|summary)\b/g)];
}

function flexOrder(selector) {
  const match = CSS.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{[^}]*order:\\s*(\\d+)`));
  return match ? Number(match[1]) : null;
}

test("before an address the page is a search, with at most two controls under the box and no map", () => {
  const view = buildNearYouViewModel(scopeFromLensState("meetings"), activity(), boundaries, { now: NOW });
  const html = renderNearYouDocument(view);
  assert.match(html, /<h1 id="near-geo-heading">What(?:'|&#39;)s near you\?<\/h1>/);
  assert.match(html, /for="near-geo-search-input">Address, neighborhood, or board</);
  assert.match(html, /<button type="submit">Search<\/button>/);
  assert.match(html, /data-use-location[^>]*>Use my location</);
  assert.ok(controlsUnderSearch(html).length <= 2, `controls under the box: ${controlsUnderSearch(html).length}`);
  assert.equal(html.includes('id="nearMapSvg"'), false);
  assert.equal(html.includes("Neighborhoods with mapped"), false);
  assert.equal(html.includes("Local records"), false);
  assert.equal(html.includes("More ways to choose"), false);
  assert.equal(html.includes("Advanced filters"), false);
  assert.equal((html.match(/<h1\b/g) || []).length, 1);
});

test("after an address the phone order is board, next meeting, then the map", () => {
  const scope = scopeWithPlace(scopeFromLensState(null, {}), {
    borough: "Brooklyn",
    communityDistrict: "K15",
  });
  const view = buildNearYouViewModel(scope, activity(), boundaries, {
    now: NOW,
    communityGeography: geography,
    canonicalBase: "https://cityscroll.org/near-you",
  });
  const html = renderNearYouBody(view);
  const boardAt = html.indexOf("Brooklyn Community Board 15");
  const meetingAt = html.indexOf("data-near-next-meeting");
  const mapAt = html.indexOf('class="near-map-wrap"');
  assert.ok(boardAt >= 0 && meetingAt > boardAt && mapAt > meetingAt);
  assert.match(html, /Next meeting: Aug 12, 2026 at 2001 Oriental Boulevard/);
  assert.match(html, /<a href="\/meetings\/meet-1#agenda">Agenda<\/a>/);
  assert.match(html, />Email me its meetings</);
  assert.match(html, /Your council district/);
  assert.match(html, /City Council District 48, Inna Vernikov/);
  assert.match(html, /Within half a mile/);
  assert.match(html, /1 land-use application/);
  assert.match(html, /1 hearing this month/);
  assert.match(html, /data-near-surface="records">List</);
  assert.match(html, /data-near-surface="map"[^>]*>Map</);
  assert.ok(flexOrder("[data-near-you-root] > .near-address-board") < flexOrder("[data-near-you-root] > .near-geo-workspace"));
  assert.equal((html.match(/<h1\b/g) || []).length, 1);
});

test("a board with no published next meeting is shown without an invented meeting", () => {
  const scope = scopeWithPlace(scopeFromLensState(null, {}), {
    borough: "Brooklyn",
    communityDistrict: "K15",
  });
  const rows = activity();
  rows.records.meetings["meet-1"].board_id = "queens-cb-01";
  delete rows.records.meetings["meet-1"].institution_refs;
  const view = buildNearYouViewModel(scope, rows, boundaries, {
    now: NOW,
    communityGeography: geography,
  });
  const html = renderNearYouBody(view);
  assert.match(html, /Brooklyn Community Board 15/);
  assert.equal(html.includes("data-near-next-meeting"), false);
  assert.equal(html.includes(">Agenda<"), false);
  assert.match(html, />Email me its meetings</);
});

test("half-mile counts stay off the page when distance was not published", () => {
  const scope = scopeWithPlace(scopeFromLensState(null, {}), {
    borough: "Brooklyn",
    communityDistrict: "K15",
  });
  const rows = activity();
  delete rows.records.meetings["meet-1"].distance_meters;
  delete rows.records.land["land-1"].distance_meters;
  const html = renderNearYouBody(buildNearYouViewModel(scope, rows, boundaries, {
    now: NOW,
    communityGeography: geography,
  }));
  assert.match(html, /Within half a mile/);
  assert.equal(html.includes("data-near-nearby-count"), false);
});
