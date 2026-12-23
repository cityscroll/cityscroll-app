import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

import {
  buildBaseline,
  buildCandidates,
  buildDriftOverlay,
  PERFORMANCE_DRIFT_SCHEMA,
} from "../tools/lib/performance_drift.mjs";
import {
  evaluateDriftCoverage,
  PERFORMANCE_DRIFT_EXPECTED_COVERAGE,
} from "../tools/performance_metric_catalog.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));

function snapshotFor({ p75 = 2000, p95 = 4000, sampled = 40 } = {}) {
  return {
    schema: "cityscroll.performance.query_result.v1",
    status: "available",
    sample_floor: 30,
    query: { window: "7d", filters: {}, group_by: ["metric_id", "surface_id"] },
    retention: {
      current: {
        status: "complete",
        requested_start: "2026-08-18T00:00:00.000Z",
        requested_end: "2026-08-25T00:00:00.000Z",
      },
    },
    series: [{
      dimensions: { metric_id: "content_ready_ms", surface_id: "home" },
      current: {
        status: "available",
        sampled_count: sampled,
        estimated_count: sampled,
        percentiles: { p50: 1500, p75, p95 },
      },
      latest_observation_at: "2026-08-24T23:59:00.000Z",
    }],
    sampling: { method: "fixture" },
    data_health: { status: "available" },
  };
}

test("full SLO catches a p95-only breach and emits a proposed candidate without enforcement", () => {
  const overlay = buildDriftOverlay(snapshotFor({ p75: 2200, p95: 6000 }), {
    now: new Date("2026-08-25T00:00:00.000Z"),
    sourceRun: "test-run",
  });
  const home = overlay.surfaces.find((surface) => surface.surface_id === "home");
  const metric = home.metrics.content_ready_ms;
  assert.equal(overlay.schema, PERFORMANCE_DRIFT_SCHEMA);
  assert.equal(metric.data_status, "flowing");
  assert.equal(metric.slo_state, "needs-work");
  assert.deepEqual(metric.slo_reasons, ["p95-over-good"]);
  assert.ok(buildCandidates(overlay).some((candidate) => candidate.id.endsWith("-slo-breach")));
  assert.equal(overlay.enforcement.ci_gate, false);
  assert.equal(overlay.enforcement.auto_merge, false);
  assert.equal(overlay.enforcement.ownership_changes, false);
  assert.equal(overlay.coverage.schema, "cityscroll.performance.coverage_contract.v1");
  assert.equal(overlay.coverage.read_status, "not_read");
  assert.equal(overlay.coverage.readiness.cells.length, 23);
  assert.equal(overlay.coverage.devices.cells.length, 48);
  assert.equal(overlay.coverage.phases.cells.length, 36);
  assert.equal(overlay.coverage.readiness.cells.find((cell) => cell.surface_id === "near-you" && cell.metric_id === "content_ready_ms").state, "no_data");
});

test("sample floor and missing rows remain explicit and never become zero", () => {
  const overlay = buildDriftOverlay({
    ...snapshotFor({ sampled: 29 }),
    series: [{
      dimensions: { metric_id: "content_ready_ms", surface_id: "home" },
      current: { status: "insufficient_sample", sampled_count: 29 },
      latest_observation_at: null,
    }],
  }, { now: new Date("2026-08-25T00:00:00.000Z") });
  const home = overlay.surfaces.find((surface) => surface.surface_id === "home");
  assert.equal(home.metrics.content_ready_ms.data_status, "insufficient_sample");
  assert.equal(Object.hasOwn(home.metrics.content_ready_ms, "p75_ms"), false);
  assert.equal(Object.hasOwn(home.metrics.content_ready_ms, "p95_ms"), false);
  assert.equal(home.metrics.component_ready_ms.data_status, "no_data");
  assert.equal(overlay.surfaces.find((surface) => surface.surface_id === "now").data_status, "uninstrumented");
});

test("a partial window with no disclosed elapsed fraction cannot surface a percentile even when retained rows clear the full floor", () => {
  const snapshot = snapshotFor({ sampled: 40 });
  snapshot.retention.current.status = "partial";
  const overlay = buildDriftOverlay(snapshot, { now: new Date("2026-08-25T00:00:00.000Z") });
  const metric = overlay.surfaces.find((surface) => surface.surface_id === "home").metrics.content_ready_ms;
  assert.equal(metric.data_status, "insufficient_sample");
  assert.equal(metric.slo_state, "needs-data");
  assert.equal(Object.hasOwn(metric, "p75_ms"), false);
  assert.equal(buildCandidates(overlay).length, 0);
});

