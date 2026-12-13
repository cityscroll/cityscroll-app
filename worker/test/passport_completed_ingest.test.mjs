// The daily PASSPort writer used to delete serving rows, then spend one D1
// batch per 80 rows plus a second copy of those batches before it could record
// completion. The measured 2026-12-12 dumps make that 1,919 queries, past the
// 1,000-query invocation cap, so the October success marker stayed in place.
//
//   node --test worker/test/passport_completed_ingest.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { buildPassportDiscovery } from "../src/passport_discovery.mjs";
import {
  ingestPassportPublic,
  passportHistoricalInvocationQueries,
  passportPlannedInvocationQueries,
  passportProductBatches,
  PASSPORT_INVOCATION_QUERY_BUDGET,
  PASSPORT_PAYLOAD_MAX_BYTES,
  PASSPORT_SCHEDULED_DEADLINE_MS,
  PASSPORT_WRITE_BATCH,
  publishPassportSnapshot,
  readPassportIngestMeta,
} from "../src/passport.mjs";

const OCTOBER = "2026-10-15T13:04:18.412Z";
const OCTOBER_STAMP = "Thu, 15 Oct 2026 05:37:19 GMT";
const FRESH_AT = "2026-12-12T18:00:00.000Z";
const MEASURED_CONTRACTS = 63784;
const MEASURED_RFX = 12726;

const CONTRACT = [
  "CTR-77", "84126P0001001", "CT1841260001", "Bridge inspection", "Transportation",
  "HNTB Corporation", "", "Request for Proposals", "Expense", "Registered",
  "$100", "$125", "$125", "$25", "07/01/2026", "06/30/2029", "07/20/2026", "Engineering",
  "", "", "", "",
];
const RFX = [
  "RFX-88", "BPM-88", "", "Engineering", "84126P0001001", "Bridge inspection",
  "Transportation", "Released", "12/1/2026", "12/20/2026", "Engineering", "RFP",
];

function d1FromSqlite(sqlite, { interruptPublish = false } = {}) {
  return {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      const bound = (values) => ({
        sql,
        async run() {
          statement.run(...values);
          return { success: true };
        },
        async all() {
          return { results: statement.all(...values) };
        },
        async first() {
          return statement.get(...values) ?? null;
        },
      });
      return {
        sql,
        bind(...values) {
          return bound(values);
        },
        async run() {
          statement.run();
          return { success: true };
        },
        async all() {
          return { results: statement.all() };
        },
        async first() {
          return statement.get() ?? null;
        },
      };
    },
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        for (const statement of statements) {
          if (
            interruptPublish
            && /passport_contracts RENAME TO passport_contracts_prev/.test(statement.sql || "")
          ) {
            throw new Error("simulated publish interrupt");
          }
          await statement.run();
        }
        sqlite.exec("COMMIT");
        return [];
      } catch (error) {
        try { sqlite.exec("ROLLBACK"); } catch { /* already closed */ }
        throw error;
      }
    },
  };
}

function database(options) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../migrations/0007_passport_public.sql", import.meta.url), "utf8"));
  return { sqlite, DB: d1FromSqlite(sqlite, options) };
}

function metaOf(sqlite) {
  return Object.fromEntries(
    sqlite.prepare("SELECT key, value FROM passport_ingest_meta").all().map((row) => [row.key, row.value]),
  );
}

