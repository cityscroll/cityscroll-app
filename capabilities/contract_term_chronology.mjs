import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { registrationLagDaysBetween } from "./analytical_projection.mjs";

export const CONTRACT_TERM_CHRONOLOGY_SCHEMA = "cityscroll.contract_term_registration_chronology.v1";

export const TERM_STRATA = Object.freeze([
  "eligible",
  "strictly_post_term",
  "post_term_at_most_30_days_after_start",
  "version_one_multiday_non_assignment",
  "end_day",
  "same_day",
  "over_thirty",
  "negative_lag",
  "short_term",
  "assignment",
  "later_version",
]);

export const EXCLUSION_REASONS = Object.freeze([
  "duplicate_identity",
  "subvendor_only",
  "not_prime_owned",
  "undocumented_date_ownership",
  "ambiguous_version",
  "conflicting_dates",
  "missing_dates",
  "impossible_dates",
  "inverted_dates",
  "missing_identity",
]);

const KIND_RANK = Object.freeze({
  service_start: 1,
  service_end: 2,
  registration: 3,
  received: 4,
  passport_start: 5,
  passport_end: 6,
  passport_registration: 7,
  publication: 8,
});

const DATE_OK = (column) => `date(${column}) = ${column}`;

const ISO_FROM_PASSPORT = (column) => `
  CASE
    WHEN ${DATE_OK(column)} THEN ${column}
    WHEN ${column} GLOB '??/??/????'
      THEN substr(${column}, 7, 4) || '-' || substr(${column}, 1, 2) || '-' || substr(${column}, 4, 2)
    ELSE NULL
  END
`;

export class ContractTermReleaseError extends Error {
  constructor(message, code = "invalid_release") {
    super(message);
    this.name = "ContractTermReleaseError";
    this.code = code;
  }
}

function sealBytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function containedPath(root, relativePath) {
  const relative = String(relativePath || "");
  if (!relative || relative.startsWith("/") || relative.includes("\0")) {
    throw new ContractTermReleaseError(`release path is not relative: ${relative}`, "incomplete_input");
  }
  const full = resolve(root, relative);
  const rootWithSep = root.endsWith(sep) ? root : root + sep;
  if (full !== root && !full.startsWith(rootWithSep)) {
    throw new ContractTermReleaseError(`release path escapes the input directory: ${relative}`, "incomplete_input");
  }
  return full;
}

function assertManifestInput(root, name, entry) {
  if (!entry || typeof entry !== "object") {
    throw new ContractTermReleaseError(`manifest input ${name} is incomplete`, "incomplete_input");
  }
  const relative = entry.path;
  const base = String(relative || "").split("/").pop();
  if (base === "comparison.csv") {
    throw new ContractTermReleaseError("comparison CSV files are not chronology inputs", "comparison_csv_refused");
  }
  const full = containedPath(root, relative);
  let info;
  try {
    info = statSync(full);
  } catch {
    throw new ContractTermReleaseError(`missing release file ${relative}`, "incomplete_input");
  }
  if (!info.isFile()) {
    throw new ContractTermReleaseError(`release path is not a file: ${relative}`, "incomplete_input");
  }
  if (Number(entry.bytes) !== info.size) {
    throw new ContractTermReleaseError(
      `byte count mismatch for ${relative}: manifest ${entry.bytes}, file ${info.size}`,
      "integrity",
    );
  }
  const bytes = readFileSync(full);
  const digest = sealBytes(bytes);
  if (String(entry.sha256 || "").toLowerCase() !== digest) {
    throw new ContractTermReleaseError(`sha256 mismatch for ${relative}`, "integrity");
  }
  return { name, relative, full, bytes, digest, release: entry.release || null, role: entry.role || null };
}

// Each manifest input declares its own role. The reader is offline and
// publisher-neutral, so it never infers a role from a publisher's file name:
// the manifest that freezes the release names each input's role explicitly.
function inferRole(input) {
  return input.role ? String(input.role) : "unclassified";
}

function readJsonInput(input) {
  try {
    return JSON.parse(input.bytes.toString("utf8"));
  } catch {
    throw new ContractTermReleaseError(`release file is not JSON: ${input.relative}`, "incomplete_input");
  }
}

