/**
 * Observation-fed canonical procurement object.
 *
 * PASSPort and Checkbook source_records construct objects from publisher-stable
 * identifiers. Contract ids are strong cross-source keys. PIN/EPIN may attach a
 * stage only when it identifies at most one contract; a PIN shared by multiple
 * contracts is deliberately ambiguous. The one exception is an award notice
 * whose title names a single fiscal year: it goes to the contract that runs for
 * exactly that year, when there is one. City Record can add stage evidence and
 * compatibility links to an already-constructed object, but never constructs
 * one or changes its identity. PASSPort-only objects may carry a Checkbook
 * corroboration sidecar; that lookup is evidence only and never a constructor.
 */

import { procurementCanonicalHref } from "./procurement_route.mjs";
import { attachCheckbookPassportCorroboration } from "./checkbook_passport_corroboration.mjs";
import { procurementContractIdentityKey } from "./procurement_identity_key.mjs";

export const PROCUREMENT_OBJECT_SCHEMA = "cityscroll.procurement_object.v1";
export const PROCUREMENT_IDENTITY_EDGE_SCHEMA = "cityscroll.procurement_identity_edge.v1";
export const PROCUREMENT_CROSS_SOURCE_JOIN_SCHEMA = "cityscroll.procurement_cross_source_join.v1";
export const PROCUREMENT_IDENTITY_GATE_MIN_STABLE_RATE = 0.95;

export const PROCUREMENT_CONSTRUCTOR_SOURCES = Object.freeze([
  "passport_public_contracts",
  "passport_public_rfx",
  "checkbook_contracts",
  "checkbook_nycha_contracts",
  "checkbook_spending",
  "nys_contract_reporter",
  "mta_current_opportunities",
  "mta_bid_results",
  "mta_annual_contracts",
  "mta_cd_awards",
]);

const CITY_RECORD_SOURCES = new Set([
  "city_record",
  "city_record_procurement",
  "crol",
]);

const NATIVE_PROCUREMENT_SOURCES = new Set([
  "nys_contract_reporter",
  "mta_current_opportunities",
  "mta_bid_results",
]);

const STAGE_ORDER = Object.freeze([
  "solicitation",
  "bid_opening_result",
  "intent_to_negotiate",
  "vendor_list",
  "intent_to_award",
  "award",
  "pending",
  "registered",
  "payment",
  "contract",
  "unknown",
]);

function text(value) {
  const result = String(value ?? "").trim();
  return result || null;
}

function exactKey(value) {
  return procurementContractIdentityKey(value);
}

const snapshotCache = new WeakMap();

export function procurementObservationSnapshot(record) {
  const cacheable = record && typeof record === "object";
  if (cacheable && snapshotCache.has(record)) return snapshotCache.get(record);
  for (const value of [record?.normalized_snapshot, record?.raw_snapshot, record?.snapshot]) {
    if (value && typeof value === "object") {
      if (cacheable) snapshotCache.set(record, value);
      return value;
    }
    if (typeof value !== "string" || !value.trim()) continue;
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object") {
        if (cacheable) snapshotCache.set(record, parsed);
        return parsed;
      }
    } catch {
      // An unreadable payload cannot contribute derived identity keys. Its
      // exact publisher source id may still be audited independently.
    }
  }
  if (cacheable) snapshotCache.set(record, {});
  return {};
}

const snapshot = procurementObservationSnapshot;

function sourceSystem(record) {
  return text(record?.source_system)?.toLowerCase() || null;
}

function isNativeProcurementObject(object) {
  return (object?.source_observation_refs || []).some((ref) =>
    NATIVE_PROCUREMENT_SOURCES.has(String(ref).split(":")[0]));
}

function sourceId(record) {
  return text(record?.source_system_id || record?.source_id);
}

const observationRefCache = new WeakMap();

export function procurementObservationRef(record) {
  const cacheable = record && typeof record === "object";
  if (cacheable && observationRefCache.has(record)) return observationRefCache.get(record);
  const system = sourceSystem(record);
  const id = sourceId(record);
  const result = system && id ? `${system}:${id}` : null;
  if (cacheable) observationRefCache.set(record, result);
  return result;
}

const observationRef = procurementObservationRef;

function hasStableSourceId(record) {
  const id = sourceId(record);
  if (!id) return false;
  return !/(?:^|:)no-(?:contract|document|publisher|record)-id(?:$|:)/i.test(id)
    && !/(?:^|:)unknown(?:$|:)/i.test(id);
}

