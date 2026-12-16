import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { DEFAULT_MANIFEST_PATH, loadManifest } from "../tools/refresh_owner_epoch.mjs";
import {
  DECISION_SCHEMA,
  ROLLBACK_VERSION,
  SUPERSEDED_TRIGGERS,
  applicablePairs,
  journal,
  planRetirement,
  reverseRetirement,
} from "../tools/schedule_retirement.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const shipped = loadManifest(JSON.parse(readFileSync(DEFAULT_MANIFEST_PATH, "utf8")));
const NOW = "2026-12-16T18:00:00.000Z";
const UNTIL = "2026-12-17T18:00:00.000Z";

function execution(clock, group, extra = {}) {
  return {
    clock,
    group,
    admission: "scheduled",
    status: "completed",
    installed: true,
    source: "installed",
    authorized_until: UNTIL,
    writer: "warehouse",
    delivery: "healthy",
    ...extra,
  };
}

function decision(extra = {}) {
  return {
    schema: DECISION_SCHEMA,
    ok: true,
    ready: true,
    resumed: true,
    retires: false,
    applied: false,
    writes: false,
    ...extra,
  };
}

function ready(extra = {}) {
  const pairs = applicablePairs(shipped);
  return {
    workspace: "deployed",
    attempt: 1,
    asOf: NOW,
    decision: decision(),
    executions: pairs.map((pair) => execution(pair.clock, pair.group)),
    cohorts: [{
      id: "resident-datasets",
      proven: true,
      hook: "ops/first-class-refresh/run-warehouse-refresh.sh",
      dataPrPath: "data/warehouse-refresh-proven",
    }],
    jobs: [
      { id: "hosted-all-tier" },
      { id: "warehouse-data-pr" },
      { id: "legacy-hook" },
      { id: "near-you-synthetic-probe" },
    ],
    production: {
      workflow: "present",
      installed: true,
      fires: 1,
      dataOnlyAppDeploy: false,
      receiptsVerified: true,
      revision: "fixture-revision",
    },
    ...extra,
  };
}

test("a manual-only chain is refused even when delivery is healthy", () => {
  const pairs = applicablePairs(shipped);
  assert.ok(pairs.length > 1);
  const manual = planRetirement(ready({
    executions: pairs.map((pair) => execution(pair.clock, pair.group, { admission: "manual" })),
  }));
  assert.equal(manual.ok, false);
  assert.equal(manual.deactivate, false);
  assert.equal(manual.condition, "manual_only");
  assert.deepEqual(manual.removed, []);
  assert.equal(manual.schedules, "unchanged");
  assert.equal(manual.readback, "operational");
});

test("pending initial ticks, missed intervals and stale authorization are refused", () => {
  const pairs = applicablePairs(shipped);
  const pending = pairs.map((pair) => execution(pair.clock, pair.group));
  pending[0] = execution(pairs[0].clock, pairs[0].group, { status: "pending", initial: true });
  assert.equal(planRetirement(ready({ executions: pending })).condition, "pending_initial");

  const missed = pairs.map((pair) => execution(pair.clock, pair.group));
  missed[0] = execution(pairs[0].clock, pairs[0].group, { status: "missed", missed: true });
  assert.equal(planRetirement(ready({ executions: missed })).condition, "missed_interval");

  const stale = pairs.map((pair) => execution(pair.clock, pair.group));
  stale[0] = execution(pairs[0].clock, pairs[0].group, {
    authorized_until: "2026-12-15T18:00:00.000Z",
    delivery: "healthy",
  });
  assert.equal(planRetirement(ready({ executions: stale })).condition, "stale_authorization");
});

test("a bound deployed decision retires only the superseded triggers and writes proven cohorts", () => {
  const plan = planRetirement(ready({
    cohorts: [
      {
        id: "resident-datasets",
        proven: true,
        hook: "ops/first-class-refresh/run-warehouse-refresh.sh",
        dataPrPath: "data/warehouse-refresh-proven",
      },
      { id: "unproven-cohort", proven: false, hook: "nope", dataPrPath: "nope" },
    ],
  }));
  assert.equal(plan.ok, true);
  assert.equal(plan.deactivate, true);
  assert.deepEqual(plan.removed, [...SUPERSEDED_TRIGGERS]);
  assert.deepEqual(plan.preservedJobs, ["legacy-hook", "near-you-synthetic-probe"]);
  assert.deepEqual(plan.cohortWrites, [{
    id: "resident-datasets",
    hook: "ops/first-class-refresh/run-warehouse-refresh.sh",
    dataPrPath: "data/warehouse-refresh-proven",
  }]);
  assert.equal(plan.rollback.inert, true);
  assert.equal(plan.rollback.apply, false);
  assert.equal(plan.writes, false);
  const note = journal(plan);
  assert.match(note.handoff, /deployed service/);
  assert.equal(note.revision, "fixture-revision");
});

test("a pull-request workspace, a double fire and a data-only deploy leave defaults", () => {
  assert.equal(planRetirement(ready({ workspace: "pull_request" })).condition, "pr_workspace");
  assert.equal(planRetirement(ready({ workspace: "pull_request", apply: true })).deactivate, false);
  const doubled = ready();
  doubled.production = { ...doubled.production, fires: 2 };
  assert.equal(planRetirement(doubled).condition, "double_fire");
  const dataOnly = ready();
  dataOnly.production = { ...dataOnly.production, dataOnlyAppDeploy: true };
  assert.equal(planRetirement(dataOnly).condition, "data_only_deploy");
  assert.equal(planRetirement(dataOnly).schedules, "unchanged");
});

