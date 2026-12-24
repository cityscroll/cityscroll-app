// PASSPort Public contracts + RFx edge materialization.
//
// Daily cron downloads the portal's JavaScript data dumps, stages them, and
// replaces passport_contracts / passport_rfx only after the staged rows match
// the parsed snapshot in count and ingested_at. Matching counts alone are not
// a vintage. A failed attempt leaves the previous serving rows and their
// ingested_at in place. Lifecycle compute joins City Record PINs to EPINs
// from those tables. Clients read GET /contract-lifecycle and
// GET /passport-discovery from that materialization — no live PASSPort fetch
// from the browser.

import {
  CONTRACT_DATA_URL,
  RFX_DATA_URL,
  iteratePassportDataRows,
  mapContractRow,
  mapRfxRow,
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
/** Max age for the publisher's PASSPort file Last-Modified before discovery marks the copy stale. */
export const PASSPORT_SOURCE_STALE_AFTER_MS = 36 * 60 * 60 * 1000;

/**
 * Browser-like fetch headers. Empty User-Agent is rejected by the portal (HTTP 403);
 * Workers must not rely on the default subrequest UA for these dumps.
 * Cache-Control/Pragma prevent intermediaries from returning a stale cached .js dump.
 */
export const PASSPORT_FETCH_HEADERS = Object.freeze({
  "User-Agent":
    "Mozilla/5.0 (compatible; CityScrollBot/1.0; +https://cityscroll.org; PASSPort Public dataJs materialization)",
  Accept: "application/javascript, text/javascript, */*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Cache-Control": "no-cache",
  Pragma: "no-cache",
});

/** Build a cache-busted dump URL so Worker edge caches cannot replay an earlier day's .js file. */
export function passportDumpRequestUrl(baseUrl, cacheToken) {
  const parsed = new URL(baseUrl);
  if (cacheToken != null && String(cacheToken).trim()) {
    parsed.searchParams.set("v", String(cacheToken).trim());
  }
  return parsed.toString();
}

/** Parse passport_ingest_meta.last_modified JSON into contracts/rfx Last-Modified strings. */
export function parsePassportLastModifiedMeta(raw) {
  if (!raw) return { contracts: null, rfx: null };
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    return {
      contracts: parsed?.contracts ? String(parsed.contracts) : null,
      rfx: parsed?.rfx ? String(parsed.rfx) : null,
    };
  } catch {
    return { contracts: null, rfx: null };
  }
}

/**
 * Pure staleness guard for a PASSPort publisher Last-Modified timestamp against
 * a reference clock or newer observed publisher timestamp.
 * @param {string|null|undefined} sourceTimestamp
 * @param {number|Date|string} [reference]
 * @param {number} [maxAgeMs]
 */
export function passportSourceIsStale(
  sourceTimestamp,
  reference = Date.now(),
  maxAgeMs = PASSPORT_SOURCE_STALE_AFTER_MS,
) {
  if (!sourceTimestamp) return false;
  const t = Date.parse(String(sourceTimestamp));
  if (!Number.isFinite(t)) return true;
  const refMs = reference instanceof Date
    ? reference.getTime()
    : (typeof reference === "string" ? Date.parse(reference) : Number(reference));
  if (!Number.isFinite(refMs)) return false;
  return refMs - t > maxAgeMs;
}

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

// Another reader can run schema ensure while a publish has parked the serving
// tables. Creating a fresh empty table in that hole hides the parked snapshot.
// Put a uniform parked snapshot back when the serving name is missing or
// empty, and never replace a non-empty serving table from here.
async function adoptParkedServingIfUnserved(env) {
  for (const pop of PASSPORT_POPULATIONS) {
    try {
      if (!(await tableExists(env, pop.prev))) continue;
      const prev = await tableVintage(env, pop.prev);
      if (!prev?.uniform) continue;
      if (!(await tableExists(env, pop.serving))) {
        await renameSnapshot(env, pop.prev, pop.serving);
        continue;
      }
      const serving = await tableVintage(env, pop.serving);
      if (!serving || serving.count === 0) {
        await dropSnapshotIfExists(env, pop.serving);
        if (await tableExists(env, pop.prev)) await renameSnapshot(env, pop.prev, pop.serving);
      }
    } catch (error) {
      console.error("passport parked adopt failed:", pop.serving, String(error?.message || error));
    }
  }
}

