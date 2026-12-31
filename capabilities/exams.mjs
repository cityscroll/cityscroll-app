// Transport-neutral contract for browsing civil-service exams from the
// materialized staffing-exams read model (DCAS schedules and Notices of
// Examination). The Exams page, the MCP tool, and the semantic XML view all read
// this one projection. It states each exam once: one status label, one pay line
// built from the published fee and salary, and the date DCAS's open-exam
// schedule was last checked, stale or not. It never supplies a date the
// publisher did not.

export const EXAMS_BROWSE_CAPABILITY_ID = "exams.browse";
export const EXAMS_BROWSE_CAPABILITY_VERSION = "1.1.0";
export const EXAMS_BROWSE_CAPABILITY_REFERENCE = "exams.browse@1";
export const EXAMS_BROWSE_PROVIDER_ID = "worker-static.staffing-exams.browse";
export const EXAMS_BROWSE_LIMITS = Object.freeze({
  filterMaximumLength: 240,
  cursorMaximumLength: 512,
  minimum: 1,
  maximum: 25,
  default: 25,
});
export const EXAMS_BROWSE_AVAILABILITY = Object.freeze(["complete", "empty", "unavailable"]);
export const EXAMS_BROWSE_STATUS_FILTERS = Object.freeze(["current", "open", "upcoming", "closed", "all"]);
export const EXAMS_BROWSE_ELIGIBILITY = Object.freeze(["open_competitive", "promotion"]);
export const EXAMS_BROWSE_ROW_STATUSES = Object.freeze(["open", "upcoming", "closed", "canceled", "postponed", "unscheduled"]);
export const EXAMS_BROWSE_REPRESENTATIONS = Object.freeze([
  Object.freeze({ id: "json", mediaType: "application/json", projection: "paged civil-service exams, status counts, and source check" }),
  Object.freeze({ id: "text-summary", mediaType: "text/plain", projection: "bounded exam browse summary" }),
]);

const EXAMS_BROWSE_INPUT_FIELDS = new Set(["query", "status", "eligibility", "interest", "asOf", "limit", "cursor"]);
const OPEN_COMPETITIVE_SOURCE_ID = "dcas-open-competitive";
const MONTHS = Object.freeze(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);
const DAY_MS = 86_400_000;

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

export const EXAMS_BROWSE_CAPABILITY = deepFreeze({
  id: EXAMS_BROWSE_CAPABILITY_ID,
  version: EXAMS_BROWSE_CAPABILITY_VERSION,
  reference: EXAMS_BROWSE_CAPABILITY_REFERENCE,
  owner: "staffing",
  operation: "read",
  authority: { class: "public-read", sideEffect: "none", approval: "none" },
  cost: { class: "bounded-static-read-model", machineFanOut: "one-materialized-model" },
  bounds: { input: EXAMS_BROWSE_LIMITS, output: { maximumResults: EXAMS_BROWSE_LIMITS.maximum } },
  input: {
    schema: "cityscroll.capability.exams_browse.input.v1",
    filters: "bounded keyword, application status, eligibility, job area, and an optional civil day the status is read on",
    pagination: "opaque cursor bound to the normalized filters and read-model vintage",
    limits: EXAMS_BROWSE_LIMITS,
  },
  output: {
    schema: "cityscroll.capability.exams_browse.output.v1",
    fields: ["capability_reference", "availability", "results", "total_matches", "status_counts", "interests", "pagination", "filters", "source_check", "coverage", "freshness", "error"],
    availability: EXAMS_BROWSE_AVAILABILITY,
    statuses: EXAMS_BROWSE_ROW_STATUSES,
    representations: EXAMS_BROWSE_REPRESENTATIONS,
    recordStates: "status_label is the one status of an exam; fee and salary each carry a state of published or not_published and are never zero-filled; source_check carries the date DCAS's open-exam schedule was last checked and whether that date is past its refresh window, and names the oldest of the files these pages are built from with the date it was read",
  },
  provenance: {
    identity: "result.id (four-digit DCAS exam number)",
    sourceObservation: "result.notice_url and result.application_url as published by DCAS",
    coverage: "source_check and coverage from the committed staffing-exams read model",
  },
  freshness: {
    owner: "committed staffing-exams read model",
    projection: "open_window_as_of, the open-exam check date, and the annual schedule and list vintages",
  },
  provider: {
    id: EXAMS_BROWSE_PROVIDER_ID,
    module: "worker/src/mcp.mjs",
    export: "workerExamsBrowse",
    store: "staffing exams record (KV with the committed artifact as its floor)",
    readModel: "cityscroll.staffing_exams.v6",
  },
  examples: [
    {
      input: { status: "open", limit: 10 },
      output: { availability: "complete", pagination: { limit: 10 }, source_check: { stale: false } },
    },
    {
      input: { status: "upcoming", query: "nurse" },
      output: { availability: "complete" },
    },
  ],
  adapters: [
    {
      id: "pages-edge.exams-browse@1",
      module: "site/exams_capability_page.mjs",
      kind: "http-route",
      route: "GET /browse/exams/",
      surface: "Exams browse",
      representations: [
        { id: "html", mediaType: "text/html", projection: "server-rendered exam list" },
        { id: "xml", mediaType: "application/xml", projection: "semantic XML view" },
      ],
    },
    {
      id: "mcp.browse_exams@1",
      module: "worker/src/mcp.mjs",
      kind: "mcp-tool",
      tool: "browse_exams",
      route: "POST /mcp",
      surface: "MCP",
      representations: EXAMS_BROWSE_REPRESENTATIONS,
    },
  ],
});

