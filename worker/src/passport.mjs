// PASSPort Public contracts + RFx edge materialization.
//
// Daily cron downloads the portal's JavaScript data dumps, stages them, and
// replaces passport_contracts / passport_rfx only after the staged counts match
// the parsed snapshot. A failed attempt leaves the previous serving rows and
// their ingested_at in place. Lifecycle compute joins City Record PINs to EPINs
// from those tables. Clients read GET /contract-lifecycle and
// GET /passport-discovery from that materialization — no live PASSPort fetch
// from the browser.

import {
  CONTRACT_DATA_URL,
  RFX_DATA_URL,
  parseContractsDump,
  parseRfxDump,
} from "./lib/passport_parse.mjs";
import { joinPinToEpin, normId, stripOneSuffix, EPIN_PREFIX_MIN_LEN, restOkForPrefixJoin } from "./lib/passport_join.mjs";
import {
  computeSourceRecordHash,
  SOURCE_RECORD_INSERT_SQL,
  sourceRecordDualWriteEnabled,
} from "./lib/source_records.mjs";
import { passportRfxCommodityCoverage } from "./lib/passport_commodity_category.mjs";

/**
 * Rows per D1 batch(). Each batch() counts as one of the 1,000 queries allowed
 * in a single Worker invocation (D1 limits). The measured 2026-12-12 dumps are
 * 63,784 contracts and 12,726 RFx: at 80 rows that is 958 product batches, and
 * a second 958 for observation writes before the completion marker.
 */
export const PASSPORT_WRITE_BATCH = 400;
export const PASSPORT_INVOCATION_QUERY_BUDGET = 1000;
/** Queries kept for the count check and the publish batch after staging. */
export const PASSPORT_COMMIT_RESERVE = 8;
/** Bound payload ceiling. One statement must stay under D1's 100 KB limit. */
export const PASSPORT_PAYLOAD_MAX_BYTES = 100_000;
/**
 * This step's own fence when the schedule does not set one. It stays inside
 * the worker's configured scheduled-step ceiling (10 minutes). Other steps
 * keep the 90 second default.
 */
export const PASSPORT_SCHEDULED_DEADLINE_MS = 8 * 60 * 1000;
export const PASSPORT_SOURCE_RECORD_DUAL_WRITE_FLAG = "PASSPORT_SOURCE_RECORD_DUAL_WRITE";

const CONTRACT_STAGE_SQL = `
  CREATE TABLE IF NOT EXISTS passport_contracts_stage (
    epin            TEXT NOT NULL,
    epin_norm       TEXT NOT NULL,
    ctr_id          TEXT,
    contract_id     TEXT,
    title           TEXT,
    agency          TEXT,
    vendor          TEXT,
    status          TEXT,
    procurement_method TEXT,
    contract_type   TEXT,
    award_amount    REAL,
    current_amount  REAL,
    encumbered_amount REAL,
    paid_amount     REAL,
    start_date      TEXT,
    end_date        TEXT,
    registration_date TEXT,
    payload         TEXT,
    ingested_at     TEXT NOT NULL,
    PRIMARY KEY (epin_norm, ctr_id)
  )`;

const RFX_STAGE_SQL = `
  CREATE TABLE IF NOT EXISTS passport_rfx_stage (
    epin            TEXT NOT NULL,
    epin_norm       TEXT NOT NULL,
    rfp_id          TEXT,
    procurement_name TEXT,
    agency          TEXT,
    rfx_status      TEXT,
    release_date    TEXT,
    due_date        TEXT,
    procurement_method TEXT,
    main_commodity  TEXT,
    industry        TEXT,
    payload         TEXT,
    ingested_at     TEXT NOT NULL,
    PRIMARY KEY (epin_norm, rfp_id)
  )`;

/** Default max age for a healthy materialization (48h covers one missed daily cron). */
export const PASSPORT_STALE_AFTER_MS = 48 * 60 * 60 * 1000;

/**
 * Browser-like fetch headers. Empty User-Agent is rejected by the portal (HTTP 403);
 * Workers must not rely on the default subrequest UA for these dumps.
 */
export const PASSPORT_FETCH_HEADERS = Object.freeze({
  "User-Agent":
    "Mozilla/5.0 (compatible; CityScrollBot/1.0; +https://cityscroll.org; PASSPort Public dataJs materialization)",
  Accept: "application/javascript, text/javascript, */*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
});

/** Allowed table names for SQL interpolation (never user input). */
const PASSPORT_TABLES = new Set(["passport_contracts", "passport_rfx"]);

// D1 schema DDL is idempotent, but concurrent lifecycle requests should not all
// race to run it. A per-binding promise turns the repair into a single-flight
// operation while still allowing a later request to retry after a failed ensure.
const passportSchemaEnsures = new WeakMap();

/**
 * Pure staleness guard for passport_ingest_meta.ingested_at.
 * @param {string|null|undefined} ingestedAtIso
 * @param {number|Date} [now]
 * @param {number} [maxAgeMs]
 */
export function passportIngestIsStale(
  ingestedAtIso,
  now = Date.now(),
  maxAgeMs = PASSPORT_STALE_AFTER_MS,
) {
  if (!ingestedAtIso) return true;
  const t = Date.parse(String(ingestedAtIso));
  if (!Number.isFinite(t)) return true;
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  return nowMs - t > maxAgeMs;
}

/**
 * Classify a downloaded dataJs body before parse. HTML challenges and empty
 * bodies must not be treated as a successful empty corpus.
 * @param {string} text
 * @param {"contracts"|"rfx"} kind
 * @returns {null|string} error reason or null when the body looks like a dump
 */
export function classifyPassportDumpBody(text, kind) {
  const src = String(text || "").replace(/^\uFEFF/, "").trim();
  if (!src) return `${kind}-body-empty`;
  if (/^<!DOCTYPE\b/i.test(src) || /^<html\b/i.test(src)) {
    return `${kind}-body-html`;
  }
  const varname = kind === "rfx" ? "public_rfx_data" : "public_ctr_data";
  if (!new RegExp(`var\\s+${varname}\\s*=`).test(src)) {
    return `${kind}-body-missing-var`;
  }
  return null;
}

