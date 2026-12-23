// Every City Clerk lobbying filing, kept row by row with all published columns.
//
// The publisher lists one row per registration and reporting period. This
// module reads the whole dataset in a stable order, proves the read against
// the publisher's own row count, and writes a manifest, a client index and
// org-keyed shards. Sums run over filing rows, never over rows that were
// already collapsed by organization, lobbyist and year.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { orgKeyPreferringVendorStem } from "../../entity_resolution/officials/org_resolve.mjs";
import { parseTypedLobbyTargets } from "../../entity_resolution/officials/lobby_targets.mjs";
import { parseLobbySubjects } from "../../entity_resolution/officials/lobby_subjects.mjs";

export const LOBBYING_FILINGS_DATASET_ID = "fmf3-knd8";
export const LOBBYING_FILINGS_SODA = `https://data.cityofnewyork.us/resource/${LOBBYING_FILINGS_DATASET_ID}.json`;
export const LOBBYING_FILINGS_METADATA = `https://data.cityofnewyork.us/api/views/${LOBBYING_FILINGS_DATASET_ID}.json`;
export const LOBBYING_FILINGS_SOURCE_CONTRACT_ID = "city-clerk-elobbyist";
export const LOBBYING_FILINGS_DIR = "site/data/lobbying_filings";
export const MANIFEST_SCHEMA = "cityscroll.lobbying_filings_manifest.v1";
export const INDEX_SCHEMA = "cityscroll.lobbying_clients_index.v1";
export const SHARD_SCHEMA = "cityscroll.lobbying_filings_shard.v1";
export const ACQUISITION_RECEIPT_SCHEMA = "cityscroll.source_acquisition_receipt.v1";
export const MANIFEST_FILE = "manifest.json";
export const INDEX_FILE = "lobbying_clients_index.json";
export const RECEIPT_FILE = "acquisition_receipt.json";

// The sixteen columns the City publishes, in the publisher's order.
export const FILING_COLUMNS = Object.freeze([
  "client_id",
  "client_name",
  "client_industry",
  "lobbyist_id",
  "lobbyist_name",
  "report_year",
  "period",
  "registration_id",
  "periodic_id",
  "compensation_total",
  "lobbyist_activities",
  "lobbyist_targets",
  "periodic_activities",
  "periodic_targets",
  "start_date",
  "end_date",
]);

// Shards are addressed by the first byte of sha256(org_key), so the shard list
// is fixed and a reader can find an organization without the index.
export const SHARD_COUNT = 256;
export const DEFAULT_PAGE_SIZE = 5000;
// Same per-file ceiling the Pages bundle check enforces
// (MAX_PAGES_FILE_BYTES in tools/check_pages_bundle_sizes.mjs).
export const MAX_FILE_BYTES = 24 * 1024 * 1024;
const UA = "CityScroll/1.0 (+https://cityscroll.org; lobbying filings refresh)";
const ROW_ID = ":id";

export class LobbyingFilingsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "LobbyingFilingsError";
    this.code = code;
  }
}

const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");
const text = (value) => (value == null ? "" : String(value));
const clean = (value) => text(value).replace(/\s+/g, " ").trim();

async function sodaJson(url, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) {
    throw new LobbyingFilingsError("source_unreadable", `lobbying filings source answered HTTP ${response.status}`);
  }
  return response.json();
}

/** The publisher's own count of rows in the dataset. */
export async function fetchSourceRowCount({ fetchImpl = globalThis.fetch, base = LOBBYING_FILINGS_SODA } = {}) {
  const params = new URLSearchParams({ $select: "count(*) AS row_count" });
  const body = await sodaJson(`${base}?${params}`, fetchImpl);
  const count = Number(body?.[0]?.row_count);
  if (!Number.isInteger(count) || count < 0) {
    throw new LobbyingFilingsError("source_count_unreadable", "lobbying filings source did not return a row count");
  }
  return count;
}

/** When the publisher last changed the rows, or null when it does not say. */
export async function fetchPublisherUpdatedAt({ fetchImpl = globalThis.fetch, url = LOBBYING_FILINGS_METADATA } = {}) {
  try {
    const metadata = await sodaJson(url, fetchImpl);
    const seconds = Number(metadata?.rowsUpdatedAt);
    return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
  } catch {
    return null;
  }
}

