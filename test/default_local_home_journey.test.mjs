/**
 * Default local home: the Near You shell is CityScroll's root entry.
 *
 * Public alias: c27355579ade0
 *
 * Verify: node --test test/default_local_home_journey.test.mjs
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { createGeographyAddressEntryResolver } from "../site/geography_address_entry.mjs";
import {
  geographyEntrySelectionState,
  resolveGeographyEntryFromGeolocationError,
  resolveGeographyEntryFromPlaceLabel,
} from "../site/geography_navigation_entry.mjs";
import {
  geographyNavigationUrlWithFilters,
  parseGeographyNavigationState,
} from "../site/geography_navigation_state.mjs";
import {
  isNearYouDeferredPath,
  isNearYouDocumentPath,
  scopeFromNearYouUrl,
} from "../site/near_you_scope_runtime.mjs";
import {
  bindNearYouRecordInspection,
  nearYouRecordInspectionFacts,
} from "../site/near_you_record_inspection.mjs";
import {
  buildNearYouViewModel,
  renderNearYouDeferredParts,
  renderNearYouDocument,
} from "../site/near_you_view.mjs";
import { createPrecomputedAddressGeocoder } from "../site/precomputed_address_geocoder.mjs";
import { BROADER_DISTRICTS_KICKER } from "../site/near_you_broader_districts.mjs";
import { click, mountDocument } from "./helpers/preview_dom.mjs";
import { withPinnedClock } from "./helpers/test_clock.mjs";
import {
  broaderDistrictsFromCommittedArtifacts,
  buildLocalGeographyPublication,
  residentialPlacesFromNtaLayer,
} from "../tools/build_worker_route_read_models.mjs";
import { handleNearYou, READ_MODEL_VERSION_HEADER } from "../worker/src/near_you.mjs";
import edgeWorker from "../site/pages_edge.mjs";
import { BROWSE_GROUPS, browseGroupEntryRoute } from "../site/browse_view.mjs";
import { browseSurfaceContractForRoute } from "../site/browse_surface_contracts.mjs";
import { ASSETS as NEAR_YOU_CAPTURE_ASSETS } from "../tools/serve_near_you_capture.mjs";
import {
  MEETING_MANIFEST_KEY,
  NEAR_YOU_MANIFEST_KEY,
} from "../worker/src/lib/route_read_model_kv.mjs";
import { readSharedMeetingReadModelDocument } from "../tools/lib/shared_meeting_read_model_io.mjs";
import { resolveGeographyRelDir } from "./helpers/geography_fixture_dir.mjs";

const ROOT = process.cwd();
const CAPTURE_TOOL = join(ROOT, "tools/capture_default_local_home_journey.py");

const SEPT23_ID =
  "meeting:community_board:https://cb14brooklyn.com/meeting/housing-and-land-use-committee-meeting-september-2026/";
const SEPT14_ID =
  "meeting:community_board:https://cb14brooklyn.com/meeting/september-2026-board-meeting/";
const MIDWOOD_GEO = "nta2020:BK1403";
const KENSINGTON_GEO = "nta2020:BK1203";
const SUBJECT_GEO = "nta2020:BK1402";
const KENSINGTON_KEY = "geography:nta2020:BK1203";
const SEPT23_DETAIL =
  "/meetings/meeting%3Acommunity_board%3Ahttps%3A%2F%2Fcb14brooklyn.com%2Fmeeting%2Fhousing-and-land-use-committee-meeting-september-2026%2F";
const SEPT14_DETAIL =
  "/meetings/meeting%3Acommunity_board%3Ahttps%3A%2F%2Fcb14brooklyn.com%2Fmeeting%2Fseptember-2026-board-meeting%2F";

const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
const activity = readJson("site/data/district_activity.json");
const boundaries = readJson("site/data/district_boundaries.json");
const residentialPlaces = residentialPlacesFromNtaLayer(
  readJson("site/data/geography/layers/nta2020/26B.json"),
);
const LAYER_DATA = [readJson("site/data/geography/layers/nta2020/26B.json")];
// Main-vintage broader candidates: scheduled refresh densifies October K14
// meetings and newest-first preview top-3 drops Sept 23. Same fixture as the
// Kensington wider-district journey.
const broaderCandidates = readJson(
  "test/fixtures/kensington-wider-district/broader_candidate_lists.json",
);

function localDataFetch(rootDir, urlPrefix) {
  async function fetchImpl(url) {
    const href = String(url);
    const relative = href.includes(urlPrefix)
      ? href.slice(href.indexOf(urlPrefix) + urlPrefix.length)
      : href.replace(/^https?:\/\/[^/]+/, "").replace(/^\//, "");
    const body = readFileSync(join(ROOT, rootDir, relative), "utf8");
    return {
      ok: true,
      status: 200,
      async json() {
        return JSON.parse(body);
      },
      async text() {
        return body;
      },
    };
  }
  return { fetchImpl };
}

function productionAddressResolver() {
  const pad = localDataFetch(resolveGeographyRelDir(ROOT, "address-index"), "/data/address-index/");
  const parcel = localDataFetch(resolveGeographyRelDir(ROOT, "parcel-geography"), "/data/parcel-geography/");
  const geocode = createPrecomputedAddressGeocoder({
    fetchImpl: pad.fetchImpl,
    manifestUrl: "/data/address-index/manifest.json",
  });
  return createGeographyAddressEntryResolver({
    geocode,
    fetchImpl: parcel.fetchImpl,
    parcelManifestUrl: "/data/parcel-geography/manifest.json",
  });
}

function kv(values) {
  return {
    async get(key) {
      return values.get(key) || null;
    },
  };
}

function storePublication(publication) {
  const values = new Map();
  for (const entry of publication.nearYou.entries) values.set(entry.key, entry.value);
  for (const entry of publication.meetings.entries) values.set(entry.key, entry.value);
  values.set(NEAR_YOU_MANIFEST_KEY, JSON.stringify(publication.nearYou.manifest));
  values.set(MEETING_MANIFEST_KEY, JSON.stringify(publication.meetings.manifest));
  return values;
}

function publicationEnv() {
  const publication = buildLocalGeographyPublication({
    activity,
    geography: {},
    meetings: readSharedMeetingReadModelDocument(
      join(ROOT, "site/data/shared_meeting_read_model.json"),
    ),
    version: "default-local-home",
    residentialPlaces,
    dependencies: {
      parcel_membership_generation: "parcel-default-local-home",
      parcel_coordinate_vintage: "pluto-default-local-home",
      assertion_generation: "assertion-default-local-home",
      source_generation: "2026-09-26",
    },
  });
  assert.equal(publication.activation.activate, true, publication.activation.reason);
  return { ALERT_STATE: kv(storePublication(publication)) };
}

function viewForGeo(geo, now, options = {}) {
  const route = `https://cityscroll.org/near-you/?geo=${encodeURIComponent(geo)}&surface=map&lens=meetings`;
  return withPinnedClock(now, () => {
    const view = buildNearYouViewModel(scopeFromNearYouUrl(route), activity, boundaries, {
      geographyState: parseGeographyNavigationState(new URL(route).search),
      broaderDistricts: options.broaderDistricts,
    });
    const parts = renderNearYouDeferredParts(view);
    return { view, html: parts.resultsHtml };
  });
}

function kensingtonBroader() {
  const relations = broaderDistrictsFromCommittedArtifacts()[KENSINGTON_KEY] || [];
  const slices = {};
  for (const relation of relations) {
    const memberIds = broaderCandidates.districts?.[relation.id]
      || activity.district_items?.by_level?.community_district?.[relation.id]?.meetings
      || [];
    const meetings = {};
    for (const id of memberIds) {
      const record = broaderCandidates.records?.[id] || activity.records?.meetings?.[id];
      if (record) meetings[id] = record;
    }
    slices[`community-district:${relation.id}`] = {
      records: { meetings },
      district_items: {
        by_level: {
          community_district: {
            [relation.id]: { meetings: memberIds },
          },
        },
      },
    };
  }
  return { relations, slices };
}

function selectedGeoFromHtml(html) {
  const key = String(html).match(/data-geography-selected-key="([^"]+)"/);
  if (key?.[1]?.startsWith("geography:")) return key[1].slice("geography:".length);
  const geoAttr = String(html).match(/\bdata-geo="([^"]+)"/);
  if (geoAttr?.[1]) return geoAttr[1];
  const hrefGeo = String(html).match(/[?&]geo=([^"'&]+)/);
  if (hrefGeo?.[1]) return decodeURIComponent(hrefGeo[1]);
  return null;
}

function selectedGeosFromScope(url) {
  const scope = scopeFromNearYouUrl(url);
  return (scope.place?.geographies || [])
    .map((geo) => {
      const raw = typeof geo === "string" ? geo : (geo?.id || geo?.key || "");
      return String(raw).replace(/^geography:/, "");
    })
    .filter(Boolean);
}

test("path helpers: root and /near-you are document paths; deferred stays under /near-you", () => {
  assert.equal(isNearYouDocumentPath("/"), true);
  assert.equal(isNearYouDocumentPath("/near-you"), true);
  assert.equal(isNearYouDocumentPath("/near-you/"), true);
  assert.equal(isNearYouDocumentPath("/following/"), false);
  assert.equal(isNearYouDeferredPath("/near-you/deferred.json"), true);
  assert.equal(isNearYouDeferredPath("/"), false);
  assert.equal(isNearYouDeferredPath("/deferred.json"), false);
});

test("A1 [outcome] root shell + typed Midwood address reach September 23 in three actions; shared Midwood route reconstructs", async () => {
  const env = publicationEnv();

  // Action 1: open `/` — Worker serves the local discovery shell.
  const root = await handleNearYou(new Request("https://cityscroll.org/"), env);
  assert.equal(root.status, 200);
  const rootHtml = await root.text();
  assert.match(rootHtml, /data-near-you-root/);
  assert.match(rootHtml, /data-geography-search|near-geo-search/);
  assert.match(rootHtml, /Use my location|data-use-location/);

  // Action 2: resolve 810 East 16th Street the same way the shell submit path does.
  const resolve = productionAddressResolver();
  const midwood = await resolve("810 East 16th Street Brooklyn", { layerData: LAYER_DATA });
  assert.equal(midwood.entry.ok, true);
  assert.equal(midwood.entry.selection.geo, MIDWOOD_GEO);
  assert.equal(midwood.entry.selected.label, "Midwood");

  // Action 3: open the September 23 meeting from Midwood results.
  const midwoodView = await viewForGeo(MIDWOOD_GEO, "2026-09-23T14:00:00.000Z");
  const record = (midwoodView.view.results?.records || []).find((row) => row.id === SEPT23_ID);
  assert.ok(record, "September 23 meeting must appear for Midwood");
  assert.equal(record.venue_address, "810 East 16th Street, Brooklyn, NY 11230");
  assert.match(midwoodView.html, /Held in Midwood/);
  assert.match(midwoodView.html, new RegExp(SEPT23_DETAIL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  const { doc, container } = mountDocument(
    `<div data-near-you-root data-lens="meetings" data-geo="${MIDWOOD_GEO}">${midwoodView.html}</div>`,
    { containerClass: "near-you-host" },
  );
  const rootEl = container.querySelector("[data-near-you-root]") || container;
  bindNearYouRecordInspection(rootEl);
  const card = rootEl.querySelector(`[data-record-id="${SEPT23_ID}"]`);
  assert.ok(card);
  const open = card.querySelector("[data-near-you-record-inspection-open], a[href*='housing-and-land-use']");
  assert.ok(open, "open full detail control present");
  if (open.tagName === "A") {
    assert.match(open.getAttribute("href") || "", /housing-and-land-use-committee-meeting-september-2026/);
  } else {
    click(open);
    const dialog = doc.getElementById("near-you-record-inspection");
    assert.ok(dialog);
  }

  // Shared Midwood route reconstructs independently of the root journey.
  const sharedUrl =
    `https://cityscroll.org/near-you/?geo=${encodeURIComponent(MIDWOOD_GEO)}&surface=map&lens=meetings`;
  assert.deepEqual(selectedGeosFromScope(sharedUrl), [MIDWOOD_GEO]);
  const shared = await handleNearYou(new Request(sharedUrl), env);
  assert.equal(shared.status, 200);
  const sharedHtml = await shared.text();
  assert.match(sharedHtml, /BK1403|Midwood/);
  assert.equal(selectedGeoFromHtml(sharedHtml) === MIDWOOD_GEO || /BK1403/.test(sharedHtml), true);
  const sharedDeferred = await handleNearYou(new Request(
    `https://cityscroll.org/near-you/deferred.json?geo=${encodeURIComponent(MIDWOOD_GEO)}&surface=map&lens=meetings`,
  ), env);
  assert.equal(sharedDeferred.status, 200);
  const sharedPayload = await sharedDeferred.json();
  assert.match(sharedPayload.results_html, /Held in Midwood/);
  assert.match(sharedPayload.results_html, new RegExp(SEPT23_ID.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

const ENTRY_CLOCK = "2026-09-28T16:00:00.000Z";
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The destination a typed entry adopts, built the way the map island builds it.
function typedEntryDestination(entry, search = "") {
  const state = geographyEntrySelectionState(parseGeographyNavigationState(search), entry);
  return geographyNavigationUrlWithFilters(state, { base: `https://cityscroll.org/near-you/${search}` });
}

function recordCard(html, id) {
  const start = html.indexOf(`data-record-id="${id}"`);
  if (start < 0) return "";
  const open = html.lastIndexOf("<li", start);
  const close = html.indexOf("</li>", start);
  return html.slice(open, close);
}

test("A1 [outcome] typed Midwood and subject addresses open Map; September 23 is past at the pinned clock", async () => {
  const env = publicationEnv();
  const resolve = productionAddressResolver();
  await withPinnedClock(ENTRY_CLOCK, async () => {
    const midwood = await resolve("810 East 16th Street", { layerData: LAYER_DATA });
    assert.equal(midwood.entry.ok, true);
    assert.equal(midwood.entry.selection.geo, MIDWOOD_GEO);
    const href = typedEntryDestination(midwood.entry);
    const url = new URL(href);
    assert.equal(url.searchParams.get("surface"), "map");
    assert.equal(url.searchParams.get("drawer"), "open");
    assert.doesNotMatch(href, /810|East|16th/i, "typed text stays out of the destination");

    const response = await handleNearYou(new Request(href), env);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /data-near-you-root[^>]*data-near-surface="map"/);
    assert.match(html, /<h1>Midwood<\/h1>/);
    // No category means the place overview: keep the lens empty instead of
    // injecting meetings.
    assert.match(html, /data-lens=""/);
    assert.match(html, /data-near-overview="true"/);
    assert.match(html, /data-near-surface="map"[^>]*>Map<\/a>/);

    const deferredUrl = new URL(href);
    deferredUrl.pathname = "/near-you/deferred.json";
    const deferred = await (await handleNearYou(new Request(deferredUrl), env)).json();
    assert.match(deferred.overview_html || "", /data-near-overview="true"/);
    const card = recordCard(
      `${deferred.overview_html || ""}${deferred.results_html || ""}`,
      SEPT23_ID,
    );
    assert.ok(card, "September 23 meeting is in Midwood's place overview or records");
    assert.match(card, /data-record-timing="past"/);
    assert.match(card, /810 East 16th Street, Brooklyn, NY 11230/);
    assert.match(card, new RegExp(`href="[^"]*${escapeRegExp(SEPT23_DETAIL)}"`));

    const subject = await resolve("461 Coney Island Avenue", { layerData: LAYER_DATA });
    assert.equal(subject.entry.ok, true);
    assert.equal(subject.entry.selection.geo, SUBJECT_GEO);
    assert.equal(new URL(typedEntryDestination(subject.entry)).searchParams.get("surface"), "map");
  });
  // Converse control: the same row is upcoming before its date, so "past" is the clock's reading.
  const before = await viewForGeo(MIDWOOD_GEO, "2026-09-23T14:00:00.000Z");
  assert.match(recordCard(before.html, SEPT23_ID), /data-record-timing="upcoming"/);
});

test("A1 [control] explicit Records keeps query, agency, and date filters", () => {
  const entry = resolveGeographyEntryFromPlaceLabel("Midwood", { layerData: LAYER_DATA });
  assert.equal(entry.ok, true);
  const url = new URL(typedEntryDestination(
    entry,
    "?surface=records&q=rezoning&agency=Planning&when=month",
  ));
  assert.equal(url.searchParams.get("surface"), "records");
  assert.equal(url.searchParams.get("q"), "rezoning");
  assert.equal(url.searchParams.get("agency"), "Planning");
  assert.equal(url.searchParams.get("when"), "month");
});

// Each collection the unselected entry offers, from the canonical Browse
// taxonomy, with the server-built marker its own document carries.
function canonicalCollections() {
  return [
    ...BROWSE_GROUPS.map((group) => {
      const route = browseGroupEntryRoute(group);
      return {
        label: group.label,
        route,
        marker: group.primaryFacet
          ? `data-browse-facet="${group.primaryFacet}"`
          : `data-browse-surface="${browseSurfaceContractForRoute(route).surfaceId}"`,
      };
    }),
    { label: "Browse all NYC records", route: "/browse/", marker: 'data-build-rendered="browse-landing"' },
    { label: "Search all records", route: "/search/", marker: "data-search-document" },
  ];
}

function entryCollectionLinks(html) {
  const row = String(html).match(/<nav class="near-collection-entry"[\s\S]*?<\/nav>/)?.[0] || "";
  return [...row.matchAll(/<a href="([^"]*)" data-near-collection="[^"]*"(?: data-browse-family="[^"]*")?>([^<]*)<\/a>/g)]
    .map(([, href, label]) => ({ label, route: new URL(href, "https://cityscroll.org").pathname }));
}

// A followed link landed on its collection: a 200 answer (never a redirect
// home), the collection's own document marker, and not the Near You shell.
function landedOnCollection(status, body, collection) {
  return status === 200 && body.includes(collection.marker) && !body.includes("data-near-you-root");
}

test("A1/A5 [outcome] the address-first root has no collection row, and each Browse collection still opens through the Pages handler", async () => {
  const collections = canonicalCollections();
  // Shell taxonomy lockstep: Browse groups plus Browse-all and Search links.
  assert.equal(collections.length, BROWSE_GROUPS.length + 2);
  assert.ok(collections.every((collection) => collection.route && collection.label && collection.marker));
  const pages = { ASSETS: NEAR_YOU_CAPTURE_ASSETS };
  const env = publicationEnv();
  const roots = [
    ["Worker /", await (await handleNearYou(new Request("https://cityscroll.org/"), env)).text()],
    ["Worker /near-you/", await (await handleNearYou(new Request("https://cityscroll.org/near-you/"), env)).text()],
    ["Pages /", await (await edgeWorker.fetch(new Request("https://cityscroll.org/"), pages)).text()],
  ];
  for (const [label, html] of roots) {
    assert.match(html, /data-near-you-root/, `${label} is the Near You entry`);
    assert.match(html, /id="near-geo-search-input"/, `${label} starts as an address search`);
    assert.deepEqual(entryCollectionLinks(html), [], `${label} collection links wait until a place is chosen`);
  }
  for (const collection of collections) {
    const response = await edgeWorker.fetch(
      new Request(`https://cityscroll.org${collection.route}`, { redirect: "manual" }),
      pages,
    );
    const body = await response.text();
    assert.ok(
      landedOnCollection(response.status, body, collection),
      `${collection.label} (${collection.route}) answered ${response.status} without ${collection.marker}`,
    );
  }
  // Positive controls: the home shell and a redirect home cannot pass as a collection.
  assert.equal(landedOnCollection(200, roots[2][1], collections[0]), false);
  const home = Response.redirect("https://cityscroll.org/", 302);
  assert.equal(landedOnCollection(home.status, "", collections[0]), false);
});

test("A2 [outcome] Kensington wider-district + BK1402 subject from root; root and /near-you agree on place", async () => {
  const env = publicationEnv();
  const broader = kensingtonBroader();

  // From `/`, Kensington place label selects BK1203 (shell place-label path).
  const kensingtonEntry = resolveGeographyEntryFromPlaceLabel("Kensington", { layerData: LAYER_DATA });
  assert.equal(kensingtonEntry.ok, true);
  assert.equal(kensingtonEntry.selection.geo, KENSINGTON_GEO);

  const kenView = await viewForGeo(KENSINGTON_GEO, "2026-09-23T14:00:00.000Z", {
    broaderDistricts: broader,
  });
  assert.match(kenView.html + JSON.stringify(kenView.view.broader_districts || {}), new RegExp(SEPT23_ID.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.ok(
    (kenView.view.broader_districts?.districts || []).some((district) =>
      (district.records || []).some((row) => row.id === SEPT23_ID)),
    "September 23 appears under Kensington wider-district activity",
  );
  assert.match(BROADER_DISTRICTS_KICKER, /wider|broader|district/i);

  // Direct BK1402 subject result for September 14.
  const subjectView = await viewForGeo(SUBJECT_GEO, "2026-09-15T14:00:00.000Z");
  const subject = (subjectView.view.results?.records || []).find((row) => row.id === SEPT14_ID);
  assert.ok(subject, "September 14 subject meeting in BK1402");
  assert.match(subjectView.html, /About 461 Coney Island Avenue|461 Coney Island/);
  assert.match(subjectView.html, new RegExp(SEPT14_DETAIL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  // Root and /near-you agree on selected-place behavior for the same query.
  const query = `?geo=${encodeURIComponent(KENSINGTON_GEO)}&surface=map&lens=meetings`;
  const rootUrl = `https://cityscroll.org/${query}`;
  const nearUrl = `https://cityscroll.org/near-you/${query}`;
  assert.deepEqual(selectedGeosFromScope(rootUrl), [KENSINGTON_GEO]);
  assert.deepEqual(selectedGeosFromScope(nearUrl), [KENSINGTON_GEO]);
  const fromRoot = await handleNearYou(new Request(rootUrl), env);
  const fromNearYou = await handleNearYou(new Request(nearUrl), env);
  assert.equal(fromRoot.status, 200);
  assert.equal(fromNearYou.status, 200);
  const rootHtml = await fromRoot.text();
  const nearHtml = await fromNearYou.text();
  assert.match(rootHtml, /BK1203|Kensington/);
  assert.match(nearHtml, /BK1203|Kensington/);
  assert.equal(selectedGeoFromHtml(rootHtml), selectedGeoFromHtml(nearHtml));
  // Converse control: a different geo must not collapse to Kensington.
  const midwoodUrl = `https://cityscroll.org/?geo=${encodeURIComponent(MIDWOOD_GEO)}&surface=map&lens=meetings`;
  assert.deepEqual(selectedGeosFromScope(midwoodUrl), [MIDWOOD_GEO]);
  const midwoodDoc = await handleNearYou(new Request(midwoodUrl), env);
  const midwoodHtml = await midwoodDoc.text();
  assert.match(midwoodHtml, /BK1403|Midwood/);
  assert.notEqual(selectedGeoFromHtml(midwoodHtml), KENSINGTON_GEO);
});

test("A3 [boundary] denied geolocation, unavailable map, failed broader feed keep place choice; Search/Following/geo URLs reachable", async () => {
  const env = publicationEnv();
  const denied = resolveGeographyEntryFromGeolocationError({ code: 1 });
  assert.equal(denied.ok, false);
  assert.match(denied.recovery?.message || "", /permission|location|choose|area|type/i);

  // Unavailable map geometry still renders the text shell and place search.
  const view = buildNearYouViewModel(
    scopeFromNearYouUrl("https://cityscroll.org/near-you/"),
    null,
    boundaries,
    { dataState: "error", geometryState: "unavailable", recoveryHref: "/near-you/" },
  );
  const html = renderNearYouDocument(view, { assetPrefix: "/" });
  assert.match(html, /data-near-you-root/);
  assert.match(html, /data-geography-search|near-geo-search|Browse the area list/);
  assert.match(html, /href="\/following\/"/);
  assert.match(html, /href="\/browse\/"/);
  assert.match(html, /href="\/near-you\/"/);

  // Failed optional broader feed leaves exact Kensington list intact.
  const exactOnly = await viewForGeo(KENSINGTON_GEO, "2026-09-23T14:00:00.000Z", {
    broaderDistricts: null,
  });
  assert.equal(exactOnly.view.broader_districts == null || exactOnly.view.broader_districts?.districts?.length === 0, true);
  assert.ok(Array.isArray(exactOnly.view.results?.records));

  // Shared geo URL remains a Worker document path.
  const shared = await handleNearYou(new Request(
    `https://cityscroll.org/near-you/?geo=${encodeURIComponent(MIDWOOD_GEO)}&surface=map`,
  ), env);
  assert.equal(shared.status, 200);
  assert.match(await shared.text(), /data-near-you-root/);

  // Positive control: a non-document path still 404s from the Near You handler.
  const missing = await handleNearYou(new Request("https://cityscroll.org/stats"), env);
  assert.equal(missing.status, 404);
});

test("A4 [verification] capture tool, wrangler routing, and Worker entry stay bound to the Near You contract", () => {
  assert.equal(existsSync(CAPTURE_TOOL), true, "capture tool must exist");
  const captureTool = readFileSync(CAPTURE_TOOL, "utf8");
  assert.match(captureTool, /1440/);
  assert.match(captureTool, /390/);
  assert.match(captureTool, /c27355579ade0/);
  assert.match(captureTool, /data-near-you-root/);
  assert.match(captureTool, /headless-playwright-production-served-site/);
  assert.match(captureTool, /require_served_page_revision_contains_delivery/);
  assert.match(captureTool, /require_stable_served_deployment/);
  assert.match(captureTool, /served JSON is not an object/);
  assert.match(captureTool, /lacks a 40-hex source_commit_sha/);
  assert.match(captureTool, /lacks a 64-hex artifact_hash/);
  assert.match(captureTool, /lacks a source-receipt digest/);
  assert.match(captureTool, /lacks source-receipt generated_at/);
  assert.match(captureTool, /origin\/main did not resolve to a full commit/);
  assert.match(captureTool, /served revision changed during capture/);
  assert.match(captureTool, /observed_url_before/);
  assert.match(captureTool, /observed_url_after/);
  assert.match(captureTool, /project-connections/);
  assert.match(captureTool, /image_binaries_committed|file.: null/);
  assert.match(captureTool, /root-midwood-meeting-detail/);
  assert.match(captureTool, /direct-bk1402-subject-result/);
  assert.match(captureTool, /shared-geo-map-feed-failure/);
  assert.match(captureTool, /require_served_journey_data/);

  const wrangler = readFileSync(join(ROOT, "worker/wrangler.toml"), "utf8");
  assert.doesNotMatch(wrangler, /pattern = "cityscroll\.org"/);
  assert.match(wrangler, /near-you\*/);

  const workerSource = readFileSync(join(ROOT, "worker/src/worker.mjs"), "utf8");
  assert.match(workerSource, /isNearYouDocumentPath/);
  // Module-oracle: Worker startup must not gain a new static JSON import for this card.
  assert.equal(workerSource.includes("import boundaries from"), false);
});

