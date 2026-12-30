#!/usr/bin/env node
/**
 * Exact NY Department of State lookup for the active vendor population.
 *
 *   node tools/build_dos_entities_vendor_lookup.mjs --check
 *   node tools/build_dos_entities_vendor_lookup.mjs --from-soda --exact-only [--batch N]
 *   node tools/build_dos_entities_vendor_lookup.mjs --fixture
 *
 * Active population: a published prime-vendor name on a registered contract
 * whose registration_date is inside the trailing 24 months, or a Checkbook
 * Spending payee whose fiscal year overlaps that window. Payments are held by
 * fiscal year (July 1 through June 30), not by check date. Names are exact
 * published strings and are not merged. A name with no usable date is counted
 * as undated and is not treated as inactive.
 *
 * The scheduled refresh queries the names that are new or whose last result was
 * not terminal, and the names it read longest ago, in rate-limited batches of
 * exact name matches. A corporation's status changes, so every name is read
 * again in about ten runs, and `collected_at` is the time of the oldest read
 * the file still holds. A name read before the date of the file being replaced
 * is read again too, so the date never moves backwards. Requests go one at a
 * time, at least 1,100 ms apart; a Retry-After is waited out, and a refusal
 * that is not transient stops the run. Only one_match with a single record is linked.
 * On a failed or empty source the last verified artifact is kept.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildExactBatchQuery,
  DOS_LANDING_URL,
  mapDosRow,
} from "../entity_resolution/registers/dos_entities.mjs";
import { vendorStemMatchKey } from "../site/vendor_stem.mjs";
import { warehouseRoot } from "../warehouse/lib/catalog.mjs";
import { decideRegisterPublish, stableStringify } from "../warehouse/lib/register_lookups.mjs";
import { SERVE_LOOKUP_CONTRACTS } from "../warehouse/lib/serve_publish_contract.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "site", "data", "dos_entities_vendor_lookup.json");
const CACHE = path.join(warehouseRoot(), "receipts", "dos_entities_vendor_name_cache.json");
const MIN_SPACING_MS = 1100;
const SCHEMA = "cityscroll.dos_entities_vendor_lookup.v1";
const CACHE_SCHEMA = "cityscroll.dos_entities_vendor_name_cache.v1";
const EXACT_BATCH = 10;
const MAX_FAILED_BATCHES = 3;
/**
 * 1,000 requests, about 18 minutes at the minimum spacing, so one run ends
 * well inside half an hour. Names it does not reach stay pending, the builder
 * writes nothing, and the last verified file is kept for the next run.
 */
const MAX_NAMES_PER_RUN = 10_000;
/** A Retry-After longer than this stops the run instead of holding it open. */
const MAX_RETRY_AFTER_MS = 120_000;
/** Refusals that are not transient: the run stops at the first one. */
const WALL = new Set([401, 403, 407, 451]);
/** Names read again each run, longest ago first: 200 requests, under five minutes. */
export const REREAD_PER_RUN = 2_000;
const TRANSIENT = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
/** Leave headroom for the other imports under the 12 MiB Pages Functions JSON budget. */
const SERVE_FILE_MAX_BYTES = 8 * 1024 * 1024;

export const ACTIVE_WINDOW_MONTHS = 24;
const MIN_ACTIVE_VENDOR_POPULATION = SERVE_LOOKUP_CONTRACTS.dos_entities.min_active_vendor_population;
export const POPULATION_RULE = "Distinct published prime-vendor names with a registered-contract registration_date in the trailing 24 months, plus distinct Checkbook Spending payees whose fiscal year overlaps that window. A fiscal year runs from July 1 through June 30. Names are exact published strings and are not merged. A name with no usable date is undated, not inactive.";

const TERMINAL = new Set(["one_match", "several_matches", "no_match", "refused"]);

function parseArgs(argv) {
  const out = {
    check: false,
    fixture: false,
    fromSoda: false,
    exactOnly: false,
    batch: null,
  };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--check") out.check = true;
    else if (argv[i] === "--fixture") out.fixture = true;
    // determinism-lint: allow external-data opt-in SODA acquisition flag; --check never sets it
    else if (argv[i] === "--from-soda") out.fromSoda = true;
    else if (argv[i] === "--exact-only") out.exactOnly = true;
    else if (argv[i] === "--batch") out.batch = Number(argv[++i]);
  }
  return out;
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function loadExisting() {
  if (!existsSync(OUT)) return null;
  try {
    return readJson(OUT);
  } catch {
    return null;
  }
}

