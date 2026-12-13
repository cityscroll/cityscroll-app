import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { createNativeCostControlProbeRecord } from "../worker/src/lib/cost_control_probe.mjs";

import {
  REQUIRED_COST_COHORTS,
  buildWorkerCostProfile as buildWorkerCostProfileRaw,
  coldStartFlagRawCohort,
  isAllowedRetainedCostKey,
  parseColdStartFlagRaw,
  providerDeploymentReceiptSha256,
  sanitizeNativeInvocation as sanitizeNativeInvocationRaw,
  validateWorkerCostProfile,
} from "./lib/worker_cost_control.mjs";

const revision = "a".repeat(40);
const WORKLOAD_DIGEST = "d".repeat(64);
const RUN_MARKER = "cost-run-2026-10-09";
const BATCH_FINGERPRINT = "f".repeat(64);
const PROVIDER_RECEIPT = Object.freeze({
  schema: "cityscroll.cloudflare_deployment_binding.v1",
  evidence_mode: "actual-production",
  observed_at: "2026-10-08T23:29:00Z",
  production_health: { source: "cityscroll-production-health", revision },
  cloudflare_version: { source: "cloudflare-versions-api", id: "provider-version" },
});
const PROVIDER_DEPLOYMENT = Object.freeze({
  source: "cloudflare-deployment-receipt+health",
  receipt: PROVIDER_RECEIPT,
  provider_receipt_sha256: providerDeploymentReceiptSha256(PROVIDER_RECEIPT),
});
const buildWorkerCostProfile = (samples, options) => buildWorkerCostProfileRaw(samples, {
  providerDeployment: structuredClone(PROVIDER_DEPLOYMENT),
  ...options,
});
const sanitizeNativeInvocation = (rawEvent, options) => sanitizeNativeInvocationRaw(rawEvent, {
  providerDeployment: structuredClone(PROVIDER_DEPLOYMENT),
  ...options,
});
const emptyOperations = () => Object.fromEntries([
  "kv_reads", "kv_writes", "d1_rows_read", "d1_rows_written", "storage_bytes", "queue_writes", "analytics_points",
].map((meter) => [meter, { attempted: 0, confirmed: 0 }]));
function event(cpuTime = 4, coldStart = 1) {
  return {
    cpuTime,
    wallTime: 999,
    outcome: "ok",
    scriptVersion: { id: "provider-version" },
    exceptions: [],
    $metadata: { coldStart },
    event: { request: {
      url: "https://example.invalid/health",
      method: "GET",
      headers: { "x-cityscroll-cost-probe": "owned" },
    } },
  };
}
function scheduledTime(trigger) {
  const match = /^0 (\d{1,2}) \* \* \*$/.exec(trigger);
  const hour = match ? Number(match[1]) : NaN;
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new Error(`unmapped scheduled trigger ${trigger}`);
  }
  return Date.parse(`2026-10-09T${String(hour).padStart(2, "0")}:00:00Z`);
}
function ownershipWindows(trigger) {
  const production = ["0 8 * * *", "0 10 * * *", "0 12 * * *", "0 13 * * *"];
  const rest = production.filter((cron) => cron !== trigger);
  return (production.includes(trigger) ? [trigger, rest[0], rest[1]] : production.slice(0, 3));
}
function nativeEvent(kind, trigger, cpuTime = 4) {
  const requestId = `${kind}-provider-event`;
  const invocationTime = kind === "scheduled" ? scheduledTime(trigger) : Date.parse("2026-10-09T09:00:00Z");
  const eventDetails = kind === "scheduled"
    ? { cron: trigger, scheduledTime: invocationTime }
    : { queue: trigger, batchSize: 1 };
  const source = createNativeCostControlProbeRecord({
    WORKER_COST_NATIVE_PROBE: JSON.stringify({
      schema: "cityscroll.worker_native_cost_probe.v1",
      enabled: true,
      starts_at: "2026-10-09T07:55:00Z",
      expires_at: "2026-10-09T13:05:00Z",
      run_marker_sha256: createHash("sha256").update(RUN_MARKER).digest("hex"),
      workload_digest: WORKLOAD_DIGEST,
      scheduled_windows: ownershipWindows(trigger).map((cron) => ({
        trigger: cron,
        scheduled_time: scheduledTime(cron),
        starts_at: new Date(scheduledTime(cron) - 5 * 60_000).toISOString(),
        expires_at: new Date(scheduledTime(cron) + 5 * 60_000).toISOString(),
      })),
      queue: "crol-cost-probe",
      queue_window: { starts_at: "2026-10-09T08:55:00Z", expires_at: "2026-10-09T09:05:00Z" },
      max_queue_batch: 1,
    }),
  }, kind === "scheduled"
    ? { kind, trigger, scheduledTime: invocationTime, operations: emptyOperations(), operationMeterComplete: true }
    : {
      kind, queue: trigger, batchSize: 1, batchFingerprint: BATCH_FINGERPRINT,
      operations: emptyOperations(), operationMeterComplete: true,
    }, invocationTime);
  return {
    source,
    $metadata: { requestId, trigger },
    $workers: {
      cpuTimeMs: cpuTime,
      eventType: kind,
      outcome: "ok",
      requestId,
      scriptVersion: { id: "provider-version" },
      event: eventDetails,
    },
    exceptions: [],
  };
}
function sample(cohort, cpu = 4) {
  const isScheduled = cohort.startsWith("cron:");
  const isQueue = cohort === "queue";
  const cron = isScheduled ? cohort.slice("cron:".length) : null;
  const raw = isScheduled
    ? nativeEvent("scheduled", cron, cpu)
    : isQueue
      ? nativeEvent("queue", "crol-cost-probe", cpu)
      : event(cpu, parseColdStartFlagRaw(cohort) ?? 1);
  return sanitizeNativeInvocation(raw, {
    cohort,
    revision,
    expectedHeaderValue: "owned",
    expectedUrl: "https://example.invalid/health",
    condition: { mode: "bounded-production-execution" },
    expectedCron: cron,
    expectedScheduledTime: isScheduled ? scheduledTime(cron) : undefined,
    expectedRunMarker: isScheduled || isQueue ? RUN_MARKER : undefined,
    expectedWorkloadDigest: isScheduled || isQueue ? WORKLOAD_DIGEST : undefined,
    expectedQueue: isQueue ? "crol-cost-probe" : undefined,
    expectedBatchFingerprint: isQueue ? BATCH_FINGERPRINT : undefined,
    expectedBatchSize: isQueue ? 1 : undefined,
    operations: isScheduled || isQueue
      ? undefined
      : { ...emptyOperations(), kv_writes: { attempted: 1, confirmed: 1 } },
  });
}

