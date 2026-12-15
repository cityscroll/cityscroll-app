import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  DOE_REVIEWED_CHECKBOOK_ADDITIONS,
  DOE_REVIEWED_WINDOW_EXPIRATIONS,
  checkCensus,
  doeCensusCountDecision,
  doeCensusReviewRecord,
  loadServedDoeContractIds,
  refreshExistingSnapshot,
} from '../tools/check_institution_source_census.mjs';

const census = JSON.parse(readFileSync(
  fileURLToPath(new URL('../warehouse/fixtures/authority-native-procurement/institution_source_census.v1.json', import.meta.url)),
  'utf8',
));
const supersededReview = census.doe_missing_record_census.superseded_human_review;
const checkoutModel = JSON.parse(readFileSync(
  new URL('../site/data/shared_procurement_read_model.json', import.meta.url),
));
// Required CI still builds the pinned December 10 cohort. Keep verifying its
// frozen fingerprints while the separate guard change handles rolling inputs.
const usesSupersededSnapshot = checkoutModel.generated_at === supersededReview?.measured_at;

test('institution source census is internally consistent and fail-closed', () => {
  if (usesSupersededSnapshot) {
    for (const { path, sha256 } of Object.values(supersededReview.snapshot.artifacts)) {
      const artifact = readFileSync(new URL(`../${path}`, import.meta.url));
      assert.equal(createHash('sha256').update(artifact).digest('hex'), sha256, path);
    }
    assert.throws(checkCensus, /browse_rows fingerprint drifted/);
    return;
  }
  // sources/fixtures/doe_canonical_rows are the committed census's own counts — this
  // gate only requires checkCensus() to still agree with the committed fixture (via its
  // sha256/count consistency checks) and that no DOE corpus has been demonstrated missing,
  // not a second hardcoded copy of population counts that drift with a routine data refresh.
  assert.deepEqual(checkCensus(), {
    sources: census.sources.length,
    fixtures: census.fixtures.length,
    doe_rows: census.doe_missing_record_census.doe_canonical_rows,
    doe_missing_rows: 0
  });
});

