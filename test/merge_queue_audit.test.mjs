import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assessHealth,
  formatMarkdownSummary,
  isAutomationPullRequest,
  summarizeJobTimings,
  summarizeMergeQueueWindow,
} from "../tools/merge_queue_audit.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function jobBlock(source, jobId) {
  const start = source.search(new RegExp(`^  ${jobId}:\\s*$`, "m"));
  assert.ok(start >= 0, `expected job ${jobId}`);
  const fromJob = source.slice(start);
  const next = fromJob.slice(1).search(/^  [A-Za-z0-9_-]+:\s*$/m);
  return next === -1 ? fromJob : fromJob.slice(0, next + 1);
}

test("summarizeJobTimings computes runner starvation ratio and checkout overhead", () => {
  const sample = [
    [
      {
        name: "Unit family (site-node shard 3/4)",
        conclusion: "success",
        created_at: "2026-12-10T16:00:00Z",
        started_at: "2026-12-10T16:20:00Z", // 20m wait
        completed_at: "2026-12-10T16:30:00Z", // 10m exec
        steps: [
          {
            name: "Run actions/checkout@v4",
            started_at: "2026-12-10T16:20:00Z",
            completed_at: "2026-12-10T16:23:00Z", // 3m checkout
          },
        ],
      },
      {
        name: "Shared browser site artifact",
        conclusion: "success",
        created_at: "2026-12-10T16:00:00Z",
        started_at: "2026-12-10T16:05:00Z", // 5m wait
        completed_at: "2026-12-10T16:15:00Z", // 10m exec
        steps: [
          {
            name: "Run actions/checkout@v4",
            started_at: "2026-12-10T16:05:00Z",
            completed_at: "2026-12-10T16:06:00Z", // 1m checkout
          },
        ],
      },
      {
        name: "Performance budgets (20-sample p95)",
        conclusion: "skipped",
        created_at: "2026-12-10T16:00:00Z",
        started_at: "2026-12-10T16:00:00Z",
        completed_at: "2026-12-10T16:00:00Z",
      },
    ],
  ];

  const stats = summarizeJobTimings(sample);
  assert.equal(stats.sampled_runs, 1);
  assert.equal(stats.avg_jobs_per_run, 2);
  assert.equal(stats.avg_sum_wait_min, 25);
  assert.equal(stats.avg_sum_exec_min, 20);
  assert.equal(stats.avg_checkout_min_per_run, 4);
  assert.equal(stats.starvation_ratio, 1.25);
  assert.equal(stats.slowest_jobs[0].name, "Unit family (site-node shard 3/4)");
  assert.equal(stats.slowest_jobs[0].avg_checkout_min, 3);
});