function loadCheckpoint() {
  if (!existsSync(CACHE)) return [];
  try {
    const doc = readJson(CACHE);
    return doc.schema === CACHE_SCHEMA && Array.isArray(doc.names) ? doc.names : [];
  } catch {
    return [];
  }
}

export function subtractCalendarMonths(isoDay, months) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDay || ""));
  if (!match || !Number.isInteger(months)) return null;
  const day = Number(match[3]);
  const cursor = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1));
  cursor.setUTCMonth(cursor.getUTCMonth() - months);
  const last = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 0)).getUTCDate();
  cursor.setUTCDate(Math.min(day, last));
  return cursor.toISOString().slice(0, 10);
}

export function fiscalYearOverlapsWindow(fiscalYear, windowStart, windowEnd) {
  const year = Number(fiscalYear);
  if (!Number.isInteger(year) || !windowStart || !windowEnd) return false;
  const start = `${year - 1}-07-01`;
  const end = `${year}-06-30`;
  return start <= windowEnd && end >= windowStart;
}

function isoDay(value) {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value || "").trim());
  if (!match) return null;
  const date = new Date(match[1]);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === match[1] ? match[1] : null;
}

function nameKey(value) {
  return String(value || "").trim().toUpperCase();
}

export function populationFromRows({ registeredRows = [], paymentRows = [], asOfDay } = {}) {
  const windowEnd = isoDay(asOfDay);
  const windowStart = subtractCalendarMonths(windowEnd, ACTIVE_WINDOW_MONTHS);
  if (!windowEnd || !windowStart) {
    return { available: false, reason: "population_as_of_unavailable" };
  }
  const registered = new Set();
  const payments = new Set();
  const paymentFiscalYears = new Set();
  let registeredUndated = 0;
  let paymentsUndated = 0;
  for (const row of registeredRows) {
    const name = String(row?.prime_vendor || row?.vendor_name || "").trim();
    if (!name) continue;
    const day = isoDay(row?.registration_date);
    if (!day) {
      registeredUndated += 1;
      continue;
    }
    if (day >= windowStart && day <= windowEnd) registered.add(name);
  }
  for (const row of paymentRows) {
    const name = String(row?.payee_name || row?.vendor_name || "").trim();
    if (!name) continue;
    if (!/^\d{4}$/.test(String(row?.fiscal_year ?? ""))) {
      paymentsUndated += 1;
      continue;
    }
    if (fiscalYearOverlapsWindow(row.fiscal_year, windowStart, windowEnd)) {
      payments.add(name);
      paymentFiscalYears.add(Number(row.fiscal_year));
    }
  }
  const names = [...new Set([...registered, ...payments])].sort((a, b) => a.localeCompare(b));
  return {
    available: true,
    asOfDay: windowEnd,
    windowStart,
    names,
    registered_contracts: registered.size,
    checkbook_payments: payments.size,
    checkbook_fiscal_years: [...paymentFiscalYears].sort((a, b) => a - b),
    registered_contracts_undated: registeredUndated,
    checkbook_payments_undated: paymentsUndated,
  };
}

export function collectActiveVendorPopulation({ root = ROOT } = {}) {
  const contractsPath = path.join(root, "site/data/analytics_registered_contracts.json");
  const paymentsPath = path.join(root, "site/data/analytics_payments.json");
  const shardDir = path.join(root, "site/data/analytics_registered_contracts");
  if (!existsSync(contractsPath) || !existsSync(paymentsPath) || !existsSync(shardDir)) {
    return { available: false, reason: "population_inputs_absent" };
  }
  const head = readJson(contractsPath);
  const payments = readJson(paymentsPath);
  if (!Array.isArray(head.shards) || !head.shards.length || !Array.isArray(payments.rows)
    || payments.population?.grouped_rows !== payments.rows.length
    || !isoDay(head.generated_at) || !isoDay(payments.snapshot_date)) {
    return { available: false, reason: "population_inputs_invalid" };
  }
  const registeredRows = [];
  for (const shard of head.shards) {
    if (!/^analytics_registered_contracts\/shard-\d+\.json$/.test(shard.path)) {
      return { available: false, reason: "population_contract_shard_invalid" };
    }
    const shardPath = path.join(root, "site/data", shard.path);
    if (!existsSync(shardPath)) return { available: false, reason: "population_contract_shard_absent" };
    const { rows } = readJson(shardPath);
    if (!Array.isArray(rows) || rows.length !== shard.row_count) {
      return { available: false, reason: "population_contract_shard_invalid" };
    }
    for (const row of rows) registeredRows.push(row);
  }
  if (registeredRows.length !== head.row_count) {
    return { available: false, reason: "population_contract_count_invalid" };
  }
  const asOfDay = [isoDay(head.generated_at), isoDay(payments.snapshot_date)].sort()[0];
  return populationFromRows({ registeredRows, paymentRows: payments.rows, asOfDay });
}

