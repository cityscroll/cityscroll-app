/**
 * Accepted facility-history enrichment for canonical SearchDocuments.
 *
 * The projection indexes only accepted, dated, exact facility-history edges
 * into source-keyed rows. A native parcel or land document keeps its own object
 * reference, canonical route and coverage; facility identifiers, addresses and
 * planning keys become additive query aliases. Operator and vendor names never
 * join anything, and an unlinked or missing facility input leaves the native
 * document byte-identical.
 *
 * This capability imports no site/ or worker/ module and never fetches.
 */

import {
  FACILITY_EDGE_ROLES,
  FACILITY_HISTORY_SCHEMA,
  FACILITY_IDENTITY_NAMESPACES,
  buildFacilityHistories,
  normalizeFacilityKey,
  siteHistoryForRecord,
} from "./facility_history.mjs";
import { exactIdentifierVariants } from "./printed_identifiers.mjs";

export const FACILITY_SEARCH_SCHEMA = "cityscroll.facility_search.v1";
export const FACILITY_SEARCH_VERSION = 1;
export const FACILITY_SEARCH_RECEIPT = "facility_search_v1";
export const FACILITY_SEARCH_INPUT_PATH = "site/data/facility_history_lookup.json";
export const FACILITY_SEARCH_COVERAGE_STATE = "unknown";

const SEARCH_TEXT_MAX_LENGTH = 8_000;
const EXACT_METHODS = new Set(["site_record", "exact_source_identifier", "exact_address_and_parcel"]);
const SOURCE_KEY_NAMESPACES = new Set([
  ...FACILITY_IDENTITY_NAMESPACES,
  "cpc_key",
  "address",
  "bbl",
  "procurement_id",
]);
const ALIAS_NAMESPACES = new Set([...FACILITY_IDENTITY_NAMESPACES, "cpc_key", "address", "bbl"]);
const EXCLUDED_ROLES = new Set(["operator", "payment", "service_amount"]);
const ALIAS_ORDER = new Map([
  ["doe_site_id", 0],
  ["curated_site_anchor", 1],
  ["cpc_key", 2],
  ["address", 3],
  ["bbl", 4],
]);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const EMPTY_MATCH = Object.freeze({
  matched: false,
  source_keys: Object.freeze([]),
  aliases: Object.freeze([]),
  facility_refs: Object.freeze([]),
  facility_links: Object.freeze([]),
  coverage: Object.freeze({ state: FACILITY_SEARCH_COVERAGE_STATE }),
});
const PROJECTION_INDEX = new WeakMap();

function clean(value, max = 240) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function normalizedKey(namespace, value) {
  if (!SOURCE_KEY_NAMESPACES.has(namespace)) return null;
  const normalized = normalizeFacilityKey(namespace, value);
  return normalized ? { namespace, value: normalized, source_key: `${namespace}:${normalized}` } : null;
}

function validEdge(edge) {
  if (!edge || typeof edge !== "object") return null;
  if (clean(edge.status, 40) !== "accepted") return null;
  if (!EXACT_METHODS.has(edge?.relationship_evidence?.method)) return null;
  if (!clean(edge.record_id)) return null;
  if (!/^https:\/\/\S+$/.test(clean(edge.source_url, 600))) return null;
  if (!(edge.page === null || (Number.isInteger(edge.page) && edge.page >= 1))) return null;
  const observed = String(edge.observed_date ?? "").trim();
  if (!ISO_DATE.test(observed)) return null;
  const startRaw = String(edge.effective_interval?.start ?? "").trim();
  const endRaw = String(edge.effective_interval?.end ?? "").trim();
  const start = startRaw || null;
  const end = endRaw || null;
  if ((start && !ISO_DATE.test(start)) || (end && !ISO_DATE.test(end))) return null;
  if (start && end && start > end) return null;
  const namespace = clean(edge.id_namespace, 40);
  const value = normalizeFacilityKey(namespace, edge.source_identifier);
  if (!value) return null;
  const role = clean(edge.role, 40);
  if (!FACILITY_EDGE_ROLES.includes(role)) return null;
  if (EXCLUDED_ROLES.has(role) || !SOURCE_KEY_NAMESPACES.has(namespace)) {
    return Object.freeze({ ignored: true });
  }
  return Object.freeze({
    ignored: false,
    record_id: clean(edge.record_id),
    id_namespace: namespace,
    source_identifier: value,
    source_key: `${namespace}:${value}`,
    role,
    effective_interval: Object.freeze({ start, end }),
    source_url: clean(edge.source_url, 600),
    page: edge.page,
    observed_date: observed,
    method: edge.relationship_evidence.method,
  });
}

function compareAlias(left, right) {
  return (ALIAS_ORDER.get(left.namespace) ?? 9) - (ALIAS_ORDER.get(right.namespace) ?? 9)
    || left.value.localeCompare(right.value, "en-US");
}

function uniqueAliases(entries) {
  const seen = new Set();
  const output = [];
  for (const entry of [...entries].sort(compareAlias)) {
    const key = entry.value.toLocaleUpperCase("en-US");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    output.push(entry.value);
  }
  return Object.freeze(output);
}