function runCaptureFreshness(code) {
  return spawnSync("python3", ["-c", code], {
    cwd: ROOT,
    encoding: "utf8",
    env: process.env,
  });
}

function captureFreshnessPrelude() {
  return `
import importlib.util
import json
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread

ROOT = Path(${JSON.stringify(ROOT)})
sys.path.insert(0, str(ROOT / "tools"))
import deployed_capture_ancestor
deployed_capture_ancestor.load_recorded_delivery = lambda _path: "a" * 40
CAPTURE = ROOT / "tools" / "capture_default_local_home_journey.py"
spec = importlib.util.spec_from_file_location("capture_default_local_home_journey", CAPTURE)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

VALID_SHA = "a" * 40
VALID_HASH = "b" * 64
VALID_RECEIPT = "c" * 64
VALID = {
    "schema": "cityscroll.served-artifact-manifest.v1",
    "source_commit_sha": VALID_SHA,
    "artifact_hash": VALID_HASH,
    "generated_at": "2026-09-28T00:00:00Z",
    "deployment_at": "2026-09-28T00:00:00Z",
    "source_receipt": {
        "sha256": VALID_RECEIPT,
        "generated_at": "2026-09-28T00:00:00Z",
    },
}

def serve(body: bytes):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
        def log_message(self, *_args):
            return
    server = HTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address
    return server, f"http://{host}:{port}/"
`;
}

