// Pure, dependency-free helpers for /nl — unit-testable and runtime-agnostic
// (works identically under Node tests and the Cloudflare Workers runtime).

import { canonicalMandateId } from "../../../site/mandate_subject_ref.mjs";
import { canonicalCodeProvisionId } from "../../../site/code_provision_watch_scope.mjs";
import {
  canonicalCouncilMatterRef,
  exactCouncilMatterWatch,
} from "../../../site/council_matter_watch_scope.mjs";
import { normalizeGeographyKey, PLACE_ROLES } from "../../../site/scope_v0.mjs";
import { normalizeCommunityBoardRef } from "../../../site/community_board_watch.mjs";
import { KNOWN_PROCUREMENT_PROCESS_STATES } from "../../../site/procurement_process_state_vocabulary.mjs";
import {
  admitMeetingAvailability,
  canonicalMeetingAvailability,
} from "../../../capabilities/meeting_availability.mjs";
import {
  TEXT_QUERY_STRUCTURED_SCOPE_FIELDS,
  textQueryAdmissionSupported,
  validateTextQuery,
} from "../../../site/watch_text_query.mjs";
import {
  admitMinRemainingDays,
  validateMinRemainingDays,
} from "../../../site/money_watch_min_remaining_days.mjs";
import { prepareLandNtaWatchFilter } from "../../../site/land_nta_watch_scope.mjs";
import { normalizeLandFilingEvidenceFilter } from "../../../site/land_filing_evidence_facet.mjs";
import { canonicalWatchJudge } from "./watch_row_judge.mjs";

export const MAX_INPUT = 600;          // characters of NL we accept (a paragraph, not a novel)
export const MAX_CALLS_PER_DAY = 300;  // denial-of-wallet ceiling

// Which filter fields each lens cares about. The /nl tool schema is built from these,
// and sanitize() clamps exactly these fields — so one model, many lenses.
// Procurement categories as they appear verbatim in the dataset (vocab merged from
// Dev's crol-alert filter enums, grounded in the EDA value counts).
export const CATEGORIES = [
  "Goods",
  "Goods and Services",
  "Services (other than human services)",
  "Human Services/Client Services",
  "Construction/Construction Services",
  "Construction Related Services",
];

// Typed route facets are part of a saved scope, not merely display metadata. Keep the
// closed relation vocabulary here so /subscribe, /following, and /prefs all preserve the
// same scope contract while compileSub continues to use the ordinary agency predicate for
// the City Record query.
const CONNECTION_RELATIONS = new Set([
  "published_by_agency", "applicant_agency", "named_vendor", "sited_on_parcel", "votes_on",
  "references_contract", "registered_as", "shares_authority_key", "about_notice",
  "parcel_links_project", "named_owner", "same_rulemaking",
]);

