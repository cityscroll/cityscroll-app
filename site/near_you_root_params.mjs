/**
 * Query parameters the legacy Near You document on `/` reads as functional
 * deep links. Names come from the `#map` scope parser used by
 * `scopeFromNearYouUrl`, the geography navigation state, the area-directory
 * filter, and the Near You language read.
 *
 * When a root URL carries at least one recognized parameter, Pages forwards to
 * `/near-you/` with the query preserved; tracking and unrecognized parameters
 * do not trigger a redirect.
 */
export const NEAR_YOU_ROOT_DEEP_LINK_PARAMS = Object.freeze([
  "action",
  "actionBasis",
  "agency",
  "area_q",
  "asset",
  "attendance",
  "basis",
  "boro",
  "category",
  "cd",
  "closing",
  "compare",
  "council",
  "drawer",
  "eligibility",
  "experience",
  "facet",
  "family",
  "fee",
  "focus",
  "format",
  "future",
  "geo",
  "group",
  "id",
  "interest",
  "kind",
  "lang",
  "lens",
  "level",
  "lookupType",
  "m",
  "max",
  "method",
  "min",
  "mode",
  "months",
  "name",
  "nearMe",
  "neighborhood",
  "noticeType",
  "parent",
  "placeRole",
  "price",
  "procedure",
  "process",
  "q",
  "role",
  "route",
  "salary",
  "scope",
  "sort",
  "stage",
  "standard",
  "state",
  "status",
  "surface",
  "tab",
  "type",
  "view",
  "when",
  "window",
]);

const NEAR_YOU_ROOT_DEEP_LINK_PARAM_SET = new Set(NEAR_YOU_ROOT_DEEP_LINK_PARAMS);

/** True when a root query carries at least one recognized Near You parameter. */
export function nearYouRootSearchSelectsLegacy(search) {
  const query = String(search || "");
  const params = new URLSearchParams(query.startsWith("?") ? query.slice(1) : query);
  for (const key of params.keys()) {
    if (NEAR_YOU_ROOT_DEEP_LINK_PARAM_SET.has(key)) return true;
  }
  return false;
}
