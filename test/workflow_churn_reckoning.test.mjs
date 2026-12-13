import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("background schedules avoid 10-minute / hourly fixture churn under the org runner cap", () => {
  const guard = read(".github/workflows/merge-pipeline-guard.yml");
  assert.doesNotMatch(guard, /cron:\s*["']\*\/10 /);
  assert.match(guard, /cron:\s*["']0 \* \* \* \*["']/);

  const flywheel = read(".github/workflows/multi-flywheel.yml");
  assert.doesNotMatch(flywheel, /cron:\s*["']17 \* \* \* \*["']/);
  assert.match(flywheel, /cron:\s*["']17 4 \* \* \*["']/);

  const probe = read(".github/workflows/near-you-synthetic-probe.yml");
  const probeCrons = probe.match(/^\s*-\s*cron:/gm) || [];
  assert.equal(probeCrons.length, 1, "near-you synthetic probe should run once daily off-peak");
});

test("near-you synthetic probe does not start a second CI run for its aggregate pull request", () => {
  const probe = read(".github/workflows/near-you-synthetic-probe.yml");
  const ci = read(".github/workflows/ci.yml");
  const pullRequest = ci.match(/^on:\n[\s\S]*?\n\nconcurrency:/m)?.[0] || "";
  assert.match(pullRequest, /pull_request:/);
  assert.match(pullRequest, /types:\s*\[opened,\s*synchronize,\s*reopened\]/);
  assert.match(pullRequest, /paths-ignore:[\s\S]*site\/changelog-data\.json/);
  assert.doesNotMatch(pullRequest, /docs\//);
  assert.match(pullRequest, /merge_group:/);
  // The shared read-model job may sit in `needs` between the public name and
  // the merge-group skip. The skip itself stays on this always-on PR job.
  const retainedJourneys = ci.match(
    /name: Retained browser journeys\n(?:    needs:.*\n)?    if: always\(\) && github\.event_name != 'merge_group'/,
  );
  assert.ok(retainedJourneys, "retained browser journeys keep the merge-group skip");
  assert.match(ci, /name: Functional browser tests/);

  // An unchanged aggregate records changed=false and never reaches the pull
  // request. A created pull request is `opened`; a later slot on the same
  // branch is `synchronize`. Both are native ci.yml events. Reopen stays
  // covered even though this publisher does not close and reopen.
  const unchangedAt = probe.indexOf('echo "changed=false"');
  const openOrUpdateAt = probe.indexOf("peter-evans/create-pull-request@v8");
  const mergeAt = probe.indexOf('gh pr merge "$PROBE_PR" --auto --match-head-commit "$PROBE_HEAD"');
  assert.ok(unchangedAt > 0 && unchangedAt < openOrUpdateAt, "no-change exits before any pull request");
  assert.ok(openOrUpdateAt < mergeAt, "exact-head auto-merge follows the pull request");
  assert.match(probe, /steps\.generated\.outputs\.changed == 'true'/);
  assert.match(probe, /steps\.probe-pr\.outputs\.pull-request-number != ''/);
  assert.match(probe, /PROBE_HEAD: \$\{\{ steps\.probe-pr\.outputs\.pull-request-head-sha \}\}/);
  assert.match(probe, /secrets\.REFRESH_PR_TOKEN/);
  assert.match(probe, /near-you-synthetic-probe-slot/);
  assert.match(probe, /field-vitals-synthetic-aggregate\.json/);

  const explicitDispatches = probe.match(/gh workflow run ci\.yml/g) || [];
  assert.equal(explicitDispatches.length, 0);
  assert.doesNotMatch(probe, /gh workflow run[^\n]*--ref/);
  assert.doesNotMatch(probe, /gh run (?:watch|list|view|cancel)/);
  assert.doesNotMatch(probe, /cancel-in-progress:\s*true/);

  // Measured duplicate on 412fc5ed8: one native pull_request run and one
  // workflow_dispatch of the same head. The publisher no longer adds the
  // second start.
  const before = { nativePullRequestRuns: 1, explicitDispatches: 1 };
  const after = { nativePullRequestRuns: 1, explicitDispatches: explicitDispatches.length };
  assert.equal(before.nativePullRequestRuns + before.explicitDispatches, 2);
  assert.equal(after.nativePullRequestRuns + after.explicitDispatches, 1);
});

test("push:main workflows ignore docs-only merges and bound stale-PR reruns", () => {
  const rerun = read(".github/workflows/rerun-stale-pr-checks.yml");
  assert.match(rerun, /paths-ignore:[\s\S]*?-\s*["']docs\/\*\*["']/);
  assert.match(rerun, /MAX_RERUNS_PER_PUSH\s*=\s*3/);
  assert.doesNotMatch(rerun, /conclusion === "cancelled"/);

  const pages = read(".github/workflows/deploy-cloudflare-pages.yml");
  assert.match(pages, /push:\n\s+branches:\s*\[main\]\n\s+paths-ignore:[\s\S]*?-\s*["']docs\/\*\*["']/);
});

test("full-history auxiliary workflows use blobless partial clone", () => {
  for (const wf of [
    ".github/workflows/architecture-reconciliation.yml",
    ".github/workflows/update-changelog.yml",
    ".github/workflows/first-class-refresh.yml",
    ".github/workflows/time-travel.yml",
  ]) {
    const body = read(wf);
    assert.match(body, /fetch-depth:\s*0\n\s+filter:\s*blob:none/, `${wf} must pair fetch-depth: 0 with filter: blob:none`);
  }

  const doingBusiness = read(".github/workflows/doing-business-warehouse-lookup.yml");
  assert.doesNotMatch(doingBusiness, /fetch-depth:\s*0/, "doing-business-warehouse-lookup.yml does not need full git history");
});

test("non-affiliation gate skips raw site/data shards and parity test reuses committed shards", () => {
  const noMarks = read("test/standards/no_official_marks.py");
  assert.match(noMarks, /skip_data\s*=\s*SITE\s*\/\s*"data"/);
  assert.match(noMarks, /dirnames\.remove\("data"\)/);

  const parity = read("test/procurement_served_index_parity.test.mjs");
  assert.doesNotMatch(parity, /buildProcurementArtifacts\(/);
  assert.match(parity, /combineSharedProcurementReadModel\(/);
});
