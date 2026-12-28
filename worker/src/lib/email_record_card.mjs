// Email drawing of the shared record card (site/record_card.mjs).
// Table markup, because mail clients drop the page's CSS.
// Anatomy: deadline, linked title, one facts line, one button, at most one
// extra link. Hearing notices may add the two actions the message is for.

import { recordCardData } from "../../../site/record_card.mjs";
import { BUTTON_STYLE } from "./digest_email.mjs";

const esc = (value) => String(value ?? "").replace(/[&<>"]/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
}[char]));

export { recordCardData };

/**
 * Draw a record-card data object. `titleHtml` is already escaped (a title may
 * carry a highlight). `factsHtml` is already escaped markup for the one facts
 * line. `extraLinks` are raw {href, label} pairs beyond the one source link.
 */
export function renderEmailRecordCard(card, {
  titleHtml = "",
  noteHtml = "",
  evidenceHtml = "",
  factsHtml = "",
  contextHtml = "",
  deadlineHtml = "",
  extraLinks = [],
  attrs = "",
  itemClass = "",
} = {}) {
  const deadline = deadlineHtml
    || (card.deadline?.text
      ? `<div style="color:#8a3d12;font-size:14px;margin:0 0 4px">${esc(card.deadline.text)}</div>`
      : "");
  const titleInner = titleHtml || esc(card.title);
  const title = card.href
    ? `<a href="${esc(card.href)}" style="color:#12181f;font-weight:700;text-decoration:underline">${titleInner}</a>`
    : titleInner;
  const facts = factsHtml || (card.facts.length ? esc(card.facts.join(" · ")) : "");
  const factsLine = facts ? `<div style="color:#555;font-size:14px;margin:3px 0">${facts}</div>` : "";
  const contextLine = contextHtml
    ? `<div data-purchase-context="1" style="color:#555;font-size:14px;margin:3px 0">${contextHtml}</div>`
    : "";
  const button = card.primary
    ? `<a href="${esc(card.primary.href)}" style="${BUTTON_STYLE}">${esc(card.primary.label)}</a>`
    : "";
  const source = card.secondary
    ? ` &nbsp; <a href="${esc(card.secondary.href)}" style="font-size:14px">${esc(card.secondary.label)}</a>`
    : "";
  const extras = extraLinks
    .filter((link) => link?.href && link?.label)
    .map((link) => ` &nbsp; <a href="${esc(link.href)}" style="font-size:14px">${esc(link.label)}</a>`)
    .join("");
  const actions = button ? `<div style="margin:8px 0 0">${button}${source}${extras}</div>` : "";
  return `<li data-digest-item="1" data-record-card="${esc(card.kind)}"${attrs}${itemClass} style="margin:0 0 18px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%"><tr><td>${deadline}<div style="margin:0 0 4px"><b>${title}</b>${noteHtml}</div>${factsLine}${contextLine}${evidenceHtml}${actions}</td></tr></table></li>`;
}
