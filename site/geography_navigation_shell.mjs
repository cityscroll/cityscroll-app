/**
 * Resident Near You map-first shell helpers.
 *
 * Markup and area-list projection for the calm geography navigator. The shell
 * adopts geography URL state and mounts the progressive map runtime; it does
 * not recompute membership, overlap percentages, or record scope.
 */

import { EXAMS_SURFACE, PEOPLE_ORGANIZATIONS_SURFACE } from "./browse_surface_contracts.mjs";
import {
  geographyNavigationMoreBoundaryLayers,
  geographyNavigationPrimaryLayers,
  isResidentialNeighborhoodSubtype,
  ntaResidentLabelPolicy,
} from "./geography_navigation_capability.mjs";
import {
  GEOGRAPHY_NAVIGATION_DEFAULT_SURFACE,
  GEOGRAPHY_NAVIGATION_SURFACE_MAP,
  GEOGRAPHY_NAVIGATION_SURFACE_RECORDS,
  geographyNavigationUrlWithFilters as geographyNavigationUrlFromState,
  geographyNavigationFilterParams,
} from "./geography_navigation_state.mjs";
import { normalizeSearchText } from "./neighborhood_search.mjs";
import { renderHomeEmailEntryHtml } from "./home_email_entry_render.mjs";

export const RESIDENT_GEOGRAPHY_SHELL_SCHEMA = "cityscroll.resident_geography_shell.v1";

export const GEOGRAPHY_SHELL_HEADING = "What's near you?";
export const GEOGRAPHY_SHELL_BROWSE_RECORDS_LABEL = "Browse records";
/** Records control on the unselected entry: the current category, near a place. */
export const GEOGRAPHY_SHELL_LOCAL_RECORDS_LABEL = "Local records";
export const GEOGRAPHY_SHELL_DEFAULT_CATEGORY_LABEL = "Meetings";
export const GEOGRAPHY_SHELL_COLLECTIONS_HEADING = "Explore NYC records";
export const GEOGRAPHY_SHELL_BROWSE_ALL_LABEL = "Browse all NYC records";
export const GEOGRAPHY_SHELL_SEARCH_ALL_LABEL = "Search all records";
export const GEOGRAPHY_SHELL_MORE_BOUNDARIES_LABEL = "More boundaries";
export const GEOGRAPHY_SHELL_USE_LOCATION_LABEL = "Use my location";
export const GEOGRAPHY_SHELL_ENTER_ADDRESS_LABEL = "Enter an address";
export const GEOGRAPHY_SHELL_ENTRY_RETRY_LABEL = "Try again";
export const GEOGRAPHY_SHELL_ENTRY_RECOVERY_LABEL = "Other ways to find records";
export const GEOGRAPHY_SHELL_SEARCH_LABEL = "Address or place";
export const GEOGRAPHY_SHELL_SEARCH_PLACEHOLDER = "Neighborhood, district, or address";
export const GEOGRAPHY_SHELL_AREAS_HEADING = "Areas";
export const GEOGRAPHY_SHELL_DIRECTORY_FILTER_LABEL = "Filter neighborhoods";
export const GEOGRAPHY_SHELL_DIRECTORY_FILTER_PARAM = "area_q";
export const GEOGRAPHY_SHELL_DIRECTORY_LIST_SUMMARY = "Neighborhood list";
export const GEOGRAPHY_SHELL_SPECIAL_USE_SUMMARY = "Special-use areas";
export const GEOGRAPHY_SHELL_SPECIAL_USE_NOTE =
  "Airports, parks, cemeteries, and other places that are not neighborhoods.";
export const GEOGRAPHY_SHELL_DIRECTORY_EMPTY =
  "No neighborhoods match that name. Clear the filter or choose a special-use area below.";

/**
 * Browse's six top-level record families in Browse order, each with the
 * collection its Browse card opens. People and Exams read their surface
 * contracts; the other four are their primary facet routes. This module ships
 * in the Near You browser graph, which does not load the Browse renderer, so
 * the shell suite holds this list equal to BROWSE_GROUPS.
 */
export const GEOGRAPHY_SHELL_RECORD_FAMILIES = Object.freeze([
  Object.freeze({ id: "money", label: "Contracts", route: "/browse/contracts/" }),
  Object.freeze({
    id: "people-organizations",
    label: PEOPLE_ORGANIZATIONS_SURFACE.label,
    route: PEOPLE_ORGANIZATIONS_SURFACE.canonicalRoute,
  }),
  Object.freeze({ id: "land-property", label: "Land", route: "/browse/zoning/" }),
  Object.freeze({ id: "rules-mandates", label: "Rules", route: "/browse/rules/" }),
  Object.freeze({ id: "meetings-decisions", label: "Meetings", route: "/browse/meetings/" }),
  Object.freeze({ id: "exams", label: EXAMS_SURFACE.label, route: EXAMS_SURFACE.canonicalRoute }),
]);
export const GEOGRAPHY_SHELL_BROWSE_ALL_ROUTE = "/browse/";
export const GEOGRAPHY_SHELL_SEARCH_ALL_ROUTE = "/search/";

