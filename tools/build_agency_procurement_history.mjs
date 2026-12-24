#!/usr/bin/env node
// Build the bounded DYCD agency purchasing-history artifact.
//
// Reads the registered-contract projection in this checkout
// (site/data/analytics_registered_contracts), which its own refresh keeps
// current — never a publisher, never a new collector. `generated_at` is the
// time Checkbook was observed for that projection, so an old projection gives
// an old date. The window is the 24 months before the projection's snapshot
// day. This builder reads no City Record notices; notice metrics stay
// explicitly unavailable here, and the by-agency artifact publishes them.
//
// `--check` rebuilds and compares without writing. Git carries the artifact
// and not the projection, so a checkout without the projection the artifact
// names cannot rebuild it, and the check says so instead of failing.
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { historyWithStanding, contributorHash, DYCD_AGENCY_ID, STALE_AFTER_DAYS } from '../site/agency_procurement_history.mjs';
import { AGENCY_HISTORY_WINDOW_MONTHS, monthsBefore } from './lib/agency_procurement_history_by_agency.mjs';
import { readRegisteredContracts } from './build_agency_procurement_history_by_agency.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MANIFEST_PATH = join(ROOT, 'site/data/analytics_registered_contracts.json');
const OUT_PATH = join(ROOT, 'site/data/agency_procurement_history.json');
const SCHEMA = 'cityscroll.agency_procurement_history.v1';
const ARTIFACT_MAX_BYTES = 262144;
const EVIDENCE_IDS_PER_METRIC = 25;
const DAY = 86400000;

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Mirror warehouse/scripts/paths.py warehouse_root(): the configured root
// must hold the full City Record raw population and a valid acquisition
// receipt before notice metrics may claim availability.
export function cityRecordCorpusStatus(warehouseRoot) {
  const rawDir = join(warehouseRoot, 'raw', 'dg92-zbpx');
  if (!existsSync(rawDir)) return { status: 'unavailable', reason: 'full_city_record_population_not_resolvable' };
  const snapshots = readdirSync(rawDir).filter(d => d.startsWith('snapshot_date='));
  const receiptsDir = join(warehouseRoot, 'receipts');
  const receipts = existsSync(receiptsDir) ? readdirSync(receiptsDir) : [];
  const validReceipt = receipts.some(name => name.includes('dg92-zbpx') && name.endsWith('.json'));
  if (!snapshots.length || !validReceipt) return { status: 'unavailable', reason: 'valid_acquisition_receipt_not_resolvable' };
  return { status: 'available' };
}

export async function build({ manifestPath = MANIFEST_PATH, warehouseRoot = process.env.CITYSCROLL_WAREHOUSE_ROOT || join(ROOT, 'warehouse'), now = new Date() } = {}) {
  const { rows, snapshotDate, observedAt } = await readRegisteredContracts(manifestPath);
  const age = now - Date.parse(observedAt);
  if (!(age >= 0)) throw Error('the registered-contract projection has no usable observation time');
  const generatedAt = new Date(observedAt).toISOString();
  const window = { windowStart: monthsBefore(snapshotDate, AGENCY_HISTORY_WINDOW_MONTHS), windowEnd: snapshotDate };
  const contractStatus = age / DAY > STALE_AFTER_DAYS ? 'stale' : 'available';

  const corpus = cityRecordCorpusStatus(warehouseRoot);
  const result = historyWithStanding({
    notices: null,
    contracts: rows,
    noticeStatus: 'unavailable',
    contractStatus,
    contractsObservedAt: generatedAt.slice(0, 10),
    ...window,
  });

  const rc = result.registered_contracts;
  const contributorIds = rc.contributor_ids;
  delete rc.contributor_ids;
  const artifact = {
    schema: SCHEMA,
    generated_at: generatedAt,
    agency_id: DYCD_AGENCY_ID,
    window: result.window,
    sources: {
      'city-record': { status: 'unavailable', reason: corpus.reason ?? 'notices_not_read_by_this_builder' },
      'checkbook-contracts': {
        status: contractStatus,
        observed_at: generatedAt,
        snapshot_date: snapshotDate,
        manifest_sha256: sha256(readFileSync(manifestPath)),
        current_claim_allowed: rc.current_claim_allowed,
        normalized_unique_contracts: rows.length,
      },
    },
    source_status: result.source_status,
    solicitation_notices: { status: 'unavailable', value: null },
    response_window: { status: 'unavailable', value: null },
    registered_contracts: {
      status: contractStatus,
      observed_at: rc.observed_at,
      current_claim_allowed: rc.current_claim_allowed,
      count: rc.count,
      amount_eligible: rc.amount_eligible,
      missing_or_invalid_amount: rc.missing_or_invalid_amount,
      median_original_registered_amount: rc.median_original_registered_amount,
      label: rc.label,
      evidence: {
        first25: contributorIds.slice(0, EVIDENCE_IDS_PER_METRIC),
        contributor_count: contributorIds.length,
        contributors_sha256: contributorHash(contributorIds),
      },
    },
    coverage: {
      unit: 'distinct prime contract',
      agency_count: 1,
      scope: `DYCD registered contracts ${window.windowStart} (inclusive) to ${window.windowEnd} (exclusive); City Record notice history is not read here`,
    },
  };
  const body = Buffer.from(JSON.stringify(artifact, null, 1) + '\n');
  if (body.length > ARTIFACT_MAX_BYTES) throw Error(`artifact exceeds ${ARTIFACT_MAX_BYTES} bytes`);
  return body;
}

// Compares content, not age: the rebuild takes the standing the artifact was
// built with, so an unchanged artifact does not start to fail with time.
export async function checkArtifact({ manifestPath = MANIFEST_PATH, outPath = OUT_PATH } = {}) {
  if (!existsSync(outPath)) return { status: 'drift', path: outPath };
  if (!existsSync(manifestPath)) return { status: 'input_absent' };
  const current = readFileSync(outPath);
  const { generated_at: observedAt, sources: { 'checkbook-contracts': source } } = JSON.parse(current);
  if (source.manifest_sha256 !== sha256(readFileSync(manifestPath))) return { status: 'other_vintage' };
  const builtAfterDays = source.status === 'stale' ? STALE_AFTER_DAYS + 1 : 0;
  const body = await build({ manifestPath, now: new Date(Date.parse(observedAt) + builtAfterDays * DAY) });
  return Buffer.compare(current, body) === 0 ? { status: 'ok' } : { status: 'drift', path: outPath };
}

async function main() {
  if (process.argv.includes('--check')) {
    const result = await checkArtifact();
    console.log(JSON.stringify(result));
    if (result.status === 'drift') process.exitCode = 1;
    return;
  }
  const body = await build();
  mkdirSync(dirname(OUT_PATH), { recursive: true });
  writeFileSync(OUT_PATH, body);
  console.log(JSON.stringify({ status: 'written', bytes: body.length, sha256: sha256(body) }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
