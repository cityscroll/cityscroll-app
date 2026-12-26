import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadPropertyPage, parsePropertyQuery } from "../site/property_capability_page.mjs";

import { renderComposedObjectDocument } from "../site/composed_object_documents.mjs";
import edgeWorker from "../site/pages_edge.mjs";
import {
  bblFromParts,
  buildParcelOpenDataSections,
  buildParcelSpineView,
  buildParcelUniverse,
  countPopulatedSections,
  normalizeSpineBbl,
  parcelSpinePopulationFailures,
  parcelSpineShardId,
  parcelSpineShardPath,
  PARCEL_OPEN_DATA_SECTION_ORDER,
  PARCEL_SPINE_MANIFEST_SCHEMA,
  PARCEL_SPINE_POPULATION_FLOORS,
  PARCEL_SPINE_SOURCES,
  resolveParcelSpineRecord,
  shardParcelSpineRecords,
  summarizeParcelSpinePopulation,
} from "../site/parcel_open_data_spines.mjs";
import {
  activeZapBblsByProject,
  ACRIS_DOCUMENT_SCAN,
  bblsShortedByFullPage,
  checkMaterialization,
  collectAcrisDocumentIds,
  expandCrossDomain,
  fetchAcris,
  isoDay,
  recentBsaBbls,
  sampleUniverse,
  sliceAcrisDeeds,
  sliceSpineRows,
  SPINE_FETCH_CONFIG,
  spineWhereClause,
} from "../tools/build_parcel_open_data_spines.mjs";

// Fixture, not live data: one synthetic lot with rows in every spine.
const FIXTURE_DAY = "2026-12-01T00:00:00.000Z";
const slice = (rows, rowCount = rows.length) => ({ status: rows.length ? "observed" : "not_observed", row_count: rowCount, rows });

function fixtureRecord(bbl, { populated = true } = {}) {
  return {
    bbl,
    parcel_ref: `bbl:${bbl}`,
    memberships: ["zap_active"],
    biography: {
      governance: null,
      sections: {
        land: {
          status: "observed",
          items: [{ id: "2099X0001", subject_ref: "project:2099X0001", label: "Fixture rezoning", date: "2026-01-05", href: "#land/2099X0001" }],
        },
        property: { status: "not_observed", items: [] },
      },
    },
    spines: {
      pluto: slice(populated ? [{ id: bbl, label: "1 FIXTURE STREET", detail: "Owner of record: FIXTURE OWNER LLC · Building class A1", date_basis: "PLUTO version 26v3" }] : []),
      dob_now_permits: slice(populated ? [{ id: "X001-S1-PL", label: "Plumbing permit", date: "2026-05-01", detail: "Permit Issued" }] : []),
      dob_bis_permits: slice([]),
      dob_violations: slice(populated ? [{ id: "24174", label: "V-DOB VIOLATION - ACTIVE", date: "2024-02-02", detail: "Violation 1391F/03" }] : [], populated ? 31 : 0),
      hpd_registrations: slice([]),
      hpd_violations: slice([]),
      acris_legals: slice(populated ? [{ id: "2026110300897001", label: "Deed", date: "2026-11-10", detail: "Document 2026110300897001" }] : []),
      acris_master: slice([]),
      bsa_applications: { status: "not_joined", row_count: null, rows: [] },
    },
  };
}

function fixtureReceipts(overrides = {}) {
  return Object.fromEntries(Object.entries(PARCEL_SPINE_SOURCES).map(([id, source]) => [id, {
    ...source,
    status: "joined",
    observed_at: FIXTURE_DAY,
    eligible: 2600,
    linked: 1300,
    ...(overrides[id] || {}),
  }]));
}