/** Borough order for the residential directory. */
export const GEOGRAPHY_SHELL_BOROUGH_ORDER = Object.freeze([
  "Bronx",
  "Brooklyn",
  "Manhattan",
  "Queens",
  "Staten Island",
]);

const NTA_PREFIX_TO_BOROUGH = Object.freeze({
  BX: "Bronx",
  BK: "Brooklyn",
  MN: "Manhattan",
  QN: "Queens",
  SI: "Staten Island",
});

const BORO_CODE_TO_BOROUGH = Object.freeze({
  1: "Manhattan",
  2: "Bronx",
  3: "Brooklyn",
  4: "Queens",
  5: "Staten Island",
});

/**
 * Extra retained short names for directory filtering on special-use NTAs that
 * are outside the residential gazetteer. Keys are NTA ids.
 */
export const GEOGRAPHY_SHELL_DIRECTORY_EXTRA_ALIASES = Object.freeze({
  QN8381: Object.freeze(["JFK Airport", "Kennedy"]),
  BK0771: Object.freeze(["Green-Wood"]),
  MN0102: Object.freeze(["Tribeca"]),
});

/** Binding viewport budgets for residential neighborhood labels at all-city zoom. */
export const GEOGRAPHY_SHELL_LABEL_BUDGET = Object.freeze({
  desktop: Object.freeze({ width: 1440, height: 900, min: 12, max: 40 }),
  narrow: Object.freeze({ width: 390, height: 844, min: 6, max: 20 }),
});

/** Basemap sample fills used for label/halo contrast checks (quiet light basemap). */
export const GEOGRAPHY_SHELL_BASEMAP_CONTRAST_SAMPLES = Object.freeze([
  "#f4f1ea",
  "#f0eee8",
  "#e8e6e0",
  "#ffffff",
]);

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Borough for an NTA id or feature, from prefix or source BoroCode. */
export function ntaBoroughForFeature(feature) {
  const id = String(feature?.id || "").trim().toUpperCase();
  const prefix = id.slice(0, 2);
  if (NTA_PREFIX_TO_BOROUGH[prefix]) return NTA_PREFIX_TO_BOROUGH[prefix];
  const code = String(feature?.source_properties?.BoroCode || "").trim();
  return BORO_CODE_TO_BOROUGH[code] || null;
}

function entryAliases(id, label, aliasesByNtaId = null) {
  const fromIndex = aliasesByNtaId && typeof aliasesByNtaId === "object"
    ? aliasesByNtaId[id] || aliasesByNtaId[`geography:nta2020:${id}`] || null
    : null;
  const aliases = [];
  if (Array.isArray(fromIndex)) {
    for (const alias of fromIndex) {
      const text = String(alias || "").trim();
      if (text && text !== label) aliases.push(text);
    }
  }
  for (const name of GEOGRAPHY_SHELL_DIRECTORY_EXTRA_ALIASES[id] || []) {
    const text = String(name || "").trim();
    if (text && text !== label && !aliases.includes(text)) aliases.push(text);
  }
  return Object.freeze(aliases);
}

function compactAreaEntry(feature, { type, aliasesByNtaId = null } = {}) {
  const id = String(feature?.id ?? "").trim();
  const key = String(feature?.key || (type && id ? `geography:${type}:${id}` : "")).trim();
  const label = String(feature?.label || "").trim();
  if (!key || !label || !id) return null;
  const subtype = feature.subtype == null ? null : String(feature.subtype);
  if (type === "nta2020" && /^[A-Z]{2}\d{4}$/.test(label)) return null;
  const borough = type === "nta2020" ? ntaBoroughForFeature(feature) : null;
  const aliases = type === "nta2020" ? entryAliases(id, label, aliasesByNtaId) : Object.freeze([]);
  return Object.freeze({
    key,
    id,
    type: type || String(feature.type || ""),
    label,
    subtype,
    borough,
    aliases,
    is_special_use: type === "nta2020" && !isResidentialNeighborhoodSubtype(subtype),
  });
}

/**
 * Compact area entries for the native-link Areas list (no geometry).
 * NTA default membership is residential only; map geometry stays separate.
 */
export function navigationAreaEntriesFromLayerDoc(layerDoc, {
  layerType = null,
  membership = "residential",
  aliasesByNtaId = null,
} = {}) {
  const type = String(layerType || layerDoc?.type || "").trim();
  const features = Array.isArray(layerDoc?.features) ? layerDoc.features : [];
  const entries = [];
  for (const feature of features) {
    if (!feature || typeof feature !== "object") continue;
    const subtype = feature.subtype == null ? null : String(feature.subtype);
    if (type === "nta2020") {
      const residential = isResidentialNeighborhoodSubtype(subtype);
      const policy = ntaResidentLabelPolicy(subtype);
      if (membership === "residential") {
        if (!policy.may_label_as_neighborhood && !residential) continue;
      } else if (membership === "special_use") {
        if (residential || policy.may_label_as_neighborhood) continue;
      }
      // membership === "all" keeps every labeled NTA for map-key comparisons.
    }
    const entry = compactAreaEntry(feature, { type, aliasesByNtaId });
    if (entry) entries.push(entry);
  }
  entries.sort((left, right) => left.label.localeCompare(right.label) || left.id.localeCompare(right.id));
  return Object.freeze(entries);
}