function aliasesForFacility(facility) {
  const entries = [];
  for (const edge of facility.edges) {
    if (!ALIAS_NAMESPACES.has(edge.id_namespace)) continue;
    for (const variant of exactIdentifierVariants([edge.source_identifier])) {
      const value = clean(variant, 240);
      if (value) entries.push({ namespace: edge.id_namespace, value });
    }
  }
  return uniqueAliases(entries);
}

function resolveHistory(input) {
  if (input && Array.isArray(input.records)) {
    return { history: buildFacilityHistories(input), source: "records" };
  }
  if (input?.schema === FACILITY_HISTORY_SCHEMA && Array.isArray(input.facilities)) {
    return { history: input, source: "history" };
  }
  throw new Error("facility search input must name facility-history records or a facility-history result");
}

function projectionFromHistory(input) {
  const { history, source } = resolveHistory(input);
  const facilities = [];
  let rejectedEdges = 0;
  let ignoredEdges = 0;
  for (const facility of Array.isArray(history.facilities) ? history.facilities : []) {
    const namespace = clean(facility?.id_namespace, 40);
    const value = normalizeFacilityKey(namespace, facility?.source_identifier);
    if (!FACILITY_IDENTITY_NAMESPACES.includes(namespace) || !value
      || clean(facility?.facility_ref) !== `${namespace}:${value}`) {
      rejectedEdges += 1;
      continue;
    }
    const edges = [];
    for (const raw of Array.isArray(facility?.edges) ? facility.edges : []) {
      const edge = validEdge(raw);
      if (!edge) {
        rejectedEdges += 1;
        continue;
      }
      if (edge.ignored) {
        ignoredEdges += 1;
        continue;
      }
      edges.push(edge);
    }
    const hasSiteEdge = edges.some((edge) => (
      edge.id_namespace === namespace
      && edge.source_identifier === value
      && edge.role === "site"
      && edge.method === "site_record"
    ));
    if (!hasSiteEdge) {
      rejectedEdges += 1;
      continue;
    }
    facilities.push({
      facility_ref: `${namespace}:${value}`,
      id_namespace: namespace,
      source_identifier: value,
      label: clean(facility?.label, 240) || null,
      edges: Object.freeze(edges),
      aliases: aliasesForFacility({ edges }),
    });
  }
  facilities.sort((left, right) => left.facility_ref.localeCompare(right.facility_ref, "en-US"));

  const byKey = new Map();
  for (const facility of facilities) {
    for (const edge of facility.edges) {
      if (!SOURCE_KEY_NAMESPACES.has(edge.id_namespace)) continue;
      if (!byKey.has(edge.source_key)) {
        byKey.set(edge.source_key, {
          id_namespace: edge.id_namespace,
          source_identifier: edge.source_identifier,
          facility_refs: new Set(),
        });
      }
      byKey.get(edge.source_key).facility_refs.add(facility.facility_ref);
    }
  }

  const aliasesByRef = new Map(facilities.map((facility) => [facility.facility_ref, facility.aliases]));
  const rows = [...byKey.entries()]
    .sort(([left], [right]) => left.localeCompare(right, "en-US"))
    .map(([source_key, row]) => {
      const facilityRefs = [...row.facility_refs].sort((a, b) => a.localeCompare(b, "en-US"));
      const aliasEntries = [];
      for (const ref of facilityRefs) {
        const facility = facilities.find((item) => item.facility_ref === ref);
        if (!facility) continue;
        for (const alias of aliasesByRef.get(ref) || []) {
          if (aliasEntries.some((item) => item.toLocaleUpperCase("en-US") === alias.toLocaleUpperCase("en-US"))) continue;
          aliasEntries.push(alias);
        }
      }
      const links = facilityRefs.map((ref) => {
        const facility = facilities.find((item) => item.facility_ref === ref);
        return Object.freeze({
          facility_ref: ref,
          id_namespace: facility.id_namespace,
          source_identifier: facility.source_identifier,
          status: "accepted",
          relationship_evidence: Object.freeze({ method: "exact_source_identifier" }),
        });
      });
      return Object.freeze({
        source_key,
        id_namespace: row.id_namespace,
        source_identifier: row.source_identifier,
        facility_refs: Object.freeze(facilityRefs),
        facility_links: Object.freeze(links),
        aliases: Object.freeze(aliasEntries),
      });
    });

  const indexedEdges = facilities.reduce((sum, facility) => sum + facility.edges.length, 0);
  const counts = Object.freeze({
    records: Number(history.counts?.records ?? 0),
    facilities: facilities.length,
    accepted_edges: indexedEdges + ignoredEdges,
    indexed_edges: indexedEdges,
    ignored_edges: ignoredEdges,
    rows: rows.length,
    rejected_edges: rejectedEdges + Number(history.counts?.unjoined ?? 0),
    unjoined_by_reason: Object.freeze({ ...(history.counts?.unjoined_by_reason || {}) }),
  });
  return Object.freeze({
    schema: FACILITY_SEARCH_SCHEMA,
    version: FACILITY_SEARCH_VERSION,
    receipt: FACILITY_SEARCH_RECEIPT,
    input_revision: clean(history.input_revision) || null,
    source,
    coverage: Object.freeze({ state: FACILITY_SEARCH_COVERAGE_STATE }),
    counts,
    rows: Object.freeze(rows),
  });
}

