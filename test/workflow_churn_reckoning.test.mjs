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
