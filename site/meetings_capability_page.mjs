// Meetings list at /browse/meetings/ as a thin server-rendered projection.
//
// One deterministic pipeline: a query becomes a state, the state becomes one
// `meetings.browse@1` input, the capability reads the committed shared meeting
// read model, and that single result feeds the HTML document, the semantic XML
// view and the parity checks. The page reads nothing the capability does not
// return, so the MCP tool, the XML view and this document agree row for row.
//
// The list opens on what is next (the capability's `upcoming_first` order),
// lists every meeting in the read model (retained past meetings included),
// leaves office closures and trial calendar entries to the Show filter, and is
// a page of 25 with a next-page link. Every active URL filter is one removable
// chip and one selected control. The module makes no browser request; the
// optional island only swaps the results region or appends the next 25.

import { meetingsBrowseFromModel } from "../capabilities/meetings.mjs";
import { serializeCapabilityXml } from "../capabilities/semantic_view_projection.mjs";
import { renderCapabilityPageShell } from "./capability_ui_shell.mjs";
import { recordCardData, recordCardDeadline, renderRecordCardHTML } from "./record_card.mjs";
import { entityRouteRef } from "./entity_pivot.mjs";
import { meetingCanonicalHref, meetingStartIsPlaceholder } from "./meeting_object_contract.mjs";
import { scheduleHasExactTime } from "./meeting_temporal_evidence.mjs";
import { buildSharedMeetingReadModel } from "./shared_meeting_read_model.mjs";

export const MEETINGS_PAGE_SCHEMA = "cityscroll.meetings_capability_page.v1";
export const MEETINGS_VIEW_SCHEMA = "cityscroll.meetings_browse_view.v1";
export const MEETINGS_PAGE_ROUTE = "/browse/meetings/";
export const MEETINGS_PAGE_CAPABILITY = "meetings.browse@1";
export const MEETINGS_PAGE_LIMIT = 25;
export const MEETINGS_ISLAND_PATH = "meetings_island.mjs";

const clean = (value, max = 300) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));

const fold = (value) => clean(value, 600).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const MONTHS = Object.freeze(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);
const WEEKDAYS = Object.freeze(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);

export const MEETINGS_STAGE_LABELS = Object.freeze({
  scheduled: "Scheduled",
  agenda: "Agenda",
  held: "Held",
  outcomes: "Outcomes",
  unstaged: "Stage not published",
});
const STAGE_ORDER = Object.freeze(["scheduled", "agenda", "held", "outcomes", "unstaged"]);

export const MEETINGS_WHEN_LABELS = Object.freeze({
  upcoming: "Upcoming",
  week: "Next 7 days",
  month: "Next 30 days",
  past: "Already held",
});

/** The Show filter: the default is meetings; each other value is one excluded kind. */
export const MEETINGS_SHOW = Object.freeze({
  "": Object.freeze({ kind: "meeting", label: "Meetings", one: "meeting", many: "meetings" }),
  closures: Object.freeze({ kind: "office_closure", label: "Office closures", one: "office closure", many: "office closures" }),
  trials: Object.freeze({ kind: "trial_calendar", label: "Trial calendars", one: "trial calendar entry", many: "trial calendar entries" }),
});

export const MEETINGS_BOROUGHS = Object.freeze(["Bronx", "Brooklyn", "Manhattan", "Queens", "Staten Island"]);

const SOURCE_LABELS = Object.freeze({
  city_record: "City Record",
  community_board: "Community board calendar",
  nyc_legistar_events: "Council Legistar",
  pdc_calendar: "Public Design Commission",
  bsa_calendar: "Board of Standards and Appeals calendar",
  oath_trial_calendar: "OATH trial calendar",
  public_body_calendar: "Public body calendar",
});

// Parameters the page applies, plus the ones that carry no filter: the document
// language, the semantic-view switch, the return-pill origin and traversal metadata.
const HANDLED_PARAMS = new Set(["q", "kw", "when", "day", "process", "stage", "boro", "agency", "show", "facet", "cursor", "format", "lang", "from", "legacy", "lens", "walk_source", "walk_query"]);

// ---------------------------------------------------------------------------
// Formatting