/** True when an entry's canonical label or retained aliases match a local filter. */
export function directoryEntryMatchesQuery(entry, query) {
  const folded = normalizeSearchText(query);
  if (!folded) return true;
  const tokens = folded.split(" ").filter(Boolean);
  if (!tokens.length) return true;
  const haystack = normalizeSearchText([
    entry?.label,
    entry?.id,
    ...(Array.isArray(entry?.aliases) ? entry.aliases : []),
  ].filter(Boolean).join(" "));
  if (!haystack) return false;
  // Token prefix / inclusion keeps partial typing useful without inventing places.
  return tokens.every((token) => {
    if (haystack.includes(token)) return true;
    return haystack.split(" ").some((word) => word.startsWith(token));
  });
}

export function filterDirectoryEntries(entries, query) {
  return Object.freeze((entries || []).filter((entry) => directoryEntryMatchesQuery(entry, query)));
}

/** Group residential entries by borough in stable city order. */
export function groupDirectoryEntriesByBorough(entries) {
  const buckets = new Map(GEOGRAPHY_SHELL_BOROUGH_ORDER.map((name) => [name, []]));
  const other = [];
  for (const entry of entries || []) {
    const borough = entry?.borough && buckets.has(entry.borough) ? entry.borough : null;
    if (borough) buckets.get(borough).push(entry);
    else other.push(entry);
  }
  const groups = GEOGRAPHY_SHELL_BOROUGH_ORDER
    .map((borough) => Object.freeze({
      borough,
      entries: Object.freeze(buckets.get(borough)),
    }))
    .filter((group) => group.entries.length > 0);
  if (other.length) {
    groups.push(Object.freeze({ borough: "Other", entries: Object.freeze(other) }));
  }
  return Object.freeze(groups);
}

/**
 * Full directory projection: residential default chooser + explicit special-use.
 * Map geometry membership is not reduced by this projection.
 */
export function navigationDirectoryFromLayerDoc(layerDoc, {
  layerType = null,
  aliasesByNtaId = null,
  query = "",
} = {}) {
  const type = String(layerType || layerDoc?.type || "").trim();
  if (type !== "nta2020") {
    const entries = filterDirectoryEntries(
      navigationAreaEntriesFromLayerDoc(layerDoc, { layerType: type, membership: "all", aliasesByNtaId }),
      query,
    );
    return Object.freeze({
      layerType: type,
      query: String(query || "").trim(),
      residential: entries,
      special_use: Object.freeze([]),
      groups: Object.freeze([{ borough: null, entries }]),
      residential_total: entries.length,
      special_use_total: 0,
      empty: entries.length === 0,
    });
  }
  const residentialAll = navigationAreaEntriesFromLayerDoc(layerDoc, {
    layerType: type,
    membership: "residential",
    aliasesByNtaId,
  });
  const specialAll = navigationAreaEntriesFromLayerDoc(layerDoc, {
    layerType: type,
    membership: "special_use",
    aliasesByNtaId,
  });
  const residential = filterDirectoryEntries(residentialAll, query);
  const special_use = filterDirectoryEntries(specialAll, query);
  return Object.freeze({
    layerType: type,
    query: String(query || "").trim(),
    residential,
    special_use,
    groups: groupDirectoryEntriesByBorough(residential),
    residential_total: residentialAll.length,
    special_use_total: specialAll.length,
    empty: residential.length === 0 && special_use.length === 0,
  });
}

/** Build alias lookup from the neighborhood gazetteer neighborhoods array. */
export function aliasesByNtaIdFromGazetteer(gazetteer) {
  const neighborhoods = Array.isArray(gazetteer)
    ? gazetteer
    : Array.isArray(gazetteer?.neighborhoods) ? gazetteer.neighborhoods : [];
  const byId = Object.create(null);
  for (const row of neighborhoods) {
    const codes = Array.isArray(row?.nta_codes) ? row.nta_codes : [];
    const names = [
      row?.name,
      ...(Array.isArray(row?.aliases) ? row.aliases : []),
      ...(Array.isArray(row?.official_names) ? row.official_names : []),
    ].map((value) => String(value || "").trim()).filter(Boolean);
    for (const code of codes) {
      const id = String(code || "").trim();
      if (!id) continue;
      if (!byId[id]) byId[id] = [];
      for (const name of names) {
        if (!byId[id].includes(name)) byId[id].push(name);
      }
    }
  }
  return Object.freeze(Object.fromEntries(
    Object.entries(byId).map(([id, names]) => [id, Object.freeze(names.sort((a, b) => a.localeCompare(b)))]),
  ));
}

export function areaEntryKeys(entries) {
  return Object.freeze((entries || []).map((entry) => entry.key));
}

