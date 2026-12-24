#!/usr/bin/env node
// Replay publisher relation generations from a verified release directory.
// Agency funding links are admitted only when the Checkbook registration key
// and suffix match an accepted manifest. Absent, invalid and failed inputs
// stay isolated. Only a verified receipt whose digest matches the payload
// may activate funding facts. Rollback restores the previous generation.
// Person rows are not part of this result.
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const RELATION_RECEIPT_SCHEMA = 'cityscroll.procurement_relation_receipt.v1';
export const CHECKBOOK_MANIFEST_SCHEMA = 'cityscroll.checkbook_registration_manifest.v1';
export const FUNDING_LINK_KIND = 'agency_funding_link';
const RELATION_LIMIT = 16;

function calendarDay(value) {
  if (typeof value !== 'string' || value.length !== 10) return false;
  if (value[4] !== '-' || value[7] !== '-') return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  return Number.isInteger(year) && Number.isInteger(month) && Number.isInteger(day)
    && month >= 1 && month <= 12 && day >= 1 && day <= 31;
}

export function registrationSuffix(key) {
  if (typeof key !== 'string' || key.length < 3 || key.length > RELATION_LIMIT) return null;
  let dash = -1;
  for (let index = 0; index < RELATION_LIMIT; index += 1) {
    if (index >= key.length) break;
    const code = key.charCodeAt(index);
    const digit = code >= 48 && code <= 57;
    const upper = code >= 65 && code <= 90;
    if (code === 45) {
      if (index === 0 || dash === index - 1) return null;
      dash = index;
      continue;
    }
    if (!digit && !upper) return null;
  }
  if (dash <= 0 || dash >= key.length - 1) return null;
  return key.slice(dash + 1);
}

function findRegistration(registrations, key) {
  if (!Array.isArray(registrations)) return { state: 'missing' };
  if (registrations.length > RELATION_LIMIT) return { state: 'over_bound' };
  let found = null;
  for (const row of registrations) {
    if (!row || row.registration_key !== key) continue;
    if (found) return { state: 'duplicate' };
    found = row;
  }
  return found ? { state: 'found', row: found } : { state: 'missing' };
}

export function indexCheckbookRegistrations(manifest) {
  if (!manifest || manifest.schema !== CHECKBOOK_MANIFEST_SCHEMA || manifest.status !== 'accepted') {
    return { state: 'unavailable', reason: 'checkbook_manifest_not_accepted', registrations: [] };
  }
  const registrations = Array.isArray(manifest.registrations) ? manifest.registrations : [];
  if (!registrations.length) return { state: 'unavailable', reason: 'no_registrations', registrations: [] };
  if (registrations.length > RELATION_LIMIT) return { state: 'unavailable', reason: 'over_bound', registrations: [] };
  let usable = 0;
  for (const row of registrations) {
    const suffix = registrationSuffix(row?.registration_key);
    if (!suffix || suffix !== row.suffix || typeof row.contract_id !== 'string' || !row.contract_id) continue;
    const located = findRegistration(registrations, row.registration_key);
    if (located.state === 'duplicate') return { state: 'unavailable', reason: 'duplicate_registration_key', registrations: [] };
    usable += 1;
  }
  if (!usable) return { state: 'unavailable', reason: 'no_registrations', registrations: [] };
  return { state: 'accepted', reason: null, registrations };
}

function periodOk(period) {
  return Boolean(
    period
    && typeof period.id === 'string'
    && period.id
    && Number.isInteger(period.amount)
    && period.amount >= 0
    && calendarDay(period.start)
    && calendarDay(period.end)
    && period.start <= period.end
  );
}

function periodAlreadyCopied(copied, id) {
  for (const prior of copied) {
    if (prior.id === id) return true;
  }
  return false;
}

function collectPeriods(periods) {
  if (!Array.isArray(periods) || !periods.length || periods.length > RELATION_LIMIT) return null;
  const copied = [];
  let total = 0;
  for (const period of periods) {
    if (!periodOk(period) || periodAlreadyCopied(copied, period.id)) return null;
    copied.push({ id: period.id, amount: period.amount, start: period.start, end: period.end });
    total += period.amount;
  }
  return { total, periods: copied };
}