/** `2026-12-09` as `Wed, Dec 9, 2026`; anything else is dropped. */
export function meetingsDay(value) {
  const match = clean(value, 40).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return "";
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (month < 1 || month > 12 || day < 1 || day > 31) return "";
  const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
  return `${weekday}, ${MONTHS[month - 1]} ${day}, ${year}`;
}

/** `Dec 2, 2026`: a day with no weekday, for an as-of stamp. */
export function meetingsShortDay(value) {
  const match = clean(value, 40).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match && Number(match[2]) >= 1 && Number(match[2]) <= 12
    ? `${MONTHS[Number(match[2]) - 1]} ${Number(match[3])}, ${match[1]}`
    : "";
}

const NEW_YORK_PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", minute: "2-digit", hourCycle: "h23",
});

/**
 * When a meeting starts, as New York wall time. A stamp with an offset is
 * converted; a stamp without one is already wall time. The time is shown only
 * when the schedule is an exact time, never inferred from a bare date.
 */
export function meetingWhen(row) {
  const raw = clean(row?.schedule?.starts_at || row?.event_date, 60);
  const bareDay = raw.match(/^(\d{4}-\d{2}-\d{2})/)?.[1] || "";
  if (!bareDay) return { day: "", label: "", iso: "" };
  if (!scheduleHasExactTime(row?.schedule) || meetingStartIsPlaceholder(row)) {
    return { day: bareDay, label: meetingsDay(bareDay), iso: bareDay };
  }
  let day = bareDay;
  let hour;
  let minute;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const instant = new Date(raw);
    if (Number.isNaN(instant.getTime())) return { day: bareDay, label: meetingsDay(bareDay), iso: bareDay };
    const parts = Object.fromEntries(NEW_YORK_PARTS.formatToParts(instant).map((part) => [part.type, part.value]));
    day = `${parts.year}-${parts.month}-${parts.day}`;
    hour = Number(parts.hour);
    minute = parts.minute;
  } else {
    const time = raw.match(/T(\d{2}):(\d{2})/);
    if (!time) return { day: bareDay, label: meetingsDay(bareDay), iso: bareDay };
    hour = Number(time[1]);
    minute = time[2];
  }
  const twelve = hour % 12 === 0 ? 12 : hour % 12;
  return {
    day,
    label: `${meetingsDay(day)}, ${twelve}:${minute} ${hour < 12 ? "AM" : "PM"}`,
    iso: `${day}T${String(hour).padStart(2, "0")}:${minute}`,
  };
}

/** The institution that hosts a meeting, unless the title already names it. */
export function meetingHost(row, title = "") {
  const host = clean(row?.board_name || row?.agency || row?.agency_name || row?.governing_body?.name || row?.committee?.name, 160);
  if (!host) return "";
  const hostKey = fold(host);
  const titleKey = fold(title);
  return titleKey.includes(hostKey) || hostKey.includes(titleKey) ? "" : host;
}

// ---------------------------------------------------------------------------
// Query state

function first(params, ...names) {
  for (const name of names) {
    const value = clean(params.get(name), 240);
    if (value) return value;
  }
  return "";
}

const isDay = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value)
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

/**
 * Parse a request query into the page state. Parameters the page cannot apply
 * are kept in `unsupported` so the document names them instead of dropping them.
 */
export function parseMeetingsQuery(input) {
  const params = input instanceof URLSearchParams ? input : new URLSearchParams(String(input || "").replace(/^\?/, ""));
  const day = first(params, "day");
  const when = first(params, "when").toLowerCase();
  const process = first(params, "process", "stage").toLowerCase();
  const boro = first(params, "boro");
  const cursor = clean(params.get("cursor"), 512);
  const show = first(params, "show").toLowerCase();
  const state = {
    q: first(params, "q", "kw"),
    when: isDay(day) ? "day" : (Object.hasOwn(MEETINGS_WHEN_LABELS, when) ? when : ""),
    day: isDay(day) ? day : "",
    process: STAGE_ORDER.includes(process) ? process : "",
    boro: MEETINGS_BOROUGHS.find((name) => name.toLowerCase() === boro.toLowerCase()) || "",
    agency: first(params, "agency"),
    show: Object.hasOwn(MEETINGS_SHOW, show) ? show : "",
    facetAgencyRefs: [],
    cursor: /^[A-Za-z0-9_-]{1,512}$/.test(cursor) ? cursor : "",
    unsupported: [],
  };
  const facet = params.get("facet");
  if (facet && facet.length <= 2000) {
    try {
      const parsed = JSON.parse(facet);
      const refs = Array.isArray(parsed?.entity_refs_all) ? parsed.entity_refs_all : [];
      state.facetAgencyRefs = refs.filter((ref) => typeof ref === "string" && ref.startsWith("agency:")).slice(0, 8);
    } catch {
      // A facet that is not JSON names no scope.
    }
  }
  state.unsupported = [...new Set([...params.keys()].filter((key) => !HANDLED_PARAMS.has(key)))].sort().slice(0, 8);
  return state;
}

