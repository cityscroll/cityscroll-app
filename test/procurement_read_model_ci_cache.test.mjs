// The full CI matrix used to enter the shared procurement read-model action
// together. Each cold miss rebuilt the same exact inputs, and only one save
// could reserve the key. Runner time there is repeated work; a longer leg is
// runner variance, not a second contract. A hit is not a validation result.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseWorkflowText } from "../tools/check_github_workflows_yaml.mjs";
import { moduleSourceFingerprint } from "../tools/lib/module_source_fingerprint.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SEED_JOB = "procurement-read-model";
const GENERATOR = "tools/build_shared_procurement_read_model.mjs";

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
  return [...source.matchAll(/^ +key: (procurement-read-model-v.*)$/gm)].map((match) => match[1]);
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
  assert.match(
    actionKeys[0],
    /^procurement-read-model-v2-\$\{\{ runner\.os \}\}-\$\{\{ steps\.procurement-generator\.outputs\.fingerprint \}\}-\$\{\{ hashFiles\(/,
  );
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

// The key once listed generator modules by hand. The list covered 40 of the 115
// modules the check receipt fingerprints, so an edit to any other module kept
// restoring a model that the receipt check then rejected.
test("the cache key follows the generator import graph and the receipt's data inputs", () => {
  const actions = [
    ".github/actions/ensure-procurement-read-model/action.yml",
    ".github/actions/build-site/action.yml",
  ];
  const generator = read(GENERATOR);
  const inputNames = generator.match(/^const INPUTS = \[([^\]]+)\];$/m)[1].split(",").map((name) => name.trim());
  const receiptInputs = inputNames.map((name) => (
    generator.match(new RegExp(`^const ${name} = new URL\\("\\.\\./([^"]+)", import\\.meta\\.url\\);$`, "m"))[1]
  ));
  const { fingerprint, files } = moduleSourceFingerprint(path.join(ROOT, GENERATOR), ROOT);

  for (const rel of actions) {
    const source = read(rel);
    for (const key of cacheKeyExpressions(source)) {
      assert.match(key, /steps\.procurement-generator\.outputs\.fingerprint/);
      const hashed = [...key.matchAll(/'([^']+)'/g)].map((match) => match[1]);
      assert.deepEqual([...hashed].sort(), [...receiptInputs].sort(), `${rel} must hash exactly the receipt's data inputs`);
      assert.deepEqual(hashed.filter((file) => files.includes(file) || !file.endsWith(".json")), [], `${rel} lists generator sources by hand`);
    }

    const { steps } = parseWorkflowText(source, { filename: rel })[0].runs;
    const at = steps.findIndex((step) => step.id === "procurement-generator");
    const cacheSteps = steps.filter((step) => step.with?.key?.startsWith("procurement-read-model-"));
    assert.ok(at >= 0 && cacheSteps.length > 0, `${rel} needs the fingerprint step`);
    for (const step of cacheSteps) assert.ok(steps.indexOf(step) > at, `${rel}: ${step.name} runs before the fingerprint`);
    assert.ok(
      steps[at].if === undefined || cacheSteps.every((step) => step.if === steps[at].if),
      `${rel}: the fingerprint must run whenever the cache does`,
    );

    // The step must report the same value the receipt check computes.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "procurement-cache-key-"));
    try {
      const output = path.join(dir, "output");
      const run = spawnSync("bash", ["-c", steps[at].run], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, SOURCE_DIR: ROOT, GITHUB_OUTPUT: output },
      });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(fs.readFileSync(output, "utf8"), `fingerprint=${fingerprint}\n`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

// The lookup-tail pin names the notice-subject buckets at one release, which can
// be older than the build's inputs, and the read model rewrites them from those inputs.
// The build step hydrated the pin over the restored cache, the receipt probe
// declined on every bucket, and each cache hit rebuilt the model anyway.
test("a restored read model survives the site build's own lookup-tail hydration", () => {
  const rel = ".github/actions/build-site/action.yml";
  const { steps } = parseWorkflowText(read(rel), { filename: rel })[0].runs;
  const cacheAt = steps.findIndex((step) => step.with?.key?.startsWith("procurement-read-model-"));
  const buildAt = steps.findIndex((step) => step.id === "build");
  assert.ok(cacheAt >= 0 && buildAt > cacheAt, "the cache is restored before the build step");
  assert.match(steps[buildAt].run, /node "\$SOURCE_DIR\/tools\/build_cloudflare_pages\.mjs"/);
  const cached = steps[cacheAt].with.path.split("\n").map((line) => line.trim()).filter(Boolean);
  const receipt = ".artifacts/procurement-read-model-check.json";
  assert.ok(cached.includes(`\${{ inputs.source-dir }}/${receipt}`));
  assert.ok(cached.includes("${{ inputs.source-dir }}/site/data/notice_procurement_subjects"));
  const pinned = JSON.parse(read("ops/first-class-refresh/lookup-tail-release-pin.json")).datasets
    .flatMap((dataset) => dataset.files.map((file) => file.path));
  assert.ok(pinned.includes("site/data/notice_procurement_subjects/bucket-00.json"));

  // The build keeps receipted buckets in exactly the builds that restore the cache.
  assert.equal(steps[cacheAt].if, "inputs.procurement-group-id == '' && inputs.refresh-resident-snapshots != 'true'");
  const build = read("tools/build_cloudflare_pages.mjs");
  const hydrateAt = build.lastIndexOf('"hydrate_lookup_tail_release.mjs"');
  const boundaryAt = build.indexOf('runNode(sourceDir, "derived_json_build_boundary.mjs"');
  assert.equal(build.indexOf('"hydrate_lookup_tail_release.mjs"'), hydrateAt, "one lookup-tail hydration per build");
  assert.ok(hydrateAt > 0 && hydrateAt < boundaryAt, "the hydration precedes the receipt probe");
  assert.match(build.slice(hydrateAt), /^"hydrate_lookup_tail_release\.mjs", lookupTailArgs\);/);
  const keep = build.slice(build.lastIndexOf("const lookupTailArgs", hydrateAt), hydrateAt);
  assert.match(keep, /if \(!procurementGroup && !refreshResidentSnapshots && /);
  assert.ok(keep.includes(`lookupTailArgs.push("--keep-generated", "${receipt}");`));
  assert.ok(read(GENERATOR).includes(`new URL("../${receipt}", import.meta.url)`));

  // The probe that decides the skip is unchanged: it still checks every output digest.
  const manifest = JSON.parse(read("warehouse/derived_json_build_manifest.json"));
  const family = manifest.generated_families.find((row) => row.generator === GENERATOR);
  assert.equal(family.skip_when_check_current, true);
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
