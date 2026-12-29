// GET /open-solicitations reads the D1 City Record mirror only.
// node --test worker/test/open_solicitations.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { MONEY_OPEN_SOLICITATIONS_SCHEMA } from "../../tools/lib/batch_precompute_snapshots.mjs";
import { TITLE_CATEGORY_MODEL_SCHEMA } from "../../tools/lib/title_category.mjs";
import worker from "../src/worker.mjs";
import {
  OPEN_SOLICITATIONS_CACHE_CONTROL,
  buildOpenSolicitationsDocument,
  handleOpenSolicitations,
  nyCalendarDay,
} from "../src/open_solicitations.mjs";

const SYNTHETIC_CATEGORY_MODEL = Object.freeze({
  schema: TITLE_CATEGORY_MODEL_SCHEMA,
  model_version: "synthetic-nb-fixture-v1",
  alpha: 0.15,
  log_alpha: Math.round(10_000 * Math.log(0.15)) / 10_000,
  confidence_threshold: 0.86,
  categories: [
    ["116", "Plumbing Services", -0.3466, 3.0],
    ["351", "IT Consulting", -0.3466, 3.0],
  ],
  postings: {
    plumbing: [0, 12],
    "plumbing services": [0, 10],
    general: [0, 4, 1, 4],
  },
});


const FIXTURE = new URL("../../test/fixtures/batch-precompute/money_open_solicitations_raw.json", import.meta.url);
const RAW = JSON.parse(readFileSync(FIXTURE, "utf8"));
const NOW = new Date("2026-11-01T15:00:00.000Z");

function mirrorRow(row, extras = {}) {
  return {
    request_id: row.request_id,
    pin: row.pin ?? null,
    start_date: row.start_date ?? null,
    due_date: row.due_date ?? null,
    agency: row.agency_name ?? null,
    type_of_notice: row.type_of_notice_description ?? null,
    category: row.category_description ?? null,
    short_title: row.short_title ?? null,
    selection_method: row.selection_method_description ?? null,
    contract_amount: row.contract_amount ?? null,
    vendor_name: row.vendor_name ?? null,
    ingested_at: extras.ingested_at ?? "2026-11-01T12:00:00.000Z",
  };
}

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
  )`);
  sqlite.exec("CREATE TABLE IF NOT EXISTS ingest_state (k TEXT PRIMARY KEY, v TEXT)");
  const insert = sqlite.prepare(`INSERT INTO notices (
    request_id, pin, start_date, due_date, agency, type_of_notice, category,
    short_title, selection_method, contract_amount, vendor_name, ingested_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of rows) {
    insert.run(
      row.request_id, row.pin, row.start_date, row.due_date, row.agency, row.type_of_notice,
      row.category, row.short_title, row.selection_method, row.contract_amount, row.vendor_name,
      row.ingested_at,
    );
  }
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

test("NY calendar day stays on the previous local date before midnight", () => {
  assert.equal(nyCalendarDay(new Date("2026-12-19T03:00:00.000Z")), "2026-12-18");
  assert.equal(nyCalendarDay(new Date("2026-12-19T05:30:00.000Z")), "2026-12-19");
});