function serveRecord(record) {
  if (!/^\d+$/.test(record?.register_record_id) || !record.name || record.source_url !== DOS_LANDING_URL) return null;
  return {
    register_record_id: record.register_record_id,
    name: record.name,
    entity_type: record.entity_type,
    status: record.status,
    source_url: record.source_url,
    address: record.address?.text ? { text: record.address.text } : null,
    published: {
      jurisdiction: record.published?.jurisdiction,
      county: record.published?.county,
      initial_dos_filing_date: record.published?.initial_dos_filing_date,
    },
  };
}

function outcomeKey(name) {
  return sha256(nameKey(name));
}

function cacheEntry(name, outcome, queriedAt, records = []) {
  return {
    key: outcomeKey(name),
    outcome,
    queried_at: queriedAt,
    ...(outcome === "one_match" ? { record: serveRecord(records[0]) } : {}),
  };
}

export function assembleLookup({
  population,
  cacheEntries,
  collected_at,
  requests = 0,
}) {
  const wanted = new Set((population?.names || []).map(outcomeKey));
  const byKey = new Map();
  for (const entry of cacheEntries || []) {
    const key = entry.key ?? outcomeKey(entry.name);
    if (!key || !wanted.has(key)) continue;
    byKey.set(key, entry);
  }
  const counts = {
    one_match: 0,
    several_matches: 0,
    candidates_only: 0,
    truncated: 0,
    no_match: 0,
    refused: 0,
    source_unavailable: 0,
  };
  let considered = 0;
  const stemRecords = new Map();
  const stemBlocked = new Set();
  const storedOutcomes = [];
  for (const name of population.names) {
    const entry = byKey.get(outcomeKey(name));
    const outcome = entry?.outcome;
    if (!outcome || !TERMINAL.has(outcome)) {
      if (outcome) counts[outcome] = (counts[outcome] || 0) + 1;
      continue;
    }
    // Retain the observed time and the single proof record beside each hashed
    // query name. Unlinked outcomes need no publisher payload.
    storedOutcomes.push([
      outcomeKey(name), outcome, entry.queried_at,
      ...(outcome === "one_match" ? [serveRecord(entry.record)] : []),
    ]);
    considered += 1;
    counts[outcome] = (counts[outcome] || 0) + 1;
    const stem = vendorStemMatchKey(name);
    if (!stem) continue;
    if (outcome !== "one_match") {
      stemBlocked.add(stem);
      continue;
    }
    const record = serveRecord(entry.record);
    if (!record) {
      stemBlocked.add(stem);
      continue;
    }
    if (!stemRecords.has(stem)) stemRecords.set(stem, new Map());
    stemRecords.get(stem).set(String(record.register_record_id), record);
  }
  const matches = [];
  for (const [stem, records] of stemRecords) {
    if (stemBlocked.has(stem) || records.size !== 1) continue;
    const record = records.values().next().value;
    matches.push({
      stem,
      input: record.name || stem,
      status: "one_match",
      records: [record],
    });
  }
  matches.sort((a, b) => a.stem.localeCompare(b.stem));
  const populationCount = population.names.length;
  const oneMatch = counts.one_match;
  return {
    schema: SCHEMA,
    collected_at,
    source_url: "https://data.ny.gov/resource/n9v6-gdp6.json",
    dataset_id: "n9v6-gdp6",
    coverage: {
      mode: "from_soda_exact",
      population_rule: POPULATION_RULE,
      population_as_of: population.asOfDay,
      population_window_start: population.windowStart,
      active_vendor_population: populationCount,
      population_sources: {
        registered_contracts: population.registered_contracts,
        checkbook_payments: population.checkbook_payments,
        checkbook_fiscal_years: population.checkbook_fiscal_years,
        registered_contracts_undated: population.registered_contracts_undated,
        checkbook_payments_undated: population.checkbook_payments_undated,
      },
      vendor_names_considered: considered,
      vendor_names_pending: populationCount - considered,
      matched_stems: matches.length,
      outcomes: counts,
      one_match_rate: populationCount ? Math.round((oneMatch / populationCount) * 1_000_000) / 1_000_000 : null,
      requests,
    },
    spacing_ms: MIN_SPACING_MS,
    link_policy: "candidate_only",
    matches,
    exact_name_outcomes: storedOutcomes,
  };
}

