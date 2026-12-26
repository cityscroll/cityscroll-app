// One Now item as the shared record card (site/record_card.mjs).
//
// /now/ is drawn twice: once at build time (site/primary_document_view.mjs)
// and again in the browser (site/now_view.mjs). Both call this module with
// their own translator, so the words on a card do not change after scripts
// load.

import { AFFORDANCE_ACTION_ROLES, affordanceHandoffPresentation } from "./affordance_grammar.mjs";
import {
  projectNowInspection,
  renderNowCardTitleClusterHTML,
  renderNowInspectionDetailHTML,
} from "./now_inspection_projection.mjs";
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