test("a retained group that clears its elapsed-window floor stays flowing in a partial window", () => {
  const snapshot = snapshotFor({ sampled: 25 });
  snapshot.retention.current.status = "partial";
  snapshot.retention.current.window_fraction = 0.75;
  const overlay = buildDriftOverlay(snapshot, { now: new Date("2026-08-25T00:00:00.000Z") });
  const metric = overlay.surfaces.find((surface) => surface.surface_id === "home").metrics.content_ready_ms;
  assert.equal(metric.data_status, "flowing");
  assert.equal(metric.window_fraction, 0.75);
  assert.equal(metric.retained_count, 25);
  assert.equal(metric.p75_ms, 2000);
  assert.notEqual(metric.slo_state, "needs-data");
});

test("a genuinely under-sampled group still reports insufficient_sample in a partial window", () => {
  const snapshot = snapshotFor({ sampled: 10 });
  snapshot.retention.current.status = "partial";
  snapshot.retention.current.window_fraction = 0.75;
  const overlay = buildDriftOverlay(snapshot, { now: new Date("2026-08-25T00:00:00.000Z") });
  const metric = overlay.surfaces.find((surface) => surface.surface_id === "home").metrics.content_ready_ms;
  assert.equal(metric.data_status, "insufficient_sample");
  assert.equal(metric.window_fraction, 0.75);
  assert.equal(metric.retained_count, 10);
  assert.equal(Object.hasOwn(metric, "p75_ms"), false);
});

test("stored baseline produces a stable regression candidate", () => {
  const first = buildDriftOverlay(snapshotFor({ p75: 2000, p95: 4000 }), {
    now: new Date("2026-08-24T00:00:00.000Z"),
  });
  const baseline = buildBaseline(first);
  const second = buildDriftOverlay(snapshotFor({ p75: 2500, p95: 5000 }), {
    baseline,
    now: new Date("2026-08-25T00:00:00.000Z"),
    sourceRun: "test-run-2",
  });
  const metric = second.surfaces.find((surface) => surface.surface_id === "home").metrics.content_ready_ms;
  assert.equal(metric.drift.status, "compared");
  assert.ok(metric.drift.triggers.includes("p75-20-percent"));
  assert.ok(metric.drift.triggers.includes("p95-20-percent"));
  const candidates = buildCandidates(second);
  assert.ok(candidates.some((candidate) => candidate.id.includes("regression-p75-20-percent")));
  assert.ok(candidates.every((candidate) => candidate.status === "proposed"));
});

test("an unavailable read creates honest overlay evidence and no enforcement failure", () => {
  const overlay = buildDriftOverlay({ status: "unavailable", unavailable_reason: "sql-503" }, {
    now: new Date("2026-08-25T00:00:00.000Z"),
  });
  const home = overlay.surfaces.find((surface) => surface.surface_id === "home");
  assert.equal(home.metrics.content_ready_ms.data_status, "unavailable");
  assert.equal(buildCandidates(overlay).length, 0);
  assert.equal(overlay.enforcement.ci_gate, false);
});

test("lab evidence is separate and cannot emit field candidates", () => {
  const lab = snapshotFor({ p75: 6000, p95: 12000 });
  lab.query.filters.traffic_class = "lab";
  const overlay = buildDriftOverlay(snapshotFor({ p75: 2000, p95: 4000 }), {
    labSnapshot: lab,
    now: new Date("2026-08-25T00:00:00.000Z"),
    sourceRun: "generate-read-test",
    generation: { mode: "generate", traffic_class: "lab", verdict: "GENERATED" },
  });
  assert.equal(overlay.field.traffic_class, "production");
  assert.equal(overlay.surfaces.find((surface) => surface.surface_id === "home")
    .metrics.content_ready_ms.traffic_class, "production");
  assert.equal(overlay.lab.traffic_class, "lab");
  assert.equal(overlay.lab.measurement_origin, "controlled");
  assert.equal(overlay.lab.surfaces.find((surface) => surface.surface_id === "home")
    .metrics.content_ready_ms.slo_state, "fail");
  assert.equal(buildCandidates(overlay).length, 0);
});

