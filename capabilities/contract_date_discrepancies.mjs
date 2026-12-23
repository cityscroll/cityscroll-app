// Side-by-side comparison of the contract dates two public sources assert
// for the same contract ID: Checkbook NYC registered contracts and PASSPort
// public contracts.
//
// Amount comparisons are independent of the date tests. For each pair, do the two dated
// records agree on each registration-timing test, or does a difference in the
// stated term or registration date change the answer? It retains what each
// source asserted and never names a winner. Two sources observed on different
// dates cannot establish that either publisher is wrong, so a difference is a
// withheld conclusion together with the evidence needed to reassess it.
//
// Relational work runs in SQL on a caller-supplied SQLite database (the
// node:sqlite `DatabaseSync` interface). This module holds the scalar rules,
// the statements, and a versioned reader; it performs no I/O of its own.

import { REGISTRATION_BADGE_MIN_DAYS, registrationLagDaysBetween } from "./analytical_projection.mjs";

export const SOURCE_DATE_COMPARISON_SCHEMA = "source-date-comparison.v1";
export const SOURCE_DATE_COMPARISON_RECEIPT_SCHEMA = "source-date-comparison-receipt.v1";
export const SOURCE_DATE_COMPARISON_HISTORY_SCHEMA = "source-date-comparison-history.v1";

export const AMOUNT_COMPARISONS = Object.freeze(["same", "different", "incomplete"]);
export const SOURCE_DATE_COMPARISONS = Object.freeze(["agree", "differ", "incomplete"]);
export const SOURCE_DATE_TESTS = Object.freeze([
  Object.freeze({ id: "registered_after_start", rule: "registration date is strictly after the stated start date" }),
  Object.freeze({
    id: "registered_over_threshold_after_start",
    rule: "registration date is strictly more than the threshold number of civil days after the stated start date",
  }),
  Object.freeze({ id: "registered_after_end", rule: "registration date is strictly after the stated end date" }),
]);
export const SOURCE_DATE_FIELDS = Object.freeze(["start", "end", "registered"]);
export const SOURCE_DATE_SOURCES = Object.freeze({
  checkbook: Object.freeze({
    rows_path: "$.rows.checkbook_contracts",
    pointer: "/rows/checkbook_contracts/",
    observed_at_path: "$.sources.checkbook_contracts.pulled_at",
    source_system_path: "$.sources.checkbook_contracts.source_system",
    date_format: "iso",
  }),
  passport: Object.freeze({
    rows_path: "$.rows.passport_contracts",
    pointer: "/rows/passport_contracts/",
    observed_at_path: "$.sources.passport_contracts.population.pulled_on",
    source_system_path: "$.sources.passport_contracts.source_system",
    date_format: "us",
  }),
});

export class SourceDateComparisonError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SourceDateComparisonError";
    this.code = code;
  }
}

/** Trim, uppercase and remove hyphens. An empty ID has no key and never joins. */
export function normalizeContractId(value) {
  if (value == null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  return trimmed.toUpperCase().replaceAll("-", "");
}

function exactKey(value) {
  if (value == null) return null;
  const trimmed = String(value).trim();
  return trimmed ? trimmed.toUpperCase() : null;
}

function validIso(iso) {
  return registrationLagDaysBetween(iso, iso) === 0 ? iso : null;
}

/** A strict `YYYY-MM-DD` civil date, or null. */
export function parseIsoDate(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? validIso(text) : null;
}

/** A strict `MM/DD/YYYY` civil date returned as `YYYY-MM-DD`, or null. */
export function parseUsDate(value) {
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return match ? validIso(`${match[3]}-${match[1]}-${match[2]}`) : null;
}

const FORMULA_LEAD = /^[\s]*[=+\-@]|^[\t\r]/;

/** One CSV cell. Text that a spreadsheet could read as a formula is prefixed with an apostrophe. */
export function csvCell(value) {
  if (value == null) return "";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  const text = String(value);
  const safe = FORMULA_LEAD.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function gapDays(later, earlier) {
  if (later == null || earlier == null) return null;
  return registrationLagDaysBetween(later, earlier);
}

// json_each yields SQL NULL for a null element, so this keeps only the reason
// codes whose condition held, in the order written.
const codes = (...parts) => `(SELECT json_group_array(value) FROM json_each(json_array(${parts.join(", ")})) WHERE value IS NOT NULL)`;

// Parse decimal digits directly so rounding cannot turn a fraction of a cent into agreement.
function cents(value) {
  const match = /^([+-]?)\$?(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2})0*)?$/.exec(value?.trim() ?? "");
  if (!match) return null;
  const [, sign, dollars, fraction = ""] = match;
  const amount = Number(sign + dollars.replaceAll(",", "") + fraction.padEnd(2, "0"));
  return Number.isSafeInteger(amount) ? BigInt(amount) : null;
}

const SCHEMA_SQL = `
CREATE TABLE source_meta (
  source TEXT PRIMARY KEY, input_name TEXT, release TEXT, pointer TEXT,
  date_format TEXT, source_system TEXT, observed_at TEXT, row_count INTEGER
) WITHOUT ROWID;
CREATE TABLE observation (
  source TEXT NOT NULL, other_source TEXT NOT NULL, row_index INTEGER NOT NULL,
  raw_id TEXT, id_key TEXT, version TEXT, pin TEXT, pin_key TEXT, ctr_id TEXT,
  agency TEXT, agency_key TEXT, vendor TEXT, name_key TEXT, status TEXT,
  initial_cents INTEGER, current_cents INTEGER, method_label TEXT,
  start_raw TEXT, end_raw TEXT, registered_raw TEXT,
  start_iso TEXT, end_iso TEXT, registered_iso TEXT,
  PRIMARY KEY (source, row_index)
) WITHOUT ROWID;
`;