/** Name the agency a `facet` scope refers to, from the agencies the list actually holds. */
export function resolveFacetAgency(refs, agencyNames) {
  if (!refs?.length) return "";
  for (const name of [...new Set(agencyNames || [])].sort()) {
    if (refs.includes(entityRouteRef("agency", name))) return name;
  }
  return "";
}

/** The canonical address of a state; `set` overrides a parameter, a cursor survives only when set. */
export function meetingsHref(state, set = {}) {
  const values = {
    q: state.q,
    when: state.when === "day" ? "" : state.when,
    day: state.day,
    process: state.process,
    boro: state.boro,
    agency: state.agency,
    show: state.show,
    ...set,
  };
  const params = new URLSearchParams();
  for (const key of ["q", "when", "day", "process", "boro", "agency", "show", "cursor"]) {
    const value = values[key];
    if (value !== "" && value != null) params.set(key, String(value));
  }
  const query = params.toString();
  return `${MEETINGS_PAGE_ROUTE}${query ? `?${query}` : ""}`;
}

/**
 * The Board of Standards and Appeals sessions the committed calendar holds.
 * The published shared meeting read model is built without that calendar, while
 * the earlier Meetings document was built with it, so a list that read only the
 * published model would silently drop real hearings. The sessions are rebuilt
 * from the committed calendar by the model's own normalizer and appended; a
 * session the published model already carries is never listed twice.
 */
export function withBsaSessions(model, bsaIndex) {
  if (!model || !Array.isArray(model.rows) || !Array.isArray(bsaIndex?.rows || bsaIndex?.sessions)) return model;
  const extra = buildSharedMeetingReadModel({
    bsaCalendarIndex: bsaIndex,
    generatedAt: model.generated_at,
    now: model.freshness?.checked_at || model.generated_at,
  });
  const held = new Set(model.rows.map((row) => row.meeting_id));
  const rows = extra.rows.filter((row) => row.source_system === "bsa_calendar" && !held.has(row.meeting_id));
  if (!rows.length) return model;
  const existingBsa = model.rows.filter(row => row.source_system === "bsa_calendar").length;
  return {
    ...model,
    rows: [...model.rows, ...rows],
    counts: { ...model.counts, total: model.rows.length + rows.length, bsa_calendar: existingBsa + rows.length },
    sources: { ...model.sources, bsa_calendar: extra.sources.bsa_calendar },
  };
}

/** The day a list is read on: the day the shared meeting read model was last checked. */
export function modelAsOfDay(model) {
  return String(model?.freshness?.checked_at || model?.generated_at || "").slice(0, 10);
}