export function loadVersionedRelease(inputDir) {
  const root = resolve(inputDir);
  let manifestRaw;
  try {
    manifestRaw = readFileSync(resolve(root, "manifest.json"));
  } catch {
    throw new ContractTermReleaseError("manifest.json is missing", "incomplete_input");
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestRaw.toString("utf8"));
  } catch {
    throw new ContractTermReleaseError("manifest.json is not JSON", "incomplete_input");
  }
  const declared = manifest?.inputs;
  if (!declared || typeof declared !== "object" || Array.isArray(declared)) {
    throw new ContractTermReleaseError("manifest inputs are incomplete", "incomplete_input");
  }
  const names = Object.keys(declared).sort();
  const inputs = [];
  for (const name of names) inputs.push(assertManifestInput(root, name, declared[name]));
  let spine = null;
  let notices = null;
  const startOnly = [];
  for (const input of inputs) {
    const role = inferRole(input);
    input.resolvedRole = role;
    if (role === "checkbook_prime_slices") {
      if (spine) throw new ContractTermReleaseError("more than one prime-slice source is declared", "ambiguous_release");
      spine = input;
    } else if (role === "award_notices") {
      if (notices) throw new ContractTermReleaseError("more than one award-notice source is declared", "ambiguous_release");
      notices = input;
    } else if (role === "start_only_projection") {
      startOnly.push(input.relative);
    }
  }
  if (!spine) throw new ContractTermReleaseError("prime-slice source is missing", "incomplete_input");
  const spineDocument = readJsonInput(spine);
  const checkbookRows = spineDocument?.rows?.checkbook_contracts;
  if (!Array.isArray(checkbookRows)) {
    throw new ContractTermReleaseError("prime-slice source has no checkbook contract rows", "incomplete_input");
  }
  const passportRows = spineDocument?.rows?.passport_contracts;
  const passportState = Array.isArray(passportRows) ? "present" : "unavailable";
  let noticeDocument = null;
  let publicationState = "unavailable";
  if (notices) {
    noticeDocument = readJsonInput(notices);
    if (!Array.isArray(noticeDocument?.rows)) {
      throw new ContractTermReleaseError("award-notice source has no rows", "incomplete_input");
    }
    publicationState = "present";
  }
  return {
    root,
    manifest,
    inputs,
    spine,
    spineDocument,
    notices,
    noticeDocument,
    startOnly,
    releaseId: spine.release || spine.digest,
    passportState,
    publicationState,
  };
}

function scopeClause(filters) {
  return {
    sql: `
      (? = '' OR agency = ?)
      AND (? = '' OR contract_id = ?)
      AND (? = '' OR version_text = ?)
    `,
    params: [
      filters.agency, filters.agency,
      filters.contractId, filters.contractId,
      filters.version, filters.version,
    ],
  };
}

function stratumClause(stratum) {
  if (!stratum) return "1 = 1";
  const eligible = "exclusion_reason IS NULL";
  const flags = {
    eligible,
    strictly_post_term: `${eligible} AND strictly_post_term = 1`,
    post_term_at_most_30_days_after_start: `${eligible} AND post_term_at_most_30 = 1`,
    version_one_multiday_non_assignment: `${eligible} AND version_one_cut = 1`,
    end_day: `${eligible} AND end_day = 1`,
    same_day: `${eligible} AND same_day = 1`,
    over_thirty: `${eligible} AND over_thirty = 1`,
    negative_lag: `${eligible} AND negative_lag = 1`,
    short_term: `${eligible} AND short_term = 1`,
    assignment: `${eligible} AND assignment = 1`,
    later_version: `${eligible} AND later_version = 1`,
  };
  const clause = flags[stratum];
  if (!clause) throw new ContractTermReleaseError(`unknown stratum ${stratum}`, "unknown_stratum");
  return clause;
}