export const LENSES = {
  // money's field list IS the general procurement-notice filter schema — additive: a new
  // field is a new array entry + clampField case, nothing else. It's keyed to what
  // lib/compile.mjs's compileSub() can actually turn into a SODA query (see that file's own
  // header comment), not to any one example query — see AGENTS.md's "Alerts NL query"
  // section for the inventory this was drawn from.
  // Discovery parity (2026-08): district/process/deadline/entity fields are first-class so
  // NL can route to the same deep links the UI already supports (council/cd, process rails,
  // closing-this-week, agency forecast tab) — not only keyword lists.
  money:    ["keywords", "agency", "minAmount", "maxAmount", "category", "months", "noticeType", "excludeSpecial", "closingWeek", "minRemainingDays", "route", "name", "tab", "entity_refs_all", "connection_relation", "geographies", "place_role", "procurement_id", "processState", "judge"],
  people:   ["keywords", "lookupType", "view", "interest", "interestArea", "interestLabel", "examNumber", "subject_refs_all"],
  // Land watch fields track site/land_filter_parity.mjs reachesWatchScope dimensions.
  // Wire aliases: borough→boro, keyword→keywords. stage + filingEvidence are first-class
  // so neighborhood watches keep the same facets browse already applies.
  land:     ["keywords", "boro", "status", "stage", "communityDistrict", "councilDistrict", "nearMe", "procedure", "family", "regulatoryEffect", "filingEvidence", "futureAction", "attendance", "geographies", "place_role"],
  property: ["keywords", "agency", "process", "stage", "asset", "saleMethod", "priceBand", "sort", "borough", "neighborhood", "communityDistrict", "nearMe", "geographies", "place_role"],
  rules:    ["keywords", "agency", "process", "geographies", "place_role", "request_ids"],
  meetings: ["keywords", "agency", "when", "borough", "neighborhood", "communityDistrict", "councilDistrict", "locationScope", "dateWindow", "process", "nearMe", "geographies", "place_role", "communityBoard", "matter_ref", "matter_scope_version", "activity", "body", "access", "availability"],
  district: ["councilDistrict"],
  entity:   ["name", "kind", "tab", "entity_refs_all"],
  // World-state agency mandates (statutory duties / approaching deadlines). Not a City
  // Record document match — compileSub loads agency_obligations_lookup.json. Optional
  // deliverable_type + windowDays narrow the free watch; agency_id is the join key.
  // mandate_id is an exact canonical obligation id (or legacy mandate:/obligation: ref) —
  // never free-text duty matching. Product lens is "mandates"; "obligations" is the
  // legacy/upstream alias (storage + old links).
  mandates: ["agency_id", "agency", "mandate_id", "deliverable_type", "windowDays"],
  obligations: ["agency_id", "agency", "mandate_id", "deliverable_type", "windowDays"],
  // Exact Administrative Code provision identity. Wording, agency, and corpus
  // search never enter this schema.
  legal_code: ["provision_id"],
  // Exact lead slug on /leads/<slug>.
  lead: ["lead_slug"],
  // "alerts" has no single-payload classifier (bigaward xor rfpkw xor rezone) — it reuses
  // money's full general schema so a query naming any combination of category/agency/
  // amount/notice-type/deadline keeps all of them, not just whichever one field a fixed enum
  // happened to pick. watchType/place survive only to mark the one genuinely different
  // shape: a rezoning watch, which has a place instead of a dollar amount or a due date.
  alerts:   ["watchType", "place", "keywords", "agency", "minAmount", "maxAmount", "category", "months", "noticeType", "excludeSpecial", "closingWeek", "minRemainingDays", "route", "name", "tab", "entity_refs_all", "connection_relation"],
  // award: "tell me when THIS notice's award registers" — the delivery wrapper the same
  // (email,lens,filter) idempotent-subscribe key already gives every other lens for free, just
  // scoped to one notice instead of a standing query. See alerts.mjs's processAwardSub() for
  // why this never runs through compileSub()/digestDecision() like the other lenses.
  award:    ["requestId", "agency"],
};

/** Deliverable types stamped by the enacted-law mandate extract (user-facing: mandates). */
export const MANDATE_DELIVERABLE_TYPES = Object.freeze([
  "report",
  "rulemaking",
  "program",
  "data publication",
  "other",
]);

const BOROS = ["Manhattan", "Brooklyn", "Queens", "Bronx", "Staten Island"];