const identityKeysCache = new WeakMap();

function identityKeys(record, row = null) {
  const cacheable = !row && record && typeof record === "object";
  if (cacheable && identityKeysCache.has(record)) return identityKeysCache.get(record);
  const snapshotRow = row || snapshot(record);
  const system = sourceSystem(record);
  let contractId = null;
  let epin = null;
  let publisherId = null;
  let contractReporterNumber = null;
  let solicitationId = null;
  let eventId = null;

  if (system === "passport_public_contracts") {
    contractId = exactKey(snapshotRow.contract_id || snapshotRow.contractId);
    epin = exactKey(snapshotRow.epin_norm || snapshotRow.epin || snapshotRow.pin);
    publisherId = exactKey(snapshotRow.ctr_id || snapshotRow.contract_id || snapshotRow.epin);
  } else if (system === "passport_public_rfx") {
    epin = exactKey(snapshotRow.epin_norm || snapshotRow.epin || snapshotRow.pin);
    publisherId = exactKey(snapshotRow.rfp_id || snapshotRow.rfx_id || snapshotRow.epin);
  } else if (system === "checkbook_contracts") {
    contractId = exactKey(snapshotRow.id || snapshotRow.contract_id || snapshotRow.contractId || snapshotRow.prime_contract_id);
    epin = exactKey(snapshotRow.pin || snapshotRow.epin);
    publisherId = contractId;
  } else if (system === "checkbook_nycha_contracts") {
    contractId = exactKey(snapshotRow.id || snapshotRow.contract_id || snapshotRow.contractId);
    epin = exactKey(snapshotRow.pin || snapshotRow.epin);
    publisherId = contractId;
  } else if (system === "checkbook_spending") {
    contractId = exactKey(snapshotRow.contractId || snapshotRow.contract_id || snapshotRow.prime_contract_id);
    publisherId = exactKey(snapshotRow.documentId || snapshotRow.document_id || snapshotRow.id || snapshotRow.spendingId || snapshotRow.transactionId);
  } else if (system === "mta_annual_contracts") {
    contractId = exactKey(snapshotRow.transaction_number || snapshotRow.contract_id || snapshotRow.contract_number);
    publisherId = contractId;
  } else if (system === "mta_cd_awards") {
    contractId = exactKey(snapshotRow.contract_number || snapshotRow.contract_id || snapshotRow.transaction_number);
    publisherId = contractId;
  } else if (CITY_RECORD_SOURCES.has(system)) {
    epin = exactKey(snapshotRow.pin || snapshotRow.epin);
    publisherId = exactKey(snapshotRow.request_id || sourceId(record));
  } else if (["nys_contract_reporter", "mta_current_opportunities", "mta_bid_results"].includes(system)) {
    contractReporterNumber = exactKey(snapshotRow.contract_reporter_number || snapshotRow.cr_number || snapshotRow.cr_number_norm);
    solicitationId = exactKey(snapshotRow.solicitation_id || snapshotRow.solicitation_number || snapshotRow.auction_id || snapshotRow.auc_id);
    eventId = exactKey(snapshotRow.event_id || snapshotRow.event_number || snapshotRow.event || snapshotRow.solicitation_id || snapshotRow.solicitation_number || snapshotRow.auction_id || snapshotRow.auc_id);
    publisherId = exactKey(snapshotRow.source_record_id || sourceId(record));
  }

  const result = {
    contract_id: contractId,
    epin,
    publisher_id: publisherId,
    contract_reporter_number: contractReporterNumber,
    solicitation_id: solicitationId,
    event_id: eventId,
    native: [
      ["contract_reporter_number", contractReporterNumber],
      ["solicitation_id", solicitationId],
      ["event_id", eventId],
    ].filter(([, value]) => value).map(([field, value]) => ({ field, value })),
  };
  if (cacheable) identityKeysCache.set(record, result);
  return result;
}

const stageCache = new WeakMap();

