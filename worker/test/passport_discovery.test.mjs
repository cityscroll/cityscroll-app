// Published PASSPort requests that never appear on the City Record notice list.
//
// The daily RFx materialization already stores released requests. This snapshot
// publishes the ones that do not join a notice, and it must not treat planned,
// expired, withdrawn, stale, undated, restricted, or partial rows as open offers.
//
//   node --test worker/test/passport_discovery.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { normId } from "../src/lib/passport_join.mjs";
import { parseRfxDump, passportRfxHandoffUrl } from "../src/lib/passport_parse.mjs";
import { ensurePassportSchema } from "../src/passport.mjs";
import {
  PASSPORT_DISCOVERY_BYTE_BUDGET,
  PASSPORT_DISCOVERY_ROW_BUDGET,
  PASSPORT_DISCOVERY_SCHEMA,
  buildPassportDiscovery,
  handlePassportDiscovery,
  readPassportDiscovery,
} from "../src/passport_discovery.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const CONTRACT = JSON.parse(readFileSync(join(HERE, "fixtures/passport_discovery_contract.json"), "utf8"));

const NOW = new Date("2026-12-12T17:00:00.000Z");
const FRESH = "2026-12-12T12:00:00.000Z";
const SOURCE_STAMP = "2026-12-12T11:00:00.000Z";
const REQUEST_KEYS = [
  "agency", "category", "due", "epin", "id", "industry", "method", "name",
  "official_handoff", "release", "rfp_id", "source", "state", "type",
];
const SECRET_EMAIL = "secret-vendor@example.com";
const SECRET_PHONE = "do-not-publish-contact";

function freshMeta(extra = {}) {
  return {
    ingested_at: FRESH,
    last_ok: "true",
    last_modified: JSON.stringify({ rfx: SOURCE_STAMP, contracts: SOURCE_STAMP }),
    ...extra,
  };
}

function row(fields) {
  const epin = fields.epin;
  return {
    epin,
    epin_norm: fields.epin_norm || normId(epin),
    rfp_id: fields.rfp_id,
    procurement_name: fields.name,
    agency: fields.agency ?? "Department of Education",
    rfx_status: fields.status ?? "Released",
    release_date: fields.release ?? "12/1/2026",
    due_date: fields.due ?? "12/20/2026",
    procurement_method: fields.method,
    main_commodity: fields.category ?? "Educational Services",
    industry: fields.industry ?? "Professional Services",
    payload: JSON.stringify({
      email: SECRET_EMAIL,
      phone: SECRET_PHONE,
      contact: "Do Not Publish",
    }),
  };
}