/**
 * Read every row, all sixteen columns, ordered by the publisher's row id.
 * Ordering by a unique key keeps offset paging stable: rows that share a
 * report year cannot swap places between two page requests. A row id seen
 * twice means the source moved under the read, so the read is refused.
 */
export async function fetchAllFilingRows({
  fetchImpl = globalThis.fetch,
  base = LOBBYING_FILINGS_SODA,
  pageSize = DEFAULT_PAGE_SIZE,
  maxPages = 2000,
} = {}) {
  const rows = [];
  const seen = new Set();
  for (let page = 0; page < maxPages; page += 1) {
    const params = new URLSearchParams({
      $select: [ROW_ID, ...FILING_COLUMNS].join(","),
      $order: ROW_ID,
      $limit: String(pageSize),
      $offset: String(page * pageSize),
    });
    const batch = await sodaJson(`${base}?${params}`, fetchImpl);
    if (!Array.isArray(batch)) {
      throw new LobbyingFilingsError("source_unreadable", "lobbying filings source returned a non-array page");
    }
    for (const row of batch) {
      const id = text(row?.[ROW_ID]);
      if (!id) throw new LobbyingFilingsError("row_id_missing", "a lobbying filing row arrived without its row id");
      if (seen.has(id)) {
        throw new LobbyingFilingsError("row_repeated_across_pages", `row ${id} arrived twice; the source changed during the read`);
      }
      seen.add(id);
      rows.push(row);
    }
    if (batch.length < pageSize) return rows;
  }
  throw new LobbyingFilingsError("page_limit_reached", "lobbying filings read did not finish within the page limit");
}

const BENEFICIARY_MARKERS = [
  [/\s+on\s+behalf\s+of\s+/i, "on behalf of"],
  [/\s+for\s+the\s+benefit\s+of\s+/i, "for the benefit of"],
  [/\s+o\/b\/o\s+/i, "o/b/o"],
  [/\s+f\/b\/o\s+/i, "f/b/o"],
];

/**
 * Split "X on behalf of Y" style client names. The beneficiary is the text
 * after the earliest marker with the publisher's leading article removed; the
 * printed name is never rewritten.
 */
export function parseClientName(name) {
  const printed = clean(name);
  let best = null;
  for (const [pattern, marker] of BENEFICIARY_MARKERS) {
    const match = pattern.exec(printed);
    if (match && (!best || match.index < best.index)) {
      best = { index: match.index, length: match[0].length, marker };
    }
  }
  if (best) {
    const filer = printed.slice(0, best.index).trim();
    const beneficiary = printed.slice(best.index + best.length).replace(/^the\s+/i, "").trim();
    if (filer && beneficiary) {
      return { printed_name: printed, filer_name: filer, beneficiary_name: beneficiary, marker: best.marker };
    }
  }
  return { printed_name: printed, filer_name: printed, beneficiary_name: null, marker: null };
}

/** Organization key for a client name, keyed on the beneficiary when one is named. */
export function clientOrgKey(name) {
  const parsed = parseClientName(name);
  const key = orgKeyPreferringVendorStem(parsed.beneficiary_name || parsed.printed_name);
  return { ...parsed, org_key: clean(key) };
}

export function shardIdForOrgKey(orgKey) {
  return sha256Hex(Buffer.from(String(orgKey), "utf8")).slice(0, 2);
}

function filingRecord(row) {
  const record = { source_row_id: text(row[ROW_ID]) || null };
  // A column the publisher left empty stays null. It is never read as zero.
  for (const column of FILING_COLUMNS) record[column] = row[column] ?? null;
  return record;
}

