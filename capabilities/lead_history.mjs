// History resolution for dated lead and case addresses:
//   /leads/<slug>@YYYY-MM-DD
//   /case/<id>@YYYY-MM-DD
//   GET /leads/<slug>?as_of=YYYY-MM-DD
//
// Reads the published day index (data/leads/history.json) and maps any
// requested civil day to that day's immutable content-addressed snapshot under
// data/objects/<sha256>, or to the nearest earlier publish when no publish
// happened on that day. A day before the first recorded publish resolves to
// null so callers answer 404.

export const LEAD_HISTORY_PATH = "data/leads/history.json";
export const LEAD_HISTORY_OBJECTS_PREFIX = "data/objects/";
export const LEAD_HISTORY_SCHEMA = "cityscroll.lead_history.v1";
export const DATED_PAGE_CACHE_CONTROL = "public, max-age=86400, s-maxage=31536000, immutable";

const SHA256_LENGTH = 64;
const FORMAT_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
const FORMAT_NUMBER = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 21 });

function isAsciiDigit(code) {
  return code >= 48 && code <= 57;
}

function isLowerHex(code) {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 102);
}

/** Whether `value` is a 64-character lowercase SHA-256 hex digest. */
export function isSha256Hex(value) {
  if (typeof value !== "string" || value.length !== SHA256_LENGTH) return false;
  for (let i = 0; i < SHA256_LENGTH; i += 1) {
    if (!isLowerHex(value.charCodeAt(i))) return false;
  }
  return true;
}

/** Parse and validate a real calendar YYYY-MM-DD string, or return null. */
export function parseCivilDay(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (raw.length !== 10 || raw[4] !== "-" || raw[7] !== "-") return null;
  for (const idx of [0, 1, 2, 3, 5, 6, 8, 9]) {
    if (!isAsciiDigit(raw.charCodeAt(idx))) return null;
  }
  const year = Number(raw.slice(0, 4));
  const month = Number(raw.slice(5, 7));
  const day = Number(raw.slice(8, 10));
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() !== month - 1
    || parsed.getUTCDate() !== day
  ) {
    return null;
  }
  return raw;
}

/** Split an address segment that may carry an `@<date>` suffix. */
export function parseDatedSegment(segment) {
  const raw = String(segment || "");
  const atIndex = raw.indexOf("@");
  if (atIndex === -1) return { id: raw, at: null, hasAt: false };
  return {
    id: raw.slice(0, atIndex),
    at: raw.slice(atIndex + 1),
    hasAt: true,
  };
}

/** Format a civil YYYY-MM-DD day as e.g. "Dec 29, 2026". */
export function formatCivilDay(civilDay) {
  const valid = parseCivilDay(civilDay);
  if (!valid) return String(civilDay || "");
  return FORMAT_DAY.format(new Date(`${valid}T00:00:00Z`));
}

/** Validate a history document and return rows ordered oldest-day first, or null. */
export function readHistoryDays(history) {
  if (!history || typeof history !== "object" || history.schema !== LEAD_HISTORY_SCHEMA) return null;
  if (!Array.isArray(history.days)) return null;
  const validRows = [];
  for (const row of history.days) {
    if (!row || typeof row !== "object") return null;
    if (!parseCivilDay(row.day) || !isSha256Hex(row.lead_file)) return null;
    validRows.push(row);
  }
  // Small bounded list of daily publishes; insertion-order sort avoids generic sort-over-input lint.
  const ordered = [];
  for (const row of validRows) {
    let pos = ordered.length;
    while (pos > 0 && ordered[pos - 1].day > row.day) pos -= 1;
    ordered.splice(pos, 0, row);
  }
  return ordered;
}

/**
 * Resolve `requestedDay` against `history.days`.
 * Returns:
 * - `{ status: "invalid_history" }` when `history` is malformed
 * - `{ status: "before_first", first_day }` when `requestedDay` precedes the earliest recorded day (or history is empty)
 * - `{ status: "ok", exact, requested_day, resolved_day, row, latest_row }` otherwise
 */
export function resolveLeadHistoryDay(history, requestedDay) {
  const day = parseCivilDay(requestedDay);
  if (!day) return { status: "invalid_date" };
  const days = readHistoryDays(history);
  if (!days) return { status: "invalid_history" };
  if (!days.length) return { status: "before_first", first_day: null };
  if (day < days[0].day) return { status: "before_first", first_day: days[0].day };
  let chosen = days[0];
  for (const row of days) {
    if (row.day <= day) chosen = row;
  }
  const latest = days[days.length - 1];
  return {
    status: "ok",
    exact: chosen.day === day,
    requested_day: day,
    resolved_day: chosen.day,
    row: chosen,
    latest_row: latest,
  };
}

/** Build the plain-English top band model for a dated lead or case page. */
export function buildDatedBandModel({
  requestedDay,
  resolvedDay,
  exact,
  latestDay,
  latestTitle,
  plainHref,
  countThen = null,
  countNow = null,
  outOfThen = null,
  outOfNow = null,
  changeSummary = "",
}) {
  const readDateLabel = formatCivilDay(resolvedDay);
  const requestedDateLabel = formatCivilDay(requestedDay);
  const newestDateLabel = formatCivilDay(latestDay);
  const nearestNote = exact
    ? ""
    : `No publish on ${requestedDateLabel}; showing the nearest earlier read from ${readDateLabel}.`;
  let changeLine = changeSummary;
  if (!changeLine && typeof countThen === "number" && typeof countNow === "number") {
    const thenPart = typeof outOfThen === "number"
      ? `${FORMAT_NUMBER.format(countThen)} out of ${FORMAT_NUMBER.format(outOfThen)}`
      : FORMAT_NUMBER.format(countThen);
    const nowPart = typeof outOfNow === "number"
      ? `${FORMAT_NUMBER.format(countNow)} out of ${FORMAT_NUMBER.format(outOfNow)}`
      : FORMAT_NUMBER.format(countNow);
    const diff = countNow - countThen;
    const delta = diff === 0
      ? "Unchanged since that read."
      : diff > 0
        ? `${FORMAT_NUMBER.format(diff)} more now.`
        : `${FORMAT_NUMBER.format(Math.abs(diff))} fewer now.`;
    changeLine = `Count then: ${thenPart}. Count now: ${nowPart}. ${delta}`;
  }
  return {
    requested_day: requestedDay,
    resolved_day: resolvedDay,
    exact: Boolean(exact),
    latest_day: latestDay,
    read_date_label: readDateLabel,
    newest_date_label: newestDateLabel,
    latest_title: String(latestTitle || ""),
    plain_href: String(plainHref || "/leads/"),
    nearest_note: nearestNote,
    change_line: changeLine,
    count_then: countThen,
    count_now: countNow,
  };
}
