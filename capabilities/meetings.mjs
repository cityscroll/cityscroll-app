import { evaluateMeetingAvailabilityRows } from "./meeting_availability.mjs";
import { attendanceModeForRecord, MEETINGS_ATTENDANCE_MODES } from "./meetings_attendance.mjs";
import { scheduleHasExactTime } from "../site/meeting_temporal_evidence.mjs";
import { MEETING_ENTRY_KINDS, meetingEntryKind } from "../site/meeting_object_contract.mjs";
import { meetingObservedState, observedMeetingStage } from "./meeting_process_profile.mjs";

// Transport-neutral contract for one source-qualified meeting from the
// materialized shared meeting read model. The UI, HTTP, and MCP adapters all
// use this bounded projection; none of them query a publisher at request time.

export const MEETING_GET_CAPABILITY_ID = "meeting.get";
export const MEETING_GET_CAPABILITY_VERSION = "1.1.0";
export const MEETING_GET_CAPABILITY_REFERENCE = "meeting.get@1";
export const MEETING_GET_PROVIDER_ID = "worker-static.shared-meeting.get";
export const MEETING_GET_LIMITS = Object.freeze({
  meetingIdMaximumLength: 320,
  maximum: 1,
});
export const MEETING_GET_AVAILABILITY = Object.freeze([
  "available",
  "not_yet_public",
  "unavailable",
]);
export const MEETING_GET_REPRESENTATIONS = Object.freeze([
  Object.freeze({ id: "json", mediaType: "application/json", projection: "one shared meeting row" }),
  Object.freeze({ id: "text-summary", mediaType: "text/plain", projection: "one shared meeting summary" }),
]);

export const MEETINGS_BROWSE_CAPABILITY_ID = "meetings.browse";
export const MEETINGS_BROWSE_CAPABILITY_VERSION = "1.0.1";
export const MEETINGS_BROWSE_CAPABILITY_REFERENCE = "meetings.browse@1";
export const MEETINGS_BROWSE_PROVIDER_ID = "worker-static.shared-meetings.browse";
export const MEETINGS_BROWSE_LIMITS = Object.freeze({
  filterMaximumLength: 240,
  cursorMaximumLength: 512,
  minimum: 1,
  maximum: 100,
  default: 25,
});
export const MEETINGS_BROWSE_AVAILABILITY = Object.freeze(["complete", "empty", "unavailable"]);
export const MEETINGS_BROWSE_ORDERS = Object.freeze(["date", "upcoming_first"]);
export const MEETINGS_BROWSE_STAGES = Object.freeze(["scheduled", "agenda", "held", "outcomes", "unstaged"]);
/** How far past the as-of day a dated meeting still counts as upcoming (recurring calendars publish years ahead). */
export const MEETINGS_UPCOMING_HORIZON_DAYS = 366;
export const MEETINGS_BROWSE_ACTIVITY = Object.freeze(["observe", "attend", "speak"]);
export const MEETINGS_BROWSE_SPEAKING_RIGHTS = Object.freeze(["allowed", "not_allowed", "requires_registration", "unknown"]);
export const MEETINGS_BROWSE_OBSERVER_ACCESS = Object.freeze(["remote", "in_person", "watch_only", "unknown"]);
export const MEETINGS_BROWSE_REPRESENTATIONS = Object.freeze([
  Object.freeze({ id: "json", mediaType: "application/json", projection: "paged shared meeting rows and coverage" }),
  Object.freeze({ id: "text-summary", mediaType: "text/plain", projection: "bounded meeting browse summary" }),
]);

// Inputs beyond the public MCP schema, used by the server-rendered Meetings page
// (site/meetings_capability_page.mjs) and documented in ARCHITECTURE.md:
//   order       "date" (oldest first, default) or "upcoming_first"
//   stage       observed process stage; coverage.stage_counts reports every stage
// Output rows additionally carry display_title, venue_display and process_stage, and
// pagination carries total_count and offset.
// Keep the helper names scoped to this capability's public module. The legacy
// inline reconstruction flattens helper modules into one classic script.
const MEETING_INPUT_FIELDS = new Set(["meetingId"]);
const MEETINGS_BROWSE_INPUT_FIELDS = new Set([
  "from", "to", "dateFrom", "dateTo", "availability", "attendanceModes", "attendance",
  "activity", "speakingRights", "observerAccess", "sourceContractId", "sourceSystem",
  "institution", "body", "agency", "communityBoard", "geography", "placeScope", "query", "textQuery", "status", "stage", "entryKind", "order", "limit", "cursor",
]);
const MEETING_SHARED_READ_MODEL_SCHEMA = "cityscroll.shared_meeting_read_model.v1";

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

