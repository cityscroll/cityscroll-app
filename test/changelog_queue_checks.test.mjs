// Characterization: machine changelog updates publish a data-only commit on the existing
// bot branch and never create or enqueue a pull request.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// Keep in sync with the required_status_checks contexts on main's ruleset
// (`gh api repos/OWNER/REPO/rulesets/...`), tools/merge_queue_policy.json, and docs/ci.md.
const REQUIRED_CHECK_NAMES = [
  "Unit tests (site + worker)",
  "Reading-level ratchet gate (readable-or-else)",
  "Functional browser tests",
];

// Still defined in ci.yml and required on pull_request / push to main, but skipped on merge_group.
const PR_AND_MAIN_ONLY_CHECK_NAMES = [
  "Accessibility + language gate (axe on every PR)",
];

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

test("ci.yml defines changelog_only so required jobs can fast-path", () => {
  const ci = read(".github/workflows/ci.yml");
  assert.match(ci, /changelog_only:/);
  assert.match(ci, /id: path_class/);
  assert.match(ci, /tools\/changelog-path-guard\.sh/);
  assert.match(ci, /tools\/docs-only-path-guard\.sh/);
  assert.match(ci, /unit_full:/);
  for (const name of [...REQUIRED_CHECK_NAMES, ...PR_AND_MAIN_ONLY_CHECK_NAMES]) {
    assert.match(ci, new RegExp(`name:\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  }
  // Runtime multi-locale stray-English is not a required CI job.
  assert.doesNotMatch(ci, /name:\s*Stray-English guard \(runtime, fixtures\)/);
  assert.doesNotMatch(ci, /i18n-guard:/);
  assert.doesNotMatch(ci, /test\/functional\/13_stray_english\.py/);
  // Each browser/reading job must have a no-op success path for non-frontend / fast-path diffs.
  assert.match(ci, /Changelog-only, non-frontend, or unit-failed — report required check success/);
  assert.equal(
    (ci.match(/Changelog-only, non-frontend, or unit-failed — report required check success/g) || []).length,
    2,
    "a11y and reading-level each need a no-op success step",
  );
  assert.match(ci, /Changelog-only or docs-only — report required check success/);
});

test("required jobs stay runnable (not job-level skipped) so the check name always reports", () => {
  const ci = read(".github/workflows/ci.yml");
  // Job-level `if: needs.changes.outputs.frontend == 'true'` used to skip the
  // frontend-gated required jobs entirely, which can leave merge-queue required checks
  // without a SUCCESS conclusion on changelog-only path sets.
  assert.doesNotMatch(
    ci,
    /a11y-pr:[\s\S]*?\n    if:\s*needs\.changes\.outputs\.frontend\s*==\s*'true'/,
  );
  assert.doesNotMatch(
    ci,
    /reading-level:[\s\S]*?\n    if:\s*needs\.changes\.outputs\.frontend\s*==\s*'true'/,
  );
  assert.match(
    ci,
    /a11y-pr:[\s\S]*?\n    needs:\s*\[changes,\s*unit,\s*browser-journeys-pr,\s*a11y-pr-shard,\s*a11y-rendered-census-primary,\s*a11y-rendered-census-retry,\s*a11y-routes-focus-primary,\s*a11y-routes-focus-retry\]/,
  );
  // Reading-level remains a merge-queue required check and must always report;
  // it runs directly after path detection in parallel with unit-family.
  assert.match(ci, /reading-level:[\s\S]*?\n    if:\s*always\(\)\s*\n/);
  assert.match(ci, /reading-level:[\s\S]*?\n    needs:\s*\[changes\]/);
  assert.match(ci, /required-functional:[\s\S]*?\n    if:\s*always\(\)/);
  assert.match(ci, /required-functional:[\s\S]*?\n    needs:\s*\[changes,\s*unit,\s*required-functional-shard\]/);
  assert.match(
    ci,
    /Changelog-only, non-frontend, or unit-failed — report required check success[\s\S]*?needs\.unit\.result == 'success'/,
  );
  assert.match(
    ci,
    /needs\.unit\.result == 'success'/,
  );
});

test("update-changelog.yml publishes only the machine data contract", () => {
  const wf = read(".github/workflows/update-changelog.yml");
  assert.match(wf, /git add site\/changelog-data\.json/);
  assert.match(wf, /HEAD:\$BOT_BRANCH/);
  assert.doesNotMatch(wf, /git add[^\n]*site\/changelog\.html/);
  assert.doesNotMatch(wf, /gh pr create|gh pr merge|enqueuePullRequest|workflow run ci\.yml/);
});

test("update-changelog.yml needs no pull-request or actions write permission", () => {
  const wf = read(".github/workflows/update-changelog.yml");
  assert.match(wf, /permissions:\n  contents: write/);
  assert.doesNotMatch(wf, /pull-requests: write|actions: write/);
});