test("the scheduled probe group is reported beside the resident group, never inside it", () => {
  // The probe visits a fixed page list under a fixed device and network profile,
  // so its distribution answers an engineering question about the deployed
  // surface. It is not resident experience and cannot open a resident candidate.
  const synthetic = snapshotFor({ p75: 6000, p95: 12000 });
  synthetic.query.filters.traffic_class = "synthetic";
  const overlay = buildDriftOverlay(snapshotFor({ p75: 2000, p95: 4000 }), {
    syntheticSnapshot: synthetic,
    now: new Date("2026-08-25T00:00:00.000Z"),
  });

  assert.equal(overlay.field.measurement_group, "resident");
  assert.equal(overlay.field.label, "resident");
  assert.equal(overlay.field.combined_with_synthetic, false);
  assert.equal(overlay.synthetic.measurement_group, "synthetic");
  assert.equal(overlay.synthetic.label, "synthetic");
  assert.equal(overlay.synthetic.traffic_class, "synthetic");
  assert.equal(overlay.synthetic.measurement_origin, "scheduled-probe");
  assert.equal(overlay.synthetic.combined_with_field, false);
  assert.equal(overlay.synthetic.sample_floor, 30);

  // Every metric row inside each section names the class it was read under, and
  // a failing synthetic row leaves the resident section and its candidates alone.
  const residentHome = overlay.surfaces.find((surface) => surface.surface_id === "home");
  const syntheticHome = overlay.synthetic.surfaces.find((surface) => surface.surface_id === "home");
  assert.equal(residentHome.metrics.content_ready_ms.traffic_class, "production");
  assert.equal(residentHome.metrics.content_ready_ms.slo_state, "good");
  assert.equal(syntheticHome.metrics.content_ready_ms.traffic_class, "synthetic");
  assert.equal(syntheticHome.metrics.content_ready_ms.slo_state, "fail");
  assert.equal(buildCandidates(overlay).length, 0);
});

// Reduced copies of two overlays the daily job really published: sampled counts
// and latest-sample times per instrumented surface, as [content, component]
// pairs, plus what the generation step recorded. Everything else is dropped.
const RECORDED_RUNS = {
  "2026-11-27": {
    generated_at: "2026-11-27T19:10:10.630Z",
    window: { start: "2026-11-20T19:10:10.000Z", end: "2026-11-27T19:10:10.000Z", status: "complete", fraction: 1 },
    generation: { verdict: "GENERATED", uploads: 100 },
    resident: {
      agency: [[null, null], [null, null]],
      "browse-contracts": [[265, "2026-11-27T18:47:13.000Z"], [265, "2026-11-27T18:47:13.000Z"]],
      following: [[57, "2026-11-26T13:38:14.000Z"], [51, "2026-11-26T13:38:14.000Z"]],
      home: [[6, "2026-11-27T07:58:18.000Z"], [6, "2026-11-27T07:58:18.000Z"]],
      "near-you": [[2251, "2026-11-27T18:44:58.000Z"], [4101, "2026-11-27T18:44:58.000Z"]],
      notice: [[144, "2026-11-27T18:47:21.000Z"], [145, "2026-11-27T18:47:21.000Z"]],
    },
    lab: {
      agency: [[null, null], [null, null]],
      "browse-contracts": [[64, "2026-11-27T19:09:04.000Z"], [64, "2026-11-27T19:09:04.000Z"]],
      following: [[68, "2026-11-27T19:09:21.000Z"], [63, "2026-11-27T19:09:21.000Z"]],
      home: [[null, null], [null, null]],
      "near-you": [[67, "2026-11-27T19:08:57.000Z"], [134, "2026-11-27T19:08:57.000Z"]],
      notice: [[68, "2026-11-27T19:09:27.000Z"], [67, "2026-11-27T19:09:27.000Z"]],
    },
  },
  "2026-12-22": {
    generated_at: "2026-12-22T17:04:44.743Z",
    window: { start: "2026-12-15T17:04:44.000Z", end: "2026-12-22T17:04:44.000Z", status: "complete", fraction: 1 },
    generation: null,
    resident: {
      agency: [[null, null], [null, null]],
      "browse-contracts": [[null, null], [null, null]],
      following: [[55, "2026-12-22T08:31:01.000Z"], [51, "2026-12-22T08:31:01.000Z"]],
      home: [[null, null], [null, null]],
      "near-you": [[704, "2026-12-22T15:59:25.000Z"], [1201, "2026-12-22T15:59:25.000Z"]],
      notice: [[null, null], [null, null]],
    },
    lab: {
      agency: [[null, null], [null, null]],
      "browse-contracts": [[null, null], [null, null]],
      following: [[62, "2026-12-22T17:03:37.000Z"], [62, "2026-12-22T17:03:37.000Z"]],
      home: [[null, null], [null, null]],
      "near-you": [[62, "2026-12-22T17:03:32.000Z"], [125, "2026-12-22T17:03:59.000Z"]],
      notice: [[null, null], [null, null]],
    },
  },
};

