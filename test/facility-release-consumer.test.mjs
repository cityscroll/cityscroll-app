import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  FACILITY_SEARCH_PRODUCER_URL,
  buildFacilitySearchConsumerBytes,
  buildFacilitySearchProjection,
  facilityLookupsForQuery,
  facilityBriefHref,
  normalizeFacilityLookupQuery,
} from "../capabilities/facility_search.mjs";
import { buildFacilitySearchArtifact } from "../tools/build_facility_search_consumer.mjs";
import { hydrateFacilityHistoryRelease } from "../tools/hydrate_facility_history_release.mjs";

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
  }
  return value;
}

function sealedRelease(overrides = {}) {
  const release = {
    schema: "cityscroll.facility_history.v1",
    build_commit: "c82dff6115898a1b163ab7362c9aeb229160a6d0",
    group: "facility_history",
    member: "facility-history-lookup",
    served_path: "data/facility_history_lookup.json",
    release: {
      id: "facility-history-lookup-2026-12-20",
      vintage: "2026-12-20",
      generated_at: "2026-12-20T12:00:00.000Z",
      verified: true,
      fixture: false,
      channel: "candidate",
    },
    statements: [],
    sites: [
      { site_code: "KBVC", bbl: "3024510008", namespace: "doe_site_id", address: "384 South 4th Street" },
      { site_code: "KBME", namespace: "doe_site_id", address: "243 South 2 Street" },
    ],
    subjects: [
      {
        id: "nyc-doe-site:KBVC", kind: "site", namespace: "nyc-doe-site", source_id: "KBVC",
        label: "Nuestros Ninos DCC I (KBVC)",
        names: ["Nuestros Ninos DCC I", "Nuestros Niños DCC I", "Nuestros Ninos", "Nuestros Niños"],
        addresses: ["384 South 4th Street", "384 South 4 Street"],
        codes: ["KBVC"], bbls: ["3024510008"],
      },
      {
        id: "nyc-doe-site:KBME", kind: "site", namespace: "nyc-doe-site", source_id: "KBME",
        label: "Nuestros Ninos DCC II (KBME)",
        names: ["Nuestros Ninos DCC II", "Nuestros Niños DCC II", "Nuestros Ninos", "Nuestros Niños"],
        addresses: ["243 South 2 Street"], codes: ["KBME"], bbls: [],
      },
    ],
    observations: [],
    edges: [],
    comparisons: [],
    records: [
      {
        record_id: "doe-directory-kbvc", role: "site", label: "Nuestros Ninos DCC I (KBVC)",
        keys: [{ namespace: "doe_site_id", value: "KBVC" }, { namespace: "address", value: "384 South 4th Street" }],
        effective_interval: { start: null, end: null }, source_url: "https://www.schools.nyc.gov/schools/KBVC",
        page: null, observed_date: "2026-12-20",
      },
      {
        record_id: "doe-directory-kbme", role: "site", label: "Nuestros Ninos DCC II (KBME)",
        keys: [{ namespace: "doe_site_id", value: "KBME" }, { namespace: "address", value: "243 South 2 Street" }],
        effective_interval: { start: null, end: null }, source_url: "https://www.schools.nyc.gov/schools/KBME",
        page: null, observed_date: "2026-12-20",
      },
      {
        record_id: "cpc-c160133-pqk", role: "proposed_lease",
        keys: [
          { namespace: "cpc_key", value: "C 160133 PQK" },
          { namespace: "address", value: "384 South 4th Street" },
          { namespace: "bbl", value: "3024510008" },
        ],
        effective_interval: { start: "2016-10-19", end: "2016-10-19" },
        source_url: "https://www.nyc.gov/assets/planning/download/pdf/about/cpc/160133.pdf",
        page: 1, observed_date: "2016-10-19", public_date: "2016-10-19",
      },
    ],
    ...overrides,
  };
  const sealable = { ...release };
  delete sealable.content_sha256;
  release.content_sha256 = createHash("sha256").update(JSON.stringify(canonicalize(sealable))).digest("hex");
  return release;
}

const bytesOf = (release) => Buffer.from(`${JSON.stringify(release)}\n`, "utf8");

test("consumer pins exact release bytes and materializes accepted lookups", () => {
  const release = sealedRelease();
  const bytes = bytesOf(release);
  const expectedSha = createHash("sha256").update(bytes).digest("hex");
  const consumer = buildFacilitySearchConsumerBytes(bytes, { buildCommit: "a".repeat(40) });
  assert.equal(consumer.input_sha256, expectedSha);
  assert.equal(consumer.build_commit, "a".repeat(40));
  assert.equal(consumer.producer_build_commit, release.build_commit);
  assert.equal(consumer.producer_url, FACILITY_SEARCH_PRODUCER_URL);
  const find = (query) => consumer.lookups.filter((lookup) => lookup.query === query);
  for (const query of ["KBVC", "3024510008", "C 160133 PQK", "384 South 4th Street"]) {
    assert.deepEqual(
      find(query).map(({ site_code, href }) => ({ site_code, href })),
      [{ site_code: "KBVC", href: facilityBriefHref("KBVC") }],
      query,
    );
  }
  assert.deepEqual(find("KBME").map(({ site_code, href }) => ({ site_code, href })), [
    { site_code: "KBME", href: facilityBriefHref("KBME") },
  ]);
  assert.equal(consumer.lookups.some((lookup) => lookup.query === "3024510008" && lookup.site_code === "KBME"), false);
  assert.equal(consumer.lookups.some((lookup) => lookup.query === "KBME" && lookup.site_code === "KBVC"), false);
  assert.equal(JSON.stringify(consumer.lookups.filter((lookup) => lookup.site_code === "KBME")).includes("3024510008"), false);
  assert.equal(JSON.stringify(consumer.lookups.filter((lookup) => lookup.site_code === "KBME")).includes("C 160133 PQK"), false);
  assert.equal(facilityLookupsForQuery(consumer, "Nuestros Niños DCC I").every((lookup) => lookup.site_code === "KBVC"), true);
  assert.equal(normalizeFacilityLookupQuery("Nuestros Niños"), normalizeFacilityLookupQuery("nuestros ninos"));
  assert.equal(consumer.rows.some((row) => row.source_key === "bbl:3024510008"), true);
  assert.equal(consumer.rows.some((row) => row.source_key === "cpc_key:C160133PQK"), true);
});

