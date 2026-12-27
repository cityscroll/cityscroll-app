/**
 * Reader order for the top and the reference row of a notice record.
 *
 * The edge document (`renderEdgeNotice`) and the browser notice route
 * (`showNotice`) both compose the notice head and the reference row through
 * these functions, so the order and the words do not change after scripts load.
 *
 * Order: kind line, deadline pill, title, one plain sentence about what is being
 * bought and how to respond, then the two equal actions (check fit, email me
 * changes) with the official record as a link beside them. Reference numbers sit
 * in their own row under the notice text, each with a copy button.
 *
 * A notice that is not open for responses keeps the title first: no pill unless
 * the source published a due date, no sentence and no bid action.
 */

import { alertScopeFromNotice, alertsHref } from "./alerts_context_carry.mjs";
import { renderCiteOrReproduce } from "./cite_or_reproduce.mjs";
import { officialSourceLink } from "./affordance_grammar.mjs";
import { formatBridgeHref, resolveProcurementBridge } from "./external_bridge.mjs";
import { formatNoticeMoment } from "./notice_reader_presentation.mjs";
import { normalizeProcurementTitle } from "./procurement_title_normalizer.mjs";

export const NOTICE_HEAD_ATTR = "data-notice-head";
export const NOTICE_REFERENCES_ATTR = "data-notice-references";
export const NOTICE_FOOT_ATTR = "data-notice-foot";

/** English source strings; the browser route retargets them through `t()`. */
export const NOTICE_HEAD_STRINGS = Object.freeze({
  notice_email_changes: "Email me changes",
  notice_official_record: "Official record",
  notice_reference_numbers: "Reference numbers",
  notice_ref_pin: "PIN",
  notice_ref_reference: "Reference number",
  notice_ref_notice: "Notice",
  notice_copy_value: "Copy",
  notice_copy_value_label: "Copy {label} {value}",
  notice_agency_fallback: "The agency",
  notice_summary_bid_category: "{who} wants bids for {category} by {due}, and the official record says how to respond.",
  notice_summary_bid: "{who} wants bids by {due}, and the official record says how to respond.",
});

