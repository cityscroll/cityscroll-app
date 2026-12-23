import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { REGISTRATION_BADGE_MIN_DAYS, registrationLagDaysBetween } from "./analytical_projection.mjs";
import { csvCell, normalizeContractId, parseIsoDate, parseUsDate } from "./contract_date_discrepancies.mjs";

export const SCHEMA = "contract-record-changes.v1";
export const FIELDS = {
  checkbook: ["contract_version", "current", "original", "spent", "start", "end", "registered",
    "prime_vendor", "award_method", "pin", "agency", "document_code"],
  passport: ["status", "award_amount", "current_amount", "paid_amount", "start_date", "end_date",
    "registration_date", "vendor", "procurement_method", "agency", "epin"],
};
const money = new Set(["current", "original", "spent", "award_amount", "current_amount", "paid_amount"]);
const dates = new Set(["start", "end", "registered", "start_date", "end_date", "registration_date"]);

function value(field, raw) {
  if (raw == null || raw === "") return null;
  if (!money.has(field)) return String(raw);
  const match = /^(-?)\$?(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2})0*)?$/.exec(String(raw).trim());
  if (!match) return null;
  const cents = Number(match[1] + match[2].replaceAll(",", "") + (match[3] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : null;
}

function timing(row) {
  const registered = parseIsoDate(row.registered) ?? parseUsDate(row.registration_date);
  const lag = registrationLagDaysBetween(registered, parseIsoDate(row.start) ?? parseUsDate(row.start_date));
  const endLag = registrationLagDaysBetween(registered, parseIsoDate(row.end) ?? parseUsDate(row.end_date));
  return {
    registered, lag,
    after_start: lag == null ? null : lag > 0,
    over_badge_minimum: lag == null ? null : lag > REGISTRATION_BADGE_MIN_DAYS,
    after_end: endLag == null ? null : endLag > 0,
  };
}

function pinChange(a, b) {
  const added = (base, next) => base && next?.startsWith(base) && /^[AC]\d{3}$/.test(next.slice(base.length));
  return added(a, b) ? "suffix_added" : added(b, a) ? "suffix_removed" : "other";
}

function eventDetails(before, after, field, changed, to) {
  const a = before.contract_version ?? null;
  const b = after.contract_version ?? null;
  const rose = /^\d+$/.test(a) && /^\d+$/.test(b) && Number(b) > Number(a);
  const event = {
    field, before: before[field], after: after[field], version_before: a, version_after: b,
    version_changed: a == null || b == null ? null : a !== b,
    version_rose_only: field === "contract_version" && rose && changed.length === 1,
    other_fields_changed: changed.filter((key) => key !== field),
  };
  if (field === "pin") event.pin_change = pinChange(before.pin, after.pin);
  if (dates.has(field)) {
    const left = timing(before);
    const right = timing(after);
    event.first_seen_after_registration = right.registered ? to > right.registered : null;
    event.timing_before = left;
    event.timing_after = right;
    event.tests_changed = ["after_start", "over_badge_minimum", "after_end"]
      .filter((key) => left[key] != null && right[key] != null && left[key] !== right[key]);
  }
  return event;
}

function canonicalObject(key, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((k) => [k, value[k]]));
}