function numericId(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** Later periodic_id wins; ties fall back to the later publisher row id. */
function supersedes(candidate, current) {
  const a = numericId(candidate.periodic_id);
  const b = numericId(current.periodic_id);
  if (a !== b) {
    if (a == null) return false;
    if (b == null) return true;
    return a > b;
  }
  const left = text(candidate.periodic_id);
  const right = text(current.periodic_id);
  if (left !== right) return left > right;
  return text(candidate.source_row_id) > text(current.source_row_id);
}

/**
 * Keep one row per (registration_id, period). A repeat keeps the row with the
 * latest periodic_id. Rows missing either half of the key cannot repeat a
 * filing and are all kept.
 */
export function resolveRepeatedFilings(records) {
  const byKey = new Map();
  const kept = [];
  let rowsWithoutKey = 0;
  for (const record of records) {
    const registration = text(record.registration_id);
    const period = text(record.period);
    if (!registration || !period) {
      rowsWithoutKey += 1;
      kept.push(record);
      continue;
    }
    const key = `${registration}\u0000${period}`;
    const entry = byKey.get(key);
    if (!entry) {
      byKey.set(key, { record, count: 1 });
    } else {
      entry.count += 1;
      if (supersedes(record, entry.record)) entry.record = record;
    }
  }
  let repeatedPairs = 0;
  let rowsSuperseded = 0;
  const examples = [];
  for (const entry of byKey.values()) {
    kept.push(entry.record);
    if (entry.count > 1) {
      repeatedPairs += 1;
      rowsSuperseded += entry.count - 1;
      if (examples.length < 10) {
        examples.push({
          registration_id: entry.record.registration_id,
          period: entry.record.period,
          rows: entry.count,
          kept_periodic_id: entry.record.periodic_id,
        });
      }
    }
  }
  return {
    records: kept,
    check: {
      key: ["registration_id", "period"],
      rule: "A repeated pair keeps the row with the latest periodic_id.",
      rows_checked: records.length - rowsWithoutKey,
      rows_without_key: rowsWithoutKey,
      repeated_pairs: repeatedPairs,
      rows_superseded: rowsSuperseded,
      examples,
    },
  };
}

/** Whole cents, or null when the publisher printed no usable amount. */
export function compensationCents(value) {
  const raw = text(value).replace(/[$,\s]/g, "");
  if (!raw || !/^-?\d+(?:\.\d+)?$/.test(raw)) return null;
  return Math.round(Number(raw) * 100);
}

const centsToDollars = (cents) => Math.round(cents) / 100;
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function compareFilings(a, b) {
  return compare(text(a.report_year), text(b.report_year))
    || compare(text(a.period), text(b.period))
    || compare(text(a.registration_id), text(b.registration_id))
    || compare(text(a.periodic_id), text(b.periodic_id))
    || compare(text(a.source_row_id), text(b.source_row_id));
}

function sortedKeys(map) {
  return Object.fromEntries([...map.entries()].sort(([a], [b]) => compare(a, b)));
}

function jsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
}

// A registration's target and activity text can recur in many reporting
// periods. Reuse its parsed result while keeping the cache bounded per build.
function reuseParsedFields(parse) {
  const cache = new Map();
  return (value) => {
    if (cache.has(value)) return cache.get(value);
    const parsed = parse(value);
    if (cache.size < 4096) cache.set(value, parsed);
    return parsed;
  };
}

function addFilingClassifications(record, client, year, coverage, parseTargets, parseSubjects) {
  record.lobbyist_typed_targets = parseTargets(record.lobbyist_targets);
  record.periodic_typed_targets = parseTargets(record.periodic_targets);
  record.lobbyist_subjects = parseSubjects(record.lobbyist_activities);
  record.periodic_subjects = parseSubjects(record.periodic_activities);
  for (const target of [...record.lobbyist_typed_targets, ...record.periodic_typed_targets]) {
    if (target.kind === "agency") {
      client.agency_ids.add(target.agency.canonical_id);
      coverage.agency_resolved += 1;
    }
    if (target.kind === "council_member" && target.person) client.council_members_named = true;
    if (target.kind === "unresolved") coverage.unresolved += 1;
    if (target.agency_shaped) coverage.agency_unresolved += 1;
  }
  if (!year) return;
  const subjects = client.subjects_by_year.get(year) || new Set();
  for (const { key } of [...record.lobbyist_subjects, ...record.periodic_subjects]) subjects.add(key);
  if (subjects.size) client.subjects_by_year.set(year, subjects);
}

/**
 * Build the manifest, client index and shards from the rows read. Throws when
 * the rows read differ from the publisher's count or a file is too large.
 */
