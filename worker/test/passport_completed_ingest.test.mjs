// The daily PASSPort writer used to delete serving rows, then spend one D1
// batch per 80 rows plus a second copy of those batches before it could record
// completion. The measured 2026-12-12 dumps make that 1,919 queries, past the
// 1,000-query invocation cap, so the October success marker stayed in place.
//
//   node --test worker/test/passport_completed_ingest.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { iteratePassportDataRows } from "../src/lib/passport_parse.mjs";

import { buildPassportDiscovery } from "../src/passport_discovery.mjs";
import {
  ensurePassportSchema,
  ingestPassportPublic,
  passportHistoricalInvocationQueries,
  passportPlannedInvocationQueries,
  passportProductBatches,
  passportServingMatchesVerified,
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

function d1FromSqlite(sqlite, { interruptPublish = false, afterCommittedBatch = null } = {}) {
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
      } catch (error) {
        try { sqlite.exec("ROLLBACK"); } catch { /* already closed */ }
        throw error;
      }
      if (afterCommittedBatch) await afterCommittedBatch(statements);
      return [];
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

function putMeta(sqlite, fields) {
  const insert = sqlite.prepare("INSERT OR REPLACE INTO passport_ingest_meta (key, value) VALUES (?, ?)");
  for (const [key, value] of Object.entries(fields)) insert.run(key, String(value));
}

function copyServingToPrev(sqlite) {
  sqlite.exec("CREATE TABLE passport_contracts_prev AS SELECT * FROM passport_contracts");
  sqlite.exec("CREATE TABLE passport_rfx_prev AS SELECT * FROM passport_rfx");
}

function parkServing(sqlite) {
  sqlite.exec("ALTER TABLE passport_contracts RENAME TO passport_contracts_prev");
  sqlite.exec("ALTER TABLE passport_rfx RENAME TO passport_rfx_prev");
}

function loadStageSchema(sqlite) {
  sqlite.exec(readFileSync(new URL("../migrations/0041_passport_stage.sql", import.meta.url), "utf8"));
}

function copyServingIntoStage(sqlite, ingestedAt, title = "staged-fresh") {
  loadStageSchema(sqlite);
  sqlite.exec("INSERT INTO passport_contracts_stage SELECT * FROM passport_contracts");
  sqlite.exec("INSERT INTO passport_rfx_stage SELECT * FROM passport_rfx");
  sqlite.prepare("UPDATE passport_contracts_stage SET ingested_at = ?, title = ?").run(ingestedAt, title);
  sqlite.prepare("UPDATE passport_rfx_stage SET ingested_at = ?, procurement_name = ?").run(ingestedAt, title);
}

const STAGED_META = {
  publish_phase: "renamed",
  staged_ingested_at: FRESH_AT,
  staged_contract_rows: "1",
  staged_rfx_rows: "1",
  staged_last_modified: JSON.stringify({
    rfx: "Sat, 12 Dec 2026 05:37:04 GMT",
    contracts: "Sat, 12 Dec 2026 05:37:04 GMT",
  }),
};

function assertServedVintage(sqlite, ingestedAt) {
  const meta = metaOf(sqlite);
  const contract = sqlite.prepare("SELECT ingested_at, title FROM passport_contracts").get();
  const rfx = sqlite.prepare("SELECT ingested_at, procurement_name FROM passport_rfx").get();
  assert.ok(contract, "contracts serving snapshot missing");
  assert.ok(rfx, "rfx serving snapshot missing");
  assert.equal(meta.ingested_at, ingestedAt);
  assert.equal(contract.ingested_at, ingestedAt);
  assert.equal(rfx.ingested_at, ingestedAt);
  assert.equal(meta.ingested_at, contract.ingested_at);
  assert.equal(meta.ingested_at, rfx.ingested_at);
  return { meta, contract, rfx };
}

async function withoutFetch(fn) {
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("refetch");
  };
  try {
    const result = await fn();
    assert.equal(calls, 0);
    return result;
  } finally {
    globalThis.fetch = original;
  }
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
  assert.equal(sqlite.prepare("SELECT ingested_at FROM passport_contracts").get().ingested_at, meta.ingested_at);
  assert.equal(sqlite.prepare("SELECT ingested_at FROM passport_rfx").get().ingested_at, meta.ingested_at);
  assert.equal(meta.last_ok, "true");
  assert.equal(meta.last_error, "");
  assert.equal(meta.publish_phase, "complete");
  assert.equal(meta.attempt_outcome, "verified");
  assert.equal(meta.attempt_phase, "complete");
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

test("a parked rename completes only when both tables carry the staged vintage", async () => {
  const { sqlite, DB } = database();
  seedLastGood(sqlite);
  copyServingToPrev(sqlite);
  sqlite.prepare("UPDATE passport_contracts SET ingested_at = ?").run(FRESH_AT);
  sqlite.prepare("UPDATE passport_rfx SET ingested_at = ?").run(FRESH_AT);
  putMeta(sqlite, STAGED_META);
  const result = await withoutFetch(() => ingestPassportPublic({ DB }, { now: "2026-12-12T23:00:00.000Z" }));
  assert.equal(result.ok, true);
  assert.equal(result.repaired, true);
  assert.equal(result.ingested_at, FRESH_AT);
  const served = assertServedVintage(sqlite, FRESH_AT);
  assert.equal(served.contract.title, "keep-me");
  assert.equal(served.meta.last_ok, "true");
  assert.equal(served.meta.last_error, "");
  assert.equal(served.meta.publish_phase, "complete");
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'passport_contracts_prev'").get().n,
    0,
  );
  sqlite.close();
});