test("owned tail events retain provider-native CPU and discard raw request material", () => {
  const retained = sample("health", 0);
  assert.equal(retained.native_cpu_ms, 0);
  assert.equal(retained.native_cpu_source.field, "cpuTime");
  assert.equal("wallTime" in retained, false);
  assert.equal("request" in retained, false);
});

test("one failed invocation is not double-counted when it also has an exception", () => {
  const raw = event();
  raw.outcome = "exception";
  raw.exceptions = [{ name: "Error", message: "bounded" }];
  const retained = sanitizeNativeInvocation(raw, {
    cohort: "health", revision,
    condition: { mode: "provider-observed", source: "$metadata.coldStart", cold_start: true },
    expectedHeaderValue: "owned", expectedUrl: "https://example.invalid/health",
    operations: emptyOperations(),
  });
  assert.equal(retained.error_count, 1);
});

test("provider samples must match the receipt-bound version for the health revision", () => {
  const wrongVersion = event();
  wrongVersion.scriptVersion.id = "older-provider-version";
  assert.throws(() => sanitizeNativeInvocation(wrongVersion, {
    cohort: "health", revision,
    condition: { mode: "provider-observed", source: "$metadata.coldStart", cold_start: true },
    expectedHeaderValue: "owned", expectedUrl: "https://example.invalid/health",
    operations: emptyOperations(),
  }), /script version does not match/);
  const profile = buildWorkerCostProfile(REQUIRED_COST_COHORTS.map((cohort) => sample(cohort)), {
    revision, observedAt: "2026-10-08T23:30:00Z", durationSeconds: 1,
    eventCount: REQUIRED_COST_COHORTS.length,
  });
  profile.provider_deployment.receipt.production_health.revision = "b".repeat(40);
  assert.throws(() => validateWorkerCostProfile(profile), /production health revision does not match/);
});