test("shard resolution accepts only an exact ten-digit BBL in its own shard", () => {
  assert.equal(normalizeSpineBbl("1000730008.00000000"), "1000730008");
  assert.equal(normalizeSpineBbl("1-00073-0008"), null);
  assert.equal(normalizeSpineBbl("6000730008"), null);
  assert.equal(bblFromParts("MANHATTAN", "00073", "00008"), "1000730008");
  assert.equal(bblFromParts("3", "3031", "15"), "3030310015");
  assert.equal(bblFromParts("1", "73", ""), null);
  assert.equal(bblFromParts("Midtown", "73", "8"), null);
  assert.equal(bblFromParts("1", "73", "12345"), null);
  assert.equal(parcelSpineShardId("1000730008"), "100");
  assert.equal(parcelSpineShardPath("3030310015"), "/data/parcel-spines/shards/303.json");
  assert.equal(parcelSpineShardPath("West 125th Street"), null);

  const record = fixtureRecord("1000730008");
  const shards = shardParcelSpineRecords([fixtureRecord("3030310015"), record], { generatedAt: FIXTURE_DAY });
  assert.deepEqual([...shards.keys()], ["100", "303"]);
  const shard = shards.get("100");
  assert.equal(resolveParcelSpineRecord(shard, "1000730008"), record);
  assert.equal(resolveParcelSpineRecord(shard, "1000730009"), null, "a neighbouring lot never resolves");
  assert.equal(resolveParcelSpineRecord(shards.get("303"), "1000730008"), null, "wrong shard is a miss");
  assert.equal(resolveParcelSpineRecord({ ...shard, schema: "other" }, "1000730008"), null);
  assert.equal(resolveParcelSpineRecord({ ...shard, method: "address_similarity" }, "1000730008"), null);
  assert.equal(resolveParcelSpineRecord({ ...shard, records: { "1000730008": { ...record, bbl: "1000730009" } } }, "1000730008"), null);
  assert.equal(resolveParcelSpineRecord({ ...shard, records: { "1000730008": { ...record, parcel_ref: "bbl:1000730009" } } }, "1000730008"), null);
  assert.equal(JSON.stringify([...shardParcelSpineRecords([record, fixtureRecord("3030310015")], { generatedAt: FIXTURE_DAY })]), JSON.stringify([...shards]), "shard output is order-independent");
});

test("sections carry provenance receipts and never read a missing spine as zero", () => {
  const sections = buildParcelOpenDataSections(fixtureRecord("1000730008"), fixtureReceipts({ bsa_applications: { status: "not_joined", observed_at: null, eligible: null, linked: null } }));
  assert.deepEqual(Object.keys(sections), [...PARCEL_OPEN_DATA_SECTION_ORDER]);
  assert.deepEqual(Object.keys(sections), ["pluto", "dob_permits", "dob_violations", "hpd", "acris", "bsa"]);

  const pluto = sections.pluto;
  assert.equal(pluto.status, "observed");
  assert.equal(pluto.items[0].method, "exact_bbl_v1");
  assert.equal(pluto.items[0].source_record_id, "64uk-42ks:1000730008");
  assert.equal(pluto.provenance[0].dataset_id, "64uk-42ks");
  assert.equal(pluto.provenance[0].landing_page, "https://data.cityofnewyork.us/d/64uk-42ks");
  assert.equal(pluto.provenance[0].observed_at, FIXTURE_DAY);
  assert.equal(pluto.coverage.rate, 0.5);

  assert.equal(sections.dob_violations.row_count, 31);
  assert.equal(sections.dob_violations.truncated, true);
  assert.equal(sections.hpd.status, "not_observed", "a joined source with no rows is an observed absence");
  assert.equal(sections.bsa.status, "not_joined");
  assert.equal(sections.bsa.row_count, null);
  assert.match(sections.bsa.note, /not joined/);
  assert.deepEqual(sections.acris.provenance.map((entry) => entry.dataset_id), ["8h5j-fqxa", "bnx9-e6tj"]);

  const unreceipted = buildParcelOpenDataSections({ bbl: "1000730008", spines: {} }, null);
  for (const section of Object.values(unreceipted)) assert.equal(section.status, "not_joined");
});

test("population floors are counts over the materialized set", () => {
  assert.deepEqual({ ...PARCEL_SPINE_POPULATION_FLOORS }, { universe_min: 2500, median_populated_sections_min: 3 });
  const receipts = fixtureReceipts();
  const records = Array.from({ length: 2600 }, (_, index) => fixtureRecord(`1${String(10000 + index).padStart(5, "0")}0001`, { populated: index % 4 !== 0 }));
  const population = summarizeParcelSpinePopulation(records, { receipts });
  assert.equal(population.parcel_count, 2600);
  assert.equal(population.median_populated_sections, 5);
  assert.equal(population.membership_counts.zap_active, 2600);
  assert.equal(population.section_linked_counts.pluto, 1950);
  assert.deepEqual(parcelSpinePopulationFailures(population), []);

  const small = summarizeParcelSpinePopulation(records.slice(0, 320).map((record) => fixtureRecord(record.bbl, { populated: false })), { receipts });
  assert.equal(small.median_populated_sections, 1);
  const failures = parcelSpinePopulationFailures(small);
  assert.equal(failures.length, 2);
  assert.match(failures[0], /320 is below the floor of 2500/);
  assert.match(failures[1], /below the floor of 3/);
  assert.equal(parcelSpinePopulationFailures(null).length, 2);
});