export function areaEntryLabels(entries) {
  return Object.freeze((entries || []).map((entry) => entry.label));
}

/** Assert list keys equal map feature keys (order-independent). */
export function areaListMatchesMapKeys(areaEntries, mapKeys) {
  const left = new Set(areaEntryKeys(areaEntries));
  const right = new Set((mapKeys || []).map(String));
  if (left.size !== right.size) return false;
  for (const key of left) {
    if (!right.has(key)) return false;
  }
  return true;
}

export function geographyShellLayerSwitcherHtml({
  activeType = "nta2020",
  base = "/near-you/",
  surface = GEOGRAPHY_NAVIGATION_DEFAULT_SURFACE,
  selectedGeo = null,
} = {}) {
  // Primary layer chrome tracks the selected geography type. Comparison overlays
  // live in the overlap drawer and must not steal the pressed primary control.
  const primary = geographyNavigationPrimaryLayers().map((layer) => {
    const pressed = layer.type === activeType;
    return `<button type="button" class="near-geo-layer" data-geography-layer="${esc(layer.type)}" aria-pressed="${pressed ? "true" : "false"}"${pressed ? ' data-geography-layer-active="true"' : ""}>${esc(layer.primary_label)}</button>`;
  }).join("");

  const more = geographyNavigationMoreBoundaryLayers().map((layer) => {
    const pressed = layer.type === activeType;
    return `<button type="button" class="near-geo-layer near-geo-layer-more" data-geography-layer="${esc(layer.type)}" aria-pressed="${pressed ? "true" : "false"}"${pressed ? ' data-geography-layer-active="true"' : ""}>${esc(layer.primary_label)}</button>`;
  }).join("");

  // Plain group (not nested details) so these controls stay out of the closed
  // parent-details focus probe while remaining available when More ways is open.
  return `<div class="near-geo-layers" data-geography-layer-switcher role="group" aria-label="Boundary layers">
      <div class="near-geo-layers-primary">${primary}</div>
      <div class="near-geo-more-boundaries" role="group" aria-label="${esc(GEOGRAPHY_SHELL_MORE_BOUNDARIES_LABEL)}">
        <span class="near-geo-more-boundaries-label">${esc(GEOGRAPHY_SHELL_MORE_BOUNDARIES_LABEL)}</span>
        <div class="near-geo-layers-more">${more}</div>
      </div>
    </div>`;
}

function areaEntryLinkHtml(entry, {
  base = "/near-you/",
  surface = GEOGRAPHY_NAVIGATION_SURFACE_MAP,
  countsByKey = null,
} = {}) {
  const href = geographyNavigationUrlFromState({
    ok: true,
    geo: `${entry.type}:${entry.id}`,
    key: entry.key,
    type: entry.type,
    id: entry.id,
    surface,
  }, { base });
  const count = countsByKey && Object.prototype.hasOwnProperty.call(countsByKey, entry.key)
    ? countsByKey[entry.key]
    : null;
  const countMarkup = count == null ? "" : `<strong>${esc(count)}</strong>`;
  const specialAttr = entry.is_special_use ? ' data-geography-special-use="true"' : "";
  const boroughAttr = entry.borough ? ` data-geography-borough="${esc(entry.borough)}"` : "";
  return `<li><a data-map-area="${esc(entry.id)}" data-geography-key="${esc(entry.key)}" data-geography-layer="${esc(entry.type)}"${specialAttr}${boroughAttr} href="${esc(href)}"><span>${esc(entry.label)}</span>${countMarkup}</a></li>`;
}

export function geographyShellDirectoryFilterHtml({
  action = "/near-you/",
  value = "",
} = {}) {
  const filters = geographyNavigationFilterParams(action);
  const target = new URL(action, "https://cityscroll.invalid");
  target.search = "";
  target.hash = "";
  const actionPath = /^[a-z][a-z\d+.-]*:\/\//i.test(action) ? target.toString() : target.pathname;
  const hidden = [...filters]
    .filter(([key]) => key !== GEOGRAPHY_SHELL_DIRECTORY_FILTER_PARAM)
    .map(([key, filterValue]) => `<input type="hidden" name="${esc(key)}" value="${esc(filterValue)}">`)
    .join("");
  return `<form class="near-area-directory-filter" method="get" action="${esc(actionPath)}" data-geography-directory-filter>${hidden}
      <label for="near-area-directory-filter">${esc(GEOGRAPHY_SHELL_DIRECTORY_FILTER_LABEL)}</label>
      <div class="near-area-directory-filter-row">
        <input id="near-area-directory-filter" name="${esc(GEOGRAPHY_SHELL_DIRECTORY_FILTER_PARAM)}" type="search" value="${esc(value)}" placeholder="e.g. Greenpoint" autocomplete="off" enterkeyhint="search">
        <button type="submit">Filter</button>
      </div>
    </form>`;
}

/**
 * Grouped searchable residential directory with an explicit special-use option.
 * Falls back to a flat list for non-NTA layers.
 */
