import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const PERFORMANCE_CATALOG_PATH = resolve(
  ROOT,
  "architecture/performance-observability.v1.json",
);
export const PERFORMANCE_CATALOG_SCHEMA_PATH = resolve(
  ROOT,
  "architecture/performance-observability.v1.schema.json",
);

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const STABLE_ID = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const NON_MEASUREMENT_STATES = new Set([
  "missing",
  "unsupported",
  "background",
  "no_interaction",
]);
const UNITS = new Set(["ms", "score"]);
const FORBIDDEN_POLICY_KEYS = /(?:^|_)(?:threshold|budget|ceiling|slo|objective)(?:_|$)/i;

function fail(message) {
  throw new TypeError(`invalid performance metric catalog: ${message}`);
}

function exactKeys(value, expected, context) {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    fail(`${context} keys must be exactly ${wanted.join(", ")}`);
  }
}

function assertArray(value, context, { allowEmpty = false } = {}) {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    fail(`${context} must be ${allowEmpty ? "an array" : "a non-empty array"}`);
  }
}

function assertUniqueStrings(value, context, { allowEmpty = false } = {}) {
  assertArray(value, context, { allowEmpty });
  if (value.some((item) => typeof item !== "string" || item.length === 0)) {
    fail(`${context} must contain non-empty strings`);
  }
  if (new Set(value).size !== value.length) fail(`${context} must be unique`);
}