function recordedSurfaces(table) {
  return Object.entries(table).map(([surfaceId, pairs]) => ({
    surface_id: surfaceId,
    lifecycle_state: "instrumented",
    metrics: Object.fromEntries(["content_ready_ms", "component_ready_ms"].map((metricId, index) => {
      const [sampled, latest] = pairs[index];
      return [metricId, {
        surface_id: surfaceId,
        metric_id: metricId,
        data_status: sampled == null ? "no_data" : sampled >= 30 ? "flowing" : "insufficient_sample",
        sampled_count: sampled,
        latest_observation_at: latest,
      }];
    })),
  }));
}

function recordedOverlay(day) {
  const run = RECORDED_RUNS[day];
  return {
    schema: PERFORMANCE_DRIFT_SCHEMA,
    generated_at: run.generated_at,
    query_status: "available",
    window: run.window,
    surfaces: recordedSurfaces(run.resident),
    lab: { query_status: "available", window: run.window, surfaces: recordedSurfaces(run.lab) },
    generation: run.generation && {
      mode: "generate",
      verdict: run.generation.verdict,
      beacons: Array.from({ length: run.generation.uploads }, () => ({ method: "POST" })),
    },
  };
}

test("the expected coverage is a committed list of surfaces and metrics", () => {
  assert.equal(PERFORMANCE_DRIFT_EXPECTED_COVERAGE.max_silent_days, 3);
  assert.deepEqual(PERFORMANCE_DRIFT_EXPECTED_COVERAGE.groups, ["resident", "lab"]);
  assert.deepEqual(
    PERFORMANCE_DRIFT_EXPECTED_COVERAGE.surfaces.map((surface) => surface.surface_id),
    ["browse-contracts", "following", "near-you", "notice"],
  );
  for (const surface of PERFORMANCE_DRIFT_EXPECTED_COVERAGE.surfaces) {
    assert.deepEqual(surface.metric_ids, ["content_ready_ms", "component_ready_ms"]);
  }
});

test("the 2026-11-27 run covers every expected metric and passes", () => {
  const gate = evaluateDriftCoverage(recordedOverlay("2026-11-27"));
  assert.equal(gate.status, "pass");
  assert.equal(gate.reporting_metric_count, 16);
  assert.equal(gate.expected_metric_count, 16);
  assert.deepEqual(gate.failures, []);
  assert.equal(gate.generation.state, "produced");
});

test("the 2026-12-22 run fails and names browse-contracts and notice", () => {
  const gate = evaluateDriftCoverage(recordedOverlay("2026-12-22"));
  assert.equal(gate.status, "fail");
  assert.deepEqual(gate.silent_surfaces, ["browse-contracts", "notice"]);
  assert.equal(gate.reporting_metric_count, 8);
  assert.equal(gate.failures.length, 3);
  assert.match(gate.failures[0], /^browse-contracts has reported no samples for more than 3 days/);
  assert.match(gate.failures[1], /^notice has reported no samples for more than 3 days/);
  assert.match(gate.failures[2], /^sample generation produced nothing/);
  // Surfaces that still report are never named.
  assert.doesNotMatch(gate.failures.join("\n"), /near-you|following/);
});

test("replaying the recorded inputs through the CLI fails 2026-12-22 and passes 2026-11-27", async () => {
  await withTempDir("performance-drift-replay", async (dir) => {
    const replay = (day) => {
      const input = join(dir, `${day}.json`);
      writeFileSync(input, JSON.stringify(recordedOverlay(day)));
      return spawnSync(process.execPath, ["tools/read_rum_drift.mjs", "--replay", input], {
        cwd: join(TEST_DIR, ".."),
        encoding: "utf8",
      });
    };
    const passing = replay("2026-11-27");
    assert.equal(passing.status, 0, passing.stderr);
    assert.equal(passing.stderr, "");

    const failing = replay("2026-12-22");
    assert.equal(failing.status, 1);
    assert.match(failing.stderr, /performance coverage: browse-contracts has reported no samples/);
    assert.match(failing.stderr, /performance coverage: notice has reported no samples/);
    assert.match(failing.stderr, /performance coverage: sample generation produced nothing/);

    const unreadable = spawnSync(process.execPath, ["tools/read_rum_drift.mjs", "--replay", join(dir, "absent.json")], {
      cwd: join(TEST_DIR, ".."),
      encoding: "utf8",
    });
    assert.equal(unreadable.status, 1);
  });
});