test("provider deployment digest detects retained receipt mutation", () => {
  const profile = buildWorkerCostProfile(REQUIRED_COST_COHORTS.map((cohort) => sample(cohort)), {
    revision, observedAt: "2026-10-08T23:30:00Z", durationSeconds: 1,
    eventCount: REQUIRED_COST_COHORTS.length,
  });
  profile.provider_deployment.receipt.cloudflare_version.id = "older-provider-version";
  assert.throws(() => validateWorkerCostProfile(profile), /does not match receipt contents/);
});

test("literal header, URL and method ownership are all required before persistence", () => {
  for (const override of [
    { expectedHeaderValue: "other" },
    { expectedUrl: "https://example.invalid/other" },
    { expectedMethod: "POST" },
  ]) assert.throws(() => sanitizeNativeInvocation(event(), {
    cohort: "health", revision,
    condition: { mode: "provider-observed", source: "$metadata.coldStart", cold_start: true },
    expectedHeaderValue: "owned", expectedUrl: "https://example.invalid/health", ...override,
  }));
});

test("native scheduled ownership binds cron, timestamp, run and workload", () => {
  const retained = sample("cron:0 8 * * *", 3);
  assert.equal(retained.condition.mode, "provider-native-scheduled");
  assert.equal(retained.condition.cron, "0 8 * * *");
  assert.equal(retained.condition.scheduled_time, scheduledTime("0 8 * * *"));
  assert.equal("run_marker" in retained.condition, false);
  for (const mutate of [
    (raw) => { raw.$workers.eventType = "fetch"; },
    (raw) => { raw.$metadata.trigger = "0 10 * * *"; },
    (raw) => { raw.$workers.event.scheduledTime += 1; },
    (raw) => { raw.source.run_marker_sha256 = "e".repeat(64); },
    (raw) => { raw.source.workload_digest = "e".repeat(64); },
    (raw) => { delete raw.$workers.requestId; delete raw.$metadata.requestId; },
    (raw) => { raw.$workers.scriptVersion.id = "older-provider-version"; },
  ]) {
    const raw = nativeEvent("scheduled", "0 8 * * *");
    mutate(raw);
    assert.throws(() => sanitizeNativeInvocation(raw, {
      cohort: "cron:0 8 * * *", revision,
      expectedCron: "0 8 * * *", expectedScheduledTime: scheduledTime("0 8 * * *"),
      expectedRunMarker: RUN_MARKER, expectedWorkloadDigest: WORKLOAD_DIGEST,
    }), /provider|ownership|scheduled|workload/);
  }
});

test("native acquisition consumes the Worker receipt from provider message arrays", () => {
  const raw = nativeEvent("scheduled", "0 10 * * *");
  const source = raw.source;
  delete raw.source;
  raw.Logs = [{ Message: ["unrelated", JSON.stringify(source)] }];
  const retained = sanitizeNativeInvocation(raw, {
    cohort: "cron:0 10 * * *", revision,
    expectedCron: "0 10 * * *", expectedScheduledTime: scheduledTime("0 10 * * *"),
    expectedRunMarker: RUN_MARKER, expectedWorkloadDigest: WORKLOAD_DIGEST,
  });
  assert.deepEqual(retained.operations, emptyOperations());
});

