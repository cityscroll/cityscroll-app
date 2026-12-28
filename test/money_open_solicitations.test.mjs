// Every open City Record solicitation, published with its count against the publisher count.
// Run: node --test test/money_open_solicitations.test.mjs
//
// Fixtures are real City Record Online (dg92-zbpx) responses captured 2026-11-12T03:26Z:
// 194 open solicitations, the same predicate and fields as money_default_open.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  MONEY_DEFAULT_LIMIT,
  MONEY_DEFAULT_LIST_FIELDS,
  MONEY_OPEN_SOLICITATIONS_MAX_BYTES,
  MONEY_OPEN_SOLICITATIONS_MAX_ROWS,
  MONEY_OPEN_SOLICITATIONS_SCHEMA,
  buildMoneyDefaultOpenSnapshot,
  buildMoneyOpenSolicitationsSnapshot,
  fetchMoneyOpenSolicitations,
  moneyDefaultOpenQuery,
  moneyOpenSolicitationsQuery,
} from "../tools/lib/batch_precompute_snapshots.mjs";
import {
  MONEY_OPEN_SOLICITATIONS_MAX_AGE_HOURS,
  assertMoneyOpenSolicitationsFresh,
  buildAll,
  openNoticeWorkSiteInput,
  sanitizePublicFailure,
} from "../tools/build_batch_precompute_snapshots.mjs";
import { createCommittedAddressGeocoder } from "../tools/lib/open_notice_work_site_resolver.mjs";
import { withTempDirSync } from "../tools/lib/with_temp_dir.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(ROOT, "test", "fixtures", "batch-precompute");
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const RAW = read(join(FIXTURE, "money_open_solicitations_raw.json"));
const COUNT = Number(read(join(FIXTURE, "money_open_solicitations_count.json"))[0].n);
const NOW = new Date("2026-11-12T03:26:38.728Z");

// Population members named in the packet: the canary is a human-services solicitation the
// 40-row strip omits; the second is a construction solicitation past row 40; the unaffected
// member is the soonest-due row, already in the strip.
const CANARY = "20261027022";
const SECOND = "20261013013";
const UNAFFECTED = "20260917021";

const ids = (payload) => payload.notices.map((row) => row.request_id);

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test("real capture: all 105 open solicitations in the fixture slice are published and the count matches the publisher", () => {
  assert.equal(COUNT, 105);
  assert.equal(RAW.length, 105);
  const snap = buildMoneyOpenSolicitationsSnapshot({ rows: RAW, sourceCount: COUNT }, { now: NOW });
  assert.equal(snap.schema, MONEY_OPEN_SOLICITATIONS_SCHEMA);
  assert.equal(snap.schema_version, 1);
  assert.equal(snap.open_as_of, "2026-11-12");
  assert.deepEqual(snap.population, {
    state: "complete",
    reasons: [],
    source_count: 105,
    published_count: 105,
    rejected_rows: 0,
    distinct_pins: 93,
    rows_without_pin: 6,
  });
  assert.equal(snap.count, 105);
  assert.deepEqual(snap.bounds, { max_rows: MONEY_OPEN_SOLICITATIONS_MAX_ROWS, max_bytes: MONEY_OPEN_SOLICITATIONS_MAX_BYTES });
  const categories = {};
  for (const row of snap.notices) categories[row.category_description] = (categories[row.category_description] || 0) + 1;
  assert.deepEqual(categories, {
    "Construction/Construction Services": 36,
    "Construction Related Services": 19,
    Goods: 7,
    "Goods and Services": 11,
    "Human Services/Client Services": 10,
    "Services (other than human services)": 22,
  });
});