test("schema matches money_open_solicitations.v1 and drops expired and non-solicitation rows", () => {
  const sample = RAW.slice(0, 4).map((row) => mirrorRow(row));
  const expired = mirrorRow({ ...RAW[0], request_id: "20260101001", due_date: "2026-10-31T10:00:00.000" });
  const award = mirrorRow({
    ...RAW[1],
    request_id: "20260101002",
    type_of_notice_description: "Award",
    due_date: "2026-12-01T10:00:00.000",
  });
  const rows = [expired, award, ...sample].filter((row) => (
    row.type_of_notice === "Solicitation" && String(row.due_date) > "2026-11-01"
  ));
  rows.sort((a, b) => a.due_date.localeCompare(b.due_date) || a.request_id.localeCompare(b.request_id));
  const doc = buildOpenSolicitationsDocument(rows, {
    now: NOW,
    sourceCount: rows.length,
    mirrorIngestedAt: "2026-11-01T12:00:00.000Z",
  });
  assert.equal(doc.schema, MONEY_OPEN_SOLICITATIONS_SCHEMA);
  assert.equal(doc.schema_version, 1);
  assert.equal(doc.open_as_of, "2026-11-01");
  assert.equal(doc.generated_at, NOW.toISOString());
  assert.equal(doc.mirror_ingested_at, "2026-11-01T12:00:00.000Z");
  assert.equal(doc.population.state, "complete");
  assert.equal(doc.count, rows.length);
  assert.deepEqual(doc.notices.map((row) => row.request_id), rows.map((row) => row.request_id));
  for (const notice of doc.notices) {
    assert.equal(notice.type_of_notice_description, "Solicitation");
    assert.ok(String(notice.due_date) > "2026-11-01");
    assert.equal(notice.identifiers.request_id, notice.request_id);
    assert.ok("pin" in notice.identifiers);
    assert.equal(notice.identifiers.epin, null);
    assert.equal(notice.identifiers.contract_id, null);
  }
  assert.equal(doc.notices.some((row) => row.request_id === "20260101001"), false);
  assert.equal(doc.notices.some((row) => row.request_id === "20260101002"), false);
});

test("a due time on the New York calendar day stays open while the UTC date has rolled", () => {
  const now = new Date("2026-12-19T03:00:00.000Z");
  const floor = nyCalendarDay(now);
  assert.equal(floor, "2026-12-18");
  const stillOpen = mirrorRow({
    request_id: "20261218001",
    agency_name: "Parks",
    type_of_notice_description: "Solicitation",
    short_title: "Still open in New York",
    due_date: "2026-12-18T15:00:00.000",
    pin: "PIN1",
  });
  const closed = mirrorRow({
    request_id: "20261217001",
    agency_name: "Parks",
    type_of_notice_description: "Solicitation",
    short_title: "Closed",
    due_date: "2026-12-18",
    pin: "PIN2",
  });
  const kept = [stillOpen, closed].filter((row) => String(row.due_date) > floor);
  const doc = buildOpenSolicitationsDocument(kept, { now, sourceCount: kept.length });
  assert.deepEqual(doc.notices.map((row) => row.request_id), ["20261218001"]);
  assert.equal(doc.query.$where, "type_of_notice_description='Solicitation' AND due_date > '2026-12-18'");
});

test("row and byte caps mark the population partial", () => {
  const rows = RAW.slice(0, 6).map((row, index) => mirrorRow({
    ...row,
    request_id: `2026110100${index}`,
    due_date: `2026-12-${String(10 + index).padStart(2, "0")}T10:00:00.000`,
  }));
  const capped = buildOpenSolicitationsDocument(rows, {
    now: NOW,
    sourceCount: 8,
    limit: 500,
    maxRows: 4,
  });
  assert.equal(capped.population.state, "partial");
  assert.ok(capped.population.reasons.includes("row_cap"));
  const paged = buildOpenSolicitationsDocument(rows.slice(0, 2), {
    now: NOW,
    sourceCount: rows.length,
    limit: 2,
    offset: 2,
  });
  assert.equal(paged.population.state, "partial");
  assert.ok(paged.population.reasons.includes("page"));
  assert.equal(paged.bounds.limit, 2);
  assert.equal(paged.bounds.offset, 2);
  const wide = buildOpenSolicitationsDocument(rows, {
    now: NOW,
    sourceCount: rows.length,
    maxBytes: 2500,
  });
  assert.equal(wide.population.state, "partial");
  assert.ok(wide.population.reasons.includes("byte_cap"));
  assert.ok(wide.count < rows.length);
  assert.ok(Buffer.byteLength(JSON.stringify(wide)) <= 2500);
});

