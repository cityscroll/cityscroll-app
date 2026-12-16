import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  INVARIANT_CHECK_SCHEMA,
  VERIFICATION_METHODS,
  RULE_STATUSES,
  validateInvariantCheckReceipt,
} from "../tools/validate_invariant_check.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const VALIDATOR_CLI = resolve(ROOT, "tools/validate_invariant_check.mjs");
const SAMPLE_BASE_SHA = "a".repeat(40);
const SAMPLE_TESTED_SHA = "b".repeat(40);
const SAMPLE_WORKTREE_DIGEST = `worktree:${"0".repeat(63)}1`;

function makeBoundedFixture() {
  return makeBaseReceipt({
    run_id: "run-bounded-example-001",
    change_key: "pr-example-101",
    rules: [
      {
        ...makeBaseReceipt().rules[0],
        rule_id: "passport.round_identity.distinct_rfx",
        statement: "Distinct released eligible rounds sharing an EPIN remain separately addressable in opt-in rounds mode.",
        source_locator: "worker/src/passport_discovery.mjs",
        also_covers: [
          {
            defect_id: "pr-3549-epin-collapse",
            summary: "Historical shared-EPIN round collapse covered as known regression.",
          },
        ],
      },
    ],
  });
}

function makeInconclusiveFixture() {
  return makeBaseReceipt({
    run_id: "run-inconclusive-example-001",
    tested_sha: SAMPLE_WORKTREE_DIGEST,
    change_key: "c000000000001",
    rules: [
      {
        rule_id: "r2.release_group.policy_unresolved_example",
        statement: "Cross-host concurrent writer conflict behavior remains outside single-host writer authority.",
        source_locator: "docs/runbooks/r2-data-plane-cutover.md",
        conditions: ["single-host writer lock assumption suspended"],
        method: "spec_check",
        method_reason: "Stateful writer/reader interleaving explored within bounded graph.",
        tool: { name: "node-bfs-explorer", version: "1.0.0" },
        coverage: {
          state_bounds: { writers: 2, readers: 1, vintages: 3 },
          explored_states: 512,
          complete: false,
          truncation_reason: "State cap hit during exploratory multi-host probe.",
          trace_corpus: 4,
        },
        status: "inconclusive",
        positive_controls: [
          {
            name: "single-host-promotion-reachable",
            outcome: "passed",
            trace: "Single writer staged, verified readback, and promoted cleanly.",
          },
        ],
        break_controls: [
          {
            name: "break-not-run-inconclusive",
            mutation: "Not attempted because policy_unresolved deferred full assertion.",
            outcome: "not_run",
            restored_rerun: "not_run",
            worktree_clean: true,
          },
        ],
        unknowns: [
          "policy_unresolved: multi-host concurrent writes are outside current single-host writer authority and REST adapter lacks cross-host CAS.",
        ],
        test_locator: {
          scratch_only: true,
          reason: "Exploratory state probe retained outside default CI until policy is settled.",
        },
        found_first: [],
        also_covers: [],
      },
    ],
    timings: {
      elapsed_ms: 1250,
      cpu_ms: null,
      ci_incremental_ms: 0,
      exploration_ms: 1250,
      agent_usage: null,
    },
    reviewer: { status: "pending" },
  });
}

function makeMissingBreakFixture() {
  return makeBaseReceipt({
    run_id: "run-invalid-missing-break-001",
    change_key: "pr-example-999",
    rules: [
      {
        ...makeBaseReceipt().rules[0],
        break_controls: [
          {
            name: "untested-mutation",
            mutation: "Skipped mutation check.",
            outcome: "not_run",
            restored_rerun: "not_run",
            worktree_clean: true,
          },
        ],
      },
    ],
    reviewer: { status: "pending" },
  });
}