export function buildFacilitySearchProjection(input) {
  return projectionFromHistory(input);
}

function collectParcelKeys(bbl) {
  const key = normalizedKey("bbl", bbl);
  return key ? [key] : [];
}

export function parcelFacilitySourceKeys(bbl) {
  return collectParcelKeys(bbl);
}

function collectLandKeys(row = {}) {
  const keys = new Map();
  const add = (namespace, value) => {
    const key = normalizedKey(namespace, value);
    if (key) keys.set(key.source_key, key);
  };
  for (const field of ["bbls", "parcel_ids", "footprint_bbls"]) {
    for (const value of Array.isArray(row?.[field]) ? row[field] : []) add("bbl", value);
  }
  for (const field of ["ulurp_numbers", "ceqr_number"]) {
    const raw = row?.[field];
    const parts = Array.isArray(raw) ? raw : clean(raw, 600).split(/[;,]/);
    for (const part of parts) add("cpc_key", part);
  }
  return [...keys.values()].sort((left, right) => left.source_key.localeCompare(right.source_key, "en-US"));
}

export function landFacilitySourceKeys(row = {}) {
  return collectLandKeys(row);
}

function projectionIndex(projection) {
  if (!projection || projection.schema !== FACILITY_SEARCH_SCHEMA
    || projection.version !== FACILITY_SEARCH_VERSION || !Array.isArray(projection.rows)) {
    return null;
  }
  if (PROJECTION_INDEX.has(projection)) return PROJECTION_INDEX.get(projection);
  const index = new Map(projection.rows.map((row) => [row.source_key, row]));
  PROJECTION_INDEX.set(projection, index);
  return index;
}

function matchFacilityProjection(projection, keys) {
  const index = projectionIndex(projection);
  if (!index) return EMPTY_MATCH;
  const wanted = new Map();
  for (const key of Array.isArray(keys) ? keys : []) {
    const normalized = normalizedKey(key?.namespace, key?.value);
    if (normalized && index.has(normalized.source_key)) wanted.set(normalized.source_key, index.get(normalized.source_key));
  }
  if (!wanted.size) return EMPTY_MATCH;
  const sourceKeys = [...wanted.keys()].sort((left, right) => left.localeCompare(right, "en-US"));
  const aliases = [];
  const links = new Map();
  const refs = new Set();
  for (const sourceKey of sourceKeys) {
    const row = wanted.get(sourceKey);
    for (const ref of row.facility_refs || []) refs.add(ref);
    for (const link of row.facility_links || []) links.set(link.facility_ref, link);
    for (const alias of row.aliases || []) {
      if (!aliases.some((item) => item.toLocaleUpperCase("en-US") === alias.toLocaleUpperCase("en-US"))) aliases.push(alias);
    }
  }
  const facilityRefs = [...refs].sort((left, right) => left.localeCompare(right, "en-US"));
  return Object.freeze({
    matched: facilityRefs.length > 0,
    source_keys: Object.freeze(sourceKeys),
    aliases: Object.freeze(aliases),
    facility_refs: Object.freeze(facilityRefs),
    facility_links: Object.freeze(facilityRefs.map((ref) => links.get(ref)).filter(Boolean)),
    coverage: Object.freeze({ state: FACILITY_SEARCH_COVERAGE_STATE }),
    input_revision: clean(projection.input_revision) || null,
  });
}

export function facilitySearchMatches(projection, keys) {
  return matchFacilityProjection(projection, keys);
}

function enrichDocument({
  facilitySearch = null,
  keys = [],
  searchText = "",
  provenance = {},
  parcelIds = [],
} = {}) {
  const match = matchFacilityProjection(facilitySearch, keys);
  if (!match.matched) return null;
  const search_text = [searchText, ...match.aliases]
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, SEARCH_TEXT_MAX_LENGTH);
  const siteHistory = siteHistoryForRecord({
    parcel_ids: Array.isArray(parcelIds) ? parcelIds : [],
    facility_links: match.facility_links,
  });
  const mergedProvenance = {
    ...(provenance && typeof provenance === "object" ? provenance : {}),
    ...(siteHistory ? { site_history: siteHistory } : {}),
    facility_search: {
      schema: FACILITY_SEARCH_SCHEMA,
      version: FACILITY_SEARCH_VERSION,
      receipt: FACILITY_SEARCH_RECEIPT,
      input_revision: match.input_revision,
      source_keys: match.source_keys,
      facility_refs: match.facility_refs,
      coverage: { state: FACILITY_SEARCH_COVERAGE_STATE },
    },
  };
  return { search_text, provenance: mergedProvenance };
}

export function enrichFacilitySearchDocument(options = {}) {
  return enrichDocument(options);
}
