import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function jobBlock(source, jobId) {
  const start = source.search(new RegExp(`^  ${jobId}:\\s*$`, "m"));
  assert.ok(start >= 0, `missing job ${jobId}`);
  const fromJob = source.slice(start);
  const next = fromJob.slice(1).search(/^  [A-Za-z0-9_-]+:\s*$/m);
  return next === -1 ? fromJob : fromJob.slice(0, next + 1);
}

function jobIf(source, jobId) {
  const block = jobBlock(source, jobId);
  const match = block.match(/\n    if:\s*(.+)\n/);
  assert.ok(match, `job ${jobId} has no top-level if`);
  return match[1].trim();
}

const MERGE_GROUP_SKIP = "always() && github.event_name != 'merge_group'";

const TRIMMED_JOBS = [
  "performance-serial",
  "performance-shard",
  "performance",
  "browser-journeys-pr",
  "a11y-pr",
  "a11y-pr-shard",
  "a11y-rendered-census-primary",
  "a11y-routes-focus-primary",
];

const TRIMMED_RETRY_JOBS = [
  "a11y-rendered-census-retry",
  "a11y-routes-focus-retry",
];

const GUARDRAIL_KEEP_JOBS = [
  "procurement-read-model",
  "unit-family",
  "merge-group-preflight",
  "scheduler-tests",
  "unit",
  "browser-pr-site",
  "required-functional-shard",
  "required-functional",
  "reading-level",
];

test("trimmed CI jobs skip cleanly on merge_group", () => {
  const ci = read(".github/workflows/ci.yml");
  for (const jobId of TRIMMED_JOBS) {
    assert.equal(jobIf(ci, jobId), MERGE_GROUP_SKIP, `${jobId} must skip on merge_group`);
  }
  for (const jobId of TRIMMED_RETRY_JOBS) {
    const condition = jobIf(ci, jobId);
    assert.match(
      condition,
      /github\.event_name\s*!=\s*'merge_group'/,
      `${jobId} must skip on merge_group`,
    );
    assert.match(condition, /always\(\)/, `${jobId} must retain always()`);
  }
  // Functional Playwright stays dispatch-only, so it never reports on merge_group.
  assert.match(
    jobIf(ci, "functional"),
    /github\.event_name\s*==\s*'workflow_dispatch'/,
  );
  assert.match(ci, /browser-a11y/);
  assert.match(ci, /test\/functional\/run\.sh/);
});

test("guardrail-1 CI jobs do not skip on merge_group", () => {
  const ci = read(".github/workflows/ci.yml");
  for (const jobId of GUARDRAIL_KEEP_JOBS) {
    const block = jobBlock(ci, jobId);
    assert.doesNotMatch(
      block,
      /\n    if:[^\n]*merge_group/,
      `${jobId} must not carry a merge_group skip`,
    );
  }
  assert.match(ci, /Pages Function Node built-in import gate/);
  assert.match(ci, /tools\/check_pages_bundle_node_builtins\.mjs/);
  assert.match(read("test/pages_bundle_node_builtins.test.mjs"), /Pages Function import graph/);
});

test("non-required time-travel, home-path-leak, and architecture workflows stay off merge_group", () => {
  const timeTravel = read(".github/workflows/time-travel.yml");
  const homePath = read(".github/workflows/no-home-path-leak.yml");
  const architecture = read(".github/workflows/architecture-reconciliation.yml");
  assert.doesNotMatch(timeTravel, /^  pull_request:\s*$/m);
  assert.doesNotMatch(timeTravel, /^  merge_group:\s*$/m);
  assert.doesNotMatch(timeTravel, /^  push:\s*$/m);
  assert.doesNotMatch(homePath, /^  merge_group:\s*$/m);
  assert.match(homePath, /^  pull_request:\s*$/m);
  assert.doesNotMatch(architecture, /^  merge_group:\s*$/m);
  assert.match(architecture, /^  pull_request:\s*$/m);
  assert.match(timeTravel, /name:\s*Time-travel \(\$\{\{ matrix\.family \}\}, \+\$\{\{ matrix\.shift \}\}d\)/);
  assert.match(homePath, /name:\s*Reject absolute home paths/);
  assert.match(architecture, /name:\s*Reconcile architecture evidence/);
});

test("time-travel and ci stay off per-merge push: main while home-path-leak stays PR plus main push", () => {
  const ci = read(".github/workflows/ci.yml");
  const timeTravel = read(".github/workflows/time-travel.yml");
  const homePath = read(".github/workflows/no-home-path-leak.yml");

  // The 12-shard non-required time-travel matrix runs only on off-peak schedule
  // and manual dispatch so it never competes with required CI/merge-queue runners.
  const timeTravelTriggers = timeTravel.match(/^on:\n([\s\S]*?)\n\nconcurrency:/m);
  assert.ok(timeTravelTriggers, "time-travel trigger block is present");
  assert.deepEqual(timeTravelTriggers[1].split("\n"), [
    "  workflow_dispatch:",
    "  schedule:",
    '    - cron: "17 5 * * *"',
  ]);
  assert.doesNotMatch(timeTravelTriggers[1], /pull_request|merge_group|push/);

  // CI runs on pull_request, merge_group, manual dispatch, and off-peak daily
  // schedule — not per-merge push to main, which duplicated merge_group checks.
  const ciTriggers = ci.match(/^on:\n([\s\S]*?)\n\nconcurrency:/m);
  assert.ok(ciTriggers, "ci trigger block is present");
  assert.match(ciTriggers[1], /^  pull_request:\s*$/m);
  assert.match(ciTriggers[1], /^  merge_group:\s*$/m);
  assert.match(ciTriggers[1], /^  workflow_dispatch:\s*$/m);
  assert.match(ciTriggers[1], /^  schedule:\s*$/m);
  assert.doesNotMatch(ciTriggers[1], /^  push:\s*$/m);

  // Pull-request and main push runs stay; non-required merge_group runs are
  // dropped to avoid redundant full-tree checkouts on every queued train.
  const homePathTriggers = homePath.match(/^on:\n([\s\S]*?)\n\nconcurrency:/m);
  assert.ok(homePathTriggers, "home-path-leak trigger block is present");
  assert.deepEqual(homePathTriggers[1].split("\n"), [
    "  push:",
    "    branches: [main]",
    "  pull_request:",
  ]);
});

test("documented merge-queue required checks match policy and workflow job names", () => {
  const policy = JSON.parse(read("tools/merge_queue_policy.json"));
  const docs = read("docs/ci.md");
  const ci = read(".github/workflows/ci.yml");
  const remain = [
    "Unit tests (site + worker)",
    "Reading-level ratchet gate (readable-or-else)",
    "Functional browser tests",
  ];
  const remove = ["Accessibility + language gate (axe on every PR)"];

  assert.deepEqual(policy.required_status_checks, remain);
  for (const name of remain) {
    assert.match(docs, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(ci, new RegExp(`name:\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  }
  for (const name of remove) {
    assert.match(docs, new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(docs, /Remove from the ruleset required list[\s\S]*?Accessibility \+ language gate/);
    assert.ok(!policy.required_status_checks.includes(name));
    assert.match(ci, new RegExp(`name:\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  }
  assert.match(docs, /Remain in the ruleset required list/);
});