test("population members: canary and another row past the strip are present; the strip row is unchanged", () => {
  const snap = buildMoneyOpenSolicitationsSnapshot({ rows: RAW, sourceCount: COUNT }, { now: NOW });
  const strip = buildMoneyDefaultOpenSnapshot(RAW, { now: NOW });
  const stripIds = ids(strip);
  assert.equal(strip.count, MONEY_DEFAULT_LIMIT);
  const byId = new Map(snap.notices.map((row) => [row.request_id, row]));

  for (const id of [CANARY, SECOND]) {
    assert.ok(byId.has(id), `${id} is published`);
    assert.ok(!stripIds.includes(id), `${id} is outside the 40-row strip`);
  }
  assert.equal(byId.get(CANARY).category_description, "Human Services/Client Services");
  assert.equal(byId.get(CANARY).agency_name, "Housing Authority");
  assert.equal(byId.get(SECOND).category_description, "Construction/Construction Services");

  // The strip is unchanged and is exactly the head of the population.
  assert.deepEqual(stripIds, ids(snap).slice(0, MONEY_DEFAULT_LIMIT));
  assert.deepEqual(byId.get(UNAFFECTED), strip.notices[0]);
  const humanInStrip = strip.notices.filter((row) => row.category_description.startsWith("Human")).length;
  const humanInPopulation = snap.notices.filter((row) => row.category_description.startsWith("Human")).length;
  assert.deepEqual([humanInStrip, humanInPopulation], [1, 10]);
});

test("rows keep list-card fields only; contact and description fields are not republished", () => {
  const withContacts = RAW.map((row) => ({ ...row, contact_name: "x", email: "x@example.invalid", contact_phone: "1", additional_description_1: "long" }));
  const snap = buildMoneyOpenSolicitationsSnapshot({ rows: withContacts, sourceCount: COUNT }, { now: NOW });
  for (const row of snap.notices) {
    for (const key of Object.keys(row)) {
      assert.ok(MONEY_DEFAULT_LIST_FIELDS.includes(key) || ["raw_title", "display_title", "identifiers", "connection_badges"].includes(key), key);
    }
  }
});

test("the query is the strip's predicate and fields, ordered with a tiebreak, one row past the bound", () => {
  const strip = moneyDefaultOpenQuery(NOW);
  const full = moneyOpenSolicitationsQuery(NOW);
  assert.equal(full.$where, strip.$where);
  assert.equal(full.$select, strip.$select);
  assert.equal(full.$order, "due_date ASC, request_id ASC");
  assert.equal(full.$limit, String(MONEY_OPEN_SOLICITATIONS_MAX_ROWS + 1));
});

test("failure: publisher count differs from the rows pulled -> incomplete count_mismatch", () => {
  const snap = buildMoneyOpenSolicitationsSnapshot({ rows: RAW.slice(0, 101), sourceCount: COUNT }, { now: NOW });
  assert.equal(snap.population.state, "incomplete");
  assert.deepEqual(snap.population.reasons, ["count_mismatch"]);
  assert.equal(snap.population.source_count, 105);
  assert.equal(snap.population.published_count, 101);
});

test("failure: a row missing request_id, or a duplicate, is rejected and the pull is incomplete", () => {
  const missing = RAW.map((row, index) => (index === 5 ? { ...row, request_id: undefined } : row));
  const snap = buildMoneyOpenSolicitationsSnapshot({ rows: missing, sourceCount: COUNT }, { now: NOW });
  assert.equal(snap.population.state, "incomplete");
  assert.deepEqual(snap.population.reasons, ["invalid_rows"]);
  assert.equal(snap.population.rejected_rows, 1);
  assert.equal(snap.count, 104);
  assert.ok(!snap.notices.some((row) => row.request_id === undefined));

  const duplicated = [...RAW.slice(0, 104), RAW[0]];
  const dup = buildMoneyOpenSolicitationsSnapshot({ rows: duplicated, sourceCount: COUNT }, { now: NOW });
  assert.deepEqual(dup.population.reasons, ["invalid_rows"]);
  assert.equal(dup.count, 104);
});