// Clamp one field to a safe, well-formed value. Anything unexpected → null / empty.
function clampField(name, v) {
  switch (name) {
    case "judge":
      return canonicalWatchJudge(v);
    case "keywords":
      return Array.isArray(v) ? v.map((k) => String(k).toLowerCase().trim()).filter(Boolean).slice(0, 4) : [];
    case "geographies":
      return Array.isArray(v)
        ? [...new Set(v.map(normalizeGeographyKey).filter(Boolean))].sort().slice(0, 8)
        : [];
    case "request_ids":
      return Array.isArray(v)
        ? [...new Set(v.map((value) => String(value || "").trim())
          .filter((value) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/.test(value)))].sort().slice(0, 24)
        : [];
    case "communityBoard":
      return normalizeCommunityBoardRef(v);
    case "agency":
      return typeof v === "string" && v.trim() ? v.trim() : null;
    case "agency_id": {
      const s = typeof v === "string" ? v.trim().toLowerCase() : "";
      // Canonical agency slugs (parks-and-recreation) — letters, digits, hyphens.
      return /^[a-z0-9][a-z0-9-]{1,80}$/.test(s) ? s : null;
    }
    case "mandate_id":
      // Exact statutory duty id — bare id or legacy mandate:/obligation: subject ref.
      return canonicalMandateId(v);
    case "provision_id":
      return canonicalCodeProvisionId(v);
    case "matter_ref":
      return canonicalCouncilMatterRef(v);
    case "matter_scope_version": {
      const n = typeof v === "number" ? v : (typeof v === "string" && v.trim() ? Number(v) : NaN);
      return Number.isInteger(n) && n === 1 ? 1 : null;
    }
    case "deliverable_type": {
      const s = typeof v === "string" ? v.trim().toLowerCase() : "";
      return MANDATE_DELIVERABLE_TYPES.includes(s) ? s : null;
    }
    case "windowDays": {
      const n = typeof v === "number" ? v : (typeof v === "string" && v.trim() ? Number(v) : NaN);
      if (!Number.isFinite(n)) return null;
      const days = Math.round(n);
      // Free mandate watch: 1–365 day approaching-deadline window (default 90 in compile).
      return days >= 1 && days <= 365 ? days : null;
    }
    case "minAmount":
      return typeof v === "number" && v >= 1000 ? Math.round(v) : null;
    case "maxAmount":
      return typeof v === "number" && v >= 1000 ? Math.round(v) : null;
    case "category":
      return CATEGORIES.includes(v) ? v : null;
    case "months":
      return typeof v === "number" && v > 0 && v <= 60 ? Math.round(v) : null;
    case "noticeType":
      // Explicit override of the amount-presence heuristic compileSub() otherwise falls
      // back to (only Award notices carry a dollar amount in this dataset — Solicitations
      // don't — so an amount bound alone still implies "award" when this is null).
      return v === "award" ? "award" : v === "solicitation" ? "solicitation" : null;
    case "excludeSpecial":
      return !!v;
    case "boro": {
      const s = typeof v === "string" ? v.trim().toLowerCase() : "";
      return BOROS.find((b) => b.toLowerCase() === s) || null;
    }
    case "status":
      return v === "all" ? "all" : v === "active" ? "active" : null;
    case "procedure":
      return ["review", "ulurp", "elurp", "non_ulurp"].includes(v) ? v : null;
    case "family": {
      const s = typeof v === "string" ? v.trim().toLowerCase().replace(/-/g, "_") : "";
      return [
        "acquisition", "disposition", "certification", "renewal", "major_concession",
        "legal_document", "rezoning", "special_permit", "authorization", "site_selection",
        "mapping", "demapping", "urban_renewal", "landmark", "follow_up", "office_space",
        "bid", "franchise_consent", "housing_plan", "pops", "landfill",
      ].includes(s) ? s : null;
    }
    case "regulatoryEffect": {
      const raw = typeof v === "string" ? v.trim().toLowerCase().replace(/[\s-]+/g, "_") : "";
      const s = ({ up_zone: "upzone", down_zone: "downzone" })[raw] || raw;
      return ["upzone", "downzone", "mixed", "no_density_change"].includes(s) ? s : null;
    }
    case "futureAction":
      return ["any", "none", "any_future", "hearing", "non_hearing"].includes(v) ? v : null;
    case "filingEvidence": {
      const normalized = normalizeLandFilingEvidenceFilter(v, null);
      return normalized && normalized !== "any" ? normalized : (v === "any" ? "any" : null);
    }
    case "attendance":
      return ["in_person", "livestream", "hybrid"].includes(v) ? v : null;
    case "when":
      return ["all", "upcoming", "week", "month", "past"].includes(v) ? v : null;
    case "borough": {
      const s = typeof v === "string" ? v.trim().toLowerCase() : "";
      return BOROS.find((b) => b.toLowerCase() === s) || null;
    }
    case "neighborhood":
      return typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim().slice(0, 80) : null;
    case "locationScope":
      return v === "citywide-unlocated" || v === "citywide" || v === "virtual" || v === "unlocated" ? v : null;
    case "dateWindow":
      return ["week", "month", "upcoming"].includes(v) ? v : null;
    case "lookupType":
      return v === "person" ? "person" : v === "role" ? "role" : null;
    case "view":
      return v === "guide" ? "guide" : null;
    case "interest":
    case "interestArea":
      return [
        "public-safety", "health-care", "engineering-construction", "technology-science",
        "community-social-services", "administration-finance", "trades-operations",
      ].includes(v) ? v : null;
    case "interestLabel":
      return typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim().slice(0, 80) : null;
    case "examNumber":
      return typeof v === "string" && /^\d{4}$/.test(v.trim()) ? v.trim() : null;
    case "subject_refs_all":
      if (!Array.isArray(v)) return [];
      return v
        .map((item) => String(item || "").trim())
        .filter((item) => /^exam:\d{4}$/.test(item));
    case "entity_refs_all":
      if (!Array.isArray(v)) return [];
      return [...new Set(v
        .map((item) => String(item || "").trim())
        .filter((item) => /^(?:agency:[^:\s]+:[^:\s]+|vendor:stem:[^:\s]+|entity:official:[^:\s]+|project:[A-Za-z0-9][A-Za-z0-9_-]{2,24}|notice:[A-Za-z0-9][A-Za-z0-9_-]{3,39}|pin:[A-Za-z0-9][A-Za-z0-9_-]{3,39}|exam:\d{4}|bbl:\d{10})$/.test(item)))].slice(0, 20);
    case "connection_relation":
      return typeof v === "string" && CONNECTION_RELATIONS.has(v) ? v : null;
    case "place_role":
      return PLACE_ROLES.includes(v) ? v : null;
    case "activity":
      return v === "observe" ? "observe" : null;
    case "body": {
      const s = typeof v === "string" ? v.trim() : "";
      return ["pdc_calendar", "bsa_calendar", "oath_trial_calendar"].includes(s) ? s : null;
    }
    case "access":
      return ["remote", "in_person", "unknown"].includes(v) ? v : null;
    case "availability":
      return canonicalMeetingAvailability(v);
    case "name":
      return typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim().slice(0, 120) : null;
    case "kind":
      return v === "agency" ? "agency" : v === "vendor" ? "vendor" : null;
    case "watchType":
      return v === "rezone" ? "rezone" : null;
    case "place":
      return typeof v === "string" && v.trim() ? v.trim() : null;
    case "requestId":
      // Same shape handleExternalAward() already validates request ids against.
      return typeof v === "string" && /^[A-Za-z0-9_-]{4,40}$/.test(v.trim()) ? v.trim() : null;
    case "procurement_id": {
      const s = typeof v === "string" ? v.trim() : "";
      return /^procurement:[a-z0-9_-]+:[A-Za-z0-9._:-]{3,120}$/.test(s) ? s : null;
    }
    case "processState": {
      // Exactly one known publisher-observed procurement state. An unknown or
      // unobserved value clamps to null, so a watch never targets a state no
      // source reported.
      const s = typeof v === "string" ? v.trim().toLowerCase() : "";
      return KNOWN_PROCUREMENT_PROCESS_STATES.includes(s) ? s : null;
    }
    case "closingWeek":
      return !!v;
    case "minRemainingDays": {
      // Clamp only admits a valid integer. Save/edit paths must call
      // prepareWatchFilter / admitMinRemainingDays first so invalid or
      // exact-follow combinations refuse explicitly instead of vanishing.
      const validation = validateMinRemainingDays(v);
      return validation.ok && validation.present ? validation.value : null;
    }
    case "route":
      return v === "agency" || v === "vendor" ? v : null;
    case "tab":
      return v === "forecast" || v === "overview" ? v : null;
    case "communityDistrict": {
      const s = typeof v === "string" ? v.trim().toUpperCase() : "";
      return /^(?:M|X|K|Q|R)\d{2}$/.test(s) ? s : null;
    }
    case "councilDistrict": {
      const s = typeof v === "string" || typeof v === "number" ? String(v).trim() : "";
      return /^(?:[1-9]|[1-4]\d|5[01])$/.test(s) ? s : null;
    }
    case "nearMe":
      return !!v;
    case "process": {
      const allowed = [
        // rules
        "proposal", "public_process", "adoption", "effective", "unstaged",
        // property disposition
        "hearing", "auction_or_rfp", "award_or_conveyance",
        // meetings
        "scheduled", "agenda", "held", "outcomes",
      ];
      return allowed.includes(v) ? v : null;
    }
    case "stage": {
      const s = typeof v === "string" ? v.trim() : "";
      return s && s !== "all" ? s.slice(0, 40) : null;
    }
    case "asset": {
      const s = typeof v === "string" ? v.trim() : "";
      return s && s !== "all" ? s.slice(0, 40) : null;
    }
    case "saleMethod": {
      const s = typeof v === "string" ? v.trim().toLowerCase().replace(/-/g, "_") : "";
      const allowed = ["online_auction", "public_auction", "sealed_bid", "rfp", "lease_auction"];
      return allowed.includes(s) ? s : null;
    }
    case "priceBand": {
      const s = typeof v === "string" ? v.trim().toLowerCase().replace(/-/g, "_") : "";
      const allowed = ["priced", "under_10k", "10k_100k", "100k_plus"];
      return allowed.includes(s) ? s : null;
    }
    case "sort": {
      const s = typeof v === "string" ? v.trim().toLowerCase().replace(/-/g, "_") : "";
      const allowed = ["closing_soon", "newest", "price_desc", "price_asc"];
      return allowed.includes(s) ? s : null;
    }
    default:
      return null;
  }
}

