// Exams list at /browse/exams/ as a thin server-rendered projection.
//
// One deterministic pipeline: a query becomes a state, the state selects one
// `exams.browse@1` execution over the committed staffing-exams read model, and
// that single result feeds the HTML document, the semantic XML view and the
// parity checks. Each exam is stated once: one status, one pay line, one
// application window. The date DCAS's open-exam schedule was last checked is
// always shown, and flagged when it is past its refresh window.

import { examsBrowseProvider, executeExamsBrowse, EXAMS_BROWSE_CAPABILITY_REFERENCE, EXAMS_BROWSE_ELIGIBILITY, EXAMS_BROWSE_LIMITS, EXAMS_BROWSE_STATUS_FILTERS } from "../capabilities/exams.mjs";
import { serializeCapabilityXml } from "../capabilities/semantic_view_projection.mjs";
import { renderCapabilityPageShell } from "./capability_ui_shell.mjs";
import { recordCardData, recordCardDeadline, renderRecordCardHTML } from "./record_card.mjs";

export const EXAMS_PAGE_SCHEMA = "cityscroll.exams_capability_page.v1";
export const EXAMS_PAGE_ROUTE = "/browse/exams/";
export const EXAMS_PAGE_CAPABILITY = EXAMS_BROWSE_CAPABILITY_REFERENCE;
export const EXAMS_PAGE_LIMIT = EXAMS_BROWSE_LIMITS.default;
const EXAMS_MODEL_PATH = "/data/staffing_exams.json";
const MONTHS = Object.freeze(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);
const DEFAULT_STATUS = "current";

const STATUS_TABS = Object.freeze([
  ["current", "Open and upcoming", "current"],
  ["open", "Open now", "open"],
  ["upcoming", "Upcoming", "upcoming"],
  ["closed", "Closed", "closed"],
]);
const ELIGIBILITY_LABELS = Object.freeze({ open_competitive: "Open to anyone", promotion: "Current city employees" });

const clean = (value, max = 240) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));

/** `2026-11-28` as `Nov 28, 2026`; anything that is not a day is dropped. */
export function examsDay(value) {
  const match = clean(value, 40).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return "";
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return "";
  return `${MONTHS[month - 1]} ${day}, ${match[1]}`;
}

// ---------------------------------------------------------------------------
// Query state

export function parseExamsQuery(input) {
  const params = input instanceof URLSearchParams ? input : new URLSearchParams(String(input || ""));
  // `window` is the earlier name for the status control, with `actionable` for open and upcoming.
  const window = clean(params.get("window"), 40);
  const status = clean(params.get("status"), 40) || (window === "actionable" ? DEFAULT_STATUS : window);
  const eligibility = clean(params.get("eligibility"), 40);
  const interest = clean(params.get("interest"), 80);
  return {
    q: clean(params.get("q")),
    status: EXAMS_BROWSE_STATUS_FILTERS.includes(status) ? status : DEFAULT_STATUS,
    eligibility: EXAMS_BROWSE_ELIGIBILITY.includes(eligibility) ? eligibility : "",
    // One job area; the earlier comma-separated multi-selection is not a filter this list applies.
    interest: /^[a-z0-9-]+$/.test(interest) && interest !== "all" ? interest : "",
    cursor: clean(params.get("cursor"), EXAMS_BROWSE_LIMITS.cursorMaximumLength),
  };
}

export function examsHref(state, { set = {}, drop = [] } = {}) {
  const next = { ...state, ...set };
  for (const key of drop) next[key] = "";
  const params = new URLSearchParams();
  if (next.q) params.set("q", next.q);
  if (next.status && next.status !== DEFAULT_STATUS) params.set("status", next.status);
  if (next.eligibility) params.set("eligibility", next.eligibility);
  if (next.interest) params.set("interest", next.interest);
  if (next.cursor) params.set("cursor", next.cursor);
  const query = params.toString();
  return `${EXAMS_PAGE_ROUTE}${query ? `?${query}` : ""}`;
}