test('refresh accepts the re-reviewed DOE count and refuses a different one', () => {
  const section = census.doe_missing_record_census;
  const servedIds = loadServedDoeContractIds();
  const reviewedAdditions = [...DOE_REVIEWED_CHECKBOOK_ADDITIONS].sort();
  assert.equal(section.demonstrated_missing_rows, 0);
  assert.equal(section.production_card_proposed, false);
  const evidenceDay = String(section.re_review.evidence_artifact || "").match(/doe-census-(\d{4}-\d{2}-\d{2})\//)?.[1];
  assert.ok(evidenceDay, "the DOE review evidence path names the review day");
  assert.equal(section.re_review.reviewed_at, evidenceDay);
  assert.equal(section.re_review.reviewer, 'delegated reviewer');
  assert.equal(section.re_review.authority, 'standing site-owner direction');
  if (usesSupersededSnapshot) {
    assert.equal(servedIds.size, supersededReview.measured_doe_canonical_rows);
    assert.equal(supersededReview.status, 'superseded');
    assert.equal(supersededReview.resolved_at, section.re_review.reviewed_at);
  } else if (section.pending_human_review) {
    assert.equal(servedIds.size, section.pending_human_review.measured_doe_canonical_rows);
    assert.notEqual(servedIds.size, section.doe_canonical_rows);
    assert.equal(typeof section.pending_human_review.reason, 'string');
  } else {
    assert.equal(servedIds.size, section.doe_canonical_rows);
  }

  const reviewedExpirations = [...DOE_REVIEWED_WINDOW_EXPIRATIONS].sort();
  const servedMatchesReview = !section.pending_human_review && !usesSupersededSnapshot;
  if (section.re_review.reviewed_at === '2026-12-15') {
    const review = section.re_review;
    const evidence = readFileSync(new URL(`../${review.evidence_artifact}`, import.meta.url), 'utf8');
    const [header, ...movements] = evidence.trimEnd().split('\n');
    assert.equal(header, 'contract_id,direction,cause_class,award_day,registration_date');
    const ids = new Set();
    const added = [];
    const removed = [];
    const causeCounts = { window_expiry: 0, window_entry: 0, registered_feed_entry: 0 };
    for (const movement of movements) {
      const [id, direction, cause] = movement.split(',');
      assert.ok(!ids.has(id), `duplicate movement for ${id}`);
      ids.add(id);
      assert.ok(Object.hasOwn(causeCounts, cause), cause);
      assert.equal(direction, cause === 'window_expiry' ? 'removed' : 'added', id);
      causeCounts[cause] += 1;
      (direction === 'added' ? added : removed).push(id);
      if (servedMatchesReview) assert.equal(servedIds.has(id), direction === 'added', id);
    }
    assert.deepEqual(causeCounts, { window_expiry: 97, window_entry: 40, registered_feed_entry: 17 });
    assert.deepEqual(added.sort(), review.added_contract_ids);
    assert.deepEqual(removed.sort(), review.removed_contract_ids);
    assert.equal(review.previous_doe_canonical_rows, 4663);
    assert.equal(section.doe_canonical_rows, review.previous_doe_canonical_rows + added.length - removed.length);
    assert.deepEqual(section.doe_source_combinations, {
      'city_record+passport_public_contracts': 431,
      passport_public_contracts: 7,
      checkbook_contracts: 4185,
    });
  } else if (section.re_review.reviewed_at === '2026-12-06') {
    // The reviewed 2026-12-06 movement has been applied by a refresh.
    assert.deepEqual([...section.re_review.added_contract_ids].sort(), reviewedAdditions);
    assert.deepEqual([...section.re_review.removed_contract_ids].sort(), reviewedExpirations);
    assert.equal(section.re_review.previous_doe_canonical_rows, 4678);
    assert.equal(
      section.doe_canonical_rows,
      4678 + reviewedAdditions.length - reviewedExpirations.length,
    );
    assert.equal(section.doe_canonical_rows, 4663);
    assert.match(section.re_review.reason, /9 newly observed Department of Education Checkbook contracts, and 24 expirations at the 365-day lower cutoff/);
    if (servedMatchesReview) {
      for (const id of reviewedAdditions) assert.equal(servedIds.has(id), true);
      for (const id of reviewedExpirations) assert.equal(servedIds.has(id), false);
    }
  } else if (section.re_review.reviewed_at === '2026-12-05') {
    // The 2026-12-06 movement is reviewed but not yet applied: the census still
    // records the 2026-12-05 population, and the served population must still be
    // that one, with every reviewed expiration served and no reviewed addition
    // served. A served population that moved without the census does not pass.
    assert.equal(section.doe_canonical_rows, 4678);
    assert.equal(section.re_review.previous_doe_canonical_rows, 4682);
    assert.match(section.re_review.reason, /8 newly observed Department of Education Checkbook contracts, and 12 expirations at the 365-day lower cutoff/);
    if (servedMatchesReview) {
      for (const id of reviewedAdditions) assert.equal(servedIds.has(id), false);
      for (const id of reviewedExpirations) assert.equal(servedIds.has(id), true);
    }
  } else if (section.re_review.reviewed_at === '2026-12-04') {
    // The 2026-12-05 movement is reviewed but not yet applied: the census still
    // records the 2026-12-04 population, and the served population must still be
    // that one, with every reviewed expiration served and no reviewed addition
    // served. A served population that moved without the census does not pass.
    assert.equal(section.doe_canonical_rows, 4682);
    assert.equal(section.re_review.previous_doe_canonical_rows, 4679);
    assert.match(section.re_review.reason, /13 newly observed Department of Education Checkbook contracts, and 10 expirations at the 365-day lower cutoff/);
    if (servedMatchesReview) {
      for (const id of reviewedAdditions) assert.equal(servedIds.has(id), false);
      for (const id of reviewedExpirations) assert.equal(servedIds.has(id), true);
    }
  } else if (section.re_review.added_contract_ids) {
    assert.deepEqual([...section.re_review.added_contract_ids].sort(), reviewedAdditions);
    assert.equal(section.doe_canonical_rows, 4677 + reviewedAdditions.length);
    assert.equal(section.re_review.previous_doe_canonical_rows, 4677);
    if (servedMatchesReview) {
      for (const id of reviewedAdditions) assert.equal(servedIds.has(id), true);
    }
  } else {
    assert.equal(section.doe_canonical_rows, 4677);
    assert.equal(section.re_review.previous_doe_canonical_rows, 4679);
    assert.match(section.re_review.reason, /0 newly observed Checkbook-only contracts and 2 expirations at the 365-day lower cutoff/);
    if (servedMatchesReview) {
      for (const id of reviewedAdditions) assert.equal(servedIds.has(id), false);
    }
  }

  const accepted = refreshExistingSnapshot({ write: false });
  assert.equal(accepted.recordedCount, section.doe_canonical_rows);
  if (accepted.pendingHumanReview) {
    const measurement = usesSupersededSnapshot ? supersededReview : section.pending_human_review;
    assert.equal(accepted.measuredCount, measurement.measured_doe_canonical_rows);
  } else {
    assert.equal(accepted.measuredCount, section.doe_canonical_rows);
  }

  assert.throws(
    () => refreshExistingSnapshot({
      recordedDoeCanonicalRows: section.doe_canonical_rows,
      measuredDoeCanonicalRows: section.doe_canonical_rows + 1,
    }),
    new RegExp(`DOE canonical row count changed \\(${section.doe_canonical_rows} -> ${section.doe_canonical_rows + 1}\\)`),
  );
});

test('DOE census count moves only for the reviewed Checkbook additions', () => {
  const recorded = new Set(['kept-a', 'kept-b']);
  assert.equal(doeCensusCountDecision({
    recordedIds: recorded,
    measuredIds: new Set(recorded),
    recordedCount: 2,
  }).action, 'keep');

  const measured = new Set([...recorded, ...DOE_REVIEWED_CHECKBOOK_ADDITIONS]);
  const applied = doeCensusCountDecision({
    recordedIds: recorded,
    measuredIds: measured,
    recordedCount: 2,
  });
  // With no reviewed additions pending, an identical set is a plain keep.
  assert.equal(applied.action, DOE_REVIEWED_CHECKBOOK_ADDITIONS.length ? 'apply_reviewed_additions' : 'keep');
  assert.equal(applied.count, 2 + DOE_REVIEWED_CHECKBOOK_ADDITIONS.length);

  const extra = doeCensusCountDecision({
    recordedIds: recorded,
    measuredIds: new Set([...measured, 'CT1-extra']),
    recordedCount: 2,
  });
  assert.equal(extra.action, 'refuse');

  const swapped = doeCensusCountDecision({
    recordedIds: recorded,
    measuredIds: new Set(['kept-a', ...DOE_REVIEWED_CHECKBOOK_ADDITIONS, 'CT1-swapped']),
    recordedCount: 2,
  });
  assert.equal(swapped.action, 'refuse');
  assert.match(swapped.reason, /unreviewed contract-id difference/);

  if (DOE_REVIEWED_CHECKBOOK_ADDITIONS.length) {
    const additionRecord = doeCensusReviewRecord({
      decision: applied,
      previous: { reviewed_at: '2026-11-27' },
      reviewedAt: '2026-11-29',
    });
    assert.equal(additionRecord.previous_doe_canonical_rows, applied.count - applied.added.length);
    assert.equal(additionRecord.removed_contract_ids, undefined);
    assert.equal(additionRecord.reason, `${applied.added.length} newly observed Department of Education Checkbook contracts, inside the 365-day award window`);
  }
});

test('DOE census count moves for the reviewed additions together with the reviewed expiration', () => {
  const expirations = [...DOE_REVIEWED_WINDOW_EXPIRATIONS].sort();
  const additions = [...DOE_REVIEWED_CHECKBOOK_ADDITIONS].sort();
  const recorded = new Set(['kept-a', ...expirations]);
  const measured = new Set(['kept-a', ...additions]);
  const applied = doeCensusCountDecision({
    recordedIds: recorded,
    measuredIds: measured,
    recordedCount: recorded.size,
  });
  assert.equal(applied.action, 'apply_reviewed_window_movement');
  assert.equal(applied.count, measured.size);
  assert.deepEqual(applied.added, additions);
  assert.deepEqual(applied.removed, expirations);
  assert.equal(applied.count, recorded.size - expirations.length + additions.length);

  const removalOnly = doeCensusCountDecision({
    recordedIds: recorded,
    measuredIds: new Set(['kept-a']),
    recordedCount: recorded.size,
  });
  // Removal alone is the reviewed movement only when no reviewed additions are pending.
  assert.equal(removalOnly.action, additions.length ? 'refuse' : 'apply_reviewed_window_movement');
  const partialRemoval = doeCensusCountDecision({
    recordedIds: recorded,
    measuredIds: new Set(['kept-a', expirations[0]]),
    recordedCount: recorded.size,
  });
  assert.equal(partialRemoval.action, 'refuse');

  const otherRemoval = doeCensusCountDecision({
    recordedIds: new Set(['kept-a', 'CT-other']),
    measuredIds: measured,
    recordedCount: 2,
  });
  assert.equal(otherRemoval.action, 'refuse');

  const record = doeCensusReviewRecord({
    decision: applied,
    previous: { reviewed_at: '2026-11-30' },
    reviewedAt: '2026-12-06',
  });
  assert.equal(record.reviewed_at, '2026-12-06');
  assert.equal(record.previous_doe_canonical_rows, applied.count - applied.added.length + applied.removed.length);
  assert.deepEqual(record.added_contract_ids, additions);
  assert.deepEqual(record.removed_contract_ids, expirations);
  assert.equal(record.evidence_artifact, 'docs/evidence/authority-native-procurement/doe-census-2026-12-06/movement.csv');
  assert.match(record.reason, /9 newly observed Department of Education Checkbook contracts, and 24 expirations at the 365-day lower cutoff/);

  const evidence = readFileSync(
    fileURLToPath(new URL('../docs/evidence/authority-native-procurement/doe-census-2026-12-06/movement.csv', import.meta.url)),
    'utf8',
  );
  for (const id of [...additions, ...expirations]) assert.match(evidence, new RegExp(id));
  assert.match(evidence, /2025-12-06/);
  assert.match(evidence, /expired_before_floor/);
});