export function buildLobbyingFilings({
  rows,
  sourceRowCount,
  asOf,
  publisherUpdatedAt = null,
  maxFileBytes = MAX_FILE_BYTES,
}) {
  if (!Array.isArray(rows)) throw new LobbyingFilingsError("rows_missing", "no lobbying filing rows were read");
  if (!Number.isInteger(sourceRowCount)) {
    throw new LobbyingFilingsError("source_count_unreadable", "the source row count is missing");
  }
  if (rows.length !== sourceRowCount) {
    throw new LobbyingFilingsError(
      "row_count_mismatch",
      `read ${rows.length} lobbying filing rows but the source counts ${sourceRowCount}`,
    );
  }
  if (!asOf || !Number.isFinite(Date.parse(asOf))) {
    throw new LobbyingFilingsError("as_of_missing", "an as-of time is required");
  }

  const { records, check } = resolveRepeatedFilings(rows.map(filingRecord));
  const clients = new Map();
  const rowsByYear = new Map();
  const targetCoverage = { agency_resolved: 0, agency_unresolved: 0, unresolved: 0 };
  const parseTargets = reuseParsedFields(parseTypedLobbyTargets);
  const parseSubjects = reuseParsedFields(parseLobbySubjects);
  for (const record of records) {
    const year = clean(record.report_year);
    if (year) rowsByYear.set(year, (rowsByYear.get(year) || 0) + 1);
    const named = clientOrgKey(record.client_name);
    const orgKey = named.org_key || (clean(record.client_id) ? `client-id-${clean(record.client_id)}` : "unnamed-client");
    let client = clients.get(orgKey);
    if (!client) {
      client = {
        org_key: orgKey,
        names: new Map(),
        beneficiaries: new Map(),
        client_ids: new Set(),
        industries: new Set(),
        years: new Set(),
        lobbyists: new Map(),
        cents_by_year: new Map(),
        filings_by_year: new Map(),
        filings_without_compensation: 0,
        agency_ids: new Set(),
        council_members_named: false,
        subjects_by_year: new Map(),
        filings: [],
      };
      clients.set(orgKey, client);
    }
    addFilingClassifications(record, client, year, targetCoverage, parseTargets, parseSubjects);
    client.filings.push(record);
    if (named.printed_name) client.names.set(named.printed_name, (client.names.get(named.printed_name) || 0) + 1);
    if (named.beneficiary_name) {
      client.beneficiaries.set(named.beneficiary_name, (client.beneficiaries.get(named.beneficiary_name) || 0) + 1);
    }
    if (clean(record.client_id)) client.client_ids.add(clean(record.client_id));
    if (clean(record.client_industry)) client.industries.add(clean(record.client_industry));
    if (year) {
      client.years.add(year);
      client.filings_by_year.set(year, (client.filings_by_year.get(year) || 0) + 1);
    }
    const cents = compensationCents(record.compensation_total);
    if (cents == null) client.filings_without_compensation += 1;
    else if (year) client.cents_by_year.set(year, (client.cents_by_year.get(year) || 0) + cents);
    const lobbyistId = clean(record.lobbyist_id);
    const lobbyistName = clean(record.lobbyist_name);
    if (lobbyistId || lobbyistName) {
      const lobbyistKey = lobbyistId || `name:${lobbyistName}`;
      let lobbyist = client.lobbyists.get(lobbyistKey);
      if (!lobbyist) {
        lobbyist = { lobbyist_id: lobbyistId || null, name: lobbyistName || null, years: new Set() };
        client.lobbyists.set(lobbyistKey, lobbyist);
      }
      if (!lobbyist.name && lobbyistName) lobbyist.name = lobbyistName;
      if (year) lobbyist.years.add(year);
    }
  }

  const mostPrinted = (counts) => [...counts.entries()]
    .sort(([a, x], [b, y]) => y - x || compare(a, b))[0]?.[0] || null;

  const shardGroups = new Map();
  const indexRecords = [];
  for (const orgKey of [...clients.keys()].sort(compare)) {
    const client = clients.get(orgKey);
    const shardId = shardIdForOrgKey(orgKey);
    if (!shardGroups.has(shardId)) shardGroups.set(shardId, new Map());
    shardGroups.get(shardId).set(orgKey, client.filings.sort(compareFilings));
    const years = [...client.years].sort(compare);
    indexRecords.push({
      org_key: orgKey,
      // A beneficiary record is titled by the beneficiary; every full printed
      // name stays in printed_names and on each filing row.
      display_name: mostPrinted(client.beneficiaries) || mostPrinted(client.names),
      printed_names: [...client.names.keys()].sort(compare),
      client_ids: [...client.client_ids].sort(compare),
      industries: [...client.industries].sort(compare),
      first_year: years[0] || null,
      last_year: years[years.length - 1] || null,
      lobbyists: [...client.lobbyists.values()]
        .map((lobbyist) => ({
          lobbyist_id: lobbyist.lobbyist_id,
          name: lobbyist.name,
          years: [...lobbyist.years].sort(compare),
        }))
        .sort((a, b) => compare(text(a.name), text(b.name)) || compare(text(a.lobbyist_id), text(b.lobbyist_id))),
      compensation_by_year: Object.fromEntries(
        [...client.cents_by_year.entries()].sort(([a], [b]) => compare(a, b)).map(([year, cents]) => [year, centsToDollars(cents)]),
      ),
      filings_by_year: sortedKeys(client.filings_by_year),
      filing_count: client.filings.length,
      filings_without_compensation: client.filings_without_compensation,
      agency_ids: [...client.agency_ids].sort(compare),
      council_members_named: client.council_members_named,
      subjects_by_year: sortedKeys(new Map(
        [...client.subjects_by_year].map(([year, subjects]) => [year, [...subjects].sort(compare)]),
      )),
      shard: `shards/${shardId}.json`,
    });
  }

  const files = new Map();
  const shardList = [];
  for (let n = 0; n < SHARD_COUNT; n += 1) {
    const shardId = n.toString(16).padStart(2, "0");
    const group = shardGroups.get(shardId) || new Map();
    const organizations = Object.fromEntries([...group.entries()].sort(([a], [b]) => compare(a, b)));
    const filingRows = Object.values(organizations).reduce((sum, list) => sum + list.length, 0);
    const bytes = jsonBytes({
      schema: SHARD_SCHEMA,
      shard: shardId,
      as_of: asOf,
      columns: FILING_COLUMNS,
      organizations,
    });
    const relative = `shards/${shardId}.json`;
    files.set(relative, bytes);
    shardList.push({
      path: relative,
      sha256: sha256Hex(bytes),
      bytes: bytes.length,
      organizations: group.size,
      filings: filingRows,
    });
  }

  const indexBytes = jsonBytes({
    schema: INDEX_SCHEMA,
    as_of: asOf,
    source_dataset_id: LOBBYING_FILINGS_DATASET_ID,
    client_count: indexRecords.length,
    compensation_basis: "Sum of compensation_total over filing rows. A filing with no printed amount is counted in filings_without_compensation and adds nothing.",
    clients: indexRecords,
  });
  files.set(INDEX_FILE, indexBytes);

  const years = [...rowsByYear.keys()].sort(compare);
  const agencyShaped = targetCoverage.agency_resolved + targetCoverage.agency_unresolved;
  const manifest = {
    schema: MANIFEST_SCHEMA,
    source: {
      source_contract_id: LOBBYING_FILINGS_SOURCE_CONTRACT_ID,
      dataset_id: LOBBYING_FILINGS_DATASET_ID,
      url: `https://data.cityofnewyork.us/d/${LOBBYING_FILINGS_DATASET_ID}`,
      order: ROW_ID,
      columns: FILING_COLUMNS,
      publisher_updated_at: publisherUpdatedAt,
    },
    as_of: asOf,
    source_row_count: sourceRowCount,
    rows_read: rows.length,
    filings_kept: records.length,
    report_year_range: { first: years[0] || null, last: years[years.length - 1] || null },
    filings_by_report_year: sortedKeys(rowsByYear),
    repeated_filing_check: check,
    target_coverage: {
      ...targetCoverage,
      agency_shaped: agencyShaped,
      agency_resolved_share: agencyShaped ? targetCoverage.agency_resolved / agencyShaped : null,
    },
    client_count: indexRecords.length,
    index: { path: INDEX_FILE, sha256: sha256Hex(indexBytes), bytes: indexBytes.length },
    shard_key: "first two hex characters of sha256(org_key)",
    shard_count: SHARD_COUNT,
    shards: shardList,
  };
  files.set(MANIFEST_FILE, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"));

  for (const [relative, bytes] of files) {
    if (bytes.length > maxFileBytes) {
      throw new LobbyingFilingsError(
        "file_too_large",
        `${relative} is ${bytes.length} bytes, over the ${maxFileBytes}-byte file limit`,
      );
    }
  }
  return { manifest, index: indexRecords, files };
}

/** One source-health observation for this run, in the shared receipt shape. */
export function acquisitionReceipt({ observedAt, status, manifest = null, publisherUpdatedAt = null, failure = null, runId = null }) {
  const updated = publisherUpdatedAt && Date.parse(publisherUpdatedAt) <= Date.parse(observedAt) ? publisherUpdatedAt : null;
  return {
    schema: ACQUISITION_RECEIPT_SCHEMA,
    source_id: LOBBYING_FILINGS_SOURCE_CONTRACT_ID,
    source_contract_id: LOBBYING_FILINGS_SOURCE_CONTRACT_ID,
    observed_at: observedAt,
    status,
    run_id: runId || `${LOBBYING_FILINGS_SOURCE_CONTRACT_ID}:${observedAt}`,
    publisher_clock_basis: updated ? "socrata_rows_updated_at" : null,
    publisher_updated_at: updated,
    clock_kind: "acquisition",
    content_hash: manifest ? sha256Hex(JSON.stringify(manifest.shards.map(({ path: file, sha256 }) => [file, sha256]))) : null,
    source_row_count: manifest?.source_row_count ?? null,
    filings_kept: manifest?.filings_kept ?? null,
    failure_code: failure?.code || (failure ? "build_failed" : null),
    failure_message: failure ? String(failure.message || failure).slice(0, 300) : null,
  };
}

/**
 * Replace the output directory in one move. Files are staged beside it first,
 * so a failed write leaves the previous output exactly as it was.
 */
export function writeLobbyingFilings(outDir, files) {
  const parent = path.dirname(outDir);
  const staged = path.join(parent, `.${path.basename(outDir)}.staged-${process.pid}`);
  const retired = path.join(parent, `.${path.basename(outDir)}.retired-${process.pid}`);
  rmSync(staged, { recursive: true, force: true });
  rmSync(retired, { recursive: true, force: true });
  try {
    for (const [relative, bytes] of files) {
      const dest = path.join(staged, relative);
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, bytes);
    }
    const hadPrevious = existsSync(outDir);
    if (hadPrevious) renameSync(outDir, retired);
    try {
      renameSync(staged, outDir);
    } catch (error) {
      if (hadPrevious) renameSync(retired, outDir);
      throw error;
    }
    rmSync(retired, { recursive: true, force: true });
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}

export function bindClientVendorLinks({ files, manifest }, { bytes, descriptor }) {
  files.set(descriptor.path, bytes);
  manifest.client_vendor_links = descriptor;
  files.set(MANIFEST_FILE, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"));
}

/**
 * Count, read, compare, build, then write. Nothing is written until every
 * check has passed. Returns the manifest and the run's receipt; on failure the
 * error carries a failed receipt and the previous output is untouched.
 */
export async function refreshLobbyingFilings({
  outDir,
  fetchImpl = globalThis.fetch,
  now = () => new Date().toISOString(),
  pageSize = DEFAULT_PAGE_SIZE,
  maxFileBytes = MAX_FILE_BYTES,
  runId = null,
  buildVendorLinks,
} = {}) {
  if (!outDir) throw new LobbyingFilingsError("usage", "an output directory is required");
  const observedAt = now();
  let publisherUpdatedAt = null;
  try {
    publisherUpdatedAt = await fetchPublisherUpdatedAt({ fetchImpl });
    const sourceRowCount = await fetchSourceRowCount({ fetchImpl });
    const rows = await fetchAllFilingRows({ fetchImpl, pageSize });
    const built = buildLobbyingFilings({ rows, sourceRowCount, asOf: observedAt, publisherUpdatedAt, maxFileBytes });
    if (buildVendorLinks) bindClientVendorLinks(built, await buildVendorLinks(built.index));
    const receipt = acquisitionReceipt({ observedAt, status: "succeeded", manifest: built.manifest, publisherUpdatedAt, runId });
    built.files.set(RECEIPT_FILE, Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, "utf8"));
    writeLobbyingFilings(outDir, built.files);
    return { manifest: built.manifest, receipt };
  } catch (error) {
    error.receipt = acquisitionReceipt({ observedAt, status: "failed", publisherUpdatedAt, failure: error, runId });
    throw error;
  }
}