function fitServeDocument(doc) {
  const text = lookupText(doc);
  if (Buffer.byteLength(text) > SERVE_FILE_MAX_BYTES) {
    throw new Error(`DOS lookup exceeds its ${SERVE_FILE_MAX_BYTES} byte serve budget. Publish it through the R2 data plane before serving a larger artifact.`);
  }
  return doc;
}

// The acquisition outcomes share the existing artifact and stay one tuple per
// line so a refresh remains reviewable. Only the serving projection is read by
// the vendor document.
function lookupText({ exact_name_outcomes: outcomes, ...doc }) {
  const text = stableStringify(doc);
  if (!outcomes) return text;
  return `${text.trimEnd().slice(0, -1).trimEnd()},
  "exact_name_outcomes": [
${outcomes.map((row) => `    ${JSON.stringify(row)}`).join(",\n")}
  ]
}
`;
}

export function assertRequestSpacing(timestamps, minMs = MIN_SPACING_MS) {
  for (let i = 1; i < timestamps.length; i++) {
    const gap = timestamps[i] - timestamps[i - 1];
    if (gap < minMs) {
      throw new Error(`request spacing ${gap}ms < ${minMs}ms at index ${i}`);
    }
  }
}

async function defaultWait(ms) {
  await new Promise((resolveWait) => setTimeout(resolveWait, ms));
}

function writeJsonAtomic(file, doc, serialize = stableStringify) {
  // determinism-lint: allow write non-check materialization output
  mkdirSync(path.dirname(file), { recursive: true });
  const text = serialize(doc);
  const tmp = `${file}.${process.pid}.tmp`;
  // determinism-lint: allow write non-check materialization output
  writeFileSync(tmp, text);
  // determinism-lint: allow write non-check materialization output
  renameSync(tmp, file);
  return { path: file, sha256: sha256(text), bytes: Buffer.byteLength(text) };
}

function validateDoc(doc) {
  const problems = [];
  if (!doc || doc.schema !== SCHEMA) problems.push("schema");
  if (!doc.collected_at) problems.push("collected_at");
  if (!doc.source_url) problems.push("source_url");
  if (!doc.coverage || typeof doc.coverage !== "object") problems.push("coverage");
  if (!Array.isArray(doc.matches)) problems.push("matches");
  for (const match of doc.matches || []) {
    if (!match.stem || !Array.isArray(match.records)) problems.push(`match ${match.stem}`);
    if (match.status === "one_match" && match.records.length !== 1) problems.push(`one_match ${match.stem}`);
    if (match.status !== "one_match" || !serveRecord(match.records?.[0])) {
      problems.push(`linked ${match.stem}`);
    }
  }
  if (doc.coverage?.matched_stems !== doc.matches?.length) problems.push("matched_stems");
  const population = doc.coverage?.active_vendor_population;
  const considered = doc.coverage?.vendor_names_considered;
  const minPopulation = doc.coverage?.mode === "r2_served_conformance_fixture"
    ? 1
    : MIN_ACTIVE_VENDOR_POPULATION;
  if (!Number.isInteger(population) || population < minPopulation) {
    problems.push("active_vendor_population");
  }
  if (!Number.isInteger(considered) || considered !== population) problems.push("vendor_names_considered");
  if (doc.coverage?.vendor_names_pending !== 0) problems.push("vendor_names_pending");
  if (doc.coverage?.one_match_rate !== Math.round((doc.coverage?.outcomes?.one_match / population) * 1_000_000) / 1_000_000) {
    problems.push("one_match_rate");
  }
  return problems;
}