// Store one row per normalized key. Keep ambiguous keys present for membership
// counts, but discard their payload so neither side can win a collision.
function ingest(db, release, source, ordinal, rows, day, passportDays) {
  const fields = FIELDS[source];
  const item = { release, source, date: day, rows: rows?.length ?? 0, ordinal };
  if (!Array.isArray(rows) || !rows.length) return { ...item, reason: "no_rows" };
  if (!rows.every((r) => r && fields.every((key) => Object.hasOwn(r, key)))) {
    return { ...item, reason: "unsupported_row_shape" };
  }
  if (!day) return { ...item, reason: "missing_source_date" };
  // Multiple releases can carry the same PASSPort pull. Its source day
  // identifies a single observation, even if the local selection changed.
  if (source === "passport") {
    if (passportDays.has(day)) return { ...item, reason: "same_source_date" };
    passportDays.add(day);
  }
  const records = [];
  for (const row of rows) {
    const raw = normalizeContractId(row.prime_contract_id) ? row.prime_contract_id : row.contract_id;
    const id = normalizeContractId(raw);
    const data = Object.fromEntries(fields.map((field) => [field, value(field, row[field])]));
    const full = JSON.stringify(row, canonicalObject);
    records.push(JSON.stringify([id, raw ?? null, data, createHash("sha256").update(full).digest("hex")]));
  }
  records.sort();
  item.digest = createHash("sha256").update(records.join("\n")).digest("hex");
  const insert = db.prepare(`INSERT INTO records VALUES (?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT(seq,id) DO UPDATE SET copies=copies+1, data=NULL, raw=NULL, start=NULL`);
  item.exclusions = [];
  let missing = 0;
  for (const text of records) {
    const [id, raw, data, checksum] = JSON.parse(text);
    if (!id) { missing++; continue; }
    insert.run(ordinal, id, String(raw), JSON.stringify(data), parseIsoDate(data.start), checksum);
  }
  if (missing) item.exclusions.push({ reason: "missing_contract_id", rows: missing });
  for (const row of db.prepare("SELECT id,copies FROM records WHERE seq=? AND copies>1 ORDER BY id").iterate(ordinal)) {
    item.exclusions.push({ reason: "duplicate_normalized_id", id: row.id, rows: row.copies });
  }
  item.window = source === "checkbook" ? db.prepare(
    "SELECT min(start) AS first, max(start) AS last FROM records WHERE seq=?").get(ordinal) : null;
  return item;
}

function comparePair(db, left, right, history, report, scope) {
  const { source, date: to } = right;
  const from = left.date;
  const pair = {
    source, from, to, release_before: left.release, release_after: right.release,
    rows_before: left.rows, rows_after: right.rows, both: 0, compared: 0, changed: 0, held_fields_changed: 0,
    window_before: left.window, window_after: right.window,
    left: { explained: 0, unexplained: 0 }, entered: { explained: 0, unexplained: 0 },
    events_by_field: Object.fromEntries(FIELDS[source].map((f) => [f, 0])),
  };
  // Two indexed lookups per key avoid materializing a quadratic full join.
  const join = db.prepare(`WITH ids AS (
      SELECT id FROM records WHERE seq=$a UNION SELECT id FROM records WHERE seq=$b
    )
    SELECT ids.id, a.raw AS old_id, b.raw AS new_id, a.data AS prior, b.data AS current,
      a.checksum IS NOT b.checksum AS differs, a.copies AS n, b.copies AS m FROM ids
      LEFT JOIN records a ON a.seq=$a AND a.id=ids.id
      LEFT JOIN records b ON b.seq=$b AND b.id=ids.id ORDER BY ids.id`);
  for (const { id, old_id, new_id, prior, current, differs, n, m } of join.iterate({ a: left.ordinal, b: right.ordinal })) {
    if (n && m) pair.both++;
    if (n > 1 || m > 1) continue;
    if (n && m) {
      pair.compared++;
      if (differs) pair.changed++;
    }
    if (prior === current) continue;
    const a = JSON.parse(prior);
    const b = JSON.parse(current);
    const row = b ?? a;
    const base = { source, from, to, id, raw_id: new_id ?? old_id, agency: row.agency, vendor: row.prime_vendor ?? row.vendor ?? null };
    const selected = (!scope.since || to >= scope.since)
      && (!scope.ids?.length || scope.ids.includes(id))
      && (!scope.agencies?.length || scope.agencies.some((name) =>
        [a?.agency, b?.agency].some((agency) => agency?.toUpperCase() === name.toUpperCase())));
    if (!a || !b) {
      const direction = b ? "entered" : "left";
      const window = b ? left.window : right.window;
      const start = parseIsoDate(row.start);
      const explained = Boolean(start && window?.first && (b ? start > window.last : start < window.first));
      pair[direction][explained ? "explained" : "unexplained"]++;
      if (selected && !scope.fields?.length) report.membership.push({ ...base, direction, start, explained });
      continue;
    }
    pair.held_fields_changed++;
    const changed = FIELDS[source].filter((field) => a[field] !== b[field]);
    for (const field of changed) {
      pair.events_by_field[field]++;
      const key = JSON.stringify([id, field]);
      if (!history.has(key)) history.set(key, new Set());
      const seen = history.get(key);
      if (a[field] != null) seen.add(a[field]);
      if (selected && (!scope.fields?.length || scope.fields.includes(field))) {
        report.events.push({ ...base, ...eventDetails(a, b, field, changed, to), returned: seen.has(b[field]) });
      }
      if (b[field] != null) seen.add(b[field]);
    }
  }
  report.pairs.push(pair);
  report.coverage[source].record_comparisons += pair.compared;
}