test("the parcel universe is a union of exact civic BBLs with typed memberships", () => {
  const universe = buildParcelUniverse({
    dispositionBbls: ["1000730008", "bad"],
    zapActiveBbls: ["3030310015", "1000730008", "30303100"],
    ll48Bbls: ["4000010001"],
    bsaBbls: ["5072060165", "4000010001", "5072060165.0"],
  });
  assert.deepEqual([...universe.keys()], ["1000730008", "3030310015", "4000010001", "5072060165"]);
  assert.deepEqual(universe.get("1000730008"), ["property_disposition", "zap_active"]);
  assert.deepEqual(universe.get("4000010001"), ["ll48", "bsa"]);
  assert.equal(sampleUniverse(universe, 2).size, 2);
  assert.deepEqual([...sampleUniverse(universe, 2).keys()], ["1000730008", "4000010001"]);
  assert.equal(sampleUniverse(universe, 0), universe);

  const active = activeZapBblsByProject(
    { projects: [{ project_id: "P1", public_status: "Filed" }, { project_id: "P2", public_status: "Completed" }, { project_id: "P3", public_status: "Noticed" }] },
    { rows: [{ project_id: "P1", bbls: ["3030310015", "3030310015", "x"] }, { project_id: "P2", bbls: ["1000730008"] }] },
  );
  assert.deepEqual([...active.keys()], ["P1"]);
  assert.deepEqual(active.get("P1").bbls, ["3030310015"]);
  assert.deepEqual(recentBsaBbls([
    { bbl: "5072060165", filed: "2026-06-22T00:00:00.000" },
    { bbl: "4000010001", filed: "2025-01-02T00:00:00.000" },
    { bbl: "1000730008", filed: "2019-01-02T00:00:00.000" },
    { bbl: "nope", filed: "2026-01-02T00:00:00.000" },
  ]), ["4000010001", "5072060165"]);

  const expanded = expandCrossDomain({ provenance: { methods: ["exact_bbl_v1"] }, by_bbl: { "1000730008": { bbl: "1000730008", kept: true } } }, universe, {
    activeZap: new Map([["P1", { project: { project_id: "P1", project_name: "Fixture rezoning", public_status: "Filed" }, bbls: ["3030310015"] }]]),
    ll48ByBbl: new Map([["4000010001", { parcel_name: "FIXTURE LOT", agency: "DCAS", potential_urban_ag: "Not Suitable" }]]),
    observedDay: "2026-12-01",
  });
  assert.equal(expanded.by_bbl["1000730008"].kept, true, "existing disposition buckets are preserved, not rebuilt");
  assert.equal(expanded.by_bbl["3030310015"].land_projects[0].project_id, "P1");
  assert.equal(expanded.by_bbl["4000010001"].ll48.items[0].bbl, "4000010001");
  assert.deepEqual(expanded.by_bbl["5072060165"].land_projects, []);

  const overlap = buildParcelUniverse({
    dispositionBbls: ["1000730008"],
    zapActiveBbls: ["1000730008"],
    ll48Bbls: ["1000730008"],
    bsaBbls: [],
  });
  const retained = expandCrossDomain({
    provenance: { methods: ["exact_bbl_v1"] },
    by_bbl: {
      "1000730008": {
        bbl: "1000730008",
        parcel_ref: "bbl:1000730008",
        kept: true,
        property_notices: [{ request_id: "N1" }],
        land_projects: [],
        ll48: { items: [] },
      },
    },
    demos: {
      "1000730008": {
        ok: true,
        bbl: "1000730008",
        parcel_ref: "bbl:1000730008",
        property: { notices: [{ request_id: "N1" }] },
        land: { projects: [] },
        ll48: { items: [] },
      },
    },
  }, overlap, {
    activeZap: new Map([["P9", { project: { project_id: "P9", project_name: "Overlap rezoning", public_status: "Filed" }, bbls: ["1000730008"] }]]),
    ll48ByBbl: new Map([["1000730008", { parcel_name: "OVERLAP LOT", agency: "DCAS", potential_urban_ag: "Suitable" }]]),
    observedDay: "2026-12-16",
  });
  assert.equal(retained.by_bbl["1000730008"].kept, true);
  assert.equal(retained.by_bbl["1000730008"].property_notices[0].request_id, "N1");
  assert.equal(retained.by_bbl["1000730008"].land_projects[0].project_id, "P9");
  assert.equal(retained.by_bbl["1000730008"].ll48.items[0].bbl, "1000730008");
  assert.equal(retained.demos["1000730008"].property.notices[0].request_id, "N1");
  assert.equal(retained.demos["1000730008"].land.projects[0].project_id, "P9");
  assert.equal(retained.demos["1000730008"].ll48.items[0].parcel_name, "OVERLAP LOT");
});

