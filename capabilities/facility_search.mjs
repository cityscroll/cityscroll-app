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
export const FACILITY_SEARCH_COVERAGE_STATE = "unknown";
export const FACILITY_SEARCH_PRODUCER_URL = "https://api.cityscroll.org/data/facility_history_lookup.json";
export const FACILITY_SEARCH_PUBLIC_PATH = "data/facility_search.json";
export const FACILITY_SEARCH_BRIEF_ROUTE_ROOT = "/wincitywork/";
export const FACILITY_SEARCH_BRIEF_PATH = "/wincitywork/patterns/investigate";
export const FACILITY_SEARCH_BRIEF_URL = `https://cityscroll.org${FACILITY_SEARCH_BRIEF_PATH}`;
export const FACILITY_SEARCH_CONSUMER_SCHEMA = "cityscroll.facility_search_consumer.v1";
export const FACILITY_HISTORY_PRODUCER_SCHEMA = "cityscroll.facility_history.v1";

export function facilityBriefPath(siteCode) {
  const code = facilitySearchClean(siteCode, 60);
  return code ? `${FACILITY_SEARCH_BRIEF_PATH}?site=${encodeURIComponent(code)}` : null;
}

export function isFacilityBriefHref(value) {
  const href = facilitySearchClean(value, 600);
  const prefix = `${FACILITY_SEARCH_BRIEF_URL}?site=`;
  return href.startsWith(prefix) && /^[A-Za-z0-9_-]+$/.test(href.slice(prefix.length));
}

export function facilityBriefHref(siteCode, base = FACILITY_SEARCH_BRIEF_URL) {
  const code = facilitySearchClean(siteCode, 60);
  return code ? `${base}?site=${encodeURIComponent(code)}` : null;
}

export function normalizeFacilityLookupQuery(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLocaleUpperCase("en-US")
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();
}

const FACILITY_SEARCH_TEXT_MAX_LENGTH = 8_000;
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
const FACILITY_SEARCH_ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const EMPTY_MATCH = Object.freeze({
  matched: false,
  source_keys: Object.freeze([]),
  aliases: Object.freeze([]),
  facility_refs: Object.freeze([]),
  facility_links: Object.freeze([]),
  coverage: Object.freeze({ state: FACILITY_SEARCH_COVERAGE_STATE }),
});
const PROJECTION_INDEX = new WeakMap();

function facilitySearchClean(value, max = 240) {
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
  if (facilitySearchClean(edge.status, 40) !== "accepted") return null;
  if (!EXACT_METHODS.has(edge?.relationship_evidence?.method)) return null;
  if (!facilitySearchClean(edge.record_id)) return null;
  if (!/^https:\/\/\S+$/.test(facilitySearchClean(edge.source_url, 600))) return null;
  if (!(edge.page === null || (Number.isInteger(edge.page) && edge.page >= 1))) return null;
  const observed = String(edge.observed_date ?? "").trim();
  if (!FACILITY_SEARCH_ISO_DATE.test(observed)) return null;
  const startRaw = String(edge.effective_interval?.start ?? "").trim();
  const endRaw = String(edge.effective_interval?.end ?? "").trim();
  const start = startRaw || null;
  const end = endRaw || null;
  if ((start && !FACILITY_SEARCH_ISO_DATE.test(start)) || (end && !FACILITY_SEARCH_ISO_DATE.test(end))) return null;
  if (start && end && start > end) return null;
  const namespace = facilitySearchClean(edge.id_namespace, 40);
  const value = normalizeFacilityKey(namespace, edge.source_identifier);
  if (!value) return null;
  const role = facilitySearchClean(edge.role, 40);
  if (!FACILITY_EDGE_ROLES.includes(role)) return null;
  if (EXCLUDED_ROLES.has(role) || !SOURCE_KEY_NAMESPACES.has(namespace)) {
    return Object.freeze({ ignored: true });
  }
  return Object.freeze({
    ignored: false,
    record_id: facilitySearchClean(edge.record_id),
    id_namespace: namespace,
    source_identifier: value,
    source_key: `${namespace}:${value}`,
    role,
    effective_interval: Object.freeze({ start, end }),
    source_url: facilitySearchClean(edge.source_url, 600),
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
      const value = facilitySearchClean(variant, 240);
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
    const namespace = facilitySearchClean(facility?.id_namespace, 40);
    const value = normalizeFacilityKey(namespace, facility?.source_identifier);
    if (!FACILITY_IDENTITY_NAMESPACES.includes(namespace) || !value
      || facilitySearchClean(facility?.facility_ref) !== `${namespace}:${value}`) {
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
      label: facilitySearchClean(facility?.label, 240) || null,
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
    input_revision: facilitySearchClean(history.input_revision) || null,
    source,
    coverage: Object.freeze({ state: FACILITY_SEARCH_COVERAGE_STATE }),
    counts,
    rows: Object.freeze(rows),
  });
}

function utf8Bytes(text) {
  if (typeof TextEncoder === "function") return new TextEncoder().encode(text);
  return Uint8Array.from(Buffer.from(text, "utf8"));
}

function sha256Bytes(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const k = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(data);
  buf[data.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000));
  view.setUint32(paddedLen - 4, bitLen >>> 0);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + k[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  }
  return h.map((value) => value.toString(16).padStart(8, "0")).join("");
}