test("A4 [freshness] refuses non-object served JSON payload", () => {
  const result = runCaptureFreshness(`${captureFreshnessPrelude()}
server, base = serve(b"[1, 2, 3]")
try:
    mod.deployment_manifest(base)
except SystemExit as error:
    message = str(error)
    assert "served JSON is not an object" in message, message
    print("refused")
else:
    raise SystemExit("expected non-object refusal")
finally:
    server.shutdown()
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /refused/);
});

test("A4 [freshness] refuses missing or malformed source_commit_sha", () => {
  const result = runCaptureFreshness(`${captureFreshnessPrelude()}
payload = dict(VALID)
payload["source_commit_sha"] = "not-a-commit"
try:
    mod.deployment_manifest("https://example.test/", fetch_json_impl=lambda url: payload)
except SystemExit as error:
    message = str(error)
    assert "lacks a 40-hex source_commit_sha" in message, message
    print("refused")
else:
    raise SystemExit("expected source_commit_sha refusal")
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /refused/);
});

test("A4 [freshness] refuses missing or malformed artifact_hash", () => {
  const result = runCaptureFreshness(`${captureFreshnessPrelude()}
payload = dict(VALID)
payload["artifact_hash"] = "short"
try:
    mod.deployment_manifest("https://example.test/", fetch_json_impl=lambda url: payload)
except SystemExit as error:
    message = str(error)
    assert "lacks a 64-hex artifact_hash" in message, message
    print("refused")
else:
    raise SystemExit("expected artifact_hash refusal")
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /refused/);
});

test("A4 [freshness] refuses missing source-receipt digest", () => {
  const result = runCaptureFreshness(`${captureFreshnessPrelude()}
payload = dict(VALID)
payload["source_receipt"] = {"generated_at": "2026-09-28T00:00:00Z"}
try:
    mod.deployment_manifest("https://example.test/", fetch_json_impl=lambda url: payload)
except SystemExit as error:
    message = str(error)
    assert "lacks a source-receipt digest" in message, message
    print("refused")
else:
    raise SystemExit("expected source-receipt digest refusal")
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /refused/);
});

