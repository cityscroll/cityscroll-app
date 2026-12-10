#!/usr/bin/env node

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readProcurementBrowsePopulation } from './lib/procurement_browse_population_io.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const censusPath = path.join(repoRoot, 'warehouse/fixtures/authority-native-procurement/institution_source_census.v1.json');
const census = JSON.parse(fs.readFileSync(censusPath, 'utf8'));

const sha256 = (filePath) => crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function rowsForAgency(rows, pattern) {
  const re = new RegExp(pattern, 'i');
  return rows.filter((row) => re.test(String(row.agency_name ?? '')));
}

// Reviewed Checkbook movement for Department of Education. The served count
// may move from 4,678 to 4,663 only when the contract-id difference is exactly
// these additions together with exactly these expirations. The 9 additions are
// registered Checkbook contracts newly observed with registration date 2026-12-04
// (7 start 2026-12-04; 2 are UPK contracts that start 2026-07-01). The 24
// expirations start or were registered on or before 2025-12-05, which is before
// the 2025-12-06 floor of the unchanged 365-day window; each remains a registered
// Checkbook contract. The 720-hour and 365-day windows are unchanged. Any other
// difference still refuses.
// The per-id evidence is docs/evidence/authority-native-procurement/doe-census-2026-12-06/movement.csv.
export const DOE_REVIEWED_CHECKBOOK_ADDITIONS = Object.freeze([
  'CT104020273051461',
  'CT104020273057009',
  'CT104020273057571',
  'CT104020273058025',
  'CT104020273058535',
  'CT104020273059056',
  'CT104020273059205',
  'CT104020279762708',
  'CT104020279762765',
]);

export const DOE_REVIEWED_WINDOW_EXPIRATIONS = Object.freeze([
  'CT104020263027339',
  'CT104020263040163',
  'CT104020263053549',
  'CT104020263053962',
  'CT104020263054053',
  'CT104020263054298',
  'CT104020263055073',
  'CT104020263056082',
  'CT104020263056086',
  'CT104020263058676',
  'CT104020263058997',
  'CT104020263061381',
  'CT104020263061586',
  'CT104020263061625',
  'CT104020263061815',
  'CT104020263062060',
  'CT104020263062130',
  'CT104020263062179',
  'CT104020263062205',
  'CT104020263062369',
  'CT104020263062486',
  'CT104020263062574',
  'CT104020263062648',
  'CT104020263062864',
]);

const DOE_AGENCY_PATTERN = /department of education|^education$|education admin|^doe$/i;

export function doeContractIds(rows) {
  const ids = new Set();
  for (const row of rows || []) {
    if (!DOE_AGENCY_PATTERN.test(String(row?.agency_name ?? ''))) continue;
    const id = String(row?.contract_id ?? '').trim();
    if (!id) throw new Error('DOE browse row is missing contract_id');
    if (ids.has(id)) throw new Error(`DOE browse contract_id is duplicated: ${id}`);
    ids.add(id);
  }
  return ids;
}

export function loadServedDoeContractIds(browsePath = path.join(repoRoot, 'site/data/procurement_browse_rows.json')) {
  return doeContractIds(readProcurementBrowsePopulation(browsePath).rows);
}

export function doeCensusReviewRecord({ decision, previous, reviewedAt } = {}) {
  const priorCount = decision.count - decision.added.length + decision.removed.length;
  const shared = {
    reviewed_at: reviewedAt,
    reviewer: 'delegated reviewer',
    authority: 'standing site-owner direction',
    previous_reviewed_at: previous?.reviewed_at || null,
    previous_doe_canonical_rows: priorCount,
  };
  if (decision.action === 'apply_reviewed_additions') {
    return {
      ...shared,
      reason: `${decision.added.length} newly observed Department of Education Checkbook contracts, inside the 365-day award window`,
      added_contract_ids: [...decision.added],
      evidence_artifact: 'docs/evidence/authority-native-procurement/doe-census-2026-11-29/additions.csv',
    };
  }
  if (decision.action === 'apply_reviewed_window_movement') {
    return {
      ...shared,
      reason: `${decision.added.length} newly observed Department of Education Checkbook contracts, and ${decision.removed.length} expirations at the 365-day lower cutoff`,
      added_contract_ids: [...decision.added],
      removed_contract_ids: [...decision.removed],
      evidence_artifact: 'docs/evidence/authority-native-procurement/doe-census-2026-12-06/movement.csv',
    };
  }
  throw new Error(`DOE census review record is not defined for ${decision?.action}`);
}

