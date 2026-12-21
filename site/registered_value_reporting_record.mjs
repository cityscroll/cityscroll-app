// Opt-in dated case file for one registered-value reproduction.
//
// reconstructRegisteredValueMovement remains the reader for a single prime.
// This module does not change that return shape. It copies verified facts,
// primary locators, excluded identities, and the action-ledger residual into a
// portable record a second reporter can reopen. An unsupported subject stays
// on the source rows. Nothing here publishes a finding or accuses a party.

import { createHash } from "node:crypto";

import { reconstructRegisteredValueMovement } from "../capabilities/registered_value_evidence.mjs";

export const REGISTERED_VALUE_REPORTING_RECORD_SCHEMA = "cityscroll.registered_value_reporting_record.v1";
export const REPORTING_RECORD_ITEM_TYPE = "rv-report";

function text(value) {
  if (value == null) return "";
  return String(value).trim();
}

function utcDay(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text(value));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const stamp = Date.UTC(year, month - 1, day);
  const check = new Date(stamp);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return match[0];
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

function sha256(value) {
  return createHash("sha256").update(typeof value === "string" ? value : stableStringify(value)).digest("hex");
}

function periodOf(value, asOf) {
  if (value && typeof value === "object") {
    const start = utcDay(value.start);
    const end = utcDay(value.end);
    if (!start || !end || start > end) return null;
    return { start, end, end_inclusive: value.end_inclusive !== false };
  }
  const day = utcDay(value) || asOf;
  if (!day) return null;
  return { start: day, end: day, end_inclusive: true };
}

function subjectRequest(value) {
  const prime = text(value?.prime_contract_id ?? value?.primeContractId);
  const version = text(value?.contract_version ?? value?.contractVersion);
  if (!prime || !version) return null;
  if (text(value?.prime_vendor ?? value?.vendor) && !prime) return null;
  return { prime_contract_id: prime, contract_version: version };
}

function locatorFor(releaseId, prime, version) {
  return `checkbook-registered-expense:${releaseId}:${prime}@${version}`;
}

function withheld(base, reasons) {
  return {
    ...base,
    supported: false,
    reader: "source_records",
    status: "withheld",
    held_reasons: [...new Set(reasons)],
    subjects: [],
    investigation_item: null,
    observation_sha256: sha256(observationBody(base, [])),
    record_id: null,
  };
}

function observationBody(base, subjects) {
  return {
    schema: base.schema,
    agency: base.agency,
    as_of: base.as_of,
    release_id: base.release_id,
    ledger_cutoff: base.ledger_cutoff,
    selected_period: base.selected_period,
    subjects,
  };
}

function subjectEntry(reproduction, request) {
  const source = reproduction.source_records.find((row) => (
    row.prime_contract_id === request.prime_contract_id && row.contract_version === request.contract_version
  )) || reproduction.source_records[0] || null;
  const rowHash = source ? sha256(source) : null;
  const residual = reproduction.explanation?.residual_cents;
  const unresolved = [...(reproduction.held_reasons || [])];
  if (reproduction.supported && residual !== 0) unresolved.push("unallocated_residual");
  const alternative = reproduction.supported && residual !== 0 ? [{
    id: "unallocated_residual",
    statement: "The dated action ledger does not account for the full registered change. The residual remains unresolved.",
    residual_cents: residual,
    residual_amount: reproduction.explanation.residual_amount,
  }] : [];
  return {
    prime_contract_id: request.prime_contract_id,
    contract_version: request.contract_version,
    supported: reproduction.supported === true,
    reader: reproduction.reader,
    held_reasons: unresolved,
    fact: reproduction.fact,
    explanation: reproduction.explanation,
    alternative_explanations: alternative,
    primary_citations: source ? [{
      source: "checkbook-registered-expense",
      locator: locatorFor(reproduction.release_id, request.prime_contract_id, request.contract_version),
      release_id: reproduction.release_id,
      prime_contract_id: request.prime_contract_id,
      contract_version: request.contract_version,
      row_hash: rowHash,
    }] : [],
    row_hash: rowHash,
    source_record: source,
    included_identities: reproduction.cohort?.included_identities || [],
    excluded_identities: reproduction.cohort?.excluded_identities || [],
    duplicate_decisions: reproduction.duplicate_decisions || [],
    counterevidence: {
      excluded_actions: reproduction.explanation?.excluded_actions || [],
      excluded_identities: reproduction.cohort?.excluded_identities || [],
      alternative_explanations: alternative,
    },
    evidence_receipt: reproduction.evidence_receipt,
    previous_observation_ids: [],
  };
}

function recordIdFor(base, subjects) {
  return `rvr:${sha256({
    agency: base.agency,
    as_of: base.as_of,
    release_id: base.release_id,
    ledger_cutoff: base.ledger_cutoff,
    subjects: subjects.map((entry) => ({
      prime_contract_id: entry.prime_contract_id,
      contract_version: entry.contract_version,
      row_hash: entry.row_hash,
      reader: entry.reader,
      held_reasons: entry.held_reasons,
    })),
  }).slice(0, 24)}`;
}