/** Pure calendar-day helper for the NYC timezone from an injected Date clock. */
export function meetingsCurrentNycDay(clock) {
  if (!(clock instanceof Date) || Number.isNaN(clock.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(clock);
  const byType = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return byType.year && byType.month && byType.day ? `${byType.year}-${byType.month}-${byType.day}` : null;
}

function addDays(day, count) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

/** The `meetings.browse@1` input for one state read on one as-of day. */
export function meetingsCapabilityInput(state, asOfDay, { agencyNames = [] } = {}) {
  const input = { order: "upcoming_first", limit: MEETINGS_PAGE_LIMIT, entryKind: MEETINGS_SHOW[state.show || ""].kind };
  if (state.q) input.query = state.q;
  if (state.process) input.stage = state.process;
  if (state.boro) input.geography = state.boro;
  const agency = state.agency || resolveFacetAgency(state.facetAgencyRefs, agencyNames);
  if (agency) input.agency = agency;
  if (state.cursor) input.cursor = state.cursor;
  if (asOfDay) {
    if (state.when === "day") { input.from = state.day; input.to = state.day; }
    else if (state.when === "upcoming") input.from = asOfDay;
    else if (state.when === "week") { input.from = asOfDay; input.to = addDays(asOfDay, 7); }
    else if (state.when === "month") { input.from = asOfDay; input.to = addDays(asOfDay, 30); }
    else if (state.when === "past") input.to = addDays(asOfDay, -1);
  } else if (state.when === "day") {
    input.from = state.day;
    input.to = state.day;
  }
  return input;
}

/**
 * Read one page. A cursor the read model has outgrown answers with the first
 * page and says so, instead of an error.
 */
export function buildMeetingsResult(model, state, { today = null } = {}) {
  const modelDay = modelAsOfDay(model);
  const validToday = typeof today === "string" && /^\d{4}-\d{2}-\d{2}$/.test(today) ? today : null;
  const asOfDay = validToday && (!modelDay || validToday > modelDay) ? validToday : modelDay;
  const agencyNames = state.facetAgencyRefs.length && Array.isArray(model?.rows)
    ? model.rows.map((row) => row?.agency).filter((name) => typeof name === "string")
    : [];
  const input = meetingsCapabilityInput(state, asOfDay, { agencyNames });
  try {
    return { result: meetingsBrowseFromModel(model, input, { today: validToday }), input, expiredCursor: false };
  } catch (error) {
    if (!input.cursor || !/cursor/i.test(String(error?.message))) throw error;
    const { cursor: _expired, ...rest } = input;
    return { result: meetingsBrowseFromModel(model, rest, { today: validToday }), input: rest, expiredCursor: true };
  }
}

// ---------------------------------------------------------------------------
// The one projection HTML and XML both read

function cardFor(row) {
  const title = clean(row.display_title || row.title, 300) || "Meeting";
  const when = meetingWhen(row);
  return {
    meeting_id: String(row.meeting_id),
    display_title: title,
    when: when.label,
    start: when.iso,
    stage: row.process_stage || "unstaged",
    host: meetingHost(row, title),
    venue_display: clean(row.venue_display, 300),
    source_system: clean(row.source_system, 60),
    href: `${meetingCanonicalHref(row.meeting_id)}/`,
  };
}

/** The bounded card list of one capability result: every title and venue once. */
export function meetingsViewPayload(result) {
  const rows = Array.isArray(result?.results) ? result.results : [];
  const stageCounts = result?.coverage?.stage_counts || {};
  return {
    schema: MEETINGS_VIEW_SCHEMA,
    capability_reference: MEETINGS_PAGE_CAPABILITY,
    availability: result?.availability || "unavailable",
    total_count: Number.isInteger(result?.total_matches) ? result.total_matches : 0,
    limit: result?.pagination?.limit ?? MEETINGS_PAGE_LIMIT,
    returned: rows.length,
    offset: result?.pagination?.offset ?? 0,
    next_cursor: result?.pagination?.next_cursor ?? null,
    as_of: result?.freshness?.as_of || null,
    stage_counts: Object.fromEntries(STAGE_ORDER.filter((id) => Number.isInteger(stageCounts[id])).map((id) => [id, stageCounts[id]])),
    items: rows.map(cardFor),
  };
}

/** The semantic XML view of the same result the document renders. */
export function renderMeetingsCapabilityXml(result, { state } = {}) {
  return serializeCapabilityXml(MEETINGS_PAGE_CAPABILITY, meetingsViewPayload(result), {
    route: state ? meetingsHref(state) : MEETINGS_PAGE_ROUTE,
    generatedAt: result?.freshness?.as_of || null,
  });
}

// ---------------------------------------------------------------------------
// HTML

function stageLabel(id) {
  return MEETINGS_STAGE_LABELS[id] || MEETINGS_STAGE_LABELS.unstaged;
}

/** One meeting as the shared record card: the place is its fact. */
export function meetingRecordCard(card, { now = null } = {}) {
  return recordCardData({
    id: card.meeting_id,
    kind: "meeting",
    kindLabel: "Meeting",
    agency: card.host,
    deadline: card.start ? recordCardDeadline(card.start, { now, text: card.when, mode: "in" }) : null,
    title: card.display_title,
    href: card.href,
    facts: [card.venue_display, card.stage !== "unstaged" ? stageLabel(card.stage) : ""],
    gaps: [card.start ? "" : "Date not published"],
    primary: { label: "Open the meeting", href: card.href },
  });
}

function renderCard(card, now) {
  const source = SOURCE_LABELS[card.source_system] ? `<p class="record-card-source">Source: ${esc(SOURCE_LABELS[card.source_system])}</p>` : "";
  return renderRecordCardHTML(meetingRecordCard(card, { now }), {
    esc,
    heading: "h2", headingClassName: "cap-row-title",
    className: "cap-row cap-meeting-row",
    idAttribute: false,
    attributes: ` data-id="${esc(card.meeting_id)}" data-stage="${esc(card.stage)}"`,
    slots: { end: source },
  });
}

export function activeMeetingFilterChips(state) {
  const chips = [];
  const add = (key, label, set) => chips.push({ key, label, href: meetingsHref(state, set) });
  if (state.show) add("show", `Show: ${MEETINGS_SHOW[state.show].label}`, { show: "" });
  if (state.q) add("q", `Keyword: ${state.q}`, { q: "" });
  if (state.when === "day") add("day", `Day: ${meetingsShortDay(state.day)}`, { day: "" });
  else if (state.when) add("when", `When: ${MEETINGS_WHEN_LABELS[state.when]}`, { when: "" });
  if (state.process) add("process", `Stage: ${stageLabel(state.process)}`, { process: "" });
  if (state.boro) add("boro", `Borough: ${state.boro}`, { boro: "" });
  if (state.agency) add("agency", `Agency: ${state.agency}`, { agency: "" });
  return chips;
}

function renderChips(chips) {
  if (!chips.length) return "";
  const items = chips.map((chip) => `<li><a class="cap-chip" href="${esc(chip.href)}" data-filter="${esc(chip.key)}" data-meetings-nav aria-label="${esc(`Remove filter: ${chip.label}`)}">${esc(chip.label)}<span class="cap-chip-x" aria-hidden="true"> ×</span></a></li>`).join("");
  const clearAll = chips.length > 1
    ? `<li><a class="cap-chip cap-chip-clear" href="${MEETINGS_PAGE_ROUTE}" data-meetings-nav>Clear all filters</a></li>`
    : "";
  return `<ul class="cap-chip-row" aria-label="Active filters">${items}${clearAll}</ul>`;
}

function option(value, label, selected) {
  return `<option value="${esc(value)}"${selected ? " selected" : ""}>${esc(label)}</option>`;
}

function renderFilterForm(state) {
  const whenOptions = [option("", "Any date", state.when === "" || state.when === "day"), ...Object.entries(MEETINGS_WHEN_LABELS).map(([value, label]) => option(value, label, state.when === value))].join("");
  const boroOptions = [option("", "All boroughs", !state.boro), ...MEETINGS_BOROUGHS.map((name) => option(name, name, state.boro === name))].join("");
  const showOptions = Object.entries(MEETINGS_SHOW).map(([value, show]) => option(value, show.label, state.show === value)).join("");
  const hidden = [
    state.process ? `<input type="hidden" name="process" value="${esc(state.process)}">` : "",
    state.agency ? `<input type="hidden" name="agency" value="${esc(state.agency)}">` : "",
    state.day ? `<input type="hidden" name="day" value="${esc(state.day)}">` : "",
  ].join("");
  return `<form class="cap-filter-bar cap-contracts-form" method="get" action="${MEETINGS_PAGE_ROUTE}" role="search" aria-label="Filter meetings" data-meetings-filters>${hidden}<div class="cap-filter-grid"><div class="cap-field cap-field-wide"><label for="meetings-kw">Keyword</label><input id="meetings-kw" type="search" name="q" value="${esc(state.q)}" placeholder="board, committee, street"></div><div class="cap-field"><label for="meetings-when">When</label><select id="meetings-when" name="when">${whenOptions}</select></div><div class="cap-field"><label for="meetings-boro">Borough</label><select id="meetings-boro" name="boro">${boroOptions}</select></div><div class="cap-field"><label for="meetings-show">Show</label><select id="meetings-show" name="show">${showOptions}</select></div><div class="cap-field cap-field-action"><button type="submit" class="cap-button">Apply filters</button></div></div></form>`;
}

/**
 * The stage rail. Its label stays out of the document until at least one stage
 * holds a meeting, so a label never sits over an empty row.
 */
function renderStageRail(state, stageCounts) {
  const stages = STAGE_ORDER.filter((id) => (stageCounts[id] || 0) > 0 || state.process === id);
  if (!stages.length) return "";
  const total = stages.reduce((sum, id) => sum + (stageCounts[id] || 0), 0);
  const pill = (label, count, href, current) => `<a class="cap-hub-tab" href="${esc(href)}"${current ? ' aria-current="page"' : ""} data-meetings-nav>${esc(label)} · <span class="cap-tab-count">${esc(count.toLocaleString("en-US"))}</span></a>`;
  const pills = [
    pill("All stages", total, meetingsHref(state, { process: "" }), !state.process),
    ...stages.map((id) => pill(stageLabel(id), stageCounts[id] || 0, meetingsHref(state, { process: id }), state.process === id)),
  ].join("");
  return `<nav class="cap-hub-tabs cap-stage-rail" aria-labelledby="meetings-stage-label"><span class="cap-rail-label" id="meetings-stage-label">Current stage</span>${pills}</nav>`;
}

function renderEmptyState(state, result, chips) {
  if (result.availability === "unavailable") {
    return `<section class="cap-empty" aria-labelledby="meetings-empty-title" data-empty-reason="unavailable"><h2 id="meetings-empty-title">Meetings could not be read</h2><p>The list is not available right now. <a href="${esc(meetingsHref(state))}">Reload this page</a>.</p></section>`;
  }
  const removeLinks = chips.length
    ? `<ul class="cap-empty-links">${chips.map((chip) => `<li><a href="${esc(chip.href)}" data-meetings-nav>Remove ${esc(chip.label)}</a></li>`).join("")}</ul>`
    : "";
  return `<section class="cap-empty" aria-labelledby="meetings-empty-title" data-empty-reason="no-match"><h2 id="meetings-empty-title">No meetings match this selection</h2><p>No meeting matches every filter shown above.${state.q ? " Try a broader keyword or remove the keyword." : ""}</p>${removeLinks}</section>`;
}

function renderCount(state, view, sortLabel) {
  if (!view.total_count) return "";
  const total = view.total_count.toLocaleString("en-US");
  const { one, many } = MEETINGS_SHOW[state.show || ""];
  const start = view.offset + 1;
  const end = view.offset + view.returned;
  const range = view.total_count > view.limit && view.returned
    ? `Showing ${start.toLocaleString("en-US")}–${end.toLocaleString("en-US")} of ${total} ${many}`
    : `${total} ${view.total_count === 1 ? one : many}`;
  return `<p class="cap-result-count" role="status" data-as-of="${esc(String(view.as_of || "").slice(0, 10))}" data-start="${start}" data-end="${end}" data-total="${view.total_count}" data-noun="${esc(many)}">${esc(range)}${view.returned ? ` · ${esc(sortLabel)}` : ""}</p>`;
}

function renderPagination(state, view) {
  const links = [];
  if (state.cursor && view.offset > 0) {
    links.push(`<a href="${esc(meetingsHref(state))}" data-meetings-nav>Back to the first ${MEETINGS_PAGE_LIMIT}</a>`);
  }
  if (view.next_cursor) {
    links.push(`<a href="${esc(meetingsHref(state, { cursor: view.next_cursor }))}" rel="next" data-meetings-more>Next ${MEETINGS_PAGE_LIMIT}</a>`);
  }
  return links.length ? `<nav class="cap-pagination" aria-label="More meetings">${links.join("")}</nav>` : "";
}

function renderSourceNote(result) {
  const sources = result?.coverage?.sources || {};
  const stale = Object.entries(sources)
    .filter(([, source]) => source && source.status && source.status !== "available")
    .map(([id]) => SOURCE_LABELS[id] || "Another calendar");
  return stale.length
    ? `<p class="cap-note" role="status" data-meetings-freshness="stale">${esc(stale.join(" and "))} ${stale.length === 1 ? "is" : "are"} out of date, so some meetings from ${stale.length === 1 ? "it" : "them"} may be missing.</p>`
    : "";
}

function renderProvenance(result) {
  const asOf = meetingsShortDay(result?.freshness?.as_of);
  return `<p class="cap-provenance">Meetings from the City Record, Council Legistar, community board calendars, and other public calendars.${asOf ? ` As of ${esc(asOf)}.` : ""}</p>`;
}

const PAGE_STYLES = `<style>.cap-rail-label{font-size:.8125rem;font-weight:700;color:var(--color-text-soft,#37414d)}.cap-stage-rail{margin-top:0}.cap-pagination a{display:inline-flex;align-items:center;min-height:2.75rem;padding:.4rem 1rem;border:1px solid var(--color-border-strong,#b8c0cb);border-radius:999px;background:var(--color-surface,#fff);font-weight:600;text-decoration:none}.cap-meeting-venue{overflow-wrap:anywhere}</style>`;

/**
 * The whole document for one result. `opts.state` is the parsed query and
 * `opts.expiredCursor` says the cursor in the address no longer fits the data.
 */
export function renderMeetingsCapabilityPage(result, opts = {}) {
  const state = opts.state || parseMeetingsQuery("");
  const view = meetingsViewPayload(result);
  const chips = activeMeetingFilterChips(state);
  const href = meetingsHref(state);
  const pageHref = state.cursor && !opts.expiredCursor ? meetingsHref(state, { cursor: state.cursor }) : href;
  const xmlHref = `${pageHref}${pageHref.includes("?") ? "&" : "?"}format=xml`;
  const sortLabel = state.when === "past" ? "Most recent first" : "Upcoming first";
  const list = view.items.length
    ? `<ul class="cap-list" id="meetingsfeed" data-meetings-list>${view.items.map((card) => renderCard(card, opts.now || view.as_of)).join("")}</ul>`
    : renderEmptyState(state, result, chips);
  const notes = [
    opts.expiredCursor ? `<p class="cap-note" role="status" data-meetings-cursor="expired">That page link is out of date. Showing the first ${MEETINGS_PAGE_LIMIT} meetings.</p>` : "",
    state.unsupported.length ? `<p class="cap-note" role="status" data-meetings-unsupported="${esc(state.unsupported.join(" "))}">This list does not apply ${esc(state.unsupported.length === 1 ? "this filter" : "these filters")}: ${esc(state.unsupported.join(", "))}.</p>` : "",
  ].join("");
  const body = `<link rel="stylesheet" href="${esc(`${opts.assetPrefix || "/"}contracts-capability.css`)}">${PAGE_STYLES}<header class="cap-header"><div><h1>Meetings</h1><p class="cap-subtitle">Public meetings and hearings, with agendas, outcomes, and where to attend.</p></div></header><div data-meetings-region data-browse-facet="meetings">${renderFilterForm(state)}${renderChips(chips)}${renderStageRail(state, view.stage_counts)}${notes}${renderSourceNote(result)}${renderCount(state, view, sortLabel)}${list}${renderPagination(state, view)}${renderProvenance(result)}</div>`;
  return renderCapabilityPageShell({
    route: MEETINGS_PAGE_ROUTE,
    title: "Meetings",
    description: "Public meetings and hearings in New York City, soonest first, with the board or agency, venue, and stage of each.",
    capabilityRef: MEETINGS_PAGE_CAPABILITY,
    activeNav: "browse",
    activeTab: "meetings",
    canonicalHref: `https://cityscroll.org${href}`,
    currentHref: href,
    xmlHref,
    externalReturn: opts.externalReturn || null,
    externalBridge: opts.externalBridge || null,
    bodyHtml: body,
    islandScript: `${opts.assetPrefix || "/"}${MEETINGS_ISLAND_PATH}`,
    assetPrefix: opts.assetPrefix || "/",
  });
}