function makeBaseReceipt(overrides = {}) {
  return {
    schema: INVARIANT_CHECK_SCHEMA,
    run_id: "run-unit-001",
    base_sha: SAMPLE_BASE_SHA,
    tested_sha: SAMPLE_TESTED_SHA,
    change_key: "pr-4001",
    eligible: true,
    no_rule_reason: null,
    rules: [
      {
        rule_id: "sample.rule.v1",
        statement: "Normalized identifier matching rejects any mismatched prefix.",
        source_locator: "docs/invariant-verification.md",
        conditions: ["normalized 10-digit identifier"],
        method: "bounded_check",
        method_reason: "Finite categorical mismatch table enumerated directly against real code.",
        tool: { name: "node:test", version: "26.15.0" },
        coverage: {
          domain: "6 predicate flags (2^6)",
          enumerated_cases: 64,
        },
        status: "passed",
        positive_controls: [
          {
            name: "valid-exact-match",
            outcome: "passed",
            trace: "Exact normalized record returned cleanly.",
          },
        ],
        break_controls: [
          {
            name: "drop-prefix-guard",
            mutation: "Removed prefix equality check in disposable worktree.",
            outcome: "failed_as_expected",
            exit_code: 1,
            restored_rerun: "passed",
            worktree_clean: true,
          },
        ],
        unknowns: [
          "Synthetic fixture table only; does not prove upstream data source completeness.",
        ],
        test_locator: {
          path: "test/invariant_check_receipt.test.mjs",
          assertion: "rejects mismatched prefix",
        },
        found_first: [],
        also_covers: [],
      },
    ],
    timings: {
      elapsed_ms: 210,
      cpu_ms: 190,
      ci_incremental_ms: 230,
      exploration_ms: 0,
      agent_usage: null,
    },
    reviewer: {
      status: "approved",
      checks: {
        oracle_independent: true,
        policy_aligned: true,
        claims_bounded: true,
        mutation_verified: true,
        attribution_honest: true,
      },
    },
    ...overrides,
  };
}

test("exports expected method and status taxonomies distinct from integration-evidence classes", () => {
  assert.deepEqual(VERIFICATION_METHODS, [
    "proof",
    "spec_check",
    "bounded_check",
    "property_test",
    "no_rule",
    "blocked",
  ]);
  assert.deepEqual(RULE_STATUSES, [
    "passed",
    "counterexample",
    "inconclusive",
    "blocked",
    "not_applicable",
  ]);
});

test("accepts positive fixtures for bounded_check and valid inconclusive receipts", () => {
  const bounded = validateInvariantCheckReceipt(makeBoundedFixture());
  assert.equal(bounded.ok, true, `unexpected errors: ${bounded.errors.join("; ")}`);

  const inconclusive = validateInvariantCheckReceipt(makeInconclusiveFixture());
  assert.equal(inconclusive.ok, true, `unexpected errors: ${inconclusive.errors.join("; ")}`);
});