function loadReadings(db, releases, report, all) {
  const passportDays = new Set();
  for (const { document, source_dates, ...receipt } of releases) {
    const doc = typeof document === "string" ? JSON.parse(document) : document;
    report.receipts.push(receipt);
    for (const source of Object.keys(FIELDS)) {
      const key = source + "_contracts";
      const meta = doc.sources?.[key];
      const stamp = source === "checkbook" ? meta?.pulled_at : meta?.population?.pulled_on;
      const manifest = source_dates?.[source]?.slice(0, 10);
      const day = parseIsoDate(stamp?.slice(0, 10) ?? manifest);
      if (manifest && day !== manifest) throw new Error("source_date_mismatch");
      const item = ingest(db, receipt.id, source, all.length, doc.rows?.[key], day, passportDays);
      item.population = meta?.population?.sha256 ?? null;
      all.push(item);
    }
  }
}

function compareSource(db, source, all, report, scope) {
  const ordered = all.filter((r) => r.source === source).sort((a, b) =>
    (a.date ?? "").localeCompare(b.date ?? "") || a.ordinal - b.ordinal);
  const coverage = report.coverage[source] = { considered: ordered.length, held: 0, excluded: 0, record_comparisons: 0 };
  const history = new Map();
  let prior;
  for (const item of ordered) {
    if (!item.reason && prior) {
      if (prior.digest === item.digest) item.reason = "identical_rows";
      else if (source === "checkbook" && item.population && item.population === prior.population) item.reason = "same_population";
    }
    if (item.reason) {
      report.excluded.push(item);
      coverage.excluded++;
      continue;
    }
    report.readings.push(item);
    coverage.held++;
    if (prior) comparePair(db, prior, item, history, report, scope);
    prior = item;
  }
  coverage.change_measurable = coverage.record_comparisons > 0;
}

/** Consume verified releases lazily, retaining projected fields in local SQLite. */
export function compareContractRecords(releases, scope = {}) {
  const db = new DatabaseSync("");
  const report = {
    schema: SCHEMA, scope,
    method: {
      interpretation: "Published observations for reporter review. A change does not establish its cause.",
      amounts: "Integer cents. Missing or unparseable amounts are null.",
      readings: "Repeated Checkbook population digests or identical rows count once. PASSPort uses distinct source days.",
      changed: "Complete published row differences. held_fields_changed counts only differences in the compared fields.",
      registration: "First seen after registration compares the later reading day to the registration date in that reading.",
      badge_min_days: REGISTRATION_BADGE_MIN_DAYS,
      window: "Checkbook exits before the next observed minimum start and entries after the prior maximum start fit the rolling window.",
    },
    receipts: [], coverage: {}, readings: [], excluded: [], pairs: [], events: [], membership: [],
  };
  try {
    db.exec(`CREATE TABLE records(seq INTEGER,id TEXT,raw TEXT,data TEXT,copies INTEGER,start TEXT,checksum TEXT,
      PRIMARY KEY(seq,id)) WITHOUT ROWID; BEGIN`);
    const all = [];
    loadReadings(db, releases, report, all);
    db.exec("COMMIT");
    for (const source of Object.keys(FIELDS)) compareSource(db, source, all, report, scope);
    return report;
  } finally {
    db.close();
  }
}

function csvRow(row, columns) {
  return columns.map((key) => {
    const cell = key === "schema" ? SCHEMA : row[key];
    return csvCell(cell && typeof cell === "object" ? JSON.stringify(cell) : cell);
  }).join(",");
}

export function recordsCsv(rows, columns) {
  return [columns.join(","), ...rows.map((row) => csvRow(row, columns))].join("\n") + "\n";
}
