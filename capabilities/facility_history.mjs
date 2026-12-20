/**
 * Facility history: dated, source-typed relationships between independent
 * public records and one physical facility.
 *
 * A facility is identified by a typed source identifier (for example a DOE
 * site ID). Every other record keeps its own identity; it is linked to a
 * facility only through an edge that names the ID namespace, source
 * identifier, effective interval, role, source URL, page, observed date and
 * the relationship evidence that justified the link. Nothing is merged.
 *
 * Boundaries:
 * - A record joins a facility only by an exact facility identifier, or by an
 *   exact address and parcel that were both in effect for that facility on the
 *   record's date. A parcel alone never selects a facility: a parcel may
 *   contain several facilities.
 * - A name never joins anything. A service amount or an operator-wide payment
 *   is never attached to a building by name, and an operator-scoped amount
 *   stays on the operator history.
 * - Conflicting or ambiguous evidence stays unjoined, with a named reason.
 *
 * This module is pure: no fetch, no I/O and no imports from `site/`.
 */

export const FACILITY_HISTORY_SCHEMA = "cityscroll.facility_history.v1";

/** Namespaces whose value identifies a facility on its own. */
export const FACILITY_IDENTITY_NAMESPACES = Object.freeze(["doe_site_id", "curated_site_anchor"]);

/** Every namespace an edge may carry. */
export const FACILITY_ID_NAMESPACES = Object.freeze([
  ...FACILITY_IDENTITY_NAMESPACES,
  "cpc_key",
  "address",
  "bbl",
  "procurement_id",
  "operator",
]);

export const FACILITY_EDGE_ROLES = Object.freeze([
  "site", "address", "parcel", "operator", "proposed_lease", "procurement", "service_amount", "payment",
]);

/** Roles that carry money. They never join a building without an exact key. */
const AMOUNT_ROLES = new Set(["service_amount", "payment"]);

export const FACILITY_RELATIONSHIP_METHODS = Object.freeze({
  site_record: "site_record",
  exact_source_identifier: "exact_source_identifier",
  exact_address_and_parcel: "exact_address_and_parcel",
});

export const FACILITY_UNJOINED_REASONS = Object.freeze([
  "invalid_record",
  "name_only",
  "operator_wide_amount",
  "parcel_only",
  "address_without_parcel",
  "no_exact_facility",
  "unknown_facility",
  "ambiguous_multiple_facilities",
  "conflicting_evidence",
]);

const facilityHistoryClean = (value, max = 240) => String(value ?? "")
  .normalize("NFKC")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, max);