test("a same-count copy of the previous snapshot is not labeled as the staged vintage", async () => {
  const { sqlite, DB } = database();
  seedLastGood(sqlite);
  copyServingToPrev(sqlite);
  putMeta(sqlite, STAGED_META);
  const result = await withoutFetch(() => ingestPassportPublic({ DB }, { now: "2026-12-12T23:00:00.000Z" }));
  assert.equal(result.ok, false);
  assert.equal(result.reason, "publish-incomplete");
  const served = assertServedVintage(sqlite, OCTOBER);
  assert.equal(served.contract.title, "keep-me");
  assert.equal(served.rfx.procurement_name, "keep-me");
  assert.equal(served.meta.last_ok, "false");
  assert.equal(served.meta.last_error, "publish-incomplete");
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'passport_contracts_prev'").get().n,
    1,
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'passport_rfx_prev'").get().n,
    1,
  );
  sqlite.close();
});

test("mixed vintages with the staged counts are restored to the previous snapshot", async () => {
  const { sqlite, DB } = database();
  seedLastGood(sqlite);
  copyServingToPrev(sqlite);
  sqlite.prepare("UPDATE passport_contracts SET ingested_at = ?").run(FRESH_AT);
  putMeta(sqlite, STAGED_META);
  const across = await withoutFetch(() => ingestPassportPublic({ DB }));
  assert.equal(across.ok, false);
  assert.equal(across.reason, "publish-incomplete");
  const served = assertServedVintage(sqlite, OCTOBER);
  assert.equal(served.contract.title, "keep-me");
  assert.equal(served.meta.last_ok, "false");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM passport_contracts").get().n, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM passport_rfx").get().n, 1);
  sqlite.close();

  const mixed = database();
  seedLastGood(mixed.sqlite);
  copyServingToPrev(mixed.sqlite);
  mixed.sqlite.prepare(
    `INSERT INTO passport_contracts
      (epin, epin_norm, ctr_id, contract_id, title, agency, vendor, status,
       procurement_method, contract_type, award_amount, current_amount, paid_amount,
       start_date, end_date, registration_date, payload, ingested_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    "84126P0001002", "84126P0001002", "CTR-NEW", "CT-NEW", "other",
    "Transportation", "HNTB Corporation", "Registered", "Request for Proposals", "Expense",
    100, 125, 25, "07/01/2026", "06/30/2029", "07/20/2026",
    JSON.stringify({ title: "other" }),
    FRESH_AT,
  );
  mixed.sqlite.prepare(
    `INSERT INTO passport_rfx
      (epin, epin_norm, rfp_id, procurement_name, agency, rfx_status,
       release_date, due_date, procurement_method, main_commodity, industry,
       payload, ingested_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    "84126P0001002", "84126P0001002", "RFX-NEW", "other", "Transportation",
    "Released", "12/1/2026", "12/20/2026", "RFP", "Engineering", "Engineering",
    JSON.stringify({ procurement_name: "other" }),
    FRESH_AT,
  );
  putMeta(mixed.sqlite, { ...STAGED_META, staged_contract_rows: "2", staged_rfx_rows: "2" });
  const within = await withoutFetch(() => ingestPassportPublic(mixed));
  assert.equal(within.ok, false);
  assert.equal(within.reason, "publish-incomplete");
  const restored = assertServedVintage(mixed.sqlite, OCTOBER);
  assert.equal(restored.contract.title, "keep-me");
  assert.equal(mixed.sqlite.prepare("SELECT COUNT(*) AS n FROM passport_contracts").get().n, 1);
  assert.equal(mixed.sqlite.prepare("SELECT COUNT(*) AS n FROM passport_rfx").get().n, 1);
  assert.equal(restored.meta.last_ok, "false");
  mixed.sqlite.close();
});

