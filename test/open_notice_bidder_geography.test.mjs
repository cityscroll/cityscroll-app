// Provenance-tagged bidder service geography for open City Record solicitations.
// Run: node --test test/open_notice_bidder_geography.test.mjs
//
// Real-notice fixtures are captured City Record rows; they are not live reads.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  BIDDER_GEOGRAPHY_BASES,
  BIDDER_GEOGRAPHY_BOROUGHS,
  OPEN_NOTICE_BIDDER_GEOGRAPHY_COVERAGE_SCHEMA,
  OPEN_NOTICE_BIDDER_GEOGRAPHY_RULE_VERSION,
  attachOpenNoticeBidderGeography,
  buildBidderGeography,
} from "../site/open_notice_bidder_geography.mjs";
import {
  OPEN_NOTICE_WORK_SITE_SOURCE,
  attachOpenNoticeWorkSites,
} from "../site/open_notice_work_site.mjs";
import {
  createCommittedAddressGeocoder,
  loadFullBoundaryLayers,
  sanitizePublicFailure,
  workSiteResolverSources,
} from "../tools/lib/open_notice_work_site_resolver.mjs";
import { buildAll, openNoticeWorkSiteInput } from "../tools/build_batch_precompute_snapshots.mjs";
import { BIDDER_GEOGRAPHY_PRECEDENCE } from "../tools/lib/open_notice_packet_pdf_site.mjs";
import { withTempDirSync } from "../tools/lib/with_temp_dir.mjs";
import { resolveGeographyRelDir } from "./helpers/geography_fixture_dir.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORK_SITE_FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/open-notice-work-site/notices.json", import.meta.url), "utf8"),
);
const NOW = new Date("2026-11-17T11:30:00.000Z");
const AS_OF = "2026-11-17";

const HQ_BID_DROP_STOPLIST = [
  ["1 Centre Street, New York, NY 10007", "1 Centre St"],
  ["30-30 Thomson Avenue, L.I.C., NY 11101", "30-30 Thomson Ave"],
  ["59-17 Junction Boulevard, Flushing, NY 11373", "59-17 Junction Blvd"],
  ["255 Greenwich Street, New York, NY 10007", "255 Greenwich St"],
  ["125 Worth Street, New York, NY 10013", "125 Worth St"],
  ["50 Water Street, New York, NY 10004", "50 Water St"],
  ["42-09 28th Street, Long Island City, NY 11101", "42-09 28th St"],
  ["96-05 Horace Harding Expressway, Flushing, NY 11368", "96-05 Horace Harding"],
];

function plainNotice(overrides = {}) {
  return {
    request_id: "20260101001",
    agency_name: "Department of Example",
    short_title: "General services",
    ...overrides,
  };
}

function classify(overrides = {}, options = {}) {
  return buildBidderGeography({ notice: plainNotice(overrides), ...options });
}

/* ---- precedence and exact sites ------------------------------------------------------------ */

test("exact resolved work sites win over every other basis and sort boroughs canonically", () => {
  const result = buildBidderGeography({
    notice: plainNotice({
      short_title: "Queens project with Brooklyn address",
      agency_name: "Brooklyn Navy Yard Development Corp.",
    }),
    workSites: [
      { address: "23 Ash Street, Brooklyn, NY 11222", borough: "Brooklyn" },
      { address: "90 Church Street, New York, NY 10007", borough: "Manhattan" },
    ],
  });
  assert.deepEqual(result, {
    service_boroughs: ["Manhattan", "Brooklyn"],
    is_citywide: false,
    basis: "exact_site",
    evidence: "Resolved work sites: 23 Ash Street, Brooklyn, NY 11222; 90 Church Street, New York, NY 10007",
  });
  assert.deepEqual(BIDDER_GEOGRAPHY_BOROUGHS, [
    "Manhattan",
    "Bronx",
    "Brooklyn",
    "Queens",
    "Staten Island",
  ]);
});

/* ---- named borough and boilerplate exclusion ----------------------------------------------- */

