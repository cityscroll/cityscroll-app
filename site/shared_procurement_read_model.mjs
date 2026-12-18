/**
 * Bounded shared read model for observation-fed procurement objects.
 *
 * Object identity and lifecycle detail are materialized independently of
 * source health. A source failure changes only its coverage envelope; retained
 * observations continue to resolve to the same canonical objects.
 */

import {
  PROCUREMENT_SOURCE_SYSTEMS,
  buildProcurementObjects,
  procurementObservationRef,
  procurementObservationSnapshot,
} from "./procurement_object_contract.mjs";
import {
  buildCrossSourceEvidenceIndex,
  buildCrossSourceEvidenceReceipt,
} from "./cross_source_evidence_receipt.mjs";
import { procurementObservationIndex, procurementProcessEvents } from "./procurement_process_events.mjs";
import { buildProcurementSourceLookupProjection } from "./procurement_source_lookup_receipt.mjs";
import { placeFactsForProcurement } from "./procurement_payment_place_context.mjs";
import { attachProcurementObjectDisplay } from "./procurement_title_normalizer.mjs";
import {
  agencyContractCounts,
  attachProcurementLifecycleSpine,
  lifecycleAgencyName,
} from "./procurement_lifecycle_spine.mjs";

export const SHARED_PROCUREMENT_READ_MODEL_SCHEMA = "cityscroll.shared_procurement_read_model.v1";
export const SHARED_PROCUREMENT_READ_MODEL_VERSION = 1;

const SOURCE_STATUSES = new Set(["available", "stale", "unavailable", "partial"]);
const NATIVE_PROCUREMENT_SOURCES = new Set([
  "nys_contract_reporter",
  "mta_current_opportunities",
  "mta_bid_results",
]);

function text(value) {
  const result = String(value ?? "").trim();
  return result || null;
}

function solicitationBudgetFromObservations(observations) {
  let missing = null;
  for (const observation of observations) {
    const budget = observation?.snapshot?.fields?.budget;
    if (!budget || budget.meaning !== "solicitation_budget") continue;
    const published = budget.origin === "published"
      && typeof budget.amount_usd === "number"
      && Number.isFinite(budget.amount_usd)
      && budget.amount_usd > 0
      && typeof budget.raw === "string"
      && budget.raw;
    if (published) {
      return {
        meaning: "solicitation_budget",
        origin: "published",
        raw: budget.raw,
        amount_usd: budget.amount_usd,
        currency: budget.currency || "USD",
        source_ref: budget.source_ref || null,
      };
    }
    if (!missing && budget.origin === "missing") {
      missing = {
        meaning: "solicitation_budget",
        origin: "missing",
        raw: budget.raw || null,
        amount_usd: null,
        currency: "USD",
        source_ref: budget.source_ref || null,
      };
    }
  }
  return missing;
}

function normalizedSourceStatus(value) {
  const status = text(typeof value === "object" ? value?.status : value)?.toLowerCase();
  return SOURCE_STATUSES.has(status) ? status : "available";
}

function sourceEnvelope(source, records, override, generatedAt) {
  const rows = records.filter((record) => String(record?.source_system || "").toLowerCase() === source);
  const status = normalizedSourceStatus(override);
  return {
    source_system: source,
    status,
    available: status === "available",
    generated_at: text(typeof override === "object" ? override?.generated_at : null) || generatedAt || null,
    row_count: rows.length,
    reason: text(typeof override === "object" ? override?.reason : null),
  };
}

function retainedObservations(records) {
  const latest = new Map();
  for (const record of records) {
    const ref = procurementObservationRef(record);
    if (!ref) continue;
    const prior = latest.get(ref);
    if (!prior || String(record?.ingested_at || "") >= String(prior?.ingested_at || "")) {
      latest.set(ref, record);
    }
  }
  return [...latest.entries()].map(([sourceObservationRef, record]) => Object.freeze({
    source_observation_ref: sourceObservationRef,
    source_system: String(record.source_system || "").toLowerCase(),
    source_system_id: record.source_system_id || record.source_id || null,
    ...(record.source_receipt_ref || record.content_hash
      ? { source_receipt_ref: record.source_receipt_ref || record.content_hash }
      : {}),
    ingested_at: record.ingested_at || null,
    snapshot: Object.freeze({ ...procurementObservationSnapshot(record) }),
  })).sort((left, right) => Number(NATIVE_PROCUREMENT_SOURCES.has(left.source_system))
    - Number(NATIVE_PROCUREMENT_SOURCES.has(right.source_system))
    || left.source_observation_ref.localeCompare(right.source_observation_ref));
}

function objectObservationsFromIndex(object, observationIndex) {
  return (object.source_observation_refs || []).flatMap((ref) => (
    (observationIndex.get(ref) || []).map((entry) => entry.observation)
  ));
}

function objectObservationsInObservationOrder(object, observationIndex) {
  const seen = new Set();
  const collected = [];
  for (const ref of object.source_observation_refs || []) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    for (const entry of observationIndex.get(ref) || []) collected.push(entry);
  }
  return collected
    .sort((left, right) => left.position - right.position)
    .map((entry) => entry.observation);
}