const text = (path) => `CAST(json_extract(value, '${path}') AS TEXT)`;

const LOAD_SQL = `
INSERT INTO observation
SELECT 'checkbook', 'passport', key,
  coalesce(${text("$.contract_id")}, ${text("$.prime_contract_id")}),
  cdd_id_key(coalesce(${text("$.contract_id")}, ${text("$.prime_contract_id")})),
  ${text("$.contract_version")}, ${text("$.pin")}, cdd_exact_key(${text("$.pin")}), NULL,
  ${text("$.agency")}, cdd_exact_key(${text("$.agency")}),
  ${text("$.prime_vendor")}, cdd_exact_key(${text("$.prime_vendor")}), ${text("$.status")},
  cdd_cents(${text("$.original")}), cdd_cents(${text("$.current")}), ${text("$.award_method")},
  coalesce(${text("$.start_date")}, ${text("$.start")}), coalesce(${text("$.end_date")}, ${text("$.end")}),
  coalesce(${text("$.registration_date")}, ${text("$.registered")}),
  cdd_iso_date(coalesce(${text("$.start_date")}, ${text("$.start")})),
  cdd_iso_date(coalesce(${text("$.end_date")}, ${text("$.end")})),
  cdd_iso_date(coalesce(${text("$.registration_date")}, ${text("$.registered")}))
FROM json_each(:document, '${SOURCE_DATE_SOURCES.checkbook.rows_path}');
INSERT INTO observation
SELECT 'passport', 'checkbook', key,
  ${text("$.contract_id")}, cdd_id_key(${text("$.contract_id")}),
  NULL, ${text("$.epin")}, cdd_exact_key(${text("$.epin")}), ${text("$.ctr_id")},
  ${text("$.agency")}, cdd_exact_key(${text("$.agency")}),
  ${text("$.vendor")}, cdd_exact_key(${text("$.vendor")}), ${text("$.status")},
  cdd_cents(${text("$.award_amount")}), cdd_cents(${text("$.current_amount")}), ${text("$.procurement_method")},
  ${text("$.start_date")}, ${text("$.end_date")}, ${text("$.registration_date")},
  cdd_us_date(${text("$.start_date")}), cdd_us_date(${text("$.end_date")}), cdd_us_date(${text("$.registration_date")})
FROM json_each(:document, '${SOURCE_DATE_SOURCES.passport.rows_path}');
`.split(";\n").filter((statement) => statement.trim());

const dateReason = (field) => `CASE WHEN ${field}_iso IS NOT NULL THEN NULL
  WHEN ${field}_raw IS NULL OR trim(${field}_raw) = '' THEN 'missing_${field}_date' ELSE 'invalid_${field}_date' END`;

const amountResult = (field) => `CASE
  WHEN lower(trim(coalesce(p.status, ''))) <> 'registered'
    OR c.${field}_cents IS NULL OR p.${field}_cents IS NULL THEN 'incomplete'
  WHEN c.${field}_cents = p.${field}_cents THEN 'same' ELSE 'different' END`;