test("A4 [freshness] refuses missing source-receipt generated_at", () => {
  const result = runCaptureFreshness(`${captureFreshnessPrelude()}
payload = dict(VALID)
payload["source_receipt"] = {"sha256": VALID_RECEIPT}
try:
    mod.deployment_manifest("https://example.test/", fetch_json_impl=lambda url: payload)
except SystemExit as error:
    message = str(error)
    assert "lacks source-receipt generated_at" in message, message
    print("refused")
else:
    raise SystemExit("expected source-receipt generated_at refusal")
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /refused/);
});

test("A4 [freshness] refuses unresolvable origin/main", () => {
  const result = runCaptureFreshness(`${captureFreshnessPrelude()}
class Result:
    stdout = "not-a-full-commit\\n"
def fake_run(*_args, **_kwargs):
    return Result()
subprocess.run = fake_run
try:
    mod.grounded_origin_main()
except SystemExit as error:
    message = str(error)
    assert "origin/main did not resolve to a full commit" in message, message
    print("refused")
else:
    raise SystemExit("expected origin/main refusal")
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /refused/);
});

test("A4 [freshness] refuses served revision changing mid-run", () => {
  const result = runCaptureFreshness(`${captureFreshnessPrelude()}
before = dict(VALID)
after = dict(VALID)
after["source_commit_sha"] = "d" * 40
try:
    mod.require_stable_served_deployment(before=before, after=after, revision=VALID_SHA)
except SystemExit as error:
    message = str(error)
    assert "served revision changed during capture" in message, message
    assert VALID_SHA in message, message
    assert ("d" * 40) in message, message
    print("refused")
else:
    raise SystemExit("expected mid-run revision refusal")
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /refused/);
});

test("A4 [freshness] accepting control: well-formed served manifest and stable revision proceed", () => {
  const result = runCaptureFreshness(`${captureFreshnessPrelude()}
accepted = mod.deployment_manifest(
    "https://example.test/",
    fetch_json_impl=lambda url: dict(VALID),
)
assert accepted["source_commit_sha"] == VALID_SHA
assert accepted["artifact_hash"] == VALID_HASH
assert accepted["source_receipt"]["sha256"] == VALID_RECEIPT
assert accepted["source_receipt"]["generated_at"] == "2026-09-28T00:00:00Z"
mod.require_stable_served_deployment(before=VALID, after=dict(VALID), revision=VALID_SHA)
real = mod.grounded_origin_main()
assert len(real) == 40 and all(ch in "0123456789abcdef" for ch in real)
# Attribution: correcting only the previously bad field lets each check pass.
for key, bad, good in (
    ("source_commit_sha", "short", VALID_SHA),
    ("artifact_hash", "short", VALID_HASH),
):
    broken = dict(VALID)
    broken[key] = bad
    try:
        mod.deployment_manifest("https://example.test/", fetch_json_impl=lambda url, p=broken: p)
    except SystemExit:
        pass
    else:
        raise SystemExit(f"expected refusal for broken {key}")
    fixed = dict(broken)
    fixed[key] = good
    mod.deployment_manifest("https://example.test/", fetch_json_impl=lambda url, p=fixed: p)
print("accepted")
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /accepted/);
});

test("facts: September 23 Midwood view keeps venue address (positive control)", async () => {
  const midwoodView = await viewForGeo(MIDWOOD_GEO, "2026-09-23T14:00:00.000Z");
  const record = (midwoodView.view.results?.records || []).find((row) => row.id === SEPT23_ID);
  assert.ok(record);
  const facts = nearYouRecordInspectionFacts(record, { now: "2026-09-23T14:00:00.000Z" });
  assert.match(facts.venue_address || record.venue_address || "", /810 East 16th/);
  assert.match(midwoodView.html, /Held in Midwood/);
});

// --- Discovery-recovery scenario (public alias c94563a6bbaf3) ---------------

const FROZEN_ACTIVITY_BLOB = "559cb7204c3d3484df792cd42def54ec7af36b1e";

