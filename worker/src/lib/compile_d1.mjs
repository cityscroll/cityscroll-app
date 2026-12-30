// Translate a compileSub descriptor → buildNoticesQuery opts for the D1 mirror.
//
// Constraints:
//   - land/ZAP lenses are NOT in the D1 mirror; callers must return early for those.
//   - exam-area "people" watches replay the staffing artifact outside D1; payroll/person
//     watches still return null from compileSub().
//   - The D1 mirror stores only City Record (dg92-zbpx) notices; no ZAP rows.
//
// Field-name mapping: D1 uses the ingest names (agency, section, type_of_notice,
// category, vendor_name, start_date, due_date, contract_amount, contract_amount_valid)
// while digest rendering (subDigestHtml) expects SODA-style names
// (agency_name, section_name, etc.). toDigestRow() bridges the gap so downstream
// rendering keeps working without modification.

import { vendorStem, monthsFromISO } from "./compile.mjs";
import { d1DispatchExactCouncilMatter } from "./council_matter_watch_activation.mjs";
import {
  exactInstitutionNoticeMatches,
  interpretStoredInstitutionFollow,
  moneyAgencyScope,
} from "../../../site/institution_follow_scope.mjs";
import { textQueryEvaluationSupported } from "../../../site/watch_text_query.mjs";

// Lenses whose data lives outside the D1 notices mirror — always use SODA for these.
// land (ZAP dataset hgx4-8ukb) is the primary case.
export const OFF_MIRROR_LENSES = new Set(["land", "meetings", "people", "district", "legal_code", "lead"]);

// sub: { lens, filter }. todayISO: "YYYY-MM-DD".
// Returns buildNoticesQuery opts (for notices.mjs) or null if the lens can't be
// expressed as a D1 query (caller must fall back to the SODA path).
export function subToD1Opts(sub, todayISO) {
  const matter = d1DispatchExactCouncilMatter(sub);
  if (matter) return null;
  const f = (sub && sub.filter) || {};
  // Same fail-closed rule as compileSub(): a text_query the D1 mirror cannot
  // evaluate must not silently become an unfiltered query. Returning null makes
  // the caller fall back to compileSub(), which refuses the watch the same way.
  // When evaluation is registered, structured facets still compile here; the
  // expression is NOT folded into termGroups (LIKE is only a candidate
  // superset, applied by the precise evaluator).
  if (f.text_query != null && !textQueryEvaluationSupported(sub?.lens)) return null;
  const kws = (Array.isArray(f.keywords) ? f.keywords : []).filter(Boolean);
  const lens = sub.lens;
  const requestIds = Array.isArray(f.request_ids)
    ? [...new Set(f.request_ids.map((value) => String(value || "").trim())
      .filter((value) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/.test(value)))].sort()
    : [];
  if (Object.prototype.hasOwnProperty.call(f, "request_ids")
      && (lens !== "rules" || !requestIds.length
        || requestIds.length !== (Array.isArray(f.request_ids) ? f.request_ids.length : 0))) return null;

  // land (ZAP) and unknown lenses are not in the mirror — explicit, not accidental.
  if (OFF_MIRROR_LENSES.has(lens)) return null;

  // Section lenses: property / rules / meetings
  const SECTION_NAME = {
    property: "Property Disposition",
    rules: "Agency Rules",
    meetings: "Public Hearings and Meetings",
  };
  if (SECTION_NAME[lens]) {
    const opts = { section: SECTION_NAME[lens], limit: 25 };
    if (lens === "rules" && requestIds.length) opts.requestIds = requestIds;
    if (f.agency) opts.agency = f.agency;
    if (kws.length) opts.termGroups = [kws];
    if (lens === "meetings") {
      // meetings: upcoming events only, soonest-first — mirrors compile.mjs
      opts.openOnly = true;
      opts.today = todayISO;
    } else if (!requestIds.length) {
      // property / rules: recent 30-day window avoids returning stale archive rows
      if (todayISO) opts.sinceDate = subtractDays(todayISO, 30);
    }
    return opts;
  }

  if (lens === "money" && f.procurement_id) return null;

  if (lens === "money") {
    // Mirrors compile.mjs's SODA money branch field-for-field (same schema, same
    // award-vs-solicitation rule) — the D1 fast path and the SODA fallback must agree, since
    // either can serve any given digest run depending on mirror freshness.
    const opts = { limit: 25 };
    if (f.category) opts.category = f.category;
    // Same rule as compileSub(): a canonical agency ref is the scope, honoured exactly or not at all.
    const agencyScope = moneyAgencyScope(f);
    if (agencyScope.status === "unsupported") return null;
    // A precise text query is evaluated by its own reader, which this scope is not wired into: refuse rather than ignore it.
    if (agencyScope.status === "ok" && f.text_query != null) return null;
    if (agencyScope.status === "ok") opts.agencyAny = { names: agencyScope.names, tokens: agencyScope.tokens };
    else if (f.agency) opts.agency = f.agency;
    if (kws.length) opts.termGroups = [kws];
    // noticeType, when set, is authoritative; otherwise fall back to the pre-existing
    // amount-presence heuristic (open bids carry no dollar amount in this dataset — EDA).
    const wantsAward = f.noticeType === "award" || (!f.noticeType && (f.minAmount || f.maxAmount));
    if (wantsAward) {
      opts.noticeType = "Award";
      if (f.minAmount != null) opts.minAmount = Number(f.minAmount) || 1;
      if (f.maxAmount != null) opts.maxAmount = Number(f.maxAmount);
      // SODA award digests use $order=start_date DESC. Default D1 amount-ordering
      // (contract_amount DESC) permanently hides mid-size recent awards under
      // multi-billion mega-contracts inside LIMIT 25 — a construction ≥$500k watch
      // then stops matching after the mirror stays fresh. Force recency for parity.
      opts.orderBy = "start_date";
    } else {
      opts.noticeType = "Solicitation";
      opts.openOnly = true;
      opts.today = todayISO;
      if (f.months) opts.dueBefore = monthsFromISO(todayISO, Number(f.months));
      opts.orderBy = "due_date";
      opts.coverageOrderBy = "start_date";
    }
    return opts;
  }

  if (lens === "entity") {
    const name = typeof f.name === "string" ? f.name.trim() : "";
    const kind = f.kind === "agency" ? "agency" : "vendor";
    if (!name) return null;
    if (kind === "agency") {
      const exact = interpretStoredInstitutionFollow({ lens: "entity", filter: f });
      if (exact.status === "unsupported") return null;
      // Exact stored name, or the selected institution's canonical name.
      // Canonical-id watches add a postFilter so related bodies cannot match.
      return { agency: exact.canonical_name || name, limit: 25 };
    }
    const stem = vendorStem(name);
    if (stem.length < 3) return null;
    // Vendor: haystack term search on the stem; exact-stem postFilter applied by caller
    return { termGroups: [[stem]], limit: 25 };
  }

  return null; // unrecognised lens → caller falls back to SODA
}

