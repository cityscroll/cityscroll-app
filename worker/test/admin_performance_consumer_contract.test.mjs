import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  ADMIN_PERFORMANCE_SCHEMA,
  ADMIN_PERFORMANCE_STATES,
  parseAdminPerformanceRequest,
} from "../src/admin_performance.mjs";
import {
  OPS_CONTRACT_VERSION,
  buildOpsContract,
} from "../src/lib/ops_contract.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const readJson = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));
const REFERENCE_RESPONSE_PATH = "worker/test/fixtures/admin_performance_available.v1.json";
const EDGE_STATES_PATH = "worker/test/fixtures/admin_performance_states.v1.json";
const PHASE_METRIC_IDS = [
  "ttfb_ms",
  "response_to_first_render_ms",
  "first_render_to_main_ms",
  "main_to_useful_ms",
  "interaction_feedback_ms",
  "feedback_to_settled_ms",
  "interaction_settled_ms",
];
const response = readJson(REFERENCE_RESPONSE_PATH);
const stateMatrix = readJson(EDGE_STATES_PATH);

function parsedQuery(query) {
  return parseAdminPerformanceRequest(new Request(`https://worker.invalid/admin/performance${query}`));
}

function assertMissingPercentilesNeverBecomeZero(value, label = "response") {
  if (!value || typeof value !== "object") return;
  if (value.status && !["available", "flowing"].includes(value.status)) {
    assert.equal(Object.hasOwn(value, "percentiles"), false, `${label} has percentiles for ${value.status}`);
    for (const field of ["p50", "p75", "p95"]) {
      assert.equal(Object.hasOwn(value, field), false, `${label}.${field} must be absent, not zero`);
    }
  }
  for (const [key, nested] of Object.entries(value)) {
    assertMissingPercentilesNeverBecomeZero(nested, `${label}.${key}`);
  }
}

test("performance response fixtures match the Worker contract schema", () => {
  for (const path of [
    REFERENCE_RESPONSE_PATH,
    EDGE_STATES_PATH,
    "worker/src/lib/ops_contract.mjs",
  ]) {
    assert.equal(existsSync(join(ROOT, path)), true, `missing contract path: ${path}`);
  }
  assert.equal(response.schema, ADMIN_PERFORMANCE_SCHEMA);
  assert.equal(stateMatrix.response_schema, ADMIN_PERFORMANCE_SCHEMA);
});

test("ops-contract discovery advertises the performance contract without legacy cross-repo handoff files", () => {
  const generated = buildOpsContract({ generated_at: "2026-08-01T00:00:00.000Z" });
  assert.equal(OPS_CONTRACT_VERSION, "1.22.0");
  assert.equal(generated.performance.contract, ADMIN_PERFORMANCE_SCHEMA);
  assert.equal(generated.performance.version, "1.0.0");
  assert.equal(generated.performance.endpoint, "/admin/performance");
  assert.equal(generated.performance.cache_control, "private, no-store");
  assert.equal(Object.hasOwn(generated.performance, "consumer_handoff"), false);
});

test("the reference response supports overview and surface-detail projections", () => {
  assert.deepEqual(parsedQuery("?window=7d"), {
    window: "7d",
    filters: {},
    group_by: ["metric_id", "surface_id", "component_id"],
  });
  assert.deepEqual(parsedQuery("?window=7d&surface=home"), {
    window: "7d",
    filters: { surface_id: "home" },
    group_by: ["metric_id", "component_id"],
  });

  assert.ok(response.catalog.metrics.length > 0);
  assert.ok(response.catalog.surfaces.some(({ surface_id }) => surface_id === "home"));
  assert.ok(response.series.some((row) => row.current.status === "available"));
  assert.ok(response.series.some((row) => row.current.status === "insufficient_sample"));
  assert.ok(response.series.some((row) => row.comparison.status === "available"));
  assert.ok(response.series.some((row) => row.trend.some(({ status }) => status === "no_data")));
});

test("phase decomposition is catalog-driven and missing phases are not invented", () => {
  const metricIds = new Set(response.catalog.metrics.map(({ metric_id }) => metric_id));
  for (const metricId of PHASE_METRIC_IDS) {
    assert.equal(metricIds.has(metricId), true, `phase metric is not registered: ${metricId}`);
  }
  assertMissingPercentilesNeverBecomeZero(response);
});

test("architecture coverage and telemetry health come from the response, not copied registries", () => {
  assert.match(response.catalog.registry_hash, /^[a-f0-9]{64}$/);
  for (const entry of [...response.catalog.surfaces, ...response.catalog.components]) {
    assert.equal(typeof entry.architecture_container_ref, "string", `${entry.surface_id || entry.component_id} has no architecture owner`);
  }
  assert.equal(response.coverage.registered.surface_count, response.catalog.surfaces.length);
  assert.equal(response.coverage.registered.component_count, response.catalog.components.length);
  assert.equal(response.coverage.unclassified_observations.status, "unclassified");
  assert.equal(typeof response.freshness.status, "string");
  assert.equal(typeof response.data_health.status, "string");
  assert.equal(typeof response.sampling.method, "string");
  assert.equal(typeof response.retention.retention_days, "number");
});

test("consumer edge states stay explicit and every missing value is absent, never zero", () => {
  const expectedStates = new Set([
    "available",
    "partial",
    "insufficient_sample",
    "no_data",
    "uninstrumented",
    "unclassified",
    "unavailable",
  ]);
  assert.deepEqual(new Set(ADMIN_PERFORMANCE_STATES), expectedStates);
  const matrixStates = new Set(stateMatrix.cases.flatMap((entry) => [
    entry.expected_status,
    entry.expected_coverage_status,
  ]).filter(Boolean));
  assert.deepEqual(matrixStates, expectedStates);

  for (const fixtureCase of stateMatrix.cases.filter(({ percentiles_present }) => percentiles_present === false)) {
    assert.equal(fixtureCase.p50, undefined, fixtureCase.name);
    assert.equal(fixtureCase.p75, undefined, fixtureCase.name);
    assert.equal(fixtureCase.p95, undefined, fixtureCase.name);
    if (fixtureCase.expected_status !== "partial") {
      assert.equal(fixtureCase.missing_value_rule, "omit_percentiles_never_zero", fixtureCase.name);
    }
  }
});
