import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { parseCrons } from "../tools/build_architecture_facts.mjs";
import {
  REQUIRED_COST_COHORTS,
  buildWorkerCostProfile,
  providerDeploymentReceiptSha256,
  validateWorkerCostProfile,
} from "../tools/lib/worker_cost_control.mjs";
import { createNativeCostControlProbeRecord } from "../worker/src/lib/cost_control_probe.mjs";
import {
  FIXED_COHORT_KEYS,
  KNOWN_CRON_TO_COHORT,
  projectAllowlistedTailEvent,
} from "../workers/cityscroll-tail-sanitizer/src/projection.mjs";

const revision = "c".repeat(40);
const wrangler = readFileSync(new URL("../worker/wrangler.toml", import.meta.url), "utf8");
const workerSource = readFileSync(new URL("../worker/src/worker.mjs", import.meta.url), "utf8");
const productionCrons = ["0 8 * * *", "0 10 * * *", "0 12 * * *", "0 13 * * *"];

function providerDeployment() {
  const receipt = {
    schema: "cityscroll.cloudflare_deployment_binding.v1",
    evidence_mode: "actual-production",
    observed_at: "2026-10-08T23:29:00Z",
    production_health: { source: "cityscroll-production-health", revision },
    cloudflare_version: { source: "cloudflare-versions-api", id: "provider-version" },
  };
  return {
    source: "cloudflare-deployment-receipt+health",
    receipt,
    provider_receipt_sha256: providerDeploymentReceiptSha256(receipt),
  };
}

function probeConfig(triggers) {
  return {
    schema: "cityscroll.worker_native_cost_probe.v1",
    enabled: true,
    starts_at: "2026-10-09T07:55:00Z",
    expires_at: "2026-10-09T13:05:00Z",
    run_marker_sha256: "a".repeat(64),
    workload_digest: "b".repeat(64),
    scheduled_windows: triggers.map((trigger) => {
      const hour = Number(/^0 (\d{1,2}) /.exec(trigger)[1]);
      const scheduled = Date.parse(`2026-10-09T${String(hour).padStart(2, "0")}:00:00Z`);
      return {
        trigger,
        scheduled_time: scheduled,
        starts_at: new Date(scheduled - 5 * 60_000).toISOString(),
        expires_at: new Date(scheduled + 5 * 60_000).toISOString(),
      };
    }),
    queue: "crol-cost-probe",
    queue_window: { starts_at: "2026-10-09T08:55:00Z", expires_at: "2026-10-09T09:05:00Z" },
    max_queue_batch: 1,
  };
}

test("production cron inventory matches sanitizer cohorts and required cost cohorts", () => {
  assert.deepEqual(parseCrons(wrangler).map((entry) => entry.schedule), productionCrons);
  assert.deepEqual(Object.keys(KNOWN_CRON_TO_COHORT), productionCrons);
  assert.deepEqual(
    REQUIRED_COST_COHORTS.filter((cohort) => cohort.startsWith("cron:")).map((cohort) => cohort.slice("cron:".length)),
    productionCrons,
  );
  for (const schedule of productionCrons) {
    assert.equal(REQUIRED_COST_COHORTS.includes(`cron:${schedule}`), true);
    assert.equal(FIXED_COHORT_KEYS.includes(KNOWN_CRON_TO_COHORT[schedule]), true);
  }
  assert.equal(KNOWN_CRON_TO_COHORT["0 12 * * *"], "cron_1200");
  assert.equal(FIXED_COHORT_KEYS.filter((key) => key === "cron_1200").length, 1);
});

