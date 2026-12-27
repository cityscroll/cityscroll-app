// Narrow schema-only cross-domain read contract.
//
// Exposes canonical subject-key parsers, typed link envelopes, and keyed
// read-model lookup over precomputed entity-intelligence payloads. Cross-dataset
// graph building and procurement reconciliation heuristics do not live here.

import {
  agencyCanonicalId,
  canonicalAgency,
  vendorStem,
} from "../normalizers/index.mjs";
import {
  formatSubjectRef,
  makeSubjectLink,
  parseSubjectRef,
  SUBJECT_LINK_METHOD,
  SUBJECT_LINK_METHOD_VERSION,
} from "../../worker/src/lib/subject_registry.mjs";

export const CROSS_DOMAIN_OBJECT_LINK_VERSION = "cross_domain_object_link_v2";
export const DEFAULT_PASSPORT_CONTRACT_GRAPH_CAP = 20000;
export const CROSS_DOMAIN_METHOD = "cross_domain_identity_v2";
export const CROSS_DOMAIN_METHOD_VERSION = "2.0.0";
export const AGENCY_METHOD = "agency_canonical_v1";
export const AGENCY_METHOD_VERSION = "1";
export const PIN_METHOD = "pin_authority_key_v1";
export const PIN_METHOD_VERSION = "1";
export const CONTRACT_METHOD = "contract_id_join_v1";
export const CONTRACT_METHOD_VERSION = "1";
export const PAYMENT_METHOD = "checkbook_payment_v1";
export const PAYMENT_METHOD_VERSION = "1";
export const MEETING_LAND_ULURP_METHOD = "exact_ulurp_token_v1";
export const MEETING_LAND_ULURP_METHOD_VERSION = "1";
export const MEETING_LAND_ZAP_METHOD = "zap_project_ref_v1";
export const MEETING_LAND_ZAP_METHOD_VERSION = "1";

export const EXACT_KEY_EDGE_TIER = "deterministic_exact_key";
export const EXACT_KEY_EDGE_TIER_VERSION = "1";

export const CROSS_DOMAIN_DOMAINS = Object.freeze([
  "money",
  "land",
  "property",
  "rules",
  "meetings",
  "people",
  "franchise",
]);

export const CROSS_DOMAIN_LINK_TYPES = Object.freeze({
  implemented_by_contract: {
    description: "Statutory mandate is implemented through an evidence-linked procurement contract",
    domains: Object.freeze(["money"]),
    registry: true,
  },
  published_by_agency: {
    description: "Procurement / property / rules / hearing notice published by an agency",
    domains: Object.freeze(["money", "property", "rules", "meetings"]),
    registry: true,
  },
  named_vendor: {
    description: "Procurement notice names a vendor",
    domains: Object.freeze(["money"]),
    registry: true,
  },
  named_owner: {
    description: "Property disposition notice names a winning bidder / grantee",
    domains: Object.freeze(["property"]),
    registry: true,
  },
  named_developer: {
    description: "Property disposition notice explicitly names the project developer",
    domains: Object.freeze(["property"]),
    registry: false,
  },
  sits_on_parcel: {
    description: "Property notice or land project sits on an exact BBL",
    domains: Object.freeze(["property", "land"]),
    registry: true,
  },
  parcel_links_project: {
    description: "Property disposition notice shares an exact BBL with a ZAP project",
    domains: Object.freeze(["property"]),
    registry: true,
  },
  applicant_agency: {
    description: "Land project primary applicant resolves to an agency",
    domains: Object.freeze(["land"]),
    registry: false,
  },
  applicant_vendor: {
    description: "Land project primary applicant resolves to a vendor stem",
    domains: Object.freeze(["land"]),
    registry: false,
  },
  hosts_meeting: {
    description: "Agency hosts or is the body of a meeting/hearing notice",
    domains: Object.freeze(["meetings"]),
    registry: false,
  },
  issued_rule: {
    description: "Agency issued a rule item (NYC Rules / Agency Rules notice)",
    domains: Object.freeze(["rules"]),
    registry: false,
  },
  votes_as_official: {
    description: "Person-level vote retained for an official entity",
    domains: Object.freeze(["people"]),
    registry: false,
  },
  sited_on_parcel: {
    description: "Land project is sited on a published tax lot (BBL) via ZAP BBL",
    domains: Object.freeze(["land"]),
    registry: false,
  },
  procurement_sited_on_parcel: {
    description: "Procurement notice or contract has accepted physical-site evidence on an exact parcel",
    domains: Object.freeze(["money"]),
    registry: false,
  },
  decides_land_project: {
    description: "Compatibility projection of an exact meeting-to-land-project link.",
    domains: Object.freeze(["meetings"]),
    registry: false,
  },
  about_project: {
    description: "A meeting or notice concerns a land project through an exact project, application, or ULURP reference",
    domains: Object.freeze(["meetings"]),
    registry: false,
  },
  reviews_project: {
    description: "A hearing or review proceeding concerns a land project through an exact project, application, or ULURP reference",
    domains: Object.freeze(["meetings"]),
    registry: false,
  },
  shares_authority_key: {
    description: "Notice or contract shares a structured PIN/EPIN authority key",
    domains: Object.freeze(["money"]),
    registry: true,
  },
  references_contract: {
    description: "Award notice references a Checkbook/PASSPort contract id",
    domains: Object.freeze(["money"]),
    registry: true,
  },
  paid_to_vendor: {
    description: "Checkbook spending payment is paid to a vendor (payee)",
    domains: Object.freeze(["money"]),
    registry: false,
  },
  payment_on_contract: {
    description: "Spending document is drawn on a contract id (alias of paid_under)",
    domains: Object.freeze(["money"]),
    registry: false,
  },
  contract_published_by_agency: {
    description: "Registered contract subject is published by an agency (award link)",
    domains: Object.freeze(["money"]),
    registry: false,
  },
  corroborates_contract: {
    description: "Checkbook contract is corroborated by a PASSPort contract through a strict key",
    domains: Object.freeze(["money"]),
    registry: false,
  },
  named_franchisee: {
    description: "Franchise or concession notice names a firm counterparty (franchisee / concessionaire / licensee)",
    domains: Object.freeze(["franchise"]),
    registry: false,
  },
  reviews_franchise: {
    description: "Agency hosts or publishes a franchise/concession review notice",
    domains: Object.freeze(["franchise"]),
    registry: false,
  },
});