test("native queue ownership rejects HTTP rehearsal and cross-batch evidence", () => {
  const retained = sample("queue", 5);
  assert.equal(retained.condition.mode, "provider-native-queue");
  assert.equal(retained.condition.queue, "crol-cost-probe");
  assert.equal(retained.condition.batch_fingerprint_sha256, BATCH_FINGERPRINT);
  assert.throws(() => sanitizeNativeInvocation(event(), {
    cohort: "queue", revision,
    expectedRunMarker: RUN_MARKER, expectedWorkloadDigest: WORKLOAD_DIGEST,
    expectedQueue: "crol-cost-probe", expectedBatchFingerprint: BATCH_FINGERPRINT,
    expectedBatchSize: 1,
  }), /native invocation|structured native probe/);
  const wrongBatch = nativeEvent("queue", "crol-cost-probe");
  wrongBatch.source.batch_fingerprint_sha256 = "e".repeat(64);
  assert.throws(() => sanitizeNativeInvocation(wrongBatch, {
    cohort: "queue", revision,
    expectedRunMarker: RUN_MARKER, expectedWorkloadDigest: WORKLOAD_DIGEST,
    expectedQueue: "crol-cost-probe", expectedBatchFingerprint: BATCH_FINGERPRINT,
    expectedBatchSize: 1,
  }), /batch fingerprint/);
  const wrongTrigger = nativeEvent("queue", "crol-cost-probe");
  wrongTrigger.$metadata.trigger = "other-queue";
  assert.throws(() => sanitizeNativeInvocation(wrongTrigger, {
    cohort: "queue", revision,
    expectedRunMarker: RUN_MARKER, expectedWorkloadDigest: WORKLOAD_DIGEST,
    expectedQueue: "crol-cost-probe", expectedBatchFingerprint: BATCH_FINGERPRINT,
    expectedBatchSize: 1,
  }), /queue trigger/);
  assert.throws(() => sanitizeNativeInvocation(nativeEvent("queue", "crol-cost-probe"), {
    cohort: "queue", revision,
    expectedRunMarker: RUN_MARKER, expectedWorkloadDigest: WORKLOAD_DIGEST,
    expectedQueue: "crol-cost-probe", expectedBatchFingerprint: BATCH_FINGERPRINT,
    expectedBatchSize: 1, operations: emptyOperations(),
  }), /must come from the Worker receipt/);
});

test("complete bounded profiles cover routes, production crons, queue and collector overhead", () => {
  const samples = REQUIRED_COST_COHORTS.map((cohort, index) => sample(cohort, index));
  const profile = buildWorkerCostProfile(samples, {
    revision, observedAt: "2026-10-09T13:05:00Z", durationSeconds: 6 * 60 * 60, eventCount: samples.length,
  });
  assert.equal(profile.complete, true);
  assert.equal(profile.window.max_seconds, 86_400);
  assert.equal(profile.window.max_events, 10_000);
  assert.equal(typeof profile.traffic_mix, "string");
  assert.ok(profile.traffic_mix.trim().length > 0);
  assert.deepEqual(validateWorkerCostProfile(profile), { ok: true, complete: true });
  assert.throws(() => buildWorkerCostProfile(samples, {
    revision, observedAt: "2026-10-10T08:00:01Z", durationSeconds: 24 * 60 * 60 + 1,
    eventCount: samples.length,
  }), /24 hour bound/);
});

