import assert from "node:assert/strict";
import test from "node:test";

import {
  buildR2MigrationProgress,
  formatR2ProgressMarkdown,
} from "../tools/r2_migration_progress.mjs";

test("buildR2MigrationProgress classifies fully retired, commits-stopped, ready, and blocked datasets", () => {
  const r2Registry = {
    release_groups: {
      procurement: { members: [{ dataset_id: "pilot-group" }] },
    },
    datasets: [
      { dataset_id: "fully-gone", tier: "wave3", git_commit: false, paths: ["site/data/fully_gone.json"] },
      { dataset_id: "pilot-group", tier: "wave2", git_commit: false, paths: ["site/data/pilot"] },
      { dataset_id: "ready-leaf", tier: "wave3", git_commit: true, paths: ["site/data/ready_leaf.json"] },
      { dataset_id: "blocked-heavy", tier: "wave3", git_commit: true, paths: ["site/data/blocked"] },
    ],
  };

  const report = buildR2MigrationProgress({
    r2Registry,
    generatedAt: "2026-12-10T18:00:00.000Z",
    siteDataEntries: [
      { path: "site/data/pilot/shard-000.json", bytes: 10 * 1024 * 1024 },
      { path: "site/data/ready_leaf.json", bytes: 4 * 1024 * 1024 },
      { path: "site/data/blocked/a.json", bytes: 20 * 1024 * 1024 },
      { path: "site/data/unregistered_seed.json", bytes: 2 * 1024 * 1024 },
    ],
    evaluateReaders: (sim) => (
      sim.datasets[0].dataset_id === "blocked-heavy"
        ? [{ dataset_id: "blocked-heavy", reader: "site/app/map.mjs" }]
        : []
    ),
    evaluateGates: () => [],
  });

  assert.equal(report.schema, "cityscroll.r2-migration-progress.v1");
  assert.equal(report.summary.total_site_data_mb, 36);
  assert.equal(report.summary.registered_datasets, 4);
  assert.equal(report.summary.git_commit_false_count, 2);
  assert.equal(report.summary.fully_retired_count, 1);
  assert.equal(report.summary.commits_stopped_files_remaining_count, 1);
  assert.equal(report.summary.commits_stopped_remaining_mb, 10);
  assert.equal(report.summary.ready_to_retire_count, 1);
  assert.equal(report.summary.ready_to_retire_mb, 4);
  assert.equal(report.summary.blocked_count, 1);
  assert.equal(report.summary.blocked_mb, 20);
  assert.equal(report.summary.unregistered_mb, 2);

  const byId = Object.fromEntries(report.datasets.map((d) => [d.dataset_id, d]));
  assert.equal(byId["fully-gone"].stage, "fully_retired");
  assert.equal(byId["pilot-group"].stage, "commits_stopped_files_remaining");
  assert.equal(byId["ready-leaf"].stage, "ready_to_retire");
  assert.equal(byId["blocked-heavy"].stage, "blocked_by_readers_or_gates");

  const md = formatR2ProgressMarkdown(report);
  assert.match(md, /Cloudflare R2 Migration Progress/);
  assert.match(md, /\*\*1 fully retired\*\*/);
  assert.match(md, /`blocked-heavy`/);
});