export function reconcileFundingRecord(record, checkbookIndex) {
  if (checkbookIndex?.state !== 'accepted') {
    return { ok: false, reason: checkbookIndex?.reason || 'checkbook_manifest_not_accepted' };
  }
  const key = record?.registration_key;
  const suffix = registrationSuffix(key);
  if (!suffix) return { ok: false, reason: 'registration_key_not_in_checkbook' };
  const located = findRegistration(checkbookIndex.registrations, key);
  if (located.state === 'duplicate') return { ok: false, reason: 'duplicate_registration_key' };
  if (located.state !== 'found') return { ok: false, reason: 'registration_key_not_in_checkbook' };
  const listed = located.row;
  if (listed.suffix !== suffix || record.suffix !== suffix) return { ok: false, reason: 'incompatible_suffix' };
  if (typeof listed.contract_id !== 'string' || !listed.contract_id) return { ok: false, reason: 'registration_key_not_in_checkbook' };
  const collected = collectPeriods(record.periods);
  if (!collected) return { ok: false, reason: 'invalid_periods' };
  if (!Number.isInteger(record.total) || record.total !== collected.total) return { ok: false, reason: 'total_mismatch' };
  if (!calendarDay(record.source_as_of) || typeof record.agency_id !== 'string' || !record.agency_id) {
    return { ok: false, reason: 'missing_source_date' };
  }
  return {
    ok: true,
    link: {
      id: `funding/${record.agency_id}/${key}`,
      kind: FUNDING_LINK_KIND,
      agency_id: record.agency_id,
      registration_key: key,
      suffix,
      contract_id: listed.contract_id,
      total: record.total,
      period_count: collected.periods.length,
      periods: collected.periods,
      source_as_of: record.source_as_of,
      identity: { registration_key: key, contract_id: listed.contract_id },
    },
  };
}

export function projectFundingLinks(records, manifest) {
  const checkbookIndex = indexCheckbookRegistrations(manifest);
  const links = [];
  const rejected = [];
  if (checkbookIndex.state !== 'accepted') {
    return { state: 'unavailable', links, rejected: [{ reason: checkbookIndex.reason }], checkbook: checkbookIndex.state };
  }
  const list = Array.isArray(records) ? records : [];
  if (list.length > RELATION_LIMIT) {
    return { state: 'unavailable', links, rejected: [{ reason: 'over_bound' }], checkbook: 'accepted' };
  }
  for (const record of list) {
    const result = reconcileFundingRecord(record, checkbookIndex);
    if (result.ok) links.push(result.link);
    else rejected.push({ registration_key: record?.registration_key || null, reason: result.reason });
  }
  return { state: links.length ? 'accepted' : 'unavailable', links, rejected, checkbook: 'accepted' };
}

export function publicFundingPayload(projection) {
  const links = [];
  const source = projection?.links || [];
  for (const link of source) {
    links.push({
      id: link.id,
      kind: link.kind,
      agency_id: link.agency_id,
      registration_key: link.registration_key,
      suffix: link.suffix,
      contract_id: link.contract_id,
      total: link.total,
      period_count: link.period_count,
      periods: link.periods,
      source_as_of: link.source_as_of,
      identity: link.identity,
    });
  }
  return { state: projection?.state || 'unavailable', links, rejected_count: projection?.rejected?.length || 0 };
}

export function readAgencyFundingLinks({ records, checkbookManifest } = {}) {
  const projection = projectFundingLinks(records, checkbookManifest);
  const payload = publicFundingPayload(projection);
  let total = 0;
  let periodCount = 0;
  for (const link of payload.links) {
    total += link.total;
    periodCount += link.period_count;
  }
  return {
    state: payload.state === 'accepted' ? 'available' : 'unavailable',
    rows: payload.links,
    rejected_count: payload.rejected_count,
    total,
    period_count: periodCount,
  };
}

export function materializeAgencyFundingLinks({ records, checkbookManifest } = {}) {
  const projection = projectFundingLinks(records, checkbookManifest);
  if (projection.state !== 'accepted') {
    return {
      state: 'unavailable',
      records: [],
      rejected: projection.rejected,
      reason: projection.rejected[0]?.reason || 'unavailable',
    };
  }
  return { state: 'available', records: projection.links, rejected: projection.rejected, reason: null };
}