test("accepts valid receipts across all allowed methods and statuses (proof, spec_check, property_test, no_rule, blocked, counterexample)", () => {
  // 1. proof
  const proofReceipt = makeBaseReceipt({
    run_id: "run-proof-001",
    rules: [
      {
        ...makeBaseReceipt().rules[0],
        rule_id: "sample.proof.v1",
        method: "proof",
        method_reason: "Maintained verifier discharges the bounded Rust parser invariant.",
        tool: { name: "kani", version: "0.56.0" },
        coverage: {
          proved_domain: "all 10-byte ASCII BBL buffers",
          assumptions: ["UTF-8 byte slice input", "no allocator failure"],
          checker_outcome: "proved",
        },
      },
    ],
  });
  assert.equal(validateInvariantCheckReceipt(proofReceipt).ok, true);

  // 2. spec_check
  const specReceipt = makeBaseReceipt({
    run_id: "run-spec-001",
    rules: [
      {
        ...makeBaseReceipt().rules[0],
        rule_id: "sample.spec.v1",
        method: "spec_check",
        method_reason: "Exhaustive BFS state explorer over writer/reader interleavings.",
        tool: { name: "node-bfs-explorer", version: "1.0.0" },
        coverage: {
          state_bounds: { writers: 2, readers: 1, vintages: 3 },
          explored_states: 1420,
          complete: true,
          trace_corpus: 12,
        },
      },
    ],
  });
  assert.equal(validateInvariantCheckReceipt(specReceipt).ok, true);

  // 3. property_test with confirmed new found_first defect
  const propReceipt = makeBaseReceipt({
    run_id: "run-prop-001",
    rules: [
      {
        ...makeBaseReceipt().rules[0],
        rule_id: "sample.prop.v1",
        method: "property_test",
        method_reason: "Open-ended date strings sampled with pinned seed and boundary fixtures.",
        coverage: {
          cases: 512,
          seed: "20261215-ny-dst",
          dimensions: ["iso_date", "ny_dst_transition", "missing_time"],
        },
        status: "counterexample",
        found_first: [
          {
            defect_id: "new-dst-ambiguous-001",
            summary: "Spring-forward nonexistent wall time accepted as confirmed open.",
            source_kind: "verification_execution",
            unmutated_repro: true,
            baseline_caught: false,
          },
        ],
      },
    ],
  });
  assert.equal(validateInvariantCheckReceipt(propReceipt).ok, true);

  // 4. ineligible no_rule change
  const noRuleReceipt = makeBaseReceipt({
    run_id: "run-norule-001",
    eligible: false,
    no_rule_reason: "Copy-only documentation wording polish with no behavioral or invariant change.",
    rules: [
      {
        rule_id: "change.ineligible",
        statement: "No universal correctness rule is affected by copy-only edits.",
        source_locator: "docs/invariant-verification.md",
        conditions: ["docs-only diff"],
        method: "no_rule",
        method_reason: "Ineligible under pre-edit eligibility criteria.",
        status: "not_applicable",
        unknowns: ["No executable invariant check run for ineligible copy edit."],
        found_first: [],
        also_covers: [],
      },
    ],
    reviewer: { status: "not_required" },
  });
  assert.equal(validateInvariantCheckReceipt(noRuleReceipt).ok, true);

  // 5. blocked rule stays explicitly blocked
  const blockedReceipt = makeBaseReceipt({
    run_id: "run-blocked-001",
    rules: [
      {
        rule_id: "sample.blocked.v1",
        statement: "External solver check deferred due to unavailable tool.",
        source_locator: "docs/invariant-verification.md",
        conditions: ["solver toolchain installed"],
        method: "blocked",
        method_reason: "Required model checker binary unavailable in offline environment.",
        coverage: { blocker: "tlc binary not installed on runner" },
        status: "blocked",
        unknowns: ["Design model exploration not executed."],
        test_locator: { scratch_only: true, reason: "Blocked before check creation." },
        found_first: [],
        also_covers: [],
      },
    ],
    reviewer: { status: "pending" },
  });
  assert.equal(validateInvariantCheckReceipt(blockedReceipt).ok, true);
});

test("rejects unsupported proof claims and overstated claims on non-proof methods", () => {
  // Sampled case counts claiming proof
  const fakeProof = makeBaseReceipt({
    rules: [
      {
        ...makeBaseReceipt().rules[0],
        method: "proof",
        coverage: {
          proved_domain: "sampled subset",
          assumptions: ["fixed seed"],
          checker_outcome: "passed_samples",
          cases: 256,
        },
      },
    ],
  });
  const res1 = validateInvariantCheckReceipt(fakeProof);
  assert.equal(res1.ok, false);
  assert.ok(res1.errors.some((e) => e.includes("checker_outcome")));
  assert.ok(res1.errors.some((e) => e.includes("sampled case counts")));

  // Property test claiming "formally proved"
  const overstated = makeBaseReceipt({
    rules: [
      {
        ...makeBaseReceipt().rules[0],
        method: "property_test",
        statement: "Formally proved all cursor states never drop records.",
        coverage: { cases: 256, seed: 42, dimensions: ["cursor"] },
      },
    ],
  });
  const res2 = validateInvariantCheckReceipt(overstated);
  assert.equal(res2.ok, false);
  assert.ok(res2.errors.some((e) => e.includes("cannot make a formal proof claim")));
});

