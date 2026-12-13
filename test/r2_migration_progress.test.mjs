import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseWorkflowText } from "../tools/check_github_workflows_yaml.mjs";
import {
  buildR2MigrationProgress,
  formatR2ProgressMarkdown,
} from "../tools/r2_migration_progress.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function gitEnv(base = process.env) {
  const env = { ...base };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_PREFIX",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_PARAMETERS",
  ]) {
    delete env[key];
  }
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function git(cwd, args, env) {
  return execFileSync("git", args, { cwd, env, encoding: "utf8" });
}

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

test("merge-queue audit measures R2 progress once into both existing artifacts", { timeout: 180_000 }, () => {
  // The daily step passed `--format`, which this CLI rejects. The shell redirect
  // still created a 0-byte r2-progress.json and never wrote r2-progress.md. The
  // supported contract is one --json-out/--markdown-out invocation. The CLI
  // already appends that Markdown to GITHUB_STEP_SUMMARY.
  const text = readFileSync(path.join(ROOT, ".github/workflows/merge-queue-audit.yml"), "utf8");
  const doc = parseWorkflowText(text, { filename: "merge-queue-audit.yml" })[0];
  assert.deepEqual(Object.keys(doc.on).sort(), ["schedule", "workflow_dispatch"]);
  assert.deepEqual(doc.permissions, { contents: "read", actions: "read", "pull-requests": "read" });

  const steps = doc.jobs.audit.steps;
  const checkout = steps.find((step) => String(step.uses || "").startsWith("actions/checkout@"));
  assert.ok(checkout, "checkout step missing");
  assert.equal(checkout.with.filter, "blob:none");
  assert.equal(checkout.with["sparse-checkout-cone-mode"], false);
  assert.equal(checkout.with["fetch-depth"], undefined);
  const patterns = String(checkout.with["sparse-checkout"]).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  assert.ok(patterns.includes("!/site/data/"));
  assert.ok(patterns.includes("/site/data/source_contracts.json"));

  const progress = steps.find((step) => step.name === "Measure R2 site/data migration progress");
  assert.ok(progress, "R2 progress step missing");
  assert.equal(progress.if, "always()");
  const script = String(progress.run);
  const invocations = script.match(/node tools\/r2_migration_progress\.mjs/g) || [];
  assert.equal(invocations.length, 1, script);
  assert.match(script, /--json-out "\$RUNNER_TEMP\/merge-queue-audit\/r2-progress\.json"/);
  assert.match(script, /--markdown-out "\$RUNNER_TEMP\/merge-queue-audit\/r2-progress\.md"/);
  assert.match(script, /^set -euo pipefail\n/m);
  assert.doesNotMatch(script, /--format\b/);
  assert.doesNotMatch(script, /GITHUB_STEP_SUMMARY/);
  assert.doesNotMatch(script, />/);

  const upload = steps.find((step) => step.name === "Upload merge-queue audit report");
  assert.ok(upload, "upload step missing");
  assert.equal(upload.if, "always()");
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.match(String(upload.with.path), /\/merge-queue-audit$/);

  const tmp = mkdtempSync(path.join(tmpdir(), "r2-audit-sparse-"));
  try {
    const dest = path.join(tmp, "repo");
    const cloneEnv = gitEnv();
    cloneEnv.GIT_CONFIG_COUNT = "1";
    cloneEnv.GIT_CONFIG_KEY_0 = "protocol.file.allow";
    cloneEnv.GIT_CONFIG_VALUE_0 = "always";
    execFileSync("git", [
      "clone", "--quiet", "--shared", "--depth", "1", "--no-checkout", "--no-tags",
      `file://${ROOT}`, dest,
    ], { env: cloneEnv, encoding: "utf8" });
    git(dest, ["sparse-checkout", "init", "--no-cone"], cloneEnv);
    git(dest, ["sparse-checkout", "set", "--no-cone", ...patterns], cloneEnv);
    git(dest, ["read-tree", "-mu", "HEAD"], cloneEnv);

    assert.equal(git(dest, ["rev-parse", "--is-shallow-repository"], cloneEnv).trim(), "true");
    assert.equal(git(dest, ["config", "--get", "core.sparseCheckout"], cloneEnv).trim(), "true");
    assert.equal(git(dest, ["config", "--get", "core.sparseCheckoutCone"], cloneEnv).trim(), "false");

    const contractsPath = path.join(dest, "site/data/source_contracts.json");
    const expectedBytes = Number(git(dest, ["cat-file", "-s", "HEAD:site/data/source_contracts.json"], cloneEnv).trim());
    assert.ok(expectedBytes > 0);
    assert.equal(statSync(contractsPath).size, expectedBytes);
    const contracts = JSON.parse(readFileSync(contractsPath, "utf8"));
    assert.ok(Array.isArray(contracts.first_class_artifacts) && contracts.first_class_artifacts.length > 0);
    const otherSiteData = git(dest, ["ls-tree", "-r", "--name-only", "HEAD", "--", "site/data"], cloneEnv)
      .split(/\r?\n/)
      .find((name) => name && name !== "site/data/source_contracts.json");
    assert.ok(otherSiteData, "sparse exclusion needs another site/data path to disprove");
    assert.equal(existsSync(path.join(dest, otherSiteData)), false);
    assert.equal(existsSync(path.join(dest, "tools/r2_migration_progress.mjs")), true);
    assert.equal(existsSync(path.join(dest, "ops/first-class-refresh/r2-data-plane-datasets.json")), true);

    const runnerTemp = path.join(tmp, "runner");
    const summaryPath = path.join(tmp, "step-summary.md");
    const prior = "## Merge-Queue Throughput & Starvation Audit (cityscroll/cityscroll-app)\n\n- **Status:** `healthy`\n";
    writeFileSync(summaryPath, prior);
    const stepEnv = gitEnv();
    stepEnv.PATH = `${path.dirname(process.execPath)}${path.delimiter}${stepEnv.PATH ?? ""}`;
    stepEnv.RUNNER_TEMP = runnerTemp;
    stepEnv.GITHUB_STEP_SUMMARY = summaryPath;
    execFileSync("bash", ["-c", script], {
      cwd: dest,
      env: stepEnv,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });

    const jsonPath = path.join(runnerTemp, "merge-queue-audit/r2-progress.json");
    const markdownPath = path.join(runnerTemp, "merge-queue-audit/r2-progress.md");
    const raw = readFileSync(jsonPath, "utf8");
    assert.ok(raw.length > 2);
    const report = JSON.parse(raw);
    assert.equal(report.schema, "cityscroll.r2-migration-progress.v1");
    assert.equal(report.summary.registered_datasets, report.datasets.length);
    assert.ok(report.datasets.length > 0);
    assert.ok(report.summary.total_site_data_files > 1);
    assert.ok(report.summary.total_site_data_mb > 1);
    const markdown = readFileSync(markdownPath, "utf8");
    assert.equal(markdown, formatR2ProgressMarkdown(report));
    const summary = readFileSync(summaryPath, "utf8");
    assert.ok(summary.startsWith(prior));
    assert.equal(summary.slice(prior.length), markdown);
    assert.equal((summary.match(/Cloudflare R2 Migration Progress/g) || []).length, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
