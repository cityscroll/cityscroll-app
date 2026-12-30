import {
  normalizeScope,
  PLACE_ROLES,
  PLACE_ROLE_VERB,
  placeRoleSupportedForDomain,
  routeHashFromScope,
  scopeFromWatch,
  scopeWithEntity,
  subscriptionParamsFromWatch,
  subscriptionWatchFromScope,
  watchFromScope,
} from "./scope_v0.mjs";
import { normalizeWatchTemplateRegistry, packAttentionCopy } from "./watch_templates.mjs";
import { canonicalizeBrowseUrl, migrateLegacyUrl } from "./route_migration.mjs";
import { entityHref, entityRouteRef, parseEntityRef } from "./entity_pivot.mjs";
import {
  renderCivicDocumentAssets,
  ALL_DOCUMENT_LANGUAGES,
  renderCivicDocumentMast,
  renderDocumentLanguage,
} from "./civic_document_chrome.mjs";
import { renderAskWithAiLink } from "./ai_discovery.mjs";
import { renderGuideHelpLink } from "./guide_contextual_links.mjs";
import { externalOriginReturnLink } from "./external_bridge.mjs";
import { constellationLink, filterChip } from "./affordance_grammar.mjs";
import {
  communityBoardIdFromSelection,
  communityBoardLabel,
  communityBoardSelectionFromRef,
  COMMUNITY_BOARD_PICKER_BOROUGHS,
  COMMUNITY_BOARD_PICKER_NUMBERS,
} from "./community_board_watch.mjs";
import { communityBoardPlaceHref } from "./community_board_links.mjs";
import { rankWatchFamilySuggestions } from "./watch_family_capabilities.mjs";
import { exactInstitutionFollow, interpretStoredInstitutionFollow } from "./institution_follow_scope.mjs";
import {
  followingFocusHref,
  followingPreviewHandoffFromParams,
  followingPreviewHandoffFromScope,
  pinFollowingPreviewItems,
  previewItemMatchesFocus,
  reviewedFollowingLens,
} from "./following_preview_handoff.mjs";
import { followingPersonalIslandHtml } from "./following_personal_state.mjs";
import { exactProvisionWatch } from "./code_provision_watch_scope.mjs";
import { councilMatterWatchSummaryHtml, exactCouncilMatterWatch } from "./council_matter_watch.mjs";
import {
  describeTextQuery,
  parseTextQueryControlParams,
  textQueryControlsAreActive,
  textQueryControlsHtml,
  textQueryUiSupported,
  watchFilterFromTextQueryControls,
} from "./watch_text_query_ui.mjs";
import {
  MEETING_AVAILABILITY_SCHEMA,
  canonicalMeetingAvailability,
} from "./meeting_availability_filter.mjs";
import {
  MIN_REMAINING_DAYS_MAX,
  MIN_REMAINING_DAYS_MIN,
  minRemainingDaysControlCopy,
  validateMinRemainingDays,
} from "./money_watch_min_remaining_days.mjs";

const API_BASE = "https://api.cityscroll.org";
const SITE_BASE = "https://cityscroll.org";

/** Canonical public watch lenses (product identity). */
const LENSES = Object.freeze([
  "money", "people", "land", "property", "rules", "meetings", "district", "entity", "mandates",
  "legal_code", "lead",
]);
/** Legacy URL / storage aliases → canonical lens. */
const LENS_ALIASES = Object.freeze({
  obligations: "mandates", // upstream extract vocabulary; product term is mandates
  award: "money",
});
const LENS_LABELS = Object.freeze({
  money: "Contracts and RFPs",
  people: "Staffing and exams",
  land: "Zoning",
  property: "Property",
  rules: "Rules",
  meetings: "Hearings and meetings",
  district: "City Council District weekly",
  entity: "Agency, vendor, or project",
  mandates: "Mandates",
  legal_code: "Administrative Code provisions",
  lead: "Lead updates",
});
/** Compact start topics; remaining lenses stay behind an accessible disclosure. */
const PRIMARY_LENSES = Object.freeze(["money", "land", "property", "rules", "meetings"]);
const MORE_LENSES = Object.freeze(["people", "district", "entity", "mandates"]);
export const FOLLOWING_CREATE_STEP_CHOOSE = "choose";
export const FOLLOWING_CREATE_STEP_PREVIEW = "preview";
const FOLLOWING_FREQUENCY_LABELS = Object.freeze({
  daily: "Daily when there are matches",
  weekly: "Weekly digest",
});
const BOROUGHS = Object.freeze(["Manhattan", "Brooklyn", "Queens", "Bronx", "Staten Island"]);
const LENS_SUMMARY_SUBJECT = Object.freeze({
  money: "new contracts",
  people: "new staffing and exams",
  land: "new zoning records",
  property: "new property records",
  rules: "new rules",
  meetings: "new hearings and meetings",
  mandates: "new mandates",
  legal_code: "Administrative Code provision changes",
  lead: "new cases on this lead",
  district: "City Council District activity",
  entity: "new connected civic records",
});

export const EVENINGS_WEEKENDS_AVAILABILITY = Object.freeze({
  schema: MEETING_AVAILABILITY_SCHEMA,
  timezone: "America/New_York",
  windows: Object.freeze([
    Object.freeze({ weekdays: Object.freeze([1, 2, 3, 4, 5]), start: "17:00", end: null }),
    Object.freeze({ weekdays: Object.freeze([0, 6]), start: null, end: null }),
  ]),
  unknown_start: "exclude",
});

const AVAILABILITY_WEEKDAYS = Object.freeze([
  [1, "Monday"], [2, "Tuesday"], [3, "Wednesday"], [4, "Thursday"],
  [5, "Friday"], [6, "Saturday"], [0, "Sunday"],
]);

function canonicalAvailability(value) {
  return canonicalMeetingAvailability(value);
}

function availabilityPreset(value) {
  const canonical = canonicalAvailability(value);
  if (!canonical) return "any";
  if (JSON.stringify(canonical) === JSON.stringify(EVENINGS_WEEKENDS_AVAILABILITY)) return "evenings_weekends";
  return "custom";
}

function availabilityWindows(value) {
  const canonical = canonicalAvailability(value);
  return canonical?.windows || [];
}

function availabilityDays(value) {
  return new Set(availabilityWindows(value).flatMap((window) => window.weekdays));
}

function availabilityBoundary(value, key) {
  return availabilityWindows(value).find((window) => window[key] != null)?.[key] || "";
}

export function meetingAvailabilitySummary(value) {
  const canonical = canonicalAvailability(value);
  if (!canonical) return "Any meeting time";
  const weekdayWindow = canonical.windows.find((window) => window.weekdays.some((day) => [1, 2, 3, 4, 5].includes(day)));
  const weekendWindow = canonical.windows.find((window) => window.weekdays.some((day) => [0, 6].includes(day)));
  const weekdayStart = weekdayWindow?.start || "00:00";
  const weekdayEnd = weekdayWindow?.end || "24:00";
  const weekdayText = weekdayWindow
    ? (weekdayWindow.end
      ? `Weekdays ${weekdayStart}–${weekdayEnd}`
      : `Weekdays from ${weekdayStart} (inclusive) onward`)
    : "No weekdays";
  const weekendText = weekendWindow ? "weekends all day" : "no weekends";
  return `${weekdayText}; ${weekendText}; ${canonical.timezone}; unknown starts ${canonical.unknown_start === "include" ? "included" : "excluded"}`;
}

/**
 * Rolling lead-time control for discovery money watches. Exact follows omit it.
 */
export function moneyLeadTimeControlsHtml(view = {}) {
  const lens = canonicalFollowingLens(view.lens || "money");
  if (lens !== "money") return "";
  const filter = view.filter && typeof view.filter === "object" ? view.filter : {};
  if (filter.procurement_id) return "";
  const copy = minRemainingDaysControlCopy();
  const validation = validateMinRemainingDays(filter.minRemainingDays);
  const value = validation.ok && validation.present ? String(validation.value) : "";
  return `<fieldset class="following-lead-time" data-following-lead-time>
    <legend>${esc(copy.label)}</legend>
    <label class="following-lead-time-field">
      <span>Minimum days left</span>
      <input type="number" name="minRemainingDays" min="${MIN_REMAINING_DAYS_MIN}" max="${MIN_REMAINING_DAYS_MAX}" step="1" inputmode="numeric" value="${esc(value)}" placeholder="21" data-following-refine="min-remaining-days" data-following-lead-time-input aria-describedby="following-lead-time-help">
    </label>
    <p id="following-lead-time-help" class="following-lead-time-help">${esc(copy.help)}</p>
  </fieldset>`;
}

export function meetingAvailabilityControlsHtml(view) {
  if (view.lens !== "meetings") return "";
  const availability = canonicalAvailability(view.filter?.availability);
  const preset = availabilityPreset(availability);
  const days = availabilityDays(availability);
  const timezone = availability?.timezone || "America/New_York";
  const unknownStart = availability?.unknown_start || "exclude";
  const radios = [
    ["any", "Any meeting time", "Use every meeting with a usable date."],
    ["evenings_weekends", "Evenings and weekends", "Weekdays from 17:00 (inclusive), plus all day Saturday and Sunday."],
    ["custom", "Custom weekly schedule", "Choose the days and clock boundaries below."],
  ].map(([value, label, copy]) => `<label class="following-availability-option"><input type="radio" name="availability_preset" value="${value}"${preset === value ? " checked" : ""} data-following-availability-preset><span><strong>${label}</strong><small>${copy}</small></span></label>`).join("");
  const dayInputs = AVAILABILITY_WEEKDAYS.map(([day, label]) => `<label><input type="checkbox" name="availability_day" value="${day}"${days.has(day) ? " checked" : ""} data-following-availability-day> ${label}</label>`).join("");
  const timezones = ["America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles"].map((zone) => `<option value="${zone}"${zone === timezone ? " selected" : ""}>${zone}</option>`).join("");
  const details = availability
    ? `<p class="following-availability-summary" data-following-availability-summary>${escText(meetingAvailabilitySummary(availability))}</p>`
    : `<p class="following-availability-summary" data-following-availability-summary>Any meeting time</p>`;
  const customHidden = preset === "custom" ? "" : " hidden";
  return `<fieldset class="following-availability" data-following-availability>
    <legend>Meeting availability</legend>
    <p class="following-availability-lead">Choose a weekly window, then inspect its days, boundary, timezone, and unknown-time rule before saving.</p>
    <div class="following-availability-options" role="group" aria-label="Meeting availability preset">${radios}</div>
    <div class="following-availability-inspection" data-following-availability-inspection>${details}</div>
    <div class="following-availability-custom" data-following-availability-custom${customHidden}>
      <fieldset><legend>Days</legend><div class="following-availability-days">${dayInputs}</div></fieldset>
      <div class="following-availability-times">
        <label>Starts at <input type="time" name="availability_start" value="${esc(availabilityBoundary(availability, "start"))}" data-following-availability-start></label>
        <label>Ends before <input type="time" name="availability_end" value="${esc(availabilityBoundary(availability, "end"))}" data-following-availability-end></label>
      </div>
      <label>Timezone <select name="availability_timezone" data-following-availability-timezone>${timezones}</select></label>
      <label>Meetings without a start time <select name="availability_unknown_start" data-following-availability-unknown><option value="exclude"${unknownStart === "exclude" ? " selected" : ""}>Exclude them</option><option value="include"${unknownStart === "include" ? " selected" : ""}>Include them</option></select></label>
    </div>
  </fieldset>`;
}