/**
 * Idempotent schema ensure for the PASSPort serving, meta, and stage tables.
 * Production deploys apply migrations via wrangler; this is the safety net so a
 * missed migration cannot turn every lifecycle lookup into a silent "error".
 * CREATE TABLE IF NOT EXISTS is cheap when tables already exist.
 */
async function ensurePassportSchemaOnce(env) {
  if (!env?.DB) return { ok: false, reason: "no-db" };
  await env.DB.batch([
    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS passport_contracts (
        epin            TEXT NOT NULL,
        epin_norm       TEXT NOT NULL,
        ctr_id          TEXT,
        contract_id     TEXT,
        title           TEXT,
        agency          TEXT,
        vendor          TEXT,
        status          TEXT,
        procurement_method TEXT,
        contract_type   TEXT,
        award_amount    REAL,
        current_amount  REAL,
        encumbered_amount REAL,
        paid_amount     REAL,
        start_date      TEXT,
        end_date        TEXT,
        registration_date TEXT,
        payload         TEXT,
        ingested_at     TEXT NOT NULL,
        PRIMARY KEY (epin_norm, ctr_id)
      )`),
    env.DB.prepare(
      "CREATE INDEX IF NOT EXISTS idx_passport_contracts_epin ON passport_contracts(epin_norm)",
    ),
    env.DB.prepare(
      "CREATE INDEX IF NOT EXISTS idx_passport_contracts_status ON passport_contracts(status)",
    ),
    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS passport_rfx (
        epin            TEXT NOT NULL,
        epin_norm       TEXT NOT NULL,
        rfp_id          TEXT,
        procurement_name TEXT,
        agency          TEXT,
        rfx_status      TEXT,
        release_date    TEXT,
        due_date        TEXT,
        procurement_method TEXT,
        main_commodity  TEXT,
        industry        TEXT,
        payload         TEXT,
        ingested_at     TEXT NOT NULL,
        PRIMARY KEY (epin_norm, rfp_id)
      )`),
    env.DB.prepare(
      "CREATE INDEX IF NOT EXISTS idx_passport_rfx_epin ON passport_rfx(epin_norm)",
    ),
    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS passport_ingest_meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`),
    env.DB.prepare(CONTRACT_STAGE_SQL),
    env.DB.prepare(RFX_STAGE_SQL),
  ]);
  // Repair older materializations that were created before this field was
  // explicit. The full parsed row remains in payload as well.
  try {
    await env.DB.prepare("ALTER TABLE passport_contracts ADD COLUMN encumbered_amount REAL").run();
  } catch (error) {
    if (!/duplicate column|already exists/i.test(String(error?.message || error))) throw error;
  }
  return { ok: true };
}

export function ensurePassportSchema(env) {
  if (!env?.DB) return Promise.resolve({ ok: false, reason: "no-db" });
  const existing = passportSchemaEnsures.get(env.DB);
  if (existing) return existing;

  const pending = ensurePassportSchemaOnce(env).catch((error) => {
    // Do not poison the binding forever after a transient D1 failure.
    passportSchemaEnsures.delete(env.DB);
    throw error;
  });
  passportSchemaEnsures.set(env.DB, pending);
  return pending;
}

export async function readPassportIngestMeta(env) {
  if (!env?.DB) return { ok: false, reason: "no-db" };
  try {
    await ensurePassportSchema(env);
    const result = await env.DB.prepare("SELECT key, value FROM passport_ingest_meta").all();
    const rows = result?.results || result || [];
    const meta = { ok: true };
    for (const row of rows) {
      if (row?.key) meta[row.key] = row.value;
    }
    return meta;
  } catch (error) {
    return { ok: false, reason: String(error?.message || error) };
  }
}

async function writePassportMeta(env, pairs) {
  if (!env?.DB || !pairs?.length) return;
  const stmts = pairs.map(([key, value]) =>
    env.DB.prepare(
      "INSERT OR REPLACE INTO passport_ingest_meta (key, value) VALUES (?, ?)",
    ).bind(String(key), String(value)),
  );
  await env.DB.batch(stmts);
}

/**
 * Persist a failed attempt so silent cron failures leave an operator-visible trail.
 * Does not touch ingested_at / row counts (last successful materialization stays).
 */
export async function recordPassportIngestFailure(env, reason, extra = {}) {
  const at = new Date().toISOString();
  const pairs = [
    ["last_attempt_at", at],
    ["last_error", String(reason || "unknown")],
    ["last_ok", "false"],
  ];
  if (extra && Object.keys(extra).length) {
    pairs.push(["last_error_detail", JSON.stringify(extra)]);
  }
  try {
    await writePassportMeta(env, pairs);
  } catch (e) {
    console.error("passport meta failure write failed:", String(e?.message || e));
  }
  return { at, reason: String(reason || "unknown") };
}

function sourceRecordInsertOrNull(env) {
  if (!sourceRecordDualWriteEnabled(env, PASSPORT_SOURCE_RECORD_DUAL_WRITE_FLAG)) {
    return null;
  }
  try {
    return env.DB.prepare(SOURCE_RECORD_INSERT_SQL);
  } catch {
    // A missing observation schema must not block PASSPort materialization.
    return null;
  }
}

/**
 * Dual-write source_records from already-materialized product rows.
 * Used when a full dump reload fails (or for ops recovery) so observation
 * coverage is not stuck at zero while product tables still have data.
 */
export async function backfillPassportSourceRecordsFromProduct(env, opts = {}) {
  if (!env?.DB) return { ok: false, reason: "no-db" };
  if (!sourceRecordDualWriteEnabled(env, PASSPORT_SOURCE_RECORD_DUAL_WRITE_FLAG)) {
    return { ok: false, reason: "dual-write-off" };
  }
  const sourceRecordInsert = sourceRecordInsertOrNull(env);
  if (!sourceRecordInsert) return { ok: false, reason: "source-records-unavailable" };

  const ingestedAt = opts.ingestedAt || new Date().toISOString();
  let contracts = 0;
  let rfx = 0;
  let errors = 0;

  async function drain(table, kind, system) {
    let offset = 0;
    for (;;) {
      const res = await env.DB.prepare(
        `SELECT payload FROM ${table} ORDER BY rowid LIMIT ? OFFSET ?`,
      ).bind(PASSPORT_WRITE_BATCH, offset).all();
      const rows = res?.results || [];
      if (!rows.length) break;
      try {
        const stmts = await Promise.all(rows.map(async (row) => {
          let record;
          try {
            record = JSON.parse(row.payload);
          } catch {
            record = null;
          }
          if (!record) return null;
          const snap = JSON.stringify(record);
          return sourceRecordInsert.bind(
            system,
            passportSourceSystemId(kind, record),
            await computeSourceRecordHash(record),
            snap,
            snap,
            ingestedAt,
          );
        }));
        const bound = stmts.filter(Boolean);
        if (bound.length) await env.DB.batch(bound);
        if (kind === "contract") contracts += bound.length;
        else rfx += bound.length;
      } catch (e) {
        errors += 1;
        console.error("passport dual-write backfill batch failed:", String(e?.message || e));
      }
      offset += rows.length;
      if (rows.length < PASSPORT_WRITE_BATCH) break;
    }
  }

  await drain("passport_contracts", "contract", "passport_public_contracts");
  await drain("passport_rfx", "rfx", "passport_public_rfx");

  try {
    await writePassportMeta(env, [
      ["dual_write_contracts", String(contracts)],
      ["dual_write_rfx", String(rfx)],
      ["dual_write_backfill_at", ingestedAt],
    ]);
  } catch {
    /* meta is best-effort */
  }

  return {
    ok: errors === 0 && (contracts > 0 || rfx > 0),
    contracts,
    rfx,
    errors,
    ingested_at: ingestedAt,
  };
}

async function dualWriteChunkWithEnv(env, sourceRecordInsert, system, kind, chunk, ingestedAt) {
  const sourceStmts = await Promise.all(chunk.map(async (record) =>
    sourceRecordInsert.bind(
      system,
      passportSourceSystemId(kind, record),
      await computeSourceRecordHash(record),
      JSON.stringify(record),
      JSON.stringify(record),
      ingestedAt,
    )));
  await env.DB.batch(sourceStmts);
  return sourceStmts.length;
}

export function passportProductBatches(rows, batch = PASSPORT_WRITE_BATCH) {
  const count = Math.max(0, Number(rows) || 0);
  if (!count) return 0;
  return Math.ceil(count / batch);
}

/**
 * Queries the pre-fix daily job spent before it could record completion:
 * two serving deletes, one product batch per 80 rows, the same number of
 * observation batches, and the completion marker. For the measured
 * 2026-12-12 dumps (63,784 contracts and 12,726 RFx) that is 1,919, above
 * the 1,000-query invocation cap. The 958 product batches alone are not.
 */
export function passportHistoricalInvocationQueries(contracts, rfx, batch = 80) {
  const product = passportProductBatches(contracts, batch) + passportProductBatches(rfx, batch);
  return 2 + product + product + 1;
}

/**
 * Queries reserved before this writer will publish. The fixed term covers
 * schema ensure, the previous-publish probe, stage reset, the count check,
 * the publish batch, and index cleanup. Product batches are the only term
 * that grows with the dump.
 */
export function passportPlannedInvocationQueries(contracts, rfx, batch = PASSPORT_WRITE_BATCH) {
  const product = passportProductBatches(contracts, batch) + passportProductBatches(rfx, batch);
  return 12 + product;
}

const COUNTED_TABLES = new Set([
  "passport_contracts",
  "passport_rfx",
  "passport_contracts_stage",
  "passport_rfx_stage",
]);

function noteQuery(state, reserve = PASSPORT_COMMIT_RESERVE) {
  if (state.spent + 1 > state.budget - reserve) {
    const error = new Error("PASSPort invocation query budget exceeded before publish");
    error.code = "PASSPORT_QUERY_BUDGET";
    throw error;
  }
  state.spent += 1;
}

async function counted(state, fn, reserve = PASSPORT_COMMIT_RESERVE) {
  noteQuery(state, reserve);
  return fn();
}

function deadlineError() {
  const error = new Error("scheduled step deadline");
  error.code = "PASSPORT_DEADLINE";
  return error;
}

function dedupePassportRows(rows, idField) {
  const kept = new Map();
  for (const row of rows || []) {
    const epin = String(row?.epin_norm || "").trim();
    const id = String(row?.[idField] || epin).trim();
    if (!epin || !id) continue;
    kept.set(`${epin}\0${id}`, row);
  }
  return [...kept.values()];
}

function payloadTooLarge(row) {
  return JSON.stringify(row).length > PASSPORT_PAYLOAD_MAX_BYTES;
}

function metaStmt(env, key, value) {
  return env.DB.prepare(
    "INSERT OR REPLACE INTO passport_ingest_meta (key, value) VALUES (?, ?)",
  ).bind(String(key), String(value ?? ""));
}

async function tableExists(env, name) {
  const row = await env.DB.prepare(
    "SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).bind(name).first();
  return Boolean(row);
}

async function tableCount(env, table) {
  if (!COUNTED_TABLES.has(table)) throw new Error(`unexpected passport table: ${table}`);
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first();
  return Number(row?.n ?? row?.["COUNT(*)"] ?? 0);
}

async function ensureStageTables(env, state) {
  await counted(state, () => env.DB.batch([
    env.DB.prepare(CONTRACT_STAGE_SQL),
    env.DB.prepare(RFX_STAGE_SQL),
  ]), 0);
}

async function clearStage(env, state) {
  await counted(
    state,
    () => env.DB.prepare("DELETE FROM passport_contracts_stage").run(),
    PASSPORT_COMMIT_RESERVE,
  );
  await counted(
    state,
    () => env.DB.prepare("DELETE FROM passport_rfx_stage").run(),
    PASSPORT_COMMIT_RESERVE,
  );
}

async function discardStage(env) {
  try {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM passport_contracts_stage"),
      env.DB.prepare("DELETE FROM passport_rfx_stage"),
    ]);
  } catch (error) {
    console.error("passport stage discard failed:", String(error?.message || error));
  }
}

function contractStageInsert(env, row, ingestedAt) {
  return env.DB.prepare(
    `INSERT OR REPLACE INTO passport_contracts_stage
      (epin, epin_norm, ctr_id, contract_id, title, agency, vendor, status,
       procurement_method, contract_type, award_amount, current_amount, encumbered_amount, paid_amount,
       start_date, end_date, registration_date, payload, ingested_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    row.epin,
    row.epin_norm,
    row.ctr_id || row.epin_norm,
    row.contract_id,
    row.title,
    row.agency,
    row.vendor,
    row.status,
    row.procurement_method,
    row.contract_type,
    row.award_amount,
    row.current_amount,
    row.encumbered_amount,
    row.paid_amount,
    row.start_date,
    row.end_date,
    row.registration_date,
    JSON.stringify(row),
    ingestedAt,
  );
}

function rfxStageInsert(env, row, ingestedAt) {
  return env.DB.prepare(
    `INSERT OR REPLACE INTO passport_rfx_stage
      (epin, epin_norm, rfp_id, procurement_name, agency, rfx_status,
       release_date, due_date, procurement_method, main_commodity, industry,
       payload, ingested_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    row.epin,
    row.epin_norm,
    row.rfp_id || row.epin_norm,
    row.procurement_name,
    row.agency,
    row.rfx_status,
    row.release_date,
    row.due_date,
    row.procurement_method,
    row.main_commodity,
    row.industry,
    JSON.stringify(row),
    ingestedAt,
  );
}

async function writeStageChunks(env, state, rows, signal, insertFor) {
  for (let i = 0; i < rows.length; i += PASSPORT_WRITE_BATCH) {
    if (signal?.aborted) throw deadlineError();
    const chunk = rows.slice(i, i + PASSPORT_WRITE_BATCH);
    await counted(
      state,
      () => env.DB.batch(chunk.map((row) => insertFor(row))),
      PASSPORT_COMMIT_RESERVE,
    );
  }
}

async function cleanupPublishedTables(env, state = null) {
  const run = () => env.DB.batch([
    env.DB.prepare("DROP TABLE IF EXISTS passport_contracts_prev"),
    env.DB.prepare("DROP TABLE IF EXISTS passport_rfx_prev"),
    env.DB.prepare(
      "CREATE INDEX IF NOT EXISTS idx_passport_contracts_epin ON passport_contracts(epin_norm)",
    ),
    env.DB.prepare(
      "CREATE INDEX IF NOT EXISTS idx_passport_contracts_status ON passport_contracts(status)",
    ),
    env.DB.prepare(
      "CREATE INDEX IF NOT EXISTS idx_passport_rfx_epin ON passport_rfx(epin_norm)",
    ),
    env.DB.prepare(CONTRACT_STAGE_SQL),
    env.DB.prepare(RFX_STAGE_SQL),
  ]);
  if (state) await counted(state, run, 0);
  else await run();
}

async function publishStaged(env, state, spec) {
  const stagedContracts = await counted(state, () => tableCount(env, "passport_contracts_stage"), 0);
  const stagedRfx = await counted(state, () => tableCount(env, "passport_rfx_stage"), 0);
  if (stagedContracts !== spec.contracts.length || stagedRfx !== spec.rfx.length) {
    const error = new Error("staged row count does not match the parsed snapshot");
    error.code = "PASSPORT_STAGE_MISMATCH";
    error.staged_contracts = stagedContracts;
    error.staged_rfx = stagedRfx;
    throw error;
  }
  const lastModified = JSON.stringify(spec.lastModified || {});
  const coverage = JSON.stringify(spec.categoryCoverage || {});
  // The rename that frees a table name has to commit before the statement that
  // reuses that name is prepared. One batch cannot prepare both.
  await counted(state, () => env.DB.batch([
    metaStmt(env, "publish_phase", "renamed"),
    metaStmt(env, "staged_contract_rows", spec.contracts.length),
    metaStmt(env, "staged_rfx_rows", spec.rfx.length),
    metaStmt(env, "staged_contract_rows_parsed", spec.parsedContracts),
    metaStmt(env, "staged_rfx_rows_parsed", spec.parsedRfx),
    metaStmt(env, "staged_ingested_at", spec.ingestedAt),
    metaStmt(env, "staged_last_modified", lastModified),
  ]), 0);
  await counted(state, () => env.DB.batch([
    env.DB.prepare("ALTER TABLE passport_contracts RENAME TO passport_contracts_prev"),
    env.DB.prepare("ALTER TABLE passport_rfx RENAME TO passport_rfx_prev"),
  ]), 0);
  const queriesAfterPublish = state.spent + 1;
  await counted(state, () => env.DB.batch([
    env.DB.prepare("ALTER TABLE passport_contracts_stage RENAME TO passport_contracts"),
    env.DB.prepare("ALTER TABLE passport_rfx_stage RENAME TO passport_rfx"),
    metaStmt(env, "ingested_at", spec.ingestedAt),
    metaStmt(env, "contract_rows", spec.contracts.length),
    metaStmt(env, "rfx_rows", spec.rfx.length),
    metaStmt(env, "contract_rows_parsed", spec.parsedContracts),
    metaStmt(env, "rfx_rows_parsed", spec.parsedRfx),
    metaStmt(env, "last_modified", lastModified),
    metaStmt(env, "last_attempt_at", spec.ingestedAt),
    metaStmt(env, "last_ok", "true"),
    metaStmt(env, "last_error", ""),
    metaStmt(env, "last_error_detail", ""),
    metaStmt(env, "publish_phase", "complete"),
    metaStmt(env, "dual_write_contracts", "0"),
    metaStmt(env, "dual_write_rfx", "0"),
    metaStmt(env, "dual_write_errors", "0"),
    metaStmt(env, "rfx_category_coverage", coverage),
    metaStmt(env, "queries_spent", queriesAfterPublish),
  ]), 0);
}

async function restoreParkedServing(env) {
  for (const [serving, prev] of [
    ["passport_contracts", "passport_contracts_prev"],
    ["passport_rfx", "passport_rfx_prev"],
  ]) {
    try {
      if (await tableExists(env, serving) || !(await tableExists(env, prev))) continue;
      await env.DB.prepare(`ALTER TABLE ${prev} RENAME TO ${serving}`).run();
    } catch (error) {
      console.error("passport serving restore failed:", serving, String(error?.message || error));
    }
  }
}

function publishFailureReason(error, signal) {
  if (
    signal?.aborted
    || error?.code === "PASSPORT_DEADLINE"
    || error?.name === "AbortError"
  ) {
    return "scheduled-step-deadline";
  }
  if (error?.code === "PASSPORT_QUERY_BUDGET") return "invocation-query-budget";
  if (error?.code === "PASSPORT_STAGE_MISMATCH") return "stage-count-mismatch";
  if (error?.code === "PASSPORT_ROW_TOO_LARGE") return error.reason || "contracts-row-too-large";
  return "publish-failed";
}

/**
 * Stage one parsed snapshot and swap it into the serving tables only when the
 * staged counts match. Parking the previous tables and promoting the stage are
 * separate batches, because the promoted name cannot be prepared while it still
 * exists. A failed batch rolls back inside D1. An isolate kill between those
 * batches leaves the previous rows under *_prev for the next run to finish or
 * restore; it does not delete them first.
 */
export async function publishPassportSnapshot(env, spec = {}) {
  if (!env?.DB) return { ok: false, reason: "no-db" };
  const signal = spec.signal;
  const state = {
    spent: 0,
    budget: spec.queryBudget ?? PASSPORT_INVOCATION_QUERY_BUDGET,
  };
  const contractRows = dedupePassportRows(spec.contracts, "ctr_id");
  const rfxRows = dedupePassportRows(spec.rfx, "rfp_id");
  try {
    if (signal?.aborted) throw deadlineError();
    if (contractRows.some(payloadTooLarge)) {
      const error = new Error("contract row exceeds the statement payload ceiling");
      error.code = "PASSPORT_ROW_TOO_LARGE";
      error.reason = "contracts-row-too-large";
      throw error;
    }
    if (rfxRows.some(payloadTooLarge)) {
      const error = new Error("RFx row exceeds the statement payload ceiling");
      error.code = "PASSPORT_ROW_TOO_LARGE";
      error.reason = "rfx-row-too-large";
      throw error;
    }
    if (!contractRows.length || !rfxRows.length) {
      const error = new Error("refusing to publish an empty PASSPort snapshot");
      error.code = "PASSPORT_EMPTY";
      throw error;
    }
    await ensureStageTables(env, state);
    await clearStage(env, state);
    await writeStageChunks(
      env,
      state,
      contractRows,
      signal,
      (row) => contractStageInsert(env, row, spec.ingestedAt),
    );
    await writeStageChunks(
      env,
      state,
      rfxRows,
      signal,
      (row) => rfxStageInsert(env, row, spec.ingestedAt),
    );
    if (signal?.aborted) throw deadlineError();
    await publishStaged(env, state, {
      ...spec,
      contracts: contractRows,
      rfx: rfxRows,
    });
    try {
      await cleanupPublishedTables(env, state);
    } catch (error) {
      console.error("passport publish cleanup failed:", String(error?.message || error));
    }
    return {
      ok: true,
      queries_spent: state.spent,
      contracts: contractRows.length,
      rfx: rfxRows.length,
    };
  } catch (error) {
    const reason = publishFailureReason(error, signal);
    await restoreParkedServing(env);
    await discardStage(env);
    await recordPassportIngestFailure(env, reason, {
      phase: "stage",
      message: String(error?.message || error),
      expected_contracts: contractRows.length,
      expected_rfx: rfxRows.length,
      parsed_contracts: spec.parsedContracts ?? null,
      parsed_rfx: spec.parsedRfx ?? null,
      queries_spent: state.spent,
      query_budget: state.budget,
      staged_contracts: error?.staged_contracts ?? null,
      staged_rfx: error?.staged_rfx ?? null,
    });
    return { ok: false, reason, queries_spent: state.spent };
  }
}

async function repairRenamedPublish(env) {
  const contractsPrev = await tableExists(env, "passport_contracts_prev");
  const rfxPrev = await tableExists(env, "passport_rfx_prev");
  if (!contractsPrev && !rfxPrev) return null;

  // The serving name can be absent when the process died after parking the
  // previous tables and before promoting the stage. Promote only a still-present
  // stage; otherwise put the parked copy back and refuse the new vintage.
  for (const [serving, stage] of [
    ["passport_contracts", "passport_contracts_stage"],
    ["passport_rfx", "passport_rfx_stage"],
  ]) {
    if (!(await tableExists(env, serving)) && await tableExists(env, stage)) {
      await env.DB.prepare(`ALTER TABLE ${stage} RENAME TO ${serving}`).run();
    }
  }
  if (!(await tableExists(env, "passport_contracts")) || !(await tableExists(env, "passport_rfx"))) {
    await restoreParkedServing(env);
    await recordPassportIngestFailure(env, "publish-incomplete", {
      contracts_prev: contractsPrev,
      rfx_prev: rfxPrev,
      restored: "prev",
    });
    return { ok: false, reason: "publish-incomplete" };
  }

  const meta = await readPassportMetaDirect(env);
  const stagedAt = meta.staged_ingested_at || "";
  const stagedContracts = Number(meta.staged_contract_rows);
  const stagedRfx = Number(meta.staged_rfx_rows);
  let servingContracts = null;
  let servingRfx = null;
  try {
    servingContracts = await tableCount(env, "passport_contracts");
    servingRfx = await tableCount(env, "passport_rfx");
  } catch (error) {
    await recordPassportIngestFailure(env, "publish-incomplete", {
      phase: meta.publish_phase || null,
      message: String(error?.message || error),
      contracts_prev: contractsPrev,
      rfx_prev: rfxPrev,
    });
    return { ok: false, reason: "publish-incomplete" };
  }

  const recoverable = Boolean(stagedAt)
    && Number.isFinite(stagedContracts)
    && Number.isFinite(stagedRfx)
    && servingContracts === stagedContracts
    && servingRfx === stagedRfx;
  if (!recoverable) {
    await recordPassportIngestFailure(env, "publish-incomplete", {
      phase: meta.publish_phase || null,
      staged_ingested_at: stagedAt || null,
      staged_contract_rows: meta.staged_contract_rows || null,
      staged_rfx_rows: meta.staged_rfx_rows || null,
      serving_contracts: servingContracts,
      serving_rfx: servingRfx,
      contracts_prev: contractsPrev,
      rfx_prev: rfxPrev,
    });
    return { ok: false, reason: "publish-incomplete" };
  }

  await writePassportMeta(env, [
    ["ingested_at", stagedAt],
    ["contract_rows", String(stagedContracts)],
    ["rfx_rows", String(stagedRfx)],
    ["contract_rows_parsed", String(meta.staged_contract_rows_parsed || stagedContracts)],
    ["rfx_rows_parsed", String(meta.staged_rfx_rows_parsed || stagedRfx)],
    ["last_modified", meta.staged_last_modified || ""],
    ["last_attempt_at", stagedAt],
    ["last_ok", "true"],
    ["last_error", ""],
    ["last_error_detail", ""],
    ["publish_phase", "complete"],
  ]);
  try {
    await cleanupPublishedTables(env);
  } catch (error) {
    console.error("passport publish cleanup failed:", String(error?.message || error));
  }
  let lastModified = null;
  try {
    lastModified = JSON.parse(meta.staged_last_modified || "null");
  } catch {
    lastModified = null;
  }
  return {
    ok: true,
    repaired: true,
    contracts: stagedContracts,
    rfx: stagedRfx,
    ingested_at: stagedAt,
    last_modified: lastModified,
  };
}

async function readPassportMetaDirect(env) {
  const result = await env.DB.prepare("SELECT key, value FROM passport_ingest_meta").all();
  const rows = result?.results || result || [];
  const meta = { ok: true };
  for (const row of rows) {
    if (row?.key) meta[row.key] = row.value;
  }
  return meta;
}

async function recordFetchFailure(env, reason, extra) {
  await recordPassportIngestFailure(env, reason, extra);
  const dual_write_backfill = await backfillPassportSourceRecordsFromProduct(env).catch(() => null);
  return { ok: false, reason, dual_write_backfill };
}

export async function ingestPassportPublic(env, opts = {}) {
  if (!env.DB) return { ok: false, reason: "no-db" };

  // Finish or restore a parked rename before schema ensure. Ensure creates a
  // missing serving table, which would hide the parked copy behind an empty one.
  const repaired = await repairRenamedPublish(env);
  if (repaired) return repaired;

  // Ensure tables exist before any read or stage write. A missed migration must
  // not turn into a delete of the last good serving rows.
  try {
    await ensurePassportSchema(env);
  } catch (e) {
    console.error("passport schema ensure failed:", String(e?.message || e));
    await recordPassportIngestFailure(env, "schema-ensure-failed", {
      message: String(e?.message || e),
    });
    return { ok: false, reason: "schema-ensure-failed" };
  }

  if (opts.signal?.aborted) {
    await recordPassportIngestFailure(env, "scheduled-step-deadline", { phase: "before-fetch" });
    return { ok: false, reason: "scheduled-step-deadline" };
  }

  let ctrRes;
  let rfxRes;
  try {
    [ctrRes, rfxRes] = await Promise.all([
      fetch(CONTRACT_DATA_URL, { redirect: "follow", headers: PASSPORT_FETCH_HEADERS, signal: opts.signal }),
      fetch(RFX_DATA_URL, { redirect: "follow", headers: PASSPORT_FETCH_HEADERS, signal: opts.signal }),
    ]);
  } catch (e) {
    if (opts.signal?.aborted || e?.name === "AbortError") {
      await recordPassportIngestFailure(env, "scheduled-step-deadline", {
        phase: "fetch",
        message: String(e?.message || e),
      });
      return { ok: false, reason: "scheduled-step-deadline" };
    }
    return recordFetchFailure(env, "fetch-threw", { message: String(e?.message || e) });
  }

  if (!ctrRes.ok) return recordFetchFailure(env, `contracts-http-${ctrRes.status}`);
  if (!rfxRes.ok) return recordFetchFailure(env, `rfx-http-${rfxRes.status}`);

  const [ctrText, rfxText] = await Promise.all([ctrRes.text(), rfxRes.text()]);
  const ctrBodyErr = classifyPassportDumpBody(ctrText, "contracts");
  if (ctrBodyErr) {
    return recordFetchFailure(env, ctrBodyErr, {
      content_type: ctrRes.headers.get("content-type"),
      body_prefix: String(ctrText || "").slice(0, 80),
    });
  }
  const rfxBodyErr = classifyPassportDumpBody(rfxText, "rfx");
  if (rfxBodyErr) {
    return recordFetchFailure(env, rfxBodyErr, {
      content_type: rfxRes.headers.get("content-type"),
      body_prefix: String(rfxText || "").slice(0, 80),
    });
  }

  const parsedContracts = parseContractsDump(ctrText);
  const parsedRfx = parseRfxDump(rfxText);
  const contracts = dedupePassportRows(parsedContracts, "ctr_id");
  const rfx = dedupePassportRows(parsedRfx, "rfp_id");
  if (!contracts.length) return recordFetchFailure(env, "contracts-empty");
  if (!rfx.length) return recordFetchFailure(env, "rfx-empty");
  if (contracts.some(payloadTooLarge)) {
    await recordPassportIngestFailure(env, "contracts-row-too-large", {
      payload_max_bytes: PASSPORT_PAYLOAD_MAX_BYTES,
    });
    return { ok: false, reason: "contracts-row-too-large" };
  }
  if (rfx.some(payloadTooLarge)) {
    await recordPassportIngestFailure(env, "rfx-row-too-large", {
      payload_max_bytes: PASSPORT_PAYLOAD_MAX_BYTES,
    });
    return { ok: false, reason: "rfx-row-too-large" };
  }

  const ingestedAt = opts.now ? new Date(opts.now).toISOString() : new Date().toISOString();
  const lastModified = {
    contracts: ctrRes.headers.get("last-modified") || null,
    rfx: rfxRes.headers.get("last-modified") || null,
  };
  // Category coverage for this population (exact L3 label match). Advisory: a coverage
  // failure is recorded, never a reason to fail the RFx materialization itself.
  let categoryCoverage;
  try {
    categoryCoverage = { measured_at: ingestedAt, ...passportRfxCommodityCoverage(rfx) };
  } catch (e) {
    categoryCoverage = { measured_at: ingestedAt, state: "error", error: String(e?.message || e) };
  }

  const published = await publishPassportSnapshot(env, {
    contracts,
    rfx,
    parsedContracts: parsedContracts.length,
    parsedRfx: parsedRfx.length,
    ingestedAt,
    lastModified,
    signal: opts.signal,
    queryBudget: opts.queryBudget,
    categoryCoverage,
  });
  if (!published.ok) return published;

  const sourceRecordInsert = sourceRecordInsertOrNull(env);
  let dualWriteContracts = 0;
  let dualWriteRfx = 0;
  let dualWriteErrors = 0;
  let dualWriteStopped = false;
  async function dualWritePopulation(rows, system, kind) {
    if (!sourceRecordInsert || dualWriteStopped) return 0;
    let written = 0;
    for (let i = 0; i < rows.length; i += PASSPORT_WRITE_BATCH) {
      if (dualWriteStopped) break;
      const chunk = rows.slice(i, i + PASSPORT_WRITE_BATCH);
      try {
        written += await dualWriteChunkWithEnv(env, sourceRecordInsert, system, kind, chunk, ingestedAt);
      } catch (e) {
        dualWriteErrors += 1;
        console.error(`passport ${kind} dual-write failed:`, String(e?.message || e));
        if (/too many api requests|query budget/i.test(String(e?.message || e))) dualWriteStopped = true;
      }
    }
    return written;
  }
  dualWriteContracts = await dualWritePopulation(contracts, "passport_public_contracts", "contract");
  dualWriteRfx = await dualWritePopulation(rfx, "passport_public_rfx", "rfx");

  // Dual-write enabled but wrote nothing while product has rows — recover from product payloads.
  // A budget stop is not retried here; discovery completion does not wait on observations.
  if (
    !dualWriteStopped
    && sourceRecordDualWriteEnabled(env, PASSPORT_SOURCE_RECORD_DUAL_WRITE_FLAG)
    && dualWriteContracts === 0
    && dualWriteRfx === 0
  ) {
    const bf = await backfillPassportSourceRecordsFromProduct(env, { ingestedAt }).catch(() => null);
    if (bf?.ok) {
      dualWriteContracts = bf.contracts;
      dualWriteRfx = bf.rfx;
    }
  }
  try {
    await writePassportMeta(env, [
      ["dual_write_contracts", String(dualWriteContracts)],
      ["dual_write_rfx", String(dualWriteRfx)],
      ["dual_write_errors", String(dualWriteErrors)],
    ]);
  } catch (e) {
    console.error("passport dual-write meta failed:", String(e?.message || e));
  }

  return {
    ok: true,
    contracts: contracts.length,
    rfx: rfx.length,
    ingested_at: ingestedAt,
    last_modified: lastModified,
    rfx_category_coverage: categoryCoverage,
    queries_spent: published.queries_spent,
    dual_write: {
      contracts: dualWriteContracts,
      rfx: dualWriteRfx,
      errors: dualWriteErrors,
    },
  };
}

/** Publisher-stable source key matching each PASSPort materialization primary key. */
export function passportSourceSystemId(kind, record) {
  const epin = String(record?.epin_norm || normId(record?.epin) || "").trim();
  if (kind === "contract") {
    return `contract:${epin}:${String(record?.ctr_id || epin).trim()}`;
  }
  if (kind === "rfx") {
    return `rfx:${epin}:${String(record?.rfp_id || epin).trim()}`;
  }
  throw new Error(`unknown PASSPort observation kind: ${kind}`);
}

function payloadsFrom(rows) {
  return (rows?.results || []).map((r) => {
    try { return JSON.parse(r.payload); } catch { return null; }
  }).filter(Boolean);
}

/**
 * SQL-backed EPIN lookup for one PIN. Tries exact → strip-suffix → pin-prefix-of-epin
 * → epin-prefix-of-pin (len ≥ EPIN_PREFIX_MIN_LEN, remainder task/line tails) without loading
 * the full EPIN corpus into memory.
 */
async function resolveTableForPin(env, table, pin) {
  if (!PASSPORT_TABLES.has(table)) {
    throw new Error(`invalid passport table: ${table}`);
  }
  const p = normId(pin);
  if (!p) return { rows: [], join: null };

  // 1) exact
  let res = await env.DB.prepare(
    `SELECT payload, epin_norm FROM ${table} WHERE epin_norm = ? LIMIT 25`,
  ).bind(p).all();
  if (res.results?.length) {
    return { rows: payloadsFrom(res), join: { method: "exact", epin: p } };
  }

  // 2) strip one (or two) trailing suffixes from PIN
  let stripped = stripOneSuffix(p);
  if (stripped) {
    res = await env.DB.prepare(
      `SELECT payload, epin_norm FROM ${table} WHERE epin_norm = ? LIMIT 25`,
    ).bind(stripped).all();
    if (res.results?.length) {
      return { rows: payloadsFrom(res), join: { method: "pin_strip_suffix", epin: stripped } };
    }
    const stripped2 = stripOneSuffix(stripped);
    if (stripped2) {
      res = await env.DB.prepare(
        `SELECT payload, epin_norm FROM ${table} WHERE epin_norm = ? LIMIT 25`,
      ).bind(stripped2).all();
      if (res.results?.length) {
        return { rows: payloadsFrom(res), join: { method: "pin_strip_suffix", epin: stripped2 } };
      }
    }
  }

  // 3) PIN is prefix of EPIN (short notice PIN → longer PASSPort EPIN)
  if (p.length >= EPIN_PREFIX_MIN_LEN) {
    res = await env.DB.prepare(
      `SELECT payload, epin_norm FROM ${table}
        WHERE epin_norm LIKE ? AND length(epin_norm) > ?
        LIMIT 25`,
    ).bind(`${p}%`, p.length).all();
    const filtered = (res.results || []).filter((row) => {
      const rest = String(row.epin_norm).slice(p.length);
      return restOkForPrefixJoin(rest);
    });
    if (filtered.length) {
      return {
        rows: payloadsFrom({ results: filtered }),
        join: { method: "pin_prefix_of_epin", epin: filtered[0].epin_norm },
      };
    }
  }

  // 4) EPIN is prefix of PIN — candidate EPINs are prefixes of p with len ≥ min
  const prefixCandidates = [];
  for (let L = Math.min(p.length - 1, 20); L >= EPIN_PREFIX_MIN_LEN; L--) {
    const rest = p.slice(L);
    if (restOkForPrefixJoin(rest)) {
      prefixCandidates.push(p.slice(0, L));
    }
  }
  if (prefixCandidates.length) {
    // Prefer longest prefix (first in list)
    for (const cand of prefixCandidates) {
      res = await env.DB.prepare(
        `SELECT payload, epin_norm FROM ${table} WHERE epin_norm = ? LIMIT 25`,
      ).bind(cand).all();
      if (res.results?.length) {
        return {
          rows: payloadsFrom(res),
          join: { method: "epin_prefix_of_pin", epin: cand },
        };
      }
    }
  }

  return { rows: [], join: null };
}

function classifyLookupError(err) {
  const msg = String(err?.message || err || "");
  // D1 / SQLite missing-table shapes seen in the field.
  if (/no such table/i.test(msg) || /passport_(contracts|rfx)/i.test(msg) && /not found|does not exist/i.test(msg)) {
    return "schema_missing";
  }
  return "query_failed";
}

function isRetryableLookupError(err) {
  return /database is locked|database busy|busy timeout|temporar|timeout|overloaded/i
    .test(String(err?.message || err || ""));
}

async function resolveTableWithRetry(env, table, pin) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await resolveTableForPin(env, table, pin);
    } catch (error) {
      lastError = error;
      if (!isRetryableLookupError(error) || attempt === 1) throw error;
      // Let the D1 scheduler release a transient read lock before retrying.
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw lastError;
}

/**
 * Look up PASSPort rows for a City Record PIN using strict EPIN join strategies.
 *
 * Three-state honesty (same family as payment_state in Checkbook lifecycle):
 *   - ok: query succeeded (rows may still be empty → genuine unmatched)
 *   - error: D1/query failure → panel must show unavailable, never confident empty
 *   - skipped: no DB or no PIN
 */
export async function lookupPassportForPin(env, pin) {
  if (!env.DB || !pin) {
    return {
      contracts: [],
      rfx: [],
      contractJoin: null,
      rfxJoin: null,
      lookupStatus: { contracts: "skipped", rfx: "skipped" },
    };
  }

  try {
    // Self-heal missing tables once per lookup path so a deploy without migrations
    // degrades to empty-ok (source coverage) rather than operational error forever.
    await ensurePassportSchema(env);
  } catch (e) {
    console.error("passport lookup schema ensure failed:", String(e?.message || e));
    return {
      contracts: [],
      rfx: [],
      contractJoin: null,
      rfxJoin: null,
      lookupStatus: { contracts: "error", rfx: "error" },
      lookupError: "schema_ensure_failed",
    };
  }

  const [contractResult, rfxResult] = await Promise.allSettled([
    resolveTableWithRetry(env, "passport_contracts", pin),
    resolveTableWithRetry(env, "passport_rfx", pin),
  ]);
  const failures = {};
  const read = (result, kind) => {
    if (result.status === "fulfilled") return result.value;
    const errorKind = classifyLookupError(result.reason);
    failures[kind] = errorKind;
    console.error("passport lookup failed:", kind, errorKind, String(result.reason?.message || result.reason));
    return { rows: [], join: null };
  };
  const ctr = read(contractResult, "contracts");
  const rfx = read(rfxResult, "rfx");
  const lookupStatus = {
    contracts: contractResult.status === "fulfilled" ? "ok" : "error",
    rfx: rfxResult.status === "fulfilled" ? "ok" : "error",
  };
  return {
    contracts: ctr.rows,
    rfx: rfx.rows,
    contractJoin: ctr.join,
    rfxJoin: rfx.join,
    lookupStatus,
    ...(Object.keys(failures).length ? {
      lookupErrors: failures,
      lookupError: failures.contracts || failures.rfx,
    } : {}),
  };
}

// Re-export pure join helpers for tests / other modules.
export { joinPinToEpin, normId };
