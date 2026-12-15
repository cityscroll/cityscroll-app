// The post-deploy race, rehearsed offline: a live check sent straight after a
// promotion can be answered by the previous version. Every endpoint here is a
// loopback stub server or an injected fetch; nothing contacts production.

import "../tools/test_network.cjs";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import {
  DEFAULT_CONFIRMATIONS,
  DEFAULT_HEALTH_ENDPOINT,
  commitExistsInHistory,
  verifyLiveDeployedCommit,
  waitForDeployedCommit,
} from "../tools/wait_for_live_deployed_commit.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const TOOL = resolve(ROOT, "tools/wait_for_live_deployed_commit.mjs");
const HEAD_COMMIT = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
// Well-formed ids that no repository history contains.
const PREVIOUS_COMMIT = "5a25e0ea".padEnd(40, "0");
const ABSENT_COMMIT = "deadbeef".repeat(5);

/** Loopback stub for GET /health; `answers` is consumed in order and its last entry repeats. */
async function stubHealthEndpoint(answers) {
  let requests = 0;
  const server = createServer((req, res) => {
    const answer = answers[Math.min(requests, answers.length - 1)];
    requests += 1;
    res.writeHead(answer.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(answer.body ?? { ok: true, commit: answer.commit }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}/health`,
    requests: () => requests,
    close: () => new Promise((done) => server.close(done)),
  };
}

/** Injected fetch plus a virtual monotonic clock, so a five-minute bound is rehearsed instantly. */
function virtualEndpoint(commitFor) {
  let clock = 0;
  let requests = 0;
  return {
    fetchImpl: async () => {
      requests += 1;
      return new Response(JSON.stringify({ commit: commitFor(requests) }), { status: 200 });
    },
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    requests: () => requests,
    elapsedMs: () => clock,
  };
}

test("an endpoint that still serves the previous commit is waited out until it serves the deployed one", async () => {
  const endpoint = await stubHealthEndpoint([
    { commit: PREVIOUS_COMMIT },
    { commit: PREVIOUS_COMMIT },
    { commit: PREVIOUS_COMMIT },
    { commit: HEAD_COMMIT },
  ]);
  try {
    const result = await verifyLiveDeployedCommit({
      expectedCommit: HEAD_COMMIT,
      healthEndpoint: endpoint.url,
      timeoutMs: 20_000,
      intervalMs: 5,
    });
    assert.equal(result.status, "reached");
    assert.equal(result.commit, HEAD_COMMIT);
    assert.equal(result.commit_verified_in_git_history, true);
    assert.deepEqual(result.observed_commits, [PREVIOUS_COMMIT, HEAD_COMMIT]);
    assert.equal(result.attempts, 3 + DEFAULT_CONFIRMATIONS);
    assert.equal(endpoint.requests(), 3 + DEFAULT_CONFIRMATIONS);
  } finally {
    await endpoint.close();
  }
});

test("one early matching answer is not enough while other answers still name the previous commit", async () => {
  const answers = [HEAD_COMMIT, PREVIOUS_COMMIT, HEAD_COMMIT, HEAD_COMMIT, PREVIOUS_COMMIT, HEAD_COMMIT, HEAD_COMMIT, HEAD_COMMIT];
  const endpoint = virtualEndpoint((n) => answers[Math.min(n, answers.length) - 1]);
  const result = await waitForDeployedCommit({
    expectedCommit: HEAD_COMMIT,
    timeoutMs: 300_000,
    intervalMs: 5_000,
    confirmations: 3,
    fetchImpl: endpoint.fetchImpl,
    sleep: endpoint.sleep,
    now: endpoint.now,
  });
  assert.equal(result.attempts, 8);
});

test("a failing or empty health answer during the swap is retried, not treated as the deployed commit", async () => {
  const endpoint = await stubHealthEndpoint([
    { status: 503, body: { error: "unavailable" } },
    { body: { ok: true } },
    { commit: HEAD_COMMIT },
  ]);
  try {
    const result = await waitForDeployedCommit({
      expectedCommit: HEAD_COMMIT,
      healthEndpoint: endpoint.url,
      timeoutMs: 20_000,
      intervalMs: 5,
      confirmations: 1,
    });
    assert.equal(result.attempts, 3);
  } finally {
    await endpoint.close();
  }
});

test("an endpoint that never serves the deployed commit fails with the timeout message, inside the bound", async () => {
  const endpoint = virtualEndpoint(() => PREVIOUS_COMMIT);
  await assert.rejects(
    waitForDeployedCommit({
      expectedCommit: HEAD_COMMIT,
      timeoutMs: 300_000,
      intervalMs: 5_000,
      fetchImpl: endpoint.fetchImpl,
      sleep: endpoint.sleep,
      now: endpoint.now,
    }),
    (error) => {
      assert.equal(error.code, "deployed_commit_timeout");
      assert.equal(
        error.message,
        `live endpoint never reached the deployed commit ${HEAD_COMMIT} within 300 seconds (60 probes; last reported commit ${PREVIOUS_COMMIT})`,
      );
      return true;
    },
  );
  assert.equal(endpoint.elapsedMs(), 300_000, "the wait must stop exactly at its bound");
  assert.equal(endpoint.requests(), 60);
});

test("the timeout holds on a real clock against a stub endpoint", async () => {
  const endpoint = await stubHealthEndpoint([{ commit: PREVIOUS_COMMIT }]);
  const startedAt = performance.now();
  try {
    await assert.rejects(
      verifyLiveDeployedCommit({ expectedCommit: HEAD_COMMIT, healthEndpoint: endpoint.url, timeoutMs: 250, intervalMs: 20 }),
      { code: "deployed_commit_timeout", message: /never reached the deployed commit .* within 0\.3 seconds/ },
    );
  } finally {
    await endpoint.close();
  }
  assert.ok(performance.now() - startedAt < 5_000, "a 250 ms bound must not run for seconds");
  assert.ok(endpoint.requests() >= 2, "the endpoint must have been polled more than once");
});

test("a reported commit that does not exist in the repository still fails, and not as a timeout", async () => {
  assert.equal(commitExistsInHistory(HEAD_COMMIT), true);
  assert.equal(commitExistsInHistory(ABSENT_COMMIT), false);
  assert.equal(commitExistsInHistory("not-a-commit"), false);
  assert.equal(commitExistsInHistory(null), false);

  // Even when the run is told to expect it, an id with no commit behind it is rejected.
  const agreeing = await stubHealthEndpoint([{ commit: ABSENT_COMMIT }]);
  try {
    await assert.rejects(
      verifyLiveDeployedCommit({ expectedCommit: ABSENT_COMMIT, healthEndpoint: agreeing.url, timeoutMs: 20_000, intervalMs: 5 }),
      {
        code: "deployed_commit_unknown",
        message: `live endpoint reports commit ${ABSENT_COMMIT}, which is not a known commit in this repository's history`,
      },
    );
  } finally {
    await agreeing.close();
  }

  // And an endpoint stuck on a nonexistent commit never satisfies a real deployed commit.
  const stuck = virtualEndpoint(() => ABSENT_COMMIT);
  await assert.rejects(
    verifyLiveDeployedCommit({
      expectedCommit: HEAD_COMMIT,
      timeoutMs: 300_000,
      intervalMs: 5_000,
      fetchImpl: stuck.fetchImpl,
      sleep: stuck.sleep,
      now: stuck.now,
    }),
    { code: "deployed_commit_timeout" },
  );
});

