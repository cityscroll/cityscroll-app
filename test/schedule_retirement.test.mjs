import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { DEFAULT_MANIFEST_PATH, loadManifest } from "../tools/refresh_owner_epoch.mjs";
import {
  DECISION_ENV,
  DECISION_SCHEMA,
  ROLLBACK_VERSION,
  SUPERSEDED_TRIGGERS,
  SURFACE_TRIGGERS,
  applicablePairs,
  assembleRetirement,
  transferredManifest,
  evaluateWorkflowGate,
  journal,
  planRetirement,
  reverseRetirement,
} from "../tools/schedule_retirement.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const shipped = loadManifest(JSON.parse(readFileSync(DEFAULT_MANIFEST_PATH, "utf8")));
const NOW = "2026-12-16T18:00:00.000Z";
const UNTIL = "2099-12-17T18:00:00.000Z";
const TOOL = path.join(REPO, "tools/schedule_retirement.mjs");
const WORKFLOW = path.join(REPO, ".github/workflows/first-class-refresh.yml");
const DAILY = path.join(REPO, "ops/dagster/warehouse-data-pr.sh");
const RETIRED_LINE = "warehouse data PR trigger retired for proven cohorts";

// The runner that executes this file may itself be a pull-request job with a
// step output file, and a hook may export Git plumbing variables. Every child
// below starts from an environment without them, so a case sees only the
// decision, event and output file it names.
const AMBIENT = new Set(["GITHUB_OUTPUT", "GITHUB_STEP_SUMMARY", "GITHUB_EVENT_NAME", DECISION_ENV]);
function cleanEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!AMBIENT.has(key) && !key.startsWith("GIT_")) env[key] = value;
  }
  return { ...env, ...extra };
}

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
    owners: transferredManifest(shipped),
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
  const daily = readFileSync(DAILY, "utf8");
  assert.match(daily, /schedule_retirement\.mjs" --workflow-gate --surface warehouse/);
});

// The step of one workflow job, as text, from its `- id:` line to the next step.
function workflowStep(job, id) {
  const text = readFileSync(WORKFLOW, "utf8");
  const jobs = text.slice(text.indexOf("\njobs:\n"));
  const start = jobs.indexOf(`\n  ${job}:\n`);
  assert.notEqual(start, -1, `${job} job is declared`);
  const next = jobs.slice(start + 1).search(/\n  [A-Za-z0-9_-]+:\n/);
  const body = next === -1 ? jobs.slice(start) : jobs.slice(start, start + 1 + next);
  const at = body.indexOf(`\n      - id: ${id}\n`);
  assert.notEqual(at, -1, `${id} step is declared`);
  const rest = body.slice(at + 1);
  const end = rest.slice(1).search(/\n      - /);
  return end === -1 ? rest : rest.slice(0, end + 1);
}