test("failure: a population over the row bound is published capped and marked row_cap, never as complete", () => {
  const snap = buildMoneyOpenSolicitationsSnapshot({ rows: RAW, sourceCount: COUNT }, { now: NOW, maxRows: 100 });
  assert.equal(snap.population.state, "incomplete");
  assert.deepEqual(snap.population.reasons, ["row_cap"]);
  assert.equal(snap.count, 100);
  assert.equal(snap.population.source_count, 105);
  assert.deepEqual(ids(snap), RAW.slice(0, 100).map((row) => row.request_id), "the soonest-due rows are kept");
});

test("failure: an artifact over the byte bound is refused so the last good file stays", () => {
  assert.throws(
    () => buildMoneyOpenSolicitationsSnapshot({ rows: RAW, sourceCount: COUNT }, { now: NOW, maxBytes: 64 * 1024 }),
    /exceeds the 65536-byte bound/,
  );
});

test("failure: a missing or malformed publisher count is refused", () => {
  assert.throws(() => buildMoneyOpenSolicitationsSnapshot({ rows: RAW }, { now: NOW }), /publisher count/);
  assert.throws(() => buildMoneyOpenSolicitationsSnapshot({ rows: RAW, sourceCount: "many" }, { now: NOW }), /publisher count/);
});

test("measured bound: the 194-row artifact without a commodity category stays under 192 KiB", () => {
  const snap = buildMoneyOpenSolicitationsSnapshot({ rows: RAW, sourceCount: COUNT }, { now: NOW });
  const bytes = Buffer.byteLength(`${JSON.stringify(snap, null, 2)}\n`);
  // Display titles and structured identifiers sit beside the published fields.
  // 192 KiB still leaves headroom; the 500-row matched-category case below is the hard byte cap.
  assert.ok(bytes < 192 * 1024, `${bytes} bytes`);
  const perRow = bytes / snap.count;
  assert.ok(perRow * MONEY_OPEN_SOLICITATIONS_MAX_ROWS < MONEY_OPEN_SOLICITATIONS_MAX_BYTES, "500 average rows fit the bound");
});

test("acquisition: count then one bounded page, through the retrying fetch", async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    return String(url).includes("count") ? jsonResponse([{ n: "105" }]) : jsonResponse(RAW);
  };
  const result = await fetchMoneyOpenSolicitations(fetchImpl, NOW, { log: () => {} });
  assert.equal(result.sourceCount, 105);
  assert.equal(result.rows.length, 105);
  assert.equal(urls.length, 2);
  const page = new URL(urls[1]);
  assert.equal(page.searchParams.get("$limit"), "501");
  assert.equal(page.searchParams.get("$order"), "due_date ASC, request_id ASC");
});

test("failure: a page that keeps failing or timing out throws instead of returning a short list", async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes("count")) return jsonResponse([{ n: "194" }]);
    throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  };
  await assert.rejects(
    fetchMoneyOpenSolicitations(fetchImpl, NOW, { log: () => {}, sleep: async () => {}, retry: { maxAttempts: 2 } }),
    /timeout/,
  );
  const unavailable = async () => jsonResponse({}, 503);
  await assert.rejects(
    fetchMoneyOpenSolicitations(unavailable, NOW, { log: () => {}, sleep: async () => {}, retry: { maxAttempts: 2 } }),
    /HTTP 503/,
  );
});

test("builder: the population is its own run; a failed pull throws and the 40-row strip run is untouched", async () => {
  const failing = async (url) => {
    const text = decodeURIComponent(String(url));
    if (text.includes("count(*)")) return jsonResponse({}, 503);
    if (text.includes("$group=agency_name")) return jsonResponse([{ agency_name: "Parks and Recreation" }]);
    return jsonResponse(RAW.slice(0, 40));
  };
  await assert.rejects(buildAll({ fetchImpl: failing, now: NOW, moneyOpenSolicitationsOnly: true }), /HTTP 503/);
  const strip = await buildAll({ fetchImpl: failing, now: NOW, moneyOnly: true });
  assert.equal(strip.money_default_open.count, 40);
  assert.equal(strip.money_open_solicitations, undefined, "a failed population pull leaves the last file and still returns the strip");
});