// ---------------------------------------------------------------------------
// Formatting

const clean = (value, max = 300) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

function day(value) {
  const match = String(value ?? "").match(/^(\d{4}-\d{2}-\d{2})/);
  if (!match) return null;
  const parsed = new Date(`${match[1]}T00:00:00Z`);
  return Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== match[1] ? null : match[1];
}

function dayNumber(isoDay) {
  return Date.parse(`${isoDay}T00:00:00Z`) / DAY_MS;
}

function readableDay(isoDay, { withYear = true } = {}) {
  const [year, month, date] = isoDay.split("-").map(Number);
  return `${MONTHS[month - 1]} ${date}${withYear ? `, ${year}` : ""}`;
}

/** `Nov 5 – Dec 22, 2026`, or both years when the window crosses one. */
export function applicationWindowLabel(start, end) {
  if (start && end) {
    return start.slice(0, 4) === end.slice(0, 4)
      ? `${readableDay(start, { withYear: false })} – ${readableDay(end)}`
      : `${readableDay(start)} – ${readableDay(end)}`;
  }
  if (start) return `Opens ${readableDay(start)}`;
  if (end) return `Closes ${readableDay(end)}`;
  return null;
}

const dollars = (amount) => `$${amount.toLocaleString("en-US")}`;
const wholeNumber = (value) => (Number.isFinite(value) && value >= 0 ? Math.round(value) : null);

function feeFact(exam) {
  const amount = wholeNumber(exam?.fee);
  if (amount === null) return { state: "not_published", amount: null, label: null };
  return { state: "published", amount, label: amount === 0 ? "No application fee" : `${dollars(amount)} application fee` };
}

function salaryFact(exam) {
  const min = wholeNumber(exam?.salary_min);
  const max = wholeNumber(exam?.salary_max);
  if (min === null && max === null) return { state: "not_published", min: null, max: null, label: null };
  if (min !== null && max !== null && max > min) {
    return { state: "published", min, max, label: `${dollars(min)}–${dollars(max)} a year` };
  }
  const only = min ?? max;
  return { state: "published", min: only, max: null, label: `From ${dollars(only)} a year` };
}

// ---------------------------------------------------------------------------
// Status

/** One status per exam, read on `asOf`. A canceled or postponed schedule outranks its dates. */
export function examStatus(exam, asOf) {
  if (exam?.schedule_status === "canceled") return "canceled";
  if (exam?.schedule_status === "postponed") return "postponed";
  const start = day(exam?.application_start);
  const end = day(exam?.application_end);
  if (!start || !end || !asOf) return "unscheduled";
  if (asOf < start) return "upcoming";
  if (asOf <= end) return "open";
  return "closed";
}

