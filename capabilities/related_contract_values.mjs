// Cohort comparison of registered contract values inside one local release.
//
// A cohort is a comparison, not a vendor identity merge. Members share one
// release and the same complete agency, vendor label, award method, start
// date and registration date. Amounts are exact cents. The one-prime reader
// remains the authority for a single prime and version; this module does not
// change it. Relational grouping runs in local SQLite.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";

import { centsToAmount, registeredAmountCents } from "./registered_value_evidence.mjs";

export const RELATED_CONTRACT_VALUES_SCHEMA = "cityscroll.contract_cohort_values.v1";
export const RELATED_CONTRACT_VALUES_RECEIPT_SCHEMA = "cityscroll.contract_cohort_values_receipt.v1";
export const RELATED_CONTRACT_VALUES_RELEASE_SCHEMA = "cityscroll.contract_cohort_values_release.v1";
export const RELATED_CONTRACT_VALUES_READER = "related_contract_values";
export const ONE_DOLLAR_CENTS = 100;
export const INSTRUMENT_CLASSES = Object.freeze([
  "standard_prime",
  "master_agreement_pool",
  "master_agreement_order",
]);
export const ORIGINAL_AMOUNT_BANDS = Object.freeze([
  "<$5,000",
  "$5,000-$99,999",
  "$100,000-$999,999",
  "$1M-$9.99M",
  "$10M+",
  "non_positive_original",
]);
export const REGISTRATION_AGE_BANDS = Object.freeze([
  "0-5m",
  "6-11m",
  "12-23m",
  "24m+",
  "unknown",
]);

const GROWTH_RANKING_BASIS =
  "Percent change (current - original) / original on positive-original primes, ranked within instrument_class x award_method x original_amount_band x registration_age_band. Master-agreement pools (MA1/MMA1) and child orders (CTA1) are separated from standard primes; original < $5,000 is isolated in its own band.";

export function inferDocumentCode(documentCode, primeContractId) {
  const explicit = emptyToNull(documentCode);
  if (explicit) return explicit.toUpperCase();
  const id = String(primeContractId || "").trim().toUpperCase();
  const match = /^(MMA1|CTA1|MA1|CT1|DO1|PO1)\b/.exec(id) || /^(MMA1|CTA1|MA1|CT1|DO1|PO1)(?=[0-9-])/.exec(id);
  return match ? match[1] : null;
}

export function classifyInstrumentClass(documentCode, primeContractId = null) {
  const code = inferDocumentCode(documentCode, primeContractId);
  if (code === "MA1" || code === "MMA1") return "master_agreement_pool";
  if (code === "CTA1" || code === "DO1" || code === "PO1") return "master_agreement_order";
  return "standard_prime";
}

export function originalAmountBand(originalCents) {
  if (!Number.isFinite(originalCents) || originalCents <= 0) return "non_positive_original";
  if (originalCents < 500_000) return "<$5,000";
  if (originalCents < 10_000_000) return "$5,000-$99,999";
  if (originalCents < 100_000_000) return "$100,000-$999,999";
  if (originalCents < 1_000_000_000) return "$1M-$9.99M";
  return "$10M+";
}

export function registrationAgeMonths(registrationDate, asOfDate) {
  const reg = utcDay(registrationDate);
  const asOf = utcDay(asOfDate);
  if (!reg || !asOf || reg > asOf) return null;
  const [ry, rm, rd] = reg.split("-").map(Number);
  const [ay, am, ad] = asOf.split("-").map(Number);
  return (ay - ry) * 12 + (am - rm) - (ad < rd ? 1 : 0);
}

const COMPARISON_LIMIT = "Registered amounts are compared inside one release. No transfer, service-loss, or fraud conclusion is made.";

export class RelatedContractValuesRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.name = "RelatedContractValuesRefusal";
    this.code = code;
  }
}

function text(value) {
  if (value == null) return "";
  return String(value).trim();
}

function emptyToNull(value) {
  const trimmed = text(value);
  return trimmed === "" ? null : trimmed;
}

export function normalizeContractId(value) {
  const trimmed = text(value);
  if (!trimmed) return null;
  return trimmed.normalize("NFKC").replace(/\s+/g, "").toUpperCase();
}

function utcDay(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text(value));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const stamp = Date.UTC(year, month - 1, day);
  const check = new Date(stamp);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return match[0];
}

function amountState(value) {
  if (value == null || value === "") return { cents: null, state: "unavailable" };
  const cents = registeredAmountCents(value);
  if (cents == null) return { cents: null, state: "unavailable" };
  return { cents, state: "observed" };
}

function first(row, keys) {
  for (const key of keys) {
    if (row && Object.prototype.hasOwnProperty.call(row, key) && row[key] != null && row[key] !== "") return row[key];
  }
  return null;
}

function refusal(code, message) {
  throw new RelatedContractValuesRefusal(code, message);
}

function assertInside(root, filePath) {
  const resolvedRoot = resolve(root);
  const resolvedFile = resolve(filePath);
  const fromRoot = relative(resolvedRoot, resolvedFile);
  if (fromRoot.startsWith("..") || fromRoot.includes(`..${sep}`) || resolve(resolvedRoot, fromRoot) !== resolvedFile) {
    refusal("input_mismatch", "A release file path escapes the input directory.");
  }
  return resolvedFile;
}