/**
 * Idempotent schema ensure for the PASSPort serving, meta, and stage tables.
 * Production deploys apply migrations via wrangler; this is the safety net so a
 * missed migration cannot turn every lifecycle lookup into a silent "error".
 * CREATE TABLE IF NOT EXISTS is cheap when tables already exist.
 */
async function ensurePassportSchemaOnce(env) {
  if (!env?.DB) return { ok: false, reason: "no-db" };
  await adoptParkedServingIfUnserved(env);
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

export async function readPassportIngestMeta(env, { ensureSchema = true } = {}) {
  if (!env?.DB) return { ok: false, reason: "no-db" };
  try {
    if (ensureSchema) await ensurePassportSchema(env);
    const result = await env.DB.prepare("SELECT key, value FROM passport_ingest_meta").all();
    const rows = result?.results || result || [];
    const meta = { ok: true };
    for (const row of rows) {
      if (row?.key) Object.assign(meta, { [row.key]: row.value });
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
    ["attempt_outcome", "failed"],
    ["attempt_phase", "failed"],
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
  const result = await env.DB.prepare(
    "SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).bind(name).all();
  const rows = result?.results || (Array.isArray(result) ? result : []);
  return rows.length > 0;
}

async function tableCount(env, table) {
  if (!COUNTED_TABLES.has(table)) throw new Error(`unexpected passport table: ${table}`);
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first();
  return Number(row?.n ?? row?.["COUNT(*)"] ?? 0);
}

const SNAPSHOT_TABLES = new Set([
  "passport_contracts",
  "passport_rfx",
  "passport_contracts_stage",
  "passport_rfx_stage",
  "passport_contracts_prev",
  "passport_rfx_prev",
  "passport_contracts_displaced",
  "passport_rfx_displaced",
]);

const PASSPORT_POPULATIONS = [
  {
    serving: "passport_contracts",
    stage: "passport_contracts_stage",
    prev: "passport_contracts_prev",
    displaced: "passport_contracts_displaced",
    countKey: "staged_contract_rows",
    parsedKey: "staged_contract_rows_parsed",
  },
  {
    serving: "passport_rfx",
    stage: "passport_rfx_stage",
    prev: "passport_rfx_prev",
    displaced: "passport_rfx_displaced",
    countKey: "staged_rfx_rows",
    parsedKey: "staged_rfx_rows_parsed",
  },
];

function assertSnapshotTable(name) {
  if (!SNAPSHOT_TABLES.has(name)) throw new Error(`unexpected passport table: ${name}`);
}

// One query. A table belongs to a vintage only when every row carries that
// ingested_at. MIN and MAX disagree when the rows are mixed, and both are
// null when the table is empty. A matching count is not that proof.
async function tableVintage(env, table) {
  assertSnapshotTable(table);
  if (!(await tableExists(env, table))) return null;
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n, MIN(ingested_at) AS min_at, MAX(ingested_at) AS max_at FROM ${table}`,
  ).first();
  const count = Number(row?.n ?? 0);
  const minAt = row?.min_at == null ? null : String(row.min_at);
  const maxAt = row?.max_at == null ? null : String(row.max_at);
  const uniform = count > 0 && minAt !== null && minAt === maxAt;
  return { count, ingested_at: uniform ? minAt : null, uniform };
}

function vintageMatches(vintage, ingestedAt, count) {
  return Boolean(ingestedAt)
    && Number.isInteger(count)
    && count > 0
    && Boolean(vintage?.uniform)
    && vintage.ingested_at === ingestedAt
    && vintage.count === count;
}

/**
 * A serving snapshot matches the last verified success only when both
 * populations are non-empty, uniform, and agree with meta on count and vintage.
 * The same count at a different ingested_at is not a match. An empty, partial,
 * or older copy is not a match and must not be treated as verified.
 */
export function passportServingMatchesVerified(contracts, rfx, meta) {
  if (!meta || String(meta.last_ok) !== "true") return false;
  const ingestedAt = meta.ingested_at ? String(meta.ingested_at) : "";
  const contractCount = Number(meta.contract_rows);
  const rfxCount = Number(meta.rfx_rows);
  return vintageMatches(contracts, ingestedAt, contractCount)
    && vintageMatches(rfx, ingestedAt, rfxCount);
}

async function dropSnapshotIfExists(env, name) {
  assertSnapshotTable(name);
  if (!(await tableExists(env, name))) return;
  await env.DB.prepare(`DROP TABLE ${name}`).run();
}

async function renameSnapshot(env, from, to) {
  assertSnapshotTable(from);
  assertSnapshotTable(to);
  await env.DB.prepare(`ALTER TABLE ${from} RENAME TO ${to}`).run();
}

async function displaceServing(env, serving, displaced) {
  if (!(await tableExists(env, serving))) return;
  const vintage = await tableVintage(env, serving);
  if (!vintage || vintage.count === 0) {
    await dropSnapshotIfExists(env, serving);
    return;
  }
  if (await tableExists(env, displaced)) {
    const holding = await tableVintage(env, displaced);
    if (holding && holding.count > 0) {
      throw new Error(`cannot displace ${serving}; ${displaced} already holds rows`);
    }
    await dropSnapshotIfExists(env, displaced);
  }
  await renameSnapshot(env, serving, displaced);
}

// Put the parked snapshot back when the serving name is missing, empty,
// mixed, or a different vintage. Leave a serving table that already matches
// the parked vintage, and keep the parked copy until a verified publish
// drops it.
async function restorePreviousSnapshots(env) {
  try {
    const meta = await readPassportMetaDirect(env);
    const contracts = await tableVintage(env, "passport_contracts");
    const rfx = await tableVintage(env, "passport_rfx");
    if (passportServingMatchesVerified(contracts, rfx, meta)) return;
  } catch (error) {
    console.error("passport serving verify failed:", String(error?.message || error));
  }
  for (const pop of PASSPORT_POPULATIONS) {
    try {
      const prev = await tableVintage(env, pop.prev);
      if (!prev?.uniform) continue;
      const serving = await tableVintage(env, pop.serving);
      if (serving?.uniform && serving.ingested_at === prev.ingested_at) continue;
      if (serving) await displaceServing(env, pop.serving, pop.displaced);
      if (!(await tableExists(env, pop.serving)) && await tableExists(env, pop.prev)) {
        await renameSnapshot(env, pop.prev, pop.serving);
      }
      const restored = await tableVintage(env, pop.serving);
      if (restored?.uniform && restored.ingested_at === prev.ingested_at) {
        await dropSnapshotIfExists(env, pop.displaced);
      }
    } catch (error) {
      console.error("passport serving restore failed:", pop.serving, String(error?.message || error));
    }
  }
}

async function countedStageCensus(state, env, table) {
  if (!COUNTED_TABLES.has(table)) throw new Error(`unexpected passport table: ${table}`);
  const row = await counted(state, () => env.DB.prepare(
    `SELECT COUNT(*) AS n, MIN(ingested_at) AS min_at, MAX(ingested_at) AS max_at FROM ${table}`,
  ).first(), 0);
  const count = Number(row?.n ?? 0);
  const minAt = row?.min_at == null ? null : String(row.min_at);
  const maxAt = row?.max_at == null ? null : String(row.max_at);
  return {
    count,
    ingested_at: count > 0 && minAt !== null && minAt === maxAt ? minAt : null,
  };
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
  const contractCount = spec.contractCount ?? spec.contracts.length;
  const rfxCount = spec.rfxCount ?? spec.rfx.length;
  const stagedContracts = await countedStageCensus(state, env, "passport_contracts_stage");
  const stagedRfx = await countedStageCensus(state, env, "passport_rfx_stage");
  if (
    stagedContracts.count !== contractCount
    || stagedRfx.count !== rfxCount
    || stagedContracts.ingested_at !== spec.ingestedAt
    || stagedRfx.ingested_at !== spec.ingestedAt
  ) {
    const error = new Error("staged rows do not match the parsed snapshot vintage");
    error.code = "PASSPORT_STAGE_MISMATCH";
    error.staged_contracts = stagedContracts.count;
    error.staged_rfx = stagedRfx.count;
    throw error;
  }
  const lastModified = JSON.stringify(spec.lastModified || {});
  const coverage = JSON.stringify(spec.categoryCoverage || {});
  // The rename that frees a table name has to commit before the statement that
  // reuses that name is prepared. One batch cannot prepare both.
  await counted(state, () => env.DB.batch([
    metaStmt(env, "publish_phase", "renamed"),
    metaStmt(env, "staged_contract_rows", contractCount),
    metaStmt(env, "staged_rfx_rows", rfxCount),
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
    metaStmt(env, "contract_rows", contractCount),
    metaStmt(env, "rfx_rows", rfxCount),
    metaStmt(env, "contract_rows_parsed", spec.parsedContracts),
    metaStmt(env, "rfx_rows_parsed", spec.parsedRfx),
    metaStmt(env, "last_modified", lastModified),
    metaStmt(env, "last_attempt_at", spec.ingestedAt),
    metaStmt(env, "last_ok", "true"),
    metaStmt(env, "last_error", ""),
    metaStmt(env, "last_error_detail", ""),
    metaStmt(env, "publish_phase", "complete"),
    metaStmt(env, "attempt_phase", "complete"),
    metaStmt(env, "attempt_outcome", "verified"),
    metaStmt(env, "dual_write_contracts", "0"),
    metaStmt(env, "dual_write_rfx", "0"),
    metaStmt(env, "dual_write_errors", "0"),
    metaStmt(env, "rfx_category_coverage", coverage),
    metaStmt(env, "queries_spent", queriesAfterPublish),
  ]), 0);
}

async function restoreParkedServing(env) {
  await restorePreviousSnapshots(env);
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
 * staged rows match the parsed snapshot's count and ingested_at. Parking the
 * previous tables and promoting the stage are separate batches, because the
 * promoted name cannot be prepared while it still exists. A failed batch rolls
 * back inside D1. An isolate kill between those batches leaves the previous
 * rows under *_prev. The next run promotes the stage only when both tables
 * belong to the staged vintage; otherwise it restores the parked snapshot.
 * It does not delete the last good copy first, and it does not treat a
 * same-count copy of an older snapshot as fresh.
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

  const meta = await readPassportMetaDirect(env);
  const stagedAt = String(meta.staged_ingested_at || "");
  const expected = new Map(PASSPORT_POPULATIONS.map((pop) => {
    const count = Number(meta[pop.countKey]);
    return [pop.serving, count];
  }));

  // Read the vintage before moving names. Promote a stage only when BOTH
  // populations can be shown to be the staged snapshot. A count match against
  // the previous rows is not that proof.
  const placement = new Map();
  for (const pop of PASSPORT_POPULATIONS) {
    const want = expected.get(pop.serving);
    const serving = await tableVintage(env, pop.serving);
    const stage = await tableVintage(env, pop.stage);
    if (vintageMatches(serving, stagedAt, want)) placement.set(pop.serving, "serving");
    else if (vintageMatches(stage, stagedAt, want)) placement.set(pop.serving, "stage");
    else placement.set(pop.serving, null);
  }

  if (PASSPORT_POPULATIONS.every((pop) => placement.get(pop.serving))) {
    try {
      for (const pop of PASSPORT_POPULATIONS) {
        if (placement.get(pop.serving) !== "stage") continue;
        await displaceServing(env, pop.serving, pop.displaced);
        if (await tableExists(env, pop.serving)) {
          throw new Error(`serving name still occupied: ${pop.serving}`);
        }
        await renameSnapshot(env, pop.stage, pop.serving);
      }
      const verified = [];
      for (const pop of PASSPORT_POPULATIONS) {
        verified.push(await tableVintage(env, pop.serving));
      }
      const ok = PASSPORT_POPULATIONS.every((pop, index) => (
        vintageMatches(verified[index], stagedAt, expected.get(pop.serving))
      ));
      if (ok) {
        const contractCount = expected.get("passport_contracts");
        const rfxCount = expected.get("passport_rfx");
        await writePassportMeta(env, [
          ["ingested_at", stagedAt],
          ["contract_rows", String(contractCount)],
          ["rfx_rows", String(rfxCount)],
          ["contract_rows_parsed", String(meta[PASSPORT_POPULATIONS[0].parsedKey] || contractCount)],
          ["rfx_rows_parsed", String(meta[PASSPORT_POPULATIONS[1].parsedKey] || rfxCount)],
          ["last_modified", meta.staged_last_modified || ""],
          ["last_attempt_at", stagedAt],
          ["last_ok", "true"],
          ["last_error", ""],
          ["last_error_detail", ""],
          ["publish_phase", "complete"],
        ]);
        try {
          await cleanupPublishedTables(env);
          await dropSnapshotIfExists(env, "passport_contracts_displaced");
          await dropSnapshotIfExists(env, "passport_rfx_displaced");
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
          contracts: contractCount,
          rfx: rfxCount,
          ingested_at: stagedAt,
          last_modified: lastModified,
        };
      }
    } catch (error) {
      console.error("passport staged promote failed:", String(error?.message || error));
    }
  }

  await restorePreviousSnapshots(env);
  const contractsNow = await tableVintage(env, "passport_contracts");
  const rfxNow = await tableVintage(env, "passport_rfx");
  await recordPassportIngestFailure(env, "publish-incomplete", {
    phase: meta.publish_phase || null,
    staged_ingested_at: stagedAt || null,
    staged_contract_rows: meta.staged_contract_rows || null,
    staged_rfx_rows: meta.staged_rfx_rows || null,
    serving_contracts: contractsNow?.count ?? null,
    serving_rfx: rfxNow?.count ?? null,
    serving_contracts_ingested_at: contractsNow?.ingested_at ?? null,
    serving_rfx_ingested_at: rfxNow?.ingested_at ?? null,
    contracts_prev: contractsPrev,
    rfx_prev: rfxPrev,
    restored: "prev",
  });
  const prevLeft = (
    await tableExists(env, "passport_contracts_prev")
    || await tableExists(env, "passport_rfx_prev")
  );
  if (!prevLeft) {
    try {
      await writePassportMeta(env, [["publish_phase", "restored"]]);
    } catch (error) {
      console.error("passport restore phase failed:", String(error?.message || error));
    }
  }
  return { ok: false, reason: "publish-incomplete" };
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


async function beginPassportIngestAttempt(env) {
  const contracts = await tableVintage(env, "passport_contracts");
  const rfx = await tableVintage(env, "passport_rfx");
  const meta = await readPassportMetaDirect(env);
  const at = new Date().toISOString();
  await writePassportMeta(env, [
    ["attempt_started_at", at],
    ["attempt_phase", "started"],
    ["attempt_outcome", "open"],
    ["attempt_serving_contract_rows", String(contracts?.count ?? 0)],
    ["attempt_serving_contracts_ingested_at", contracts?.ingested_at || ""],
    ["attempt_serving_rfx_rows", String(rfx?.count ?? 0)],
    ["attempt_serving_rfx_ingested_at", rfx?.ingested_at || ""],
    ["attempt_verified_ingested_at", meta.ingested_at || ""],
    ["attempt_verified_contract_rows", meta.contract_rows || ""],
    ["attempt_verified_rfx_rows", meta.rfx_rows || ""],
    ["attempt_verified_last_ok", meta.last_ok || ""],
  ]);
}

async function* responseTextChunks(response) {
  const body = response?.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          const tail = decoder.decode();
          if (tail) yield tail;
          return;
        }
        const text = decoder.decode(value, { stream: true });
        if (text) yield text;
      }
    } finally {
      try { reader.releaseLock(); } catch { /* already released */ }
    }
  }
  yield await response.text();
}

async function streamPassportPopulation(env, state, spec) {
  let response;
  try {
    response = await fetch(spec.url, {
      redirect: "follow",
      headers: PASSPORT_FETCH_HEADERS,
      signal: spec.signal,
    });
  } catch (error) {
    if (spec.signal?.aborted || error?.name === "AbortError") throw deadlineError();
    const thrown = new Error(String(error?.message || error));
    thrown.code = "PASSPORT_FETCH";
    thrown.reason = "fetch-threw";
    throw thrown;
  }
  if (!response.ok) {
    const http = new Error(`${spec.kind} HTTP ${response.status}`);
    http.code = "PASSPORT_BODY";
    http.reason = `${spec.kind}-http-${response.status}`;
    throw http;
  }
  const lastModified = response.headers?.get?.("last-modified") || null;
  const contentType = response.headers?.get?.("content-type") || null;
  const keys = new Set();
  let parsed = 0;
  let batch = [];
  let prefix = "";
  const flush = async () => {
    if (!batch.length) return;
    if (spec.signal?.aborted) throw deadlineError();
    const chunk = batch;
    batch = [];
    await counted(
      state,
      () => env.DB.batch(chunk.map((row) => spec.insert(row))),
      PASSPORT_COMMIT_RESERVE,
    );
  };
  try {
    const rows = iteratePassportDataRows(responseTextChunks(response), {
      varname: spec.varname,
      kind: spec.kind,
    });
    for await (const cells of rows) {
      if (prefix.length < 80) prefix = `${prefix}${JSON.stringify(cells)}`.slice(0, 80);
      const row = spec.mapRow(cells);
      if (!row) continue;
      parsed += 1;
      if (payloadTooLarge(row)) {
        const error = new Error(`${spec.kind} row exceeds the statement payload ceiling`);
        error.code = "PASSPORT_ROW_TOO_LARGE";
        error.reason = `${spec.kind}-row-too-large`;
        throw error;
      }
      const epin = String(row.epin_norm || "").trim();
      const id = String(row[spec.idField] || epin).trim();
      if (!epin || !id) continue;
      const key = `${epin}\0${id}`;
      keys.add(key);
      if (spec.onRow) spec.onRow(key, row);
      batch.push(row);
      if (batch.length >= PASSPORT_WRITE_BATCH) {
        if (!spec.prepared) {
          await spec.prepare();
          spec.prepared = true;
        }
        await flush();
      }
    }
    if ((batch.length || keys.size) && !spec.prepared) {
      await spec.prepare();
      spec.prepared = true;
    }
    await flush();
  } catch (error) {
    if (error?.code === "PASSPORT_BODY") {
      error.contentType = contentType;
      error.bodyPrefix = prefix || null;
    }
    throw error;
  } finally {
    try { await response.body?.cancel?.(); } catch { /* consumed */ }
  }
  return { parsed, unique: keys.size, lastModified };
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

  // Open the attempt before any download. An isolate loss after this write
  // leaves attempt_outcome=open and does not change last_ok or ingested_at.
  await beginPassportIngestAttempt(env);
  if (opts.abandonAfter === "started") {
    const abandoned = new Error("PASSPort ingest lost the isolate after the attempt opened");
    abandoned.code = "PASSPORT_ABANDONED";
    throw abandoned;
  }

  const ingestedAt = opts.now ? new Date(opts.now).toISOString() : new Date().toISOString();
  const cacheToken = String(Date.parse(ingestedAt) || Date.now());
  const state = {
    spent: 0,
    budget: opts.queryBudget ?? PASSPORT_INVOCATION_QUERY_BUDGET,
  };
  let stagePrepared = false;
  let parsedContracts = 0;
  let parsedRfx = 0;
  let contractCount = 0;
  let rfxCount = 0;
  let lastModified = { contracts: null, rfx: null };
  let categoryCoverage = { measured_at: ingestedAt, state: "error", error: "not-measured" };

  try {
    const contracts = await streamPassportPopulation(env, state, {
      url: passportDumpRequestUrl(CONTRACT_DATA_URL, cacheToken),
      kind: "contracts",
      varname: "public_ctr_data",
      idField: "ctr_id",
      mapRow: mapContractRow,
      insert: (row) => contractStageInsert(env, row, ingestedAt),
      signal: opts.signal,
      prepare: async () => {
        if (stagePrepared) return;
        await ensureStageTables(env, state);
        await clearStage(env, state);
        stagePrepared = true;
      },
    });
    parsedContracts = contracts.parsed;
    contractCount = contracts.unique;
    lastModified.contracts = contracts.lastModified;
    if (!contractCount) {
      if (stagePrepared) await discardStage(env);
      return recordFetchFailure(env, "contracts-empty");
    }

    const coverageRows = new Map();
    const rfx = await streamPassportPopulation(env, state, {
      url: passportDumpRequestUrl(RFX_DATA_URL, cacheToken),
      kind: "rfx",
      varname: "public_rfx_data",
      idField: "rfp_id",
      mapRow: mapRfxRow,
      insert: (row) => rfxStageInsert(env, row, ingestedAt),
      signal: opts.signal,
      prepare: async () => {
        if (stagePrepared) return;
        await ensureStageTables(env, state);
        await clearStage(env, state);
        stagePrepared = true;
      },
      onRow: (key, row) => {
        coverageRows.set(key, {
          main_commodity: row.main_commodity,
          rfx_status: row.rfx_status,
        });
      },
    });
    parsedRfx = rfx.parsed;
    rfxCount = rfx.unique;
    lastModified.rfx = rfx.lastModified;
    if (!rfxCount) {
      await discardStage(env);
      return recordFetchFailure(env, "rfx-empty");
    }

    try {
      categoryCoverage = {
        measured_at: ingestedAt,
        ...passportRfxCommodityCoverage([...coverageRows.values()]),
      };
    } catch (e) {
      categoryCoverage = { measured_at: ingestedAt, state: "error", error: String(e?.message || e) };
    }
    coverageRows.clear();

    if (opts.signal?.aborted) throw deadlineError();
    await publishStaged(env, state, {
      contractCount,
      rfxCount,
      parsedContracts,
      parsedRfx,
      ingestedAt,
      lastModified,
      categoryCoverage,
    });
    try {
      await cleanupPublishedTables(env, state);
    } catch (error) {
      console.error("passport publish cleanup failed:", String(error?.message || error));
    }
  } catch (error) {
    if (error?.code === "PASSPORT_BODY" || error?.code === "PASSPORT_FETCH") {
      if (stagePrepared) await discardStage(env);
      return recordFetchFailure(env, error.reason || "fetch-threw", {
        content_type: error.contentType || null,
        body_prefix: error.bodyPrefix || null,
        message: String(error?.message || error),
      });
    }
    const reason = publishFailureReason(error, opts.signal);
    await restoreParkedServing(env);
    await discardStage(env);
    await recordPassportIngestFailure(env, reason, {
      phase: "stage",
      message: String(error?.message || error),
      expected_contracts: contractCount,
      expected_rfx: rfxCount,
      parsed_contracts: parsedContracts,
      parsed_rfx: parsedRfx,
      queries_spent: state.spent,
      query_budget: state.budget,
      staged_contracts: error?.staged_contracts ?? null,
      staged_rfx: error?.staged_rfx ?? null,
    });
    return { ok: false, reason, queries_spent: state.spent };
  }

  const backfill = await backfillPassportSourceRecordsFromProduct(env, { ingestedAt }).catch(() => null);
  const dualWriteContracts = Number(backfill?.contracts) || 0;
  const dualWriteRfx = Number(backfill?.rfx) || 0;
  const dualWriteErrors = Number(backfill?.errors) || 0;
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
    contracts: contractCount,
    rfx: rfxCount,
    ingested_at: ingestedAt,
    last_modified: lastModified,
    rfx_category_coverage: categoryCoverage,
    queries_spent: state.spent,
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