test("summarizeMergeQueueWindow flags congestion collapse when timeout breaches and starvation occur", () => {
  const nowMs = Date.parse("2026-12-10T18:00:00Z");
  const report = summarizeMergeQueueWindow({
    nowMs,
    windowHours: 24,
    timeoutMinutes: 60,
    mergeGroupRuns: [
      {
        name: "CI",
        status: "completed",
        conclusion: "success",
        created_at: "2026-12-10T15:00:00Z",
        updated_at: "2026-12-10T16:05:00Z", // 65m -> timeout breach
      },
      {
        name: "CI",
        status: "completed",
        conclusion: "cancelled",
        created_at: "2026-12-10T16:10:00Z",
        updated_at: "2026-12-10T16:50:00Z",
      },
      {
        name: "CI",
        status: "completed",
        conclusion: "success",
        created_at: "2026-12-10T17:00:00Z",
        updated_at: "2026-12-10T17:40:00Z", // 40m
      },
      {
        name: "CI",
        status: "completed",
        conclusion: "success",
        created_at: "2026-12-08T01:00:00Z", // outside 24h window
        updated_at: "2026-12-08T01:20:00Z",
      },
    ],
    mergedPullRequests: [
      {
        number: 3446,
        title: "Record a Near You synthetic field-vitals probe slot",
        head: { ref: "automation/near-you-synthetic-probe" },
        merged_at: "2026-12-10T17:41:00Z",
      },
      {
        number: 3442,
        title: "perf(ci): cache shared procurement read model",
        head: { ref: "perf/cache-procurement" },
        merged_at: "2026-12-10T17:42:00Z",
      },
    ],
    sampledRunJobs: [
      [
        {
          name: "Unit family (site-node)",
          conclusion: "success",
          created_at: "2026-12-10T17:00:00Z",
          started_at: "2026-12-10T17:15:00Z",
          completed_at: "2026-12-10T17:25:00Z",
          steps: [],
        },
      ],
    ],
    liveQueue: {
      totalCount: 6,
      nextEntryEstimatedTimeToMerge: 6000,
      entries: [
        { position: 1, state: "AWAITING_CHECKS", enqueuedAt: "2026-12-10T16:30:00Z" },
        { position: 2, state: "UNMERGEABLE", enqueuedAt: "2026-12-10T17:15:00Z" },
      ],
    },
  });

  assert.equal(report.schema, "cityscroll.merge-queue-audit.v1");
  assert.equal(report.status, "degraded");
  assert.equal(report.throughput.merged_prs, 2);
  assert.equal(report.throughput.automation_merged_prs, 1);
  assert.equal(report.throughput.automation_share, 0.5);
  assert.equal(report.throughput.merge_group_ci_runs_completed, 3);
  assert.equal(report.ci_latency.timeout_breaches, 1);
  assert.equal(report.ci_latency.wall_p50_min, 40);
  assert.equal(report.ci_latency.wall_p95_min, 65);
  assert.equal(report.live_queue.depth, 6);
  assert.equal(report.live_queue.oldest_entry_age_min, 90);
  assert.equal(report.live_queue.unmergeable_count, 1);

  const codes = new Set(report.alerts.map((a) => a.code));
  assert.ok(codes.has("timeout_eviction_pressure"));
  assert.ok(codes.has("runner_starvation"));
  assert.ok(codes.has("high_cancellation_churn"));
  assert.ok(codes.has("queue_backlog_low_throughput"));

  const md = formatMarkdownSummary(report);
  assert.match(md, /Merge-Queue Throughput & Starvation Audit/);
  assert.match(md, /timeout_eviction_pressure/);
  assert.match(md, /starvation ratio: 1\.5x/);
});

test("assessHealth reports healthy when latency, starvation, and churn are within bounds", () => {
  const alerts = assessHealth({
    timeoutMinutes: 60,
    wallP95Min: 24,
    timeoutBreaches: 0,
    cancelledRate: 0.05,
    starvationRatio: 0.25,
    mergesPerHour: 2.5,
    queueSnapshot: { depth: 2 },
  });
  assert.deepEqual(alerts, []);
});

test("isAutomationPullRequest identifies scheduled probe and data branches", () => {
  assert.equal(isAutomationPullRequest({ head: { ref: "automation/near-you-synthetic-probe" } }), true);
  assert.equal(isAutomationPullRequest({ head: { ref: "data/warehouse-refresh-20261210" } }), true);
  assert.equal(isAutomationPullRequest({ title: "Record a Near You synthetic field-vitals probe slot" }), true);
  assert.equal(isAutomationPullRequest({ head: { ref: "perf/ci-speedups" }, title: "perf(ci): trim checkouts" }), false);
});

test("merge-queue-audit workflow stays off PR/merge_group/push triggers and uses shallow checkout", () => {
  const wf = read(".github/workflows/merge-queue-audit.yml");
  const triggerBlock = wf.match(/^on:\n([\s\S]*?)\n\npermissions:/m);
  assert.ok(triggerBlock, "expected trigger block in merge-queue-audit.yml");
  assert.match(triggerBlock[1], /^  schedule:/m);
  assert.match(triggerBlock[1], /^  workflow_dispatch:/m);
  assert.doesNotMatch(triggerBlock[1], /^  (?:pull_request|merge_group|push):/m);
  assert.doesNotMatch(wf, /fetch-depth:\s*0/);
  assert.match(wf, /node-version-file:\s*\.node-version/);
  assert.match(wf, /node tools\/merge_queue_audit\.mjs/);
});