function buildFixtureDoc(collectedAt) {
  const matchSample = readJson(path.join(ROOT, "test/fixtures/entity_registers/dos_match_sample.json"));
  const dosDir = path.join(ROOT, "test/fixtures/entity_registers/dos");
  const manifest = readJson(path.join(dosDir, "manifest.json"));
  const byStem = new Map();
  for (const entry of manifest.entries) {
    if (!["nonprofit_single", "llc_single", "several_same_stem", "and_vs_ampersand"].includes(entry.id)) continue;
    const rows = readJson(path.join(ROOT, "test/fixtures/entity_registers", entry.file));
    const records = rows.map((row) => serveRecord(mapDosRow(row, { queried_at: collectedAt }))).filter(Boolean);
    const stem = vendorStem(entry.input);
    if (!byStem.has(stem)) byStem.set(stem, { stem, input: entry.input, status: "one_match", records: [] });
    const slot = byStem.get(stem);
    for (const record of records) {
      if (!slot.records.some((item) => item.register_record_id === record.register_record_id)) slot.records.push(record);
    }
    if (records.length > 1) slot.status = "several_matches";
  }
  const matches = [...byStem.values()];
  let oneMatchCount = 0;
  let severalCount = 0;
  for (const name of matchSample.names || []) {
    if (name.outcome === "one_match") oneMatchCount += 1;
    if (name.outcome === "several_matches") severalCount += 1;
  }
  return {
    schema: SCHEMA,
    collected_at: collectedAt,
    source_url: "https://data.ny.gov/resource/n9v6-gdp6.json",
    dataset_id: "n9v6-gdp6",
    coverage: {
      mode: "fixture_seeded",
      vendor_names_considered: matchSample.sample?.size || 300,
      matched_stems: matches.length,
      sample_one_match: oneMatchCount,
      sample_several_matches: severalCount,
      sample_candidates_only: matchSample.outcomes?.candidates_only ?? null,
      sample_truncated: matchSample.outcomes?.truncated ?? null,
      // determinism-lint: allow external-data opt-in SODA acquisition flag; --check never sets it
      note: "Fixture seed. Live --from-soda --exact-only fills the active vendor population.",
    },
    spacing_ms: MIN_SPACING_MS,
    link_policy: "candidate_only",
    matches: matches.sort((a, b) => a.stem.localeCompare(b.stem)),
  };
}

/** Assign only exact case-insensitive names, using the same key as SoQL. */
export function assignExactBatch(batch, rows) {
  const names = new Set(batch.map(nameKey));
  const hits = new Map();
  for (const row of rows) {
    const key = nameKey(row?.current_entity_name);
    if (!names.has(key)) continue;
    if (!hits.has(key)) hits.set(key, []);
    hits.get(key).push(row);
  }
  return hits;
}