test("named borough reads title and boilerplate-stripped description, including district codes and counties", () => {
  assert.deepEqual(classify({ short_title: "Dialysis Space Construction - Queens" }), {
    service_boroughs: ["Queens"],
    is_citywide: false,
    basis: "named_borough",
    evidence: "Title names Queens",
  });
  assert.deepEqual(classify({
    short_title: "Floor Tile Installation",
    additional_description_1: "<p>Located in Brooklyn Neighborhood (BK08) and (BK09), Brooklyn.</p>",
  }), {
    service_boroughs: ["Brooklyn"],
    is_citywide: false,
    basis: "named_borough",
    evidence: "Description names Brooklyn, BK08, BK09",
  });
  const county = classify({ short_title: "The relocation of Kings County Civil Court" });
  assert.equal(county.basis, "named_borough");
  assert.deepEqual(county.service_boroughs, ["Brooklyn"]);
  const both = classify({ short_title: "Green Infrastructure at NYC Parks in Queens and The Bronx" });
  assert.deepEqual(both.service_boroughs, ["Bronx", "Queens"]);
});

for (const [address, short] of HQ_BID_DROP_STOPLIST) {
  test(`agency HQ / bid-drop boilerplate never leaks a service borough: ${short}`, () => {
    const text = `Work is located at ${address}.`;
    const fromTitle = classify({ short_title: `Bid Extension: Construction at ${address}` });
    const fromDescription = classify({
      short_title: "Bid Extension: Construction Services",
      additional_description_1: `<p>${text}</p>`,
    });
    const office = classify({
      short_title: "Bid Extension: Professional Services",
      additional_description_1: `<p>The agency office is at ${address}.</p>`,
    });
    for (const result of [fromTitle, fromDescription, office]) {
      assert.equal(result.basis, "unspecified", address);
      assert.deepEqual(result.service_boroughs, [], address);
      assert.equal(result.is_citywide, false, address);
    }
  });
}

test("a bid-drop address that names a borough is stripped before named-borough detection", () => {
  const result = classify({
    short_title: "Bid Extension: Requirements Contract for Monitoring",
    additional_description_1: "<p>Bidders may hand deliver bid packages to NYC DOE at 65 Court Street, Brooklyn, NY 11201, Rm 1201 to drop off your bid.</p>",
  });
  assert.equal(result.basis, "unspecified");
  assert.deepEqual(result.service_boroughs, []);
});

test("a bare unlisted agency or vendor-like field never assigns a borough", () => {
  const result = buildBidderGeography({
    notice: {
      request_id: "20260101002",
      agency_name: "Department of Example",
      short_title: "Office supplies",
      vendor_address: "100 Main Street, Brooklyn, NY 11201",
    },
  });
  assert.deepEqual(result, {
    service_boroughs: [],
    is_citywide: false,
    basis: "unspecified",
    evidence: "",
  });
});

/* ---- agency and code rules ----------------------------------------------------------------- */

const DDC_PREFIX_CASES = [
  ["HWX", "Bronx"],
  ["HWK", "Brooklyn"],
  ["HWM", "Manhattan"],
  ["HWQ", "Queens"],
  ["HWR", "Staten Island"],
  ["SEX", "Bronx"],
  ["SEK", "Brooklyn"],
  ["SEM", "Manhattan"],
  ["SEQ", "Queens"],
  ["SER", "Staten Island"],
];

for (const [prefix, borough] of DDC_PREFIX_CASES) {
  test(`DDC project prefix ${prefix} maps deterministically to ${borough}`, () => {
    const result = classify({
      agency_name: "Design and Construction",
      short_title: `${prefix}427K - Emergency structure repairs`,
    });
    assert.equal(result.basis, "agency_or_code");
    assert.deepEqual(result.service_boroughs, [borough]);
    assert.match(result.evidence, new RegExp(`^DDC prefix ${prefix}`));
  });
}

test("DDC codes outside the named prefixes and bare emergency work stay unspecified", () => {
  for (const short_title of [
    "HWCB27KR: Replacement of concrete curbs and sidewalk restoration",
    "SE-885 - Trunk Sewer & Outfall",
    "Emergency Sewer Work",
  ]) {
    const result = classify({ agency_name: "Design and Construction", short_title });
    assert.equal(result.basis, "unspecified", short_title);
    assert.deepEqual(result.service_boroughs, [], short_title);
  }
});

const PARKS_PREFIX_CASES = [
  ["B", "Brooklyn"],
  ["M", "Manhattan"],
  ["Q", "Queens"],
  ["X", "Bronx"],
  ["R", "Staten Island"],
];

for (const [prefix, borough] of PARKS_PREFIX_CASES) {
  test(`Parks project prefix ${prefix} maps deterministically to ${borough}`, () => {
    const result = classify({
      agency_name: "Parks and Recreation",
      short_title: "Playground reconstruction",
      pin: `${prefix}149-EX-2026`,
    });
    assert.equal(result.basis, "agency_or_code");
    assert.deepEqual(result.service_boroughs, [borough]);
    assert.match(result.evidence, new RegExp(`^Parks prefix ${prefix}`));
  });
}