test("unknown schedules stay fail-closed and noon keeps only the fixed identifier", () => {
  const noon = projectAllowlistedTailEvent({
    outcome: "ok",
    cpuTime: 9,
    event: { cron: "0 12 * * *", scheduledTime: Date.parse("2026-10-09T12:00:00Z"), url: "https://example.invalid/secret" },
  });
  const unknown = projectAllowlistedTailEvent({
    outcome: "ok",
    cpuTime: 9,
    event: { cron: "0 1 * * *", scheduledTime: Date.parse("2026-10-09T01:00:00Z") },
  });
  const search = projectAllowlistedTailEvent({
    outcome: "ok",
    cpuTime: 3,
    event: { request: { url: "https://api.cityscroll.org/search?q=secret", headers: { authorization: "Bearer secret" } } },
  });
  assert.equal(noon.accepted, true);
  assert.equal(noon.cohort, "cron_1200");
  assert.equal(noon.cron, "0 12 * * *");
  assert.equal(unknown.cohort, "cron_unknown");
  assert.equal(unknown.cron, null);
  assert.equal(search.cohort, "search");
  assert.equal(search.cron, null);
  for (const projected of [noon, unknown, search]) {
    assert.equal("url" in projected, false);
    assert.equal("headers" in projected, false);
    assert.equal("authorization" in projected, false);
    assert.equal("query" in projected, false);
    assert.equal(JSON.stringify(projected).includes("secret"), false);
  }
  assert.deepEqual(Object.keys(noon).sort(), Object.keys(projectAllowlistedTailEvent({
    outcome: "ok",
    cpuTime: 9,
    event: { cron: "0 8 * * *", scheduledTime: Date.parse("2026-10-09T08:00:00Z") },
  })).sort());
});

test("a credential cannot hold a fourth scheduled window, and noon still fits in three", () => {
  const operations = Object.fromEntries([
    "kv_reads", "kv_writes", "d1_rows_read", "d1_rows_written", "storage_bytes", "queue_writes", "analytics_points",
  ].map((meter) => [meter, { attempted: 0, confirmed: 0 }]));
  const noon = Date.parse("2026-10-09T12:00:00Z");
  const invocation = {
    kind: "scheduled",
    trigger: "0 12 * * *",
    scheduledTime: noon,
    operations,
    operationMeterComplete: true,
  };
  assert.equal(createNativeCostControlProbeRecord({
    WORKER_COST_NATIVE_PROBE: JSON.stringify(probeConfig(productionCrons)),
  }, invocation, noon), null);
  const record = createNativeCostControlProbeRecord({
    WORKER_COST_NATIVE_PROBE: JSON.stringify(probeConfig(["0 8 * * *", "0 10 * * *", "0 12 * * *"])),
  }, invocation, noon);
  assert.equal(record.trigger, "0 12 * * *");
  assert.equal(record.scheduled_time, noon);
  assert.equal("url" in record, false);
  const replayAllowlist = workerSource.slice(
    workerSource.indexOf("const COST_PROBE_CRONS"),
    workerSource.indexOf("const COST_PROBE_MAX_BODY_BYTES"),
  );
  assert.equal(replayAllowlist.includes('"0 12 * * *"'), false);
  assert.equal(workerSource.split('event.cron === "0 12 * * *"').length - 1, 1);
});

test("a report that omits noon evidence cannot claim completeness", () => {
  const profile = buildWorkerCostProfile([], {
    revision,
    observedAt: "2026-10-09T13:05:00Z",
    durationSeconds: 60,
    eventCount: 0,
    providerDeployment: providerDeployment(),
  });
  assert.equal(profile.complete, false);
  assert.deepEqual(profile.cohorts["cron:0 12 * * *"], {
    status: "unknown",
    sample_count: null,
    native_cpu_ms: null,
    reason: "missing-provider-sample",
  });
  profile.complete = true;
  delete profile.cohorts["cron:0 12 * * *"];
  assert.throws(() => validateWorkerCostProfile(profile));
  let claimedComplete = false;
  try {
    claimedComplete = validateWorkerCostProfile(profile).complete === true;
  } catch {
    claimedComplete = false;
  }
  assert.equal(claimedComplete, false);
});