export function geographyShellAreasListHtml(entriesOrDirectory, {
  activeType = "nta2020",
  base = "/near-you/",
  surface = GEOGRAPHY_NAVIGATION_SURFACE_MAP,
  countsByKey = null,
  query = "",
  directory = null,
} = {}) {
  const projection = directory || (
    entriesOrDirectory
    && typeof entriesOrDirectory === "object"
    && Array.isArray(entriesOrDirectory.residential)
      ? entriesOrDirectory
      : null
  );
  const linkOpts = { base, surface, countsByKey };

  if (projection && activeType === "nta2020") {
    const filterValue = query || projection.query || "";
    const groupsMarkup = (projection.groups || []).map((group) => {
      const items = (group.entries || []).map((entry) => areaEntryLinkHtml(entry, linkOpts)).join("");
      if (!items) return "";
      const heading = group.borough
        ? `<h4 class="near-area-borough">${esc(group.borough)}</h4>`
        : "";
      return `<section class="near-area-borough-group" data-geography-borough-group="${esc(group.borough || "")}">
            ${heading}
            <ol class="near-area-list">${items}</ol>
          </section>`;
    }).join("");
    const specialItems = (projection.special_use || [])
      .map((entry) => areaEntryLinkHtml(entry, linkOpts))
      .join("");
    const specialBlock = `<details class="near-area-special-use" data-geography-special-use-directory>
            <summary>${esc(GEOGRAPHY_SHELL_SPECIAL_USE_SUMMARY)}</summary>
            <p class="near-area-special-use-note">${esc(GEOGRAPHY_SHELL_SPECIAL_USE_NOTE)}</p>
            <ol class="near-area-list near-area-special-use-list">${specialItems || "<li>No special-use areas match this filter.</li>"}</ol>
          </details>`;
    const emptyMarkup = projection.empty
      ? `<p class="near-area-directory-empty" data-geography-directory-empty role="status">${esc(GEOGRAPHY_SHELL_DIRECTORY_EMPTY)}</p>`
      : "";
    const matchedResidential = projection.residential?.length ?? 0;
    const summary = filterValue
      ? `<p class="near-area-directory-summary" data-geography-directory-summary>Showing ${matchedResidential} of ${projection.residential_total} neighborhoods.</p>`
      : `<p class="near-area-directory-summary" data-geography-directory-summary>${projection.residential_total} neighborhoods, listed by borough.</p>`;
    // Keep the long link list behind a closed disclosure so keyboard users reach
    // Browse records and later page actions without tabbing through every area.
    const openAttr = filterValue && matchedResidential > 0 && matchedResidential <= 12 ? " open" : "";
    const listBlock = `<details class="near-area-directory-list" data-geography-directory-list${openAttr}>
            <summary>${esc(GEOGRAPHY_SHELL_DIRECTORY_LIST_SUMMARY)}</summary>
            <div class="near-area-directory-groups">${groupsMarkup}</div>
          </details>`;
    return `<div class="near-area-panel near-area-directory" id="near-area-list" data-geography-areas data-geography-directory="residential" data-geography-layer="${esc(activeType)}">
          <h3>${esc(GEOGRAPHY_SHELL_AREAS_HEADING)}</h3>
          ${geographyShellDirectoryFilterHtml({ action: base, value: filterValue })}
          ${summary}
          ${emptyMarkup}
          ${listBlock}
          ${specialBlock}
        </div>`;
  }

  const entries = Array.isArray(entriesOrDirectory) ? entriesOrDirectory : (projection?.residential || []);
  const items = (entries || []).map((entry) => areaEntryLinkHtml(entry, linkOpts)).join("");
  return `<div class="near-area-panel" id="near-area-list" data-geography-areas data-geography-layer="${esc(activeType)}">
          <h3>${esc(GEOGRAPHY_SHELL_AREAS_HEADING)}</h3>
          <ol class="near-area-list">${items || "<li>No areas match this layer.</li>"}</ol>
        </div>`;
}

export function geographyShellSearchFormHtml({
  action = "/near-you/",
  value = "",
  category = null,
} = {}) {
  // On the unselected entry the label also names the category the local
  // Map / Local records views show, so it never reads as every record type.
  const label = category
    ? `Find local <strong data-near-entry-category>${esc(category)}</strong> by address or place`
    : esc(GEOGRAPHY_SHELL_SEARCH_LABEL);
  const filters = geographyNavigationFilterParams(action);
  const target = new URL(action, "https://cityscroll.invalid");
  target.search = "";
  target.hash = "";
  const actionPath = /^[a-z][a-z\d+.-]*:\/\//i.test(action) ? target.toString() : target.pathname;
  const hidden = [...filters].map(([key, value]) => `<input type="hidden" name="${esc(key)}" value="${esc(value)}">`).join("");
  return `<form class="near-geo-search" method="get" action="${esc(actionPath)}" data-geography-search>${hidden}
      <label for="near-geo-search-input">${label}</label>
      <div class="near-geo-search-row">
        <input id="near-geo-search-input" name="neighborhood" type="search" value="${esc(value)}" placeholder="${esc(GEOGRAPHY_SHELL_SEARCH_PLACEHOLDER)}" autocomplete="street-address" enterkeyhint="search">
        <button type="submit">Search</button>
      </div>
    </form>`;
}