function stageFor(record, row = null) {
  const cacheable = !row && record && typeof record === "object";
  if (cacheable && stageCache.has(record)) return stageCache.get(record);
  const snapshotRow = row || snapshot(record);
  const system = sourceSystem(record);
  let result = "unknown";
  if (["nys_contract_reporter", "mta_current_opportunities", "mta_bid_results"].includes(system)) {
    const observationType = text(snapshotRow.observation_type || snapshotRow.publication_stage)?.toLowerCase();
    if (observationType === "bid_opening_result" || observationType === "bid_result") result = "bid_opening_result";
    else if (observationType === "award") result = "award";
    else if (observationType === "opportunity" || observationType === "solicitation") result = "solicitation";
  }
  if (result === "unknown") {
    if (system === "passport_public_rfx") result = "solicitation";
    else if (system === "checkbook_spending") result = "payment";
    else if (system === "passport_public_contracts" || system === "checkbook_contracts" || system === "checkbook_nycha_contracts") {
      const status = text(snapshotRow.status)?.toLowerCase();
      if (status?.includes("pending")) result = "pending";
      else if (status?.includes("register") || snapshotRow.registration_date || snapshotRow.registered) result = "registered";
      else result = "contract";
    } else if (system === "mta_cd_awards") result = "award";
    else if (system === "mta_annual_contracts") result = "contract";
    else if (CITY_RECORD_SOURCES.has(system)) {
      const type = text(snapshotRow.type_of_notice_description || snapshotRow.type_of_notice || snapshotRow.stage)?.toLowerCase() || "";
      if (type.includes("intent to negotiate")) result = "intent_to_negotiate";
      else if (type.includes("vendor list")) result = "vendor_list";
      else if (type.includes("intent to award")) result = "intent_to_award";
      else if (type.includes("solicitation")) result = "solicitation";
      else if (type.includes("award")) result = "award";
    }
  }
  if (cacheable) stageCache.set(record, result);
  return result;
}

function latestSourceRecords(records) {
  const byRef = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    if (!record || typeof record !== "object") continue;
    const ref = observationRef(record);
    if (!ref) continue;
    const prior = byRef.get(ref);
    if (!prior || String(record.ingested_at || "") >= String(prior.ingested_at || "")) {
      byRef.set(ref, record);
    }
  }
  return [...byRef.values()];
}

function constructorRows(records) {
  return (Array.isArray(records) ? records : [])
    .filter((record) => PROCUREMENT_CONSTRUCTOR_SOURCES.includes(sourceSystem(record)));
}

/**
 * Gate construction on publisher-stable source ids and exact-only joins.
 * Empty input is valid: source availability belongs to the read-model envelope.
 */
export function auditProcurementIdentityGate(sourceRecords = [], options = {}) {
  const selected = constructorRows(sourceRecords);
  const stable = selected.filter(hasStableSourceId);
  const acceptedJoins = Array.isArray(options.acceptedJoins) ? options.acceptedJoins : [];
  const exactJoins = acceptedJoins.filter((join) =>
    join?.status === "accepted"
    && [
      "exact_contract_id", "exact_epin", "exact_contract_reporter_number",
      "exact_solicitation_id", "exact_event_id",
    ].includes(join?.basis)
    && text(join?.matched_value));
  const stableRate = selected.length ? stable.length / selected.length : 1;
  const exactPrecision = acceptedJoins.length ? exactJoins.length / acceptedJoins.length : 1;
  return {
    schema: "cityscroll.procurement_identity_audit.v1",
    selected_source_rows: selected.length,
    stable_source_id_rows: stable.length,
    stable_source_id_rate: stableRate,
    minimum_stable_source_id_rate: PROCUREMENT_IDENTITY_GATE_MIN_STABLE_RATE,
    accepted_exact_joins: exactJoins.length,
    accepted_join_rows: acceptedJoins.length,
    exact_join_precision: exactPrecision,
    required_exact_join_precision: 1,
    ok: stableRate >= PROCUREMENT_IDENTITY_GATE_MIN_STABLE_RATE && exactPrecision === 1,
  };
}

function componentFor(record, basis, matchedValue) {
  return {
    records: [record],
    basis,
    matched_value: matchedValue,
    contract_ids: new Set(),
    epins: new Set(),
    native_keys: new Map(),
    publisher_institution_ids: new Set(),
    procuring_institution_ids: new Set(),
    source_agency_labels: new Set(),
  };
}

function addRecord(component, record) {
  if (!component.records.includes(record)) component.records.push(record);
  const keys = identityKeys(record);
  if (keys.contract_id) component.contract_ids.add(keys.contract_id);
  if (keys.epin) component.epins.add(keys.epin);
  for (const { field, value } of keys.native) {
    if (!component.native_keys.has(field)) component.native_keys.set(field, new Set());
    component.native_keys.get(field).add(value);
  }
  const row = snapshot(record);
  if (row.publisher_institution_id) component.publisher_institution_ids.add(String(row.publisher_institution_id));
  if (row.procuring_institution_id) component.procuring_institution_ids.add(String(row.procuring_institution_id));
  if (row.source_agency_label) component.source_agency_labels.add(String(row.source_agency_label));
}