function loadDatabase(release) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE checkbook (
      source_row INTEGER PRIMARY KEY,
      contract_id TEXT,
      version_text TEXT,
      agency TEXT,
      vendor TEXT,
      pin TEXT,
      award_method TEXT,
      purpose TEXT,
      amount REAL,
      start_raw TEXT,
      end_raw TEXT,
      registered_raw TEXT,
      received_raw TEXT,
      owner TEXT,
      conflict_start INTEGER,
      conflict_reg INTEGER,
      prime_slices INTEGER,
      sub_slices INTEGER
    );
    CREATE INDEX checkbook_pin ON checkbook(pin);
    CREATE INDEX checkbook_identity ON checkbook(contract_id, version_text, source_row);
    CREATE TABLE passport (
      source_row INTEGER PRIMARY KEY,
      epin TEXT,
      ctr_id TEXT,
      contract_id TEXT,
      registration_raw TEXT,
      start_raw TEXT,
      end_raw TEXT
    );
    CREATE INDEX passport_epin ON passport(epin);
    CREATE TABLE notices (
      source_row INTEGER PRIMARY KEY,
      pin TEXT,
      notice_type TEXT,
      start_raw TEXT,
      request_id TEXT
    );
    CREATE INDEX notices_pin ON notices(pin);
  `);
  db.prepare(`
    INSERT INTO checkbook (
      source_row, contract_id, version_text, agency, vendor, pin, award_method, purpose, amount,
      start_raw, end_raw, registered_raw, received_raw, owner, conflict_start, conflict_reg,
      prime_slices, sub_slices
    )
    SELECT
      CAST(key AS INTEGER),
      json_extract(value, '$.prime_contract_id'),
      CAST(json_extract(value, '$.contract_version') AS TEXT),
      json_extract(value, '$.agency'),
      json_extract(value, '$.prime_vendor'),
      json_extract(value, '$.pin'),
      json_extract(value, '$.award_method'),
      json_extract(value, '$.purpose'),
      json_extract(value, '$.current'),
      json_extract(value, '$.start'),
      json_extract(value, '$.end'),
      json_extract(value, '$.registered'),
      json_extract(value, '$.received'),
      json_extract(value, '$.date_ownership.owner'),
      CASE json_extract(value, '$.date_ownership.conflicting_start_date_observations') WHEN 1 THEN 1 WHEN 'true' THEN 1 ELSE 0 END,
      CASE json_extract(value, '$.date_ownership.conflicting_registration_date_observations') WHEN 1 THEN 1 WHEN 'true' THEN 1 ELSE 0 END,
      CAST(IFNULL(json_extract(value, '$.slice_counts.prime'), 0) AS INTEGER),
      CAST(IFNULL(json_extract(value, '$.slice_counts.subvendor'), 0) AS INTEGER)
    FROM json_each(?, '$.rows.checkbook_contracts')
  `).run(release.spine.bytes.toString("utf8"));
  if (release.passportState === "present") {
    db.prepare(`
      INSERT INTO passport (source_row, epin, ctr_id, contract_id, registration_raw, start_raw, end_raw)
      SELECT
        CAST(key AS INTEGER),
        json_extract(value, '$.epin_norm'),
        json_extract(value, '$.ctr_id'),
        json_extract(value, '$.contract_id'),
        json_extract(value, '$.registration_date'),
        json_extract(value, '$.start_date'),
        json_extract(value, '$.end_date')
      FROM json_each(?, '$.rows.passport_contracts')
    `).run(release.spine.bytes.toString("utf8"));
  }
  if (release.publicationState === "present") {
    db.prepare(`
      INSERT INTO notices (source_row, pin, notice_type, start_raw, request_id)
      SELECT
        CAST(key AS INTEGER),
        json_extract(value, '$.pin'),
        json_extract(value, '$.type_of_notice_description'),
        substr(json_extract(value, '$.start_date'), 1, 10),
        json_extract(value, '$.request_id')
      FROM json_each(?)
    `).run(JSON.stringify(release.noticeDocument.rows));
  }
  const passportIso = (column) => {
    const converted = `(${ISO_FROM_PASSPORT(column)})`;
    return `CASE WHEN ${DATE_OK(converted)} THEN ${converted} ELSE NULL END`;
  };
  db.exec(`
    CREATE TABLE passport_by_pin AS
    SELECT
      epin AS pin,
      COUNT(*) AS row_count,
      MIN(source_row) AS source_row,
      CASE WHEN COUNT(DISTINCT registration_iso) = 1 THEN MIN(registration_iso) ELSE NULL END AS registration_iso,
      CASE WHEN COUNT(DISTINCT start_iso) = 1 THEN MIN(start_iso) ELSE NULL END AS start_iso,
      CASE WHEN COUNT(DISTINCT end_iso) = 1 THEN MIN(end_iso) ELSE NULL END AS end_iso,
      CASE WHEN COUNT(DISTINCT ctr_id) = 1 THEN MIN(ctr_id) ELSE NULL END AS ctr_id,
      CASE
        WHEN COUNT(DISTINCT registration_iso) > 1 OR COUNT(DISTINCT start_iso) > 1 OR COUNT(DISTINCT end_iso) > 1 THEN 'ambiguous'
        ELSE 'sourced'
      END AS link_state
    FROM (
      SELECT
        source_row,
        epin,
        ctr_id,
        ${passportIso("registration_raw")} AS registration_iso,
        ${passportIso("start_raw")} AS start_iso,
        ${passportIso("end_raw")} AS end_iso
      FROM passport
      WHERE epin IS NOT NULL AND trim(epin) <> ''
    )
    GROUP BY epin;

    CREATE TABLE notice_by_pin AS
    SELECT
      pin,
      COUNT(*) AS row_count,
      MIN(source_row) AS source_row,
      MIN(request_id) AS request_id,
      CASE WHEN COUNT(DISTINCT start_iso) = 1 THEN MIN(start_iso) ELSE NULL END AS start_iso,
      CASE WHEN COUNT(DISTINCT start_iso) > 1 THEN 'ambiguous' ELSE 'sourced' END AS link_state
    FROM (
      SELECT source_row, pin, request_id,
        CASE WHEN ${DATE_OK("start_raw")} THEN start_raw ELSE NULL END AS start_iso
      FROM notices
      WHERE lower(notice_type) = 'award' AND pin IS NOT NULL AND trim(pin) <> ''
    )
    GROUP BY pin;

    CREATE TABLE classified AS
    SELECT
      c.*,
      CASE
        WHEN trim(IFNULL(c.contract_id, '')) = '' THEN 'missing_identity'
        WHEN ROW_NUMBER() OVER (
          PARTITION BY c.contract_id, IFNULL(c.version_text, '')
          ORDER BY c.source_row
        ) > 1 THEN 'duplicate_identity'
        WHEN c.owner = 'subvendor_slice' OR (c.prime_slices = 0 AND c.sub_slices > 0) THEN 'subvendor_only'
        WHEN c.owner IS NULL OR trim(c.owner) = '' THEN 'undocumented_date_ownership'
        WHEN c.owner <> 'prime_vendor_slice' THEN 'not_prime_owned'
        WHEN NOT (
          c.version_text GLOB '[0-9]*'
          AND printf('%d', CAST(c.version_text AS INTEGER)) = c.version_text
          AND CAST(c.version_text AS INTEGER) >= 0
        ) THEN 'ambiguous_version'
        WHEN c.conflict_start = 1 OR c.conflict_reg = 1 THEN 'conflicting_dates'
        WHEN trim(IFNULL(c.start_raw, '')) = '' OR trim(IFNULL(c.end_raw, '')) = '' OR trim(IFNULL(c.registered_raw, '')) = '' THEN 'missing_dates'
        WHEN NOT (${DATE_OK("c.start_raw")} AND ${DATE_OK("c.end_raw")} AND ${DATE_OK("c.registered_raw")}) THEN 'impossible_dates'
        WHEN c.end_raw < c.start_raw THEN 'inverted_dates'
        ELSE NULL
      END AS exclusion_reason,
      CASE WHEN ${DATE_OK("c.start_raw")} AND ${DATE_OK("c.registered_raw")}
        THEN CAST(julianday(c.registered_raw) - julianday(c.start_raw) AS INTEGER) ELSE NULL END AS days_from_start,
      CASE WHEN ${DATE_OK("c.end_raw")} AND ${DATE_OK("c.registered_raw")}
        THEN CAST(julianday(c.registered_raw) - julianday(c.end_raw) AS INTEGER) ELSE NULL END AS days_from_end,
      CASE WHEN ${DATE_OK("c.start_raw")} AND ${DATE_OK("c.end_raw")}
        THEN CAST(julianday(c.end_raw) - julianday(c.start_raw) AS INTEGER) ELSE NULL END AS term_length_days
    FROM checkbook c;

    CREATE TABLE flagged AS
    SELECT
      classified.*,
      CASE WHEN exclusion_reason IS NULL AND days_from_end > 0 THEN 1 ELSE 0 END AS strictly_post_term,
      CASE WHEN exclusion_reason IS NULL AND days_from_end = 0 THEN 1 ELSE 0 END AS end_day,
      CASE WHEN exclusion_reason IS NULL AND days_from_start = 0 THEN 1 ELSE 0 END AS same_day,
      CASE WHEN exclusion_reason IS NULL AND days_from_start > 30 THEN 1 ELSE 0 END AS over_thirty,
      CASE WHEN exclusion_reason IS NULL AND days_from_start < 0 THEN 1 ELSE 0 END AS negative_lag,
      CASE WHEN exclusion_reason IS NULL AND term_length_days <= 1 THEN 1 ELSE 0 END AS short_term,
      CASE WHEN exclusion_reason IS NULL AND instr(upper(IFNULL(award_method, '')), 'ASSIGNMENT') > 0 THEN 1 ELSE 0 END AS assignment,
      CASE WHEN exclusion_reason IS NULL AND CAST(version_text AS INTEGER) > 1 THEN 1 ELSE 0 END AS later_version,
      CASE WHEN exclusion_reason IS NULL AND days_from_end > 0 AND days_from_start <= 30 THEN 1 ELSE 0 END AS post_term_at_most_30,
      CASE
        WHEN exclusion_reason IS NULL
          AND days_from_end > 0
          AND CAST(version_text AS INTEGER) = 1
          AND term_length_days > 1
          AND instr(upper(IFNULL(award_method, '')), 'ASSIGNMENT') = 0
        THEN 1 ELSE 0
      END AS version_one_cut
    FROM classified;
  `);
  return db;
}

function countValue(row, key) {
  const value = row[key];
  return value == null ? 0 : Number(value);
}

function coverageFrom(db, filters) {
  const scope = scopeClause(filters);
  const totals = db.prepare(`
    SELECT
      COUNT(*) AS selected_row_count,
      SUM(CASE WHEN exclusion_reason IS NULL THEN 1 ELSE 0 END) AS eligible_contract_count,
      SUM(strictly_post_term) AS strictly_post_term,
      SUM(post_term_at_most_30) AS post_term_at_most_30_days_after_start,
      SUM(version_one_cut) AS version_one_multiday_non_assignment,
      SUM(end_day) AS end_day,
      SUM(same_day) AS same_day,
      SUM(over_thirty) AS over_thirty,
      SUM(negative_lag) AS negative_lag,
      SUM(short_term) AS short_term,
      SUM(assignment) AS assignment,
      SUM(later_version) AS later_version
    FROM flagged
    WHERE ${scope.sql}
  `).get(...scope.params);
  const exclusionCounts = {};
  for (const reason of EXCLUSION_REASONS) exclusionCounts[reason] = 0;
  const exclusionRows = db.prepare(`
    SELECT exclusion_reason AS reason, COUNT(*) AS count
    FROM flagged
    WHERE exclusion_reason IS NOT NULL AND ${scope.sql}
    GROUP BY exclusion_reason
    ORDER BY exclusion_reason
  `).all(...scope.params);
  for (const row of exclusionRows) exclusionCounts[row.reason] = Number(row.count);
  return {
    selected_row_count: countValue(totals, "selected_row_count"),
    eligible_contract_count: countValue(totals, "eligible_contract_count"),
    exclusion_counts: exclusionCounts,
    denominators: {
      eligible: {
        count: countValue(totals, "eligible_contract_count"),
        definition: "One prime-owned exact version with valid, non-conflicting start, end, and registration dates.",
      },
      strictly_post_term: {
        count: countValue(totals, "strictly_post_term"),
        definition: "Eligible registration date is strictly after the stated end date.",
      },
      post_term_at_most_30_days_after_start: {
        count: countValue(totals, "post_term_at_most_30_days_after_start"),
        definition: "Strictly post-term and at most 30 calendar days after the stated start.",
      },
      version_one_multiday_non_assignment: {
        count: countValue(totals, "version_one_multiday_non_assignment"),
        definition: "Strictly post-term, exact version 1, term longer than one day, award method is not an assignment.",
      },
      end_day: {
        count: countValue(totals, "end_day"),
        definition: "Eligible registration falls on the stated end date and is outside the strictly post-term count.",
      },
      same_day: {
        count: countValue(totals, "same_day"),
        definition: "Eligible registration falls on the stated start date.",
      },
      over_thirty: {
        count: countValue(totals, "over_thirty"),
        definition: "Eligible registration is more than 30 calendar days after the stated start.",
      },
      negative_lag: {
        count: countValue(totals, "negative_lag"),
        definition: "Eligible registration is before the stated start. The signed lag is preserved.",
      },
      short_term: {
        count: countValue(totals, "short_term"),
        definition: "Eligible stated term is zero or one calendar day.",
      },
      assignment: {
        count: countValue(totals, "assignment"),
        definition: "Eligible award method contains ASSIGNMENT.",
      },
      later_version: {
        count: countValue(totals, "later_version"),
        definition: "Eligible exact version is greater than 1.",
      },
    },
  };
}

function eventObject(kind, date, source, state, locator) {
  return {
    kind,
    date: date || null,
    source,
    state,
    locator: locator || null,
    proves_work_performed: false,
    proves_missing_authorization: false,
  };
}

function eventsFor(row, release) {
  const events = [];
  if (row.exclusion_reason == null || row.days_from_start != null) {
    if (row.start_raw && registrationLagDaysBetween(row.start_raw, row.start_raw) === 0) {
      events.push(eventObject("service_start", row.start_raw, "checkbook_prime_slice", "sourced", {
        path: release.spine.relative, collection: "rows.checkbook_contracts", row_index: row.source_row,
      }));
    }
    if (row.end_raw && registrationLagDaysBetween(row.end_raw, row.end_raw) === 0) {
      events.push(eventObject("service_end", row.end_raw, "checkbook_prime_slice", "sourced", {
        path: release.spine.relative, collection: "rows.checkbook_contracts", row_index: row.source_row,
      }));
    }
    if (row.registered_raw && registrationLagDaysBetween(row.registered_raw, row.registered_raw) === 0) {
      events.push(eventObject("registration", row.registered_raw, "checkbook_prime_slice", "sourced", {
        path: release.spine.relative, collection: "rows.checkbook_contracts", row_index: row.source_row,
      }));
    }
  }
  const receivedLag = registrationLagDaysBetween(row.received_raw, row.received_raw);
  if (receivedLag === 0) {
    events.push(eventObject("received", row.received_raw, "checkbook_prime_slice", "sourced", {
      path: release.spine.relative, collection: "rows.checkbook_contracts", row_index: row.source_row,
    }));
  }
  if (release.passportState === "present" && row.passport_state === "sourced") {
    const locator = {
      path: release.spine.relative,
      collection: "rows.passport_contracts",
      row_index: row.passport_row,
    };
    if (row.passport_start) events.push(eventObject("passport_start", row.passport_start, "passport_public_exact_pin", "sourced", locator));
    if (row.passport_end) events.push(eventObject("passport_end", row.passport_end, "passport_public_exact_pin", "sourced", locator));
    if (row.passport_registered) events.push(eventObject("passport_registration", row.passport_registered, "passport_public_exact_pin", "sourced", locator));
  } else if (row.passport_state === "ambiguous") {
    events.push(eventObject("passport_registration", null, "passport_public_exact_pin", "ambiguous", null));
  }
  if (release.publicationState === "present" && row.notice_state === "sourced" && row.notice_date) {
    events.push(eventObject("publication", row.notice_date, "city_record_award_notice_exact_pin", "sourced", {
      path: release.notices.relative,
      collection: "rows",
      row_index: row.notice_row,
      request_id: row.notice_request_id,
    }));
  } else if (row.notice_state === "ambiguous") {
    events.push(eventObject("publication", null, "city_record_award_notice_exact_pin", "ambiguous", null));
  }
  events.sort((left, right) => {
    if (left.date == null && right.date != null) return 1;
    if (left.date != null && right.date == null) return -1;
    if (left.date !== right.date) return String(left.date).localeCompare(String(right.date));
    return (KIND_RANK[left.kind] || 99) - (KIND_RANK[right.kind] || 99);
  });
  return events;
}

function observationFrom(row, release) {
  const daysFromStart = registrationLagDaysBetween(row.registered_raw, row.start_raw);
  const daysFromEnd = registrationLagDaysBetween(row.registered_raw, row.end_raw);
  const termLength = registrationLagDaysBetween(row.end_raw, row.start_raw);
  if (row.days_from_start != null && daysFromStart !== row.days_from_start) {
    throw new ContractTermReleaseError(`signed start lag disagreed for ${row.contract_id}`, "lag_mismatch");
  }
  if (row.days_from_end != null && daysFromEnd !== row.days_from_end) {
    throw new ContractTermReleaseError(`signed end lag disagreed for ${row.contract_id}`, "lag_mismatch");
  }
  if (row.term_length_days != null && termLength !== row.term_length_days) {
    throw new ContractTermReleaseError(`term length disagreed for ${row.contract_id}`, "lag_mismatch");
  }
  let publicationState = release.publicationState === "present" ? "unknown" : "unavailable";
  if (row.notice_state === "sourced") publicationState = "sourced";
  if (row.notice_state === "ambiguous") publicationState = "ambiguous";
  let passportState = release.passportState === "present" ? "unknown" : "unavailable";
  if (row.passport_state === "sourced") passportState = "sourced";
  if (row.passport_state === "ambiguous") passportState = "ambiguous";
  const receivedState = registrationLagDaysBetween(row.received_raw, row.received_raw) === 0
    ? "sourced"
    : (row.received_raw ? "impossible" : "unknown");
  return {
    contract_id: row.contract_id,
    contract_version: row.version_text,
    agency: row.agency,
    prime_vendor: row.vendor,
    pin: row.pin,
    award_method: row.award_method,
    purpose: row.purpose,
    registered_amount: row.amount,
    source: {
      release_id: release.releaseId,
      path: release.spine.relative,
      collection: "rows.checkbook_contracts",
      row_index: row.source_row,
      index_base: 0,
    },
    date_ownership: row.owner,
    dates: {
      start: row.start_raw,
      end: row.end_raw,
      registered: row.registered_raw,
      received: row.received_raw,
    },
    days_from_start: daysFromStart,
    days_from_end: daysFromEnd,
    term_length_days: termLength,
    flags: {
      strictly_post_term: row.strictly_post_term === 1,
      post_term_at_most_30_days_after_start: row.post_term_at_most_30 === 1,
      version_one_multiday_non_assignment: row.version_one_cut === 1,
      end_day: row.end_day === 1,
      same_day: row.same_day === 1,
      over_thirty: row.over_thirty === 1,
      negative_lag: row.negative_lag === 1,
      short_term: row.short_term === 1,
      assignment: row.assignment === 1,
      later_version: row.later_version === 1,
    },
    cohort_status: row.exclusion_reason ? "excluded" : "eligible",
    exclusion_reason: row.exclusion_reason,
    linked: {
      publication_state: publicationState,
      passport_state: passportState,
      passport_ctr_id: row.passport_ctr || null,
      received_state: receivedState,
      signature_state: "unavailable",
      authorization_state: "unavailable",
    },
    events: eventsFor(row, release),
    registration_interval_proves: {
      work_performed: false,
      missing_authorization: false,
    },
  };
}

const OBSERVATION_SQL = `
  SELECT
    flagged.*,
    passport_by_pin.link_state AS passport_state,
    passport_by_pin.registration_iso AS passport_registered,
    passport_by_pin.start_iso AS passport_start,
    passport_by_pin.end_iso AS passport_end,
    passport_by_pin.source_row AS passport_row,
    passport_by_pin.ctr_id AS passport_ctr,
    notice_by_pin.link_state AS notice_state,
    notice_by_pin.start_iso AS notice_date,
    notice_by_pin.source_row AS notice_row,
    notice_by_pin.request_id AS notice_request_id
  FROM flagged
  LEFT JOIN passport_by_pin
    ON passport_by_pin.pin = flagged.pin AND trim(IFNULL(flagged.pin, '')) <> ''
  LEFT JOIN notice_by_pin
    ON notice_by_pin.pin = flagged.pin AND trim(IFNULL(flagged.pin, '')) <> ''