/**
 * Links from the unselected entry to the established citywide collections:
 * each Browse record family, the Browse landing and record search. These are
 * plain server-rendered anchors, so they work before and without the map.
 */
export function geographyShellCollectionEntryHtml({ siteBase = "" } = {}) {
  const base = String(siteBase || "").replace(/\/$/, "");
  const link = (route, label, kind, familyId = null) => `<li><a href="${esc(`${base}${route}`)}" data-near-collection="${esc(kind)}"${familyId ? ` data-browse-family="${esc(familyId)}"` : ""}>${esc(label)}</a></li>`;
  const families = GEOGRAPHY_SHELL_RECORD_FAMILIES
    .map((family) => link(family.route, family.label, "family", family.id))
    .join("");
  return `<nav class="near-collection-entry" aria-labelledby="near-collection-entry-heading" data-near-collection-entry>
        <h2 id="near-collection-entry-heading">${esc(GEOGRAPHY_SHELL_COLLECTIONS_HEADING)}</h2>
        <ul class="near-collection-links">${families}${link(GEOGRAPHY_SHELL_BROWSE_ALL_ROUTE, GEOGRAPHY_SHELL_BROWSE_ALL_LABEL, "browse-all")}${link(GEOGRAPHY_SHELL_SEARCH_ALL_ROUTE, GEOGRAPHY_SHELL_SEARCH_ALL_LABEL, "search")}</ul>
      </nav>`;
}

/**
 * A few neighborhoods to start from before a place is chosen. Each suggestion
 * is a plain link that opens that neighborhood's Records list with the page's
 * current filters, labeled with the count that list shows. Nothing renders
 * when no neighborhood qualifies.
 */
export function geographyShellPlaceSuggestionsHtml(suggestions = [], {
  base = "/near-you/",
  lens = null,
  noun = "records",
  singularNoun = "record",
} = {}) {
  const items = (suggestions || []).filter((entry) => entry?.key && Number.isFinite(entry.count) && entry.count > 0)
    .map((entry) => {
      const type = String(entry.key).split(":")[1] || "nta2020";
      const id = entry.id || String(entry.key).split(":").slice(2).join(":");
      const href = geographyNavigationUrlFromState({
        ok: true,
        geo: `${type}:${id}`,
        key: entry.key,
        type,
        id,
        surface: GEOGRAPHY_NAVIGATION_SURFACE_RECORDS,
        lens,
      }, { base });
      const countLabel = `${entry.count} ${entry.count === 1 ? singularNoun : noun}`;
      return `<li><a href="${esc(href)}" data-near-place-suggestion="${esc(id)}" data-geography-key="${esc(entry.key)}" data-count="${esc(entry.count)}"><span>${esc(entry.label)}</span> <span>(${esc(countLabel)})</span></a></li>`;
    });
  if (!items.length) return "";
  return `<nav class="near-place-suggestions" aria-labelledby="near-place-suggestions-heading" data-near-place-suggestions>
      <h2 id="near-place-suggestions-heading">${esc(`Neighborhoods with mapped ${noun}`)}</h2>
      <ul class="near-place-suggestion-links">${items.join("")}</ul>
    </nav>`;
}

/**
 * Inline next steps after an address, place or location entry fails, placed
 * beside the entry status. Action ids come from the entry module's recovery
 * plan: Retry and Enter an address are buttons the map island binds; every
 * NYC record is an ordinary link.
 */
export function geographyShellEntryRecoveryHtml(actions = [], { siteBase = "" } = {}) {
  const base = String(siteBase || "").replace(/\/$/, "");
  const controls = {
    retry: `<button type="button" data-near-entry-recovery-action="retry">${esc(GEOGRAPHY_SHELL_ENTRY_RETRY_LABEL)}</button>`,
    enter_address: `<button type="button" data-near-entry-recovery-action="enter_address">${esc(GEOGRAPHY_SHELL_ENTER_ADDRESS_LABEL)}</button>`,
    browse_all: `<a href="${esc(`${base}${GEOGRAPHY_SHELL_BROWSE_ALL_ROUTE}`)}" data-near-entry-recovery-action="browse_all">${esc(GEOGRAPHY_SHELL_BROWSE_ALL_LABEL)}</a>`,
  };
  const items = (actions || []).map((action) => controls[action]).filter(Boolean);
  if (!items.length) return "";
  return `<div class="near-place-actions near-entry-recovery" role="group" aria-label="${esc(GEOGRAPHY_SHELL_ENTRY_RECOVERY_LABEL)}" data-near-entry-recovery>${items.join("")}</div>`;
}

/**
 * Entry chrome for a fresh, unselected Near You page: heading, search, location,
 * the Map / Local records switch for the current category, the citywide
 * collection links, and the layer switcher.
 */