function statusLabel(status, exam, asOf) {
  if (status === "open") {
    const left = Math.round(dayNumber(day(exam.application_end)) - dayNumber(asOf));
    if (left <= 0) return { label: "Open · closes today", daysLeft: 0 };
    return { label: `Open · ${left} ${left === 1 ? "day" : "days"} left`, daysLeft: left };
  }
  if (status === "upcoming") return { label: "Upcoming", daysLeft: null };
  if (status === "closed") return { label: "Closed", daysLeft: null };
  if (status === "canceled") return { label: "Canceled", daysLeft: null };
  if (status === "postponed") return { label: "Postponed", daysLeft: null };
  return { label: "Dates not published", daysLeft: null };
}

const ELIGIBILITY_LABEL = Object.freeze({ open_competitive: "Open to anyone", promotion: "Current city employees" });
const STATUS_RANK = Object.freeze({ open: 0, upcoming: 1, unscheduled: 2, postponed: 3, canceled: 4, closed: 5 });

function resultRow(exam, asOf) {
  const status = examStatus(exam, asOf);
  const { label, daysLeft } = statusLabel(status, exam, asOf);
  const start = day(exam.application_start);
  const end = day(exam.application_end);
  const fee = feeFact(exam);
  const salary = salaryFact(exam);
  const id = String(exam.exam_number);
  return {
    id,
    display_title: clean(exam.title, 200) || `Exam ${id}`,
    status,
    status_label: label,
    days_left: daysLeft,
    application_start: start,
    application_end: end,
    application_window: applicationWindowLabel(start, end),
    interest: typeof exam.interest_area === "string" && exam.interest_area ? exam.interest_area : null,
    eligibility: exam.eligibility === "promotion" ? "promotion" : "open_competitive",
    eligibility_label: ELIGIBILITY_LABEL[exam.eligibility === "promotion" ? "promotion" : "open_competitive"],
    fee,
    salary,
    pay_line: [salary.label, fee.label].filter(Boolean).join(" · ") || null,
    exam_href: `/exams/${id}/`,
    notice_url: typeof exam.notice_url === "string" ? exam.notice_url : null,
    application_url: typeof exam.official_application_url === "string" ? exam.official_application_url : null,
  };
}

function byStatusThenDate(left, right) {
  if (STATUS_RANK[left.status] !== STATUS_RANK[right.status]) return STATUS_RANK[left.status] - STATUS_RANK[right.status];
  if (left.status === "closed") return (right.application_end || "").localeCompare(left.application_end || "") || left.id.localeCompare(right.id);
  const leftKey = left.status === "open" ? left.application_end : left.application_start;
  const rightKey = right.status === "open" ? right.application_end : right.application_start;
  return (leftKey || "9999").localeCompare(rightKey || "9999") || left.id.localeCompare(right.id);
}

