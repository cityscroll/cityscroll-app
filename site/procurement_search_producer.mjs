/** SearchDocument projection over the observation-fed procurement read model. */

import { procurementCanonicalHref } from "./procurement_object_contract.mjs";
import {
  coverageInputFromProcurement,
  mapPublisherMethodFamily,
} from "./procurement_coverage_labels.mjs";
import { SHARED_PROCUREMENT_READ_MODEL_SCHEMA } from "./shared_procurement_read_model.mjs";
import {
  SEARCH_DOCUMENT_SCHEMA,
  SEARCH_TEXT_MAX_LENGTH,
  admitSearchDocument,
} from "./search_document_contract.mjs";
import { procurementProcessStates } from "./procurement_process_state_vocabulary.mjs";
// Shares the identifier capability with the Worker query probe (worker/src/search.mjs).
import { exactIdentifierVariants } from "../capabilities/printed_identifiers.mjs";
import { acceptedFacilityLinks, siteHistoryForRecord } from "../capabilities/facility_history.mjs";
import { agencyRouteAliasTarget, resolveAgencyIdentity } from "./agency_identity.mjs";
import { procurementOpportunityWindow } from "./procurement_opportunity_window.mjs";
import { projectProcurementFacts } from "./procurement_fact_projection.mjs";
import {
  aliasesForProcurement,
  DEFAULT_PROCUREMENT_SEARCH_ALIAS_REGISTRY,
  validateProcurementSearchAliasRegistry,
} from "./procurement_search_aliases.mjs";

const MTA_PARENT_AGENCY_ID = "metropolitan-transportation-authority";
const MTA_FAMILY_AGENCY_IDS = new Set([
  MTA_PARENT_AGENCY_ID,
  "mta-construction-and-development",
  "n-y-c-transit-authority",
  "triborough-bridge-and-tunnel-authority",
  "long-island-rail-road",
  "metro-north-railroad",
  "mta-bus",
]);
const AUTHORITY_NATIVE_SOURCES = new Set([
  "checkbook_nycha_contracts",
  "nys_contract_reporter",
  "mta_current_opportunities",
  "mta_bid_results",
  "mta_annual_contracts",
  "mta_cd_awards",
]);

function civicAgencyId(value) {
  const raw = clean(value, 200).replace(/^agency:id:/i, "");
  if (!raw) return null;
  return agencyRouteAliasTarget(raw) || resolveAgencyIdentity(raw).canonical_id;
}

function civicAgencyRef(value) {
  const id = civicAgencyId(value);
  return id ? `agency:id:${id}` : null;
}

export const PROCUREMENT_SEARCH_PRODUCER_SCHEMA = "cityscroll.procurement_search_producer.v1";

const ROLE_ORDER = Object.freeze([
  "solicitation", "bid_opening_result", "intent_to_negotiate", "vendor_list", "intent_to_award",
  "award", "pending", "registered", "payment", "contract", "unknown",
]);