export const MEETING_GET_CAPABILITY = deepFreeze({
  id: MEETING_GET_CAPABILITY_ID,
  version: MEETING_GET_CAPABILITY_VERSION,
  reference: MEETING_GET_CAPABILITY_REFERENCE,
  owner: "meetings",
  operation: "read",
  authority: { class: "public-read", sideEffect: "none", approval: "none" },
  cost: { class: "bounded-static-read-model", machineFanOut: "one-record" },
  bounds: {
    input: MEETING_GET_LIMITS,
    output: { maximumResults: MEETING_GET_LIMITS.maximum },
  },
  input: {
    schema: "cityscroll.capability.meeting_get.input.v1",
    identity: "exact source-qualified meeting_id; legacy City Record ids are adapter compatibility only",
    limits: MEETING_GET_LIMITS,
  },
  output: {
    schema: "cityscroll.capability.meeting_get.output.v1",
    recordStates: "meeting.source_presence (present), source_observation (observed_at/observed_on), minutes (publisher status or unknown), city_record_join (source_record/matched/none/unknown); absent joins never erase publisher meeting identity or board_ref",
    fields: ["capability_reference", "availability", "meeting", "source", "coverage", "freshness", "error"],
    availability: MEETING_GET_AVAILABILITY,
    representations: MEETING_GET_REPRESENTATIONS,
  },
  provenance: {
    identity: "meeting.meeting_id",
    sourceObservation: "meeting.source_record and meeting.source_receipt",
    coverage: "source and freshness envelopes from shared meeting read model",
  },
  freshness: {
    owner: "committed shared meeting read model",
    projection: "generated_at, checked_at, and per-source status",
  },
  provider: {
    id: MEETING_GET_PROVIDER_ID,
    module: "worker/src/hearings.mjs",
    export: "workerMeetingGet",
    store: "precomputed shared meeting read model in KV or Pages",
    readModel: MEETING_SHARED_READ_MODEL_SCHEMA,
  },
  examples: [
    {
      input: { meetingId: "meeting:city_record:20260810053" },
      output: { availability: "available", source: "city_record", exactIdentity: true },
    },
    {
      input: { meetingId: "meeting:community_board:unpublished" },
      output: { availability: "not_yet_public", error: "not-found" },
    },
  ],
  adapters: [
    {
      id: "worker-http.meeting-get@1",
      module: "worker/src/hearings.mjs",
      kind: "http-route",
      route: "GET /hearings?id=…",
      surface: "Meeting detail",
      representations: MEETING_GET_REPRESENTATIONS,
    },
    {
      id: "mcp.get_meeting@1",
      module: "worker/src/mcp.mjs",
      kind: "mcp-tool",
      tool: "get_meeting",
      route: "POST /mcp",
      surface: "MCP",
      representations: MEETING_GET_REPRESENTATIONS,
    },
  ],
});