/**
 * Build a portable reporting record from one frozen release.
 * Pass exact prime and version identities. A vendor label is not an identity.
 *
 * @param {object} input
 * @param {string} input.agency reporter starting agency
 * @param {string} input.as_of case-file day, YYYY-MM-DD
 * @param {string} input.release_id
 * @param {string} input.ledger_cutoff
 * @param {{start: string, end: string}|string} input.selected_period
 * @param {Array<object>} input.rows
 * @param {Array<object>} [input.actions]
 * @param {Array<{prime_contract_id: string, contract_version: string}>} input.subjects
 */
export function buildRegisteredValueReportingRecord(input = {}) {
  const asOf = utcDay(input.as_of ?? input.asOf);
  const releaseId = text(input.release_id ?? input.releaseId);
  const cutoff = utcDay(input.ledger_cutoff ?? input.ledgerCutoff);
  const agency = text(input.agency).slice(0, 200);
  const rows = Array.isArray(input.rows) ? input.rows : [];
  const actions = Array.isArray(input.actions) ? input.actions : [];
  const period = periodOf(input.selected_period ?? input.selectedPeriod, asOf);
  const requested = Array.isArray(input.subjects) ? input.subjects : [];
  const base = {
    schema: REGISTERED_VALUE_REPORTING_RECORD_SCHEMA,
    agency: agency || null,
    as_of: asOf,
    release_id: releaseId || null,
    ledger_cutoff: cutoff,
    selected_period: period,
    cohort: { included_identities: [], excluded_identities: [] },
    source_records: rows.map((row) => ({
      prime_contract_id: text(row?.prime_contract_id ?? row?.primeContractId),
      contract_version: text(row?.contract_version ?? row?.contractVersion),
      original_registered_amount: row?.original_registered_amount ?? row?.original_amount ?? null,
      current_registered_amount: row?.current_registered_amount ?? row?.current_amount ?? null,
      release_id: text(row?.release_id ?? row?.releaseId) || releaseId || null,
    })),
    correction_history: [],
    previous_observations: [],
    dismissal: null,
    publication: "withheld",
  };

  const reasons = [];
  if (!agency) reasons.push("missing_agency");
  if (!asOf) reasons.push("missing_as_of");
  if (!releaseId) reasons.push("missing_release");
  if (!cutoff) reasons.push("missing_ledger_cutoff");
  if (!period) reasons.push("missing_selected_period");
  if (!rows.length) reasons.push("missing_source");
  const parsedSubjects = [];
  for (const entry of requested) {
    const vendorOnly = text(entry?.prime_vendor ?? entry?.vendor) && !text(entry?.prime_contract_id ?? entry?.primeContractId);
    if (vendorOnly || (entry && !subjectRequest(entry))) {
      reasons.push("unsupported_attribution");
      continue;
    }
    const subject = subjectRequest(entry);
    if (subject) parsedSubjects.push(subject);
  }
  if (!parsedSubjects.length) reasons.push("missing_subject");
  if (reasons.length) return withheld(base, reasons);

  const subjects = parsedSubjects.map((request) => subjectEntry(reconstructRegisteredValueMovement({
    release_id: releaseId,
    as_of: asOf,
    ledger_cutoff: cutoff,
    prime_contract_id: request.prime_contract_id,
    contract_version: request.contract_version,
    rows,
    actions,
  }), request));

  const populationBreak = subjects.some((entry) => (
    entry.reader === "source_records"
    || entry.held_reasons.includes("release_mismatch")
    || entry.held_reasons.includes("mixed_versions")
    || entry.held_reasons.includes("conflicting_values")
    || entry.held_reasons.includes("missing_record")
    || entry.held_reasons.includes("missing_amounts")
  ));
  const included = [...new Set(subjects.flatMap((entry) => entry.included_identities))].sort();
  const excluded = subjects.flatMap((entry) => entry.excluded_identities);
  const record = {
    ...base,
    supported: subjects.every((entry) => entry.supported) && !populationBreak,
    reader: populationBreak ? "source_records" : "registered_value_evidence",
    status: populationBreak ? "withheld" : "open",
    held_reasons: populationBreak ? [...new Set(subjects.flatMap((entry) => entry.held_reasons))] : [],
    cohort: { included_identities: included, excluded_identities: excluded },
    subjects: populationBreak ? subjects.map((entry) => ({
      ...entry,
      fact: null,
      explanation: null,
      evidence_receipt: null,
      alternative_explanations: [],
      reader: "source_records",
    })) : subjects,
  };
  record.record_id = recordIdFor(base, record.subjects);
  record.observation_sha256 = sha256(observationBody(record, record.subjects));
  record.investigation_item = record.supported ? investigationItemForReportingRecord(record) : null;
  return record;
}

