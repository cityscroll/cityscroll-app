import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  SOURCE_OUTAGE_SOAK_FILE,
  SOURCE_OUTAGE_SOAK_MS,
  classifySourceContractFailure,
  hasDueSourceOutageReprobe,
  reconcileSourceContractOutages,
  sourceContractHostsById,
  upstreamHostOutageIssueBody,
} from "../tools/external_schedule_runner.mjs";
import {
  DIGEST_SHADOW_UPSTREAM_SOAK_MS,
  digestShadowUpstreamReprobeDue,
  markDigestShadowUpstreamReprobed,
  runDigestShadowJob,
} from "../tools/digest_shadow_monitor.mjs";
import { withTempDir } from "../tools/lib/with_temp_dir.mjs";

const HOSTS = new Map([
  ["mandatory-inclusionary-housing", "data.cityofnewyork.us"],
  ["city-council-committee-membership", "data.cityofnewyork.us"],
  ["nyc-council-legistar", "webapi.legistar.com"],
]);

test("classifySourceContractFailure routes HTTP 429/5xx/timeouts to outage and 404/columns to schema drift", () => {
  assert.equal(classifySourceContractFailure("sample HTTP 503"), "outage");
  assert.equal(classifySourceContractFailure("sample HTTP 429"), "outage");
  assert.equal(classifySourceContractFailure("fetch failed (data.cityofnewyork.us): ECONNRESET"), "outage");
  assert.equal(classifySourceContractFailure("metadata missing required column short_title"), "schema drift");
  assert.equal(classifySourceContractFailure("sample HTTP 404"), "schema drift");
  assert.equal(classifySourceContractFailure("source is stale (45 days; limit 30)"), "stale");
});

test("transient 503 outages soak on first hit and self-heal silently on recovery with zero issues", () => {
  const t0 = new Date("2026-12-11T10:24:00.000Z");
  const first = reconcileSourceContractOutages({
    failures: [
      { id: "mandatory-inclusionary-housing", detail: "sample HTTP 503" },
      { id: "city-council-committee-membership", detail: "sample HTTP 503" },
    ],
    healthy: ["nyc-council-legistar"],
    hostsById: HOSTS,
    now: t0,
  });
  assert.equal(first.soakingOutages.length, 2);
  assert.equal(first.individualFailures.length, 0);
  assert.equal(first.bundledHostOutages.length, 0);
  assert.equal(first.nextState.pending["mandatory-inclusionary-housing"].reprobe_at, "2026-12-11T10:39:00.000Z");

  // Re-probe 16 minutes later succeeds -> silent recovery, 0 issues opened.
  const t1 = new Date("2026-12-11T10:40:00.000Z");
  const recovered = reconcileSourceContractOutages({
    failures: [],
    healthy: [
      "mandatory-inclusionary-housing",
      "city-council-committee-membership",
      "nyc-council-legistar",
    ],
    hostsById: HOSTS,
    previousState: first.nextState,
    now: t1,
  });
  assert.equal(recovered.soakingOutages.length, 0);
  assert.equal(recovered.individualFailures.length, 0);
  assert.equal(recovered.bundledHostOutages.length, 0);
  assert.equal(recovered.recoveredSilently.length, 2);
  assert.deepEqual(Object.keys(recovered.nextState.pending), []);
});

test("persistent multi-contract outage on same host bundles into one correlated host issue and closes on recovery", () => {
  const t0 = new Date("2026-12-11T10:24:00.000Z");
  const first = reconcileSourceContractOutages({
    failures: [
      { id: "mandatory-inclusionary-housing", detail: "sample HTTP 503" },
      { id: "city-council-committee-membership", detail: "sample HTTP 503" },
    ],
    healthy: ["nyc-council-legistar"],
    hostsById: HOSTS,
    now: t0,
  });

  // Still failing 16 minutes later -> bundled into ONE host outage issue.
  const t1 = new Date("2026-12-11T10:40:00.000Z");
  const persistent = reconcileSourceContractOutages({
    failures: [
      { id: "mandatory-inclusionary-housing", detail: "sample HTTP 503" },
      { id: "city-council-committee-membership", detail: "sample HTTP 503" },
    ],
    healthy: ["nyc-council-legistar"],
    hostsById: HOSTS,
    previousState: first.nextState,
    now: t1,
  });
  assert.equal(persistent.individualFailures.length, 0);
  assert.equal(persistent.bundledHostOutages.length, 1);
  assert.equal(persistent.bundledHostOutages[0].host, "data.cityofnewyork.us");
  assert.equal(persistent.bundledHostOutages[0].items.length, 2);
  const body = upstreamHostOutageIssueBody(persistent.bundledHostOutages[0]);
  assert.match(body, /Upstream host: data\.cityofnewyork\.us/);
  assert.match(body, /mandatory-inclusionary-housing: sample HTTP 503/);
  assert.match(body, /city-council-committee-membership: sample HTTP 503/);

  // Later recovery closes the bundled host issue.
  const t2 = new Date("2026-12-11T11:30:00.000Z");
  const recovered = reconcileSourceContractOutages({
    failures: [],
    healthy: [
      "mandatory-inclusionary-housing",
      "city-council-committee-membership",
      "nyc-council-legistar",
    ],
    hostsById: HOSTS,
    previousState: persistent.nextState,
    now: t2,
  });
  assert.deepEqual(recovered.recoveredHosts, ["data.cityofnewyork.us"]);
  assert.deepEqual(Object.keys(recovered.nextState.active_host_outages), []);
});