export function examsCapabilityInput(state, { asOf } = {}) {
  return {
    ...(state.q ? { query: state.q } : {}),
    status: state.status || DEFAULT_STATUS,
    ...(state.eligibility ? { eligibility: state.eligibility } : {}),
    ...(state.interest ? { interest: state.interest } : {}),
    ...(asOf ? { asOf } : {}),
    ...(state.cursor ? { cursor: state.cursor } : {}),
  };
}

// ---------------------------------------------------------------------------
// Read

/**
 * Run `exams.browse@1` for a state over the committed staffing-exams read model,
 * reading each status on `clock`'s civil day. A cursor the model no longer
 * honours answers with the first page rather than an error.
 */
export async function loadExamsPage(state, { readAsset, clock } = {}) {
  const asOf = clock instanceof Date && !Number.isNaN(clock.valueOf()) ? clock.toISOString().slice(0, 10) : null;
  const provider = examsBrowseProvider(async () => {
    const response = await readAsset(EXAMS_MODEL_PATH);
    if (!response?.ok) throw new Error(`staffing exams read model ${response?.status}`);
    return response.json();
  });
  try {
    return { state, result: await executeExamsBrowse(provider, examsCapabilityInput(state, { asOf })) };
  } catch (error) {
    if (!state.cursor || !(error instanceof TypeError)) throw error;
    const first = { ...state, cursor: "" };
    return { state: first, result: await executeExamsBrowse(provider, examsCapabilityInput(first, { asOf })) };
  }
}

// ---------------------------------------------------------------------------
// Render

const STATUS_TONE = Object.freeze({ open: " cap-signal-success", canceled: " cap-signal-danger", postponed: " cap-signal-caution" });

const EXAM_STATUS_NOTE = Object.freeze({ canceled: "Canceled", postponed: "Postponed", unscheduled: "Dates not published" });

/** One exam as the shared record card's data: salary, fee and who can apply are its facts. */
export function examRecordCard(row, { now = null } = {}) {
  const deadline = row.status === "open"
    ? recordCardDeadline(row.application_end, { now, label: "Apply by", mode: "left" })
    : row.status === "upcoming"
      ? recordCardDeadline(row.application_start, { now, label: "Opens", mode: "in" })
      : row.status === "closed"
        ? recordCardDeadline(row.application_end, { now, label: "Closed", mode: "none" })
        : null;
  const apply = row.status === "open" && row.application_url
    ? { label: "Apply on the official site", href: row.application_url, external: true }
    : null;
  const notice = row.notice_url ? { label: "Notice of Examination", href: row.notice_url, external: true } : null;
  return recordCardData({
    id: row.id,
    kind: "exam",
    kindLabel: "Exam",
    agency: "DCAS",
    deadline,
    title: row.display_title,
    href: row.exam_href,
    facts: [row.salary?.label, row.fee?.label, row.eligibility_label],
    gaps: [EXAM_STATUS_NOTE[row.status]],
    primary: apply || notice,
    secondary: apply ? notice : null,
  });
}

function renderRow(row, now) {
  return renderRecordCardHTML(examRecordCard(row, { now }), {
    esc,
    heading: "h2", headingClassName: "cap-row-title",
    className: `cap-row career-card${STATUS_TONE[row.status] ? ` record-card-status-${row.status}` : ""}`,
    idAttribute: false,
    attributes: ` data-id="${esc(row.id)}" data-status="${esc(row.status)}"`,
  });
}

function renderStatusBar(state, result) {
  const counts = result.status_counts || {};
  const items = STATUS_TABS.map(([status, label, key]) => `<a class="cap-hub-tab" href="${esc(examsHref(state, { set: { status }, drop: ["cursor"] }))}"${state.status === status ? ' aria-current="page"' : ""}>${esc(label)} <span class="cap-tab-count">${esc(Number(counts[key] ?? 0).toLocaleString("en-US"))}</span></a>`);
  return `<nav class="cap-hub-tabs cap-stage-bar" aria-label="Application status">${items.join("")}</nav>`;
}