test("a partial rename restores the parked snapshot instead of serving a hole", async () => {
  const { sqlite } = database();
  seedLastGood(sqlite);
  sqlite.exec("ALTER TABLE passport_contracts RENAME TO passport_contracts_prev");
  await ensurePassportSchema({ DB: d1FromSqlite(sqlite) });
  const served = assertServedVintage(sqlite, OCTOBER);
  assert.equal(served.contract.title, "keep-me");
  assert.equal(served.rfx.procurement_name, "keep-me");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM passport_contracts").get().n, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM passport_rfx").get().n, 1);
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'passport_contracts_prev'").get().n,
    0,
  );
  sqlite.close();
});

test("empty serving tables left in front of a parked snapshot are not blessed", async () => {
  const { sqlite, DB } = database();
  seedLastGood(sqlite);
  parkServing(sqlite);
  sqlite.exec("CREATE TABLE passport_contracts AS SELECT * FROM passport_contracts_prev WHERE 0");
  sqlite.exec("CREATE TABLE passport_rfx AS SELECT * FROM passport_rfx_prev WHERE 0");
  putMeta(sqlite, STAGED_META);
  const result = await withoutFetch(() => ingestPassportPublic({ DB }));
  assert.equal(result.ok, false);
  assert.equal(result.reason, "publish-incomplete");
  const served = assertServedVintage(sqlite, OCTOBER);
  assert.equal(served.contract.title, "keep-me");
  assert.equal(served.rfx.procurement_name, "keep-me");
  assert.equal(served.meta.last_ok, "false");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM passport_contracts").get().n, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM passport_rfx").get().n, 1);
  sqlite.close();
});

test("a schema ensure between rename and promote restores the previous snapshot", async () => {
  let ensured = false;
  const { sqlite, DB } = database({
    afterCommittedBatch: async (statements) => {
      if (ensured) return;
      if (!statements.some((statement) => /RENAME TO passport_contracts_prev/.test(statement.sql || ""))) return;
      ensured = true;
      await ensurePassportSchema({ DB: d1FromSqlite(sqlite) });
    },
  });
  seedLastGood(sqlite);
  await withDumps([CONTRACT], [RFX], async () => {
    const result = await ingestPassportPublic({ DB }, { now: FRESH_AT });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "publish-failed");
  });
  assert.equal(ensured, true);
  const served = assertServedVintage(sqlite, OCTOBER);
  assert.equal(served.contract.title, "keep-me");
  assert.equal(served.rfx.procurement_name, "keep-me");
  assert.equal(served.meta.last_ok, "false");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM passport_contracts").get().n, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM passport_rfx").get().n, 1);
  sqlite.close();
});

test("an interrupted rename with an incomplete stage restores the previous snapshot", async () => {
  const { sqlite, DB } = database();
  seedLastGood(sqlite);
  loadStageSchema(sqlite);
  parkServing(sqlite);
  putMeta(sqlite, STAGED_META);
  const result = await withoutFetch(() => ingestPassportPublic({ DB }, { now: FRESH_AT }));
  assert.equal(result.ok, false);
  assert.equal(result.reason, "publish-incomplete");
  const served = assertServedVintage(sqlite, OCTOBER);
  assert.equal(served.contract.title, "keep-me");
  assert.equal(served.meta.last_ok, "false");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM passport_contracts").get().n, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM passport_rfx").get().n, 1);
  sqlite.close();
});