test("producer joins publisher rows by exact key and keeps a bounded recent slice", () => {
  assert.equal(isoDay("2026-11-10T00:00:00.000"), "2026-11-10");
  assert.equal(isoDay("06/17/2020"), "2020-06-17");
  assert.equal(isoDay("20080128"), "2008-01-28");
  assert.equal(isoDay("0"), null);
  assert.equal(isoDay("13/45/2020"), null);

  assert.equal(spineWhereClause(SPINE_FETCH_CONFIG.hpd_violations.key, ["1015380021"]), "bbl in('1015380021')");
  assert.equal(spineWhereClause(SPINE_FETCH_CONFIG.pluto.key, ["1015380021", "1000730008"]), "bbl in(1015380021,1000730008)");
  assert.equal(
    spineWhereClause(SPINE_FETCH_CONFIG.dob_bis_permits.key, ["1000730008"]),
    "(borough='MANHATTAN' AND block='00073' AND lot='00008')",
  );
  assert.equal(
    spineWhereClause(SPINE_FETCH_CONFIG.hpd_registrations.key, ["3030310015"]),
    "(boroid='3' AND block='3031' AND lot='15')",
  );

  const rows = Array.from({ length: 12 }, (_, index) => ({
    boro: "1", block: "00073", lot: "00008", isn_dob_bis_viol: String(100 + index), issue_date: `200801${String(index + 10)}`, violation_category: "V-DOB VIOLATION - ACTIVE",
  }));
  rows.push({ boro: "1", block: "00073", lot: "00009", isn_dob_bis_viol: "999", issue_date: "20260101" });
  rows.push({ boro: "1", block: "00073", lot: "00008", isn_dob_bis_viol: "111", issue_date: "20080121" });
  const sliced = sliceSpineRows(SPINE_FETCH_CONFIG.dob_violations, rows, ["1000730008", "1000730010"]);
  assert.equal(sliced.get("1000730008").row_count, 12);
  assert.equal(sliced.get("1000730008").rows.length, 8);
  assert.equal(sliced.get("1000730008").rows[0].date, "2008-01-21");
  assert.ok(!sliced.get("1000730008").rows.some((row) => row.id === "999"), "a neighbouring lot's row is dropped");
  assert.deepEqual(sliced.get("1000730010"), { status: "not_observed", row_count: 0, rows: [] });
  assert.equal(sliceSpineRows(SPINE_FETCH_CONFIG.dob_violations, rows, ["1000730008"], new Map([["1000730008", 60000]])).get("1000730008").row_count, 60000);

  const deeds = sliceAcrisDeeds(new Map([["1000730008", ["D2", "D1", "M1"]], ["1000730010", ["M1"]]]), [
    { document_id: "D1", doc_type: "DEED", recorded_datetime: "2020-01-02T00:00:00.000", document_amt: "1250000" },
    { document_id: "D2", doc_type: "DEED, TS", document_date: "2024-03-04T00:00:00.000", document_amt: "0" },
    { document_id: "M1", doc_type: "MTGE", recorded_datetime: "2025-01-02T00:00:00.000" },
  ]);
  assert.deepEqual(deeds.get("1000730008").rows.map((row) => row.id), ["D2", "D1"]);
  assert.match(deeds.get("1000730008").rows[1].detail, /Recorded amount \$1,250,000/);
  assert.equal(deeds.get("1000730010").status, "not_observed", "a mortgage is not a deed");

  assert.ok(ACRIS_DOCUMENT_SCAN >= 80);
  const scanRows = [
    ...Array.from({ length: 60 }, (_, index) => ({
      borough: "1", block: "74", lot: "20", document_id: `202600000000${String(index).padStart(4, "0")}`,
    })),
    { borough: "1", block: "74", lot: "20", document_id: "1999010100001001" },
    { borough: "1", block: "16", lot: "3", document_id: "2026121600001001" },
  ];
  const kept = collectAcrisDocumentIds(scanRows, ["1000740020", "1000160003"]);
  assert.equal(kept.get("1000740020").length, 61);
  assert.equal(kept.get("1000740020").at(-1), "1999010100001001");
  assert.deepEqual(kept.get("1000160003"), ["2026121600001001"]);
  const scanned = sliceAcrisDeeds(kept, [
    { document_id: "1999010100001001", doc_type: "DEED", document_date: "1999-01-01T00:00:00.000", document_amt: "10" },
    { document_id: "2026121600001001", doc_type: "MTGE", recorded_datetime: "2026-12-16T00:00:00.000" },
  ]);
  assert.deepEqual(scanned.get("1000740020").rows.map((row) => row.id), ["1999010100001001"]);
  assert.equal(scanned.get("1000160003").status, "not_observed");

  const heavyCounts = new Map([["1000160003", 120], ["1003440158", 0]]);
  assert.deepEqual(bblsShortedByFullPage(["1000160003", "1003440158"], heavyCounts, { pageIsFull: true, cap: 120 }), ["1003440158"]);
  assert.deepEqual(bblsShortedByFullPage(["1000160003", "1003440158"], heavyCounts, { pageIsFull: false, cap: 120 }), []);
});