function canonicalJsonValue(value) {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalJsonValue(value[key])]));
  }
  return value;
}

function releaseSealDigest(release) {
  const copy = { ...release };
  delete copy.content_sha256;
  return sha256Bytes(utf8Bytes(JSON.stringify(canonicalJsonValue(copy))));
}

function isFullFacilityRelease(input) {
  return Boolean(
    input && typeof input === "object" && !Array.isArray(input)
    && input.schema === FACILITY_HISTORY_PRODUCER_SCHEMA
    && Array.isArray(input.subjects) && Array.isArray(input.sites) && Array.isArray(input.edges),
  );
}

function siteCodeOf(value) {
  return facilitySearchClean(value, 80).toLocaleUpperCase("en-US");
}

function isoDateOrNull(value) {
  const text = facilitySearchClean(value, 40);
  return FACILITY_SEARCH_ISO_DATE.test(text) ? text : null;
}

function validReleaseRecord(record) {
  if (!record || typeof record !== "object") return false;
  if (!facilitySearchClean(record.record_id)) return false;
  if (!/^https:\/\/\S+$/.test(facilitySearchClean(record.source_url, 600))) return false;
  if (!(record.page === null || record.page === undefined || (Number.isInteger(record.page) && record.page >= 1))) return false;
  if (!FACILITY_SEARCH_ISO_DATE.test(facilitySearchClean(record.observed_date, 10))) return false;
  if (!Array.isArray(record.keys)) return false;
  const span = record.effective_interval || {};
  const start = facilitySearchClean(span.start, 10) || null;
  const end = facilitySearchClean(span.end, 10) || null;
  if ((start && !FACILITY_SEARCH_ISO_DATE.test(start)) || (end && !FACILITY_SEARCH_ISO_DATE.test(end))) return false;
  if (start && end && start > end) return false;
  return true;
}

