import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  assessLiveness,
  assessPullRequest,
  formatBlockerComment,
  isCanaryCandidate,
  isManagedAutomationPullRequest,
  mergeState,
  runGuard,
} from "../tools/merge_pipeline_guard.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/merge_pipeline_guard.json", import.meta.url), "utf8"));
const now = new Date("2026-08-15T12:40:00.000Z").getTime();

test("dry-run detects a safely updateable behind PR without treating it as conflicting", () => {
  const result = assessPullRequest(fixture.pulls[0], {
    now,
    repository: "cityscroll/cityscroll-app",
    stallMinutes: 30,
  });
  assert.equal(result.state, "BEHIND");
  assert.equal(result.shouldUpdate, true);
  assert.equal(result.shouldComment, false);
});

test("dry-run detects a conflicting PR and never schedules an update", () => {
  const pr = fixture.pulls[1];
  assert.equal(mergeState(pr), "CONFLICTING");
  const result = assessPullRequest(pr, { now, repository: "cityscroll/cityscroll-app" });
  assert.equal(result.shouldUpdate, false);
  assert.equal(result.shouldComment, true);
  assert.match(formatBlockerComment(pr, result), /CONFLICTING/);
});

test("blocked and dirty merge states are loud blockers", () => {
  for (const state of ["blocked", "dirty"]) {
    const pr = { ...fixture.pulls[0], mergeable_state: state };
    const result = assessPullRequest(pr, { now, repository: "cityscroll/cityscroll-app" });
    assert.equal(result.shouldUpdate, false);
    assert.equal(result.shouldComment, true);
  }
});

test("only repository-owned scheduled producer branches are managed automation", () => {
  assert.equal(isManagedAutomationPullRequest({ head: { ref: "automation/connected-history-cycle" } }), true);
  assert.equal(isManagedAutomationPullRequest({ head: { ref: "data/first-class-refresh-20261103" } }), true);
  assert.equal(isManagedAutomationPullRequest({ head: { ref: "card/public-feature" } }), false);
});

test("dry-run detects a clean PR that has remained unmerged past the threshold", () => {
  const result = assessPullRequest(fixture.pulls[2], {
    now,
    repository: "cityscroll/cityscroll-app",
    stallMinutes: 30,
  });
  assert.equal(result.state, "CLEAN");
  assert.equal(result.aged, true);
  assert.equal(result.shouldComment, true);
});

test("liveness canary is stale when eligible PRs exist and main's tip is old", () => {
  const result = assessLiveness(fixture.main_tip, fixture.pulls, { now, canaryMinutes: 30 });
  assert.equal(result.candidateCount, 3);
  assert.equal(result.ageMinutes, 40);
  assert.equal(result.stale, true);
  assert.equal(isCanaryCandidate(fixture.pulls[0]), true);
});

test("workflow fixture mode is a write-free dry-run", () => {
  const output = execFileSync(
    process.execPath,
    ["tools/merge_pipeline_guard.mjs", "--dry-run", "--fixture", "test/fixtures/merge_pipeline_guard.json", "--now", "2026-08-15T12:40:00.000Z"],
    { encoding: "utf8" },
  );
  const report = JSON.parse(output);
  assert.deepEqual(report.updates, [101]);
  assert.deepEqual(report.comments.map((comment) => comment.number), [102, 103]);
  assert.equal(report.canary.stale, true);
});

test("repeated live evaluations update one marker comment instead of duplicating it", async () => {
  const comments = [];
  let creates = 0;
  let updates = 0;
  const api = {
    listOpenPulls: async () => [fixture.pulls[1]],
    getBranch: async () => ({ commit: { commit: { committer: { date: "2026-08-15T12:39:00.000Z" } } } }),
    getChecks: async () => ({ check_runs: [] }),
    getStatus: async () => ({ statuses: [] }),
    listReviews: async () => [],
    listComments: async () => comments,
    createComment: async (number, body) => { creates += 1; comments.push({ id: number, body }); },
    updateComment: async (id, body) => { updates += 1; comments[0] = { id, body }; },
    updateBranch: async () => { throw new Error("not expected"); },
    clearAutomationMergeIntent: async () => { throw new Error("not expected"); },
  };
  const options = { api, now, repository: "cityscroll/cityscroll-app", log: () => {} };
  await runGuard(options);
  await runGuard(options);
  assert.equal(creates, 1);
  assert.equal(updates, 0);
  assert.equal(comments.length, 1);
});

