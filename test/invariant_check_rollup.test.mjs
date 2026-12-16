import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { VERIFICATION_METHODS, validateInvariantCheckReceipt } from "../tools/validate_invariant_check.mjs";
import {
  COHORT_SCHEMA,
  ROLLUP_SCHEMA,
  rollupInvariantChecks,
  stableStringify,
} from "../tools/rollup_invariant_checks.mjs";
import { buildCohort } from "./fixtures/invariant-verification/build_cohort.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLI = resolve(ROOT, "tools/rollup_invariant_checks.mjs");
const COHORT_PATH = resolve(ROOT, "test/fixtures/invariant-verification/cohort.v1.json");

function loadCohort() {
  return JSON.parse(readFileSync(COHORT_PATH, "utf8"));
}

function rollupFixture() {
  return rollupInvariantChecks(loadCohort());
}

test("fixture cohort matches the builder and every valid receipt passes", () => {
  const built = buildCohort();
  const stored = loadCohort();
  assert.equal(stableStringify(stored), stableStringify(built));
  assert.equal(stored.schema, COHORT_SCHEMA);
  for (const change of stored.changes) {
    for (const receipt of change.receipts ?? []) {
      const result = validateInvariantCheckReceipt(receipt);
      const expectValid = change.change_key !== "chg-duplicate-ids" && change.change_key !== "chg-evidence-class";
      assert.equal(result.ok, expectValid, `${change.change_key}: ${result.errors.join("; ")}`);
    }
  }
});

test("derives change denominators, methods, mutations, and null usage from receipts", () => {
  const rollup = rollupFixture();
  assert.equal(rollup.ok, true);
  assert.equal(rollup.schema, ROLLUP_SCHEMA);
  assert.deepEqual(rollup.changes, {
    total: 18,
    eligible: 14,
    excluded: 1,
    blocked: 1,
    unassessed: 3,
    assessed: 15,
    checked: 13,
    no_rule: 1,
    clean: 9,
    inconclusive: 1,
    counterexample: 3,
  });
  assert.equal(rollup.changes.eligible + rollup.changes.excluded + rollup.changes.unassessed, rollup.changes.total);
  assert.equal(
    rollup.changes.clean + rollup.changes.inconclusive + rollup.changes.counterexample + rollup.changes.blocked,
    rollup.changes.eligible,
  );
  assert.deepEqual(Object.keys(rollup.methods), VERIFICATION_METHODS);
  assert.deepEqual(rollup.methods, {
    proof: 0,
    spec_check: 2,
    bounded_check: 10,
    property_test: 1,
    no_rule: 1,
    blocked: 1,
  });
  assert.deepEqual(rollup.mutations, { attempts: 9, detected: 9 });
  assert.equal(rollup.retries.extra_valid_receipts, 1);
  assert.equal(rollup.timings.elapsed_ms, 1500);
  assert.equal(rollup.timings.ci_incremental_ms, 150);
  assert.equal(rollup.timings.exploration_ms, 0);
  assert.equal(rollup.timings.cpu_ms, null);
  assert.equal(rollup.timings.agent_usage, null);
  assert.equal(rollup.allowance.agent_usage, null);
  assert.equal(rollup.allowance.allowance_log, null);
  assert.equal(rollup.yield.denominator, 14);
  assert.deepEqual(rollup.yield.new_first_confirmed, { numerator: 5, denominator: 14 });
  assert.deepEqual(rollup.yield.marginal_confirmed, { numerator: 4, denominator: 14 });
});

test("dedupes retries, shared roots, baseline overlap, and non-yield leads", () => {
  const rollup = rollupFixture();
  assert.deepEqual(rollup.attribution, {
    new_first_confirmed: 5,
    new_first_fixed: 1,
    marginal_confirmed: 4,
    already_known: 3,
    false_alarms: 1,
    open_defects: 4,
    historical_replays: 1,
    model_only_counterexamples: 1,
    baseline_overlap: 1,
    duplicate_root_reports: 1,
  });
  assert.equal(
    rollup.attribution.new_first_confirmed,
    rollup.attribution.marginal_confirmed + rollup.attribution.new_first_fixed,
  );
  const byRoot = Object.fromEntries(rollup.roots.map((root) => [root.root_cause_id, root.class]));
  assert.equal(byRoot["root-new"], "new_first_confirmed");
  assert.equal(byRoot["root-fixed"], "new_first_confirmed");
  assert.equal(byRoot["root-shared"], "new_first_confirmed");
  assert.equal(byRoot["root-retry"], "new_first_confirmed");
  assert.equal(byRoot["root-counter"], "new_first_confirmed");
  assert.equal(byRoot["root-stale"], undefined);
  assert.equal(byRoot["root-baseline"], "already_known");
  assert.equal(byRoot["root-preknown"], "already_known");
  assert.equal(byRoot["root-historical"], "already_known");
  assert.equal(byRoot["root-false"], "false_alarm");
  assert.equal(byRoot["root-model"], "model_only_counterexample");
  assert.equal(byRoot["root-dup-a"], undefined);
  const rows = Object.fromEntries(rollup.change_rows.map((row) => [row.change_key, row]));
  assert.equal(rows["chg-missing"].reason, "missing_receipt");
  assert.equal(rows["chg-duplicate-ids"].reason, "invalid_receipt");
  assert.equal(rows["chg-evidence-class"].reason, "invalid_receipt");
  assert.equal(rows["chg-retry"].retry_count, 1);
  assert.equal(rows["chg-retry"].canonical_run_id, "run-chg-retry-late");
  assert.equal(rows["chg-excluded"].disposition, "excluded");
  assert.equal(rows["chg-blocked"].disposition, "blocked");
});

