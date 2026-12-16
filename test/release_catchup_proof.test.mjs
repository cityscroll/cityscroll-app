import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  CLOUDFLARE_PAGES_BOUNDARY,
  CLOUDFLARE_WORKER_BOUNDARY,
  buildDeploymentHealthReceipt,
} from "../tools/deployment_health_receipt.mjs";
import {
  REQUIRED_EXACT_IDENTIFIERS,
  commitContains,
  proveReleaseCatchup,
} from "../tools/release_catchup_proof.mjs";
const ANCHOR_SOURCE = readFileSync(new URL("../worker/src/checkbook_lifecycle.mjs", import.meta.url), "utf8");

const OLD = "a1".repeat(20);
const WAITING = "b2".repeat(20);
const NEXT = "c3".repeat(20);
const COVER = "d4".repeat(20);
const UNRELATED = "e5".repeat(20);
const OBSERVED_AT = "2026-12-16T19:42:00.000Z";
const HASH = "ab".repeat(32);

const ANCESTRY = {
  [WAITING]: [OLD],
  [NEXT]: [WAITING],
  [COVER]: [NEXT],
  [UNRELATED]: ["ff".repeat(20)],
};

function jobs({ canary = "skipped", data = "success", deploy = "success", smoke = "success", pages = "success" } = {}) {
  return [
    { role: "worker_deploy", conclusion: deploy },
    { role: "pages_deploy", conclusion: pages },
    { role: "live_smoke", conclusion: smoke },
    { role: "canary", conclusion: canary },
    { role: "data_publication", conclusion: data },
  ];
}

function receiptsFor(commit) {
  return [
    buildDeploymentHealthReceipt({
      boundary: CLOUDFLARE_PAGES_BOUNDARY,
      pipeline: "deploy-cloudflare-pages",
      mergedSourceSha: commit,
      deployedCommitSha: commit,
      artifactType: "pages-artifact-hash",
      artifactValue: HASH,
      deploymentId: `pages-${commit.slice(0, 8)}`,
      deploymentUrl: "https://example.invalid/pages",
      providerStatus: "success",
      guardResults: [{ name: "wrangler_pages_deploy", status: "PASS" }],
      observedAt: OBSERVED_AT,
    }),
    buildDeploymentHealthReceipt({
      boundary: CLOUDFLARE_WORKER_BOUNDARY,
      pipeline: "deploy-worker",
      mergedSourceSha: commit,
      deployedCommitSha: commit,
      artifactType: "worker-commit",
      artifactValue: commit,
      deploymentId: `worker-${commit.slice(0, 8)}`,
      deploymentUrl: "https://example.invalid/worker",
      providerStatus: "success",
      guardResults: [{ name: "wrangler_worker_deploy", status: "PASS" }],
      observedAt: OBSERVED_AT,
    }),
  ];
}

function live(commit) {
  return {
    commit,
    status: "pass",
    exact_identifiers: {
      CT107120258801626: "pass",
      "07124E0044001": "pass",
    },
  };
}

function run(id, commit, conclusion, created, extra = {}) {
  return {
    id,
    head_sha: commit,
    conclusion,
    status: conclusion === "queued" ? "queued" : "completed",
    created_at: created,
    jobs: jobs(extra),
    ...extra,
  };
}

test("exact identifier smoke coverage stays on the public contract anchor", () => {
  assert.deepEqual([...REQUIRED_EXACT_IDENTIFIERS], ["CT107120258801626", "07124E0044001"]);
  assert.match(ANCHOR_SOURCE, /contract_id:\s*"CT107120258801626"/);
  assert.match(ANCHOR_SOURCE, /pin:\s*"07124E0044001"/);
});

test("worker-deploy queue keeps pending runs cancellable only by a newer run", () => {
  const workflow = readFileSync(new URL("../.github/workflows/deploy-worker.yml", import.meta.url), "utf8");
  assert.match(workflow, /group:\s*worker-deploy/);
  assert.match(workflow, /cancel-in-progress:\s*false/);
});

test("incident sequence: a descendant recovers superseded commits and the older healthy commit is not a new release", () => {
  const proof = proveReleaseCatchup({
    headSha: NEXT,
    priorProductionSha: OLD,
    ancestry: ANCESTRY,
    observedAt: OBSERVED_AT,
    liveHealth: live(COVER),
    receipts: receiptsFor(COVER),
    runs: [
      run("older", OLD, "success", "2026-12-16T16:25:50.000Z"),
      run("waiting", WAITING, "cancelled", "2026-12-16T17:07:05.000Z"),
      run("next", NEXT, "cancelled", "2026-12-16T18:37:32.000Z"),
      run("cover", COVER, "success", "2026-12-16T19:27:52.000Z"),
    ],
  });
  assert.equal(proof.status, "recovered");
  assert.equal(proof.new_live_release, true);
  assert.equal(proof.covering_commit, COVER);
  assert.equal(proof.production_commit, COVER);
  assert.equal(commitContains(ANCESTRY, COVER, NEXT), true);
  assert.deepEqual(proof.covered_commits.sort(), [NEXT, WAITING].sort());
  assert.equal(proof.runs.find((row) => row.id === "older").counts_as_new_live_release, false);
  assert.equal(proof.runs.find((row) => row.id === "waiting").terminal, "superseded");
  assert.equal(proof.runs.find((row) => row.id === "cover").terminal, "recovered");
});