/** Canonical observation bytes. Correction history is outside this digest. */
export function reportingObservationBytes(record) {
  if (!record || record.schema !== REGISTERED_VALUE_REPORTING_RECORD_SCHEMA) return null;
  return stableStringify(observationBody(record, record.subjects || []));
}

/**
 * Replay a later release into a new case file. The prior observation digest is copied
 * and is not recomputed from the replacement amounts.
 */
export function correctRegisteredValueReportingRecord(prior, nextInput = {}) {
  const parsed = parseRegisteredValueReportingRecord(prior);
  if (!parsed) return null;
  const next = buildRegisteredValueReportingRecord(nextInput);
  const priorBytes = reportingObservationBytes(parsed);
  next.correction_history = (parsed.correction_history || []).concat([{
    record_id: parsed.record_id,
    as_of: parsed.as_of,
    observation_sha256: parsed.observation_sha256,
    observation_bytes: priorBytes,
    superseded_on: next.as_of,
  }]);
  next.previous_observations = (parsed.previous_observations || []).concat([{
    record_id: parsed.record_id,
    as_of: parsed.as_of,
    observation_sha256: parsed.observation_sha256,
  }]);
  next.investigation_item = next.supported ? investigationItemForReportingRecord(next) : null;
  return next;
}

/** Document a dismissal. The observation digest stays on the prior bytes. */
export function dismissRegisteredValueReportingRecord(record, dismissal = {}) {
  const parsed = parseRegisteredValueReportingRecord(record);
  if (!parsed || parsed.status === "withheld") return null;
  const reason = text(dismissal.reason).slice(0, 500);
  const dismissedOn = utcDay(dismissal.dismissed_on ?? dismissal.dismissedOn);
  if (!reason || !dismissedOn) return null;
  return {
    ...parsed,
    status: "dismissed",
    dismissal: { reason, dismissed_on: dismissedOn },
  };
}

/**
 * Reopen only when the next inputs change the observation.
 * The documented dismissal stays in the correction history.
 */
export function reopenRegisteredValueReportingRecord(record, nextInput = {}) {
  const parsed = parseRegisteredValueReportingRecord(record);
  if (!parsed) return null;
  const next = correctRegisteredValueReportingRecord(parsed, nextInput);
  if (!next) return null;
  if (next.observation_sha256 === parsed.observation_sha256) {
    return parsed.status === "dismissed" ? parsed : next;
  }
  next.status = next.supported ? "open" : next.status;
  if (parsed.dismissal) {
    next.correction_history = next.correction_history.concat([{
      record_id: parsed.record_id,
      kind: "dismissal_superseded",
      dismissal: parsed.dismissal,
    }]);
    next.dismissal = null;
  }
  return next;
}

/** Opt-in adapter into the local Investigation item union. Returns null when withheld. */
export function investigationItemForReportingRecord(record) {
  if (!record || record.schema !== REGISTERED_VALUE_REPORTING_RECORD_SCHEMA || record.supported !== true) return null;
  const id = text(record.record_id).slice(0, 120);
  const added = utcDay(record.as_of) || "";
  if (!id || !added) return null;
  const primes = (record.subjects || []).map((entry) => entry.prime_contract_id).join(", ");
  return {
    t: REPORTING_RECORD_ITEM_TYPE,
    id,
    title: text(`${record.agency} registered value ${added}`).slice(0, 300),
    meta: text(`${record.release_id} · ${primes}`).slice(0, 300),
    note: text(`Dated evidence record ${id}. Reader ${record.reader}. Publication withheld.`).slice(0, 1000),
    added,
  };
}

/** Add the opt-in item once. Existing signal items are left untouched. */
export function addReportingRecordToInvestigation(items, record) {
  if (!Array.isArray(items)) return false;
  const item = investigationItemForReportingRecord(record);
  if (!item) return false;
  if (items.some((entry) => entry?.t === item.t && entry?.id === item.id)) return false;
  items.push(item);
  return true;
}

export function parseRegisteredValueReportingRecord(value) {
  const record = typeof value === "string" ? tryParse(value) : value;
  if (!record || record.schema !== REGISTERED_VALUE_REPORTING_RECORD_SCHEMA) return null;
  if (!utcDay(record.as_of) || !Array.isArray(record.subjects)) return null;
  if (record.status !== "withheld" && !text(record.record_id)) return null;
  const bytes = reportingObservationBytes(record);
  if (!bytes || (record.observation_sha256 && record.observation_sha256 !== sha256(bytes))) return null;
  for (const entry of record.correction_history || []) {
    if (entry?.observation_bytes && entry.observation_sha256 && sha256(entry.observation_bytes) !== entry.observation_sha256) return null;
  }
  return record;
}

function tryParse(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}