function renderFilterForm(state, result) {
  const options = [`<option value="">All exams</option>`, ...EXAMS_BROWSE_ELIGIBILITY.map((value) => `<option value="${esc(value)}"${state.eligibility === value ? " selected" : ""}>${esc(ELIGIBILITY_LABELS[value])}</option>`)].join("");
  const areas = [...(result.interests || [])];
  if (state.interest && !areas.some((area) => area.id === state.interest)) areas.push({ id: state.interest, label: state.interest });
  const interestOptions = [`<option value="">All job areas</option>`, ...areas.map((area) => `<option value="${esc(area.id)}"${state.interest === area.id ? " selected" : ""}>${esc(area.label)}</option>`)].join("");
  return `<form class="cap-filter-bar cap-contracts-form" method="get" action="${EXAMS_PAGE_ROUTE}" role="search" aria-label="Filter exams">${state.status !== DEFAULT_STATUS ? `<input type="hidden" name="status" value="${esc(state.status)}">` : ""}<div class="cap-filter-grid"><div class="cap-field cap-field-wide"><label for="exams-q">Keyword</label><input id="exams-q" type="search" name="q" value="${esc(state.q)}" placeholder="nurse, inspector, 7316"></div><div class="cap-field"><label for="exams-eligibility">Who can apply</label><select id="exams-eligibility" name="eligibility">${options}</select></div><div class="cap-field cap-field-long"><label for="exams-interest">Job area</label><select id="exams-interest" name="interest">${interestOptions}</select></div><div class="cap-field cap-field-action"><button type="submit" class="cap-button">Apply filters</button></div></div></form>`;
}

function interestLabel(result, id) {
  return (result.interests || []).find((area) => area.id === id)?.label || id;
}

function renderChips(state, result) {
  const chips = [
    state.q ? { label: `Keyword: ${state.q}`, href: examsHref(state, { drop: ["q", "cursor"] }) } : null,
    state.eligibility ? { label: `Who can apply: ${ELIGIBILITY_LABELS[state.eligibility]}`, href: examsHref(state, { drop: ["eligibility", "cursor"] }) } : null,
    state.interest ? { label: `Job area: ${interestLabel(result, state.interest)}`, href: examsHref(state, { drop: ["interest", "cursor"] }) } : null,
  ].filter(Boolean);
  if (!chips.length) return "";
  const items = chips.map((chip) => `<li><a class="cap-chip" href="${esc(chip.href)}" aria-label="${esc(`Remove filter: ${chip.label}`)}">${esc(chip.label)}<span class="cap-chip-x" aria-hidden="true"> ×</span></a></li>`).join("");
  const clear = chips.length > 1 ? `<li><a class="cap-chip cap-chip-clear" href="${esc(examsHref(state, { drop: ["q", "eligibility", "interest", "cursor"] }))}">Clear all filters</a></li>` : "";
  return `<ul class="cap-chip-row" aria-label="Active filters">${items}${clear}</ul>`;
}

function renderEmpty(state, result) {
  if (result.availability === "unavailable") {
    return `<section class="cap-empty" aria-labelledby="exams-empty-title" data-empty-reason="unavailable"><h2 id="exams-empty-title">Exams could not be read</h2><p>The list is not available right now. <a href="${esc(examsHref(state))}">Reload this page</a>.</p></section>`;
  }
  const removals = [
    state.q ? `<li><a href="${esc(examsHref(state, { drop: ["q", "cursor"] }))}">Remove keyword ${esc(state.q)}</a></li>` : "",
    state.eligibility ? `<li><a href="${esc(examsHref(state, { drop: ["eligibility", "cursor"] }))}">Remove who can apply</a></li>` : "",
    state.interest ? `<li><a href="${esc(examsHref(state, { drop: ["interest", "cursor"] }))}">Remove job area</a></li>` : "",
    state.status !== "all" ? `<li><a href="${esc(examsHref(state, { set: { status: "all" }, drop: ["cursor"] }))}">Show every exam</a></li>` : "",
  ].join("");
  return `<section class="cap-empty" aria-labelledby="exams-empty-title" data-empty-reason="no-match"><h2 id="exams-empty-title">No exams match this selection</h2><p>No exam in this list matches every filter shown above.</p>${removals ? `<ul class="cap-empty-links">${removals}</ul>` : ""}</section>`;
}