test("a parked stage that carries the staged vintage is promoted without refetching", async () => {
  const { sqlite, DB } = database();
  seedLastGood(sqlite);
  copyServingIntoStage(sqlite, FRESH_AT);
  parkServing(sqlite);
  putMeta(sqlite, STAGED_META);
  const result = await withoutFetch(() => ingestPassportPublic({ DB }, { now: "2026-12-12T23:00:00.000Z" }));
  assert.equal(result.ok, true);
  assert.equal(result.repaired, true);
  assert.equal(result.ingested_at, FRESH_AT);
  const served = assertServedVintage(sqlite, FRESH_AT);
  assert.equal(served.contract.title, "staged-fresh");
  assert.equal(served.rfx.procurement_name, "staged-fresh");
  assert.equal(served.meta.last_ok, "true");
  assert.equal(served.meta.last_error, "");
  assert.equal(served.meta.publish_phase, "complete");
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

test("PASSPort is the only work on its schedule and is absent from the delivery chain", () => {
  const source = readFileSync(new URL("../src/worker.mjs", import.meta.url), "utf8");
  const twelve = source.indexOf('event.cron === "0 12 * * *"');
  const passport = source.indexOf('"passport public ingest"');
  const cronReturn = source.indexOf("\n      return;\n    }\n    const deferSearchUsageRefresh");
  const searchUse = source.indexOf("const searchUsageRefresh");
  const advisories = source.indexOf("const runSharedAdvisories");
  assert.ok(twelve !== -1 && passport !== -1 && cronReturn !== -1);
  assert.ok(twelve < passport && passport < cronReturn);
  assert.ok(cronReturn < searchUse && cronReturn < advisories);
  assert.equal(source.slice(cronReturn).includes('"passport public ingest"'), false);
  assert.equal(source.slice(cronReturn).includes("ingestPassportPublic"), false);
  assert.equal(source.split('"passport public ingest"').length - 1, 1);
  assert.equal(source.split("ingestPassportPublic(").length - 1, 1);
  assert.match(source, /ingestPassportPublic\(env,\s*\{\s*signal\s*\}\)/);
  assert.match(source, /Number\(PASSPORT_SCHEDULED_DEADLINE_MS\)/);
  const branch = source.slice(twelve, cronReturn);
  for (const absent of [
    "notices ingest",
    "notice read-model prewarm",
    "enqueueDigestJobs",
    "refreshPublicSearchUsageSnapshot",
    "reconcileStaleDigestShadowRebuilds",
  ]) {
    assert.equal(branch.includes(absent), false, absent);
  }
});

test("a dump row can be split across chunks without keeping a second copy", async () => {
  async function* chunks() {
    yield 'var public_ctr_data = [\n["a","ep[in]","x"';
    yield '],\n["b","other","y"]\n];';
  }
  const rows = [];
  for await (const row of iteratePassportDataRows(chunks(), { varname: "public_ctr_data", kind: "contracts" })) {
    rows.push(row);
  }
  assert.equal(rows.length, 2);
  assert.equal(rows[0][1], "ep[in]");
  assert.equal(rows[1][1], "other");
});

test("html and a truncated dump are rejected before they become rows", async () => {
  async function* html() {
    yield "<!DOCTYPE html><html>blocked</html>";
  }
  await assert.rejects(async () => {
    for await (const row of iteratePassportDataRows(html(), { varname: "public_ctr_data", kind: "contracts" })) {
      assert.fail(JSON.stringify(row));
    }
  }, (error) => error.reason === "contracts-body-html");
});

test("an abrupt loss after the attempt opens leaves the verified snapshot", async () => {
  const { sqlite, DB } = database();
  seedLastGood(sqlite);
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("fetch should not run");
  };
  try {
    await assert.rejects(
      () => ingestPassportPublic({ DB }, { abandonAfter: "started" }),
      /lost the isolate/,
    );
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(calls, 0);
  const meta = metaOf(sqlite);
  assert.equal(meta.last_ok, "true");
  assert.equal(meta.ingested_at, OCTOBER);
  assert.equal(meta.attempt_outcome, "open");
  assert.equal(meta.attempt_phase, "started");
  assert.equal(meta.attempt_serving_contract_rows, "1");
  assert.equal(meta.attempt_serving_contracts_ingested_at, OCTOBER);
  assert.equal(meta.attempt_serving_rfx_rows, "1");
  assert.equal(meta.attempt_verified_ingested_at, OCTOBER);
  assert.equal(meta.attempt_verified_last_ok, "true");
  assert.notEqual(meta.attempt_started_at, meta.ingested_at);
  assert.equal(sqlite.prepare("SELECT title FROM passport_contracts").get().title, "keep-me");
  const discovery = buildPassportDiscovery({
    meta: { ...meta, ok: true },
    now: "2026-12-13T21:12:00.000Z",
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
  assert.equal(discovery.body.coverage.status, "stale");
  assert.equal(discovery.body.coverage.completed_ingest, false);
  sqlite.close();
});

test("a verified serving snapshot requires both counts and the same vintage", () => {
  const uniform = (count, ingestedAt) => ({ count, ingested_at: ingestedAt, uniform: count > 0 });
  const meta = { last_ok: "true", ingested_at: OCTOBER, contract_rows: "1", rfx_rows: "1" };
  assert.equal(passportServingMatchesVerified(uniform(1, OCTOBER), uniform(1, OCTOBER), meta), true);
  assert.equal(
    passportServingMatchesVerified(uniform(1, FRESH_AT), uniform(1, FRESH_AT), meta),
    false,
  );
  assert.equal(
    passportServingMatchesVerified(uniform(1, OCTOBER), { count: 0, ingested_at: null, uniform: false }, meta),
    false,
  );
  assert.equal(passportServingMatchesVerified(
    uniform(5520, "2026-12-04T00:00:00.000Z"),
    { count: 0, ingested_at: null, uniform: false },
    { last_ok: "true", ingested_at: OCTOBER, contract_rows: "62507", rfx_rows: "12423" },
  ), false);
});

test("a failed fetch keeps a same-count serving snapshot from a different vintage", async () => {
  const { sqlite, DB } = database();
  seedLastGood(sqlite);
  sqlite.prepare("UPDATE passport_contracts SET ingested_at = ?").run(FRESH_AT);
  sqlite.prepare("UPDATE passport_rfx SET ingested_at = ?").run(FRESH_AT);
  const original = globalThis.fetch;
  globalThis.fetch = async () => dumpResponse("<!DOCTYPE html><html>blocked</html>", 200);
  try {
    const result = await ingestPassportPublic({ DB }, { now: FRESH_AT });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "contracts-body-html");
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(sqlite.prepare("SELECT title FROM passport_contracts").get().title, "keep-me");
  assert.equal(sqlite.prepare("SELECT ingested_at FROM passport_contracts").get().ingested_at, FRESH_AT);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM passport_rfx").get().n, 1);
  assert.equal(metaOf(sqlite).ingested_at, OCTOBER);
  assert.equal(metaOf(sqlite).contract_rows, "1");
  assert.equal(metaOf(sqlite).attempt_outcome, "failed");
  assert.equal(metaOf(sqlite).last_ok, "false");
  sqlite.close();
});

test("the 12:00 schedule runs PASSPort once and the delivery schedules do not", async () => {
  const source = readFileSync(new URL("../src/worker.mjs", import.meta.url), "utf8");
  const calls = [];
  const pending = [];
  const context = {
    Date,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    fetch() { throw new Error("unexpected scheduled test fetch"); },
    console: { log() {}, error() {} },
  };
  for (const match of source.matchAll(/import\s+\{([^}]+)\}\s+from\s+"[^"]+";/g)) {
    for (const entry of match[1].split(",").map((item) => item.trim()).filter(Boolean)) {
      const name = entry.split(/\s+as\s+/).at(-1);
      context[name] = async () => {
        calls.push(name);
        return {};
      };
    }
  }
  vm.runInNewContext(
    `${source.replace(/^import[\s\S]*?;\s*/gm, "").replace("export default", "globalThis.worker =")}`,
    context,
  );
  const ctx = { waitUntil(promise) { pending.push(promise); } };
  const env = { ANALYTICS_ENVIRONMENT: "production", ALERT_STATE: { async get() { return null; }, async list() { return { keys: [], list_complete: true }; } } };
  await context.worker.runScheduled({ cron: "0 12 * * *" }, env, ctx);
  assert.equal(calls.filter((name) => name === "ingestPassportPublic").length, 1);
  for (const absent of [
    "ingestNotices",
    "prewarmNotices",
    "enqueueDigestJobs",
    "refreshPublicSearchUsageSnapshot",
    "reconcileStaleDigestShadowRebuilds",
    "recoverStalledDigestShadowRuns",
  ]) {
    assert.equal(calls.includes(absent), false, absent);
  }
  assert.equal(pending.length, 0);
  calls.length = 0;
  await context.worker.runScheduled({ cron: "0 13 * * *" }, env, ctx);
  assert.equal(calls.includes("ingestPassportPublic"), false);
  assert.equal(calls.includes("reconcileStaleDigestShadowRebuilds"), true);
  calls.length = 0;
  await context.worker.runScheduled({ cron: "0 8 * * *" }, env, ctx);
  assert.equal(calls.includes("ingestPassportPublic"), false);
  calls.length = 0;
  await context.worker.runScheduled({ cron: "0 10 * * *" }, env, ctx);
  assert.equal(calls.includes("ingestPassportPublic"), false);
});

test("when the publisher's Last-Modified is newer than the stored copy, ingest bypasses stale edge caches and refreshes", async () => {
  const STALE_STAMP = "Sat, 19 Dec 2026 05:37:01 GMT";
  const FRESH_STAMP = "Tue, 22 Dec 2026 05:37:01 GMT";
  const DAY1_INGEST = "2026-12-19T12:00:00.000Z";
  const DAY4_INGEST = "2026-12-22T12:00:00.000Z";
  const STALE_RFX = [
    "49001", "BPM-49001", "", "Professional Services", "00226P0001",
    "TOD Graphic Design Consultant", "Department of City Planning",
    "Planned", "12/20/2026", "01/20/2027", "Design Services", "RFP",
  ];
  const FRESH_RFX = [
    "49001", "BPM-49001", "", "Professional Services", "00226P0001",
    "TOD Graphic Design Consultant", "Department of City Planning",
    "Released", "12/20/2026", "01/20/2027", "Design Services", "RFP",
  ];

  // Simulate a Worker edge cache keyed by full URL: once Day 1 caches a .js
  // response without origin Cache-Control, a later ingest only sees the
  // publisher's newer Last-Modified if it sends no-cache headers and a fresh
  // cache-keyed URL.
  const { sqlite, DB } = database();
  const edgeCache = new Map();
  let originStamp = STALE_STAMP;
  let originRfx = STALE_RFX;
  const seen = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const key = String(url);
    const headers = new Headers(init.headers || {});
    seen.push({ url: key, cacheControl: headers.get("cache-control"), pragma: headers.get("pragma") });
    const revalidating = /no-cache/i.test(headers.get("cache-control") || "");
    if (!revalidating && edgeCache.has(key)) {
      const cached = edgeCache.get(key);
      return new Response(cached.body, { status: 200, headers: { "last-modified": cached.stamp } });
    }
    const isContract = key.includes("contractData");
    const body = isContract
      ? `var public_ctr_data = ${JSON.stringify([CONTRACT])};`
      : `var public_rfx_data = ${JSON.stringify([originRfx])};`;
    const entry = { body, stamp: originStamp };
    edgeCache.set(key, entry);
    return new Response(entry.body, { status: 200, headers: { "last-modified": entry.stamp } });
  };
  try {
    const day1 = await ingestPassportPublic({ DB }, { now: DAY1_INGEST });
    assert.equal(day1.ok, true);
    assert.equal(day1.last_modified.rfx, STALE_STAMP);
    assert.equal(sqlite.prepare("SELECT rfx_status FROM passport_rfx WHERE rfp_id = '49001'").get().rfx_status, "Planned");

    // Publisher replaces the daily file with a newer Last-Modified.
    originStamp = FRESH_STAMP;
    originRfx = FRESH_RFX;

    const day4 = await ingestPassportPublic({ DB }, { now: DAY4_INGEST });
    assert.equal(day4.ok, true);
    assert.equal(day4.last_modified.rfx, FRESH_STAMP);
    assert.equal(day4.last_modified.contracts, FRESH_STAMP);
  } finally {
    globalThis.fetch = original;
  }
  const meta = metaOf(sqlite);
  assert.equal(JSON.parse(meta.last_modified).rfx, FRESH_STAMP);
  assert.equal(sqlite.prepare("SELECT rfx_status FROM passport_rfx WHERE rfp_id = '49001'").get().rfx_status, "Released");
  assert.equal(seen.length, 4);
  const rfxUrls = seen.filter((entry) => entry.url.includes("rfxData")).map((entry) => entry.url);
  assert.notEqual(rfxUrls[0], rfxUrls[1]);
  assert.ok(seen.every((entry) => /no-cache/i.test(entry.cacheControl || "")));
  assert.ok(seen.every((entry) => /no-cache/i.test(entry.pragma || "")));
  sqlite.close();
});