function nativeBasis(field) {
  return `exact_${field}`;
}

function mergeComponents(target, source, components) {
  for (const record of source.records) addRecord(target, record);
  const index = components.indexOf(source);
  if (index >= 0) components.splice(index, 1);
}

const procurementIdCache = new WeakMap();

function procurementId(component) {
  if (component && typeof component === "object" && procurementIdCache.has(component)) {
    return procurementIdCache.get(component);
  }
  const nativeFields = ["solicitation_id", "event_id", "contract_reporter_number"];
  let result = null;
  for (const field of nativeFields) {
    const values = [...(component.native_keys.get(field) || [])].sort();
    if (values.length === 1) {
      result = `procurement:${field.replaceAll("_id", "")}:${values[0]}`;
      break;
    }
  }
  if (!result && component.basis === "exact_publisher_source_id") {
    const first = component.records.slice().sort((a, b) =>
      String(observationRef(a)).localeCompare(String(observationRef(b))))[0];
    result = `procurement:source:${sourceSystem(first)}:${sourceId(first)}`;
  }
  if (!result) {
    const contracts = [...component.contract_ids].sort();
    if (contracts.length === 1) result = `procurement:contract:${contracts[0]}`;
    else {
      const epins = [...component.epins].sort();
      if (!contracts.length && epins.length === 1) result = `procurement:epin:${epins[0]}`;
      else {
        const first = component.records.slice().sort((a, b) =>
          String(observationRef(a)).localeCompare(String(observationRef(b))))[0];
        result = `procurement:source:${sourceSystem(first)}:${sourceId(first)}`;
      }
    }
  }
  if (component && typeof component === "object") procurementIdCache.set(component, result);
  return result;
}

function exactComponents(records) {
  const components = [];
  const byNative = new Map();
  const nativeRows = [];
  const byContract = new Map();
  const contractRows = [];
  const epinOnlyRows = [];

  for (const record of records) {
    const keys = identityKeys(record);
    if (keys.native.length) nativeRows.push(record);
    else if (keys.contract_id) contractRows.push(record);
    else epinOnlyRows.push(record);
  }

  for (const record of nativeRows) {
    const keys = identityKeys(record);
    const candidates = [...new Set(keys.native.flatMap(({ field, value }) => byNative.get(`${field}:${value}`) || []))];
    let component = candidates[0];
    if (!component) {
      const first = keys.native[0];
      component = componentFor(record, nativeBasis(first.field), first.value);
      components.push(component);
    }
    for (const candidate of candidates.slice(1)) mergeComponents(component, candidate, components);
    addRecord(component, record);
    for (const { field, value } of keys.native) byNative.set(`${field}:${value}`, component);
  }

  for (const record of contractRows) {
    const keys = identityKeys(record);
    let component = byContract.get(keys.contract_id);
    if (!component) {
      component = componentFor(record, "exact_contract_id", keys.contract_id);
      components.push(component);
      byContract.set(keys.contract_id, component);
    }
    addRecord(component, record);
  }

  const contractsByEpin = new Map();
  for (const component of components) {
    for (const epin of component.epins) {
      if (!contractsByEpin.has(epin)) contractsByEpin.set(epin, new Set());
      contractsByEpin.get(epin).add(component);
    }
  }

  const epinOnlyComponents = new Map();
  for (const record of epinOnlyRows) {
    const keys = identityKeys(record);
    const candidates = keys.epin ? [...(contractsByEpin.get(keys.epin) || [])] : [];
    if (candidates.length === 1) {
      addRecord(candidates[0], record);
      continue;
    }
    if (keys.epin && candidates.length === 0) {
      let component = epinOnlyComponents.get(keys.epin);
      if (!component) {
        component = componentFor(record, "exact_epin", keys.epin);
        components.push(component);
        epinOnlyComponents.set(keys.epin, component);
      }
      addRecord(component, record);
      continue;
    }
    const ref = observationRef(record);
    const component = componentFor(record, "exact_publisher_source_id", ref);
    addRecord(component, record);
    components.push(component);
  }

  return components;
}