`;

export function buildContractTermChronology(inputDir, options = {}) {
  const filters = {
    agency: String(options.agency || ""),
    contractId: String(options.contractId || ""),
    version: String(options.version || ""),
  };
  const stratum = String(options.stratum || "");
  if (stratum && !TERM_STRATA.includes(stratum)) {
    throw new ContractTermReleaseError(`unknown stratum ${stratum}`, "unknown_stratum");
  }
  const release = loadVersionedRelease(inputDir);
  const db = loadDatabase(release);
  const scope = scopeClause(filters);
  const coverage = coverageFrom(db, filters);
  const where = `${scope.sql} AND (${stratumClause(stratum)})`;
  const rows = db.prepare(`
    ${OBSERVATION_SQL}
    WHERE ${where}
    ORDER BY flagged.contract_id, flagged.version_text, flagged.source_row
  `).all(...scope.params);
  const observations = [];
  for (const row of rows) observations.push(observationFrom(row, release));
  db.close();
  const exclusionTotal = EXCLUSION_REASONS.reduce((sum, reason) => sum + coverage.exclusion_counts[reason], 0);
  if (exclusionTotal + coverage.eligible_contract_count !== coverage.selected_row_count) {
    throw new ContractTermReleaseError("coverage counted a row more than once", "double_count");
  }
  return {
    schema: CONTRACT_TERM_CHRONOLOGY_SCHEMA,
    release: {
      id: release.releaseId,
      app_revision: release.manifest.app_revision || null,
      checkbook_observed_at: release.manifest.checkbook || null,
      passport_vintage: release.manifest.passport || null,
      row_indexing: release.manifest.row_indexing || "Zero-based within named rows array",
      inputs: release.inputs.map((input) => ({
        name: input.name,
        path: input.relative,
        sha256: input.digest,
        release: input.release,
        role: input.resolvedRole,
      })),
    },
    scope: {
      agency: filters.agency || null,
      contract_id: filters.contractId || null,
      contract_version: filters.version || null,
      stratum: stratum || null,
    },
    population: {
      term_source: "checkbook_prime_slices_with_end",
      identity: "prime_contract_id + exact contract_version",
      date_ownership: "prime_vendor_slice",
      day_basis: "signed calendar days from date-only values, with no local time shift",
      lag_function: "registrationLagDaysBetween",
      start_only_analytical_projection: {
        status: "not_used",
        reason: "That projection compares registration with start and does not carry a service end.",
        paths: release.startOnly,
      },
    },
    event_families: {
      service_start: "checkbook_prime_slice",
      service_end: "checkbook_prime_slice",
      registration: "checkbook_prime_slice",
      received: "checkbook_prime_slice_when_dated",
      publication: release.publicationState === "present" ? "city_record_award_notice_exact_pin" : "unavailable",
      passport_registration: release.passportState === "present" ? "passport_public_exact_pin" : "unavailable",
      signature: "unavailable",
      authorization: "unavailable",
    },
    registration_interval: {
      proves_work_performed: false,
      proves_missing_authorization: false,
      statement: "A registration interval proves neither work performed nor missing authorization.",
    },
    coverage,
    exported_observation_count: observations.length,
    observations,
  };
}

function joinRow(values) {
  let line = "";
  for (let index = 0; index < values.length; index += 1) {
    if (index > 0) line += ",";
    line += spreadsheetCell(values[index]);
  }
  return line;
}

export function chronologyCsv(document) {
  const header = [
    "schema", "release_id", "source_path", "source_row", "contract_id", "contract_version",
    "agency", "prime_vendor", "pin", "award_method", "purpose", "registered_amount",
    "start", "end", "registered", "received",
    "days_from_start", "days_from_end", "term_length_days",
    "strictly_post_term", "post_term_at_most_30_days_after_start", "version_one_multiday_non_assignment",
    "end_day", "same_day", "over_thirty", "negative_lag", "short_term", "assignment", "later_version",
    "cohort_status", "exclusion_reason", "date_ownership",
    "publication_state", "passport_state", "passport_ctr_id", "received_state",
    "signature_state", "authorization_state", "events",
  ];
  const lines = [header.join(",")];
  for (const row of document.observations) {
    lines.push(joinRow([
      document.schema,
      document.release.id,
      row.source.path,
      row.source.row_index,
      row.contract_id,
      row.contract_version,
      row.agency,
      row.prime_vendor,
      row.pin,
      row.award_method,
      row.purpose,
      row.registered_amount,
      row.dates.start,
      row.dates.end,
      row.dates.registered,
      row.dates.received,
      row.days_from_start,
      row.days_from_end,
      row.term_length_days,
      row.flags.strictly_post_term,
      row.flags.post_term_at_most_30_days_after_start,
      row.flags.version_one_multiday_non_assignment,
      row.flags.end_day,
      row.flags.same_day,
      row.flags.over_thirty,
      row.flags.negative_lag,
      row.flags.short_term,
      row.flags.assignment,
      row.flags.later_version,
      row.cohort_status,
      row.exclusion_reason,
      row.date_ownership,
      row.linked.publication_state,
      row.linked.passport_state,
      row.linked.passport_ctr_id,
      row.linked.received_state,
      row.linked.signature_state,
      row.linked.authorization_state,
      JSON.stringify(row.events),
    ]));
  }
  return `${lines.join("\n")}\n`;
}

export function spreadsheetCell(value) {
  let text = value == null ? "" : String(value);
  const formula = text.startsWith("=") || text.startsWith("+") || text.startsWith("-") || text.startsWith("@")
    || text.startsWith("\t") || text.startsWith("\r");
  if (formula) text = `'${text}`;
  if (formula || text.includes(",") || text.includes("\"") || text.includes("\n") || text.includes("\r")) {
    return `"${text.replaceAll("\"", "\"\"")}"`;
  }
  return text;
}