const DOMAIN_SET = new Set(CROSS_DOMAIN_DOMAINS);
const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

export function normalizeBbl(value) {
  let s = clean(value).replace(/\.0$/, "");
  if (!s) return null;
  if (/^\d+$/.test(s) && s.length < 10) s = s.padStart(10, "0");
  if (/^\d{10}$/.test(s)) return s;
  const digits = s.replace(/\D/g, "");
  if (/^\d{10}$/.test(digits)) return digits;
  if (/^\d+$/.test(digits) && digits.length < 10) {
    const padded = digits.padStart(10, "0");
    return /^\d{10}$/.test(padded) ? padded : null;
  }
  return null;
}

export function resolveParcelSubject(bbl) {
  const id = normalizeBbl(bbl);
  if (!id) return null;
  const ref = formatSubjectRef("parcel", id);
  if (!ref) return null;
  return { ref, bbl: id };
}

export function resolveAgencySubject(name) {
  const raw = clean(name);
  if (!raw) return null;
  const { canonical_id, canonical_name } = canonicalAgency(raw);
  if (!canonical_id) return null;
  const ref = formatSubjectRef("agency", `id:${canonical_id}`);
  if (!ref) return null;
  return { ref, canonical_id, canonical_name: canonical_name || raw, input: raw };
}

export function resolveVendorSubject(name) {
  const raw = clean(name);
  if (!raw) return null;
  const stem = vendorStem(raw);
  if (!stem || stem.length < 3) return null;
  const ref = formatSubjectRef("vendor", `stem:${encodeURIComponent(stem)}`);
  if (!ref) return null;
  return { ref, stem, display_name: raw };
}

export function makeProvenance(input = {}) {
  const source_system = clean(input.source_system || input.system);
  const source_record_id = clean(
    input.source_record_id || input.source_system_id || input.native_key || input.id,
  );
  if (!source_system || !source_record_id) return null;
  const rawFields = Array.isArray(input.source_fields) ? input.source_fields : [];
  const source_fields = [];
  // Field names on one record stay within the small-constant ceiling. Sort
  // them so provenance matches the previous exact-key contract.
  for (let index = 0; index < 16; index += 1) {
    if (index >= rawFields.length) break;
    const field = clean(rawFields[index]);
    if (field && !source_fields.includes(field)) source_fields.push(field);
  }
  if (rawFields.length > 16) {
    throw new Error("provenance source_fields exceed the 16-name contract");
  }
  source_fields.sort();
  const provenance = {
    source_system,
    source_record_id,
    source_fields,
    basis: clean(input.basis) || "publisher_field",
  };
  if (input.observed_at) provenance.observed_at = clean(input.observed_at);
  if (input.source_url) provenance.source_url = clean(input.source_url);
  if (input.input_value != null) provenance.input_value = clean(input.input_value);
  if (input.related_source_system) provenance.related_source_system = clean(input.related_source_system);
  if (input.related_source_record_id) provenance.related_source_record_id = clean(input.related_source_record_id);
  if (input.join_key) provenance.join_key = clean(input.join_key);
  if (input.join_value != null) provenance.join_value = clean(input.join_value);
  if (input.match) provenance.match = clean(input.match);
  if (input.tier) provenance.tier = clean(input.tier);
  return provenance;
}

