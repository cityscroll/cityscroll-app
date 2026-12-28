// Public entity dossier serializer.
//
// The database join is intentionally richer than this output. Every object below is
// rebuilt from an explicit allowlist so raw snapshots, immutable content hashes,
// matcher internals, and reviewer identity cannot cross the publication boundary.

import {
  publicEntityLinkConfidence,
  summarizeLinkConfidence,
} from "./link_confidence.mjs";

export const ASSERTION_INTERPRETATION_VERSION = "assertion_interpretation_v1";

export const ASSERTION_FACT_DEFINITIONS = Object.freeze([
  {
    fact: "contract_amount",
    label: "Contract amount",
    kind: "amount",
    aliases: [
      "contract_amount",
      "prime_contract_current_amount",
      "current_amount",
      "award_amount",
      "contract_value",
    ],
  },
  {
    fact: "start_date",
    label: "Start date",
    kind: "date",
    aliases: ["start_date", "prime_contract_start_date", "contract_start_date", "begin_date"],
  },
  {
    fact: "end_date",
    label: "End date",
    kind: "date",
    aliases: ["end_date", "prime_contract_end_date", "contract_end_date"],
  },
  {
    fact: "registration_date",
    label: "Registration date",
    kind: "date",
    aliases: ["registration_date", "prime_contract_registration_date", "registered_date"],
  },
  {
    fact: "due_date",
    label: "Due date",
    kind: "date",
    aliases: ["due_date", "response_due_date", "bid_due_date"],
  },
].map((definition) => Object.freeze({
  ...definition,
  aliases: Object.freeze([...definition.aliases]),
})));

const cleanAssertionText = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
const normalizedFieldName = (value) => cleanAssertionText(value)
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, "_")
  .replace(/^_|_$/g, "");

export function assertionSnapshot(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw || "{}"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function comparisonAmount(value) {
  const text = cleanAssertionText(value);
  if (!text) return null;
  const negative = /^\(.*\)$/.test(text);
  const numericText = text.replace(/[^0-9.+-]/g, "");
  if (!/[0-9]/.test(numericText)) return null;
  const number = Number(numericText);
  if (!Number.isFinite(number)) return null;
  return negative ? -Math.abs(number) : number;
}

function validIsoDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function comparisonDate(value) {
  const text = cleanAssertionText(value);
  let match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:T|\s|$)/);
  if (match) return validIsoDate(Number(match[1]), Number(match[2]), Number(match[3]));
  match = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s|$)/);
  if (match) return validIsoDate(Number(match[3]), Number(match[1]), Number(match[2]));
  return null;
}

export function assertionComparisonValue(kind, value) {
  if (kind === "amount") return comparisonAmount(value);
  if (kind === "date") return comparisonDate(value);
  return cleanAssertionText(value) || null;
}

export function sourceAssertionForFact(observation, definition) {
  const snapshot = assertionSnapshot(observation?.raw_snapshot);
  const fields = new Map(Object.keys(snapshot).map((field) => [normalizedFieldName(field), field]));
  const alias = definition.aliases.find((candidate) => fields.has(candidate));
  if (!alias) return null;
  const sourceField = fields.get(alias);
  const value = snapshot[sourceField];
  if (value == null || typeof value === "object" || cleanAssertionText(value) === "") return null;
  const compared = assertionComparisonValue(definition.kind, value);
  if (compared == null) return null;
  return {
    classification: "source_assertion",
    source_system: cleanAssertionText(observation.source_system),
    source_system_id: cleanAssertionText(observation.source_system_id),
    source_record_id: cleanAssertionText(observation.source_record_id),
    source_url: cleanAssertionText(observation.source_url),
    source_field: sourceField,
    value,
    recorded_at: cleanAssertionText(observation.ingested_at),
    _comparison_value: compared,
  };
}

function withoutInternalComparison(assertion) {
  const { _comparison_value: omitted, ...publicAssertion } = assertion;
  return publicAssertion;
}

export function buildAssertionEvidence(left = {}, right = {}) {
  const conflicts = [];
  for (const definition of ASSERTION_FACT_DEFINITIONS) {
    const leftAssertion = sourceAssertionForFact(left, definition);
    const rightAssertion = sourceAssertionForFact(right, definition);
    if (!leftAssertion || !rightAssertion || leftAssertion._comparison_value === rightAssertion._comparison_value) continue;
    conflicts.push({
      fact: definition.fact,
      label: definition.label,
      kind: definition.kind,
      assertions: [withoutInternalComparison(leftAssertion), withoutInternalComparison(rightAssertion)],
      interpretation: {
        classification: "cityscroll_interpretation",
        status: "conflict",
        resolution: "unresolved",
        comparison_values: [leftAssertion._comparison_value, rightAssertion._comparison_value],
        summary: `CityScroll reads the two source values as different ${definition.label.toLowerCase()} assertions; neither value is selected.`,
      },
    });
  }
  return {
    version: ASSERTION_INTERPRETATION_VERSION,
    conflict_count: conflicts.length,
    conflicts,
  };
}

