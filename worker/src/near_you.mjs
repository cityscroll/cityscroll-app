import boundaries from "./data/district_boundaries.json" with { type: "json" };
import communityGeography from "../../site/data/community_board_geography_lookup.json" with { type: "json" };
import nta2020Layer from "./data/geography/layers/nta2020/26B.json" with { type: "json" };
import {
  isNearYouDeferredPath,
  isNearYouDocumentPath,
  scopeFromNearYouUrl,
} from "../../site/near_you_scope_runtime.mjs";
import { geographyNavigationUrlWithFilters } from "../../site/geography_navigation_state.mjs";
import { resolveGeographyEntryFromPlaceLabel } from "../../site/geography_navigation_entry.mjs";
import {
  buildNearYouViewModel,
  renderNearYouDeferredParts,
  renderNearYouDocument,
} from "../../site/near_you_view.mjs";
import { consultationMaterializationRecords } from "../../site/consultation_documents.mjs";
import { mergeConsultationActivity } from "../../site/consultation_place_time.mjs";
import { loadBroaderDistrictActivity, loadNearYouActivity, RouteReadModelUnavailable } from "./lib/route_read_model_kv.mjs";
import { activityFromBoardActivityLookup } from "../../site/community_board_activity.mjs";
import { boardBudgetRequestsViewFromLookup } from "../../site/community_board_budget_requests.mjs";

function activityWithConsultations(activity) {
  if (!activity) return activity;
  return mergeConsultationActivity(activity, consultationMaterializationRecords());
}

let boardActivityLookupPromise = null;

async function loadBoardActivityLookup() {
  if (!boardActivityLookupPromise) {
    boardActivityLookupPromise = import("../../site/data/community_board_activity_lookup.json", {
      with: { type: "json" },
    }).then((mod) => mod.default || mod).catch(() => null);
  }
  return boardActivityLookupPromise;
}

let boardBudgetRequestsLookupPromise = null;

async function loadBoardBudgetRequestsLookup() {
  if (!boardBudgetRequestsLookupPromise) {
    boardBudgetRequestsLookupPromise = import("../../site/data/community_board_budget_requests_lookup.json", {
      with: { type: "json" },
    }).then((mod) => mod.default || mod).catch(() => null);
  }
  return boardBudgetRequestsLookupPromise;
}

function coveringCommunityDistrictId(scope, broaderDistricts) {
  const selected = Array.isArray(scope?.place?.community_districts)
    ? scope.place.community_districts[0]
    : null;
  if (selected) return String(selected);
  const relation = Array.isArray(broaderDistricts?.relations) ? broaderDistricts.relations[0] : null;
  return relation?.id ? String(relation.id) : null;
}

function coveringBoardIdFromGeography(communityDistrictId, geography) {
  if (!communityDistrictId) return null;
  const edge = (geography?.public_edges || []).find((candidate) => candidate?.type === "covers"
    && candidate.to === `community-district:${communityDistrictId}`);
  const board = (geography?.nodes || []).find((candidate) => candidate?.id === edge?.from);
  return board?.properties?.body_id ? String(board.properties.body_id) : null;
}

function coveringBoardForOverview(scope, broaderDistricts, geography) {
  const communityDistrictId = coveringCommunityDistrictId(scope, broaderDistricts);
  return { communityDistrictId, boardId: coveringBoardIdFromGeography(communityDistrictId, geography) };
}

async function boardActivityOptionsForOverview(scope, broaderDistricts, geography) {
  // Overview-only enrichment: lensed result lists keep their prior shape.
  if (scope?.facets?.domains?.length) return {};
  const { boardId } = coveringBoardForOverview(scope, broaderDistricts, geography);
  if (!boardId) return { boardActivityState: "absent", boardActivity: null };
  try {
    const lookup = await loadBoardActivityLookup();
    if (!lookup) return { boardActivityState: "error", boardActivity: null };
    const activity = activityFromBoardActivityLookup(lookup, boardId);
    if (!activity || !activity.entries?.length) {
      return { boardActivityState: "absent", boardActivity: activity };
    }
    return { boardActivityState: "ready", boardActivity: activity };
  } catch {
    return { boardActivityState: "error", boardActivity: null };
  }
}