const DERIVE_SQL = `
CREATE INDEX observation_id ON observation (source, id_key);
CREATE INDEX observation_pin ON observation (source, pin_key);
CREATE INDEX observation_name ON observation (source, name_key);
CREATE TABLE key_count AS
  SELECT source, id_key, count(*) AS n FROM observation WHERE id_key IS NOT NULL GROUP BY source, id_key;
CREATE UNIQUE INDEX key_count_key ON key_count (source, id_key);
CREATE TABLE assertion AS
SELECT e.*,
  CASE WHEN eligible THEN gap_start > 0 END AS t_after_start,
  CASE WHEN eligible THEN gap_start > :threshold END AS t_over_threshold,
  CASE WHEN eligible THEN gap_end > 0 END AS t_after_end
FROM (
  SELECT o.*,
    cdd_gap_days(registered_iso, start_iso) AS gap_start,
    cdd_gap_days(registered_iso, end_iso) AS gap_end,
    coalesce(start_iso IS NOT NULL AND end_iso IS NOT NULL AND registered_iso IS NOT NULL
      AND lower(trim(coalesce(status, ''))) = 'registered' AND start_iso <= end_iso, 0) AS eligible,
    ${codes(
      dateReason("start"), dateReason("end"), dateReason("registered"),
      "CASE WHEN lower(trim(coalesce(status, ''))) <> 'registered' THEN 'status_not_registered' END",
      "CASE WHEN start_iso > end_iso THEN 'term_not_ordered' END",
    )} AS ineligible_reasons
  FROM observation o
) e;
CREATE UNIQUE INDEX assertion_row ON assertion (source, row_index);
CREATE INDEX assertion_id ON assertion (source, id_key);
CREATE TABLE pair AS
SELECT q.*,
  CASE WHEN NOT both_eligible THEN 'incomplete'
    WHEN d_start OR d_end OR d_registered THEN 'differ' ELSE 'agree' END AS comparison,
  coalesce(both_eligible AND (c_after_start OR c_over_threshold OR c_after_end), 0) AS changed
FROM (
  SELECT c.id_key, c.row_index AS cb_row, p.row_index AS pp_row,
    ${amountResult("initial")} AS initial_result,
    ${amountResult("current")} AS current_result,
    (c.eligible AND p.eligible) AS both_eligible,
    (c.start_iso IS NOT p.start_iso) AS d_start,
    (c.end_iso IS NOT p.end_iso) AS d_end,
    (c.registered_iso IS NOT p.registered_iso) AS d_registered,
    coalesce(c.t_after_start <> p.t_after_start, 0) AS c_after_start,
    coalesce(c.t_over_threshold <> p.t_over_threshold, 0) AS c_over_threshold,
    coalesce(c.t_after_end <> p.t_after_end, 0) AS c_after_end,
    (c.agency_key IN (SELECT cdd_exact_key(value) FROM json_each(:agencies))
      OR p.agency_key IN (SELECT cdd_exact_key(value) FROM json_each(:agencies))) AS agency_hit
  FROM assertion c
  JOIN key_count kc ON kc.source = 'checkbook' AND kc.id_key = c.id_key AND kc.n = 1
  JOIN key_count kp ON kp.source = 'passport' AND kp.id_key = c.id_key AND kp.n = 1
  JOIN assertion p ON p.source = 'passport' AND p.id_key = c.id_key
  WHERE c.source = 'checkbook'
) q;
CREATE UNIQUE INDEX pair_key ON pair (id_key);
CREATE UNIQUE INDEX pair_cb ON pair (cb_row);
CREATE UNIQUE INDEX pair_pp ON pair (pp_row);
CREATE TABLE unmatched AS
SELECT a.source, a.row_index, a.id_key,
  CASE WHEN a.id_key IS NULL THEN 'empty_contract_id'
    WHEN own.n > 1 THEN 'duplicate_contract_id_in_source'
    WHEN other.n > 1 THEN 'duplicate_contract_id_in_other_source'
    ELSE 'no_contract_id_counterpart' END AS reason,
  (SELECT count(*) FROM observation x WHERE x.source = a.other_source AND x.pin_key = a.pin_key) AS pin_candidates,
  (SELECT count(*) FROM observation x WHERE x.source = a.other_source AND x.name_key = a.name_key) AS name_candidates
FROM assertion a
LEFT JOIN key_count own ON own.source = a.source AND own.id_key = a.id_key
LEFT JOIN key_count other ON other.source = a.other_source AND other.id_key = a.id_key
WHERE NOT (coalesce(own.n, 0) = 1 AND coalesce(other.n, 0) = 1);
CREATE UNIQUE INDEX unmatched_row ON unmatched (source, row_index);
CREATE VIEW side AS
SELECT a.source, a.row_index, json_object(
  'locator', json_object('input', m.input_name, 'release', m.release,
    'pointer', m.pointer || a.row_index, 'row_index', a.row_index),
  'observed_at', m.observed_at,
  'contract_id', a.raw_id, 'contract_version', a.version, 'pin', a.pin, 'ctr_id', a.ctr_id,
  'status', a.status, 'agency', a.agency, 'vendor', a.vendor,
  'stated', json_object('start', a.start_raw, 'end', a.end_raw, 'registered', a.registered_raw),
  'dates', json_object('start', a.start_iso, 'end', a.end_iso, 'registered', a.registered_iso),
  'evaluated', json(CASE WHEN a.eligible THEN 'true' ELSE 'false' END),
  'not_evaluated_reasons', json(a.ineligible_reasons),
  'gaps', json_object('registered_minus_start_days', a.gap_start, 'registered_minus_end_days', a.gap_end),
  'tests', json_object(
    'registered_after_start', json(cdd_bool(a.t_after_start)),
    'registered_over_threshold_after_start', json(cdd_bool(a.t_over_threshold)),
    'registered_after_end', json(cdd_bool(a.t_after_end)))
) AS body
FROM assertion a JOIN source_meta m ON m.source = a.source;
CREATE VIEW pair_scope AS
SELECT p.* FROM pair p
WHERE (json_array_length(:contract_ids) = 0 OR p.id_key IN (SELECT cdd_id_key(value) FROM json_each(:contract_ids)))
  AND (json_array_length(:agencies) = 0 OR p.agency_hit)
  AND (json_array_length(:comparisons) = 0 OR p.comparison IN (SELECT value FROM json_each(:comparisons)))
  AND (json_array_length(:amount_comparisons) = 0 OR EXISTS (
    SELECT 1 FROM json_each(:amount_comparisons) WHERE value IN (p.initial_result, p.current_result)))
  AND (NOT :changed_only OR p.changed);
CREATE VIEW unmatched_scope AS
SELECT u.* FROM unmatched u JOIN assertion a ON a.source = u.source AND a.row_index = u.row_index
WHERE json_array_length(:comparisons) = 0 AND json_array_length(:amount_comparisons) = 0 AND NOT :changed_only
  AND (json_array_length(:contract_ids) = 0 OR u.id_key IN (SELECT cdd_id_key(value) FROM json_each(:contract_ids)))
  AND (json_array_length(:agencies) = 0 OR a.agency_key IN (SELECT cdd_exact_key(value) FROM json_each(:agencies)));
`;

const DIFFERING_FIELDS = codes(
  "CASE WHEN p.d_start THEN 'start' END", "CASE WHEN p.d_end THEN 'end' END", "CASE WHEN p.d_registered THEN 'registered' END",
);
const CHANGED_TESTS = codes(
  "CASE WHEN p.c_after_start THEN 'registered_after_start' END",
  "CASE WHEN p.c_over_threshold THEN 'registered_over_threshold_after_start' END",
  "CASE WHEN p.c_after_end THEN 'registered_after_end' END",
);
const VINTAGE_REASON = `CASE WHEN mc.observed_at IS NULL OR mp.observed_at IS NULL THEN 'source_date_unavailable'
  WHEN substr(mc.observed_at, 1, 10) <> substr(mp.observed_at, 1, 10) THEN 'sources_observed_on_different_dates' END`;