test("real schema drift and staleness bypass outage soak and open immediately", () => {
  const result = reconcileSourceContractOutages({
    failures: [
      { id: "mandatory-inclusionary-housing", detail: "metadata missing required column project_id" },
      { id: "nyc-council-legistar", detail: "source is stale (40 days; limit 30)" },
      { id: "city-council-committee-membership", detail: "sample HTTP 503" },
    ],
    healthy: [],
    hostsById: HOSTS,
    now: new Date("2026-12-11T10:24:00.000Z"),
  });
  assert.deepEqual(result.individualFailures.map((f) => f.id), [
    "mandatory-inclusionary-housing",
    "nyc-council-legistar",
  ]);
  assert.deepEqual(result.soakingOutages.map((item) => item.failure.id), [
    "city-council-committee-membership",
  ]);
});

test("hasDueSourceOutageReprobe fires once after soakMs elapses", async () => {
  await withTempDir("crol-source-outage-reprobe", async (stateDir) => {
    const t0 = new Date("2026-12-11T10:24:00.000Z");
    const first = reconcileSourceContractOutages({
      failures: [{ id: "mandatory-inclusionary-housing", detail: "sample HTTP 503" }],
      healthy: [],
      hostsById: HOSTS,
      now: t0,
    });
    await writeFile(join(stateDir, SOURCE_OUTAGE_SOAK_FILE), `${JSON.stringify(first.nextState, null, 2)}\n`, "utf8");
    assert.equal(await hasDueSourceOutageReprobe(stateDir, new Date(t0.getTime() + SOURCE_OUTAGE_SOAK_MS - 1000)), false);
    assert.equal(await hasDueSourceOutageReprobe(stateDir, new Date(t0.getTime() + SOURCE_OUTAGE_SOAK_MS + 1000)), true);
  });
});

test("sourceContractHostsById resolves upstream hosts from committed registry", () => {
  const hosts = sourceContractHostsById();
  assert.ok(hosts.size >= 10, `expected >= 10 mapped contract hosts, got ${hosts.size}`);
  assert.equal(hosts.get("mandatory-inclusionary-housing"), "data.cityofnewyork.us");
});

test("digestShadowUpstreamReprobeDue schedules one delayed re-probe after upstream soak window", async () => {
  await withTempDir("crol-digest-upstream-reprobe", async (stateDir) => {
    const job = { id: "digest-shadow-monitor", issue_title: "Digest shadow run needs attention" };
    const prevKey = process.env.CITYSCROLL_ADMIN_KEY;
    const prevUrl = process.env.CITYSCROLL_DIGEST_SHADOW_URL;
    process.env.CITYSCROLL_ADMIN_KEY = "test-secret";
    process.env.CITYSCROLL_DIGEST_SHADOW_URL = "https://example.invalid/admin/digest-shadow";
    try {
      const t0 = new Date("2026-12-11T10:25:00.000Z");
      const calls = [];
      const first = await runDigestShadowJob(job, {
        stateDir,
        now: t0,
        runKey: "2026-12-11T10-25",
        async fetchImpl(reqUrl, init = {}) {
          calls.push({ url: reqUrl, method: init.method || "GET", body: init.body || null });
          if (init.method === "POST") {
            return {
              ok: true,
              status: 202,
              async json() {
                return { run_id: "digest-shadow-rebuild:2026-12-11T10:25:00Z:retry1", status: "queued" };
              },
            };
          }
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                summary: {
                  status: "DEGRADED_UPSTREAM",
                  run_day: "2026-12-11",
                  redlines: [],
                  upstream_incidents: [{ code: "upstream_source_unavailable", digest_id: "watch:rivington" }],
                },
              };
            },
          };
        },
      });
      assert.equal(first.result.status, "watching");
      assert.equal(first.result.upstream_rebuild?.triggered, true);
      assert.equal(first.result.upstream_rebuild?.run_id, "digest-shadow-rebuild:2026-12-11T10:25:00Z:retry1");
      assert.deepEqual(calls.map((c) => c.method), ["GET", "POST"]);
      assert.equal(calls[1].body, "{}");

      // A second poll inside the soak window must NOT trigger a second POST rebuild.
      const second = await runDigestShadowJob(job, {
        stateDir,
        now: new Date(t0.getTime() + 5 * 60_000),
        runKey: "2026-12-11T10-30",
        async fetchImpl(reqUrl, init = {}) {
          calls.push({ url: reqUrl, method: init.method || "GET", body: init.body || null });
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                summary: {
                  status: "DEGRADED_UPSTREAM",
                  run_day: "2026-12-11",
                  redlines: [],
                  upstream_incidents: [{ code: "upstream_source_unavailable", digest_id: "watch:rivington" }],
                },
              };
            },
          };
        },
      });
      assert.equal(second.result.status, "watching");
      assert.equal(second.result.upstream_rebuild, undefined);
      assert.deepEqual(calls.map((c) => c.method), ["GET", "POST", "GET"]);

      assert.equal(await digestShadowUpstreamReprobeDue(stateDir, job.id, new Date(t0.getTime() + DIGEST_SHADOW_UPSTREAM_SOAK_MS - 1000)), false);
      assert.equal(await digestShadowUpstreamReprobeDue(stateDir, job.id, new Date(t0.getTime() + DIGEST_SHADOW_UPSTREAM_SOAK_MS + 1000)), true);
      await markDigestShadowUpstreamReprobed(stateDir, job.id);
      assert.equal(await digestShadowUpstreamReprobeDue(stateDir, job.id, new Date(t0.getTime() + DIGEST_SHADOW_UPSTREAM_SOAK_MS + 60_000)), false);
    } finally {
      if (prevKey === undefined) delete process.env.CITYSCROLL_ADMIN_KEY;
      else process.env.CITYSCROLL_ADMIN_KEY = prevKey;
      if (prevUrl === undefined) delete process.env.CITYSCROLL_DIGEST_SHADOW_URL;
      else process.env.CITYSCROLL_DIGEST_SHADOW_URL = prevUrl;
    }
  });
});