test("missing, corrupt, unknown-schema, zero-row and cross-site releases fail", () => {
  assert.throws(() => buildFacilitySearchConsumerBytes(null), /required/);
  assert.throws(() => buildFacilitySearchConsumerBytes(""), /empty/);
  assert.throws(() => buildFacilitySearchConsumerBytes("not json"), /UTF-8 JSON/);
  assert.throws(() => buildFacilitySearchConsumerBytes(JSON.stringify({ schema: "cityscroll.unknown.v1" })), /unknown facility release schema/);
  assert.throws(() => buildFacilitySearchConsumerBytes(JSON.stringify({ ...sealedRelease(), build_commit: "abc" })), /build_commit/);
  assert.throws(() => buildFacilitySearchConsumerBytes(JSON.stringify({ ...sealedRelease(), release: { ...sealedRelease().release, fixture: true } })), /verified production/);
  const tampered = bytesOf(sealedRelease()).toString("utf8").replace("384 South 4th Street", "384 South 5th Street");
  assert.throws(() => buildFacilitySearchConsumerBytes(Buffer.from(tampered)), /content seal/);
  const zero = sealedRelease({ sites: [], subjects: [], records: [] });
  assert.throws(() => buildFacilitySearchConsumerBytes(bytesOf(zero)), /projected zero rows/);
  const cross = sealedRelease({
    sites: [
      { site_code: "KBVC", bbl: "3024510008", namespace: "doe_site_id", address: "384 South 4th Street" },
      { site_code: "KBME", bbl: "3024510008", namespace: "doe_site_id", address: "243 South 2 Street" },
    ],
  });
  assert.throws(() => buildFacilitySearchConsumerBytes(bytesOf(cross)), /allocates BBL/);
  const subjectBbl = sealedRelease();
  subjectBbl.subjects[1].bbls = ["3024510008"];
  delete subjectBbl.content_sha256;
  subjectBbl.content_sha256 = createHash("sha256").update(JSON.stringify(canonicalize(subjectBbl))).digest("hex");
  assert.throws(() => buildFacilitySearchConsumerBytes(bytesOf(subjectBbl)), /contradicts its site BBL/);
});

test("configurable projection reads the full release and keeps shared names unmerged", () => {
  const projection = buildFacilitySearchProjection(sealedRelease());
  assert.equal(projection.source, "release");
  assert.equal(projection.counts.facilities, 2);
  assert.equal(projection.rows.some((row) => row.source_key === "doe_site_id:KBVC"), true);
  const kbvcRows = projection.rows.filter((row) => row.facility_refs.includes("doe_site_id:KBVC"));
  assert.ok(kbvcRows.length >= 4);
  const shared = projection.lookups.filter((lookup) => normalizeFacilityLookupQuery(lookup.query) === "NUESTROS NINOS");
  assert.deepEqual(shared.map((lookup) => lookup.site_code).sort(), ["KBME", "KBVC"]);
});

test("artifact builder and hydrator write exact bytes, keep last good and fail closed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "facility-release-"));
  try {
    mkdirSync(join(dir, "site/data"), { recursive: true });
    const release = sealedRelease();
    const bytes = bytesOf(release);
    const input = join(dir, "site/data/facility_history_lookup.json");
    writeFileSync(input, bytes);
    const out = join(dir, "site/data/facility_search.json");
    const written = buildFacilitySearchArtifact({ root: dir, commitSha: "b".repeat(40) });
    assert.equal(written.status, "written");
    const consumer = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(consumer.input_sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.equal(consumer.build_commit, "b".repeat(40));
    assert.equal(buildFacilitySearchArtifact({ root: dir, commitSha: "b".repeat(40), check: true }).status, "current");

    writeFileSync(input, "{broken");
    assert.throws(() => buildFacilitySearchArtifact({ root: dir }), /UTF-8 JSON/);
    assert.equal(buildFacilitySearchArtifact({ root: dir, keepLastGood: true }).status, "kept_last_good");
    assert.equal(JSON.parse(readFileSync(out, "utf8")).input_sha256, consumer.input_sha256);

    rmSync(input);
    assert.throws(() => buildFacilitySearchArtifact({ root: dir }), /missing/);

    const receipt = await hydrateFacilityHistoryRelease({
      root: dir,
      fetchImpl: async () => new Response(bytes, { status: 200 }),
      commitSha: "c".repeat(40),
    });
    assert.equal(receipt.source, "public_origin");
    assert.equal(receipt.input_sha256, consumer.input_sha256);
    assert.deepEqual(readFileSync(input), bytes);
    const bad = await hydrateFacilityHistoryRelease({
      root: dir,
      keepLastGood: true,
      fetchImpl: async () => new Response("{bad", { status: 200 }),
    });
    assert.equal(bad.source, "kept_last_good");
    assert.deepEqual(readFileSync(input), bytes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