function identityEdge(record, component, id) {
  const keys = identityKeys(record);
  let basis = component.basis;
  let matchedValue = component.matched_value;
  const native = keys.native.find(({ field, value }) => (
    component.native_keys.get(field)?.has(value)
  ));
  if (native) {
    basis = nativeBasis(native.field);
    matchedValue = native.value;
  } else if (component.basis === "exact_publisher_source_id") {
    basis = "exact_publisher_source_id";
    matchedValue = observationRef(record);
  } else if (component.contract_ids.has(keys.contract_id)) {
    basis = "exact_contract_id";
    matchedValue = keys.contract_id;
  } else if (keys.epin && component.epins.has(keys.epin)) {
    basis = "exact_epin";
    matchedValue = keys.epin;
  } else {
    basis = "exact_publisher_source_id";
    matchedValue = observationRef(record);
  }
  return {
    schema: PROCUREMENT_IDENTITY_EDGE_SCHEMA,
    status: "accepted",
    source_observation_ref: observationRef(record),
    procurement_id: id,
    basis,
    matched_value: matchedValue,
  };
}

function crossSourceJoins(components) {
  const joins = [];
  for (const component of components) {
    const id = procurementId(component);
    const records = component.records;
    const count = records.length;
    if (count < 2) continue;
    const entries = records.map((record) => ({
      record,
      keys: identityKeys(record),
      system: sourceSystem(record),
      ref: observationRef(record),
    }));
    const pairKeys = new Set();
    const collectPairs = (groups) => {
      const lists = [...groups.values()];
      for (let leftList = 0; leftList < lists.length; leftList += 1) {
        for (let rightList = leftList + 1; rightList < lists.length; rightList += 1) {
          for (const first of lists[leftList]) {
            for (const second of lists[rightList]) {
              const leftIndex = first < second ? first : second;
              const rightIndex = first < second ? second : first;
              pairKeys.add(leftIndex * count + rightIndex);
            }
          }
        }
      }
    };
    const addBucket = (map, key, system, index) => {
      if (!key) return;
      let groups = map.get(key);
      if (!groups) {
        groups = new Map();
        map.set(key, groups);
      }
      const list = groups.get(system);
      if (list) list.push(index);
      else groups.set(system, [index]);
    };
    const contractBuckets = new Map();
    const epinBuckets = new Map();
    const nativeBuckets = new Map();
    entries.forEach((entry, index) => {
      addBucket(contractBuckets, entry.keys.contract_id, entry.system, index);
      addBucket(epinBuckets, entry.keys.epin, entry.system, index);
      for (const { field, value } of entry.keys.native) {
        addBucket(nativeBuckets, `${field}\u0000${value}`, entry.system, index);
      }
    });
    for (const groups of contractBuckets.values()) collectPairs(groups);
    for (const groups of epinBuckets.values()) collectPairs(groups);
    for (const groups of nativeBuckets.values()) collectPairs(groups);
    for (const code of pairKeys) {
      const leftIndex = Math.floor(code / count);
      const rightIndex = code % count;
      const left = entries[leftIndex];
      const right = entries[rightIndex];
      if (left.system === right.system) continue;
      const leftKeys = left.keys;
      const rightKeys = right.keys;
      const native = leftKeys.native.find(({ field, value }) => rightKeys.native.some((candidate) => (
        candidate.field === field && candidate.value === value
      )));
      const contractIds = leftKeys.contract_id && rightKeys.contract_id === leftKeys.contract_id
        ? [leftKeys.contract_id] : [];
      const epins = leftKeys.epin && rightKeys.epin === leftKeys.epin ? [leftKeys.epin] : [];
      const basis = native ? nativeBasis(native.field)
        : contractIds.length ? "exact_contract_id" : epins.length ? "exact_epin" : null;
      const matchedValue = native?.value || contractIds[0] || epins[0] || null;
      if (!basis || !matchedValue) continue;
      joins.push({
        schema: PROCUREMENT_CROSS_SOURCE_JOIN_SCHEMA,
        status: "accepted",
        left_source_observation_ref: left.ref,
        right_source_observation_ref: right.ref,
        procurement_id: id,
        basis,
        matched_value: matchedValue,
      });
    }
  }
  return joins.sort((left, right) =>
    left.left_source_observation_ref.localeCompare(right.left_source_observation_ref)
    || left.right_source_observation_ref.localeCompare(right.right_source_observation_ref));
}

function sortedStages(stageRefs) {
  return [...stageRefs.entries()]
    .map(([stage, refs]) => ({ stage, source_observation_refs: [...refs].sort() }))
    .sort((left, right) => STAGE_ORDER.indexOf(left.stage) - STAGE_ORDER.indexOf(right.stage)
      || left.stage.localeCompare(right.stage));
}