export async function queryExactPopulation({
  population,
  previousCache = [],
  batchNames = null,
  fetchImpl = fetch,
  waitFn = defaultWait,
  // determinism-lint: allow clock monotonic acquisition pacing only outside --check
  now = () => performance.now(),
  // determinism-lint: allow clock acquisition observation timestamp only outside --check
  collected_at = new Date().toISOString(),
  // determinism-lint: allow clock Retry-After dates are read only during acquisition, never in --check
  wallNow = () => Date.now(),
  onCheckpoint = null,
} = {}) {
  if (!population?.available) {
    const error = new Error(population?.reason || "population_unavailable");
    error.code = population?.reason || "population_unavailable";
    throw error;
  }
  const cache = new Map();
  for (const entry of previousCache) {
    const key = entry.key ?? outcomeKey(entry.name);
    if (key && TERMINAL.has(entry.outcome)) cache.set(key, { ...entry, key });
  }
  const pending = [...new Map(population.names.map((name) => [outcomeKey(name), name])).values()]
    .filter((name) => !cache.has(outcomeKey(name)));
  const limited = batchNames == null ? pending : pending.slice(0, Math.max(0, batchNames));
  const timestamps = [];
  const readRows = async (url) => {
    let attempt = 0;
    while (true) {
      const last = timestamps[timestamps.length - 1];
      if (last != null) {
        let gap = now() - last;
        while (gap < MIN_SPACING_MS) {
          await waitFn(MIN_SPACING_MS - gap + 25);
          gap = now() - last;
        }
      }
      timestamps.push(now());
      let response;
      try {
        response = await fetchImpl(url, {
          headers: { "User-Agent": "CityScrollRegisterAcquisition/1.0 (+https://cityscroll.org)" },
          signal: AbortSignal.timeout(15_000),
        });
      } catch (error) {
        attempt += 1;
        if (attempt < 3) continue;
        throw error;
      }
      if (!response.ok) {
        if (WALL.has(response.status)) throw stopRun(`http_${response.status}`);
        if (TRANSIENT.has(response.status)) {
          const retryAfter = retryAfterMs(response, wallNow());
          if (retryAfter != null && retryAfter > MAX_RETRY_AFTER_MS) {
            throw stopRun(`retry_after_${Math.ceil(retryAfter / 1000)}s`);
          }
          if (attempt < 2) {
            attempt += 1;
            if (retryAfter) await waitFn(retryAfter);
            continue;
          }
          // A rate limit that does not clear after two waits is a wall too.
          if (response.status === 429) throw stopRun("http_429");
        }
        const failure = new Error(`SODA ${response.status}`);
        failure.upstream_status = response.status;
        throw failure;
      }
      return response.json();
    }
  };

  let failedBatches = 0;
  let stopped = null;
  for (let index = 0; index < limited.length && failedBatches < MAX_FAILED_BATCHES && !stopped; index += EXACT_BATCH) {
    const batch = limited.slice(index, index + EXACT_BATCH);
    const query = buildExactBatchQuery(batch);
    if (!query.ok) {
      for (const name of batch) {
        const entry = cacheEntry(name, "refused", collected_at);
        entry.reason = query.reason || "refused";
        cache.set(outcomeKey(name), entry);
      }
      continue;
    }
    const accepted = new Set(query.names);
    let rows;
    try {
      rows = await readRows(query.url);
    } catch (error) {
      if (error?.stopRun) stopped = error.stopRun;
      rows = null;
    }
    if (!Array.isArray(rows) || rows.length >= query.fetch_limit
      || rows.some((row) => !accepted.has(nameKey(row?.current_entity_name)) || !/^\d+$/.test(row.dos_id))) {
      for (const name of batch) cache.set(outcomeKey(name), cacheEntry(name, "source_unavailable", collected_at));
      failedBatches += 1;
      continue;
    }
    failedBatches = 0;
    for (const name of batch) {
      if (accepted.has(nameKey(name))) continue;
      const entry = cacheEntry(name, "refused", collected_at);
      entry.reason = "name_not_in_exact_batch";
      cache.set(outcomeKey(name), entry);
    }
    const queried = batch.filter((name) => accepted.has(nameKey(name)));
    const direct = assignExactBatch(queried, rows);
    for (const name of queried) {
      const hits = direct.get(nameKey(name)) || [];
      if (!hits.length) {
        cache.set(outcomeKey(name), cacheEntry(name, "no_match", collected_at));
        continue;
      }
      const records = hits.map((row) => mapDosRow(row, { queried_at: collected_at }));
      const outcome = records.length === 1 ? "one_match" : "several_matches";
      cache.set(outcomeKey(name), cacheEntry(name, outcome, collected_at, records));
    }
    if (onCheckpoint && (index / EXACT_BATCH + 1) % 10 === 0) {
      await onCheckpoint({
        cache: [...cache.values()],
        requests: timestamps.length,
        collected_at,
      });
    }
  }
  assertRequestSpacing(timestamps);
  const entries = [...cache.values()].sort((a, b) => a.key.localeCompare(b.key));
  return {
    doc: assembleLookup({
      population,
      cacheEntries: entries,
      collected_at,
      requests: timestamps.length,
    }),
    cache: entries,
    requests: timestamps.length,
    stopped,
  };
}

function stopRun(reason) {
  const error = new Error(`stopped: ${reason}`);
  error.stopRun = reason;
  return error;
}

/** Milliseconds a response asks to wait, from Retry-After seconds or an HTTP date; null when it asks none. */
export function retryAfterMs(response, nowMs) {
  const value = response?.headers?.get?.("retry-after");
  if (value == null || String(value).trim() === "") return null;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs);
}