/** Map legacy public/storage lens names to the product identity. */
export function resolveLens(lens) {
  const raw = String(lens || "").trim().toLowerCase();
  if (raw === "obligations") return "mandates";
  return raw;
}

// Clamp the model's tool output to exactly the lens's fields, in the expected shapes — so
// malformed/out-of-range/oversized model output can never propagate to the browser. This is
// part of the defense in depth: even a misbehaving model yields a small, well-formed object.
export function sanitize(lens, input) {
  const exact = exactCouncilMatterWatch({ lens, filter: input || {} });
  if (exact.attempted) {
    if (exact.status === "ok") return { ...exact.filter };
    return {
      matter_ref: exact.matter_ref || "invalid",
      matter_scope_version: Number.isInteger(exact.watch_scope_version) ? exact.watch_scope_version : 0,
    };
  }
  const resolvedLens = resolveLens(lens);
  const fields = LENSES[resolvedLens] || LENSES[lens] || LENSES.money;
  const f = input || {};
  const out = {};
  for (const name of fields) out[name] = clampField(name, f[name]);
  // The geography dimension is additive. Omit an empty value so legacy filters,
  // subscription identities, and /nl response envelopes remain byte-compatible.
  if (!out.geographies?.length) delete out.geographies;
  if (!out.place_role) delete out.place_role;
  if (!out.activity) delete out.activity;
  if (!out.body) delete out.body;
  if (!out.access) delete out.access;
  if (!out.request_ids?.length) delete out.request_ids;
  if (!out.procurement_id) delete out.procurement_id;
  if (!out.processState) delete out.processState;
  if (!out.availability) delete out.availability;
  if (!out.provision_id) delete out.provision_id;
  if (resolvedLens !== "money" || !out.judge) delete out.judge;
  if (!out.interest) delete out.interest;
  if (!out.matter_ref) delete out.matter_ref;
  if (!out.matter_scope_version) delete out.matter_scope_version;
  if (out.minRemainingDays == null) delete out.minRemainingDays;
  // text_query (precise-watch expression, watch_text_query.v1) is additive the
  // same way: omitted entirely when absent so legacy identities are
  // byte-stable, and carried only in its canonical form. IMPORTANT: sanitize is
  // a clamp, not a gate — an invalid expression is dropped here, so every
  // save/edit path must first refuse invalid input via admitTextQuery() /
  // prepareWatchFilter(); dropping is only safe for read-only projections.
  if (f.text_query != null && textQueryAdmissionSupported(resolvedLens)) {
    const validation = validateTextQuery(f.text_query, { structuredScope: true });
    if (validation.ok && validation.canonical) out.text_query = validation.canonical;
  }
  return out;
}