/**
 * Overview-only budget-request enrichment over the same covering-board
 * relation. A failed lookup read is an error state the section omits; it never
 * becomes a resident-facing "no requests".
 */
async function boardBudgetRequestsOptionsForOverview(scope, broaderDistricts, geography) {
  if (scope?.facets?.domains?.length) return {};
  const { boardId } = coveringBoardForOverview(scope, broaderDistricts, geography);
  if (!boardId) return { boardBudgetRequestsState: "absent", boardBudgetRequests: null };
  try {
    const lookup = await loadBoardBudgetRequestsLookup();
    if (!lookup) return { boardBudgetRequestsState: "error", boardBudgetRequests: null };
    const view = boardBudgetRequestsViewFromLookup(lookup, boardId);
    if (!view || view.state !== "available" || !view.request_count) {
      return { boardBudgetRequestsState: "absent", boardBudgetRequests: view };
    }
    return { boardBudgetRequestsState: "ready", boardBudgetRequests: view };
  } catch {
    return { boardBudgetRequestsState: "error", boardBudgetRequests: null };
  }
}

function labelIndexFromLayerDoc(layerDoc) {
  const index = Object.create(null);
  for (const feature of layerDoc?.features || []) {
    if (!feature?.label) continue;
    if (feature.key) index[feature.key] = feature.label;
    if (feature.type && feature.id) {
      index[`${feature.type}:${feature.id}`] = feature.label;
      index[String(feature.id)] = feature.label;
    }
  }
  return index;
}

const NAVIGATION_LAYER_DOC = nta2020Layer;
const NAVIGATION_LABEL_INDEX = labelIndexFromLayerDoc(NAVIGATION_LAYER_DOC);

function nearYouGeographyOwnerOptions(url) {
  return {
    geographySearch: url.search,
    navigationLayerDoc: NAVIGATION_LAYER_DOC,
    navigationLayerType: "nta2020",
    geographyLabelIndex: NAVIGATION_LABEL_INDEX,
  };
}

const SITE_BASE = "https://cityscroll.org";
const CANONICAL_BASE = `${SITE_BASE}/near-you`;
const LEGACY_DOCUMENT_HOSTS = new Set(["api.cityscroll.org", "api.crol-list.org"]);

function responseHeaders() {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=300, s-maxage=900, stale-while-revalidate=86400",
    // Basemap tiles are contextual decoration for the progressive Near You map.
    // Local boundary layers and controls remain usable when cartocdn is blocked.
    // connect-src must allow https://api.cityscroll.org: first-party analytics
    // (/events) and RUM (/performance-events) post there from the page context.
    // Cloudflare Web Analytics (cookieless aggregate traffic + Core Web Vitals)
    // injects static.cloudflareinsights.com/beacon.min.js and posts to
    // cloudflareinsights.com; allow both so passive telemetry works without CSP errors.
    "Content-Security-Policy": "default-src 'self'; script-src 'self' https://cityscroll.org https://static.cloudflareinsights.com; worker-src 'self' blob:; style-src 'self' https://cityscroll.org https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: https://*.basemaps.cartocdn.com; connect-src 'self' https://cityscroll.org https://api.cityscroll.org https://*.basemaps.cartocdn.com https://cloudflareinsights.com; base-uri 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": SITE_BASE,
  };
}

function deferredResponseHeaders() {
  return {
    ...responseHeaders(),
    "Content-Type": "application/json; charset=utf-8",
  };
}

const DEFERRED_SCHEMA = "cityscroll.near_you_deferred.v1";
const DEFERRED_ERROR_SCHEMA = "cityscroll.near_you_deferred_error.v1";
const UNAVAILABLE_REASON = "near-you-read-model-unavailable";
export const READ_MODEL_VERSION_HEADER = "X-CityScroll-Read-Model-Version";