function openDatabase() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    PRAGMA temp_store = MEMORY;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE scope_filter (
      agency TEXT,
      vendor TEXT,
      award_method TEXT,
      start_date TEXT,
      registration_date TEXT
    );
    CREATE TABLE scope_prime (prime TEXT PRIMARY KEY);
    CREATE TABLE source_file (
      role TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      sha256 TEXT,
      declared_rows INTEGER
    );
    CREATE TABLE raw_contract (
      line_no INTEGER NOT NULL,
      source_file TEXT NOT NULL,
      prime TEXT,
      version TEXT,
      agency TEXT,
      vendor TEXT,
      award_method TEXT,
      document_code TEXT,
      instrument_class TEXT NOT NULL,
      start_date TEXT,
      registration_date TEXT,
      end_date TEXT,
      original_cents INTEGER,
      original_state TEXT NOT NULL,
      current_cents INTEGER,
      current_state TEXT NOT NULL,
      paid_cents INTEGER,
      paid_state TEXT NOT NULL,
      epin TEXT,
      passport_contract_id TEXT,
      row_release_id TEXT
    );
    CREATE INDEX idx_raw_identity ON raw_contract(prime, version);
    CREATE TABLE passport_row (
      line_no INTEGER NOT NULL,
      source_file TEXT NOT NULL,
      contract_key TEXT,
      announced_cents INTEGER,
      announced_state TEXT NOT NULL
    );
    CREATE INDEX idx_passport_key ON passport_row(contract_key);
    CREATE TABLE notice_row (
      line_no INTEGER NOT NULL,
      source_file TEXT NOT NULL,
      epin TEXT,
      announced_cents INTEGER,
      announced_state TEXT NOT NULL
    );
    CREATE INDEX idx_notice_epin ON notice_row(epin);
  `);
  return sqlite;
}

function insertContract(sqlite, row, lineNo, sourceFile, releaseId) {
  const original = amountState(first(row, ["original_registered_amount", "original_amount", "original"]));
  const current = amountState(first(row, ["current_registered_amount", "current_amount", "current"]));
  const paid = amountState(first(row, ["paid_to_date", "paid", "amount_paid"]));
  const epin = emptyToNull(first(row, ["epin"]));
  const pin = emptyToNull(first(row, ["pin"]));
  const prime = emptyToNull(first(row, ["prime_contract_id", "primeContractId"]));
  const documentCode = inferDocumentCode(first(row, ["document_code", "documentCode"]), prime);
  const instrumentClass = classifyInstrumentClass(documentCode, prime);
  sqlite.prepare(`
    INSERT INTO raw_contract (
      line_no, source_file, prime, version, agency, vendor, award_method, document_code, instrument_class, start_date,
      registration_date, end_date, original_cents, original_state, current_cents, current_state,
      paid_cents, paid_state, epin, passport_contract_id, row_release_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    lineNo,
    sourceFile,
    prime,
    emptyToNull(first(row, ["contract_version", "contractVersion"])),
    emptyToNull(first(row, ["agency"])),
    emptyToNull(first(row, ["prime_vendor", "vendor_label", "vendor"])),
    emptyToNull(first(row, ["award_method", "awardMethod"])),
    documentCode,
    instrumentClass,
    emptyToNull(first(row, ["start_date", "startDate", "start"])),
    emptyToNull(first(row, ["registration_date", "registrationDate"])),
    emptyToNull(first(row, ["end_date", "endDate", "end"])),
    original.cents,
    original.state,
    current.cents,
    current.state,
    paid.cents,
    paid.state,
    epin || pin,
    normalizeContractId(first(row, ["passport_contract_id", "contract_id"])),
    emptyToNull(first(row, ["release_id", "releaseId"])) || releaseId,
  );
}

function insertPassport(sqlite, row, lineNo, sourceFile) {
  const announced = amountState(first(row, ["announced_amount", "announced", "amount"]));
  sqlite.prepare(`
    INSERT INTO passport_row (line_no, source_file, contract_key, announced_cents, announced_state)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    lineNo,
    sourceFile,
    normalizeContractId(first(row, ["contract_id", "passport_contract_id"])),
    announced.cents,
    announced.state,
  );
}

function insertNotice(sqlite, row, lineNo, sourceFile) {
  const announced = amountState(first(row, ["announced_amount", "announced", "amount"]));
  sqlite.prepare(`
    INSERT INTO notice_row (line_no, source_file, epin, announced_cents, announced_state)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    lineNo,
    sourceFile,
    emptyToNull(first(row, ["epin"])),
    announced.cents,
    announced.state,
  );
}

function recordsFromText(text) {
  const body = String(text ?? "");
  const trimmed = body.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) refusal("input_mismatch", "A release JSON array was incomplete.");
    return parsed;
  }
  const records = [];
  const lines = body.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    records.push(JSON.parse(line));
  }
  return records;
}

function ingestRecords(sqlite, records, sourceFile, kind, releaseId) {
  let count = 0;
  sqlite.exec("BEGIN");
  try {
    for (let index = 0; index < records.length; index += 1) {
      const row = records[index];
      if (row == null || typeof row !== "object" || Array.isArray(row)) {
        refusal("input_mismatch", "A release row was not an object.");
      }
      count += 1;
      if (kind === "contracts") insertContract(sqlite, row, count, sourceFile, releaseId);
      else if (kind === "passport") insertPassport(sqlite, row, count, sourceFile);
      else insertNotice(sqlite, row, count, sourceFile);
    }
    sqlite.exec("COMMIT");
  } catch (error) {
    sqlite.exec("ROLLBACK");
    throw error;
  }
  return count;
}