/**
 * Admission for the optional precise-watch expression (`text_query`,
 * watch_text_query.v1). This is the gate every save/edit path must pass BEFORE
 * sanitize(): it rejects unsupported lenses, malformed or over-limit
 * expressions, keywords+expression ambiguity, and scope-less negative-only
 * input with explicit codes — never by silently dropping a constraint (which
 * would convert a precise watch into an unfiltered one).
 *
 * Returns { ok: true, present, canonical } — canonical is null for an absent
 * or constraint-free expression (callers omit the field).
 */
export function admitTextQuery(lens, rawFilter) {
  const f = rawFilter && typeof rawFilter === "object" && !Array.isArray(rawFilter) ? rawFilter : {};
  const present = Object.prototype.hasOwnProperty.call(f, "text_query") && f.text_query != null;
  if (!present) return { ok: true, present: false, canonical: null };
  const resolved = resolveLens(lens);
  if (!textQueryAdmissionSupported(resolved)) {
    return { ok: false, present: true, code: "unsupported_lens" };
  }
  // Negative-only expressions ride on structured scope, so judge the scope
  // from the filter's other fields clamped exactly as sanitize() clamps them.
  const scopeFilter = sanitize(resolved, { ...f, text_query: null });
  const structuredScope = TEXT_QUERY_STRUCTURED_SCOPE_FIELDS.some((name) => {
    const v = scopeFilter[name];
    return Array.isArray(v) ? v.length > 0 : v !== null && v !== undefined && v !== false && v !== "";
  });
  const validation = validateTextQuery(f.text_query, { structuredScope });
  if (!validation.ok) return { ok: false, present: true, code: validation.code };
  // Nonempty legacy keywords plus text_query is ambiguous (two text semantics
  // in one watch). An explicit conversion resolves the legacy form by emitting
  // keywords: []; until then this is rejected, not merged.
  if (validation.canonical && Array.isArray(scopeFilter.keywords) && scopeFilter.keywords.length) {
    return { ok: false, present: true, code: "legacy_keywords_present" };
  }
  return { ok: true, present: true, canonical: validation.canonical };
}