test("digest shadow soak skips POST when a rebuild is already running and degrades safely on POST 403", async () => {
  const job = { id: "digest-shadow-monitor", issue_title: "Digest shadow run needs attention" };
  const prevKey = process.env.CITYSCROLL_ADMIN_KEY;
  const prevUrl = process.env.CITYSCROLL_DIGEST_SHADOW_URL;
  process.env.CITYSCROLL_ADMIN_KEY = "test-secret";
  process.env.CITYSCROLL_DIGEST_SHADOW_URL = "https://example.invalid/admin/digest-shadow";
  try {
    await withTempDir("crol-digest-rebuild-running", async (stateDir) => {
      const methods = [];
      const res = await runDigestShadowJob(job, {
        stateDir,
        now: new Date("2026-12-11T10:25:00.000Z"),
        runKey: "2026-12-11T10-25",
        async fetchImpl(_url, init = {}) {
          methods.push(init.method || "GET");
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                current_rebuild_owner: { run_id: "digest-shadow-rebuild:already-running" },
                summary: {
                  status: "DEGRADED_UPSTREAM",
                  run_day: "2026-12-11",
                  redlines: [],
                  upstream_incidents: [{ code: "upstream_source_unavailable", digest_id: "watch:rivington" }],
                },
              };
            },
          };
        },
      });
      assert.equal(res.result.status, "watching");
      assert.equal(res.result.upstream_rebuild?.skipped_reason, "rebuild-already-running");
      assert.deepEqual(methods, ["GET"]);
    });

    await withTempDir("crol-digest-rebuild-403", async (stateDir) => {
      const methods = [];
      const res = await runDigestShadowJob(job, {
        stateDir,
        now: new Date("2026-12-11T10:25:00.000Z"),
        runKey: "2026-12-11T10-25",
        async fetchImpl(_url, init = {}) {
          methods.push(init.method || "GET");
          if (init.method === "POST") {
            return { ok: false, status: 403, async json() { return { error: "forbidden" }; } };
          }
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                summary: {
                  status: "DEGRADED_UPSTREAM",
                  run_day: "2026-12-11",
                  redlines: [],
                  upstream_incidents: [{ code: "upstream_source_unavailable", digest_id: "watch:rivington" }],
                },
              };
            },
          };
        },
      });
      assert.equal(res.result.status, "watching");
      assert.equal(res.result.upstream_rebuild?.triggered, false);
      assert.equal(res.result.upstream_rebuild?.http_status, 403);
      assert.deepEqual(methods, ["GET", "POST"]);
    });
  } finally {
    if (prevKey === undefined) delete process.env.CITYSCROLL_ADMIN_KEY;
    else process.env.CITYSCROLL_ADMIN_KEY = prevKey;
    if (prevUrl === undefined) delete process.env.CITYSCROLL_DIGEST_SHADOW_URL;
    else process.env.CITYSCROLL_DIGEST_SHADOW_URL = prevUrl;
  }
});