test("profiles require an explicit traffic_mix label on the receipt", () => {
  const samples = REQUIRED_COST_COHORTS.map((cohort) => sample(cohort));
  const labeled = buildWorkerCostProfile(samples, {
    revision,
    observedAt: "2026-10-09T13:05:00Z",
    durationSeconds: 120,
    eventCount: samples.length,
    trafficMix: "fixed-controlled-v1",
  });
  assert.equal(labeled.traffic_mix, "fixed-controlled-v1");
  assert.deepEqual(validateWorkerCostProfile(labeled), { ok: true, complete: true });

  const blank = structuredClone(labeled);
  blank.traffic_mix = "   ";
  assert.throws(() => validateWorkerCostProfile(blank), /traffic_mix label is required/);

  const missing = structuredClone(labeled);
  delete missing.traffic_mix;
  assert.throws(() => validateWorkerCostProfile(missing), /traffic_mix label is required/);
});

test("profiles retain and enforce every sample revision", () => {
  const samples = REQUIRED_COST_COHORTS.map((cohort) => sample(cohort));
  samples[0].revision = "b".repeat(40);
  assert.throws(() => buildWorkerCostProfile(samples, {
    revision, observedAt: "2026-10-08T23:30:00Z", durationSeconds: 120, eventCount: samples.length,
  }), /sample revision/);
  const profile = buildWorkerCostProfile(REQUIRED_COST_COHORTS.map((cohort) => sample(cohort)), {
    revision, observedAt: "2026-10-08T23:30:00Z", durationSeconds: 120, eventCount: samples.length,
  });
  profile.cohorts["health"].revision = "b".repeat(40);
  assert.throws(() => validateWorkerCostProfile(profile), /revision does not match/);
});

test("imported profiles validate every retained sample's source and condition", () => {
  const makeProfile = () => buildWorkerCostProfile(REQUIRED_COST_COHORTS.map((cohort) => sample(cohort)), {
    revision, observedAt: "2026-10-08T23:30:00Z", durationSeconds: 120, eventCount: REQUIRED_COST_COHORTS.length,
  });
  const badSource = makeProfile();
  badSource.cohorts["health"].samples[0].native_cpu_source.field = "wallTime";
  assert.throws(() => validateWorkerCostProfile(badSource), /provider-native invocation CPU/);
  const badCondition = makeProfile();
  badCondition.cohorts["health"].samples[0].condition.isolate_observation.provisional_label = "warm";
  badCondition.cohorts["health"].samples[0].condition.isolate_observation.present = false;
  badCondition.cohorts["health"].samples[0].condition.isolate_observation.raw = null;
  // present=false with a non-unknown label is inventing isolate state
  badCondition.cohorts["health"].samples[0].condition.isolate_observation.provisional_label = "cold";
  assert.throws(() => validateWorkerCostProfile(badCondition), /must not invent cold or warm/);
});

test("imported profile windows fail closed on invalid bounds", () => {
  const profile = buildWorkerCostProfile(REQUIRED_COST_COHORTS.map((cohort) => sample(cohort)), {
    revision, observedAt: "2026-10-08T23:30:00Z", durationSeconds: 120, eventCount: REQUIRED_COST_COHORTS.length,
  });
  for (const [field, value] of [["duration_seconds", undefined], ["duration_seconds", -1], ["event_count", "25"]]) {
    const invalid = structuredClone(profile);
    invalid.window[field] = value;
    assert.throws(() => validateWorkerCostProfile(invalid), /finite non-negative/);
  }
});

test("missing samples stay unknown and cannot masquerade as zero", () => {
  const profile = buildWorkerCostProfile([sample("health", 0)], {
    revision, observedAt: "2026-10-08T23:30:00Z", durationSeconds: 1, eventCount: 1,
  });
  assert.equal(profile.cohorts["search"].status, "unknown");
  assert.equal(profile.cohorts["search"].native_cpu_ms, null);
  assert.throws(() => validateWorkerCostProfile(profile), /unknown/);
});

test("wall time without a native CPU field is rejected", () => {
  const raw = event();
  delete raw.cpuTime;
  assert.throws(() => sanitizeNativeInvocation(raw, {
    cohort: "health", revision,
    condition: { mode: "provider-observed", source: "$metadata.coldStart", cold_start: true },
    expectedHeaderValue: "owned", expectedUrl: "https://example.invalid/health",
  }), /provider-native CPU/);
});