export function renderGeographyShellEntry({
  canonicalBase = "/near-you/",
  surface = GEOGRAPHY_NAVIGATION_DEFAULT_SURFACE,
  activeType = "nta2020",
  searchValue = "",
  recordsHref = null,
  listHref = null,
  watchHref = null,
  shareHref = null,
  followDiscoveryHtml = "",
  emailUpdatesHtml = "",
  siteBase = "",
  categoryLabel = GEOGRAPHY_SHELL_DEFAULT_CATEGORY_LABEL,
} = {}) {
  const category = String(categoryLabel || GEOGRAPHY_SHELL_DEFAULT_CATEGORY_LABEL);
  const browseHref = recordsHref || geographyNavigationUrlFromState({
    ok: true,
    surface: GEOGRAPHY_NAVIGATION_SURFACE_RECORDS,
  }, { base: canonicalBase });
  const mapHref = geographyNavigationUrlFromState({
    ok: true,
    surface: GEOGRAPHY_NAVIGATION_SURFACE_MAP,
  }, { base: canonicalBase });
  const actionLinks = [
    listHref ? `<a href="${esc(listHref)}">Open as a list</a>` : "",
    watchHref ? `<a href="${esc(watchHref)}">Watch these filters</a>` : "",
    shareHref ? `<a href="${esc(shareHref)}">Share this map</a>` : "",
  ].filter(Boolean).join("\n        ");
  const actions = actionLinks
    ? `<nav class="near-actions" aria-label="Map actions">
        ${actionLinks}
      </nav>`
    : "";
  // Local records and the one-shot location action stay outside the secondary
  // disclosure so the primary ways to enter a local scope remain immediately
  // available. The email-updates handoff sits in that same primary-controls row
  // so a person can reach Following onboarding above the fold without opening
  // "More ways to choose", while the phone viewport keeps the map's first-fold
  // visible height. Citywide collection links and secondary controls stay in
  // the disclosure. Nested details/summaries are avoided here: focusing a
  // parent summary can reveal an inner summary under the enhanced map canvas
  // and fail the focus-not-obscured gate.
  return `<section class="near-geo-entry" aria-labelledby="near-geo-heading" data-geography-entry>
      <h1 id="near-geo-heading">${esc(GEOGRAPHY_SHELL_HEADING)}</h1>
      ${geographyShellSearchFormHtml({ action: shareHref || canonicalBase, value: searchValue, category })}
      <div class="near-geo-primary-controls">
        <nav class="near-surface-switch" aria-label="${esc(`Show local ${category} as`)}" data-near-surface-switch>
          <a class="near-surface-link${surface === GEOGRAPHY_NAVIGATION_SURFACE_MAP ? " is-active" : ""}" href="${esc(mapHref)}" data-near-surface="${GEOGRAPHY_NAVIGATION_SURFACE_MAP}"${surface === GEOGRAPHY_NAVIGATION_SURFACE_MAP ? ' aria-current="true"' : ""}>Map</a>
          <a class="near-surface-link${surface === GEOGRAPHY_NAVIGATION_SURFACE_RECORDS ? " is-active" : ""}" href="${esc(browseHref)}" data-near-surface="${GEOGRAPHY_NAVIGATION_SURFACE_RECORDS}"${surface === GEOGRAPHY_NAVIGATION_SURFACE_RECORDS ? ' aria-current="true"' : ""}>${esc(GEOGRAPHY_SHELL_LOCAL_RECORDS_LABEL)}</a>
        </nav>
        ${emailUpdatesHtml || renderHomeEmailEntryHtml({ explain: false })}
        <div class="near-place-actions near-geo-actions">
          <button type="button" class="js-only near-location-action" data-use-location hidden>${esc(GEOGRAPHY_SHELL_USE_LOCATION_LABEL)}</button>
        </div>
      </div>
      <p class="near-map-status" data-map-status aria-live="polite"></p>
      <details class="near-entry-secondary">
        <summary>More ways to choose</summary>
        ${geographyShellCollectionEntryHtml({ siteBase })}
        <div class="near-place-actions">
          <a href="#near-area-list">Browse the area list</a>
        </div>
        ${geographyShellLayerSwitcherHtml({ activeType, base: canonicalBase, surface })}
        <div class="near-map-secondary" role="group" aria-label="Follow or share">
          <span class="near-map-secondary-label">Follow or share</span>
          ${actions}
          ${followDiscoveryHtml || ""}
        </div>
      </details>
    </section>`;
}