function isSha256Hex(key) {
  if (typeof key !== "string" || key.length !== 64) return false;
  for (let index = 0; index < 64; index += 1) {
    const code = key.charCodeAt(index);
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) return false;
  }
  return true;
}

function runCheck() {
  const doc = loadExisting();
  if (!doc) {
    console.error("missing site/data/dos_entities_vendor_lookup.json");
    process.exitCode = 1;
    return;
  }
  const problems = validateDoc(doc);
  if (doc.spacing_ms !== MIN_SPACING_MS) problems.push("spacing_ms");
  if (doc.link_policy !== "candidate_only") problems.push("link_policy");
  if (!doc.matches.length) problems.push("matches empty");
  const outcomes = doc.exact_name_outcomes || [];
  if (outcomes.length !== doc.coverage?.active_vendor_population
    || outcomes.some(([key, outcome, observed, record]) => !isSha256Hex(key)
      || !TERMINAL.has(outcome) || !isoDay(observed)
      || (outcome === "one_match" ? !serveRecord(record) || outcomeKey(record.name) !== key : Boolean(record)))) {
    problems.push("name_cache");
  }
  const singleRecords = new Set(outcomes.filter((row) => row[1] === "one_match").map((row) =>
    `${row[0]}:${row[3]?.register_record_id}`));
  const stems = new Set();
  for (const match of doc.matches || []) {
    const record = match.records?.[0];
    const stem = vendorStemMatchKey(match.stem);
    if (!record || !singleRecords.has(`${outcomeKey(record.name)}:${record.register_record_id}`) || stems.has(stem)) {
      problems.push(`unproved_match ${match.stem}`);
    }
    stems.add(stem);
  }
  for (const outcome of TERMINAL) {
    if (outcomes.filter((row) => row[1] === outcome).length !== doc.coverage?.outcomes?.[outcome]) {
      problems.push(`outcome_count ${outcome}`);
    }
  }
  const mode = doc.coverage?.mode;
  if (mode !== "from_soda_exact" && mode !== "r2_served_conformance_fixture") problems.push("mode");
  if (mode === "r2_served_conformance_fixture" && Buffer.byteLength(lookupText(doc)) > 51_200) {
    problems.push("conformance_fixture_budget");
  }
  if (Buffer.byteLength(lookupText(doc)) > SERVE_FILE_MAX_BYTES) problems.push("serve_budget");
  if (problems.length) {
    console.error(JSON.stringify({ ok: false, problems }));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify({
    ok: true,
    matched_stems: doc.matches.length,
    collected_at: doc.collected_at,
    mode: doc.coverage?.mode,
    active_vendor_population: doc.coverage.active_vendor_population,
    vendor_names_considered: doc.coverage.vendor_names_considered,
    one_match_rate: doc.coverage.one_match_rate,
  }));
}

/**
 * One newest result per name, without the `count` results read longest ago and
 * without any result read before `before`. Those names are then queried like
 * new ones. Nothing read in the last 20 hours is dropped by `count`, so a second
 * run on the same day reads only new names.
 */
export function withoutOldest(entries, { count = REREAD_PER_RUN, now, before = null }) {
  const newest = new Map();
  for (const entry of entries) {
    const held = newest.get(entry.key);
    if (!held || String(entry.queried_at) > String(held.queried_at)) newest.set(entry.key, entry);
  }
  const today = new Date(Date.parse(now) - 20 * 3_600_000).toISOString();
  const rows = [...newest.values()].sort((a, b) => String(a.queried_at).localeCompare(String(b.queried_at)) || a.key.localeCompare(b.key));
  return rows.filter((entry, index) => (index >= count || String(entry.queried_at) > today)
    && (!before || String(entry.queried_at) >= before));
}

/**
 * The cached results a run keeps: the replaced file's and the checkpoint's,
 * less those due to be read again. A name read before the replaced file's own
 * date is due, because a file dated by its oldest read must not be dated
 * earlier than the file it replaces. A file written before that rule was dated
 * when its collection finished, after its reads; its reads are all due once.
 */
export function cacheToKeep({ previous, checkpoint = [], now, count = REREAD_PER_RUN }) {
  const published = (previous?.exact_name_outcomes || []).map(([key, outcome, queried_at, record]) =>
    ({ key, outcome, queried_at, record }));
  const stamp = previous?.collected_at;
  const before = typeof stamp === "string" && !Number.isNaN(Date.parse(stamp)) ? stamp : null;
  return withoutOldest([...published, ...checkpoint], { count, now, before });
}