test("a lot that fills the shared ACRIS page does not hide another lot's deed", async () => {
  const heavy = "1000160003";
  const quiet = "1003440158";
  const quietDeed = "2000010100001001";
  const legals = [];
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    const dataset = parsed.pathname.split("/").at(-1).replace(".json", "");
    const where = parsed.searchParams.get("$where") || "";
    if (dataset === "8h5j-fqxa") {
      legals.push(where);
      if (where.includes(" OR ")) {
        return Response.json(Array.from({ length: 4 }, (_, index) => ({
          document_id: `202600000000${String(index).padStart(4, "0")}`,
          borough: "1",
          block: "16",
          lot: "3",
        })));
      }
      return Response.json([{ document_id: quietDeed, borough: "1", block: "344", lot: "158" }]);
    }
    return Response.json([{
      document_id: quietDeed,
      doc_type: "DEED",
      document_date: "2000-01-01T00:00:00.000",
      document_amt: "1",
    }]);
  };
  const slices = await fetchAcris([heavy, quiet], { fetchImpl, documentScan: 4, pageLimit: 4 });
  assert.equal(legals.length, 2, "the lot missing from the full page is read on its own");
  assert.equal(slices.get(quiet).status, "observed");
  assert.equal(slices.get(quiet).rows[0].id, quietDeed);
  assert.equal(slices.get(heavy).status, "not_observed");
});

test("the parcel document renders provenance-stamped spine sections", () => {
  const view = buildParcelSpineView(fixtureRecord("1000730008"), { receipts: fixtureReceipts() });
  assert.equal(view.path, "/parcels/1000730008/");
  assert.equal(countPopulatedSections(view), 5);
  assert.equal(buildParcelSpineView({ ...fixtureRecord("1000730008"), parcel_ref: "bbl:1000730009" }), null);

  const html = renderComposedObjectDocument(view);
  for (const heading of ["Land-use process", "Tax lot facts", "Building permits", "Buildings violations", "Recorded deeds"]) {
    assert.match(html, new RegExp(`<h2[^>]*>${heading}</h2>`), heading);
  }
  assert.doesNotMatch(html, /id="parcel-biography-hpd"/, "empty sections are omitted");
  assert.match(html, /data-parcel-biography-domain="pluto"/);
  assert.match(html, /Owner of record: FIXTURE OWNER LLC/);
  assert.match(html, /data-parcel-spine-provenance="1"/);
  assert.match(html, /Showing the 1 most recent of 31 rows matched by exact BBL\./);
  assert.match(html, /Source checked Dec 1, 2026\./);
  assert.match(html, /href="https:\/\/data\.cityofnewyork\.us\/d\/3h2n-5cm9"/);
  assert.equal(renderComposedObjectDocument(view), html, "rendering is deterministic");
});