function defaultEscape(value) {
  return String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

function translator(translate) {
  return (key, vars = {}) => {
    const fallback = NOTICE_HEAD_STRINGS[key] ?? key;
    let text = typeof translate === "function" ? translate(key, vars) : null;
    if (typeof text !== "string" || !text || text === key) text = fallback;
    return text.replace(/\{([a-z]+)\}/g, (whole, name) => (name in vars ? String(vars[name]) : whole));
  };
}

function clean(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text || "";
}

/** True only for a solicitation whose published deadline has not passed. */
export function noticeOpensForResponses(row, deadline) {
  return deadline?.state === "open" && row?.type_of_notice_description === "Solicitation";
}

/**
 * The bridge actions a notice offers. Both stay empty on a standalone civic
 * deployment; a slot is left for the operator's product to fill instead.
 */
export function noticeBridgeActions(id, { opensForResponses = false, ...options } = {}) {
  const bridge = resolveProcurementBridge(options);
  const fitHref = opensForResponses && bridge?.noticeFitHrefTemplate
    ? formatBridgeHref(bridge.noticeFitHrefTemplate, { request_id: id })
    : "";
  const saveHref = bridge?.noticeSaveHrefTemplate
    ? formatBridgeHref(bridge.noticeSaveHrefTemplate, { request_id: id })
    : "";
  return {
    fit: fitHref && bridge?.noticeFitLabel ? { href: fitHref, label: bridge.noticeFitLabel } : null,
    save: saveHref && bridge?.noticeSaveLabel ? { href: saveHref, label: bridge.noticeSaveLabel } : null,
  };
}

export function noticeEmailChangesHref(row, id) {
  return alertsHref(alertScopeFromNotice({ ...(row || {}), request_id: id }));
}

/** One plain sentence for an open solicitation; empty for every other notice. */
export function noticeSummarySentence(row, { opensForResponses = false, translate } = {}) {
  if (!opensForResponses) return "";
  const due = formatNoticeMoment(row?.due_date);
  if (!due) return "";
  const t = translator(translate);
  const who = clean(row?.agency_name) || t("notice_agency_fallback");
  const category = clean(row?.category_description);
  return category
    ? t("notice_summary_bid_category", { who, category, due })
    : t("notice_summary_bid", { who, due });
}

/**
 * The notice head. `titleHtml` is already-escaped title markup (the browser
 * route may mark a matched term inside it).
 */
export function renderNoticeHeadHtml({
  row,
  id,
  kindLine = "",
  titleHtml = "",
  titleTag = "h2",
  titleAttrs = "",
  deadline = null,
  sourceHref = "",
  bridgeOptions = {},
  translate,
  escape = defaultEscape,
  afterTitleHtml = "",
} = {}) {
  const t = translator(translate);
  const tag = titleTag === "h1" ? "h1" : "h2";
  const opensForResponses = noticeOpensForResponses(row, deadline);
  const { fit, save } = noticeBridgeActions(id, { ...bridgeOptions, opensForResponses });
  const pill = deadline
    ? `<p class="notice-deadline notice-deadline-${escape(deadline.state)}" data-notice-deadline="${escape(deadline.state)}">${escape(deadline.text)}</p>`
    : "";
  const sentence = noticeSummarySentence(row, { opensForResponses, translate });
  const fitAction = fit
    ? `<a class="act primary notice-action" data-notice-action="fit" href="${escape(fit.href)}">${escape(fit.label)}</a>`
    : (opensForResponses ? `<span data-external-bridge-slot="notice-fit" data-request-id="${escape(id)}"></span>` : "");
  const emailHref = noticeEmailChangesHref(row, id);
  const emailAction = `<a class="act primary notice-action" data-notice-action="email" href="${escape(emailHref)}" data-i18n="notice_email_changes">${escape(t("notice_email_changes"))}</a>`;
  const saveAction = save
    ? `<a class="notice-save-link" data-notice-action="save" href="${escape(save.href)}">${escape(save.label)}</a>`
    : `<span data-external-bridge-slot="notice-save" data-request-id="${escape(id)}"></span>`;
  const sourceAction = sourceHref
    ? officialSourceLink({ href: sourceHref, label: t("notice_official_record"), className: "notice-source-link", escape })
    : "";
  return `<header class="notice-head" ${NOTICE_HEAD_ATTR}="1">
      ${kindLine ? `<p class="ftype">${kindLine}</p>` : ""}
      ${pill}
      <${tag} class="rolename" lang="en" dir="ltr"${titleAttrs}>${titleHtml}</${tag}>
      ${afterTitleHtml}
      ${sentence ? `<p class="notice-summary" data-notice-summary="1">${escape(sentence)}</p>` : ""}
      <div class="notice-primary-actions" data-notice-primary-actions="1">${fitAction}${emailAction}${sourceAction}${saveAction}</div>
    </header>`;
}

/** PIN, the leading title reference, and the notice number, in that order. */
export function noticeReferenceNumbers(row, id, reference = null) {
  const pin = clean(row?.pin);
  return [
    pin ? { key: "notice_ref_pin", value: pin } : null,
    reference && reference !== pin ? { key: "notice_ref_reference", value: clean(reference) } : null,
    clean(id) ? { key: "notice_ref_notice", value: clean(id) } : null,
  ].filter(Boolean);
}

export function renderNoticeReferenceRowHtml({ row, id, reference = null, translate, escape = defaultEscape } = {}) {
  const items = noticeReferenceNumbers(row, id, reference);
  if (!items.length) return "";
  const t = translator(translate);
  const cells = items.map(({ key, value }) => {
    const label = t(key);
    return `<div class="notice-reference"><dt data-i18n="${escape(key)}">${escape(label)}</dt><dd><span class="notice-reference-value" lang="en" dir="ltr">${escape(value)}</span> <button type="button" class="act mini notice-copy-ref" data-object-copy="1" data-copy-url="${escape(value)}" aria-label="${escape(t("notice_copy_value_label", { label, value }))}">${escape(t("notice_copy_value"))}</button></dd></div>`;
  }).join("");
  return `<section class="notice-references" ${NOTICE_REFERENCES_ATTR}="1" aria-labelledby="notice-references-heading"><h2 id="notice-references-heading" data-i18n="notice_reference_numbers">${escape(t("notice_reference_numbers"))}</h2><dl>${cells}</dl></section>`;
}

/** The single container at the foot of the notice for later connected-record and citation sections. */
export function renderNoticeFootHtml(bodyHtml = "") {
  const body = String(bodyHtml || "").trim();
  return `<footer class="notice-foot" ${NOTICE_FOOT_ATTR}="1">${body}</footer>`;
}

/** The City Record open-data release every notice row is read from. */
export const NOTICE_DATA_RELEASE = "NYC Open Data, City Record Online (dg92-zbpx)";

/**
 * The "Cite or reproduce" row for a notice. Both render paths call this, so
 * the citation and the controls match after scripts load. The record date is
 * the City Record publication date; the retrieval date is when the notice
 * mirror took the row from the source, and is left out when it is not known.
 * Notices have no as-of read and no query receipt, so only Copy citation and
 * the secondary controls appear.
 */
export function renderNoticeCiteRow({
  row,
  id,
  title = "",
  sourceHref = "",
  retrievedAt = null,
  secondaryHtml = "",
  translate,
  escape = defaultEscape,
} = {}) {
  if (!row || !clean(id)) return "";
  return renderCiteOrReproduce({
    name: title || noticeHeading(row, id).title,
    source: { name: "The City Record", href: sourceHref || null },
    release: NOTICE_DATA_RELEASE,
    recordDate: row.start_date || null,
    retrievedDate: retrievedAt || row.retrieved_at || null,
    url: `/notices/${encodeURIComponent(id)}`,
    secondaryHtml,
    headingId: "notice-cite-heading",
    translate,
    escape,
  });
}

/**
 * The heading a notice is read under. A procurement title keeps the published
 * words; a leading PIN or EPIN moves to the identifier line and a shouting
 * title is recased. The published string stays on `raw_title`.
 */
export function noticeHeading(row, id) {
  const kind = row?.type_of_notice_description || row?.section_name || "Public record";
  const published = row?.short_title || "";
  if (row && published && row.section_name === "Procurement") {
    const normalized = normalizeProcurementTitle(published, { pin: row.pin, request_id: id });
    if (normalized.display_title) {
      return {
        title: normalized.display_title,
        raw_title: published,
        reference: normalized.leading_identifier && normalized.leading_identifier !== row.pin
          ? normalized.leading_identifier
          : null,
      };
    }
  }
  return {
    title: published || (row ? `${kind} ${id}` : `CityScroll public record ${id}`),
    raw_title: published || null,
    reference: null,
  };
}