test("zero eligible changes leave the yield denominator undefined", () => {
  const cohort = buildCohort();
  const onlyExcluded = {
    schema: cohort.schema,
    cohort_id: "fixture-zero-eligible",
    changes: cohort.changes.filter((change) => change.change_key === "chg-excluded"),
  };
  const rollup = rollupInvariantChecks(onlyExcluded);
  assert.equal(rollup.ok, true);
  assert.equal(rollup.changes.eligible, 0);
  assert.equal(rollup.changes.excluded, 1);
  assert.equal(rollup.yield.denominator, null);
  assert.deepEqual(rollup.yield.new_first_confirmed, { numerator: 0, denominator: null });
  assert.deepEqual(rollup.yield.marginal_confirmed, { numerator: 0, denominator: null });
  assert.equal(rollup.attribution.new_first_confirmed, 0);
});

test("sums usage only when every assessed receipt reports the same metric", () => {
  const cohort = buildCohort();
  const one = {
    schema: cohort.schema,
    cohort_id: "fixture-usage",
    changes: cohort.changes.filter((change) => change.change_key === "chg-clean-new"),
  };
  const measured = structuredClone(one);
  measured.changes[0].receipts[0].timings.cpu_ms = 40;
  measured.changes[0].receipts[0].timings.agent_usage = {
    metric: "fixture_tokens",
    value: 12,
    source: "fixture",
  };
  const second = structuredClone(measured.changes[0]);
  second.change_key = "chg-clean-new-2";
  second.receipts[0].change_key = "chg-clean-new-2";
  second.receipts[0].run_id = "run-chg-clean-new-2";
  second.receipts[0].timings.cpu_ms = 5;
  second.receipts[0].timings.agent_usage = { metric: "fixture_tokens", value: 3, source: "fixture" };
  measured.changes.push(second);
  const summed = rollupInvariantChecks(measured);
  assert.equal(summed.timings.cpu_ms, 45);
  assert.deepEqual(summed.timings.agent_usage, { metric: "fixture_tokens", value: 15, source: "fixture" });
  assert.deepEqual(summed.allowance.agent_usage, summed.timings.agent_usage);
  assert.equal(summed.allowance.allowance_log, null);

  const partial = structuredClone(measured);
  partial.changes[1].receipts[0].timings.agent_usage = null;
  partial.changes[1].receipts[0].timings.cpu_ms = null;
  const hidden = rollupInvariantChecks(partial);
  assert.equal(hidden.timings.agent_usage, null);
  assert.equal(hidden.timings.cpu_ms, null);
  assert.equal(hidden.allowance.agent_usage, null);
});

test("replaying identical inputs is byte-identical, including shuffled order", () => {
  const cohort = loadCohort();
  const first = stableStringify(rollupInvariantChecks(cohort));
  const second = stableStringify(rollupInvariantChecks(cohort));
  assert.equal(first, second);
  const shuffled = {
    ...cohort,
    changes: [...cohort.changes].reverse().map((change) => ({
      ...change,
      receipts: change.receipts ? [...change.receipts].reverse() : undefined,
    })),
  };
  assert.equal(stableStringify(rollupInvariantChecks(shuffled)), first);
});

test("rejects private paths, private fields, and prompt contents without emitting them", () => {
  const cohort = buildCohort();
  const dirty = structuredClone(cohort);
  dirty.cohort_id = "fixture-private";
  dirty.changes = dirty.changes.filter((change) => change.change_key === "chg-clean-new");
  const syntheticHome = ["", "Users", "example", "runner", "secret"].join("/");
  dirty.changes[0].receipts[0].rules[0].found_first[0].summary = `see ${syntheticHome}`;
  const rollup = rollupInvariantChecks(dirty);
  assert.equal(rollup.ok, false);
  assert.equal(rollup.attribution, undefined);
  const encoded = stableStringify(rollup);
  assert.equal(encoded.includes(syntheticHome), false);
  assert.match(encoded, /private-boundary violation/);

  const prompted = structuredClone(cohort);
  prompted.changes = prompted.changes.filter((change) => change.change_key === "chg-excluded");
  prompted.changes[0].receipts[0].raw_prompt = "do not keep this text";
  const rejected = rollupInvariantChecks(prompted);
  assert.equal(rejected.ok, false);
  assert.equal(stableStringify(rejected).includes("do not keep this text"), false);
  assert.match(stableStringify(rejected), /forbidden private field/);
});

test("makes no production-truth claim and keeps verification methods distinct", () => {
  const rollup = rollupFixture();
  assert.deepEqual(rollup.claims, {
    production_truth: false,
    source_completeness: false,
    formal_verification_of_repository: false,
    blocking_merge_gate: false,
  });
  assert.equal(Object.hasOwn(rollup.methods, "deployed_live"), false);
  assert.match(rollup.limitations.join(" "), /does not establish live publisher truth/);
});

test("cli replay of the fixture cohort is byte-identical", () => {
  const directory = mkdtempSync(join(tmpdir(), "invariant-rollup-"));
  try {
    const outA = spawnSync(process.execPath, [CLI, COHORT_PATH], { encoding: "utf8" });
    const outB = spawnSync(process.execPath, [CLI, COHORT_PATH], { encoding: "utf8" });
    assert.equal(outA.status, 0, outA.stderr);
    assert.equal(outA.stdout, outB.stdout);
    assert.equal(outA.stdout, `${stableStringify(rollupFixture())}\n`);
    const missing = join(directory, "missing.json");
    writeFileSync(missing, "{");
    const bad = spawnSync(process.execPath, [CLI, missing], { encoding: "utf8" });
    assert.equal(bad.status, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