function runCapture(args, env = process.env) {
  const launcher = `
import importlib.util, sys
from pathlib import Path
root = Path(sys.argv[1])
capture_path = Path(sys.argv[2])
sys.path.insert(0, str(root / "tools"))
import deployed_capture_ancestor
deployed_capture_ancestor.load_recorded_delivery = lambda _path: "a" * 40
spec = importlib.util.spec_from_file_location("capture_default_local_home_journey", capture_path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
sys.argv = [str(capture_path), *sys.argv[3:]]
raise SystemExit(mod.main())
`;
  return spawnSync("python3", ["-c", launcher, ROOT, CAPTURE_TOOL, ...args], { cwd: ROOT, encoding: "utf8", env });
}

function runDiscoveryValidator(body) {
  return spawnSync("python3", ["-c", `
import copy, hashlib, json, sys
from urllib.parse import quote
sys.path.insert(0, ${JSON.stringify(join(ROOT, "tools"))})
import discovery_recovery_journey as d
PIN = "c" * 40

def _dest(record_id, title="Synthetic Meeting"):
    return {
        "url": f"/meetings/{quote(record_id, safe='')}/",
        "record_id": record_id,
        "heading": title,
        "status": 200,
        "near_you_shell": False,
        "fragment": None,
        "anchor_present": None,
        "overflow_x": 0,
    }

def _roundtrip_obs(record_id, departure_url, title="Synthetic Meeting"):
    href = f"/meetings/{quote(record_id, safe='')}/"
    return {
        "record_id": record_id,
        "record_title": title,
        "inspect": {
            "control_tag": "button",
            "dialog_open": True,
            "dialog_text": f"{title} summary",
            "focus_record_id": record_id,
            "focus_class": "near-record-inspect",
        },
        "full_link": {"tag": "a", "href": href},
        "departure": {"url": departure_url, "scroll_y": 120},
        "returned": {
            "url": departure_url,
            "scroll_y": 120,
            "focus_record_id": record_id,
            "focus_class": "near-record-full-record",
        },
        "destination": _dest(record_id, title),
        "continued": True,
    }

def build_synthetic_local():
    run_id = "synthetic-run-0001"
    midwood_ids = list(d.FROZEN_CONTROLS["midwood_record_ids"])
    midwood_rec = d.FROZEN_CONTROLS["midwood_record"]
    citywide_rec = "meeting:citywide:1"
    suggested_rec = "meeting:mn0102:1"
    rows = []
    for vp_name, width, height in d.VIEWPORTS:
        vp = {"width": width, "height": height}
        def make_row(journey, url, obs):
            name = f"{journey}-{vp_name}"
            digest = hashlib.sha256(f"{run_id}:{name}".encode("utf-8")).hexdigest()
            return {
                "name": name,
                "journey": journey,
                "viewport": {"name": vp_name, "width": width, "height": height},
                "capture_run_id": run_id,
                "page": {
                    "url": url,
                    "viewport": dict(vp),
                    "stylesheet_rules": 50,
                    "stylesheets": ["/site.css"],
                    "overflow_x": 0,
                },
                "render": {
                    "sha256": digest,
                    "bytes": 100,
                    "local_image": d.render_image_path(run_id, name),
                    "url": url,
                    "viewport": dict(vp),
                    "committed": False,
                },
                "observations": obs,
                "responses": [
                    {"path": url, "status": 200, "worker": True, "read_model_version": d.FROZEN_GENERATION},
                ],
            }

        rows.append(make_row("root-category-record", "/", {
            "entry_links": [{"family": f"fam-{i}", "href": f"/browse/f{i}/", "text": f"Fam {i}"} for i in range(6)],
            "family_link": {"tag": "a", "href": "/browse/meetings/"},
            "collection": {"url": "/browse/meetings/", "status": 200, "marker": "browse", "overflow_x": 0, "record_links": 1},
            "record_href": f"/meetings/{quote(midwood_rec, safe='')}/",
            "record_title": "Synthetic Meeting",
            "destination": _dest(midwood_rec),
            "returned": {"url": "/browse/meetings/", "record_link_present": True},
        }))

        midwood_url = f"/near-you/?geo={quote(d.MIDWOOD_GEO, safe='')}&surface=records&lens=meetings"
        rows.append(make_row("typed-place-record", midwood_url, {
            "scope": {"url": midwood_url, "surface": "records", "results_count": str(len(midwood_ids))},
            "listed_ids": list(midwood_ids),
            **_roundtrip_obs(midwood_rec, midwood_url),
        }))

        unsup_url = f"/near-you/?geo={quote(d.UNSUPPORTED_GEO, safe='')}&surface=records&lens=meetings"
        rows.append(make_row("unsupported-place-escape", unsup_url, {
            "scope": {"url": unsup_url, "surface": "records", "results_count": None},
            "results_count": None,
            "recovery_message": d.UNSUPPORTED_COPY,
            "escape": {"tag": "a", "href": "/browse/meetings/", "visible": True, "in_closed_details": False},
            "collection": {"url": "/browse/meetings/", "status": 200, "marker": "browse", "overflow_x": 0, "record_links": 1},
            "record_href": f"/meetings/{quote(citywide_rec, safe='')}/",
            "record_title": "Synthetic Meeting",
            "destination": _dest(citywide_rec),
        }))

        citywide_url = "/near-you/?scope=citywide&surface=records&lens=meetings"
        rows.append(make_row("citywide-bucket-record", citywide_url, {
            "preview_ids": [citywide_rec],
            "total_text": str(d.FROZEN_CONTROLS["citywide_total"]),
            "view_all_href": citywide_url,
            "bucket": {
                "url": citywide_url,
                "surface": "records",
                "results_count": str(d.FROZEN_CONTROLS["citywide_total"]),
                "listed_ids": [citywide_rec],
            },
            **_roundtrip_obs(citywide_rec, citywide_url),
        }))

        sugg_links = [
            {"id": place_id, "href": f"/near-you/?geo=nta2020%3A{place_id}&surface=records&lens=meetings", "data_count": str(cnt), "text": f"Place {place_id} ({cnt} meetings)"}
            for place_id, cnt in d.FROZEN_CONTROLS["suggestions"]
        ]
        sugg_dests = [
            {
                "id": place_id,
                "url": f"/near-you/?geo=nta2020%3A{place_id}&surface=records&lens=meetings",
                "surface": "records",
                "results_count": str(cnt),
                "listed_ids": [suggested_rec] if idx == 0 else [f"meeting:{place_id}:1"],
                "meeting_record": suggested_rec if idx == 0 else f"meeting:{place_id}:1",
            }
            for idx, (place_id, cnt) in enumerate(d.FROZEN_CONTROLS["suggestions"])
        ]
        rows.append(make_row("suggested-place-record", "/", {
            "links": sugg_links,
            "destinations": sugg_dests,
            "chosen": sugg_links[0],
            **_roundtrip_obs(suggested_rec, sugg_dests[0]["url"]),
        }))

        rows.append(make_row("location-denied", "/near-you/", {
            "url_before": "/near-you/",
            "state": {"url": "/near-you/", "status": d.DENIED, "actions": [{"action": "browse_all"}]},
            "browse": {"url": "/browse/", "status": 200, "marker": "browse-landing", "overflow_x": 0},
        }))

        rows.append(make_row("location-timeout", "/near-you/", {
            "url_before": "/near-you/",
            "state": {"url": "/near-you/", "status": d.TIMED_OUT, "actions": [{"action": "retry"}, {"action": "browse_all"}]},
            "after_retry": {"url": "/near-you/?geo=nta2020%3AQN0101&surface=records&lens=meetings"},
            "location_requests": 2,
        }))

        zero_url = f"/near-you/?geo={quote(d.ZERO_GEO, safe='')}&surface=records&lens=meetings"
        rows.append(make_row("explicit-zero", zero_url, {
            "scope": {"url": zero_url, "surface": "records", "results_count": "0"},
            "results_count": "0",
            "recovery_message": d.ZERO_COPY,
            "citywide_preview_ids": [citywide_rec],
            "escape": {"tag": "a", "href": "/browse/meetings/"},
            "collection": {"url": "/browse/meetings/", "status": 200, "marker": "browse", "overflow_x": 0},
        }))

        uncov_url = f"/near-you/?geo={quote(d.UNCOVERED_GEO, safe='')}&surface=records&lens=meetings"
        rows.append(make_row("missing-coverage", uncov_url, {
            "scope": {"url": uncov_url, "surface": "records", "results_count": None},
            "results_count": None,
            "recovery_message": d.UNAVAILABLE_COPY,
            "retry_href": uncov_url,
            "citywide_preview_ids": [citywide_rec],
            "escape": {"tag": "a", "href": "/browse/meetings/"},
            "collection": {"url": "/browse/meetings/", "status": 200, "marker": "browse", "overflow_x": 0},
        }))

        rows.append(make_row("failed-section", midwood_url, {
            "faulted_reads": 1,
            "failed": {
                "url": midwood_url,
                "local": list(midwood_ids),
                "citywide": {"state": "unavailable", "count_label": "Count unavailable", "ids": []},
            },
            "after_retry": {
                "url": midwood_url,
                "local": list(midwood_ids),
                "citywide": {"state": "ready", "count_label": "20", "ids": [citywide_rec]},
            },
        }))

        detail_href = f"/meetings/{quote(midwood_rec, safe='')}/"
        rows.append(make_row("detail-failure", midwood_url, {
            "record_id": midwood_rec,
            "failed_status": 503,
            "full_link": {"tag": "a", "href": detail_href},
            "departure": {"url": midwood_url, "scroll_y": 120},
            "returned": {
                "url": midwood_url,
                "scroll_y": 120,
                "focus_record_id": midwood_rec,
                "focus_class": "near-record-full-record",
            },
            "inspection_open_href": detail_href,
            "destination": _dest(midwood_rec),
            "opened_in_new_tab": True,
            "origin_kept": True,
        }))

    manifest = {
        "schema": d.MANIFEST_SCHEMA,
        "scenario": d.SCENARIO,
        "public_alias": d.PUBLIC_ALIAS,
        "capture_mode": d.LOCAL_MODE,
        "capture_run_id": run_id,
        "base": "local-fixture-server",
        "viewports": [{"name": n, "width": w, "height": h} for n, w, h in d.VIEWPORTS],
        "run_receipt": {"started_at": "2026-09-28T16:00:00Z", "finished_at": "2026-09-28T16:01:00Z"},
        "identity": {
            "before": {"data_generation": d.FROZEN_GENERATION},
            "after": {"data_generation": d.FROZEN_GENERATION},
        },
        "image_binaries_committed": False,
        "provenance": {
            "capture_revision": "b" * 40,
            "frozen_activity": dict(d.FROZEN_ACTIVITY),
            "clock": d.FROZEN_CLOCK,
            "measured_inputs": [
                {"path": path, "sha256": hashlib.sha256(path.encode("utf-8")).hexdigest()}
                for path in d.MEASURED_INPUTS
            ],
        },
        "captures": rows,
    }
    return rederive(manifest, d.LOCAL_MODE)

def rederive(manifest, mode):
    for row in manifest["captures"]:
        row["assertions"] = d.derive_assertions(row, mode)
        row["outcome"] = d.derive_outcome(row, mode)
    manifest["findings"] = d.derive_findings(manifest["captures"])
    manifest["result"] = d.derive_result(manifest["captures"], mode)
    return manifest

LOCAL = build_synthetic_local()

class Oracle:
    """Accepts everything except the pairs a case names."""
    def __init__(self, deny=(), changed=(), bad_at=()):
        self.deny, self.changed, self.bad_at = set(deny), set(changed), set(bad_at)
    def resolve(self, ref):
        return "a" * 40 if ref in ("HEAD", d.DEFAULT_BRANCH_REF) else None
    def is_ancestor(self, ancestor, descendant):
        return (ancestor, descendant) not in self.deny
    def file_sha256(self, path):
        return "0" * 64 if path in self.changed else next(
            item["sha256"] for item in LOCAL["provenance"]["measured_inputs"] if item["path"] == path)
    def file_sha256_at(self, revision, path):
        return "0" * 64 if (revision, path) in self.bad_at else next(
            item["sha256"] for item in LOCAL["provenance"]["measured_inputs"] if item["path"] == path)

def served():
    manifest = copy.deepcopy(LOCAL)
    manifest["capture_mode"] = d.SERVED_MODE
    manifest["required_ancestor"] = PIN
    manifest["captures"] = [row for row in manifest["captures"] if row["journey"] in d.FAMILIES]
    for row in manifest["captures"]:
        for response in row["responses"]:
            if response["worker"]:
                response["read_model_version"] = "served-generation"
    identity = {
        "pages_revision": "d" * 40, "worker_revision": "e" * 40, "pages_artifact_hash": "1" * 64,
        "pages_data_receipt_sha256": "2" * 64, "data_generation": "served-generation",
    }
    manifest["identity"] = {"before": dict(identity), "after": dict(identity)}
    manifest["public_alias"] = d.READ_BACK_ALIAS
    manifest["provenance"] = {
        "capture_revision": "b" * 40,
        "measured_inputs": [item for item in LOCAL["provenance"]["measured_inputs"] if item["path"] in d.SERVED_MEASURED_INPUTS],
    }
    return rederive(manifest, d.SERVED_MODE)

DELIVERY = {"landed_commit": PIN}

def refused(code, fn):
    try:
        fn()
    except d.JourneyEvidenceError as error:
        assert error.code == code, (code, str(error))
        return error
    raise SystemExit(f"expected {code} refusal")
${body}
print("checked")
`], { cwd: ROOT, encoding: "utf8" });
}

