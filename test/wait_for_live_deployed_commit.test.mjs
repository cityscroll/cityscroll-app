// The post-deploy race, rehearsed offline: a live check sent straight after a
// promotion can be answered by the previous version. Every endpoint here is a
// loopback stub server or an injected fetch; nothing contacts production.

import "../tools/test_network.cjs";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import {
  DEFAULT_CONFIRMATIONS,
  DEFAULT_HEALTH_ENDPOINT,
  commitExistsInHistory,
  commitIncludes,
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

const PAGES_MANIFEST = "https://cityscroll.org/artifact-manifest.json";
// A later commit whose served build already contains the deployed one.
const LATER_COMMIT = "1a7e4c0d".padEnd(40, "0");

/** Injected fetch answering a Pages artifact manifest, plus a virtual clock. */
function virtualManifest(shaFor) {
  let clock = 0;
  let requests = 0;
  return {
    fetchImpl: async () => {
      requests += 1;
      return new Response(JSON.stringify({ schema: "cityscroll.served-artifact-manifest.v1", source_commit_sha: shaFor(requests) }), { status: 200 });
    },
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    requests: () => requests,
  };
}

test("a Pages manifest that still names the previous build is waited out until it names the deployed commit", async () => {
  const manifest = virtualManifest((n) => (n <= 4 ? PREVIOUS_COMMIT : HEAD_COMMIT));
  const result = await verifyLiveDeployedCommit({
    expectedCommit: HEAD_COMMIT,
    healthEndpoint: PAGES_MANIFEST,
    commitField: "source_commit_sha",
    timeoutMs: 720_000,
    intervalMs: 10_000,
    fetchImpl: manifest.fetchImpl,
    sleep: manifest.sleep,
    now: manifest.now,
  });
  assert.equal(result.status, "reached");
  assert.equal(result.served_commit, HEAD_COMMIT);
  assert.equal(manifest.requests(), 4 + DEFAULT_CONFIRMATIONS);

  // Read from the default field, the same manifest never satisfies the wait.
  const wrongField = virtualManifest(() => HEAD_COMMIT);
  await assert.rejects(
    waitForDeployedCommit({ expectedCommit: HEAD_COMMIT, timeoutMs: 60_000, intervalMs: 10_000, fetchImpl: wrongField.fetchImpl, sleep: wrongField.sleep, now: wrongField.now }),
    { code: "deployed_commit_timeout", message: /last probe: no_commit_reported/ },
  );
});

test("a served build of a later commit counts only when descendants are allowed and it contains the deployed commit", async () => {
  const later = () => virtualManifest(() => LATER_COMMIT);
  const contains = (expected, served) => expected === HEAD_COMMIT && served === LATER_COMMIT;
  const base = {
    expectedCommit: HEAD_COMMIT,
    commitField: "source_commit_sha",
    timeoutMs: 720_000,
    intervalMs: 10_000,
    // The later commit counts as already known, so no case asks the remote for history.
    commitExists: () => true,
    refreshHistory: () => assert.fail("a known commit needs no history from the remote"),
  };

  const strict = later();
  await assert.rejects(
    waitForDeployedCommit({ ...base, includesCommit: contains, fetchImpl: strict.fetchImpl, sleep: strict.sleep, now: strict.now }),
    { code: "deployed_commit_timeout" },
    "without --accept-descendant only the exact commit is good enough",
  );

  const allowed = later();
  const reached = await waitForDeployedCommit({ ...base, acceptDescendants: true, includesCommit: contains, fetchImpl: allowed.fetchImpl, sleep: allowed.sleep, now: allowed.now });
  assert.equal(reached.commit, HEAD_COMMIT);
  assert.equal(reached.served_commit, LATER_COMMIT);

  const unrelated = later();
  await assert.rejects(
    waitForDeployedCommit({ ...base, acceptDescendants: true, includesCommit: () => false, fetchImpl: unrelated.fetchImpl, sleep: unrelated.sleep, now: unrelated.now }),
    { code: "deployed_commit_timeout", message: new RegExp(`last reported commit ${LATER_COMMIT}`) },
    "a served commit that does not contain the deployed one is never accepted",
  );
});

test("an unknown served commit gets one history refresh before it is judged", async () => {
  let refreshes = 0;
  let known = false;
  const manifest = virtualManifest(() => LATER_COMMIT);
  const reached = await waitForDeployedCommit({
    expectedCommit: HEAD_COMMIT,
    commitField: "source_commit_sha",
    acceptDescendants: true,
    timeoutMs: 720_000,
    intervalMs: 10_000,
    includesCommit: () => known,
    commitExists: (sha) => sha !== LATER_COMMIT || known,
    refreshHistory: () => { refreshes += 1; known = true; },
    fetchImpl: manifest.fetchImpl,
    sleep: manifest.sleep,
    now: manifest.now,
  });
  assert.equal(reached.served_commit, LATER_COMMIT);
  assert.equal(refreshes, 1, "the history is refreshed once for a newly seen commit, not on every probe");
});

test("commit inclusion is answered from this checkout's history", () => {
  assert.equal(commitIncludes(HEAD_COMMIT, HEAD_COMMIT), true);
  assert.equal(commitIncludes(ABSENT_COMMIT, HEAD_COMMIT), false);
  assert.equal(commitIncludes(HEAD_COMMIT, ABSENT_COMMIT), false);
  assert.equal(commitIncludes(HEAD_COMMIT, "not-a-commit"), false);
});

test("the command reads a named manifest field", async () => {
  const run = promisify(execFile);
  // The first answer names a commit no history contains, so the command asks
  // git to fetch main. This git records that request and refuses it: a slow
  // remote must not be able to use up the command's 20 seconds.
  const bin = mkdtempSync(join(tmpdir(), "deployed-commit-git-"));
  const fetches = join(bin, "fetches.log");
  writeFileSync(fetches, "");
  writeFileSync(join(bin, "git"), [
    "#!/bin/sh",
    'if [ "$1" = "fetch" ]; then echo "$*" >> "$GIT_FETCH_LOG"; exit 1; fi',
    'PATH="${PATH#*:}" exec git "$@"',
    "",
  ].join("\n"), { mode: 0o755 });
  const env = { ...process.env, GITHUB_SHA: "", GIT_FETCH_LOG: fetches, PATH: `${bin}${delimiter}${process.env.PATH}` };
  const manifest = await stubHealthEndpoint([{ body: { source_commit_sha: PREVIOUS_COMMIT } }, { body: { source_commit_sha: HEAD_COMMIT } }]);
  try {
    const passed = await run(process.execPath, [
      TOOL, "--expected-commit", HEAD_COMMIT, "--health-url", manifest.url, "--commit-field", "source_commit_sha",
      "--accept-descendant", "--interval-seconds", "0.02", "--timeout-seconds", "20",
    ], { env });
    assert.match(passed.stdout, new RegExp(`^live endpoint serves deployed commit ${HEAD_COMMIT} after 4 probes`));
    const asked = readFileSync(fetches, "utf8").trim().split("\n");
    assert.equal(asked.length, 1, "an unknown served commit is looked up once");
    assert.match(asked[0], /origin main$/);
  } finally {
    await manifest.close();
    rmSync(bin, { recursive: true, force: true });
  }
});

test("the deploy workflow waits for Pages to serve its commit before any live page check", () => {
  const workflow = readFileSync(resolve(ROOT, ".github/workflows/deploy-worker.yml"), "utf8");
  const smokeJob = workflow.slice(workflow.indexOf("\n  smoke:"));
  const pagesIndex = smokeJob.indexOf(`--health-url ${PAGES_MANIFEST}`);
  assert.ok(pagesIndex >= 0, "the smoke job must wait on the served Pages manifest");
  for (const check of ["tools/live_url_smoke.mjs", "test/functional/27_project_connections_live.py", "test/functional/20_demo_links.py"]) {
    const checkIndex = smokeJob.indexOf(check);
    assert.ok(checkIndex > pagesIndex, `${check} must run after Pages serves the deployed commit`);
  }

  const lineStart = smokeJob.lastIndexOf("\n", pagesIndex);
  const pagesLine = smokeJob.slice(lineStart, smokeJob.indexOf("\n", pagesIndex));
  assert.match(pagesLine, /node tools\/wait_for_live_deployed_commit\.mjs --expected-commit "\$GITHUB_SHA"/);
  assert.match(pagesLine, /--commit-field source_commit_sha/);
  assert.match(pagesLine, /--accept-descendant/, "Pages may skip a queued build and serve a later commit that contains this one");
  const timeoutSeconds = Number(pagesLine.match(/--timeout-seconds (\d+)/)?.[1]);
  const intervalSeconds = Number(pagesLine.match(/--interval-seconds (\d+)/)?.[1]);
  assert.ok(timeoutSeconds > 0 && intervalSeconds > 0, "the Pages wait must state an explicit bound and interval");

  const pagesStep = smokeJob.slice(smokeJob.lastIndexOf("- name:", pagesIndex), pagesIndex);
  assert.doesNotMatch(pagesStep, /continue-on-error|if:/, "the Pages wait must not be skippable or allowed to fail silently");
  assert.match(pagesStep, /CITYSCROLL_LIVE_CHECK: deployed-commit/);

  const [, budget] = JSON.parse(readFileSync(resolve(ROOT, "tools/test_network.json"), "utf8")).node["wait_for_live_deployed_commit.mjs"];
  assert.ok(budget >= Math.ceil(timeoutSeconds / intervalSeconds), "the request budget must cover the whole Pages wait");

  const waits = [...smokeJob.matchAll(/wait_for_live_deployed_commit\.mjs[^\n]*--timeout-seconds (\d+)/g)].map((m) => Number(m[1]));
  const jobTimeoutMinutes = Number(smokeJob.match(/timeout-minutes: (\d+)/)?.[1]);
  assert.ok(waits.reduce((a, b) => a + b, 0) < jobTimeoutMinutes * 60, "both waits must end before the job is cancelled, so their message is the one reported");
});
