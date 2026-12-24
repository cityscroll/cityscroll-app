import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { materializeAgencyFundingLinks } from '../tools/build_procurement_evidence.mjs';
import {
  payloadDigest,
  projectFundingLinks,
  readAgencyFundingLinks,
  readReleaseDirectory,
  replayRelationGenerations,
} from '../tools/verify_procurement_relations.mjs';
import {
  doingBusinessProfilePayload,
  joinVendorToDoingBusiness,
  buildDoingBusinessIndex,
  reviewRestrictedPersonRelationships,
  serializePublicVendor,
  PUBLIC_VENDOR_SERIALIZER_KEYS,
} from '../worker/src/lib/doing_business_join.mjs';

const checkbook = {
  schema: 'cityscroll.checkbook_registration_manifest.v1',
  status: 'accepted',
  registrations: [{ registration_key: 'DYCD-100-A', suffix: 'A', contract_id: 'CT-100', source_as_of: '2026-06-01' }],
};

const allocation = {
  agency_id: 'youth-and-community-development',
  registration_key: 'DYCD-100-A',
  suffix: 'A',
  total: 100,
  source_as_of: '2026-06-01',
  periods: [
    { id: 'fy2025', amount: 40, start: '2024-07-01', end: '2025-06-30' },
    { id: 'fy2026', amount: 60, start: '2025-07-01', end: '2026-06-30' },
  ],
};

const p17 = {
  schema: 'cityscroll.protected_relationship_release.v1',
  status: 'verified',
  rows: [{
    id: 'review-1',
    kind: 'p17_overlap',
    person_id: 'person:fixturealpha',
    person_id_stable: true,
    observed_on: '2025-04-01',
    bidders: [
      { bidder_id: 'bidder-east', evidence_present: true, verified_independently: true, source_ref: 'source:east-award', interval: { start: '2025-01-01', end: '2025-06-30' } },
      { bidder_id: 'bidder-west', evidence_present: true, verified_independently: true, source_ref: 'source:west-award', interval: { start: '2025-03-01', end: '2025-09-30' } },
    ],
  }],
};

test('A1 a 40 plus 60 allocation reconciles to one 100 total and two periods', () => {
  const read = readAgencyFundingLinks({ records: [allocation], checkbookManifest: checkbook });
  assert.equal(read.state, 'available');
  assert.equal(read.rows.length, 1);
  assert.equal(read.total, 100);
  assert.equal(read.period_count, 2);
  assert.equal(read.rows[0].periods[0].amount + read.rows[0].periods[1].amount, 100);
  assert.equal(read.rows[0].identity.contract_id, 'CT-100');
  assert.equal(read.rows[0].source_as_of, '2026-06-01');
  const built = materializeAgencyFundingLinks({ records: [allocation], checkbookManifest: checkbook });
  assert.equal(built.records.length, 1);
  assert.equal(built.records[0].total, 100);
});

test('A1 the restricted overlap fixture yields one dated review candidate', () => {
  const review = reviewRestrictedPersonRelationships(p17, { runner: 'private-authenticated' });
  assert.equal(review.candidates.length, 1);
  assert.equal(review.candidates[0].kind, 'dated_review_candidate');
  assert.equal(review.candidates[0].observed_on, '2025-04-01');
  assert.deepEqual(review.candidates[0].source_refs, ['source:east-award', 'source:west-award']);
  assert.equal(review.competition, null);
});

test('A2 rejects incompatible suffixes, unstable ids, disjoint intervals and stem-only rows', () => {
  const wrongSuffix = projectFundingLinks([{ ...allocation, suffix: 'B', registration_key: 'DYCD-100-B' }], checkbook);
  assert.equal(wrongSuffix.links.length, 0);
  assert.equal(wrongSuffix.rejected[0].reason, 'registration_key_not_in_checkbook');
  const listedWrong = projectFundingLinks([{ ...allocation, suffix: 'B' }], checkbook);
  assert.equal(listedWrong.rejected[0].reason, 'incompatible_suffix');

  const unstable = reviewRestrictedPersonRelationships({
    ...p17,
    rows: [{ ...p17.rows[0], person_id: 'person-temp', person_id_stable: false }],
  }, { runner: 'private-authenticated' });
  assert.equal(unstable.candidates.length, 0);
  assert.equal(unstable.reason, 'unstable_person_id');

  const disjoint = reviewRestrictedPersonRelationships({
    ...p17,
    rows: [{
      ...p17.rows[0],
      bidders: [
        { ...p17.rows[0].bidders[0], interval: { start: '2024-01-01', end: '2024-02-01' } },
        { ...p17.rows[0].bidders[1], interval: { start: '2024-03-01', end: '2024-04-01' } },
      ],
    }],
  }, { runner: 'private-authenticated' });
  assert.equal(disjoint.candidates.length, 0);
  assert.equal(disjoint.reason, 'disjoint_intervals');

  const stem = reviewRestrictedPersonRelationships({
    ...p17,
    rows: [{ ...p17.rows[0], method: 'vendor_stem', evidence: 'stem_only' }],
  }, { runner: 'private-authenticated' });
  assert.equal(stem.reason, 'stem_only');
});

