import { buildNowSurface, nowDataDay, renderNowHeadHTML } from "./now_surface.mjs";
import { nowItemMatchesScope } from "./scope_now_adapter.mjs";
import { buildNowCalendarView, stableNowCalendarUid } from "./now_calendar.mjs";
import { bindCompactMonthCalendar, renderCompactMonth } from "./compact_calendar.mjs";
import {
  CALENDAR_VIEW_CALENDAR,
  installNowCalendarSwitch,
  nowCalendarFallbackNote,
  nowCalendarSwitchHTML,
  nowCalendarViewHref,
  resolveNowCalendarPresentation,
} from "./now_calendar_switch.mjs";
import { renderFollowDiscoveryForNow } from "./follow_discovery.mjs";
import {
  bindNowCardInspection,
  createNowCalendarDetailLoader,
} from "./now_inspection_projection.mjs";
import { nowDateLabel as sharedNowDateLabel, renderNowRecordCardHTML } from "./now_record_card.mjs";

let nowSourcesPromise = null;
export const NOW_SOURCE_TIMEOUT_MS = 12_000;

export function safeJson(load, shape, timeoutMs = NOW_SOURCE_TIMEOUT_MS) {
  let timer;
  const request = Promise.resolve().then(load)
    .then((payload) => ({ ...(payload || {}), status: "available" }))
    .catch((error) => ({ status: "unavailable", reason: error?.name || "request_failed", [shape]: [] }));
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: "unavailable", reason: "timeout", [shape]: [] }), timeoutMs);
  });
  return Promise.race([request, timeout]).finally(() => clearTimeout(timer));
}

function localJson(path, shape) {
  return safeJson(() => fetch(path, { cache: "no-cache" }).then((response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }), shape);
}

function workerJson(path, shape) {
  return safeJson(() => workerFetch(path, {}, NOW_SOURCE_TIMEOUT_MS).then((response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }), shape);
}

