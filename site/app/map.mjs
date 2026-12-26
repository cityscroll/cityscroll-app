/* Near-you map island: adopts server-rendered SVG, area links, counts, and lists.
   It never creates or clears the page root. Every interaction retains a link/form fallback. */

import {
  MAP_LENSES,
  defaultViewBox,
  panViewBox,
  zoomViewBox,
} from "../map_exploration.mjs";
import { resolveDistricts } from "../council_district_lookup.mjs";
import { nearYouUrlFromMapHash } from "../near_you_scope_runtime.mjs";
import {
  adoptNearYouDocumentScope,
  applyNearYouDeferredPayload,
  applyNearYouSectionRetry,
  beginNearYouDeferredGeneration,
  isNearYouDeferredGenerationCurrent,
  nearYouDeferredPayloadHasMarkup,
} from "../near_you_scope_adoption.mjs";
import { bindNearYouRecordInspection } from "../near_you_record_inspection.mjs";
import {
  bindDocumentRouteScroll,
  isDocumentHistoryTraversal,
  rememberDocumentRouteScroll,
  restoreDocumentRouteScroll,
  takeDocumentRouteScrollEntry,
} from "../document_route_scroll.mjs";
import { runtimeRumSemanticMilestones } from "../rum_static_record_instrumentation.mjs";
import {
  nearYouFrameReady,
  nearYouMapReady,
} from "../rum_maps_entities_async_instrumentation.mjs";
import {
  GEOGRAPHY_NAVIGATION_DRAWER_CLOSED,
  GEOGRAPHY_NAVIGATION_DRAWER_OPEN,
  GEOGRAPHY_NAVIGATION_SURFACE_MAP,
  GEOGRAPHY_NAVIGATION_SURFACE_RECORDS,
  bindGeographyNavigationPopState,
  parseGeographyNavigationState,
  geographyNavigationUrlWithFilters,
  writeGeographyNavigationHistory,
} from "../geography_navigation_state.mjs";
import {
  createGeographyNavigationMap,
  loadSimplifiedNavigationLayer,
  simplifiedLayerSiteUrl,
} from "../geography_navigation_map.mjs";
import { applyGeographyComparisonLoad } from "../geography_comparison_load.mjs";
import {
  GEOGRAPHY_SHELL_DIRECTORY_FILTER_PARAM,
  aliasesByNtaIdFromGazetteer,
  geographyShellAreasListHtml,
  geographyShellEntryRecoveryHtml,
  navigationDirectoryFromLayerDoc,
} from "../geography_navigation_shell.mjs";
import neighborhoodGazetteer from "../data/neighborhood_gazetteer.json" with { type: "json" };
import { GEOGRAPHY_NAVIGATION_LAYER_TYPES } from "../geography_navigation_capability.mjs";
import {
  GEOGRAPHY_ENTRY_ADOPTION_FAILURE,
  GEOGRAPHY_ENTRY_LOCATION_ASKED_KEY,
  GEOGRAPHY_ENTRY_RECOVERY,
  GEOGRAPHY_ENTRY_RECOVERY_ACTIONS,
  GEOGRAPHY_ENTRY_SOURCES,
  geographyEntryRecoveryActions,
  geographyEntryRecoveryResult,
  geographyEntrySelectionState,
  geographyPlaceAliasIndexFromGazetteer,
  geographyEntryUnavailableApiResult,
  resolveGeographyEntryFromGeolocation,
  resolveGeographyEntryFromGeolocationError,
  resolveGeographyEntryFromMapClick,
  resolveGeographyEntryFromPlaceLabel,
  shouldRequestGeographyEntryLocationOnLoad,
} from "../geography_navigation_entry.mjs";
import { resolveGeographyAddressEntry } from "../geography_address_entry.mjs";
import {
  buildSelectedGeographyOverlapViewModel,
  loadCrosswalkRowsForSelection,
  overlapEscapePolicy,
  rememberOverlapInvoker,
  renderSelectedGeographyOverlapDrawerHtml,
  restoreOverlapInvokerFocus,
} from "../geography_navigation_overlap_ui.mjs";
import { loadCivicGeographyLayer } from "../civic_geography.mjs";
import { migrateLegacyUrl } from "../route_migration.mjs";

const root = document.querySelector("[data-near-you-root]");

/**
 * Site root `/` presents the Near You shell. Non-map legacy hashes that used to
 * boot the SPA at `/` forward through the established migration table so Search,
 * Browse lenses, notices, and entity profiles stay reachable.
 */