test("a metric is silent only after three full days without a sample", () => {
  const overlay = recordedOverlay("2026-11-27");
  const at = (iso) => evaluateDriftCoverage(overlay, { now: new Date(iso) });
  // following last reported from residents at 2026-11-26T13:38:14Z.
  assert.equal(at("2026-11-29T13:38:14.000Z").status, "pass");
  assert.equal(at("2026-11-29T13:38:15.000Z").status, "fail");
  const breached = at("2026-11-29T19:10:10.000Z");
  assert.deepEqual(breached.silent_surfaces, ["following"]);
  assert.match(breached.failures[0], /following .*resident, last sample 2026-11-26T13:38:14\.000Z/);
});

test("generation that produced nothing fails on its own, and a failed read is not silence", () => {
  const empty = recordedOverlay("2026-11-27");
  empty.generation = { mode: "generate", verdict: "UNAVAILABLE", beacons: [] };
  const gate = evaluateDriftCoverage(empty);
  assert.equal(gate.status, "fail");
  assert.deepEqual(gate.silent_surfaces, []);
  assert.deepEqual(gate.failures, ["sample generation produced nothing (verdict UNAVAILABLE, 0 uploads)"]);

  const unread = recordedOverlay("2026-12-22");
  unread.query_status = "unavailable";
  unread.lab.query_status = "unavailable";
  const unreadGate = evaluateDriftCoverage(unread, { requireGeneration: false });
  assert.equal(unreadGate.status, "pass");
  assert.equal(unreadGate.unread_metric_count, 16);

  // A window shorter than the allowance cannot prove three days of silence.
  const short = recordedOverlay("2026-12-22");
  short.window = { start: "2026-12-20T17:04:44.000Z", end: "2026-12-22T17:04:44.000Z" };
  short.lab.window = short.window;
  assert.deepEqual(evaluateDriftCoverage(short, { requireGeneration: false }).silent_surfaces, []);
});

test("the live CLI stays successful on an unavailable read and the workflow is once daily", async () => {
  await withTempDir("performance-drift", async (out) => {
    const env = { ...process.env };
    for (const key of ["ANALYTICS_ACCOUNT_ID", "ANALYTICS_READ_TOKEN"]) delete env[key];
    const result = spawnSync(process.execPath, [
      "tools/read_rum_drift.mjs",
      "--out",
      out,
      "--now",
      "2026-08-25T00:00:00.000Z",
    ], { cwd: join(TEST_DIR, ".."), env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const overlay = JSON.parse(readFileSync(join(out, "rum-status.json"), "utf8"));
    assert.equal(overlay.query_status, "unavailable");
    assert.equal(overlay.enforcement.ci_gate, false);
    // A failed read is reported as unread, never as a page that went quiet.
    const gate = JSON.parse(readFileSync(join(out, "coverage-gate.json"), "utf8"));
    assert.equal(gate.status, "pass");
    assert.equal(gate.unread_metric_count, gate.expected_metric_count);
    assert.equal(gate.generation.state, "not_required");

    const workflow = readFileSync(join(TEST_DIR, "../.github/workflows/performance-drift-daily.yml"), "utf8");
    assert.match(workflow, /cron: "31 9 \* \* \*"/);
    assert.doesNotMatch(workflow, /cron: "\d+  \* \* \* \*"/);
    assert.doesNotMatch(workflow, /exit 1/);
    assert.match(workflow, /Generate controlled RUM observations[\s\S]*CROL_RUM_E2E_GENERATE: "1"[\s\S]*python3 test\/functional\/rum_performance_e2e\.py[\s\S]*Read field and lab RUM/);
    assert.match(workflow, /--generation artifacts\/performance-drift\/rum-generation\/chain\.json/);
    // A failed step must turn the run red, and the evidence must still be
    // read, stored and uploaded afterwards.
    assert.doesNotMatch(workflow, /continue-on-error/);
    // Generation must fit this check's 2500-request allowance (about 650 a pass).
    assert.match(workflow, /CROL_RUM_E2E_REPEATS: "3"/);
    assert.equal(workflow.match(/if: \$\{\{ !cancelled\(\) \}\}/g)?.length, 3);
    assert.match(workflow, /\|\| coverage_status=\$\?[\s\S]*exit "\$\{coverage_status\}"/);
  });
});