function workerThenLocal(workerPath, localPath, shape) {
  return safeJson(async () => {
    try {
      if (typeof workerFetch === "function") {
        const response = await workerFetch(workerPath, {}, NOW_SOURCE_TIMEOUT_MS);
        if (response.ok) {
          const payload = await response.json();
          if (payload && Array.isArray(payload[shape])) return payload;
        }
      }
    } catch {
      // Worker miss or timeout falls through to the committed snapshot.
    }
    const response = await fetch(localPath, { cache: "no-cache" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }, shape);
}

function loadNowSources() {
  if (nowSourcesPromise) return nowSourcesPromise;
  nowSourcesPromise = Promise.all([
    localJson("data/money_default_open.json", "notices"),
    workerThenLocal("/staffing-exams", "data/staffing_exams.json", "exams"),
    workerJson("/rules", "rules"),
    workerJson("/property-locations", "properties"),
    workerJson("/hearings", "hearings"),
    workerThenLocal("/land-upcoming-hearings", "data/land_upcoming_hearings.json", "hearings"),
    localJson("data/consultations.json", "consultations"),
  ]).then(([money, staffing, rules, property, meetings, land, consultations]) => ({
    money, staffing, rules, property, meetings, land, consultations,
  }));
  return nowSourcesPromise;
}

const DOMAIN_KEYS = Object.freeze({
  money: "tab_money", staffing: "tab_people", rules: "tab_rules",
  property: "tab_property", meetings: "tab_meetings", land: "tab_land",
});
function nowEsc(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function nowLang() {
  return globalThis.LANG || "en";
}

export function nowDateLabel(item) {
  return sharedNowDateLabel(item, t);
}

let nowCardClock = null;

function renderNowCardHTML(item) {
  return renderNowRecordCardHTML(item, { t, now: nowCardClock, lang: nowLang() });
}

function nowLaneHTML(id, titleKey, deckKey, items, emptyKey, extra = "") {
  return `<section class="now-lane" aria-labelledby="${id}-title">
    <header class="now-lane-head">
      <div><h3 id="${id}-title">${t(titleKey)}</h3><p>${t(deckKey)}</p></div>
      <span class="now-count">${t("results_count", { n: items.length })}</span>
    </header>
    <div class="now-list" data-now-list="${id}" data-now-count="${items.length}">
      ${items.length ? items.map(renderNowCardHTML).join("") : `<div class="empty">${t(emptyKey)}</div>`}
    </div>${extra}
  </section>`;
}

// The Cards body: the two existing lanes, untouched. This is also what
// paints when a Calendar request falls back for lack of density (A6): the
// default, no-JS-safe reading of Now never depends on the switch below.
function nowCardsBodyHTML(surface, undatedHTML) {
  return `<div class="now-lanes">
      ${nowLaneHTML("act-by", "now_act_by_title", "now_act_by_deck", surface.act_by.dated, "now_empty_act", undatedHTML)}
      ${nowLaneHTML("happening-soon", "now_happening_title", "now_happening_deck", surface.happening_soon.items, "now_empty_events")}
    </div>`;
}

// The Calendar body: the same eligible dated identities as the two Cards
// lanes above (A1), projected onto the shared compact month component.
// Undated open opportunities never reach this projection (A3).
function nowCalendarBodyHTML(calendarView) {
  return `<div class="now-calendar">${renderCompactMonth(calendarView)}</div>`;
}

/**
 * `options.view` is the requested presentation (defaults to Cards); the
 * switch always shows what actually painted, never what was merely
 * requested (A6). `options.currentHash` carries the shareable Now route so
 * the switch's two destinations stay ordinary, bookmarkable links.
 */
export function renderNowSurface(surface, options = {}) {
  const box = $("#nowview");
  if (!box) return;
  const currentHash = options.currentHash || "#now";
  nowCardClock = surface.generated_for || null;
  const calendarView = buildNowCalendarView(surface, { today: surface.generated_for });
  const presentation = resolveNowCalendarPresentation({ requested: options.view, sparse: calendarView.render !== true });
  const unavailable = surface.coverage.unavailable_sources;
  const coverage = unavailable.length
    ? `<div class="note warn" role="status">${t("now_source_unavailable", { sources: unavailable.map((domain) => t(DOMAIN_KEYS[domain])).join(", ") })}</div>` : "";
  const undated = surface.act_by.open_without_date;
  const undatedHTML = undated.length
    ? `<section class="now-undated" aria-labelledby="now-undated-title">
        <h4 id="now-undated-title">${t("now_open_without_date_title")}</h4>
        <p>${t("now_open_without_date_note")}</p>
        <div class="now-list" data-now-list="open-without-date" data-now-count="${undated.length}">${undated.map(renderNowCardHTML).join("")}</div>
      </section>` : "";
  const switchHTML = nowCalendarSwitchHTML({ view: presentation.view, currentHash, t, escape: nowEsc });
  const fallbackNote = nowCalendarFallbackNote({ ...presentation, t });
  const body = presentation.view === CALENDAR_VIEW_CALENDAR
    ? nowCalendarBodyHTML(calendarView)
    : nowCardsBodyHTML(surface, undatedHTML);
  const followDiscovery = renderFollowDiscoveryForNow(surface, {
    scope: options.scope || surface.scope || null,
    lens: options.lens || null,
    followLabel: t("now_email_me"),
  });
  box.innerHTML = `<div class="now-surface">
    <p class="now-back"><a href="/browse/">${t("back_browse")}</a></p>
    ${renderNowHeadHTML({
      t,
      dataDay: options.dataDay || surface.generated_for,
      lang: globalThis.LANG,
    })}
    ${followDiscovery}
    ${coverage}
    <div class="now-calview-row">
      <div class="now-calview-switch" id="now-calview-switch" role="group" aria-label="${nowEsc(t("now_calview_switch_label"))}">${switchHTML}</div>
      ${fallbackNote ? `<p class="now-calview-note" role="status">${nowEsc(fallbackNote)}</p>` : ""}
    </div>
    ${body}
  </div>`;
  installNowCalendarSwitch(globalThis.document, (view) => {
    location.hash = nowCalendarViewHref(view, currentHash);
  });
  // PX-01: idempotent and delegated, so switching between Cards and Calendar
  // repaints `#nowview` as often as the reader likes without a second listener.
  // Now calendar previews load shared overview detail through the existing
  // loadDetail contract; cards bind their own inline primary-inspect host.
  // The binder captures loadDetail once, so keep a mutable surface handle that
  // each render refreshes before any later inspect uses it.
  box.__nowInspectionSurface = surface;
  const loadDetail = (facts) => createNowCalendarDetailLoader(
    box.__nowInspectionSurface,
    { stableUid: stableNowCalendarUid },
  )(facts);
  bindCompactMonthCalendar(box, { loadDetail });
  bindNowCardInspection(box);
  announce(t("results_count", { n: surface.counts.total }));
}

export async function showNow(options = {}) {
  showTab("now");
  const box = $("#nowview");
  if (!box) return;
  box.hidden = false;
  box.innerHTML = `<div class="empty"><span class="loading" aria-hidden="true"></span> ${t("now_loading")}</div>`;
  const sources = await loadNowSources();
  if (!box.isConnected || !box.closest(".tabpane.active")) return;
  renderNowSurface(buildNowSurface(sources, {
    today: todayISO(), scope: options.scope || null,
    matchesScope: options.matchesScope || nowItemMatchesScope,
    compileActionRail: window.CrolActions?.compileActionRail,
  }), { view: options.view, currentHash: options.currentHash, dataDay: nowDataDay(sources) });
}

globalThis.loadNowSources = loadNowSources;
globalThis.renderNowSurface = renderNowSurface;
globalThis.showNow = showNow;
