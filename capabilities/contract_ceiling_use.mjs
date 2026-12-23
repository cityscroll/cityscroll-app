// One frozen reading of Checkbook NYC registered contracts, with PASSPort
// amounts shown as separate observations where the exact ID join permits it.
import { csvCell, normalizeContractId, parseIsoDate, SOURCE_DATE_SOURCES } from "./contract_date_discrepancies.mjs";
import { registeredAmountCents } from "./registered_value_evidence.mjs";

export const CONTRACT_CEILING_USE_SCHEMA = "contract-ceiling-use.v1";
export const CONTRACT_CEILING_USE_RECEIPT_SCHEMA = "contract-ceiling-use-receipt.v1";
export const DEFAULT_ENDED_DAYS = 90;

const ORDINARY_CODE = "CT1";
const LAST_TERM_DAYS = 30;
const GROUPS = ["registered_after_end", "registered_in_last_30_days", "registered_earlier"];

export class ContractCeilingUseError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const field = (name) => `json_extract(value, '$.${name}')`;
const reasons = {
  no_ceiling: "current_cents IS NULL",
  non_positive_ceiling: "current_cents <= 0",
  spending_unavailable: "spent_cents IS NULL",
  negative_spending: "spent_cents < 0",
  missing_end_date: "end_date IS NULL",
  missing_registration_date: "registration_date IS NULL",
  same_day_term: "start_date = end_date",
  outside_ordinary_document_codes: "document_code IS NOT :ordinary_code",
};

const checkbook = SOURCE_DATE_SOURCES.checkbook;
const passport = SOURCE_DATE_SOURCES.passport;
const LOAD_CHECKBOOK = `
CREATE TEMP TABLE ceiling_checkbook AS
SELECT CAST(key AS INTEGER) AS checkbook_row_index,
  coalesce(${field("prime_contract_id")}, ${field("contract_id")}) AS contract_id,
  ceiling_id(coalesce(${field("prime_contract_id")}, ${field("contract_id")})) AS id_key,
  ${field("agency")} AS agency, ${field("prime_vendor")} AS vendor,
  ${field("award_method")} AS method, ${field("document_code")} AS document_code,
  ceiling_cents(${field("current")}) AS current_cents,
  ceiling_cents(${field("spent")}) AS spent_cents,
  ceiling_date(coalesce(${field("start")}, ${field("start_date")})) AS start_date,
  ceiling_date(coalesce(${field("end")}, ${field("end_date")})) AS end_date,
  ceiling_date(coalesce(${field("registered")}, ${field("registration_date")})) AS registration_date
FROM json_each(:document, '${checkbook.rows_path}');
`;

const LOAD_PASSPORT = `
CREATE TEMP TABLE ceiling_passport_unique AS
SELECT ceiling_id(${field("contract_id")}) AS id_key, CAST(key AS INTEGER) AS passport_row_index,
  ceiling_cents(${field("current_amount")}) AS passport_current_cents
FROM json_each(:document, '${passport.rows_path}')
GROUP BY id_key HAVING id_key IS NOT NULL AND count(*) = 1;
`;

const COUNTS = `
SELECT count(*) AS rows_read,
  count(*) FILTER (WHERE current_cents > 0) AS positive_ceiling,
  count(*) FILTER (WHERE current_cents > 0 AND spent_cents > current_cents) AS above,
  count(*) FILTER (WHERE current_cents > 0 AND spent_cents = current_cents) AS exactly_equal,
  count(*) FILTER (WHERE current_cents > 0 AND spent_cents > 0 AND spent_cents < current_cents) AS below_with_spending,
  count(*) FILTER (WHERE current_cents > 0 AND spent_cents = 0) AS zero_spending,
  count(*) FILTER (WHERE current_cents > 0 AND spent_cents IS NULL) AS spending_unavailable,
  count(*) FILTER (WHERE current_cents > 0 AND spent_cents < 0) AS negative_spending
FROM ceiling_checkbook`;

const CONTRACT_FIELDS = "checkbook_row_index, contract_id, agency, vendor, method, document_code, current_cents, spent_cents";
const ABOVE = `
WITH checkbook_unique AS (
  SELECT id_key FROM ceiling_checkbook WHERE id_key IS NOT NULL GROUP BY id_key HAVING count(*) = 1
)
SELECT ${CONTRACT_FIELDS}, c.spent_cents - c.current_cents AS excess_cents,
  1.0 * c.spent_cents / c.current_cents AS spent_to_ceiling_ratio,
  p.passport_row_index, p.passport_current_cents,
  CASE
    WHEN p.passport_current_cents IS NULL THEN 'no_unique_passport_match'
    WHEN c.spent_cents <= p.passport_current_cents THEN 'within_passport_amount'
    ELSE 'above_both_amounts'
  END AS passport_comparison,
  CASE
    WHEN p.passport_row_index IS NULL THEN 'no_unique_id_pair'
    WHEN p.passport_current_cents IS NULL THEN 'passport_amount_unavailable'
  END AS passport_comparison_reason
FROM ceiling_checkbook c
LEFT JOIN checkbook_unique u ON c.id_key = u.id_key
LEFT JOIN ceiling_passport_unique p ON p.id_key = u.id_key
WHERE c.current_cents > 0 AND c.spent_cents > c.current_cents
ORDER BY excess_cents DESC, contract_id, checkbook_row_index`;

