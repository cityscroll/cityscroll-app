// PASSPort Public contracts + RFx edge materialization.
//
// Daily cron downloads the portal's JavaScript data dumps, parses them into D1
// (passport_contracts / passport_rfx), and lifecycle compute joins City Record PINs
// to EPINs from those tables. Clients read GET /contract-lifecycle and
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

const BATCH = 80;
export const PASSPORT_SOURCE_RECORD_DUAL_WRITE_FLAG = "PASSPORT_SOURCE_RECORD_DUAL_WRITE";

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
 * Idempotent schema ensure for the three PASSPort tables.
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
      ).bind(BATCH, offset).all();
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
      if (rows.length < BATCH) break;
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

export async function ingestPassportPublic(env) {
  if (!env.DB) return { ok: false, reason: "no-db" };

  // Ensure tables exist before DELETE/INSERT (missed remote migration → empty error storm).
  try {
    await ensurePassportSchema(env);
  } catch (e) {
    console.error("passport schema ensure failed:", String(e?.message || e));
    await recordPassportIngestFailure(env, "schema-ensure-failed", {
      message: String(e?.message || e),
    });
    return { ok: false, reason: "schema-ensure-failed" };
  }

  let ctrRes;
  let rfxRes;
  try {
    [ctrRes, rfxRes] = await Promise.all([
      fetch(CONTRACT_DATA_URL, { redirect: "follow", headers: PASSPORT_FETCH_HEADERS }),
      fetch(RFX_DATA_URL, { redirect: "follow", headers: PASSPORT_FETCH_HEADERS }),
    ]);
  } catch (e) {
    const reason = "fetch-threw";
    await recordPassportIngestFailure(env, reason, { message: String(e?.message || e) });
    const dual_write_backfill = await backfillPassportSourceRecordsFromProduct(env).catch(() => null);
    return { ok: false, reason, dual_write_backfill };
  }

  if (!ctrRes.ok) {
    const reason = `contracts-http-${ctrRes.status}`;
    await recordPassportIngestFailure(env, reason);
    const dual_write_backfill = await backfillPassportSourceRecordsFromProduct(env).catch(() => null);
    return { ok: false, reason, dual_write_backfill };
  }
  if (!rfxRes.ok) {
    const reason = `rfx-http-${rfxRes.status}`;
    await recordPassportIngestFailure(env, reason);
    const dual_write_backfill = await backfillPassportSourceRecordsFromProduct(env).catch(() => null);
    return { ok: false, reason, dual_write_backfill };
  }

  const [ctrText, rfxText] = await Promise.all([ctrRes.text(), rfxRes.text()]);
  const ctrBodyErr = classifyPassportDumpBody(ctrText, "contracts");
  if (ctrBodyErr) {
    await recordPassportIngestFailure(env, ctrBodyErr, {
      content_type: ctrRes.headers.get("content-type"),
      body_prefix: String(ctrText || "").slice(0, 80),
    });
    const dual_write_backfill = await backfillPassportSourceRecordsFromProduct(env).catch(() => null);
    return { ok: false, reason: ctrBodyErr, dual_write_backfill };
  }
  const rfxBodyErr = classifyPassportDumpBody(rfxText, "rfx");
  if (rfxBodyErr) {
    await recordPassportIngestFailure(env, rfxBodyErr, {
      content_type: rfxRes.headers.get("content-type"),
      body_prefix: String(rfxText || "").slice(0, 80),
    });
    const dual_write_backfill = await backfillPassportSourceRecordsFromProduct(env).catch(() => null);
    return { ok: false, reason: rfxBodyErr, dual_write_backfill };
  }

  const contracts = parseContractsDump(ctrText);
  const rfx = parseRfxDump(rfxText);
  if (!contracts.length) {
    await recordPassportIngestFailure(env, "contracts-empty");
    const dual_write_backfill = await backfillPassportSourceRecordsFromProduct(env).catch(() => null);
    return { ok: false, reason: "contracts-empty", dual_write_backfill };
  }
  if (!rfx.length) {
    await recordPassportIngestFailure(env, "rfx-empty");
    const dual_write_backfill = await backfillPassportSourceRecordsFromProduct(env).catch(() => null);
    return { ok: false, reason: "rfx-empty", dual_write_backfill };
  }

  const ingestedAt = new Date().toISOString();
  const sourceRecordInsert = sourceRecordInsertOrNull(env);
  const lastModified = {
    contracts: ctrRes.headers.get("last-modified") || null,
    rfx: rfxRes.headers.get("last-modified") || null,
  };

  let dualWriteContracts = 0;
  let dualWriteRfx = 0;
  let dualWriteErrors = 0;

  // Only wipe product tables after dumps parse non-empty — never leave a silent empty hole.
  await env.DB.prepare("DELETE FROM passport_contracts").run();
  await env.DB.prepare("DELETE FROM passport_rfx").run();

  for (let i = 0; i < contracts.length; i += BATCH) {
    const chunk = contracts.slice(i, i + BATCH);
    const stmts = chunk.map((c) =>
      env.DB.prepare(
        `INSERT OR REPLACE INTO passport_contracts
          (epin, epin_norm, ctr_id, contract_id, title, agency, vendor, status,
           procurement_method, contract_type, award_amount, current_amount, encumbered_amount, paid_amount,
           start_date, end_date, registration_date, payload, ingested_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        c.epin,
        c.epin_norm,
        c.ctr_id || c.epin_norm,
        c.contract_id,
        c.title,
        c.agency,
        c.vendor,
        c.status,
        c.procurement_method,
        c.contract_type,
        c.award_amount,
        c.current_amount,
        c.encumbered_amount,
        c.paid_amount,
        c.start_date,
        c.end_date,
        c.registration_date,
        JSON.stringify(c),
        ingestedAt,
      ),
    );
    await env.DB.batch(stmts);
    if (sourceRecordInsert) {
      try {
        dualWriteContracts += await dualWriteChunkWithEnv(
          env,
          sourceRecordInsert,
          "passport_public_contracts",
          "contract",
          chunk,
          ingestedAt,
        );
      } catch (e) {
        dualWriteErrors += 1;
        console.error("passport contracts dual-write failed:", String(e?.message || e));
      }
    }
  }

  for (let i = 0; i < rfx.length; i += BATCH) {
    const chunk = rfx.slice(i, i + BATCH);
    const stmts = chunk.map((r) =>
      env.DB.prepare(
        `INSERT OR REPLACE INTO passport_rfx
          (epin, epin_norm, rfp_id, procurement_name, agency, rfx_status,
           release_date, due_date, procurement_method, main_commodity, industry,
           payload, ingested_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        r.epin,
        r.epin_norm,
        r.rfp_id || r.epin_norm,
        r.procurement_name,
        r.agency,
        r.rfx_status,
        r.release_date,
        r.due_date,
        r.procurement_method,
        r.main_commodity,
        r.industry,
        JSON.stringify(r),
        ingestedAt,
      ),
    );
    await env.DB.batch(stmts);
    if (sourceRecordInsert) {
      try {
        dualWriteRfx += await dualWriteChunkWithEnv(
          env,
          sourceRecordInsert,
          "passport_public_rfx",
          "rfx",
          chunk,
          ingestedAt,
        );
      } catch (e) {
        dualWriteErrors += 1;
        console.error("passport rfx dual-write failed:", String(e?.message || e));
      }
    }
  }

  // Category coverage for this population (exact L3 label match). Advisory: a coverage
  // failure is recorded, never a reason to fail the RFx materialization itself.
  let categoryCoverage;
  try {
    categoryCoverage = { measured_at: ingestedAt, ...passportRfxCommodityCoverage(rfx) };
  } catch (e) {
    categoryCoverage = { measured_at: ingestedAt, state: "error", error: String(e?.message || e) };
  }

  await writePassportMeta(env, [
    ["ingested_at", ingestedAt],
    ["contract_rows", String(contracts.length)],
    ["rfx_rows", String(rfx.length)],
    ["last_modified", JSON.stringify(lastModified)],
    ["last_attempt_at", ingestedAt],
    ["last_ok", "true"],
    ["last_error", ""],
    ["dual_write_contracts", String(dualWriteContracts)],
    ["dual_write_rfx", String(dualWriteRfx)],
    ["dual_write_errors", String(dualWriteErrors)],
    ["rfx_category_coverage", JSON.stringify(categoryCoverage)],
  ]);

  // Dual-write enabled but wrote nothing while product has rows — recover from product payloads.
  if (
    sourceRecordDualWriteEnabled(env, PASSPORT_SOURCE_RECORD_DUAL_WRITE_FLAG)
    && dualWriteContracts === 0
    && dualWriteRfx === 0
    && (contracts.length > 0 || rfx.length > 0)
  ) {
    const bf = await backfillPassportSourceRecordsFromProduct(env, { ingestedAt }).catch(() => null);
    if (bf?.ok) {
      dualWriteContracts = bf.contracts;
      dualWriteRfx = bf.rfx;
    }
  }

  return {
    ok: true,
    contracts: contracts.length,
    rfx: rfx.length,
    ingested_at: ingestedAt,
    last_modified: lastModified,
    rfx_category_coverage: categoryCoverage,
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