test("GET /open-solicitations is edge-cacheable and matches the fixture predicate", async () => {
  const mirror = RAW.slice(0, 12).map((row) => mirrorRow(row, { ingested_at: "2026-11-01T11:00:00.000Z" }));
  mirror.push(mirrorRow({
    request_id: "20261001099",
    agency_name: "Sanitation",
    type_of_notice_description: "Award",
    short_title: "Not a solicitation",
    due_date: "2026-12-20T10:00:00.000",
    pin: "NOPE",
  }));
  mirror.push(mirrorRow({
    request_id: "20260901001",
    agency_name: "Sanitation",
    type_of_notice_description: "Solicitation",
    short_title: "Expired",
    due_date: "2026-10-01T10:00:00.000",
    pin: "OLD",
  }));
  const db = openD1(mirror);
  const response = await handleOpenSolicitations(
    new Request("https://api.cityscroll.org/open-solicitations?limit=5"),
    { DB: db },
    NOW,
  );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), OPEN_SOLICITATIONS_CACHE_CONTROL);
    const body = await response.json();
    assert.equal(body.schema, "cityscroll.money_open_solicitations.v1");
    assert.equal(body.population.state, "partial");
    assert.ok(body.population.reasons.includes("page"));
    assert.equal(body.count, 5);
    assert.equal(body.mirror_ingested_at, "2026-11-01T12:00:00.000Z");
    assert.ok(body.notices.every((row) => row.type_of_notice_description === "Solicitation"));
    assert.ok(body.notices.every((row) => String(row.due_date) > "2026-11-01"));
    const ids = body.notices.map((row) => row.request_id);
    const sorted = [...ids].sort((a, b) => {
      const left = body.notices.find((row) => row.request_id === a);
      const right = body.notices.find((row) => row.request_id === b);
      return String(left.due_date).localeCompare(String(right.due_date)) || a.localeCompare(b);
    });
    assert.deepEqual(ids, sorted);
    const denied = await handleOpenSolicitations(
      new Request("https://api.cityscroll.org/open-solicitations", { method: "POST" }),
      { DB: db },
      NOW,
    );
    assert.equal(denied.status, 405);
    const workerSource = readFileSync(new URL("../src/worker.mjs", import.meta.url), "utf8");
    assert.match(workerSource, /pathname === "\/open-solicitations"\) return handleOpenSolicitations\(request, env\)/);
});

test("estimated_commodity_category is attached only when confident and never overwrites a matched category", () => {
  const rows = [
    mirrorRow({
      request_id: "20261220001",
      agency_name: "Housing Authority",
      type_of_notice_description: "Solicitation",
      short_title: "IDIQ General Plumbing Services at Various NYCHA Developments",
      due_date: "2026-12-30T10:00:00.000",
      pin: "PIN-PLUMB",
    }),
    {
      ...mirrorRow({
        request_id: "20261220002",
        agency_name: "Housing Authority",
        type_of_notice_description: "Solicitation",
        short_title: "IDIQ General Plumbing Services at Various NYCHA Developments",
        due_date: "2026-12-30T10:00:00.000",
        pin: "PIN-MATCHED",
      }),
      main_commodity_category: { status: "matched", code: "351", label: "IT Consulting", level: 3 },
    },
    mirrorRow({
      request_id: "20261220003",
      agency_name: "Parks",
      type_of_notice_description: "Solicitation",
      short_title: "General Notice Update",
      due_date: "2026-12-30T10:00:00.000",
      pin: "PIN-VAGUE",
    }),
  ];
  const doc = buildOpenSolicitationsDocument(rows, {
    now: NOW,
    sourceCount: rows.length,
    categoryModel: SYNTHETIC_CATEGORY_MODEL,
  });
  const [est, matched, vague] = doc.notices;
  assert.equal(est.estimated_commodity_category?.status, "estimated");
  assert.equal(est.estimated_commodity_category?.label, "Plumbing Services");
  assert.equal(typeof est.estimated_commodity_category?.confidence, "number");
  assert.equal(matched.main_commodity_category?.status, "matched");
  assert.equal(matched.main_commodity_category?.label, "IT Consulting");
  assert.equal(matched.estimated_commodity_category, undefined);
  assert.equal(vague.estimated_commodity_category, undefined);

  // Without an explicit model, estimation degrades gracefully to omitted.
  const withoutModel = buildOpenSolicitationsDocument(rows, { now: NOW, sourceCount: rows.length });
  assert.equal(withoutModel.notices[0].estimated_commodity_category, undefined);
  assert.equal(withoutModel.notices[1].main_commodity_category?.label, "IT Consulting");
});