const LOAD_ENDED = `
CREATE TEMP TABLE ceiling_ended AS
SELECT ${CONTRACT_FIELDS}, start_date, end_date, registration_date,
  CASE WHEN registration_date > end_date THEN '${GROUPS[0]}'
    WHEN julianday(end_date) - julianday(registration_date) <= ${LAST_TERM_DAYS} THEN '${GROUPS[1]}'
    ELSE '${GROUPS[2]}' END AS registration_group,
  CAST(julianday(:reading_date) - julianday(end_date) AS INTEGER) AS days_past_end
FROM ceiling_checkbook
WHERE current_cents > 0 AND end_date IS NOT NULL AND registration_date IS NOT NULL
  AND start_date IS NOT end_date AND document_code = :ordinary_code
  AND julianday(:reading_date) - julianday(end_date) > :ended_days;
`;

const ENDED_COUNTS = `count(*) AS denominator,
  count(*) FILTER (WHERE spent_cents = 0) AS zero_spending,
  count(*) FILTER (WHERE spent_cents IS NULL) AS spending_unavailable,
  count(*) FILTER (WHERE spent_cents < 0) AS negative_spending,
  1.0 * count(*) FILTER (WHERE spent_cents = 0) / count(*) AS share,
  coalesce(sum(current_cents) FILTER (WHERE spent_cents = 0), 0) AS unused_ceiling_cents`;

const EXCLUSIONS = Object.entries(reasons).map(([reason, condition]) => `
SELECT ${CONTRACT_FIELDS}, start_date, end_date, registration_date, '${reason}' AS reason
FROM ceiling_checkbook WHERE ${condition}`).join(" UNION ALL ") + " ORDER BY checkbook_row_index, reason";

const CSV_COLUMNS = [
  "schema", "record_type", "reading_date", "checkbook_observed_at", "passport_observed_at",
  "checkbook_row_index", "contract_id", "agency", "vendor", "method", "document_code", "current_cents", "spent_cents",
  "excess_cents", "spent_to_ceiling_ratio", "passport_row_index",
  "passport_current_cents", "passport_comparison", "passport_comparison_reason", "start_date", "end_date",
  "registration_date", "days_past_end", "registration_group", "denominator", "zero_spending",
  "spending_unavailable", "negative_spending", "share", "unused_ceiling_cents", "reason",
];

function csvRow(record) {
  return CSV_COLUMNS.map((column) => csvCell(record[column])).join(",");
}

function csvRows(rows, record_type) {
  return rows.map((row) => csvRow({ ...row, record_type, schema: CONTRACT_CEILING_USE_SCHEMA }));
}

function observationDate(sourceDate, manifestDate, label) {
  if (sourceDate && manifestDate && String(sourceDate).slice(0, 10) !== String(manifestDate).slice(0, 10)) {
    throw new ContractCeilingUseError("input_mismatch", `The manifest and source document state different ${label} dates.`);
  }
  const date = sourceDate || manifestDate;
  return typeof date === "string" && parseIsoDate(date.slice(0, 10)) ? date : null;
}