function seedLastGood(sqlite) {
  sqlite.prepare(
    `INSERT INTO passport_contracts
      (epin, epin_norm, ctr_id, contract_id, title, agency, vendor, status,
       procurement_method, contract_type, award_amount, current_amount, paid_amount,
       start_date, end_date, registration_date, payload, ingested_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    "84126P0001001", "84126P0001001", "CTR-KEEP", "CT-KEEP", "keep-me",
    "Transportation", "HNTB Corporation", "Registered", "Request for Proposals", "Expense",
    100, 125, 25, "07/01/2026", "06/30/2029", "07/20/2026",
    JSON.stringify({ title: "keep-me" }),
    OCTOBER,
  );
  sqlite.prepare(
    `INSERT INTO passport_rfx
      (epin, epin_norm, rfp_id, procurement_name, agency, rfx_status,
       release_date, due_date, procurement_method, main_commodity, industry,
       payload, ingested_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    "84126P0001001", "84126P0001001", "RFX-KEEP", "keep-me", "Transportation",
    "Released", "12/1/2026", "12/20/2026", "RFP", "Engineering", "Engineering",
    JSON.stringify({ procurement_name: "keep-me" }),
    OCTOBER,
  );
  const insert = sqlite.prepare("INSERT INTO passport_ingest_meta (key, value) VALUES (?, ?)");
  insert.run("ingested_at", OCTOBER);
  insert.run("last_ok", "true");
  insert.run("last_modified", JSON.stringify({ rfx: OCTOBER_STAMP, contracts: OCTOBER_STAMP }));
  insert.run("contract_rows", "1");
  insert.run("rfx_rows", "1");
}

function dumpResponse(body, status = 200) {
  return new Response(body, {
    status,
    headers: { "last-modified": "Sat, 12 Dec 2026 05:37:04 GMT" },
  });
}

async function withDumps(contracts, rfx, fn) {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls += 1;
    const contractDump = String(url).includes("contractData");
    const body = contractDump
      ? `var public_ctr_data = ${JSON.stringify(contracts)};`
      : `var public_rfx_data = ${JSON.stringify(rfx)};`;
    return dumpResponse(body, 200);
  };
  try {
    return await fn(() => calls);
  } finally {
    globalThis.fetch = original;
  }
}

function contractCell(index, title = "t") {
  return [
    `C${index}`, `E${String(index).padStart(8, "0")}`, `CT${index}`, title, "Agency",
    "Vendor", "", "Request for Proposals", "Expense", "Registered",
    "$1", "$1", "$1", "$0", "07/01/2026", "06/30/2029", "07/20/2026", "Engineering",
    "", "", "", "",
  ];
}

function parsedContract(index) {
  const epin = `E${String(index).padStart(8, "0")}`;
  return {
    epin,
    epin_norm: epin,
    ctr_id: `C${index}`,
    contract_id: `CT${index}`,
    title: "t",
    agency: "Agency",
    vendor: "Vendor",
    status: "Registered",
    procurement_method: "Request for Proposals",
    contract_type: "Expense",
    award_amount: 1,
    current_amount: 1,
    encumbered_amount: 1,
    paid_amount: 0,
    start_date: "07/01/2026",
    end_date: "06/30/2029",
    registration_date: "07/20/2026",
  };
}

function parsedRfx(index) {
  const epin = `R${String(index).padStart(8, "0")}`;
  return {
    epin,
    epin_norm: epin,
    rfp_id: `F${index}`,
    procurement_name: "Request",
    agency: "Agency",
    rfx_status: "Released",
    release_date: "12/1/2026",
    due_date: "12/20/2026",
    procurement_method: "RFP",
    main_commodity: "Engineering",
    industry: "Engineering",
  };
}

test("measured dump exceeds the invocation cap only after the second write copy", () => {
  const product = passportProductBatches(MEASURED_CONTRACTS, 80) + passportProductBatches(MEASURED_RFX, 80);
  assert.equal(product, 958);
  assert.ok(product < PASSPORT_INVOCATION_QUERY_BUDGET);
  assert.equal(passportHistoricalInvocationQueries(MEASURED_CONTRACTS, MEASURED_RFX, 80), 1919);
  assert.ok(passportHistoricalInvocationQueries(MEASURED_CONTRACTS, MEASURED_RFX, 80) > PASSPORT_INVOCATION_QUERY_BUDGET);

  assert.equal(passportProductBatches(MEASURED_CONTRACTS), 160);
  assert.equal(passportProductBatches(MEASURED_RFX), 32);
  assert.equal(PASSPORT_WRITE_BATCH, 400);
  assert.equal(passportPlannedInvocationQueries(MEASURED_CONTRACTS, MEASURED_RFX), 204);
  assert.ok(passportPlannedInvocationQueries(MEASURED_CONTRACTS, MEASURED_RFX) < PASSPORT_INVOCATION_QUERY_BUDGET);
  assert.equal(PASSPORT_SCHEDULED_DEADLINE_MS, 8 * 60 * 1000);
  assert.ok(PASSPORT_SCHEDULED_DEADLINE_MS <= 10 * 60 * 1000);
});