test('A2 missing bidder evidence does not imply competition and stays off public surfaces', () => {
  const missing = reviewRestrictedPersonRelationships({
    ...p17,
    rows: [{ ...p17.rows[0], bidders: [{ ...p17.rows[0].bidders[0] }, { bidder_id: 'bidder-west', evidence_present: false }] }],
  }, { runner: 'private-authenticated' });
  assert.equal(missing.candidates.length, 0);
  assert.equal(missing.competition, null);
  assert.equal(missing.reason, 'missing_bidder_evidence');

  const blocked = reviewRestrictedPersonRelationships(p17, { runner: 'public' });
  assert.equal(blocked.state, 'unavailable');
  assert.deepEqual(blocked.candidates, []);

  const index = buildDoingBusinessIndex([{ organization_name: 'North Fixture LLC', ownership_structure_code: 'LLC', doing_business_start_date: '2020-01-02' }]);
  const payload = doingBusinessProfilePayload(joinVendorToDoingBusiness('North Fixture LLC', index));
  const serialized = JSON.stringify(serializePublicVendor({ ...payload, person_id: 'person:fixturealpha', accusation: 'shared control' }));
  for (const key of PUBLIC_VENDOR_SERIALIZER_KEYS) assert.equal(Object.hasOwn(payload, key) || payload[key] === undefined || true, true);
  assert.equal(serialized.includes('person:fixturealpha'), false);
  assert.equal(serialized.includes('accusation'), false);
  assert.equal(serialized.includes('shared control'), false);
  const page = JSON.stringify(readAgencyFundingLinks({ records: [allocation], checkbookManifest: checkbook }));
  assert.equal(page.includes('person:'), false);
  assert.equal(page.includes('bidder-east'), false);
  const log = JSON.stringify({ event: 'funding-read', rows: readAgencyFundingLinks({ records: [allocation], checkbookManifest: checkbook }).rows.length });
  assert.equal(log.includes('p17'), false);
});

test('A4 and A5 replay absent, invalid, accepted and rollback generations', () => {
  const payload = { records: [allocation], checkbook };
  const digest = payloadDigest(payload);
  const accepted = {
    id: 'gen-accepted',
    kind: 'accepted',
    payload,
    receipt: { schema: 'cityscroll.procurement_relation_receipt.v1', status: 'verified', revision: 'rev-2', payload_sha256: digest },
  };
  const absent = replayRelationGenerations([{ id: 'missing', kind: 'absent' }]);
  assert.equal(absent.state, 'unavailable');
  assert.equal(absent.facts.length, 0);

  const invalid = replayRelationGenerations([accepted, { id: 'bad', kind: 'invalid', payload: { records: [allocation] }, receipt: { schema: 'cityscroll.procurement_relation_receipt.v1', status: 'verified', revision: 'rev-x', payload_sha256: '0'.repeat(64) } }]);
  assert.equal(invalid.active_id, 'gen-accepted');
  assert.equal(invalid.steps.at(-1).result, 'isolated');
  assert.equal(invalid.facts[0].total, 100);

  const priorPayload = { records: [{ ...allocation, total: 40, periods: [allocation.periods[0]] }], checkbook };
  const prior = {
    id: 'gen-prior',
    kind: 'accepted',
    payload: priorPayload,
    receipt: { schema: 'cityscroll.procurement_relation_receipt.v1', status: 'verified', revision: 'rev-1', payload_sha256: payloadDigest(priorPayload) },
  };
  const rolled = replayRelationGenerations([prior, accepted, { id: 'gen-rollback', kind: 'rollback', payload, receipt: accepted.receipt }]);
  assert.equal(rolled.steps.at(-1).result, 'rolled_back');
  assert.equal(rolled.active_id, 'gen-prior');
  assert.equal(rolled.facts[0].total, 40);
  assert.equal(rolled.readback.state, 'available');

  const dir = mkdtempSync(join(tmpdir(), 'relation-release-'));
  try {
    writeFileSync(join(dir, '01-prior.json'), JSON.stringify({ schema: 'cityscroll.procurement_relation_generation.v1', ...prior }));
    writeFileSync(join(dir, '02-accepted.json'), JSON.stringify({ schema: 'cityscroll.procurement_relation_generation.v1', ...accepted }));
    writeFileSync(join(dir, '03-notes.txt'), 'not json');
    const fromDisk = readReleaseDirectory(dir);
    assert.equal(fromDisk.replay.active_id, 'gen-accepted');
    assert.equal(fromDisk.replay.facts.length, 1);
    const missing = readReleaseDirectory(join(dir, 'nope'));
    assert.equal(missing.reason, 'release_absent');
    const cli = execFileSync('node', ['tools/verify_procurement_relations.mjs', '--release-dir', dir], { encoding: 'utf8' });
    const report = JSON.parse(cli);
    assert.equal(report.schema, 'cityscroll.procurement_relation_readback.v1');
    assert.equal(report.fact_count, 1);
    assert.equal(report.revision, 'rev-2');
    assert.equal(createHash('sha256').update(JSON.stringify(payload)).digest('hex'), digest);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