/** Build deterministic exports using an empty caller-supplied SQLite database. */
export function buildContractCeilingUse({ database, document, release = {}, endedDays = DEFAULT_ENDED_DAYS }) {
  if (!Number.isSafeInteger(endedDays) || endedDays < 0) {
    throw new ContractCeilingUseError("invalid_arguments", "Ended days must be a non-negative safe integer.");
  }
  if (!database.prepare("SELECT json_valid(?) AS valid").get(document).valid) {
    throw new ContractCeilingUseError("input_invalid", "The release document is not valid JSON.");
  }
  const meta = database.prepare(`SELECT
    json_type(:document, '${checkbook.rows_path}') AS checkbook_rows,
    json_type(:document, '${passport.rows_path}') AS passport_rows,
    json_extract(:document, '${checkbook.observed_at_path}') AS checkbook_date,
    json_extract(:document, '${passport.observed_at_path}') AS passport_date,
    json_extract(:document, '$.observed_on') AS reading_date`).get({ document });
  if (meta.checkbook_rows !== "array" || meta.passport_rows !== "array") {
    throw new ContractCeilingUseError("input_incomplete", "The release must contain both contract row arrays.");
  }
  const checkbookDate = observationDate(meta.checkbook_date, release.source_dates?.checkbook, "Checkbook");
  const passportDate = observationDate(meta.passport_date, release.source_dates?.passport, "PASSPort");
  const readingDate = parseIsoDate(meta.reading_date ?? checkbookDate?.slice(0, 10));
  if (!readingDate || !checkbookDate) {
    throw new ContractCeilingUseError("input_incomplete", "The release must state a valid reading date and Checkbook source date.");
  }

  database.function("ceiling_id", { deterministic: true }, (value) => normalizeContractId(value) || null);
  database.function("ceiling_date", { deterministic: true }, parseIsoDate);
  database.function("ceiling_cents", { deterministic: true }, (value) => {
    const cents = registeredAmountCents(value);
    return Number.isSafeInteger(cents) ? BigInt(cents) : null;
  });
  database.prepare(LOAD_CHECKBOOK).run({ document });
  database.prepare(LOAD_PASSPORT).run({ document });
  database.exec("CREATE INDEX ceiling_checkbook_id ON ceiling_checkbook(id_key); CREATE UNIQUE INDEX ceiling_passport_id ON ceiling_passport_unique(id_key);");
  database.prepare(LOAD_ENDED).run({ reading_date: readingDate, ended_days: endedDays, ordinary_code: ORDINARY_CODE });

  const dates = { reading_date: readingDate, checkbook_observed_at: checkbookDate, passport_observed_at: passportDate };
  const above = database.prepare(ABOVE).all().map((row) => ({ ...dates, ...row }));
  const ended = database.prepare(`SELECT *, current_cents AS unused_ceiling_cents
    FROM ceiling_ended WHERE spent_cents = 0
    ORDER BY registration_group, unused_ceiling_cents DESC, contract_id, checkbook_row_index`).all()
    .map((row) => ({ ...dates, ...row }));
  const groupCounts = new Map(database.prepare(`SELECT registration_group, ${ENDED_COUNTS}
    FROM ceiling_ended GROUP BY registration_group`).all().map((row) => [row.registration_group, row]));
  const groups = GROUPS.map((registration_group) => ({
    ...dates, registration_group, denominator: 0, zero_spending: 0, spending_unavailable: 0,
    negative_spending: 0, share: null, unused_ceiling_cents: 0, ...groupCounts.get(registration_group),
  }));
  const exclusions = database.prepare(EXCLUSIONS).all({ ordinary_code: ORDINARY_CODE }).map((row) => ({ ...dates, ...row }));
  const coverage = {
    ...database.prepare(COUNTS).get(),
    excess_cents: above.reduce((total, row) => total + row.excess_cents, 0),
    ended: { ...database.prepare(`SELECT ${ENDED_COUNTS} FROM ceiling_ended`).get() },
    passport_comparisons: { within_passport_amount: 0, above_both_amounts: 0, no_unique_passport_match: 0 },
    exclusions_by_reason: Object.fromEntries(Object.keys(reasons).map((reason) => [reason, 0])),
  };
  for (const row of above) coverage.passport_comparisons[row.passport_comparison]++;
  for (const row of exclusions) coverage.exclusions_by_reason[row.reason]++;

  const method = {
    ended_days: endedDays,
    last_term_days: LAST_TERM_DAYS,
    ordinary_document_codes: [ORDINARY_CODE],
    scope: "The spending comparison uses all Checkbook rows with a positive current ceiling. The ended measure uses ordinary contracts (CT1) with a positive ceiling, a stated end and registration date, and an end more than the threshold number of civil days before the reading. Same-day terms are excluded from the ended measure. Assignments can be recorded with a same-day term.",
    registration_timing: "After end is strictly later than the end date. The last 30 days include registration on the end date and exactly 30 days before it.",
    spending: "Amounts are integer cents. Only a published zero counts as no recorded spending. The ended denominator includes eligible contracts with unknown or negative spending, counted separately. Exclusion reasons may overlap. Dates unavailable or invalid are treated as missing for eligibility.",
    passport: "The PASSPort comparison requires exactly one row on each side for the trimmed, uppercased contract ID with hyphens removed and a usable PASSPort amount. A missing amount has a separate reason. The sources were observed separately.",
    interpretation: "A registered amount is a ceiling. It is neither a budget nor an obligation to spend. Payment after the term for earlier work is ordinary. These observations are leads for further reporting.",
  };
  const report = { schema: CONTRACT_CEILING_USE_SCHEMA, release, sources: dates, method, coverage, groups, above, ended, exclusions };
  const csv = [CSV_COLUMNS.join(","), ...csvRows(above, "above"), ...csvRows(ended, "ended"),
    ...csvRows(groups, "group"), ...csvRows(exclusions, "exclusion")];
  return { report, json: `${JSON.stringify(report, null, 2)}\n`, csv: `${csv.join("\n")}\n` };
}

/** Read a v1 JSON export. */
export function readContractCeilingUse(text) {
  const report = JSON.parse(text);
  if (report?.schema !== CONTRACT_CEILING_USE_SCHEMA) {
    throw new ContractCeilingUseError("unsupported_schema", "Unsupported contract ceiling use schema.");
  }
  return report;
}