const CONCLUSION_STATE = "CASE p.comparison WHEN 'agree' THEN 'sources_agree' ELSE 'withheld' END";
const CONCLUSION_REASONS = codes(
  "CASE WHEN p.comparison = 'incomplete' THEN 'assertion_not_evaluated' END",
  `CASE WHEN p.comparison = 'differ' THEN ${VINTAGE_REASON} END`,
  "CASE WHEN p.comparison = 'differ' THEN 'no_dated_version_history' END",
);
const UNMATCHED_REASONS = codes(
  "u.reason",
  "CASE WHEN u.pin_candidates > 0 THEN 'pin_only_candidate_unresolved' END",
  "CASE WHEN u.name_candidates > 0 THEN 'name_only_candidate_unresolved' END",
);
const PAIR_FROM = `FROM pair_scope p
  JOIN assertion c ON c.source = 'checkbook' AND c.row_index = p.cb_row
  JOIN assertion s ON s.source = 'passport' AND s.row_index = p.pp_row
  JOIN source_meta mc ON mc.source = 'checkbook' JOIN source_meta mp ON mp.source = 'passport'`;
const UNMATCHED_FROM = `FROM unmatched_scope u
  JOIN assertion a ON a.source = u.source AND a.row_index = u.row_index
  JOIN source_meta m ON m.source = u.source`;
const UNMATCHED_ORDER = "u.source, coalesce(u.id_key, ''), coalesce(a.raw_id, ''), coalesce(a.ctr_id, ''), coalesce(a.registered_raw, ''), coalesce(a.start_raw, ''), coalesce(a.end_raw, ''), coalesce(a.vendor, ''), u.row_index";

const amountEvidence = (field) => `json_object(
  'comparison', p.${field}_result,
  'checkbook_cents', c.${field}_cents, 'passport_cents', s.${field}_cents,
  'checkbook_observed_at', mc.observed_at, 'passport_observed_at', mp.observed_at,
  'reasons', json(${codes(
    VINTAGE_REASON,
    "CASE WHEN lower(trim(coalesce(s.status, ''))) <> 'registered' THEN 'passport_not_registered' END",
    `CASE WHEN c.${field}_cents IS NULL THEN 'checkbook_amount_unavailable' END`,
    `CASE WHEN s.${field}_cents IS NULL THEN 'passport_amount_unavailable' END`,
  )}))`;

const METHOD_PAIRS_SQL = `
SELECT c.method_label AS checkbook_award_method, s.method_label AS passport_procurement_method, count(*) AS pairs
${PAIR_FROM}
GROUP BY c.method_label, s.method_label ORDER BY c.method_label, s.method_label`;

const RECORDS_SQL = `
SELECT coalesce(group_concat(body, ',' || char(10) ORDER BY id_key), '') AS body FROM (
  SELECT p.id_key, json_object(
    'record_type', 'pair', 'contract_key', p.id_key, 'comparison', p.comparison,
    'amounts', json_object('original_vs_award', ${amountEvidence("initial")}, 'current', ${amountEvidence("current")}),
    'checkbook_award_method', c.method_label, 'passport_procurement_method', s.method_label,
    'differing_fields', json(${DIFFERING_FIELDS}), 'changed_tests', json(${CHANGED_TESTS}),
    'conclusion', json_object('state', ${CONCLUSION_STATE}, 'reasons', json(${CONCLUSION_REASONS})),
    'checkbook', json((SELECT body FROM side WHERE source = 'checkbook' AND row_index = p.cb_row)),
    'passport', json((SELECT body FROM side WHERE source = 'passport' AND row_index = p.pp_row))
  ) AS body ${PAIR_FROM})`;

const UNMATCHED_SQL = `
SELECT coalesce(group_concat(body, ',' || char(10) ORDER BY ord), '') AS body FROM (
  SELECT row_number() OVER (ORDER BY ${UNMATCHED_ORDER}) AS ord, json_object(
    'record_type', 'unmatched', 'source', u.source, 'contract_key', u.id_key,
    'conclusion', json_object('state', 'unresolved', 'reasons', json(${UNMATCHED_REASONS})),
    'contract_id_candidates', 0, 'pin_candidates', u.pin_candidates, 'name_candidates', u.name_candidates,
    'observation', json((SELECT body FROM side WHERE source = u.source AND row_index = u.row_index))
  ) AS body ${UNMATCHED_FROM})`;