/** Build one source-enveloped aggregate read model without fetching fallbacks. */
export function buildSharedProcurementReadModel({
  sourceRecords = [],
  lifecycleRows = [],
  sourceStatus = {},
  generatedAt = null,
  now = generatedAt || new Date().toISOString(),
  checkbookLookupRows = null,
  includeUnknownCheckbookCorroboration = false,
  lookupMaterializations = {},
  lookupAsOf = generatedAt,
  placeFactsMaterialization = null,
} = {}) {
  const records = Array.isArray(sourceRecords) ? sourceRecords.filter(Boolean) : [];
  const built = buildProcurementObjects({
    sourceRecords: records,
    lifecycleRows,
    checkbookLookupRows,
    includeUnknownCheckbookCorroboration,
  });
  const sources = Object.fromEntries(PROCUREMENT_SOURCE_SYSTEMS.map((source) => [
    source,
    sourceEnvelope(source, records, sourceStatus?.[source], generatedAt),
  ]));
  const rows = built.objects;
  const observations = retainedObservations(records);
  // Both projections below are per-object views of model-wide inputs. Index
  // those inputs once so this loop stays linear in the number of objects
  // instead of rescanning every observation and join for each one.
  const observationIndex = procurementObservationIndex(observations);
  const evidenceIndex = buildCrossSourceEvidenceIndex({
    observations,
    acceptedJoins: built.cross_source_identity_joins,
    checkbookLookupRows,
  });
  const lookupProjection = buildProcurementSourceLookupProjection({
    objects: rows,
    observations,
    materializations: lookupMaterializations,
    generatedAt,
    lookupAsOf,
  });
  const lookupByObject = new Map(lookupProjection.rows.map((receipt) => [receipt.procurement_id, receipt]));
  const hasLookupMaterializations = Object.keys(lookupMaterializations || {}).length > 0;
  const spineInputs = [];
  for (const object of rows) {
    const processEvents = procurementProcessEvents(object, observations, observationIndex);
    if (processEvents.length) object.process_events = processEvents;
    const receipt = buildCrossSourceEvidenceReceipt({
      object,
      observations,
      acceptedJoins: built.cross_source_identity_joins,
      generatedAt,
      corroboration: object.checkbook_corroboration || null,
      checkbookLookupRows,
      index: evidenceIndex,
    });
    if (receipt) object.cross_source_evidence_receipt = receipt;
    const lookupReceipt = lookupByObject.get(object.procurement_id);
    if (hasLookupMaterializations && lookupReceipt) object.procurement_source_lookup_receipt = lookupReceipt;
    const objectObservations = objectObservationsFromIndex(object, observationIndex);
    if (placeFactsMaterialization) {
      const placeObservations = objectObservationsInObservationOrder(object, observationIndex);
      const placeFacts = placeFactsForProcurement(
        object,
        placeObservations,
        placeFactsMaterialization,
      );
      if (placeFacts.length) object.place_facts = placeFacts;
    }
    attachProcurementObjectDisplay(object, objectObservations);
    const solicitationBudget = solicitationBudgetFromObservations(objectObservations);
    if (solicitationBudget) object.fields = { ...(object.fields || {}), budget: solicitationBudget };
    spineInputs.push([object, objectObservations]);
  }
  // The lifecycle spine reads the process events and lookup receipt attached
  // above, and counts each agency over the whole population, so it runs once
  // every object has been projected.
  const agencyCounts = agencyContractCounts(
    spineInputs.map(([object, objectObservations]) => lifecycleAgencyName(object, objectObservations)),
  );
  for (const [object, objectObservations] of spineInputs) {
    attachProcurementLifecycleSpine(object, objectObservations, { agencyCounts });
  }
  return {
    schema: SHARED_PROCUREMENT_READ_MODEL_SCHEMA,
    version: SHARED_PROCUREMENT_READ_MODEL_VERSION,
    generated_at: generatedAt,
    freshness: {
      generated_at: generatedAt,
      checked_at: now,
      sources: Object.fromEntries(Object.entries(sources).map(([source, envelope]) => [source, envelope.status])),
    },
    sources,
    identity_gate: built.identity_gate,
    identity_edges: built.identity_edges,
    cross_source_identity_joins: built.cross_source_identity_joins,
    observations,
    counts: {
      total: rows.length,
      source_observations: records.length,
      identity_edges: built.identity_edges.length,
      cross_source_identity_joins: built.cross_source_identity_joins.length,
      lifecycle_rows: Array.isArray(lifecycleRows) ? lifecycleRows.length : 0,
      procurement_source_lookup_receipts: lookupProjection.rows.length,
    },
    rows,
  };
}

export function procurementReadModelRows(value) {
  return Array.isArray(value?.rows) ? value.rows : [];
}

export function procurementReadModelSourceStatus(value, source) {
  return value?.sources?.[source]?.status || "unavailable";
}
