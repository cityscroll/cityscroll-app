// One Now item as the shared record card (site/record_card.mjs).
//
// /now/ is drawn twice: once at build time (site/primary_document_view.mjs)
// and again in the browser (site/now_view.mjs). Both call this module with
// their own translator, so the words on a card do not change after scripts
// load.

import { AFFORDANCE_ACTION_ROLES, affordanceHandoffPresentation } from "./affordance_grammar.mjs";
import { formatHumanDate } from "./human_date.mjs";
import { nowCalendarFallbackNote, nowCalendarSwitchHTML } from "./now_calendar_switch.mjs";
import {
  composeNowOverviewSummary,
  projectNowInspection,
  renderNowCardTitleClusterHTML,
  renderNowInspectionDetailHTML,
} from "./now_inspection_projection.mjs";
import { renderNowHeadHTML } from "./now_surface.mjs";
import { recordCardData, recordCardDeadline, renderRecordCardHTML } from "./record_card.mjs";

// The badge on an `act_by` card names the kind of window the card is about;
// the date label says when it closes; the control says what the next step does.
const WINDOW_KEYS = Object.freeze({
  bid: "now_window_response", apply: "now_window_application",
  comment: "now_window_comment", object: "now_window_objection",
  request_accommodation: "now_window_request",
});
const EVENT_KEYS = Object.freeze({
  hearing: "disposition_stage_hearing", auction: "property_event_auction",
  meeting: "now_event_meeting", effective: "rule_event_effective", decision: "rule_event_adoption",
});
const DATE_KEYS = Object.freeze({
  bid: "now_date_responses_due", apply: "now_date_apply_by",
  comment: "now_date_comment_by", object: "now_date_object_by",
  request_accommodation: "now_date_request_by", hearing: "now_date_hearing",
  meeting: "now_date_meeting", auction: "now_date_auction",
  effective: "now_date_effective", decision: "now_date_decision",
});
const DATE_KIND_IS_CARD_KIND = new Set(["hearing", "meeting", "auction", "effective"]);
// An instruction positioned against the reader's own document ("follow the
// response steps below") is re-pointed to name the page the link opens.
const LISTING_LABEL_KEYS = Object.freeze({
  next_action_response_guide: "now_action_response_instructions",
});
const CARD_KIND_BY_DOMAIN = Object.freeze({
  money: "bid", staffing: "exam", rules: "rule", property: "property", meetings: "meeting", land: "land_use",
});