test("an unchanged older healthy commit is not a new live release", () => {
  const proof = proveReleaseCatchup({
    headSha: NEXT,
    priorProductionSha: OLD,
    ancestry: ANCESTRY,
    observedAt: OBSERVED_AT,
    liveHealth: live(OLD),
    receipts: receiptsFor(OLD),
    runs: [
      run("older", OLD, "success", "2026-12-16T16:25:50.000Z"),
      run("next", NEXT, "cancelled", "2026-12-16T18:37:32.000Z"),
      run("queued-cover", COVER, "queued", "2026-12-16T19:27:52.000Z"),
    ],
  });
  assert.equal(proof.new_live_release, false);
  assert.equal(proof.status, "superseded");
  assert.equal(proof.runs.find((row) => row.id === "older").terminal, "older-healthy");
  assert.match(proof.reason, /unchanged older healthy commit/);
});

test("a queued job, cancelled run, stale receipt, failing canary, and partial publication cannot count", () => {
  const queued = proveReleaseCatchup({
    headSha: COVER,
    priorProductionSha: OLD,
    ancestry: ANCESTRY,
    observedAt: OBSERVED_AT,
    liveHealth: live(COVER),
    receipts: receiptsFor(COVER),
    runs: [run("queued", COVER, "queued", "2026-12-16T19:27:52.000Z")],
  });
  assert.equal(queued.new_live_release, false);
  assert.equal(queued.runs[0].terminal, "queued");

  const cancelled = proveReleaseCatchup({
    headSha: COVER,
    priorProductionSha: OLD,
    ancestry: ANCESTRY,
    observedAt: OBSERVED_AT,
    liveHealth: live(OLD),
    receipts: receiptsFor(OLD),
    runs: [run("stopped", COVER, "cancelled", "2026-12-16T19:27:52.000Z")],
  });
  assert.equal(cancelled.new_live_release, false);
  assert.equal(cancelled.status, "stopped");

  const stale = proveReleaseCatchup({
    headSha: COVER,
    priorProductionSha: OLD,
    ancestry: ANCESTRY,
    observedAt: OBSERVED_AT,
    liveHealth: live(OLD),
    receipts: receiptsFor(OLD),
    runs: [run("stale", COVER, "success", "2026-12-16T19:27:52.000Z")],
  });
  assert.equal(stale.new_live_release, false);
  assert.equal(stale.runs[0].terminal, "stale");

  const canary = proveReleaseCatchup({
    headSha: COVER,
    priorProductionSha: OLD,
    ancestry: ANCESTRY,
    observedAt: OBSERVED_AT,
    liveHealth: live(COVER),
    receipts: receiptsFor(COVER),
    runs: [run("canary", COVER, "success", "2026-12-16T19:27:52.000Z", { canary: "failure" })],
  });
  assert.equal(canary.new_live_release, false);
  assert.equal(canary.status, "incomplete");
  assert.match(canary.reason, /failing canary/);

  const partial = proveReleaseCatchup({
    headSha: COVER,
    priorProductionSha: OLD,
    ancestry: ANCESTRY,
    observedAt: OBSERVED_AT,
    liveHealth: live(COVER),
    receipts: receiptsFor(COVER),
    runs: [run("partial", COVER, "success", "2026-12-16T19:27:52.000Z", { data: "partial" })],
  });
  assert.equal(partial.new_live_release, false);
  assert.match(partial.reason, /partially published data/);
});

test("a successful commit that does not contain the candidate is not a covering descendant", () => {
  const proof = proveReleaseCatchup({
    headSha: NEXT,
    priorProductionSha: OLD,
    ancestry: ANCESTRY,
    observedAt: OBSERVED_AT,
    liveHealth: live(UNRELATED),
    receipts: receiptsFor(UNRELATED),
    runs: [
      run("side", UNRELATED, "success", "2026-12-16T19:27:52.000Z"),
      run("next", NEXT, "cancelled", "2026-12-16T18:37:32.000Z"),
    ],
  });
  assert.equal(proof.new_live_release, false);
  assert.equal(proof.covering_commit, null);
  assert.equal(proof.runs.find((row) => row.id === "side").counts_as_new_live_release, true);
  assert.ok(proof.uncovered_commits.includes(NEXT));
});

test("missing exact identifier probes keep a otherwise successful descendant incomplete", () => {
  const health = live(COVER);
  delete health.exact_identifiers["07124E0044001"];
  const proof = proveReleaseCatchup({
    headSha: COVER,
    priorProductionSha: OLD,
    ancestry: ANCESTRY,
    observedAt: OBSERVED_AT,
    liveHealth: health,
    receipts: receiptsFor(COVER),
    runs: [run("cover", COVER, "success", "2026-12-16T19:27:52.000Z")],
  });
  assert.equal(proof.new_live_release, false);
  assert.match(proof.reason, /07124E0044001/);
});