test("a failing automation head is disarmed once and keeps a durable receipt", async () => {
  const comments = [];
  const disabled = [];
  const pr = {
    ...fixture.pulls[0],
    node_id: "PR_node_automation",
    mergeable_state: "BLOCKED",
    auto_merge: { enabled_at: "2026-08-15T12:00:00Z" },
    head: { ...fixture.pulls[0].head, ref: "automation/connected-history-cycle" },
  };
  const api = {
    listOpenPulls: async () => [pr],
    getBranch: async () => ({ commit: { commit: { committer: { date: "2026-08-15T12:39:00.000Z" } } } }),
    getChecks: async () => ({ check_runs: [{ name: "Required CI", status: "completed", conclusion: "failure" }] }),
    getStatus: async () => ({ statuses: [] }),
    listReviews: async () => [],
    listComments: async () => comments,
    createComment: async (number, body) => { comments.push({ id: number, body }); },
    updateComment: async (id, body) => { comments[0] = { id, body }; },
    updateBranch: async () => { throw new Error("not expected"); },
    clearAutomationMergeIntent: async (nodeId) => { disabled.push(nodeId); return { dequeued: true }; },
  };

  const result = await runGuard({ api, now, repository: "cityscroll/cityscroll-app", log: () => {} });
  assert.deepEqual(disabled, ["PR_node_automation"]);
  assert.equal(result.evaluations[0].autoMergeDisabled, true);
  assert.match(comments[0].body, /Automatic merge was disabled/);
  assert.match(comments[0].body, /next scheduled run rebuilds from current `main`/);

  pr.auto_merge = null;
  const repeated = await runGuard({ api, now, repository: "cityscroll/cityscroll-app", log: () => {} });
  assert.deepEqual(disabled, ["PR_node_automation"], "an already-disarmed head is not mutated again");
  assert.equal(repeated.evaluations[0].automationFailing, true);
  assert.match(comments[0].body, /Automatic merge remains disabled/);
  assert.match(comments[0].body, /next scheduled run rebuilds from current `main`/);
});

test("failing checks never revoke merge intent from an ordinary contributor branch", async () => {
  let disabled = false;
  const pr = {
    ...fixture.pulls[0],
    node_id: "PR_node_contributor",
    mergeable_state: "BLOCKED",
    auto_merge: { enabled_at: "2026-08-15T12:00:00Z" },
    head: { ...fixture.pulls[0].head, ref: "card/public-feature" },
  };
  const api = {
    listOpenPulls: async () => [pr],
    getBranch: async () => ({ commit: { commit: { committer: { date: "2026-08-15T12:39:00.000Z" } } } }),
    getChecks: async () => ({ check_runs: [{ name: "Required CI", status: "completed", conclusion: "failure" }] }),
    getStatus: async () => ({ statuses: [] }),
    listReviews: async () => [],
    listComments: async () => [],
    createComment: async () => {},
    updateComment: async () => {},
    updateBranch: async () => {},
    clearAutomationMergeIntent: async () => { disabled = true; },
  };

  await runGuard({ api, now, repository: "cityscroll/cityscroll-app", log: () => {} });
  assert.equal(disabled, false);
});

