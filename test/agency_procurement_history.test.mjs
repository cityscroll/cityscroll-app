import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import * as m from '../site/agency_procurement_history.mjs';
import { build, checkArtifact } from '../tools/build_agency_procurement_history.mjs';

const read = n => {
  const u = new URL('../warehouse/fixtures/agency-procurement-history/' + n, import.meta.url);
  return JSON.parse(existsSync(u) ? readFileSync(u, 'utf8') : gunzipSync(readFileSync(new URL(u.href + '.gz'))).toString('utf8'));
};
const NOTICES = read('dycd-solicitations-24months.raw.json');
const CONTRACTS = JSON.parse(readFileSync(new URL('./fixtures/agency-history/dycd-contracts-sample.json', import.meta.url), 'utf8'));
const READBACK = read('engine-registered-contracts-readback-2026-11-10.json');
const WINDOW = { windowStart: '2024-11-11', windowEnd: '2026-11-11' };

test('retained September 9 fixture reproduces eligible count and 410783 median', () => {
  const r = m.registeredContractMetrics(CONTRACTS, { ...WINDOW, observedAt: '2026-09-09' });
  assert.equal(r.count, 5);
  assert.equal(r.amount_eligible, 5);
  assert.equal(r.median_original_registered_amount, 410783);
  assert.equal(r.current_claim_allowed, false);
  assert.match(r.label, /original registered/);
});