/** Job areas the read model names, each with how many exams the other filters leave in it. */
function interestFacet(model, rows) {
  const labels = new Map((Array.isArray(model.interest_taxonomy?.areas) ? model.interest_taxonomy.areas : [])
    .filter((area) => typeof area?.id === "string" && typeof area?.label === "string")
    .map((area) => [area.id, area.label]));
  const counts = new Map();
  for (const row of rows) if (row.interest) counts.set(row.interest, (counts.get(row.interest) || 0) + 1);
  return [...counts]
    .map(([id, count]) => ({ id, label: labels.get(id) || id, count }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** The files the nightly read asks about. A longer limit would hide one that had stopped. */
const ASKED_NIGHTLY = new Set([
  OPEN_COMPETITIVE_SOURCE_ID, "dcas-annual-schedule", "dcas-active-civil-service-list", "city-record-exam-check", "oasys-active-exams",
  "dcas-annual-schedule-history", "dcas-noe-fee-salary-densify", "dcas-noe-differentiators",
]);
/** A yearly report with no limit of its own: a year and a tenth. */
const YEARLY_LIMIT_DAYS = 400;

const readOn = (source) => day(source?.verified_at) || day(source?.fetched_at) || day(source?.observed_on);

/**
 * The file that dates the exam records. Their pages are built from about ten files, and one read last week
 * is not made newer by nine read today. The oldest nightly file counts, and a slower file counts once it is
 * past its own schedule. The counts from the civil service list are a file of their own beside its summary.
 */
function oldestFile(model, asOf) {
  const files = [...(Array.isArray(model.sources) ? model.sources : []), ...(model.list_aggregates?.source ? [model.list_aggregates.source] : [])]
    .filter((source) => source?.id)
    .map((source) => ({ id: source.id, name: source.name || source.id, read_on: readOn(source), limit: source.stale_after_days || YEARLY_LIMIT_DAYS }))
    .filter(({ id, read_on: on, limit }) => ASKED_NIGHTLY.has(id) || !on || dayNumber(asOf) - dayNumber(on) > limit);
  return files.find(({ read_on: on }) => !on) || files.sort((a, b) => a.read_on.localeCompare(b.read_on))[0] || null;
}

/** What the exam pages' file says of its own age: the day its oldest late part was read, and whether the schedule is stale. */
export function examsRead(model) {
  const check = sourceCheck(model, day(model.open_window_as_of) || day(model.generated_at));
  return { read_at: check.oldest_file_read_on, behind: check.stale === true };
}

function sourceCheck(model, asOf) {
  const source = (Array.isArray(model.sources) ? model.sources : []).find((candidate) => candidate?.id === OPEN_COMPETITIVE_SOURCE_ID) || null;
  const checkedOn = day(source?.verified_at) || day(model.open_window_as_of) || day(model.generated_at);
  const staleAfter = Number.isInteger(source?.stale_after_days) && source.stale_after_days > 0 ? source.stale_after_days : null;
  const age = checkedOn && asOf ? Math.round(dayNumber(asOf) - dayNumber(checkedOn)) : null;
  const oldest = asOf ? oldestFile(model, asOf) : null;
  return {
    source_id: OPEN_COMPETITIVE_SOURCE_ID,
    source: "DCAS open-competitive exam schedule",
    checked_on: checkedOn,
    stale_after_days: staleAfter,
    age_days: age,
    stale: age !== null && staleAfter !== null ? age > staleAfter : null,
    annual_schedule_as_of: day(model.annual_schedule_current_as_of),
    list_as_of: day(model.list_current_as_of),
    // The two differ when one file behind these pages was read on another day than the schedule.
    oldest_file: oldest?.name || null,
    oldest_file_read_on: oldest?.read_on || null,
  };
}

// ---------------------------------------------------------------------------
// Input

function assertObject(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${name} must be an object`);
}

export function normalizeExamsBrowseInput(input = {}) {
  assertObject(input, "exams.browse");
  for (const field of Object.keys(input)) {
    if (!EXAMS_BROWSE_INPUT_FIELDS.has(field)) throw new TypeError(`exams.browse does not accept field: ${field}`);
  }
  let query = null;
  if (input.query != null && input.query !== "") {
    if (typeof input.query !== "string" || input.query.length > EXAMS_BROWSE_LIMITS.filterMaximumLength) throw new TypeError("query must be a bounded string");
    query = input.query.trim() || null;
  }
  const status = input.status == null || input.status === "" ? "current" : input.status;
  if (!EXAMS_BROWSE_STATUS_FILTERS.includes(status)) throw new TypeError("status is unsupported");
  const eligibility = input.eligibility == null || input.eligibility === "" ? null : input.eligibility;
  if (eligibility !== null && !EXAMS_BROWSE_ELIGIBILITY.includes(eligibility)) throw new TypeError("eligibility is unsupported");
  let interest = null;
  if (input.interest != null && input.interest !== "") {
    if (typeof input.interest !== "string" || input.interest.length > EXAMS_BROWSE_LIMITS.filterMaximumLength) throw new TypeError("interest must be a bounded string");
    interest = input.interest.trim() || null;
  }
  if (input.asOf != null && input.asOf !== "" && !day(input.asOf)) throw new TypeError("asOf must be a valid ISO date");
  const normalized = {
    query,
    status,
    eligibility,
    interest,
    asOf: input.asOf ? day(input.asOf) : null,
    limit: input.limit == null ? EXAMS_BROWSE_LIMITS.default : input.limit,
    cursor: input.cursor == null ? null : input.cursor,
  };
  if (!Number.isInteger(normalized.limit) || normalized.limit < EXAMS_BROWSE_LIMITS.minimum || normalized.limit > EXAMS_BROWSE_LIMITS.maximum) {
    throw new TypeError(`limit must be an integer from ${EXAMS_BROWSE_LIMITS.minimum} through ${EXAMS_BROWSE_LIMITS.maximum}`);
  }
  if (normalized.cursor !== null && (typeof normalized.cursor !== "string" || normalized.cursor.length > EXAMS_BROWSE_LIMITS.cursorMaximumLength)) {
    throw new TypeError("cursor must be a bounded string");
  }
  return normalized;
}

function fingerprint(value) {
  let hash = 2166136261;
  for (const character of JSON.stringify(value)) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function encodeCursor(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(value) {
  try {
    const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - value.length % 4) % 4));
    const parsed = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (character) => character.charCodeAt(0))));
    if (!parsed || typeof parsed !== "object" || !Number.isInteger(parsed.offset) || parsed.offset < 0 || typeof parsed.stamp !== "string") throw new Error("shape");
    return parsed;
  } catch {
    throw new TypeError("cursor is invalid or stale");
  }
}

// ---------------------------------------------------------------------------
// Read model

function modelExams(model) {
  if (!model || !Array.isArray(model.exams) || !model.exams.length) throw new Error("staffing exams read model is unavailable");
  const ids = new Set();
  const exams = [];
  for (const exam of model.exams) {
    const id = String(exam?.exam_number || "").trim();
    if (!/^\d{4}$/.test(id)) continue;
    if (ids.has(id)) throw new Error("staffing exams identity is not unique");
    ids.add(id);
    exams.push(exam);
  }
  return exams;
}

const STATUS_SELECTS = Object.freeze({
  current: (status) => status === "open" || status === "upcoming",
  open: (status) => status === "open",
  upcoming: (status) => status === "upcoming",
  closed: (status) => status === "closed",
  all: () => true,
});

export function examsBrowseFromModel(model, input = {}) {
  const normalized = normalizeExamsBrowseInput(input);
  let exams;
  try { exams = modelExams(model); } catch {
    return { capability_reference: EXAMS_BROWSE_CAPABILITY_REFERENCE, availability: "unavailable", results: null, total_matches: null, status_counts: null, interests: null, pagination: null, filters: null, source_check: null, coverage: null, freshness: null, error: "unavailable" };
  }
  // The status is read on the day the caller names, else the day the schedule
  // was last read; both are named in `freshness`.
  const asOf = normalized.asOf || day(model.open_window_as_of) || day(model.generated_at);
  const stamp = fingerprint({ generated: model.generated_at || null, open: model.open_window_as_of || null, count: exams.length, first: exams[0]?.exam_number });
  const filters = { query: normalized.query, status: normalized.status, eligibility: normalized.eligibility, interest: normalized.interest, as_of: asOf };
  const filterKey = fingerprint(filters);

  const rows = exams.map((exam) => resultRow(exam, asOf)).sort(byStatusThenDate);
  const terms = normalized.query ? normalized.query.toLowerCase().split(/\s+/).filter(Boolean) : [];
  const scoped = rows.filter((row) => (
    (!normalized.eligibility || row.eligibility === normalized.eligibility)
    && (!normalized.interest || row.interest === normalized.interest)
    && terms.every((term) => `${row.display_title} ${row.id}`.toLowerCase().includes(term))
  ));
  const statusCounts = { all: scoped.length, current: 0 };
  for (const status of EXAMS_BROWSE_ROW_STATUSES) statusCounts[status] = scoped.filter((row) => row.status === status).length;
  statusCounts.current = statusCounts.open + statusCounts.upcoming;
  const matched = scoped.filter((row) => STATUS_SELECTS[normalized.status](row.status));
  const interests = interestFacet(model, rows.filter((row) => (
    (!normalized.eligibility || row.eligibility === normalized.eligibility)
    && STATUS_SELECTS[normalized.status](row.status)
    && terms.every((term) => `${row.display_title} ${row.id}`.toLowerCase().includes(term))
  )));

  let offset = 0;
  if (normalized.cursor) {
    const cursor = decodeCursor(normalized.cursor);
    if (cursor.stamp !== stamp || cursor.filters !== filterKey || cursor.offset > matched.length) throw new TypeError("cursor is invalid or stale");
    offset = cursor.offset;
  }
  const page = matched.slice(offset, offset + normalized.limit);
  const nextOffset = offset + page.length;
  const cursorAt = (at) => encodeCursor({ offset: at, stamp, filters: filterKey });
  return {
    capability_reference: EXAMS_BROWSE_CAPABILITY_REFERENCE,
    availability: matched.length ? "complete" : "empty",
    results: page,
    total_matches: matched.length,
    status_counts: statusCounts,
    interests,
    pagination: {
      limit: normalized.limit,
      returned: page.length,
      offset,
      truncated: nextOffset < matched.length,
      next_cursor: nextOffset < matched.length ? cursorAt(nextOffset) : null,
      previous_cursor: offset > 0 ? cursorAt(Math.max(0, offset - normalized.limit)) : null,
    },
    filters,
    source_check: sourceCheck(model, asOf),
    coverage: { state: "observed", source: "DCAS exam schedules and Notices of Examination", exam_count: exams.length },
    freshness: { as_of: asOf, open_window_as_of: day(model.open_window_as_of), generated_at: day(model.generated_at) },
    error: null,
  };
}

function browseResult(result, input) {
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new TypeError("exams.browse provider must return an object");
  if (result.capability_reference !== EXAMS_BROWSE_CAPABILITY_REFERENCE) throw new TypeError("exams.browse capability reference drifted");
  if (!EXAMS_BROWSE_AVAILABILITY.includes(result.availability)) throw new TypeError("exams.browse availability is invalid");
  if (result.availability === "unavailable") {
    if (result.results !== null || result.error !== "unavailable") throw new TypeError("unavailable exams.browse output is inconsistent");
    return result;
  }
  if (!Array.isArray(result.results) || result.results.length > EXAMS_BROWSE_LIMITS.maximum || !Number.isInteger(result.total_matches) || result.total_matches < result.results.length) {
    throw new TypeError("exams.browse results are invalid");
  }
  if (result.availability === "complete" && result.results.length === 0) throw new TypeError("empty browse result must use empty availability");
  if (result.availability === "empty" && result.results.length !== 0) throw new TypeError("non-empty browse result must use complete availability");
  const page = result.pagination;
  if (!page || page.limit !== input.limit || page.returned !== result.results.length || typeof page.truncated !== "boolean") throw new TypeError("exams.browse pagination is invalid");
  if (!result.source_check || !result.coverage || !result.freshness) throw new TypeError("exams.browse source check, coverage and freshness are required");
  return result;
}

export async function executeExamsBrowse(provider, input = {}) {
  const normalized = normalizeExamsBrowseInput(input);
  if (!provider || provider.capabilityReference !== EXAMS_BROWSE_CAPABILITY_REFERENCE
      || provider.providerId !== EXAMS_BROWSE_PROVIDER_ID || typeof provider.execute !== "function") {
    throw new TypeError("exams.browse requires the registered explicit provider");
  }
  return browseResult(await provider.execute(normalized), normalized);
}

/**
 * Explicit provider over a loader for the staffing-exams read model. The Worker
 * and the Pages edge each pass their own loader; both execute the same projection.
 */
export function examsBrowseProvider(loadModel) {
  return Object.freeze({
    capabilityReference: EXAMS_BROWSE_CAPABILITY_REFERENCE,
    providerId: EXAMS_BROWSE_PROVIDER_ID,
    async execute(input) {
      let model = null;
      try { model = await loadModel(); } catch { model = null; }
      return examsBrowseFromModel(model, input);
    },
  });
}