test("a numeric Parks pin without a borough prefix does not invent a borough", () => {
  const result = classify({
    agency_name: "Parks and Recreation",
    short_title: "Reconstruction of two comfort stations",
    pin: "84616B0117",
  });
  assert.equal(result.basis, "unspecified");
  assert.deepEqual(result.service_boroughs, []);
});

const SINGLE_BOROUGH_AGENCIES = [
  ["Brooklyn Bridge Park", "Brooklyn"],
  ["Brooklyn Navy Yard Development Corp.", "Brooklyn"],
  ["District Attorney - New York County", "Manhattan"],
  ["Trust for Governors Island", "Manhattan"],
];

for (const [agency_name, borough] of SINGLE_BOROUGH_AGENCIES) {
  test(`single-borough agency ${agency_name} maps to ${borough}`, () => {
    const result = classify({
      agency_name,
      short_title: "Professional services",
    });
    assert.equal(result.basis, "agency_or_code");
    assert.deepEqual(result.service_boroughs, [borough]);
    assert.match(result.evidence, /^Agency: /);
  });
}

/* ---- facility gazetteer -------------------------------------------------------------------- */

const FACILITY_CASES = [
  ["SBH-02201602-Power and Cooling Upgrade", "NYC Health + Hospitals", ["Brooklyn"], "South Brooklyn Health"],
  ["NCB OTxHU Main Construction", "NYC Health + Hospitals", ["Bronx"], "North Central Bronx Hospital"],
  ["Elmhurst Hospital Entryway Renovation", "NYC Health + Hospitals", ["Queens"], "Elmhurst Hospital"],
  ["Reconstruction of Paerdegat Pumping Station", "Environmental Protection", ["Brooklyn"], "Paerdegat Pumping Station"],
  ["Hunter College West Building Lower Roofs Replacement", "City University", ["Manhattan"], "Hunter College"],
  ["Queensboro Bridge Ramps Transfer of Development Rights", "Economic Development Corporation", ["Manhattan", "Queens"], "Queensboro Bridge"],
  ["Structural improvements to the North River WRRF", "Environmental Protection", ["Manhattan"], "North River WRRF"],
  ["Gowanus Canal CSO Facilities Construction", "Environmental Protection", ["Brooklyn"], "Gowanus"],
];