test("Pages serves /parcels/<bbl>/ from the shard and falls back to the static document", async () => {
  const bbl = "3030310015";
  const shard = shardParcelSpineRecords([fixtureRecord(bbl)], { generatedAt: FIXTURE_DAY }).get("303");
  const requested = [];
  const env = {
    ASSETS: {
      fetch: async (request) => {
        const { pathname } = new URL(request.url);
        if (pathname.startsWith("/parcels/1000730008")) {
          return new Response("<!doctype html><title>static parcel</title>", { status: 200, headers: { "Content-Type": "text/html" } });
        }
        return new Response(null, { status: 404 });
      },
    },
    DATA_PLANE_FETCH: async (url) => {
      const { pathname, hostname } = new URL(url);
      requested.push({ pathname, hostname });
      if (pathname === "/data/parcel-spines/shards/303.json") return Response.json(shard);
      if (pathname === "/data/parcel-spines/manifest.json") return Response.json({ schema: PARCEL_SPINE_MANIFEST_SCHEMA, receipts: fixtureReceipts() });
      return new Response(null, { status: 404 });
    },
  };

  const res = await edgeWorker.fetch(new Request(`https://cityscroll.org/parcels/${bbl}/`), env);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Tax lot facts/);
  assert.match(html, /data-subject-ref="bbl:3030310015"/);
  assert.match(html, /data-parcel-spine-provenance="1"/);
  assert.ok(requested.every((entry) => entry.pathname.startsWith("/data/")), "only materialized data is read");
  assert.ok(!requested.some((entry) => /cityofnewyork|socrata/.test(entry.hostname)), "no publisher fetch at request time");

  const fallback = await edgeWorker.fetch(new Request("https://cityscroll.org/parcels/1000730008/"), env);
  assert.equal(fallback.status, 200);
  assert.match(await fallback.text(), /static parcel/);

  const missing = await edgeWorker.fetch(new Request("https://cityscroll.org/parcels/3030310016/"), env);
  assert.equal(missing.status, 404, "a lot outside the universe is not minted");
});

test("the materialization check enforces receipts, shard integrity, and floors", () => {
  const dir = mkdtempSync(join(tmpdir(), "parcel-spines-"));
  try {
    assert.deepEqual(checkMaterialization(dir).failures, ["parcel spine manifest is absent"]);
    const records = Array.from({ length: 2500 }, (_, index) => fixtureRecord(`2${String(20000 + index).padStart(5, "0")}0007`));
    const shards = shardParcelSpineRecords(records, { generatedAt: FIXTURE_DAY });
    mkdirSync(join(dir, "shards"));
    for (const [id, doc] of shards) writeFileSync(join(dir, "shards", `${id}.json`), JSON.stringify(doc));
    const manifest = {
      schema: PARCEL_SPINE_MANIFEST_SCHEMA,
      mode: "full",
      shards: [...shards.keys()].map((shard) => ({ shard })),
      receipts: fixtureReceipts(),
    };
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    const ok = checkMaterialization(dir);
    assert.deepEqual(ok.failures, []);
    assert.equal(ok.population.parcel_count, 2500);

    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...manifest, mode: "rehearsal_sample", receipts: fixtureReceipts({ hpd_violations: { status: "not_joined" } }) }));
    const bad = checkMaterialization(dir);
    assert.equal(bad.ok, false);
    assert.ok(bad.failures.includes("hpd_violations is not joined"));
    assert.ok(bad.failures.some((failure) => /rehearsal_sample/.test(failure)));

    writeFileSync(join(dir, "manifest.json"), "<!doctype html><html><title>CityScroll</title></html>\n");
    const shell = checkMaterialization(dir);
    assert.equal(shell.ok, false);
    assert.match(shell.failures.join("\n"), /not JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed source renders unavailable while the other sections still render", () => {
  const record = fixtureRecord("1000730008");
  record.spines.hpd_violations = { status: "unavailable", row_count: null, rows: [] };
  record.spines.hpd_registrations = { status: "unavailable", row_count: null, rows: [] };
  const receipts = fixtureReceipts({
    hpd_violations: { status: "unavailable", observed_at: null, eligible: null, linked: null },
    hpd_registrations: { status: "unavailable", observed_at: null, eligible: null, linked: null },
  });
  const sections = buildParcelOpenDataSections(record, receipts);
  assert.equal(sections.hpd.status, "unavailable");
  assert.equal(sections.hpd.row_count, null);
  assert.equal(sections.pluto.status, "observed");
  assert.equal(sections.dob_permits.status, "observed");
  assert.equal(sections.acris.status, "observed");
  const html = renderComposedObjectDocument(buildParcelSpineView(record, { receipts }));
  assert.match(html, /data-parcel-biography-domain="hpd"/);
  assert.match(html, /data-parcel-section-unavailable="1"/);
  assert.match(html, /Tax lot facts/);
  assert.match(html, /Building permits/);
  assert.match(html, /Recorded deeds/);
  assert.doesNotMatch(html, /Housing registration and violations<\/h2><ul/);
});