test("discovery-recovery [A4] the validator accepts the retained proof and refuses each weak shape specifically", () => {
  const result = runDiscoveryValidator(`
local = lambda m, oracle=None: d.validate_manifest(m, mode=d.LOCAL_MODE, git=oracle or Oracle())
# Positive control: the unmodified local proof and a well-formed served manifest pass.
assert local(copy.deepcopy(LOCAL)) == "pass"
assert d.validate_manifest(served(), mode=d.SERVED_MODE, git=Oracle(), delivery=DELIVERY) == "pass"

# Wrong or pre-squash pins.
m = copy.deepcopy(LOCAL)
refused("wrong-pin", lambda: local(m, Oracle(deny={(m["provenance"]["capture_revision"], "a" * 40)})))
refused("wrong-pin", lambda: d.validate_manifest(served(), mode=d.SERVED_MODE, git=Oracle(deny={(PIN, "a" * 40)}), delivery=DELIVERY))
refused("wrong-pin", lambda: d.validate_manifest(served(), mode=d.SERVED_MODE, git=Oracle(), delivery={"landed_commit": "f" * 40}))
# Pending deployment: a served surface does not contain the landed commit.
error = refused("deploy-pending", lambda: d.validate_manifest(served(), mode=d.SERVED_MODE, git=Oracle(deny={(PIN, "e" * 40)}), delivery=DELIVERY))
assert error.pending
# Missing data: no observations, or a served identity without its data receipt.
m = copy.deepcopy(LOCAL); m["captures"] = []
refused("missing-data", lambda: local(m))
m = served(); del m["identity"]["before"]["pages_data_receipt_sha256"]; m["identity"]["after"] = dict(m["identity"]["before"])
refused("missing-data", lambda: d.validate_manifest(m, mode=d.SERVED_MODE, git=Oracle(), delivery=DELIVERY))
m = served(); m["captures"] = []
refused("missing-data", lambda: d.validate_manifest(m, mode=d.SERVED_MODE, git=Oracle(), delivery=DELIVERY))
# Mixed generation: one Worker response from another generation, or identity moved mid-run.
m = copy.deepcopy(LOCAL)
next(r for row in m["captures"] for r in row["responses"] if r["worker"])["read_model_version"] = "capture-other"
refused("mixed-generation", lambda: local(m))
m = served(); m["identity"]["after"]["worker_revision"] = "9" * 40
refused("mixed-generation", lambda: d.validate_manifest(m, mode=d.SERVED_MODE, git=Oracle(), delivery=DELIVERY))
# A served Worker that names no generation is pending, not a pass.
m = served()
for row in m["captures"]:
    for r in row["responses"]:
        r["read_model_version"] = None
error = refused("deploy-pending", lambda: d.validate_manifest(m, mode=d.SERVED_MODE, git=Oracle(), delivery=DELIVERY))
assert error.pending
# Missing viewport: a journey absent at one width, or a width not actually applied.
m = copy.deepcopy(LOCAL); m["captures"] = [r for r in m["captures"] if r["name"] != "citywide-bucket-record-phone"]
refused("missing-viewport", lambda: local(m))
m = copy.deepcopy(LOCAL); m["captures"][0]["page"]["viewport"]["width"] = 980
e = refused("assertion-mismatch", lambda: local(m))
e = refused("assertion-failed", lambda: local(rederive(m, d.LOCAL_MODE)))
assert "viewport_applied" in str(e), e
# Nonexistent record, and a subject anchor missing from its destination.
m = copy.deepcopy(LOCAL); row = next(r for r in m["captures"] if r["name"] == "typed-place-record-desktop")
row["observations"]["destination"]["record_id"] = "meeting:not-a-record"
refused("nonexistent-record", lambda: local(rederive(m, d.LOCAL_MODE)))
m = copy.deepcopy(LOCAL); row = next(r for r in m["captures"] if r["name"] == "typed-place-record-desktop")
row["observations"]["destination"].update({"fragment": "agenda-subject", "anchor_present": False})
refused("missing-anchor", lambda: local(rederive(m, d.LOCAL_MODE)))
# Absent capture files: no render hash; no retained proof; no served capture.
m = copy.deepcopy(LOCAL); m["captures"][3]["render"]["sha256"] = None
refused("absent-capture-file", lambda: local(m))
d.LOCAL_MANIFEST_PATH = d.EVIDENCE_DIR / "absent-local-proof.json"
d.SERVED_MANIFEST_PATH = d.EVIDENCE_DIR / "absent-served-capture.json"
refused("absent-capture-file", lambda: d.check(local=True, git=Oracle()))
assert refused("absent-served-capture", lambda: d.check(local=False, git=Oracle())).pending
# Stale inputs after capture (accepted when historical harness_revision blob still matches, refused when it differs).
assert local(copy.deepcopy(LOCAL), Oracle(changed={"site/near_you_view.mjs"})) == "pass"
refused("stale-inputs", lambda: local(copy.deepcopy(LOCAL), Oracle(changed={"site/near_you_view.mjs"}, bad_at={(LOCAL["provenance"].get("harness_revision") or LOCAL["provenance"]["capture_revision"], "site/near_you_view.mjs")})))
# No expected-constant verdicts: stored values must re-derive from observations.
m = copy.deepcopy(LOCAL); row = next(r for r in m["captures"] if r["name"] == "explicit-zero-phone")
row["observations"]["results_count"] = None
refused("assertion-mismatch", lambda: local(m))
m = copy.deepcopy(LOCAL); m["result"] = "pending"
refused("result-mismatch", lambda: local(m))
m = copy.deepcopy(LOCAL); m["findings"] = m["findings"] + [
    {"row": "x", "surface": "collection", "path": "/browse/meetings/", "horizontal_overflow_px": 999},
]
refused("findings-mismatch", lambda: local(m))
# Pending is legitimate only in served mode and only with its evidence.
m = served(); row = next(r for r in m["captures"] if r["name"] == "suggested-place-record-phone")
row["observations"] = {"links": []}; row["pending_obligation"] = "no-suggested-place"
m = rederive(m, d.SERVED_MODE)
assert d.validate_manifest(m, mode=d.SERVED_MODE, git=Oracle(), delivery=DELIVERY) == "pending"
row["observations"] = {"links": [{"id": "MN0102"}]}
refused("assertion-failed", lambda: d.validate_manifest(rederive(m, d.SERVED_MODE), mode=d.SERVED_MODE, git=Oracle(), delivery=DELIVERY))
m = copy.deepcopy(LOCAL); row = next(r for r in m["captures"] if r["name"] == "suggested-place-record-phone")
row["observations"] = {"links": []}; row["pending_obligation"] = "no-suggested-place"
refused("assertion-failed", lambda: local(rederive(m, d.LOCAL_MODE)))
# The served manifest refuses loopback observations.
m = served(); m["captures"][0]["page"]["url"] = "http://127.0.0.1:9/"
refused("wrong-surface", lambda: d.validate_manifest(rederive(m, d.SERVED_MODE), mode=d.SERVED_MODE, git=Oracle(), delivery=DELIVERY))
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /checked/);
});

test("discovery-recovery a horizontal-overflow finding on a visited page fails its row, not only its own entry page", () => {
  const result = runDiscoveryValidator(`
# Negative control: the retained collection observation on an unmodified row is
# clean, so the widened assertion is true and no finding is reported for it.
clean = next(r for r in LOCAL["captures"] if r["journey"] == "root-category-record")
assert clean["observations"]["collection"]["overflow_x"] <= 1, clean["observations"]["collection"]
assert d.derive_assertions(clean, d.LOCAL_MODE)["visited_pages_no_horizontal_overflow"] is True
assert d.derive_findings([clean]) == []

# Positive control: recording the same overflow_x a real Chromium measurement
# writes for an injected wide element on the collection surface -- here 175px,
# the exact width the meeting feed card's scope line once overflowed by --
# fails the widened assertion, fails the row's outcome, and is reported as a
# finding, proving the check measures width rather than always passing.
row = copy.deepcopy(clean)
row["observations"] = dict(row["observations"])
row["observations"]["collection"] = {**row["observations"]["collection"], "overflow_x": 175}
assertions = d.derive_assertions(row, d.LOCAL_MODE)
assert assertions["entry_page_no_horizontal_overflow"] is True, "the entry page itself is unaffected"
assert assertions["visited_pages_no_horizontal_overflow"] is False, assertions
assert d.derive_outcome(row, d.LOCAL_MODE) == "fail"
findings = d.derive_findings([row])
assert findings == [{
    "row": row["name"], "surface": "collection",
    "path": "/browse/meetings/", "horizontal_overflow_px": 175,
}], findings
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /checked/);
});