const sideColumns = (alias, prefix) => [
  [`${prefix}_row_index`, `${alias}.row_index`], [`${prefix}_contract_id`, `${alias}.raw_id`],
  [`${prefix}_contract_version`, `${alias}.version`], [`${prefix}_pin`, `${alias}.pin`], [`${prefix}_ctr_id`, `${alias}.ctr_id`],
  [`${prefix}_status`, `${alias}.status`], [`${prefix}_agency`, `${alias}.agency`], [`${prefix}_vendor`, `${alias}.vendor`],
  [`${prefix}_stated_start`, `${alias}.start_raw`], [`${prefix}_stated_end`, `${alias}.end_raw`],
  [`${prefix}_stated_registered`, `${alias}.registered_raw`],
  [`${prefix}_start`, `${alias}.start_iso`], [`${prefix}_end`, `${alias}.end_iso`], [`${prefix}_registered`, `${alias}.registered_iso`],
  [`${prefix}_registered_minus_start_days`, `${alias}.gap_start`], [`${prefix}_registered_minus_end_days`, `${alias}.gap_end`],
  [`${prefix}_registered_after_start`, `cdd_bool(${alias}.t_after_start)`],
  [`${prefix}_registered_over_threshold_after_start`, `cdd_bool(${alias}.t_over_threshold)`],
  [`${prefix}_registered_after_end`, `cdd_bool(${alias}.t_after_end)`],
  [`${prefix}_not_evaluated_reasons`, `cdd_list(${alias}.ineligible_reasons)`],
];
const AMOUNT_COLUMNS = [
  ["original_vs_award_comparison", "p.initial_result"], ["current_amount_comparison", "p.current_result"],
  ["checkbook_original_cents", "c.initial_cents"], ["passport_award_cents", "s.initial_cents"],
  ["checkbook_current_cents", "c.current_cents"], ["passport_current_cents", "s.current_cents"],
  ["checkbook_award_method", "c.method_label"], ["passport_procurement_method", "s.method_label"],
];
const HEAD_COLUMNS = ["record_type", "source", "contract_key", "comparison", "differing_fields", "changed_tests", "conclusion", "conclusion_reasons"];
const TAIL_COLUMNS = ["pin_candidates", "name_candidates", "checkbook_observed_at", "passport_observed_at", "checkbook_release", "passport_release"];
const CHECKBOOK_COLUMNS = sideColumns("c", "checkbook");
const PASSPORT_COLUMNS = sideColumns("s", "passport");
export const SOURCE_DATE_COMPARISON_CSV_COLUMNS = Object.freeze([
  ...HEAD_COLUMNS, ...CHECKBOOK_COLUMNS.map(([name]) => name), ...PASSPORT_COLUMNS.map(([name]) => name), ...TAIL_COLUMNS,
  ...AMOUNT_COLUMNS.map(([name]) => name),
]);
const line = (cells) => cells.map((cell) => `cdd_csv(${cell})`).join(" || ',' || ");
const selected = (columns) => columns.map(([, expression]) => expression);

const CSV_SQL = `
SELECT coalesce(group_concat(line, char(10) ORDER BY kind, ord), '') AS body FROM (
  SELECT 0 AS kind, row_number() OVER (ORDER BY p.id_key) AS ord, ${line([
    "'pair'", "NULL", "p.id_key", "p.comparison", `cdd_list(${DIFFERING_FIELDS})`, `cdd_list(${CHANGED_TESTS})`,
    CONCLUSION_STATE, `cdd_list(${CONCLUSION_REASONS})`,
    ...selected(CHECKBOOK_COLUMNS), ...selected(PASSPORT_COLUMNS),
    "NULL", "NULL", "mc.observed_at", "mp.observed_at", "mc.release", "mp.release",
    ...selected(AMOUNT_COLUMNS),
  ])} AS line ${PAIR_FROM}
  UNION ALL
  SELECT 1, row_number() OVER (ORDER BY ${UNMATCHED_ORDER}), ${line([
    "'unmatched'", "u.source", "u.id_key", "NULL", "NULL", "NULL", "'unresolved'", `cdd_list(${UNMATCHED_REASONS})`,
    ...selected(sideColumns("a", "x")).map((cell) => `CASE WHEN u.source = 'checkbook' THEN ${cell} END`),
    ...selected(sideColumns("a", "x")).map((cell) => `CASE WHEN u.source = 'passport' THEN ${cell} END`),
    "u.pin_candidates", "u.name_candidates",
    "CASE WHEN u.source = 'checkbook' THEN m.observed_at END", "CASE WHEN u.source = 'passport' THEN m.observed_at END",
    "CASE WHEN u.source = 'checkbook' THEN m.release END", "CASE WHEN u.source = 'passport' THEN m.release END",
    ...AMOUNT_COLUMNS.map(() => "NULL"),
  ])} ${UNMATCHED_FROM})`;

const sourceCoverage = (source) => `json_object(
  'rows', (SELECT count(*) FROM observation WHERE source = '${source}'),
  'rows_with_empty_contract_id', (SELECT count(*) FROM observation WHERE source = '${source}' AND id_key IS NULL),
  'distinct_contract_keys', (SELECT count(*) FROM key_count WHERE source = '${source}'),
  'duplicated_contract_keys', (SELECT count(*) FROM key_count WHERE source = '${source}' AND n > 1),
  'rows_with_duplicated_contract_key', (SELECT coalesce(sum(n), 0) FROM key_count WHERE source = '${source}' AND n > 1),
  'rows_evaluated', (SELECT count(*) FROM assertion WHERE source = '${source}' AND eligible),
  'rows_not_evaluated', (SELECT count(*) FROM assertion WHERE source = '${source}' AND NOT eligible),
  'rows_paired', (SELECT count(*) FROM pair),
  'rows_unmatched', (SELECT count(*) FROM unmatched WHERE source = '${source}'),
  'unmatched_by_reason', json((SELECT json_group_object(reason, n) FROM (
    SELECT reason, count(*) AS n FROM unmatched WHERE source = '${source}' GROUP BY reason ORDER BY reason))),
  'unmatched_with_pin_only_candidate', (SELECT count(*) FROM unmatched WHERE source = '${source}' AND pin_candidates > 0),
  'unmatched_with_name_only_candidate', (SELECT count(*) FROM unmatched WHERE source = '${source}' AND name_candidates > 0),
  'registered_after_end', json((SELECT json_object(
      'rows', count(*),
      'counterpart_agrees', coalesce(sum(other_eligible AND other_after_end), 0),
      'counterpart_reverses', coalesce(sum(other_eligible AND NOT other_after_end), 0),
      'counterpart_not_evaluated', coalesce(sum(paired AND NOT other_eligible), 0),
      'no_counterpart', coalesce(sum(NOT paired), 0))
    FROM (SELECT p.id_key IS NOT NULL AS paired, coalesce(o.eligible, 0) AS other_eligible, coalesce(o.t_after_end, 0) AS other_after_end
      FROM assertion a
      LEFT JOIN pair p ON ${source === "checkbook" ? "p.cb_row" : "p.pp_row"} = a.row_index
      LEFT JOIN assertion o ON o.source = a.other_source AND o.row_index = ${source === "checkbook" ? "p.pp_row" : "p.cb_row"}
      WHERE a.source = '${source}' AND a.t_after_end)))
)`;