function nowEsc(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function comparableFact(value) {
  return String(value || "").toLocaleLowerCase().replace(/\bdate\b/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function nowKindLabel(item, t) {
  const key = item.lane === "act_by" ? WINDOW_KEYS[item.kind] : EVENT_KEYS[item.kind];
  return key ? t(key) : String(item.kind || "").replaceAll("_", " ");
}

export function nowDateLabel(item, t) {
  if (!item.time?.value) return t("now_basis_no_date");
  const key = DATE_KEYS[item.kind];
  if (!key) return "";
  if (DATE_KIND_IS_CARD_KIND.has(item.kind)) return "";
  const label = t(key);
  return comparableFact(label) === comparableFact(nowKindLabel(item, t)) ? "" : label;
}

function nowActionLabel(action, t) {
  const key = action?.label_key;
  if (!key) return t("now_open_details");
  const listing = LISTING_LABEL_KEYS[key];
  if (listing) return t(listing);
  const label = t(key, action.label_vars || {});
  // `t` echoes the key back only when no dictionary carries it.
  return label === key ? (action.label || t("now_open_details")) : label;
}

/**
 * One accurately named next step. A publisher's URL is a handoff that says so
 * (arrow, new tab, announcement) and keeps the internal record link beside it
 * as the quiet secondary action, so leaving the site is never the only way on.
 */
function nowActions(item, t) {
  const action = item.action;
  const destination = action?.destination || item.route;
  const presentation = affordanceHandoffPresentation({
    href: destination,
    escape: nowEsc,
    newTabLabel: t("ext_link_new_tab_sr"),
  });
  const label = nowActionLabel(action, t);
  if (presentation.role === AFFORDANCE_ACTION_ROLES.handoff) {
    return {
      primary: { label, href: destination, attributes: presentation.attributes, html: `${presentation.glyph}${presentation.announcement}` },
      secondary: { label: t("now_open_details"), href: item.route },
    };
  }
  return { primary: { label, href: item.route }, secondary: null };
}

/** The card's data for one Now item. `t` is the caller's translator. */
export function nowRecordCard(item, { t, now = null, lang = "en" } = {}) {
  const projection = projectNowInspection(item) || item;
  const dated = Boolean(item.time?.value);
  const label = dated ? nowDateLabel(item, t) : "";
  const deadline = dated
    ? recordCardDeadline(item.time.value, {
      now,
      lang,
      time: item.time.precision === "instant",
      label,
      mode: item.lane === "act_by" ? "left" : "in",
      t,
    })
    : null;
  const { primary, secondary } = nowActions(item, t);
  return recordCardData({
    id: item.id,
    kind: CARD_KIND_BY_DOMAIN[item.domain] || "notice",
    kindLabel: nowKindLabel(item, t),
    agency: projection.agency,
    deadline,
    title: projection.title,
    href: item.route,
    facts: [projection.summary, item.source?.label ? t("now_source", { source: item.source.label }) : ""],
    gaps: [dated ? "" : t("now_open_without_date_title")],
    primary,
    secondary,
  });
}

/** The one HTML drawing of a Now card, shared by the build and the browser. */
export function renderNowRecordCardHTML(item, { t, now = null, lang = "en", fullRecordLabel } = {}) {
  const projection = projectNowInspection(item);
  const card = nowRecordCard(item, { t, now, lang });
  return renderRecordCardHTML(card, {
    esc: nowEsc,
    tag: "article",
    heading: "h3",
    className: `now-card${item.lane === "act_by" ? " record-card-act" : ""}`,
    attributes: ` data-now-item="${nowEsc(item.id)}" data-now-lane="${nowEsc(item.lane)}"`,
    slots: projection
      ? {
        title: renderNowCardTitleClusterHTML(projection, { esc: nowEsc, inner: true }),
        end: renderNowInspectionDetailHTML(projection, {
          esc: nowEsc,
          fullRecordLabel: fullRecordLabel || t("now_open_details"),
          withIdentity: false,
        }),
      }
      : {},
  });
}

const DOMAIN_LABEL_KEYS = Object.freeze({
  money: "tab_money", staffing: "tab_people", rules: "tab_rules",
  property: "tab_property", meetings: "tab_meetings", land: "tab_land",
});
const GROUP_KIND_KEYS = Object.freeze({
  bid: "now_group_kind_bid",
  hearing: "now_group_kind_hearing",
  meeting: "now_group_kind_meeting",
});
const WHERE_KEYS = Object.freeze({
  borough_and_board: "now_group_where_borough_and_board",
  board: "now_group_where_board",
  borough: "now_group_where_borough",
  district: "now_group_where_district",
  place: "now_group_where_place",
});

const SOLICITATION_CODE = /\b[A-Z]{1,4}-\d+[A-Z]?\b/g;
const BOROUGH_NAME = /\b(?:staten island|the bronx|bronx|brooklyn|manhattan|queens)\b/gi;
const BOARD_NAME = /\b(?:community boards?|cbs?)\s*[0-9][0-9,\s\-and]*/gi;

function fresh(pattern) {
  return new RegExp(pattern.source, pattern.flags);
}

function listed(value) {
  return (Array.isArray(value) ? value : []).map((part) => String(part || "").trim()).filter(Boolean).sort();
}

/** Place words and structured place fields on one record. Queensboro is not Queens. */
function placeReading(item) {
  const title = String(item?.title || "");
  const boroughs = [...title.matchAll(fresh(BOROUGH_NAME))].map((match) => match[0].toLowerCase());
  const boards = [...title.matchAll(fresh(BOARD_NAME))].map((match) => match[0].toLowerCase().replace(/\s+/g, " ").trim());
  const structured = {
    boroughs: listed(item?.place?.boroughs),
    community_districts: listed(item?.place?.community_districts),
    council_districts: listed(item?.place?.council_districts),
  };
  return {
    boroughs,
    boards,
    structured,
    key: JSON.stringify({
      boroughs: [...boroughs].sort(),
      boards: [...boards].sort(),
      structured,
    }),
  };
}

function withoutPlaceWords(value) {
  return String(value || "")
    .replace(fresh(BOROUGH_NAME), " ")
    .replace(fresh(BOARD_NAME), " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase();
}

/**
 * The part of a title that is not a place, a board, a solicitation code, or
 * this record's own published identifiers. Empty when too little remains to
 * say the records are the same work.
 */
function sharedSubject(item) {
  let title = String(item?.title || "");
  for (const token of [item?.pin, item?.request_id]) {
    const text = String(token || "");
    if (text.length >= 4) title = title.split(text).join(" ");
  }
  title = title.replace(fresh(SOLICITATION_CODE), " ").replace(fresh(BOROUGH_NAME), " ").replace(fresh(BOARD_NAME), " ");
  const words = title.replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(/\s+/).filter(Boolean);
  const display = words.map((word) => (/\d/.test(word) ? word : word.toLocaleLowerCase())).join(" ");
  const letters = display.replace(/[^\p{L}]/gu, "");
  return letters.length >= 12 ? display : "";
}

function repeatSignature(item) {
  const subject = sharedSubject(item);
  if (!subject) return `id:${item?.id || ""}`;
  return [
    item.agency || "",
    item.domain || "",
    item.kind || "",
    item.lane || "",
    item.notice_type || "",
    item.category || "",
    item.selection_method || "",
    item.time?.day || "",
    item.time?.basis || "",
    String(item.time?.verified),
    item.action?.type || "",
    String(Boolean(item.cancelled)),
    subject,
    withoutPlaceWords(composeNowOverviewSummary(item) || ""),
  ].join("\u001f");
}

function whereKind(items) {
  const readings = items.map(placeReading);
  const distinct = (pick) => new Set(readings.map(pick)).size > 1;
  const boroughs = distinct((reading) => reading.boroughs.slice().sort().join("|"));
  const boards = distinct((reading) => reading.boards.slice().sort().join("|"));
  const districts = distinct((reading) => [...reading.structured.community_districts, ...reading.structured.council_districts].join("|"));
  const hasDistrict = readings.some((reading) => reading.structured.community_districts.length || reading.structured.council_districts.length);
  if (boroughs && boards) return "borough_and_board";
  if (boards) return "board";
  if (boroughs) return "borough";
  if (districts && hasDistrict) return "district";
  return "place";
}

/**
 * Consecutive records that are the same work from the same agency, on the same
 * published day, and differ only by a place or district. Records that merely
 * look alike stay separate, and the lane order is left as published.
 */
export function groupConsecutivePlaceRepeats(items) {
  const out = [];
  let index = 0;
  const list = Array.isArray(items) ? items : [];
  while (index < list.length) {
    const signature = repeatSignature(list[index]);
    let end = index + 1;
    if (!signature.startsWith("id:")) {
      while (end < list.length && repeatSignature(list[end]) === signature) end += 1;
    }
    const run = list.slice(index, end);
    const places = new Set(run.map((item) => placeReading(item).key));
    if (run.length >= 2 && places.size > 1) {
      out.push({
        type: "group",
        items: run,
        subject: sharedSubject(run[0]),
        where: whereKind(run),
      });
    } else {
      for (const item of run) out.push({ type: "item", item });
    }
    index = end;
  }
  return out;
}

function groupDeadline(items, { t, now, lang }) {
  const days = [...new Set(items.map((item) => item.time?.day).filter(Boolean))].sort();
  if (days.length > 1) {
    const start = formatHumanDate(days[0], { lang });
    const end = formatHumanDate(days[days.length - 1], { lang });
    if (!start || !end) return null;
    return {
      datetime: days[0],
      text: t("now_group_date_range", { start, end }),
      label: "",
      relative: "",
      days: null,
    };
  }
  const item = items[0];
  if (!item?.time?.value) return null;
  return recordCardDeadline(item.time.value, {
    now,
    lang,
    time: item.time.precision === "instant",
    label: nowDateLabel(item, t),
    mode: item.lane === "act_by" ? "left" : "in",
    t,
  });
}

function renderGroupCardHTML(group, { t, now, lang, renderCard }) {
  const first = group.items[0];
  const count = group.items.length;
  const kindKey = GROUP_KIND_KEYS[first.kind] || "now_group_kind_record";
  const card = recordCardData({
    kind: CARD_KIND_BY_DOMAIN[first.domain] || "notice",
    kindLabel: nowKindLabel(first, t),
    agency: first.agency,
    deadline: groupDeadline(group.items, { t, now, lang }),
    title: t("now_group_title", {
      n: count,
      subject: group.subject,
      kind: t(kindKey),
      where: t(WHERE_KEYS[group.where] || WHERE_KEYS.place),
    }),
    facts: [first.source?.label ? t("now_source", { source: first.source.label }) : ""],
  });
  const inner = group.items.map((item) => renderCard(item)).join("");
  const details = `<details class="now-group"><summary class="record-card-action record-card-primary">${nowEsc(t("now_group_show_all", { n: count }))}</summary><div class="now-list">${inner}</div></details>`;
  return renderRecordCardHTML(card, {
    esc: nowEsc,
    tag: "article",
    heading: "h3",
    className: "now-card now-group-card",
    attributes: ` data-now-group="${count}"`,
    slots: { afterFacts: details },
  });
}

function renderEntriesHTML(entries, context) {
  return entries.map((entry) => (
    entry.type === "group"
      ? renderGroupCardHTML(entry, context)
      : context.renderCard(entry.item)
  )).join("");
}

function laneHead(id, title, countLabel) {
  return `<header class="now-lane-head"><h3 id="${id}-title">${nowEsc(title)}</h3><span class="now-count">${nowEsc(countLabel)}</span></header>`;
}

function renderLaneHTML(id, title, items, emptyText, context, { collapse = false, extra = "" } = {}) {
  const countLabel = context.t("results_count", { n: items.length });
  const head = laneHead(id, title, countLabel);
  const body = items.length
    ? `<div class="now-list" data-now-list="${id}" data-now-count="${items.length}">${renderEntriesHTML(groupConsecutivePlaceRepeats(items), context)}</div>`
    : `<div class="now-list" data-now-list="${id}" data-now-count="0"><div class="empty">${nowEsc(emptyText)}</div></div>`;
  if (collapse && items.length) {
    return `<section class="now-lane" aria-labelledby="${id}-title"><details class="now-lane-details"><summary class="now-lane-summary">${head}</summary>${body}</details></section>`;
  }
  return `<section class="now-lane" aria-labelledby="${id}-title">${head}${body}${extra}</section>`;
}

function coverageNote(surface, t) {
  const unavailable = surface?.coverage?.unavailable_sources || [];
  if (!unavailable.length) return "";
  const sources = unavailable.map((domain) => t(DOMAIN_LABEL_KEYS[domain] || domain)).join(", ");
  return `<p class="note warn" role="status">${nowEsc(t("now_source_unavailable", { sources }))}</p>`;
}

function renderAboutHTML({ t, surface, dataDay, lang, notesHTML }) {
  const date = formatHumanDate(String(dataDay || "").slice(0, 10), { lang });
  const updated = date ? `<p class="now-bounded-note">${nowEsc(t("now_updated", { date }))}</p>` : "";
  return `<details class="now-about"><summary>${nowEsc(t("now_about_data"))}</summary>${updated}<p>${nowEsc(t("now_act_by_deck"))}</p><p>${nowEsc(t("now_happening_deck"))}</p>${coverageNote(surface, t)}${notesHTML || ""}<p><a href="/about.html">${nowEsc(t("now_about_data"))}</a></p></details>`;
}

/**
 * The Now reading, shared by the static build and the browser repaint.
 * Above the first record: the title, one short line, and at most the email
 * action. Repeated place cards are grouped. Events stay in the page, closed
 * until the reader opens them. Explanation sits behind About the data.
 */
export function renderNowReadingHTML({
  t,
  surface,
  dataDay = null,
  lang = "en",
  renderCard,
  emailHTML = "",
  notesHTML = "",
  view = "list",
  currentHash = "#now",
  fallback = false,
  fallbackReason = null,
  calendarBody = "",
  backLabel = "",
  build = false,
} = {}) {
  const context = { t, now: surface?.generated_for || null, lang, renderCard };
  const dated = surface?.act_by?.dated || [];
  const undated = surface?.act_by?.open_without_date || [];
  const events = surface?.happening_soon?.items || [];
  const undatedHTML = undated.length
    ? `<section class="now-undated" aria-labelledby="now-undated-title"><h4 id="now-undated-title">${nowEsc(t("now_open_without_date_title"))}</h4><p>${nowEsc(t("now_open_without_date_note"))}</p><div class="now-list" data-now-list="open-without-date" data-now-count="${undated.length}">${undated.map((item) => renderCard(item)).join("")}</div></section>`
    : "";
  const lanes = `<div class="now-lanes">${renderLaneHTML("act-by", t("now_act_by_title"), dated, t("now_empty_act"), context, { extra: undatedHTML })}${renderLaneHTML("happening-soon", t("now_happening_title"), events, t("now_empty_events"), context, { collapse: true })}</div>`;
  const switchHTML = nowCalendarSwitchHTML({ view, currentHash, t, escape: nowEsc });
  const note = nowCalendarFallbackNote({ fallback, reason: fallbackReason, t });
  const switchRow = `<div class="now-calview-row"><div class="now-calview-switch" id="now-calview-switch" role="group" aria-label="${nowEsc(t("now_calview_switch_label"))}">${switchHTML}</div>${note ? `<p class="now-calview-note" role="status">${nowEsc(note)}</p>` : ""}</div>`;
  const body = view === "calendar" && calendarBody ? calendarBody : lanes;
  const email = emailHTML ? `<p class="now-email">${emailHTML}</p>` : "";
  const back = backLabel ? `<p class="now-back"><a href="/browse/">${nowEsc(backLabel)}</a></p>` : "";
  const attrs = build ? ` data-build-rendered="now" data-generated-for="${nowEsc(surface?.generated_for || "")}"` : "";
  return `<div class="now-surface"${attrs}>${renderNowHeadHTML({ t })}${email}${body}${switchRow}${renderAboutHTML({ t, surface, dataDay: dataDay || surface?.generated_for, lang, notesHTML })}${back}</div>`;
}