function cityRecordHref(record) {
  const row = snapshot(record);
  const requestId = text(row.request_id || sourceId(record));
  return requestId ? `/notices/${encodeURIComponent(requestId)}` : null;
}

function createObject(component, edges) {
  const id = procurementId(component);
  const stageRefs = new Map();
  for (const record of component.records) {
    const stage = stageFor(record);
    if (!stageRefs.has(stage)) stageRefs.set(stage, new Set());
    stageRefs.get(stage).add(observationRef(record));
  }
  const objectEdges = Array.isArray(edges) ? edges : [];
  const identity = {
    contract_ids: [...component.contract_ids].sort(),
    epins: [...component.epins].sort(),
  };
  const passportActions = component.records
    .filter((record) => sourceSystem(record) === "passport_public_contracts")
    .map((record) => {
      const row = snapshot(record);
      return {
        ctr_id: row.ctr_id || null,
        epin: row.epin || row.epin_norm || null,
        contract_id: row.contract_id || null,
        action_key: row.action_key || row.epin_norm || row.epin || row.ctr_id || null,
        action_family_key: row.action_family_key || row.contract_id || row.epin_norm || row.epin || null,
        action_role: row.action_role || "base",
        contract_type: row.contract_type || null,
        source_date: row.registration_date || row.start_date || row.end_date || null,
      };
    })
    .sort((left, right) => String(left.action_key).localeCompare(String(right.action_key)));
  const nativeIdentity = {
    contract_reporter_numbers: [...(component.native_keys.get("contract_reporter_number") || [])].sort(),
    solicitation_ids: [...(component.native_keys.get("solicitation_id") || [])].sort(),
    event_ids: [...(component.native_keys.get("event_id") || [])].sort(),
  };
  if (Object.values(nativeIdentity).some((values) => values.length)) Object.assign(identity, nativeIdentity);
  return {
    object_type: "procurement",
    schema: PROCUREMENT_OBJECT_SCHEMA,
    procurement_id: id,
    canonical_id: id,
    source_observation_refs: objectEdges.map((edge) => edge.source_observation_ref).sort(),
    stages: sortedStages(stageRefs),
    identity_keys: identity,
    ...(passportActions.length ? {
      passport_action_family: {
        family_key: passportActions[0].action_family_key,
        actions: passportActions,
      },
    } : {}),
    institution_keys: {
      publisher_institution_ids: [...component.publisher_institution_ids].sort(),
      procuring_institution_ids: [...component.procuring_institution_ids].sort(),
      source_agency_labels: [...component.source_agency_labels].sort(),
    },
    identity_edges: objectEdges,
    lifecycle: null,
    compatibility: {
      canonical_href: procurementCanonicalHref(id),
      city_record_notice_hrefs: [],
    },
  };
}

const NATIVE_OBJECT_KEY_FIELDS = Object.freeze([
  ["contract_reporter_number", "contract_reporter_numbers"],
  ["solicitation_id", "solicitation_ids"],
  ["event_id", "event_ids"],
]);

function pushObjectKey(map, key, object) {
  if (!key) return;
  const bucket = map.get(key);
  if (bucket) bucket.push(object);
  else map.set(key, [object]);
}

/** Build ordered multimap lookups once for objects, never filtering per query. */
function buildObjectLookupIndex(objects) {
  const list = Array.isArray(objects) ? objects : [];
  const byContract = new Map();
  const byNative = new Map();
  const byEpin = new Map();
  const order = new Map();
  list.forEach((object, position) => {
    if (!object) return;
    order.set(object, position);
    const keys = object.identity_keys || {};
    for (const id of Array.isArray(keys.contract_ids) ? keys.contract_ids : []) {
      pushObjectKey(byContract, id, object);
    }
    for (const id of Array.isArray(keys.epins) ? keys.epins : []) {
      pushObjectKey(byEpin, id, object);
    }
    for (const [field, objectField] of NATIVE_OBJECT_KEY_FIELDS) {
      for (const value of Array.isArray(keys[objectField]) ? keys[objectField] : []) {
        pushObjectKey(byNative, `${field}\u0000${value}`, object);
      }
    }
  });
  return { list, byContract, byNative, byEpin, order };
}

function objectCandidatesForKeys(index, keys) {
  const byContract = keys.contract_id ? (index.byContract.get(keys.contract_id) || []) : [];
  if (byContract.length) return byContract;
  if (keys.native.length) {
    const matched = [];
    const seen = new Set();
    for (const { field, value } of keys.native) {
      for (const object of index.byNative.get(`${field}\u0000${value}`) || []) {
        if (seen.has(object)) continue;
        seen.add(object);
        matched.push(object);
      }
    }
    if (matched.length) return matched;
  }
  return keys.epin ? (index.byEpin.get(keys.epin) || []) : [];
}