export function doeCensusCountDecision({ recordedIds, measuredIds, recordedCount } = {}) {
  if (!(recordedIds instanceof Set) || !(measuredIds instanceof Set)) {
    throw new Error('DOE census decision requires contract-id sets');
  }
  if (!Number.isInteger(recordedCount) || recordedCount < 0) {
    throw new Error('DOE census decision requires a recorded count');
  }
  if (recordedIds.size !== recordedCount) {
    return {
      action: 'refuse',
      reason: `recorded DOE count ${recordedCount} does not match ${recordedIds.size} contract ids`,
    };
  }
  const added = [...measuredIds].filter((id) => !recordedIds.has(id)).sort();
  const removed = [...recordedIds].filter((id) => !measuredIds.has(id)).sort();
  if (added.length === 0 && removed.length === 0) {
    return { action: 'keep', count: recordedCount, added, removed };
  }
  const expected = [...DOE_REVIEWED_CHECKBOOK_ADDITIONS].sort();
  const exactAddition = removed.length === 0
    && added.length === expected.length
    && added.every((id, index) => id === expected[index]);
  if (exactAddition) {
    return { action: 'apply_reviewed_additions', count: measuredIds.size, added, removed };
  }
  const expectedRemoved = [...DOE_REVIEWED_WINDOW_EXPIRATIONS].sort();
  const exactWindowMovement = added.length === expected.length
    && added.every((id, index) => id === expected[index])
    && removed.length === expectedRemoved.length
    && removed.every((id, index) => id === expectedRemoved[index]);
  if (exactWindowMovement) {
    return { action: 'apply_reviewed_window_movement', count: measuredIds.size, added, removed };
  }
  return {
    action: 'refuse',
    reason: `DOE canonical row count changed (${recordedCount} -> ${measuredIds.size}); `
      + `unreviewed contract-id difference added=${added.join(',') || 'none'} `
      + `removed=${removed.join(',') || 'none'}`,
  };
}

function sourceNames(row) {
  if (Array.isArray(row.source_systems)) return row.source_systems;
  return Array.isArray(row.source_observation_refs)
    ? row.source_observation_refs.map((ref) => String(ref).split(':', 1)[0]).filter(Boolean)
    : [];
}