/**
 * Validate exact-matter attempts before sanitize can drop them into all meetings,
 * and refuse precise-watch expressions that this lens cannot admit.
 */
export function admitWatchJudge(lens, filter) {
  if (!Object.hasOwn(filter || {}, "judge")) return { ok: true };
  if (resolveLens(lens) !== "money") return { ok: false, reason: "judge-unsupported-lens" };
  return canonicalWatchJudge(filter.judge)
    ? { ok: true }
    : { ok: false, reason: "judge-invalid" };
}

export function prepareWatchFilter(lens, filter) {
  if (resolveLens(lens) === "lead") {
    const rawSlug = typeof filter?.lead_slug === "string" ? filter.lead_slug.trim().toLowerCase() : "";
    if (!rawSlug || rawSlug.length > 80 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(rawSlug)) {
      return { ok: false, reason: "unsupported-scope", lens: null, filter: {} };
    }
    return { ok: true, lens: "lead", filter: { lead_slug: rawSlug } };
  }
  const judge = admitWatchJudge(lens, filter);
  if (!judge.ok) return { ...judge, lens: null, filter: {} };
  const availability = admitMeetingAvailability(lens, filter);
  if (!availability.ok) {
    return { ok: false, reason: `meeting-availability-${availability.errors[0]?.code || "invalid"}`, lens: null, filter: {} };
  }
  const admission = admitTextQuery(lens, filter);
  if (!admission.ok) {
    return { ok: false, reason: `text-query-${admission.code}`, lens: null, filter: {} };
  }
  const leadTime = admitMinRemainingDays(lens, filter);
  if (!leadTime.ok) {
    return { ok: false, reason: leadTime.code, lens: null, filter: {} };
  }
  const exact = exactCouncilMatterWatch({ lens, filter });
  if (exact.attempted) {
    if (exact.status !== "ok") {
      return { ok: false, reason: exact.reason, exact, lens: null, filter: {} };
    }
    return { ok: true, lens: exact.lens, filter: exact.filter, exact };
  }
  const resolvedForLand = resolveLens(lens);
  let landFilter = filter;
  if (resolvedForLand === "land") {
    const landPrep = prepareLandNtaWatchFilter(filter);
    if (!landPrep.ok) {
      return {
        ok: false,
        reason: landPrep.reason,
        correction: landPrep.correction,
        lens: null,
        filter: {},
      };
    }
    landFilter = landPrep.filter;
  }
  const sanitized = sanitize(lens, landFilter);
  // sanitize carries a canonical text_query already; re-assert the admitted
  // canonical form so the stored filter is exactly what admission validated
  // (and an empty expression stays omitted rather than surviving as {}).
  if (admission.canonical) sanitized.text_query = admission.canonical;
  else delete sanitized.text_query;
  if (availability.canonical) sanitized.availability = availability.canonical;
  else delete sanitized.availability;
  if (leadTime.present) sanitized.minRemainingDays = leadTime.value;
  else delete sanitized.minRemainingDays;
  return { ok: true, lens: resolveLens(lens), filter: sanitized, exact };
}