function assertObject(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${name} must be an object`);
}

export function validateMeetingGetInput(input) {
  assertObject(input, "meeting.get input");
  for (const field of Object.keys(input)) if (!MEETING_INPUT_FIELDS.has(field)) throw new TypeError(`meeting.get does not accept field: ${field}`);
  if (typeof input.meetingId !== "string" || !input.meetingId.trim() || input.meetingId.length > MEETING_GET_LIMITS.meetingIdMaximumLength) {
    throw new TypeError("meetingId must be a non-empty string of 320 characters or fewer");
  }
  if (!input.meetingId.trim().startsWith("meeting:")) throw new TypeError("meetingId must be an exact canonical meeting id");
  return input;
}

function validISODate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

function browseString(value, field, { required = false } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new TypeError(`${field} is required`);
    return null;
  }
  if (typeof value !== "string" || value.length > MEETINGS_BROWSE_LIMITS.filterMaximumLength || (required && !value.trim())) {
    throw new TypeError(`${field} must be a bounded string`);
  }
  return value.trim() || null;
}

function browseEnum(value, field, values) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !values.includes(value)) throw new TypeError(`${field} is unsupported`);
  return value;
}

function browseArray(value, field, values) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !values.includes(item))) {
    throw new TypeError(`${field} contains an unsupported value`);
  }
  return [...new Set(value)];
}

function stableJSON(value) {
  if (Array.isArray(value)) return `[${value.map(stableJSON).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJSON(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function fingerprint(value) {
  let hash = 2166136261;
  for (const character of stableJSON(value)) {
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
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new TypeError("cursor is invalid or stale");
  }
}

function dateForRow(row) {
  return String(row?.event_date || row?.schedule?.raw_date || row?.date || "").slice(0, 10);
}

function rowText(row) {
  return [row?.search_text, row?.title, row?.description, row?.agency, row?.board_name, row?.venue?.name, row?.venue?.address]
    .filter(Boolean).join(" ").toLowerCase();
}

// A meeting's structured affected area names its boroughs and districts even
// when its free text does not (a City Record notice gives only a street address).
function affectedAreaText(row) {
  const area = row?.affected_area;
  if (!area || typeof area !== "object") return "";
  return [area.boroughs, area.neighborhoods, area.community_districts, area.community_boards]
    .flatMap((list) => (Array.isArray(list) ? list : []))
    .filter((value) => typeof value === "string")
    .join(" ")
    .toLowerCase();
}

function observerAccessForRow(row) {
  if (row?.observer_access?.remote_join_url || row?.remote_join_url) return "remote";
  if (row?.observer_access?.watch_url) return "watch_only";
  if (row?.venue?.name || row?.venue?.address) return "in_person";
  return "unknown";
}

// ---------------------------------------------------------------------------
// Row normalization shared by every consumer of meetings.browse@1.
//
// A publisher row can carry the same words in several fields: a calendar title
// typed twice, a venue name that already contains the street address. Each
// result row therefore carries one canonical `display_title`, one canonical
// `venue_display` and one `process_stage`, so the MCP tool, the semantic XML
// view and the server-rendered page each print a title and a venue once.

const collapse = (value) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
const fold = (value) => collapse(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** One readable title: whitespace collapsed and a title typed twice in a row reduced to one. */
export function meetingDisplayTitle(row) {
  const text = collapse(row?.title || row?.short_title || "");
  if (!text) return "";
  const doubled = text.match(/^(.{4,}?)\s*(?:[-–—:|/]\s*)?\1$/i);
  return doubled ? doubled[1].trim() : text;
}

/**
 * One venue line. The name and the address are kept only as far as each adds
 * words the other lacks: an address inside the name (or the reverse) collapses
 * to the longer text, and a street already named in the venue name is not
 * repeated when the rest of the address is appended.
 */
export function meetingVenueDisplay(row) {
  const venue = row?.venue && typeof row.venue === "object" ? row.venue : {};
  const street = [row?.street_address_1, row?.street_address_2].map(collapse).filter(Boolean).join(", ");
  const address = collapse(venue.address) || [street, collapse(row?.city), collapse(row?.state), collapse(row?.zip_code)].filter(Boolean).join(", ");
  const name = collapse(venue.name || venue.building || row?.building_name);
  const title = fold(meetingDisplayTitle(row));
  let line;
  if (!name) line = address;
  else if (!address) line = name;
  else {
    const n = fold(name);
    const a = fold(address);
    if (n === a || n.includes(a)) line = name;
    else if (a.includes(n)) line = address;
    else {
      const [first, ...rest] = address.split(/\s*,\s*/);
      line = n.includes(fold(first)) ? [name, ...rest].join(", ") : `${name}, ${address}`;
    }
  }
  const venueKey = fold(line);
  // Some calendars repeat the meeting label in the venue field.
  return line && venueKey !== title && venueKey !== `${title} meeting` ? line : "";
}

/** Observed process stage of one meeting: scheduled, agenda, held, outcomes, or unstaged. */
export function meetingStageKey(row) {
  return observedMeetingStage(meetingObservedState(row)) || "unstaged";
}

function isoDayOf(value) {
  const match = String(value ?? "").match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

/**
 * Default reading order for a list: meetings within the upcoming horizon
 * soonest first, then meetings already held most recent first, then meetings
 * dated beyond the horizon, then undated rows. Rows are never dropped and ties
 * keep their incoming order. Without an as-of day the rows are returned as given.
 */
export function orderMeetingsUpcomingFirst(rows, asOf) {
  const list = Array.isArray(rows) ? rows : [];
  const today = isoDayOf(asOf);
  if (!today) return list;
  const horizon = new Date(`${today}T00:00:00Z`);
  horizon.setUTCDate(horizon.getUTCDate() + MEETINGS_UPCOMING_HORIZON_DAYS);
  const horizonDay = horizon.toISOString().slice(0, 10);
  const band = (day) => (!day ? 3 : day < today ? 1 : day <= horizonDay ? 0 : 2);
  return list
    .map((row, index) => {
      const day = isoDayOf(row?.event_date);
      return { row, index, day, band: band(day) };
    })
    .sort((a, b) => {
      if (a.band !== b.band) return a.band - b.band;
      if (a.day !== b.day && a.day && b.day) return a.band === 1 ? b.day.localeCompare(a.day) : a.day.localeCompare(b.day);
      return a.index - b.index;
    })
    .map((item) => item.row);
}

function withDisplayFields(row) {
  return {
    ...row,
    display_title: meetingDisplayTitle(row) || "Meeting",
    venue_display: meetingVenueDisplay(row) || null,
    process_stage: meetingStageKey(row),
  };
}

function browseModelRows(model) {
  if (!model || model.schema !== MEETING_SHARED_READ_MODEL_SCHEMA || !Array.isArray(model.rows)) {
    throw new Error("shared meeting read model is unavailable");
  }
  const ids = new Set();
  for (const row of model.rows) {
    if (!row?.meeting_id || ids.has(row.meeting_id)) throw new Error("shared meeting identity is not unique");
    ids.add(row.meeting_id);
  }
  return model.rows;
}

function modelStamp(model, rows) {
  return {
    generated_at: model.generated_at || model.freshness?.generated_at || null,
    row_count: rows.length,
    first_id: rows[0]?.meeting_id || null,
    last_id: rows.at(-1)?.meeting_id || null,
  };
}

function browseFilters(input) {
  return {
    from: input.from || null,
    to: input.to || null,
    availability: input.availability || null,
    attendance_modes: input.attendanceModes,
    activity: input.activity,
    speaking_rights: input.speakingRights,
    observer_access: input.observerAccess,
    source_contract_id: input.sourceContractId,
    source_system: input.sourceSystem,
    institution: input.institution,
    body: input.body,
    agency: input.agency,
    community_board: input.communityBoard,
    geography: input.geography,
    query: input.query,
    status: input.status,
    ...(input.stage ? { stage: input.stage } : {}),
    ...(input.entryKind ? { entryKind: input.entryKind } : {}),
    ...(input.order && input.order !== "date" ? { order: input.order } : {}),
  };
}

export function normalizeMeetingsBrowseInput(input = {}) {
  assertObject(input, "meetings.browse");
  for (const field of Object.keys(input)) {
    if (!MEETINGS_BROWSE_INPUT_FIELDS.has(field)) throw new TypeError(`meetings.browse does not accept field: ${field}`);
  }
  const from = input.from ?? input.dateFrom;
  const to = input.to ?? input.dateTo;
  for (const [field, value] of [["from", from], ["to", to]]) {
    if (value !== undefined && value !== null && !validISODate(value)) throw new TypeError(`${field} must be a valid ISO date`);
  }
  if (from && to && from > to) throw new TypeError("from must not be later than to");
  const availability = input.availability == null ? null : input.availability;
  const availabilityValidation = availability == null
    ? { ok: true, canonical: null }
    : (awaitableValidation(availability));
  if (!availabilityValidation.ok) throw new TypeError(`availability is invalid: ${availabilityValidation.errors[0]?.code || "invalid"}`);
  const attendanceModes = browseArray(input.attendanceModes ?? input.attendance, "attendanceModes", MEETINGS_ATTENDANCE_MODES);
  const normalized = {
    from: from || null,
    to: to || null,
    availability: availabilityValidation.canonical,
    attendanceModes,
    activity: browseEnum(input.activity, "activity", MEETINGS_BROWSE_ACTIVITY),
    speakingRights: browseEnum(input.speakingRights, "speakingRights", MEETINGS_BROWSE_SPEAKING_RIGHTS),
    observerAccess: browseEnum(input.observerAccess, "observerAccess", MEETINGS_BROWSE_OBSERVER_ACCESS),
    sourceContractId: browseString(input.sourceContractId, "sourceContractId"),
    sourceSystem: browseString(input.sourceSystem, "sourceSystem"),
    institution: browseString(input.institution, "institution"),
    body: browseString(input.body, "body"),
    agency: browseString(input.agency, "agency"),
    communityBoard: browseString(input.communityBoard, "communityBoard"),
    geography: browseString(input.geography ?? input.placeScope, "geography"),
    query: browseString(input.query ?? input.textQuery, "query"),
    status: browseString(input.status, "status"),
    stage: browseEnum(input.stage, "stage", MEETINGS_BROWSE_STAGES),
    entryKind: browseEnum(input.entryKind, "entryKind", MEETING_ENTRY_KINDS),
    order: browseEnum(input.order, "order", MEETINGS_BROWSE_ORDERS) || "date",
    limit: input.limit == null ? MEETINGS_BROWSE_LIMITS.default : input.limit,
    cursor: input.cursor == null ? null : input.cursor,
  };
  if (!Number.isInteger(normalized.limit) || normalized.limit < MEETINGS_BROWSE_LIMITS.minimum || normalized.limit > MEETINGS_BROWSE_LIMITS.maximum) {
    throw new TypeError(`limit must be an integer from ${MEETINGS_BROWSE_LIMITS.minimum} through ${MEETINGS_BROWSE_LIMITS.maximum}`);
  }
  if (normalized.cursor !== null && (typeof normalized.cursor !== "string" || normalized.cursor.length > MEETINGS_BROWSE_LIMITS.cursorMaximumLength)) {
    throw new TypeError("cursor must be a bounded string");
  }
  return normalized;
}

// Kept local so validation remains synchronous and capability modules stay transport-neutral.
function awaitableValidation(value) {
  // Importing the evaluator's validator would duplicate the availability contract's public API.
  // The evaluator is called below and reports the same structured errors; this probe is enough to
  // reject malformed expressions before a provider reads the model.
  const result = evaluateMeetingAvailabilityRows([], value);
  return result.errors.length ? { ok: false, errors: result.errors, canonical: null } : { ok: true, canonical: result.expression || null };
}

export const MEETINGS_BROWSE_CAPABILITY = deepFreeze({
  id: MEETINGS_BROWSE_CAPABILITY_ID,
  version: MEETINGS_BROWSE_CAPABILITY_VERSION,
  reference: MEETINGS_BROWSE_CAPABILITY_REFERENCE,
  owner: "meetings",
  operation: "read",
  authority: { class: "public-read", sideEffect: "none", approval: "none" },
  cost: { class: "bounded-static-read-model", machineFanOut: "one-materialized-model" },
  bounds: { input: MEETINGS_BROWSE_LIMITS, output: { maximumResults: MEETINGS_BROWSE_LIMITS.maximum } },
  input: {
    schema: "cityscroll.capability.meetings_browse.input.v1",
    filters: "bounded date range, canonical civil-time availability, attendance, activity, speaking rights, observer access, source contract/system, agency, board, geography, text, and lifecycle status",
    pagination: "opaque cursor bound to the normalized filters and read-model vintage",
    limits: MEETINGS_BROWSE_LIMITS,
  },
  output: {
    schema: "cityscroll.capability.meetings_browse.output.v1",
    fields: ["capability_reference", "availability", "results", "total_matches", "pagination", "filters", "applied_filters", "coverage", "freshness", "error"],
    availability: MEETINGS_BROWSE_AVAILABILITY,
    representations: MEETINGS_BROWSE_REPRESENTATIONS,
  },
  provenance: {
    identity: "meeting.meeting_id",
    sourceObservation: "meeting.source_record and meeting.source_receipt",
    coverage: "source and freshness envelopes from shared meeting read model",
  },
  freshness: {
    owner: "committed shared meeting read model",
    projection: "generated_at, checked_at, and per-source status",
  },
  provider: { id: MEETINGS_BROWSE_PROVIDER_ID, module: "worker/src/hearings.mjs", export: "workerMeetingsBrowse", store: "precomputed shared meeting read model", readModel: MEETING_SHARED_READ_MODEL_SCHEMA },
  examples: [
    {
      input: {
        from: "2026-10-01",
        to: "2026-10-31",
        availability: {
          timezone: "America/New_York",
          windows: [{ weekdays: [1, 2, 3, 4, 5], start: "17:00" }, { weekdays: [0, 6] }],
        },
      },
      output: { availability: "complete", pagination: { limit: 25, returned: 1 }, coverage: { state: "observed" } },
    },
    {
      input: { attendanceModes: ["remote"], limit: 10 },
      output: { availability: "empty", results: [], coverage: { unknown_start_exclusions: 0 } },
    },
  ],
  adapters: [
    { id: "worker-http.meetings-browse@1", module: "worker/src/hearings.mjs", kind: "http-route", route: "GET /hearings?from=…", surface: "Meeting browse", representations: MEETINGS_BROWSE_REPRESENTATIONS },
    { id: "mcp.browse_meetings@1", module: "worker/src/mcp.mjs", kind: "mcp-tool", tool: "browse_meetings", route: "POST /mcp", surface: "MCP", representations: MEETINGS_BROWSE_REPRESENTATIONS },
  ],
});

function browseResult(result, input) {
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new TypeError("meetings.browse provider must return an object");
  if (result.capability_reference !== MEETINGS_BROWSE_CAPABILITY_REFERENCE) throw new TypeError("meetings.browse capability reference drifted");
  if (!MEETINGS_BROWSE_AVAILABILITY.includes(result.availability)) throw new TypeError("meetings.browse availability is invalid");
  if (result.availability === "unavailable") {
    if (result.results !== null || result.error !== "unavailable") throw new TypeError("unavailable meetings.browse output is inconsistent");
    return result;
  }
  if (!Array.isArray(result.results) || result.results.length > MEETINGS_BROWSE_LIMITS.maximum || !Number.isInteger(result.total_matches) || result.total_matches < result.results.length) {
    throw new TypeError("meetings.browse results are invalid");
  }
  if (result.availability === "complete" && result.results.length === 0) throw new TypeError("empty browse result must use empty availability");
  if (result.availability === "empty" && result.results.length !== 0) throw new TypeError("non-empty browse result must use complete availability");
  const page = result.pagination;
  if (!page || page.limit !== input.limit || page.returned !== result.results.length || typeof page.truncated !== "boolean" || (page.next_cursor !== null && typeof page.next_cursor !== "string")) throw new TypeError("meetings.browse pagination is invalid");
  if (!result.coverage || !result.freshness || typeof result.freshness.as_of !== "string") throw new TypeError("meetings.browse coverage and freshness are required");
  return result;
}

/**
 * `fitPage(result, cursorAfter)` lets an adapter with a response size limit keep
 * fewer rows; `cursorAfter(returned)` is the cursor for the row after them.
 */
export function meetingsBrowseFromModel(model, input = {}, { today = null, fitPage = null } = {}) {
  const normalized = normalizeMeetingsBrowseInput(input);
  let rows;
  try { rows = browseModelRows(model); } catch {
    return { capability_reference: MEETINGS_BROWSE_CAPABILITY_REFERENCE, availability: "unavailable", results: null, total_matches: null, pagination: null, filters: null, applied_filters: null, coverage: null, freshness: null, error: "unavailable" };
  }
  const stamp = modelStamp(model, rows);
  const queryKey = fingerprint({ filters: browseFilters(normalized), model: stamp });
  let offset = 0;
  if (normalized.cursor) {
    const cursor = decodeCursor(normalized.cursor);
    if (cursor?.version !== 1 || cursor.query_key !== queryKey || !Number.isInteger(cursor.offset) || cursor.offset < 0) throw new TypeError("cursor is invalid or stale");
    offset = cursor.offset;
  }
  const candidates = rows.filter((row) => {
    const date = dateForRow(row);
    if (normalized.entryKind && meetingEntryKind(row) !== normalized.entryKind) return false;
    if (normalized.from && (!date || date < normalized.from)) return false;
    if (normalized.to && (!date || date > normalized.to)) return false;
    if (normalized.sourceContractId && row.source_contract_id !== normalized.sourceContractId) return false;
    if (normalized.sourceSystem && row.source_system !== normalized.sourceSystem) return false;
    if (normalized.institution && (row.institution_refs?.institution_ref || row.institution_ref || row.agency) !== normalized.institution) return false;
    if (normalized.body && (row.board_name || row.source_system || row.agency) !== normalized.body) return false;
    if (normalized.agency && row.agency !== normalized.agency) return false;
    if (normalized.communityBoard && String(row.board_id || "") !== normalized.communityBoard.replace(/^community-board:/, "")) return false;
    if (normalized.geography && !rowText(row).includes(normalized.geography.toLowerCase())
      && !affectedAreaText(row).includes(normalized.geography.toLowerCase())) return false;
    if (normalized.query && !rowText(row).includes(normalized.query.toLowerCase())) return false;
    if (normalized.activity && row.activity !== normalized.activity) return false;
    if (normalized.speakingRights && (row.speaking_rights || "unknown") !== normalized.speakingRights) return false;
    if (normalized.observerAccess && observerAccessForRow(row) !== normalized.observerAccess) return false;
    if (normalized.attendanceModes.length && !normalized.attendanceModes.includes(row.attendance_mode || attendanceModeForRecord(row))) return false;
    if (normalized.status && (row.status || row.lifecycle || row.schedule?.status) !== normalized.status) return false;
    return true;
  }).sort((left, right) => dateForRow(left).localeCompare(dateForRow(right)) || left.meeting_id.localeCompare(right.meeting_id));
  const modelAsOf = model.freshness?.checked_at || model.generated_at || "1900-01-01";
  const modelDay = String(modelAsOf).slice(0, 10);
  const validToday = typeof today === "string" && /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : null;
  const asOfDay = validToday && (!modelDay || validToday > modelDay) ? validToday : modelDay;
  const availability = evaluateMeetingAvailabilityRows(candidates, normalized.availability, { asOf: asOfDay });
  const available = normalized.order === "upcoming_first"
    ? orderMeetingsUpcomingFirst(availability.rows, asOfDay)
    : availability.rows;
  // Stage counts describe the list before the stage filter, so a reader sees
  // how many meetings each stage holds under every other filter.
  const stageCounts = Object.fromEntries(MEETINGS_BROWSE_STAGES.map((stage) => [stage, 0]));
  for (const row of available) stageCounts[meetingStageKey(row)] += 1;
  const matched = normalized.stage ? available.filter((row) => meetingStageKey(row) === normalized.stage) : available;
  const unknownStart = normalized.availability
    ? availability.counts.unknown_start
    : candidates.filter((row) => !scheduleHasExactTime(row.schedule)).length;
  const pageRows = matched.slice(offset, offset + normalized.limit).map(withDisplayFields);
  const nextOffset = offset + pageRows.length;
  const nextCursor = nextOffset < matched.length
    ? encodeCursor({ version: 1, query_key: queryKey, offset: nextOffset })
    : null;
  const filters = browseFilters(normalized);
  const result = {
    capability_reference: MEETINGS_BROWSE_CAPABILITY_REFERENCE,
    availability: pageRows.length ? "complete" : "empty",
    results: pageRows,
    total_matches: matched.length,
    pagination: { limit: normalized.limit, returned: pageRows.length, truncated: nextCursor !== null, next_cursor: nextCursor, total_count: matched.length, offset },
    filters,
    applied_filters: filters,
    coverage: {
      state: "observed",
      sources: model.sources || {},
      candidate_rows: candidates.length,
      matched_rows: matched.length,
      exclusions: { ...availability.counts, unknown_start: unknownStart },
      unknown_start_exclusions: unknownStart,
      stage_counts: stageCounts,
    },
    freshness: { ...(model.freshness || {}), as_of: model.generated_at || model.freshness?.generated_at || "unknown" },
    error: null,
  };
  const cursorAfter = (returned) => encodeCursor({ version: 1, query_key: queryKey, offset: offset + returned });
  return browseResult(fitPage ? fitPage(result, cursorAfter) : result, normalized);
}

export async function executeMeetingsBrowse(provider, input = {}) {
  const normalized = normalizeMeetingsBrowseInput(input);
  if (!provider || provider.capabilityReference !== MEETINGS_BROWSE_CAPABILITY_REFERENCE
      || provider.providerId !== MEETINGS_BROWSE_PROVIDER_ID || typeof provider.execute !== "function") {
    throw new TypeError("meetings.browse requires the registered explicit provider");
  }
  return browseResult(await provider.execute(normalized), normalized);
}

function assertAvailableMeeting(meeting, input) {
  if (!meeting || typeof meeting !== "object" || Array.isArray(meeting)
      || meeting.object_type !== "meeting"
      || meeting.meeting_id !== input.meetingId.trim()
      || !meeting.source_receipt
      || !meeting.source_record) {
    throw new TypeError("available meeting has incomplete exact identity or provenance");
  }
}

export function validateMeetingGetOutput(result, input) {
  validateMeetingGetInput(input);
  assertObject(result, "meeting.get provider output");
  if (result.capability_reference !== MEETING_GET_CAPABILITY_REFERENCE) throw new TypeError("meeting.get capability reference drifted");
  if (!MEETING_GET_AVAILABILITY.includes(result.availability)) throw new TypeError("meeting.get availability is invalid");
  if (result.availability === "available") {
    assertAvailableMeeting(result.meeting, input);
    if (!result.coverage || !result.freshness || typeof result.freshness.as_of !== "string" || result.error !== null) {
      throw new TypeError("available meeting requires coverage, freshness, and no error");
    }
  } else if (result.meeting !== null || !["not-found", "unavailable"].includes(result.error)) {
    throw new TypeError("meeting.get unavailable output is inconsistent");
  }
  return result;
}

function modelRows(model) {
  if (!model || model.schema !== MEETING_SHARED_READ_MODEL_SCHEMA || !Array.isArray(model.rows)) {
    throw new Error("shared meeting read model is unavailable");
  }
  const ids = new Set();
  for (const row of model.rows) {
    if (!row?.meeting_id || ids.has(row.meeting_id)) throw new Error("shared meeting identity is not unique");
    ids.add(row.meeting_id);
  }
  return model.rows;
}

/** Execute meeting.get against an already loaded static/KV model. */
export function meetingGetFromModel(model, input) {
  validateMeetingGetInput(input);
  let rows;
  try { rows = modelRows(model); } catch {
    return {
      capability_reference: MEETING_GET_CAPABILITY_REFERENCE,
      availability: "unavailable",
      meeting: null,
      source: null,
      coverage: null,
      freshness: null,
      error: "unavailable",
    };
  }
  const meeting = rows.find((row) => row.meeting_id === input.meetingId.trim()) || null;
  if (!meeting) {
    return {
      capability_reference: MEETING_GET_CAPABILITY_REFERENCE,
      availability: "not_yet_public",
      meeting: null,
      source: null,
      coverage: model.sources || null,
      freshness: { ...(model.freshness || {}), as_of: model.generated_at || "unknown" },
      error: "not-found",
    };
  }
  const source = meeting.source_system || "unknown";
  return {
    capability_reference: MEETING_GET_CAPABILITY_REFERENCE,
    availability: "available",
    meeting: {
      ...meeting,
      source_presence: { status: "present", publisher_identifier: meeting.publisher_identifier || meeting.source_record_id || null },
      source_observation: {
        observed_at: meeting.source_receipt?.observed_at || null,
        observed_on: meeting.source_receipt?.observed_at?.slice(0, 10) || null,
      },
      minutes: { status: meeting.minutes_freshness?.status || "unknown", checked_at: meeting.minutes_freshness?.checked_at || null },
      city_record_join: {
        status: meeting.source_system === "city_record" ? "source_record"
          : meeting.meeting_join?.join?.matched === true ? "matched"
          : meeting.meeting_join?.reason === "no_city_record_notice" ? "none" : "unknown",
        reason: meeting.meeting_join?.reason || null,
        scope: "Join to the retained City Record notices; an absent join does not mean the source meeting is absent.",
      },
    },
    source: meeting.source_record || { source_system: source, identifier: meeting.source_record_id || null },
    coverage: { state: "observed", sources: model.sources || {}, source_system: source },
    freshness: { ...(model.freshness || {}), as_of: model.generated_at || "unknown" },
    error: null,
  };
}

export function executeMeetingGet(provider, input) {
  validateMeetingGetInput(input);
  if (!provider || provider.capabilityReference !== MEETING_GET_CAPABILITY_REFERENCE
      || provider.providerId !== MEETING_GET_PROVIDER_ID || typeof provider.execute !== "function") {
    throw new TypeError("meeting.get requires the registered explicit provider");
  }
  return Promise.resolve(provider.execute(input)).then((result) => validateMeetingGetOutput(result, input));
}
