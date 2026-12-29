// Opt-in Intent to Award stays off the default open-solicitation document.
// node --test worker/test/open_solicitations_intent.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import { attachIntentNotices, handleOpenSolicitations } from "../src/open_solicitations.mjs";

const NOW = new Date("2026-12-19T16:00:00.000Z");

function openD1(rows) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`CREATE TABLE notices (
    request_id TEXT PRIMARY KEY,
    pin TEXT,
    start_date TEXT,
    due_date TEXT,
    agency TEXT,
    type_of_notice TEXT,
    category TEXT,
    short_title TEXT,
    selection_method TEXT,
    contract_amount REAL,
    vendor_name TEXT,
    ingested_at TEXT
  );
  CREATE TABLE ingest_state (k TEXT PRIMARY KEY, v TEXT)`);
  const insert = sqlite.prepare(`INSERT INTO notices (
    request_id, pin, start_date, due_date, agency, type_of_notice, category,
    short_title, selection_method, contract_amount, vendor_name, ingested_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of rows) insert.run(...row);
  return {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      return {
        async first() { return statement.get() ?? null; },
        bind(...args) {
          return {
            async first() { return statement.get(...args) ?? null; },
            async all() { return { results: statement.all(...args) }; },
          };
        },
      };
    },
  };
}

const ROWS = [
  ["20261219001", "PIN1", "2026-12-01", "2026-12-30T10:00:00.000", "ACS", "Solicitation", "Goods", "Open bid", "Competitive Sealed Bid", 10, null, "2026-12-19T12:00:00.000Z"],
  ["20261219002", "PIN2", "2026-12-01", "2026-12-28T10:00:00.000", "ACS", "Intent to Award", "Services", "Upcoming award", "Competitive Sealed Proposal", 20, "Example Vendor", "2026-12-19T12:00:00.000Z"],
  ["20261219003", "PIN3", "2026-11-01", "2026-12-01T10:00:00.000", "ACS", "Intent to Award", "Services", "Past award", "RFP", 30, null, "2026-12-19T12:00:00.000Z"],
  ["20261219004", "PIN4", "2026-12-01", "2026-12-31T10:00:00.000", "DDC", "Award", "Goods", "Awarded", "CSB", 40, null, "2026-12-19T12:00:00.000Z"],
];

test("default open solicitations omit intent notices", async () => {
  const db = openD1(ROWS);
  const response = await handleOpenSolicitations(
    new Request("https://api.cityscroll.org/open-solicitations"),
    { DB: db },
    NOW,
  );
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(Object.hasOwn(body, "intent_notices"), false);
  assert.equal(body.count, 1);
  assert.equal(body.notices[0].request_id, "20261219001");
  assert.equal(body.notices[0].type_of_notice_description, "Solicitation");
  assert.equal(JSON.stringify(body).includes("intent_to_award"), false);
  assert.equal(JSON.stringify(body).includes("Intent to Award"), false);
});

test("include_intent=1 returns tagged future intent notices beside unchanged solicitations", async () => {
  const db = openD1(ROWS);
  const response = await handleOpenSolicitations(
    new Request("https://api.cityscroll.org/open-solicitations?include_intent=1"),
    { DB: db },
    NOW,
  );
  const body = await response.json();
  assert.equal(body.notices.length, 1);
  assert.equal(body.notices[0].type_of_notice_description, "Solicitation");
  assert.equal(body.intent_notices.length, 1);
  assert.equal(body.intent_notices[0].request_id, "20261219002");
  assert.equal(body.intent_notices[0].notice_role, "intent_to_award");
  assert.equal(body.intent_notices[0].type_of_notice_description, "Intent to Award");
  assert.ok(String(body.intent_notices[0].due_date) > body.open_as_of);
  assert.equal(body.intent_population.source_count, 1);
  assert.equal(body.intent_population.published_count, 1);
});

test("include_intent other than 1 is rejected", async () => {
  const response = await handleOpenSolicitations(
    new Request("https://api.cityscroll.org/open-solicitations?include_intent=true"),
    { DB: openD1(ROWS) },
    NOW,
  );
  assert.equal(response.status, 400);
});

test("intent byte cap trims intent rows and leaves the solicitation document fields", () => {
  const document = {
    schema: "cityscroll.money_open_solicitations.v1",
    open_as_of: "2026-12-19",
    notices: [{ request_id: "20261219001", type_of_notice_description: "Solicitation" }],
    count: 1,
  };
  const rows = [{
    request_id: "20261219002",
    pin: "PIN2",
    start_date: "2026-12-01",
    due_date: "2026-12-28T10:00:00.000",
    agency: "ACS",
    type_of_notice: "Intent to Award",
    category: "Services",
    short_title: "A".repeat(400),
    selection_method: "RFP",
    contract_amount: 1,
    vendor_name: null,
  }];
  const attached = attachIntentNotices(document, rows, { sourceCount: 1, maxBytes: 500 });
  assert.deepEqual(attached.notices, document.notices);
  assert.equal(attached.intent_notices.length, 0);
  assert.ok(attached.intent_population.reasons.includes("byte_cap"));
});