test("workflow uses narrow permissions and guarded update semantics", () => {
  const workflow = readFileSync(new URL("../.github/workflows/merge-pipeline-guard.yml", import.meta.url), "utf8");
  const tool = readFileSync(new URL("../tools/merge_pipeline_guard.mjs", import.meta.url), "utf8");
  assert.match(workflow, /checks: read/);
  assert.match(workflow, /statuses: read/);
  assert.match(workflow, /issues: write/);
  assert.match(workflow, /pull-requests: write/);
  assert.match(tool, /expected_head_sha/);
  assert.match(tool, /isInMergeQueue/);
  assert.match(tool, /dequeuePullRequest/);
  assert.match(tool, /disablePullRequestAutoMerge/);
  assert.match(tool, /listCommitPulls: \(sha\) => \{/);
  assert.match(tool, /\/commits\/\$\{encodeURIComponent\(sha\)\}\/pulls\?per_page=\$\{LANDING_PAGE_BOUND\}/);
  assert.doesNotMatch(tool, /paginate\(`\/commits\//);
  assert.doesNotMatch(`${workflow}\n${tool}`, /force\s*:\s*true/i);
});

const REPRO_TIP = "46b90094a4d0e6fca76340e0c2336663e1c9cdea";
const REPRO_NOW = Date.parse("2026-12-14T00:36:55Z");
const REPRO_COMMITTED_AT = "2026-12-13T23:59:37Z";
const REPRO_MERGED_AT = "2026-12-14T00:08:51Z";
const REPRO_REPOSITORY = "cityscroll/cityscroll-app";

function reproAssociatedPull(overrides = {}) {
  return {
    number: 3546,
    state: "closed",
    merged_at: REPRO_MERGED_AT,
    merge_commit_sha: REPRO_TIP,
    base: { ref: "main", repo: { full_name: REPRO_REPOSITORY } },
    ...overrides,
  };
}

function reproReadyPull() {
  return {
    number: 3601,
    state: "open",
    draft: false,
    base: { ref: "main" },
    head: { sha: "open-head", ref: "card/example", repo: { full_name: REPRO_REPOSITORY } },
    mergeable: true,
    mergeable_state: "clean",
    created_at: "2026-12-14T00:20:00Z",
  };
}

function reproApi({
  committedAt = REPRO_COMMITTED_AT,
  omitCommitDate = false,
  sha = REPRO_TIP,
  associated = [reproAssociatedPull()],
  openPulls = [reproReadyPull()],
  commitPullsError = null,
} = {}) {
  const calls = { commitPulls: 0, updateBranch: 0, createComment: 0, updateComment: 0, clear: 0 };
  const api = {
    listOpenPulls: async () => openPulls,
    getBranch: async () => ({
      commit: { sha, commit: { committer: omitCommitDate ? {} : { date: committedAt } } },
    }),
    listCommitPulls: async (requestedSha) => {
      calls.commitPulls += 1;
      assert.equal(requestedSha, sha);
      if (commitPullsError) throw commitPullsError;
      return associated;
    },
    getChecks: async () => { throw new Error("checks are not part of the landing-time read"); },
    getStatus: async () => { throw new Error("statuses are not part of the landing-time read"); },
    listReviews: async () => { throw new Error("reviews are not part of the landing-time read"); },
    listComments: async () => { throw new Error("comments are not part of the landing-time read"); },
    createComment: async () => { calls.createComment += 1; },
    updateComment: async () => { calls.updateComment += 1; },
    updateBranch: async () => { calls.updateBranch += 1; },
    clearAutomationMergeIntent: async () => { calls.clear += 1; },
  };
  return { api, calls };
}

function assertNoMutations(calls) {
  assert.equal(calls.updateBranch, 0);
  assert.equal(calls.createComment, 0);
  assert.equal(calls.updateComment, 0);
  assert.equal(calls.clear, 0);
}

test("verified main landing time clears a queued commit whose committer date is older than 30 minutes", async () => {
  const { api, calls } = reproApi();
  const logs = [];
  const result = await runGuard({
    api,
    now: REPRO_NOW,
    repository: REPRO_REPOSITORY,
    log: (line) => logs.push(line),
  });
  assert.equal(calls.commitPulls, 1);
  assertNoMutations(calls);
  assert.equal(result.failed, false);
  assert.equal(result.canary.stale, false);
  assert.equal(result.canary.unknown, false);
  assert.equal(result.canary.candidateCount, 1);
  assert.equal(result.canary.mainTipAt, REPRO_COMMITTED_AT);
  assert.equal(result.canary.landingAt, REPRO_MERGED_AT);
  assert.equal(result.canary.ageMinutes, 28);
  assert.doesNotMatch(logs.join("\n"), /Merge pipeline liveness/);
});

test("a verified landing older than 30 minutes is still a stall", async () => {
  const mergedAt = "2026-12-14T00:00:00Z";
  const { api, calls } = reproApi({ associated: [reproAssociatedPull({ merged_at: mergedAt })] });
  const logs = [];
  const result = await runGuard({
    api,
    now: REPRO_NOW,
    repository: REPRO_REPOSITORY,
    log: (line) => logs.push(line),
  });
  assert.equal(calls.commitPulls, 1);
  assertNoMutations(calls);
  assert.equal(result.canary.landingAt, mergedAt);
  assert.equal(result.canary.ageMinutes, 36);
  assert.equal(result.canary.stale, true);
  assert.equal(result.failed, true);
  assert.match(logs.join("\n"), /::error title=Merge pipeline liveness::/);
});

test("landing evidence that is not an exact fresh main merge keeps the committer-date stall", async () => {
  const cases = [
    ["mismatched target", [reproAssociatedPull({ base: { ref: "develop", repo: { full_name: REPRO_REPOSITORY } } })]],
    ["mismatched sha", [reproAssociatedPull({ merge_commit_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" })]],
    ["mismatched repository", [reproAssociatedPull({ base: { ref: "main", repo: { full_name: "other/cityscroll-app" } } })]],
    ["missing timestamp", [reproAssociatedPull({ merged_at: null })]],
    ["invalid timestamp", [reproAssociatedPull({ merged_at: "not-a-timestamp" })]],
    ["future timestamp", [reproAssociatedPull({ merged_at: "2026-12-14T00:37:00Z" })]],
    ["stale timestamp before the commit", [reproAssociatedPull({ merged_at: "2026-12-13T23:50:00Z" })]],
    ["ambiguous exact matches", [reproAssociatedPull(), reproAssociatedPull({ number: 3547 })]],
    ["saturated page", Array.from({ length: 100 }, (_, index) => reproAssociatedPull({ number: 3000 + index }))],
    ["non-array payload", { items: [reproAssociatedPull()] }],
  ];
  for (const [label, associated] of cases) {
    const { api, calls } = reproApi({ associated });
    const logs = [];
    const result = await runGuard({
      api,
      now: REPRO_NOW,
      repository: REPRO_REPOSITORY,
      log: (line) => logs.push(line),
    });
    assert.equal(calls.commitPulls, 1, label);
    assertNoMutations(calls);
    assert.equal(result.canary.landingAt, undefined, label);
    assert.equal(result.canary.mainTipAt, REPRO_COMMITTED_AT, label);
    assert.equal(result.canary.ageMinutes, 37, label);
    assert.equal(result.canary.stale, true, label);
    assert.equal(result.failed, true, label);
    assert.match(logs.join("\n"), /::error title=Merge pipeline liveness::/, label);
    assert.doesNotMatch(logs.join("\n"), /could not determine the main tip commit time/, label);
  }
});

test("an API failure while reading landing time keeps the committer-date stall", async () => {
  const { api, calls } = reproApi({ commitPullsError: new Error("GitHub API 502 GET /commits/46b90094a4d0e6fca76340e0c2336663e1c9cdea/pulls") });
  const logs = [];
  const result = await runGuard({
    api,
    now: REPRO_NOW,
    repository: REPRO_REPOSITORY,
    log: (line) => logs.push(line),
  });
  assert.equal(calls.commitPulls, 1);
  assertNoMutations(calls);
  assert.equal(result.canary.ageMinutes, 37);
  assert.equal(result.canary.stale, true);
  assert.equal(result.failed, true);
  assert.match(logs.join("\n"), /::error title=Merge pipeline liveness::/);
  assert.doesNotMatch(logs.join("\n"), /could not determine the main tip commit time/);
});

test("landing time is not requested without a stale canary candidate", async () => {
  const fresh = reproApi({ committedAt: "2026-12-14T00:20:00Z" });
  const freshResult = await runGuard({
    api: fresh.api,
    now: REPRO_NOW,
    repository: REPRO_REPOSITORY,
    log: () => {},
  });
  assert.equal(fresh.calls.commitPulls, 0);
  assert.equal(freshResult.canary.stale, false);
  assert.equal(freshResult.canary.ageMinutes, 16);

  const idle = reproApi({ openPulls: [] });
  const idleResult = await runGuard({
    api: idle.api,
    now: REPRO_NOW,
    repository: REPRO_REPOSITORY,
    log: () => {},
  });
  assert.equal(idle.calls.commitPulls, 0);
  assert.equal(idleResult.canary.candidateCount, 0);
  assert.equal(idleResult.canary.stale, false);
  assert.equal(idleResult.failed, false);

  const unknown = reproApi({ omitCommitDate: true });
  const logs = [];
  const unknownResult = await runGuard({
    api: unknown.api,
    now: REPRO_NOW,
    repository: REPRO_REPOSITORY,
    log: (line) => logs.push(line),
  });
  assert.equal(unknown.calls.commitPulls, 0);
  assert.equal(unknownResult.canary.unknown, true);
  assert.equal(unknownResult.canary.stale, false);
  assert.equal(unknownResult.failed, false);
  assert.match(logs.join("\n"), /warning: liveness canary could not determine the main tip commit time/);
});

test("an unrelated open pull request does not make one exact main merge ambiguous", async () => {
  const { api, calls } = reproApi({
    associated: [
      reproAssociatedPull({ number: 3500, state: "open", merged_at: null, merge_commit_sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }),
      reproAssociatedPull(),
    ],
  });
  const result = await runGuard({
    api,
    now: REPRO_NOW,
    repository: REPRO_REPOSITORY,
    log: () => {},
  });
  assert.equal(calls.commitPulls, 1);
  assertNoMutations(calls);
  assert.equal(result.canary.stale, false);
  assert.equal(result.canary.ageMinutes, 28);
});

test("dry-run uses verified landing time and still performs no writes", async () => {
  const { api, calls } = reproApi();
  const logs = [];
  const result = await runGuard({
    api,
    now: REPRO_NOW,
    dryRun: true,
    repository: REPRO_REPOSITORY,
    log: (line) => logs.push(line),
  });
  assert.equal(calls.commitPulls, 1);
  assertNoMutations(calls);
  assert.equal(result.failed, false);
  assert.equal(result.canary.ageMinutes, 28);
  assert.equal(result.canary.stale, false);
  assert.doesNotMatch(logs.join("\n"), /::error title=Merge pipeline liveness::/);
});

test("site-node CI enrolls the merge pipeline guard test by the existing test glob", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const stepAt = ci.indexOf("name: Site unit tests");
  assert.ok(stepAt >= 0);
  const step = ci.slice(stepAt, ci.indexOf("- name:", stepAt + 1));
  assert.match(step, /test\/\*\.test\.mjs/);
  assert.match("test/merge_pipeline_guard.test.mjs", /^test\/[^/]+\.test\.mjs$/);
  assert.doesNotMatch(step, /merge_pipeline_guard/);
});

test("scheduled guard verifies the live merge-queue policy against the checked-in file", () => {
  const workflow = readFileSync(new URL("../.github/workflows/merge-pipeline-guard.yml", import.meta.url), "utf8");
  const applyTool = readFileSync(new URL("../tools/apply_merge_queue_policy.mjs", import.meta.url), "utf8");
  // The drift check shells out to `gh`, so the step must hand it a token.
  assert.match(
    workflow,
    /Verify merge-queue policy is applied\n\s+env:\n\s+GH_TOKEN: \$\{\{ github\.token \}\}\n\s+run: node tools\/apply_merge_queue_policy\.mjs --check/,
  );
  // The check is compare-only; the scheduled guard must never mutate the ruleset.
  assert.match(applyTool, /--check/);
  assert.match(applyTool, /process\.exit\(1\)/);
});