test('accepted November 10 engine observation verifies against its recorded manifest hash', () => {
  assert.equal(READBACK.manifest_sha256, '8d1226cf1072deea57bd224c4a7cc8fbc986b572a7d79c67d42d053dffdfa32c');
  assert.equal(READBACK.manifest.generated_at, '2026-11-10T15:17:39.651Z');
  assert.equal(READBACK.actual_rows, 29581);
  assert.equal(READBACK.unique_ids, 29581);
  assert.equal(READBACK.selected_contracts, 2492);
  assert.equal(READBACK.eligible_amounts, 2492);
  assert.equal(READBACK.median_original_registered_amount, 436226);
  assert.deepEqual(READBACK.window, { start_inclusive: '2024-11-11', end_exclusive: '2026-11-11' });
  const ids = READBACK.examples.map(r => r.prime_contract_id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(READBACK.examples.every(r => r.agency === 'Department of Youth and Community Development'));
});

test('retained notice fixture reproduces two solicitations and the 43 day median', () => {
  const n = m.noticeMetrics(NOTICES, WINDOW);
  assert.equal(n.solicitation_notices, 2);
  assert.equal(n.response_window.median_calendar_days, 43);
  assert.deepEqual(n.contributor_ids, [...n.contributor_ids].sort());
});

test('unavailable corpus keeps notice metrics null while Checkbook stays dated', () => {
  const r = m.historyWithStanding({
    notices: null, contracts: CONTRACTS,
    noticeStatus: 'unavailable', contractStatus: 'stale',
    contractsObservedAt: '2026-09-09', ...WINDOW,
  });
  assert.equal(r.solicitation_notices, null);
  assert.equal(r.response_window, null);
  assert.equal(r.registered_contracts.amount_eligible, 5);
  assert.equal(r.registered_contracts.median_original_registered_amount, 410783);
  assert.equal(r.registered_contracts.current_claim_allowed, false);
});

test('complete empty cohort is zero with null median, never unavailable', () => {
  const r = m.historyWithStanding({
    notices: [], contracts: null,
    noticeStatus: 'available', contractStatus: 'unavailable', ...WINDOW,
  });
  assert.equal(r.solicitation_notices, 0);
  assert.equal(r.response_window.median_calendar_days, null);
  assert.equal(r.registered_contracts, null);
});

test('available standing requires rows and a contract observation date', () => {
  assert.throws(() => m.historyWithStanding({ notices: null, contracts: [], noticeStatus: 'available', contractStatus: 'available', contractsObservedAt: '2026-11-10', ...WINDOW }), /notice_rows_required/);
  assert.throws(() => m.historyWithStanding({ notices: [], contracts: [], noticeStatus: 'available', contractStatus: 'available', ...WINDOW }), /contract_observation_date_required/);
});

test('duplicate fiscal-year partition rows never inflate contract totals', () => {
  const a = m.registeredContractMetrics(CONTRACTS, { ...WINDOW, observedAt: '2026-09-09' });
  const b = m.registeredContractMetrics([...CONTRACTS, ...CONTRACTS], { ...WINDOW, observedAt: '2026-09-09' });
  assert.deepEqual(
    { count: b.count, median: b.median_original_registered_amount },
    { count: a.count, median: a.median_original_registered_amount },
  );
});

test('conflicting contract or notice identities refuse the reduction', () => {
  const c = { ...CONTRACTS[0], original_registered_amount: 1 };
  assert.throws(() => m.registeredContractMetrics([CONTRACTS[0], c], WINDOW), /conflicting_normalized_contract/);
  const n = { ...NOTICES[0], short_title: 'changed' };
  assert.throws(() => m.noticeMetrics([NOTICES[0], n], WINDOW), /conflicting_notice_observations/);
});

test('invalid dates, rolling deadlines and backwards windows are explicit exclusions', () => {
  const rows = ['', '2099-01-01', '2020-01-01'].map((due, i) => ({
    ...NOTICES[0], request_id: `x${i}`, due_date: due,
  }));
  const r = m.noticeMetrics(rows, WINDOW).response_window;
  assert.equal(r.median_calendar_days, null);
  assert.equal(r.excluded.missing_or_invalid_due_date, 1);
  assert.equal(r.excluded.rolling_deadline_placeholder, 1);
  assert.equal(r.excluded.deadline_before_publication, 1);
});

test('stale forty five day standing forbids a current claim even with a recent date', () => {
  const fresh = m.registeredContractMetrics(CONTRACTS, { ...WINDOW, observedAt: '2026-11-10' });
  assert.equal(fresh.current_claim_allowed, true);
  const stale = m.historyWithStanding({
    notices: [], contracts: CONTRACTS,
    noticeStatus: 'available', contractStatus: 'stale',
    contractsObservedAt: '2026-11-10', ...WINDOW,
  });
  assert.equal(stale.registered_contracts.current_claim_allowed, false);
  const old = m.registeredContractMetrics(CONTRACTS, { ...WINDOW, observedAt: '2026-09-09' });
  assert.equal(old.current_claim_allowed, false);
});

test('distinct request_id and prime_contract_id define separate units', () => {
  const two = m.noticeMetrics(NOTICES, WINDOW);
  assert.equal(two.contributor_ids.length, 2);
  assert.notEqual(two.contributor_ids[0], two.contributor_ids[1]);
  const rc = m.registeredContractMetrics(CONTRACTS, { ...WINDOW, observedAt: '2026-09-09' });
  assert.equal(new Set(rc.contributor_ids).size, rc.count);
});

const scratch = [];
after(() => scratch.forEach(dir => rmSync(dir, { recursive: true, force: true })));

// A registered-contract projection in the shape its own refresh publishes.
function projection(rows, over = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agency-history-'));
  scratch.push(dir);
  mkdirSync(join(dir, 'analytics_registered_contracts'));
  writeFileSync(join(dir, 'analytics_registered_contracts/shard-0.json'), JSON.stringify({ rows }));
  const manifestPath = join(dir, 'analytics_registered_contracts.json');
  writeFileSync(manifestPath, JSON.stringify({
    schema: 'cityscroll.analytics_registered_contracts.v1',
    generated_at: '2026-12-24T21:11:13.000Z',
    snapshot_date: '2026-12-24',
    source_population: { observed_at: '2026-12-24T21:05:00.000Z' },
    row_count: rows.length,
    shards: [{ path: 'analytics_registered_contracts/shard-0.json', row_count: rows.length }],
    ...over,
  }));
  return { dir, manifestPath, outPath: join(dir, 'agency_procurement_history.json') };
}
const contract = (id, registration_date, original_registered_amount, agency = m.DYCD_CHECKBOOK_AGENCY) =>
  ({ prime_contract_id: id, agency, registration_date, original_registered_amount });
const NOW = new Date('2026-12-24T22:00:00.000Z');

test('the artifact is rebuilt from the current registered-contract projection and carries its observation time', async () => {
  const { manifestPath } = projection([
    contract('CT-in-1', '2024-12-24', 100),
    contract('CT-in-2', '2026-12-23', 300),
    contract('CT-too-old', '2024-12-23', 900),
    contract('CT-at-end', '2026-12-24', 900),
    contract('CT-other', '2026-12-01', 900, 'Department of Sanitation'),
  ]);
  const artifact = JSON.parse(await build({ manifestPath, now: NOW }));
  assert.equal(artifact.schema, 'cityscroll.agency_procurement_history.v1');
  assert.equal(artifact.generated_at, '2026-12-24T21:05:00.000Z');
  assert.deepEqual(artifact.window, { start_inclusive: '2024-12-24', end_exclusive: '2026-12-24' });
  const rc = artifact.registered_contracts;
  assert.equal(rc.status, 'available');
  assert.equal(rc.current_claim_allowed, true);
  assert.equal(rc.count, 2);
  assert.equal(rc.median_original_registered_amount, 200);
  assert.deepEqual(rc.evidence.first25, ['CT-in-1', 'CT-in-2']);
  assert.equal(artifact.solicitation_notices.value, null);
  assert.equal(artifact.response_window.value, null);
  assert.equal(artifact.source_status['city-record'], 'unavailable');
  assert.equal(artifact.sources['checkbook-contracts'].manifest_sha256,
    createHash('sha256').update(readFileSync(manifestPath)).digest('hex'), 'the input is named by its digest');
});

test('an old projection keeps its old date and allows no current claim', async () => {
  const { manifestPath } = projection([contract('CT-1', '2026-10-01', 100)], {
    snapshot_date: '2026-11-01',
    source_population: { observed_at: '2026-11-01T10:00:00.000Z' },
  });
  const artifact = JSON.parse(await build({ manifestPath, now: NOW }));
  assert.equal(artifact.generated_at, '2026-11-01T10:00:00.000Z');
  assert.equal(artifact.registered_contracts.status, 'stale');
  assert.equal(artifact.registered_contracts.current_claim_allowed, false);
});

test('a projection without an observation time, or one from the future, is refused', async () => {
  const rows = [contract('CT-1', '2026-10-01', 100)];
  await assert.rejects(build({ manifestPath: projection(rows, { source_population: {} }).manifestPath, now: NOW }), /observation time/);
  await assert.rejects(build({
    manifestPath: projection(rows, { source_population: { observed_at: '2027-01-01T00:00:00.000Z' } }).manifestPath, now: NOW,
  }), /observation time/);
});

test('the check compares the artifact with the projection it names and refuses a hand edit', async () => {
  const p = projection([contract('CT-1', '2026-12-01', 100)]);
  const body = await build({ manifestPath: p.manifestPath, now: NOW });
  writeFileSync(p.outPath, body);
  // The check has no clock: the same file and input stay in agreement however late it runs.
  assert.deepEqual(await checkArtifact(p), { status: 'ok' });
  writeFileSync(p.outPath, await build({ manifestPath: p.manifestPath, now: new Date('2027-03-01T00:00:00.000Z') }));
  assert.deepEqual(await checkArtifact(p), { status: 'ok' });
  writeFileSync(p.outPath, String(body).replace('"count": 1', '"count": 2'));
  assert.equal((await checkArtifact(p)).status, 'drift');
  // Git carries the artifact and not the projection, so a checkout may hold neither or a later one.
  const later = projection([contract('CT-1', '2026-12-01', 100)], { source_population: { observed_at: '2026-12-24T21:30:00.000Z' } });
  assert.equal((await checkArtifact({ manifestPath: later.manifestPath, outPath: p.outPath })).status, 'other_vintage');
  assert.equal((await checkArtifact({ manifestPath: join(p.dir, 'absent.json'), outPath: p.outPath })).status, 'input_absent');
});

test('built artifact is bounded, dated, and keeps unavailable families null', () => {
  const body = readFileSync(new URL('../site/data/agency_procurement_history.json', import.meta.url));
  const artifact = JSON.parse(body);
  assert.equal(artifact.schema, 'cityscroll.agency_procurement_history.v1');
  assert.equal(artifact.agency_id, 'youth-and-community-development');
  assert.ok(m.isoDay(artifact.window.start_inclusive) && m.isoDay(artifact.window.end_exclusive));
  assert.equal(artifact.solicitation_notices.status, 'unavailable');
  assert.equal(artifact.solicitation_notices.value, null);
  assert.equal(artifact.response_window.value, null);
  const source = artifact.sources['checkbook-contracts'];
  assert.equal(artifact.generated_at, source.observed_at, 'the date is the source observation, not a build clock');
  assert.equal(artifact.window.end_exclusive, source.snapshot_date);
  assert.match(source.manifest_sha256, /^[0-9a-f]{64}$/);
  const rc = artifact.registered_contracts;
  assert.ok(rc.count > 0 && rc.median_original_registered_amount > 0);
  assert.equal(rc.evidence.first25.length, Math.min(25, rc.count));
  assert.deepEqual(rc.evidence.first25, [...rc.evidence.first25].sort());
  assert.equal(rc.evidence.contributor_count, rc.count);
  assert.match(rc.evidence.contributors_sha256, /^[0-9a-f]{64}$/);
  assert.ok(body.length <= 262144, `artifact ${body.length} bytes exceeds bound`);
});

test('builder check mode accepts the committed artifact', () => {
  const out = execFileSync('node', ['tools/build_agency_procurement_history.mjs', '--check'], { encoding: 'utf8' });
  assert.match(out, /"status":"(ok|other_vintage|input_absent)"/);
});