function esc(value) {
  return String(value ?? "").replace(/[<>&"']/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

function escText(value) {
  return String(value ?? "").replace(/[<>&"]/g, (char) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;",
  }[char]));
}

export function followingCadenceLabel(frequency, translate) {
  const key = frequency === "weekly" ? "following_freq_weekly" : "following_freq_daily";
  if (typeof translate === "function") {
    return translate(key);
  }
  return FOLLOWING_FREQUENCY_LABELS[frequency === "weekly" ? "weekly" : "daily"];
}

function compact(value) {
  const out = {};
  for (const [key, item] of Object.entries(value || {})) {
    if (item == null || item === "" || item === false) continue;
    if (Array.isArray(item) && item.length === 0) continue;
    out[key] = item;
  }
  return out;
}

function cleanCount(value) {
  if (value == null || value === "") return null;
  const count = Number(value);
  return Number.isInteger(count) && count >= 0 && count <= 10000 ? count : null;
}

function cleanFrequency(value) {
  return String(value || "").toLowerCase() === "weekly" ? "weekly" : "daily";
}

/** Normalize a public or legacy lens to the product identity. */
export function canonicalFollowingLens(lens) {
  const raw = String(lens || "").trim().toLowerCase();
  const mapped = LENS_ALIASES[raw] || raw;
  return LENSES.includes(mapped) ? mapped : "money";
}

/** True when the raw URL lens is a known alias that should redirect to the canonical name. */
export function followingLensNeedsRedirect(lens) {
  const raw = String(lens || "").trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(LENS_ALIASES, raw);
}

function normalizedWatch(lens, filter) {
  const wantedLens = canonicalFollowingLens(lens);
  if (wantedLens === "lead") {
    const slug = typeof filter?.lead_slug === "string" ? filter.lead_slug.trim().toLowerCase() : "";
    return { lens: "lead", filter: /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ? { lead_slug: slug } : {} };
  }
  const watch = subscriptionWatchFromScope({ lens: wantedLens, filter: compact(filter) }, { lens: wantedLens });
  const nextFilter = compact(watch.filter);
  if (nextFilter.status === "all" || nextFilter.status === "any") delete nextFilter.status;
  const place = nextFilter.borough || nextFilter.boro;
  if (canonicalFollowingLens(watch.lens) === "land") {
    if (place) nextFilter.boro = place;
    delete nextFilter.borough;
  } else if (place) {
    nextFilter.borough = place;
    delete nextFilter.boro;
  }
  return { lens: canonicalFollowingLens(watch.lens), filter: nextFilter };
}

/** Lens plus sanitized filter, independent of cadence or create-step. */
export function canonicalFollowingScope(input = {}) {
  return normalizedWatch(input.lens || "money", input.filter || {});
}

function availabilityFromParams(params, current) {
  if (!params.has("availability_preset")) return current;
  const preset = params.get("availability_preset");
  if (preset === "any") return null;
  if (preset === "evenings_weekends") return EVENINGS_WEEKENDS_AVAILABILITY;
  if (preset !== "custom") return current;
  const weekdays = params.getAll("availability_day")
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value >= 0 && value <= 6);
  if (!weekdays.length) return current;
  return {
    schema: MEETING_AVAILABILITY_SCHEMA,
    timezone: params.get("availability_timezone") || "America/New_York",
    windows: [{
      weekdays: [...new Set(weekdays)].sort((left, right) => left - right),
      start: params.get("availability_start") || null,
      end: params.get("availability_end") || null,
    }],
    unknown_start: params.get("availability_unknown_start") || "exclude",
  };
}

export function watchFromFollowingParams(input) {
  const params = input instanceof URLSearchParams ? input : new URL(input, "https://cityscroll.invalid").searchParams;
  const handoff = followingPreviewHandoffFromParams(params);
  const choosing = params.get("step") === FOLLOWING_CREATE_STEP_CHOOSE;
  const requested = !choosing && (params.has("lens") || params.has("filter") || params.has("q") || params.has("agency")
    || params.has("boro") || params.has("council") || params.has("boardBorough") || params.has("boardNumber")
    || params.has("notice") || params.has("project") || params.has("availability_preset"));
  if (handoff.status === "unrecognized_scope") {
    return {
      lens: null,
      filter: {},
      requested: true,
      frequency: handoff.frequency,
      matchCount: handoff.matchCount,
      onboarding: params.get("onboarding") === "1",
      handoff,
      noticeId: handoff.focus?.kind === "notice" ? handoff.focus.id : null,
      projectId: handoff.focus?.kind === "project" ? handoff.focus.id : null,
      originRoute: handoff.originRoute,
      scopeStatus: handoff.status,
    };
  }
  let filter = {};
  try {
    const parsed = JSON.parse(params.get("filter") || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) filter = parsed;
  } catch { /* malformed scope fails soft to the visible fields */ }
  const lens = canonicalFollowingLens(params.get("lens") || "money");
  const setOrDelete = (name, value) => {
    if (value == null || value === "") delete filter[name];
    else filter[name] = value;
  };
  if (params.has("q")) setOrDelete("keywords", params.get("q") ? [params.get("q").trim()] : null);
  if (params.has("agency")) setOrDelete("agency", params.get("agency")?.trim());
  if (params.has("boro")) setOrDelete(lens === "land" ? "boro" : "borough", params.get("boro"));
  if (params.has("council")) setOrDelete("councilDistrict", params.get("council"));
  if (params.has("boardBorough") || params.has("boardNumber")) {
    setOrDelete("communityBoard", communityBoardIdFromSelection(
      params.get("boardBorough"), params.get("boardNumber"),
    ));
  }
  if (params.has("when")) {
    setOrDelete("when", params.get("when"));
    setOrDelete("dateWindow", params.get("when"));
  }
  if (params.has("type")) setOrDelete("noticeType", params.get("type"));
  if (params.has("lead_slug")) setOrDelete("lead_slug", params.get("lead_slug")?.trim());
  if (lens === "meetings" && params.has("availability_preset")) {
    setOrDelete("availability", availabilityFromParams(params, filter.availability));
  }
  if (textQueryUiSupported(lens)) {
    const controls = parseTextQueryControlParams(params);
    const hasControlParams = [...params.keys()].some((key) => key.startsWith("tq_"));
    if (hasControlParams || textQueryControlsAreActive(controls)) {
      const built = watchFilterFromTextQueryControls({
        lens,
        filter,
        keyword: params.get("q") || (Array.isArray(filter.keywords) ? filter.keywords[0] : ""),
        controls,
        structuredScope: true,
      });
      filter = built.filter;
    }
  }
  const watch = normalizedWatch(lens, filter);
  if (
    watch.lens === "money"
    && typeof watch.filter.agency === "string"
    && watch.filter.agency.trim()
    && !watch.filter.text_query
    && !watch.filter.procurement_id
  ) {
    const existingRefs = Array.isArray(watch.filter.entity_refs_all) ? watch.filter.entity_refs_all : [];
    const hasAgencyRef = existingRefs.some((ref) => String(ref || "").trim().startsWith("agency:"));
    if (!hasAgencyRef) {
      const exact = exactInstitutionFollow(watch.filter.agency);
      if (exact.status === "ok" && exact.subject_ref) {
        watch.filter = {
          ...watch.filter,
          entity_refs_all: [...existingRefs, exact.subject_ref],
        };
      }
    }
  }
  if (watch.lens === "meetings") {
    const exact = exactCouncilMatterWatch(watch);
    if (exact.attempted && exact.status !== "ok") {
      return {
        lens: null,
        filter: {},
        requested: true,
        frequency: cleanFrequency(params.get("freq")),
        matchCount: cleanCount(params.get("count")),
        onboarding: params.get("onboarding") === "1",
        handoff: {
          schema: "cityscroll.following_preview_handoff.v1",
          status: "unrecognized_scope",
          lens: null,
          filter: {},
          frequency: cleanFrequency(params.get("freq")),
          matchCount: null,
          focus: null,
          originRoute: null,
        },
        noticeId: null,
        projectId: null,
        originRoute: null,
        scopeStatus: "unrecognized_scope",
      };
    }
    if (exact.status === "ok") {
      watch.lens = exact.lens;
      watch.filter = exact.filter;
    }
  }
  if (watch.lens === "legal_code") {
    const exact = exactProvisionWatch(watch);
    if (exact.status !== "ok") {
      return {
        lens: null,
        filter: {},
        requested: true,
        frequency: cleanFrequency(params.get("freq")),
        matchCount: cleanCount(params.get("count")),
        onboarding: params.get("onboarding") === "1",
        handoff: {
          schema: "cityscroll.following_preview_handoff.v1",
          status: "unrecognized_scope",
          lens: null,
          filter: {},
          frequency: cleanFrequency(params.get("freq")),
          matchCount: null,
          focus: null,
          originRoute: null,
        },
        noticeId: null,
        projectId: null,
        originRoute: null,
        scopeStatus: "unrecognized_scope",
      };
    }
    watch.lens = exact.lens;
    watch.filter = exact.filter;
  }
  const nextHandoff = followingPreviewHandoffFromScope({
    ...watch,
    freq: cleanFrequency(params.get("freq")),
    matchCount: cleanCount(params.get("count")),
    noticeId: handoff.focus?.kind === "notice" ? handoff.focus.id : null,
    projectId: handoff.focus?.kind === "project" ? handoff.focus.id : null,
    originRoute: handoff.originRoute,
  });
  return {
    ...watch,
    requested,
    frequency: nextHandoff.frequency,
    matchCount: nextHandoff.matchCount,
    onboarding: params.get("onboarding") === "1",
    handoff: nextHandoff,
    noticeId: nextHandoff.focus?.kind === "notice" ? nextHandoff.focus.id : null,
    projectId: nextHandoff.focus?.kind === "project" ? nextHandoff.focus.id : null,
    originRoute: nextHandoff.originRoute,
    scopeStatus: nextHandoff.status,
  };
}

/**
 * Choose the Following surface tab from a URL.
 * Explicit hash / ?tab= wins. Topic/place chips write lens+filter+freq
 * without a tab token; those stay in create even when existing watches
 * would otherwise promote Your watches.
 */
export function requestedFollowingTab(locationLike = {}, fallback = "create") {
  const hash = String(locationLike.hash || "").replace(/^#/, "");
  if (hash === "your-following" || hash === "watches") return "watches";
  if (hash === "create" || hash === "packs") return hash;
  const search = locationLike.search
    ?? (locationLike.href ? new URL(locationLike.href, "https://cityscroll.invalid").search : "");
  const params = new URLSearchParams(search);
  const queryTab = params.get("tab");
  if (queryTab === "watches" || queryTab === "create" || queryTab === "packs") return queryTab;
  if (
    watchFromFollowingParams(params).requested
    || params.has("freq")
    || params.get("step") === FOLLOWING_CREATE_STEP_CHOOSE
  ) return "create";
  return fallback;
}

export function followingUrlFromWatch(watch, options = {}) {
  const base = String(options.base || `${SITE_BASE}/following`).replace(/\/$/, "");
  const reviewed = reviewedFollowingLens(watch?.lens);
  if (!watch || reviewed.status !== "ok") return options.emptyBase || "/following/";
  if (reviewed.lens === "meetings") {
    const exact = exactCouncilMatterWatch({ lens: reviewed.lens, filter: watch.filter });
    if (exact.attempted && exact.status !== "ok") return options.emptyBase || "/following/";
    if (exact.status === "ok") watch = { ...watch, lens: exact.lens, filter: exact.filter };
  }
  if (reviewed.lens === "legal_code") {
    const exact = exactProvisionWatch({ lens: reviewed.lens, filter: watch.filter });
    if (exact.status !== "ok") return options.emptyBase || "/following/";
    watch = { ...watch, lens: exact.lens, filter: exact.filter };
  }
  const normalized = normalizedWatch(reviewed.lens, watch.filter);
  const params = subscriptionParamsFromWatch(normalized);
  const frequency = String(options.frequency || watch.freq || "").toLowerCase();
  if (frequency === "daily" || frequency === "weekly") params.set("freq", frequency);
  const count = cleanCount(options.matchCount ?? watch.matchCount);
  if (count != null) params.set("count", String(count));
  const handoff = options.handoff || followingPreviewHandoffFromScope({
    ...normalized,
    noticeId: options.noticeId ?? watch.noticeId,
    projectId: options.projectId ?? watch.projectId,
    originRoute: options.originRoute ?? watch.originRoute,
  }, options);
  if (handoff.focus?.kind === "notice") params.set("notice", handoff.focus.id);
  else if (handoff.focus?.kind === "project") params.set("project", handoff.focus.id);
  if (handoff.originRoute) params.set("from", handoff.originRoute);
  if (options.draft === true) params.set("step", FOLLOWING_CREATE_STEP_CHOOSE);
  return `${base}?${params}`;
}

const BROWSE_FACETS = Object.freeze({
  money: "contracts",
  people: "staffing",
  land: "zoning",
  property: "property",
  rules: "rules",
  meetings: "meetings",
});

function entityPivotForWatch(watch) {
  const filter = watch?.filter && typeof watch.filter === "object" ? watch.filter : {};
  const refs = [
    ...(Array.isArray(filter.entity_refs_all) ? filter.entity_refs_all : []),
    ...(Array.isArray(filter.subject_refs_all) ? filter.subject_refs_all : []),
  ];
  let ref = refs.map((candidate) => String(candidate || "").trim()).find((candidate) => parseEntityRef(candidate));
  if (!ref && watch?.lens === "entity" && filter.name) {
    ref = entityRouteRef(filter.kind === "agency" ? "agency" : "vendor", filter.name);
  }
  if (!ref) return null;
  const parsed = parseEntityRef(ref);
  if (!parsed) return null;
  const label = String(filter.name || filter.agency || "").trim()
    || (parsed.kind === "agency"
      ? parsed.id.replace(/^id:/, "")
      : parsed.kind === "vendor"
        ? decodeURIComponent(parsed.id.replace(/^stem:/, ""))
        : parsed.id);
  const href = entityHref({ ref, label });
  if (!href) return null;
  return { ref, kind: parsed.kind, label, href };
}

export function currentMatchesHref(watch) {
  const normalized = normalizedWatch(watch?.lens || "money", watch?.filter || {});
  if (normalized.lens === "meetings" && normalized.filter.communityBoard) {
    return communityBoardPlaceHref(normalized.filter.communityBoard) || "/near-you/";
  }
  const entity = entityPivotForWatch(normalized);
  let scope = scopeFromWatch(normalized);
  if (entity) scope = scopeWithEntity(scope, entity.ref);
  const surface = normalized.lens === "entity" ? "money" : normalized.lens;
  if (surface === "district") {
    const council = normalized.filter.councilDistrict;
    return council ? `/near-you/?v=0&lens=district&council=${encodeURIComponent(council)}` : "/near-you/";
  }
  const facet = BROWSE_FACETS[surface];
  if (!facet) return followingUrlFromWatch(normalized, { frequency: watch?.frequency || watch?.freq });
  const hash = routeHashFromScope(normalizeScope(scope), { surface });
  return canonicalizeBrowseUrl(`/browse/${facet}/?${hash.split("?")[1] || ""}`);
}

/**
 * Public graph context for one watch. The object is also used by the personal
 * endpoint and watch-set renderer so all three surfaces share the same pivots.
 */
export function buildFollowingGraphContext(watch = {}, options = {}) {
  const normalized = normalizedWatch(watch.lens || "money", watch.filter || {});
  const frequency = cleanFrequency(options.frequency || watch.frequency || watch.freq);
  const filter = normalized.filter;
  const boardLabel = communityBoardLabel(filter.communityBoard);
  const entity = entityPivotForWatch(normalized);
  const institutionFollow = interpretStoredInstitutionFollow(normalized);
  return {
    schema: "cityscroll.following_graph_context.v1",
    ...normalized,
    filter,
    frequency,
    ruleSentence: composeWatchRuleSentence(normalized.lens, filter, { frequency }),
    scopeSummary: scopeSummary(normalized.lens, filter),
    currentMatchesHref: currentMatchesHref({ ...normalized, frequency }),
    entity,
    institutionFollow: institutionFollow.status === "not_institution" ? null : institutionFollow,
    topicLabel: LENS_LABELS[normalized.lens] || normalized.lens,
    placeLabel: boardLabel || filter.borough || filter.boro || filter.neighborhood || "Citywide",
    keywordLabel: Array.isArray(filter.keywords) && filter.keywords.length
      ? filter.keywords.join(" ")
      : (describeTextQuery(filter.text_query)?.summary || null),
    agencyLabel: filter.agency || null,
    districtLabel: filter.councilDistrict
      ? `City Council District ${filter.councilDistrict}`
      : filter.communityDistrict ? `Community District ${filter.communityDistrict}` : null,
    communityBoardLabel: boardLabel,
    followingHref: followingUrlFromWatch(normalized, { frequency }),
    backToEntity: !!options.backToEntity,
  };
}

function typedPivotAttributes(entity, relation = "watch_target") {
  if (!entity) return {};
  return {
    "data-entity-ref": entity.ref,
    "data-subject-ref": entity.ref,
    "data-pivot-kind": entity.kind,
    "data-pivot-relation": relation,
  };
}

function graphLink({ href, label, className, entity, relation } = {}) {
  return constellationLink({
    href,
    label,
    className,
    attributes: typedPivotAttributes(entity, relation),
    escape: esc,
  });
}

function quoteTerm(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  return `'${text.replace(/'/g, "’")}'`;
}

function placeName(filter = {}) {
  const f = filter && typeof filter === "object" ? filter : {};
  if (f.communityDistrict) return `Community District ${f.communityDistrict}`;
  if (f.councilDistrict) return `City Council District ${f.councilDistrict}`;
  return f.borough || f.boro || f.neighborhood || "citywide";
}

function placeClause(filter = {}) {
  const name = placeName(filter);
  return name === "citywide" ? "citywide" : `in ${name}`;
}

/**
 * Plain-language place-role clause (PS-03): "hearings HAPPENING IN Council District 33",
 * "zoning ABOUT Community District 1", "rules AFFECTING City Council District 33". Shares
 * PLACE_ROLE_VERB with the email/digest label (worker/src/lib/confirm_email.mjs) so a saved
 * watch reads the same way everywhere it's rendered.
 */
function placeRoleClause(role, filter) {
  const verb = PLACE_ROLE_VERB[role];
  if (!verb) return null;
  const name = placeName(filter);
  if (verb === "about") return name === "citywide" ? "about the whole city" : `about ${name}`;
  // Only "happening" takes a preposition ("happening in X"); "affecting" takes its object
  // directly ("affecting X", never "affecting in X").
  if (verb === "happening") return name === "citywide" ? "happening citywide" : `happening in ${name}`;
  return name === "citywide" ? `${verb} citywide` : `${verb} ${name}`;
}

function refinementClauses(f) {
  const filter = f && typeof f === "object" ? f : {};
  const clauses = [];
  const described = describeTextQuery(filter.text_query);
  if (described?.summary) {
    clauses.push(described.summary);
  } else {
    const keywords = Array.isArray(filter.keywords) ? filter.keywords.filter(Boolean) : [];
    if (keywords.length) {
      clauses.push(`mentioning ${keywords.map((keyword) => quoteTerm(keyword)).join(" and ")}`);
    }
  }
  if (filter.agency) clauses.push(`from ${filter.agency}`);
  if (filter.name) clauses.push(`named ${filter.name}`);
  if (filter.noticeType === "award") clauses.push("for awards");
  else if (filter.noticeType === "solicitation") clauses.push("for open solicitations");
  if (filter.noticeType && !["award", "solicitation"].includes(filter.noticeType)) {
    clauses.push(`for ${filter.noticeType}`);
  }
  if (filter.dateWindow || filter.when) {
    clauses.push(`within ${String(filter.dateWindow || filter.when).replace(/_/g, " ")}`);
  }
  if (filter.stage || filter.process) {
    clauses.push(`in ${filter.stage || filter.process}`);
  }
  const leadTime = validateMinRemainingDays(filter.minRemainingDays);
  if (leadTime.ok && leadTime.present) {
    clauses.push(`with at least ${leadTime.value} days left`);
  }
  return clauses;
}

function watchIdentityRows(context) {
  const institution = context.institutionFollow;
  const rows = [
    ["Topic", context.topicLabel, null],
    ["Institution", institution?.canonical_name || null, null],
    ["Kind", institution?.kind_label || null, null],
    ["Record scope", institution?.record_scope || null, null],
    ["Place", context.placeLabel, null],
    ["Community Board", context.communityBoardLabel, null],
    ["Keyword", context.keywordLabel, null],
    ["Agency", institution ? null : context.agencyLabel, null],
    ["Geography", context.districtLabel, null],
  ].filter(([, value]) => value);
  if (context.entity) {
    rows.push(["Entity", graphLink({
      href: context.entity.href,
      label: context.entity.label,
      className: "following-entity-link",
      entity: context.entity,
    }), true]);
  }
  return rows.map(([label, value, html]) => `<div class="following-identity-row"><dt>${esc(label)}</dt><dd>${html ? value : esc(value)}</dd></div>`).join("");
}

export function followingWatchScopeLinksHtml(context, { entityClass = "following-watch-entity" } = {}) {
  const scopeLinks = context.scopeSummary.map((item) => (
    `<li>${constellationLink({
      href: context.currentMatchesHref,
      label: item.label,
      className: "following-watch-scope-link",
      attributes: { "data-following-scope-link": item.axis },
      escape: esc,
    })}</li>`
  )).join("");
  const entityLink = context.entity
    ? `<li>${graphLink({
      href: context.entity.href,
      label: context.entity.label,
      className: entityClass,
      entity: context.entity,
    })}</li>`
    : "";
  return `<ul class="following-watch-scope-links" aria-label="Alert links">${scopeLinks}${entityLink}</ul>`;
}

export function followingWatchIdentityHtml(context, {
  heading = "Alert identity",
  headingTag = "h2",
  includeActions = true,
  backToEntity = context.backToEntity,
  className = "",
} = {}) {
  if (!context) return "";
  const cadenceLabel = followingCadenceLabel(context.frequency);
  const entityAction = context.entity
    ? graphLink({
      href: context.entity.href,
      label: `${backToEntity ? "Back to" : "Open"} ${context.entity.label}`,
      className: "following-entity-action",
      entity: context.entity,
      relation: "watch_target",
    })
    : "";
  const actions = includeActions
    ? `<nav class="following-identity-actions" aria-label="Alert destinations">
      ${constellationLink({ href: context.currentMatchesHref, label: "See current matches", className: "following-current-matches", attributes: { "data-following-current-matches": "true" }, escape: esc })}
      ${entityAction}
    </nav>`
    : "";
  const institution = context.institutionFollow;
  const scope = institution?.record_scope
    ? `<p class="following-identity-scope" data-following-identity-scope>${escText(institution.record_scope)}</p>`
    : "";
  const correction = institution?.correction?.offer
    ? `<p class="following-identity-correction" data-institution-follow-correction role="status">${escText(institution.correction.offer)}${
      institution.correction.follow?.status === "ok"
        ? ` ${constellationLink({
          href: followingUrlFromWatch({
            lens: institution.correction.follow.lens,
            filter: institution.correction.follow.filter,
          }, { frequency: context.frequency }),
          label: `Start a new follow for ${institution.correction.follow.canonical_name}`,
          className: "following-identity-correction-link",
          escape: esc,
        })}`
        : ""
    }</p>`
    : "";
  return `<section class="following-watch-identity${className ? ` ${esc(className)}` : ""}" data-following-watch-identity${institution?.canonical_id ? ` data-institution-id="${esc(institution.canonical_id)}"` : ""}>
    <p class="following-kicker" data-i18n="following_watch_summary">Alert summary</p><${headingTag}>${esc(heading)}</${headingTag}>
    <p class="following-identity-rule" aria-live="polite" role="status" aria-atomic="true" data-following-identity-rule>${escText(context.ruleSentence)}</p>
    ${scope}
    ${correction}
    <p class="following-identity-cadence">Email frequency: <strong data-following-identity-cadence>${esc(cadenceLabel)}</strong></p>
    <details class="following-identity-details">
      <summary>Show technical details</summary>
      <dl class="following-identity-facts">${watchIdentityRows(context)}</dl>
    </details>
    <div class="following-identity-actions-wrap">${actions}</div>
  </section>`;
}

function scopeSummary(lens, filter) {
  const chips = [{ axis: "topic", label: LENS_LABELS[lens] || lens }];
  const values = [
    ["keywords", Array.isArray(filter.keywords) ? filter.keywords.join(" ") : (describeTextQuery(filter.text_query)?.summary || null)],
    ["agency", filter.agency],
    ["borough", filter.borough || filter.boro],
    ["neighborhood", filter.neighborhood],
    ["Community Board", communityBoardLabel(filter.communityBoard)],
    ["Community District", filter.communityDistrict],
    ["City Council District", filter.councilDistrict],
    ["record type", filter.noticeType],
    ["stage", filter.process || filter.stage],
    ["time", filter.dateWindow || filter.when],
    ["availability", filter.availability ? (availabilityPreset(filter.availability) === "evenings_weekends" ? "Evenings and weekends" : "Custom meeting availability") : null],
    ["name", filter.name],
    ["agency id", filter.agency_id],
    ["mandate", filter.mandate_id],
    ["provision", filter.provision_id],
    ["Council matter", filter.matter_ref],
    ["deliverable type", filter.deliverable_type],
    ["deadline window", typeof filter.windowDays === "number" ? `next ${filter.windowDays} days` : null],
    ["exam number", Array.isArray(filter.examNumber) ? filter.examNumber.join(", ") : filter.examNumber],
    ["subject ref", Array.isArray(filter.subject_refs_all) && filter.subject_refs_all.length ? filter.subject_refs_all.join(", ") : null],
  ];
  for (const [axis, label] of values) if (label) chips.push({ axis, label: String(label) });
  return chips;
}

/**
 * Live plain-English conjunction for the watch program (keyword ∩ agency ∩ place).
 * Pure: used by server HTML, client island updates, and unit tests.
 */
export function composeWatchRuleSentence(lens, filter = {}, options = {}) {
  const wanted = canonicalFollowingLens(lens);
  const topic = LENS_LABELS[wanted] || wanted;
  const f = filter && typeof filter === "object" ? filter : {};
  const clauses = refinementClauses(f);
  const location = placeClause(f);
  const locationClause = location === "citywide"
    ? "citywide"
    : location.startsWith("in ") ? location : `in ${location}`;
  const availabilityClause = wanted === "meetings" && filter.availability
    ? (availabilityPreset(filter.availability) === "evenings_weekends" ? " during evenings and weekends" : " during the selected weekly availability")
    : "";

  if (wanted === "meetings" && f.matter_ref) {
    const matterId = String(f.matter_ref).split(":").at(-1) || f.matter_ref;
    return `Notify me when New York City Council matter ${matterId} has a newly observed official action.`;
  }
  if (wanted === "meetings" && communityBoardLabel(f.communityBoard)) {
    const described = describeTextQuery(f.text_query);
    const refine = described?.summary ? ` ${described.summary}` : "";
    return `Notify me when meetings for ${communityBoardLabel(f.communityBoard)}${refine}${availabilityClause} are published.`;
  }
  if (wanted === "district") {
    const n = f.councilDistrict || "?";
    return `Notify me for City Council District ${n}, weekly digest.`;
  }
  if (wanted === "legal_code") {
    const citation = String(f.provision_id || "").replace(/^nyc-administrative-code:/, "§ ");
    return `Notify me when Administrative Code ${citation || "this provision"} is proposed, passed, or becomes effective.`;
  }
  if (wanted === "mandates" || wanted === "obligations") {
    const who = f.agency || f.agency_id || "this agency";
    if (f.mandate_id) return `Notify me when new filings mention mandate ${f.mandate_id}.`;
    const type = f.deliverable_type ? String(f.deliverable_type).replace(/_/g, " ") : null;
    if (type === "report") return `Notify me when ${who} report filings are published.`;
    if (type === "rulemaking") return `Notify me when ${who} rulemaking filings are published.`;
    if (type) return `Notify me when ${who} ${type} filings are published.`;
    return `Notify me when ${who} mandates are published.`;
  }
  if (wanted === "entity") {
    const projectRef = (Array.isArray(f.entity_refs_all) ? f.entity_refs_all : [])
      .map((ref) => String(ref || "").trim())
      .find((ref) => /^project:[A-Za-z0-9][A-Za-z0-9_-]{2,24}$/.test(ref));
    if (projectRef) {
      const project = f.name || projectRef.slice("project:".length);
      return `Notify me when civic processes connected to project ${project} change.`;
    }
    const institution = interpretStoredInstitutionFollow({ lens: "entity", filter: f });
    if (institution.status === "ok" || institution.status === "placeholder") {
      return institution.rule_sentence;
    }
    const kind = f.kind === "agency" ? "agency" : "vendor";
    const name = f.name || "this name";
    if (name === "an agency" || name === "a vendor") {
      return `Notify me when public records name ${name}.`;
    }
    return `Notify me when public records name the ${kind} ${name}.`;
  }
  if (wanted === "money" && f.procurement_id) {
    return "Notify me when this contract has a new public record.";
  }
  const subject = LENS_SUMMARY_SUBJECT[wanted] || `new ${topic.toLowerCase()}`;
  // Only render role-specific wording for a domain whose evaluation actually enforces the
  // predicate (PLACE_ROLE_SUPPORTED_DOMAINS) -- otherwise the sentence would claim a match
  // reason compileSub() never applied (see worker/src/lib/compile.mjs, meetings-only today).
  const placeRole = placeRoleSupportedForDomain(wanted) && PLACE_ROLES.includes(f.place_role)
    ? f.place_role
    : null;
  if (placeRole) {
    // A saved place role is the user's actual request ("hearings happening here" is not
    // the same ask as "rules affecting here") -- render it in plain language rather than
    // falling back to the undifferentiated "published in <place>" phrasing below.
    const bareSubject = subject.replace(/^new /, "");
    const roleClause = placeRoleClause(placeRole, f);
    const refine = clauses.length ? ` ${clauses.join(" ")}` : "";
    return `Notify me when ${bareSubject} ${roleClause}${refine} are published.`;
  }
  if (!clauses.length) {
    return `Notify me when ${subject}${availabilityClause} are published ${locationClause}.`;
  }
  return `Notify me when ${subject} ${clauses.join(" ")}${availabilityClause} are published ${locationClause}.`;
}

/** True when the filter has no geography pin (citywide / unscoped place). */
export function isCitywideWatchScope(filter = {}) {
  const f = filter && typeof filter === "object" ? filter : {};
  return !(f.borough || f.boro || f.councilDistrict || f.neighborhood || f.communityDistrict);
}

/**
 * Slim digItem-shaped preview card (title, meta, phase chip, next step, deep link).
 * Shares the awareness fields feedItems may attach without pulling the full digest renderer.
 */
export function followingPreviewItemHtml(item, options = {}) {
  const row = item || {};
  const mapped = migrateLegacyUrl(row.url || "/browse/");
  const href = mapped.target || row.url || "/browse/";
  const title = row.title || "Untitled record";
  const focused = !!options.focused;
  const summary = row.summary ? `<p class="following-dig-meta">${esc(row.summary)}</p>` : "";
  const phase = row.phase
    ? `<span class="following-dig-phase">${esc(row.phase)}</span>`
    : "";
  const next = row.nextStep
    ? `<p class="following-dig-next"><span class="following-dig-next-label">Next step:</span> ${esc(row.nextStep)}</p>`
    : "";
  const excerpt = row.excerpt
    ? `<p class="following-dig-excerpt" data-following-match-excerpt>${esc(row.excerpt)}</p>`
    : "";
  const chips = phase
    ? `<div class="following-dig-awareness" aria-label="Status">${phase}</div>`
    : "";
  const focusClass = focused ? " is-focus" : "";
  const focusAttr = focused ? ` data-preview-focus="true"` : "";
  return `<li class="following-digitem${focusClass}" data-preview-id="${esc(row.id)}"${focusAttr}>
    <div class="following-dig-title">${constellationLink({ href, label: title, className: "following-record-link", escape: esc })}</div>
    ${summary}
    ${excerpt}
    ${chips}
    ${next}
    <p class="following-dig-open">${constellationLink({ href, label: "Open on CityScroll", className: "following-record-open", escape: esc })}</p>
  </li>`;
}

export function buildFollowingViewModel(input = {}, templateRegistry = {}) {
  const scopeStatus = input.scopeStatus || input.handoff?.status || "ok";
  const unrecognized = scopeStatus === "unrecognized_scope";
  const watch = unrecognized
    ? { lens: "money", filter: {} }
    : normalizedWatch(input.lens || "money", input.filter || {});
  const requested = input.requested == null
    ? !!(input.lens || Object.keys(input.filter || {}).length || input.previewItems || input.noticeId || input.projectId)
    : !!input.requested;
  const handoff = input.handoff
    || (unrecognized
      ? followingPreviewHandoffFromScope({ lens: "not-a-lens" })
      : followingPreviewHandoffFromScope({
        ...watch,
        freq: input.frequency,
        matchCount: input.matchCount,
        noticeId: input.noticeId,
        projectId: input.projectId,
        originRoute: input.originRoute,
      }));
  const previewItems = unrecognized
    ? []
    : pinFollowingPreviewItems(Array.isArray(input.previewItems) ? input.previewItems : [], handoff);
  const matchCount = unrecognized ? null : cleanCount(input.matchCount);
  const registry = normalizeWatchTemplateRegistry(templateRegistry);
  const frequency = cleanFrequency(input.frequency);
  const ruleSentence = unrecognized ? "" : composeWatchRuleSentence(watch.lens, watch.filter, { frequency });
  const graphContext = unrecognized ? null : buildFollowingGraphContext({ ...watch, frequency });
  const publicWatch = unrecognized ? null : watch;
  return {
    schema: "cityscroll.following_view.v1",
    ...(publicWatch || { lens: null, filter: {} }),
    requested: unrecognized ? true : requested,
    onboarding: input.onboarding === true,
    frequency,
    matchCount: matchCount == null && requested && !unrecognized ? previewItems.length : matchCount,
    previewItems,
    previewError: unrecognized ? null : (input.previewError || null),
    previewStatus: unrecognized ? null : (input.previewStatus || null),
    previewContinuation: unrecognized ? null : (input.previewContinuation || null),
    previewSeq: input.previewSeq || null,
    availabilityCounts: unrecognized ? null : (input.availabilityCounts || null),
    excludedItems: unrecognized ? [] : (Array.isArray(input.excludedItems) ? input.excludedItems : []),
    editKey: input.editKey || null,
    scopeSummary: unrecognized ? [] : scopeSummary(watch.lens, watch.filter),
    ruleSentence,
    graphContext,
    templates: registry.templates,
    familySuggestions: rankWatchFamilySuggestions(input.suggestionQuery || ""),
    createStep: unrecognized || requested ? FOLLOWING_CREATE_STEP_PREVIEW : FOLLOWING_CREATE_STEP_CHOOSE,
    recentMatchCount: Number.isInteger(input.recentMatchCount) ? input.recentMatchCount : null,
    recentWindowDays: input.recentWindowDays === 30 ? 30 : null,
    followingUrl: unrecognized ? "/following/" : followingUrlFromWatch(watch, {
      frequency,
      matchCount,
      noticeId: handoff.focus?.kind === "notice" ? handoff.focus.id : null,
      projectId: handoff.focus?.kind === "project" ? handoff.focus.id : null,
      originRoute: handoff.originRoute,
    }),
    handoff,
    noticeId: handoff.focus?.kind === "notice" ? handoff.focus.id : null,
    projectId: handoff.focus?.kind === "project" ? handoff.focus.id : null,
    originRoute: handoff.originRoute,
    scopeStatus: unrecognized ? "unrecognized_scope" : (handoff.status || "ok"),
  };
}

function placeBorough(filter) {
  return filter.borough || filter.boro || "";
}

function withTopic(view, lens) {
  const nextFilter = { ...view.filter };
  // Land uses `boro`; other place-aware lenses use `borough`.
  if (lens === "land" && nextFilter.borough && !nextFilter.boro) {
    nextFilter.boro = nextFilter.borough;
  } else if (lens !== "land" && nextFilter.boro && !nextFilter.borough) {
    nextFilter.borough = nextFilter.boro;
  }
  if (lens === "land") delete nextFilter.borough;
  else delete nextFilter.boro;
  return followingUrlFromWatch({
    lens,
    filter: nextFilter,
    matchCount: view.requested ? view.matchCount : undefined,
  }, {
    frequency: view.frequency,
    matchCount: view.requested ? view.matchCount : undefined,
    draft: !view.requested,
    noticeId: view.noticeId,
    projectId: view.projectId,
    originRoute: view.originRoute,
  });
}

function communityBoardWatchHref(view) {
  return followingUrlFromWatch({
    lens: "meetings",
    filter: {},
  }, { frequency: view.frequency });
}

function withPlace(view, borough) {
  const nextFilter = { ...view.filter };
  if (!borough) {
    delete nextFilter.borough;
    delete nextFilter.boro;
  } else if (view.lens === "land") {
    nextFilter.boro = borough;
    delete nextFilter.borough;
  } else {
    nextFilter.borough = borough;
    delete nextFilter.boro;
  }
  return followingUrlFromWatch({
    lens: view.lens,
    filter: nextFilter,
    matchCount: view.requested ? view.matchCount : undefined,
  }, {
    frequency: view.frequency,
    matchCount: view.requested ? view.matchCount : undefined,
    draft: !view.requested,
    noticeId: view.noticeId,
    projectId: view.projectId,
    originRoute: view.originRoute,
  });
}

function scopeLinkChip(href, label, { active = false, axis = "", value = "" } = {}) {
  return filterChip({
    label,
    pressed: active,
    className: `following-scope-link${active ? " on" : ""}`,
    attributes: {
      "data-following-scope-axis": axis,
      ...(axis === "topic" && value === "meetings" ? { "data-i18n": "quiz_meetings" } : {}),
      "data-following-scope-value": value,
      "data-scope-edge": `following.${axis}.${value || "all"}`,
      "data-filter-href": href,
    },
    escape: esc,
  });
}

function topicChipsHtml(view, lenses) {
  return lenses.map((lens) => scopeLinkChip(
    withTopic(view, lens),
    LENS_LABELS[lens],
    { active: view.lens === lens, axis: "topic", value: lens },
  )).join("");
}

function sentenceOption(value, label, selected, extra = "") {
  return `<option value="${esc(value)}"${selected ? " selected" : ""}${extra}>${esc(label)}</option>`;
}

function recentMatchLineHtml(view) {
  if (view.recentWindowDays !== 30 || !Number.isInteger(view.recentMatchCount)) return "";
  const count = view.recentMatchCount;
  const noun = count === 1 ? "record" : "records";
  return `<p class="following-recent" data-following-recent-count="${count}">${count} ${noun} matched in the last 30 days. <a href="#following-preview-heading" data-following-see-matches data-i18n="following_see_matches">See them</a></p>`;
}

/** The subscribe sentence. Topic and place choices live in the sentence. */
function sentenceFormHtml(view) {
  const described = describeTextQuery(view.filter);
  const query = Array.isArray(view.filter.keywords) && view.filter.keywords.length
    ? view.filter.keywords.join(" ")
    : (described?.groups?.[0]?.[0]?.value || "");
  const borough = placeBorough(view.filter);
  const freq = view.frequency === "weekly" ? "weekly" : "daily";
  const topicOptions = [...PRIMARY_LENSES, ...MORE_LENSES].map((lens) => sentenceOption(
    lens,
    LENS_LABELS[lens],
    view.lens === lens,
    lens === "meetings" ? ` data-i18n="quiz_meetings"` : "",
  )).join("");
  const placeOptions = [
    sentenceOption("", "anywhere in the city", !borough),
    ...BOROUGHS.map((name) => sentenceOption(name, name, borough === name)),
  ].join("");
  return `<p class="following-sentence" data-following-sentence data-following-primary-start>
    <span data-i18n="following_email_me">Email me</span>
    <label class="following-sentence-choice">
      <span class="following-sentence-label" data-i18n="following_email_frequency">Email frequency</span>
      <select name="freq" data-following-sentence-freq data-following-primary-choice="cadence">${sentenceOption("daily", "daily", freq === "daily", ` data-i18n="following_sentence_daily"`)}${sentenceOption("weekly", "weekly", freq === "weekly", ` data-i18n="following_sentence_weekly"`)}</select>
    </label>
    <span data-i18n="following_sentence_when_new">when new</span>
    <label class="following-sentence-choice">
      <span class="following-sentence-label" data-i18n="following_sentence_topic_label">Topic</span>
      <select data-following-sentence-topic data-following-primary-choice="topic">${topicOptions}</select>
    </label>
    <label class="following-sentence-choice">
      <span class="following-sentence-label" data-i18n="following_sentence_place_label">Place</span>
      <select name="boro" data-following-sentence-place data-following-primary-choice="place">${placeOptions}</select>
    </label>
    <span data-i18n="following_sentence_mention">mention</span>
    <label class="following-sentence-choice">
      <span class="following-sentence-label" data-i18n="following_term_label">Word or phrase</span>
      <input name="q" value="${esc(query)}" placeholder="a word, optional" data-i18n-placeholder="following_sentence_word" data-following-refine="keywords" autocomplete="off">
    </label><span aria-hidden="true">.</span>
  </p>
  ${recentMatchLineHtml(view)}`;
}

/** Topic + place as shareable scope-link chips (not bare selects). */
function topicPlacePickersHtml(view) {
  const moreOpen = MORE_LENSES.includes(view.lens) ? " open" : "";
  const currentBorough = placeBorough(view.filter);
  const place = [
    scopeLinkChip(withPlace(view, ""), "Any place", {
      active: !currentBorough,
      axis: "place",
      value: "all",
    }),
    ...BOROUGHS.map((borough) => scopeLinkChip(withPlace(view, borough), borough, {
      active: currentBorough === borough,
      axis: "place",
      value: borough,
    })),
  ].join("");
  return `<div class="following-scope-pickers" data-following-primary-start>
    <section class="following-scope-block">
      <p class="following-scope-title" data-i18n="following_choose_topic">What do you want to follow?</p>
      <div class="following-scope-rail" role="group" aria-label="Topic">
        <p class="following-scope-rail-label">Topic</p>
        <div class="following-scope-links" data-following-topic-scope>
          <div class="following-scope-links" data-following-primary-choice="topic">${topicChipsHtml(view, PRIMARY_LENSES)}</div>
          <details class="following-more-topics"${moreOpen}>
            <summary>More topics</summary>
            <div class="following-scope-links" data-following-more-topics>${topicChipsHtml(view, MORE_LENSES)}</div>
          </details>
        </div>
      </div>
    </section>
    <section class="following-scope-block">
      <p class="following-scope-title">Where?</p>
      <div class="following-scope-rail" role="group" aria-label="Place">
        <p class="following-scope-rail-label">Any place / borough</p>
        <div class="following-scope-links" data-following-place-scope data-following-primary-choice="place">${place}</div>
      </div>
    </section>
  </div>`;
}

function ruleLineHtml(view) {
  if (!view.requested) return "";
  return `<div class="following-rule" data-following-rule-panel>
    <p class="following-rule-line" aria-live="polite" role="status" aria-atomic="true" data-following-rule-line>${escText(view.ruleSentence)}</p>
  </div>`;
}

function scopeHtml(view) {
  if (!view.requested || view.scopeStatus === "unrecognized_scope") return "";
  const chips = view.scopeSummary.map((chip) => (
    `<li class="qchip following-scope-chip" data-scope-axis="${esc(chip.axis)}">${esc(chip.label)}</li>`
  )).join("");
  const count = view.matchCount;
  const countLine = count == null
    ? ""
    : `<p class="following-scope-count" data-scope-count="${esc(String(count))}">${esc(String(count))} matching records</p>`;
  return `<section class="following-scope" data-following-scope-panel aria-labelledby="following-scope-heading">
    <h2 id="following-scope-heading" data-i18n="following_watch_criteria">Alert criteria</h2>
    <ul class="following-scope-chips" aria-label="Alert criteria">${chips}</ul>
    ${countLine}
  </section>`;
}

function previewFocusHtml(view) {
  const href = followingFocusHref(view.handoff);
  if (!href || view.scopeStatus === "unrecognized_scope") return "";
  const focus = view.handoff?.focus;
  const kind = focus?.kind || "record";
  const label = kind === "notice"
    ? "Open the record you were reading"
    : kind === "project"
      ? "Open the zoning search you started from"
      : "Back to the page you started from";
  const origin = view.originRoute && view.originRoute !== href
    ? `<p class="following-handoff-origin">${constellationLink({
      href: view.originRoute,
      label: "Back to your search",
      className: "following-handoff-origin-link",
      escape: esc,
    })}</p>`
    : "";
  return `<aside class="following-preview-focus" data-following-preview-focus data-focus-kind="${esc(kind)}"${focus?.id ? ` data-focus-id="${esc(focus.id)}"` : ""}>
    <p>Started from this record.</p>
    <p>${constellationLink({ href, label, className: "following-handoff-focus-link", escape: esc })}</p>
    ${origin}
  </aside>`;
}

function excludedResultsHtml(view) {
  const rows = Array.isArray(view.excludedItems) ? view.excludedItems : [];
  if (!rows.length) return "";
  const items = rows.map((item) => {
    const passage = item.excerpt
      ? `<p class="following-excluded-passage">${esc(item.excerpt)}</p>`
      : "";
    return `<li class="following-excluded-item" data-excluded-id="${esc(item.id || "")}">
      <div class="following-dig-title">${constellationLink({
        href: item.url || `/notices/${encodeURIComponent(item.id || "")}`,
        label: item.title || item.id || "Record",
        className: "following-record-link",
        escape: esc,
      })}</div>
      <p class="following-excluded-why" data-i18n="following_excluded_why">Left out because this passage matched the exclusion</p>
      ${passage}
    </li>`;
  }).join("");
  return `<details class="following-excluded" data-following-excluded>
    <summary data-i18n-aria="following_excluded_results" aria-label="Left-out records"><span data-i18n="following_excluded_results">Left-out records</span></summary>
    <p class="following-excluded-note">These records stay out of email. They are shown so you can tighten the exclusion before saving.</p>
    <ol class="following-excluded-list">${items}</ol>
  </details>`;
}

export function previewHtml(view) {
  if (!view.requested) return "";
  if (view.scopeStatus === "unrecognized_scope") {
    return `<section class="following-preview" data-following-preview-panel data-following-handoff-status="unrecognized_scope" aria-labelledby="following-preview-heading">
    <p class="following-kicker">Preview</p><h2 id="following-preview-heading">This alert link is not recognized</h2>
    <p class="following-note" role="status" data-following-handoff-status="unrecognized_scope">This alert link is not recognized. Nothing was saved. Start from a search or a record.</p>
  </section>`;
  }
  const status = view.previewStatus || (view.previewError ? "unavailable" : "complete");
  const seqAttr = view.previewSeq != null ? ` data-following-preview-seq="${esc(String(view.previewSeq))}"` : "";
  if (status === "unavailable") {
    return `<section class="following-preview" data-following-preview-panel data-following-preview-status="unavailable"${seqAttr} aria-labelledby="following-preview-heading">
    <p class="following-kicker">Preview</p><h2 id="following-preview-heading">Preview not ready</h2>
    <p class="following-note" role="status">${esc(view.previewError || "The preview is not ready. Your wording is still here.")}</p>
    <p><button type="submit" form="following-preview-form" class="following-preview-retry" data-following-preview-retry data-i18n="following_preview_retry">Retry preview</button></p>
  </section>`;
  }
  const count = status === "incomplete"
    ? (view.matchCount ?? view.previewItems.length)
    : (view.matchCount ?? view.previewItems.length);
  const body = view.previewItems.length
    ? `<ol class="following-diglist">${view.previewItems.map((item) => followingPreviewItemHtml(item, {
      focused: previewItemMatchesFocus(item, view.handoff),
    })).join("")}</ol>`
    : (status === "incomplete"
      ? `<p class="following-note" role="status">This preview is not finished. More records may match.</p>`
      : `<p class="following-empty">No matches now — still follow for new.</p>`);
  const availabilityCounts = view.filter?.availability && view.availabilityCounts
    ? `<p class="following-availability-result" data-following-availability-result>${view.availabilityCounts.unknown_start || 0} meeting${view.availabilityCounts.unknown_start === 1 ? "" : "s"} without a start time excluded from this constrained result.</p>`
    : "";
  const coverage = status === "incomplete"
    ? `<p class="following-note" data-following-preview-incomplete="true">This preview is not finished. More records may match.</p>
      ${view.previewContinuation ? `<p><button type="submit" form="following-preview-form" name="preview_continue" value="${esc(JSON.stringify(view.previewContinuation))}" data-following-preview-continue data-i18n="following_preview_continue">Show more matches</button></p>` : ""}`
    : `<p>${view.previewItems.length < count ? `${view.previewItems.length} recent matches are shown.` : "Every current match is shown."}</p>`;
  const awardNote = view.filter?.noticeType === "award" || view.previewItems.some((item) => /award/i.test(item.phase || ""))
    ? `<p class="following-preview-vintage">These are published awards in the retained records, not currently open bids.</p>`
    : "";
  const partial = !view.previewError && view.handoff?.focus && !view.previewItems.some((item) => previewItemMatchesFocus(item, view.handoff))
    ? `<p class="following-note" data-following-preview-partial="true">The record you started from is not in the current matches. The saved alert still uses the criteria above.</p>`
    : "";
  return `<section class="following-preview" data-following-preview-panel data-following-preview-status="${esc(status)}" data-scope-count="${count}"${seqAttr} aria-labelledby="following-preview-heading">
    <p class="following-kicker">Preview</p><h2 id="following-preview-heading">${status === "incomplete" ? `${view.previewItems.length} matching records so far` : `${count} matching records`}</h2>
    ${coverage}
    ${awardNote}
    ${previewFocusHtml(view)}
    ${availabilityCounts}
    ${partial}
    ${body}
    ${excludedResultsHtml(view)}
  </section>`;
}

function cadenceCardsHtml(view, { name = "freq", form = "preview" } = {}) {
  const dailyOn = view.frequency !== "weekly";
  const weeklyOn = view.frequency === "weekly";
  return `<fieldset class="following-cadence" data-following-cadence>
    <legend data-i18n="following_email_frequency">Email frequency</legend>
    <div class="following-cadence-cards">
      <label class="following-cadence-card${dailyOn ? " is-selected" : ""}">
        <input type="radio" name="${esc(name)}" value="daily"${dailyOn ? " checked" : ""} data-following-freq="daily">
        <span class="following-cadence-title" data-i18n="freq_daily">Daily</span>
        <span class="following-cadence-copy">Daily when there are matches.</span>
      </label>
      <label class="following-cadence-card${weeklyOn ? " is-selected" : ""}">
        <input type="radio" name="${esc(name)}" value="weekly"${weeklyOn ? " checked" : ""} data-following-freq="weekly">
        <span class="following-cadence-title" data-i18n="freq_weekly">Weekly</span>
        <span class="following-cadence-copy">Weekly digest.</span>
      </label>
    </div>
  </fieldset>`;
}

function subscribeHtml(view) {
  if (view.scopeStatus === "unrecognized_scope") {
    return `<section class="following-subscribe" data-following-subscribe-panel data-following-handoff-status="unrecognized_scope">
    <p class="following-kicker">Delivery</p><h2>Create an alert</h2>
      <p>This alert link is not recognized, so there is nothing to save.</p>
    </section>`;
  }
  if (view.editKey) {
    return `<section class="following-subscribe" data-following-subscribe-panel aria-labelledby="following-subscribe-heading">
    <p class="following-kicker">Delivery</p><h2 id="following-subscribe-heading" data-i18n="following_save_changes">Save changes</h2>
    <form method="post" action="${API_BASE}/prefs" data-following-edit-form data-following-subscribe-form>
      <input type="hidden" name="action" value="update">
      <input type="hidden" name="key" value="${esc(view.editKey)}">
      <input type="hidden" name="lens" value="${esc(view.lens)}">
      <input type="hidden" name="filter" value="${esc(JSON.stringify(view.filter))}">
      <input type="hidden" name="freq" value="${esc(view.frequency)}" data-following-subscribe-freq>
      <button type="submit" data-following-subscribe-submit data-i18n="following_save_changes">Save changes</button>
      <a class="following-cancel-edit" href="/following/#your-following" data-following-cancel-edit data-i18n="following_cancel_edit">Cancel</a>
      <p id="following-delivery-help" class="following-note">Saving updates this alert. Cancel leaves it unchanged.</p>
      <p data-following-submit-status role="status" aria-live="polite"></p>
    </form>
  </section>`;
  }
  return `<section class="following-subscribe" data-following-subscribe-panel aria-labelledby="following-subscribe-heading">
    <h2 id="following-subscribe-heading" class="following-sentence-label" data-i18n="following_start_alert">Start alert</h2>
    <form method="post" action="${API_BASE}/subscribe" data-following-subscribe-form>
      <input type="hidden" name="lens" value="${esc(view.lens)}">
      <input type="hidden" name="filter" value="${esc(JSON.stringify(view.filter))}">
      <input type="hidden" name="freq" value="${esc(view.frequency)}" data-following-subscribe-freq>
      <input type="hidden" name="lang" value="en">
      <label><span data-i18n="email_label">Email address</span><input type="email" name="email" required autocomplete="email" inputmode="email" aria-describedby="following-delivery-help"></label>
      <button type="submit" data-following-subscribe-submit data-i18n="following_start_alert">Start alert</button>
      <p id="following-delivery-help" class="following-note" data-following-delivery-help data-i18n="following_stop_line">One click to stop, in every email.</p>
      <p data-following-submit-status role="status" aria-live="polite"></p>
    </form>
    <noscript><p class="following-note">Enable JavaScript to complete the signup security check.</p></noscript>
  </section>`;
}

function familySuggestionHtml(capability, index) {
  const href = followingUrlFromWatch({
    lens: capability.lens,
    filter: capability.filter,
  }, { frequency: "weekly" });
  return `<li class="following-suggestion" data-following-suggestion data-suggestion-kind="watch-family" data-watch-family-id="${esc(capability.id)}" data-suggestion-rank="${esc(String(index + 1))}">
    <div>
      <h3>${esc(capability.label)}</h3>
      <p>${esc(capability.description)}</p>
    </div>
    ${constellationLink({ href, label: "Preview and edit", className: "following-suggestion-link", escape: esc })}
  </li>`;
}

function familySuggestionsHtml(view) {
  if (view.requested) return "";
  const suggestions = Array.isArray(view.familySuggestions) ? view.familySuggestions : [];
  if (!suggestions.length) return "";
  const title = view.onboarding ? "Choose what to follow" : "Explore ways to follow CityScroll";
  const lead = view.onboarding
    ? "Pick a topic. We’ll show the sentence first. You can change it before you save."
    : "Not sure what to call it? Pick a start. You can change the sentence. Check the preview, then make an alert.";
  const open = view.onboarding ? " open" : "";
  return `<section class="following-suggestions" data-following-suggestions data-suggestion-kind="watch-family" aria-labelledby="following-suggestions-heading">
    <details class="following-secondary-entry" data-following-suggestions-disclosure${open}>
      <summary>Need a starting point?</summary>
      <p class="following-kicker">Suggestions</p>
      <h2 id="following-suggestions-heading">${esc(title)}</h2>
      <p>${esc(lead)}</p>
      <ol class="following-suggestion-list">${suggestions.map(familySuggestionHtml).join("")}</ol>
      <p class="following-suggestion-note" data-following-choice-boundary>Pick a suggestion to open its preview. It does not make an alert. Check the sentence, then submit your email.</p>
    </details>
  </section>`;
}

function templateHtml(template) {
  const attention = packAttentionCopy(template, { frequency: "weekly" });
  const matchCount = Number.isInteger(template.matchCount) ? template.matchCount : null;
  const countLine = matchCount == null
    ? ""
    : `<p class="following-pack-count" data-pack-match-count="${esc(String(matchCount))}">${esc(String(matchCount))} matching records</p>`;
  const sampleSubject = matchCount == null
    ? `<p class="following-pack-subject muted">Sample subject line: ${esc(attention.sampleSubject)}</p>`
    : "";
  const watches = template.watches.map((watch) => {
    const context = buildFollowingGraphContext(watch, { frequency: "weekly", backToEntity: true });
    return `<li class="following-pack-watch" data-following-pack-watch>
      ${followingWatchScopeLinksHtml(context, { entityClass: "following-pack-watch-entity" })}.
    </li>`;
  }).join("");
  const href = `/following/packs/${encodeURIComponent(template.id)}/`;
  const resultsHref = template.resultsHref || currentMatchesHref(template.watches[0]);
  return `<article class="following-pack" data-pack-id="${esc(template.id)}" data-suggestion-kind="pack">
    <h3>${esc(template.title)}</h3>
    <p class="following-pack-cost" data-pack-attention>${esc(attention.summary)}</p>
    ${countLine}
    ${sampleSubject}
    <ul class="following-pack-watch-list">${watches}</ul>
    ${resultsHref ? constellationLink({ href: resultsHref, label: "See matches", className: "following-pack-results-link", escape: esc }) : ""}
    ${constellationLink({ href, label: "Open this pack", className: "following-pack-link", escape: esc })}
  </article>`;
}

function controlsHtml(view) {
  if (view.scopeStatus === "unrecognized_scope") {
    return `<p class="following-note" role="status" data-following-handoff-status="unrecognized_scope">This alert link is not recognized. Choose a topic below or start from a search.</p>`;
  }
  const described = describeTextQuery(view.filter.text_query);
  const query = Array.isArray(view.filter.keywords) && view.filter.keywords.length
    ? view.filter.keywords.join(" ")
    : (described?.groups?.[0]?.[0]?.value || "");
  const exactMatter = Boolean(view.filter.matter_ref);
  const refinementsOpen = !exactMatter && (query || described || view.filter.agency || view.filter.councilDistrict || view.filter.communityBoard || view.lens === "meetings") ? " open" : "";
  const councilFieldHidden = view.lens !== "district" ? " hidden" : "";
  const boardFieldHidden = view.lens !== "meetings" ? " hidden" : "";
  const boardSelection = communityBoardSelectionFromRef(view.filter.communityBoard);
  const boardBoroughOptions = [
    `<option value="">Choose a borough</option>`,
    ...COMMUNITY_BOARD_PICKER_BOROUGHS.map((borough) => `<option value="${esc(borough)}"${boardSelection.borough === borough ? " selected" : ""}>${esc(borough)}</option>`),
  ].join("");
  const boardNumberOptions = [
    `<option value="">Choose a board</option>`,
    ...COMMUNITY_BOARD_PICKER_NUMBERS.map((number) => `<option value="${number}"${boardSelection.number === number ? " selected" : ""}>${number}</option>`),
  ].join("");
  const noticeField = view.noticeId ? `<input type="hidden" name="notice" value="${esc(view.noticeId)}">` : "";
  const projectField = view.projectId ? `<input type="hidden" name="project" value="${esc(view.projectId)}">` : "";
  const originField = view.originRoute ? `<input type="hidden" name="from" value="${esc(view.originRoute)}">` : "";
  return `<form id="following-preview-form" class="following-form following-sentence-form" method="get" action="${SITE_BASE}/following" data-following-preview-form>
    <input type="hidden" name="lens" value="${esc(view.lens || "money")}">
    <input type="hidden" name="filter" value="${esc(JSON.stringify(view.filter || {}))}">
    ${noticeField}${projectField}${originField}
    ${sentenceFormHtml(view)}
    ${exactMatter ? "" : `<details class="following-refinements"${refinementsOpen}>
      <summary data-i18n="following_refine">Narrow it down</summary>
      <div class="following-refinement-grid">
        <label>Agency<input name="agency" value="${esc(view.filter.agency || "")}" placeholder="Any agency" data-following-refine="agency"></label>
        <div data-following-council-field${councilFieldHidden}>
          <label>City Council District (1–51)<input name="council" value="${esc(view.filter.councilDistrict || "")}" inputmode="numeric" pattern="(?:[1-9]|[1-4][0-9]|5[01])" placeholder="1–51" aria-describedby="following-council-help" data-following-refine="council"></label>
          <p id="following-council-help">Not a Community Board. Boards are 1–18 in each borough. City Council Districts are 1–51 citywide. <a href="${esc(communityBoardWatchHref(view))}">Choose a Community Board alert</a>.</p>
        </div>
        <div data-following-community-board-field${boardFieldHidden}>
          <fieldset class="following-community-board-picker">
            <legend data-i18n="community_board_pick_label">Community Board</legend>
            <label><span data-i18n="borough_label">Borough</span><select name="boardBorough" data-following-refine="board-borough">${boardBoroughOptions}</select></label>
            <label><span data-i18n="following_board_number">Board number</span><select name="boardNumber" data-following-refine="board-number">${boardNumberOptions}</select></label>
          </fieldset>
          <p id="following-community-board-help">Choose a borough and board (1–18). We’ll email its meetings.</p>
        </div>
      </div>
      ${textQueryControlsHtml({ lens: view.lens, filter: view.filter })}
      ${moneyLeadTimeControlsHtml(view)}
    </details>`}
    ${meetingAvailabilityControlsHtml(view)}
    <p data-following-preview-status role="status" aria-live="polite"></p>
  </form>`;
}

function personalSectionHtml(view) {
  // Mid-create: collapse the (often empty) saved-watches region so it is not
  // dead weight above the criteria → matches → create flow. Client promotes
  // this section when a recognized session has one or more watches.
  const demoted = !!view.requested;
  const list = `<div data-personal-watch-list data-personal-state="unrecognized">${followingPersonalIslandHtml("unrecognized")}</div><p data-personal-status role="status" aria-live="polite"></p>`;
  if (demoted) {
    return `<section id="your-following" class="following-personal following-personal--demoted" data-following-panel="watches" data-following-personal-mode="demoted" aria-labelledby="following-personal-heading">
      <details class="following-personal-details">
        <summary><span class="following-kicker">Saved</span> <span id="following-personal-heading">Your alerts</span></summary>
        ${list}
      </details>
    </section>`;
  }
  return `<section id="your-following" class="following-personal" data-following-panel="watches" data-following-personal-mode="secondary" aria-labelledby="following-personal-heading">
    <p class="following-kicker">Saved</p><h2 id="following-personal-heading">Your alerts</h2>${list}
  </section>`;
}

function createSectionHtml(view) {
  return `<section id="create" class="following-create following-create--sentence" data-following-panel="create" data-following-journey="${esc(view.createStep || FOLLOWING_CREATE_STEP_CHOOSE)}" aria-labelledby="following-sentence-heading">
    <h1 id="following-sentence-heading" data-i18n="following_sentence_heading">Get an email when something changes.</h1>
    <div class="following-sentence-layout">
      ${controlsHtml(view)}
      ${subscribeHtml(view)}
    </div>
    ${renderGuideHelpLink("following")}
  </section>`;
}

function surfaceTabsHtml() {
  // Client promotes “Your watches” when a recognized session has saved watches.
  return `<nav class="following-surface-tabs" data-following-tabs hidden role="tablist" aria-label="Following sections">
    <button type="button" class="following-surface-tab" role="tab" id="following-tab-watches" data-following-tab="watches" aria-controls="your-following" aria-selected="false">Your alerts</button>
    <button type="button" class="following-surface-tab" role="tab" id="following-tab-create" data-following-tab="create" aria-controls="create" aria-selected="true">Create an alert</button>
    <button type="button" class="following-surface-tab" role="tab" id="following-tab-packs" data-following-tab="packs" aria-controls="packs" aria-selected="false">Alerts</button>
  </nav>`;
}

export function renderFollowingBody(view, options = {}) {
  const create = createSectionHtml(view);
  // Handoff landing: scope chips + count + rule line before email (workspace order).
  // Panel workspace attribute supports the multi-watch surface tabs from main.
  const identity = view.requested && view.graphContext ? followingWatchIdentityHtml(view.graphContext) : "";
  const matterSummary = view.filter?.matter_ref ? councilMatterWatchSummaryHtml(view) : "";
  const workspace = `<div class="following-workspace" data-following-workspace data-following-panel-workspace>${identity}${matterSummary}${scopeHtml(view)}${previewHtml(view)}</div>`;
  const personal = personalSectionHtml(view);
  const packs = `<section id="packs" class="following-packs" data-following-panel="packs" aria-labelledby="following-packs-heading"><h2 id="following-packs-heading">Alerts</h2><details class="following-secondary-entry" data-following-packs-disclosure><summary>Browse alerts</summary><p class="following-pack-lead" data-following-choice-boundary>These packs are one type of suggestion. Each alert is made only after you check and submit.</p><div>${view.templates.map(templateHtml).join("")}</div></details></section>`;
  // Create flow leads for first-time / empty sessions; client reorders when
  // a recognized multi-watch account loads.
  return `<main id="main" data-following-root data-personal-url="${API_BASE}/following/personal"
    data-following-layout="${view.requested ? "create-first" : "browse"}"
    data-following-journey="${view.requested ? FOLLOWING_CREATE_STEP_PREVIEW : FOLLOWING_CREATE_STEP_CHOOSE}"
    data-msg-duplicate="You already follow these filters. Manage the saved alert instead of making a copy."
    data-msg-preview-loading="Updating the preview…"
    data-msg-preview-ready="Preview updated."
    data-msg-preview-error="The quick preview is not ready. Submit again to open the full preview."
    data-msg-submit-loading="Subscribing…"
    data-msg-submit-ready="You're subscribed — we'll email you. Manage or unsubscribe anytime."
    data-msg-submit-error="We could not create the alert. The selected institution and your edits are still here. Try again."
    data-msg-submit-retry="Try creating this alert again"
    data-msg-personal-saving="Saving…"
    data-msg-personal-saved="Saved."
    data-msg-personal-error="Could not save that change. Try again."
    data-msg-personal-load-error="Could not load saved alerts. Try again."
    data-msg-personal-retry="Try again"
    data-following-lens="${esc(view.lens || "")}"
    data-following-filter="${esc(JSON.stringify(view.filter || {}))}"
    data-following-sentence-form="true"
    data-following-scope-status="${esc(view.scopeStatus || "ok")}"
    ${view.noticeId ? `data-following-focus-kind="notice" data-following-focus-id="${esc(view.noticeId)}"` : view.projectId ? `data-following-focus-kind="project" data-following-focus-id="${esc(view.projectId)}"` : ""}
    ${view.originRoute ? `data-following-origin="${esc(view.originRoute)}"` : ""}>
    ${(() => {
      const originLink = externalOriginReturnLink(view.originRoute, options);
      return originLink
        ? `<section class="following-hero following-hero--sentence"><p class="following-return"><a href="${esc(originLink.href)}" data-following-return-origin>${esc(originLink.label)}</a></p></section>`
        : "";
    })()}
    ${create}
    ${workspace}
    ${personal}
    ${familySuggestionsHtml(view)}
    ${packs}
    ${surfaceTabsHtml()}
  </main>`;
}

export function renderFollowingDocument(view, options = {}) {
  const assetPrefix = options.assetPrefix || "/";
  const prefix = assetPrefix.endsWith("/") ? assetPrefix : `${assetPrefix}/`;
  const siteBase = String(options.siteBase || "").replace(/\/$/, "");
  // Only the static builder requests a substitution token. Runtime callers can
  // supply their deployed revision; local rendering uses the revalidated URL.
  const i18nVersion = options.i18nAssetVersion ? `?v=${encodeURIComponent(options.i18nAssetVersion)}` : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Following · CityScroll</title><meta name="description" content="Preview, create, and manage CityScroll alerts and City Council District updates.">
<link rel="canonical" href="https://cityscroll.org/following/">${renderCivicDocumentAssets(assetPrefix)}
<script src="${esc(prefix)}i18n.js${i18nVersion}"></script></head>
<body><a class="skip" href="#main">Skip to content</a>
${renderCivicDocumentMast({ current: "following", siteBase, surfaceClass: "following-mast" })}
${renderFollowingBody(view, options)}
<footer class="following-footer">Check each item at its source. <a href="/guide/">Guide</a> · ${renderAskWithAiLink()}.${renderDocumentLanguage({ languages: ALL_DOCUMENT_LANGUAGES })}</footer>
<script type="module" src="${esc(prefix)}analytics.js?v=1.4.0"></script>
<script type="module" src="/wincitywork/assets/application-runtime/chunks/following-PTVQFSS7.mjs"></script></body></html>`.replace(/[ \t]+$/gm, "");
}