test("rejects missing mandatory coverage (seed, bound, tool) and conflated integration-evidence classes", () => {
  const missingSeedAndTool = makeBaseReceipt({
    rules: [
      {
        ...makeBaseReceipt().rules[0],
        method: "property_test",
        tool: { name: "node:test", version: "" },
        coverage: { cases: 100, dimensions: ["dates"] },
      },
    ],
  });
  const res1 = validateInvariantCheckReceipt(missingSeedAndTool);
  assert.equal(res1.ok, false);
  assert.ok(res1.errors.some((e) => e.includes("coverage.seed")));
  assert.ok(res1.errors.some((e) => e.includes("tool")));

  const missingBound = makeBaseReceipt({
    rules: [
      {
        ...makeBaseReceipt().rules[0],
        method: "bounded_check",
        coverage: { domain: "all flags" },
      },
    ],
  });
  const res2 = validateInvariantCheckReceipt(missingBound);
  assert.equal(res2.ok, false);
  assert.ok(res2.errors.some((e) => e.includes("enumerated_cases")));

  const conflatedMethod = makeBaseReceipt({
    rules: [
      {
        ...makeBaseReceipt().rules[0],
        method: "local_rehearsal",
      },
    ],
  });
  const res3 = validateInvariantCheckReceipt(conflatedMethod);
  assert.equal(res3.ok, false);
  assert.ok(res3.errors.some((e) => e.includes("integration-evidence class")));
});

test("rejects absent/untested break control represented as passed and inconsistent mutation restoration", () => {
  const missingBreak = validateInvariantCheckReceipt(makeMissingBreakFixture());
  assert.equal(missingBreak.ok, false);
  assert.ok(missingBreak.errors.some((e) => e.includes("break_controls")));

  const dirtyRestore = makeBaseReceipt({
    rules: [
      {
        ...makeBaseReceipt().rules[0],
        break_controls: [
          {
            name: "dirty-after-restore",
            mutation: "Removed guard",
            outcome: "failed_as_expected",
            exit_code: 1,
            restored_rerun: "passed",
            worktree_clean: false,
          },
        ],
      },
    ],
  });
  const res = validateInvariantCheckReceipt(dirtyRestore);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("worktree_clean")));
  assert.ok(res.errors.some((e) => e.includes("inconsistent mutation restoration")));
});

test("rejects double-counted known bugs, historical replays or mutants in found_first, and duplicate defect IDs", () => {
  const doubleCounted = makeBaseReceipt({
    rules: [
      {
        ...makeBaseReceipt().rules[0],
        found_first: [
          {
            defect_id: "pr-3549-epin-collapse",
            summary: "Known bug counted as newly discovered",
            unmutated_repro: true,
          },
        ],
        also_covers: [
          {
            defect_id: "pr-3549-epin-collapse",
            summary: "Historical PR #3549",
          },
        ],
      },
    ],
  });
  const res1 = validateInvariantCheckReceipt(doubleCounted);
  assert.equal(res1.ok, false);
  assert.ok(res1.errors.some((e) => e.includes("double-counted")));

  const historicalAsNew = makeBaseReceipt({
    rules: [
      {
        ...makeBaseReceipt().rules[0],
        found_first: [
          {
            defect_id: "pr-3579-preview-write",
            summary: "Replayed historical bug",
            source_kind: "historical_replay",
            unmutated_repro: true,
          },
          {
            defect_id: "mutant-001",
            summary: "Killed mutation",
            source_kind: "mutation_control",
            unmutated_repro: true,
          },
        ],
      },
    ],
  });
  const res2 = validateInvariantCheckReceipt(historicalAsNew);
  assert.equal(res2.ok, false);
  assert.ok(res2.errors.some((e) => e.includes("historical_replay")));
  assert.ok(res2.errors.some((e) => e.includes("mutation_control")));
});