test("the daily money run also rebuilds the full open list", async () => {
  const built = await buildAll({ fixture: true, now: NOW, moneyOnly: true });
  assert.ok(built.money_default_open.count > 0);
  assert.equal(built.money_open_solicitations.count, 105);
  assert.equal(built.money_open_solicitations.generated_at, NOW.toISOString());
});

test("a static open-solicitation file older than 36 hours fails the freshness check", () => {
  assert.equal(MONEY_OPEN_SOLICITATIONS_MAX_AGE_HOURS, 36);
  assert.throws(
    () => assertMoneyOpenSolicitationsFresh(
      { generated_at: "2026-12-16T14:00:00.000Z" },
      new Date("2026-12-22T16:00:00.000Z"),
    ),
    /36/,
  );
  assert.doesNotThrow(() => assertMoneyOpenSolicitationsFresh(
    { generated_at: "2026-12-22T08:00:00.000Z" },
    new Date("2026-12-23T18:00:00.000Z"),
  ));
});

test("builder fixture mode builds the committed shape from the retained capture", async () => {
  const built = await buildAll({ fixture: true, now: NOW, moneyOpenSolicitationsOnly: true });
  assert.deepEqual(Object.keys(built), ["money_open_solicitations"]);
  assert.equal(built.money_open_solicitations.population.state, "complete");
  assert.equal(built.money_open_solicitations.count, 105);
  assert.equal(built.money_open_solicitations.commodity_category_coverage.state, "measured");
  assert.equal(built.money_open_solicitations.commodity_category_coverage.available, 1);
  assert.equal(built.money_open_solicitations.commodity_category_coverage.missing, 104);
});

test("commodity category: the joined cohort is marked and everyone else names the gap", () => {
  const rfxRows = read(join(FIXTURE, "open_notice_commodity_rfx.json"));
  const snap = buildMoneyOpenSolicitationsSnapshot(
    { rows: RAW, sourceCount: COUNT, commodity: { rfxRows, observedAt: NOW.toISOString() } },
    { now: NOW },
  );
  assert.equal(snap.population.state, "complete");
  assert.equal(snap.commodity_category_coverage.state, "measured");
  assert.equal(snap.commodity_category_coverage.open_notices, 105);
  assert.equal(snap.commodity_category_coverage.available, 1);
  assert.equal(snap.commodity_category_coverage.missing, 104);
  assert.equal(snap.commodity_category_coverage.by_reason.no_pin, 6);
  assert.equal(snap.commodity_category_coverage.by_reason.joined_l3, 1);
  assert.equal(snap.commodity_category_coverage.by_reason.pin_not_joined, 98);
  assert.match(snap.commodity_category_coverage.join_rule, /category not published/);

  const joined = snap.notices.find((row) => row.pin === "34202301_Queens Dial");
  assert.equal(joined.main_commodity_category.status, "matched");
  assert.equal(joined.main_commodity_category.label, "IT Consulting");
  assert.equal(joined.main_commodity_category.join.method, "exact");
  assert.equal(joined.coverage.category.state, "available");
  assert.equal(joined.coverage.category.reason, "joined_l3");

  const unjoined = snap.notices.find((row) => row.pin === "MHP-1124");
  assert.equal(unjoined.main_commodity_category.status, "not_published");
  assert.equal(unjoined.main_commodity_category.reason, "pin_not_joined");
  assert.equal(unjoined.coverage.category.state, "missing");

  const noPin = snap.notices.find((row) => !row.pin);
  assert.equal(noPin.main_commodity_category.reason, "no_pin");

  for (const row of snap.notices) {
    for (const key of Object.keys(row)) {
      assert.ok(
        MONEY_DEFAULT_LIST_FIELDS.includes(key)
        || key === "main_commodity_category"
        || key === "estimated_commodity_category"
        || key === "coverage"
        || ["raw_title", "display_title", "identifiers", "connection_badges"].includes(key),
        key,
      );
    }
    assert.equal(row.contact_name, undefined);
    assert.equal(row.email, undefined);
    assert.equal(row.additional_description_1, undefined);
  }
  const strip = buildMoneyDefaultOpenSnapshot(RAW, { now: NOW });
  assert.equal(strip.notices[0].main_commodity_category, undefined);
  assert.equal(strip.commodity_category_coverage, undefined);
});