// --- Served read-back (public alias c446cacfd1632) ---------------------------

test("served read-back [A3] refuses reused renders, foreign revisions and changed harness bytes", () => {
  const result = runDiscoveryValidator(`
served_ok = lambda m, oracle=None: d.validate_manifest(m, mode=d.SERVED_MODE, git=oracle or Oracle(), delivery=DELIVERY)
# Positive control: the well-formed served manifest passes.
assert served_ok(served()) == "pass"
# A render copied from another row, another run, or another page state is refused.
m = served(); m["captures"][1]["render"] = copy.deepcopy(m["captures"][0]["render"])
refused("reused-render", lambda: served_ok(m))
m = served(); m["captures"][2]["render"]["local_image"] = m["captures"][2]["render"]["local_image"].replace(m["capture_run_id"], "another-run")
refused("reused-render", lambda: served_ok(m))
m = served(); m["captures"][2]["render"]["url"] = "https://cityscroll.org/elsewhere"
refused("reused-render", lambda: served_ok(m))
m = served(); m["captures"][2]["render"]["viewport"] = {"width": 800, "height": 600}
refused("reused-render", lambda: served_ok(m))
# Served code the checked tree does not contain proves nothing about it.
refused("wrong-pin", lambda: served_ok(served(), Oracle(deny={("d" * 40, "a" * 40)})))
refused("wrong-pin", lambda: served_ok(served(), Oracle(deny={("e" * 40, "a" * 40)})))
# The harness capture revision is an ancestor on the default branch, never a branch-only commit.
refused("wrong-pin", lambda: served_ok(served(), Oracle(deny={("b" * 40, "a" * 40)})))
m = served(); m["provenance"]["capture_revision"] = "HEAD"
refused("wrong-pin", lambda: served_ok(m))
# Harness bytes changed after the capture, or an undeclared input set.
error = refused("stale-inputs", lambda: served_ok(served(), Oracle(changed={"tools/discovery_recovery_journey.py"})))
assert d.SERVED_RECAPTURE_COMMAND in error.message, error.message
# A moved harness is accepted only through the exact committed bytes at a named
# default-branch commit that contains the landed delivery.
HARNESS = "f" * 40
moved = Oracle(changed={"tools/discovery_recovery_journey.py"})
m = served(); m["provenance"]["harness_revision"] = HARNESS
assert served_ok(m, moved) == "pass"
m = served(); m["provenance"]["harness_revision"] = HARNESS
refused("stale-inputs", lambda: served_ok(m, Oracle(changed={"tools/discovery_recovery_journey.py"}, bad_at={(HARNESS, "tools/discovery_recovery_journey.py")})))
m = served(); m["provenance"]["harness_revision"] = HARNESS
refused("wrong-pin", lambda: served_ok(m, Oracle(changed={"tools/discovery_recovery_journey.py"}, deny={(PIN, HARNESS)})))
m = served(); m["provenance"]["harness_revision"] = HARNESS
refused("wrong-pin", lambda: served_ok(m, Oracle(changed={"tools/discovery_recovery_journey.py"}, deny={(HARNESS, "a" * 40)})))
m = served(); m["provenance"]["harness_revision"] = "HEAD"
refused("stale-inputs", lambda: served_ok(m, moved))
m = served(); m["provenance"]["measured_inputs"] = m["provenance"]["measured_inputs"][:1]
refused("stale-inputs", lambda: served_ok(m))
# Product owners are identified by the served revisions, not by bytes in this tree.
assert served_ok(served(), Oracle(changed={"site/near_you_view.mjs"})) == "pass"
# Each proof is owned by its own alias.
m = served(); m["public_alias"] = d.PUBLIC_ALIAS
refused("wrong-schema", lambda: served_ok(m))
m = copy.deepcopy(LOCAL); m["public_alias"] = d.READ_BACK_ALIAS
refused("wrong-schema", lambda: d.validate_manifest(m, mode=d.LOCAL_MODE, git=Oracle()))
# A failed served journey names its exact route and the outcome that owns its repair.
m = served(); row = next(r for r in m["captures"] if r["name"] == "citywide-bucket-record-desktop")
row["observations"]["returned"]["scroll_y"] += 400
error = refused("assertion-failed", lambda: served_ok(rederive(m, d.SERVED_MODE)))
assert "back_restores_scope_focus_scroll" in error.message and "ccfaadd338534" in error.message and "c69db1aa1163d" in error.message, error.message
assert "route " in error.message, error.message
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /checked/);
});

test("served read-back [A4] the evidence matrix derives every status and refuses drift or dead references", () => {
  const result = runDiscoveryValidator(`
import tempfile
from pathlib import Path
TESTS = open(${JSON.stringify(join(ROOT, "test/default_local_home_journey.test.mjs"))}, encoding="utf-8").read()
status = lambda rows, alias: next(row["status"] for row in rows if row["alias"] == alias)
# Every earlier outcome is present once, and every served family is owned.
assert len({entry["alias"] for entry in d.EVIDENCE_MATRIX}) == 7
d.require_matrix_references(LOCAL, TESTS)
rows = d.derive_matrix(served(), LOCAL)
assert all(row["status"] == "met" for row in rows), rows
# A failing served row turns exactly its owners to not met; a pending one to pending.
m = served(); row = next(r for r in m["captures"] if r["name"] == "suggested-place-record-phone")
row["observations"]["destinations"][0]["results_count"] = "999"
rows = d.derive_matrix(rederive(m, d.SERVED_MODE), LOCAL)
assert status(rows, "c0cece577f277") == "not met" and status(rows, "c419deec4d475") == "not met"
assert status(rows, "ca99610886948") == "met"
m = served(); row = next(r for r in m["captures"] if r["name"] == "suggested-place-record-phone")
row["observations"] = {"links": []}; row["pending_obligation"] = "no-suggested-place"
rows = d.derive_matrix(rederive(m, d.SERVED_MODE), LOCAL)
assert status(rows, "c0cece577f277") == "pending", rows
# A failing offline recovery row is not met as well.
m = copy.deepcopy(LOCAL); row = next(r for r in m["captures"] if r["name"] == "failed-section-phone")
row["observations"]["faulted_reads"] = 0
rows = d.derive_matrix(served(), rederive(m, d.LOCAL_MODE))
assert status(rows, "ccfaadd338534") == "not met" and status(rows, "cdd6dee9bc973") == "met"
# The written matrix passes only while it re-derives; the files live in a temporary directory.
with tempfile.TemporaryDirectory() as scratch:
    path = Path(scratch) / "evidence-matrix.md"
    refused("absent-capture-file", lambda: d.check_matrix(served(), LOCAL, test_source=TESTS, path=path))
    path.write_text(d.render_matrix(served(), LOCAL), encoding="utf-8")
    d.check_matrix(served(), LOCAL, test_source=TESTS, path=path)
    text = path.read_text(encoding="utf-8")
    assert "| met |" in text and "c0cece577f277" in text and "suggestions " in text
    path.write_text(text.replace("| met |", "| not met |", 1), encoding="utf-8")
    refused("matrix-mismatch", lambda: d.check_matrix(served(), LOCAL, test_source=TESTS, path=path))
# Dead references: a missing test, an unknown journey, an unowned family.
refused("matrix-reference", lambda: d.require_matrix_references(LOCAL, TESTS.replace(d.REFUSAL_TEST, "renamed")))
original = d.EVIDENCE_MATRIX
d.EVIDENCE_MATRIX = (*original[:-1], {**original[-1], "served": ("not-a-journey",)})
refused("matrix-reference", lambda: d.require_matrix_references(LOCAL, TESTS))
d.EVIDENCE_MATRIX = tuple(entry for entry in original if "root-category-record" not in entry["served"])
error = refused("matrix-reference", lambda: d.require_matrix_references(LOCAL, TESTS))
assert "root-category-record" in error.message, error.message
d.EVIDENCE_MATRIX = original
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /checked/);
});

