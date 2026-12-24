// Web-API-safe contract for the money open-solicitations snapshot and its Worker read.
// Imported by both the build-time snapshot builders and the Worker, so this module
// must stay free of Node built-ins.

import { attachMoneyNoticeDisplay } from "../../site/procurement_title_normalizer.mjs";

// Money default open RFP strip — list-card fields only on the committed snapshot so the
// public PR surface does not republish publisher contact emails/phones from City Record.
// Full detail fields are acquired only by precompute jobs that need them.
export const MONEY_DEFAULT_LIST_FIELDS = Object.freeze([
  "request_id",
  "start_date",
  "agency_name",
  "type_of_notice_description",
  "category_description",
  "short_title",
  "pin",
  "contract_amount",
  "vendor_name",
  "due_date",
  "selection_method_description",
]);
export const MONEY_DEFAULT_SELECT = MONEY_DEFAULT_LIST_FIELDS.join(",");

// Full open-solicitation population. Sized from measurement (retained capture fixtures):
// 160 to 249 open rows on every bimonthly day from 2023-11-12 to 2026-11-12,
// 194 on 2026-11-12 at about 0.6 KiB per pretty-printed row. 500 rows is twice the
// observed maximum. A commodity category (or an explicit "not published" gap) on
// every row adds roughly 0.4 KiB. 768 KiB holds 500 rows when every row is matched.
export const MONEY_OPEN_SOLICITATIONS_SCHEMA = "cityscroll.money_open_solicitations.v1";
export const MONEY_OPEN_SOLICITATIONS_MAX_ROWS = 500;
export const MONEY_OPEN_SOLICITATIONS_MAX_BYTES = 768 * 1024;
export const MONEY_OPEN_SOLICITATION_REQUEST_ID = /^[0-9]{11}$/;
export const MONEY_OPEN_NOTICE_OPTIONAL_FIELDS = Object.freeze([
  "raw_title",
  "display_title",
  "identifiers",
  "connection_badges",
  "main_commodity_category",
  "estimated_commodity_category",
  "coverage",
]);

export function isValidEstimatedCommodityCategory(value) {
  if (!value || typeof value !== "object") return false;
  if (value.status !== "estimated") return false;
  if (typeof value.code !== "string" || !value.code.trim()) return false;
  if (typeof value.label !== "string" || !value.label.trim()) return false;
  if (value.level !== 3) return false;
  if (typeof value.confidence !== "number" || !Number.isFinite(value.confidence) || value.confidence < 0 || value.confidence > 1) {
    return false;
  }
  if (typeof value.source !== "string" || !value.source.trim()) return false;
  return true;
}

/** Calendar day for due_date floors (UTC date string YYYY-MM-DD). */
export function calendarDayISO(now = new Date()) {
  return new Date(now).toISOString().slice(0, 10);
}

export function moneyDefaultOpenWhere(now = new Date()) {
  return `type_of_notice_description='Solicitation' AND due_date > '${calendarDayISO(now)}'`;
}

/** One page, one row past the bound so an over-bound population is detected, not hidden. */
export function moneyOpenSolicitationsQuery(now = new Date(), { maxRows = MONEY_OPEN_SOLICITATIONS_MAX_ROWS } = {}) {
  return {
    $select: MONEY_DEFAULT_SELECT,
    $where: moneyDefaultOpenWhere(now),
    $order: "due_date ASC, request_id ASC",
    $limit: String(maxRows + 1),
  };
}

export function projectToMoneyRow(row) {
  if (!row || typeof row !== "object") return row;
  const out = {};
  for (const key of MONEY_DEFAULT_LIST_FIELDS) {
    if (row[key] !== undefined) out[key] = row[key];
  }
  return attachMoneyNoticeDisplay(out);
}