function addStageRef(object, stage, ref) {
  if (!ref) return;
  if (!object.source_observation_refs.includes(ref)) {
    object.source_observation_refs = [...object.source_observation_refs, ref].sort();
  }
  const existing = object.stages.find((entry) => entry.stage === stage);
  if (existing) {
    if (!existing.source_observation_refs.includes(ref)) {
      existing.source_observation_refs = [...existing.source_observation_refs, ref].sort();
    }
  } else {
    object.stages = sortedStages(new Map([
      ...object.stages.map((entry) => [entry.stage, new Set(entry.source_observation_refs)]),
      [stage, new Set([ref])],
    ]));
  }
}

const NAMED_FISCAL_YEAR = /\b(?:FY|fiscal\s+year)\s*'?(?:20)?(\d{2})\b(\s*(?:[-–—/&]|to|through|and)\s*(?:FY\s*)?'?\d)?/gi;

/** The one fiscal year a title names, or null when it names none, several or a range. */
function namedFiscalYear(title) {
  const named = [...String(title || "").matchAll(NAMED_FISCAL_YEAR)];
  const years = new Set(named.map(([, year]) => 2000 + Number(year)));
  return years.size === 1 && !named.some(([, , range]) => range) ? [...years][0] : null;
}

/** Every PASSPort record of the contract runs July 1 to June 30 of the fiscal year. */
function runsForFiscalYear(object, year, recordsByRef) {
  const rows = object.source_observation_refs.map((ref) => recordsByRef.get(ref))
    .filter((record) => sourceSystem(record) === "passport_public_contracts").map(snapshot);
  return rows.length > 0 && rows.every((row) => (
    row.start_date === `07/01/${year - 1}` && row.end_date === `06/30/${year}`
  ));
}

/**
 * A yearly renewal can reuse the number of the year before, so one number names
 * two contracts. The award notice says which it is for when its title names the
 * year. A title without a year, or a year no single contract runs for, decides nothing.
 */
function contractForNamedYear(candidates, record, recordsByRef) {
  if (candidates.length < 2 || stageFor(record) !== "award") return null;
  const row = snapshot(record);
  const year = namedFiscalYear(row.short_title || row.title);
  if (!year) return null;
  const matches = candidates.filter((object) => runsForFiscalYear(object, year, recordsByRef));
  return matches.length === 1 ? matches[0] : null;
}

function attachCityRecordObservations(objects, cityRecords, objectIndex = null, recordsByRef = new Map()) {
  const index = objectIndex || buildObjectLookupIndex(objects);
  for (const record of cityRecords) {
    if (!hasStableSourceId(record)) continue;
    const candidates = objectCandidatesForKeys(index, identityKeys(record));
    const object = candidates.length === 1 ? candidates[0] : contractForNamedYear(candidates, record, recordsByRef);
    if (!object) continue;
    addStageRef(object, stageFor(record), observationRef(record));
    const href = cityRecordHref(record);
    if (href && !object.compatibility.city_record_notice_hrefs.includes(href)) {
      object.compatibility.city_record_notice_hrefs.push(href);
      object.compatibility.city_record_notice_hrefs.sort();
    }
  }
}

function lifecycleIdentity(lifecycle) {
  const contractIds = new Set();
  for (const entry of Array.isArray(lifecycle?.timeline) ? lifecycle.timeline : []) {
    const detail = entry?.detail || {};
    const id = exactKey(detail.contract_id || detail.contractId || detail.prime_contract_id);
    if (id) contractIds.add(id);
  }
  return {
    contract_ids: [...contractIds],
    epin: exactKey(lifecycle?.pin || lifecycle?.epin),
  };
}

function lifecycleCandidates(index, lifecycle) {
  const identity = lifecycleIdentity(lifecycle);
  if (identity.contract_ids.length) {
    const matched = new Set();
    for (const id of identity.contract_ids) {
      for (const object of index.byContract.get(id) || []) matched.add(object);
    }
    if (matched.size) {
      return [...matched].sort((left, right) => (
        (index.order.get(left) ?? 0) - (index.order.get(right) ?? 0)
      ));
    }
  }
  return identity.epin ? (index.byEpin.get(identity.epin) || []) : [];
}