test("october success stays stale and a budget miss does not replace it", async () => {
  const stale = buildPassportDiscovery({
    meta: {
      ok: true,
      ingested_at: OCTOBER,
      last_ok: "true",
      last_modified: JSON.stringify({ rfx: OCTOBER_STAMP, contracts: OCTOBER_STAMP }),
    },
    now: "2026-12-12T22:23:09.000Z",
    rows: [{
      epin: "84126P0001001",
      epin_norm: "84126P0001001",
      rfp_id: "RFX-KEEP",
      procurement_name: "keep-me",
      agency: "Transportation",
      rfx_status: "Released",
      release_date: "12/1/2026",
      due_date: "12/20/2026",
      procurement_method: "RFP",
    }],
  });
  assert.equal(stale.body.coverage.status, "stale");
  assert.equal(stale.body.coverage.completed_ingest, false);
  assert.equal(stale.body.page.returned, 0);
  assert.equal(stale.body.source.ingested_at, OCTOBER);
  assert.equal(stale.body.source.source_timestamp, OCTOBER_STAMP);

  const { sqlite, DB } = database();
  seedLastGood(sqlite);
  const contracts = Array.from({ length: PASSPORT_WRITE_BATCH + 1 }, (_, index) => contractCell(index));
  await withDumps(contracts, [RFX], async () => {
    const result = await ingestPassportPublic({ DB }, {
      queryBudget: 12,
      now: FRESH_AT,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invocation-query-budget");
  });

  const meta = metaOf(sqlite);
  assert.equal(meta.ingested_at, OCTOBER);
  assert.equal(meta.last_ok, "false");
  assert.equal(meta.last_error, "invocation-query-budget");
  assert.equal(sqlite.prepare("SELECT title FROM passport_contracts").get().title, "keep-me");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM passport_contracts_stage").get().n, 0);
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'passport_contracts_prev'").get().n,
    0,
  );
  const interrupted = buildPassportDiscovery({
    meta: { ...meta, ok: true },
    now: "2026-12-12T22:23:09.000Z",
    rows: [],
  });
  assert.equal(interrupted.body.coverage.status, "interrupted");
  assert.equal(interrupted.body.coverage.completed_ingest, false);
  assert.equal(interrupted.body.source.ingested_at, OCTOBER);
  sqlite.close();
});

test("a publish interrupt rolls the rename back and keeps the previous rows", async () => {
  const { sqlite, DB } = database({ interruptPublish: true });
  seedLastGood(sqlite);
  await withDumps([CONTRACT], [RFX], async () => {
    const result = await ingestPassportPublic({ DB }, { now: FRESH_AT });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "publish-failed");
  });
  const meta = metaOf(sqlite);
  assert.equal(meta.ingested_at, OCTOBER);
  assert.equal(meta.last_ok, "false");
  assert.equal(sqlite.prepare("SELECT title FROM passport_contracts").get().title, "keep-me");
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'passport_contracts_prev'").get().n,
    0,
  );
  sqlite.close();
});

test("an already aborted schedule records the deadline and does not fetch", async () => {
  const { sqlite, DB } = database();
  seedLastGood(sqlite);
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("fetch should not run");
  };
  try {
    const result = await ingestPassportPublic({ DB }, { signal: AbortSignal.abort() });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "scheduled-step-deadline");
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(calls, 0);
  assert.equal(metaOf(sqlite).ingested_at, OCTOBER);
  assert.equal(metaOf(sqlite).last_ok, "false");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM passport_contracts").get().n, 1);
  sqlite.close();
});

test("malformed and oversized dumps leave the previous snapshot unpublished", async () => {
  const { sqlite, DB } = database();
  seedLastGood(sqlite);
  const original = globalThis.fetch;
  globalThis.fetch = async () => dumpResponse("<!DOCTYPE html><html>blocked</html>", 200);
  try {
    const malformed = await ingestPassportPublic({ DB }, { now: FRESH_AT });
    assert.equal(malformed.ok, false);
    assert.equal(malformed.reason, "contracts-body-html");
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(sqlite.prepare("SELECT title FROM passport_contracts").get().title, "keep-me");
  assert.equal(metaOf(sqlite).ingested_at, OCTOBER);
  assert.equal(metaOf(sqlite).last_ok, "false");

  const huge = contractCell(1, "x".repeat(PASSPORT_PAYLOAD_MAX_BYTES));
  await withDumps([huge], [RFX], async () => {
    const result = await ingestPassportPublic({ DB }, { now: FRESH_AT });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "contracts-row-too-large");
  });
  assert.equal(sqlite.prepare("SELECT title FROM passport_contracts").get().title, "keep-me");
  assert.equal(metaOf(sqlite).ingested_at, OCTOBER);
  sqlite.close();
});