// Full compilation: opts + postFilter mirror.
// Returns { opts, postFilter? } or null when the lens is off-mirror or not expressible.
export function compileSub_d1(sub, todayISO) {
  const matter = d1DispatchExactCouncilMatter(sub);
  if (matter) return matter;
  const opts = subToD1Opts(sub, todayISO);
  if (!opts) return null;

  // entity/vendor watches need the same exact-stem postFilter the SODA path uses
  let postFilter;
  const f = (sub && sub.filter) || {};
  if (sub.lens === "entity" && f.kind !== "agency" && f.name) {
    const stem = vendorStem(f.name);
    postFilter = (row) => vendorStem(row.vendor_name || "") === stem;
  }
  if (sub.lens === "money") {
    const agencyScope = moneyAgencyScope(f);
    if (agencyScope.status === "ok") {
      postFilter = (row) => agencyScope.matches({ agency_name: row.agency_name || row.agency });
    }
  }
  if (sub.lens === "entity" && f.kind === "agency") {
    const exact = interpretStoredInstitutionFollow({ lens: "entity", filter: f });
    if (exact.matching_mode === "canonical_id") {
      postFilter = (row) => exactInstitutionNoticeMatches(exact, {
        agency_name: row.agency_name || row.agency,
      });
    }
  }

  const coverageOpts = opts.coverageOrderBy
    ? { ...opts, orderBy: opts.coverageOrderBy }
    : null;
  return {
    opts,
    coverageOpts,
    postFilter,
    ...(f.text_query != null && textQueryEvaluationSupported(sub?.lens)
      ? { textQuery: f.text_query }
      : {}),
  };
}

// Map a D1 notices row → field names that subDigestHtml and the alerts diff expect.
// Mirrors the CR_SELECT field list from compile.mjs (SODA response shape).
// Contact fields (contact_name, contact_phone, email) are absent from the D1 mirror;
// they are null here — the HTML renderer already guards against null contacts.
export function toDigestRow(r) {
  const row = {
    request_id:      r.request_id           ?? null,
    start_date:      r.start_date           ?? null,
    agency_name:     r.agency               ?? null,  // D1 "agency" → SODA "agency_name"
    short_title:     r.short_title          ?? null,
    pin:             r.pin                  ?? null,
    // Honest-data rule from notices.mjs / EDA: corrupt amounts (contract_amount_valid=0)
    // must not surface as dollar figures.
    contract_amount: r.contract_amount_valid ? (r.contract_amount ?? null) : null,
    vendor_name:     r.vendor_name          ?? null,
    due_date:        r.due_date             ?? null,
    contact_name:    null,                            // not in D1 mirror
    contact_phone:   null,                            // not in D1 mirror
    email:           null,                            // not in D1 mirror
    section_name:    r.section              ?? null,  // D1 "section" → SODA "section_name"
    // type_of_notice → SODA type_of_notice_description (action-rail kindFor / award handoff).
    type_of_notice_description: r.type_of_notice ?? null,
    selection_method: r.selection_method ?? null,
    selection_method_description: r.selection_method ?? null,
    event_date:      r.event_date           ?? null,
    street_address_1: r.event_addr1         ?? null,
    // D1 "description" → SODA "additional_description_1" -- matchEvidence() (lib/digest.mjs)
    // reads this name regardless of which path served the row. Also used for package URL
    // extraction in digest action awareness.
    additional_description_1: r.description ?? null,
    structured_facts: r.structured_facts ?? null,
  };
  // Additive deadline transport: preserve projected metadata when a caller
  // already attached it (native digest merge / tests). Absent stays absent.
  if (typeof r.category === "string") row.category_description = r.category;
  if (r.response_deadline) row.response_deadline = r.response_deadline;
  if (r.bid_opening) row.bid_opening = r.bid_opening;
  return row;
}

// Helper: subtract N calendar days from a YYYY-MM-DD string (UTC, no DST jitter).
function subtractDays(iso, n) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}