function forwardLegacyRootHashIfNeeded() {
  const path = location.pathname.replace(/\/+$/, "") || "/";
  if (path !== "/" && path !== "/near-you") return false;
  const hash = location.hash || "";
  if (!hash || hash === "#" || /^#map(?:\?|$)/.test(hash)) return false;
  const mapped = migrateLegacyUrl(location.href);
  if (!mapped?.migrated || !mapped.target) return false;
  const next = new URL(mapped.target, location.origin);
  const current = `${location.pathname}${location.search}${location.hash}`;
  const target = `${next.pathname}${next.search}${next.hash}`;
  if (target === current) return false;
  location.replace(target);
  return true;
}
let geographyMapController = null;
let geographyMapInitialization = null;
let geographyMapGeneration = 0;
let documentAdoptionGeneration = 0;
let geographyLayerCache = new Map();
let geographyEntryLayerPromise = null;
let geographyRegistry = null;
let overlapPointBundle = null;
let overlapHighlightKey = null;
const NEAR_YOU_STRING_DATASETS = Object.freeze({
  all_boroughs: "translationAllBoroughs",
  borough_label: "translationBoroughLabel",
  context_strip_lbl: "translationContextStripLabel",
});

function installNearYouLocalization() {
  if (typeof globalThis.t !== "function") {
    globalThis.t = (key, values = {}) => {
      let value = root?.dataset[NEAR_YOU_STRING_DATASETS[key]] || key;
      for (const [name, replacement] of Object.entries(values)) {
        value = value.replaceAll(`{${name}}`, replacement);
      }
      return value;
    };
  }
  if (typeof globalThis.applyStrings !== "function") {
    // This page carries three strings of its own. Any other label, such as the
    // shared header's, keeps the words it was rendered with.
    const known = (key) => Object.hasOwn(NEAR_YOU_STRING_DATASETS, key);
    globalThis.applyStrings = () => {
      document.querySelectorAll("[data-i18n]").forEach((node) => {
        if (node.children.length === 0 && known(node.dataset.i18n)) node.textContent = globalThis.t(node.dataset.i18n);
      });
      document.querySelectorAll("[data-i18n-aria]").forEach((node) => {
        if (known(node.dataset.i18nAria)) node.setAttribute("aria-label", globalThis.t(node.dataset.i18nAria));
      });
    };
  }
}

installNearYouLocalization();

const wired = new WeakSet();
let currentViewBox = null;

function status(message) {
  const node = root?.querySelector("[data-map-status]");
  if (node) node.textContent = message;
}

function copy(name, values = {}) {
  let value = root?.dataset[name] || "";
  for (const [key, replacement] of Object.entries(values)) {
    value = value.replaceAll(`{${key}}`, replacement);
  }
  return value;
}

function linkedPair(id) {
  if (!root || !id) return [];
  return [
    ...root.querySelectorAll(`[data-map-id="${CSS.escape(id)}"], [data-map-label="${CSS.escape(id)}"], [data-map-area="${CSS.escape(id)}"]`),
  ];
}

function setLinked(id, on) {
  for (const node of linkedPair(id)) node.classList.toggle("is-linked", on);
}

async function fetchNearYouDocument(href) {
  const response = await fetch(href, { headers: { Accept: "text/html" } });
  if (!response.ok && response.status !== 503) throw new Error(`near-you-response-${response.status}`);
  const next = new DOMParser().parseFromString(await response.text(), "text/html");
  const incoming = next.querySelector("[data-near-you-root]");
  if (!incoming) throw new Error("near-you-document-root-missing");
  return { href: response.url || href, incoming, next };
}

function parseDeferredHtml(html) {
  const template = document.createElement("template");
  template.innerHTML = String(html || "").trim();
  return template.content.firstElementChild;
}

async function hydrateCurrentNearYouDeferred() {
  if (!root) return;
  const state = root.dataset.nearDeferredState;
  if (state === "loading" || state === "ready" || state === "partial") return;
  const href = root.dataset.nearDeferredHref;
  const hosts = [...root.querySelectorAll("[data-near-deferred]")];
  if (!href || !hosts.length) {
    root.dataset.nearDeferredState = "error";
    reportNearYouReadiness();
    return;
  }
  const generation = beginNearYouDeferredGeneration(root);
  root.dataset.nearDeferredState = "loading";
  const focusedDeferredPart = hosts.find((host) => host.contains(document.activeElement))?.dataset.nearDeferred;
  try {
    const response = await fetch(new URL(href, document.baseURI), {
      headers: { Accept: "application/json" },
    });
    if (!isNearYouDeferredGenerationCurrent(root, generation)) return;
    // A partial envelope carries the sections that loaded even when the
    // requested scope failed (503); anything else unsuccessful is a failure.
    const payload = await response.json().catch(() => null);
    if (!isNearYouDeferredGenerationCurrent(root, generation)) return;
    if (!response.ok && !nearYouDeferredPayloadHasMarkup(payload)) {
      throw new Error(`near-you-deferred-response-${response.status}`);
    }
    const applied = applyNearYouDeferredPayload(root, payload, {
      generation,
      parseHtml: parseDeferredHtml,
    });
    if (!applied.applied) return;
    wireMapAndList();
    wireSurfaceSwitch();
    if (focusedDeferredPart) {
      const focusTarget = focusedDeferredPart === "bags" ? "#near-bags-heading" : "#near-results-heading";
      root.querySelector(focusTarget)?.focus?.({ preventScroll: true });
    }
    reportNearYouReadiness();
  } catch {
    if (!isNearYouDeferredGenerationCurrent(root, generation)) return;
    const liveHosts = [...root.querySelectorAll("[data-near-deferred]")];
    for (const host of liveHosts) {
      // A host the document already rendered in full (citywide preview and
      // collection links) keeps its records and links, and gains the failure
      // status and Retry so a recovery stays visible on either surface.
      const complete = host.dataset.nearDeferredContent === "complete";
      const message = host.dataset.nearDeferred === "bags" && !complete
        ? copy("messageBagsUnavailable")
        : copy("messageDeferredUnavailable");
      const statusNode = document.createElement("p");
      statusNode.className = "near-deferred-status";
      statusNode.setAttribute("role", "status");
      statusNode.textContent = message;
      const recovery = document.createElement("a");
      recovery.className = "near-deferred-recovery";
      // Retry the URL that failed, not the static document's default recovery href.
      recovery.href = location.href || root.dataset.nearRecoveryHref || "/near-you/";
      recovery.dataset.nearRecovery = "retry";
      // Prefer Near You owned copy. Never leak a raw translation key when i18n is absent.
      let retryLabel = copy("messageRetry");
      if (!retryLabel && typeof globalThis.t === "function") {
        const translated = globalThis.t("buyer_history_retry");
        if (translated && translated !== "buyer_history_retry") retryLabel = translated;
      }
      recovery.textContent = retryLabel;
      if (complete) {
        host.append(statusNode, recovery);
        host.setAttribute("aria-busy", "false");
        host.dataset.nearDeferredState = "error";
        continue;
      }
      // Transient failure: Retry plus, for a selected place, the one explicit All NYC route.
      const allNycHref = host.dataset.nearDeferred === "results" ? root.dataset.nearAllNycHref : "";
      if (allNycHref) {
        const allNyc = document.createElement("a");
        allNyc.className = "near-deferred-recovery";
        allNyc.href = allNycHref;
        allNyc.dataset.nearRecovery = "all-nyc";
        allNyc.textContent = root.dataset.nearAllNycLabel || "";
        host.replaceChildren(statusNode, allNyc, recovery);
      } else {
        host.replaceChildren(statusNode, recovery);
      }
      host.setAttribute("aria-busy", "false");
      if (host.dataset.nearDeferred === "results") host.removeAttribute("data-results-count");
      host.dataset.nearDeferredState = "error";
    }
    root.dataset.nearDeferredState = "error";
    reportNearYouReadiness();
  }
}

/**
 * Retry the sections that failed, in place. Loaded sections, the selected
 * place, focus and scroll stay as they are; a newer place or scope (a later
 * generation) wins over this response. Without JavaScript the same control is
 * an ordinary link to the scoped page.
 */
async function retryFailedNearYouSections(event) {
  const trigger = event?.target?.closest?.("[data-near-recovery='retry']");
  const section = trigger?.closest?.("[data-near-section-state]");
  if (!trigger || !section || !root?.contains?.(section)) return;
  if (event.defaultPrevented || event.button > 0) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const href = root.dataset.nearDeferredHref;
  if (!href) return;
  event.preventDefault();
  const retried = section.dataset.bag || "primary";
  const generation = beginNearYouDeferredGeneration(root);
  trigger.setAttribute("aria-disabled", "true");
  try {
    const response = await fetch(new URL(href, document.baseURI), {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    const payload = await response.json().catch(() => null);
    if (!isNearYouDeferredGenerationCurrent(root, generation)) return;
    if (!nearYouDeferredPayloadHasMarkup(payload)) throw new Error(`near-you-deferred-response-${response.status}`);
    const applied = applyNearYouSectionRetry(root, payload, { generation, parseHtml: parseDeferredHtml });
    if (!applied.applied) {
      trigger.removeAttribute("aria-disabled");
      trigger.focus?.({ preventScroll: true });
      return;
    }
    wireMapAndList();
    wireSurfaceSwitch();
    const replacement = retried === "primary"
      ? root.querySelector("#near-results-heading")
      : root.querySelector(`[data-bag="${retried}"]`)?.firstElementChild;
    replacement?.focus?.({ preventScroll: true });
    reportNearYouReadiness();
  } catch {
    if (!isNearYouDeferredGenerationCurrent(root, generation)) return;
    trigger.removeAttribute("aria-disabled");
    trigger.focus?.({ preventScroll: true });
  }
}

async function adoptDocument(href, { replaceHistory = false, restoreHistory = false } = {}) {
  const generation = ++documentAdoptionGeneration;
  const prepared = await fetchNearYouDocument(href);
  const { incoming, next } = prepared;
  // Resolve optional synchronization dependencies before committing any page state.
  // Keep the last coherent view until the incoming document is ready to adopt.
  const placeContext = await import("./place-context.mjs");
  await geographyMapInitialization;
  if (generation !== documentAdoptionGeneration) return false;
  // The incoming document replaces the map host. Release its renderer before
  // replacing DOM, then initialize the new host instead of retaining an orphan.
  geographyMapGeneration += 1;
  geographyMapController?.destroy();
  geographyMapController = null;
  if (parseGeographyNavigationState(location.search).key !== parseGeographyNavigationState(new URL(href, location.href).search).key) {
    overlapPointBundle = null;
  }
  const currentMast = document.querySelector(".document-mast");
  const incomingMast = next.querySelector(".document-mast");
  if (currentMast && incomingMast) currentMast.replaceWith(document.importNode(incomingMast, true));
  adoptNearYouDocumentScope(root, incoming, {
    importNode: (node) => document.importNode(node, true),
  });
  const title = next.querySelector("title")?.textContent;
  if (title) document.title = title;
  const updateHistory = replaceHistory ? history.replaceState : history.pushState;
  if (!restoreHistory) updateHistory.call(history, { nearYou: true }, "", href);
  placeContext.sync();
  wireIsland();
  if (!restoreHistory) {
    const mapSurface = parseGeographyNavigationState(location.search).surface === GEOGRAPHY_NAVIGATION_SURFACE_MAP;
    const target = root.querySelector(mapSurface ? '.near-geo-workspace' : '#near-results-heading');
    target?.focus?.({ preventScroll: true });
    target?.scrollIntoView?.({ block: 'start' });
  }
  return true;
}
async function adoptMapHashRoute() {
  const hash = location.hash;
  const href = nearYouUrlFromMapHash(hash, { base: `${location.origin}/near-you/` });
  if (!href) return;
  const target = new URL(href, location.href);
  const targetRoute = `${target.pathname}${target.search}`;
  if (`${location.pathname}${location.search}` === targetRoute) {
    history.replaceState(history.state, "", targetRoute);
    return;
  }
  try {
    await adoptDocument(target.toString(), { replaceHistory: true });
  } catch {
    location.assign(target.toString());
  }
}

async function followWithinIsland(event, href) {
  if (!href || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  if (event.currentTarget?.dataset.geographyKey) {
    href = geographySelectionHref(parseGeographyNavigationState(new URL(href).search));
  }
  status(copy("messageUpdating"));
  try {
    await adoptDocument(href);
    status(copy("messageUpdated"));
  } catch {
    location.assign(href);
  }
}

function wireMapAndList() {
  const svg = root.querySelector("#nearMapSvg");
  if (!svg) return;
  svg.setAttribute("role", "group");
  currentViewBox = svg.getAttribute("viewBox") || defaultViewBox();
  for (const path of root.querySelectorAll("[data-map-id]")) {
    if (wired.has(path)) continue;
    wired.add(path);
    const id = path.dataset.mapId;
    const href = path.dataset.mapHref;
    path.setAttribute("role", "link");
    path.tabIndex = 0;
    path.addEventListener("mouseenter", () => setLinked(id, true));
    path.addEventListener("mouseleave", () => setLinked(id, false));
    path.addEventListener("focus", () => setLinked(id, true));
    path.addEventListener("blur", () => setLinked(id, false));
    path.addEventListener("click", (event) => followWithinIsland(event, href));
    path.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      followWithinIsland(event, href);
    });
  }
  for (const link of root.querySelectorAll("[data-map-area]")) {
    if (wired.has(link)) continue;
    wired.add(link);
    const id = link.dataset.mapArea;
    link.addEventListener("mouseenter", () => setLinked(id, true));
    link.addEventListener("mouseleave", () => setLinked(id, false));
    link.addEventListener("focus", () => setLinked(id, true));
    link.addEventListener("blur", () => setLinked(id, false));
    link.addEventListener("click", (event) => followWithinIsland(event, link.href));
  }
}

function wirePanZoom() {
  const svg = root.querySelector("#nearMapSvg");
  if (!svg) return;
  for (const button of root.querySelectorAll("[data-map-zoom],[data-map-pan]")) {
    if (wired.has(button)) continue;
    wired.add(button);
    button.addEventListener("click", () => {
      if (button.dataset.mapZoom === "in") currentViewBox = zoomViewBox(currentViewBox, 0.7);
      else if (button.dataset.mapZoom === "out") currentViewBox = zoomViewBox(currentViewBox, 1.35);
      else if (button.dataset.mapZoom === "reset") currentViewBox = defaultViewBox();
      else if (button.dataset.mapPan === "west") currentViewBox = panViewBox(currentViewBox, -0.18, 0);
      else if (button.dataset.mapPan === "east") currentViewBox = panViewBox(currentViewBox, 0.18, 0);
      else if (button.dataset.mapPan === "north") currentViewBox = panViewBox(currentViewBox, 0, -0.18);
      else if (button.dataset.mapPan === "south") currentViewBox = panViewBox(currentViewBox, 0, 0.18);
      svg.setAttribute("viewBox", currentViewBox);
    });
  }
}

function boroughFromCommunity(id) {
  return ({ M: "Manhattan", X: "Bronx", K: "Brooklyn", Q: "Queens", R: "Staten Island" })[String(id || "")[0]] || null;
}

function areaHref(container, id, baseHref) {
  if (!container || !id) return null;
  const link = container.querySelector(`[data-map-area="${CSS.escape(id)}"]`);
  const href = link?.getAttribute("href");
  return href ? new URL(href, baseHref).toString() : null;
}

async function locationTargetHref(preferred, fallback) {
  const direct = areaHref(root, preferred, location.href);
  if (direct) return direct;
  const boroughHref = areaHref(root, fallback, location.href);
  if (!boroughHref || !preferred) return boroughHref;
  const boroughDocument = await fetchNearYouDocument(boroughHref);
  return areaHref(boroughDocument.incoming, preferred, boroughDocument.href);
}

async function loadGeographyEntryLayers() {
  if (geographyEntryLayerPromise) return geographyEntryLayerPromise;
  geographyEntryLayerPromise = (async () => {
    const registry = await loadGeographyRegistry();
    const layers = [];
    for (const type of GEOGRAPHY_NAVIGATION_LAYER_TYPES) {
      const url = simplifiedLayerSiteUrl(type, registry, { siteRoot: "/" });
      if (!url) continue;
      const response = await fetch(url, { headers: { Accept: "application/json" } });
      if (!response.ok) continue;
      const doc = loadCivicGeographyLayer(await response.json());
      if (doc) layers.push(doc);
    }
    if (!layers.length) throw new Error("geography-entry-layers-unavailable");
    return layers;
  })().catch((error) => {
    geographyEntryLayerPromise = null;
    throw error;
  });
  return geographyEntryLayerPromise;
}

function geographyEntryStatusMessage(entry) {
  if (!entry) return copy("messageLocationUnmatched");
  if (entry.ok) {
    const label = entry.selected?.label || entry.selection?.id || "area";
    return copy("messageLocationMatched", { district: label });
  }
  const reason = entry.recovery?.reason;
  if (reason === "geolocation_unavailable") return copy("messageLocationUnavailable") || entry.recovery.message;
  if (reason === "geolocation_denied") return copy("messageLocationDenied") || entry.recovery.message;
  if (reason === "geolocation_timeout") return copy("messageLocationTimeout") || entry.recovery.message;
  if (reason === "outside_covered_land") return copy("messageLocationOutside") || entry.recovery.message;
  if (reason === "lookup_failure") return copy("messageLocationLookupFailed") || entry.recovery.message;
  if (
    reason === "no_result"
    || reason === "empty_query"
    || reason === "ambiguous_place_label"
    || reason === "ambiguous_address"
    || reason === "parcel_geography_unavailable"
  ) {
    return entry.recovery?.message || copy("messageLocationUnmatched");
  }
  return entry.recovery?.message || copy("messageLocationUnmatched");
}

/**
 * An entry action (typed search, location, map click) claims the document
 * adoption generation, so it supersedes an adoption still in flight and is
 * itself superseded by any later action or navigation. A superseded action
 * never changes the page or its status.
 */
function beginGeographyEntry() {
  clearGeographyEntryRecovery();
  return ++documentAdoptionGeneration;
}

function isGeographyEntryCurrent(generation) {
  return generation === documentAdoptionGeneration;
}

function clearGeographyEntryRecovery() {
  for (const node of root?.querySelectorAll("[data-near-entry-recovery]") || []) node.remove();
}

function focusGeographyEntryInput() {
  const input = root?.querySelector("#near-geo-search-input");
  if (!input) return;
  for (let disclosure = input.closest("details"); disclosure; disclosure = disclosure.parentElement?.closest("details")) {
    disclosure.open = true;
  }
  input.focus();
  input.select?.();
}

/** Status plus at most two working next steps beside the entry controls. */
function showGeographyEntryFailure(entry, { reason = entry?.recovery?.reason, message = null, retry = null } = {}) {
  status(message || geographyEntryStatusMessage(entry));
  clearGeographyEntryRecovery();
  const statusNode = root?.querySelector("[data-map-status]");
  if (!statusNode) return;
  const actions = geographyEntryRecoveryActions(reason, {
    canRetry: typeof retry === "function",
  });
  statusNode.insertAdjacentHTML("afterend", geographyShellEntryRecoveryHtml(actions));
  const group = statusNode.nextElementSibling;
  if (!group?.matches("[data-near-entry-recovery]")) return;
  for (const control of group.querySelectorAll("[data-near-entry-recovery-action]")) {
    const action = control.dataset.nearEntryRecoveryAction;
    // Browse all NYC records is an ordinary link; only the in-page steps bind.
    if (action === GEOGRAPHY_ENTRY_RECOVERY_ACTIONS.BROWSE_ALL) continue;
    control.addEventListener("click", () => {
      if (action === GEOGRAPHY_ENTRY_RECOVERY_ACTIONS.RETRY) {
        clearGeographyEntryRecovery();
        void retry();
      } else if (action === GEOGRAPHY_ENTRY_RECOVERY_ACTIONS.ENTER_ADDRESS) {
        focusGeographyEntryInput();
      }
    });
  }
}

function geographySelectionHref(state) {
  // The default local shell is also served at `/`, but query-bearing root
  // requests can fall through to the Pages topic document. Always move a
  // root selection onto the canonical Near You document before adopting it;
  // an existing /near-you/ route can continue preserving its current path.
  const rootPath = String(location.pathname || "").replace(/\/+$/, "") || "/";
  const base = new URL(location.href);
  if (rootPath === "/" || rootPath === "/index.html") base.pathname = "/near-you/";
  return geographyNavigationUrlWithFilters(state, {base: base.toString()});
}

async function adoptGeographyEntrySelection(entry, {
  ephemeralPoint = null,
  generation = documentAdoptionGeneration,
  retry = null,
} = {}) {
  if (!isGeographyEntryCurrent(generation)) return false;
  if (!entry?.ok || !entry.selection) {
    showGeographyEntryFailure(entry, { retry });
    return false;
  }
  // Keep the resident's chosen surface when resolving a place.
  const nextState = geographyEntrySelectionState(parseGeographyNavigationState(location.search), entry);
  const adoption = adoptDocument(geographySelectionHref(nextState));
  const adoptionGeneration = documentAdoptionGeneration;
  try {
    // False: a newer entry action or navigation owns the page now.
    if (!await adoption) return false;
  } catch {
    if (adoptionGeneration !== documentAdoptionGeneration) return false;
    // The prior page stays in place; retry adopts the same resolved place.
    const label = entry.selected?.label || entry.selection?.id || "area";
    showGeographyEntryFailure(entry, {
      reason: GEOGRAPHY_ENTRY_ADOPTION_FAILURE,
      message: copy("messageLocationUpdateFailed", { district: label }),
      retry: () => adoptGeographyEntrySelection(entry, { generation: beginGeographyEntry() }),
    });
    return false;
  }
  overlapPointBundle = entry.bundle
    ? {
      id: entry.source || "entry",
      label: entry.selected?.label || null,
      membership: Object.fromEntries(
        Object.entries(entry.bundle.by_type || {}).map(([type, matches]) => [
          type,
          Array.isArray(matches) && matches[0]
            ? {
              id: matches[0].id,
              label: matches[0].label,
              boundary_vintage: matches[0].boundary_vintage,
            }
            : null,
        ]),
      ),
    }
    : overlapPointBundle;
  if (geographyMapController) {
    geographyMapController.setSelectedKey(entry.selection.key);
    if (ephemeralPoint && typeof geographyMapController.setPointMarker === "function") {
      const lon = Number(ephemeralPoint.lon ?? ephemeralPoint[0]);
      const lat = Number(ephemeralPoint.lat ?? ephemeralPoint[1]);
      if (Number.isFinite(lon) && Number.isFinite(lat)) {
        geographyMapController.setPointMarker([lon, lat]);
      }
    }
    geographyMapController.fitSelection?.({ padding: 48, maxZoom: 13 });
  }
  status(geographyEntryStatusMessage(entry));
  await refreshOverlapDrawer({ pointBundle: overlapPointBundle });
  return true;
}

async function adoptCompatibilityDistrictSelection(coords) {
  const response = await fetch(new URL("../data/district_boundaries.json", import.meta.url));
  const layer = response.ok ? await response.json() : null;
  const found = resolveDistricts(coords.latitude, coords.longitude, layer);
  const preferred = root.dataset.level === "council_district"
    ? found.council_district
    : found.community_district;
  const fallback = boroughFromCommunity(found.community_district);
  const href = await locationTargetHref(preferred, fallback);
  if (!href) {
    status(copy("messageLocationOutside") || copy("messageLocationUnmatched"));
    return false;
  }
  const district = preferred || fallback;
  try {
    await adoptDocument(href);
    status(copy("messageLocationMatched", { district }));
    return true;
  } catch {
    status(copy("messageLocationUpdateFailed", { district }));
    return false;
  }
}

/** The browser's geolocation permission state, or null when it cannot say. */
async function geolocationPermissionState() {
  try {
    const result = await navigator.permissions?.query?.({ name: "geolocation" });
    return result?.state || null;
  } catch {
    return null;
  }
}

function rememberLocationAsked() {
  try {
    sessionStorage.setItem(GEOGRAPHY_ENTRY_LOCATION_ASKED_KEY, "1");
  } catch {
    // Without storage the page may ask again on a later load; nothing breaks.
  }
}

function locationAskedThisSession() {
  try {
    return sessionStorage.getItem(GEOGRAPHY_ENTRY_LOCATION_ASKED_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * One location request, from a button press or from the page load. A press
 * always calls the browser, so a permission the resident has just re-allowed
 * prompts again; an automatic request on load never calls it while the
 * browser reports a block, and leaves the button free while a prompt waits.
 */
async function requestGeographyEntryLocation(button, { automatic = false } = {}) {
  const generation = beginGeographyEntry();
  // Retry repeats this explicit request through the same button.
  const retry = () => button.click();
  rememberLocationAsked();
  // The load-time ask is a courtesy, not a request from the resident: when it
  // goes unanswered (no API, blocked, refused, timed out) the page stays as it
  // was. A message appears only for a press of the button.
  if (!navigator.geolocation) {
    if (!automatic) showGeographyEntryFailure(geographyEntryUnavailableApiResult());
    return;
  }
  if (automatic && await geolocationPermissionState() === "denied") return;
  if (!automatic) {
    button.disabled = true;
    status(copy("messageLocationFinding"));
  }
  navigator.geolocation.getCurrentPosition(async ({ coords }) => {
    try {
      // A later search, map click or navigation replaced this request.
      if (!isGeographyEntryCurrent(generation)) return;
      if (root.dataset.geographyShell) {
        const layerData = await loadGeographyEntryLayers();
        if (!isGeographyEntryCurrent(generation)) return;
        const entry = resolveGeographyEntryFromGeolocation(
          coords.longitude,
          coords.latitude,
          { layerData },
        );
        // Coordinates are used for containment and optional marker only.
        await adoptGeographyEntrySelection(entry, {
          ephemeralPoint: entry.ok
            ? { lon: coords.longitude, lat: coords.latitude }
            : null,
          generation,
          retry,
        });
      } else {
        await adoptCompatibilityDistrictSelection(coords);
      }
    } catch {
      if (!isGeographyEntryCurrent(generation)) return;
      showGeographyEntryFailure(geographyEntryRecoveryResult(GEOGRAPHY_ENTRY_RECOVERY.LOOKUP_FAILURE, {
        source: GEOGRAPHY_ENTRY_SOURCES.GEOLOCATION,
      }), { retry });
    } finally {
      button.disabled = false;
    }
  }, async (error) => {
    button.disabled = false;
    if (!isGeographyEntryCurrent(generation)) return;
    // A refusal with no prompt is a remembered block; say so and where to lift it.
    if (automatic) return;
    const permission = Number(error?.code) === 1 ? await geolocationPermissionState() : null;
    if (!isGeographyEntryCurrent(generation)) return;
    showGeographyEntryFailure(resolveGeographyEntryFromGeolocationError(error, { permission }), { retry });
  }, { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 });
}

function wireGeolocation() {
  const button = root.querySelector("[data-use-location]");
  if (!button || wired.has(button)) return;
  wired.add(button);
  button.addEventListener("click", () => {
    void requestGeographyEntryLocation(button);
  });
  // Shown only once the handler above is bound; without it the button stays hidden.
  button.hidden = false;
}

/**
 * A fresh Near You load with no chosen place asks for location once per
 * session, as if the resident had pressed Use my location.
 */
function requestGeographyEntryLocationOnLoad() {
  const button = root.querySelector("[data-use-location]");
  const ask = shouldRequestGeographyEntryLocationOnLoad({
    search: location.search,
    hash: location.hash,
    hasLocationControl: Boolean(button && wired.has(button) && root.dataset.geographyShell),
    selectedKey: root.querySelector("[data-geography-selected-key]")?.dataset.geographySelectedKey || "",
    historyTraversal: isDocumentHistoryTraversal(window),
    askedThisSession: locationAskedThisSession(),
  });
  if (ask) void requestGeographyEntryLocation(button, { automatic: true });
}

function wireForms() {
  for (const form of root.querySelectorAll("form[method='get']")) {
    if (wired.has(form)) continue;
    wired.add(form);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (root.dataset.geographyShell && form.matches("[data-geography-search]")) {
        const generation = beginGeographyEntry();
        const retry = () => form.requestSubmit();
        const query = String(new FormData(form).get("neighborhood") || "").trim();
        try {
          const layerData = await loadGeographyEntryLayers();
          if (!isGeographyEntryCurrent(generation)) return;
          let entry = resolveGeographyEntryFromPlaceLabel(query, {
            layerData, aliasIndex: geographyPlaceAliasIndexFromGazetteer(neighborhoodGazetteer),
          });
          let ephemeralPoint = null;
          if (!entry.ok) {
            // PAD BBL + one parcel-geography shard → shared entry result.
            // Coordinates stay beside the entry for an optional marker only.
            const resolved = await resolveGeographyAddressEntry(query, { layerData });
            entry = resolved.entry;
            ephemeralPoint = resolved.ephemeralPoint || null;
          }
          await adoptGeographyEntrySelection(entry, { ephemeralPoint, generation, retry });
        } catch {
          if (!isGeographyEntryCurrent(generation)) return;
          showGeographyEntryFailure(geographyEntryRecoveryResult(GEOGRAPHY_ENTRY_RECOVERY.LOOKUP_FAILURE, {
            source: GEOGRAPHY_ENTRY_SOURCES.ADDRESS,
          }), { retry });
        }
        return;
      }
      const url = new URL(form.action, location.href);
      url.search = new URLSearchParams(new FormData(form)).toString();
      try {
        await adoptDocument(url.toString());
        status(copy("messageUpdated"));
      } catch {
        location.assign(url.toString());
      }
    });
  }
}

function normalizeSurfaceToken(raw) {
  if (raw === "list" || raw === GEOGRAPHY_NAVIGATION_SURFACE_RECORDS) {
    return GEOGRAPHY_NAVIGATION_SURFACE_RECORDS;
  }
  if (raw === GEOGRAPHY_NAVIGATION_SURFACE_MAP) return GEOGRAPHY_NAVIGATION_SURFACE_MAP;
  return root?.dataset?.nearSurface === GEOGRAPHY_NAVIGATION_SURFACE_RECORDS
    ? GEOGRAPHY_NAVIGATION_SURFACE_RECORDS
    : GEOGRAPHY_NAVIGATION_SURFACE_MAP;
}

function applySurfaceChrome(surface) {
  const next = normalizeSurfaceToken(surface);
  root.dataset.nearSurface = next;
  root.dataset.nearMobileSurface = next === GEOGRAPHY_NAVIGATION_SURFACE_RECORDS
    ? GEOGRAPHY_NAVIGATION_SURFACE_RECORDS
    : GEOGRAPHY_NAVIGATION_SURFACE_MAP;
  for (const nav of root.querySelectorAll("[data-near-surface-switch]")) {
    nav.querySelectorAll("[data-near-surface]").forEach((node) => {
      const token = normalizeSurfaceToken(node.dataset.nearSurface);
      const active = token === next;
      node.classList.toggle("is-active", active);
      if (active) node.setAttribute("aria-current", "true");
      else node.removeAttribute("aria-current");
    });
  }
}

/** Map / Browse records switch; URL surface is durable geography state. */
function wireSurfaceSwitch() {
  const navs = [...root.querySelectorAll("[data-near-surface-switch]")];
  if (!navs.length) return;
  const initial = normalizeSurfaceToken(
    parseGeographyNavigationState(location.search).surface || root.dataset.nearSurface,
  );
  applySurfaceChrome(initial);
  for (const nav of navs) {
    if (wired.has(nav)) continue;
    wired.add(nav);
    nav.querySelectorAll("[data-near-surface]").forEach((link) => {
      link.addEventListener("click", (event) => {
        const surface = normalizeSurfaceToken(link.dataset.nearSurface);
        if (surface !== GEOGRAPHY_NAVIGATION_SURFACE_MAP
          && surface !== GEOGRAPHY_NAVIGATION_SURFACE_RECORDS) return;
        event.preventDefault();
        applySurfaceChrome(surface);
        const state = {
          ...parseGeographyNavigationState(location.search),
          surface,
          ok: true,
        };
        writeGeographyNavigationHistory(history, location, state, { mode: "push" });
        const target = root.querySelector(
          surface === GEOGRAPHY_NAVIGATION_SURFACE_MAP
            ? "#near-map-heading"
            : "#near-results-heading",
        );
        target?.focus?.({ preventScroll: true });
      });
    });
  }
}

function wireGeographyDrawer() {
  const workspace = root.querySelector("[data-geography-workspace]");
  const toggle = root.querySelector("[data-geography-drawer-toggle]");
  if (!workspace || !toggle || wired.has(toggle)) return;
  wired.add(toggle);
  toggle.hidden = false;
  toggle.addEventListener("click", () => {
    const open = workspace.dataset.geographyDrawerState !== "closed";
    const next = open ? GEOGRAPHY_NAVIGATION_DRAWER_CLOSED : GEOGRAPHY_NAVIGATION_DRAWER_OPEN;
    workspace.dataset.geographyDrawerState = next;
    toggle.setAttribute("aria-expanded", next === GEOGRAPHY_NAVIGATION_DRAWER_OPEN ? "true" : "false");
    const state = {
      ...parseGeographyNavigationState(location.search),
      drawer: next,
      ok: true,
    };
    writeGeographyNavigationHistory(history, location, state, { mode: "replace" });
    if (next === GEOGRAPHY_NAVIGATION_DRAWER_CLOSED) {
      const token = workspace.dataset.geographyFocusRestore
        || root.querySelector("[data-geography-overlap-root]")?.dataset?.geographyFocusRestore;
      restoreOverlapInvokerFocus(token, { root });
    } else {
      rememberOverlapInvoker(
        workspace.dataset.geographyFocusRestore || "geography-drawer-toggle",
        toggle,
      );
      root.querySelector("#near-geo-overlap-heading")?.focus?.({ preventScroll: true });
    }
  });
}

let unselectedRailHtml = "";

function replaceOverlapRailBody(html) {
  const aside = root.querySelector("[data-geography-drawer]");
  if (!aside) return;
  const toggle = aside.querySelector("[data-geography-drawer-toggle]");
  const existing = aside.querySelector("[data-geography-overlap-root]")
    || aside.querySelector("[data-geography-overlap-empty]")
    || aside.querySelector(".near-geo-rail-body");
  if (existing) existing.outerHTML = html;
  else if (toggle) toggle.insertAdjacentHTML("afterend", html);
  else aside.insertAdjacentHTML("beforeend", html);
  wireOverlapDrawerInteractions();
}

async function refreshOverlapDrawer({
  pointBundle = overlapPointBundle,
} = {}) {
  const generation = documentAdoptionGeneration;
  const state = parseGeographyNavigationState(location.search);
  if (!state?.key) {
    // Nothing selected: the rail keeps the page's own place list. A selection
    // being cleared restores the list the document first carried.
    const rail = root.querySelector("[data-geography-drawer]");
    const empty = rail?.querySelector("[data-geography-overlap-empty]");
    if (empty) unselectedRailHtml = empty.outerHTML;
    else replaceOverlapRailBody(unselectedRailHtml || renderSelectedGeographyOverlapDrawerHtml(null));
    return null;
  }
  overlapPointBundle = pointBundle || overlapPointBundle;
  let crosswalkRows = null;
  let crosswalkAvailable = false;
  if (state.compare) {
    const loaded = await loadCrosswalkRowsForSelection(state.key, state.compare, { siteRoot: "/" });
    crosswalkRows = loaded.rows;
    crosswalkAvailable = loaded.available;
  }
  let relatedDistricts = [];
  if (state.type === 'nta2020') {
    const loaded = await loadCrosswalkRowsForSelection(state.key, 'community_district', { siteRoot: '/' });
    if (loaded.available) {
      const districtModel = buildSelectedGeographyOverlapViewModel({
        selected: {key:state.key, type:state.type, id:state.id},
        compareType:'community_district', crosswalkRows:loaded.rows, crosswalkAvailable:true,
        base:location.href, surface:GEOGRAPHY_NAVIGATION_SURFACE_RECORDS,
      });
      relatedDistricts = (districtModel.area_section?.rows || []).map((row) => {
        const href = new URL(row.select_href);
        return {key:row.key, id:row.id, label:row.label, href:href.toString(), scope:"broader"};
      });
    }
  }
  const current = parseGeographyNavigationState(location.search);
  if (generation !== documentAdoptionGeneration || current.key !== state.key || current.compare !== state.compare) return null;
  const model = buildSelectedGeographyOverlapViewModel({
    relatedDistricts,
    recordLenses: JSON.parse(root.querySelector('[data-geography-record-lenses]')?.dataset.geographyRecordLenses || '{}'),
    selected: {
      key: state.key,
      type: state.type,
      id: state.id,
      label: root.querySelector("[data-geography-selected-label]")?.textContent?.trim() || null,
    },
    compareType: state.compare || null,
    crosswalkRows,
    crosswalkAvailable: state.compare ? crosswalkAvailable : true,
    pointBundle: overlapPointBundle,
    base: location.href,
    surface: state.surface || GEOGRAPHY_NAVIGATION_SURFACE_MAP,
    drawer: state.drawer || GEOGRAPHY_NAVIGATION_DRAWER_OPEN,
    focusToken: state.focus || state.key,
  });
  replaceOverlapRailBody(renderSelectedGeographyOverlapDrawerHtml(model));
  const workspace = root.querySelector("[data-geography-workspace]");
  if (workspace && model.focus_token) {
    workspace.dataset.geographyFocusRestore = model.focus_token;
  }
  return model;
}

function featureBounds(feature) {
  const coords = [];
  const walk = (value) => {
    if (!Array.isArray(value)) return;
    if (typeof value[0] === "number" && typeof value[1] === "number") {
      coords.push(value);
      return;
    }
    for (const entry of value) walk(entry);
  };
  walk(feature?.geometry?.coordinates);
  if (!coords.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of coords) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return [[minX, minY], [maxX, maxY]];
}

async function highlightOverlapComparison(key) {
  if (!geographyMapController || !key) return;
  const generation = documentAdoptionGeneration;
  const state = parseGeographyNavigationState(location.search);
  if (!state.compare) return;
  overlapHighlightKey = key;
  const requestedCompare = state.compare;
  const layer = await loadGeographyLayer(state.compare);
  const current = parseGeographyNavigationState(location.search);
  if (generation !== documentAdoptionGeneration) return;
  if ((current.compare || null) !== requestedCompare) return;
  const features = (layer.features || []).filter((feature) => (
    (feature.properties?.key || feature.key) === key
  ));
  const layerDoc = {
    type: state.compare,
    geometry_fidelity: layer.geometry_fidelity || "simplified",
    vintage: layer.vintage || null,
    features: features.length
      ? features.map((feature) => ({
        key: feature.properties?.key || feature.key,
        id: feature.properties?.id || feature.id,
        type: feature.properties?.type || state.compare,
        label: feature.properties?.label || feature.label,
        subtype: feature.properties?.subtype ?? feature.subtype ?? null,
        geometry: feature.geometry,
      }))
      : (layer.features || []).map((feature) => ({
        key: feature.properties?.key || feature.key,
        id: feature.properties?.id || feature.id,
        type: feature.properties?.type || state.compare,
        label: feature.properties?.label || feature.label,
        subtype: feature.properties?.subtype ?? feature.subtype ?? null,
        geometry: feature.geometry,
      })),
  };
  geographyMapController.setComparisonLayer(state.compare, layerDoc);
  if (state.key) geographyMapController.setSelectedKey(state.key);
  const bounds = features[0] ? featureBounds(features[0]) : null;
  if (bounds && typeof geographyMapController.map?.fitBounds === "function") {
    geographyMapController.map.fitBounds(bounds, { padding: 48, maxZoom: 13, duration: 0 });
  }
}

function wireOverlapDrawerInteractions() {
  const rail = root.querySelector("[data-geography-overlap-root]");
  if (!rail || wired.has(rail)) return;
  wired.add(rail);
  rail.querySelectorAll('[data-geography-related-district],[data-geography-record-lens],[data-geography-overlap-records]').forEach((link) => {
    link.addEventListener('click', (event) => followWithinIsland(event, link.href));
  });
  rail.querySelectorAll("[data-geography-overlap-highlight]").forEach((button) => {
    const key = button.dataset.geographyOverlapHighlight;
    button.addEventListener("click", () => {
      void highlightOverlapComparison(key);
    });
    button.addEventListener("focus", () => {
      void highlightOverlapComparison(key);
    });
  });
  rail.querySelectorAll("[data-geography-compare]").forEach((link) => {
    link.addEventListener("click", (event) => {
      const type = link.dataset.geographyCompare;
      if (!type) return;
      event.preventDefault();
      const state = {
        ...parseGeographyNavigationState(location.search),
        compare: type,
        ok: true,
      };
      writeGeographyNavigationHistory(history, location, state, { mode: "push" });
      void applyGeographyComparison(type);
      void refreshOverlapDrawer();
    });
  });
}

async function applyGeographyComparison(compareType) {
  if (!geographyMapController) return;
  const generation = documentAdoptionGeneration;
  const result = await applyGeographyComparisonLoad({
    compareType: compareType || null,
    loadLayer: loadGeographyLayer,
    getCurrentCompare: () => parseGeographyNavigationState(location.search).compare || null,
    getCurrentKey: () => parseGeographyNavigationState(location.search).key || null,
    isGenerationCurrent: () => generation === documentAdoptionGeneration,
    setComparisonLayer: (type, layerDoc) => {
      if (!type) {
        geographyMapController.setComparisonLayer(null);
        overlapHighlightKey = null;
        return;
      }
      geographyMapController.setComparisonLayer(type, layerDoc);
    },
    setSelectedKey: (key) => {
      geographyMapController.setSelectedKey(key);
    },
  });
  if (result.applied && result.compare && overlapHighlightKey) {
    await highlightOverlapComparison(overlapHighlightKey);
  }
}

async function loadGeographyRegistry() {
  if (geographyRegistry) return geographyRegistry;
  const response = await fetch("/data/geography/layer_registry.json", {
    headers: { Accept: "application/json" },
  });
  if (!response.ok) throw new Error(`geography-registry-${response.status}`);
  geographyRegistry = await response.json();
  return geographyRegistry;
}

async function loadGeographyLayer(type) {
  if (geographyLayerCache.has(type)) return geographyLayerCache.get(type);
  const registry = await loadGeographyRegistry();
  const layer = await loadSimplifiedNavigationLayer(type, { registry, siteRoot: "/" });
  geographyLayerCache.set(type, layer);
  return layer;
}

function markNearGeographyMapLoading() {
  if (!root) return;
  root.dataset.nearGeographyMapState = "loading";
  delete root.dataset.nearGeographyLayerCount;
}

function markNearGeographyMapReady(layerDoc) {
  if (!root) return;
  const counted = Array.isArray(layerDoc?.features)
    ? layerDoc.features.length
    : (geographyMapController?.getState?.()?.activeFeatureCount || 0);
  root.dataset.nearGeographyLayerCount = String(counted);
  root.dataset.nearGeographyMapState = "ready";
}

function markNearGeographyMapFailed() {
  if (!root) return;
  root.dataset.nearGeographyMapState = "failed";
  delete root.dataset.nearGeographyLayerCount;
}

function refreshGeographyAreasList(type, layerDoc) {
  const panel = root.querySelector("#near-area-list")
    || root.querySelector("[data-geography-areas]");
  if (!panel || !layerDoc) return;
  const features = (layerDoc.features || []).map((feature) => ({
    key: feature.properties?.key || feature.key,
    id: feature.properties?.id || feature.id,
    type: feature.properties?.type || type,
    label: feature.properties?.label || feature.label,
    subtype: feature.properties?.subtype ?? feature.subtype ?? null,
    source_properties: feature.properties?.source_properties || feature.source_properties || null,
  })).filter((entry) => entry.key && entry.label);
  const directoryQuery = new URLSearchParams(location.search).get(GEOGRAPHY_SHELL_DIRECTORY_FILTER_PARAM) || "";
  const directory = type === "nta2020"
    ? navigationDirectoryFromLayerDoc(
      { type, features, vintage: layerDoc.vintage || null },
      {
        layerType: type,
        aliasesByNtaId: aliasesByNtaIdFromGazetteer(neighborhoodGazetteer),
        query: directoryQuery,
      },
    )
    : null;
  const html = geographyShellAreasListHtml(directory ? directory.residential : features, {
    activeType: type,
    base: location.href,
    surface: GEOGRAPHY_NAVIGATION_SURFACE_MAP,
    query: directoryQuery,
    directory,
  });
  panel.outerHTML = html;
  wireMapAndList();
}

function setActiveLayerButtons(type) {
  root.querySelectorAll("[data-geography-layer]").forEach((button) => {
    const active = button.dataset.geographyLayer === type;
    button.setAttribute("aria-pressed", active ? "true" : "false");
    if (active) button.setAttribute("data-geography-layer-active", "true");
    else button.removeAttribute("data-geography-layer-active");
  });
  root.dataset.geographyLayer = type;
}

async function activateGeographyLayer(type, { asComparison = null, fitSelected = false } = {}) {
  if (!geographyMapController) return;
  markNearGeographyMapLoading();
  try {
    const state = parseGeographyNavigationState(location.search);
    const selectedType = state.type || null;
    const useComparison = asComparison != null
      ? asComparison
      : Boolean(state.key && type && type !== selectedType && type !== "nta2020");
    if (useComparison) {
      // Comparison is secondary: keep the selected place's primary layer, Areas
      // directory, and friendly label while the compare dimension changes.
      const primaryType = selectedType || "nta2020";
      const selectedLayer = await loadGeographyLayer(primaryType);
      const primaryDoc = {
        type: primaryType,
        geometry_fidelity: selectedLayer.geometry_fidelity || "simplified",
        vintage: selectedLayer.vintage || null,
        features: (selectedLayer.features || []).map((feature) => ({
          key: feature.properties?.key || feature.key,
          id: feature.properties?.id || feature.id,
          type: feature.properties?.type || primaryType,
          label: feature.properties?.label || feature.label,
          subtype: feature.properties?.subtype ?? feature.subtype ?? null,
          geometry: feature.geometry,
        })),
      };
      geographyMapController.setActiveLayer(primaryType, primaryDoc);
      setActiveLayerButtons(primaryType);
      refreshGeographyAreasList(primaryType, primaryDoc);
      const selectedFeature = primaryDoc.features.find((feature) => feature.key === state.key);
      if (selectedFeature?.label) {
        for (const node of root.querySelectorAll(".near-hero>h1,[data-geography-selected-label]")) {
          node.textContent = selectedFeature.label;
        }
      }
      const next = {
        ...state,
        compare: type,
        ok: true,
      };
      writeGeographyNavigationHistory(history, location, next, { mode: "replace" });
      await applyGeographyComparison(type);
      if (state.key) geographyMapController.setSelectedKey(state.key);
      await refreshOverlapDrawer();
      markNearGeographyMapReady(primaryDoc);
      return;
    }
    const layer = await loadGeographyLayer(type);
    // loadSimplifiedNavigationLayer already projects features; pass a layer-shaped
    // document so setActiveLayer can re-project from top-level label/id fields.
    const layerDoc = {
      type,
      geometry_fidelity: layer.geometry_fidelity || "simplified",
      vintage: layer.vintage || null,
      features: (layer.features || []).map((feature) => ({
        key: feature.properties?.key || feature.key,
        id: feature.properties?.id || feature.id,
        type: feature.properties?.type || type,
        label: feature.properties?.label || feature.label,
        subtype: feature.properties?.subtype ?? feature.subtype ?? null,
        geometry: feature.geometry,
      })),
    };
    geographyMapController.setActiveLayer(type, layerDoc);
    const selectedFeature = layerDoc.features.find((feature) => feature.key === state.key);
    if (selectedFeature?.label) {
      for (const node of root.querySelectorAll('.near-hero>h1,[data-geography-selected-label]')) {
        node.textContent = selectedFeature.label;
      }
    }
    setActiveLayerButtons(type);
    refreshGeographyAreasList(type, layerDoc);
    if (state.key && state.compare) {
      await applyGeographyComparison(state.compare);
    } else {
      geographyMapController.setComparisonLayer(null);
    }
    if (state.key) {
      geographyMapController.setSelectedKey(state.key);
      // Frame the selection in the same turn it is drawn. The overlap drawer
      // read below is network-bound; fitting after it left the area visible at
      // the citywide camera until that read settled.
      if (fitSelected) geographyMapController.fitSelection({ padding: 40, maxZoom: 14 });
    }
    await refreshOverlapDrawer();
    markNearGeographyMapReady(layerDoc);
  } catch (error) {
    markNearGeographyMapFailed();
    throw error;
  }
}

function wireGeographyLayerSwitcher() {
  const switcher = root.querySelector("[data-geography-layer-switcher]");
  if (!switcher || wired.has(switcher)) return;
  wired.add(switcher);
  switcher.querySelectorAll("[data-geography-layer]").forEach((button) => {
    button.addEventListener("click", () => {
      const type = button.dataset.geographyLayer;
      if (!type) return;
      void activateGeographyLayer(type).catch(() => {
        status(copy("messageUpdated"));
      });
    });
  });
}

function waitForGeographyMapHost(container) {
  return new Promise((resolve) => {
    const prepare = () => {
      container.hidden = false;
      container.removeAttribute("aria-hidden");
      if (!container.style.minHeight) container.style.minHeight = "320px";
      const wrap = container.closest(".near-map-wrap");
      if (wrap) wrap.dataset.geographyMapMode = "enhanced";
      const rect = container.getBoundingClientRect();
      if (rect.width >= 160 && rect.height >= 160) {
        resolve(rect);
        return true;
      }
      return false;
    };
    if (prepare()) return;
    let frames = 0;
    const tick = () => {
      frames += 1;
      if (prepare() || frames > 30) resolve(container.getBoundingClientRect());
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

function wireGeographyNavigationMap() {
  if (geographyMapInitialization) return geographyMapInitialization;
  geographyMapInitialization = initializeGeographyNavigationMap().finally(() => {
    geographyMapInitialization = null;
  });
  return geographyMapInitialization;
}

async function initializeGeographyNavigationMap() {
  const container = root.querySelector("#near-map-enhanced");
  if (!container || geographyMapController) return;
  const generation = ++geographyMapGeneration;
  markNearGeographyMapLoading();
  if (globalThis.__CITYSCROLL_FORCE_GEOGRAPHY_MAP_FAILURE) {
    markNearGeographyMapFailed();
    throw new Error("forced_geography_map_failure");
  }
  try {
    await waitForGeographyMapHost(container);
    if (generation !== geographyMapGeneration || !container.isConnected) {
      markNearGeographyMapFailed();
      return;
    }
    const controller = await createGeographyNavigationMap({
      container,
      root,
      onSelect: ({ key, originalEvent }) => {
        const lngLat = originalEvent?.lngLat;
        if (lngLat && Number.isFinite(lngLat.lng) && Number.isFinite(lngLat.lat)) {
          const generation = beginGeographyEntry();
          void loadGeographyEntryLayers()
            .then((layerData) => resolveGeographyEntryFromMapClick(lngLat.lng, lngLat.lat, { layerData }))
            .then((entry) => adoptGeographyEntrySelection(entry, {
              ephemeralPoint: entry?.ok ? { lon: lngLat.lng, lat: lngLat.lat } : null,
              generation,
            }))
            .catch(() => {
              if (isGeographyEntryCurrent(generation)) status(copy("messageLocationLookupFailed"));
            });
          return;
        }
        if (!key) return;
        const state = {
          ...parseGeographyNavigationState(location.search),
          ok: true,
          geo: String(key).replace(/^geography:/, ""),
          key,
          surface: GEOGRAPHY_NAVIGATION_SURFACE_MAP,
        };
        void adoptDocument(geographySelectionHref(state)).catch(() => {
          status(copy("messageLocationLookupFailed"));
        });
      },
      onFallback: () => {
        geographyMapController = null;
        markNearGeographyMapFailed();
      },
      onTileFailure: () => {
        // Basemap is decorative; keep local boundaries and controls.
      },
    });
    if (generation !== geographyMapGeneration || !container.isConnected) {
      controller.destroy();
      markNearGeographyMapFailed();
      return;
    }
    geographyMapController = controller;
    const selected = parseGeographyNavigationState(location.search);
    // Mount the primary selection layer first; comparison overlays afterward.
    const initialType = selected?.type
      || root.dataset.geographyLayer
      || "nta2020";
    await activateGeographyLayer(initialType, { asComparison: false, fitSelected: true });
    if (selected?.compare) await applyGeographyComparison(selected.compare);
    await refreshOverlapDrawer();
    wireOverlapDrawerInteractions();
    geographyMapController.getState?.();
  } catch {
    geographyMapController = null;
    markNearGeographyMapFailed();
  }
}

function nearYouMapStateFromRoot(node) {
  if (["unsupported", "pending", "error", "empty", "populated"].includes(node.dataset.nearMapState)) {
    return node.dataset.nearMapState;
  }
  const mapped = MAP_LENSES.includes(node.dataset.lens) && node.dataset.lens !== "all";
  const count = Number(node.querySelector("[data-results-count]")?.dataset.resultsCount);
  const placeDataMissing = [...node.querySelectorAll(".near-coverage")].some((el) =>
    /place data is not available/i.test(el.textContent || "")
  );
  if (!mapped || placeDataMissing) return "unavailable";
  if (Number.isFinite(count) && count > 0) return "content";
  if (Number.isFinite(count)) return "empty";
  return "error";
}

function reportNearYouReadiness() {
  if (!root) return;
  const rum = runtimeRumSemanticMilestones();
  nearYouFrameReady(rum, {
    hasRoot: true,
    hasMapSvg: Boolean(root.querySelector("#nearMapSvg")),
    hasPlaceControls: Boolean(root.querySelector("#near-place-fields")),
  });
  nearYouMapReady(rum, {
    resultState: nearYouMapStateFromRoot(root),
  });
}

function wireRecordInspection() {
  if (!root) return;
  // Idempotent: delegated binding survives deferred result adoption.
  bindNearYouRecordInspection(root);
}

// Record controls a reader can leave from, as selectors inside the record card.
const NEAR_YOU_RETURN_FOCUS_CONTROLS = Object.freeze([
  ".near-record-full-record",
  ".near-record-title-link",
  ".near-record-inspect",
]);
let nearYouDepartureFocus = null;

function nearYouDepartureFocusToken(link) {
  // The inspection dialog's full-record link returns to the card's Inspect control.
  if (link.matches("[data-near-you-record-inspection-open]")) {
    const uid = link.getAttribute("data-browse-return-uid");
    return uid ? JSON.stringify({ record: uid, control: NEAR_YOU_RETURN_FOCUS_CONTROLS[2] }) : null;
  }
  const card = link.closest("[data-record-id]");
  const control = NEAR_YOU_RETURN_FOCUS_CONTROLS.find((selector) => link.matches(selector));
  return card && control ? JSON.stringify({ record: card.dataset.recordId, control }) : null;
}

function restoreNearYouDepartureFocus(token) {
  let departure = null;
  try {
    departure = JSON.parse(token || "null");
  } catch {
    return;
  }
  if (!departure?.record || !NEAR_YOU_RETURN_FOCUS_CONTROLS.includes(departure.control)) return;
  // A record can be listed twice (a collapsed overview repeats it); return to
  // the copy the reader could have left from, the one that is rendered.
  const control = [...root.querySelectorAll(`[data-record-id="${CSS.escape(departure.record)}"]`)]
    .map((card) => card.querySelector(departure.control))
    .find((node) => node?.getClientRects?.().length > 0);
  control?.focus?.({ preventScroll: true });
}

function rememberNearYouDepartureScroll(event) {
  // Remember a record handoff (the card's links or the inspection dialog's
  // full-record link); pagehide covers the same URL key for other same-origin
  // exits from this document.
  const link = event?.target?.closest?.("a[href]");
  if (!link) return;
  const inspectionOpen = link.matches("[data-near-you-record-inspection-open]");
  if (!inspectionOpen && !(root?.contains?.(link) && link.closest("[data-record-id]"))) return;
  if (event?.metaKey || event?.ctrlKey || event?.shiftKey || event?.altKey) return;
  // A link that opens another tab leaves this document in place.
  if (link.target && link.target !== "_self") return;
  const href = link.getAttribute?.("href");
  if (!href || href.startsWith("#")) return;
  let destination;
  try {
    destination = new URL(href, location.href);
  } catch {
    return;
  }
  if (destination.origin !== location.origin) return;
  if (destination.pathname === location.pathname && destination.search === location.search) return;
  nearYouDepartureFocus = nearYouDepartureFocusToken(link);
  rememberDocumentRouteScroll(window, { focus: nearYouDepartureFocus });
}

function settleNearYouDocumentRouteScroll() {
  // Back/Forward to this document: once deferred records and the map settle,
  // return focus to the record control the reader left from, then the offset.
  const departure = isDocumentHistoryTraversal(window) ? takeDocumentRouteScrollEntry(window) : null;
  return Promise.all([
    hydrateCurrentNearYouDeferred(),
    wireGeographyNavigationMap(),
  ]).then(() => {
    if (!departure) return;
    restoreNearYouDepartureFocus(departure.focus);
    restoreDocumentRouteScroll(window, { entry: departure, maxAttempts: 40, intervalMs: 50 });
  });
}

function wireIsland() {
  if (!root) return;
  root.dataset.enhanced = "true";
  // The location button is revealed by wireGeolocation once its handler is bound.
  for (const control of root.querySelectorAll(".js-only:not([data-use-location])")) control.hidden = false;
  wireMapAndList();
  wirePanZoom();
  wireGeolocation();
  wireForms();
  wireSurfaceSwitch();
  wireGeographyDrawer();
  wireGeographyLayerSwitcher();
  wireRecordInspection();
  void settleNearYouDocumentRouteScroll();
}

if (root && !forwardLegacyRootHashIfNeeded()) {
  bindDocumentRouteScroll(window);
  // The inspection dialog lives outside the root, so listen at the document.
  document.addEventListener("click", rememberNearYouDepartureScroll, true);
  root.addEventListener("click", (event) => { void retryFailedNearYouSections(event); });
  // Runs after the shared pagehide writer so the record focus token survives it.
  addEventListener("pagehide", () => {
    if (nearYouDepartureFocus) rememberDocumentRouteScroll(window, { focus: nearYouDepartureFocus });
  });
  addEventListener("pageshow", () => {
    nearYouDepartureFocus = null;
  });
  wireIsland();
  addEventListener("hashchange", () => {
    if (forwardLegacyRootHashIfNeeded()) return;
    if (location.hash.startsWith("#map")) void adoptMapHashRoute();
  });
  void adoptMapHashRoute();
  requestGeographyEntryLocationOnLoad();
  bindGeographyNavigationPopState(window, (state) => {
    // History changes the data scope too, not just the selected outline.
    void adoptDocument(location.href, { restoreHistory: true }).catch(() => location.reload());
    applySurfaceChrome(state?.surface || GEOGRAPHY_NAVIGATION_SURFACE_MAP);
    if (state?.key && geographyMapController) {
      geographyMapController.setSelectedKey(state.key);
    }
    if (geographyMapController) {
      void (state?.compare
        ? applyGeographyComparison(state.compare)
        : applyGeographyComparison(null));
    }
    const workspace = root.querySelector("[data-geography-workspace]");
    if (workspace && state?.drawer) {
      workspace.dataset.geographyDrawerState = state.drawer;
      const toggle = root.querySelector("[data-geography-drawer-toggle]");
      toggle?.setAttribute(
        "aria-expanded",
        state.drawer === GEOGRAPHY_NAVIGATION_DRAWER_CLOSED ? "false" : "true",
      );
    }
    void refreshOverlapDrawer();
  });
  addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const policy = overlapEscapePolicy();
    if (policy.clears_hover) geographyMapController?.setHoveredKey?.(null);
    if (policy.clears_focus_ring) geographyMapController?.setFocusedKey?.(null);
    // Durable selection and drawer stay put.
  });
  addEventListener("popstate", () => {
    // Document-scoped filters still require a full adopt; surface-only pops are handled above.
    if (!location.search.includes("geo=") && !root.dataset.geographyShell) location.reload();
  });
}

export { wireIsland as initNearYouMapIsland };