export const PUBLIC_DOSSIER_VERSION = "public_entity_dossier_v1";

const IDENTITY_FACTS = [
  {
    fact: "name",
    label: "Name",
    kind: "text",
    aliases: ["vendor_name", "payee_name", "entity_name", "name"],
  },
  {
    fact: "agency",
    label: "Agency",
    kind: "text",
    aliases: ["agency_name", "contracting_agency", "agency"],
  },
  {
    fact: "pin",
    label: "PIN",
    kind: "text",
    aliases: ["pin", "pin_number", "procurement_identification_number"],
  },
  {
    fact: "epin",
    label: "EPIN",
    kind: "text",
    aliases: ["epin", "epin_number"],
  },
  {
    fact: "contract_id",
    label: "Contract ID",
    kind: "text",
    aliases: ["contract_id", "prime_contract_id", "contract_number"],
  },
  // Agency identity facts. Every one of these is a column a named public
  // dataset publishes about the organization itself, so a dossier for an
  // organization can carry the same attributed treatment a procurement record
  // gets. A source that does not publish the column leaves the fact
  // not observed rather than filled in from elsewhere.
  {
    fact: "agency_acronym",
    label: "Acronym",
    kind: "text",
    aliases: ["agency_acronym", "acronym"],
  },
  {
    fact: "organization_type",
    label: "Organization type",
    kind: "text",
    aliases: ["organization_type", "org_type"],
  },
  {
    fact: "agency_website",
    label: "Official website",
    kind: "text",
    aliases: ["agency_website"],
  },
  {
    fact: "principal_officer",
    label: "Principal officer",
    kind: "text",
    aliases: ["principal_officer", "agency_head_name", "head_name"],
  },
  {
    fact: "principal_officer_title",
    label: "Principal officer title",
    kind: "text",
    aliases: ["principal_officer_title", "agency_head_title", "head_title"],
  },
  {
    fact: "reports_to",
    label: "Reports to",
    kind: "text",
    aliases: ["reports_to"],
  },
  {
    fact: "budget_code",
    label: "Budget code",
    kind: "text",
    aliases: ["budget_code", "agency_number"],
  },
  {
    fact: "adopted_budget",
    label: "Adopted budget",
    kind: "amount",
    aliases: ["adopted_budget", "budget_adopted"],
  },
  {
    fact: "budget_fiscal_year",
    label: "Budget fiscal year",
    kind: "text",
    aliases: ["budget_fiscal_year", "budget_fy"],
  },
];

export const PUBLIC_DOSSIER_FACT_DEFINITIONS = Object.freeze([
  ...IDENTITY_FACTS,
  ...ASSERTION_FACT_DEFINITIONS,
].map((definition) => Object.freeze({
  ...definition,
  aliases: Object.freeze([...definition.aliases]),
})));

const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

function safeUrl(value) {
  const candidate = clean(value);
  if (!candidate) return "";
  try {
    const url = new URL(candidate);
    if (url.protocol !== "https:" || url.username || url.password) return "";
    return url.href;
  } catch {
    return "";
  }
}

function sourceUrlForObservation(row, raw) {
  const supplied = safeUrl(
    raw.source_url ?? raw.record_url ?? raw.url,
  );
  if (supplied) return supplied;
  if (clean(row.source_system) === "city_record" && clean(row.source_system_id)) {
    return `https://a856-cityrecord.nyc.gov/RequestDetail/${encodeURIComponent(clean(row.source_system_id))}`;
  }
  return "";
}

function publicEntity(row) {
  const id = clean(row?.entity_id ?? row?.id);
  const type = clean(row?.entity_type ?? row?.type);
  const name = clean(row?.display_name ?? row?.name);
  return id && type && name ? { id, type, name } : null;
}

function sourceFromObservation(observation) {
  const system = clean(observation.source_system);
  const id = clean(observation.source_system_id);
  if (!system || !id) return null;
  const source = { system, id };
  const url = safeUrl(observation.source_url);
  if (url) source.url = url;
  return source;
}

function linkScoreFromRow(row) {
  // Prefer the join alias used by the dossier query; accept bare confidence only
  // when the row is already a hydrated link (not a desk dump of matcher internals).
  if (Object.hasOwn(row, "link_confidence_score")) return row.link_confidence_score;
  if (Object.hasOwn(row, "link_confidence")) {
    const value = row.link_confidence;
    if (value && typeof value === "object") return null;
    return value;
  }
  return row.confidence;
}

function joinedObservations(rows) {
  const observations = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== "object") continue;
    const sourceSystem = clean(row.source_system);
    const sourceSystemId = clean(row.source_system_id);
    const observedAt = clean(row.ingested_at);
    if (!sourceSystem || !sourceSystemId || !observedAt) continue;

    const internalKey = [sourceSystem, sourceSystemId, observedAt].join("\u0000");
    if (observations.has(internalKey)) continue;
    const rawSnapshot = assertionSnapshot(row.raw_snapshot);
    observations.set(internalKey, {
      source_system: sourceSystem,
      source_system_id: sourceSystemId,
      source_url: sourceUrlForObservation(row, rawSnapshot),
      raw_snapshot: rawSnapshot,
      ingested_at: observedAt,
      link_confidence: publicEntityLinkConfidence(linkScoreFromRow(row)),
    });
  }
  return [...observations.values()].sort((left, right) =>
    left.ingested_at.localeCompare(right.ingested_at)
      || left.source_system.localeCompare(right.source_system)
      || left.source_system_id.localeCompare(right.source_system_id));
}