test("rejects missing revisions, missing limitations, empty no_rule_reason, and blocked collapsed to passed", () => {
  const badEnvelope = makeBaseReceipt({
    base_sha: "",
    tested_sha: "HEAD",
    eligible: false,
    no_rule_reason: "   ",
    rules: [
      {
        ...makeBaseReceipt().rules[0],
        method: "blocked",
        status: "passed",
        coverage: { blocker: "missing tool" },
        unknowns: [],
      },
    ],
  });
  const res = validateInvariantCheckReceipt(badEnvelope);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("base_sha")));
  assert.ok(res.errors.some((e) => e.includes("tested_sha")));
  assert.ok(res.errors.some((e) => e.includes("no_rule_reason")));
  assert.ok(res.errors.some((e) => e.includes('cannot collapse into status "passed"')));
  assert.ok(res.errors.some((e) => e.includes("unknowns")));
});

test("rejects private-field leakage (private slugs, internal URLs, home paths, allowance keys, reviewer identity)", () => {
  const syntheticHomePath = ["", "Users", "example", "dev", "repo"].join("/");
  const leaky = makeBaseReceipt({
    private_slug: "internal-epic-slug",
    change_key: "register:private-track/card-1",
    reviewer: {
      status: "approved",
      reviewer_identity: "private-reviewer@example.internal",
      checks: {
        oracle_independent: true,
        policy_aligned: true,
        claims_bounded: true,
        mutation_verified: true,
        attribution_honest: true,
      },
    },
    rules: [
      {
        ...makeBaseReceipt().rules[0],
        unknowns: [
          `Captured from ${syntheticHomePath} and http://runner.internal/private-dashboard`,
        ],
      },
    ],
  });
  const res = validateInvariantCheckReceipt(leaky);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('forbidden private field "private_slug"')));
  assert.ok(res.errors.some((e) => e.includes('forbidden private field "reviewer_identity"')));
  assert.ok(res.errors.some((e) => e.includes("private planning or internal URI")));
  assert.ok(res.errors.some((e) => e.includes("local POSIX home path")));
  assert.ok(res.errors.some((e) => e.includes("private network or internal-domain URL")));
});

test("CLI exits 0 for valid fixtures and 1 for invalid fixtures with structured JSON output", () => {
  const dir = mkdtempSync(join(tmpdir(), "cityscroll-inv-receipt-"));
  try {
    const validBoundedPath = join(dir, "valid-bounded.json");
    const validInconclusivePath = join(dir, "valid-inconclusive.json");
    const invalidBreakPath = join(dir, "invalid-break.json");
    writeFileSync(validBoundedPath, JSON.stringify(makeBoundedFixture(), null, 2));
    writeFileSync(validInconclusivePath, JSON.stringify(makeInconclusiveFixture(), null, 2));
    writeFileSync(invalidBreakPath, JSON.stringify(makeMissingBreakFixture(), null, 2));

    const okRun = spawnSync(
      process.execPath,
      [
        "--require",
        resolve(ROOT, "tools/test_network.cjs"),
        VALIDATOR_CLI,
        "--json",
        validBoundedPath,
        validInconclusivePath,
      ],
      { encoding: "utf8" }
    );
    assert.equal(okRun.status, 0, okRun.stderr);
    const okJson = JSON.parse(okRun.stdout);
    assert.equal(okJson.ok, true);
    assert.equal(okJson.results.length, 2);

    const failRun = spawnSync(
      process.execPath,
      [
        "--require",
        resolve(ROOT, "tools/test_network.cjs"),
        VALIDATOR_CLI,
        "--json",
        invalidBreakPath,
      ],
      { encoding: "utf8" }
    );
    assert.equal(failRun.status, 1);
    const failJson = JSON.parse(failRun.stdout);
    assert.equal(failJson.ok, false);
    assert.equal(failJson.results[0].ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