const amountCounts = (field) => `json_object(${AMOUNT_COMPARISONS.map((kind) =>
  `'${kind}', (SELECT count(*) FROM pair WHERE ${field}_result = '${kind}')`).join(", ")})`;

const COVERAGE_SQL = `
SELECT json_object(
  'checkbook', ${sourceCoverage("checkbook")},
  'passport', ${sourceCoverage("passport")},
  'pairs', json_object(
    'unique_contract_id_pairs', (SELECT count(*) FROM pair),
    'agree_on_all_three_dates', (SELECT count(*) FROM pair WHERE comparison = 'agree'),
    'differ_with_both_evaluated', (SELECT count(*) FROM pair WHERE comparison = 'differ'),
    'incomplete', (SELECT count(*) FROM pair WHERE comparison = 'incomplete'),
    'differing_field', json_object(
      'start', (SELECT count(*) FROM pair WHERE comparison = 'differ' AND d_start),
      'end', (SELECT count(*) FROM pair WHERE comparison = 'differ' AND d_end),
      'registered', (SELECT count(*) FROM pair WHERE comparison = 'differ' AND d_registered)),
    'changed_test', json_object(
      'registered_after_start', (SELECT count(*) FROM pair WHERE changed AND c_after_start),
      'registered_over_threshold_after_start', (SELECT count(*) FROM pair WHERE changed AND c_over_threshold),
      'registered_after_end', (SELECT count(*) FROM pair WHERE changed AND c_after_end)),
    'pairs_with_any_changed_test', (SELECT count(*) FROM pair WHERE changed),
    'differ_without_changed_test', (SELECT count(*) FROM pair WHERE comparison = 'differ' AND NOT changed)),
  'amounts', json_object('original_vs_award', ${amountCounts("initial")}, 'current', ${amountCounts("current")}),
  'in_scope', json_object(
    'pairs', (SELECT count(*) FROM pair_scope),
    'unmatched', (SELECT count(*) FROM unmatched_scope))
) AS body`;

function scopeOf(scope = {}) {
  const list = (value) => [...new Set((Array.isArray(value) ? value : value == null ? [] : [value]).map((item) => String(item).trim()).filter(Boolean))].sort();
  const comparisons = list(scope.comparisons);
  const unknown = comparisons.find((value) => !SOURCE_DATE_COMPARISONS.includes(value));
  if (unknown) throw new SourceDateComparisonError("invalid_scope", `Unknown comparison filter: ${unknown}`);
  const amount_comparisons = list(scope.amount_comparisons);
  const invalid = amount_comparisons.find((value) => !AMOUNT_COMPARISONS.includes(value));
  if (invalid) throw new SourceDateComparisonError("invalid_scope", `Unknown amount comparison filter: ${invalid}`);
  return { contract_ids: list(scope.contract_ids), agencies: list(scope.agencies), comparisons, amount_comparisons, changed_only: Boolean(scope.changed_only) };
}

/**
 * Compare the two sources held in one release document.
 *
 * @param {object} input
 * @param {object} input.database Empty SQLite database (node:sqlite `DatabaseSync` interface).
 * @param {string} input.document Text of the release's procurement source observations.
 * @param {object} [input.release] `{ id, input, sha256, bytes, inputs, source_releases }` locators echoed into the export.
 * @param {object} [input.scope] `{ contract_ids, agencies, comparisons, amount_comparisons, changed_only }`.
 * @returns {{ json: string, csv: string, coverage: object, scope: object, sources: object }}
 */