function storeFilters(sqlite, filters = {}) {
  const primes = Array.isArray(filters.primes) ? filters.primes : [];
  sqlite.prepare(`
    INSERT INTO scope_filter (agency, vendor, award_method, start_date, registration_date)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    emptyToNull(filters.agency),
    emptyToNull(filters.vendor),
    emptyToNull(filters.awardMethod ?? filters.award_method),
    emptyToNull(filters.startDate ?? filters.start_date),
    emptyToNull(filters.registrationDate ?? filters.registration_date),
  );
  for (let index = 0; index < primes.length; index += 1) {
    const prime = emptyToNull(primes[index]);
    if (!prime) refusal("input_mismatch", "A scope prime id was empty.");
    sqlite.prepare("INSERT OR IGNORE INTO scope_prime (prime) VALUES (?)").run(prime);
  }
}

const REPORT_SQL = `
CREATE TABLE identity AS
SELECT
  prime,
  version,
  COUNT(*) AS copies,
  MIN(line_no) AS line_no,
  SUM(CASE WHEN original_state != 'observed' OR current_state != 'observed' THEN 1 ELSE 0 END) AS unavailable_rows,
  COUNT(DISTINCT original_cents) AS distinct_original,
  COUNT(DISTINCT current_cents) AS distinct_current,
  COUNT(DISTINCT COALESCE(agency, '')) AS distinct_agency,
  COUNT(DISTINCT COALESCE(vendor, '')) AS distinct_vendor,
  COUNT(DISTINCT COALESCE(award_method, '')) AS distinct_method,
  COUNT(DISTINCT COALESCE(start_date, '')) AS distinct_start,
  COUNT(DISTINCT COALESCE(registration_date, '')) AS distinct_registration,
  COUNT(DISTINCT COALESCE(end_date, '')) AS distinct_end,
  COUNT(DISTINCT paid_state || ':' || COALESCE(paid_cents, -1)) AS distinct_paid,
  COUNT(DISTINCT COALESCE(epin, '')) AS distinct_epin,
  COUNT(DISTINCT COALESCE(passport_contract_id, '')) AS distinct_passport,
  SUM(CASE WHEN row_release_id IS NOT NULL AND row_release_id != (SELECT value FROM meta WHERE key = 'release_id') THEN 1 ELSE 0 END) AS foreign_rows
FROM raw_contract
WHERE prime IS NOT NULL AND version IS NOT NULL
GROUP BY prime, version;

CREATE TABLE kept AS
SELECT raw.*
FROM raw_contract AS raw
JOIN identity ON identity.prime = raw.prime AND identity.version = raw.version AND identity.line_no = raw.line_no
WHERE identity.unavailable_rows = 0
  AND identity.distinct_original = 1
  AND identity.distinct_current = 1
  AND identity.distinct_agency = 1
  AND identity.distinct_vendor = 1
  AND identity.distinct_method = 1
  AND identity.distinct_start = 1
  AND identity.distinct_registration = 1
  AND identity.distinct_end = 1
  AND identity.distinct_paid = 1
  AND identity.distinct_epin = 1
  AND identity.distinct_passport = 1
  AND identity.foreign_rows = 0
  AND raw.agency IS NOT NULL
  AND raw.vendor IS NOT NULL
  AND raw.award_method IS NOT NULL
  AND raw.start_date IS NOT NULL
  AND raw.registration_date IS NOT NULL;

CREATE TABLE identity_exclusion AS
SELECT
  prime,
  version,
  CASE
    WHEN foreign_rows > 0 THEN 'release_mismatch'
    WHEN unavailable_rows > 0 THEN 'unavailable_amount'
    WHEN distinct_original > 1 OR distinct_current > 1
      OR distinct_agency > 1 OR distinct_vendor > 1 OR distinct_method > 1
      OR distinct_start > 1 OR distinct_registration > 1 OR distinct_end > 1
      OR distinct_paid > 1 OR distinct_epin > 1 OR distinct_passport > 1 THEN 'conflicting_values'
    ELSE 'incomplete_member'
  END AS reason
FROM identity
WHERE NOT EXISTS (
  SELECT 1 FROM kept WHERE kept.prime = identity.prime AND kept.version = identity.version
);

CREATE TABLE loose_exclusion AS
SELECT
  COALESCE(prime, '') AS prime,
  COALESCE(version, '') AS version,
  line_no,
  source_file,
  'missing_identity' AS reason
FROM raw_contract
WHERE prime IS NULL OR version IS NULL
UNION ALL
SELECT
  raw.prime,
  raw.version,
  raw.line_no,
  raw.source_file,
  identity_exclusion.reason
FROM identity_exclusion
JOIN raw_contract AS raw
  ON raw.prime = identity_exclusion.prime AND raw.version = identity_exclusion.version;

CREATE TABLE passport_status AS
SELECT
  contract_key,
  CASE
    WHEN contract_key IS NULL THEN 'conflict'
    WHEN SUM(CASE WHEN announced_state != 'observed' THEN 1 ELSE 0 END) > 0 THEN 'conflict'
    WHEN COUNT(DISTINCT announced_cents) > 1 THEN 'conflict'
    WHEN COUNT(*) = 0 THEN 'none'
    ELSE 'unique'
  END AS match_state,
  MIN(announced_cents) AS announced_cents,
  MIN(line_no) AS line_no,
  MIN(source_file) AS source_file
FROM passport_row
WHERE contract_key IS NOT NULL
GROUP BY contract_key;

CREATE TABLE notice_status AS
SELECT
  epin,
  CASE
    WHEN epin IS NULL THEN 'conflict'
    WHEN SUM(CASE WHEN announced_state != 'observed' THEN 1 ELSE 0 END) > 0 THEN 'conflict'
    WHEN COUNT(DISTINCT announced_cents) > 1 THEN 'conflict'
    ELSE 'unique'
  END AS match_state,
  MIN(announced_cents) AS announced_cents,
  MIN(line_no) AS line_no,
  MIN(source_file) AS source_file
FROM notice_row
WHERE epin IS NOT NULL
GROUP BY epin;

CREATE TABLE scoped AS
SELECT kept.*, identity.copies
FROM kept
JOIN identity ON identity.prime = kept.prime AND identity.version = kept.version
JOIN scope_filter
WHERE (scope_filter.agency IS NULL OR kept.agency = scope_filter.agency)
  AND (scope_filter.vendor IS NULL OR kept.vendor = scope_filter.vendor)
  AND (scope_filter.award_method IS NULL OR kept.award_method = scope_filter.award_method)
  AND (scope_filter.start_date IS NULL OR kept.start_date = scope_filter.start_date)
  AND (scope_filter.registration_date IS NULL OR kept.registration_date = scope_filter.registration_date)
  AND ((SELECT COUNT(*) FROM scope_prime) = 0 OR kept.prime IN (SELECT prime FROM scope_prime));

CREATE TABLE cohort_member AS
SELECT
  scoped.*,
  scoped.agency || char(31) || scoped.vendor || char(31) || scoped.award_method || char(31) || scoped.start_date || char(31) || scoped.registration_date AS cohort_key,
  scoped.current_cents - scoped.original_cents AS delta_cents,
  CASE
    WHEN scoped.current_cents > scoped.original_cents THEN 'increase'
    WHEN scoped.current_cents < scoped.original_cents THEN 'reduction'
    ELSE 'unchanged'
  END AS movement,
  CASE WHEN passport_status.match_state = 'unique' THEN passport_status.announced_cents ELSE NULL END AS passport_announced_cents,
  COALESCE(passport_status.match_state, CASE WHEN (SELECT COUNT(*) FROM passport_row) = 0 THEN 'unavailable' ELSE 'none' END) AS passport_match,
  CASE WHEN notice_status.match_state = 'unique' THEN notice_status.announced_cents ELSE NULL END AS notice_announced_cents,
  COALESCE(notice_status.match_state, CASE WHEN (SELECT COUNT(*) FROM notice_row) = 0 THEN 'unavailable' ELSE 'none' END) AS notice_match,
  passport_status.line_no AS passport_line,
  passport_status.source_file AS passport_file,
  notice_status.line_no AS notice_line,
  notice_status.source_file AS notice_file
FROM scoped
LEFT JOIN passport_status ON passport_status.contract_key = scoped.passport_contract_id
LEFT JOIN notice_status ON notice_status.epin = scoped.epin;
CREATE INDEX idx_cohort_member_key ON cohort_member(cohort_key, prime, version);

CREATE TABLE cohort_hold AS
SELECT cohort_key, 'conflicting_versions' AS reason
FROM cohort_member
GROUP BY cohort_key, prime
HAVING COUNT(DISTINCT version) > 1
UNION
SELECT
  raw.agency || char(31) || raw.vendor || char(31) || raw.award_method || char(31) || raw.start_date || char(31) || raw.registration_date AS cohort_key,
  CASE
    WHEN identity_exclusion.reason = 'conflicting_values' THEN 'conflicting_versions'
    ELSE 'incomplete_member'
  END AS reason
FROM identity_exclusion
JOIN raw_contract AS raw
  ON raw.prime = identity_exclusion.prime AND raw.version = identity_exclusion.version
WHERE raw.agency IS NOT NULL
  AND raw.vendor IS NOT NULL
  AND raw.award_method IS NOT NULL
  AND raw.start_date IS NOT NULL
  AND raw.registration_date IS NOT NULL;

CREATE TABLE cohort_summary AS
SELECT
  cohort_key,
  MIN(agency) AS agency,
  MIN(vendor) AS vendor,
  MIN(award_method) AS award_method,
  MIN(start_date) AS start_date,
  MIN(registration_date) AS registration_date,
  COUNT(*) AS member_count,
  SUM(CASE WHEN movement = 'increase' THEN 1 ELSE 0 END) AS increase_count,
  SUM(CASE WHEN movement = 'reduction' THEN 1 ELSE 0 END) AS reduction_count,
  SUM(CASE WHEN movement = 'unchanged' THEN 1 ELSE 0 END) AS unchanged_count,
  SUM(CASE WHEN movement = 'increase' THEN delta_cents ELSE 0 END) AS gross_increase_cents,
  SUM(CASE WHEN movement = 'reduction' THEN -delta_cents ELSE 0 END) AS gross_reduction_cents,
  SUM(delta_cents) AS net_change_cents,
  SUM(CASE WHEN current_cents = ${ONE_DOLLAR_CENTS} THEN 1 ELSE 0 END) AS one_dollar_count,
  SUM(CASE WHEN movement = 'increase' THEN delta_cents ELSE 0 END) AS rise_cents,
  SUM(CASE WHEN current_cents = ${ONE_DOLLAR_CENTS} AND movement = 'reduction' THEN original_cents ELSE 0 END) AS fall_original_cents,
  SUM(CASE WHEN current_cents = ${ONE_DOLLAR_CENTS} AND movement = 'reduction' THEN 1 ELSE 0 END) AS one_dollar_falls,
  MIN(hold.reason) AS withheld_reason
FROM cohort_member
LEFT JOIN (
  SELECT cohort_key, MIN(reason) AS reason FROM cohort_hold GROUP BY cohort_key
) AS hold USING (cohort_key)
GROUP BY cohort_key;
CREATE INDEX idx_cohort_summary_key ON cohort_summary(cohort_key);

CREATE TABLE procurement AS
SELECT
  prime.prime AS prime,
  member.version AS version,
  member.original_cents AS original_cents,
  member.current_cents AS current_cents,
  member.cohort_key AS cohort_key,
  member.delta_cents AS delta_cents,
  CASE WHEN member.prime IS NULL THEN 0 ELSE 1 END AS present_member
FROM scope_prime AS prime
LEFT JOIN cohort_member AS member ON member.prime = prime.prime;

CREATE TABLE growth_member AS
SELECT
  cm.*,
  CASE
    WHEN cm.original_cents <= 0 THEN 'non_positive_original'
    WHEN cm.original_cents < 500000 THEN '<$5,000'
    WHEN cm.original_cents < 10000000 THEN '$5,000-$99,999'
    WHEN cm.original_cents < 100000000 THEN '$100,000-$999,999'
    WHEN cm.original_cents < 1000000000 THEN '$1M-$9.99M'
    ELSE '$10M+'
  END AS original_amount_band,
  CASE
    WHEN cm.original_cents > 0 THEN ROUND((CAST(cm.delta_cents AS REAL) * 100.0) / CAST(cm.original_cents AS REAL), 2)
    ELSE NULL
  END AS percent_change,
  CASE
    WHEN cm.registration_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      AND (SELECT value FROM meta WHERE key = 'as_of') GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      AND cm.registration_date <= (SELECT value FROM meta WHERE key = 'as_of')
    THEN (
      (CAST(substr((SELECT value FROM meta WHERE key = 'as_of'), 1, 4) AS INTEGER) - CAST(substr(cm.registration_date, 1, 4) AS INTEGER)) * 12
      + (CAST(substr((SELECT value FROM meta WHERE key = 'as_of'), 6, 2) AS INTEGER) - CAST(substr(cm.registration_date, 6, 2) AS INTEGER))
      - CASE WHEN CAST(substr((SELECT value FROM meta WHERE key = 'as_of'), 9, 2) AS INTEGER) < CAST(substr(cm.registration_date, 9, 2) AS INTEGER) THEN 1 ELSE 0 END
    )
    ELSE NULL
  END AS registration_age_months
FROM cohort_member AS cm;

CREATE TABLE growth_banded AS
SELECT
  gm.*,
  CASE
    WHEN gm.registration_age_months IS NULL THEN 'unknown'
    WHEN gm.registration_age_months < 6 THEN '0-5m'
    WHEN gm.registration_age_months < 12 THEN '6-11m'
    WHEN gm.registration_age_months < 24 THEN '12-23m'
    ELSE '24m+'
  END AS registration_age_band
FROM growth_member AS gm;
CREATE INDEX idx_growth_banded_cell ON growth_banded(instrument_class, award_method, original_amount_band, registration_age_band);

CREATE TABLE growth_peer_cell AS
SELECT
  instrument_class,
  award_method,
  original_amount_band,
  registration_age_band,
  COUNT(*) AS peer_group_size,
  SUM(CASE WHEN movement = 'increase' THEN 1 ELSE 0 END) AS peer_increase_count
FROM growth_banded
WHERE original_cents > 0
GROUP BY instrument_class, award_method, original_amount_band, registration_age_band;

CREATE TABLE growth_ranked_increase AS
SELECT
  gb.*,
  pc.peer_group_size,
  pc.peer_increase_count,
  ROW_NUMBER() OVER (
    PARTITION BY gb.instrument_class, gb.award_method, gb.original_amount_band, gb.registration_age_band
    ORDER BY gb.percent_change DESC, gb.delta_cents DESC, gb.prime ASC, gb.version ASC
  ) AS rank_in_peer_group
FROM growth_banded AS gb
JOIN growth_peer_cell AS pc
  ON pc.instrument_class = gb.instrument_class
  AND pc.award_method = gb.award_method
  AND pc.original_amount_band = gb.original_amount_band
  AND pc.registration_age_band = gb.registration_age_band
WHERE gb.movement = 'increase' AND gb.original_cents > 0;
`;

function attachMeta(sqlite, manifest, filters) {
  const sourceDates = manifest.source_dates || {};
  const entries = [
    ["release_id", manifest.release_id],
    ["as_of", manifest.as_of],
    ["schema", RELATED_CONTRACT_VALUES_SCHEMA],
    ["reader", RELATED_CONTRACT_VALUES_READER],
    ["limit", COMPARISON_LIMIT],
    ["growth_basis", GROWTH_RANKING_BASIS],
    ["contracts_source_date", sourceDates.contracts ?? null],
    ["passport_source_date", sourceDates.passport ?? null],
    ["notices_source_date", sourceDates.notices ?? null],
    ["prime_scope", Array.isArray(filters.primes) && filters.primes.length ? "requested" : "not_requested"],
  ];
  for (let index = 0; index < entries.length; index += 1) {
    sqlite.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run(entries[index][0], entries[index][1]);
  }
}

function moneySql(column) {
  return `CASE WHEN ${column} IS NULL THEN NULL ELSE (
    CASE WHEN ${column} < 0 THEN '-' ELSE '' END
    || (abs(${column}) / 100)
    || '.'
    || substr('00' || (abs(${column}) % 100), -2, 2)
  ) END`;
}

function csvCell(expression) {
  return `CASE
    WHEN ${expression} IS NULL THEN ''
    WHEN ${expression} GLOB '[=+@-]*' OR substr(${expression}, 1, 1) IN (char(9), char(13))
      THEN '"' || '''' || replace(replace(${expression}, '"', '""'), char(10), ' ') || '"'
    WHEN instr(${expression}, ',') > 0 OR instr(${expression}, '"') > 0 OR instr(${expression}, char(10)) > 0
      THEN '"' || replace(${expression}, '"', '""') || '"'
    ELSE replace(${expression}, char(10), ' ')
  END`;
}

function buildOutputs(sqlite) {
  sqlite.exec(REPORT_SQL);
  const declared = sqlite.prepare("SELECT role, declared_rows FROM source_file").all();
  for (let index = 0; index < declared.length; index += 1) {
    const role = declared[index].role;
    const expected = declared[index].declared_rows;
    if (expected == null) continue;
    const actual = role === "contracts"
      ? sqlite.prepare("SELECT COUNT(*) AS count FROM raw_contract").get().count
      : role === "passport"
        ? sqlite.prepare("SELECT COUNT(*) AS count FROM passport_row").get().count
        : sqlite.prepare("SELECT COUNT(*) AS count FROM notice_row").get().count;
    if (Number(expected) !== Number(actual)) {
      refusal("input_mismatch", "A release file row count does not match the manifest.");
    }
  }

  const report = sqlite.prepare(`
    SELECT json_object(
      'schema', (SELECT value FROM meta WHERE key = 'schema'),
      'reader', (SELECT value FROM meta WHERE key = 'reader'),
      'release_id', (SELECT value FROM meta WHERE key = 'release_id'),
      'as_of', (SELECT value FROM meta WHERE key = 'as_of'),
      'source_dates', json_object(
        'contracts', (SELECT value FROM meta WHERE key = 'contracts_source_date'),
        'passport', (SELECT value FROM meta WHERE key = 'passport_source_date'),
        'notices', (SELECT value FROM meta WHERE key = 'notices_source_date')
      ),
      'comparison_limit', (SELECT value FROM meta WHERE key = 'limit'),
      'coverage', json_object(
        'release_rows', (SELECT COUNT(*) FROM raw_contract),
        'release_prime_count', (SELECT COUNT(DISTINCT prime) FROM raw_contract WHERE prime IS NOT NULL),
        'scope_prime_count', (SELECT COUNT(DISTINCT prime) FROM cohort_member),
        'included_member_count', (SELECT COUNT(*) FROM cohort_member),
        'excluded_count', (SELECT COUNT(*) FROM loose_exclusion),
        'increase_count', (SELECT COUNT(*) FROM cohort_member WHERE movement = 'increase'),
        'reduction_count', (SELECT COUNT(*) FROM cohort_member WHERE movement = 'reduction'),
        'unchanged_count', (SELECT COUNT(*) FROM cohort_member WHERE movement = 'unchanged'),
        'cohort_count', (SELECT COUNT(*) FROM cohort_summary),
        'mixed_group_count', (SELECT COUNT(*) FROM cohort_summary WHERE increase_count > 0 AND reduction_count > 0),
        'one_dollar_balance_count', (SELECT COUNT(*) FROM cohort_member WHERE current_cents = ${ONE_DOLLAR_CENTS}),
        'denominator_primes', (SELECT COUNT(DISTINCT prime) FROM raw_contract WHERE prime IS NOT NULL)
      ),
      'exclusions', json(COALESCE((
        SELECT json_group_array(json_object(
          'prime_contract_id', prime,
          'contract_version', version,
          'reason', reason,
          'source_file', source_file,
          'source_line', line_no
        ))
        FROM (
          SELECT prime, version, reason, source_file, line_no
          FROM loose_exclusion
          ORDER BY prime, version, reason, source_file, line_no
        )
      ), json('[]'))),
      'cohorts', json(COALESCE((
        SELECT json_group_array(json(cohort_body))
        FROM (
          SELECT json_object(
            'cohort_key', summary.cohort_key,
            'agency', summary.agency,
            'vendor_label', summary.vendor,
            'award_method', summary.award_method,
            'start_date', summary.start_date,
            'registration_date', summary.registration_date,
            'member_count', summary.member_count,
            'gross_increase_cents', CASE WHEN summary.withheld_reason IS NULL THEN summary.gross_increase_cents ELSE NULL END,
            'gross_reduction_cents', CASE WHEN summary.withheld_reason IS NULL THEN summary.gross_reduction_cents ELSE NULL END,
            'net_change_cents', CASE WHEN summary.withheld_reason IS NULL THEN summary.net_change_cents ELSE NULL END,
            'gross_increase', CASE WHEN summary.withheld_reason IS NULL THEN ${moneySql("summary.gross_increase_cents")} ELSE NULL END,
            'gross_reduction', CASE WHEN summary.withheld_reason IS NULL THEN ${moneySql("summary.gross_reduction_cents")} ELSE NULL END,
            'net_change', CASE WHEN summary.withheld_reason IS NULL THEN ${moneySql("summary.net_change_cents")} ELSE NULL END,
            'net_withheld_reason', summary.withheld_reason,
            'members', json(COALESCE((
              SELECT json_group_array(json_object(
                'prime_contract_id', member.prime,
                'contract_version', member.version,
                'movement', member.movement,
                'original_cents', member.original_cents,
                'current_cents', member.current_cents,
                'delta_cents', member.delta_cents,
                'original_amount', ${moneySql("member.original_cents")},
                'current_amount', ${moneySql("member.current_cents")},
                'delta_amount', ${moneySql("member.delta_cents")},
                'end_date', member.end_date,
                'paid_cents', CASE WHEN member.paid_state = 'observed' THEN member.paid_cents ELSE NULL END,
                'paid_state', member.paid_state,
                'duplicate_copies', member.copies,
                'passport_contract_id', member.passport_contract_id,
                'passport_match', member.passport_match,
                'passport_announced_cents', member.passport_announced_cents,
                'passport_announced_amount', ${moneySql("member.passport_announced_cents")},
                'notice_epin', member.epin,
                'notice_match', member.notice_match,
                'notice_announced_cents', member.notice_announced_cents,
                'notice_announced_amount', ${moneySql("member.notice_announced_cents")},
                'source_file', member.source_file,
                'source_line', member.line_no,
                'release_id', (SELECT value FROM meta WHERE key = 'release_id')
              ))
              FROM (
                SELECT * FROM cohort_member
                WHERE cohort_key = summary.cohort_key
                ORDER BY prime, version
              ) AS member
            ), json('[]')))
          ) AS cohort_body
          FROM cohort_summary AS summary
          ORDER BY summary.agency, summary.vendor, summary.award_method, summary.start_date, summary.registration_date
        )
      ), json('[]'))),
      'one_dollar_offsets', json(COALESCE((
        SELECT json_group_array(json_object(
          'cohort_key', cohort_key,
          'vendor_label', vendor,
          'agency', agency,
          'award_method', award_method,
          'rise_cents', rise_cents,
          'fall_original_cents', fall_original_cents,
          'difference_cents', rise_cents - fall_original_cents,
          'rise_amount', ${moneySql("rise_cents")},
          'fall_original_amount', ${moneySql("fall_original_cents")},
          'difference_amount', ${moneySql("(rise_cents - fall_original_cents)")},
          'one_dollar_fall_count', one_dollar_falls,
          'offset_test', CASE
            WHEN withheld_reason IS NOT NULL THEN 'withheld'
            WHEN rise_cents = fall_original_cents THEN 'pass'
            ELSE 'fail'
          END,
          'member_ids', json(COALESCE((
            SELECT json_group_array(prime)
            FROM (
              SELECT prime FROM cohort_member AS ids
              WHERE ids.cohort_key = cohort_summary.cohort_key
              ORDER BY prime
            )
          ), json('[]')))
        ))
        FROM (
          SELECT * FROM cohort_summary
          WHERE increase_count = 1 AND one_dollar_falls >= 1
          ORDER BY cohort_key
        ) AS cohort_summary
      ), json('[]'))),
      'procurement_view', CASE
        WHEN (SELECT value FROM meta WHERE key = 'prime_scope') = 'not_requested' THEN json_object(
          'status', 'not_requested',
          'member_ids', json('[]'),
          'original_cents', NULL,
          'current_cents', NULL,
          'net_change_cents', NULL,
          'offset_test', 'not_requested',
          'single_cohort', NULL
        )
        WHEN EXISTS (
          SELECT 1 FROM scope_prime AS wanted
          WHERE NOT EXISTS (SELECT 1 FROM cohort_member WHERE cohort_member.prime = wanted.prime)
        ) OR EXISTS (
          SELECT prime FROM cohort_member GROUP BY prime HAVING COUNT(DISTINCT version) > 1
        ) THEN json_object(
          'status', 'withheld',
          'member_ids', json(COALESCE((SELECT json_group_array(prime) FROM (SELECT prime FROM scope_prime ORDER BY prime)), json('[]'))),
          'original_cents', NULL,
          'current_cents', NULL,
          'net_change_cents', NULL,
          'net_withheld_reason', 'incomplete_member',
          'offset_test', 'fail',
          'single_cohort', NULL
        )
        ELSE json_object(
          'status', 'compared',
          'member_ids', json(COALESCE((
            SELECT json_group_array(prime || '@' || version)
            FROM (SELECT prime, version FROM procurement WHERE present_member = 1 ORDER BY prime, version)
          ), json('[]'))),
          'original_cents', (SELECT SUM(original_cents) FROM procurement),
          'current_cents', (SELECT SUM(current_cents) FROM procurement),
          'net_change_cents', (SELECT SUM(current_cents) - SUM(original_cents) FROM procurement),
          'original_amount', ${moneySql("(SELECT SUM(original_cents) FROM procurement)")},
          'current_amount', ${moneySql("(SELECT SUM(current_cents) FROM procurement)")},
          'net_change', ${moneySql("(SELECT SUM(current_cents) - SUM(original_cents) FROM procurement)")},
          'single_cohort', CASE WHEN (SELECT COUNT(DISTINCT cohort_key) FROM procurement) = 1 THEN json('true') ELSE json('false') END,
          'offset_test', CASE
            WHEN (SELECT COUNT(DISTINCT cohort_key) FROM procurement) != 1 THEN 'fail'
            WHEN NOT EXISTS (
              SELECT 1 FROM cohort_summary
              WHERE cohort_key = (SELECT cohort_key FROM procurement LIMIT 1)
                AND increase_count = 1 AND one_dollar_falls >= 1 AND withheld_reason IS NULL
                AND rise_cents = fall_original_cents
            ) THEN 'fail'
            ELSE 'pass'
          END
        )
      END,
      'growth_rankings', json_object(
        'basis', (SELECT value FROM meta WHERE key = 'growth_basis'),
        'counts', json_object(
          'total_increases', (SELECT COUNT(*) FROM growth_ranked_increase),
          'standard_prime_increases', (SELECT COUNT(*) FROM growth_ranked_increase WHERE instrument_class = 'standard_prime'),
          'pool_limit_increases', (SELECT COUNT(*) FROM growth_ranked_increase WHERE instrument_class = 'master_agreement_pool'),
          'child_order_increases', (SELECT COUNT(*) FROM growth_ranked_increase WHERE instrument_class = 'master_agreement_order'),
          'standard_prime_ge_100k_doubled', (SELECT COUNT(*) FROM growth_ranked_increase WHERE instrument_class = 'standard_prime' AND original_cents >= 10000000 AND percent_change >= 100.0),
          'standard_prime_delta_ge_10m', (SELECT COUNT(*) FROM growth_ranked_increase WHERE instrument_class = 'standard_prime' AND delta_cents >= 1000000000)
        ),
        'ranked_increases', json(COALESCE((
          SELECT json_group_array(json_object(
            'prime_contract_id', prime,
            'contract_version', version,
            'agency', agency,
            'vendor_label', vendor,
            'award_method', award_method,
            'document_code', document_code,
            'instrument_class', instrument_class,
            'original_amount_band', original_amount_band,
            'registration_date', registration_date,
            'registration_age_months', registration_age_months,
            'registration_age_band', registration_age_band,
            'original_cents', original_cents,
            'current_cents', current_cents,
            'delta_cents', delta_cents,
            'original_amount', ${moneySql("original_cents")},
            'current_amount', ${moneySql("current_cents")},
            'delta_amount', ${moneySql("delta_cents")},
            'percent_change', percent_change,
            'peer_group_size', peer_group_size,
            'peer_increase_count', peer_increase_count,
            'rank_in_peer_group', rank_in_peer_group
          ))
          FROM (
            SELECT * FROM growth_ranked_increase
            ORDER BY
              CASE instrument_class
                WHEN 'standard_prime' THEN 1
                WHEN 'master_agreement_order' THEN 2
                ELSE 3
              END,
              delta_cents DESC,
              percent_change DESC,
              prime ASC,
              version ASC
          )
        ), json('[]')))
      )
    ) AS report
  `).get().report;

  const header = [
    "record_type", "release_id", "cohort_key", "prime_contract_id", "contract_version",
    "agency", "vendor_label", "award_method", "start_date", "registration_date", "end_date",
    "movement", "original_amount", "current_amount", "delta_amount", "paid_amount", "paid_state",
    "passport_announced_amount", "notice_announced_amount", "passport_match", "notice_match",
    "exclusion_reason", "net_withheld_reason", "source_file", "source_line", "count_in_net",
  ].join(",");
  const csvBody = sqlite.prepare(`
    SELECT group_concat(line, char(10) ORDER BY sort_key) AS csv
    FROM (
      SELECT
        printf('%s|%s|%s|%010d', 'm', cohort_key, prime, line_no) AS sort_key,
        ${csvCell("'member'")} || ',' ||
        ${csvCell("(SELECT value FROM meta WHERE key = 'release_id')")} || ',' ||
        ${csvCell("cohort_key")} || ',' ||
        ${csvCell("prime")} || ',' ||
        ${csvCell("version")} || ',' ||
        ${csvCell("agency")} || ',' ||
        ${csvCell("vendor")} || ',' ||
        ${csvCell("award_method")} || ',' ||
        ${csvCell("start_date")} || ',' ||
        ${csvCell("registration_date")} || ',' ||
        ${csvCell("end_date")} || ',' ||
        ${csvCell("movement")} || ',' ||
        ${moneySql("original_cents")} || ',' ||
        ${moneySql("current_cents")} || ',' ||
        ${moneySql("delta_cents")} || ',' ||
        CASE WHEN paid_state = 'observed' THEN ${moneySql("paid_cents")} ELSE '' END || ',' ||
        ${csvCell("paid_state")} || ',' ||
        CASE WHEN passport_announced_cents IS NULL THEN '' ELSE ${moneySql("passport_announced_cents")} END || ',' ||
        CASE WHEN notice_announced_cents IS NULL THEN '' ELSE ${moneySql("notice_announced_cents")} END || ',' ||
        ${csvCell("passport_match")} || ',' ||
        ${csvCell("notice_match")} || ',' ||
        '' || ',' ||
        ${csvCell("COALESCE((SELECT withheld_reason FROM cohort_summary WHERE cohort_summary.cohort_key = cohort_member.cohort_key), '')")} || ',' ||
        ${csvCell("source_file")} || ',' ||
        line_no || ',' ||
        '1' AS line
      FROM cohort_member
      UNION ALL
      SELECT
        printf('%s|%s|%s|%010d', 'x', prime, version, line_no) AS sort_key,
        ${csvCell("'exclusion'")} || ',' ||
        ${csvCell("(SELECT value FROM meta WHERE key = 'release_id')")} || ',' ||
        '' || ',' ||
        ${csvCell("prime")} || ',' ||
        ${csvCell("version")} || ',' ||
        '' || ',' || '' || ',' || '' || ',' || '' || ',' || '' || ',' || '' || ',' ||
        '' || ',' || '' || ',' || '' || ',' || '' || ',' || '' || ',' || '' || ',' ||
        '' || ',' || '' || ',' || '' || ',' || '' || ',' ||
        ${csvCell("reason")} || ',' ||
        '' || ',' ||
        ${csvCell("source_file")} || ',' ||
        line_no || ',' ||
        '0' AS line
      FROM loose_exclusion
    )
  `).get().csv;
  const csv = `${header}\n${csvBody || ""}\n`;
  return { report, csv };
}

function assertManifest(manifest) {
  if (!manifest || manifest.schema !== RELATED_CONTRACT_VALUES_RELEASE_SCHEMA) {
    refusal("input_mismatch", "The release manifest schema does not match.");
  }
  if (!emptyToNull(manifest.release_id) || !/^[A-Za-z0-9._-]+$/.test(manifest.release_id)) {
    refusal("input_mismatch", "The release id is missing or not a stable file token.");
  }
  if (!utcDay(manifest.as_of)) refusal("input_mismatch", "The release as-of date is missing or invalid.");
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    refusal("input_mismatch", "The release manifest has no files.");
  }
}

function ingestManifestFiles(sqlite, inputDir, manifest) {
  const seen = new Set();
  let sawContracts = false;
  for (let index = 0; index < manifest.files.length; index += 1) {
    const file = manifest.files[index];
    const role = text(file?.role);
    const filePath = text(file?.path);
    if (!["contracts", "passport", "notices"].includes(role)) {
      refusal("input_mismatch", "The release manifest names an unsupported file role.");
    }
    if (seen.has(role)) refusal("input_mismatch", "The release manifest repeats a file role.");
    seen.add(role);
    if (filePath.toLowerCase().endsWith(".csv")) {
      refusal("comparison_csv_refused", "Comparison CSV files are not inputs.");
    }
    if (!filePath) refusal("input_mismatch", "A release file path is missing.");
    const absolute = inputDir ? assertInside(inputDir, join(inputDir, filePath)) : null;
    const bytes = absolute ? readFileSync(absolute) : null;
    if (bytes && text(file.sha256) && createHash("sha256").update(bytes).digest("hex") !== text(file.sha256)) {
      refusal("input_mismatch", "A release file digest does not match the manifest.");
    }
    if (bytes && text(file.sha256) === "") refusal("input_mismatch", "A release file digest is missing.");
    const payload = bytes ? bytes.toString("utf8") : "";
    sqlite.prepare("INSERT INTO source_file (role, path, sha256, declared_rows) VALUES (?, ?, ?, ?)").run(
      role,
      filePath,
      text(file.sha256) || null,
      file.row_count == null ? null : Number(file.row_count),
    );
    const count = ingestRecords(sqlite, recordsFromText(payload), filePath, role, manifest.release_id);
    if (file.row_count != null && Number(file.row_count) !== count) {
      refusal("input_mismatch", "A release file row count does not match the manifest.");
    }
    if (role === "contracts") sawContracts = true;
  }
  if (!sawContracts) refusal("input_mismatch", "The release is missing contract rows.");
}

/**
 * Read one already-loaded release object. Used by the directory command and by tests.
 * files.contracts / passport / notices are UTF-8 JSONL or JSON arrays.
 */
export function readRelatedContractValues(release, filters = {}) {
  const started = performance.now();
  assertManifest(release);
  const sqlite = openDatabase();
  try {
    attachMeta(sqlite, release, filters);
    storeFilters(sqlite, filters);
    const files = release.files || [];
    const payloads = release.payloads || {};
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      const role = text(file.role);
      const filePath = text(file.path);
      if (filePath.toLowerCase().endsWith(".csv")) {
        refusal("comparison_csv_refused", "Comparison CSV files are not inputs.");
      }
      if (!Object.prototype.hasOwnProperty.call(payloads, role)) {
        refusal("input_mismatch", "A listed release file was not loaded.");
      }
      sqlite.prepare("INSERT INTO source_file (role, path, sha256, declared_rows) VALUES (?, ?, ?, ?)").run(
        role,
        filePath,
        text(file.sha256) || null,
        file.row_count == null ? null : Number(file.row_count),
      );
      const digest = createHash("sha256").update(String(payloads[role])).digest("hex");
      if (text(file.sha256) && digest !== text(file.sha256)) {
        refusal("input_mismatch", "A release file digest does not match the manifest.");
      }
      ingestRecords(sqlite, recordsFromText(payloads[role]), filePath, role, release.release_id);
    }
    if (!files.some((file) => file.role === "contracts")) {
      refusal("input_mismatch", "The release is missing contract rows.");
    }
    const outputs = buildOutputs(sqlite);
    const durationMs = performance.now() - started;
    const receipt = {
      schema: RELATED_CONTRACT_VALUES_RECEIPT_SCHEMA,
      reader: RELATED_CONTRACT_VALUES_READER,
      release_id: release.release_id,
      as_of: release.as_of,
      report_sha256: createHash("sha256").update(outputs.report).digest("hex"),
      duration_ms: durationMs,
      files: files.map((file) => ({
        role: file.role,
        path: file.path,
        sha256: text(file.sha256) || null,
      })),
    };
    return { reportText: `${outputs.report}\n`, csvText: outputs.csv, report: JSON.parse(outputs.report), receipt };
  } finally {
    sqlite.close();
  }
}

export function loadReleaseDirectory(inputDir, filters = {}) {
  const started = performance.now();
  const root = resolve(inputDir);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
  } catch {
    refusal("input_mismatch", "The release manifest could not be read.");
  }
  assertManifest(manifest);
  const sqlite = openDatabase();
  try {
    attachMeta(sqlite, manifest, filters);
    storeFilters(sqlite, filters);
    ingestManifestFiles(sqlite, root, manifest);
    const outputs = buildOutputs(sqlite);
    const receipt = {
      schema: RELATED_CONTRACT_VALUES_RECEIPT_SCHEMA,
      reader: RELATED_CONTRACT_VALUES_READER,
      release_id: manifest.release_id,
      as_of: manifest.as_of,
      report_sha256: createHash("sha256").update(outputs.report).digest("hex"),
      duration_ms: performance.now() - started,
      files: manifest.files.map((file) => ({
        role: file.role,
        path: file.path,
        sha256: text(file.sha256) || null,
      })),
    };
    return { reportText: `${outputs.report}\n`, csvText: outputs.csv, report: JSON.parse(outputs.report), receipt };
  } finally {
    sqlite.close();
  }
}

export function publishRelatedContractValues(outputDir, result) {
  const root = resolve(outputDir);
  mkdirSync(join(root, "receipts"), { recursive: true });
  const reportPath = join(root, "related_contract_values.json");
  const csvPath = join(root, "related_contract_values.csv");
  const receiptPath = join(root, "receipts", `${result.receipt.release_id}.json`);
  const receiptText = `${JSON.stringify(result.receipt)}\n`;
  writeFileSync(`${reportPath}.tmp`, result.reportText);
  writeFileSync(`${csvPath}.tmp`, result.csvText);
  writeFileSync(`${receiptPath}.tmp`, receiptText);
  renameSync(`${reportPath}.tmp`, reportPath);
  renameSync(`${csvPath}.tmp`, csvPath);
  renameSync(`${receiptPath}.tmp`, receiptPath);
  return { reportPath, csvPath, receiptPath };
}

export const RELATED_CONTRACT_VALUES_HELP = `Compare registered values across related contracts in one local release.

node tools/related_contract_values.mjs --input ./release --output ./reports

The input directory holds manifest.json and the versioned files it names.
Contract, PASSPort and notice files are JSON lines or a JSON array.
CSV files are never read. A digest or row-count mismatch refuses the run
and leaves any existing export in place. Receipts are kept per release id.

Scope filters are exact labels, not a vendor merge:
  --agency TEXT
  --vendor TEXT
  --award-method TEXT
  --start YYYY-MM-DD
  --registration-date YYYY-MM-DD
  --prime ID            repeat for an explicit procurement-wide set

Outputs:
  related_contract_values.json
  related_contract_values.csv
  receipts/<release-id>.json

A cohort needs a complete identical agency, vendor label, award method,
start date and registration date. Amounts are cents. Unavailable is null,
not zero. One-dollar offsets compare one rise with the original registered
amounts of siblings now registered at 1.00. That comparison is not a
finding about transfer, service loss, or fraud.
`;

function takeFlag(argv, index, name) {
  const value = argv[index + 1];
  if (value == null || value.startsWith("--")) refusal("usage", `${name} needs a value.`);
  return value;
}

export function parseRelatedContractValuesArgs(argv) {
  const parsed = {
    help: false,
    input: null,
    output: null,
    agency: null,
    vendor: null,
    awardMethod: null,
    startDate: null,
    registrationDate: null,
    primesText: "",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--help" || token === "-h") parsed.help = true;
    else if (token === "--input") {
      parsed.input = takeFlag(argv, index, "--input");
      index += 1;
    } else if (token === "--output") {
      parsed.output = takeFlag(argv, index, "--output");
      index += 1;
    } else if (token === "--agency") {
      parsed.agency = takeFlag(argv, index, "--agency");
      index += 1;
    } else if (token === "--vendor") {
      parsed.vendor = takeFlag(argv, index, "--vendor");
      index += 1;
    } else if (token === "--award-method") {
      parsed.awardMethod = takeFlag(argv, index, "--award-method");
      index += 1;
    } else if (token === "--start") {
      parsed.startDate = takeFlag(argv, index, "--start");
      index += 1;
    } else if (token === "--registration-date") {
      parsed.registrationDate = takeFlag(argv, index, "--registration-date");
      index += 1;
    } else if (token === "--prime") {
      const prime = takeFlag(argv, index, "--prime");
      parsed.primesText = parsed.primesText ? `${parsed.primesText}\n${prime}` : prime;
      index += 1;
    } else {
      refusal("usage", `Unknown argument ${token}.`);
    }
  }
  return parsed;
}

export function runRelatedContractValuesCli(argv, io = {}) {
  const stdout = io.stdout || ((line) => console.log(line));
  const stderr = io.stderr || ((line) => console.error(line));
  try {
    const parsed = parseRelatedContractValuesArgs(argv);
    if (parsed.help) {
      stdout(RELATED_CONTRACT_VALUES_HELP);
      return 0;
    }
    if (!parsed.input || !parsed.output) {
      stderr("Both --input and --output are required.");
      return 2;
    }
    const filters = {
      agency: parsed.agency,
      vendor: parsed.vendor,
      awardMethod: parsed.awardMethod,
      startDate: parsed.startDate,
      registrationDate: parsed.registrationDate,
      primes: parsed.primesText ? parsed.primesText.split("\n") : [],
    };
    const result = loadReleaseDirectory(parsed.input, filters);
    publishRelatedContractValues(parsed.output, result);
    return 0;
  } catch (error) {
    if (error instanceof RelatedContractValuesRefusal) {
      stderr(error.message);
      return error.code === "usage" ? 2 : 1;
    }
    stderr(error instanceof Error ? error.message : "The related-contract reader failed.");
    return 1;
  }
}

export { centsToAmount };