export function makeObjectLink(input = {}) {
  const type = clean(input.type || input.link_type).toLowerCase();
  const meta = CROSS_DOMAIN_LINK_TYPES[type];
  if (!meta) return null;

  const from = parseSubjectRef(input.from || input.from_ref);
  const to = parseSubjectRef(input.to || input.to_ref);
  if (!from || !to || from.ref === to.ref) return null;

  const provenance = makeProvenance(input.provenance || input);
  if (!provenance) return null;

  const domain = clean(input.domain).toLowerCase();
  if (domain && !DOMAIN_SET.has(domain)) return null;
  if (domain && meta.domains && !meta.domains.includes(domain)) return null;

  const confidence = clean(input.confidence) || "strong";
  const method = clean(input.method) || CROSS_DOMAIN_METHOD;
  const method_version = clean(input.method_version) || CROSS_DOMAIN_METHOD_VERSION;

  if (meta.registry) {
    const edge = makeSubjectLink({
      type,
      from: from.ref,
      to: to.ref,
      method,
      method_version,
      confidence,
      evidence: {
        ...provenance,
        domain: domain || null,
        cross_domain: true,
      },
    });
    if (!edge) return null;
    return {
      ...edge,
      domain: domain || null,
      confidence,
      provenance,
      layer: CROSS_DOMAIN_OBJECT_LINK_VERSION,
    };
  }

  return {
    type,
    from: from.ref,
    to: to.ref,
    domain: domain || null,
    confidence,
    method,
    method_version,
    provenance,
    layer: CROSS_DOMAIN_OBJECT_LINK_VERSION,
  };
}

function emptyDomainBlock() {
  const empty = () => ({
    status: "empty",
    gap_class: "empty_in_corpus",
    note: null,
    objects: [],
    count: 0,
  });
  return {
    money: empty(),
    land: empty(),
    property: empty(),
    rules: empty(),
    meetings: empty(),
    people: empty(),
    franchise: empty(),
  };
}

export function resolveRootQuery(query = {}) {
  const kind = clean(query.kind).toLowerCase();
  if (query.ref) {
    const parsed = parseSubjectRef(query.ref);
    if (!parsed) return null;
    if (parsed.kind === "agency") {
      const id = parsed.id.startsWith("id:") ? parsed.id.slice(3) : parsed.id;
      const fromName = clean(query.name) ? resolveAgencySubject(query.name) : null;
      return {
        kind: "agency",
        ref: parsed.ref,
        id: parsed.id,
        canonical_id: id,
        canonical_name: fromName?.canonical_name || null,
        display_name: fromName?.canonical_name || clean(query.name) || id,
      };
    }
    if (parsed.kind === "vendor") {
      const stem = parsed.id.startsWith("stem:")
        ? decodeURIComponent(parsed.id.slice(5))
        : parsed.id;
      return {
        kind: "vendor",
        ref: parsed.ref,
        id: parsed.id,
        stem,
        display_name: clean(query.name) || stem,
      };
    }
    return null;
  }

  if (kind === "agency") {
    const name = clean(query.name || query.id);
    if (!name) return null;
    if (!/\s/.test(name) && !query.name && query.id) {
      const ref = formatSubjectRef("agency", `id:${query.id}`);
      if (!ref) return null;
      return {
        kind: "agency",
        ref,
        id: `id:${query.id}`,
        canonical_id: query.id,
        display_name: query.id,
      };
    }
    const resolved = resolveAgencySubject(name);
    if (!resolved) return null;
    return {
      kind: "agency",
      ref: resolved.ref,
      id: `id:${resolved.canonical_id}`,
      canonical_id: resolved.canonical_id,
      canonical_name: resolved.canonical_name,
      display_name: resolved.canonical_name || name,
    };
  }

  if (kind === "vendor") {
    const name = clean(query.name || query.stem);
    if (!name) return null;
    const resolved = resolveVendorSubject(name);
    if (!resolved) return null;
    return {
      kind: "vendor",
      ref: resolved.ref,
      id: `stem:${encodeURIComponent(resolved.stem)}`,
      stem: resolved.stem,
      display_name: name,
    };
  }

  return null;
}

export function lookupEntityIntelligence(doc, query) {
  const root = resolveRootQuery(query);
  if (!root) {
    return {
      ok: false,
      reason: "unresolved_root",
      public_status: "not_found",
      version: CROSS_DOMAIN_OBJECT_LINK_VERSION,
    };
  }
  const hit = doc?.by_ref?.[root.ref];
  if (hit) {
    return {
      ...hit,
      ok: true,
      serve: "materialization",
      root: { ...hit.root, display_name: hit.root.display_name || root.display_name },
    };
  }
  return {
    ok: true,
    serve: "materialization_miss",
    version: CROSS_DOMAIN_OBJECT_LINK_VERSION,
    method: CROSS_DOMAIN_METHOD,
    method_version: CROSS_DOMAIN_METHOD_VERSION,
    root: {
      ...root,
      display_name: root.display_name || root.canonical_name || root.stem || root.id,
    },
    domains: emptyDomainBlock(),
    links: [],
    metrics: {
      metric: "cross_domain_object_link_coverage",
      domains_total: CROSS_DOMAIN_DOMAINS.length,
      domains_matched: 0,
      domains_not_yet_ingested: 1,
      domains_empty: CROSS_DOMAIN_DOMAINS.length - 1,
      total_linked_objects: 0,
      link_count: 0,
      coverage_rate: 0,
    },
    note: "No cross-domain links found for this entity yet.",
  };
}

export {
  agencyCanonicalId,
  vendorStem,
  SUBJECT_LINK_METHOD,
  SUBJECT_LINK_METHOD_VERSION,
};