function discoveryDb({
  meta = freshMeta(),
  rfx = [],
  notices = [],
  missingNotices = false,
} = {}) {
  const queries = [];
  const metaRows = Object.entries(meta).map(([key, value]) => ({
    key,
    value: typeof value === "string" ? value : JSON.stringify(value),
  }));
  const db = {
    queries,
    prepare(sql) {
      const q = String(sql);
      queries.push(q);
      return {
        _args: [],
        bind(...args) {
          this._args = args;
          return this;
        },
        async all() {
          if (/CREATE /i.test(q)) return { results: [] };
          if (/passport_ingest_meta/.test(q)) return { results: metaRows };
          if (/FROM notices/.test(q)) {
            if (missingNotices) throw new Error("D1_ERROR: no such table: notices");
            return { results: notices.map((pin) => ({ pin })) };
          }
          if (/FROM passport_rfx/.test(q)) {
            let stored = rfx.slice().sort((a, b) => (
              String(a.epin_norm).localeCompare(String(b.epin_norm))
              || String(a.rfp_id).localeCompare(String(b.rfp_id))
            ));
            if (/LOWER\s*\(\s*TRIM\s*\(\s*rfx_status/i.test(q)) {
              stored = stored.filter((item) => String(item.rfx_status || "").trim().toLowerCase() === "released");
            }
            if (/COUNT\s*\(\s*\*\s*\)/i.test(q)) return { results: [{ n: stored.length }] };
            const limit = this._args.length ? Number(this._args.at(-1)) : stored.length;
            if (Number.isFinite(limit)) stored = stored.slice(0, limit);
            const leak = /SELECT\s+\*/i.test(q) || /\bpayload\b/i.test(q);
            return {
              results: stored.map((item) => (leak ? { ...item } : {
                epin: item.epin,
                epin_norm: item.epin_norm,
                rfp_id: item.rfp_id,
                procurement_name: item.procurement_name,
                agency: item.agency,
                rfx_status: item.rfx_status,
                release_date: item.release_date,
                due_date: item.due_date,
                procurement_method: item.procurement_method,
                main_commodity: item.main_commodity,
                industry: item.industry,
              })),
            };
          }
          return { results: [] };
        },
        async run() {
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

function assertAllowlist(body, { rounds = false } = {}) {
  assert.equal(body.schema, PASSPORT_DISCOVERY_SCHEMA);
  assert.equal(body.schema, "cityscroll.passport_discovery.v1");
  assert.deepEqual(Object.keys(body).sort(), [
    "as_of", "coverage", "page", "requests", "schema", "source",
  ]);
  assert.deepEqual(Object.keys(body.source).sort(), [
    "ingested_at", "source_timestamp", "system",
  ]);
  assert.equal(body.source.system, "passport_public_rfx");
  assert.deepEqual(Object.keys(body.coverage).sort(), [
    "competitive_solicitations", "completed_ingest", "confirmed_open", "excluded",
    "information_requests", "omitted_over_byte_budget", "stale", "status",
  ]);
  assert.deepEqual(Object.keys(body.coverage.excluded).sort(), [
    "budget", "expired", "matched_notice", "partial", "planned", "restricted",
    "unclassified", "unknown_date", "withdrawn",
  ]);
  assert.deepEqual(Object.keys(body.page).sort(), ["limit", "next_cursor", "returned"]);
  assert.equal(body.page.returned, body.requests.length);
  for (const request of body.requests) {
    const keys = rounds
      ? [...REQUEST_KEYS, "matched_notice_request_id", "notice_pin_match"].sort()
      : REQUEST_KEYS;
    assert.deepEqual(Object.keys(request).sort(), keys);
    if (rounds) assert.equal(typeof request.notice_pin_match, "boolean");
    assert.deepEqual(Object.keys(request.official_handoff).sort(), ["href", "label"]);
    assert.equal(request.source, "passport_public_rfx");
    assert.match(request.id, /^rfx:/);
  }
}

function confirmedNames(body) {
  return body.requests.map((request) => request.name);
}

test("publisher sample round matches the parsed public dump and stays an information request", () => {
  const parsed = parseRfxDump(
    `var public_rfx_data = ${JSON.stringify([CONTRACT.publisher_row])};`,
  );
  assert.equal(parsed.length, 1);
  const source = parsed[0];
  const result = buildPassportDiscovery({
    rows: [row({
      epin: source.epin,
      rfp_id: source.rfp_id,
      name: source.procurement_name,
      agency: source.agency,
      status: source.rfx_status,
      release: source.release_date,
      due: source.due_date,
      method: source.procurement_method,
      category: source.main_commodity,
    })],
    notices: [],
    meta: freshMeta(),
    now: new Date(CONTRACT.evaluation_instant),
  });
  assert.equal(result.ok, true);
  assertAllowlist(result.body);
  assert.equal(result.body.requests.length, 1);
  const published = result.body.requests[0];
  assert.equal(published.type, CONTRACT.expected_kind);
  assert.equal(published.type, "information_request");
  assert.equal(published.rfp_id, source.rfp_id);
  assert.equal(published.epin, source.epin);
  assert.equal(published.name, source.procurement_name);
  assert.equal(published.agency, source.agency);
  assert.equal(published.category, source.main_commodity);
  assert.equal(published.method, source.procurement_method);
  assert.equal(published.state, source.rfx_status);
  assert.equal(published.release, "2026-11-10");
  assert.equal(published.due, "2026-11-24");
  assert.equal(published.id, `rfx:${normId(source.epin)}:${source.rfp_id}`);
  assert.equal(published.official_handoff.href, passportRfxHandoffUrl(source.rfp_id));
  assert.equal(published.official_handoff.label, "PASSPort solicitation");
  assert.equal(result.body.coverage.information_requests, 1);
  assert.equal(result.body.coverage.competitive_solicitations, 0);
  assert.equal(result.body.source.source_timestamp, SOURCE_STAMP);
  assert.equal(result.body.as_of, CONTRACT.evaluation_instant);
  const serialized = JSON.stringify(result.body);
  assert.equal(serialized.includes(SECRET_EMAIL), false);
  assert.equal(serialized.includes(SECRET_PHONE), false);
  assert.equal(published.industry, "Professional Services");
});

test("released education RFI and competitive proposal stay outside the notice list, with both rounds of one EPIN", () => {
  const rows = [
    row({ epin: "EDU26Y1001", rfp_id: "41001", name: "Makeup artistry instruction", method: "RFI", category: "Educational Services" }),
    row({
      epin: "OTI26P2002",
      rfp_id: "41002",
      name: "Software platform proposal",
      agency: "Office of Technology and Innovation",
      method: "Competitive Sealed Proposal",
      category: "Software",
    }),
    row({ epin: "85826P0001", rfp_id: "41011", name: "Platform round one", method: "Competitive Sealed Proposal", category: "Software" }),
    row({ epin: "85826P0001", rfp_id: "41012", name: "Platform round two", method: "Request for Proposal", category: "Software" }),
    row({ epin: "26026N0011098", rfp_id: "41020", name: "Unrelated serial", method: "RFP" }),
    row({ epin: "PLN26Y3001", rfp_id: "42001", name: "Planned classroom kits", status: "Planned", method: "RFI" }),
    row({ epin: "EXP26Y3002", rfp_id: "42002", name: "Expired catering", method: "RFI", due: "1/2/2026" }),
    row({ epin: "EXP26Y3003", rfp_id: "42003", name: "Expired status row", status: "Expired", method: "RFP" }),
    row({ epin: "WDR26Y3004", rfp_id: "42004", name: "Withdrawn mural", status: "Withdrawn", method: "RFI" }),
    row({ epin: "UNK26Y3005", rfp_id: "42005", name: "Undated translation", method: "RFI", due: "soon" }),
    row({ epin: "RST26Y3006", rfp_id: "42006", name: "Restricted security review", method: "Restricted Competitive Sealed Proposal" }),
    row({ epin: "PRT26Y3007", rfp_id: "42007", name: "Partial commodity row", method: "" }),
    row({ epin: "NOT26Y3008", rfp_id: "42008", name: "Noticed tutoring round one", method: "RFI" }),
    row({ epin: "NOT26Y3008", rfp_id: "42009", name: "Noticed tutoring round two", method: "RFI" }),
    row({ epin: "CLS26Y3010", rfp_id: "42010", name: "Closed playground", status: "Closed", method: "RFP" }),
    row({ epin: "RCV26Y3011", rfp_id: "42011", name: "Responses already received", status: "Responses Received", method: "RFP" }),
    row({ epin: "TSK26Y3012", rfp_id: "42012", name: "Task order supplies", method: "Task Order" }),
    row({ epin: "GAP26Y3013", rfp_id: "42013", name: "Spring gap due", method: "RFI", due: "3/8/2026 2:30:00 AM", release: "3/1/2026" }),
  ];
  const result = buildPassportDiscovery({
    rows,
    notices: ["NOT26Y3008A001", "26026N0011014"],
    meta: freshMeta(),
    now: NOW,
  });
  assert.equal(result.ok, true);
  const body = result.body;
  assertAllowlist(body);
  assert.equal(body.coverage.status, "complete");
  assert.equal(body.coverage.completed_ingest, true);
  assert.equal(body.coverage.stale, false);
  const names = confirmedNames(body);
  assert.deepEqual(names.slice().sort(), [
    "Makeup artistry instruction",
    "Platform round one",
    "Platform round two",
    "Software platform proposal",
    "Unrelated serial",
  ]);
  const byName = Object.fromEntries(body.requests.map((request) => [request.name, request]));
  assert.equal(byName["Makeup artistry instruction"].type, "information_request");
  assert.equal(byName["Software platform proposal"].type, "competitive_solicitation");
  assert.notEqual(byName["Makeup artistry instruction"].id, byName["Software platform proposal"].id);
  assert.equal(byName["Platform round one"].type, "competitive_solicitation");
  assert.equal(byName["Platform round two"].type, "competitive_solicitation");
  assert.equal(byName["Platform round one"].epin, byName["Platform round two"].epin);
  assert.notEqual(byName["Platform round one"].id, byName["Platform round two"].id);
  assert.notEqual(byName["Platform round one"].rfp_id, byName["Platform round two"].rfp_id);
  assert.equal(body.coverage.information_requests, 1);
  assert.equal(body.coverage.competitive_solicitations, 4);
  assert.equal(body.coverage.confirmed_open, 5);
  assert.equal(body.coverage.excluded.planned, 1);
  assert.ok(body.coverage.excluded.expired >= 2);
  assert.equal(body.coverage.excluded.withdrawn, 1);
  assert.ok(body.coverage.excluded.unknown_date >= 2);
  assert.equal(body.coverage.excluded.restricted, 1);
  assert.equal(body.coverage.excluded.partial, 1);
  assert.equal(body.coverage.excluded.matched_notice, 2);
  assert.equal(body.coverage.excluded.unclassified, 1);
  const rejected = [
    "Planned classroom kits", "Expired catering", "Expired status row", "Withdrawn mural",
    "Undated translation", "Restricted security review", "Partial commodity row",
    "Noticed tutoring round one", "Noticed tutoring round two", "Closed playground",
    "Responses already received", "Task order supplies", "Spring gap due",
  ];
  for (const name of rejected) assert.equal(names.includes(name), false, name);
  const serialized = JSON.stringify(body);
  assert.equal(serialized.includes(SECRET_EMAIL), false);
  assert.equal(serialized.includes(SECRET_PHONE), false);
});

test("paging keeps ties stable and counts the full confirmed set", () => {
  const rows = ["EDUA", "EDUB", "EDUC"].map((epin, index) => row({
    epin,
    rfp_id: `700${index + 1}`,
    name: `Tied offer ${epin}`,
    method: index === 0 ? "RFI" : "Competitive Sealed Bid",
    release: "12/1/2026 9:00:00 AM",
    due: "12/20/2026 3:00:00 PM",
  }));
  const first = buildPassportDiscovery({ rows, notices: [], meta: freshMeta(), now: NOW, limit: 2 });
  assert.equal(first.ok, true);
  assert.equal(first.body.page.limit, 2);
  assert.equal(first.body.page.returned, 2);
  assert.equal(first.body.coverage.confirmed_open, 3);
  assert.equal(first.body.coverage.information_requests, 1);
  assert.equal(first.body.coverage.competitive_solicitations, 2);
  assert.ok(first.body.page.next_cursor);
  const second = buildPassportDiscovery({
    rows,
    notices: [],
    meta: freshMeta(),
    now: NOW,
    limit: 2,
    cursor: first.body.page.next_cursor,
  });
  assert.equal(second.ok, true);
  assert.equal(second.body.requests.length, 1);
  assert.equal(second.body.page.next_cursor, null);
  assert.equal(second.body.coverage.confirmed_open, 3);
  const ids = [...first.body.requests, ...second.body.requests].map((request) => request.id);
  assert.deepEqual(ids, [
    "rfx:EDUA:7001",
    "rfx:EDUB:7002",
    "rfx:EDUC:7003",
  ]);
  assert.equal(new Set(ids).size, 3);
});

test("New York spring-forward keeps 1:30 AM open and rejects a gap or an ambiguous wall time", () => {
  const open = row({
    epin: "DSTOPEN01",
    rfp_id: "8001",
    name: "Before the jump",
    method: "RFI",
    release: "3/1/2026 9:00:00 AM",
    due: "3/8/2026 1:30:00 AM",
  });
  const gap = row({
    epin: "DSTGAP0001",
    rfp_id: "8002",
    name: "Missing half hour",
    method: "RFI",
    release: "3/1/2026 9:00:00 AM",
    due: "3/8/2026 2:30:00 AM",
  });
  const ambiguous = row({
    epin: "DSTAMB0001",
    rfp_id: "8003",
    name: "Repeated half hour",
    method: "RFP",
    release: "10/1/2026 9:00:00 AM",
    due: "11/1/2026 1:30:00 AM",
  });
  const during = buildPassportDiscovery({
    rows: [open, gap, ambiguous],
    notices: [],
    meta: freshMeta({ ingested_at: "2026-03-08T05:00:00.000Z" }),
    now: new Date("2026-03-08T06:00:00.000Z"),
  });
  assert.equal(during.ok, true);
  assert.deepEqual(confirmedNames(during.body), ["Before the jump"]);
  assert.equal(during.body.requests[0].type, "information_request");
  assert.equal(during.body.coverage.excluded.unknown_date, 2);
  assert.equal(during.body.as_of, "2026-03-08T06:00:00.000Z");

  const later = buildPassportDiscovery({
    rows: [open],
    notices: [],
    meta: freshMeta({ ingested_at: "2026-03-08T05:00:00.000Z" }),
    now: new Date("2026-03-08T06:45:00.000Z"),
  });
  assert.deepEqual(confirmedNames(later.body), []);
  assert.equal(later.body.coverage.excluded.expired, 1);
});

test("byte and row budgets stay honest and never exceed the byte cap", () => {
  const rows = [1, 2, 3].map((n) => row({
    epin: `BUD26Y000${n}`,
    rfp_id: `900${n}`,
    name: `Budgeted offer ${n} ${"x".repeat(400)}`,
    method: "RFI",
  }));
  const roomy = buildPassportDiscovery({
    rows,
    notices: [],
    meta: freshMeta(),
    now: NOW,
    limit: 1,
    byteBudget: 100000,
  });
  const oneRequestBytes = Buffer.byteLength(JSON.stringify(roomy.body));
  const tight = buildPassportDiscovery({
    rows,
    notices: [],
    meta: freshMeta(),
    now: NOW,
    limit: 3,
    byteBudget: oneRequestBytes + 256,
  });
  assert.equal(tight.ok, true);
  assert.ok(tight.body.requests.length >= 1);
  assert.ok(tight.body.requests.length < 3);
  assert.ok(Buffer.byteLength(JSON.stringify(tight.body)) <= oneRequestBytes + 256);
  assert.equal(tight.body.coverage.confirmed_open, 3);
  assert.equal(tight.body.coverage.status, "bounded");
  assert.ok(tight.body.coverage.omitted_over_byte_budget >= 1);

  const alone = buildPassportDiscovery({
    rows: rows.slice(0, 1),
    notices: [],
    meta: freshMeta(),
    now: NOW,
    byteBudget: 100000,
  });
  const aloneBytes = Buffer.byteLength(JSON.stringify(alone.body));
  const tiny = buildPassportDiscovery({
    rows: rows.slice(0, 1),
    notices: [],
    meta: freshMeta(),
    now: NOW,
    byteBudget: aloneBytes - 1,
  });
  assert.equal(tiny.body.requests.length, 0);
  assert.ok(Buffer.byteLength(JSON.stringify(tiny.body)) <= aloneBytes - 1);
  assert.ok(tiny.body.coverage.omitted_over_byte_budget >= 1);
  assert.equal(JSON.stringify(tiny.body).includes("Budgeted offer"), false);
  assert.ok(tiny.body.page.next_cursor);

  const scanned = buildPassportDiscovery({
    rows,
    notices: [],
    meta: freshMeta(),
    now: NOW,
    rowBudget: 2,
  });
  assert.equal(scanned.body.coverage.status, "bounded");
  assert.equal(scanned.body.coverage.excluded.budget, 1);
  assert.equal(scanned.body.coverage.confirmed_open, 2);
  assert.equal(scanned.body.requests.some((request) => request.epin === "BUD26Y0003"), false);
});

test("missing materialization, interrupted refresh, stale age, and partial import confirm nothing", () => {
  const kept = [row({ epin: "EDU26Y1001", rfp_id: "41001", name: "Makeup artistry instruction", method: "RFI" })];
  const cases = [
    ["unavailable", { meta: null, noticesAvailable: false }],
    ["interrupted", { meta: freshMeta({ last_ok: "false" }) }],
    ["stale", { meta: freshMeta({ ingested_at: "2026-12-09T00:00:00.000Z" }) }],
    ["partial", { meta: freshMeta({ rfx_import: "partial" }) }],
  ];
  for (const [status, extra] of cases) {
    const result = buildPassportDiscovery({ rows: kept, notices: [], now: NOW, ...extra });
    assert.equal(result.ok, true, status);
    assert.equal(result.body.coverage.status, status);
    assert.deepEqual(result.body.requests, []);
    assert.equal(result.body.coverage.confirmed_open, 0);
    assert.equal(result.body.coverage.information_requests, 0);
    assert.equal(result.body.coverage.competitive_solicitations, 0);
    const serialized = JSON.stringify(result.body);
    assert.equal(serialized.includes("Makeup artistry instruction"), false);
    assert.equal(serialized.includes(SECRET_EMAIL), false);
    assert.equal(serialized.includes(SECRET_PHONE), false);
  }
});

test("GET /passport-discovery reads the materialized tables and does not call upstream", async () => {
  const db = discoveryDb({
    rfx: [row({ epin: "EDU26Y1001", rfp_id: "41001", name: "Makeup artistry instruction", method: "RFI" })],
    notices: [],
  });
  const originalFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = () => {
    fetched += 1;
    throw new Error("resident upstream read");
  };
  try {
    const response = await handlePassportDiscovery(
      new Request("https://api.cityscroll.org/passport-discovery"),
      { DB: db },
      { now: NOW },
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /application\/json/);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.match(response.headers.get("cache-control"), /max-age=300/);
    const body = await response.json();
    assertAllowlist(body);
    assert.deepEqual(confirmedNames(body), ["Makeup artistry instruction"]);
    assert.equal(fetched, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
  const rfxQueries = db.queries.filter((sql) => /FROM passport_rfx/i.test(sql));
  assert.ok(rfxQueries.length >= 1);
  for (const sql of rfxQueries) {
    assert.equal(/\bpayload\b/i.test(sql), false);
    assert.equal(/SELECT\s+\*/i.test(sql), false);
  }
  const listSql = rfxQueries.filter((sql) => /SELECT\s+epin\b/i.test(sql));
  assert.ok(listSql.length >= 1);
  for (const sql of listSql) assert.match(sql, /\bindustry\b/i);
  assert.equal(JSON.stringify(db.queries).includes(SECRET_EMAIL), false);
});

test("missing D1 and a missing notice table stay unavailable without payloads", async () => {
  const missing = await handlePassportDiscovery(
    new Request("https://api.cityscroll.org/passport-discovery"),
    {},
    { now: NOW },
  );
  assert.equal(missing.status, 200);
  const missingBody = await missing.json();
  assert.equal(missingBody.coverage.status, "unavailable");
  assert.deepEqual(missingBody.requests, []);
  assert.equal(missingBody.coverage.completed_ingest, false);

  const db = discoveryDb({
    rfx: [row({ epin: "EDU26Y1001", rfp_id: "41001", name: "Makeup artistry instruction", method: "RFI" })],
    missingNotices: true,
  });
  const unread = await readPassportDiscovery({ DB: db }, { now: NOW });
  assert.equal(unread.ok, true);
  assert.equal(unread.body.coverage.status, "unavailable");
  assert.deepEqual(unread.body.requests, []);
  assert.equal(JSON.stringify(unread.body).includes("Makeup artistry instruction"), false);
  assert.equal(JSON.stringify(unread.body).includes(SECRET_EMAIL), false);
});

test("round discovery retains individual PIN overlaps and pages by the full round key", async () => {
  const epin = "EDU26Y1001";
  const rfx = [
    row({ epin, rfp_id: "41003", due: "12/21/2026", method: "RFP" }),
    row({ epin, rfp_id: "41002", method: "RFI" }),
    row({ epin, rfp_id: "41001", name: "Training services information request", method: "RFI" }),
    row({ epin, rfp_id: "41004", status: "Withdrawn", method: "RFI" }),
    row({ epin, rfp_id: "41005", due: "12/11/2026", method: "RFI" }),
    row({ epin, rfp_id: "41006", due: "unknown", method: "RFI" }),
    row({ epin, rfp_id: "41007", method: "Restricted RFI" }),
    row({ epin: "EDU26Y1002", rfp_id: "41008", method: "RFI" }),
    row({ epin: "EDU26Y1003", rfp_id: "41009", method: "RFI" }),
  ];
  const db = discoveryDb({ rfx, notices: [epin] });
  const get = async (query, opts = {}) => {
    const response = await handlePassportDiscovery(
      new Request(`https://api.cityscroll.org/passport-discovery?${query}`),
      { DB: db },
      { now: NOW, ...opts },
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "public, max-age=300");
    return response.json();
  };
  const traverse = async () => {
    const seen = [];
    let cursor;
    for (let page = 0; page < 6; page += 1) {
      const query = new URLSearchParams({ include: "rounds", limit: "1" });
      if (cursor) query.set("cursor", cursor);
      const body = await get(query);
      if (!cursor) assert.equal(body.requests[0]?.id, "rfx:EDU26Y1001:41001");
      assertAllowlist(body, { rounds: true });
      assert.deepEqual(body.source, {
        system: "passport_public_rfx", ingested_at: FRESH, source_timestamp: SOURCE_STAMP,
      });
      assert.deepEqual(body.coverage, {
        status: "complete",
        completed_ingest: true,
        stale: false,
        information_requests: 4,
        competitive_solicitations: 1,
        confirmed_open: 5,
        excluded: {
          planned: 0, expired: 1, withdrawn: 0, unknown_date: 1, restricted: 1,
          partial: 0, matched_notice: 0, unclassified: 0, budget: 0,
        },
        omitted_over_byte_budget: 0,
      });
      seen.push(...body.requests);
      cursor = body.page.next_cursor;
      if (!cursor) return seen;
    }
    assert.fail("round pagination did not terminate");
  };
  const rounds = await traverse();
  assert.deepEqual(rounds.map(({ id, due, notice_pin_match }) => [id, due, notice_pin_match]), [
    ["rfx:EDU26Y1001:41001", "2026-12-20", true],
    ["rfx:EDU26Y1001:41002", "2026-12-20", true],
    ["rfx:EDU26Y1002:41008", "2026-12-20", false],
    ["rfx:EDU26Y1003:41009", "2026-12-20", false],
    ["rfx:EDU26Y1001:41003", "2026-12-21", true],
  ]);
  assert.deepEqual(rounds[0], {
    id: "rfx:EDU26Y1001:41001",
    type: "information_request",
    source: "passport_public_rfx",
    rfp_id: "41001",
    epin,
    name: "Training services information request",
    agency: "Department of Education",
    category: "Educational Services",
    industry: "Professional Services",
    method: "RFI",
    state: "Released",
    release: "2026-12-01",
    due: "2026-12-20",
    official_handoff: {
      href: "https://passport.cityofnewyork.us/page.aspx/en/bpm/process_manage_extranet/41001",
      label: "PASSPort solicitation",
    },
    notice_pin_match: true,
    matched_notice_request_id: null,
  });
  assert.deepEqual(await traverse(), rounds);
  assert.equal(db.queries.length, 10 * 4);
  assert.ok(db.queries.every((sql) => /^SELECT\b/.test(sql)));

  const firstDefault = await get("limit=1");
  assertAllowlist(firstDefault);
  const {
    notice_pin_match: overlap,
    matched_notice_request_id: withheldRequestId,
    ...unmatched
  } = rounds[2];
  assert.equal(withheldRequestId, null);
  assert.equal(overlap, false);
  assert.deepEqual(firstDefault.requests, [unmatched]);
  assert.equal(firstDefault.coverage.excluded.matched_notice, 6);
  const legacyCursor = Buffer.from(JSON.stringify({
    d: Date.parse("2026-12-21T04:59:59.999Z"),
    r: Date.parse("2026-12-01T05:00:00.000Z"),
    e: "EDU26Y1002",
    f: "41008",
  })).toString("base64url");
  assert.deepEqual(firstDefault.page, { limit: 1, returned: 1, next_cursor: legacyCursor });
  const nextDefault = await get(`limit=1&cursor=${legacyCursor}`);
  assertAllowlist(nextDefault);
  assert.deepEqual(nextDefault.page, { limit: 1, returned: 1, next_cursor: null });
  assert.deepEqual(nextDefault.requests.map(({ id }) => id), ["rfx:EDU26Y1003:41009"]);

  const firstRound = await get("include=rounds&limit=1");
  const reads = db.queries.length;
  for (const [query, error] of [
    ["include=", "invalid_include"],
    ["include=other", "invalid_include"],
    ["include=rounds&include=rounds", "invalid_include"],
    ["include=rounds&cursor=not-a-cursor", "invalid_cursor"],
    [`include=rounds&cursor=${legacyCursor}`, "invalid_cursor"],
    [`cursor=${firstRound.page.next_cursor}`, "invalid_cursor"],
  ]) {
    const response = await handlePassportDiscovery(
      new Request(`https://api.cityscroll.org/passport-discovery?${query}`),
      { DB: db },
      { now: NOW },
    );
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { schema: PASSPORT_DISCOVERY_SCHEMA, error });
  }
  assert.equal(db.queries.length, reads);

  const scanned = await get("include=rounds", { rowBudget: 3 });
  assert.equal(scanned.coverage.status, "bounded");
  assert.equal(scanned.coverage.excluded.budget, 5);
  assert.deepEqual(scanned.requests, [rounds[0], rounds[1], rounds[4]]);
  const capped = await get("include=rounds&limit=2", { byteBudget: Buffer.byteLength(JSON.stringify(firstRound)) });
  assert.equal(capped.coverage.status, "bounded");
  assert.equal(capped.coverage.omitted_over_byte_budget, 1);
  assert.deepEqual(capped.requests, [rounds[0]]);
  assert.ok(Buffer.byteLength(JSON.stringify(capped)) <= Buffer.byteLength(JSON.stringify(firstRound)));
  const nextRound = await get(`include=rounds&limit=1&cursor=${capped.page.next_cursor}`);
  assert.deepEqual(nextRound.requests, [rounds[1]]);
});

test("round discovery withholds rows when a required materialization is missing or unusable", async () => {
  const cases = [
    ["unavailable", {}],
    ["unavailable", { DB: { prepare() { throw new Error("D1 offline"); } } }],
    ["unavailable", { DB: discoveryDb({ missingNotices: true }) }],
    ["partial", { DB: discoveryDb({ meta: freshMeta({ rfx_import: "partial" }) }) }],
    ["interrupted", { DB: discoveryDb({ meta: freshMeta({ last_ok: "false" }) }) }],
    ["stale", { DB: discoveryDb({ meta: freshMeta({ ingested_at: "2026-12-09T00:00:00.000Z" }) }) }],
  ];
  for (const [status, env] of cases) {
    const response = await handlePassportDiscovery(
      new Request("https://api.cityscroll.org/passport-discovery?include=rounds"),
      env,
      { now: NOW },
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assertAllowlist(body, { rounds: true });
    assert.equal(body.coverage.status, status);
    assert.equal(body.coverage.stale, status === "stale");
    assert.equal(body.coverage.completed_ingest, false);
    assert.equal(body.coverage.confirmed_open, 0);
    assert.deepEqual(body.page, { limit: 25, returned: 0, next_cursor: null });
    assert.deepEqual(body.requests, []);
  }
});

test("invalid paging and unsupported methods are refused", async () => {
  const db = discoveryDb();
  for (const limit of ["0", "51", "nope", "1.5"]) {
    const response = await handlePassportDiscovery(
      new Request(`https://api.cityscroll.org/passport-discovery?limit=${limit}`),
      { DB: db },
      { now: NOW },
    );
    assert.equal(response.status, 400, limit);
    const body = await response.json();
    assert.equal(body.schema, PASSPORT_DISCOVERY_SCHEMA);
    assert.equal(body.error, "invalid_limit");
  }
  const badCursor = await handlePassportDiscovery(
    new Request("https://api.cityscroll.org/passport-discovery?cursor=not-a-cursor"),
    { DB: db },
    { now: NOW },
  );
  assert.equal(badCursor.status, 400);
  assert.equal((await badCursor.json()).error, "invalid_cursor");
  const posted = await handlePassportDiscovery(
    new Request("https://api.cityscroll.org/passport-discovery", { method: "POST" }),
    { DB: db },
    { now: NOW },
  );
  assert.equal(posted.status, 405);
  const options = await handlePassportDiscovery(
    new Request("https://api.cityscroll.org/passport-discovery", { method: "OPTIONS" }),
    { DB: db },
    { now: NOW },
  );
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("access-control-allow-origin"), "*");
});

function sqlitePassportDb() {
  const sqlite = new DatabaseSync(":memory:");
  const queries = [];
  const db = {
    queries,
    prepare(sql) {
      const text = String(sql);
      let args = [];
      const runStatement = () => sqlite.prepare(text);
      const api = {
        bind(...values) {
          args = values;
          return api;
        },
        async run() {
          queries.push({ sql: text, args: args.slice() });
          runStatement().run(...args);
          return { success: true };
        },
        async all() {
          queries.push({ sql: text, args: args.slice() });
          return { results: runStatement().all(...args) };
        },
        async first() {
          queries.push({ sql: text, args: args.slice() });
          return runStatement().get(...args) ?? null;
        },
      };
      return api;
    },
    async batch(statements) {
      for (const statement of statements) await statement.run();
      return [];
    },
  };
  return { sqlite, db };
}

function collectPure(rows, notices) {
  const ids = [];
  let cursor = null;
  for (let guard = 0; guard < 80; guard += 1) {
    const result = buildPassportDiscovery({
      rows,
      notices,
      meta: freshMeta(),
      now: NOW,
      limit: 50,
      cursor,
    });
    assert.equal(result.ok, true);
    ids.push(...result.body.requests.map((request) => request.id));
    cursor = result.body.page.next_cursor;
    if (!cursor) return { ids, body: result.body };
  }
  assert.fail("pure discovery cursor did not finish");
}

test("released rows past a low-EPIN crowd stay inside the bounded candidate window", async () => {
  const released = [
    row({
      epin: "26026N0011098",
      rfp_id: "6101",
      name: "Historical collision solicitation",
      method: "RFP",
    }),
    row({
      epin: "85826P0001",
      rfp_id: "6102",
      name: "Platform round one",
      method: "Competitive Sealed Proposal",
      status: "released",
    }),
    row({
      epin: "85826P0001",
      rfp_id: "6103",
      name: "Platform round two",
      method: "Request for Proposal",
    }),
    row({ epin: "77111P001", rfp_id: "6104", name: "Ambiguous prefix first", method: "RFP" }),
    row({ epin: "77111P002", rfp_id: "6105", name: "Ambiguous prefix second", method: "RFP" }),
    row({
      epin: "M000000",
      rfp_id: "7000",
      name: "Late information request",
      method: "RFI",
      status: " \tReleased\t ",
    }),
    row({
      epin: "M000001",
      rfp_id: "7001",
      name: "Late competitive proposal",
      method: "Competitive Sealed Bid",
      status: "RELEASED",
    }),
    row({ epin: "M000002", rfp_id: "7002", name: "Exact noticed request", method: "RFP" }),
    row({ epin: "M000003", rfp_id: "7003", name: "Suffix noticed request", method: "RFI" }),
    row({
      epin: "M000004",
      rfp_id: "7004",
      name: "Future release",
      method: "RFI",
      release: "12/20/2026",
      due: "1/15/2027",
    }),
    row({
      epin: "M000005",
      rfp_id: "7005",
      name: "Restricted method",
      method: "Restricted Competitive Sealed Proposal",
    }),
    row({ epin: "M000006", rfp_id: "7006", name: "Past due released", method: "RFI", due: "1/2/2026" }),
    row({ epin: "M000007", rfp_id: "7007", name: "Undated released", method: "RFI", due: "soon" }),
    row({ epin: "M000008", rfp_id: "7008", name: "Partial released", method: "" }),
    row({ epin: "M000009", rfp_id: "7009", name: "Unclassified released", method: "Task Order" }),
  ];
  const named = released.length;
  const overflow = 40;
  const fillers = PASSPORT_DISCOVERY_ROW_BUDGET - named + overflow;
  for (let index = 0; index < fillers; index += 1) {
    const n = index + named - 5;
    const epin = `M${String(n).padStart(6, "0")}`;
    const beyond = index >= PASSPORT_DISCOVERY_ROW_BUDGET - named;
    released.push(row({
      epin,
      rfp_id: `8${String(n).padStart(5, "0")}`,
      name: beyond && index === PASSPORT_DISCOVERY_ROW_BUDGET - named
        ? "Unscanned released tail"
        : `Filler ${epin}`,
      method: "RFI",
    }));
  }
  const crowd = [];
  for (let index = 0; index < PASSPORT_DISCOVERY_ROW_BUDGET + 1; index += 1) {
    const epin = `A${String(index).padStart(6, "0")}`;
    crowd.push(row({
      epin,
      rfp_id: `C${String(index).padStart(5, "0")}`,
      name: "Planned crowd row",
      status: index % 2 === 0 ? " Planned " : "EXPIRED",
      method: "RFI",
    }));
  }
  const notices = ["26026N0011014", "M000002", "M000003A001", "77111P00"];
  const admitted = released.slice().sort((left, right) => (
    String(left.epin_norm).localeCompare(String(right.epin_norm))
    || String(left.rfp_id).localeCompare(String(right.rfp_id))
  )).slice(0, PASSPORT_DISCOVERY_ROW_BUDGET);
  const pure = collectPure(admitted, notices);
  assert.equal(pure.body.coverage.excluded.budget, 0);
  assert.equal(pure.body.coverage.excluded.planned, 1);
  assert.notEqual(released.length - PASSPORT_DISCOVERY_ROW_BUDGET, 1);

  const { sqlite, db } = sqlitePassportDb();
  try {
    await ensurePassportSchema({ DB: db });
    sqlite.exec("CREATE TABLE notices (pin TEXT)");
    const insertNotice = sqlite.prepare("INSERT INTO notices (pin) VALUES (?)");
    const insertMeta = sqlite.prepare("INSERT INTO passport_ingest_meta (key, value) VALUES (?, ?)");
    const insertRfx = sqlite.prepare(`INSERT INTO passport_rfx (
      epin, epin_norm, rfp_id, procurement_name, agency, rfx_status, release_date,
      due_date, procurement_method, main_commodity, industry, payload, ingested_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    sqlite.exec("BEGIN");
    for (const [key, value] of Object.entries(freshMeta())) insertMeta.run(key, value);
    for (const pin of notices) insertNotice.run(pin);
    for (const item of [...crowd, ...released]) {
      insertRfx.run(
        item.epin,
        item.epin_norm,
        item.rfp_id,
        item.procurement_name,
        item.agency,
        item.rfx_status,
        item.release_date,
        item.due_date,
        item.procurement_method,
        item.main_commodity,
        item.industry,
        item.payload,
        FRESH,
      );
    }
    sqlite.exec("COMMIT");

    const originalFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = () => {
      fetched += 1;
      throw new Error("resident upstream read");
    };
    const ids = [];
    const requests = [];
    let cursor = null;
    let first = null;
    let previous = null;
    try {
      for (let guard = 0; guard < 80; guard += 1) {
        const url = new URL("https://api.cityscroll.org/passport-discovery");
        url.searchParams.set("limit", "50");
        if (cursor) url.searchParams.set("cursor", cursor);
        const response = await handlePassportDiscovery(new Request(url), { DB: db }, { now: NOW });
        assert.equal(response.status, 200);
        const body = await response.json();
        assertAllowlist(body);
        assert.ok(Buffer.byteLength(JSON.stringify(body)) <= PASSPORT_DISCOVERY_BYTE_BUDGET);
        assert.equal(body.coverage.completed_ingest, true);
        assert.equal(body.coverage.stale, false);
        assert.equal(body.coverage.status, "bounded");
        if (!first) first = body;
        else {
          assert.equal(body.coverage.confirmed_open, first.coverage.confirmed_open);
          assert.equal(body.coverage.information_requests, first.coverage.information_requests);
          assert.equal(body.coverage.competitive_solicitations, first.coverage.competitive_solicitations);
          assert.deepEqual(body.coverage.excluded, first.coverage.excluded);
        }
        if (previous) {
          const seen = new Set(ids);
          for (const request of body.requests) assert.equal(seen.has(request.id), false);
        }
        ids.push(...body.requests.map((request) => request.id));
        requests.push(...body.requests);
        previous = body.page.next_cursor;
        cursor = body.page.next_cursor;
        if (!cursor) break;
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.equal(fetched, 0);
    assert.equal(cursor, null);
    assert.deepEqual(ids, pure.ids);
    assert.equal(new Set(ids).size, ids.length);

    const again = [];
    cursor = null;
    for (let guard = 0; guard < 80; guard += 1) {
      const url = new URL("https://api.cityscroll.org/passport-discovery");
      url.searchParams.set("limit", "50");
      if (cursor) url.searchParams.set("cursor", cursor);
      const response = await handlePassportDiscovery(new Request(url), { DB: db }, { now: NOW });
      const body = await response.json();
      again.push(...body.requests.map((request) => request.id));
      cursor = body.page.next_cursor;
      if (!cursor) break;
    }
    assert.deepEqual(again, ids);

    const byName = Object.fromEntries(requests.map((request) => [request.name, request]));
    assert.equal(byName["Late information request"].type, "information_request");
    assert.equal(byName["Late information request"].state.trim().toLowerCase(), "released");
    assert.equal(byName["Late competitive proposal"].type, "competitive_solicitation");
    assert.equal(byName["Historical collision solicitation"].type, "competitive_solicitation");
    assert.equal(byName["Platform round one"].type, "competitive_solicitation");
    assert.equal(byName["Platform round two"].type, "competitive_solicitation");
    assert.notEqual(byName["Platform round one"].id, byName["Platform round two"].id);
    assert.equal(byName["Ambiguous prefix second"].type, "competitive_solicitation");
    assert.equal(byName["Historical collision solicitation"].id, "rfx:26026N0011098:6101");
    for (const name of [
      "Ambiguous prefix first",
      "Exact noticed request",
      "Suffix noticed request",
      "Future release",
      "Restricted method",
      "Past due released",
      "Undated released",
      "Partial released",
      "Unclassified released",
      "Unscanned released tail",
      "Planned crowd row",
    ]) {
      assert.equal(Object.hasOwn(byName, name), false, name);
    }
    assert.equal(first.coverage.excluded.planned, pure.body.coverage.excluded.planned);
    assert.equal(first.coverage.excluded.expired, pure.body.coverage.excluded.expired);
    assert.equal(first.coverage.excluded.matched_notice, pure.body.coverage.excluded.matched_notice);
    assert.equal(first.coverage.excluded.restricted, 1);
    assert.equal(first.coverage.excluded.partial, 1);
    assert.equal(first.coverage.excluded.unclassified, 1);
    assert.equal(first.coverage.excluded.unknown_date, 1);
    assert.equal(first.coverage.excluded.withdrawn, 0);
    assert.equal(first.coverage.excluded.planned, 1);
    assert.equal(first.coverage.confirmed_open, pure.body.coverage.confirmed_open);
    assert.equal(first.coverage.information_requests, pure.body.coverage.information_requests);
    assert.equal(first.coverage.competitive_solicitations, pure.body.coverage.competitive_solicitations);
    assert.equal(first.coverage.excluded.budget, released.length - PASSPORT_DISCOVERY_ROW_BUDGET);
    assert.ok(first.coverage.excluded.budget > 1);
    const serialized = JSON.stringify(first);
    assert.equal(serialized.includes(SECRET_EMAIL), false);
    assert.equal(serialized.includes(SECRET_PHONE), false);
    assert.ok(requests.every((request) => request.industry === "Professional Services"));

    const rowReads = db.queries.filter((query) => /SELECT\s+epin\b/i.test(query.sql) && /passport_rfx/i.test(query.sql));
    assert.ok(rowReads.length >= 1);
    for (const query of rowReads) {
      assert.match(query.sql, /LOWER\s*\(\s*TRIM\s*\(\s*rfx_status/i);
      assert.match(query.sql, /LIMIT \?/i);
      assert.equal(query.args.at(-1), PASSPORT_DISCOVERY_ROW_BUDGET);
      assert.equal(/\bpayload\b/i.test(query.sql), false);
      assert.match(query.sql, /\bindustry\b/i);
      assert.equal(/SELECT\s+\*/i.test(query.sql), false);
    }
    const counts = db.queries.filter((query) => /COUNT\s*\(\s*\*\s*\)/i.test(query.sql) && /passport_rfx/i.test(query.sql));
    assert.ok(counts.length >= 1);
    for (const query of counts) {
      assert.match(query.sql, /LOWER\s*\(\s*TRIM\s*\(\s*rfx_status/i);
      assert.equal(/LIMIT/i.test(query.sql), false);
    }
  } finally {
    sqlite.close();
  }
});

test("the route reuses the materialized reader and is registered as snapshot-only", () => {
  const discovery = readFileSync(join(ROOT, "worker/src/passport_discovery.mjs"), "utf8");
  const worker = readFileSync(join(ROOT, "worker/src/worker.mjs"), "utf8");
  const policy = JSON.parse(readFileSync(join(ROOT, "architecture/resident-read-policy.json"), "utf8"));
  const folio = readFileSync(join(ROOT, "ARCHITECTURE.md"), "utf8");
  assert.equal(/\bfetch\s*\(/.test(discovery), false);
  assert.equal(discovery.includes("a0333-passportpublic"), false);
  assert.equal(discovery.includes("payload"), false);
  assert.match(discovery, /ensurePassportSchema/);
  assert.match(discovery, /readPassportIngestMeta/);
  assert.match(discovery, /passportIngestIsStale/);
  assert.match(discovery, /passportSourceSystemId/);
  assert.match(discovery, /joinPinToEpin/);
  assert.match(discovery, /parseUsDate/);
  assert.match(discovery, /parseDeadlineValue/);
  assert.match(discovery, /passportPublicOfficialSource/);
  assert.match(worker, /pathname === "\/passport-discovery"/);
  assert.ok(policy.first_party_routes.snapshot_only.includes("/passport-discovery"));
  assert.equal(policy.first_party_routes.temporary_debt.includes("/passport-discovery"), false);
  assert.match(folio, /\/passport-discovery/);
  assert.match(folio, /worker\/test\/passport_discovery\.test\.mjs/);
});

test("coverage.stale is true whenever the stored source timestamp is more than 36 hours behind", () => {
  const openRow = row({
    epin: "00226P0001",
    rfp_id: "49001",
    name: "TOD Graphic Design Consultant",
    agency: "Department of City Planning",
    method: "RFP",
    release: "12/20/2026",
    due: "1/20/2027",
  });

  // Fresh ingest timestamp (12:00 UTC) with a three-day-old publisher file (Sat, 19 Dec 05:37:01 GMT)
  // must report stale: true and withhold rows.
  const incident = buildPassportDiscovery({
    rows: [openRow],
    notices: [],
    meta: freshMeta({
      ingested_at: "2026-12-22T12:00:00.000Z",
      last_modified: JSON.stringify({
        rfx: "Sat, 19 Dec 2026 05:37:01 GMT",
        contracts: "Sat, 19 Dec 2026 05:37:01 GMT",
      }),
    }),
    now: new Date("2026-12-22T12:00:00.000Z"),
  });
  assert.equal(incident.ok, true);
  assert.equal(incident.body.coverage.stale, true);
  assert.equal(incident.body.coverage.status, "stale");
  assert.equal(incident.body.coverage.completed_ingest, false);
  assert.equal(incident.body.source.source_timestamp, "Sat, 19 Dec 2026 05:37:01 GMT");
  assert.deepEqual(incident.body.requests, []);

  // Boundary at exactly 36 hours stays fresh; 36 hours + 1 second flips stale to true.
  const publisherNow = new Date("2026-12-22T05:37:01.000Z");
  const exact36h = buildPassportDiscovery({
    rows: [openRow],
    notices: [],
    meta: freshMeta({
      ingested_at: publisherNow.toISOString(),
      last_modified: JSON.stringify({ rfx: "Sun, 20 Dec 2026 17:37:01 GMT" }),
    }),
    now: publisherNow,
  });
  assert.equal(exact36h.body.coverage.stale, false);
  assert.equal(exact36h.body.coverage.status, "complete");
  assert.equal(exact36h.body.requests.length, 1);

  const over36h = buildPassportDiscovery({
    rows: [openRow],
    notices: [],
    meta: freshMeta({
      ingested_at: publisherNow.toISOString(),
      last_modified: JSON.stringify({ rfx: "Sun, 20 Dec 2026 17:37:00 GMT" }),
    }),
    now: publisherNow,
  });
  assert.equal(over36h.body.coverage.stale, true);
  assert.equal(over36h.body.coverage.status, "stale");
  assert.deepEqual(over36h.body.requests, []);

  // Explicitly comparing against a newer publisher Last-Modified more than 36h ahead also marks stale.
  const behindPublisher = buildPassportDiscovery({
    rows: [openRow],
    notices: [],
    meta: freshMeta({
      ingested_at: "2026-12-21T06:00:00.000Z",
      last_modified: JSON.stringify({ rfx: "Sun, 20 Dec 2026 17:37:00 GMT" }),
      publisher_last_modified: JSON.stringify({ rfx: "Tue, 22 Dec 2026 05:37:01 GMT" }),
    }),
    now: new Date("2026-12-21T06:00:00.000Z"),
  });
  assert.equal(behindPublisher.body.coverage.stale, true);
  assert.equal(behindPublisher.body.coverage.status, "stale");
  assert.deepEqual(behindPublisher.body.requests, []);
});