/** Surface switch for selected-place routes (Map / Browse records). */
export function renderGeographyShellSurfaceSwitch({
  canonicalBase = "/near-you/",
  surface = GEOGRAPHY_NAVIGATION_DEFAULT_SURFACE,
  geo = null,
  recordsLabel = GEOGRAPHY_SHELL_BROWSE_RECORDS_LABEL,
  recordsCount = null,
  compare = null,
  lens = null,
  drawer = null,
  focus = null,
} = {}) {
  const mapHref = geographyNavigationUrlFromState({
    ok: true,
    geo,
    compare,
    surface: GEOGRAPHY_NAVIGATION_SURFACE_MAP,
    lens,
    drawer,
    focus,
  }, { base: canonicalBase });
  const recordsHref = geographyNavigationUrlFromState({
    ok: true,
    geo,
    compare,
    surface: GEOGRAPHY_NAVIGATION_SURFACE_RECORDS,
    lens,
    drawer,
    focus,
  }, { base: canonicalBase });
  const recordsText = recordsCount == null
    ? recordsLabel
    : `${recordsLabel} (${recordsCount})`;
  return `<nav class="near-surface-switch" aria-label="Near you view" data-near-surface-switch>
      <a class="near-surface-link${surface === GEOGRAPHY_NAVIGATION_SURFACE_MAP ? " is-active" : ""}" href="${esc(mapHref)}" data-near-surface="${GEOGRAPHY_NAVIGATION_SURFACE_MAP}"${surface === GEOGRAPHY_NAVIGATION_SURFACE_MAP ? ' aria-current="true"' : ""}>Map</a>
      <a class="near-surface-link${surface === GEOGRAPHY_NAVIGATION_SURFACE_RECORDS ? " is-active" : ""}" href="${esc(recordsHref)}" data-near-surface="${GEOGRAPHY_NAVIGATION_SURFACE_RECORDS}"${surface === GEOGRAPHY_NAVIGATION_SURFACE_RECORDS ? ' aria-current="true"' : ""}>${esc(recordsText)}</a>
    </nav>`;
}

export function resolveShellSurface(raw, { hasExplicitSurface = false, hasPlace = false } = {}) {
  if (raw === GEOGRAPHY_NAVIGATION_SURFACE_RECORDS || raw === "list") {
    return GEOGRAPHY_NAVIGATION_SURFACE_RECORDS;
  }
  if (raw === GEOGRAPHY_NAVIGATION_SURFACE_MAP) return GEOGRAPHY_NAVIGATION_SURFACE_MAP;
  // Ordinary enhanced entry opens Map; selected-place routes keep Records leading
  // unless an explicit surface says otherwise.
  if (hasExplicitSurface) return GEOGRAPHY_NAVIGATION_DEFAULT_SURFACE;
  return hasPlace ? GEOGRAPHY_NAVIGATION_SURFACE_RECORDS : GEOGRAPHY_NAVIGATION_DEFAULT_SURFACE;
}

function srgbChannel(value) {
  const channel = Number(value) / 255;
  return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function parseHexColor(hex) {
  const raw = String(hex || "").replace("#", "").trim();
  if (!/^[0-9a-fA-F]{6}$/.test(raw)) return null;
  return [
    Number.parseInt(raw.slice(0, 2), 16),
    Number.parseInt(raw.slice(2, 4), 16),
    Number.parseInt(raw.slice(4, 6), 16),
  ];
}

export function relativeLuminance(hex) {
  const rgb = parseHexColor(hex);
  if (!rgb) return null;
  return 0.2126 * srgbChannel(rgb[0]) + 0.7152 * srgbChannel(rgb[1]) + 0.0722 * srgbChannel(rgb[2]);
}

/** WCAG contrast ratio between two hex colors. */
export function contrastRatio(foregroundHex, backgroundHex) {
  const left = relativeLuminance(foregroundHex);
  const right = relativeLuminance(backgroundHex);
  if (left == null || right == null) return null;
  const lighter = Math.max(left, right);
  const darker = Math.min(left, right);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Deterministic all-city residential label budget from viewport size.
 * Matches the binding 12–40 / 6–20 ranges; collision-aware rendering must stay inside.
 */
export function estimateNeighborhoodLabelBudget({ width, height } = {}) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  // ~11ch × 2 lines at 12px with halo padding ≈ 132×36 CSS px per label cell.
  const cell = 132 * 36;
  const usable = Math.max(0, (w - 48) * (h - 120));
  const estimate = Math.floor(usable / cell);
  if (w >= 1200) {
    return Object.freeze({
      estimate: Math.min(GEOGRAPHY_SHELL_LABEL_BUDGET.desktop.max, Math.max(GEOGRAPHY_SHELL_LABEL_BUDGET.desktop.min, estimate)),
      min: GEOGRAPHY_SHELL_LABEL_BUDGET.desktop.min,
      max: GEOGRAPHY_SHELL_LABEL_BUDGET.desktop.max,
    });
  }
  return Object.freeze({
    estimate: Math.min(GEOGRAPHY_SHELL_LABEL_BUDGET.narrow.max, Math.max(GEOGRAPHY_SHELL_LABEL_BUDGET.narrow.min, estimate)),
    min: GEOGRAPHY_SHELL_LABEL_BUDGET.narrow.min,
    max: GEOGRAPHY_SHELL_LABEL_BUDGET.narrow.max,
  });
}

/** True when text-max-width ems at the given size wrap to at most two lines for typical names. */
export function labelWrapsToAtMostTwoLines(textMaxWidthEm, { typicalChars = 18, charsPerEm = 2 } = {}) {
  const width = Number(textMaxWidthEm);
  if (!Number.isFinite(width) || width <= 0) return false;
  const charsPerLine = width * charsPerEm;
  return typicalChars / charsPerLine <= 2;
}