/**
 * Per-section health for the deferred envelope: the requested (primary) scope
 * and each special bucket, with the count the page shows (null when the
 * section could not be read or cannot be counted) and, for a failed section,
 * its typed cause token.
 */
function sectionEnvelope(sections, view) {
  return Object.fromEntries(Object.entries(sections || {}).map(([name, section]) => {
    const count = name === "primary" ? view.results.count : view.bags[name]?.count;
    return [name, {
      state: section.state,
      count: section.state === "ready" && Number.isFinite(count) ? count : null,
      ...(section.state === "ready" ? {} : { cause: section.cause }),
    }];
  }));
}

export async function handleNearYou(request, env = {}, ctx = {}) {
  const url = new URL(request.url);
  const deferred = isNearYouDeferredPath(url.pathname);
  if (!deferred && !isNearYouDocumentPath(url.pathname)) {
    return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain" } });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { "Content-Type": "text/plain", Allow: "GET, HEAD" },
    });
  }
  if (LEGACY_DOCUMENT_HOSTS.has(url.hostname)) {
    return Response.redirect(`${CANONICAL_BASE}${deferred ? "/deferred.json" : ""}${url.search}`, 301);
  }
  const edgeCache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(url.toString(), { method: "GET" });
  if (request.method === "GET" && edgeCache) {
    const cached = await edgeCache.match(cacheKey).catch(() => null);
    if (cached) return cached;
  }
  const scope = scopeFromNearYouUrl(url, { language: url.searchParams.get("lang") || "en" });
  // Response contract (documented envelope):
  // - The manifest is missing or invalid, or no section could be read: 503 with
  //   the error document or DEFERRED_ERROR_SCHEMA, static navigation and Retry.
  // - Every section loaded: 200 and DEFERRED_SCHEMA; edge-cacheable.
  // - Only special buckets failed: 200 and DEFERRED_SCHEMA with `partial: true`;
  //   each failed bucket is explicit in `sections` and its markup.
  // - The requested scope failed while other sections loaded: 503 and
  //   DEFERRED_ERROR_SCHEMA with `partial: true`, `sections`, and the loaded
  //   sections' markup, so a requested-results failure is never a success.
  // Partial and error responses are no-store and never edge-cached.
  let routeReadModel;
  try {
    routeReadModel = await loadNearYouActivity(env, scope);
  } catch (error) {
    if (!(error instanceof RouteReadModelUnavailable)) throw error;
    const recoveryHref = `${CANONICAL_BASE}${url.search}`;
    if (deferred) {
      return new Response(JSON.stringify({
        ok: false,
        schema: DEFERRED_ERROR_SCHEMA,
        reason: UNAVAILABLE_REASON,
        recovery_href: recoveryHref,
      }), {
        status: 503,
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    const view = buildNearYouViewModel(scope, null, boundaries, {
      canonicalBase: CANONICAL_BASE,
      siteBase: SITE_BASE,
      dataState: "error",
      geometryState: "ready",
      recoveryHref,
      communityGeography,
      ...nearYouGeographyOwnerOptions(url),
    });
    return new Response(request.method === "HEAD" ? null : renderNearYouDocument(view, {
      canonicalBase: CANONICAL_BASE,
      assetPrefix: `${SITE_BASE}/`,
      deferredDataHref: `${CANONICAL_BASE}/deferred.json${url.search}`,
    }), {
      status: 503,
      headers: { ...responseHeaders(), "Cache-Control": "no-store" },
    });
  }
  const requestedLoaded = routeReadModel.sections?.primary?.state !== "unavailable";
  const partial = routeReadModel.partial === true;
  if (requestedLoaded && scope.place.neighborhood && !scope.place.geographies?.length) {
    const layers = new Map();
    for (const definition of Object.values(routeReadModel.activity?.geography_items?.definitions || {})) {
      if (!layers.has(definition.type)) layers.set(definition.type, {type:definition.type, features:[]});
      layers.get(definition.type).features.push(definition);
    }
    const entry = resolveGeographyEntryFromPlaceLabel(scope.place.neighborhood, {layerData:[...layers.values()]});
    if (entry.ok && entry.selection) {
      const target = geographyNavigationUrlWithFilters({
        ...entry.selection, surface:"map", drawer:"open", lens:scope.facets.domains[0],
      }, {base:url.toString()});
      return new Response(null, {status:303, headers:{Location:target, "Cache-Control":"no-store"}});
    }
  }
  // Wider-district previews are optional enrichment: a load failure omits the
  // section and never interferes with the exact results below.
  let broaderDistricts = null;
  try {
    if (requestedLoaded) broaderDistricts = await loadBroaderDistrictActivity(
      env,
      scope.place.geographies?.[0] || null,
      scope.facets.domains[0] || "meetings",
    );
  } catch {
    broaderDistricts = null;
  }
  const loadedActivity = activityWithConsultations(routeReadModel.activity);
  const recoveryHref = `${CANONICAL_BASE}${url.search}`;
  const geographyForBoard = routeReadModel.communityGeography?.public_edges?.length
    ? routeReadModel.communityGeography
    : communityGeography;
  const boardActivityOptions = await boardActivityOptionsForOverview(
    scope,
    broaderDistricts,
    geographyForBoard,
  );
  const boardBudgetRequestsOptions = await boardBudgetRequestsOptionsForOverview(
    scope,
    broaderDistricts,
    geographyForBoard,
  );
  const view = buildNearYouViewModel(scope, requestedLoaded ? loadedActivity : null, boundaries, {
    canonicalBase: CANONICAL_BASE,
    siteBase: SITE_BASE,
    ...(requestedLoaded ? {} : { dataState: "error", geometryState: "ready", recoveryHref }),
    sections: routeReadModel.sections,
    sectionActivity: loadedActivity,
    broaderDistricts,
    communityGeography: geographyForBoard,
    ...boardActivityOptions,
    ...boardBudgetRequestsOptions,
    ...nearYouGeographyOwnerOptions(url),
  });
  const deferredParts = deferred ? renderNearYouDeferredParts(view) : null;
  const body = deferred
    ? JSON.stringify({
      ...(requestedLoaded
        ? { schema: DEFERRED_SCHEMA }
        : { ok: false, schema: DEFERRED_ERROR_SCHEMA, reason: UNAVAILABLE_REASON, recovery_href: recoveryHref }),
      href: `${CANONICAL_BASE}/deferred.json${url.search}`,
      ...(partial ? { partial: true } : {}),
      ...(routeReadModel.sections ? { sections: sectionEnvelope(routeReadModel.sections, view) } : {}),
      results_html: deferredParts.resultsHtml,
      bags_html: deferredParts.bagsHtml,
      // Always emit overview_html (including "") so soft overview→lens
      // transitions remove a stale .near-overview instead of leaving it.
      overview_html: deferredParts.overviewHtml || "",
    })
    : renderNearYouDocument(view, {
      canonicalBase: CANONICAL_BASE,
      assetPrefix: `${SITE_BASE}/`,
      deferredDataHref: `${CANONICAL_BASE}/deferred.json${url.search}`,
    });
  const headers = deferred ? deferredResponseHeaders() : responseHeaders();
  if (partial) headers["Cache-Control"] = "no-store";
  // The route read-model generation this response was rendered from, so a
  // served capture can prove every page it observed came from one generation.
  if (typeof routeReadModel.version === "string" && routeReadModel.version) {
    headers[READ_MODEL_VERSION_HEADER] = routeReadModel.version;
  }
  const response = new Response(request.method === "HEAD" ? null : body, {
    status: requestedLoaded ? 200 : 503,
    headers,
  });
  if (request.method === "GET" && edgeCache && !partial) {
    const pending = edgeCache.put(cacheKey, response.clone()).catch(() => {});
    if (typeof ctx.waitUntil === "function") ctx.waitUntil(pending);
    else await pending;
  }
  return response;
}