test("duplicate primary keys commit once, last row wins", async () => {
  const { sqlite, DB } = database();
  const first = [...CONTRACT];
  first[3] = "First title";
  const second = [...CONTRACT];
  second[3] = "Second title";
  await withDumps([first, second], [RFX], async () => {
    const result = await ingestPassportPublic({ DB }, { now: FRESH_AT });
    assert.equal(result.ok, true);
    assert.equal(result.contracts, 1);
    assert.equal(result.rfx, 1);
  });
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM passport_contracts").get().n, 1);
  assert.equal(sqlite.prepare("SELECT title FROM passport_contracts").get().title, "Second title");
  const meta = metaOf(sqlite);
  assert.equal(meta.contract_rows, "1");
  assert.equal(meta.contract_rows_parsed, "2");
  assert.equal(meta.last_ok, "true");
  sqlite.close();
});

test("a fresh snapshot records the vintage and discovery can see the released request", async () => {
  const { sqlite, DB } = database();
  seedLastGood(sqlite);
  await withDumps([CONTRACT], [RFX], async () => {
    const result = await ingestPassportPublic({ DB }, { now: FRESH_AT });
    assert.equal(result.ok, true);
    assert.equal(result.contracts, 1);
    assert.equal(result.rfx, 1);
    assert.equal(result.ingested_at, FRESH_AT);
    assert.equal(result.rfx_category_coverage.measured_at, FRESH_AT);
  });
  const meta = metaOf(sqlite);
  assert.equal(meta.ingested_at, FRESH_AT);
  assert.equal(meta.last_ok, "true");
  assert.equal(meta.last_error, "");
  assert.equal(meta.publish_phase, "complete");
  assert.equal(JSON.parse(meta.last_modified).rfx, "Sat, 12 Dec 2026 05:37:04 GMT");
  assert.equal(sqlite.prepare("SELECT title FROM passport_contracts").get().title, "Bridge inspection");
  const index = sqlite.prepare(
    "SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND name = 'idx_passport_contracts_epin'",
  ).get();
  assert.equal(index.tbl_name, "passport_contracts");
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'passport_contracts_prev'").get().n,
    0,
  );
  const row = sqlite.prepare(
    `SELECT epin, epin_norm, rfp_id, procurement_name, agency, rfx_status,
            release_date, due_date, procurement_method
       FROM passport_rfx`,
  ).get();
  const discovered = buildPassportDiscovery({ meta: { ...meta, ok: true }, now: FRESH_AT, rows: [row] });
  assert.equal(discovered.body.coverage.completed_ingest, true);
  assert.equal(discovered.body.coverage.stale, false);
  assert.equal(discovered.body.page.returned, 1);
  assert.equal(discovered.body.source.ingested_at, FRESH_AT);
  assert.equal(discovered.body.source.source_timestamp, "Sat, 12 Dec 2026 05:37:04 GMT");
  sqlite.close();
});

test("a renamed publish with matching counts completes the staged vintage without refetching", async () => {
  const { sqlite, DB } = database();
  seedLastGood(sqlite);
  sqlite.exec("CREATE TABLE passport_contracts_prev AS SELECT * FROM passport_contracts");
  sqlite.exec("CREATE TABLE passport_rfx_prev AS SELECT * FROM passport_rfx");
  const insert = sqlite.prepare("INSERT OR REPLACE INTO passport_ingest_meta (key, value) VALUES (?, ?)");
  insert.run("publish_phase", "renamed");
  insert.run("staged_ingested_at", FRESH_AT);
  insert.run("staged_contract_rows", "1");
  insert.run("staged_rfx_rows", "1");
  insert.run("staged_last_modified", JSON.stringify({ rfx: "Sat, 12 Dec 2026 05:37:04 GMT", contracts: "Sat, 12 Dec 2026 05:37:04 GMT" }));
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("refetch after a committed rename");
  };
  try {
    const result = await ingestPassportPublic({ DB }, { now: "2026-12-12T23:00:00.000Z" });
    assert.equal(result.ok, true);
    assert.equal(result.repaired, true);
    assert.equal(result.ingested_at, FRESH_AT);
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(calls, 0);
  const meta = metaOf(sqlite);
  assert.equal(meta.ingested_at, FRESH_AT);
  assert.equal(meta.last_ok, "true");
  assert.equal(meta.publish_phase, "complete");
  assert.equal(sqlite.prepare("SELECT title FROM passport_contracts").get().title, "keep-me");
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'passport_contracts_prev'").get().n,
    0,
  );
  sqlite.close();
});