export function checkCensus() {
  assert(census.schema === 'cityscroll.authority_native_source_census.v1', 'unexpected census schema');
  assert(census.production_adapter_change === false, 'census must not change production adapters');
  assert(Array.isArray(census.production_cards) && census.production_cards.length === 0, 'production cards must be empty');
  assert(typeof census.overlap_method === 'string' && census.overlap_method.includes('exact'), 'overlap method must be explicit and exact');

  const receipts = new Map((census.source_receipts ?? []).map((receipt) => [receipt.source_id, receipt]));
  assert(receipts.size > 0, 'source receipts are required');
  for (const receipt of receipts.values()) {
    assert(typeof receipt.endpoint === 'string' && /^https:\/\//.test(receipt.endpoint), `${receipt.source_id} receipt lacks HTTPS endpoint`);
    assert(receipt.http_status === 200, `${receipt.source_id} receipt is not a successful fetch`);
    assert(/^[a-f0-9]{64}$/.test(receipt.sha256), `${receipt.source_id} receipt lacks SHA-256 fingerprint`);
  }

  const dispositions = new Set(census.disposition_vocabulary);
  assert(census.sources.length > 0, 'source census is empty');
  for (const source of census.sources) {
    assert(dispositions.has(source.disposition), `${source.source_id} has invalid disposition`);
    for (const field of ['publication_stages', 'official_endpoints', 'identifiers', 'access_requirements', 'cadence', 'historical_depth', 'measured_overlap', 'reason']) {
      assert(source[field] !== undefined, `${source.source_id} is missing ${field}`);
    }
    assert(Array.isArray(source.official_endpoints) && source.official_endpoints.length > 0, `${source.source_id} lacks official endpoint`);
    assert(Array.isArray(source.identifiers) && source.identifiers.length > 0, `${source.source_id} lacks identifier evidence`);
    assert(typeof source.reason === 'string' && source.reason.length > 20, `${source.source_id} lacks a backstage disposition reason`);
  }

  const fixtureStages = new Map(census.fixtures.map((fixture) => [fixture.fixture_id, fixture.observation_type]));
  for (const institution of ['SCA', 'Port Authority of New York and New Jersey']) {
    const fixtures = census.fixtures.filter((fixture) => fixture.institution === institution);
    assert(fixtures.some((fixture) => fixture.observation_type === 'opportunity'), `${institution} lacks an opportunity fixture`);
    assert(fixtures.some((fixture) => ['intent_to_award', 'bid_opening_result', 'award'].includes(fixture.observation_type)), `${institution} lacks an award/result fixture`);
    for (const fixture of fixtures) {
      assert(fixture.official_source_url || fixture.source_url, `${fixture.fixture_id} lacks an official source URL`);
      assert(receipts.has(fixture.fixture_id) || receipts.has(fixture.source_id) || typeof fixture.freeze_note === 'string', `${fixture.fixture_id} lacks a frozen source receipt or freeze note`);
      assert(fixture.frozen_on === census.observed_on, `${fixture.fixture_id} freeze date changed`);
    }
  }
  assert(fixtureStages.get('sca-opportunity-26-00107R') === 'opportunity', 'SCA opportunity fixture stage changed');
  assert(fixtureStages.get('sca-official-control-intent-20260414001') === 'intent_to_award', 'SCA control fixture stage changed');
  assert(fixtureStages.get('panynj-opportunity-6000003451') === 'opportunity', 'PA opportunity fixture stage changed');
  assert(fixtureStages.get('panynj-bid-result-6000003424') === 'bid_opening_result', 'PA result fixture must remain bid-opening result');
  const paResult = census.fixtures.find((fixture) => fixture.fixture_id === 'panynj-bid-result-6000003424');
  assert(paResult.award_status === 'not_established', 'preliminary PA result cannot establish award');
  assert(paResult.bidders.length === 4, 'PA result fixture bidder count changed');

  const browsePath = path.join(repoRoot, 'site/data/procurement_browse_rows.json');
  const spinePath = path.join(repoRoot, 'site/data/procurement_spine_sources.json');
  const readModelPath = path.join(repoRoot, 'site/data/shared_procurement_read_model.json');
  for (const [key, filePath] of [['browse_rows', browsePath], ['spine_sources', spinePath], ['shared_read_model', readModelPath]]) {
    assert(sha256(filePath) === census.existing_snapshot.artifacts[key].sha256, `${key} fingerprint drifted; refresh census evidence`);
  }

  const browse = readProcurementBrowsePopulation(browsePath);
  const doe = rowsForAgency(browse.rows, 'department of education|^education$|education admin|^doe$');
  const section = census.doe_missing_record_census;
  const pending = section.pending_human_review;
  const counts = { city_record: 0, passport_public_contracts: 0, checkbook_contracts: 0 };
  const combinations = {};
  for (const row of doe) {
    const names = [...new Set(sourceNames(row).filter((name) => Object.hasOwn(counts, name)))].sort();
    for (const name of names) counts[name] += 1;
    const key = names.join('+');
    combinations[key] = (combinations[key] ?? 0) + 1;
  }
  if (pending && typeof pending === 'object') {
    assert(Number.isInteger(pending.measured_doe_canonical_rows), 'pending DOE review needs a measured row count');
    assert(typeof pending.reason === 'string' && pending.reason.length > 20, 'pending DOE review needs the measured difference');
    assert(doe.length === pending.measured_doe_canonical_rows, 'served DOE rows do not match the pending review');
    assert(doe.length !== section.doe_canonical_rows, 'a pending DOE review must not already match the reviewed count');
    if (pending.measured_doe_rows_by_source) {
      assert(JSON.stringify(counts) === JSON.stringify(pending.measured_doe_rows_by_source), 'pending DOE source counts drifted');
    }
    if (pending.measured_doe_source_combinations) {
      assert(JSON.stringify(combinations) === JSON.stringify(pending.measured_doe_source_combinations), 'pending DOE source combinations drifted');
    }
  } else {
    assert(doe.length === section.doe_canonical_rows, 'DOE canonical row count changed');
    assert(JSON.stringify(counts) === JSON.stringify(section.doe_rows_by_source), 'DOE source counts changed');
    assert(JSON.stringify(combinations) === JSON.stringify(section.doe_source_combinations), 'DOE source combinations changed');
  }
  assert(section.demonstrated_missing_rows === 0, 'DOE census must remain explicit about no missing corpus');
  assert(section.production_card_proposed === false, 'DOE card must not be proposed without missing corpus');

  return {
    sources: census.sources.length,
    fixtures: census.fixtures.length,
    doe_rows: section.doe_canonical_rows,
    doe_missing_rows: section.demonstrated_missing_rows
  };
}

// A reviewed DOE canonical count may be refreshed. Any other count still refuses,
// so the next unexplained change cannot rewrite the finding on its own.
export function assertDoeCanonicalCountAllowsRefresh(recordedCount, measuredCount) {
  if (measuredCount !== recordedCount) {
    throw new Error(
      `DOE canonical row count changed (${recordedCount} -> ${measuredCount}); `
      + 'the DOE missing-corpus finding needs a human re-review before this census can be refreshed, not an automatic rewrite'
    );
  }
}

// Refreshes only the mechanical fingerprints of the three tracked live artifacts
// (their byte hash and row/object count) after a routine data refresh changes them.
// Never touches doe_missing_record_census: that section is a human-reviewed finding
// about whether a distinct DOE corpus is missing from existing sources, not a
// mechanical snapshot, so a live DOE row-count change refuses the write instead of
// silently re-blessing the finding — this must reach a person, not the refresh job.
// Options are for tests: recordedDoeCanonicalRows / measuredDoeCanonicalRows probe
// the refusal without writing, and write:false previews a matching refresh.
export function refreshExistingSnapshot(options = {}) {
  const browsePath = path.join(repoRoot, 'site/data/procurement_browse_rows.json');
  const spinePath = path.join(repoRoot, 'site/data/procurement_spine_sources.json');
  const readModelPath = path.join(repoRoot, 'site/data/shared_procurement_read_model.json');

  const browse = readProcurementBrowsePopulation(browsePath);
  const spine = JSON.parse(fs.readFileSync(spinePath, 'utf8'));
  const sharedReadModel = JSON.parse(fs.readFileSync(readModelPath, 'utf8'));

  const doe = rowsForAgency(browse.rows, 'department of education|^education$|education admin|^doe$');
  const recordedCount = options.recordedDoeCanonicalRows ?? census.doe_missing_record_census.doe_canonical_rows;
  const measuredCount = options.measuredDoeCanonicalRows ?? doe.length;
  const probing = options.recordedDoeCanonicalRows != null || options.measuredDoeCanonicalRows != null;
  if (probing) {
    assertDoeCanonicalCountAllowsRefresh(recordedCount, measuredCount);
    return { recordedCount, measuredCount };
  }
  if (measuredCount !== recordedCount && options.write === false) {
    return { recordedCount, measuredCount, pendingHumanReview: true };
  }
  assertDoeCanonicalCountAllowsRefresh(recordedCount, measuredCount);
  if (options.write === false) {
    return { recordedCount, measuredCount };
  }

  census.existing_snapshot.generated_at = new Date().toISOString();
  census.existing_snapshot.artifacts.browse_rows.sha256 = sha256(browsePath);
  census.existing_snapshot.artifacts.browse_rows.row_count = browse.rows.length;
  census.existing_snapshot.artifacts.spine_sources.sha256 = sha256(spinePath);
  census.existing_snapshot.artifacts.spine_sources.passport_contract_rows = (spine.rows?.passport_contracts || []).length;
  census.existing_snapshot.artifacts.shared_read_model.sha256 = sha256(readModelPath);
  census.existing_snapshot.artifacts.shared_read_model.object_count = sharedReadModel.counts?.total ?? null;

  fs.writeFileSync(censusPath, `${JSON.stringify(census, null, 2)}\n`);
  return census.existing_snapshot;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    try {
      const result = checkCensus();
      console.log(`institution source census OK: ${result.sources} sources, ${result.fixtures} fixtures, DOE missing rows ${result.doe_missing_rows}`);
    } catch (error) {
      console.error(`institution source census FAILED: ${error.message}`);
      process.exitCode = 1;
    }
  } else {
    try {
      refreshExistingSnapshot();
      const result = checkCensus();
      console.log(`institution source census refreshed: ${result.sources} sources, ${result.fixtures} fixtures, DOE missing rows ${result.doe_missing_rows}`);
    } catch (error) {
      console.error(`institution source census refresh FAILED: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
