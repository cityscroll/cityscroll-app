// Dated comparison of emergency prime contracts with earlier competitive primes
// whose service terms intersect. Scope evidence stays separate from the term
// overlap: a shared calendar does not establish that the work is the same.
//
// Relational work runs in SQL on a caller-supplied SQLite database (the
// node:sqlite DatabaseSync interface). This module holds the scalar rules,
// the statements, and a versioned reader. It performs no I/O.

export const EMERGENCY_CONTRACT_COVERAGE_SCHEMA = "cityscroll.emergency-award-term-comparison.v1";
export const EMERGENCY_CONTRACT_COVERAGE_RECEIPT_SCHEMA = "cityscroll.emergency-award-term-comparison-receipt.v1";
export const EMERGENCY_CONTRACT_COVERAGE_HISTORY_SCHEMA = "cityscroll.emergency-award-term-comparison-history.v1";

export const CONTRACTS_INPUT_SCHEMA = "cityscroll.checkbook_normalized_contracts.v1";
export const NOTICES_INPUT_SCHEMA = "cityscroll.procurement_notices.v1";
export const SCOPE_INPUT_SCHEMA = "cityscroll.contract_scope_catalog.v1";
export const PASSPORT_INPUT_SCHEMA = "cityscroll.passport_contract_ids.v1";

export const AMOUNT_TOLERANCE_CENTS = 50;

export const OPERATIONAL_EVIDENCE = Object.freeze(["unit", "shift", "zone", "rate", "dispatch"]);
export const NOT_ESTABLISHED = Object.freeze(["spare_capacity", "duplicate_billing", "improper_urgency"]);

const FORMULA_LEAD = /^[\s]*[=+\-@]|^[\t\r]/;

export class EmergencyCoverageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "EmergencyCoverageError";
    this.code = code;
  }
}

function textOrNull(value) {
  if (value == null) return null;
  const text = String(value).trim();
  return text ? text : null;
}

/** Uppercase alphanumeric contract or PIN key. Empty values do not join. */
export function exactIdKey(value) {
  const text = textOrNull(value);
  if (!text) return null;
  const key = text.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return key || null;
}

/**
 * Full contract PIN key. Short codes and anything that is not a single
 * alphanumeric token of at least ten characters are not keys. Prefix and
 * suffix stripping are intentionally not applied.
 */
export function exactPinKey(value) {
  const text = textOrNull(value);
  if (!text || !/^[0-9A-Za-z]{10,}$/.test(text)) return null;
  return text.toUpperCase();
}

/** Strict YYYY-MM-DD, or null. */
export function parseIsoDate(value) {
  const text = textOrNull(value);
  if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const [year, month, day] = text.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return text;
}

/** Decimal dollars to integer cents. Missing is null, never zero. More than two fractional digits is refused. */
export function decimalCents(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const rounded = Math.round(value * 100);
    if (Math.abs(value * 100 - rounded) > 1e-6) return null;
    if (!Number.isSafeInteger(rounded)) return null;
    return rounded;
  }
  const text = String(value).trim().replaceAll(",", "").replace(/^\$/, "");
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) return null;
  if ((match[3] || "").length > 2) return null;
  const cents = Number(match[1] + match[2]) * 100 + Number((match[3] || "").padEnd(2, "0"));
  if (!Number.isSafeInteger(cents)) return null;
  return cents;
}