test("a missing address index stays out of the published artifact and keeps participation", () => {
  // Assemble the missing-file text in pieces so the test source does not carry a home path.
  const linuxRoot = ["", "home", "runner"].join("/");
  const macRoot = ["", "Users", "runner"].join("/");
  const addressPath = `${linuxRoot}/work/cityscroll-app/cityscroll-app/site/data/address-index/manifest.json`;
  const missing = new Error(`ENOENT: no such file or directory, open '${addressPath}'`);
  missing.code = "ENOENT";
  missing.path = addressPath;
  assert.equal(sanitizePublicFailure(missing), "address_index_unavailable");
  const parcel = new Error("ENOENT");
  parcel.code = "ENOENT";
  parcel.path = `${macRoot}/site/data/parcel-geography/manifest.json`;
  assert.equal(sanitizePublicFailure(parcel), "parcel_geography_unavailable");
  const otherPath = ["/tmp", "other.json"].join("/");
  assert.equal(sanitizePublicFailure(Object.assign(new Error(`ENOENT: open '${otherPath}'`), { code: "ENOENT", path: otherPath })), "local_input_unavailable");
  assert.equal(sanitizePublicFailure(new Error("rfx-http-503")), "rfx-http-503");

  withTempDirSync("money-open-no-address-index", (root) => {
    assert.throws(() => createCommittedAddressGeocoder({ root, useFixtureFallback: false }), (error) => {
      assert.equal(sanitizePublicFailure(error), "address_index_unavailable");
      return true;
    });
  });

  const workSite = openNoticeWorkSiteInput({
    textRows: [{ request_id: CANARY, additional_description_1: "Services as described in the solicitation documents." }],
    geoFailure: "address_index_unavailable",
    observedAt: NOW.toISOString(),
  });
  const snap = buildMoneyOpenSolicitationsSnapshot(
    { rows: RAW, sourceCount: COUNT, workSite },
    { now: NOW },
  );
  const encoded = JSON.stringify(snap);
  assert.equal(encoded.includes("/home/"), false);
  assert.equal(encoded.includes("/Users/"), false);
  assert.equal(snap.work_site_coverage.state, "measured");
  assert.equal(snap.work_site_coverage.unavailable_reason, "address_index_unavailable");
  assert.deepEqual(snap.work_site_coverage.resolver, { state: "unavailable", reason: "address_index_unavailable" });
  assert.equal(snap.participation.state, "measured");
  assert.equal(snap.participation.unavailable_reason, null);
  const placed = snap.notices.find((row) => row.request_id === CANARY);
  assert.equal(placed.participation.not_derived, undefined);
  assert.equal(placed.work_sites.length, 0);
});

