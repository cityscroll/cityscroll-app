// Opt-in planned PASSPort RFx stay out of the default confirmed_open read.
// node --test worker/test/passport_planned_rfx.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import { buildPlannedPassportDiscovery, handlePassportDiscovery } from "../src/passport_discovery.mjs";

const NOW = new Date("2026-12-19T16:00:00.000Z");
const META = {
  ok: true,
  last_ok: "true",
  rfx_import: "complete",
  ingested_at: "2026-12-19T12:00:00.000Z",
  last_modified: JSON.stringify({ rfx: "2026-12-19T12:00:00.000Z" }),
};



const RELEASED = ["1", "1", "rfp-open", "Open pipes", "DEP", "released", "12/01/2026", "01/15/2027", "Competitive Sealed Bid", "Construction", "Construction"];
const PLANNED = ["2", "2", "rfp-plan", "Future pipes", "DEP", "planned", "03/01/2027", "04/15/2027", "Request for Proposal", "Construction", "Construction"];
const PLANNED_PAST = ["3", "3", "rfp-old", "Old plan", "DEP", "Planned", "01/01/2026", "02/01/2026", "Request for Proposal", "Goods", "Goods"];

function openDbFixed(rows) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`CREATE TABLE passport_rfx (
    epin TEXT, epin_norm TEXT, rfp_id TEXT, procurement_name TEXT, agency TEXT,
    rfx_status TEXT, release_date TEXT, due_date TEXT, procurement_method TEXT,
    main_commodity TEXT, industry TEXT
  )`);
  sqlite.exec(`CREATE TABLE notices (request_id TEXT, pin TEXT, selection_method_description TEXT)`);
  sqlite.exec(`CREATE TABLE passport_ingest_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  const metaInsert = sqlite.prepare("INSERT INTO passport_ingest_meta (key, value) VALUES (?, ?)");
  for (const [key, value] of Object.entries({
    last_ok: "true",
    rfx_import: "complete",
    ingested_at: META.ingested_at,
    last_modified: META.last_modified,
  })) metaInsert.run(key, value);
  const insert = sqlite.prepare(`INSERT INTO passport_rfx (
    epin, epin_norm, rfp_id, procurement_name, agency, rfx_status, release_date,
    due_date, procurement_method, main_commodity, industry
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of rows) insert.run(...row);
  const db = {
    queries: [],
    prepare(sql) {
      if (/passport_contracts|CREATE |ALTER |INDEX /i.test(sql)) {
        return {
          bind() { return this; },
          async run() { return { success: true }; },
          async all() { return { results: [] }; },
        };
      }
      const statement = sqlite.prepare(sql);
      return {
        bind(...args) {
          return {
            async all() {
              db.queries.push(sql);
              return { results: statement.all(...args) };
            },
          };
        },
        async all() {
          db.queries.push(sql);
          return { results: statement.all() };
        },
        async run() {
          try { statement.run(); } catch { /* schema already present in the fixture */ }
          return { success: true };
        },
      };
    },
    async batch(statements) {
      for (const statement of statements) await statement.run();
      return [];
    },
  };
  return db;
}

test("default discovery reads released rows only", async () => {
  const db = openDbFixed([RELEASED, PLANNED]);
  const response = await handlePassportDiscovery(
    new Request("https://api.cityscroll.org/passport-discovery"),
    { DB: db },
    { now: NOW, meta: META },
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(Object.hasOwn(body.coverage, "planned"), false);
  assert.equal(Object.hasOwn(body.coverage, "lane"), false);
  assert.equal(body.requests.some((row) => String(row.rfp_id).includes("plan")), false);
  assert.ok(db.queries.some((sql) => /=\s*'released'/.test(sql)));
  assert.equal(db.queries.some((sql) => /=\s*'planned'/.test(sql)), false);
});

test("status=planned returns only planned RFx and a zero confirmed_open count", async () => {
  const db = openDbFixed([RELEASED, PLANNED, PLANNED_PAST]);
  const response = await handlePassportDiscovery(
    new Request("https://api.cityscroll.org/passport-discovery?status=planned"),
    { DB: db },
    { now: NOW },
  );
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.coverage.lane, "planned");
  assert.equal(body.coverage.confirmed_open, 0);
  assert.equal(body.coverage.planned, 1);
  assert.equal(body.requests.length, 1);
  assert.equal(body.requests[0].rfp_id, "rfp-plan");
  assert.equal(body.requests[0].rfx_status, "planned");
  assert.equal(body.requests[0].state.toLowerCase(), "planned");
  assert.ok(db.queries.some((sql) => /=\s*'planned'/.test(sql)));
  assert.equal(db.queries.some((sql) => /=\s*'released'/.test(sql)), false);
});

test("include_planned=1 matches status=planned and other status values are rejected", async () => {
  const built = buildPlannedPassportDiscovery({
    now: NOW,
    meta: META,
    rows: [{
      epin: "2",
      epin_norm: "2",
      rfp_id: "rfp-plan",
      procurement_name: "Future pipes",
      agency: "DEP",
      rfx_status: "planned",
      release_date: "03/01/2027",
      due_date: "04/15/2027",
      procurement_method: "Request for Proposal",
      main_commodity: "Construction",
      industry: "Construction",
    }, {
      epin: "1",
      epin_norm: "1",
      rfp_id: "rfp-open",
      procurement_name: "Open pipes",
      agency: "DEP",
      rfx_status: "released",
      release_date: "12/01/2026",
      due_date: "01/15/2027",
      procurement_method: "Competitive Sealed Bid",
      main_commodity: "Construction",
      industry: "Construction",
    }],
    plannedUnscanned: 0,
  });
  assert.equal(built.body.requests.length, 1);
  assert.equal(built.body.coverage.confirmed_open, 0);
  const db = openDbFixed([PLANNED]);
  const opted = await handlePassportDiscovery(
    new Request("https://api.cityscroll.org/passport-discovery?include_planned=1"),
    { DB: db },
    { now: NOW },
  );
  const optedBody = await opted.json();
  assert.equal(optedBody.requests[0].rfp_id, "rfp-plan");
  const rejected = await handlePassportDiscovery(
    new Request("https://api.cityscroll.org/passport-discovery?status=released"),
    { DB: db },
    { now: NOW },
  );
  assert.equal(rejected.status, 400);
});

test("planned discovery marks coverage.stale true when source_timestamp is more than 36 hours behind", () => {
  const stale = buildPlannedPassportDiscovery({
    now: new Date("2026-12-22T12:00:00.000Z"),
    meta: {
      ok: true,
      last_ok: "true",
      rfx_import: "complete",
      ingested_at: "2026-12-22T12:00:00.000Z",
      last_modified: JSON.stringify({ rfx: "Sat, 19 Dec 2026 05:37:01 GMT" }),
    },
    rows: [{
      epin: "2",
      epin_norm: "2",
      rfp_id: "rfp-plan",
      procurement_name: "Future pipes",
      agency: "DEP",
      rfx_status: "planned",
      release_date: "03/01/2027",
      due_date: "04/15/2027",
      procurement_method: "Request for Proposal",
      main_commodity: "Construction",
      industry: "Construction",
    }],
    plannedUnscanned: 0,
  });
  assert.equal(stale.ok, true);
  assert.equal(stale.body.coverage.stale, true);
  assert.equal(stale.body.coverage.status, "stale");
  assert.deepEqual(stale.body.requests, []);
});