/** One CSV cell. A leading character a spreadsheet could treat as a formula is quoted with an apostrophe. */
export function csvCell(value) {
  if (value == null) return "";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  const text = String(value);
  const safe = FORMULA_LEAD.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

const SCHEMA_SQL = `
DROP TABLE IF EXISTS meta;
DROP TABLE IF EXISTS contract;
DROP TABLE IF EXISTS notice;
DROP TABLE IF EXISTS passport_row;
DROP TABLE IF EXISTS agency_name;
DROP TABLE IF EXISTS method_label;
DROP TABLE IF EXISTS scope_class;
DROP TABLE IF EXISTS scope_exclude;
DROP TABLE IF EXISTS scope_assignment;
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
CREATE TABLE contract (
  row_index INTEGER PRIMARY KEY,
  contract_id TEXT,
  id_key TEXT,
  pin TEXT,
  pin_key TEXT,
  pin_status TEXT,
  agency TEXT,
  vendor TEXT,
  award_method TEXT,
  method_class TEXT,
  is_prime INTEGER,
  start_basis TEXT,
  start_iso TEXT,
  end_iso TEXT,
  registered_iso TEXT,
  current_cents INTEGER,
  spent_cents INTEGER,
  purpose TEXT,
  agency_id TEXT
);
CREATE TABLE notice (
  row_index INTEGER PRIMARY KEY,
  request_id TEXT,
  pin TEXT,
  pin_key TEXT,
  agency TEXT,
  amount_cents INTEGER,
  notice_url TEXT,
  publication_date TEXT
);
CREATE TABLE passport_row (
  row_index INTEGER PRIMARY KEY,
  contract_id TEXT,
  id_key TEXT,
  epin TEXT,
  pin_key TEXT
);
CREATE TABLE agency_name (name_key TEXT PRIMARY KEY, agency_id TEXT) WITHOUT ROWID;
CREATE TABLE method_label (label_key TEXT PRIMARY KEY, kind TEXT) WITHOUT ROWID;
CREATE TABLE scope_class (
  class_id TEXT PRIMARY KEY,
  label TEXT,
  citation_source TEXT,
  citation_locator TEXT,
  citation_dated TEXT
) WITHOUT ROWID;
CREATE TABLE scope_exclude (
  class_id TEXT,
  excluded_from TEXT,
  PRIMARY KEY (class_id, excluded_from)
) WITHOUT ROWID;
CREATE TABLE scope_assignment (
  row_index INTEGER PRIMARY KEY,
  id_key TEXT,
  class_id TEXT,
  status TEXT,
  cited_on TEXT,
  source TEXT,
  locator TEXT
);
`;

const LOAD_META_SQL = `
INSERT INTO meta (key, value) VALUES
  ('contracts_schema', CAST(json_extract(:contracts, '$.schema') AS TEXT)),
  ('notices_schema', CAST(json_extract(:notices, '$.schema') AS TEXT)),
  ('scope_schema', CAST(json_extract(:catalog, '$.schema') AS TEXT)),
  ('passport_schema', CASE WHEN :has_passport THEN CAST(json_extract(:passport, '$.schema') AS TEXT) ELSE NULL END),
  ('contracts_observed', CAST(json_extract(:contracts, '$.observed_at') AS TEXT)),
  ('notices_observed', CAST(json_extract(:notices, '$.observed_at') AS TEXT)),
  ('scope_observed', CAST(json_extract(:catalog, '$.observed_at') AS TEXT)),
  ('passport_observed', CASE WHEN :has_passport THEN CAST(json_extract(:passport, '$.observed_at') AS TEXT) ELSE NULL END),
  ('contracts_system', CAST(json_extract(:contracts, '$.source_system') AS TEXT)),
  ('notices_system', CAST(json_extract(:notices, '$.source_system') AS TEXT)),
  ('passport_system', CASE WHEN :has_passport THEN CAST(json_extract(:passport, '$.source_system') AS TEXT) ELSE NULL END);
`;

const LOAD_AGENCY_SQL = `
INSERT INTO agency_name (name_key, agency_id)
SELECT ecc_name_key(name.value), CAST(json_extract(label.value, '$.id') AS TEXT)
FROM json_each(:catalog, '$.agency_labels') AS label
JOIN json_each(label.value, '$.names') AS name
WHERE ecc_name_key(name.value) IS NOT NULL
  AND CAST(json_extract(label.value, '$.id') AS TEXT) IS NOT NULL;
`;

const LOAD_METHOD_SQL = `
INSERT INTO method_label (label_key, kind)
SELECT ecc_name_key(value), 'emergency'
FROM json_each(:catalog, '$.method_labels.emergency')
WHERE ecc_name_key(value) IS NOT NULL
UNION ALL
SELECT ecc_name_key(value), 'competitive'
FROM json_each(:catalog, '$.method_labels.competitive')
WHERE ecc_name_key(value) IS NOT NULL;
`;

const LOAD_CLASS_SQL = `
INSERT INTO scope_class (class_id, label, citation_source, citation_locator, citation_dated)
SELECT CAST(json_extract(value, '$.id') AS TEXT),
  CAST(json_extract(value, '$.label') AS TEXT),
  CAST(json_extract(value, '$.citation.source') AS TEXT),
  CAST(json_extract(value, '$.citation.locator') AS TEXT),
  ecc_iso(json_extract(value, '$.citation.dated'))
FROM json_each(:catalog, '$.classes')
WHERE CAST(json_extract(value, '$.id') AS TEXT) IS NOT NULL;
`;

const LOAD_EXCLUDE_SQL = `
INSERT INTO scope_exclude (class_id, excluded_from)
SELECT CAST(json_extract(class.value, '$.id') AS TEXT), CAST(excluded.value AS TEXT)
FROM json_each(:catalog, '$.classes') AS class
JOIN json_each(class.value, '$.exclude_from') AS excluded
WHERE CAST(json_extract(class.value, '$.id') AS TEXT) IS NOT NULL
  AND CAST(excluded.value AS TEXT) IS NOT NULL;
`;

const LOAD_ASSIGNMENT_SQL = `
INSERT INTO scope_assignment (row_index, id_key, class_id, status, cited_on, source, locator)
SELECT key,
  ecc_id_key(json_extract(value, '$.contract_id')),
  CAST(json_extract(value, '$.class_id') AS TEXT),
  lower(trim(CAST(json_extract(value, '$.status') AS TEXT))),
  ecc_iso(json_extract(value, '$.cited_on')),
  CAST(json_extract(value, '$.source') AS TEXT),
  CAST(json_extract(value, '$.locator') AS TEXT)
FROM json_each(:catalog, '$.assignments');
`;

const LOAD_CONTRACT_SQL = `
INSERT INTO contract (
  row_index, contract_id, id_key, pin, pin_key, pin_status, agency, vendor, award_method,
  method_class, is_prime, start_basis, start_iso, end_iso, registered_iso, current_cents, spent_cents, purpose, agency_id
)
SELECT key,
  coalesce(CAST(json_extract(value, '$.prime_contract_id') AS TEXT), CAST(json_extract(value, '$.contract_id') AS TEXT)),
  ecc_id_key(coalesce(json_extract(value, '$.prime_contract_id'), json_extract(value, '$.contract_id'))),
  CAST(json_extract(value, '$.pin') AS TEXT),
  ecc_pin_key(json_extract(value, '$.pin')),
  coalesce(CAST(json_extract(value, '$.exact_key_status.pin') AS TEXT), CASE WHEN ecc_pin_key(json_extract(value, '$.pin')) IS NULL THEN 'missing' ELSE 'exact' END),
  CAST(json_extract(value, '$.agency') AS TEXT),
  CAST(json_extract(value, '$.prime_vendor') AS TEXT),
  CAST(json_extract(value, '$.award_method') AS TEXT),
  (SELECT kind FROM method_label WHERE label_key = ecc_name_key(json_extract(value, '$.award_method'))),
  CASE
    WHEN json_type(value, '$.slice_counts.prime') IN ('integer', 'real') AND CAST(json_extract(value, '$.slice_counts.prime') AS INTEGER) = 0 THEN 0
    ELSE 1
  END,
  lower(trim(coalesce(CAST(json_extract(value, '$.start_date_basis') AS TEXT), 'service'))),
  CASE
    WHEN lower(trim(coalesce(CAST(json_extract(value, '$.start_date_basis') AS TEXT), ''))) = 'publication' THEN NULL
    ELSE ecc_iso(coalesce(json_extract(value, '$.start_date'), json_extract(value, '$.start')))
  END,
  ecc_iso(coalesce(json_extract(value, '$.end_date'), json_extract(value, '$.end'))),
  ecc_iso(coalesce(json_extract(value, '$.registration_date'), json_extract(value, '$.registered'))),
  CASE WHEN json_type(value, '$.current') IS NULL THEN NULL ELSE ecc_cents(json_extract(value, '$.current')) END,
  CASE WHEN json_type(value, '$.spent') IS NULL THEN NULL ELSE ecc_cents(json_extract(value, '$.spent')) END,
  CAST(json_extract(value, '$.purpose') AS TEXT),
  NULL
FROM json_each(:contracts, '$.rows');
`;

const RESOLVE_AGENCY_SQL = `
UPDATE contract
SET agency_id = coalesce((SELECT agency_id FROM agency_name WHERE name_key = ecc_name_key(contract.agency)), ecc_name_key(contract.agency));
`;

const LOAD_NOTICE_SQL = `
INSERT INTO notice (row_index, request_id, pin, pin_key, agency, amount_cents, notice_url, publication_date)
SELECT key,
  CAST(json_extract(value, '$.request_id') AS TEXT),
  CAST(json_extract(value, '$.pin') AS TEXT),
  ecc_pin_key(json_extract(value, '$.pin')),
  CAST(json_extract(value, '$.agency_name') AS TEXT),
  CASE WHEN json_type(value, '$.contract_amount') IS NULL THEN NULL ELSE ecc_cents(json_extract(value, '$.contract_amount')) END,
  CAST(json_extract(value, '$.notice_url') AS TEXT),
  ecc_iso(coalesce(json_extract(value, '$.publication_date'), json_extract(value, '$.start_date')))
FROM json_each(:notices, '$.rows');
`;

const LOAD_PASSPORT_SQL = `
INSERT INTO passport_row (row_index, contract_id, id_key, epin, pin_key)
SELECT key,
  CAST(json_extract(value, '$.contract_id') AS TEXT),
  ecc_id_key(json_extract(value, '$.contract_id')),
  CAST(json_extract(value, '$.epin') AS TEXT),
  ecc_pin_key(json_extract(value, '$.epin'))
FROM json_each(:passport, '$.rows')
WHERE :has_passport;
`;

const INDEX_SQL = `
CREATE INDEX contract_agency ON contract (agency_id, method_class);
CREATE INDEX contract_pin ON contract (pin_key);
CREATE INDEX contract_id ON contract (id_key);
CREATE INDEX notice_pin ON notice (pin_key);
CREATE INDEX passport_id ON passport_row (id_key);
CREATE INDEX passport_pin ON passport_row (pin_key);
CREATE INDEX assignment_id ON scope_assignment (id_key);
`;

const money = (column) => `CASE WHEN ${column} IS NULL THEN NULL ELSE printf('%d.%02d', ${column} / 100, abs(${column} % 100)) END`;

const REPORT_SQL = `
WITH pin_contract AS (
  SELECT pin_key, count(*) AS n FROM contract WHERE pin_key IS NOT NULL GROUP BY pin_key
),
pin_notice AS (
  SELECT pin_key, count(*) AS n FROM notice WHERE pin_key IS NOT NULL GROUP BY pin_key
),
pin_passport AS (
  SELECT pin_key, count(*) AS n FROM passport_row WHERE pin_key IS NOT NULL GROUP BY pin_key
),
id_passport AS (
  SELECT id_key, count(*) AS n, min(contract_id) AS contract_id, min(row_index) AS row_index
  FROM passport_row WHERE id_key IS NOT NULL GROUP BY id_key
),
assignment AS (
  SELECT a.id_key, a.class_id, a.status, a.cited_on, a.source, a.locator, a.row_index,
    c.citation_dated, c.citation_source, c.citation_locator, c.label,
    CASE
      WHEN a.status = 'verified' AND a.cited_on IS NOT NULL AND c.citation_dated IS NOT NULL
        AND a.source IS NOT NULL AND c.citation_source IS NOT NULL THEN 'verified'
      WHEN a.cited_on IS NULL OR c.citation_dated IS NULL THEN 'undated'
      ELSE 'unverified'
    END AS scope_status
  FROM scope_assignment a
  JOIN scope_class c ON c.class_id = a.class_id
),
verified AS (
  SELECT id_key, class_id, label, source, locator, cited_on, citation_source, citation_locator, row_index
  FROM assignment WHERE scope_status = 'verified'
),
notice_match AS (
  SELECT c.row_index AS contract_row,
    n.request_id, n.notice_url, n.row_index AS notice_row, n.publication_date,
    CASE
      WHEN c.pin_key IS NULL OR ifnull(pc.n, 0) <> 1 OR ifnull(pn.n, 0) <> 1 THEN NULL
      WHEN c.agency_id IS NULL OR c.agency_id <> coalesce((SELECT agency_id FROM agency_name WHERE name_key = ecc_name_key(n.agency)), ecc_name_key(n.agency)) THEN NULL
      WHEN c.current_cents IS NULL OR n.amount_cents IS NULL THEN NULL
      WHEN abs(c.current_cents - n.amount_cents) <= ${AMOUNT_TOLERANCE_CENTS} THEN n.request_id
      ELSE NULL
    END AS matched_request_id
  FROM contract c
  LEFT JOIN pin_contract pc ON pc.pin_key = c.pin_key
  LEFT JOIN pin_notice pn ON pn.pin_key = c.pin_key
  LEFT JOIN notice n ON n.pin_key = c.pin_key AND ifnull(pn.n, 0) = 1 AND ifnull(pc.n, 0) = 1
),
notice_one AS (
  SELECT contract_row,
    max(matched_request_id) AS request_id,
    max(CASE WHEN matched_request_id IS NOT NULL THEN notice_url END) AS notice_url,
    max(CASE WHEN matched_request_id IS NOT NULL THEN notice_row END) AS notice_row,
    CASE
      WHEN max(matched_request_id) IS NOT NULL THEN 'matched'
      WHEN max(CASE WHEN pin_key_ambiguous THEN 1 ELSE 0 END) = 1 THEN 'ambiguous_pin'
      ELSE 'unmatched'
    END AS notice_status
  FROM (
    SELECT nm.contract_row, nm.matched_request_id, nm.notice_url, nm.notice_row,
      (c.pin_key IS NOT NULL AND (ifnull(pc.n, 0) <> 1 OR ifnull(pn.n, 0) <> 1)) AS pin_key_ambiguous
    FROM notice_match nm
    JOIN contract c ON c.row_index = nm.contract_row
    LEFT JOIN pin_contract pc ON pc.pin_key = c.pin_key
    LEFT JOIN pin_notice pn ON pn.pin_key = c.pin_key
  )
  GROUP BY contract_row
),
pair AS (
  SELECT e.row_index AS emergency_row, r.row_index AS earlier_row,
    e.contract_id AS emergency_id, r.contract_id AS earlier_id,
    e.id_key AS emergency_key, r.id_key AS earlier_key,
    e.agency_id, e.agency, e.vendor AS emergency_vendor, r.vendor AS earlier_vendor,
    e.pin AS emergency_pin, r.pin AS earlier_pin,
    e.award_method AS emergency_method, r.award_method AS earlier_method,
    e.registered_iso AS emergency_registered, r.registered_iso AS earlier_registered,
    e.start_iso AS emergency_start, e.end_iso AS emergency_end,
    r.start_iso AS earlier_start, r.end_iso AS earlier_end,
    e.current_cents AS emergency_current, e.spent_cents AS emergency_spent,
    r.current_cents AS earlier_current, r.spent_cents AS earlier_spent,
    ev.class_id AS emergency_class, rv.class_id AS earlier_class,
    ev.scope_status AS emergency_scope_status, rv.scope_status AS earlier_scope_status,
    CASE
      WHEN e.start_iso IS NOT NULL AND e.end_iso IS NOT NULL AND r.start_iso IS NOT NULL AND r.end_iso IS NOT NULL
        AND e.start_iso <= r.end_iso AND r.start_iso <= e.end_iso THEN 1
      ELSE 0
    END AS time_overlap,
    CASE
      WHEN e.start_iso IS NOT NULL AND e.end_iso IS NOT NULL AND r.start_iso IS NOT NULL AND r.end_iso IS NOT NULL
        AND e.start_iso <= r.end_iso AND r.start_iso <= e.end_iso
      THEN max(e.start_iso, r.start_iso)
    END AS intersection_start,
    CASE
      WHEN e.start_iso IS NOT NULL AND e.end_iso IS NOT NULL AND r.start_iso IS NOT NULL AND r.end_iso IS NOT NULL
        AND e.start_iso <= r.end_iso AND r.start_iso <= e.end_iso
      THEN min(e.end_iso, r.end_iso)
    END AS intersection_end,
    CASE
      WHEN e.end_iso IS NOT NULL AND r.end_iso IS NOT NULL
      THEN CAST(julianday(e.end_iso) - julianday(r.end_iso) AS INTEGER)
    END AS days_past_earlier_end,
    CASE
      WHEN ev.scope_status = 'verified' AND rv.scope_status = 'verified' AND ev.class_id = rv.class_id THEN 'same_verified_class'
      WHEN ev.scope_status = 'undated' OR rv.scope_status = 'undated' THEN 'undated'
      WHEN ev.scope_status = 'unverified' OR rv.scope_status = 'unverified' THEN 'unverified'
      ELSE 'unknown'
    END AS functional_similarity
  FROM contract e
  JOIN contract r ON r.agency_id = e.agency_id AND r.agency_id IS NOT NULL AND r.row_index <> e.row_index
  LEFT JOIN assignment ev ON ev.id_key = e.id_key
    AND ev.row_index = (SELECT min(a2.row_index) FROM assignment a2 WHERE a2.id_key = e.id_key)
  LEFT JOIN assignment rv ON rv.id_key = r.id_key
    AND rv.row_index = (SELECT min(a2.row_index) FROM assignment a2 WHERE a2.id_key = r.id_key)
  WHERE e.method_class = 'emergency' AND r.method_class = 'competitive'
    AND e.is_prime = 1 AND r.is_prime = 1
    AND r.registered_iso IS NOT NULL AND e.registered_iso IS NOT NULL
    AND r.registered_iso < e.registered_iso
),
reasoned AS (
  SELECT p.*,
    (
      SELECT json_group_array(value) FROM json_each(json_array(
        CASE WHEN e.pin_status = 'ambiguous' OR r.pin_status = 'ambiguous'
          OR (e.pin_key IS NOT NULL AND ifnull(epc.n, 0) <> 1)
          OR (r.pin_key IS NOT NULL AND ifnull(rpc.n, 0) <> 1)
          THEN 'ambiguous_pin' END,
        CASE WHEN e.pin_status <> 'ambiguous' AND r.pin_status <> 'ambiguous'
          AND (e.pin_key IS NULL OR r.pin_key IS NULL) THEN 'missing_pin' END,
        CASE WHEN e.start_basis = 'publication' OR r.start_basis = 'publication' THEN 'publication_date_as_service_start' END,
        CASE WHEN e.start_iso IS NULL OR e.end_iso IS NULL OR r.start_iso IS NULL OR r.end_iso IS NULL THEN 'missing_service_dates' END,
        CASE WHEN e.start_iso IS NOT NULL AND r.end_iso IS NOT NULL AND r.end_iso < e.start_iso THEN 'ended_before_episode' END,
        CASE WHEN p.time_overlap = 0 AND NOT (e.start_iso IS NOT NULL AND r.end_iso IS NOT NULL AND r.end_iso < e.start_iso)
          AND e.start_iso IS NOT NULL AND e.end_iso IS NOT NULL AND r.start_iso IS NOT NULL AND r.end_iso IS NOT NULL
          THEN 'no_term_intersection' END,
        CASE WHEN p.emergency_scope_status = 'undated' OR p.earlier_scope_status = 'undated' THEN 'undated_scope' END,
        CASE WHEN (p.emergency_scope_status = 'unverified' OR p.earlier_scope_status = 'unverified')
          AND NOT (p.emergency_scope_status = 'undated' OR p.earlier_scope_status = 'undated') THEN 'unverified_scope' END,
        CASE WHEN p.functional_similarity <> 'same_verified_class'
          AND EXISTS (
            SELECT 1 FROM scope_exclude x
            WHERE (x.class_id = p.emergency_class AND x.excluded_from = p.earlier_class)
              OR (x.class_id = p.earlier_class AND x.excluded_from = p.emergency_class)
          ) THEN 'scope_excluded' END,
        CASE WHEN p.functional_similarity = 'unknown' AND p.time_overlap = 1
          AND p.emergency_scope_status IS NULL AND p.earlier_scope_status IS NULL THEN 'unknown_scope' END,
        CASE WHEN p.functional_similarity <> 'same_verified_class' AND p.time_overlap = 1
          AND p.emergency_scope_status IS NOT NULL AND p.earlier_scope_status IS NOT NULL
          AND p.emergency_scope_status <> 'undated' AND p.earlier_scope_status <> 'undated'
          AND p.emergency_scope_status <> 'unverified' AND p.earlier_scope_status <> 'unverified'
          AND NOT EXISTS (
            SELECT 1 FROM scope_exclude x
            WHERE (x.class_id = p.emergency_class AND x.excluded_from = p.earlier_class)
              OR (x.class_id = p.earlier_class AND x.excluded_from = p.emergency_class)
          ) THEN 'different_scope_class' END
      )) WHERE value IS NOT NULL
    ) AS reasons
  FROM pair p
  JOIN contract e ON e.row_index = p.emergency_row
  JOIN contract r ON r.row_index = p.earlier_row
  LEFT JOIN pin_contract epc ON epc.pin_key = e.pin_key
  LEFT JOIN pin_contract rpc ON rpc.pin_key = r.pin_key
),
accepted AS (
  SELECT * FROM reasoned WHERE reasons = '[]' AND time_overlap = 1 AND functional_similarity = 'same_verified_class'
),
rejected AS (
  SELECT * FROM reasoned WHERE NOT (reasons = '[]' AND time_overlap = 1 AND functional_similarity = 'same_verified_class')
),
filters AS (
  SELECT :agency AS agency, :scope_class AS scope_class, :date_from AS date_from, :date_to AS date_to, :contract_ids AS contract_ids
),
accepted_scope AS (
  SELECT a.* FROM accepted a, filters f
  WHERE (f.agency IS NULL OR f.agency = '' OR ecc_name_key(f.agency) IN (ecc_name_key(a.agency), a.agency_id)
      OR ecc_name_key(f.agency) IN (SELECT name_key FROM agency_name WHERE agency_id = a.agency_id))
    AND (f.scope_class IS NULL OR f.scope_class = '' OR f.scope_class = a.emergency_class)
    AND (f.date_from IS NULL OR f.date_from = '' OR a.emergency_end >= f.date_from)
    AND (f.date_to IS NULL OR f.date_to = '' OR a.emergency_start <= f.date_to)
    AND (f.contract_ids IS NULL OR f.contract_ids = '[]' OR EXISTS (
      SELECT 1 FROM json_each(f.contract_ids) ids
      WHERE ecc_id_key(ids.value) IN (a.emergency_key, a.earlier_key)
    ))
),
cohort AS (
  SELECT emergency_class AS scope_class,
    count(*) AS pairs,
    count(DISTINCT emergency_key) AS distinct_emergency_contracts,
    count(DISTINCT earlier_key) AS distinct_earlier_contracts,
    (SELECT ${money("sum(current_cents)")} FROM contract WHERE id_key IN (SELECT earlier_key FROM accepted s WHERE s.emergency_class = accepted.emergency_class)) AS earlier_registered,
    CASE WHEN (SELECT count(*) FROM contract WHERE id_key IN (SELECT earlier_key FROM accepted s WHERE s.emergency_class = accepted.emergency_class) AND current_cents IS NULL) > 0
      THEN CASE WHEN (SELECT count(current_cents) FROM contract WHERE id_key IN (SELECT earlier_key FROM accepted s WHERE s.emergency_class = accepted.emergency_class)) = 0 THEN 'unavailable' ELSE 'partial' END
      ELSE 'measured' END AS earlier_registered_status,
    (SELECT ${money("sum(spent_cents)")} FROM contract WHERE id_key IN (SELECT earlier_key FROM accepted s WHERE s.emergency_class = accepted.emergency_class)) AS earlier_spent,
    CASE WHEN (SELECT count(*) FROM contract WHERE id_key IN (SELECT earlier_key FROM accepted s WHERE s.emergency_class = accepted.emergency_class) AND spent_cents IS NULL) > 0
      THEN CASE WHEN (SELECT count(spent_cents) FROM contract WHERE id_key IN (SELECT earlier_key FROM accepted s WHERE s.emergency_class = accepted.emergency_class)) = 0 THEN 'unavailable' ELSE 'partial' END
      ELSE 'measured' END AS earlier_spent_status,
    (SELECT ${money("sum(current_cents)")} FROM contract WHERE id_key IN (SELECT emergency_key FROM accepted s WHERE s.emergency_class = accepted.emergency_class)) AS emergency_registered,
    (SELECT ${money("sum(spent_cents)")} FROM contract WHERE id_key IN (SELECT emergency_key FROM accepted s WHERE s.emergency_class = accepted.emergency_class)) AS emergency_spent,
    min(days_past_earlier_end) AS days_past_min,
    max(days_past_earlier_end) AS days_past_max
  FROM accepted
  GROUP BY emergency_class
)
SELECT
  (
    SELECT json_object(
      'schema', '${EMERGENCY_CONTRACT_COVERAGE_SCHEMA}',
      'release', json(:release),
      'sources', json_object(
        'contracts', json_object(
          'schema', (SELECT value FROM meta WHERE key = 'contracts_schema'),
          'source_system', (SELECT value FROM meta WHERE key = 'contracts_system'),
          'observed_at', (SELECT value FROM meta WHERE key = 'contracts_observed'),
          'manifest_date', json_extract(:source_dates, '$.contracts'),
          'rows', (SELECT count(*) FROM contract),
          'file', json_extract(:inputs, '$.contracts.path'),
          'sha256', json_extract(:inputs, '$.contracts.sha256')
        ),
        'notices', json_object(
          'schema', (SELECT value FROM meta WHERE key = 'notices_schema'),
          'source_system', (SELECT value FROM meta WHERE key = 'notices_system'),
          'observed_at', (SELECT value FROM meta WHERE key = 'notices_observed'),
          'manifest_date', json_extract(:source_dates, '$.notices'),
          'rows', (SELECT count(*) FROM notice),
          'file', json_extract(:inputs, '$.notices.path'),
          'sha256', json_extract(:inputs, '$.notices.sha256')
        ),
        'scope_catalog', json_object(
          'schema', (SELECT value FROM meta WHERE key = 'scope_schema'),
          'observed_at', (SELECT value FROM meta WHERE key = 'scope_observed'),
          'manifest_date', json_extract(:source_dates, '$.scope_catalog'),
          'rows', (SELECT count(*) FROM scope_assignment),
          'file', json_extract(:inputs, '$.scope_catalog.path'),
          'sha256', json_extract(:inputs, '$.scope_catalog.sha256')
        ),
        'passport', CASE WHEN :has_passport THEN json_object(
          'status', 'measured',
          'schema', (SELECT value FROM meta WHERE key = 'passport_schema'),
          'source_system', (SELECT value FROM meta WHERE key = 'passport_system'),
          'observed_at', (SELECT value FROM meta WHERE key = 'passport_observed'),
          'manifest_date', json_extract(:source_dates, '$.passport'),
          'rows', (SELECT count(*) FROM passport_row),
          'exact_contract_id_matches', (SELECT count(*) FROM contract c JOIN id_passport p ON p.id_key = c.id_key AND p.n = 1),
          'exact_pin_matches', (SELECT count(*) FROM contract c JOIN pin_passport p ON p.pin_key = c.pin_key AND p.n = 1
            JOIN pin_contract pc ON pc.pin_key = c.pin_key AND pc.n = 1),
          'file', json_extract(:inputs, '$.passport.path'),
          'sha256', json_extract(:inputs, '$.passport.sha256')
        ) ELSE json_object('status', 'unavailable', 'exact_contract_id_matches', NULL, 'exact_pin_matches', NULL) END
      ),
      'method', json_object(
        'intersection', 'inclusive civil-date overlap of prime service terms',
        'registration', 'competitive registration date is strictly before the emergency registration date',
        'notice_match', 'unique full PIN on the contract and on the notice, same resolved agency, registered amount within 50 cents',
        'pin_match', 'exact full PIN; prefix and suffix keys are not used',
        'passport', 'exact contract ID, and separately exact full PIN, each only when unique',
        'functional_similarity', 'same verified source-cited scope class; otherwise unknown',
        'amount_counting', 'each contract id is summed once, however many pairs it appears in',
        'amount_tolerance_cents', ${AMOUNT_TOLERANCE_CENTS},
        'comparison_csv_inputs', 'refused'
      ),
      'limits', json_object(
        'not_established', json('["spare_capacity","duplicate_billing","improper_urgency"]'),
        'operational_evidence_unavailable', json('["unit","shift","zone","rate","dispatch"]')
      ),
      'coverage', json_object(
        'status', 'measured',
        'contracts', (SELECT count(*) FROM contract),
        'prime_contracts', (SELECT count(*) FROM contract WHERE is_prime = 1),
        'emergency_primes', (SELECT count(*) FROM contract WHERE is_prime = 1 AND method_class = 'emergency'),
        'competitive_primes', (SELECT count(*) FROM contract WHERE is_prime = 1 AND method_class = 'competitive'),
        'intersection_pairs', (SELECT count(*) FROM accepted),
        'distinct_emergency_contracts', (SELECT count(DISTINCT emergency_key) FROM accepted),
        'distinct_earlier_contracts', (SELECT count(DISTINCT earlier_key) FROM accepted),
        'rejected_candidates', (SELECT count(*) FROM rejected)
      ),
      'cohorts', json(coalesce((SELECT json_group_array(json_object(
        'scope_class', scope_class,
        'intersection_pairs', pairs,
        'distinct_emergency_contracts', distinct_emergency_contracts,
        'distinct_earlier_contracts', distinct_earlier_contracts,
        'earlier_registered', earlier_registered,
        'earlier_registered_status', earlier_registered_status,
        'earlier_spent', earlier_spent,
        'earlier_spent_status', earlier_spent_status,
        'emergency_registered', emergency_registered,
        'emergency_spent', emergency_spent,
        'days_past_earlier_end', json_object('min', days_past_min, 'max', days_past_max, 'status', 'measured'),
        'functional_similarity', 'same_verified_class',
        'time_overlap', 'inclusive_service_terms'
      ) ORDER BY scope_class) FROM (SELECT * FROM cohort ORDER BY scope_class)), json('[]'))),
      'in_scope', json_object(
        'filters', json_object(
          'agency', :agency,
          'scope_class', :scope_class,
          'from', :date_from,
          'to', :date_to,
          'contract_ids', json(:contract_ids)
        ),
        'intersection_pairs', (SELECT count(*) FROM accepted_scope),
        'distinct_emergency_contracts', (SELECT count(DISTINCT emergency_key) FROM accepted_scope),
        'distinct_earlier_contracts', (SELECT count(DISTINCT earlier_key) FROM accepted_scope),
        'earlier_registered', (SELECT ${money("sum(current_cents)")} FROM contract WHERE id_key IN (SELECT earlier_key FROM accepted_scope)),
        'earlier_spent', (SELECT ${money("sum(spent_cents)")} FROM contract WHERE id_key IN (SELECT earlier_key FROM accepted_scope)),
        'emergency_registered', (SELECT ${money("sum(current_cents)")} FROM contract WHERE id_key IN (SELECT emergency_key FROM accepted_scope)),
        'emergency_spent', (SELECT ${money("sum(spent_cents)")} FROM contract WHERE id_key IN (SELECT emergency_key FROM accepted_scope))
      ),
      'intersections', json(coalesce((SELECT json_group_array(json(body) ORDER BY emergency_id, earlier_id) FROM (
        SELECT a.emergency_id, a.earlier_id, json_object(
          'record_type', 'intersection',
          'emergency_contract_id', a.emergency_id,
          'earlier_contract_id', a.earlier_id,
          'agency', a.agency,
          'agency_id', a.agency_id,
          'emergency_vendor', a.emergency_vendor,
          'earlier_vendor', a.earlier_vendor,
          'emergency_pin', a.emergency_pin,
          'earlier_pin', a.earlier_pin,
          'emergency_award_method', a.emergency_method,
          'earlier_award_method', a.earlier_method,
          'emergency_registration_date', a.emergency_registered,
          'earlier_registration_date', a.earlier_registered,
          'emergency_service_start', a.emergency_start,
          'emergency_service_end', a.emergency_end,
          'earlier_service_start', a.earlier_start,
          'earlier_service_end', a.earlier_end,
          'intersection_start', a.intersection_start,
          'intersection_end', a.intersection_end,
          'intersection_days', CAST(julianday(a.intersection_end) - julianday(a.intersection_start) AS INTEGER) + 1,
          'days_past_earlier_end', a.days_past_earlier_end,
          'time_overlap', json('true'),
          'functional_similarity', a.functional_similarity,
          'scope_class', a.emergency_class,
          'earlier_registered', ${money("a.earlier_current")},
          'earlier_spent', ${money("a.earlier_spent")},
          'emergency_registered', ${money("a.emergency_current")},
          'emergency_spent', ${money("a.emergency_spent")},
          'emergency_notice_request_id', en.request_id,
          'emergency_notice_url', en.notice_url,
          'earlier_notice_request_id', rn.request_id,
          'earlier_notice_url', rn.notice_url,
          'emergency_passport_exact_contract_id', CASE WHEN ep.n = 1 THEN json('true') ELSE json('false') END,
          'earlier_passport_exact_contract_id', CASE WHEN rp.n = 1 THEN json('true') ELSE json('false') END,
          'emergency_passport_contract_id', CASE WHEN ep.n = 1 THEN ep.contract_id ELSE NULL END,
          'earlier_passport_contract_id', CASE WHEN rp.n = 1 THEN rp.contract_id ELSE NULL END,
          'emergency_passport_exact_pin', CASE WHEN epp.n = 1 AND epc.n = 1 THEN json('true') ELSE json('false') END,
          'earlier_passport_exact_pin', CASE WHEN rpp.n = 1 AND rpc.n = 1 THEN json('true') ELSE json('false') END,
          'release_id', json_extract(:release, '$.id'),
          'emergency_locator', json_object('file', json_extract(:inputs, '$.contracts.path'), 'row', a.emergency_row),
          'earlier_locator', json_object('file', json_extract(:inputs, '$.contracts.path'), 'row', a.earlier_row),
          'emergency_notice_locator', CASE WHEN en.notice_row IS NULL THEN NULL ELSE json_object('file', json_extract(:inputs, '$.notices.path'), 'row', en.notice_row) END,
          'earlier_notice_locator', CASE WHEN rn.notice_row IS NULL THEN NULL ELSE json_object('file', json_extract(:inputs, '$.notices.path'), 'row', rn.notice_row) END,
          'operational_evidence_unavailable', json('["unit","shift","zone","rate","dispatch"]')
        ) AS body
        FROM accepted a
        LEFT JOIN notice_one en ON en.contract_row = a.emergency_row
        LEFT JOIN notice_one rn ON rn.contract_row = a.earlier_row
        LEFT JOIN id_passport ep ON ep.id_key = a.emergency_key
        LEFT JOIN id_passport rp ON rp.id_key = a.earlier_key
        LEFT JOIN contract ec ON ec.row_index = a.emergency_row
        LEFT JOIN contract rc ON rc.row_index = a.earlier_row
        LEFT JOIN pin_passport epp ON epp.pin_key = ec.pin_key
        LEFT JOIN pin_passport rpp ON rpp.pin_key = rc.pin_key
        LEFT JOIN pin_contract epc ON epc.pin_key = ec.pin_key
        LEFT JOIN pin_contract rpc ON rpc.pin_key = rc.pin_key
      )), json('[]'))),
      'rejected_candidates', json(coalesce((SELECT json_group_array(json(body) ORDER BY emergency_id, earlier_id, reasons) FROM (
        SELECT emergency_id, earlier_id, reasons, json_object(
          'record_type', 'rejected_candidate',
          'emergency_contract_id', emergency_id,
          'earlier_contract_id', earlier_id,
          'agency', agency,
          'reasons', json(reasons),
          'time_overlap', CASE WHEN time_overlap = 1 THEN json('true') ELSE json('false') END,
          'functional_similarity', functional_similarity,
          'emergency_scope_class', emergency_class,
          'earlier_scope_class', earlier_class,
          'emergency_service_start', emergency_start,
          'earlier_service_end', earlier_end,
          'release_id', json_extract(:release, '$.id'),
          'emergency_locator', json_object('file', json_extract(:inputs, '$.contracts.path'), 'row', emergency_row),
          'earlier_locator', json_object('file', json_extract(:inputs, '$.contracts.path'), 'row', earlier_row)
        ) AS body
        FROM rejected
      )), json('[]')))
    )
  ) AS body,
  (
    SELECT group_concat(line, char(10)) FROM (
      SELECT line FROM (
      SELECT 0 AS sort_key, '' AS emergency_id, '' AS earlier_id,
        'record_type,scope_class,emergency_contract_id,earlier_contract_id,agency,emergency_vendor,earlier_vendor,intersection_start,intersection_end,intersection_days,days_past_earlier_end,time_overlap,functional_similarity,earlier_registered,earlier_spent,emergency_registered,emergency_spent,earlier_notice_request_id,earlier_notice_url,emergency_notice_request_id,emergency_notice_url,reasons,release_id,earlier_row,emergency_row' AS line
      UNION ALL
      SELECT 1, a.emergency_id, a.earlier_id,
        ecc_csv('intersection') || ',' || ecc_csv(a.emergency_class) || ',' || ecc_csv(a.emergency_id) || ',' || ecc_csv(a.earlier_id) || ',' || ecc_csv(a.agency)
        || ',' || ecc_csv(a.emergency_vendor) || ',' || ecc_csv(a.earlier_vendor)
        || ',' || ecc_csv(a.intersection_start) || ',' || ecc_csv(a.intersection_end)
        || ',' || ecc_csv(CAST(julianday(a.intersection_end) - julianday(a.intersection_start) AS INTEGER) + 1)
        || ',' || ecc_csv(a.days_past_earlier_end) || ',' || ecc_csv('true') || ',' || ecc_csv(a.functional_similarity)
        || ',' || ecc_csv(${money("a.earlier_current")}) || ',' || ecc_csv(${money("a.earlier_spent")})
        || ',' || ecc_csv(${money("a.emergency_current")}) || ',' || ecc_csv(${money("a.emergency_spent")})
        || ',' || ecc_csv(rn.request_id) || ',' || ecc_csv(rn.notice_url)
        || ',' || ecc_csv(en.request_id) || ',' || ecc_csv(en.notice_url)
        || ',' || ecc_csv('') || ',' || ecc_csv(json_extract(:release, '$.id'))
        || ',' || ecc_csv(a.earlier_row) || ',' || ecc_csv(a.emergency_row)
      FROM accepted_scope a
      LEFT JOIN notice_one en ON en.contract_row = a.emergency_row
      LEFT JOIN notice_one rn ON rn.contract_row = a.earlier_row
      UNION ALL
      SELECT 2, emergency_id, earlier_id,
        ecc_csv('rejected_candidate') || ',' || ecc_csv(coalesce(emergency_class, earlier_class)) || ',' || ecc_csv(emergency_id) || ',' || ecc_csv(earlier_id) || ',' || ecc_csv(agency)
        || ',' || ecc_csv(emergency_vendor) || ',' || ecc_csv(earlier_vendor)
        || ',' || ecc_csv(intersection_start) || ',' || ecc_csv(intersection_end)
        || ',' || ecc_csv(CASE WHEN intersection_start IS NULL THEN NULL ELSE CAST(julianday(intersection_end) - julianday(intersection_start) AS INTEGER) + 1 END)
        || ',' || ecc_csv(days_past_earlier_end) || ',' || ecc_csv(CASE WHEN time_overlap = 1 THEN 'true' ELSE 'false' END) || ',' || ecc_csv(functional_similarity)
        || ',' || ecc_csv(${money("earlier_current")}) || ',' || ecc_csv(${money("earlier_spent")})
        || ',' || ecc_csv(${money("emergency_current")}) || ',' || ecc_csv(${money("emergency_spent")})
        || ',' || ecc_csv('') || ',' || ecc_csv('') || ',' || ecc_csv('') || ',' || ecc_csv('')
        || ',' || ecc_csv(reasons) || ',' || ecc_csv(json_extract(:release, '$.id'))
        || ',' || ecc_csv(earlier_row) || ',' || ecc_csv(emergency_row)
      FROM rejected
      )
      ORDER BY sort_key, emergency_id, earlier_id
    )
  ) AS csv
`;

function requireArray(database, document, path, label) {
  const row = database.prepare("SELECT json_valid(:document) AS ok, json_type(:document, :path) AS kind").get({ document, path });
  if (!row.ok) throw new EmergencyCoverageError("input_invalid", `${label} is not valid JSON.`);
  if (row.kind !== "array") {
    throw new EmergencyCoverageError("input_incomplete", `${label} has no ${path} array; the comparison is unavailable, not zero.`);
  }
}

function requireSchema(database, actual, expected, label) {
  if (actual !== expected) {
    throw new EmergencyCoverageError("input_incomplete", `${label} schema is ${actual || "missing"}; ${expected} is required.`);
  }
}

/**
 * Compare emergency primes with earlier competitive primes in one local release.
 * The contract document is the normalized prime record (one row per contract id,
 * with prime vendor, award method, PIN, registration date, and service term).
 *
 * @param {object} input
 * @param {object} input.database Empty SQLite database.
 * @param {string} input.contracts Normalized contract JSON text.
 * @param {string} input.notices Notice JSON text.
 * @param {string} input.scopeCatalog Scope catalog JSON text.
 * @param {string|null} [input.passport] PASSPort id JSON text, or null when that source was not in the release.
 * @param {object} [input.release] Release locators echoed into the export.
 * @param {object} [input.scope] Optional agency, scope class, period, and contract id filters.
 */
export function compareEmergencyContractCoverage({
  database,
  contracts,
  notices,
  scopeCatalog,
  passport = null,
  release = {},
  scope = {},
} = {}) {
  if (!database || typeof database.exec !== "function" || typeof database.prepare !== "function") {
    throw new EmergencyCoverageError("database_required", "A SQLite database is required.");
  }
  if (typeof contracts !== "string" || typeof notices !== "string" || typeof scopeCatalog !== "string") {
    throw new EmergencyCoverageError("input_unavailable", "Contracts, notices, and the scope catalog are required. A missing source is unavailable, not zero.");
  }
  database.function("ecc_id_key", { deterministic: true }, exactIdKey);
  database.function("ecc_pin_key", { deterministic: true }, exactPinKey);
  database.function("ecc_iso", { deterministic: true }, parseIsoDate);
  database.function("ecc_cents", { deterministic: true }, decimalCents);
  database.function("ecc_csv", { deterministic: true }, csvCell);
  database.function("ecc_name_key", { deterministic: true }, (value) => {
    const text = textOrNull(value);
    return text ? text.toLowerCase().replace(/\s+/g, " ") : null;
  });

  requireArray(database, contracts, "$.rows", "Contracts");
  requireArray(database, notices, "$.rows", "Notices");
  requireArray(database, scopeCatalog, "$.classes", "Scope catalog");
  requireArray(database, scopeCatalog, "$.assignments", "Scope catalog");
  if (passport != null) requireArray(database, passport, "$.rows", "PASSPort ids");

  const contractsSchema = database.prepare("SELECT CAST(json_extract(:document, '$.schema') AS TEXT) AS schema").get({ document: contracts }).schema;
  const noticesSchema = database.prepare("SELECT CAST(json_extract(:document, '$.schema') AS TEXT) AS schema").get({ document: notices }).schema;
  const scopeSchema = database.prepare("SELECT CAST(json_extract(:document, '$.schema') AS TEXT) AS schema").get({ document: scopeCatalog }).schema;
  requireSchema(database, contractsSchema, CONTRACTS_INPUT_SCHEMA, "Contracts");
  requireSchema(database, noticesSchema, NOTICES_INPUT_SCHEMA, "Notices");
  requireSchema(database, scopeSchema, SCOPE_INPUT_SCHEMA, "Scope catalog");
  if (passport != null) {
    const passportSchema = database.prepare("SELECT CAST(json_extract(:document, '$.schema') AS TEXT) AS schema").get({ document: passport }).schema;
    requireSchema(database, passportSchema, PASSPORT_INPUT_SCHEMA, "PASSPort ids");
  }

  const emergencyLabels = database.prepare("SELECT count(*) AS n FROM json_each(:document, '$.method_labels.emergency')").get({ document: scopeCatalog }).n;
  const competitiveLabels = database.prepare("SELECT count(*) AS n FROM json_each(:document, '$.method_labels.competitive')").get({ document: scopeCatalog }).n;
  if (!emergencyLabels || !competitiveLabels) {
    throw new EmergencyCoverageError("input_incomplete", "The scope catalog must name emergency and competitive award-method labels.");
  }

  database.exec(SCHEMA_SQL);
  const passportDocument = passport ?? "{\"rows\":[]}";
  const hasPassport = passport != null ? 1 : 0;
  database.prepare(LOAD_META_SQL).run({ contracts, notices, catalog: scopeCatalog, passport: passportDocument, has_passport: hasPassport });
  database.prepare(LOAD_AGENCY_SQL).run({ catalog: scopeCatalog });
  database.prepare(LOAD_METHOD_SQL).run({ catalog: scopeCatalog });
  database.prepare(LOAD_CLASS_SQL).run({ catalog: scopeCatalog });
  database.prepare(LOAD_EXCLUDE_SQL).run({ catalog: scopeCatalog });
  database.prepare(LOAD_ASSIGNMENT_SQL).run({ catalog: scopeCatalog });
  database.prepare(LOAD_CONTRACT_SQL).run({ contracts });
  database.exec(RESOLVE_AGENCY_SQL);
  database.prepare(LOAD_NOTICE_SQL).run({ notices });
  database.prepare(LOAD_PASSPORT_SQL).run({ passport: passportDocument, has_passport: hasPassport });
  database.exec(INDEX_SQL);

  const duplicateClass = database.prepare(`
    SELECT id_key FROM scope_assignment WHERE id_key IS NOT NULL GROUP BY id_key HAVING count(DISTINCT class_id) > 1 LIMIT 1
  `).get();
  if (duplicateClass) {
    throw new EmergencyCoverageError("input_invalid", "A contract cites more than one scope class. The comparison is refused rather than choosing one.");
  }

  const contractIds = Array.isArray(scope.contract_ids) ? scope.contract_ids : [];
  const releaseJson = JSON.stringify({
    id: release.id ?? null,
    inputs: release.inputs ?? null,
  });
  const inputsJson = JSON.stringify(release.inputs ?? {});
  const sourceDates = JSON.stringify(release.source_dates ?? {});
  const report = database.prepare(REPORT_SQL).get({
    release: releaseJson,
    inputs: inputsJson,
    source_dates: sourceDates,
    has_passport: passport != null ? 1 : 0,
    agency: scope.agency ?? "",
    scope_class: scope.scope_class ?? "",
    date_from: scope.from ?? "",
    date_to: scope.to ?? "",
    contract_ids: JSON.stringify(contractIds),
  });
  if (!report?.body) throw new EmergencyCoverageError("input_incomplete", "The comparison produced no report.");
  const csv = `${report.csv || ""}\n`;
  const json = `${report.body}\n`;
  return { json, csv, report: JSON.parse(report.body) };
}