function attachLifecycles(objects, lifecycles, objectIndex = null) {
  const index = objectIndex || buildObjectLookupIndex(objects);
  for (const lifecycle of Array.isArray(lifecycles) ? lifecycles : []) {
    if (!lifecycle || typeof lifecycle !== "object") continue;
    const candidates = lifecycleCandidates(index, lifecycle);
    if (candidates.length !== 1) continue;
    const object = candidates[0];
    if (object.lifecycle) {
      object.lifecycles = [...(object.lifecycles || [object.lifecycle]), lifecycle];
    } else {
      object.lifecycle = lifecycle;
    }
    for (const entry of Array.isArray(lifecycle.timeline) ? lifecycle.timeline : []) {
      if (entry?.status !== "matched" || entry?.source !== "city-record") continue;
      const requestId = text(entry?.detail?.request_id);
      if (!requestId) continue;
      const ref = `city_record:${requestId}`;
      addStageRef(object, text(entry.stage) || "unknown", ref);
      const href = `/notices/${encodeURIComponent(requestId)}`;
      if (!object.compatibility.city_record_notice_hrefs.includes(href)) {
        object.compatibility.city_record_notice_hrefs.push(href);
        object.compatibility.city_record_notice_hrefs.sort();
      }
    }
  }
}

/** Build canonical objects exclusively from accepted exact observation edges. */
export function buildProcurementObjects({
  sourceRecords = [],
  lifecycleRows = [],
  checkbookLookupRows = null,
  includeUnknownCheckbookCorroboration = false,
} = {}) {
  const gate = auditProcurementIdentityGate(sourceRecords);
  if (!gate.ok) {
    throw new Error(
      `procurement identity audit gate failed: stable=${gate.stable_source_id_rate} exact=${gate.exact_join_precision}`,
    );
  }

  const latest = latestSourceRecords(sourceRecords);
  const constructors = constructorRows(latest).filter(hasStableSourceId);
  const components = exactComponents(constructors);
  const edges = [];
  const edgesByProcurementId = new Map();
  for (const component of components) {
    const id = procurementId(component);
    let objectEdges = edgesByProcurementId.get(id);
    if (!objectEdges) {
      objectEdges = [];
      edgesByProcurementId.set(id, objectEdges);
    }
    for (const record of component.records) {
      const edge = identityEdge(record, component, id);
      edges.push(edge);
      objectEdges.push(edge);
    }
  }
  const crossSourceIdentityJoins = crossSourceJoins(components);
  const exactGate = auditProcurementIdentityGate(sourceRecords, {
    acceptedJoins: crossSourceIdentityJoins,
  });
  if (!exactGate.ok) throw new Error("procurement identity audit gate failed: non-exact accepted join");

  const objects = components.map((component) => (
    createObject(component, edgesByProcurementId.get(procurementId(component)) || [])
  ));
  const objectIndex = buildObjectLookupIndex(objects);
  attachCityRecordObservations(
    objects,
    latest.filter((record) => CITY_RECORD_SOURCES.has(sourceSystem(record))),
    objectIndex,
    new Map(latest.map((record) => [observationRef(record), record])),
  );
  attachLifecycles(objects, lifecycleRows, objectIndex);
  attachCheckbookPassportCorroboration(objects, {
    sourceRecords: latest,
    checkbookLookupRows,
    includeUnknown: includeUnknownCheckbookCorroboration,
  });
  objects.sort((left, right) => Number(isNativeProcurementObject(left)) - Number(isNativeProcurementObject(right))
    || left.procurement_id.localeCompare(right.procurement_id));
  edges.sort((left, right) => left.source_observation_ref.localeCompare(right.source_observation_ref));

  return {
    schema: "cityscroll.procurement_object_collection.v1",
    identity_gate: exactGate,
    objects,
    identity_edges: edges,
    cross_source_identity_joins: crossSourceIdentityJoins,
  };
}

export { procurementCanonicalHref } from "./procurement_route.mjs";

export function resolveProcurementRoute(value, objects = [], _options = {}) {
  let url;
  try {
    url = new URL(String(value || ""), "https://cityscroll.org");
  } catch {
    return null;
  }
  const match = url.pathname.match(/^\/procurements\/([^/?#]+)\/?$/);
  if (!match) return null;
  const id = decodeURIComponent(match[1]);
  return (Array.isArray(objects) ? objects : []).find((object) => object?.procurement_id === id) || null;
}

export const PROCUREMENT_SOURCE_SYSTEMS = Object.freeze([
  ...PROCUREMENT_CONSTRUCTOR_SOURCES,
  "city_record",
]);