/** When the result read longest ago was read. */
export const oldestRead = (outcomes) => outcomes.reduce((oldest, [, , at]) => (at < oldest ? at : oldest), "9999");

function cacheDocument(entries, collectedAt) {
  return {
    schema: CACHE_SCHEMA,
    collected_at: collectedAt,
    names: entries,
  };
}

async function main(argv = process.argv) {
  const args = parseArgs(argv);
  if (args.batch != null && (!Number.isInteger(args.batch) || args.batch < 1)) throw new Error("--batch requires a positive integer");
  if (args.check) {
    runCheck();
    return;
  }
  const previous = loadExisting();
  try {
    let doc;
    if (args.fixture) {
      // determinism-lint: allow clock fixture materialization timestamp only outside --check
      doc = buildFixtureDoc(new Date().toISOString());
    } else if (!args.fromSoda || !args.exactOnly) {
      console.error("pass --check, --fixture, or --from-soda --exact-only");
      process.exitCode = 1;
      return;
    } else {
      const population = collectActiveVendorPopulation({ root: ROOT });
      if (!population.available) {
        console.error(population.reason || "population_unavailable");
        if (previous) console.error("retained last verified dos_entities_vendor_lookup.json");
        process.exitCode = 1;
        return;
      }
      if (population.names.length < MIN_ACTIVE_VENDOR_POPULATION) {
        throw new Error("active vendor population is below the coverage floor");
      }
      const checkpoint = ({ cache, collected_at }) => {
        const terminal = cache.filter((entry) => TERMINAL.has(entry.outcome));
        writeJsonAtomic(CACHE, cacheDocument(terminal, collected_at), (value) => JSON.stringify(value));
      };
      const built = await queryExactPopulation({
        population,
        previousCache: cacheToKeep({
          previous,
          checkpoint: loadCheckpoint(),
          // determinism-lint: allow clock names due to be read again only outside --check
          now: new Date().toISOString(),
        }),
        batchNames: Math.min(args.batch ?? MAX_NAMES_PER_RUN, MAX_NAMES_PER_RUN),
        onCheckpoint: checkpoint,
      });
      checkpoint({ cache: built.cache, collected_at: built.doc.collected_at });
      if ((built.doc.coverage.vendor_names_pending || 0) > 0) {
        console.log(JSON.stringify({
          ok: false,
          partial: true,
          active_vendor_population: built.doc.coverage.active_vendor_population,
          vendor_names_considered: built.doc.coverage.vendor_names_considered,
          pending: built.doc.coverage.vendor_names_pending,
          requests: built.requests,
          stopped: built.stopped,
        }));
        process.exitCode = 1;
        return;
      }
      doc = fitServeDocument({ ...built.doc, collected_at: oldestRead(built.doc.exact_name_outcomes) });
      if (previous?.collected_at && doc.collected_at < previous.collected_at) {
        throw new Error(`collected_at ${doc.collected_at} would be earlier than the replaced file's ${previous.collected_at}`);
      }
      const problems = validateDoc(doc);
      if (problems.length) throw new Error(`Invalid DOS lookup: ${problems.join(", ")}`);
    }
    const decision = decideRegisterPublish({
      register: "dos_entities",
      previous,
      next: { row_count: doc.matches.length },
      ok: doc.matches.length > 0 || (doc.coverage?.vendor_names_considered || 0) > 0,
    });
    if (decision.action !== "publish") {
      console.error(decision.reason);
      process.exitCode = 1;
      return;
    }
    const written = writeJsonAtomic(OUT, doc, lookupText);
    console.log(JSON.stringify({
      ok: true,
      ...written,
      matched_stems: doc.matches.length,
      mode: doc.coverage.mode,
      active_vendor_population: doc.coverage.active_vendor_population ?? null,
      vendor_names_considered: doc.coverage.vendor_names_considered ?? null,
      one_match_rate: doc.coverage.one_match_rate ?? null,
      pending: doc.coverage.vendor_names_pending ?? null,
    }));
  } catch (error) {
    console.error(error?.message || error);
    if (previous) console.error("retained last verified dos_entities_vendor_lookup.json");
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.stack || error);
    process.exitCode = 1;
  });
}