test("a BBL in two universes is one shard record", () => {
  const universe = buildParcelUniverse({
    dispositionBbls: ["1000730008"],
    zapActiveBbls: ["1000730008"],
    ll48Bbls: [],
    bsaBbls: [],
  });
  assert.deepEqual(universe.get("1000730008"), ["property_disposition", "zap_active"]);
  const record = fixtureRecord("1000730008");
  record.memberships = universe.get("1000730008");
  const shards = shardParcelSpineRecords([record, fixtureRecord("1000730008")], { generatedAt: FIXTURE_DAY });
  assert.equal(shards.size, 1);
  const stored = shards.get("100").records["1000730008"];
  assert.equal(stored.bbl, "1000730008");
  assert.deepEqual(stored.memberships, ["property_disposition", "zap_active"]);
});

test("parcel spines are published for the whole universe and the directory counts them", async () => {
  const registry = JSON.parse(readFileSync(new URL("../ops/first-class-refresh/r2-data-plane-datasets.json", import.meta.url), "utf8"));
  const dataset = registry.datasets.find((entry) => entry.paths?.includes("site/data/parcel-spines"));
  assert.ok(dataset, "site/data/parcel-spines is an R2 data-plane dataset");
  assert.equal(dataset.git_commit, false);
  assert.ok(dataset.owner_files.includes("tools/build_parcel_open_data_spines.mjs"));
  assert.ok(dataset.owner_files.includes("ops/dagster/cityscroll_dagster/assets.py"));
  assert.ok(dataset.owner_files.includes("ops/dagster/tests/test_procurement_producer.py"));
  assert.ok(dataset.served_reader_files.includes("site/parcel_open_data_spines.mjs"));
  assert.ok(dataset.served_reader_files.includes("site/property_capability_page.mjs"));
  const contracts = JSON.parse(readFileSync(new URL("../site/data/source_contracts.json", import.meta.url), "utf8"));
  const artifact = contracts.first_class_artifacts.find((entry) => entry.public_artifact_path === "site/data/parcel-spines/manifest.json");
  assert.ok(artifact, "the warehouse refresh schedule builds the parcel spine manifest");
  assert.equal(artifact.hosted_refresh_required, false);
  assert.deepEqual(artifact.builder_command, ["node", "tools/build_parcel_open_data_spines.mjs", "--from-live"]);
  assert.equal(PARCEL_SPINE_POPULATION_FLOORS.universe_min, 2500);
  assert.equal(PARCEL_SPINE_POPULATION_FLOORS.median_populated_sections_min, 3);

  const bbls = Array.from({ length: 2500 }, (_, index) => `4${String(index + 1).padStart(5, "0")}0001`);
  const assets = {
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/data/parcel-spines/manifest.json") {
        return Response.json({ schema: PARCEL_SPINE_MANIFEST_SCHEMA, bbls });
      }
      return new Response(null, { status: 404 });
    },
  };
  const { result } = await loadPropertyPage(parsePropertyQuery(new URLSearchParams("")), {
    readAsset: (path) => assets.fetch(new Request(`https://cityscroll.org${path}`)),
  });
  assert.ok(result.total_matches >= 2500, `directory total_matches ${result.total_matches} is below 2500`);
  assert.ok(result.results.some((row) => row.id === bbls[0]));
  assert.ok(result.results.every((row) => row.kind === "parcel" || row.kind === "notice"));
});
