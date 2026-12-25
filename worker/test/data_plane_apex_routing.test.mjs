// Verifies that the apex/mirror branch of worker.mjs dispatches /data/* and
// enrolled /agencies/<slug>/relationships-data.json paths through the R2 data
// plane when DATA_PLANE_ENABLED="true" and a route is published in the channel
// manifest, and that the zone routes that reach this branch are valid.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import worker from "../src/worker.mjs";
import { CHANNEL_SCHEMA } from "../src/lib/data_plane_manifest.mjs";

const ctx = { waitUntil() {}, passThroughOnException() {} };

function makeR2Bucket(entries) {
  const map = new Map(Object.entries(entries));
  return {
    async get(key) {
      if (!map.has(key)) return null;
      const value = map.get(key);
      const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
      return {
        body: bytes,
        async json() {
          return JSON.parse(bytes.toString("utf8"));
        },
      };
    },
  };
}

// The Worker origin memoizes channels/production.json for 30s. Tests in this
// file share that memo, so every apex fetch has to publish the same channel.
const DATA_SHA = "a".repeat(64);
const AGENCY_SHA = "b".repeat(64);
const LOBBYING_SHA = "c".repeat(64);
const DATA_BODY = '{"state":"ok"}\n';
const AGENCY_PAYLOAD = {
  schema: "cityscroll.agency_relationships_data.v1",
  view: { id: "aging" },
};
const AGENCY_BODY = `${JSON.stringify(AGENCY_PAYLOAD)}\n`;
const LOBBYING_PAYLOAD = {
  schema_version: 1,
  schema: "cityscroll.agency_lobbying_funding.v1",
  agencies: {
    parks: {
      as_of: { lobbying: "2026-12-22", council_funding: "2026-12-20", awards: "2026-12-18" },
      lobbying: {
        window: { from_year: 2024, to_year: 2026 },
        organizations_naming_agency: 1,
        of_those_with_award_from_agency: 0,
        award_recipients: 0,
        award_recipients_filing_lobbying_reports: 0,
        subjects: { budget: 0, procurement: 1 },
      },
    },
  },
};
const LOBBYING_BODY = `${JSON.stringify(LOBBYING_PAYLOAD)}\n`;

function apexBucket() {
  return makeR2Bucket({
    "channels/production.json": JSON.stringify({
      schema: CHANNEL_SCHEMA,
      channel: "production",
      updated_at: "2026-12-12T00:00:00.000Z",
      datasets: {
        "open-notice-document-listings": {
          release_id: "20261128T220000Z-aaaaaaaaaaaa",
        },
        "agency-relationships-data": {
          release_id: "20261212T000000Z-bbbbbbbbbbbb",
        },
        "agency-lobbying-funding": {
          release_id: "20261225T000000Z-cccccccccccc",
        },
      },
      routes: {
        "data/open_notice_document_listings.json": {
          dataset_id: "open-notice-document-listings",
          release_id: "20261128T220000Z-aaaaaaaaaaaa",
          object_key: `objects/${DATA_SHA}`,
          sha256: DATA_SHA,
          bytes: Buffer.byteLength(DATA_BODY),
          content_type: "application/json; charset=utf-8",
        },
        "agencies/aging/relationships-data.json": {
          dataset_id: "agency-relationships-data",
          release_id: "20261212T000000Z-bbbbbbbbbbbb",
          object_key: `objects/${AGENCY_SHA}`,
          sha256: AGENCY_SHA,
          bytes: Buffer.byteLength(AGENCY_BODY),
          content_type: "application/json; charset=utf-8",
        },
        "data/agency_lobbying_funding_by_agency.json": {
          dataset_id: "agency-lobbying-funding",
          release_id: "20261225T000000Z-cccccccccccc",
          object_key: `objects/${LOBBYING_SHA}`,
          sha256: LOBBYING_SHA,
          bytes: Buffer.byteLength(LOBBYING_BODY),
          content_type: "application/json; charset=utf-8",
        },
      },
    }),
    [`objects/${DATA_SHA}`]: DATA_BODY,
    [`objects/${AGENCY_SHA}`]: AGENCY_BODY,
    [`objects/${LOBBYING_SHA}`]: LOBBYING_BODY,
  });
}

test("apex host serves migrated /data/* paths from the R2 data plane when enabled", async () => {
  const res = await worker.fetch(
    new Request("https://cityscroll.org/data/open_notice_document_listings.json"),
    { DATA_PLANE_ENABLED: "true", DATA_PLANE: apexBucket() },
    ctx,
  );
  assert.equal(res.status, 200);
  assert.equal(await res.text(), DATA_BODY);
  assert.equal(res.headers.get("x-cityscroll-data-plane"), "r2");
  assert.equal(res.headers.get("etag"), `"${DATA_SHA}"`);
});