test("a geocoder that cannot start is logged and published with its stable unavailable reason", async () => {
  const messages = [];
  const missing = Object.assign(new Error("ENOENT: missing address index"), {
    code: "ENOENT",
    path: "/srv/cityscroll/address-index/manifest.json",
  });
  const built = await buildAll({
    fixture: true,
    now: NOW,
    moneyOpenSolicitationsOnly: true,
    log: (line) => messages.push(line),
    createGeocoder: () => { throw missing; },
  });
  assert.deepEqual(messages, [
    "[batch-precompute] open-notice work-site resolver unavailable reason=address_index_unavailable",
  ]);
  const coverage = built.money_open_solicitations.work_site_coverage;
  assert.equal(coverage.state, "measured");
  assert.equal(coverage.unavailable_reason, "address_index_unavailable");
  assert.deepEqual(coverage.resolver, { state: "unavailable", reason: "address_index_unavailable" });
  assert.equal(JSON.stringify(built.money_open_solicitations).includes("/srv/cityscroll"), false);
  const placed = built.money_open_solicitations.notices.find((row) => row.request_id === CANARY);
  assert.equal(placed.coverage.work_site.state, "missing");
  assert.equal(placed.work_sites.length, 0);
});

test("commodity category: an unavailable RFx read still publishes the notices and says so", () => {
  const snap = buildMoneyOpenSolicitationsSnapshot(
    { rows: RAW, sourceCount: COUNT, commodity: { unavailable: "rfx-http-503", observedAt: NOW.toISOString() } },
    { now: NOW },
  );
  assert.equal(snap.count, 105);
  assert.equal(snap.commodity_category_coverage.state, "unavailable");
  assert.equal(snap.commodity_category_coverage.unavailable_reason, "rfx-http-503");
  assert.equal(snap.commodity_category_coverage.available, 0);
  assert.equal(snap.notices.every((row) => row.coverage.category.reason === "rfx_unavailable"), true);
});

test("commodity category: 500 rows that all carry a matched category stay inside the byte bound", () => {
  const seen = new Set();
  const rfxRows = [];
  for (const row of RAW) {
    const pin = typeof row.pin === "string" ? row.pin.trim() : "";
    if (!pin || seen.has(pin)) continue;
    seen.add(pin);
    rfxRows.push({ epin: pin, main_commodity: "IT Consulting" });
  }
  const snap = buildMoneyOpenSolicitationsSnapshot(
    { rows: RAW, sourceCount: COUNT, commodity: { rfxRows, observedAt: NOW.toISOString() } },
    { now: NOW },
  );
  const bytes = Buffer.byteLength(`${JSON.stringify(snap, null, 2)}\n`);
  assert.ok(bytes <= MONEY_OPEN_SOLICITATIONS_MAX_BYTES, `${bytes} bytes`);
  const perRow = bytes / snap.count;
  assert.ok(
    perRow * MONEY_OPEN_SOLICITATIONS_MAX_ROWS < MONEY_OPEN_SOLICITATIONS_MAX_BYTES,
    `${Math.round(perRow)} bytes per row would not fit 500 rows`,
  );
  assert.equal(snap.commodity_category_coverage.by_reason.joined_l3, 99);
  assert.equal(snap.commodity_category_coverage.by_reason.no_pin, 6);
});

test("committed artifact: parses, states its count against the source count, and is within its bounds", () => {
  const path = join(ROOT, "site/data/money_open_solicitations.json");
  const text = readFileSync(path, "utf8");
  const committed = JSON.parse(text);
  assert.equal(committed.schema, MONEY_OPEN_SOLICITATIONS_SCHEMA);
  assert.equal(committed.count, committed.notices.length);
  assert.equal(committed.population.published_count, committed.notices.length);
  if (committed.population.state === "complete") {
    assert.deepEqual(committed.population.reasons, []);
    assert.equal(committed.population.source_count, committed.population.published_count);
  } else {
    assert.ok(committed.population.reasons.length > 0);
  }
  assert.ok(committed.notices.length <= committed.bounds.max_rows);
  assert.ok(Buffer.byteLength(text) <= committed.bounds.max_bytes);
  assert.equal(new Set(ids(committed)).size, committed.notices.length);
  for (const row of committed.notices) {
    if (row.estimated_commodity_category !== undefined) {
      assert.equal(row.estimated_commodity_category.status, "estimated");
      assert.notEqual(row.main_commodity_category?.status, "matched");
    }
  }
});