const FACILITY_HISTORY_ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Normalize one key value inside its namespace. Returns null when unusable. */
export function normalizeFacilityKey(namespace, value) {
  const text = facilityHistoryClean(value);
  if (!text) return null;
  switch (namespace) {
    case "bbl": {
      const digits = text.replace(/\.0$/, "");
      return /^\d{10}$/.test(digits) ? digits : null;
    }
    case "address":
    case "operator":
      // Case, spacing and punctuation only. Street suffixes and names are not
      // rewritten: "Ave" and "Avenue" are different source strings.
      return text.toLocaleUpperCase("en-US").replace(/[.,#]/g, " ").replace(/\s+/g, " ").trim() || null;
    case "cpc_key":
    case "doe_site_id":
      return text.toLocaleUpperCase("en-US").replace(/[^A-Z0-9]/g, "") || null;
    default:
      return text;
  }
}

export function facilityRef(namespace, value) {
  return `${namespace}:${normalizeFacilityKey(namespace, value)}`;
}

/**
 * Site history over accepted exact parcel membership. This is the operation the
 * search producers already use; `site/search_identifier_support.mjs` re-exports
 * it unchanged for compatibility.
 */
export function siteHistoryForParcelIds(values) {
  const parcelIds = [...new Set((Array.isArray(values) ? values : [values])
    .map((value) => facilityHistoryClean(value, 20).replace(/\.0$/, ""))
    .filter((value) => /^\d{10}$/.test(value)))].sort();
  if (!parcelIds.length) return null;
  return {
    parcel_ids: parcelIds,
    href: `/parcels/${parcelIds[0]}/`,
    relation: "accepted_exact_parcel_membership",
  };
}

function interval(record) {
  const raw = record?.effective_interval || {};
  const start = facilityHistoryClean(raw.start, 10) || null;
  const end = facilityHistoryClean(raw.end, 10) || null;
  return { start, end };
}

function overlaps(a, b) {
  const aStart = a.start || "0000-00-00";
  const aEnd = a.end || "9999-12-31";
  const bStart = b.start || "0000-00-00";
  const bEnd = b.end || "9999-12-31";
  return aStart <= bEnd && bStart <= aEnd;
}

function recordProblems(record) {
  const problems = [];
  if (!facilityHistoryClean(record?.record_id)) problems.push("record_id");
  if (!FACILITY_EDGE_ROLES.includes(record?.role)) problems.push("role");
  if (!/^https:\/\/\S+$/.test(facilityHistoryClean(record?.source_url, 600))) problems.push("source_url");
  if (!FACILITY_HISTORY_ISO_DATE.test(facilityHistoryClean(record?.observed_date, 10))) problems.push("observed_date");
  if (!("page" in (record || {})) || !(record.page === null || (Number.isInteger(record.page) && record.page >= 1))) {
    problems.push("page");
  }
  const span = interval(record);
  if ((span.start && !FACILITY_HISTORY_ISO_DATE.test(span.start)) || (span.end && !FACILITY_HISTORY_ISO_DATE.test(span.end))
    || (span.start && span.end && span.start > span.end)) problems.push("effective_interval");
  for (const key of Array.isArray(record?.keys) ? record.keys : []) {
    if (!FACILITY_ID_NAMESPACES.includes(key?.namespace) || !normalizeFacilityKey(key.namespace, key.value)) {
      problems.push(`key:${facilityHistoryClean(key?.namespace, 40) || "?"}`);
    }
  }
  return problems;
}

function keysOf(record) {
  const keys = new Map();
  for (const key of Array.isArray(record?.keys) ? record.keys : []) {
    const value = normalizeFacilityKey(key.namespace, key.value);
    if (!value) continue;
    if (!keys.has(key.namespace)) keys.set(key.namespace, new Set());
    keys.get(key.namespace).add(value);
  }
  return keys;
}

function only(keys, namespace) {
  const values = keys.get(namespace);
  return values && values.size === 1 ? [...values][0] : null;
}

function identityKey(keys) {
  const found = [];
  for (const namespace of FACILITY_IDENTITY_NAMESPACES) {
    for (const value of keys.get(namespace) || []) found.push({ namespace, value });
  }
  return found;
}

function edge(record, { namespace, value, role, method, matched }) {
  return Object.freeze({
    record_id: facilityHistoryClean(record.record_id),
    id_namespace: namespace,
    source_identifier: value,
    role,
    effective_interval: Object.freeze(interval(record)),
    source_url: facilityHistoryClean(record.source_url, 600),
    page: record.page,
    observed_date: facilityHistoryClean(record.observed_date, 10),
    relationship_evidence: Object.freeze({ method, matched_keys: Object.freeze([...matched].sort()) }),
    status: "accepted",
  });
}

/** Facility site records establish dated address, parcel and operator edges. */
function seedFacilities(siteRecords) {
  const facilities = new Map();
  for (const record of siteRecords) {
    const keys = keysOf(record);
    const [identity] = identityKey(keys);
    const ref = `${identity.namespace}:${identity.value}`;
    if (!facilities.has(ref)) {
      facilities.set(ref, {
        facility_ref: ref,
        id_namespace: identity.namespace,
        source_identifier: identity.value,
        label: facilityHistoryClean(record.label) || null,
        edges: [],
        locations: [],
      });
    }
    const facility = facilities.get(ref);
    const matched = [ref];
    facility.edges.push(edge(record, { namespace: identity.namespace, value: identity.value, role: "site", method: "site_record", matched }));
    const address = only(keys, "address");
    const bbl = only(keys, "bbl");
    if (address) facility.edges.push(edge(record, { namespace: "address", value: address, role: "address", method: "site_record", matched }));
    if (bbl) facility.edges.push(edge(record, { namespace: "bbl", value: bbl, role: "parcel", method: "site_record", matched }));
    for (const operator of keys.get("operator") || []) {
      facility.edges.push(edge(record, { namespace: "operator", value: operator, role: "operator", method: "site_record", matched }));
    }
    facility.locations.push({ address, bbl, span: interval(record) });
  }
  return facilities;
}

function primaryKey(keys, role) {
  for (const namespace of ["cpc_key", "procurement_id"]) {
    const value = only(keys, namespace);
    if (value) return { namespace, value };
  }
  if (role === "operator" || role === "payment" || role === "service_amount") {
    const operator = only(keys, "operator");
    if (operator) return { namespace: "operator", value: operator };
  }
  return null;
}

/** Decide one non-site record. Returns { facility, method, matched } or { reason, candidates }. */
function placeRecord(record, keys, facilities) {
  const span = interval(record);
  const identities = identityKey(keys);
  const address = only(keys, "address");
  const bbl = only(keys, "bbl");
  if ((keys.get("address")?.size || 0) > 1 || (keys.get("bbl")?.size || 0) > 1) {
    return { reason: "conflicting_evidence", candidates: [] };
  }
  if (identities.length > 1) {
    return { reason: "conflicting_evidence", candidates: identities.map((key) => `${key.namespace}:${key.value}`).sort() };
  }
  if (identities.length === 1) {
    const ref = `${identities[0].namespace}:${identities[0].value}`;
    const facility = facilities.get(ref);
    if (!facility) return { reason: "unknown_facility", candidates: [ref] };
    // An exact facility key must not contradict the facility's own dated location.
    if (address || bbl) {
      const consistent = facility.locations.some((location) => overlaps(location.span, span)
        && (!address || location.address === address) && (!bbl || location.bbl === bbl));
      if (!consistent) return { reason: "conflicting_evidence", candidates: [ref] };
    }
    return { facility, method: "exact_source_identifier", matched: [ref] };
  }
  if (AMOUNT_ROLES.has(record.role) && facilityHistoryClean(record.amount_scope) === "operator") {
    return { reason: "operator_wide_amount", candidates: [] };
  }
  if (address && bbl) {
    const candidates = [...facilities.values()].filter((facility) => facility.locations.some((location) => (
      location.address === address && location.bbl === bbl && overlaps(location.span, span)
    )));
    if (candidates.length > 1) return { reason: "ambiguous_multiple_facilities", candidates: candidates.map((item) => item.facility_ref).sort() };
    if (!candidates.length) return { reason: "no_exact_facility", candidates: [] };
    return { facility: candidates[0], method: "exact_address_and_parcel", matched: [`address:${address}`, `bbl:${bbl}`] };
  }
  if (bbl) return { reason: "parcel_only", candidates: [] };
  if (address) return { reason: "address_without_parcel", candidates: [] };
  return { reason: "name_only", candidates: [] };
}

const byDate = (left, right) => (
  (left.effective_interval.start || "").localeCompare(right.effective_interval.start || "")
  || left.role.localeCompare(right.role)
  || left.record_id.localeCompare(right.record_id)
  || left.id_namespace.localeCompare(right.id_namespace)
  || left.source_identifier.localeCompare(right.source_identifier)
);

/**
 * Build site, parcel and operator histories from source records.
 *
 * @param {{ input_revision?: string, records?: object[] }} input
 */
export function buildFacilityHistories(input = {}) {
  const records = Array.isArray(input.records) ? input.records : [];
  const unjoined = [];
  const valid = [];
  for (const record of records) {
    const problems = recordProblems(record);
    if (problems.length) {
      unjoined.push({ record_id: facilityHistoryClean(record?.record_id) || null, role: record?.role ?? null, reason: "invalid_record", candidates: [], problems });
    } else {
      valid.push(record);
    }
  }
  const siteRecords = [];
  const otherRecords = [];
  for (const record of valid) {
    const keys = keysOf(record);
    if (record.role === "site") {
      if (identityKey(keys).length === 1) siteRecords.push(record);
      else unjoined.push({ record_id: facilityHistoryClean(record.record_id), role: "site", reason: identityKey(keys).length ? "conflicting_evidence" : "invalid_record", candidates: [], problems: [] });
    } else {
      otherRecords.push({ record, keys });
    }
  }
  const facilities = seedFacilities(siteRecords);
  const operatorRecords = new Map();
  for (const { record, keys } of otherRecords) {
    const placed = placeRecord(record, keys, facilities);
    if (placed.facility) {
      const key = primaryKey(keys, record.role) || { namespace: placed.facility.id_namespace, value: placed.facility.source_identifier };
      placed.facility.edges.push(edge(record, { ...key, role: record.role, method: placed.method, matched: placed.matched }));
      continue;
    }
    unjoined.push({ record_id: facilityHistoryClean(record.record_id), role: record.role, reason: placed.reason, candidates: placed.candidates, problems: [] });
    // Operator-scoped records stay navigable from the operator, never the building.
    const operator = only(keys, "operator");
    if (operator && (placed.reason === "operator_wide_amount" || placed.reason === "name_only")) {
      if (!operatorRecords.has(operator)) operatorRecords.set(operator, []);
      operatorRecords.get(operator).push(facilityHistoryClean(record.record_id));
    }
  }

  const facilityList = [...facilities.values()]
    .map((facility) => Object.freeze({
      facility_ref: facility.facility_ref,
      id_namespace: facility.id_namespace,
      source_identifier: facility.source_identifier,
      label: facility.label,
      edges: Object.freeze([...facility.edges].sort(byDate)),
    }))
    .sort((left, right) => left.facility_ref.localeCompare(right.facility_ref));

  const parcels = new Map();
  const operators = new Map();
  for (const facility of facilityList) {
    for (const item of facility.edges) {
      if (item.role === "parcel") {
        if (!parcels.has(item.source_identifier)) parcels.set(item.source_identifier, new Set());
        parcels.get(item.source_identifier).add(facility.facility_ref);
      }
      if (item.role === "operator") {
        if (!operators.has(item.source_identifier)) operators.set(item.source_identifier, new Set());
        operators.get(item.source_identifier).add(facility.facility_ref);
      }
    }
  }
  for (const operator of operatorRecords.keys()) if (!operators.has(operator)) operators.set(operator, new Set());

  const byReason = {};
  for (const item of unjoined) byReason[item.reason] = (byReason[item.reason] || 0) + 1;
  unjoined.sort((left, right) => String(left.record_id).localeCompare(String(right.record_id)));
  const acceptedEdges = facilityList.reduce((sum, facility) => sum + facility.edges.length, 0);

  return Object.freeze({
    schema: FACILITY_HISTORY_SCHEMA,
    input_revision: facilityHistoryClean(input.input_revision) || null,
    facilities: Object.freeze(facilityList),
    parcels: Object.freeze([...parcels.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([bbl, refs]) => Object.freeze({
      bbl,
      href: `/parcels/${bbl}/`,
      facility_refs: Object.freeze([...refs].sort()),
    }))),
    operators: Object.freeze([...operators.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([operator, refs]) => Object.freeze({
      operator,
      facility_refs: Object.freeze([...refs].sort()),
      // Operator-scoped amounts are listed here and are never transferred to a facility.
      operator_scoped_record_ids: Object.freeze([...(operatorRecords.get(operator) || [])].sort()),
    }))),
    unjoined: Object.freeze(unjoined.map((item) => Object.freeze({ ...item, candidates: Object.freeze(item.candidates) }))),
    counts: Object.freeze({
      records: records.length,
      facilities: facilityList.length,
      accepted_edges: acceptedEdges,
      unjoined: unjoined.length,
      unjoined_by_reason: Object.freeze(Object.fromEntries(Object.entries(byReason).sort(([a], [b]) => a.localeCompare(b)))),
    }),
  });
}

/**
 * Facility links for one source identifier, for retrieval and native links.
 * Only accepted, non-site edges qualify.
 */
export function facilityLinksForSourceIdentifier(history, namespace, value) {
  const wanted = normalizeFacilityKey(namespace, value);
  if (!wanted) return [];
  const links = [];
  for (const facility of history?.facilities || []) {
    for (const item of facility.edges) {
      if (item.status !== "accepted" || item.role === "site") continue;
      if (item.id_namespace !== namespace || item.source_identifier !== wanted) continue;
      links.push(Object.freeze({
        facility_ref: facility.facility_ref,
        id_namespace: facility.id_namespace,
        source_identifier: facility.source_identifier,
        status: "accepted",
        relationship_evidence: item.relationship_evidence,
      }));
    }
  }
  return links.sort((left, right) => left.facility_ref.localeCompare(right.facility_ref));
}

const ACCEPTED_LINK_METHODS = new Set(["exact_source_identifier", "exact_address_and_parcel"]);

/** Keep only facility links that may drive retrieval and native links. */
export function acceptedFacilityLinks(links) {
  const output = new Map();
  for (const link of Array.isArray(links) ? links : []) {
    if (link?.status !== "accepted") continue;
    if (!FACILITY_IDENTITY_NAMESPACES.includes(link.id_namespace)) continue;
    if (!ACCEPTED_LINK_METHODS.has(link?.relationship_evidence?.method)) continue;
    const value = normalizeFacilityKey(link.id_namespace, link.source_identifier);
    if (!value) continue;
    const ref = `${link.id_namespace}:${value}`;
    // Idempotent: the output is itself a valid input.
    output.set(ref, Object.freeze({
      facility_ref: ref,
      id_namespace: link.id_namespace,
      source_identifier: value,
      status: "accepted",
      relationship_evidence: Object.freeze({ method: link.relationship_evidence.method }),
    }));
  }
  return [...output.values()].sort((left, right) => left.facility_ref.localeCompare(right.facility_ref));
}

/**
 * Site history for a search document: the existing parcel history, plus the
 * accepted facility refs when present. With no accepted facility links the
 * result is exactly `siteHistoryForParcelIds(parcelIds)`.
 */
export function siteHistoryForRecord({ parcel_ids = [], facility_links = [] } = {}) {
  const parcels = siteHistoryForParcelIds(parcel_ids);
  const facilities = acceptedFacilityLinks(facility_links);
  if (!facilities.length) return parcels;
  return {
    ...(parcels || {}),
    facility_refs: facilities.map((item) => item.facility_ref),
    facility_relation: "accepted_facility_history_edge",
  };
}
