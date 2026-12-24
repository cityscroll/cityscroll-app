// The full CI matrix used to enter the shared procurement read-model action
// together. Each cold miss rebuilt the same exact inputs, and only one save
// could reserve the key. Runner time there is repeated work; a longer leg is
// runner variance, not a second contract. A hit is not a validation result.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SEED_JOB = "procurement-read-model";

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function jobBlock(source, jobId) {
  const start = source.search(new RegExp(`^  ${jobId}:\\s*$`, "m"));
  assert.ok(start >= 0, `missing job ${jobId}`);
  const fromJob = source.slice(start);
  const next = fromJob.slice(1).search(/^  [A-Za-z0-9_-]+:\s*$/m);
  return next === -1 ? fromJob : fromJob.slice(0, next + 1);
}

function cacheKeyExpressions(source) {
  return [...source.matchAll(/^ +key: (procurement-read-model-v1-.*)$/gm)].map((match) => match[1]);
}

function usesEnsure(block) {
  return block.includes("./.github/actions/ensure-procurement-read-model");
}

test("one exact-input seed runs before full-suite consumers fan out", () => {
  const ci = read(".github/workflows/ci.yml");
  const seed = jobBlock(ci, SEED_JOB);
  const changes = jobBlock(ci, "changes");
  const family = jobBlock(ci, "unit-family");
  const journeys = jobBlock(ci, "browser-journeys-pr");
  const browser = jobBlock(ci, "browser-pr-site");
  const unit = jobBlock(ci, "unit");
  const reading = jobBlock(ci, "reading-level");
  const preflight = jobBlock(ci, "merge-group-preflight");
  const functional = jobBlock(ci, "required-functional-shard");

  assert.match(seed, /needs:\s*\[changes\]/);
  assert.match(seed, /if:\s*needs\.changes\.outputs\.unit_full == 'true'/);
  assert.doesNotMatch(seed, /merge_group/);
  assert.match(seed, /persist-credentials:\s*false/);
  assert.doesNotMatch(seed, /!\/site\/data\//);
  assert.doesNotMatch(seed, /setup-playwright/);
  assert.doesNotMatch(seed, /ensure-meetings-release/);
  assert.match(seed, /timeout-minutes:\s*30/);

  const contracts = seed.indexOf("./.github/actions/ensure-contracts-awards-release");
  const org = seed.indexOf("./.github/actions/ensure-org-entity-geo-release");
  const lookup = seed.indexOf("./.github/actions/ensure-lookup-tail-release");
  const model = seed.indexOf("./.github/actions/ensure-procurement-read-model");
  assert.ok(contracts > 0 && contracts < org && org < lookup && lookup < model);

  assert.match(seed, /seed-only:\s*["']true["']/);
  assert.match(seed, /procurement-read-model cache-hit=/);
  assert.match(seed, /GITHUB_STEP_SUMMARY/);
  assert.match(seed, /A hit skips the rebuild/);
  assert.doesNotMatch(seed, /node tools\/build_shared_procurement_read_model\.mjs/);
  assert.doesNotMatch(seed, /contents:\s*write/);
  assert.doesNotMatch(seed, /id-token:|actions:\s*write|cache-mode:|pull_request_target|secrets\./);

  assert.match(family, new RegExp(`needs:\\s*\\[changes, ${SEED_JOB}\\]`));
  assert.match(
    family,
    /if:\s*needs\.changes\.outputs\.unit_full == 'true' && needs\.procurement-read-model\.result == 'success'/,
  );
  assert.match(family, /ensure-procurement-read-model\n\s+if:\s*matrix\.family != 'contract'/);
  assert.doesNotMatch(family, /seed-only:/);
  assert.match(family, /timing_id: static-standards/);
  assert.match(family, /timing_id: site-node-4/);
  assert.match(family, /timing_id: worker/);

  assert.match(journeys, new RegExp(`needs:\\s*\\[changes, ${SEED_JOB}\\]`));
  assert.match(journeys, /if:\s*always\(\) && github\.event_name != 'merge_group'/);
  assert.doesNotMatch(journeys, /seed-only:/);

  assert.match(browser, new RegExp(`needs:\\s*\\[changes, ${SEED_JOB}\\]`));
  assert.doesNotMatch(browser, /needs:\s*\[changes,\s*unit\]/);
  assert.doesNotMatch(browser, /needs\.unit(?:\.result)?/);
  assert.match(browser, /uses:\s*\.\/\.github\/actions\/build-site/);
  assert.match(
    browser,
    /needs\.procurement-read-model\.result == 'success'/,
  );

  assert.match(unit, /needs:\s*\[changes, unit-family, merge-group-preflight, scheduler-tests, rust-modules, rust-replay\]/);
  assert.match(unit, /if:\s*always\(\)/);
  assert.match(unit, /needs\.unit-family\.result != 'success'[\s\S]*exit 1/);
  assert.doesNotMatch(unit, /cache-hit/);

  assert.match(reading, /needs:\s*\[changes\]/);
  assert.equal(reading.includes(SEED_JOB), false);
  assert.match(preflight, /needs:\s*changes/);
  assert.equal(preflight.includes(SEED_JOB), false);
  assert.match(functional, /needs:\s*\[changes,\s*browser-pr-site\]/);
  assert.equal(functional.includes(SEED_JOB), false);

  assert.match(
    changes,
    /ensure-procurement-read-model\n\s+if:\s*steps\.path_class\.outputs\.procurement_docs_only == 'true'/,
  );
  assert.doesNotMatch(changes, /seed-only:/);

  assert.equal(ci.match(/\.\/\.github\/actions\/ensure-procurement-read-model/g).length, 4);
  assert.doesNotMatch(ci, /pull_request_target/);
  assert.doesNotMatch(ci, /cache-mode:/);
  assert.match(jobBlock(ci, "unit"), /timeout-minutes:\s*20/);
  assert.match(browser, /timeout-minutes:\s*30/);
  assert.match(reading, /timeout-minutes:\s*10/);
});

test("the seed reuses the exact cache key and does not download it on a hit", () => {
  const action = read(".github/actions/ensure-procurement-read-model/action.yml");
  const build = read(".github/actions/build-site/action.yml");
  const actionKeys = cacheKeyExpressions(action);
  const buildKeys = cacheKeyExpressions(build);
  assert.equal(actionKeys.length, 3);
  assert.equal(buildKeys.length, 1);
  assert.equal(new Set([...actionKeys, ...buildKeys]).size, 1);
  assert.match(actionKeys[0], /hashFiles\('tools\/build_shared_procurement_read_model\.mjs'/);
  assert.match(actionKeys[0], /'site\/data\/procurement_search_aliases\.json'/);
  assert.match(actionKeys[0], /site\/data\/analytics_payments\.json'\) \}\}/);
  assert.doesNotMatch(action, /restore-keys:/);
  assert.match(action, /lookup-only:\s*\$\{\{\s*inputs\.seed-only == 'true'\s*\}\}/);
  assert.match(action, /seed-only:[\s\S]*default:\s*"false"/);
  assert.match(action, /steps\.procurement-evidence\.outputs\.cache-hit/);
  assert.match(action, /procurement-read-model cache-hit=true/);
  assert.match(action, /procurement-read-model cache-hit=false/);
  assert.match(action, /shared_procurement_read_model\.json/);
  assert.match(action, /procurement_digest_snapshot\.json/);
  assert.match(action, /procurement_browse_rows_population\/shard-000\.json/);
  assert.match(action, /node "\$source_dir\/tools\/build_shared_procurement_read_model\.mjs"/);
  assert.match(action, /actions\/cache\/save@v4/);
  assert.match(action, /continue-on-error:\s*true/);
  assert.match(action, /inputs\.seed-only == 'true' && steps\.procurement-evidence\.outputs\.cache-hit == 'false'/);
  assert.doesNotMatch(action, /A hit is a validation/);
});

test("the focused procurement cold path restores tracked data before hydrating releases and building", () => {
  const changes = jobBlock(read(".github/workflows/ci.yml"), "changes");
  assert.match(changes, /sparse-checkout: \|\n\s+\/\*\n\s+!\/site\/data\//);
  const restore = changes.match(
    /- name: Restore tracked data for focused procurement checks\n\s+if: steps\.path_class\.outputs\.procurement_docs_only == 'true'\n\s+run: git restore --ignore-skip-worktree-bits --worktree -- site\/data\//,
  );
  assert.ok(restore, "the focused checkout must restore tracked inputs excluded by sparse checkout");
  let previous = restore.index;
  for (const action of [
    "ensure-contracts-awards-release",
    "ensure-org-entity-geo-release",
    "ensure-lookup-tail-release",
    "ensure-procurement-read-model",
  ]) {
    const step = changes.indexOf(`uses: ./.github/actions/${action}`);
    assert.ok(step > previous, `${action} must follow the preceding input preparation step`);
    previous = step;
  }
});
