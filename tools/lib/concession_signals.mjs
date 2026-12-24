/**
 * Concession offers in the City Record procurement section have no label of
 * their own. A title rule picks them. Parks permit terms come from NYC Open
 * Data 53m8-jdtg. Pure: no fetch.
 */

import { isFranchiseConcessionEligible } from "../../worker/src/lib/franchise_concession_spine.mjs";

export const CONCESSION_SIGNALS_SCHEMA = "cityscroll.concession_signals.v1";
export const CONCESSION_TITLE_FIXTURE_SCHEMA = "cityscroll.concession_title_fixture.v1";

const FOOD_RE = /\b(food|foods|snack|snacks|cafe|cafes|café|cafés|cart|carts|market|markets|vending|beverage|beverages|coffee|restaurant|restaurants|ice cream|kitchen|candy|nuts)\b/i;
const CONCESSION_WORD_RE = /\bconcessions?\b/i;
const SEASONAL_MARKET_RE = /\bseasonal markets?\b/i;

function clean(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

export function isoDate(value) {
  const s = clean(value);
  if (!s) return null;
  const iso = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (iso) return iso[1];
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (us) {
    return `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
  }
  return null;
}

/**
 * Verdict for one procurement notice.
 * `names_concession` is the bare title word.
 * `solicitation` is an offer: a Solicitation notice whose title names a
 * concession, or a seasonal-market offer the word misses, or a Solicitation
 * the franchise/concession spine already accepts (FCRC path in the text).
 * Awards, vendor lists, and intent notices that merely say "concession"
 * stay `solicitation: false` so they can be reviewed as false matches.
 */
export function concessionTitleVerdict(row) {
  const title = clean(row?.title || row?.short_title);
  const notice = clean(row?.notice_type || row?.type_of_notice_description);
  const namesConcession = CONCESSION_WORD_RE.test(title);
  const food = FOOD_RE.test(title);
  const isSolicitationNotice = /^solicitation$/i.test(notice);
  const fcrc = isFranchiseConcessionEligible({
    request_id: row?.request_id,
    agency_name: row?.agency || row?.agency_name,
    short_title: title,
    additional_description_1: row?.description || row?.snippet || "",
  });
  const seasonalMarket = SEASONAL_MARKET_RE.test(title);
  return {
    names_concession: namesConcession,
    food,
    solicitation: isSolicitationNotice && (namesConcession || seasonalMarket || fcrc),
    fcrc,
  };
}

export function openConcessionOffers(rows, captureDate) {
  const capture = isoDate(captureDate);
  if (!capture) throw new Error("capture date is required");
  const open = [];
  for (const row of rows || []) {
    const verdict = row?.verdict && typeof row.verdict.solicitation === "boolean"
      ? row.verdict
      : concessionTitleVerdict(row);
    if (!verdict.solicitation) continue;
    const due = isoDate(row.due_date || row.due_or_end);
    const published = isoDate(row.published || row.publication_date);
    if (!due || due < capture) continue;
    if (published && published > capture) continue;
    open.push({
      request_id: clean(row.request_id),
      title: clean(row.title || row.short_title),
      agency: clean(row.agency || row.agency_name),
      published,
      due_date: due,
      food: verdict.food,
      url: `https://a856-cityrecord.nyc.gov/RequestDetail/${encodeURIComponent(clean(row.request_id))}`,
    });
  }
  return open;
}

function permitEnd(row) {
  return isoDate(row?.permitorlicenseenddate || row?.term_end);
}

function permitStart(row) {
  return isoDate(row?.permitorlicensestartdate || row?.term_start);
}

const PERMIT_CHUNK = 16;

function keepPermit(groups, row, day) {
  const start = permitStart(row);
  const end = permitEnd(row);
  if (!start || !end || start > day || end < day) return;
  const key = clean(row.permitnumber || row.permit_number);
  const prev = groups.get(key);
  if (!prev || end > permitEnd(prev) || (end === permitEnd(prev) && start > permitStart(prev))) {
    groups.set(key, row);
  }
}

function absorbPermits(rows, offset, groups, day) {
  for (let index = 0; index < 16; index += 1) {
    const row = rows[offset + index];
    if (row) keepPermit(groups, row, day);
  }
  if (offset + PERMIT_CHUNK < rows.length) return absorbPermits(rows, offset + PERMIT_CHUNK, groups, day);
  return groups;
}

/**
 * One row per permit number in force on `asOf`: term start on or before that
 * day and term end on or after it. A blank permit number is one group.
 * The row kept is the one with the latest term end. Input order is kept for
 * the first time a permit number is seen, so callers pass rows already ordered
 * by type and term end.
 */
export function permitsInForce(rows, asOf) {
  const day = isoDate(asOf);
  if (!day) throw new Error("as-of date is required");
  const source = rows || [];
  const groups = absorbPermits(source, 0, new Map(), day);
  const kept = [];
  for (const pair of groups) kept.push(pair[1]);
  return kept;
}

export function publishPermit(row) {
  const place = clean(row.addressline1 || row.place) || clean(row.addressline2) || "Unnamed location";
  return {
    type: clean(row.unittype || row.type) || "Unspecified",
    place,
    borough: clean(row.concessioncity || row.borough) || null,
    permit_number: clean(row.permitnumber || row.permit_number) || null,
    term_end: permitEnd(row),
  };
}

export function permitsEndingWithin(rows, asOf, through) {
  const endDay = isoDate(through);
  const inForce = permitsInForce(rows, asOf);
  const places = [];
  for (const row of inForce) {
    const published = publishPermit(row);
    if (published.term_end && published.term_end <= endDay) places.push(published);
  }
  return { count: places.length, places };
}

export function permitCensus(rows) {
  const before = (type) => rows.filter((row) => {
    const end = permitEnd(row);
    if (!end || end >= "2028-01-01") return false;
    if (type && clean(row.unittype || row.type) !== type) return false;
    return true;
  }).length;
  return {
    active_permits: rows.length,
    ending_before_2028: before(""),
    mobile_trucks_ending_before_2028: before("Mobile Truck"),
    pushcarts_ending_before_2028: before("Pushcart"),
  };
}

export function addMonths(iso, months) {
  const [year, month, day] = isoDate(iso).split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1 + months, day));
  return date.toISOString().slice(0, 10);
}
