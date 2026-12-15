#!/usr/bin/env node

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readProcurementBrowsePopulation } from './lib/procurement_browse_population_io.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const censusPath = path.join(repoRoot, 'warehouse/fixtures/authority-native-procurement/institution_source_census.v1.json');
const sha256 = (filePath) => crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
export const DOE_AGENCY_PATTERN = /department of education|^education$|education admin|^doe$/i;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function sourceNames(row) {
  if (Array.isArray(row.source_systems)) return row.source_systems;
  return Array.isArray(row.source_observation_refs)
    ? row.source_observation_refs.map((ref) => String(ref).split(':', 1)[0]).filter(Boolean)
    : [];
}

export function checkReviewedCensus(census) {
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

  const section = census.doe_missing_record_census;
  assert(section.agency_predicate === `agency_name matches ${DOE_AGENCY_PATTERN}`, 'Reviewed DOE agency mapping changed');
  assert(section.demonstrated_missing_rows === 0, 'DOE census must remain explicit about no missing corpus');
  assert(section.production_card_proposed === false, 'DOE card must not be proposed without missing corpus');
  assert(Object.values(section.doe_source_combinations).reduce((sum, count) => sum + count, 0)
    === section.doe_canonical_rows, 'Reviewed DOE source combinations do not balance');
}

export function checkCensus() {
  const census = JSON.parse(fs.readFileSync(censusPath, 'utf8'));
  checkReviewedCensus(census);
  const browsePath = path.join(repoRoot, 'site/data/procurement_browse_rows.json');
  const spinePath = path.join(repoRoot, 'site/data/procurement_spine_sources.json');
  const readModelPath = path.join(repoRoot, 'site/data/shared_procurement_read_model.json');
  for (const [key, filePath] of [['browse_rows', browsePath], ['spine_sources', spinePath], ['shared_read_model', readModelPath]]) {
    assert(sha256(filePath) === census.existing_snapshot.artifacts[key].sha256, `${key} fingerprint drifted; refresh census evidence`);
  }

  const browse = readProcurementBrowsePopulation(browsePath);
  const doe = browse.rows.filter((row) => DOE_AGENCY_PATTERN.test(row.agency_name ?? ''));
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
  return {
    sources: census.sources.length,
    fixtures: census.fixtures.length,
    doe_rows: section.doe_canonical_rows,
    doe_missing_rows: section.demonstrated_missing_rows
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = checkCensus();
    console.log(`institution source census OK: ${result.sources} sources, ${result.fixtures} fixtures, DOE missing rows ${result.doe_missing_rows}`);
  } catch (error) {
    console.error(`institution source census FAILED: ${error.message}`);
    process.exitCode = 1;
  }
}