test("discovery-recovery [A4] a pin absent from history is refused as a wrong pin, not a wait", () => {
  const result = runDiscoveryValidator(`
error = refused("wrong-pin", lambda: d.require_landed("0" * 40, d.GitOracle()))
assert "not on the default branch" in error.message or "unavailable" in error.message, error.message
`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("discovery-recovery [A5] CLI keeps the scenarios and their modes apart", () => {
  const cases = [
    [["--scenario", "discovery-recovery", "--host-images"], /--host-images applies to the default scenario/],
    [["--local", "--check"], /--local applies to --scenario discovery-recovery/],
    [["--scenario", "discovery-recovery", "--local", "--base", "https://example.test/"], /--local serves the checkout itself/],
    [["--scenario", "other"], /invalid choice/],
  ];
  for (const [args, message] of cases) {
    const result = runCapture(args);
    assert.equal(result.status, 2, args.join(" "));
    assert.match(result.stderr, message);
  }
  // A served capture refuses any base other than the production site before touching the network.
  const local = runCapture(["--scenario", "discovery-recovery", "--base", "http://127.0.0.1:9/"]);
  assert.equal(local.status, 1);
  assert.match(local.stderr, /refused: wrong-surface: served capture requires the production site/);
});

test("discovery-recovery [A1] every Near You response names the read-model generation it was rendered from", async () => {
  const env = publicationEnv();
  for (const path of ["/", "/near-you/deferred.json?geo=nta2020%3ABK1403&lens=meetings"]) {
    const response = await handleNearYou(new Request(`https://cityscroll.org${path}`), env);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get(READ_MODEL_VERSION_HEADER), "default-local-home", path);
  }
  // Converse: with no published manifest there is no generation to name.
  const unavailable = await handleNearYou(
    new Request("https://cityscroll.org/near-you/?geo=nta2020%3ABK1403"),
    { ALERT_STATE: kv(new Map()) },
  );
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get(READ_MODEL_VERSION_HEADER), null);
  const floor = await handleNearYou(new Request("https://cityscroll.org/"), {});
  assert.equal(floor.headers.get(READ_MODEL_VERSION_HEADER), null);
});

async function readCaptureServer(env, path) {
  const server = spawn("node", ["tools/serve_near_you_capture.mjs"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  try {
    const base = await new Promise((resolve, reject) => {
      let out = "";
      let err = "";
      server.stdout.on("data", (chunk) => {
        out += chunk;
        if (out.includes("\n")) resolve(out.trim());
      });
      server.stderr.on("data", (chunk) => { err += chunk; });
      server.on("exit", (code) => reject(new Error(`capture server exited ${code}: ${err.slice(0, 300)}`)));
    });
    const response = await fetch(`${base}${path}`);
    return { status: response.status, generation: response.headers.get(READ_MODEL_VERSION_HEADER), body: await response.json() };
  } finally {
    server.kill();
  }
}

test("discovery-recovery [A1] the capture server serves the pinned frozen blob and names it as its generation", async () => {
  const pinned = await readCaptureServer(
    {
      ...process.env,
      NEAR_YOU_CAPTURE_ACTIVITY_BLOB: FROZEN_ACTIVITY_BLOB,
      NEAR_YOU_CAPTURE_ACTIVITY_FILE: join(ROOT, "test/fixtures/discovery-recovery-activity/district_activity.json"),
    },
    "/near-you/deferred.json?lens=meetings",
  );
  assert.equal(pinned.status, 200);
  assert.equal(pinned.generation, `capture-${FROZEN_ACTIVITY_BLOB.slice(0, 12)}`);
  // Frozen blob pins citywide; keep a non-empty floor plus required section keys
  // so file-level live district_activity loads do not force a restamp.
  assert.equal(pinned.body.sections.citywide.state, "ready");
  assert.ok(pinned.body.sections.citywide.count >= 1, "the frozen citywide bucket");
  assert.ok(pinned.body.sections.virtual, "virtual section present");
  assert.ok(pinned.body.sections.unlocated, "unlocated section present");
  // Converse: without a pin the server keeps reading the working tree, as before.
  const unpinned = await readCaptureServer({ ...process.env, NEAR_YOU_CAPTURE_ACTIVITY_BLOB: "" }, "/near-you/deferred.json?lens=meetings");
  assert.equal(unpinned.generation, "capture");
  await assert.rejects(
    readCaptureServer({ ...process.env, NEAR_YOU_CAPTURE_ACTIVITY_BLOB: "not-a-blob" }, "/near-you/deferred.json"),
    /must be a 40-hex blob id/,
  );
});