function normalizeAddressQuery(value) {
  return facilitySearchClean(value, 240).toLocaleUpperCase("en-US").replace(/[.,#]/g, " ").replace(/\s+/g, " ").trim();
}

function projectionFromRelease(release) {
  if (typeof release.content_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(release.content_sha256)) {
    throw new Error("facility release content seal is missing");
  }
  if (releaseSealDigest(release) !== release.content_sha256) {
    throw new Error("facility release content seal does not match the bytes");
  }
  const sites = [];
  const seenSites = new Set();
  const bblOwners = new Map();
  for (const site of release.sites) {
    const siteCode = siteCodeOf(site?.site_code);
    if (!siteCode || seenSites.has(siteCode)) throw new Error(`facility release has duplicate or empty site code: ${site?.site_code}`);
    seenSites.add(siteCode);
    const bbl = facilitySearchClean(site?.bbl, 20) || null;
    if (bbl && !/^\d{10}$/.test(bbl)) throw new Error(`facility release site ${siteCode} has an invalid BBL`);
    if (bbl) {
      if (bblOwners.has(bbl)) throw new Error(`facility release allocates BBL ${bbl} to more than one site`);
      bblOwners.set(bbl, siteCode);
    }
    sites.push({ siteCode, bbl, address: facilitySearchClean(site?.address, 240) || null, site });
  }
  const subjects = new Map();
  for (const subject of release.subjects) {
    const id = facilitySearchClean(subject?.id, 200);
    if (!id || subjects.has(id)) throw new Error(`facility release has duplicate or empty subject: ${subject?.id}`);
    subjects.set(id, subject);
    const subjectSite = siteCodeOf(subject?.source_id) || (Array.isArray(subject?.codes) ? siteCodeOf(subject.codes[0]) : "");
    if (!subjectSite) continue;
    const site = sites.find((entry) => entry.siteCode === subjectSite);
    if (!site) throw new Error(`facility release subject ${id} has no site row`);
    const subjectBbls = Array.isArray(subject?.bbls) ? subject.bbls.map((value) => facilitySearchClean(value, 20)) : [];
    if (subjectBbls.some((value) => !/^\d{10}$/.test(value))) throw new Error(`facility release subject ${id} has an invalid BBL`);
    if (subjectBbls.length > 1) throw new Error(`facility release subject ${id} has more than one BBL`);
    if (subjectBbls.length === 1 && subjectBbls[0] !== site.bbl) {
      throw new Error(`facility release subject ${id} contradicts its site BBL`);
    }
  }
  for (const [bbl, siteCode] of bblOwners.entries()) {
    if (!sites.some((site) => site.siteCode === siteCode)) throw new Error(`facility release BBL ${bbl} names an unknown site`);
  }

  const facilityBySite = new Map();
  const facilities = [];
  for (const site of sites) {
    const subject = [...subjects.values()].find((item) => (
      siteCodeOf(item?.source_id) === site.siteCode
      || (Array.isArray(item?.codes) && item.codes.some((code) => siteCodeOf(code) === site.siteCode))
    ));
    const addresses = uniqueAliases([
      ...(site.address ? [{ namespace: "address", value: site.address }] : []),
      ...((subject?.addresses || []).map((value) => ({ namespace: "address", value: facilitySearchClean(value, 240) }))),
    ].filter((entry) => entry.value));
    const names = uniqueAliases((subject?.names || []).map((value) => ({ namespace: "operator", value: facilitySearchClean(value, 240) })).filter((entry) => entry.value));
    const facility = {
      facility_ref: `doe_site_id:${site.siteCode}`,
      id_namespace: "doe_site_id",
      source_identifier: site.siteCode,
      site_code: site.siteCode,
      label: facilitySearchClean(subject?.label, 240) || facilitySearchClean(site.siteCode, 240),
      addresses,
      names,
      bbl: site.bbl,
      cpc_keys: [],
      href: facilityBriefHref(site.siteCode),
      source_urls: [site.site?.address_source_url, site.site?.bbl_source_url].filter((value) => /^https:\/\/\S+$/.test(facilitySearchClean(value, 600))),
      edges: [],
    };
    facilityBySite.set(site.siteCode, facility);
    facilities.push(facility);
  }

  let rejectedEdges = 0;
  let ignoredEdges = 0;
  const records = Array.isArray(release.records) ? release.records : [];
  for (const record of records) {
    if (!validReleaseRecord(record)) {
      rejectedEdges += 1;
      continue;
    }
    const role = facilitySearchClean(record.role, 40);
    if (EXCLUDED_ROLES.has(role)) {
      ignoredEdges += 1;
      continue;
    }
    const keys = record.keys.filter((key) => key && SOURCE_KEY_NAMESPACES.has(facilitySearchClean(key.namespace, 40)) && normalizeFacilityKey(facilitySearchClean(key.namespace, 40), key.value));
    if (!keys.length) {
      rejectedEdges += 1;
      continue;
    }
    let matches = new Map();
    for (const key of keys) {
      const namespace = facilitySearchClean(key.namespace, 40);
      const normalized = normalizeFacilityKey(namespace, key.value);
      const sourceKey = `${namespace}:${normalized}`;
      if (namespace === "doe_site_id") {
        const facility = facilityBySite.get(sourceKey.slice("doe_site_id:".length));
        if (facility) matches.set(facility.facility_ref, facility);
      } else if (namespace === "bbl") {
        const owner = bblOwners.get(normalized);
        if (owner) matches.set(`doe_site_id:${owner}`, facilityBySite.get(owner));
      } else if (namespace === "address") {
        const matching = facilities.filter((facility) => facility.addresses.some((address) => (
          normalizeAddressQuery(address) === normalizeAddressQuery(normalized)
        )));
        if (matching.length === 1) matches.set(matching[0].facility_ref, matching[0]);
      }
    }
    if (matches.size !== 1) {
      rejectedEdges += 1;
      continue;
    }
    const facility = [...matches.values()][0];
    if (!facility) {
      rejectedEdges += 1;
      continue;
    }
    facility.edges.push(Object.freeze({
      record_id: facilitySearchClean(record.record_id),
      role: role || "site",
      effective_interval: Object.freeze({
        start: facilitySearchClean(record.effective_interval?.start, 10) || null,
        end: facilitySearchClean(record.effective_interval?.end, 10) || null,
      }),
      source_url: facilitySearchClean(record.source_url, 600),
      page: record.page ?? null,
      observed_date: facilitySearchClean(record.observed_date, 10),
      method: role === "site" && keys.some((key) => key.namespace === "doe_site_id") ? "site_record" : "exact_source_identifier",
    }));
    for (const key of keys) {
      const namespace = facilitySearchClean(key.namespace, 40);
      if (namespace === "cpc_key") {
        const value = facilitySearchClean(key.value, 240);
        if (value && !facility.cpc_keys.includes(value)) facility.cpc_keys.push(value);
      }
    }
  }

  const rows = [];
  const addRow = (namespace, value, facility, aliases) => {
    const normalized = normalizeFacilityKey(namespace, value);
    if (!normalized) return;
    const sourceKey = `${namespace}:${normalized}`;
    const existing = rows.find((row) => row.source_key === sourceKey);
    if (existing) return;
    rows.push(Object.freeze({
      source_key: sourceKey,
      id_namespace: namespace,
      source_identifier: normalized,
      facility_refs: Object.freeze([facility.facility_ref]),
      facility_links: Object.freeze([Object.freeze({
        facility_ref: facility.facility_ref,
        id_namespace: "doe_site_id",
        source_identifier: facility.site_code,
        status: "accepted",
        relationship_evidence: Object.freeze({ method: "exact_source_identifier" }),
      })]),
      aliases: aliases,
    }));
  };
  const aliasesFor = (facility) => Object.freeze(uniqueAliases([
    { namespace: "doe_site_id", value: facility.site_code },
    ...facility.cpc_keys.map((value) => ({ namespace: "cpc_key", value })),
    ...facility.addresses.map((value) => ({ namespace: "address", value })),
    ...(facility.bbl ? [{ namespace: "bbl", value: facility.bbl }] : []),
    ...facility.names.map((value) => ({ namespace: "operator", value })),
  ]));
  for (const facility of facilities) {
    const aliases = aliasesFor(facility);
    addRow("doe_site_id", facility.site_code, facility, aliases);
    for (const address of facility.addresses) addRow("address", address, facility, aliases);
    if (facility.bbl) addRow("bbl", facility.bbl, facility, aliases);
    for (const cpc of facility.cpc_keys) addRow("cpc_key", cpc, facility, aliases);
  }
  rows.sort((left, right) => left.source_key.localeCompare(right.source_key, "en-US"));
  facilities.sort((left, right) => left.facility_ref.localeCompare(right.facility_ref, "en-US"));

  const lookups = [];
  const seenLookups = new Set();
  for (const facility of facilities) {
    const rawQueries = [
      facility.site_code,
      ...(facility.bbl ? [facility.bbl] : []),
      ...facility.cpc_keys,
      ...facility.addresses,
      ...facility.names,
      facility.label,
    ];
    for (const query of rawQueries) {
      const cleaned = facilitySearchClean(query, 240);
      const normalized = normalizeFacilityLookupQuery(cleaned);
      if (!cleaned || !normalized) continue;
      const key = `${normalized}\u0000${facility.site_code}`;
      if (seenLookups.has(key)) continue;
      seenLookups.add(key);
      lookups.push(Object.freeze({
        query: cleaned,
        normalized_query: normalized,
        site_code: facility.site_code,
        facility_ref: facility.facility_ref,
        label: facility.label,
        href: facility.href,
      }));
    }
  }
  lookups.sort((left, right) => left.query.localeCompare(right.query, "en-US")
    || left.site_code.localeCompare(right.site_code, "en-US"));

  const indexedEdges = facilities.reduce((sum, facility) => sum + facility.edges.length, 0);
  const rowsForOutput = rows.map((row) => ({
    ...row,
    facility_refs: Object.freeze([...row.facility_refs]),
  }));
  const counts = Object.freeze({
    records: records.length,
    facilities: facilities.length,
    accepted_edges: indexedEdges,
    indexed_edges: indexedEdges,
    ignored_edges: ignoredEdges,
    rows: rowsForOutput.length,
    rejected_edges: rejectedEdges,
    unjoined_by_reason: Object.freeze(rejectedEdges ? { unknown_facility: rejectedEdges } : {}),
  });
  return Object.freeze({
    schema: FACILITY_SEARCH_SCHEMA,
    version: FACILITY_SEARCH_VERSION,
    receipt: FACILITY_SEARCH_RECEIPT,
    input_revision: facilitySearchClean(release.build_commit) || facilitySearchClean(release.release?.id) || null,
    producer_build_commit: facilitySearchClean(release.build_commit) || null,
    source: "release",
    coverage: Object.freeze({ state: FACILITY_SEARCH_COVERAGE_STATE }),
    counts,
    rows: Object.freeze(rowsForOutput),
    lookups: Object.freeze(lookups),
    facilities: Object.freeze(facilities.map((facility) => Object.freeze({
      facility_ref: facility.facility_ref,
      id_namespace: facility.id_namespace,
      source_identifier: facility.source_identifier,
      site_code: facility.site_code,
      label: facility.label,
      href: facility.href,
      bbl: facility.bbl,
      addresses: Object.freeze([...facility.addresses]),
      names: Object.freeze([...facility.names]),
      cpc_keys: Object.freeze([...facility.cpc_keys]),
      source_urls: Object.freeze([...facility.source_urls]),
    }))),
  });
}

export function buildFacilitySearchProjection(input) {
  if (typeof input === "string" || input instanceof Uint8Array || input instanceof ArrayBuffer) {
    const bytes = typeof input === "string" ? utf8Bytes(input) : input;
    return buildFacilitySearchConsumerBytes(bytes);
  }
  if (isFullFacilityRelease(input)) return projectionFromRelease(input);
  return projectionFromHistory(input);
}

export function buildFacilitySearchConsumerBytes(input, { buildCommit = null, producerUrl = FACILITY_SEARCH_PRODUCER_URL } = {}) {
  if (input == null) throw new Error("facility release bytes are required");
  let bytes;
  if (typeof input === "string") bytes = utf8Bytes(input);
  else if (input instanceof Uint8Array) bytes = input;
  else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
  else throw new Error("facility release input must be exact response bytes");
  if (!bytes.byteLength) throw new Error("facility release bytes are empty");
  const inputSha = sha256Bytes(bytes);
  let release;
  try {
    release = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("facility release bytes are not valid UTF-8 JSON");
  }
  if (!release || typeof release !== "object" || Array.isArray(release)) {
    throw new Error("facility release must be a JSON object");
  }
  if (release.schema !== FACILITY_HISTORY_PRODUCER_SCHEMA) {
    throw new Error(`unknown facility release schema: ${String(release.schema ?? "(missing)")}`);
  }
  const producerCommit = facilitySearchClean(release.build_commit, 40);
  if (!/^[a-f0-9]{40}$/.test(producerCommit)) {
    throw new Error("facility release build_commit must be a full lowercase git SHA");
  }
  const meta = release.release || {};
  if (meta.verified !== true || meta.fixture === true || meta.channel === "fixture") {
    throw new Error("facility release is not a verified production release");
  }
  if (release.group !== "facility_history" || release.member !== "facility-history-lookup"
    || release.served_path !== "data/facility_history_lookup.json") {
    throw new Error("facility release provenance does not name the facility_history group");
  }
  if (typeof release.content_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(release.content_sha256)) {
    throw new Error("facility release content seal is missing");
  }
  if (releaseSealDigest(release) !== release.content_sha256) {
    throw new Error("facility release content seal does not match the bytes");
  }
  const appCommit = /^[a-f0-9]{40}$/.test(String(buildCommit || "")) ? String(buildCommit) : producerCommit;
  const projection = projectionFromRelease(release);
  if (!projection.rows.length || !projection.lookups.length || !projection.facilities.length) {
    throw new Error("facility release projected zero rows");
  }
  return Object.freeze({
    schema: FACILITY_SEARCH_SCHEMA,
    version: FACILITY_SEARCH_VERSION,
    receipt: FACILITY_SEARCH_RECEIPT,
    consumer_schema: FACILITY_SEARCH_CONSUMER_SCHEMA,
    build_commit: appCommit,
    producer_build_commit: producerCommit,
    input_sha256: inputSha,
    input_bytes: bytes.byteLength,
    producer_url: producerUrl,
    input_revision: projection.input_revision,
    source: projection.source,
    coverage: projection.coverage,
    counts: projection.counts,
    rows: projection.rows,
    facilities: projection.facilities,
    lookups: projection.lookups,
  });
}

export function buildFacilitySearchConsumer(input, options = {}) {
  return buildFacilitySearchConsumerBytes(input, options);
}

export function facilityLookupsForQuery(consumer, query) {
  const wanted = normalizeFacilityLookupQuery(query);
  if (!wanted || !Array.isArray(consumer?.lookups)) return [];
  return consumer.lookups.filter((lookup) => lookup.normalized_query === wanted
    || normalizeFacilityLookupQuery(lookup.query) === wanted);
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
    const parts = Array.isArray(raw) ? raw : facilitySearchClean(raw, 600).split(/[;,]/);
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
    input_revision: facilitySearchClean(projection.input_revision) || null,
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
    .slice(0, FACILITY_SEARCH_TEXT_MAX_LENGTH);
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
