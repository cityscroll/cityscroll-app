import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { resolveKeywordQuery } from "../../site/keyword_matcher.mjs";
import {
  noticeMirrorAsOf,
  noticeSearchLanes,
  resetNoticeMirrorAsOfCacheForTests,
} from "../src/search.mjs";
import { searchOcpFromD1 } from "../src/lib/ocp_warehouse_lookup.mjs";

const NOTICE_SCHEMA = readFileSync(new URL("../migrations/0001_notices.sql", import.meta.url), "utf8");
const FACTS_SCHEMA = readFileSync(new URL("../migrations/0010_notice_facts.sql", import.meta.url), "utf8");
const NOTICE_FTS_SCHEMA = readFileSync(new URL("../migrations/0016_notice_fts.sql", import.meta.url), "utf8");
const READ_MODEL_SCHEMA = readFileSync(new URL("../migrations/0025_search_and_ocp_read_models.sql", import.meta.url), "utf8");
const OCP_FTS_SCHEMA = readFileSync(new URL("../migrations/0046_ocp_awards_warehouse_fts.sql", import.meta.url), "utf8");

function wrapSqlite(sqlite, { delayMs = 0, failOn = null } = {}) {
  const stats = { inFlight: 0, maxInFlight: 0, queries: [] };
  const DB = {
    prepare(sql) {
      stats.queries.push(sql);
      if (failOn && failOn(sql)) throw new Error("injected read model failure");
      const statement = sqlite.prepare(sql);
      let args = [];
      const execute = async (run) => {
        stats.inFlight += 1;
        stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
        try {
          if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
          return run();
        } finally {
          stats.inFlight -= 1;
        }
      };
      const wrapper = {
        bind(...values) { args = values; return wrapper; },
        all() {
          return execute(() => ({ results: statement.all(...args), meta: { rows_read: 1 } }));
        },
        first() {
          return execute(() => statement.get(...args) ?? null);
        },
      };
      return wrapper;
    },
  };
  return { DB, stats };
}

function ocpSchema({ fts = true } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(READ_MODEL_SCHEMA);
  if (fts) sqlite.exec(OCP_FTS_SCHEMA);
  return sqlite;
}

const OCP_ROWS = [
  {
    request_id: "R1",
    pin: "PIN-1",
    start_date: "2026-01-02",
    agency_name: "Health and Mental Hygiene",
    short_title: "Aerial Mosquito Control",
    vendor_name: "Agrotors, Inc.",
    contract_amount: "100",
  },
  {
    request_id: "R2",
    pin: "PIN-2",
    start_date: "2026-03-01",
    agency_name: "Parks and Recreation",
    short_title: "Mosquito Control Supplies",
    vendor_name: "Make it Zesty LLC",
    contract_amount: "200",
  },
  {
    request_id: "R3",
    pin: "PIN-3",
    start_date: "2026-02-01",
    agency_name: "Transportation",
    short_title: "Road Resurfacing",
    vendor_name: "Zesty Maintenance",
    contract_amount: "300",
  },
  {
    request_id: "R4",
    pin: "PIN-4",
    start_date: "2025-12-01",
    agency_name: "Environmental Protection",
    short_title: "Mosquito Aerial Survey",
    vendor_name: "Other Vendor",
    contract_amount: "400",
  },
];