function publicAssertion(observation, definition) {
  const sourceAssertion = sourceAssertionForFact(observation, definition);
  if (!sourceAssertion) return null;
  const source = sourceFromObservation(observation);
  if (!source) return null;
  const assertionId = [
    "assertion",
    source.system,
    source.id,
    definition.fact,
    observation.ingested_at,
  ].map((part) => encodeURIComponent(clean(part))).join(":");
  return {
    id: assertionId,
    classification: "source_assertion",
    value: sourceAssertion.value,
    provenance: {
      source,
      source_field: clean(sourceAssertion.source_field),
      observed_at: clean(observation.ingested_at),
    },
    derivation: {
      status: "observed",
      evidence_assertion_ids: [],
    },
    confidence: { status: "not_scored" },
    review: { status: "not_public" },
    _comparison_value: sourceAssertion._comparison_value,
  };
}

function withoutComparison(assertion) {
  const { _comparison_value: omitted, ...result } = assertion;
  return result;
}

function assertionGroups(observations) {
  return PUBLIC_DOSSIER_FACT_DEFINITIONS.map((definition) => {
    const assertions = observations
      .map((observation) => publicAssertion(observation, definition))
      .filter(Boolean);
    if (!assertions.length) {
      return {
        fact: definition.fact,
        label: definition.label,
        status: "not_observed",
        assertions: [],
        missingness: "Not observed in the source records linked to this dossier.",
      };
    }
    const distinctValues = new Set(assertions.map((assertion) =>
      JSON.stringify(assertion._comparison_value)));
    return {
      fact: definition.fact,
      label: definition.label,
      status: distinctValues.size > 1 ? "disagreement" : "observed",
      assertions: assertions.map(withoutComparison),
      ...(distinctValues.size > 1 ? {
        disagreement: "Linked sources report different values; this dossier does not select a winner.",
      } : {}),
    };
  });
}

function linkedRecords(entityId, observations) {
  return observations.map((observation) => {
    const source = sourceFromObservation(observation);
    return {
      entity_id: entityId,
      source,
      observed_at: observation.ingested_at,
      link_confidence: observation.link_confidence
        || publicEntityLinkConfidence(null),
    };
  }).filter((record) => record.source);
}

function derivedNameAssertion(entity, groups, observedAt) {
  const evidenceIds = groups
    .find((group) => group.fact === "name")
    ?.assertions.map((assertion) => assertion.id) || [];
  return {
    id: `${encodeURIComponent(entity.id)}:assertion:canonical_name`,
    fact: "canonical_name",
    label: "Dossier name",
    // Product-facing display name from linked name assertions — not a publisher field and
    // not a conflict interpretation (see docs/adr/evidence-assertion-layer.md).
    classification: "derived_conclusion",
    value: entity.name,
    provenance: {
      source: { system: "cityscroll", id: entity.id },
      observed_at: observedAt,
    },
    derivation: {
      status: evidenceIds.length ? "derived" : "unresolved",
      evidence_assertion_ids: evidenceIds,
    },
    confidence: { status: "not_published" },
    review: { status: "not_public" },
  };
}

/**
 * Convert joined canonical-entity/link/source rows to the complete public dossier.
 * Returns null when the canonical entity itself is absent or incomplete.
 */
export function serializePublicEntityDossier(rows = [], opts = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const entity = publicEntity(list[0]);
  if (!entity) return null;
  const observations = joinedObservations(list);
  const groups = assertionGroups(observations);
  const observedTimes = observations.map((observation) => observation.ingested_at).filter(Boolean);
  const observedFrom = observedTimes[0] || "";
  const observedThrough = observedTimes.at(-1) || "";
  const sources = [...new Set(observations.map((observation) => observation.source_system))].sort();
  const recordLimit = Math.max(0, Number(opts.recordLimit) || 0);
  const truncated = Boolean(opts.truncated);
  const linked = linkedRecords(entity.id, observations);

  return {
    version: PUBLIC_DOSSIER_VERSION,
    entity,
    scope: {
      sources,
      observed_from: observedFrom,
      observed_through: observedThrough,
      completeness: "linked_records_only",
      record_limit: recordLimit || null,
      truncated,
      note: truncated
        ? `This dossier shows the newest ${recordLimit} linked records from the listed sources. Older linked records may exist; absence is not proof that no record exists.`
        : "This dossier is limited to the listed linked sources and observation period. Absence is not proof that no record exists.",
    },
    linked_records: linked,
    link_confidence_summary: summarizeLinkConfidence(linked),
    assertions: groups,
    derived_assertions: [derivedNameAssertion(entity, groups, observedThrough)],
  };
}