test("a refused attempt can be retried once the scheduled executions are complete", () => {
  const first = planRetirement(ready({ executions: [], retryPending: true, attempt: 1 }));
  assert.equal(first.deactivate, false);
  assert.equal(first.condition, "retry_pending");
  const second = planRetirement(ready({ attempt: 2 }));
  assert.equal(second.ok, true);
  assert.equal(second.status, "retried");
});

test("reversal stays inert unless the writer fence is held in the deployed service", () => {
  const plan = planRetirement(ready());
  const refused = reverseRetirement(plan, {
    workspace: "pull_request",
    fence: { held: true, writer: "refresh-owner", expected: "refresh-owner", epoch: ROLLBACK_VERSION },
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.condition, "pr_workspace");
  assert.equal(refused.apply, false);
  const unfenced = reverseRetirement(plan, {
    workspace: "deployed",
    fence: { held: false, writer: "refresh-owner", expected: "refresh-owner", epoch: ROLLBACK_VERSION },
  });
  assert.equal(unfenced.condition, "writer_fence");
  const reversed = reverseRetirement(plan, {
    workspace: "deployed",
    fence: { held: true, writer: "refresh-owner", expected: "refresh-owner", epoch: ROLLBACK_VERSION },
  });
  assert.equal(reversed.ok, true);
  assert.equal(reversed.inert, true);
  assert.equal(reversed.schedules, "unchanged");
  assert.equal(reversed.apply, false);
});

test("the hosted workflow and the warehouse tail consult the gate and keep the shipped cron", () => {
  const workflow = readFileSync(path.join(REPO, ".github/workflows/first-class-refresh.yml"), "utf8");
  assert.match(workflow, /cron: "40 6 \* \* \*"/);
  assert.match(workflow, /schedule_retirement\.mjs --workflow-gate --surface hosted/);
  assert.match(workflow, /needs: retirement-gate/);
  assert.match(workflow, /!cancelled\(\) && needs\.retirement-gate\.outputs\.deactivate != 'true'/);
  const daily = readFileSync(path.join(REPO, "ops/dagster/warehouse-data-pr.sh"), "utf8");
  assert.match(daily, /schedule_retirement\.mjs" --workflow-gate --surface warehouse/);
});

function hostedRefreshRuns({ cancelled = false, deactivate = "" } = {}) {
  return !cancelled && String(deactivate) !== "true";
}

test("a missing or malformed decision keeps the hosted refresh running", () => {
  const tool = path.join(REPO, "tools/schedule_retirement.mjs");
  const absent = spawnSync(process.execPath, [tool, "--workflow-gate", "--surface", "hosted"], { encoding: "utf8" });
  assert.equal(absent.status, 0, absent.stderr);
  const absentLine = absent.stdout.match(/^deactivate=(true|false)$/m);
  assert.ok(absentLine);
  assert.equal(hostedRefreshRuns({ deactivate: absentLine[1] }), true);

  const root = mkdtempSync(path.join(tmpdir(), "schedule-retirement-malformed-"));
  const summary = path.join(root, "summary.md");
  try {
    const file = path.join(root, "decision.json");
    writeFileSync(file, "{not json");
    const broken = spawnSync(process.execPath, [tool, "--workflow-gate", "--decision", file], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
    });
    assert.equal(broken.status, 0, broken.stderr);
    const brokenLine = broken.stdout.match(/^deactivate=(true|false)$/m);
    assert.ok(brokenLine);
    assert.equal(brokenLine[1], "false");
    assert.equal(hostedRefreshRuns({ deactivate: brokenLine[1] }), true);
    assert.equal(hostedRefreshRuns({ cancelled: true, deactivate: brokenLine[1] }), false);
    assert.match(broken.stderr, /::warning title=Schedule retirement gate::/);
    assert.match(readFileSync(summary, "utf8"), /evaluation failed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a verified deployed decision deactivates the hosted refresh", () => {
  const tool = path.join(REPO, "tools/schedule_retirement.mjs");
  const root = mkdtempSync(path.join(tmpdir(), "schedule-retirement-verified-"));
  try {
    const file = path.join(root, "decision.json");
    writeFileSync(file, JSON.stringify(ready()));
    const retired = spawnSync(process.execPath, [tool, "--workflow-gate", "--decision", file], { encoding: "utf8" });
    assert.equal(retired.status, 0, retired.stderr);
    const line = retired.stdout.match(/^deactivate=(true|false)$/m);
    assert.ok(line);
    assert.equal(line[1], "true");
    assert.equal(hostedRefreshRuns({ deactivate: line[1] }), false);
    assert.match(retired.stderr, /deactivation authorized/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the command keeps defaults when no decision is installed and prints reversal", () => {
  const tool = path.join(REPO, "tools/schedule_retirement.mjs");
  const absent = spawnSync(process.execPath, [tool, "--workflow-gate", "--surface", "hosted"], { encoding: "utf8" });
  assert.equal(absent.status, 0, absent.stderr);
  assert.match(absent.stdout, /deactivate=false/);
  const root = mkdtempSync(path.join(tmpdir(), "schedule-retirement-"));
  try {
    const file = path.join(root, "decision.json");
    writeFileSync(file, JSON.stringify(ready({ workspace: "pull_request" })));
    const refused = spawnSync(process.execPath, [tool, "--workflow-gate", "--decision", file], { encoding: "utf8" });
    assert.equal(refused.status, 0, refused.stderr);
    assert.match(refused.stdout, /deactivate=false/);
    assert.match(refused.stderr, /defaults retained/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const reversal = spawnSync(process.execPath, [tool, "reversal"], { encoding: "utf8" });
  assert.equal(reversal.status, 0);
  assert.match(reversal.stdout, /git revert HEAD/);
});