function rejectPolicyKeys(value, context = "catalog") {
  if (Array.isArray(value)) {
    value.forEach((item, index) => rejectPolicyKeys(item, `${context}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_POLICY_KEYS.test(key)) fail(`${context}.${key} is an enforcement-policy key`);
    rejectPolicyKeys(child, `${context}.${key}`);
  }
}

export function loadPerformanceMetricCatalog(path = PERFORMANCE_CATALOG_PATH) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function validatePerformanceMetricCatalog(catalog) {
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) fail("root must be an object");
  exactKeys(
    catalog,
    [
      "$schema",
      "schema",
      "catalog_version",
      "registry_version",
      "manifest_version",
      "collector_contract",
      "description",
      "observation_contract",
      "metrics",
      "phase_decompositions",
      "delivery_classes",
      "lifecycle_states",
      "projection_policy",
      "semantic_readiness_contracts",
      "surfaces",
      "components",
    ],
    "root",
  );
  if (catalog.$schema !== "./performance-observability.v1.schema.json") fail("unexpected $schema");
  if (catalog.schema !== "cityscroll.performance_observability.v1") fail("unexpected schema id");
  if (!SEMVER.test(catalog.catalog_version)) fail("catalog_version must be semantic versioning");
  rejectPolicyKeys(catalog);

  const collectorContract = catalog.collector_contract;
  exactKeys(
    collectorContract,
    [
      "collector_version",
      "library_name",
      "library_version",
      "library_build",
      "field_metric_ids",
      "device_classes",
      "navigation_types",
      "production_enabled",
    ],
    "collector_contract",
  );
  if (collectorContract.collector_version !== "rum-browser-v1") fail("unexpected collector version");
  if (collectorContract.library_name !== "web-vitals" || collectorContract.library_build !== "standard") {
    fail("collector must use the standard web-vitals build");
  }
  if (!SEMVER.test(collectorContract.library_version)) fail("collector library_version must be semantic versioning");
  if (typeof collectorContract.production_enabled !== "boolean") {
    fail("collector production_enabled must be an explicit boolean");
  }
  assertUniqueStrings(collectorContract.field_metric_ids, "collector field_metric_ids");
  assertUniqueStrings(collectorContract.device_classes, "collector device_classes");
  assertUniqueStrings(collectorContract.navigation_types, "collector navigation_types");

  const observationContract = catalog.observation_contract;
  exactKeys(
    observationContract,
    ["schema", "measured_state", "non_measurement_states", "zero_rule"],
    "observation_contract",
  );
  if (observationContract.schema !== "cityscroll.performance_observation.v1") {
    fail("unexpected observation schema id");
  }
  if (observationContract.measured_state !== "measured") fail("measured state must be explicit");
  assertUniqueStrings(observationContract.non_measurement_states, "non_measurement_states");
  if (
    observationContract.non_measurement_states.length !== NON_MEASUREMENT_STATES.size ||
    observationContract.non_measurement_states.some((state) => !NON_MEASUREMENT_STATES.has(state))
  ) {
    fail("non-measurement states must preserve missing, unsupported, background, and no_interaction");
  }
  if (!observationContract.zero_rule.includes("state=measured") || !observationContract.zero_rule.includes("forbids value")) {
    fail("zero_rule must distinguish measured zero from non-measurement states");
  }

  assertArray(catalog.metrics, "metrics");
  const metricIds = new Set();
  for (const metric of catalog.metrics) {
    exactKeys(
      metric,
      ["id", "version", "unit", "raw", "derived", "description", "numeric_domain", "lifecycle", "derived_from", "synthetic_mapping"],
      `metric ${metric?.id ?? "<unknown>"}`,
    );
    if (!STABLE_ID.test(metric.id)) fail(`metric id ${metric.id} is not stable`);
    if (metricIds.has(metric.id)) fail(`duplicate metric id ${metric.id}`);
    metricIds.add(metric.id);
    if (!SEMVER.test(metric.version)) fail(`${metric.id}.version must be semantic versioning`);
    if (!UNITS.has(metric.unit)) fail(`${metric.id}.unit is unsupported`);
    if (typeof metric.raw !== "boolean" || typeof metric.derived !== "boolean" || metric.raw === metric.derived) {
      fail(`${metric.id} must be exactly one of raw or derived`);
    }
    if (typeof metric.description !== "string" || metric.description.length === 0) {
      fail(`${metric.id}.description must be non-empty`);
    }
    exactKeys(metric.numeric_domain, ["finite", "minimum", "measured_zero_valid"], `${metric.id}.numeric_domain`);
    if (
      metric.numeric_domain.finite !== true ||
      metric.numeric_domain.minimum !== 0 ||
      metric.numeric_domain.measured_zero_valid !== true
    ) {
      fail(`${metric.id}.numeric_domain must admit only finite nonnegative measurements and preserve measured zero`);
    }

    const lifecycle = metric.lifecycle;
    exactKeys(
      lifecycle,
      ["scope", "start_landmark", "end_landmark", "finalize_condition", "valid_when", "non_measurement_states"],
      `${metric.id}.lifecycle`,
    );
    if (!["page", "component", "interaction"].includes(lifecycle.scope)) fail(`${metric.id}.lifecycle.scope is unsupported`);
    if (!STABLE_ID.test(lifecycle.start_landmark) || !STABLE_ID.test(lifecycle.end_landmark)) {
      fail(`${metric.id}.lifecycle landmarks must be stable ids`);
    }
    if (typeof lifecycle.finalize_condition !== "string" || lifecycle.finalize_condition.length === 0) {
      fail(`${metric.id}.lifecycle.finalize_condition must be non-empty`);
    }
    assertUniqueStrings(lifecycle.valid_when, `${metric.id}.lifecycle.valid_when`);
    assertUniqueStrings(lifecycle.non_measurement_states, `${metric.id}.lifecycle.non_measurement_states`);
    if (lifecycle.non_measurement_states.some((state) => !NON_MEASUREMENT_STATES.has(state))) {
      fail(`${metric.id}.lifecycle contains an unknown non-measurement state`);
    }

    assertUniqueStrings(metric.derived_from, `${metric.id}.derived_from`, { allowEmpty: true });
    if (metric.raw && metric.derived_from.length > 0) fail(`${metric.id} is raw but declares derived inputs`);

    const mapping = metric.synthetic_mapping;
    exactKeys(mapping, ["status", "names", "incompatible_names", "reason"], `${metric.id}.synthetic_mapping`);
    if (!["exact", "conditional", "scoped", "none"].includes(mapping.status)) {
      fail(`${metric.id}.synthetic_mapping.status is unsupported`);
    }
    assertArray(mapping.names, `${metric.id}.synthetic_mapping.names`, { allowEmpty: true });
    if ((mapping.status === "none") !== (mapping.names.length === 0)) {
      fail(`${metric.id}.synthetic_mapping none status must have no compatible names and vice versa`);
    }
    const compatibleNames = new Set();
    for (const mapped of mapping.names) {
      exactKeys(mapped, ["name", "fixture_scope", "compatibility_condition"], `${metric.id}.synthetic_mapping name`);
      if (typeof mapped.name !== "string" || mapped.name.length === 0 || compatibleNames.has(mapped.name)) {
        fail(`${metric.id}.synthetic_mapping names must be non-empty and unique`);
      }
      compatibleNames.add(mapped.name);
      assertUniqueStrings(mapped.fixture_scope, `${metric.id}.${mapped.name}.fixture_scope`);
      if (typeof mapped.compatibility_condition !== "string" || mapped.compatibility_condition.length === 0) {
        fail(`${metric.id}.${mapped.name}.compatibility_condition must be non-empty`);
      }
    }
    assertUniqueStrings(mapping.incompatible_names, `${metric.id}.synthetic_mapping.incompatible_names`, { allowEmpty: true });
    if (mapping.incompatible_names.some((name) => compatibleNames.has(name))) {
      fail(`${metric.id} maps the same synthetic name as compatible and incompatible`);
    }
    if (typeof mapping.reason !== "string" || mapping.reason.length === 0) {
      fail(`${metric.id}.synthetic_mapping.reason must be non-empty`);
    }
  }

  for (const metric of catalog.metrics) {
    for (const input of metric.derived_from) {
      if (!metricIds.has(input)) fail(`${metric.id}.derived_from references unknown metric ${input}`);
    }
  }

  assertArray(catalog.phase_decompositions, "phase_decompositions");
  const phaseIds = new Set();
  for (const phase of catalog.phase_decompositions) {
    exactKeys(
      phase,
      ["phase_id", "metric_id", "start_landmark", "end_landmark", "operation", "derive_in", "preconditions", "invalid_result", "negative_result"],
      `phase ${phase?.phase_id ?? "<unknown>"}`,
    );
    if (!STABLE_ID.test(phase.phase_id) || phaseIds.has(phase.phase_id)) fail(`phase id ${phase.phase_id} is invalid or duplicated`);
    phaseIds.add(phase.phase_id);
    if (!metricIds.has(phase.metric_id)) fail(`${phase.phase_id} references unknown metric ${phase.metric_id}`);
    if (!STABLE_ID.test(phase.start_landmark) || !STABLE_ID.test(phase.end_landmark)) {
      fail(`${phase.phase_id} landmarks must be stable ids`);
    }
    if (phase.operation !== "end_minus_start" || phase.derive_in !== "browser") {
      fail(`${phase.phase_id} must be derived in the browser as end minus start`);
    }
    const requiredPreconditions = ["all_landmarks_present", "all_landmarks_finite", "landmarks_ordered"];
    if (JSON.stringify(phase.preconditions) !== JSON.stringify(requiredPreconditions)) {
      fail(`${phase.phase_id} must require present, finite, ordered landmarks`);
    }
    if (phase.invalid_result !== "omit" || phase.negative_result !== "omit_never_clamp") {
      fail(`${phase.phase_id} must omit invalid or negative results without clamping`);
    }
  }

  return catalog;
}

export function validatePerformanceObservation(observation, catalog = loadPerformanceMetricCatalog()) {
  validatePerformanceMetricCatalog(catalog);
  if (!observation || typeof observation !== "object" || Array.isArray(observation)) {
    throw new TypeError("invalid performance observation: observation must be an object");
  }
  const metric = catalog.metrics.find((candidate) => candidate.id === observation.metric_id);
  if (!metric) throw new TypeError(`invalid performance observation: unknown metric ${observation.metric_id}`);
  if (observation.metric_version !== metric.version) {
    throw new TypeError(`invalid performance observation: version mismatch for ${metric.id}`);
  }
  if (observation.unit !== metric.unit) {
    throw new TypeError(`invalid performance observation: unit mismatch for ${metric.id}`);
  }
  if (observation.state === "measured") {
    exactObservationKeys(observation, ["metric_id", "metric_version", "unit", "state", "value"]);
    if (typeof observation.value !== "number" || !Number.isFinite(observation.value) || observation.value < 0) {
      throw new TypeError("invalid performance observation: measured value must be finite and nonnegative");
    }
    return observation;
  }
  if (!NON_MEASUREMENT_STATES.has(observation.state)) {
    throw new TypeError(`invalid performance observation: unknown state ${observation.state}`);
  }
  exactObservationKeys(observation, ["metric_id", "metric_version", "unit", "state"]);
  if (!metric.lifecycle.non_measurement_states.includes(observation.state)) {
    throw new TypeError(`invalid performance observation: ${observation.state} does not apply to ${metric.id}`);
  }
  return observation;
}

function exactObservationKeys(observation, expected) {
  const actual = Object.keys(observation).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw new TypeError(`invalid performance observation: keys must be exactly ${wanted.join(", ")}`);
  }
}

// Coverage the daily drift reader is expected to keep. A surface listed here has
// reported both readiness metrics from resident visits and from the scheduled
// controlled page loads; when one of them goes quiet the daily job fails and
// names it instead of reporting a smaller, still-green overlay. Add a surface
// only once it reports in both groups, and remove one only as a reviewed change.
export const PERFORMANCE_DRIFT_EXPECTED_COVERAGE = Object.freeze({
  schema: "cityscroll.performance.drift_expected_coverage.v1",
  max_silent_days: 3,
  groups: Object.freeze(["resident", "lab"]),
  surfaces: Object.freeze(
    ["browse-contracts", "following", "near-you", "notice"].map((surfaceId) => Object.freeze({
      surface_id: surfaceId,
      metric_ids: Object.freeze(["content_ready_ms", "component_ready_ms"]),
    })),
  ),
});

const DAY_MS = 86400000;

function groupEvidence(overlay, group) {
  if (group === "resident") {
    return { surfaces: overlay?.surfaces, queryStatus: overlay?.query_status, window: overlay?.window };
  }
  const section = overlay?.[group];
  return { surfaces: section?.surfaces, queryStatus: section?.query_status, window: section?.window };
}

function windowDays(window) {
  const span = Date.parse(window?.end) - Date.parse(window?.start);
  return Number.isFinite(span) && span > 0 ? span / DAY_MS : null;
}

function coverageCell(overlay, group, surfaceId, metricId, nowMs, maxSilentDays) {
  const { surfaces, queryStatus, window } = groupEvidence(overlay, group);
  const cell = { group, surface_id: surfaceId, metric_id: metricId };
  // A failed read says nothing about the page: it is reported, never counted as
  // silence, so one analytics outage cannot be mistaken for a page that stopped.
  if (!Array.isArray(surfaces) || !queryStatus || queryStatus === "unavailable") {
    return { ...cell, state: "unread", silent_days: null, latest_observation_at: null };
  }
  const metric = surfaces.find((surface) => surface?.surface_id === surfaceId)?.metrics?.[metricId];
  const latest = metric?.latest_observation_at || null;
  const latestMs = latest ? Date.parse(latest) : NaN;
  if (Number.isFinite(latestMs)) {
    const silentDays = Math.max(0, (nowMs - latestMs) / DAY_MS);
    return {
      ...cell,
      state: silentDays > maxSilentDays ? "silent" : "reporting",
      silent_days: Math.round(silentDays * 100) / 100,
      latest_observation_at: latest,
    };
  }
  // No retained sample anywhere in a window the read did cover. Only a window at
  // least as long as the allowance proves the silence; a shorter one is unread.
  const covered = windowDays(window);
  if (covered == null || covered < maxSilentDays) {
    return { ...cell, state: "unread", silent_days: null, latest_observation_at: null };
  }
  return {
    ...cell,
    state: "silent",
    silent_days: null,
    silent_at_least_days: Math.round(covered * 100) / 100,
    latest_observation_at: null,
  };
}

function generationCheck(generation, required) {
  const beacons = Array.isArray(generation?.beacons) ? generation.beacons.length : 0;
  const verdict = generation?.verdict || "unavailable";
  const produced = verdict === "GENERATED" && beacons > 0;
  return {
    required,
    verdict,
    upload_count: generation ? beacons : null,
    state: produced ? "produced" : required ? "produced_nothing" : "not_required",
  };
}

// Decide whether a drift overlay still covers every expected surface and metric.
// Pure: the same overlay and clock always give the same result, so a saved
// overlay can be replayed. `requireGeneration` is false only for a read that
// was never asked to generate controlled samples.
export function evaluateDriftCoverage(overlay, {
  expected = PERFORMANCE_DRIFT_EXPECTED_COVERAGE,
  now = overlay?.generated_at,
  requireGeneration = true,
} = {}) {
  const nowMs = new Date(now).getTime();
  if (!Number.isFinite(nowMs)) throw new TypeError("drift coverage needs a valid evaluation time");
  const cells = [];
  for (const group of expected.groups) {
    for (const surface of expected.surfaces) {
      for (const metricId of surface.metric_ids) {
        cells.push(coverageCell(overlay, group, surface.surface_id, metricId, nowMs, expected.max_silent_days));
      }
    }
  }
  const silent = cells.filter((cell) => cell.state === "silent");
  const generation = generationCheck(overlay?.generation, requireGeneration);
  const failures = [];
  for (const surfaceId of [...new Set(silent.map((cell) => cell.surface_id))].sort()) {
    const detail = silent
      .filter((cell) => cell.surface_id === surfaceId)
      .map((cell) => `${cell.metric_id} (${cell.group}, ${cell.latest_observation_at
        ? `last sample ${cell.latest_observation_at}`
        : `no sample in the ${cell.silent_at_least_days}-day window`})`)
      .join(", ");
    failures.push(`${surfaceId} has reported no samples for more than ${expected.max_silent_days} days: ${detail}`);
  }
  if (generation.state === "produced_nothing") {
    failures.push(`sample generation produced nothing (verdict ${generation.verdict}, ${generation.upload_count ?? "no record of"} uploads)`);
  }
  return {
    schema: "cityscroll.performance.drift_coverage_gate.v1",
    evaluated_at: new Date(nowMs).toISOString(),
    status: failures.length ? "fail" : "pass",
    max_silent_days: expected.max_silent_days,
    expected_metric_count: cells.length,
    reporting_metric_count: cells.filter((cell) => cell.state === "reporting").length,
    unread_metric_count: cells.filter((cell) => cell.state === "unread").length,
    silent_surfaces: [...new Set(silent.map((cell) => cell.surface_id))].sort(),
    generation,
    failures,
    cells,
  };
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null;
if (invokedPath === fileURLToPath(import.meta.url)) {
  validatePerformanceMetricCatalog(loadPerformanceMetricCatalog());
  process.stdout.write("performance metric catalog valid\n");
}