function clean(value, max = 500) {
  return String(value ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function first(rows, fields, max = 500) {
  for (const row of rows) {
    for (const field of fields) {
      const value = clean(row?.[field], max);
      if (value) return value;
    }
  }
  return null;
}

function observationIndex(readModel) {
  return new Map((Array.isArray(readModel?.observations) ? readModel.observations : [])
    .map((observation) => [observation?.source_observation_ref, observation]));
}

const OBSERVATION_PRIORITY = new Map([
  ["city_record", 0], ["passport_public_contracts", 1], ["passport_public_rfx", 2],
  ["checkbook_nycha_contracts", 3], ["checkbook_contracts", 4], ["checkbook_spending", 5],
  ["nys_contract_reporter", 6], ["mta_current_opportunities", 7], ["mta_bid_results", 8],
  ["mta_annual_contracts", 9], ["mta_cd_awards", 10],
]);

function orderedObservations(object, index) {
  const observations = (object?.source_observation_refs || [])
    .map((ref) => index.get(ref))
    .filter(Boolean);
  const priority = OBSERVATION_PRIORITY;
  return observations.sort((left, right) => (
    (priority.get(left.source_system) ?? 9) - (priority.get(right.source_system) ?? 9)
    || left.source_observation_ref.localeCompare(right.source_observation_ref)
  ));
}

function noticeEvidence(observations) {
  return observations.filter((entry) => entry.source_system === "city_record").map((entry) => {
    const row = entry.snapshot || {};
    return Object.freeze({
      request_id: clean(row.request_id || entry.source_system_id, 100),
      type_of_notice_description: clean(row.type_of_notice_description || row.type_of_notice, 120) || null,
      short_title: clean(row.short_title || row.title, 500) || null,
      additional_description_1: clean(row.additional_description_1 || row.description, 1_200) || null,
      contact_name: clean(row.contact_name, 240) || null,
      start_date: clean(row.start_date, 40) || null,
      href: `/notices/${encodeURIComponent(clean(row.request_id || entry.source_system_id, 100))}`,
    });
  }).filter((entry) => entry.request_id);
}

function stagesFor(object) {
  return (Array.isArray(object?.stages) ? object.stages : [])
    .map((entry) => clean(entry?.stage, 80))
    .filter(Boolean);
}

function processRole(stages) {
  return [...stages].sort((left, right) => (
    ROLE_ORDER.indexOf(left) - ROLE_ORDER.indexOf(right) || left.localeCompare(right)
  )).at(-1) || null;
}

function coverageFields(object, observations) {
  const input = coverageInputFromProcurement(object, observations);
  const methodFamily = input.method_family || mapPublisherMethodFamily(input.publisher_method);
  return {
    ...(methodFamily ? { method_family: methodFamily } : {}),
    ...(input.procurement_category ? { procurement_category: input.procurement_category } : {}),
    ...(input.coverage_state && input.coverage_state !== "not_checked"
      ? { coverage_state: input.coverage_state }
      : {}),
  };
}

function browseRecord(object, observations, stages, evidence, facts, processStates) {
  const requestId = evidence.length === 1 ? evidence[0].request_id : null;
  const entityRefs = new Set();
  const snapshots = observations.map((entry) => entry.snapshot || {});
  const authorityNative = observations.some((entry) => AUTHORITY_NATIVE_SOURCES.has(entry.source_system));
  for (const observation of observations) {
    const row = observation.snapshot || {};
    for (const ref of Array.isArray(row.entity_refs_all) ? row.entity_refs_all : []) {
      if (!authorityNative) {
        if (typeof ref === "string" && ref.trim()) entityRefs.add(ref.trim());
        continue;
      }
      const canonical = civicAgencyRef(ref);
      if (canonical) entityRefs.add(canonical);
    }
    if (!authorityNative) {
      if (row.procuring_institution_id) entityRefs.add(`agency:id:${row.procuring_institution_id}`);
      if (row.mta_parent_institution_id) entityRefs.add(`agency:id:${row.mta_parent_institution_id}`);
      continue;
    }
    const procuring = civicAgencyRef(row.procuring_institution_id || row.agency_id);
    if (procuring) entityRefs.add(procuring);
    const parent = civicAgencyRef(row.mta_parent_institution_id);
    if (parent) entityRefs.add(parent);
    if (procuring && MTA_FAMILY_AGENCY_IDS.has(civicAgencyId(row.procuring_institution_id || row.agency_id))) {
      entityRefs.add(`agency:id:${MTA_PARENT_AGENCY_ID}`);
    }
  }
  const agencyId = authorityNative
    ? civicAgencyId(first(snapshots, ["agency_id", "procuring_institution_id"], 200))
    : first(snapshots, ["agency_id", "procuring_institution_id"], 200);
  return Object.freeze({
    procurement_id: object.procurement_id,
    canonical_href: procurementCanonicalHref(object),
    procurement_stages: Object.freeze([...stages]),
    primary_stage: processRole(stages),
    ...(processStates.length ? { process_states: Object.freeze([...processStates]) } : {}),
    source_observation_refs: Object.freeze([...object.source_observation_refs]),
    ...(requestId ? { request_id: requestId } : {}),
    start_date: facts.startDate,
    end_date: facts.endDate,
    agency_id: agencyId,
    agency_name: facts.agency,
    short_title: facts.title,
    pin: object.identity_keys?.epins?.[0] || null,
    contract_id: object.identity_keys?.contract_ids?.[0] || null,
    ...(object.identity_keys?.contract_reporter_numbers?.[0]
      ? { contract_reporter_number: object.identity_keys.contract_reporter_numbers[0] } : {}),
    ...(object.identity_keys?.solicitation_ids?.[0]
      ? { solicitation_id: object.identity_keys.solicitation_ids[0] } : {}),
    ...(object.identity_keys?.event_ids?.[0]
      ? { event_id: object.identity_keys.event_ids[0] } : {}),
    // Browse cohort / size uses the base current total. Search summary below
    // keeps the typed compatibility amount (action-first) with an explicit role.
    contract_amount: facts.baseAmount ?? facts.amount,
    original_contract_amount: facts.originalAmount,
    current_contract_amount: facts.currentAmount,
    action_amount: facts.actionAmount,
    amount_role: facts.amountRole,
    paid_amount: facts.paidAmount,
    encumbered_amount: facts.encumberedAmount,
    vendor_name: facts.vendor,
    official_url: first(snapshots, ["official_url", "official_source_url", "source_url"], 600),
    selection_method_description: facts.method,
    ...(object.fields?.budget ? { solicitation_budget: object.fields.budget } : {}),
    notice_evidence: Object.freeze(evidence),
    source_systems: Object.freeze([...new Set(observations.map((entry) => entry.source_system))]),
    ...(entityRefs.size ? { entity_refs_all: Object.freeze([...entityRefs].sort()) } : {}),
    ...coverageFields(object, observations),
    // Card 2: the same derived object renderProcurementDocument() renders on
    // detail, attached here so the browse row carries identical provenance
    // rather than a second, drifting calculation. Omitted (not a null field)
    // when unavailable, matching this record's existing optional-field style.
    ...(() => {
      const window = procurementOpportunityWindow(object, observations);
      return window.available ? { opportunity_window: window } : {};
    })(),
  });
}

export function materializeProcurementSearchDocument(object = {}, readModel = {}, index = null, {
  aliasRegistry = DEFAULT_PROCUREMENT_SEARCH_ALIAS_REGISTRY,
} = {}) {
  if (object?.object_type !== "procurement" || !clean(object?.procurement_id, 320)) return null;
  if (!Array.isArray(object.source_observation_refs) || !object.source_observation_refs.length) return null;
  const observations = orderedObservations(object, index || observationIndex(readModel));
  if (!observations.length || observations.length !== object.source_observation_refs.length) return null;
  const evidence = noticeEvidence(observations);
  const facts = projectProcurementFacts(object, observations).facts;
  const contractId = facts.canonicalContractId;
  const epin = facts.pinEpin;
  const stages = stagesFor(object);
  const processStates = procurementProcessStates(object.process_events);
  const aliases = aliasesForProcurement(aliasRegistry, object.procurement_id);
  // Only accepted facility-history edges participate in retrieval and links;
  // a candidate or name-only link carried on the object is ignored here.
  const facilityLinks = acceptedFacilityLinks(object.facility_history);
  const identifiers = exactIdentifierVariants([
    contractId, epin,
    object.identity_keys?.contract_reporter_numbers?.[0],
    object.identity_keys?.solicitation_ids?.[0], object.identity_keys?.event_ids?.[0],
    ...evidence.map((entry) => entry.request_id),
    ...facilityLinks.map((link) => link.source_identifier),
  ]);
  const siteHistory = siteHistoryForRecord({
    parcel_ids: [...(object.bbls || []), ...(object.parcel_ids || []), ...(object.site_history?.parcel_ids || [])],
    facility_links: facilityLinks,
  });
  // Vendor/search summaries use the typed compatibility amount (action-first).
  // amount_role on the browse record names which role was selected so a clock
  // shift cannot silently retarget the figure.
  const summary = [facts.agency, facts.vendor, facts.amount == null ? null : `$${facts.amount.toLocaleString("en-US")}`]
    .filter(Boolean).join(" · ") || null;
  const searchText = clean([
    facts.title, summary, ...identifiers,
    facts.method, facts.contractType, facts.program, facts.industry, ...stages,
    ...evidence.map((entry) => entry.additional_description_1),
    ...aliases.map((entry) => entry.alias),
  ].filter(Boolean).join(" "), SEARCH_TEXT_MAX_LENGTH);
  const admitted = admitSearchDocument({
    schema: SEARCH_DOCUMENT_SCHEMA,
    object_ref: object.procurement_id,
    object_type: "procurement",
    domain: "contracts",
    canonical_href: procurementCanonicalHref(object),
    title: facts.title,
    summary,
    search_text: searchText,
    source_family: "shared_procurement_read_model",
    source_observation_refs: object.source_observation_refs,
    process_role: processRole(stages),
    classification: {
      method: "canonical_procurement_projection",
      basis: "observation-fed object with accepted exact identity edges",
    },
    provenance: {
      producer: "shared_procurement_search_document.v1",
      read_model_schema: SHARED_PROCUREMENT_READ_MODEL_SCHEMA,
      source_systems: [...new Set(observations.map((entry) => entry.source_system))],
      source_receipts: observations.map((entry) => ({
        source_observation_ref: entry.source_observation_ref,
        ingested_at: entry.ingested_at,
      })),
      notice_evidence: evidence,
      browse_record: browseRecord(object, observations, stages, evidence, facts, processStates),
      lifecycle: object.lifecycle,
      identifier_values: identifiers,
      ...(siteHistory ? { site_history: siteHistory } : {}),
      alias_object_refs: [...new Set([...(object.identity_keys?.epins || []).map((id) => `procurement:${id}`)])],
      ...(aliases.length ? { search_aliases: aliases } : {}),
    },
  });
  return admitted.document ? Object.freeze({
    ...admitted.document,
    outcome: admitted.outcome,
    coverage_state: "matched",
  }) : null;
}

export function buildProcurementSearchDocuments(readModel = {}, {
  aliasRegistry = DEFAULT_PROCUREMENT_SEARCH_ALIAS_REGISTRY,
} = {}) {
  const rows = readModel?.schema === SHARED_PROCUREMENT_READ_MODEL_SCHEMA && Array.isArray(readModel.rows)
    ? readModel.rows : [];
  const documents = [];
  const seen = new Set();
  let notIndexed = 0;
  let duplicates = 0;
  // One shared observation index for the whole corpus: rebuilding it per object
  // made this producer quadratic in the size of the read model.
  const index = observationIndex(readModel);
  // Small focused fixtures may intentionally omit the optional curated target;
  // custom registries remain strict so a dangling entry can never pass a build.
  const admittedRefs = rows.map((row) => row?.procurement_id).filter(Boolean);
  validateProcurementSearchAliasRegistry(
    aliasRegistry,
    aliasRegistry === DEFAULT_PROCUREMENT_SEARCH_ALIAS_REGISTRY ? [] : admittedRefs,
  );
  for (const object of rows) {
    if (seen.has(object?.procurement_id)) {
      duplicates += 1;
      continue;
    }
    if (object?.procurement_id) seen.add(object.procurement_id);
    const document = materializeProcurementSearchDocument(object, readModel, index, { aliasRegistry });
    if (document) documents.push(document);
    else notIndexed += 1;
  }
  const coverage = Object.freeze(Object.fromEntries(Object.entries(readModel?.sources || {}).map(([source, envelope]) => [
    source,
    Object.freeze({
      source_system: source,
      status: envelope?.status || "unavailable",
      available: envelope?.status === "available",
      generated_at: envelope?.generated_at || null,
      reason: envelope?.reason || null,
      source_row_count: envelope?.row_count ?? null,
    }),
  ])));
  return Object.freeze({
    schema: PROCUREMENT_SEARCH_PRODUCER_SCHEMA,
    generated_at: readModel?.generated_at || null,
    documents: Object.freeze(documents),
    coverage,
    counts: Object.freeze({ total: documents.length, not_indexed: notIndexed, exact_duplicates: duplicates }),
  });
}