export function compareSourceDates({ database, document, release = {}, scope } = {}) {
  if (!database || typeof database.prepare !== "function") {
    throw new SourceDateComparisonError("database_required", "A SQLite database is required.");
  }
  if (typeof document !== "string" || !document) {
    throw new SourceDateComparisonError("input_unavailable", "The release document is unavailable.");
  }
  const filters = scopeOf(scope);
  database.function("cdd_cents", { deterministic: true }, cents);
  database.function("cdd_id_key", { deterministic: true }, (value) => normalizeContractId(value));
  database.function("cdd_exact_key", { deterministic: true }, (value) => exactKey(value));
  database.function("cdd_iso_date", { deterministic: true }, (value) => parseIsoDate(value));
  database.function("cdd_us_date", { deterministic: true }, (value) => parseUsDate(value));
  database.function("cdd_gap_days", { deterministic: true }, (later, earlier) => gapDays(later, earlier));
  database.function("cdd_csv", { deterministic: true }, (value) => csvCell(value));
  database.function("cdd_bool", { deterministic: true }, (value) => (value == null ? "null" : value ? "true" : "false"));
  database.function("cdd_list", { deterministic: true }, (value) => (value == null ? null : JSON.parse(value).join("; ")));

  const valid = database.prepare("SELECT json_valid(:document) AS ok").get({ document });
  if (!valid.ok) throw new SourceDateComparisonError("input_invalid", "The release document is not valid JSON.");
  const shape = database.prepare(`SELECT
    json_type(:document, '${SOURCE_DATE_SOURCES.checkbook.rows_path}') AS checkbook,
    json_type(:document, '${SOURCE_DATE_SOURCES.passport.rows_path}') AS passport,
    CAST(json_extract(:document, '${SOURCE_DATE_SOURCES.checkbook.observed_at_path}') AS TEXT) AS checkbook_observed_at,
    CAST(json_extract(:document, '${SOURCE_DATE_SOURCES.passport.observed_at_path}') AS TEXT) AS passport_observed_at,
    CAST(json_extract(:document, '${SOURCE_DATE_SOURCES.checkbook.source_system_path}') AS TEXT) AS checkbook_system,
    CAST(json_extract(:document, '${SOURCE_DATE_SOURCES.passport.source_system_path}') AS TEXT) AS passport_system`).get({ document });
  if (shape.checkbook !== "array" || shape.passport !== "array") {
    throw new SourceDateComparisonError(
      "input_incomplete",
      "The release document does not hold both source row arrays; the comparison is unavailable, not zero.",
    );
  }
  const declared = release.source_dates || {};
  const observedAt = (own, stated, label) => {
    if (own && stated && String(own).slice(0, 10) !== String(stated).slice(0, 10)) {
      throw new SourceDateComparisonError("input_mismatch", `The manifest and the release document state different ${label} source dates.`);
    }
    return own || (stated ? String(stated) : null);
  };
  const checkbookObservedAt = observedAt(shape.checkbook_observed_at, declared.checkbook, "Checkbook");
  const passportObservedAt = observedAt(shape.passport_observed_at, declared.passport, "PASSPort");

  database.exec(SCHEMA_SQL);
  const meta = database.prepare("INSERT INTO source_meta VALUES (?, ?, ?, ?, ?, ?, ?, NULL)");
  const inputName = release.input ?? null;
  const releaseId = release.id ?? null;
  meta.run("checkbook", inputName, releaseId, SOURCE_DATE_SOURCES.checkbook.pointer, "iso", shape.checkbook_system, checkbookObservedAt);
  meta.run("passport", inputName, releaseId, SOURCE_DATE_SOURCES.passport.pointer, "us", shape.passport_system, passportObservedAt);
  database.prepare(LOAD_SQL[0]).run({ document });
  database.prepare(LOAD_SQL[1]).run({ document });

  const bound = {
    threshold: REGISTRATION_BADGE_MIN_DAYS,
    contract_ids: JSON.stringify(filters.contract_ids),
    agencies: JSON.stringify(filters.agencies),
    amount_comparisons: JSON.stringify(filters.amount_comparisons),
    comparisons: JSON.stringify(filters.comparisons),
    changed_only: filters.changed_only ? 1 : 0,
  };
  // Views cannot hold bound parameters, so the scope and threshold are inlined
  // as SQL literals produced by SQLite's own quote().
  const quoted = database.prepare(
    "SELECT quote(:threshold) AS threshold, quote(:contract_ids) AS contract_ids, quote(:agencies) AS agencies, quote(:comparisons) AS comparisons, quote(:amount_comparisons) AS amount_comparisons, quote(:changed_only) AS changed_only",
  ).get(bound);
  const inline = (sql) => sql.replace(/:(threshold|contract_ids|agencies|comparisons|amount_comparisons|changed_only)\b/g, (_, name) => quoted[name]);
  database.exec(inline(DERIVE_SQL));

  const coverage = JSON.parse(database.prepare(COVERAGE_SQL).get().body);
  const records = database.prepare(RECORDS_SQL).get().body;
  const unmatched = database.prepare(UNMATCHED_SQL).get().body;
  const csvBody = database.prepare(CSV_SQL).get().body;

  const sources = {
    checkbook: {
      source_system: shape.checkbook_system, date_format: "YYYY-MM-DD", rows: SOURCE_DATE_SOURCES.checkbook.rows_path,
      observed_at: checkbookObservedAt, observed_at_state: checkbookObservedAt ? "stated" : "unavailable",
    },
    passport: {
      source_system: shape.passport_system, date_format: "MM/DD/YYYY", rows: SOURCE_DATE_SOURCES.passport.rows_path,
      observed_at: passportObservedAt, observed_at_state: passportObservedAt ? "stated" : "unavailable",
    },
  };
  const head = {
    schema: SOURCE_DATE_COMPARISON_SCHEMA,
    release: {
      id: releaseId, input: inputName, sha256: release.sha256 ?? null, bytes: release.bytes ?? null,
      row_indexing: "zero-based position in the named rows array",
      inputs: release.inputs ?? null,
    },
    sources,
    method: {
      contract_key: "contract ID trimmed, uppercased, hyphens removed; an empty ID has no key",
      pairing: "one row on each side for the same contract key; duplicated, empty, PIN-only and name-only candidates stay unresolved",
      amounts: "Compare Checkbook original with PASSPort award and current with current in cents. Unregistered PASSPort records or unavailable values are incomplete. Readings can differ by date and establish no error.",
      method_pairs: "Observed label pairs among the selected contracts. Counts do not establish equivalence.",
      evaluated_when: "start, end and registration dates all parse, the source status is Registered, and start is not after end",
      threshold_days: REGISTRATION_BADGE_MIN_DAYS,
      tests: SOURCE_DATE_TESTS,
      conclusion: "A difference between sources observed on different dates is withheld. It does not establish an error by either publisher.",
    },
    method_pairs: database.prepare(METHOD_PAIRS_SQL).all(),
    scope: filters,
    coverage,
  };
  const headText = JSON.stringify(head, null, 1);
  const json = `${headText.slice(0, headText.lastIndexOf("}")).trimEnd()},\n "records": [\n${records}\n ],\n "unmatched": [\n${unmatched}\n ]\n}\n`;
  const csv = `${SOURCE_DATE_COMPARISON_CSV_COLUMNS.join(",")}\n${csvBody}${csvBody ? "\n" : ""}`;
  return { json, csv, coverage, scope: filters, sources };
}