export function payloadDigest(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function receiptAccepts(receipt, payload) {
  if (!receipt || receipt.schema !== RELATION_RECEIPT_SCHEMA || receipt.status !== 'verified') return false;
  if (typeof receipt.revision !== 'string' || !receipt.revision) return false;
  if (typeof receipt.payload_sha256 !== 'string' || receipt.payload_sha256 !== payloadDigest(payload)) return false;
  return true;
}

export function replayRelationGenerations(generations) {
  let active = null;
  let previous = null;
  const steps = [];
  const list = Array.isArray(generations) ? generations : [];
  for (const generation of list) {
    const id = generation?.id || null;
    if (!generation || generation.kind === 'absent' || generation.payload == null) {
      steps.push({ id, result: 'unavailable', active_id: active?.id || null });
      continue;
    }
    if (generation.kind === 'rollback') {
      if (!receiptAccepts(generation.receipt, generation.payload) || !previous) {
        steps.push({ id, result: 'isolated', active_id: active?.id || null, reason: previous ? 'receipt_rejected' : 'no_prior_generation' });
        continue;
      }
      active = previous;
      steps.push({ id, result: 'rolled_back', active_id: active.id, fact_count: active.facts.length });
      continue;
    }
    if (generation.kind !== 'accepted' || !receiptAccepts(generation.receipt, generation.payload)) {
      steps.push({ id, result: 'isolated', active_id: active?.id || null, reason: 'receipt_rejected' });
      continue;
    }
    const projected = projectFundingLinks(generation.payload.records, generation.payload.checkbook);
    const readback = readAgencyFundingLinks({ records: generation.payload.records, checkbookManifest: generation.payload.checkbook });
    if (projected.state !== 'accepted' || readback.state !== 'available') {
      steps.push({ id, result: 'isolated', active_id: active?.id || null, reason: 'projection_rejected' });
      continue;
    }
    previous = active;
    active = { id, revision: generation.receipt.revision, facts: publicFundingPayload(projected).links, readback };
    steps.push({ id, result: 'activated', active_id: id, revision: generation.receipt.revision, fact_count: active.facts.length });
  }
  return {
    state: active ? 'available' : 'unavailable',
    active_id: active?.id || null,
    revision: active?.revision || null,
    facts: active?.facts || [],
    readback: active?.readback || { state: 'unavailable', rows: [], total: 0, period_count: 0 },
    steps,
  };
}

function orderedJsonNames(dir) {
  const names = [];
  for (const name of readdirSync(dir)) {
    if (typeof name !== 'string' || !name.endsWith('.json')) continue;
    if (names.length >= RELATION_LIMIT) return null;
    names.push(name);
  }
  for (let index = 1; index < RELATION_LIMIT; index += 1) {
    if (index >= names.length) break;
    const value = names[index];
    let slot = index;
    for (let probe = 0; probe < RELATION_LIMIT; probe += 1) {
      if (probe >= index) break;
      if (slot === index && names[probe] > value) slot = probe;
    }
    for (let shift = 0; shift < RELATION_LIMIT; shift += 1) {
      const from = index - shift;
      if (from <= slot) break;
      names[from] = names[from - 1];
    }
    names[slot] = value;
  }
  return names;
}

export function readReleaseDirectory(dir) {
  if (!dir || !existsSync(dir)) {
    return { state: 'unavailable', reason: 'release_absent', replay: replayRelationGenerations([{ id: 'absent', kind: 'absent' }]) };
  }
  const names = orderedJsonNames(dir);
  if (!names) {
    return { state: 'unavailable', reason: 'release_over_bound', replay: replayRelationGenerations([{ id: 'over', kind: 'absent' }]) };
  }
  const generations = [];
  for (const name of names) {
    let parsed;
    try { parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')); }
    catch { generations.push({ id: name, kind: 'invalid', payload: { broken: true }, receipt: null }); continue; }
    if (parsed.schema !== 'cityscroll.procurement_relation_generation.v1') {
      generations.push({ id: name, kind: 'invalid', payload: parsed, receipt: parsed.receipt || null });
      continue;
    }
    generations.push(parsed);
  }
  if (!generations.length) {
    return { state: 'unavailable', reason: 'release_absent', replay: replayRelationGenerations([{ id: 'absent', kind: 'absent' }]) };
  }
  const replay = replayRelationGenerations(generations);
  return { state: replay.state, reason: null, replay };
}

function main() {
  const dirFlag = process.argv.indexOf('--release-dir');
  const dir = dirFlag >= 0 ? process.argv[dirFlag + 1] : null;
  const result = readReleaseDirectory(dir);
  console.log(JSON.stringify({
    schema: 'cityscroll.procurement_relation_readback.v1',
    state: result.state,
    reason: result.reason,
    active_id: result.replay.active_id,
    revision: result.replay.revision,
    fact_count: result.replay.facts.length,
    steps: result.replay.steps,
  }));
  if (result.state === 'unavailable' && result.reason === 'release_absent' && dir) process.exitCode = 2;
}

if (process.argv[1] && process.argv[1].endsWith('verify_procurement_relations.mjs')) main();
