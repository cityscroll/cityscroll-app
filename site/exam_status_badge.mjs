/**
 * The one status badge on an exam card.
 *
 * The window state and the days left read as one fact, "Open now · 12 days
 * left". The window band and the posted-notice state stay on the badge as data
 * attributes for filters and tests; the notice itself is the card's own
 * "Read the notice" handoff, so it is never a second badge.
 */

import { filterChip, staticFact } from "./affordance_grammar.mjs";

export function examStatusBadgeHTML({
  statusLabel,
  countdown = "",
  statusClass = "",
  edge = "",
  filterHref = "",
  openBand = "",
  noticePosted = false,
  escape = String,
} = {}) {
  const label = [statusLabel, countdown].filter(Boolean).join(" · ");
  const attributes = {
    ...(openBand ? { "data-open-window-band": openBand } : {}),
    ...(noticePosted ? { "data-noe-state": "posted" } : {}),
  };
  return filterHref
    ? filterChip({
      label,
      className: `career-status-chip ${statusClass}`,
      attributes: { "data-scope-edge": edge, "data-filter-href": filterHref, ...attributes },
      escape,
    })
    : staticFact({ label, className: `career-status-fact ${statusClass}`, attributes, escape });
}