test("route cohorts keep absent coldStart unknown and isolate labels stay evidence-bound", () => {
  const derived = sanitizeNativeInvocation(event(4, 1), {
    cohort: "health", revision,
    condition: { mode: "caller-invented", source: "$metadata.coldStart", cold_start: false },
    expectedHeaderValue: "owned", expectedUrl: "https://example.invalid/health",
    operations: emptyOperations(),
  });
  assert.equal(derived.condition.mode, "bounded-production-execution");
  assert.equal(derived.condition.isolate_observation.present, true);
  assert.equal(derived.condition.isolate_observation.raw, 1);
  assert.equal(derived.condition.isolate_observation.provisional_label, "unverified-raw");
  assert.equal(derived.condition.isolate_observation.semantics, "unverified-provider-flag");
  assert.equal("cold_start" in derived.condition, false);

  const missing = event();
  delete missing.$metadata.coldStart;
  const absent = sanitizeNativeInvocation(missing, {
    cohort: "health", revision,
    expectedHeaderValue: "owned", expectedUrl: "https://example.invalid/health",
    operations: emptyOperations(),
  });
  assert.equal(absent.condition.isolate_observation.present, false);
  assert.equal(absent.condition.isolate_observation.raw, null);
  assert.equal(absent.condition.isolate_observation.provisional_label, "unknown");
  assert.equal("cold_start" in absent.condition, false);

  assert.throws(() => sanitizeNativeInvocation(event(4, 0), {
    cohort: coldStartFlagRawCohort("health", 1), revision,
    expectedHeaderValue: "owned", expectedUrl: "https://example.invalid/health",
  }), /does not match raw cohort bucket/);
  assert.throws(() => sanitizeNativeInvocation(missing, {
    cohort: coldStartFlagRawCohort("health", 0), revision,
    expectedHeaderValue: "owned", expectedUrl: "https://example.invalid/health",
  }), /numeric 0 or 1 flag for raw isolate-bucket cohorts/);
  assert.throws(() => sanitizeNativeInvocation(event(4, true), {
    cohort: coldStartFlagRawCohort("health", 1), revision,
    expectedHeaderValue: "owned", expectedUrl: "https://example.invalid/health",
  }), /numeric 0 or 1 flag for raw isolate-bucket cohorts/);
});

test("raw coldStart 0/1 never becomes semantic cold_start true/false", () => {
  const rawOne = sanitizeNativeInvocation(event(4, 1), {
    cohort: coldStartFlagRawCohort("health", 1), revision,
    expectedHeaderValue: "owned", expectedUrl: "https://example.invalid/health",
    operations: emptyOperations(),
  });
  assert.equal(rawOne.condition.isolate_observation.present, true);
  assert.equal(rawOne.condition.isolate_observation.raw, 1);
  assert.equal(rawOne.condition.isolate_observation.provisional_label, "unverified-raw");
  assert.equal(rawOne.condition.isolate_observation.semantics, "unverified-provider-flag");
  assert.equal("cold_start" in rawOne.condition, false);
  assert.notEqual(rawOne.condition.mode, "provider-observed");

  const rawZero = sanitizeNativeInvocation(event(4, 0), {
    cohort: coldStartFlagRawCohort("health", 0), revision,
    expectedHeaderValue: "owned", expectedUrl: "https://example.invalid/health",
    operations: emptyOperations(),
  });
  assert.equal(rawZero.condition.isolate_observation.raw, 0);
  assert.equal(rawZero.condition.isolate_observation.provisional_label, "unverified-raw");
  assert.equal(rawZero.condition.isolate_observation.semantics, "unverified-provider-flag");
  assert.equal("cold_start" in rawZero.condition, false);

  // Imported semantic cold_start claims fail closed: the closed retained-key
  // allowlist rejects cold_start at every nesting level, so an unverified raw
  // flag can never be retained as semantic cold_start true/false.
  assert.equal(isAllowedRetainedCostKey("cold_start"), false);
  const profile = buildWorkerCostProfile(REQUIRED_COST_COHORTS.map((cohort) => sample(cohort)), {
    revision, observedAt: "2026-10-08T23:30:00Z", durationSeconds: 120,
    eventCount: REQUIRED_COST_COHORTS.length,
  });
  profile.cohorts.health.samples[0].condition = {
    mode: "provider-observed",
    source: "$metadata.coldStart",
    cold_start: true,
    semantics: "unverified-provider-flag",
  };
  assert.throws(
    () => validateWorkerCostProfile(profile),
    /condition\.cold_start is forbidden in retained cost evidence/,
  );
});

