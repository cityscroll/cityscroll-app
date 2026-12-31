// The data health page: one row for each kind of record, with the day we last
// read it from the City. Every date is one the connector's own tools return.

import { RECORD_KINDS } from "../capabilities/record_dates.mjs";
import { RECORD_DATE_READINGS } from "../capabilities/record_date_readings.mjs";
import { DATA_HEALTH_PATH } from "./data_health_navigation.mjs";
import { renderCapabilityPageShell } from "./capability_ui_shell.mjs";

const RECORD_DATES_API = "https://api.cityscroll.org/record-dates";
const READ_TIMEOUT_MS = 12_000;

const STATES = Object.freeze([
  Object.freeze({ id: "behind", label: "Out of date", tone: "danger" }),
  Object.freeze({ id: "unknown", label: "Could not check", tone: "caution" }),
  Object.freeze({ id: "current", label: "Current", tone: "success" }),
]);

const esc = (value) => String(value ?? "").replace(/[<>&"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

const plainDate = (at) => new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "America/New_York" })
  .format(new Date(at.length === 10 ? `${at}T12:00:00Z` : at));

const unchecked = (kind) => ({ kind, last_read_at: null, state: "unknown" });

async function readOne(reading, fetchImpl) {
  try {
    const response = await fetchImpl(`${RECORD_DATES_API}?of=${reading.id}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
    const dates = response.ok ? (await response.json()).record_dates : null;
    // A kind the answer leaves out is a row nobody would miss, so it is shown as unchecked.
    if (dates?.length) return [...dates, ...reading.kinds.filter((kind) => !dates.some((date) => date.kind === kind)).map(unchecked)];
  } catch (error) {
    console.error(`record dates for ${reading.id}:`, String(error?.message || error));
  }
  return reading.kinds.map(unchecked);
}

/** Every reading's dates, asked at the same time. One that fails leaves its rows, marked unchecked. */
export async function readRecordDates(fetchImpl = fetch) {
  return (await Promise.all(RECORD_DATE_READINGS.map((reading) => readOne(reading, fetchImpl)))).flat();
}

/** Rows in reading order: out of date first, then unchecked, then current. */
export function recordDateRows(dates) {
  const rows = dates.filter((date) => RECORD_KINDS[date.kind])
    .map(({ kind, last_read_at: readAt, state, register, newer_copy: newerCopy, not_read: notRead, inputs }) => ({
      ...RECORD_KINDS[kind], kind, last_read_at: readAt, state,
      ...(register ? { register } : {}), ...(newerCopy ? { newer_copy: newerCopy } : {}), ...(notRead ? { not_read: notRead } : {}),
      ...(inputs ? { inputs } : {}),
    }));
  return STATES.flatMap(({ id }) => rows.filter((row) => row.state === id));
}

/** What a row adds for a register: when its publisher last changed it, and anything that stands between that and our copy. */
export function registerNotes({ publisher_changed_at: changed, copy_read_at: read, newer_at_publisher: newer, refused_on: refused, blocked, read_when_changed: whenChanged }) {
  return [
    changed ? `The publisher last changed it ${plainDate(changed)}.` : "The publisher does not say when it last changed.",
    ...(newer ? [`Our copy is from ${plainDate(read)}. ${whenChanged ? "We ask every day and read it again when it changes." : "We read this file at most once a week."}`] : []),
    ...(refused ? [blocked
      ? `The publisher blocked automated reading on ${plainDate(refused)}. Our copy is from ${read ? plainDate(read) : "an earlier day"}.`
      : `It could not be read on ${plainDate(refused)}.`] : []),
  ];
}

/** What a row adds for each source it leaves out: who, why, and how old our copy is. */
export const leftOutNotes = (sources = []) => sources.map(({ board, copy_from: copy, measured_at: on, reason }) => (
  `Not counting ${board}: its site answered with ${reason} on ${plainDate(on)}. Our copy is from ${copy ? plainDate(copy) : "an earlier day"}.`));

/** A row built from several sources gives the day of each. */
export const inputNotes = (inputs) => (inputs ? [`Built from ${inputs.map(({ name, last_read_at: at }) => `${name} (${at ? plainDate(at) : "no date yet"})`).join(", ")}.`] : []);

/** A resident can get two copies of some files. The row is dated by the older one and says which that is. */
export function newerCopyNote({ behind, read_at: at }) {
  return behind === "download"
    ? `The page shows a newer copy, read ${plainDate(at)}. The file you download is the one behind.`
    : `The file you download is newer, read ${plainDate(at)}. The page is the one behind.`;
}

function renderRow(row) {
  const state = STATES.find(({ id }) => id === row.state);
  const day = row.last_read_at
    ? `<time datetime="${esc(row.last_read_at)}">${esc(plainDate(row.last_read_at))}</time>`
    : "Not known";
  const readOn = [
    ...(row.register ? [`Checked ${day}`, ...registerNotes(row.register).map(esc)] : [day]),
    ...inputNotes(row.inputs).map(esc),
    ...(row.newer_copy ? [esc(newerCopyNote(row.newer_copy))] : []),
    ...leftOutNotes(row.not_read).map(esc),
  ].join("<br>");
  return `<tr data-record-kind="${esc(row.kind)}" data-state="${esc(row.state)}"><th scope="row">${esc(row.label)}</th>`
    + `<td data-label="We last read it">${readOn}</td>`
    + `<td data-label="The City updates it">${esc(row.city_updates)}</td>`
    + `<td data-label="Our copy"><span class="cap-signal cap-signal-${state.tone}">${state.label}</span></td>`
    + `<td data-label="Check it"><a href="${esc(row.city_page)}" aria-label="City’s page for ${esc(row.label)}">City’s page</a></td></tr>`;
}

export function renderRecordDatesPage(rows, { currentHref = "" } = {}) {
  const behind = rows.filter((row) => row.state === "behind").length;
  const summary = behind
    ? `${behind} of ${rows.length} kinds of record ${behind === 1 ? "is" : "are"} out of date, listed first. For ${behind === 1 ? "that one" : "those"}, check the City’s page.`
    : rows.some((row) => row.state === "unknown")
      ? "Some of our dates could not be checked just now. Use the City’s page for those."
      : "Every kind of record here is current.";
  return renderCapabilityPageShell({
    route: DATA_HEALTH_PATH,
    title: "Data health",
    description: "When CityScroll last read each kind of record from the City, and whether our copy is current.",
    activeNav: "",
    currentHref,
    bodyHtml: `<header class="cap-header"><div><p class="record-dates-eyebrow">Data health</p><h1>Is our copy as new as the City’s?</h1>`
      + `<p class="cap-subtitle">The day we last read each kind of record from the City. ${esc(summary)}</p></div></header>`
      + `<table class="record-dates"><thead><tr><th scope="col">Records</th><th scope="col">We last read it</th><th scope="col">The City updates it</th><th scope="col">Our copy</th><th scope="col">Check it</th></tr></thead>`
      + `<tbody>${rows.map(renderRow).join("")}</tbody></table>`
      + `<p class="record-dates-note">Answers in <a href="/use-with-ai/">Ask with AI</a> carry these same dates. How much we hold is on <a href="/stats.html">Stats</a>.</p>`,
  });
}

export async function handleRecordDatesPage(request, { fetchImpl = fetch } = {}) {
  const rows = recordDateRows(await readRecordDates(fetchImpl));
  const checked = rows.every((row) => row.state !== "unknown");
  return new Response(request.method === "HEAD" ? null : renderRecordDatesPage(rows, { currentHref: request.url }), {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": checked ? "public, max-age=60, s-maxage=300" : "public, max-age=30",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