// Field evidence 2026-07-14: the ask button "required very specific wording" and a paraphrase
// that the model barely parsed came back as a silent, unexplained empty result — the caller had
// no signal to distinguish "confidently narrow" from "we understood almost nothing." "low" means
// the sanitized filter carries no narrowing signal at all (no keywords, every other field still
// null/false/empty) — a pure function of sanitize()'s own output, so it needs no extra model call
// or schema change and stays inside the existing Haiku metering. Additive to /nl's response shape
// (a new sibling field, nothing existing changes) so a client that doesn't read it is unaffected.
export function filterConfidence(lens, filter) {
  const fields = LENSES[resolveLens(lens)] || LENSES[lens] || LENSES.money;
  const f = filter || {};
  const hasSignal = fields.some((name) => {
    const v = f[name];
    if (Array.isArray(v)) return v.length > 0;
    return v !== null && v !== undefined && v !== false && v !== "";
  }) || (Array.isArray(f.text_query?.all) && f.text_query.all.length > 0);
  return hasSignal ? "high" : "low";
}

// A watch's public query scope is safe to carry in links and browser handoffs.
export function publicWatchFilter(filter) {
  if (!Object.hasOwn(filter || {}, "judge")) return filter || {};
  const { judge, ...scope } = filter;
  return scope;
}

// Digest deep-links (w12-12): carry the originating watch's own filter in the notice link's URL
// fragment, so the site can re-render the same Matched-evidence + interpretation-echo the reader
// would have seen running the watch themselves — no server-side state, nothing identifying beyond
// what the email already contains. Drops null/false/empty fields (sanitize()'s own output always
// fills every schema field, most of them unset for a given watch) to keep the link short and to
// give the client's own clamp step, which iterates the SAME schema, nothing extra to ignore.
export function encodeWatchFilter(lens, filter) {
  const resolved = resolveLens(lens);
  if (!resolved || !(LENSES[resolved] || LENSES[lens])) return null;
  const clamped = sanitize(resolved, filter);
  const compact = {};
  for (const [name, v] of Object.entries(publicWatchFilter(clamped))) {
    if (v === null || v === false || (Array.isArray(v) && v.length === 0)) continue;
    compact[name] = v;
  }
  if (!Object.keys(compact).length) return null; // nothing worth carrying
  try {
    return encodeURIComponent(JSON.stringify({ lens: resolved, filter: compact }));
  } catch {
    return null;
  }
}