test("ci.yml preserves merge-queue speedup invariants (folded guards, shallow/blobless checkouts, parallel shards)", () => {
  const ci = read(".github/workflows/ci.yml");

  // 1. Standalone micro-guard jobs remain folded into `changes` to avoid 3 extra runners/checkouts.
  assert.doesNotMatch(ci, /^  public-image-guard:\s*$/m);
  assert.doesNotMatch(ci, /^  capture-manifest-guard:\s*$/m);
  assert.doesNotMatch(ci, /^  internal-path-guard:\s*$/m);
  const changes = jobBlock(ci, "changes");
  assert.match(changes, /filter:\s*blob:none/);
  assert.match(changes, /check_public_image_captures\.py/);
  assert.match(changes, /check_capture_manifest_images\.mjs/);
  assert.match(changes, /tools\/internal-path-guard\.sh/);

  // 2. worker & contract unit families use shallow checkout; history-bearing families use blobless partial clone.
  const unitFamily = jobBlock(ci, "unit-family");
  assert.match(unitFamily, /if:\s*matrix\.family == 'worker' \|\| matrix\.family == 'contract'/);
  assert.match(unitFamily, /filter:\s*blob:none/);

  // 3. merge-group-preflight skips redundant checkout & simulation on merge_group.
  const preflight = jobBlock(ci, "merge-group-preflight");
  assert.match(preflight, /github\.event_name == 'merge_group'/);
  assert.match(preflight, /github\.event_name != 'merge_group'/);

  // 4. Functional shards and reading-level run in parallel with unit-family (not blocked behind unit).
  const functionalShard = jobBlock(ci, "required-functional-shard");
  assert.match(functionalShard, /needs:\s*\[changes,\s*browser-pr-site\]/);
  assert.doesNotMatch(functionalShard, /fetch-depth:\s*0/);

  const readingLevel = jobBlock(ci, "reading-level");
  assert.match(readingLevel, /needs:\s*\[changes\]/);
});

test("connected-history overlap does not change required CI or cancel a run", () => {
  const ci = read(".github/workflows/ci.yml");
  assert.match(jobBlock(ci, "unit"), /name: Unit tests \(site \+ worker\)/);
  assert.match(jobBlock(ci, "reading-level"), /name: Reading-level ratchet gate \(readable-or-else\)/);
  assert.match(jobBlock(ci, "required-functional"), /name: Functional browser tests/);
  const functional = jobBlock(ci, "functional");
  assert.match(functional, /if: github\.event_name == 'workflow_dispatch' && needs\.changes\.outputs\.unit_full == 'true'/);
  assert.match(functional, /bash test\/functional\/run\.sh/);
  assert.doesNotMatch(ci, /connected_history_reuse|ensure_connected_history_ci/);
  const cycle = read(".github/workflows/connected-history-cycle.yml");
  assert.doesNotMatch(cycle, /gh run cancel/);
  assert.doesNotMatch(cycle, /gh workflow run ci\.yml/);
  assert.match(cycle, /node --test test\/browser\/\*\.test\.mjs/);
  assert.match(cycle, /bash test\/functional\/run\.sh/);
});

test("unit timing downloads every attempt in the run and keeps attempts distinct", () => {
  const ci = read(".github/workflows/ci.yml");
  const unit = jobBlock(ci, "unit");
  assert.match(unit, /pattern: unit-family-\*-timing-\$\{\{ github\.run_id \}\}-\*/);
  assert.match(unit, /pattern: unit-family-\*-started-\$\{\{ github\.run_id \}\}-\*/);
  assert.doesNotMatch(unit, /pattern: unit-family-\*-timing-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/);
  assert.doesNotMatch(unit, /if-no-artifact-found:/);
  assert.match(unit, /merge-multiple: false/);
  assert.doesNotMatch(unit, /merge-multiple: true/);
  assert.match(unit, /python3 tools\/unit_family_timing\.py aggregate/);
  assert.match(unit, /needs\.unit-family\.result != 'success'/);
  assert.match(unit, /needs\.merge-group-preflight\.result != 'success'/);
});