test("legacy :cold/:warm cohort names and semantic cold/warm labels are rejected", () => {
  assert.throws(() => sanitizeNativeInvocation(event(4, 1), {
    cohort: "health:cold", revision,
    expectedHeaderValue: "owned", expectedUrl: "https://example.invalid/health",
    operations: emptyOperations(),
  }), /unknown cost cohort/);
  assert.throws(() => sanitizeNativeInvocation(event(4, 0), {
    cohort: "health:warm", revision,
    expectedHeaderValue: "owned", expectedUrl: "https://example.invalid/health",
    operations: emptyOperations(),
  }), /unknown cost cohort/);

  const profile = buildWorkerCostProfile(REQUIRED_COST_COHORTS.map((cohort) => sample(cohort)), {
    revision, observedAt: "2026-10-08T23:30:00Z", durationSeconds: 120,
    eventCount: REQUIRED_COST_COHORTS.length,
  });
  profile.cohorts.health.samples[0].condition.isolate_observation = {
    present: true,
    raw: 1,
    provisional_label: "cold",
    semantics: "unverified-provider-flag",
  };
  assert.throws(() => validateWorkerCostProfile(profile), /must stay unverified-raw/);
  profile.cohorts.health.samples[0].condition.isolate_observation.provisional_label = "warm";
  assert.throws(() => validateWorkerCostProfile(profile), /must stay unverified-raw/);
});

test("attempted writes cannot be represented as confirmed", () => {
  const bad = sample("health");
  bad.operations = { ...emptyOperations(), kv_writes: { attempted: 0, confirmed: 1 } };
  const samples = REQUIRED_COST_COHORTS.map((cohort) => sample(cohort));
  samples[0] = bad;
  assert.throws(() => buildWorkerCostProfile(samples, {
    revision, observedAt: "2026-10-08T23:30:00Z", durationSeconds: 1, eventCount: samples.length,
  }), /confirmed exceeds attempted/);
});

test("profiles require explicit operation evidence and honest event counts", () => {
  const samples = REQUIRED_COST_COHORTS.map((cohort) => sample(cohort));
  delete samples[0].operations.storage_bytes;
  assert.throws(() => buildWorkerCostProfile(samples, {
    revision, observedAt: "2026-10-08T23:30:00Z", durationSeconds: 1, eventCount: samples.length,
  }), /storage_bytes must separate attempted and confirmed/);
  assert.throws(() => buildWorkerCostProfile(REQUIRED_COST_COHORTS.map((cohort) => sample(cohort)), {
    revision, observedAt: "2026-10-08T23:30:00Z", durationSeconds: 1,
    eventCount: REQUIRED_COST_COHORTS.length - 1,
  }), /less than retained sample count/);
  const profile = buildWorkerCostProfile(REQUIRED_COST_COHORTS.map((cohort) => sample(cohort)), {
    revision, observedAt: "2026-10-08T23:30:00Z", durationSeconds: 1,
    eventCount: REQUIRED_COST_COHORTS.length,
  });
  profile.window.event_count -= 1;
  assert.throws(() => validateWorkerCostProfile(profile), /less than retained sample count/);
});