test("a malformed reported commit fails at once with its own message", async () => {
  for (const malformed of ["unknown", "", "zzzzzzz", `${HEAD_COMMIT}0`, 12345678, { sha: HEAD_COMMIT }]) {
    const endpoint = virtualEndpoint(() => malformed);
    await assert.rejects(
      waitForDeployedCommit({
        expectedCommit: HEAD_COMMIT,
        timeoutMs: 300_000,
        intervalMs: 5_000,
        fetchImpl: endpoint.fetchImpl,
        sleep: endpoint.sleep,
        now: endpoint.now,
      }),
      { code: "deployed_commit_malformed", message: /malformed commit/ },
      `expected ${JSON.stringify(malformed)} to be rejected as malformed`,
    );
    assert.equal(endpoint.requests(), 1, "a malformed commit must not be polled past");
  }
});

test("the wait refuses an expected commit or bound it cannot enforce", async () => {
  const endpoint = virtualEndpoint(() => HEAD_COMMIT);
  const base = { fetchImpl: endpoint.fetchImpl, sleep: endpoint.sleep, now: endpoint.now };
  await assert.rejects(waitForDeployedCommit({ ...base, expectedCommit: HEAD_COMMIT.slice(0, 12) }), { code: "expected_commit_invalid" });
  await assert.rejects(waitForDeployedCommit({ ...base, expectedCommit: "" }), { code: "expected_commit_invalid" });
  await assert.rejects(waitForDeployedCommit({ ...base, expectedCommit: HEAD_COMMIT, timeoutMs: Infinity }), { code: "wait_bound_invalid" });
  await assert.rejects(waitForDeployedCommit({ ...base, expectedCommit: HEAD_COMMIT, intervalMs: 0 }), { code: "wait_bound_invalid" });
  await assert.rejects(waitForDeployedCommit({ ...base, expectedCommit: HEAD_COMMIT, confirmations: 0 }), { code: "wait_bound_invalid" });
  assert.equal(endpoint.requests(), 0);
});