for (const [short_title, agency_name, boroughs, label] of FACILITY_CASES) {
  test(`facility gazetteer: ${label}`, () => {
    const result = classify({ short_title, agency_name });
    assert.equal(result.basis, "facility_gazetteer");
    assert.deepEqual(result.service_boroughs, boroughs);
    assert.match(result.evidence, new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });
}

test("non-NYC dams and chambers stay unspecified rather than being guessed", () => {
  for (const short_title of [
    "82627B0020-BEDC-CAT-475 High Level Outlet Install Gilboa Dam and Crest Gate Removal",
    "Construction Management Services for the Rehabilitation of the Wallkill Blow-off Chamber",
  ]) {
    const result = classify({ short_title, agency_name: "Environmental Protection" });
    assert.equal(result.basis, "unspecified", short_title);
    assert.deepEqual(result.service_boroughs, [], short_title);
  }
});

/* ---- citywide scope ------------------------------------------------------------------------ */

test("explicit citywide cues publish all five boroughs and is_citywide", () => {
  for (const short_title of [
    "Petroleum Storage Tank Sumps, Citywide",
    "SMD_MATERIAL JANITORIAL CLEANING PRODUCTS, FIVE BOROUGHS OF NEW YORK CITY",
    "Repairs at all boroughs",
    "Green infrastructure at various locations",
    "When & Where Structural and Miscellaneous Repairs",
  ]) {
    const result = classify({ short_title });
    assert.equal(result.basis, "citywide_scope", short_title);
    assert.equal(result.is_citywide, true, short_title);
    assert.deepEqual(result.service_boroughs, [
      "Manhattan",
      "Bronx",
      "Brooklyn",
      "Queens",
      "Staten Island",
    ]);
  }
});

test("When & Where with a borough list stays named_borough and not citywide", () => {
  const result = classify({ short_title: "When & Where Structural Repairs - Manhattan and Queens" });
  assert.equal(result.basis, "named_borough");
  assert.equal(result.is_citywide, false);
  assert.deepEqual(result.service_boroughs, ["Manhattan", "Queens"]);
});

test("a citywide prequalified list code is an auditable citywide scope", () => {
  const result = classify({
    agency_name: "Parks and Recreation",
    short_title: "Site Work Construction PQL",
    pin: "PQL000154",
  });
  assert.equal(result.basis, "citywide_scope");
  assert.equal(result.is_citywide, true);
  assert.match(result.evidence, /PQL000154/);
});

/* ---- attachment and coverage --------------------------------------------------------------- */

test("attachment publishes per-notice geography and coverage counts by basis", () => {
  const notices = [
    plainNotice({ request_id: "20260101010", short_title: "Dialysis Space Construction - Queens" }),
    plainNotice({ request_id: "20260101011" }),
  ];
  const attached = attachOpenNoticeBidderGeography(notices, { textRows: null, asOf: AS_OF });
  assert.equal(attached.coverage.schema, OPEN_NOTICE_BIDDER_GEOGRAPHY_COVERAGE_SCHEMA);
  assert.equal(attached.coverage.rule_version, OPEN_NOTICE_BIDDER_GEOGRAPHY_RULE_VERSION);
  assert.equal(attached.coverage.open_notices, 2);
  assert.equal(attached.coverage.available, 1);
  assert.equal(attached.coverage.missing, 1);
  assert.deepEqual(Object.keys(attached.coverage.by_basis), [...BIDDER_GEOGRAPHY_BASES]);
  assert.equal(attached.coverage.by_basis.named_borough, 1);
  assert.equal(attached.coverage.by_basis.unspecified, 1);
  assert.equal(Object.values(attached.coverage.by_basis).reduce((sum, value) => sum + value, 0), 2);
  assert.equal(attached.notices[0].bidder_geography.basis, "named_borough");
  assert.equal(attached.notices[1].bidder_geography.basis, "unspecified");
});

/* ---- real fixture snapshots (captured, not live) ------------------------------------------- */

test("real full-text fixture: coverage lifts past 40% and strict work_sites stay 100% BBL-pure", () => {
  const geocode = createCommittedAddressGeocoder({
    root: ROOT,
    addressDir: resolveGeographyRelDir(ROOT, "address-index"),
    parcelDir: resolveGeographyRelDir(ROOT, "parcel-geography"),
  });
  const layerData = loadFullBoundaryLayers();
  const notices = WORK_SITE_FIXTURE.rows.map((row) => ({
    request_id: row.request_id,
    agency_name: row.agency_name,
    short_title: row.short_title,
    coverage: { category: { state: "missing", reason: "no_pin" } },
  }));
  const workSite = attachOpenNoticeWorkSites(notices, {
    textRows: WORK_SITE_FIXTURE.rows,
    asOf: AS_OF,
    geocode,
    layerData,
    resolverSources: workSiteResolverSources({ geocode, layerData }),
  });
  const attached = attachOpenNoticeBidderGeography(workSite.notices, {
    textRows: WORK_SITE_FIXTURE.rows,
    asOf: AS_OF,
  });
  assert.equal(workSite.coverage.source, OPEN_NOTICE_WORK_SITE_SOURCE);
  assert.equal(attached.coverage.available / attached.coverage.open_notices >= 0.4, true);
  assert.equal(attached.coverage.available, 16);
  assert.equal(attached.coverage.open_notices, 18);
  assert.equal(attached.coverage.by_basis.exact_site, 9);

  const boroughByBblDigit = {
    1: "Manhattan",
    2: "Bronx",
    3: "Brooklyn",
    4: "Queens",
    5: "Staten Island",
  };
  let published = 0;
  for (const notice of attached.notices) {
    for (const site of notice.work_sites) {
      assert.match(site.bbl, /^\d{10}$/);
      assert.equal(boroughByBblDigit[site.bbl[0]], site.borough);
      assert.ok(site.community_district?.id);
      assert.equal(site.located_by, "point_containment");
      published += 1;
    }
  }
  assert.equal(published, workSite.coverage.sites_published);

  for (const caseName of ["bid_drop_only_doe", "pickup_only_ddc"]) {
    const id = Object.entries(WORK_SITE_FIXTURE.cases).find(([, value]) => value === caseName)[0];
    const notice = attached.notices.find((row) => row.request_id === id);
    assert.equal(notice.bidder_geography.basis, "unspecified", caseName);
    assert.deepEqual(notice.bidder_geography.service_boroughs, [], caseName);
  }
});

test("batch fixture snapshot publishes bidder_geography_coverage beside work_site_coverage above 40%", async () => {
  const built = await buildAll({ fixture: true, now: NOW, moneyOpenSolicitationsOnly: true });
  const snap = built.money_open_solicitations;
  const coverage = snap.bidder_geography_coverage;
  assert.equal(coverage.schema, OPEN_NOTICE_BIDDER_GEOGRAPHY_COVERAGE_SCHEMA);
  assert.equal(coverage.state, "measured");
  assert.equal(coverage.open_notices, 194);
  assert.equal(coverage.available + coverage.missing, coverage.open_notices);
  assert.deepEqual(Object.keys(coverage.by_basis), [...BIDDER_GEOGRAPHY_PRECEDENCE]);
  assert.equal(Object.values(coverage.by_basis).reduce((sum, value) => sum + value, 0), coverage.open_notices);
  assert.equal(coverage.available / coverage.open_notices >= 0.4, true, `${coverage.available}/${coverage.open_notices}`);
  assert.equal(snap.work_site_coverage.available, 6);
  assert.equal(snap.work_site_coverage.by_reason.address_not_resolved, 1);

  for (const notice of snap.notices) {
    // Only a bid-packet work site adds its PDF page reference.
    assert.deepEqual(Object.keys(notice.bidder_geography), [
      "service_boroughs",
      "is_citywide",
      "basis",
      "evidence",
      ...(notice.bidder_geography.basis === "packet_pdf_site" ? ["source_ref"] : []),
    ]);
    assert.ok(BIDDER_GEOGRAPHY_BASES.includes(notice.bidder_geography.basis));
    assert.ok(notice.bidder_geography.evidence.length <= 180);
    for (const borough of notice.bidder_geography.service_boroughs) {
      assert.ok(BIDDER_GEOGRAPHY_BOROUGHS.includes(borough));
    }
  }

  const hqNotice = snap.notices.find((row) => row.request_id === "20260421016");
  assert.match(hqNotice.short_title, /1 Centre Street/);
  assert.equal(hqNotice.bidder_geography.basis, "unspecified");
  assert.deepEqual(hqNotice.bidder_geography.service_boroughs, []);
  assert.equal(JSON.stringify(snap).includes("/Users/"), false);
  assert.equal(JSON.stringify(snap).includes("/home/"), false);
});

/* ---- missing PAD / MapPLUTO fails loudly --------------------------------------------------- */

test("a missing PAD manifest fails loudly instead of resolving an empty snapshot", () => {
  withTempDirSync("missing-pad-and-pluto", (root) => {
    assert.throws(
      () => createCommittedAddressGeocoder({ root, useFixtureFallback: true }),
      (error) => {
        assert.equal(error.code, "ENOENT");
        assert.equal(error.reason, "address_index_unavailable");
        assert.match(error.path, /address-index[\\/]manifest\.json$/);
        assert.equal(sanitizePublicFailure(error), "address_index_unavailable");
        return true;
      },
    );
    assert.throws(
      () => createCommittedAddressGeocoder({ root, useFixtureFallback: false }),
      (error) => sanitizePublicFailure(error) === "address_index_unavailable",
    );
  });
});

test("an unavailable geocoder input carries an explicit reason and resolver record", async () => {
  const input = openNoticeWorkSiteInput({
    textRows: [{ request_id: "20260101020", additional_description_1: "<p>Work at 100 Main Street.</p>" }],
    observedAt: NOW.toISOString(),
    geoFailure: "address_index_unavailable",
  });
  assert.equal(input.geocodeUnavailableReason, "address_index_unavailable");
  assert.deepEqual(input.resolverSources, { state: "unavailable", reason: "address_index_unavailable" });
  assert.deepEqual(input.geocode("100 Main Street"), {
    status: "unknown",
    reason: "address_index_unavailable",
  });
  const built = await buildAll({
    fixture: true,
    now: NOW,
    moneyOpenSolicitationsOnly: true,
    log: () => {},
    createGeocoder: () => { throw Object.assign(new Error("missing"), { code: "ENOENT", path: "/srv/cityscroll/address-index/manifest.json" }); },
  });
  const coverage = built.money_open_solicitations.work_site_coverage;
  assert.equal(coverage.state, "measured");
  assert.equal(coverage.unavailable_reason, "address_index_unavailable");
  assert.deepEqual(coverage.resolver, { state: "unavailable", reason: "address_index_unavailable" });
});
