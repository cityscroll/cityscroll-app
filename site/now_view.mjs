import { buildNowSurface, nowDataDay } from "./now_surface.mjs";
import { nowItemMatchesScope } from "./scope_now_adapter.mjs";
import { buildNowCalendarView, stableNowCalendarUid } from "./now_calendar.mjs";
import { bindCompactMonthCalendar, renderCompactMonth } from "./compact_calendar.mjs";
import {
  CALENDAR_VIEW_CALENDAR,
  installNowCalendarSwitch,
  nowCalendarViewHref,
  resolveNowCalendarPresentation,
} from "./now_calendar_switch.mjs";
import { renderFollowDiscoveryForNow } from "./follow_discovery.mjs";
import {
  bindNowCardInspection,
  createNowCalendarDetailLoader,
} from "./now_inspection_projection.mjs";
import { nowDateLabel as sharedNowDateLabel, renderNowReadingHTML, renderNowRecordCardHTML } from "./now_record_card.mjs";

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
  const followOptions = {
    scope: options.scope || surface.scope || null,
    lens: options.lens || null,
    followLabel: t("now_email_me"),
  };
  box.innerHTML = renderNowReadingHTML({
    t,
    surface,
    dataDay: options.dataDay || surface.generated_for,
    lang: nowLang(),
    renderCard: renderNowCardHTML,
    emailHTML: renderFollowDiscoveryForNow(surface, { ...followOptions, part: "email" }),
    notesHTML: renderFollowDiscoveryForNow(surface, { ...followOptions, part: "notes" }),
    view: presentation.view,
    currentHash,
    fallback: presentation.fallback,
    fallbackReason: presentation.reason,
    calendarBody: presentation.view === CALENDAR_VIEW_CALENDAR ? nowCalendarBodyHTML(calendarView) : "",
    backLabel: t("back_browse"),
  });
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