function insertOcpRows(sqlite, rows = OCP_ROWS) {
  const insert = sqlite.prepare(`INSERT INTO ocp_awards_warehouse
    (row_key, request_id, start_date, agency_name, type_of_notice_description, short_title, pin, contract_amount, vendor_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of rows) {
    insert.run(
      [row.request_id, row.pin, row.start_date].join("|"),
      row.request_id,
      row.start_date,
      row.agency_name,
      "Award",
      row.short_title,
      row.pin,
      row.contract_amount,
      row.vendor_name,
    );
  }
}

function legacyLikeRows(sqlite, value, limit = 40) {
  const like = `%${String(value).replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
  const rows = sqlite.prepare(`
    SELECT request_id, start_date, agency_name, type_of_notice_description, short_title, pin, contract_amount, vendor_name
    FROM ocp_awards_warehouse
    WHERE request_id = ? OR pin = ? OR short_title LIKE ? ESCAPE '\\' OR vendor_name LIKE ? ESCAPE '\\' OR agency_name LIKE ? ESCAPE '\\'
    ORDER BY start_date DESC, request_id ASC
    LIMIT ?
  `).all(value, value, like, like, like, limit);
  return rows.map((row) => ({
    request_id: String(row.request_id),
    start_date: String(row.start_date),
    agency_name: String(row.agency_name),
    type_of_notice_description: String(row.type_of_notice_description),
    short_title: String(row.short_title),
    pin: String(row.pin),
    contract_amount: String(row.contract_amount),
    vendor_name: String(row.vendor_name),
  }));
}

test("noticeSearchLanes runs independent D1 queries concurrently", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(NOTICE_SCHEMA);
  sqlite.exec(FACTS_SCHEMA);
  sqlite.exec(NOTICE_FTS_SCHEMA);
  sqlite.exec(READ_MODEL_SCHEMA);
  try {
    const { DB, stats } = wrapSqlite(sqlite, { delayMs: 10 });
    const response = await noticeSearchLanes({ DB }, resolveKeywordQuery("mosquito"));
    assert.equal(Array.isArray(response.results), true);
    assert.ok(response.lanes.contracts);
    assert.ok(response.lanes.rules);
    assert.ok(stats.maxInFlight >= 2, `expected concurrent D1 lanes, saw max ${stats.maxInFlight}`);
    assert.ok(stats.queries.some((sql) => /MAX\(ingested_at\) AS as_of FROM notices/i.test(sql)));
    assert.ok(stats.queries.some((sql) => /ocp_awards_warehouse/i.test(sql)));
    assert.ok(stats.queries.some((sql) => /keyword_search_families/i.test(sql)));
  } finally {
    sqlite.close();
  }
});

function noticeDatabase({ row } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(NOTICE_SCHEMA);
  sqlite.exec(FACTS_SCHEMA);
  if (row) {
    sqlite.prepare(`INSERT INTO notices
      (request_id, section, agency, type_of_notice, short_title, description,
       start_date, haystack, document_urls, n_documents)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', 0)`).run(
      row.id, row.section, row.agency, row.noticeType, row.title, row.description,
      row.date, row.haystack,
    );
  }
  sqlite.exec(NOTICE_FTS_SCHEMA);
  sqlite.exec(READ_MODEL_SCHEMA);
  return sqlite;
}

test("noticeSearchLanes isolates OCP and procurement failures from City Record notices", async () => {
  const sqlite = noticeDatabase({
    row: {
      id: "20260801001",
      section: "Procurement",
      agency: "Health and Mental Hygiene",
      noticeType: "Award",
      title: "Mosquito Control Services",
      description: "Whole-token mosquito award.",
      date: "2026-08-01",
      haystack: "mosquito control services award",
    },
  });
  try {
    for (const table of ["ocp_awards_warehouse", "keyword_search_families"]) {
      const { DB } = wrapSqlite(sqlite, {
        failOn: (sql) => sql.includes(table),
      });
      const response = await noticeSearchLanes({ DB }, resolveKeywordQuery("mosquito"));
      assert.ok(
        response.results.some((result) => result.object_ref === "notice:20260801001"),
        `${table} failure must not fail City Record notices`,
      );
      assert.ok(["matched", "empty"].includes(response.lanes.contracts.status));
      assert.ok(["matched", "empty"].includes(response.lanes.rules.status));
    }
  } finally {
    sqlite.close();
  }
});

test("noticeSearchLanes skips OCP and procurement reads for alias-resolved queries", async () => {
  const sqlite = noticeDatabase();
  try {
    const { DB, stats } = wrapSqlite(sqlite);
    const resolved = resolveKeywordQuery("ida");
    assert.ok(resolved.alias);
    await noticeSearchLanes({ DB }, resolved);
    assert.equal(stats.queries.some((sql) => /ocp_awards_warehouse/i.test(sql)), false);
    assert.equal(stats.queries.some((sql) => /keyword_search_families/i.test(sql)), false);
  } finally {
    sqlite.close();
  }
});

test("noticeMirrorAsOf caches the notices metadata read per binding until reset", async () => {
  resetNoticeMirrorAsOfCacheForTests();
  let calls = 0;
  const db = {
    prepare(sql) {
      assert.match(sql, /MAX\(ingested_at\) AS as_of FROM notices/i);
      calls += 1;
      return {
        async first() { return { as_of: "2026-08-01T00:00:00.000Z" }; },
      };
    },
  };
  try {
    assert.equal(await noticeMirrorAsOf(db), "2026-08-01T00:00:00.000Z");
    assert.equal(await noticeMirrorAsOf(db), "2026-08-01T00:00:00.000Z");
    assert.equal(calls, 1);
    resetNoticeMirrorAsOfCacheForTests();
    assert.equal(await noticeMirrorAsOf(db), "2026-08-01T00:00:00.000Z");
    assert.equal(calls, 2);
  } finally {
    resetNoticeMirrorAsOfCacheForTests();
  }
});

test("noticeMirrorAsOf does not cache a failed metadata read", async () => {
  resetNoticeMirrorAsOfCacheForTests();
  let attempts = 0;
  const db = {
    prepare() {
      return {
        async first() {
          attempts += 1;
          if (attempts === 1) throw new Error("notice metadata unavailable");
          return { as_of: "2026-08-02T00:00:00.000Z" };
        },
      };
    },
  };
  try {
    assert.equal(await noticeMirrorAsOf(db), null);
    assert.equal(await noticeMirrorAsOf(db), "2026-08-02T00:00:00.000Z");
    assert.equal(attempts, 2);
  } finally {
    resetNoticeMirrorAsOfCacheForTests();
  }
});

test("searchOcpFromD1 uses FTS5 lookup with legacy parity for indexed queries", async () => {
  const sqlite = ocpSchema();
  insertOcpRows(sqlite);
  try {
    const { DB, stats } = wrapSqlite(sqlite);
    for (const query of [
      "mosquito",
      "mosquito control",
      "aerial mosquito control",
      "Make it Zesty",
      "PIN-2",
      "R3",
      "control",
      "\"mosquito OR road\"",
    ]) {
      const result = await searchOcpFromD1(DB, query, { limit: 40 });
      assert.equal(result.status, "ok");
      assert.deepEqual(result.rows, legacyLikeRows(sqlite, query, 40), query);
    }
    assert.ok(stats.queries.some((sql) => /ocp_awards_warehouse_fts MATCH \?/i.test(sql)));
    assert.equal(stats.queries.some((sql) => /LIKE \? ESCAPE/i.test(sql)), false);
  } finally {
    sqlite.close();
  }
});

test("searchOcpFromD1 keeps the OCP FTS index current across updates and deletes", async () => {
  const sqlite = ocpSchema();
  insertOcpRows(sqlite);
  try {
    const { DB } = wrapSqlite(sqlite);
    sqlite.prepare("UPDATE ocp_awards_warehouse SET short_title = ? WHERE request_id = ?")
      .run("Harbor Ferry Service", "R3");
    const updated = await searchOcpFromD1(DB, "ferry");
    assert.deepEqual(updated.rows.map((row) => row.request_id), ["R3"]);
    const stale = await searchOcpFromD1(DB, "road resurfacing");
    assert.deepEqual(stale.rows, []);
    sqlite.prepare("DELETE FROM ocp_awards_warehouse WHERE request_id = ?").run("R3");
    const deleted = await searchOcpFromD1(DB, "ferry");
    assert.deepEqual(deleted.rows, []);
  } finally {
    sqlite.close();
  }
});

test("searchOcpFromD1 falls back to LIKE only when the FTS table is absent", async () => {
  const sqlite = ocpSchema({ fts: false });
  insertOcpRows(sqlite);
  try {
    const { DB, stats } = wrapSqlite(sqlite);
    const result = await searchOcpFromD1(DB, "mosquito control", { limit: 40 });
    assert.equal(result.status, "ok");
    assert.deepEqual(result.rows, legacyLikeRows(sqlite, "mosquito control", 40));
    assert.ok(stats.queries.some((sql) => /LIKE \? ESCAPE/i.test(sql)));
  } finally {
    sqlite.close();
  }
});

test("searchOcpFromD1 rethrows non-missing-table database failures", async () => {
  const DB = {
    prepare() {
      return {
        bind() { return this; },
        async all() { throw new Error("database is locked"); },
      };
    },
  };
  await assert.rejects(() => searchOcpFromD1(DB, "mosquito"), /database is locked/);
});