/**
 * Supersession across retained releases. Each export's records are loaded as
 * written; a contract whose observation differs between releases lists every
 * release's observation in source-date order. No release is chosen as correct.
 *
 * @param {object} input
 * @param {object} input.database Empty SQLite database.
 * @param {Array<{ release: string, json: string }>} input.exports Unscoped exports, one per release.
 */
export function supersededObservations({ database, exports: retained = [] } = {}) {
  database.exec(`CREATE TABLE history (
    release TEXT NOT NULL, sort_key TEXT NOT NULL, contract_key TEXT NOT NULL, observation TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (contract_key, release)) WITHOUT ROWID;
    CREATE TABLE history_release (release TEXT PRIMARY KEY, sort_key TEXT, body TEXT) WITHOUT ROWID;`);
  const releaseRow = database.prepare(`INSERT INTO history_release SELECT :release,
    coalesce(json_extract(:json, '$.sources.checkbook.observed_at'), '') || '|' || coalesce(json_extract(:json, '$.sources.passport.observed_at'), '') || '|' || :release,
    json_object('release', :release,
      'checkbook_observed_at', json_extract(:json, '$.sources.checkbook.observed_at'),
      'passport_observed_at', json_extract(:json, '$.sources.passport.observed_at'),
      'unique_contract_id_pairs', json_extract(:json, '$.coverage.pairs.unique_contract_id_pairs'))`);
  const load = database.prepare(`INSERT INTO history
    SELECT :release, (SELECT sort_key FROM history_release WHERE release = :release), json_extract(value, '$.contract_key'),
      json_array(json_extract(value, '$.comparison'), json_extract(value, '$.changed_tests'),
        json_extract(value, '$.checkbook.stated'), json_extract(value, '$.checkbook.status'),
        json_extract(value, '$.passport.stated'), json_extract(value, '$.passport.status')),
      json_object('release', :release, 'comparison', json_extract(value, '$.comparison'),
        'changed_tests', json_extract(value, '$.changed_tests'), 'conclusion', json_extract(value, '$.conclusion'),
        'checkbook', json_extract(value, '$.checkbook'), 'passport', json_extract(value, '$.passport'))
    FROM json_each(:json, '$.records')`);
  for (const item of retained) {
    readSourceDateComparison(item.json, { parse: false, database });
    releaseRow.run({ release: item.release, json: item.json });
    load.run({ release: item.release, json: item.json });
  }
  const body = database.prepare(`SELECT json_object(
    'schema', '${SOURCE_DATE_COMPARISON_HISTORY_SCHEMA}',
    'resolution', 'none: every release keeps its own observation and no release is chosen as correct',
    'releases', json((SELECT json_group_array(json(body) ORDER BY sort_key) FROM history_release)),
    'contracts_with_superseded_observations', (SELECT count(*) FROM (SELECT 1 FROM history GROUP BY contract_key HAVING count(DISTINCT observation) > 1)),
    'superseded', json((SELECT json_group_array(json(entry) ORDER BY contract_key) FROM (
      SELECT h.contract_key, json_object('contract_key', h.contract_key,
        'observations', json_group_array(json(json_patch(h.body, json_object('position',
          CASE WHEN h.sort_key = latest.sort_key THEN 'latest_source_dates' ELSE 'superseded_by_later_release' END))) ORDER BY h.sort_key)) AS entry
      FROM history h
      JOIN (SELECT contract_key, max(sort_key) AS sort_key FROM history GROUP BY contract_key HAVING count(DISTINCT observation) > 1) latest
        ON latest.contract_key = h.contract_key
      GROUP BY h.contract_key)))
  ) AS body`).get().body;
  return `${JSON.stringify(JSON.parse(body), null, 1)}\n`;
}

/**
 * Versioned reader for a written export. Rejects any other schema so a caller
 * never reads a newer or unrelated layout as this one.
 */
export function readSourceDateComparison(text, { parse = true, database = null } = {}) {
  if (typeof text !== "string") throw new SourceDateComparisonError("export_unavailable", "The export is unavailable.");
  let schema;
  let document = null;
  if (parse) {
    try {
      document = JSON.parse(text);
    } catch {
      throw new SourceDateComparisonError("export_invalid", "The export is not valid JSON.");
    }
    schema = document?.schema;
  } else {
    const row = database.prepare("SELECT CASE WHEN json_valid(:text) THEN json_extract(:text, '$.schema') END AS schema").get({ text });
    schema = row.schema;
  }
  if (schema !== SOURCE_DATE_COMPARISON_SCHEMA) {
    throw new SourceDateComparisonError("export_schema_unsupported", `Expected ${SOURCE_DATE_COMPARISON_SCHEMA}.`);
  }
  if (parse && (!Array.isArray(document.records) || !Array.isArray(document.unmatched) || !document.coverage)) {
    throw new SourceDateComparisonError("export_invalid", "The export is missing records, unmatched rows or coverage.");
  }
  return document;
}