test("retired static wording model routes return 404 on both site and api hosts", async () => {
  for (const url of [
    "https://cityscroll.org/data/city_wording/title_category_model.json",
    "https://cityscroll.org/data/city_wording/title_category_receipt.json",
    "https://api.cityscroll.org/data/city_wording/title_category_model.json",
    "https://api.cityscroll.org/data/city_wording/title_category_receipt.json",
  ]) {
    const res = await worker.fetch(new Request(url), {}, {});
    assert.equal(res.status, 404, url);
  }
});

test("the live list contains every still-open static notice, including standing far-future due dates the mirror never ingested", async () => {
  const floor = "2026-12-22";
  const now = new Date("2026-12-22T16:00:00.000Z");
  const standing = [
    { request_id: "20241104004", due_date: "2099-11-18T17:00:00.000", start_date: "2024-11-12T00:00:00.000", short_title: "Standing roofing", pin: "ROOF" },
    { request_id: "20200101001", due_date: "9999-12-31T00:00:00.000", start_date: "2020-01-01T00:00:00.000", short_title: "Standing list", pin: "LIST" },
    { request_id: "20260115008", due_date: "2027-06-01T12:00:00.000", start_date: "2026-01-15T00:00:00.000", short_title: "Next year", pin: "NEXT" },
    { request_id: "20260601002", due_date: "2026-12-30T12:00:00.000", start_date: "2026-06-01T00:00:00.000", short_title: "Later this year", pin: "YEAR" },
  ].map((row) => ({
    ...row,
    agency_name: "Citywide Administrative Services",
    type_of_notice_description: "Solicitation",
    category_description: "Goods",
    selection_method_description: "Competitive Sealed Bids",
    contract_amount: null,
    vendor_name: null,
  }));
  const expired = {
    request_id: "20200101099",
    due_date: "2026-12-01T00:00:00.000",
    start_date: "2020-01-01T00:00:00.000",
    agency_name: "Citywide Administrative Services",
    type_of_notice_description: "Solicitation",
    short_title: "Already due",
    pin: "OLD",
  };
  const recent = mirrorRow({
    request_id: "20261220001",
    agency_name: "Parks",
    type_of_notice_description: "Solicitation",
    short_title: "In the mirror",
    due_date: "2026-12-28T15:00:00.000",
    pin: "NEW",
  });
  const staticDoc = {
    schema: "cityscroll.money_open_solicitations.v1",
    generated_at: "2026-12-16T14:00:00.000Z",
    open_as_of: "2026-12-16",
    notices: [...standing, expired],
  };
  const db = openD1([recent]);
  const assets = {
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/data/money_open_solicitations.json") return new Response("no", { status: 404 });
      return new Response(JSON.stringify(staticDoc), { headers: { etag: "\"fixture\"" } });
    },
  };
  const response = await handleOpenSolicitations(
    new Request("https://api.cityscroll.org/open-solicitations"),
    { DB: db, ASSETS: assets },
    now,
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  const liveIds = new Set(body.notices.map((row) => row.request_id));
  const staticOpen = staticDoc.notices.filter((row) => String(row.due_date) > floor);
  for (const row of staticOpen) {
    assert.equal(liveIds.has(row.request_id), true, row.request_id);
  }
  assert.equal(liveIds.has(expired.request_id), false);
  assert.equal(liveIds.has(recent.request_id), true);
  assert.equal(body.count, staticOpen.length + 1);
});