test("a renamed publish with a count mismatch keeps both copies and does not refetch", async () => {
  const { sqlite, DB } = database();
  seedLastGood(sqlite);
  sqlite.exec("CREATE TABLE passport_contracts_prev AS SELECT * FROM passport_contracts");
  sqlite.exec("CREATE TABLE passport_rfx_prev AS SELECT * FROM passport_rfx");
  const insert = sqlite.prepare("INSERT OR REPLACE INTO passport_ingest_meta (key, value) VALUES (?, ?)");
  insert.run("staged_ingested_at", FRESH_AT);
  insert.run("staged_contract_rows", "99");
  insert.run("staged_rfx_rows", "1");
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("refetch");
  };
  try {
    const result = await ingestPassportPublic({ DB });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "publish-incomplete");
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(calls, 0);
  assert.equal(metaOf(sqlite).ingested_at, OCTOBER);
  assert.equal(sqlite.prepare("SELECT title FROM passport_contracts").get().title, "keep-me");
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'passport_contracts_prev'").get().n,
    1,
  );
  sqlite.close();
});

test("the measured populations publish under the invocation cap", async () => {
  const { sqlite, DB } = database();
  seedLastGood(sqlite);
  const contracts = Array.from({ length: MEASURED_CONTRACTS }, (_, index) => parsedContract(index));
  const rfx = Array.from({ length: MEASURED_RFX }, (_, index) => parsedRfx(index));
  const result = await publishPassportSnapshot({ DB }, {
    contracts,
    rfx,
    parsedContracts: MEASURED_CONTRACTS,
    parsedRfx: MEASURED_RFX,
    ingestedAt: FRESH_AT,
    lastModified: { contracts: "Sat, 12 Dec 2026 05:37:04 GMT", rfx: "Sat, 12 Dec 2026 05:37:04 GMT" },
    categoryCoverage: { measured_at: FRESH_AT, state: "measured", total: MEASURED_RFX },
  });
  assert.equal(result.ok, true);
  assert.ok(result.queries_spent < PASSPORT_INVOCATION_QUERY_BUDGET);
  assert.ok(result.queries_spent <= passportPlannedInvocationQueries(MEASURED_CONTRACTS, MEASURED_RFX));
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM passport_contracts").get().n, MEASURED_CONTRACTS);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM passport_rfx").get().n, MEASURED_RFX);
  assert.equal(metaOf(sqlite).ingested_at, FRESH_AT);
  assert.equal(metaOf(sqlite).last_ok, "true");
  assert.equal(metaOf(sqlite).contract_rows, String(MEASURED_CONTRACTS));
  assert.equal(metaOf(sqlite).rfx_rows, String(MEASURED_RFX));
  sqlite.close();
});

test("the daily schedule materializes PASSPort after notices and before notice prewarm", () => {
  const source = readFileSync(new URL("../src/worker.mjs", import.meta.url), "utf8");
  const notices = source.indexOf('label: "notices ingest"');
  const passport = source.indexOf('"passport public ingest"');
  const prewarm = source.indexOf('"notice read-model prewarm"');
  assert.ok(notices !== -1 && passport !== -1 && prewarm !== -1);
  assert.ok(notices < passport && passport < prewarm);
  assert.match(source, /ingestPassportPublic\(env,\s*\{\s*signal\s*\}\)/);
  assert.match(source, /Number\(PASSPORT_SCHEDULED_DEADLINE_MS\)/);
  assert.equal(source.split('"passport public ingest"').length - 1, 1);
});