function renderPagination(state, result) {
  const page = result.pagination;
  if (!page) return "";
  const links = [];
  if (page.previous_cursor) links.push(`<a href="${esc(examsHref(state, { set: { cursor: page.previous_cursor } }))}" rel="prev">Previous ${EXAMS_PAGE_LIMIT}</a>`);
  if (page.next_cursor) links.push(`<a href="${esc(examsHref(state, { set: { cursor: page.next_cursor } }))}" rel="next">Next ${EXAMS_PAGE_LIMIT}</a>`);
  return links.length ? `<nav class="cap-pagination" aria-label="More exams">${links.join("")}</nav>` : "";
}

function renderCount(result) {
  if (!result.total_matches) return "";
  const total = result.total_matches.toLocaleString("en-US");
  const page = result.pagination;
  const range = result.total_matches > page.returned && page.returned
    ? `Showing ${page.offset + 1}–${page.offset + page.returned} of ${total} exams`
    : `${total} ${result.total_matches === 1 ? "exam" : "exams"}`;
  return `<p class="cap-result-count" role="status">${esc(range)}</p>`;
}

/**
 * The line that says when DCAS's open-exam schedule was last read. It is always
 * shown; a date past its refresh window is said to be, never softened.
 */
function renderSourceCheck(result) {
  const check = result.source_check;
  if (!check) return "";
  const checked = examsDay(check.checked_on);
  if (!checked) return `<p class="cap-note" role="status" data-source-check="unknown">The date DCAS's open-exam schedule was last checked is not available.</p>`;
  if (check.stale) {
    return `<p class="cap-note" role="status" data-source-check="stale">DCAS open-exam schedule last checked ${esc(checked)}, ${esc(String(check.age_days))} days ago; DCAS refreshes it every ${esc(String(check.stale_after_days))} days.</p>`;
  }
  return `<p class="cap-provenance" data-source-check="current">DCAS open-exam schedule last checked ${esc(checked)}.</p>`;
}

/** The whole document for one `exams.browse@1` result. */
export function renderExamsCapabilityPage(result, opts = {}) {
  const state = opts.state || parseExamsQuery("");
  const rows = Array.isArray(result.results) ? result.results : [];
  const href = examsHref(state);
  const xmlHref = `${href}${href.includes("?") ? "&" : "?"}format=xml`;
  const unavailable = result.availability === "unavailable";
  const body = `<link rel="stylesheet" href="${esc(`${opts.assetPrefix || "/"}contracts-capability.css`)}"><header class="cap-header"><div><h1>Exams</h1><p class="cap-subtitle">Civil-service exams from DCAS, soonest deadline first.</p></div></header><div id="career-guide" data-exams-region data-browse-surface="exams">${unavailable ? "" : `${renderStatusBar(state, result)}${renderFilterForm(state, result)}${renderChips(state, result)}${renderCount(result)}`}<div id="career-results">${rows.length ? `<ul class="cap-list" data-exams-list>${rows.map((row) => renderRow(row, opts.now || result.freshness?.as_of || null)).join("")}</ul>` : renderEmpty(state, result)}</div>${renderPagination(state, result)}${unavailable ? "" : renderSourceCheck(result)}</div>`;
  return renderCapabilityPageShell({
    route: EXAMS_PAGE_ROUTE,
    title: "Exams",
    description: "New York City civil-service exams: open and upcoming applications, who can apply, fees and salaries.",
    capabilityRef: EXAMS_PAGE_CAPABILITY,
    activeNav: "browse",
    activeTab: "exams",
    canonicalHref: `https://cityscroll.org${EXAMS_PAGE_ROUTE}`,
    currentHref: href,
    xmlHref,
    externalReturn: opts.externalReturn || null,
    externalBridge: opts.externalBridge || null,
    bodyHtml: body,
    assetPrefix: opts.assetPrefix || "/",
  });
}

/** The semantic XML view of the same result the document renders. */
export function renderExamsCapabilityXml(result, { state } = {}) {
  return serializeCapabilityXml(EXAMS_PAGE_CAPABILITY, result, {
    route: state ? examsHref(state) : EXAMS_PAGE_ROUTE,
    generatedAt: result.freshness?.as_of || null,
  });
}