// Workers route patterns allow `*` only as a hostname prefix or a final path
// suffix. `example.com/*.jpg` and `cityscroll.org/agencies/*/relationships-data.json`
// are infix wildcards and are rejected by the route API.
function workersRoutePatternError(pattern) {
  if (/[?#\s]/.test(pattern)) return "query, fragment, or whitespace";
  const bare = pattern.replace(/^https?:\/\//, "");
  const slash = bare.indexOf("/");
  const host = slash === -1 ? bare : bare.slice(0, slash);
  const path = slash === -1 ? "" : bare.slice(slash);
  if (!host || host === "*") return "missing hostname";
  const hostStars = host.split("*").length - 1;
  if (hostStars > 1) return "multiple hostname wildcards";
  if (hostStars === 1 && !host.startsWith("*")) return "infix hostname wildcard";
  const pathStars = path.split("*").length - 1;
  if (pathStars > 1) return "multiple path wildcards";
  if (pathStars === 1 && !path.endsWith("*")) return "infix path wildcard";
  return null;
}

function wranglerRoutePatterns(toml) {
  return [...toml.matchAll(/\{\s*pattern\s*=\s*"([^"]+)"/g)].map((match) => match[1]);
}

test("apex zone routes are valid and cover every enrolled agency relationships view", () => {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const registry = JSON.parse(readFileSync(
    new URL("../../ops/first-class-refresh/r2-data-plane-datasets.json", import.meta.url),
    "utf8",
  ));
  const dataset = registry.datasets.find((item) => item.dataset_id === "agency-relationships-data");
  const enrolled = [...new Set([...dataset.paths, ...(dataset.retained_paths || [])])].sort();
  const expected = enrolled.map((repoPath) => {
    const match = repoPath.match(/^site\/agencies\/([a-z0-9][a-z0-9-]{0,119})\/relationships-data\.json$/);
    assert.ok(match, repoPath);
    return `cityscroll.org/agencies/${match[1]}/relationships-data.json`;
  });
  const patterns = wranglerRoutePatterns(toml);
  for (const pattern of patterns) {
    assert.equal(workersRoutePatternError(pattern), null, pattern);
  }
  assert.equal(workersRoutePatternError("cityscroll.org/agencies/*/relationships-data.json"), "infix path wildcard");
  assert.equal(patterns.includes("cityscroll.org/agencies/*/relationships-data.json"), false);
  assert.equal(patterns.includes("cityscroll.org/agencies/*"), false);
  const agencyRoutes = patterns.filter((pattern) => pattern.includes("/agencies/"));
  assert.deepEqual(agencyRoutes, expected);
  assert.ok(patterns.includes("cityscroll.org/agencies/aging/relationships-data.json"));
  assert.match(
    toml,
    /pattern = "cityscroll\.org\/agencies\/aging\/relationships-data\.json", zone_name = "cityscroll\.org"/,
  );
});

test("apex host serves migrated agency relationships JSON from the R2 data plane", async () => {
  const res = await worker.fetch(
    new Request("https://cityscroll.org/agencies/aging/relationships-data.json"),
    { DATA_PLANE_ENABLED: "true", DATA_PLANE: apexBucket() },
    ctx,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(res.headers.get("x-cityscroll-data-plane"), "r2");
  assert.equal(res.headers.get("etag"), `"${AGENCY_SHA}"`);
  assert.deepEqual(await res.json(), AGENCY_PAYLOAD);
});

test("apex host answers the facility history release path explicitly instead of serving the HTML mirror", async () => {
  const empty = await worker.fetch(
    new Request("https://cityscroll.org/data/facility_history_lookup.json"),
    { DATA_PLANE_ENABLED: "true", DATA_PLANE_CHANNEL: "production", DATA_PLANE: makeR2Bucket({}) },
    ctx,
  );
  assert.equal(empty.status, 503);
  assert.match(empty.headers.get("content-type"), /^application\/json/);
  assert.equal(empty.headers.get("cache-control"), "no-store");
  const body = await empty.json();
  assert.equal(body.error, "data_plane_release_unavailable");
  assert.equal(body.group, "facility_history");

  const api = await worker.fetch(
    new Request("https://api.cityscroll.org/data/facility_history_lookup.json"),
    { DATA_PLANE_ENABLED: "true", DATA_PLANE_CHANNEL: "production", DATA_PLANE: makeR2Bucket({}) },
    ctx,
  );
  assert.equal(api.status, 503);
  assert.match(api.headers.get("content-type"), /^application\/json/);
  assert.equal((await api.json()).error, "data_plane_release_unavailable");
});

test("apex and api hosts serve data/agency_lobbying_funding_by_agency.json from the R2 data plane", async () => {
  for (const origin of ["https://cityscroll.org", "https://api.cityscroll.org"]) {
    const res = await worker.fetch(
      new Request(`${origin}/data/agency_lobbying_funding_by_agency.json`),
      { DATA_PLANE_ENABLED: "true", DATA_PLANE: apexBucket() },
      ctx,
    );
    assert.equal(res.status, 200, origin);
    assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8", origin);
    assert.equal(res.headers.get("x-cityscroll-data-plane"), "r2", origin);
    assert.equal(res.headers.get("etag"), `"${LOBBYING_SHA}"`, origin);
    assert.deepEqual(await res.json(), LOBBYING_PAYLOAD, origin);
  }
});