test("the command exits non-zero and names the failure class", async () => {
  const run = promisify(execFile);
  const env = { ...process.env, GITHUB_SHA: "" };
  const stuck = await stubHealthEndpoint([{ commit: PREVIOUS_COMMIT }]);
  const serving = await stubHealthEndpoint([{ commit: HEAD_COMMIT }]);
  try {
    const args = ["--expected-commit", HEAD_COMMIT, "--interval-seconds", "0.02"];
    await assert.rejects(
      run(process.execPath, [TOOL, ...args, "--health-url", stuck.url, "--timeout-seconds", "0.3"], { env }),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /^deployed_commit_timeout: live endpoint never reached the deployed commit [0-9a-f]{40} within 0\.3 seconds/);
        return true;
      },
    );
    const passed = await run(process.execPath, [TOOL, ...args, "--health-url", serving.url, "--timeout-seconds", "20"], { env });
    assert.match(passed.stdout, new RegExp(`^live endpoint serves deployed commit ${HEAD_COMMIT} after 3 probes`));
  } finally {
    await stuck.close();
    await serving.close();
  }
});

test("the deploy workflow waits for its own commit before the live canary and can resolve other commits", () => {
  const workflow = readFileSync(resolve(ROOT, ".github/workflows/deploy-worker.yml"), "utf8");
  const smokeJob = workflow.slice(workflow.indexOf("\n  smoke:"));
  const waitIndex = smokeJob.indexOf("node tools/wait_for_live_deployed_commit.mjs");
  const canaryIndex = smokeJob.indexOf("node --test test/live_mcp_canary.test.mjs");
  assert.ok(waitIndex >= 0, "the smoke job must wait for the deployed commit");
  assert.ok(waitIndex < canaryIndex, "the wait must run before the live MCP canary");

  const waitLine = smokeJob.slice(waitIndex, smokeJob.indexOf("\n", waitIndex));
  assert.match(waitLine, /--expected-commit "\$GITHUB_SHA"/, "the wait must target the commit this run deployed");
  const timeoutSeconds = Number(waitLine.match(/--timeout-seconds (\d+)/)?.[1]);
  const intervalSeconds = Number(waitLine.match(/--interval-seconds (\d+)/)?.[1]);
  assert.ok(timeoutSeconds > 0 && intervalSeconds > 0, "the wait must state an explicit bound and interval");
  const jobTimeoutMinutes = Number(smokeJob.match(/timeout-minutes: (\d+)/)?.[1]);
  assert.ok(timeoutSeconds < jobTimeoutMinutes * 60, "the wait must end before the job is cancelled, so its message is the one reported");

  const waitStep = smokeJob.slice(smokeJob.lastIndexOf("- name:", waitIndex), waitIndex);
  assert.doesNotMatch(waitStep, /continue-on-error|if:/, "the wait must not be skippable or allowed to fail silently");
  assert.match(waitStep, /CITYSCROLL_LIVE_CHECK: deployed-commit/);

  // Every probe of the full wait fits the named external-request budget.
  const [purpose, budget] = JSON.parse(readFileSync(resolve(ROOT, "tools/test_network.json"), "utf8"))
    .node["wait_for_live_deployed_commit.mjs"];
  assert.equal(purpose, "deployed-commit");
  assert.ok(budget >= Math.ceil(timeoutSeconds / intervalSeconds), "the request budget must cover the whole wait");

  const canaryStep = smokeJob.slice(smokeJob.lastIndexOf("- name:", canaryIndex), canaryIndex);
  assert.match(canaryStep, /CS10_EXPECTED_COMMIT: \$\{\{ github\.sha \}\}/, "the canary must be told which commit was deployed");

  const checkout = smokeJob.slice(smokeJob.indexOf("actions/checkout@"), smokeJob.indexOf("- uses:", smokeJob.indexOf("actions/checkout@")));
  assert.match(checkout, /fetch-depth: 0\b/, "a depth-one checkout cannot tell a real earlier commit from an invented one");

  const canaryTest = readFileSync(resolve(ROOT, "test/live_mcp_canary.test.mjs"), "utf8");
  const a6 = canaryTest.slice(canaryTest.indexOf('test("A6:'), canaryTest.indexOf('test("A7:'));
  assert.match(a6, /commit_shape_valid, true/);
  assert.match(a6, /commit_verified_in_git_history, true/);
  assert.match(a6, /CS10_EXPECTED_COMMIT/);
  assert.equal(new URL(DEFAULT_HEALTH_ENDPOINT).protocol, "https:");
});