test("both surfaces are handed the configured decision and nothing ships one", () => {
  const step = workflowStep("retirement-gate", "gate");
  // The repository variable reaches the gate as environment. It is not
  // interpolated into the command line, and it is the step's only expression.
  assert.match(step, /\n        env:\n(?: {10}#.*\n)* {10}CITYSCROLL_RETIREMENT_DECISION: \$\{\{ vars\.CITYSCROLL_RETIREMENT_DECISION \}\}\n/);
  assert.match(step, /\n        run: node tools\/schedule_retirement\.mjs --workflow-gate --surface hosted\n/);
  assert.equal(step.match(/\$\{\{/g).length, 1);
  assert.doesNotMatch(step, /continue-on-error|--apply/);

  const daily = readFileSync(DAILY, "utf8");
  assert.match(daily, /retirement_decision="\$\{CITYSCROLL_RETIREMENT_DECISION:-\}"/);
  assert.match(
    daily,
    /retirement="\$\(CITYSCROLL_RETIREMENT_DECISION="\$retirement_decision" \\\n\s+"\$node" "\$owner_root\/tools\/schedule_retirement\.mjs" --workflow-gate --surface warehouse\)" \\\n\s+\|\| retirement="deactivate=false"/,
  );
  assert.match(daily, /\n  deactivate=true\)\n/);
  assert.ok(daily.includes(`echo "${RETIRED_LINE}"`));

  // The checkout carries no decision file and neither caller names a default one.
  assert.doesNotMatch(readFileSync(WORKFLOW, "utf8"), /CITYSCROLL_RETIREMENT_DECISION: (?!\$\{\{ vars\.)/);
  assert.doesNotMatch(daily, /CITYSCROLL_RETIREMENT_DECISION:-[^}]/);
  assert.deepEqual(Object.values(SURFACE_TRIGGERS).sort(), [...SUPERSEDED_TRIGGERS].sort());
});

function hostedRefreshRuns({ cancelled = false, deactivate = "" } = {}) {
  return !cancelled && String(deactivate) !== "true";
}

test("a missing or malformed decision keeps the hosted refresh running", () => {
  const tool = TOOL;
  const absent = spawnSync(process.execPath, [tool, "--workflow-gate", "--surface", "hosted"], { encoding: "utf8", env: cleanEnv() });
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
      env: cleanEnv({ GITHUB_STEP_SUMMARY: summary }),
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
  const tool = TOOL;
  const root = mkdtempSync(path.join(tmpdir(), "schedule-retirement-verified-"));
  try {
    const file = path.join(root, "decision.json");
    writeFileSync(file, JSON.stringify(ready()));
    const retired = spawnSync(process.execPath, [tool, "--workflow-gate", "--decision", file], { encoding: "utf8", env: cleanEnv() });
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
  const tool = TOOL;
  const absent = spawnSync(process.execPath, [tool, "--workflow-gate", "--surface", "hosted"], { encoding: "utf8", env: cleanEnv() });
  assert.equal(absent.status, 0, absent.stderr);
  assert.match(absent.stdout, /deactivate=false/);
  const root = mkdtempSync(path.join(tmpdir(), "schedule-retirement-"));
  try {
    const file = path.join(root, "decision.json");
    writeFileSync(file, JSON.stringify(ready({ workspace: "pull_request" })));
    const refused = spawnSync(process.execPath, [tool, "--workflow-gate", "--decision", file], { encoding: "utf8", env: cleanEnv() });
    assert.equal(refused.status, 0, refused.stderr);
    assert.match(refused.stdout, /deactivate=false/);
    assert.match(refused.stderr, /defaults retained/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const reversal = spawnSync(process.execPath, [tool, "reversal"], { encoding: "utf8", env: cleanEnv() });
  assert.equal(reversal.status, 0);
  assert.match(reversal.stdout, /git revert HEAD/);
});

// Decision files a caller might be pointed at, and what each must decide. The
// same table drives the hosted workflow step and the warehouse delivery tail.
// Every decision here is a fixture written to a temporary directory; none is a
// record of a live schedule.
function decisionCases(root) {
  const pairs = applicablePairs(shipped);
  const put = (name, text) => {
    const file = path.join(root, name);
    writeFileSync(file, text);
    return file;
  };
  const undeclared = ready();
  delete undeclared.workspace;
  return [
    { name: "no variable", retained: /^$/ },
    { name: "an unset variable", value: "", retained: /^$/ },
    { name: "a blank variable", value: "  ", retained: /^$/ },
    { name: "a missing file", value: path.join(root, "absent.json"), retained: /evaluation failed/ },
    { name: "a malformed file", value: put("malformed.json", "{not json"), retained: /evaluation failed/ },
    { name: "a file that is not a decision object", value: put("list.json", "[]"), retained: /evaluation failed/ },
    {
      name: "a pull-request workspace",
      value: put("pull-request.json", JSON.stringify(ready({ workspace: "pull_request" }))),
      retained: /"condition":"pr_workspace"/,
    },
    {
      name: "an undeclared workspace",
      value: put("undeclared.json", JSON.stringify(undeclared)),
      retained: /"condition":"pr_workspace"/,
    },
    {
      name: "an unverified decision",
      value: put("manual.json", JSON.stringify(ready({
        executions: pairs.map((pair) => execution(pair.clock, pair.group, { admission: "manual" })),
      }))),
      retained: /"condition":"manual_only"/,
    },
    {
      name: "a decision that is not resumed",
      value: put("blocked.json", JSON.stringify(ready({ decision: decision({ resumed: false }) }))),
      retained: /defaults retained/,
    },
    {
      name: "a verified deployed decision",
      value: put("verified.json", JSON.stringify(ready())),
      deactivate: true,
    },
  ];
}

function decisionEnv(item) {
  return item.value === undefined ? {} : { [DECISION_ENV]: item.value };
}

test("the hosted workflow step retires the refresh only for a verified deployed decision", () => {
  const command = workflowStep("retirement-gate", "gate").match(/\n        run: node (.+)\n/)[1].split(" ");
  const root = mkdtempSync(path.join(tmpdir(), "schedule-retirement-hosted-"));
  const runStep = (label, env) => {
    const output = path.join(root, "github-output");
    rmSync(output, { force: true });
    const done = spawnSync(process.execPath, command, {
      cwd: REPO,
      encoding: "utf8",
      env: cleanEnv({ GITHUB_EVENT_NAME: "schedule", GITHUB_OUTPUT: output, ...env }),
    });
    assert.equal(done.status, 0, `${label}: ${done.stderr}`);
    const lines = existsSync(output) ? readFileSync(output, "utf8").trim().split("\n") : [];
    assert.equal(lines.length, 1, `${label}: one step output`);
    assert.match(lines[0], /^deactivate=(true|false)$/, label);
    assert.equal(done.stdout.trim(), lines[0], label);
    return { deactivate: lines[0].slice("deactivate=".length), stderr: done.stderr };
  };
  try {
    for (const item of decisionCases(root)) {
      const step = runStep(item.name, decisionEnv(item));
      if (item.deactivate) {
        assert.equal(step.deactivate, "true", item.name);
        assert.equal(hostedRefreshRuns({ deactivate: step.deactivate }), false, item.name);
        assert.match(step.stderr, /deactivation authorized/, item.name);
      } else {
        assert.equal(step.deactivate, "false", item.name);
        assert.equal(hostedRefreshRuns({ deactivate: step.deactivate }), true, item.name);
        assert.match(step.stderr, item.retained, item.name);
      }
    }
    // The verified decision is still refused wherever proposed code is checked out.
    const verified = { [DECISION_ENV]: path.join(root, "verified.json") };
    for (const event of ["pull_request", "pull_request_target", "merge_group"]) {
      const proposed = runStep(event, { ...verified, GITHUB_EVENT_NAME: event });
      assert.equal(proposed.deactivate, "false", event);
      assert.match(proposed.stderr, /"condition":"pr_workspace"/, event);
    }
    assert.equal(runStep("manual dispatch", { ...verified, GITHUB_EVENT_NAME: "workflow_dispatch" }).deactivate, "true");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the gate resolves the named decision for one known surface and prefers an explicit path", () => {
  const seen = [];
  const read = (file) => {
    seen.push(file);
    return ready();
  };
  const root = path.join(tmpdir(), "schedule-retirement-root");
  for (const surface of Object.keys(SURFACE_TRIGGERS)) {
    const gate = evaluateWorkflowGate({
      args: ["--workflow-gate", "--surface", surface],
      env: { [DECISION_ENV]: " decisions/retirement.json " },
      read,
      root,
    });
    assert.equal(gate.deactivate, true, surface);
    assert.equal(gate.surface, surface);
    assert.ok(gate.plan.removed.includes(SURFACE_TRIGGERS[surface]));
  }
  assert.deepEqual(seen, Array(2).fill(path.join(root, "decisions/retirement.json")));

  const flagged = evaluateWorkflowGate({
    args: ["--workflow-gate", "--surface", "warehouse", "--decision", "/fixture/named.json"],
    env: { [DECISION_ENV]: "/fixture/ambient.json" },
    read,
    root,
  });
  assert.equal(flagged.deactivate, true);
  assert.equal(seen.at(-1), "/fixture/named.json");

  // A flag with no path is an explicit request to read nothing.
  const before = seen.length;
  for (const args of [["--decision"], ["--decision", "--surface", "hosted"]]) {
    const empty = evaluateWorkflowGate({ args, env: { [DECISION_ENV]: "/fixture/ambient.json" }, read, root });
    assert.equal(empty.deactivate, false);
    assert.equal(empty.warning, null);
  }
  assert.equal(seen.length, before);

  for (const surface of ["nightly", "__proto__", "constructor"]) {
    const unknown = evaluateWorkflowGate({ args: ["--surface", surface, "--decision", "/fixture/named.json"], read, root });
    assert.equal(unknown.deactivate, false, surface);
    assert.match(unknown.warning, /unknown surface/);
  }
  const unnamed = evaluateWorkflowGate({ args: ["--decision", "/fixture/named.json", "--surface"], read, root });
  assert.equal(unnamed.deactivate, false);
  assert.match(unnamed.warning, /unknown surface/);
  assert.equal(seen.length, before);

  // A plan that keeps this surface's trigger does not skip it.
  const other = evaluateWorkflowGate({
    args: ["--surface", "warehouse", "--decision", "/fixture/named.json"],
    read: () => { throw new Error("unreadable"); },
    root,
  });
  assert.equal(other.deactivate, false);
  assert.match(other.warning, /warehouse data pull request stays scheduled \(unreadable\)/);
});

// A source checkout with a remote, a retained catalog and nothing due. With no
// dataset due and nothing staged, the real delivery tail either stops at the
// gate or runs to its own "nothing due" exit, so the gate's effect is the only
// difference between two runs.
function warehouseFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "schedule-retirement-warehouse-"));
  const env = cleanEnv();
  const git = (cwd, ...args) => {
    const done = spawnSync("git", args, { cwd, encoding: "utf8", env });
    assert.equal(done.status, 0, `git ${args.join(" ")}: ${done.stderr}`);
  };
  const remote = path.join(root, "remote.git");
  const work = path.join(root, "work");
  const warehouse = path.join(root, "retained-warehouse");
  git(root, "init", "--quiet", "--bare", "-b", "main", remote);
  git(root, "clone", "--quiet", remote, work);
  mkdirSync(path.join(work, "tools"), { recursive: true });
  writeFileSync(path.join(work, "tools", "first_class_refresh.mjs"), `
    if (!process.argv.includes("--list-due")) process.exit(2);
    console.log(JSON.stringify({ due: [], due_count: 0 }));
  `);
  // The delivery tail advances the served SBS pin before the due gate runs;
  // this checkout carries the tool and a pin it leaves unchanged.
  writeFileSync(path.join(work, "tools", "hydrate_org_entity_geo_release.mjs"), `
    if (!process.argv.includes("--advance-served-sbs-pin") || !process.argv.includes("--disposable-tree")) process.exit(2);
  `);
  mkdirSync(path.join(work, "ops", "first-class-refresh"), { recursive: true });
  writeFileSync(path.join(work, "ops", "first-class-refresh", "org-entity-geo-release-pin.json"), '{"release":"current"}\n');
  git(work, "add", "-A");
  git(work, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "Seed fixture");
  git(work, "push", "--quiet", "origin", "HEAD:main");
  mkdirSync(path.join(warehouse, "duckdb"), { recursive: true });
  writeFileSync(path.join(warehouse, "duckdb", "cityscroll.duckdb"), "");
  const run = (extra = {}) => spawnSync("bash", [DAILY, "20261216", path.join(root, "daily")], {
    cwd: work,
    encoding: "utf8",
    env: cleanEnv({
      CITYSCROLL_REPO: work,
      CITYSCROLL_WAREHOUSE_ROOT: warehouse,
      CITYSCROLL_NODE_BIN: process.execPath,
      GH_TOKEN: "fixture-credential",
      ...extra,
    }),
  });
  return { root, run };
}

test("the warehouse delivery tail retires only for a verified deployed decision", () => {
  const fixture = warehouseFixture();
  try {
    const decisions = path.join(fixture.root, "decisions");
    mkdirSync(decisions);
    const delivered = (label, done) => {
      assert.equal(done.status, 0, `${label}: ${done.stderr}`);
      assert.ok(!done.stdout.includes(RETIRED_LINE), label);
      assert.match(done.stdout, /No warehouse Git outputs are due\./, label);
    };
    for (const item of decisionCases(decisions)) {
      const done = fixture.run(decisionEnv(item));
      if (item.deactivate) {
        assert.equal(done.status, 0, `${item.name}: ${done.stderr}`);
        assert.ok(done.stdout.split("\n").includes(RETIRED_LINE), item.name);
        assert.doesNotMatch(done.stdout, /No warehouse Git outputs are due/, item.name);
        assert.match(done.stderr, /deactivation authorized/, item.name);
      } else {
        delivered(item.name, done);
        assert.match(done.stderr, item.retained, item.name);
      }
    }

    // A gate that cannot run, or that dies after answering, keeps the delivery.
    const verified = { [DECISION_ENV]: path.join(decisions, "verified.json") };
    for (const [label, answer] of [["a gate that cannot start", ""], ["a gate that dies after answering", "echo deactivate=true"]]) {
      const node = path.join(fixture.root, "node-wrapper");
      writeFileSync(node, [
        "#!/usr/bin/env bash",
        'case "$*" in',
        `  *schedule_retirement.mjs*) ${answer || ":"}; exit 3 ;;`,
        "esac",
        'exec "$REAL_NODE" "$@"',
        "",
      ].join("\n"));
      chmodSync(node, 0o755);
      delivered(label, fixture.run({ ...verified, CITYSCROLL_NODE_BIN: node, REAL_NODE: process.execPath }));
    }
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

function installed() {
  const delivery = ready();
  delivery.production.revision = "a".repeat(40);
  delete delivery.production.receiptsVerified;
  const receipts = ["pages", "worker"].map((name) =>
    JSON.parse(readFileSync(path.join(REPO, "test/fixtures/deployment-health", `cloudflare-${name}.json`))));
  return { audit: { decision: decision(), privateNote: "discard" }, delivery, receipts, manifest: shipped, asOf: NOW };
}

test("installed assembly binds nine executions, both deployment receipts and both transfers", () => {
  const input = assembleRetirement(installed());
  assert.equal(input.executions.length, 9);
  assert.doesNotMatch(JSON.stringify(input), /discard|deployment_reference/);
  for (const id of ["contracts-payments", "resident-datasets"]) {
    const member = input.owners.members.find((row) => row.id === id);
    assert.equal(member.epoch, 2);
    assert.equal(member.owner, "warehouse");
    assert.deepEqual(member.transfer.entries, ["warehouse-job"]);
  }
  const gate = (now) => evaluateWorkflowGate({
    env: { [DECISION_ENV]: "ops/first-class-refresh/retirement.v1.json" },
    now: Date.parse(now), read: () => input,
  });
  assert.equal(gate(NOW).deactivate, true);
  assert.equal(gate(UNTIL).deactivate, false);
  input.owners.members.at(-1).epoch++;
  assert.equal(gate(NOW).deactivate, false);
});

test("incomplete or contradictory installed receipts cannot produce a decision", () => {
  for (const change of [
    (x) => { x.audit.decision.resumed = false; },
    (x) => x.receipts.pop(),
    (x) => { x.delivery.production.revision = "b".repeat(40); },
    (x) => { x.delivery.production.fires = 2; },
    (x) => { x.delivery.executions[0].fixture = true; },
    (x) => { x.delivery.executions[0].authorized_until = NOW; },
    (x) => x.delivery.executions.pop(),
    (x) => x.delivery.executions.push(x.delivery.executions[0]),
    (x) => { x.delivery.cohorts[0].hook = "/private/file"; },
    (x) => { delete x.delivery.cohorts[0].dataPrPath; },
  ]) {
    const evidence = installed();
    change(evidence);
    assert.throws(() => assembleRetirement(evidence), String(change));
  }
});

test("the installed command writes only a verified handoff and admission uses both transfers", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "schedule-assembly-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { audit, delivery, receipts } = installed();
  const output = path.join(root, "retirement.v1.json");
  const env = cleanEnv();
  delete env.CI;
  delete env.GITHUB_ACTIONS;
  const run = () => {
    const args = [TOOL, "--installed", "--assemble", "--output", output];
    for (const [key, value] of Object.entries({ audit, delivery, pages: receipts[0], worker: receipts[1] })) {
      const file = path.join(root, key + ".json");
      writeFileSync(file, JSON.stringify(value));
      args.push("--" + key, file);
    }
    return spawnSync(process.execPath, args, { env, encoding: "utf8" });
  };
  audit.decision.resumed = false;
  assert.equal(run().status, 1);
  assert.equal(existsSync(output), false);
  audit.decision.resumed = true;
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(run().status, 1);
  for (const entry of ["legacy-hook", "hosted-all-tier", "warehouse-job"]) {
    const done = spawnSync(process.execPath, [
      path.join(REPO, "tools/refresh_owner_epoch.mjs"), "--entry", entry,
      "--groups", "contracts-payments,resident-datasets",
    ], { env: { ...env, [DECISION_ENV]: output }, encoding: "utf8" });
    assert.equal(done.status, entry === "warehouse-job" ? 0 : 3, done.stderr);
    assert.match(done.stdout, entry === "warehouse-job" ? /admitted=2/ : /refused=2/);
  }
});
